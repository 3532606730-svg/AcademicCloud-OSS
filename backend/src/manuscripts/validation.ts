import { RESEARCH_TABLE_LIMITS, BODY_TABLE_LIMITS, MAX_MANUSCRIPT_BLOCKS, MAX_MANUSCRIPT_RUNS, bindReviewCells, validWordReview, remapWordReview, validResearchMetadata, validManuscriptFigure, validManuscriptTocSettings, validParagraphFormat, patchParagraphFormat, type ParagraphFormat, academicStyleRoles, isParagraphStyleRole, validAcademicStyles, validDefaultLanguages, type AcademicStyles, validTypography, manuscriptBlockRuns, manuscriptCellText, manuscriptNoteTargets, validManuscriptTableGrid } from "@academiccloud/compute-contracts/manuscript-types";
import {isNoteNumberFormat, isLineGridPitch, isPageColumns, isSectionSettings, pageGeometry, resolveSectionSettings, type SectionSettings, type PageColumns, fontFace, isRunningContent, runningLineKeys, type RunningContent, isParagraphSpacing, isPaperSize, isPageMargins, isRunningElements, paperSize, standardMargins} from "@academiccloud/compute-contracts/manuscript-page-layout";
import {
  DEFAULT_MANUSCRIPT_PAGE_SETTINGS,
  EVIDENCE_KINDS,
  MANUSCRIPT_CITATION_STYLES,
  MANUSCRIPT_TYPES,
  RESEARCH_PROJECT_STATUSES,
  type EvidenceKind,
  type FilelessBibliographyInput,
  type ManuscriptBlockNode,
  type ManuscriptCitationStyle,
  type ManuscriptDocumentV1,
  type ManuscriptFootnoteRun,
  type ManuscriptFootnoteSourceLink,
  type ManuscriptInlineNode,
  type ManuscriptPageSettings,
  type ManuscriptTextAlign,
  type ManuscriptType,
  type ResearchProjectStatus,
} from "../contracts/manuscripts.js";
import type { NormalizedCslItem } from "../citation/citation.js";
import { readCaptionNumber, readCaptionReference, refreshCaptionNumbers } from "@academiccloud/compute-contracts/manuscript-types";

function checkedCaption<T>(read:()=>T):T {
  try { return read(); }
  catch { throw new ManuscriptError("invalid_input","invalid_caption_number"); }
}

import { footnoteLayoutText, isNoteMarkers, validFootnoteLayout, validNoteFormat, validTableFormat } from "@academiccloud/compute-contracts/manuscript-footnote-layout";

import type { RefusalReason } from "../research-agent/refusal-reasons.js";

export type ManuscriptErrorCode =
  | "not_found"
  | "invalid_input"
  | "conflict"
  | "payload_too_large"
  | "docx_import_failed"
  | "unsupported_note_layout";

export class ManuscriptError extends Error {
  constructor(
    readonly code: ManuscriptErrorCode,
    message?: string,
    options?: ErrorOptions & { reason?: RefusalReason },
  ) {
    super(message ?? code, options);
    this.name = "ManuscriptError";
    this.reason = options?.reason;
  }
  /** The rule a proposed change broke, for the model that proposed it. */
  readonly reason: RefusalReason | undefined;
}

export { CITATION_STYLE_TO_CSL } from "../contracts/manuscripts.js";

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

export function normalizeShortText(value: unknown, maxLen: number, required = true): string {
  if (typeof value !== "string") {
    if (!required && (value === undefined || value === null)) return "";
    throw new ManuscriptError("invalid_input", "expected string");
  }
  const normalized = value.normalize("NFC").trim();
  if (required && normalized.length === 0) {
    throw new ManuscriptError("invalid_input", "required text is empty");
  }
  if (normalized.length > maxLen || CONTROL_CHARS.test(normalized)) {
    throw new ManuscriptError("invalid_input", "text exceeds limits or contains control chars");
  }
  return normalized;
}

export function normalizeLongText(value: unknown, maxLen: number): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new ManuscriptError("invalid_input", "expected string");
  const normalized = value.replace(/\r\n?/gu, "\n");
  if (normalized.length > maxLen || CONTROL_CHARS.test(normalized)) {
    throw new ManuscriptError("invalid_input", "long text exceeds limits or contains control chars");
  }
  return normalized;
}

export function normalizeProjectStatus(value: unknown): ResearchProjectStatus {
  if (typeof value !== "string" || !(RESEARCH_PROJECT_STATUSES as readonly string[]).includes(value)) {
    throw new ManuscriptError("invalid_input", "invalid project status");
  }
  return value as ResearchProjectStatus;
}

export function normalizeEvidenceKind(value: unknown): EvidenceKind {
  if (typeof value !== "string" || !(EVIDENCE_KINDS as readonly string[]).includes(value)) {
    throw new ManuscriptError("invalid_input", "invalid evidence kind");
  }
  return value as EvidenceKind;
}

export function normalizeManuscriptType(value: unknown): ManuscriptType {
  if (typeof value !== "string" || !(MANUSCRIPT_TYPES as readonly string[]).includes(value)) {
    throw new ManuscriptError("invalid_input", "invalid manuscript type");
  }
  return value as ManuscriptType;
}

