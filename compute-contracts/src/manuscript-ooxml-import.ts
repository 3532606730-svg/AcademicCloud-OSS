import { wordCaptionReader } from "./manuscript-ooxml-caption.js";
import { readRunningContent, type RunningRelation } from "./manuscript-ooxml-running.js";
import { XMLParser, type XMLMetaData } from "fast-xml-parser";
import {isNoteNumberFormat, wordTableSeparator, isLineGridPitch, isPageMargins, isPaperSize, paperSize, standardMargins, wordLayoutFallbacks, pageGeometry, resolveSectionSettings, sectionKinds,
  standardColumns, standardRunningElements, type PageMargins, type RunningLine, type SectionSettings} from "./manuscript-page-layout.js";
import { readMarkerPosition, readStructuredNote, UnsupportedNoteStructure, type CharacterPosition, type ImportedNote } from "./manuscript-ooxml-note.js";
import { defaultNoteMarkers, validNoteGrid, validManuscriptTableGrid, type NoteMarkerPosition } from "./manuscript-footnote-layout.js";
import {wordFigureReader} from "./manuscript-ooxml-figure.js";
import {MAX_MANUSCRIPT_BYTES,type ManuscriptFigure} from "./manuscript-figure.js";
import { readWordContents, wordBodyBlocks } from "./manuscript-ooxml-toc.js";
import { resolveNoteFields, wordFields } from "./manuscript-ooxml-noteref.js";
import { academicRole, readDirectFormat, readTableFormat, readWordBodyStyle } from "./manuscript-ooxml-typography.js";
export { UnsupportedNoteStructure };
import {wordReviewReader} from "./manuscript-ooxml-review-input.js";
import { randomUUID } from "node:crypto";

import {
  DEFAULT_MANUSCRIPT_PAGE_SETTINGS, isParagraphStyleRole,
  researchCellStatuses, type ResearchCell, manuscriptBlockRuns, manuscriptTocEntries,
  manuscriptNoteTargets,
  type ManuscriptTableCell,
  type DocxImportFidelityReport,
  type ManuscriptBlockNode,
  type ManuscriptDocumentV1,
  type ManuscriptPageSettings,
  type ManuscriptInlineNode,
} from "./manuscript-types.js";
import { readZipArchiveSafe, UnsafeArchiveError, type ZipReadLimits } from "./manuscript-zip.js";

export class DocxImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocxImportError";
  }
}

function unescapeXml(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/gu, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/gu, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&amp;/gu, "&");
}

function assertSafeXml(xml: string, partName: string): void {
  if (/<!DOCTYPE\b|<!ENTITY\b/iu.test(xml)) {
    throw new DocxImportError(`unsafe XML declaration rejected in ${partName}`);
  }
}

// The body stores the current reading. Review metadata is collected separately. Only
// inspect tracked parts. Cut ranges from the original XML so unrelated runs,
// field delimiters, note anchors and whitespace stay byte-for-byte intact.
function currentReading(xml: string, part: string, warnings: string[]): string {
  assertSafeXml(xml, part);
  if (!/<w:(?:ins|del|move(?:From|To)(?:RangeStart|RangeEnd)?|cellDel|cellIns|cellMerge|[a-zA-Z]+PrChange|tblGridChange|numberingChange)\b/u.test(xml)) return xml;
  if (!warnings.includes(wordLayoutFallbacks.revisions.en)) warnings.push(wordLayoutFallbacks.revisions.en);
  const parser = new XMLParser({
    preserveOrder: true, captureMetaData: true, processEntities: false,
    parseTagValue: false, maxNestedTags: 48,
  });
  type Element = Record<string, Element[]> & Record<symbol, XMLMetaData>;
  const key = XMLParser.getMetaDataSymbol() as symbol;
  const parts: string[] = [];
  let offset = 0;
  function omit(start: number | undefined, end: number | undefined) {
    if (start === undefined || end === undefined || start < offset || end <= start || end > xml.length) {
      throw new DocxImportError("Could not locate the boundaries of a Word revision.");
    }
    parts.push(xml.slice(offset, start));
    offset = end;
  }
  function visit(nodes: Element[]) {
    for (const node of nodes) {
      const tag = Object.keys(node)[0]!;
      const children = node[tag];
      if (!Array.isArray(children)) continue;
      const { startIndex, endIndex } = node[key] ?? {};
      const deletedRow = tag === "w:tr" && children.some(row => row["w:trPr"]?.some(prop => prop["w:del"]));
      if (deletedRow || /^w:(?:del|moveFrom|move(?:From|To)Range(?:Start|End)|[a-zA-Z]+PrChange|tblGridChange|numberingChange)$/u.test(tag)) {
        omit(startIndex, endIndex);
      } else if (tag === "w:ins" || tag === "w:moveTo") {
        // Keep the inserted runs in document order, including inside notes.
        const elements = children.filter(child => child[key]);
        if (!elements.length) { omit(startIndex, endIndex); continue; }
        omit(startIndex, elements[0]![key]?.startIndex);
        visit(elements);
        omit(elements.at(-1)![key]?.endIndex, endIndex);
      } else visit(children);
    }
  }
  try {
    visit(parser.parse(xml, true) as Element[]);
  } catch {
    throw new DocxImportError("Could not read tracked changes. Review them in a separate copy in Word before importing.");
  }
  parts.push(xml.slice(offset));
  return parts.join("");
}

// Layout-only paragraphs and other unsupported content can bypass the run parser.
function verifyNoteAnchors(body: string, counts: {footnotes: number; endnotes: number}) {
  const seen = new Set<string>();
  const references = {footnotes: 0, endnotes: 0};
  for (const [, kind, attrs] of body.matchAll(/<w:(footnote|endnote)Reference\b([^>]*)>/gu)) {
    const id = /\bw:id\s*=\s*["']([^"']+)["']/u.exec(attrs!)?.[1];
    const key = kind + ":" + id;
    if (!id || seen.has(key)) throw new UnsupportedNoteStructure();
    seen.add(key);
    references[kind === "footnote" ? "footnotes" : "endnotes"]++;
  }
  if (references.footnotes !== counts.footnotes || references.endnotes !== counts.endnotes)
    throw new UnsupportedNoteStructure();
}