export function normalizeCitationStyle(value: unknown): ManuscriptCitationStyle {
  if (typeof value !== "string" || !(MANUSCRIPT_CITATION_STYLES as readonly string[]).includes(value)) {
    throw new ManuscriptError("invalid_input", "invalid citation style");
  }
  return value as ManuscriptCitationStyle;
}

const VALID_FILELESS_TYPES = new Set([
  "book",
  "article-journal",
  "chapter",
  "thesis",
  "manuscript",
  "classic",
  "webpage",
  "document",
]);

export function normalizeFilelessBibliography(value: unknown): FilelessBibliographyInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ManuscriptError("invalid_input", "invalid bibliography object");
  }
  const raw = value as Record<string, unknown>;
  const title = normalizeShortText(raw.title, 400, true);
  let authors: string[] = [];
  if (Array.isArray(raw.authors)) {
    authors = raw.authors
      .slice(0, 32)
      .map((a) => normalizeShortText(a, 160, false))
      .filter((a) => a.length > 0);
  }
  const opt = (v: unknown, max: number): string | null => {
    if (v === undefined || v === null || v === "") return null;
    return normalizeShortText(v, max, false) || null;
  };
  const itemTypeRaw = opt(raw.itemType, 40);
  const itemType: NonNullable<FilelessBibliographyInput["itemType"]> =
    itemTypeRaw && VALID_FILELESS_TYPES.has(itemTypeRaw)
      ? (itemTypeRaw as NonNullable<FilelessBibliographyInput["itemType"]>)
      : "book";
  return {
    title,
    authors,
    year: opt(raw.year, 40),
    containerTitle: opt(raw.containerTitle, 300),
    publisher: opt(raw.publisher, 240),
    volume: opt(raw.volume, 64),
    issue: opt(raw.issue, 64),
    pages: opt(raw.pages, 64),
    doi: opt(raw.doi, 65536),
    isbn: opt(raw.isbn, 64),
    url: opt(raw.url, 65536),
    itemType,
  };
}

export function filelessToCslItem(id: string, bib: FilelessBibliographyInput): NormalizedCslItem {
  const isCjk = /\p{Script=Han}/u.test(bib.title) || bib.authors.some((a) => /\p{Script=Han}/u.test(a));
  const author = bib.authors.map((name) => {
    if (/\p{Script=Han}/u.test(name) || isCjk) return { literal: name };
    const comma = name.indexOf(",");
    if (comma > 0) {
      return { family: name.slice(0, comma).trim(), given: name.slice(comma + 1).trim() };
    }
    const parts = name.trim().split(/\s+/u);
    if (parts.length < 2) return { literal: name };
    return { family: parts.at(-1)!, given: parts.slice(0, -1).join(" ") };
  });
  let issued: NormalizedCslItem["issued"];
  if (bib.year) {
    const yearMatch = /^(-?\d{1,4})/u.exec(bib.year.trim());
    issued = yearMatch ? { "date-parts": [[Number(yearMatch[1])]] } : { raw: bib.year };
  }
  const item: NormalizedCslItem = {
    id,
    type: bib.itemType ?? "book",
    title: bib.title,
    "title-short": bib.title,
    language: isCjk ? "zh-CN" : "en-US",
  };
  if (author.length > 0) item.author = author;
  if (bib.publisher) item.publisher = bib.publisher;
  if (bib.containerTitle) item["container-title"] = bib.containerTitle;
  if (bib.volume) item.volume = bib.volume;
  if (bib.issue) item.issue = bib.issue;
  if (bib.pages) item.page = bib.pages;
  if (bib.isbn) item.ISBN = bib.isbn;
  if (bib.url) item.URL = bib.url;
  if (bib.doi) item.DOI = bib.doi;
  if (issued) item.issued = issued;
  if (bib.doi) item.note = `DOI: ${bib.doi}`;
  return item;
}

const VALID_ALIGNS = new Set<ManuscriptTextAlign>(["left", "center", "right", "justify"]);

function normalizeSourceLink(raw: unknown): ManuscriptFootnoteSourceLink | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ManuscriptError("invalid_input", "invalid footnote sourceLink");
  }
  const r = raw as Record<string, unknown>;
  const optId = (v: unknown) => (typeof v === "string" && v.trim().length > 0 ? v.trim().slice(0, 128) : null);
  const page =
    typeof r.physicalPage === "number" && Number.isInteger(r.physicalPage) && r.physicalPage >= 1 && r.physicalPage <= 1_000_000
      ? r.physicalPage
      : null;
  return {
    projectSourceId: optId(r.projectSourceId),
    evidenceCardId: optId(r.evidenceCardId),
    libraryId: optId(r.libraryId),
    fileId: optId(r.fileId),
    sourceId: optId(r.sourceId),
    physicalPage: page,
    locator: typeof r.locator === "string" && r.locator.trim() ? r.locator.trim().slice(0, 200) : null,
    citationLabel: typeof r.citationLabel === "string" && r.citationLabel.trim() ? r.citationLabel.trim().slice(0, 400) : null,
  };
}

function normalizeInlineNodes(raw: unknown, prior: ReadonlyMap<string, ManuscriptFootnoteRun>): ManuscriptInlineNode[] {
  if (!Array.isArray(raw)) throw new ManuscriptError("invalid_input", "inline children must be an array");
  if (raw.length > MAX_MANUSCRIPT_RUNS) throw new ManuscriptError("payload_too_large", "too many inline nodes in block");
  const out: ManuscriptInlineNode[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new ManuscriptError("invalid_input", "invalid inline node");
    }
    const n = item as Record<string, unknown>;
    if (n.type === "text") {
      const text = normalizeLongText(n.text ?? "", 200_000);
      if (n.typography !== undefined && !validTypography(n.typography)) {
        throw new ManuscriptError("invalid_input", "invalid text typography");
      }
      const href = typeof n.href === "string" && /^https?:\/\//iu.test(n.href) ? n.href.slice(0, 600) : undefined;
      out.push({
        type: "text",
        text,
        ...(n.captionReference !== undefined && {captionReference:checkedCaption(()=>readCaptionReference(n.captionReference))}),
        ...(n.captionSequence !== undefined && {captionSequence:checkedCaption(()=>readCaptionNumber(n.captionSequence))}),
        ...(n.textBookmark !== undefined && {textBookmark:checkedCaption(()=>readCaptionReference({bookmark:n.textBookmark}).bookmark)}),
        ...(typeof n.bold === "boolean" && { bold: n.bold }),
        ...(n.italic === true ? { italic: true } : {}),
        ...(n.underline === true ? { underline: true } : {}),
        // Approval payloads sort keys. Keep the normalized content digest identical at commit.
        ...(n.typography && { typography: Object.fromEntries(Object.entries(n.typography).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)) }),
        ...(href ? { href } : {}),
      });
    } else if (n.type === "footnote") {
      const id = normalizeShortText(n.id, 64, true);
      const text = normalizeLongText(n.text ?? "", 20_000);
      const sourceLink = normalizeSourceLink(n.sourceLink);
      const previous = prior.get(id);
      const referenceTo = n.referenceTo === undefined ? previous?.referenceTo : normalizeShortText(n.referenceTo, 64);
      const lockedReferenceText = n.lockedReferenceText === undefined ? previous?.lockedReferenceText : n.lockedReferenceText;
      const noteBookmark = n.noteBookmark === undefined ? previous?.noteBookmark : n.noteBookmark;
      if (noteBookmark!==undefined && typeof noteBookmark!=="string")
        throw new ManuscriptError("invalid_input", "invalid note bookmark");
      if (lockedReferenceText !== undefined && typeof lockedReferenceText !== "string") {
        throw new ManuscriptError("invalid_input", "invalid locked note reference");
      }
      const noteFormat = n.noteFormat === undefined ? previous?.noteFormat : n.noteFormat;
      if (noteFormat !== undefined && !validNoteFormat(noteFormat)) throw new ManuscriptError("invalid_input","invalid note formatting");
      if (referenceTo && (n.text !== "" || n.layout !== undefined || n.sourceLink != null || noteFormat)) {
        throw new ManuscriptError("invalid_input", "a note reference cannot own note content");
      }
      if (n.layout === undefined && previous?.layout && previous.text !== text) {
        throw new ManuscriptError("conflict", "updated note text must retain its paragraphs and cells");
      }
      const placement = n.placement === undefined ? previous?.placement : n.placement;
      const paragraphStyle = n.paragraphStyle ?? previous?.paragraphStyle;
      const marks = n.markers ?? previous?.markers;
      if (marks !== undefined && !isNoteMarkers(marks)) throw new ManuscriptError("invalid_input","invalid note marker formatting");
      if (paragraphStyle !== undefined && paragraphStyle !== "body") throw new ManuscriptError("invalid_input", "invalid note paragraph style");
      if (placement !== undefined && placement !== "footnote" && placement !== "endnote") {
        throw new ManuscriptError("invalid_input", "invalid note placement");
      }
      const suppliedLayout = n.layout === undefined ? previous?.layout : n.layout;
      if (suppliedLayout !== undefined && (!validFootnoteLayout(suppliedLayout) || footnoteLayoutText(suppliedLayout) !== text)) {
        throw new ManuscriptError("invalid_input", "footnote text and structure must agree");
      }
      let layout = suppliedLayout;
      if (n.layout !== undefined && layout && previous?.layout) {
        const previousBlocks = previous.layout;
        if (previousBlocks.some((block, index) => block.links && !suppliedLayout?.[index]?.links)) {
          throw new ManuscriptError("conflict", "edited note must retain linked labels");
        }
        layout = layout.map((block, index) => {
          const old = previousBlocks[index];
          if (block.type !== "table" || old?.type !== "table") return block;
          // Older editors return text and cell boundaries without the optional grid dimensions.
          const sameCells = block.rows.length === old.rows.length && block.rows.every((row, r) => row.length === old.rows[r]?.length);
          if (old.tableFormat && !block.tableFormat && sameCells) block = {...block,tableFormat:old.tableFormat};
          if (!old.columnWidthsTwips) return block;
          if (old.columnSpans && !block.columnSpans) {
            if (!sameCells || (block.columnWidthsTwips && block.columnWidthsTwips.length !== old.columnWidthsTwips.length))
              throw new ManuscriptError("conflict", "merged note cells require the original table grid");
            return {...block, columnWidthsTwips:block.columnWidthsTwips ?? old.columnWidthsTwips, columnSpans:old.columnSpans};
          }
          return sameCells && !block.columnWidthsTwips ? {...block, columnWidthsTwips:old.columnWidthsTwips} : block;
        });
      }
      out.push({ type: "footnote", id, text, ...(referenceTo && {referenceTo}), ...(placement === "endnote" ? {placement} : {}), ...(paragraphStyle ? {paragraphStyle} : {}),
        ...(lockedReferenceText !== undefined && {lockedReferenceText}),
        ...(noteBookmark !== undefined && {noteBookmark}),
        ...(noteFormat && {noteFormat}), ...(marks && {markers:{reference:marks.reference,label:marks.label,separator:marks.separator}}),
        ...(layout !== undefined ? {layout} : {}), ...(sourceLink ? { sourceLink } : {}) });
    } else {
      throw new ManuscriptError("invalid_input", "unsupported inline node type");
    }
  }
  return out;
}