function readNoteNumbering(kind: "footnote" | "endnote", settings: string, sections: string[], warnings: string[]) {
  const pattern = kind === "endnote" ? /<w:endnotePr\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:endnotePr>)/u
    : /<w:footnotePr\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:footnotePr>)/u;
  const warn = () => { if (!warnings.includes(wordLayoutFallbacks.noteNumbers.en)) warnings.push(wordLayoutFallbacks.noteNumbers.en); };
  function format(xml: string) {
    const props = pattern.exec(xml)?.[1] ?? "";
    if (/<w:numRestart\b[^>]*\bw:val=["'](?!continuous["'])|<w:numStart\b[^>]*\bw:val=["'](?!1["'])/u.test(props)) warn();
    const raw = /<w:numFmt\b[^>]*\bw:val=["']([^"']+)["']/u.exec(props)?.[1];
    if (raw === undefined || isNoteNumberFormat(raw)) return raw;
    warn();
    return "decimal" as const;
  }
  const base = format(settings) ?? (kind === "endnote" ? "lowerRoman" : "decimal");
  const values = sections.map(section => format(section) ?? base);
  if (new Set(values).size > 1) warn();
  return values[0] ?? base;
}

// A NOTEREF field links to an existing note. Word can split the instruction
// across runs. Keep just the command and one boundary character, not the payload.
function verifyNoteFields(xml: string) {
  const check = (code: string) => {
    if (/^\s*NOTEREF\b/iu.test(code)) throw new UnsupportedNoteStructure();
  };
  let prefix = "";
  for (const token of xml.matchAll(/<w:fldSimple\b([^>]*)>|<w:fldChar\b[^>]*>|<w:instrText\b[^>]*>([^<]*)<\/w:instrText>/gu)) {
    if (token[2] !== undefined) {
      if (prefix.length < 8) prefix = (prefix + unescapeXml(token[2])).trimStart().slice(0, 8);
      continue;
    }
    check(prefix);
    prefix = "";
    if (token[1] !== undefined) {
      const code = /\bw:instr\s*=\s*(["'])(.*?)\1/su.exec(token[1])?.[2] ?? "";
      check(unescapeXml(code));
    }
  }
  check(prefix);
}

// Word stores the settings of the section that *ends* at a paragraph.
// Our break opens the next section. Pair them only after the final body
// sectPr is known, including the implicit last section of a minimal file.
function readPaperLayout(sections:string[], boundaries:{position:number;separate:boolean}[], blocks:ManuscriptBlockNode[],
  warnings: string[], entries: ReadonlyMap<string,Buffer>, runningParts: ReadonlyMap<string,RunningRelation>,
  title:string, alignment:(id:string)=>string|undefined) {
  const warn = (message:string) => { if (!warnings.includes(message)) warnings.push(message); };
  let first: Partial<ManuscriptPageSettings> = {};
  const lines = new Map<string,RunningLine>();
  let previous = DEFAULT_MANUSCRIPT_PAGE_SETTINGS;
  const even = /<w:evenAndOddHeaders\b[^>]*>/u.exec(entries.get("word/settings.xml")?.toString("utf8") ?? "")?.[0];
  const useEven = !!even && !/w:val=["'](?:0|off|false)["']/u.test(even);
  for (const [index,xml] of sections.entries()) {
    const prior = index ? previous.runningElements ?? standardRunningElements : undefined;
    const titlePage = /<w:titlePg\b[^>]*>/u.exec(xml)?.[0];
    const running = {
      header:!!prior?.header || /<w:headerReference\b/u.test(xml),
      footer:!!prior?.footer || /<w:footerReference\b/u.test(xml),
      differentFirstPage:!!titlePage && !/w:val=["'](?:0|off|false)["']/u.test(titlePage),
    };
    const content = readRunningContent(xml,running,runningParts,entries,title,alignment,
      (part,path)=>currentReading(normalizeRunCharacters(part,warnings),path,warnings),unescapeXml,warnings,useEven,lines,prior);
    // OOXML defaults to decimal when fmt is absent, even after Roman front matter.
    if (!content.numberFormat && previous.runningContent?.numberFormat && previous.runningContent.numberFormat !== "decimal")
      content.numberFormat = "decimal";
    const start = /<w:type\b[^>]*\bw:val=["']([^"']+)["']/u.exec(xml)?.[1] ?? "nextPage";
    const kind = sectionKinds.find(type=>type===start);
    if (!kind) warn(wordLayoutFallbacks.sections.en);
    const section:SectionSettings = {kind:kind ?? "nextPage"};
    const enabled = prior ?? standardRunningElements;
    if (running.header !== enabled.header || running.footer !== enabled.footer || running.differentFirstPage !== enabled.differentFirstPage)
      section.runningElements = running;
    if (Object.keys(content).length) section.runningContent = content;
    const sizeEl = /<w:pgSz\b[^>]*>/u.exec(xml)?.[0];
    const marginEl = /<w:pgMar\b[^>]*>/u.exec(xml)?.[0];
    const attributes = (el:string) => new Map([...el.matchAll(/\bw:(\w+)\s*=\s*["'](-?\d+)["']/gu)].map(m => [m[1]!,Number(m[2])]));
    if (sizeEl) {
      const attrs = attributes(sizeEl);
      const candidate = {width:attrs.get("w") ?? NaN, height:attrs.get("h") ?? NaN};
      if (isPaperSize(candidate)) section.pageSize = paperSize(candidate.width, candidate.height);
      else warn(wordLayoutFallbacks.paper.en);
    } else if (!index) warn(wordLayoutFallbacks.paper.en);
    const size = section.pageSize ?? previous.pageSize;
    if (marginEl) {
      const attrs = attributes(marginEl);
      const margins = {...standardMargins};
      for (const key of Object.keys(margins) as (keyof PageMargins)[]) margins[key] = attrs.get(key) ?? margins[key];
      if (isPageMargins(margins,size)) section.margins = margins;
      else warn("The original margins exceed the supported paper area. Check the page setup before export.");
    }
    if (!isPageMargins(section.margins ?? previous.margins ?? standardMargins,size)) {
      if (!isPageMargins(standardMargins,size)) throw new DocxImportError("Unsupported Word paper size and margins.");
      section.margins = standardMargins;
      warn(wordLayoutFallbacks.sections.en);
    }
    const active = xml.split(/<w:sectPrChange\b/u,1)[0]!;
    const cols = /<w:cols\b[^>]*>/u.exec(active)?.[0] ?? "";
    const children = cols && !cols.endsWith("/>") ? active.slice(active.indexOf(cols)+cols.length).split("</w:cols>",1)[0]! : "";
    const attrs = attributes(cols);
    const unequal = /\bw:equalWidth\s*=\s*["'](?:0|off|false)["']/u.test(cols);
    const custom = unequal ? [...children.matchAll(/<w:col\b[^>]*>/gu)].map(([tag]) => {
      const values = attributes(tag);
      return {width:values.get("w") ?? NaN, space:values.get("space") ?? (/\bw:space\s*=/u.test(tag) ? NaN : 0)};
    }) : undefined;
    const columns = {count:attrs.get("num") ?? (/\bw:num\s*=/u.test(cols) ? NaN : custom?.length ?? 1),
      space:attrs.get("space") ?? (/\bw:space\s*=/u.test(cols) ? NaN : standardColumns.space), separator:/\bw:sep\s*=\s*["'](?:1|true|on)["']/u.test(cols)};
    if (/<w:(?:textDirection|bidi)\b/u.test(xml)) warn(wordLayoutFallbacks.sections.en);
    if (custom || columns.count !== 1 || previous.columns || columns.separator || columns.space !== standardColumns.space) {
      const geometry = {pageSize:size,margins:section.margins ?? previous.margins ?? standardMargins};
      const requested = custom ? {...columns,custom} : columns;
      try {
        pageGeometry({...geometry,columns:requested});
        section.columns = requested;
      } catch {
        warn(wordLayoutFallbacks.sections.en);
        section.columns = standardColumns;
        if (custom) {
          try {
            pageGeometry({...geometry,columns});
            section.columns = columns;
          } catch { /* even equal spacing cannot fit */ }
        }
      }
    }
    const grid = /<w:docGrid\b[^>]*>/u.exec(xml)?.[0] ?? "";
    const mode = /\bw:type=["']([^"']+)["']/u.exec(grid)?.[1] ?? "default";
    const pitch = attributes(grid).get("linePitch");
    if (mode === "lines" && isLineGridPitch(pitch) && pitch > 0) {
      const {sheet,margins} = pageGeometry({pageSize:size,margins:section.margins ?? previous.margins ?? standardMargins});
      if (pitch <= sheet.height - margins.top - margins.bottom) section.lineGridPitch = pitch;
    }
    if (mode !== "default" && !section.lineGridPitch) warn(wordLayoutFallbacks.grid.en);
    if (previous.lineGridPitch && !section.lineGridPitch) section.lineGridPitch = 0;
    previous = resolveSectionSettings(previous,section);
    if (!index) {
      const {kind: _kind, ...settings} = section;
      first = settings;
    } else {
      const {position,separate} = boundaries[index-1]!;
      if (separate) section.separateMark = true;
      const boundary = blocks[position]!;
      if (boundary.type !== "page_break") throw new DocxImportError("Missing section boundary.");
      blocks[position] = {...boundary,section};
    }
  }
  return first;
}

// Normalize before reading review offsets so text, tables and anchored ranges agree.
function normalizeRunCharacters(xml: string, warnings: string[]): string {
  return xml.replace(/<w:(noBreakHyphen|softHyphen|sym|ptab)(?=[\s/>])[^>]*?(?:\/>|>\s*<\/w:\1\s*>)/gu, (tag: string, kind: string) => {
    if (kind === "ptab") {
      if (!warnings.includes(wordLayoutFallbacks.paragraphs.en)) warnings.push(wordLayoutFallbacks.paragraphs.en);
      return "<w:tab/>";
    }
    if (kind !== "sym") return kind === "softHyphen" ? "<w:t>\u00ad</w:t>" : "<w:t>\u2011</w:t>";
    const font = /\bw:font\s*=\s*["']([^"']+)["']/u.exec(tag)?.[1];
    const code = /\bw:char\s*=\s*["'](?:f0|00)?([\da-f]{2})["']/iu.exec(tag)?.[1];
    // The Symbol font uses its own byte encoding, sometimes shifted into the private use area.
    const index = code && font?.toLowerCase() === "symbol"
      ? "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz".indexOf(String.fromCharCode(parseInt(code, 16))) : -1;
    const glyph = "ΑΒΧ∆ΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖαβχδεφγηιϕκλµνοπθρστυϖωξψζ"[index];
    if (!glyph && !warnings.includes(wordLayoutFallbacks.symbols.en)) warnings.push(wordLayoutFallbacks.symbols.en);
    return "<w:t>" + (glyph ?? "�") + "</w:t>";
  });
}

const runTokens = /<w:t\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:t>)|<w:(br|cr|tab)\b[^>]*>|<w:(footnote|endnote)Reference\b([^>]*)>|(<w:drawing\b[^>]*?(?:\/>|>[\s\S]*?<\/w:drawing>))/gu;

function runText(token: RegExpMatchArray): string {
  if (token[2]) return token[2] === "tab" ? "\t" : "\n";
  return unescapeXml(token[1] ?? "");
}

type ParsedNote = ImportedNote & { id:string; referenceTo?:string; lockedReferenceText?:string; noteBookmark?:string };
function parseNotesMap(xml: string | undefined, tagName: "footnote" | "endnote", partName: string, noteLines: Set<number | undefined>, normalId?: string, lookup?: CharacterPosition): Map<string, ParsedNote> {
  const map = new Map<string, ParsedNote>();
  if (!xml) return map;
  assertSafeXml(xml, partName);
  verifyNoteFields(xml);

  const noteRegex = new RegExp(`<w:${tagName}\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/w:${tagName}>)`, "gu");
  let match: RegExpExecArray | null;
  while ((match = noteRegex.exec(xml)) !== null) {
    const attrs = match[1] ?? "";
    const inner = match[2] ?? "";
    if (!inner || /w:type="(?:separator|continuationSeparator|continuationNotice)"/u.test(attrs)) continue;
    const idMatch = /w:id="([^"]+)"/u.exec(attrs);
    if (!idMatch) continue;
    const noteId = idMatch[1]!;
    if (map.has(noteId)) throw new UnsupportedNoteStructure();
    const id = "fn-" + randomUUID();
    // Promote direct line spacing only when every note paragraph uses the same override.
    for (const paragraph of inner.matchAll(/<w:p\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:p>)/gu)) {
      const properties = /<w:pPr\b[^>]*>([\s\S]*?)<\/w:pPr>/u.exec(paragraph[1] ?? "")?.[1] ?? "";
      const spacing = /<w:spacing\b[^>]*>/u.exec(properties)?.[0] ?? "";
      const rule = /\bw:lineRule=["']([^"']+)["']/u.exec(spacing)?.[1] ?? "auto";
      const value = Number(/\bw:line=["'](\d+)["']/u.exec(spacing)?.[1]);
      const role = academicRole(/<w:pStyle\b[^>]*\bw:val=["']([^"']+)["']/u.exec(properties)?.[1] ?? "");
      if (!spacing.includes("w:line=") && role === tagName) continue;
      noteLines.add(rule === "auto" && value >= 240 && value <= 720 ? value / 240 : undefined);
    }
    const styles = [...inner.matchAll(/<w:pStyle\b[^>]*\bw:val=["']([^"']+)["']/gu)];
    const noteFormat = readDirectFormat(inner.replace(/<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>/gu,""),false);
    const paragraphStyle = {
      ...(styles.every(match => match[1] === normalId || academicRole(match[1]!)==="body") && {paragraphStyle:"body" as const}),
      ...(Object.keys(noteFormat).length && {noteFormat}),
    };
    const labelRun = inner.matchAll(/<w:r\b[^>]*>([\s\S]*?)<\/w:r>/gu);
    let label = defaultNoteMarkers.label;
    for (const run of labelRun) {
      if (/<w:(?:footnote|endnote)Ref\b/u.test(run[1]!)) { label = readMarkerPosition(run[1]!,lookup); break; }
    }
    if (/<(?:w:(?:tbl|drawing|pict|object|sdt|altChunk|ins|del|txbxContent)|mc:AlternateContent)\b/u.test(inner)
        || (inner.match(/<w:p\b/gu)?.length ?? 0) > 1
        || (/<w:bookmarkStart\b/u.test(inner) && (/<w:hyperlink\b[^>]*\bw:anchor=/u.test(inner) || /HYPERLINK/iu.test(inner)))) {
      // Word can reserialize an internal label link as a complex field. Only
      // project verified local targets; leave the original result runs intact.
      const fields=new Map<number,{anchor:string;end:number}>();
      if (inner.includes("<w:fldChar")) for (const field of wordFields(inner,unescapeXml)) {
        if (field.simple || field.locked || field.depth || field.invalid || field.nested || !field.separated || field.code.length>=512) continue;
        const anchor=/^\s*HYPERLINK\s+\\l\s+"([\p{L}_][\p{L}\p{N}_]{0,39})"(?:\s+\\h)?\s*$/iu.exec(field.code)?.[1];
        if (anchor && !/<w:(?:p|tc|tbl|hyperlink|bookmarkStart|bookmarkEnd)\b/u.test(inner.slice(field.start,field.end)))
          fields.set(field.start,{anchor,end:field.end});
      }
      map.set(noteId, {id, ...readStructuredNote(inner, unescapeXml,fields), ...paragraphStyle, markers:{...defaultNoteMarkers,label,separator:""}});
      continue;
    }

    const texts: string[] = [];
    // A single paragraph with soft breaks remains editable as a plain note.
    // Restrict tabs to runs so paragraph tab stops do not become text.
    for (const run of inner.matchAll(/<w:r\b[^>]*?>([\s\S]*?)<\/w:r>/gu)) {
      for (const token of run[1]!.matchAll(runTokens)) texts.push(runText(token));
    }
    const plain = texts.join("").replace(/\r\n?/gu, "\n");
    if (plain.trim().length > 0) {
      const separator = /^[ \u00a0\u2000-\u200a\u202f\u3000]{0,32}/u.exec(plain)![0];
      const text = plain.slice(separator.length);
      if (text.length > 20_000) throw new UnsupportedNoteStructure();
      map.set(noteId, {id, text, ...paragraphStyle, markers:{...defaultNoteMarkers,label,separator}});
    }
  }
  return map;
}

function parseDocumentRels(docRelsXml: string | undefined): {
  images: Map<string,string>;
  runningParts: Map<string,RunningRelation>;
  hyperlinks: Map<string, string>;
  hasNonHyperlinkExternal: boolean;
  themePart?: string;
} {
  const images=new Map<string,string>();
  const runningParts = new Map<string,RunningRelation>();
  const hyperlinks = new Map<string, string>();
  let hasNonHyperlinkExternal = false;
  let themePart: string | undefined;
  if (!docRelsXml) return { images, runningParts, hyperlinks, hasNonHyperlinkExternal };
  assertSafeXml(docRelsXml, "word/_rels/document.xml.rels");

  const relRegex = /<Relationship\b([^>]+)\/?>/gu;
  let match: RegExpExecArray | null;
  while ((match = relRegex.exec(docRelsXml)) !== null) {
    const attrs = match[1] ?? "";
    const id = /\bId\s*=\s*["']([^"']+)["']/u.exec(attrs)?.[1];
    const target = /\bTarget\s*=\s*(["'])(.*?)\1/u.exec(attrs)?.[2];
    const type = /\bType\s*=\s*["']([^"']+)["']/u.exec(attrs)?.[1] ?? "";
    const isExternal = /\bTargetMode\s*=\s*["']External["']/iu.test(attrs);
    if (id && target && type.endsWith("/image") && !isExternal &&
        /^(?:\/word\/)?media\/[\w.-]+\.(?:png|jpe?g)$/iu.test(target))
      images.set(id,target.startsWith("/") ? target.slice(1) : "word/"+target);
    if (!isExternal && id && target && /^(?:\/word\/)?[\w.-]+\.xml$/u.test(target) &&
        (type.endsWith("/header") || type.endsWith("/footer"))) {
      runningParts.set(id,{kind:type.endsWith("/header") ? "header" : "footer",
        path:target.startsWith("/word/") ? target.slice(1) : "word/"+target});
    }
    if (!isExternal && type.endsWith("/theme") && target && /^(?:\/word\/)?theme\/[\w.-]+\.xml$/u.test(target)) {
      themePart = target.startsWith("/word/") ? target.slice(1) : "word/" + target;
    }
    if (!isExternal) continue;
    const isHyperlinkType = type.endsWith("/hyperlink");
    const decodedTarget = target ? unescapeXml(target).trim() : "";
    if (isHyperlinkType && id && /^https?:\/\/[^\s"'<>]+$/iu.test(decodedTarget)) {
      hyperlinks.set(id, decodedTarget);
    } else {
      hasNonHyperlinkExternal = true;
    }
  }
  return { images, runningParts, hyperlinks, hasNonHyperlinkExternal, ...(themePart && {themePart}) };
}

interface ParsedStyleInfo {
  readonly headingLevel?: 1 | 2 | 3;
  readonly isQuote?: boolean;
  readonly standalone?: "title"|"caption";
  readonly isCaption?: boolean;
  readonly isTitle?: boolean;
}

function parseStylesMap(stylesXml: string | undefined): Map<string, ParsedStyleInfo> {
  const map = new Map<string, ParsedStyleInfo>();
  if (!stylesXml) return map;
  assertSafeXml(stylesXml, "word/styles.xml");

  const styleRegex = /<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/gu;
  let match: RegExpExecArray | null;
  while ((match = styleRegex.exec(stylesXml)) !== null) {
    const attrs = match[1] ?? "";
    const inner = match[2] ?? "";
    const styleId = /w:styleId=["']([^"']+)["']/u.exec(attrs)?.[1];
    if (!styleId) continue;
    const nameVal = /<w:name\b[^>]*w:val=["']([^"']+)["']/u.exec(inner)?.[1]?.trim() ?? "";
    // Word may regenerate the style ID when saving in another language.
    if (nameVal === "Academic title paragraph" || nameVal === "Academic caption paragraph") {
      map.set(styleId,{standalone:nameVal === "Academic title paragraph" ? "title" : "caption"});
      continue;
    }
    const outlineVal = /<w:outlineLvl\b[^>]*w:val="(\d+)"/u.exec(inner)?.[1];

    let headingLevel: 1 | 2 | 3 | undefined;
    const nameHeading = /^(?:heading\s*|标题\s*)([123])$/iu.exec(nameVal)?.[1];
    if (nameHeading) {
      headingLevel = Number(nameHeading) as 1 | 2 | 3;
    } else if (outlineVal && ["0", "1", "2"].includes(outlineVal)) {
      headingLevel = (Number(outlineVal) + 1) as 1 | 2 | 3;
    }

    const isQuote = /^(?:quote|intense quote|block text|成段引文|引文|引用)$/iu.test(nameVal);
    const isCaption = /^(?:caption|题注|表题)$/iu.test(nameVal);
    const isTitle = /^(?:title|标题)$/iu.test(nameVal);

    if (headingLevel || isQuote || isCaption || isTitle) {
      map.set(styleId, {
        ...(headingLevel ? { headingLevel } : {}),
        ...(isQuote ? { isQuote: true } : {}),
        ...(isCaption ? { isCaption: true } : {}),
        ...(isTitle ? { isTitle: true } : {}),
      });
    }
  }
  return map;
}

function parseNumberingOrderedMap(numberingXml: string | undefined, complex: Set<string>, outlines:Map<string,Map<number,string>>): Map<string, boolean> {
  const orderedByNumId = new Map<string, boolean>();
  if (!numberingXml) return orderedByNumId;
  assertSafeXml(numberingXml, "word/numbering.xml");

  const complexDefinitions = new Set<string>();
  const abstractOrdered = new Map<string, boolean>();
  const decimalLevels=new Map<string,Map<number,string>>();
  const absRegex = /<w:abstractNum\b[^>]*w:abstractNumId="([^"]+)"[^>]*>([\s\S]*?)<\/w:abstractNum>/gu;
  let absMatch: RegExpExecArray | null;
  while ((absMatch = absRegex.exec(numberingXml)) !== null) {
    const absId = absMatch[1]!;
    const inner = absMatch[2] ?? "";
    const fmt = /<w:numFmt\b[^>]*w:val="([^"]+)"/u.exec(inner)?.[1]?.toLowerCase() ?? "bullet";
    if (!["bullet", "decimal"].includes(fmt) || /<w:lvl\b[^>]*w:ilvl="(?!0")|<w:start\b[^>]*w:val="(?!1")|<w:lvlRestart\b/u.test(inner)) complexDefinitions.add(absId);
    abstractOrdered.set(absId, fmt !== "bullet" && fmt !== "none");
    const levels=new Map<number,string>();
    for (const [,index,definition] of inner.matchAll(/<w:lvl\b[^>]*w:ilvl="([012])"[^>]*>([\s\S]*?)<\/w:lvl>/gu)) {
      const i=Number(index);
      const val=(tag:string)=>new RegExp('<w:'+tag+'\\b[^>]*\\bw:val="([^"]+)"','u').exec(definition!)?.[1];
      if (val("numFmt")!=="decimal" || val("start")!=="1" || val("lvlText")!==["%1","%1.%2","%1.%2.%3"][i] ||
          (val("lvlRestart")!==undefined && val("lvlRestart")!==String(i))) continue;
      levels.set(i,val("pStyle") ?? "");
    }
    if (levels.size) decimalLevels.set(absId,levels);
  }

  const numRegex = /<w:num\b[^>]*w:numId="([^"]+)"[^>]*>([\s\S]*?)<\/w:num>/gu;
  let numMatch: RegExpExecArray | null;
  while ((numMatch = numRegex.exec(numberingXml)) !== null) {
    const numId = numMatch[1]!;
    const inner = numMatch[2] ?? "";
    const absId = /<w:abstractNumId\b[^>]*w:val="([^"]+)"/u.exec(inner)?.[1];
    if (absId && abstractOrdered.has(absId)) {
      if (complexDefinitions.has(absId) || /<w:lvlOverride\b/u.test(inner)) complex.add(numId);
      orderedByNumId.set(numId, abstractOrdered.get(absId)!);
      const levels=decimalLevels.get(absId);
      if (levels && !/<w:lvlOverride\b/u.test(inner)) outlines.set(numId,levels);
    }
  }
  return orderedByNumId;
}

type BlockBoundary = (prior:ManuscriptInlineNode[],drawing?:string)=>boolean;

function runFormatting(rPr:string,typography:ReturnType<typeof readWordBodyStyle> | undefined, paragraphStyle?:string) {
  const styleId = /<w:rStyle\b[^>]*\bw:val=["']([^"']+)["']/u.exec(rPr)?.[1];
  const inherited = styleId || paragraphStyle ? typography?.characterFormatting(styleId,paragraphStyle) : undefined;
  const on = (tag:string | undefined, fallback?:boolean) =>
    tag === undefined ? fallback : !/\bw:val=["'](?:0|false|off)["']/u.test(tag);
  const bold = on(/<w:b\b[^>]*>/u.exec(rPr)?.[0], inherited?.bold || undefined);
  const italic = on(/<w:i\b[^>]*>/u.exec(rPr)?.[0], inherited?.italic);
  const u = /<w:u\b[^>]*>/u.exec(rPr)?.[0];
  const underline = u ? !/\bw:val=["']none["']/u.test(u) : inherited?.underline;

  const local=typography?.readTypography(rPr,inherited?.properties);
  return {...(bold!==undefined && {bold}),...(italic && {italic}),...(underline && {underline}),...(local && {typography:local})};
}

function appendRunNodes(
  nodes: ManuscriptInlineNode[],
  rInner: string,
  footnotesMap: ReadonlyMap<string, ParsedNote>,
  endnotesMap: ReadonlyMap<string, ParsedNote>,
  counters: { footnotes: number; endnotes: number; tables: number },
  typography: ReturnType<typeof readWordBodyStyle> | undefined,
  href?: string,
  separate?:BlockBoundary,
  paragraphStyle?:string,
): void {
  const rPrMatch = /<w:rPr\b[^>]*?>([\s\S]*?)<\/w:rPr>/u.exec(rInner);
  const rPr = rPrMatch ? rPrMatch[1]! : "";
  let format:ReturnType<typeof runFormatting> | undefined;

  let reference: NoteMarkerPosition | undefined;
  let text = "";
  function flushText(): void {
    if (!text) return;
    format??=runFormatting(rPr,typography,paragraphStyle);
    const {underline,...other}=format;
    nodes.push({type:"text",text,...other,...(underline && !href && {underline}),...(href && {href})});
    text = "";
  }

  // Text, breaks and several note references can share a Word run.
  for (const token of rInner.matchAll(runTokens)) {
    if (token[5] || (separate && token[2] === "br" && /\bw:type\s*=\s*["']page["']/u.test(token[0]))) {
      flushText();
      if (separate?.(nodes.slice(),token[5])) nodes.length=0;
      continue;
    }
    const kind = token[3];
    if (!kind) {
      text += runText(token);
      continue;
    }
    flushText();
    const id = /\bw:id=["']([^"']+)["']/u.exec(token[4] ?? "")?.[1];
    const note = id && (kind === "endnote" ? endnotesMap : footnotesMap).get(id);
    if (!note) throw new DocxImportError("A note referenced in the document is missing its text.");
    if (note.referenceTo) {
      nodes.push({type:"footnote", id:note.id, referenceTo:note.referenceTo, text:"",
        ...(note.lockedReferenceText !== undefined && {lockedReferenceText:note.lockedReferenceText}),
        ...(kind === "endnote" && {placement:"endnote"})});
      continue;
    }
    counters.tables += note.layout?.filter(block => block.type === "table").length ?? 0;
    if (kind === "endnote") counters.endnotes += 1;
    else counters.footnotes += 1;
    const {markers = defaultNoteMarkers, ...contents} = note;
    reference ??= readMarkerPosition(rInner, typography?.characterPosition);
    const custom = reference !== defaultNoteMarkers.reference || markers.label !== defaultNoteMarkers.label
      || markers.separator !== defaultNoteMarkers.separator;
    nodes.push({
      type: "footnote", ...contents,
      ...(custom && { markers: { ...markers, reference } }),
      ...(kind === "endnote" && { placement: "endnote" }), sourceLink: null,
    });
  }
  flushText();
}

function parseRunsInParagraph(
  pInner: string,
  footnotesMap: ReadonlyMap<string, ParsedNote>,
  endnotesMap: ReadonlyMap<string, ParsedNote>,
  hyperlinkMap: ReadonlyMap<string, string>,
  counters: { footnotes: number; endnotes: number; tables: number },
  typography: ReturnType<typeof readWordBodyStyle> | undefined,
  separate?:BlockBoundary,
  paragraphStyle?:string,
): ManuscriptInlineNode[] {
  const nodes: ManuscriptInlineNode[] = [];
  const itemRegex = /<w:hyperlink\b([^>]*)>([\s\S]*?)<\/w:hyperlink>|<w:r\b[^>]*>([\s\S]*?)<\/w:r>/gu;
  let match: RegExpExecArray | null;
  while ((match = itemRegex.exec(pInner)) !== null) {
    if (match[2] !== undefined) {
      const hAttrs = match[1] ?? "";
      const hInner = match[2];
      const rId = /r:id="([^"]+)"/u.exec(hAttrs)?.[1];
      const href = rId ? hyperlinkMap.get(rId) : undefined;
      const innerRunRegex = /<w:r\b[^>]*>([\s\S]*?)<\/w:r>/gu;
      let ir: RegExpExecArray | null;
      while ((ir = innerRunRegex.exec(hInner)) !== null) {
        appendRunNodes(nodes, ir[1] ?? "", footnotesMap, endnotesMap, counters, typography, href, separate, paragraphStyle);
      }
      continue;
    }
    appendRunNodes(nodes, match[3] ?? "", footnotesMap, endnotesMap, counters, typography, undefined, separate, paragraphStyle);
  }
  return nodes;
}

// currentReading has already removed deleted rows and the historical trPrChange.
// Read only direct row properties, never flags from cells or conditional formatting.
const rowProperties = new XMLParser({ignoreAttributes:false,processEntities:false,maxNestedTags:48});
function rowFlag(flag:unknown):boolean|null {
  if (flag===undefined) return null;
  const value=(flag as Record<string,string>)["@_w:val"];
  if (value===undefined || /^(?:1|on|true)$/u.test(value)) return true;
  return /^(?:0|off|false)$/u.test(value) ? false : null;
}

function parseTable(tblInner: string, keepRunSizes:boolean, tableDefaults:ReturnType<typeof readWordBodyStyle>["tableDefaults"], captions:ReturnType<typeof wordCaptionReader>, parse: (xml:string) => ManuscriptInlineNode[]): ManuscriptBlockNode | null {
  if (/<w:(?:tbl|vMerge|hMerge|gridBefore|gridAfter|tcPrChange|tblGridChange)\b/u.test(tblInner))
    throw new DocxImportError("This Word table contains nested tables, vertical merges or an unsupported grid.");
  const widths = Array.from(tblInner.matchAll(/<w:gridCol\b([^>]*)>/gu),
    col => Number(/\bw:w\s*=\s*["'](\d+)["']/u.exec(col[1]!)?.[1]));
  const rows: ManuscriptTableCell[][] = [], spans: number[][] = [];
  const metadata:(ResearchCell|undefined)[][]=[];
  let headerRow = false;
  const trRegex = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/gu;
  let trMatch: RegExpExecArray | null;
  const cantSplitRows:(boolean|null)[]=[];
  while ((trMatch = trRegex.exec(tblInner)) !== null) {
    const trInner = trMatch[1] ?? "";
    const cells: ManuscriptTableCell[] = [], rowSpans: number[] = [];
    const states:(ResearchCell|undefined)[]=[];
    metadata.push(states);
    const tcRegex = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/gu;
    let tcMatch: RegExpExecArray | null;
    while ((tcMatch = tcRegex.exec(trInner)) !== null) {
      const xml = tcMatch[1]!;
      const label=/<w:bookmarkStart\b[^>]*\bw:name=["']_AcCell_([a-z_]+)_\d+["']/u.exec(xml)?.[1];
      const status=label && researchCellStatuses.find(s=>s===label);
      states.push(status ? {id:randomUUID(),status,manual:true} : undefined);
      const span = /<w:gridSpan\b([^>]*)>/u.exec(xml);
      rowSpans.push(span ? Number(/\bw:val\s*=\s*["'](\d+)["']/u.exec(span[1]!)?.[1]) : 1);
      const runs: ManuscriptInlineNode[] = [];
      let first = true;
      for (const p of xml.matchAll(/<w:p\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:p>)/gu)) {
        if (!first) runs.push({type:"text", text:"\n"});
        const nodes=parse(p[1] ?? "");
        captions.paragraph(p[1] ?? "",nodes);
        for (const run of nodes) runs.push(run);
        first = false;
      }
      cells.push(runs);
    }
    if (cells.length > 0) {
      const prefix=trInner.slice(0,trInner.search(/<w:tc\b/u));
      const trPr=/<w:trPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:trPr>)/u.exec(prefix)?.[0];
      const props=trPr && rowProperties.parse(trPr)["w:trPr"];
      if (!rows.length) headerRow=rowFlag(props?.["w:tblHeader"])===true;
      cantSplitRows.push(rowFlag(props?.["w:cantSplit"]));
      rows.push(cells);
      spans.push(rowSpans);
    }
  }
  if (rows.length === 0) return null;
  const research=metadata.some(row=>row.some(Boolean)) ? {cells:metadata.map(row=>row.map(cell=>
    cell ?? {id:randomUUID(),status:"unsearched" as const,manual:true}))} : undefined;
  let format = readTableFormat(tblInner,rows,tableDefaults);
  if (cantSplitRows.some(flag=>flag!==true)) format={tableFormat:{...format.tableFormat,cantSplitRows}};
  // A tracked size must remain a direct property so rejecting it can restore
  // an inherited size even when every current cell has the same size.
  if (keepRunSizes && format.tableFormat) {
    const {fontSizePt,...rest}=format.tableFormat;
    format=Object.keys(rest).length ? {tableFormat:rest} : {};
  }
  const size = format.tableFormat?.fontSizePt;
  // A uniform cell size belongs to the table. Keep local overrides for mixed
  // sizes without turning an otherwise plain table into individually styled runs.
  for (const row of rows) for (const [index,cell] of row.entries()) {
    if (typeof cell === "string") continue;
    const runs = size ? cell.map<ManuscriptInlineNode>(run => {
      if (run.type !== "text" || run.typography?.fontSizePt !== size) return run;
      const {typography,...plain} = run;
      const {fontSizePt,fontSizeCsPt,...other} = typography;
      const local = {...other,...(fontSizeCsPt && fontSizeCsPt !== size && {fontSizeCsPt})};
      return captions.transfer(run,Object.keys(local).length ? {...plain,typography:local} : plain);
    }) : cell;
    row[index] = runs.some(run => run.type === "footnote" || captions.isReference(run) || run.href || run.italic || run.bold !== undefined || run.underline || run.typography)
      ? runs : runs.map(run => run.text).join("");
  }
  const merged = spans.some(row => row.some(span => span !== 1));
  const grid = {
    ...(validNoteGrid(widths, widths.length) && {columnWidthsTwips:widths}),
    ...(merged && {columnSpans:spans}),
  };
  if (!validManuscriptTableGrid({rows, ...grid})) throw new DocxImportError("Invalid Word table grid.");
  return {
    id: `blk-${randomUUID().slice(0, 8)}`,
    type: "table",
    caption: null,
    headerRow,
    ...(research && {research}),
    rows,
    ...format,
    ...grid,
  };
}

/**
 * Hardened pure-Node untrusted `.docx` importer:
 * - Zero outbound network calls (blocks SSRF / external links).
 * - Rejects zip bombs, path traversal, oversized archives, and XML XXE/DOCTYPE.
 * - Preserves headings (H1-H3), paragraphs, inline formatting, blockquotes,
 *   lists, tables, and authentic native Word footnotes from `word/footnotes.xml`.
 * - Returns an explicit `DocxImportFidelityReport` detailing preserved items & warnings.
 */
export function importDocxToManuscript(archive: Buffer, limits?: ZipReadLimits): {
  inferredTitle: string | null;
  document: ManuscriptDocumentV1;
  fidelityReport: DocxImportFidelityReport;
} {
  let entries: Map<string, Buffer>;
  try {
    entries = readZipArchiveSafe(archive, limits);
  } catch (err) {
    if (err instanceof UnsafeArchiveError) {
      throw new DocxImportError(err.message);
    }
    throw new DocxImportError("invalid DOCX archive");
  }

  return importDocxParts(entries);
}

function importDocxParts(entries:Map<string,Buffer>,keepStatic?:ReadonlySet<number>): ReturnType<typeof importDocxToManuscript> {
  const documentEntry = entries.get("word/document.xml");
  if (!documentEntry) {
    throw new DocxImportError("missing word/document.xml in DOCX archive");
  }

  const warnings: string[] = [];
  let typography: ReturnType<typeof readWordBodyStyle> | undefined;
  const normalize = (xml:string)=>normalizeRunCharacters(xml,warnings);
  const review=wordReviewReader(normalize(documentEntry.toString("utf8")),entries,unescapeXml,assertSafeXml,
    xml=>runFormatting(xml,typography),normalize);
  const bodyWarnings:string[]=[];
  const documentXml = currentReading(review.xml, "word/document.xml", bodyWarnings);
  if (entries.has("word/vbaProject.bin")) {
    warnings.push("Macro binary (vbaProject.bin) was ignored and stripped for security.");
  }
  const docRels = entries.get("word/_rels/document.xml.rels")?.toString("utf8");
  const { images, runningParts, hyperlinks: hyperlinkMap, hasNonHyperlinkExternal, themePart } = parseDocumentRels(docRels);
  if (hasNonHyperlinkExternal) {
    warnings.push("External relationship links were never fetched (SSRF protection).");
  }

  let inferredTitle: string | null = null;
  const wordSettings = entries.get("word/settings.xml")?.toString("utf8") ?? "";
  const track=/<w:trackRevisions\b[^>]*>/u.exec(wordSettings)?.[0];
  const wordTrackRevisions=!!track && !/\bw:val\s*=\s*["'](?:0|off|false)["']/u.test(track);
  let includeTitleParagraph = false;
  const coreEntry = entries.get("docProps/core.xml");
  if (coreEntry) {
    const coreXml = coreEntry.toString("utf8");
    assertSafeXml(coreXml, "docProps/core.xml");
    const titleMatch = /<dc:title>([\s\S]*?)<\/dc:title>/u.exec(coreXml);
    if (titleMatch) {
      const t = unescapeXml(titleMatch[1] ?? "").trim();
      if (t.length > 0) inferredTitle = t.slice(0, 200);
    }
  }

  const stylesXml = entries.get("word/styles.xml")?.toString("utf8");
  const stylesMap = parseStylesMap(stylesXml);
  const themeXml = themePart ? entries.get(themePart)?.toString("utf8") : undefined;
  if (themeXml) assertSafeXml(themeXml, themePart!);
  if (!stylesXml) warnings.push(wordLayoutFallbacks.styles.en);
  try { typography = readWordBodyStyle(stylesXml ?? "<w:styles/>", themeXml, documentXml, warnings, stylesMap); }
  catch { throw new DocxImportError("Invalid Word style or theme definition"); }
  const {titleCount} = typography;
  const noteLines = new Set<number | undefined>();
  function currentNotes(part: string) {
    const bytes = entries.get(part);
    return bytes && currentReading(normalize(bytes.toString("utf8")), part, warnings);
  }
  const footnoteXml = currentNotes("word/footnotes.xml");
  const endnoteXml = currentNotes("word/endnotes.xml");
  if ([footnoteXml,endnoteXml].some(xml => xml && /<w:(?:rFonts|lang|strike)\b/u.test(xml))) {
    warnings.push(wordLayoutFallbacks.noteFonts.en);
  }
  const footnotesMap = parseNotesMap(footnoteXml, "footnote", "word/footnotes.xml", noteLines, typography?.normalId, typography?.characterPosition);
  const endnotesMap = parseNotesMap(endnoteXml, "endnote", "word/endnotes.xml", noteLines, typography?.normalId, typography?.characterPosition);
  const [noteLineSpacing] = noteLines.size === 1 ? noteLines : [];
  if (noteLines.size > 1) warnings.push("Mixed note line spacing could not be preserved. Check the footnotes and endnotes.");
  const structuredNoteCount = [...footnotesMap.values(), ...endnotesMap.values()].filter(note => note.layout).length;
  if (structuredNoteCount) warnings.push(`Preserved paragraphs and table cells in ${structuredNoteCount} structured Word note(s). Check inline formatting and links. Only paired internal label links are retained in these notes.`);
  const complexLists = new Set<string>();
  const outlines=new Map<string,Map<number,string>>();
  const numberingOrderedMap = parseNumberingOrderedMap(entries.get("word/numbering.xml")?.toString("utf8"), complexLists,outlines);
  const numberedHeadings:number[]=[];
  const ordinaryLists=new Set<string>();
  let outlineId:string|undefined, previousLevel=0, incompatibleOutline=false;
  const bodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/u.exec(documentXml);
  if (!bodyMatch) {
    throw new DocxImportError("missing <w:body> in word/document.xml");
  }
  let cropped=false;
  const picture=wordFigureReader(entries,images,unescapeXml,()=>{cropped=true;});
  let figureCount=0,figureLayoutChanged=false;
  const {body:resolved, references, nativeBookmarks} = resolveNoteFields(bodyMatch[1]!, unescapeXml);
  for (const {kind,wordId,name} of nativeBookmarks.values()) {
    const note=(kind==="footnote" ? footnotesMap : endnotesMap).get(wordId);
    if (note) note.noteBookmark=name;
  }
  const {body:bodyXml,contents,cached}=readWordContents(resolved,unescapeXml,keepStatic);
  // Unresolved or incomplete NOTEREF must never turn into a stale cached number.
  verifyNoteFields(bodyXml);
  const captions=wordCaptionReader(bodyXml,unescapeXml);
  for (const [id, target] of references) {
    const notes = target.kind === "footnote" ? footnotesMap : endnotesMap;
    const note = notes.get(target.wordId);
    if (!note || note.referenceTo) throw new UnsupportedNoteStructure();
    notes.set(id, {id:"fn-" + randomUUID(), referenceTo:note.id, text:"",
      ...(target.lockedReferenceText !== undefined && {lockedReferenceText:target.lockedReferenceText})});
  }

  const blocks: ManuscriptBlockNode[] = [];
  const counts = {
    headings: 0,
    paragraphs: 0,
    blockquotes: 0,
    lists: 0,
    tables: 0,
    footnotes: 0,
    endnotes: 0,
  };

  // Walk top-level <w:p> and <w:tbl> elements in document order
  const topRegex = new RegExp(wordBodyBlocks);
  const sectionXml: string[] = [];
  const boundaries: {position:number;separate:boolean}[] = [];
  const sectPr = /<w:sectPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:sectPr>)/u;
  let bodyEnd = 0;
  let omittedLayoutParagraph = false;
  let topMatch: RegExpExecArray | null;
  let pendingList: { ordered: boolean; items: ManuscriptInlineNode[][] } | null = null;
  let pendingCaption: { candidate?:ReturnType<typeof captions.paragraph>; text: string; nodes: ManuscriptInlineNode[] } | null = null;

  const flushCaption = () => {
    if (!pendingCaption) return;
    blocks.push({
      id: `blk-${randomUUID().slice(0, 8)}`,
      type: "paragraph",
      firstLineIndent: false,
      align: "center",
      styleRole: "caption",
      children: pendingCaption.nodes,
    });
    if (pendingCaption.candidate) captions.bindParagraph(blocks.at(-1)!,"",pendingCaption.candidate);
    counts.paragraphs += 1;
    pendingCaption = null;
  };

  const flushList = () => {
    if (!pendingList) return;
    blocks.push({
      id: `blk-${randomUUID().slice(0, 8)}`,
      type: "list",
      ordered: pendingList.ordered,
      items: pendingList.items,
    });
    counts.lists += 1;
    pendingList = null;
  };

  while ((topMatch = topRegex.exec(bodyXml)) !== null) {
    bodyEnd = topRegex.lastIndex;
    const toc=contents.get(topMatch.index);
    if (toc) {
      flushList(); flushCaption();
      blocks.push({type:"toc",id:"blk-"+randomUUID().slice(0,8),...toc});
      continue;
    }
    if (topMatch[1] !== undefined) {
      flushList();
      const tbl = parseTable(topMatch[1],review.hasRunChanges(topMatch[1]),typography.tableDefaults,captions,xml => parseRunsInParagraph(xml, footnotesMap, endnotesMap, hyperlinkMap, counts, typography));
      if (tbl && tbl.type === "table") {
        const caption = pendingCaption ? pendingCaption.text : null;
        const table={...tbl,caption};
        captions.attach(table,pendingCaption?.candidate);
        pendingCaption = null;
        review.table(topMatch[1],tbl.id);
        blocks.push(table);
        counts.tables += 1;
      } else {
        flushCaption();
      }
      continue;
    }

    if (topMatch[0] === wordTableSeparator && blocks.at(-1)?.type === "table" && bodyXml.startsWith("<w:tbl>", topRegex.lastIndex)) continue;
    const pInner = topMatch[2] ?? "";
    const styleMatch = /<w:pStyle\b[^>]*\bw:val=["']([^"']+)["']/u.exec(pInner);
    const styleVal = styleMatch ? styleMatch[1]! : "";
    const resolvedStyle = styleVal ? stylesMap.get(styleVal) : undefined;
    const role = resolvedStyle?.standalone ?? academicRole(styleVal);
    const isTitle = role === "title" || styleVal === "Title" || resolvedStyle?.isTitle;
    const isCaptionStyle = role === "caption" || /^Caption$/iu.test(styleVal) || Boolean(resolvedStyle?.isCaption);
    // A generated title or plain caption has no editable range for Word review.
    const labelRole = isTitle ? "title" : isCaptionStyle ? "caption" : undefined;
    const reviewedLabel = labelRole && review.needsParagraph(topMatch[0]);
    const independent = reviewedLabel || resolvedStyle?.standalone || (isTitle && titleCount>1);
    if (reviewedLabel && !resolvedStyle?.standalone && !warnings.includes(wordLayoutFallbacks.reviewParagraphs.en))
      warnings.push(wordLayoutFallbacks.reviewParagraphs.en);
    const outlineMatch = /<w:outlineLvl\s+w:val="(\d+)"/u.exec(pInner);
    const numIdMatch = /<w:numId\s+w:val="([^"]+)"/u.exec(pInner);
    const isList = /<w:numPr>/u.test(pInner) && numIdMatch?.[1] !== "0";
    const section = sectPr.exec(pInner)?.[0];
    const fragments:ManuscriptInlineNode[][]=[];
    const boundariesInParagraph:ManuscriptBlockNode[]=[];
    const tail = parseRunsInParagraph(pInner, footnotesMap, endnotesMap, hyperlinkMap, counts, typography,
      (prior,drawing)=>{
        if (!drawing) {
          fragments.push(prior);
          boundariesInParagraph.push({id:"blk-"+randomUUID().slice(0,8),type:"page_break"});
          return true;
        }
        const layout=typography.paragraphLayout(pInner,styleVal,"body");
        const align=layout.align==="center" || layout.align==="right" ? layout.align : "left";
        let block:ManuscriptFigure|undefined;
        try { block=picture(drawing,align); }
        catch (error) {
          if (error instanceof RangeError && error.message==="manuscript_images_too_large")
            throw new DocxImportError("Embedded pictures exceed the manuscript size limit. Keep the original and reduce the picture sizes in a copy.");
        }
        if (!block) return false;
        fragments.push(prior);
        if (/<wp:anchor\b|<a:xfrm\b[^>]*(?:rot|flipH|flipV)=/u.test(drawing) || /<w:(?:t|hyperlink|footnoteReference|endnoteReference)\b/u.test(pInner))
          figureLayoutChanged=true;
        if (layout.paragraphFormat?.pageBreakBefore && !prior.length && !boundariesInParagraph.length) {
          boundariesInParagraph.push({id:"blk-"+randomUUID().slice(0,8),type:"page_break"});
          fragments.push([]);
        }
        figureCount++;
        boundariesInParagraph.push(block);
        return true;
      }, independent && !resolvedStyle?.standalone ? styleVal : undefined);
    const candidate=fragments.length || isTitle ? undefined : captions.paragraph(pInner,tail,isCaptionStyle);
    fragments.push(tail);
    for (const [part,inlineNodes] of fragments.entries()) {
      if (part) {
        flushList();
        flushCaption();
        blocks.push(boundariesInParagraph[part-1]!);
      }
      if (!inlineNodes.length && (section || fragments.length > 1)) continue;
      if (inlineNodes.length === 0) {
        // A blank body paragraph has its own paragraph mark. Layout carriers, fields
        // and embedded objects cannot be reconstructed from an empty text block.
        const normalStyle = independent || !!role || !styleVal || styleVal === "Normal" || styleVal === typography?.normalId;
        const plainMarkup = /^(?:\s|<\/?w:(?:pPr|rPr|r|t|pStyle|jc|ind|lang|spacing|keepNext|keepLines|pageBreakBefore|widowControl|tabs|tab)\b[^>]*>)*$/u;
        // A Word point thread can be the only content of an empty paragraph.
        // Strip only annotation markers and their nonprinting reference runs
        // for the blank-paragraph check. Parse the untouched original below.
        const body=/<w:commentReference\b/u.test(pInner) ? pInner
          .replace(/<w:commentRange(?:Start|End)\b[^>]*\/>/gu,"")
          .replace(/<w:r\b[^>]*>\s*(?:<w:rPr\b[^>]*>(?:\s|<w:[\w]+\b[^>]*\/>)*<\/w:rPr>\s*)?<w:commentReference\b[^>]*\/>\s*<\/w:r>/gu,"") : pInner;
        if (!normalStyle || !plainMarkup.test(body)) {
          omittedLayoutParagraph = true;
          continue;
        }
      }

      if (isTitle) {
        flushCaption();
        const titleText = inlineNodes.map((n) => (n.type === "text" ? n.text : "")).join("").trim();
        if (!inferredTitle && titleText && !resolvedStyle?.standalone) {
          inferredTitle = titleText.slice(0, 200);
        }
        if (!independent && titleCount===1 && titleText && titleText === inferredTitle && blocks.length === 0 && !includeTitleParagraph
            && inlineNodes.every(node => node.type === "text" && !node.href && !node.typography && !node.italic && !node.underline && node.bold===undefined)) {
          includeTitleParagraph = true;
          continue;
        }
      }

      const directHeadingNum = role?.startsWith("heading") ? role.slice(-1) : /^(?:Heading|标题\s*)([123])$/iu.exec(styleVal)?.[1]
        ?? (outlineMatch && ["0", "1", "2"].includes(outlineMatch[1]!) ? String(Number(outlineMatch[1]!) + 1) : null);
      const resolvedLevel = directHeadingNum ? (Number(directHeadingNum) as 1 | 2 | 3) : resolvedStyle?.headingLevel;
      if (isList && !resolvedLevel && !independent) {
        flushCaption();
        const numId = numIdMatch?.[1] ?? "";
        ordinaryLists.add(numId);
        if ((complexLists.has(numId) || /<w:ilvl\b[^>]*w:val="(?!0")/u.test(pInner)) && !warnings.includes(wordLayoutFallbacks.lists.en))
          warnings.push(wordLayoutFallbacks.lists.en);
        const ordered = numberingOrderedMap.has(numId)
          ? numberingOrderedMap.get(numId)!
          : numId === "2";
        if (pendingList && pendingList.ordered === ordered) {
          pendingList.items.push(inlineNodes);
        } else {
          flushList();
          pendingList = { ordered, items: [inlineNodes] };
        }
        continue;
      }

      flushList();

      const plainParagraphText = inlineNodes.map((n) => (n.type === "text" ? n.text : "")).join("").trim();
      if (!independent && isCaptionStyle && plainParagraphText.length > 0 &&
          inlineNodes.every(n=>n.type==="text" && !n.href && !n.typography && !n.italic && !n.underline && n.bold!==false && inlineNodes[0]?.type==="text" && n.bold===inlineNodes[0].bold)) {
        flushCaption();
        const previous=blocks.at(-1);
        const explicitBelow=/<w:keepNext\b[^>]*\bw:val=["'](?:false|off|0)["']/u.test(pInner);
        const nextTable=/^\s*<w:tbl\b/u.test(bodyXml.slice(topRegex.lastIndex,topRegex.lastIndex+128));
        const label=inlineNodes.map(n=>n.text).join("");
        if (previous?.type==="figure" && !previous.caption && (!nextTable || explicitBelow) &&
            label.length<=1000 && !/[\u0000-\u001f]/u.test(label)) {
          const figure={...previous,caption:label};
          captions.attach(figure,candidate);
          blocks[blocks.length-1]=figure;
        } else pendingCaption = { text: plainParagraphText, nodes: inlineNodes, ...(candidate && label===plainParagraphText && {candidate}) };
        continue;
      }

      flushCaption();

      const quote = role === "quote" || /^Quote$/iu.test(styleVal) || !!resolvedStyle?.isQuote;
      const paragraphRole = resolvedLevel ? `heading${resolvedLevel}` as const : quote ? "quote" : labelRole ?? role ?? "body";
      const {noIndent,align,paragraphFormat,numbering} = typography.paragraphLayout(pInner,styleVal,paragraphRole);
      // A native paragraph with no justification is left-aligned in Word. The
      // workstation defaults new titles and captions to center.
      const alignment = align ?? (labelRole && !resolvedStyle?.standalone && !academicRole(styleVal) ? "left" : undefined);
      const layout = {...(alignment && {align:alignment}),...(paragraphFormat && {paragraphFormat})};
      if (resolvedLevel) {
        if ((numbering && numbering!=="0") || (isList && !numbering)) {
          const id=numbering ?? "";
          const level=resolvedLevel-1;
          const linked=outlines.get(id)?.get(level);
          const direct=/<w:numPr\b[^>]*>([\s\S]*?)<\/w:numPr>/u.exec(pInner)?.[1];
          const override=direct && /<w:ilvl\b[^>]*w:val="(\d+)"/u.exec(direct)?.[1];
          outlineId ??= id;
          if (id!==outlineId || linked===undefined || resolvedLevel>previousLevel+1 ||
              (override!==undefined ? Number(override)!==level : linked!==styleVal && level!==0))
            incompatibleOutline=true;
          previousLevel=resolvedLevel;
          numberedHeadings.push(blocks.length);
        }
        blocks.push({
          id: `blk-${randomUUID().slice(0, 8)}`,
          type: "heading",
          level: resolvedLevel,
          ...layout,
          children: inlineNodes,
        });
        counts.headings += 1;
      } else if (quote) {
        blocks.push({
          id: `blk-${randomUUID().slice(0, 8)}`,
          type: "blockquote",
          ...layout,
          children: inlineNodes,
        });
        counts.blockquotes += 1;
      } else {
        blocks.push({
          id: `blk-${randomUUID().slice(0, 8)}`,
          type: "paragraph",
          firstLineIndent: !noIndent,
          ...(isParagraphStyleRole(paragraphRole) && paragraphRole !== "body" && {styleRole:paragraphRole}),
          ...layout,
          children: inlineNodes,
        });
        counts.paragraphs += 1;
      }
      if (fragments.length===1) {
        captions.bindParagraph(blocks.at(-1)!,pInner,candidate);
        review.paragraph(topMatch[0],{blockId:blocks.at(-1)!.id});
      }
    }
    if (section) {
      flushList();
      flushCaption();
      sectionXml.push(section);
      // Word can put the break in its own paragraph instead of ending a
      // text paragraph. Preserve its footprint, but keep our 1-twip table
      // carrier structural so repeated saves do not grow an empty line.
      const separate = fragments.length === 1 && !tail.length && topMatch[0].replace(section,"") !== wordTableSeparator;
      boundaries.push({position:blocks.length,separate});
      blocks.push({id:"blk-"+randomUUID().slice(0,8),type:"page_break"});
    }
  }
  sectionXml.push(sectPr.exec(bodyXml.slice(bodyEnd))?.[0] ?? "");
  flushList();
  flushCaption();
  // Do not partially renumber a document when the sequence is shared with a
  // regular list, has custom counters, or cannot be represented as one outline.
  if (numberedHeadings.length) {
    if (incompatibleOutline || ordinaryLists.has(outlineId!)) warnings.push(wordLayoutFallbacks.headingNumbers.en);
    else for (const index of numberedHeadings) {
      const block=blocks[index]!;
      if (block.type==="heading") blocks[index]={...block,paragraphFormat:{...block.paragraphFormat,headingNumbering:"decimal"}};
    }
  }
  // If some cached rows have no representable heading, re-read just once
  // using the normal static-field path. Keep all other TOCs live.
  if (!keepStatic && cached.size) {
    const unmatched = new Set<number>();
    const ranges = new Map<string,number>();
    for (const [position,{rows,offset}] of cached) {
      const settings=contents.get(position)!;
      const key=settings.minLevel+"-"+settings.maxLevel;
      const available=ranges.get(key) ?? manuscriptTocEntries(blocks,settings).length;
      ranges.set(key,available);
      if (available<rows) unmatched.add(offset);
    }
    if (unmatched.size) return importDocxParts(entries,unmatched);
  }
  verifyNoteAnchors(bodyMatch[1]!, counts);
  if (references.size) {
    try { manuscriptNoteTargets(blocks); } catch { throw new UnsupportedNoteStructure(); }
    let resolved = 0;
    for (const block of blocks) for (const run of manuscriptBlockRuns(block)) {
      if (run.type === "footnote" && run.referenceTo) resolved++;
    }
    if (resolved !== references.size) throw new UnsupportedNoteStructure();
  }
  if (/<w:docGrid\b/u.test(bodyXml) && /<w:snapToGrid\b[^>]*w:val=["'](?:false|off|0)["']/u.test(bodyXml))
    warnings.push(wordLayoutFallbacks.grid.en);
  if ((documentXml.match(/<w:(?:drawing|pict)\b/gu)?.length ?? 0)>figureCount)
    warnings.push(wordLayoutFallbacks.images.en);
  if (blocks.some(block=>block.type==="table" && block.research)) warnings.push(wordLayoutFallbacks.researchSources.en);
  if (stylesXml && /<w:cantSplit\b/u.test(stylesXml) &&
      blocks.some(block=>block.type==="table" && block.tableFormat?.cantSplitRows?.includes(null))) {
    warnings.push(wordLayoutFallbacks.rowPagination.en);
  }
  if (cropped) warnings.push(wordLayoutFallbacks.croppedPictures.en);
  if (figureLayoutChanged) warnings.push(wordLayoutFallbacks.figureLayout.en);
  if (figureCount && Buffer.byteLength(JSON.stringify(blocks))>MAX_MANUSCRIPT_BYTES)
    throw new DocxImportError("Document with pictures exceeds the manuscript size limit. Keep the original and reduce the picture sizes in a copy.");
  if (omittedLayoutParagraph) warnings.push("Paragraphs containing only unsupported formatting or objects were omitted.");

  const layout=readPaperLayout(sectionXml, boundaries, blocks, warnings, entries, runningParts, inferredTitle ?? "", typography.paragraphAlignment);
  const compat = /<w:compat\b[^>]*>([\s\S]*?)<\/w:compat>/u.exec(wordSettings)?.[1] ?? "";
  const tableHeight = /<w:adjustLineHeightInTable\b[^>]*>/u.exec(compat)?.[0];
  const adjustLineHeightInTable = !!tableHeight && !/\bw:val\s*=\s*["'](?:0|off|false)["']/u.test(tableHeight);
  const balance = /<w:balanceSingleByteDoubleByteWidth\b[^>]*>/u.exec(compat)?.[0];
  const balanceValue = balance && /\bw:val\s*=\s*["']([^"']*)["']/u.exec(balance)?.[1];
  const balanceSingleByteDoubleByteWidth = !balance ? undefined :
    balanceValue===undefined || /^(?:1|on|true)$/u.test(balanceValue) ? true :
    /^(?:0|off|false)$/u.test(balanceValue) ? false : undefined;
  const footnoteNumberFormat = counts.footnotes && readNoteNumbering("footnote",wordSettings,sectionXml,warnings);
  const endnoteNumberFormat = counts.endnotes && readNoteNumbering("endnote",wordSettings,sectionXml,warnings);
  if (captions.finish(blocks)) warnings.push(wordLayoutFallbacks.fields.en);
  if (captions.lostBookmarks(nativeBookmarks.values())) warnings.push(wordLayoutFallbacks.bookmarks.en);
  const physicalCount=blocks.length;
  const wordReview=review.finish(blocks,warnings,bodyWarnings);
  counts.paragraphs-=physicalCount-blocks.length;
  return {
    inferredTitle,
    document: {
      ...(wordReview && {wordReview}),
      schemaVersion: 1,
      pageSettings: { ...DEFAULT_MANUSCRIPT_PAGE_SETTINGS, ...typography?.settings,
        ...(adjustLineHeightInTable && {adjustLineHeightInTable}),
        ...(balanceSingleByteDoubleByteWidth!==undefined && {balanceSingleByteDoubleByteWidth}),
        ...(noteLineSpacing && {noteLineSpacing}),
        ...(footnoteNumberFormat && footnoteNumberFormat !== "decimal" && {footnoteNumberFormat}),
        ...(endnoteNumberFormat && endnoteNumberFormat !== "decimal" && {endnoteNumberFormat}),
        ...(wordTrackRevisions && {wordTrackRevisions}), ...(!includeTitleParagraph && {includeTitleParagraph:false}), ...layout },
      blocks,
    },
    fidelityReport: {
      preserved: {...counts,...(wordReview?.comments.length && {comments:wordReview.comments.length}),
        ...(wordReview?.revisions.length && {revisions:wordReview.revisions.length}),...(contents.size && {tablesOfContents:contents.size}),...(figureCount && {figures:figureCount})},
      warnings,
    },
  };
}