// Canonical ordering keeps the reviewed document digest stable after the proposal is serialized.
function normalizeRunningContent(value: unknown): RunningContent | undefined {
  if (value === undefined) return;
  if (!isRunningContent(value)) throw new ManuscriptError("invalid_input", "invalid header or footer content");
  if (!Object.keys(value).length) return;
  const content: RunningContent = {};
  for (const key of runningLineKeys) {
    const line = value[key];
    if (!line) continue;
    const {fontSizePt,color,bottomBorder:b}=line.format ?? {};
    const format={...(fontSizePt && {fontSizePt}),...(color && {color}),
      ...(b && {bottomBorder:{widthEighths:b.widthEighths,spacePt:b.spacePt,color:b.color}})};
    content[key] = {align:line.align, parts:line.parts.map(part => typeof part === "string" ? part : {field:part.field}),
      ...(Object.keys(format).length && {format})};
  }
  if (value.start !== undefined) content.start = value.start;
  if (value.numberFormat !== undefined) content.numberFormat = value.numberFormat;
  return content;
}

function normalizedColumns({count, space, separator, custom}: PageColumns): PageColumns {
  return {count, space, separator, ...(custom && {custom:custom.map(({width,space})=>({width,space}))})};
}

function normalizeSection(value: unknown): SectionSettings | undefined {
  if (value == null) return;
  if (!isSectionSettings(value)) throw new ManuscriptError("invalid_input", "invalid section settings");
  const {kind, pageSize, margins, columns, runningElements} = value;
  const runningContent = normalizeRunningContent(value.runningContent);
  return {
    kind,
    ...(pageSize && {pageSize:typeof pageSize === "string" ? pageSize : paperSize(pageSize.width,pageSize.height)}),
    ...(margins && {margins:{top:margins.top,right:margins.right,bottom:margins.bottom,left:margins.left,
      header:margins.header,footer:margins.footer,gutter:margins.gutter}}),
    ...(columns && {columns:normalizedColumns(columns)}),
    ...(value.separateMark && {separateMark:true}),
    ...(value.lineGridPitch !== undefined && {lineGridPitch:value.lineGridPitch}),
    ...(runningElements && {runningElements:{header:runningElements.header,footer:runningElements.footer,
      differentFirstPage:runningElements.differentFirstPage}}),
    ...(runningContent && {runningContent}),
  };
}

// Proposals are persisted in sorted key order. Manual saves and confirmed edits must hash identically.
function normalizeParagraphFormat(value: unknown, heading: boolean): ParagraphFormat | undefined {
  if (value === undefined) return;
  if (!validParagraphFormat(value)) throw new ManuscriptError("invalid_input", "invalid paragraph format");
  // Demoted headings can carry their old layout, including from a legacy save.
  const keys = Object.keys(value).filter(key => heading || key !== "headingNumbering");
  if (!keys.length) return;
  return Object.fromEntries(keys.sort().map(key => [key, key === "tabs"
    ? value.tabs?.map(({pos,align,leader}) => ({pos,align,...(leader && {leader})}))
    : value[key as keyof ParagraphFormat]]));
}

export function normalizeManuscriptDocument(value: unknown, previous?: ManuscriptDocumentV1): ManuscriptDocumentV1 {
  const prior = new Map<string, ManuscriptFootnoteRun>();
  const priorParagraphs = new Map<string,Extract<ManuscriptBlockNode,{type:"paragraph"|"heading"|"blockquote"}>>();
  const priorSections = new Map<string, SectionSettings>();
  const priorTables = new Map<string, Extract<ManuscriptBlockNode, { type: "table" }>>();
  for (const block of previous?.blocks ?? []) {
    if ("children" in block) priorParagraphs.set(block.id,block);
    if (block.type === "page_break" && block.section) priorSections.set(block.id, block.section);
    if (block.type === "table") priorTables.set(block.id, block);
    for (const node of manuscriptBlockRuns(block)) {
      if (node.type === "footnote") prior.set(node.id, node);
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ManuscriptError("invalid_input", "manuscript content must be an object");
  }
  const raw = value as Record<string, unknown>;
  if (raw.schemaVersion !== 1) {
    throw new ManuscriptError("invalid_input", "unsupported manuscript schemaVersion");
  }
  const psRaw = (typeof raw.pageSettings === "object" && raw.pageSettings !== null ? raw.pageSettings : {}) as Record<string, unknown>;
  const size = psRaw.pageSize ?? previous?.pageSettings.pageSize ?? DEFAULT_MANUSCRIPT_PAGE_SETTINGS.pageSize;
  if (!isPaperSize(size)) throw new ManuscriptError("invalid_input", "invalid paper dimensions");
  const margins = psRaw.margins ?? previous?.pageSettings.margins;
  const resolvedMargins = margins ?? standardMargins;
  if (!isPageMargins(resolvedMargins, size)) throw new ManuscriptError("invalid_input", "invalid page margins");
  const {top, right, bottom, left, header, footer, gutter} = resolvedMargins;
  const defaultLanguages = psRaw.defaultLanguages === undefined ? previous?.pageSettings.defaultLanguages : psRaw.defaultLanguages;
  if (defaultLanguages !== undefined && !validDefaultLanguages(defaultLanguages))
    throw new ManuscriptError("invalid_input", "invalid default languages");
  const latinFontFamily = fontFace(psRaw.latinFontFamily ?? previous?.pageSettings.latinFontFamily);
  const spacing = psRaw.paragraphSpacing ?? previous?.pageSettings.paragraphSpacing;
  const lineGridPitch = psRaw.lineGridPitch ?? previous?.pageSettings.lineGridPitch;
  if (lineGridPitch !== undefined && !isLineGridPitch(lineGridPitch)) throw new ManuscriptError("invalid_input","invalid document line grid");
  const columns = psRaw.columns === undefined ? previous?.pageSettings.columns : psRaw.columns;
  if (columns !== undefined && !isPageColumns(columns)) throw new ManuscriptError("invalid_input", "invalid page columns");
  const running = psRaw.runningElements ?? previous?.pageSettings.runningElements;
  const runningContent = normalizeRunningContent(psRaw.runningContent === undefined
    ? previous?.pageSettings.runningContent : psRaw.runningContent);
  if (running !== undefined && !isRunningElements(running)) throw new ManuscriptError("invalid_input","invalid running header or footer");
  if (spacing !== undefined && !isParagraphSpacing(spacing)) throw new ManuscriptError("invalid_input", "invalid paragraph spacing");
  const footnoteNumberFormat = psRaw.footnoteNumberFormat === undefined ? previous?.pageSettings.footnoteNumberFormat : psRaw.footnoteNumberFormat;
  const endnoteNumberFormat = psRaw.endnoteNumberFormat === undefined ? previous?.pageSettings.endnoteNumberFormat : psRaw.endnoteNumberFormat;
  if ((footnoteNumberFormat !== undefined && !isNoteNumberFormat(footnoteNumberFormat)) ||
      (endnoteNumberFormat !== undefined && !isNoteNumberFormat(endnoteNumberFormat))) throw new ManuscriptError("invalid_input","invalid note numbering");
  const noteLineSpacing = psRaw.noteLineSpacing ?? previous?.pageSettings.noteLineSpacing;
  if (noteLineSpacing !== undefined && noteLineSpacing !== "inherit" &&
      !(typeof noteLineSpacing === "number" && noteLineSpacing >= 1 && noteLineSpacing <= 3)) {
    throw new ManuscriptError("invalid_input", "invalid note line spacing");
  }
  // Draft saves contain complete styles. An older client omits the field, while {} explicitly resets all roles.
  const styles = psRaw.academicStyles === undefined ? previous?.pageSettings.academicStyles : psRaw.academicStyles;
  if (styles !== undefined && !validAcademicStyles(styles)) throw new ManuscriptError("invalid_input", "invalid academic styles");
  const academicStyles: AcademicStyles = {};
  for (const role of academicStyleRoles) {
    const style = styles?.[role];
    if (!style || !Object.keys(style).length) continue;
    const { fontFamily, latinFontFamily, fontSizePt, lineSpacing, paragraphSpacing } = style;
    academicStyles[role] = {
      ...(style.color && {color:style.color}),
      ...(style.bold !== undefined && {bold:style.bold}),
      ...(fontFamily && {fontFamily}), ...(latinFontFamily && {latinFontFamily}),
      ...(fontSizePt && {fontSizePt}), ...(lineSpacing && {lineSpacing}),
      ...(paragraphSpacing && {paragraphSpacing:{before:paragraphSpacing.before, after:paragraphSpacing.after}}),
    };
  }
  const balanceSingleByteDoubleByteWidth = psRaw.balanceSingleByteDoubleByteWidth ?? previous?.pageSettings.balanceSingleByteDoubleByteWidth;
  if (balanceSingleByteDoubleByteWidth!==undefined && typeof balanceSingleByteDoubleByteWidth!=="boolean") {
    throw new ManuscriptError("invalid_input", "invalid balanceSingleByteDoubleByteWidth");
  }
  const pageSettings: ManuscriptPageSettings = {
    ...(defaultLanguages && {defaultLanguages:{...defaultLanguages}}),
    ...(Object.keys(academicStyles).length && {academicStyles}),
    ...(columns && {columns:normalizedColumns(columns)}),
    ...(lineGridPitch !== undefined && {lineGridPitch}),
    ...(footnoteNumberFormat && {footnoteNumberFormat}),
    ...(endnoteNumberFormat && {endnoteNumberFormat}),
    ...(noteLineSpacing !== undefined && {noteLineSpacing}),
    pageSize: typeof size === "string" ? size : paperSize(size.width, size.height),
    ...(margins && {margins: {top, right, bottom, left, header, footer, gutter}}),
    ...(spacing && {paragraphSpacing:{before:spacing.before, after:spacing.after}}),
    ...(latinFontFamily && {latinFontFamily}),
    ...(runningContent && {runningContent}),
    ...(running && {runningElements:{header:running.header,footer:running.footer,differentFirstPage:running.differentFirstPage}}),
    ...((psRaw.wordTrackRevisions ?? previous?.pageSettings.wordTrackRevisions) === true && {wordTrackRevisions:true}),
    ...((psRaw.adjustLineHeightInTable ?? previous?.pageSettings.adjustLineHeightInTable) === true && {adjustLineHeightInTable:true}),
    ...(balanceSingleByteDoubleByteWidth!==undefined && {balanceSingleByteDoubleByteWidth}),
    ...((psRaw.includeTitleParagraph ?? previous?.pageSettings.includeTitleParagraph) === false && {includeTitleParagraph:false}),
    ...((psRaw.widowControl ?? previous?.pageSettings.widowControl) === false && {widowControl:false}),
    fontFamily:
      typeof psRaw.fontFamily === "string" && psRaw.fontFamily.trim().length > 0
        ? psRaw.fontFamily.trim().slice(0, 64)
        : DEFAULT_MANUSCRIPT_PAGE_SETTINGS.fontFamily,
    fontSizePt:
      typeof psRaw.fontSizePt === "number" && psRaw.fontSizePt >= 8 && psRaw.fontSizePt <= 24
        ? psRaw.fontSizePt
        : DEFAULT_MANUSCRIPT_PAGE_SETTINGS.fontSizePt,
    lineSpacing:
      typeof psRaw.lineSpacing === "number" && psRaw.lineSpacing >= 1 && psRaw.lineSpacing <= 3
        ? psRaw.lineSpacing
        : DEFAULT_MANUSCRIPT_PAGE_SETTINGS.lineSpacing,
    firstLineIndentChars:
      typeof psRaw.firstLineIndentChars === "number" && psRaw.firstLineIndentChars >= 0 && psRaw.firstLineIndentChars <= 8
        ? Math.round(psRaw.firstLineIndentChars * 100) / 100
        : DEFAULT_MANUSCRIPT_PAGE_SETTINGS.firstLineIndentChars,
  };

  if (!Array.isArray(raw.blocks)) throw new ManuscriptError("invalid_input", "blocks must be an array");
  if (raw.blocks.length > MAX_MANUSCRIPT_BLOCKS) throw new ManuscriptError("payload_too_large", "too many blocks");

  let blocks: ManuscriptBlockNode[] = [];
  for (const bRaw of raw.blocks) {
    if (typeof bRaw !== "object" || bRaw === null || Array.isArray(bRaw)) {
      throw new ManuscriptError("invalid_input", "invalid block");
    }
    const b = bRaw as Record<string, unknown>;
    const id = normalizeShortText(b.id, 64, true);
    const priorParagraph = priorParagraphs.get(id);
    const alignment = b.align === undefined && b.paragraphFormat === undefined && b.type === "blockquote" && priorParagraph?.type === "blockquote"
      ? priorParagraph.align : b.align;
    const align = typeof alignment === "string" && VALID_ALIGNS.has(alignment as ManuscriptTextAlign)
      ? alignment as ManuscriptTextAlign : undefined;
    if (b.paragraphFormat !== undefined && b.type !== "paragraph" && b.type !== "heading" && b.type !== "blockquote") {
      throw new ManuscriptError("invalid_input", "this block does not support paragraph formatting");
    }
    let local = b.paragraphFormat;
    if (local === undefined && priorParagraph?.paragraphFormat) {
      // Legacy clients omit direct formatting. A change to their indentation toggle must still take effect.
      local = b.type === "paragraph" && priorParagraph.type === "paragraph" && typeof b.firstLineIndent === "boolean" &&
        b.firstLineIndent !== priorParagraph.firstLineIndent
        ? patchParagraphFormat(priorParagraph.paragraphFormat,{firstLine:null}) : priorParagraph.paragraphFormat;
    }
    const paragraphFormat = normalizeParagraphFormat(local,b.type === "heading");
    const layout = { ...(align && {align}), ...(paragraphFormat && {paragraphFormat}) };

    if (b.type !== "page_break" && b.section !== undefined) throw new ManuscriptError("invalid_input", "only a page break may start a section");
    const role = b.styleRole;
    if (role !== undefined && (b.type !== "paragraph" || !isParagraphStyleRole(role))) {
      throw new ManuscriptError("invalid_input", "invalid paragraph style role");
    }
    switch (b.type) {
      case "heading": {
        const level = b.level === 1 || b.level === 2 || b.level === 3 ? b.level : 1;
        blocks.push({
          id,
          type: "heading",
          level,
          ...layout,
          children: normalizeInlineNodes(b.children, prior),
        });
        break;
      }
      case "paragraph": {
        blocks.push({
          id,
          type: "paragraph",
          ...(role !== undefined && role !== "body" && {styleRole:role}),
          ...layout,
          ...(typeof b.firstLineIndent === "boolean" ? { firstLineIndent: b.firstLineIndent } : {}),
          children: normalizeInlineNodes(b.children, prior),
        });
        break;
      }
      case "blockquote": {
        blocks.push({
          id,
          type: "blockquote",
          ...layout,
          children: normalizeInlineNodes(b.children, prior),
        });
        break;
      }
      case "list": {
        if (!Array.isArray(b.items) || b.items.length > 500) {
          throw new ManuscriptError("invalid_input", "invalid list items");
        }
        blocks.push({
          id,
          type: "list",
          ordered: b.ordered === true,
          items: b.items.map((item) => normalizeInlineNodes(item, prior)),
        });
        break;
      }
      case "table": {
        const limits = b.research ? RESEARCH_TABLE_LIMITS : BODY_TABLE_LIMITS;
        if (!Array.isArray(b.rows) || b.rows.length === 0 || b.rows.length > limits.rows || !b.rows.every(Array.isArray)) {
          throw new ManuscriptError("invalid_input", "invalid table rows");
        }
        const old = priorTables.get(id);
        const sameCells = old && old.rows.length === b.rows.length &&
          b.rows.every((row, i) => Array.isArray(row) && row.length === old.rows[i]?.length);
        if (b.research !== undefined && !validResearchMetadata(b.research,b.rows)) {
          throw new ManuscriptError("invalid_input","invalid research cell metadata");
        }
        const research = b.research ?? old?.research;
        if (old?.research && !b.research && !sameCells) throw new ManuscriptError("conflict","research cell identities required");
        // A newly enabled table can be sorted in the very same approval. Old
        // coordinates no longer locate rich cells, so verify their note IDs below.
        const converting = !!(old && !old.research && research);
        const byCellId = new Map(old?.research?.cells.flatMap((row,r) => row.map((cell,c) => [cell.id,old.rows[r]![c]!] as const)));
        if (old && !sameCells && !b.research && ((old.tableFormat && b.tableFormat === undefined) ||
            (old.columnSpans && b.columnSpans === undefined) ||
            (old.columnWidthsTwips && b.columnWidthsTwips === undefined) ||
            old.rows.some(row => row.some(cell => typeof cell !== "string")))) {
          throw new ManuscriptError("conflict", "table structure changed without its original cells or grid");
        }
        const rows = b.rows.map((row, r) => {
          if (!Array.isArray(row) || row.length === 0 || row.length > limits.columns) {
            throw new ManuscriptError("invalid_input", "invalid table row cells");
          }
          return row.map((cell, c) => {
            if (Array.isArray(cell)) {
              const runs = normalizeInlineNodes(cell, prior);
              normalizeLongText(manuscriptCellText(runs), 10_000);
              return runs;
            }
            const text = normalizeLongText(cell ?? "", 10_000);
            const previousCell = converting ? undefined : old?.research && research ? byCellId.get(research.cells[r]![c]!.id) : old?.rows[r]?.[c];
            if (previousCell === undefined || typeof previousCell === "string") return text;
            // An older client can echo visible text, but cannot move anchors safely.
            if (text !== manuscriptCellText(previousCell)) {
              throw new ManuscriptError("conflict", "edited table cell must retain its inline structure");
            }
            return previousCell;
          });
        });
        if (converting && old) {
          const kept = new Set(rows.flat().flatMap(cell => typeof cell === "string" ? [] :
            cell.flatMap(run => run.type === "footnote" ? [run.id] : [])));
          for (const run of manuscriptBlockRuns(old)) if (run.type === "footnote" && !kept.has(run.id)) {
            throw new ManuscriptError("conflict","research conversion must preserve citations");
          }
        }
        if (old?.research && !b.research && JSON.stringify(rows) !== JSON.stringify(old.rows)) {
          throw new ManuscriptError("conflict","research edits require cell metadata");
        }
        const widths = b.columnWidthsTwips === undefined ? old?.columnWidthsTwips : b.columnWidthsTwips;
        const spans = b.columnSpans === undefined && !b.research ? old?.columnSpans : b.columnSpans;
        if (b.tableFormat !== undefined && !validTableFormat(b.tableFormat,rows)) throw new ManuscriptError("invalid_input","invalid table formatting");
        let tableFormat = b.tableFormat === undefined && sameCells ? old.tableFormat : b.tableFormat;
        const priorBreaks = old?.tableFormat?.cantSplitRows;
        if (priorBreaks && !b.tableFormat?.cantSplitRows) {
          // A partial format update may leave the row flags out. Their old indices
          // are meaningful only when the same rows remain in the same order.
          if (!sameCells || JSON.stringify(rows)!==JSON.stringify(old.rows) ||
              (old.research && old.research.cells.some((row,r)=>row.some((cell,c)=>cell.id!==research?.cells[r]?.[c]?.id)))) {
            throw new ManuscriptError("conflict","edited table must include row pagination");
          }
          tableFormat = {...tableFormat, cantSplitRows:priorBreaks};
        }
        if (!validManuscriptTableGrid({rows, research, columnWidthsTwips:widths, columnSpans:spans})) {
          throw new ManuscriptError("invalid_input", "invalid table grid");
        }
        const caption =
          b.captionNumber !== undefined ? normalizeLongText(b.caption,400) :
          typeof b.caption === "string" && b.caption.trim() ? normalizeShortText(b.caption, 400, false) : null;
        blocks.push({
          id,
          type: "table",
          ...(caption ? { caption } : {}),
          ...(b.captionNumber !== undefined && {captionNumber:checkedCaption(()=>readCaptionNumber(b.captionNumber))}),
          headerRow: b.headerRow !== false,
          ...(research && {research}),
          ...(tableFormat && {tableFormat}),
          ...(widths !== undefined && {columnWidthsTwips: widths as readonly number[]}),
          ...(spans !== undefined && {columnSpans: spans as readonly (readonly number[])[]}),
          rows,
        });
        break;
      }
      case "figure": {
        if (!validManuscriptFigure(b)) throw new ManuscriptError("invalid_input", "invalid embedded figure");
        const { src, widthTwips, heightTwips, align, alt, caption } = b;
        blocks.push({ id, type: "figure", src, widthTwips, heightTwips, align, alt, caption,
          ...(b.captionNumber !== undefined && {captionNumber:checkedCaption(()=>readCaptionNumber(b.captionNumber))}) });
        break;
      }
      case "toc": {
        const { id: _id, type: _type, ...settings } = b;
        if (!validManuscriptTocSettings(settings)) throw new ManuscriptError("invalid_input", "invalid table of contents");
        const { minLevel, maxLevel, pageNumbers, hyperlinks } = settings;
        blocks.push({ id, type: "toc", minLevel, maxLevel, pageNumbers, hyperlinks });
        break;
      }
      case "page_break": {
        const section = normalizeSection(b.section === undefined ? priorSections.get(id) : b.section);
        blocks.push({ id, type: "page_break", ...(section && {section}) });
        break;
      }
      default:
        throw new ManuscriptError("invalid_input", "unsupported block type");
    }
  }

  try {
    let settings = pageSettings;
    pageGeometry(settings);
    for (const block of blocks) {
      if (block.type === "page_break" && block.section) settings = resolveSectionSettings(settings,block.section);
    }
  } catch {
    throw new ManuscriptError("invalid_input", "invalid column spacing or inherited section geometry");
  }
  try {
    manuscriptNoteTargets(blocks);
  } catch {
    throw new ManuscriptError("invalid_input", "invalid note reference or duplicate note ID");
  }
  blocks = [...checkedCaption(()=>refreshCaptionNumbers(blocks))];
  const review = raw.wordReview ?? previous?.wordReview;
  let wordReview:ManuscriptDocumentV1["wordReview"];
  if (review !== undefined) {
    if (previous && validWordReview(review,previous.blocks)) {
      const bound=bindReviewCells(review,previous.blocks);
      wordReview=validWordReview(bound,blocks) ? bound : remapWordReview(bound,blocks);
      if (wordReview!==bound && !validWordReview(wordReview,blocks)) throw new ManuscriptError("conflict","review_anchor_changed");
    } else if (validWordReview(review,blocks)) wordReview=review;
    else throw new ManuscriptError("invalid_input","invalid_word_review");
    wordReview=bindReviewCells(wordReview,blocks);
  }
  return { schemaVersion: 1, pageSettings, blocks, ...(wordReview !== undefined && {wordReview}) };
}

export {countDocumentStats} from "@academiccloud/compute-contracts/manuscript-types";

export function createEmptyManuscriptDocument(): ManuscriptDocumentV1 {
  return {
    schemaVersion: 1,
    pageSettings: { ...DEFAULT_MANUSCRIPT_PAGE_SETTINGS },
    blocks: [
      {
        id: "blk-intro",
        type: "paragraph",
        firstLineIndent: true,
        children: [{ type: "text", text: "" }],
      },
    ],
  };
}
