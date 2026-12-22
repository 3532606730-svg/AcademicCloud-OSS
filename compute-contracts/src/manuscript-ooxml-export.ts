import { wordCaptionRuns,fieldFormat,sequenceCode } from "./manuscript-ooxml-caption.js";
import { refreshCaptionNumbers } from "./manuscript-caption.js";
import {manuscriptBlockRuns,printCaptionLinks} from "./manuscript-types.js";
import {wordFigureWriter} from "./manuscript-ooxml-figure.js";
import {wordContents, contentsStyles, printHeadingIds} from "./manuscript-ooxml-toc.js";
import {formatNoteNumber, isNoteNumberFormat, resolveSectionSettings,type SectionSettings,isRunningContent, resolveRunningLine, type RunningLine, type RunningContent, type RunningLineKey,
  fontFace, pageGeometry, wordTableSeparator, standardParagraphSpacing, standardRunningElements} from "./manuscript-page-layout.js";
import type {
  ManuscriptBlockNode,
  ManuscriptDocumentV1,
  ManuscriptInlineNode,
  ManuscriptPageSettings,
} from "./manuscript-types.js";
import { buildZipArchive } from "./manuscript-zip.js";
import { academicStyleId } from "./manuscript-ooxml-typography.js";
import { DEFAULT_MANUSCRIPT_PAGE_SETTINGS, resolveAcademicStyle, showManuscriptTitle, defaultAcademicAlignment, validParagraphFormat, academicStyleRoles, validAcademicStyles, type AcademicStyleRole, type AcademicStyles, manuscriptNoteTargets, validManuscriptTableGrid, validTypography } from "./manuscript-types.js";
import { noteLabelParts, validNoteFormat, type ManuscriptTableFormat, type ManuscriptNoteFormat } from "./manuscript-footnote-layout.js";
import { writerNoteTableRows, type WriterNoteTables } from "./manuscript-writer-note-table.js";

import { defaultNoteMarkers, defaultNoteTableWidthTwips, isNoteMarkers, validFootnoteLayout, footnoteLayoutText, noteCellWidths, type ManuscriptFootnoteBlock, type NoteMarkerPosition, type NoteMarkers } from "./manuscript-footnote-layout.js";

import {restoreWordFormat,type WordRunFormat} from "./manuscript-types.js";
import {wordReviewWriter,type FormatMark} from "./manuscript-ooxml-review-output.js";

export const OOXML_EXPORT_ENGINE_VERSION = "academiccloud-ooxml-v1" as const;

export interface ExportDocxOptions {
  readonly title: string;
  readonly author?: string | null;
  readonly document: ManuscriptDocumentV1;
  readonly bibliographyHeading?: string;
  readonly bibliographyEntries?: readonly string[];
  readonly exportedAt?: Date;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");
}

interface CollectedNote {
  readonly columnWidth?: number;
  readonly noteFormat?: ManuscriptNoteFormat;
  readonly numericId: number;
  readonly paragraphStyle?: "body";
  readonly markers?: NoteMarkers;
  readonly layout?: readonly ManuscriptFootnoteBlock[];
  readonly id: string;
  readonly text: string;
}

type NoteKind = "footnote" | "endnote";
type CollectedNotes = Record<NoteKind, CollectedNote[]> & {
  columnWidth?: number;
  nextCellBookmark:number;
  printing: boolean;
  captionLinks?: ReadonlyMap<string,string>;
  targets: ReadonlySet<string>;
  settings: ManuscriptPageSettings;
  bookmarks: Map<string, {name:string; number:string}>;
};

function markerProperties(position: NoteMarkerPosition): string {
  if (position === "inherit") return "";
  const style = position === "superscript" ? '<w:rStyle w:val="FootnoteReference"/>' : "";
  return `<w:rPr>${style}<w:vertAlign w:val="${position}"/></w:rPr>`;
}

interface CollectedHyperlink {
  readonly rId: string;
  readonly target: string;
}

function isSafeExternalHref(href: string | undefined): href is string {
  return typeof href === "string" && /^https?:\/\/[^\s"'<>]+$/iu.test(href.trim());
}

const sizeXml = (pt?: number) => pt ? `<w:sz w:val="${pt*2}"/><w:szCs w:val="${pt*2}"/>` : "";
function tableMargins(format?: ManuscriptTableFormat) {
  if (!format?.margins) return "";
  return "<w:tblCellMar>" + (["top","left","bottom","right"] as const)
    .map(side=>`<w:${side} w:w="${format.margins![side]}" w:type="dxa"/>`).join("") + "</w:tblCellMar>";
}
function alignment(format: ManuscriptTableFormat|undefined, row:number, column:number) {
  const value = format?.alignments?.[row]?.[column];
  return value ? `<w:jc w:val="${value}"/>` : "";
}
function spacingXml(spacing?: ManuscriptTableFormat["spacing"], line?:number) {
  const height = line ?? spacing?.line;
  const attrs = (height ? ` w:line="${height}" w:lineRule="auto"` : "") +
    (spacing ? ` w:before="${spacing.before}" w:after="${spacing.after}"` : "");
  return attrs ? `<w:spacing${attrs}/>` : "";
}

function runProperties(node:WordRunFormat,fontSizePt?:number,safeHref=false) {
  const rPrParts: string[] = [];
  const t = node.typography;
  if (t !== undefined && !validTypography(t)) throw new Error("invalid_typography");
  if (safeHref) rPrParts.push('<w:rStyle w:val="Hyperlink"/>');
  if (t) {
    const fonts = (["ascii","hAnsi","eastAsia","cs"] as const)
      .map(key => t[key] ? ' w:'+key+'="'+escapeXml(t[key])+'"' : "").join("");
    if (fonts) rPrParts.push("<w:rFonts"+fonts+"/>");
  }
  if (node.bold !== undefined) rPrParts.push(node.bold ? "<w:b/><w:bCs/>" : '<w:b w:val="0"/><w:bCs w:val="0"/>');
  if (node.italic) rPrParts.push("<w:i/><w:iCs/>");
  if (t?.strike !== undefined) rPrParts.push(t.strike ? "<w:strike/>" : '<w:strike w:val="0"/>');
  if (safeHref) rPrParts.push('<w:color w:val="0563C1"/>');
  if (t?.spacingTwips !== undefined) rPrParts.push('<w:spacing w:val="'+t.spacingTwips+'"/>');
  const size = t?.fontSizePt ?? fontSizePt, cs = t?.fontSizeCsPt ?? fontSizePt;
  if (size) rPrParts.push('<w:sz w:val="'+size*2+'"/>');
  if (cs) rPrParts.push('<w:szCs w:val="'+cs*2+'"/>');
  if (node.underline || safeHref) rPrParts.push('<w:u w:val="single"/>');
  if (t?.verticalAlign) rPrParts.push('<w:vertAlign w:val="'+t.verticalAlign+'"/>');
  if (t?.lang || t?.langEastAsia || t?.langBidi) {
    const langs = [["val",t.lang],["eastAsia",t.langEastAsia],["bidi",t.langBidi]]
      .map(([key,value]) => value ? ' w:'+key+'="'+escapeXml(value)+'"' : "").join("");
    rPrParts.push("<w:lang"+langs+"/>");
  }
  return rPrParts.join("");
}

function renderInlineNodes(
  nodes: readonly ManuscriptInlineNode[],
  notes: CollectedNotes,
  hyperlinks: CollectedHyperlink[],
  fontSizePt?: number,
  mark?: FormatMark,
): string {
  const parts: string[] = [];
  for (const node of nodes) {
    if (node.type === "text") {
      if (node.text.length === 0) continue;
      const safeHref = isSafeExternalHref(node.href) ? node.href.trim() : null;
      let props=runProperties(node,fontSizePt,!!safeHref);
      if (mark) {
        const prior=runProperties(restoreWordFormat(node,mark.change),fontSizePt);
        props+='<w:rPrChange'+mark.attributes+'><w:rPr>'+prior+'</w:rPr></w:rPrChange>';
      }
      const rPr=props ? "<w:rPr>"+props+"</w:rPr>" : "";
      const textXml = runContent(node.text,/(\n|\t)/u);
      const runXml = `<w:r>${rPr}${textXml}</w:r>`;
      if (node.captionReference?.hyperlink && notes.captionLinks) {
        const anchor=notes.captionLinks.get(node.captionReference.bookmark.toLowerCase());
        if (!anchor) throw new Error("invalid_caption_reference");
        parts.push('<w:hyperlink w:anchor="'+anchor+'">'+runXml+'</w:hyperlink>');
      } else if (node.captionReference && !notes.printing) {
        const ref=node.captionReference;
        parts.push('<w:fldSimple w:instr=" REF '+escapeXml(ref.bookmark)+(ref.hyperlink ? " \\h" : "")+fieldFormat(ref)+' ">'+runXml+"</w:fldSimple>");
      } else if (node.captionSequence && !notes.printing) {
        parts.push('<w:fldSimple w:instr="'+escapeXml(sequenceCode(node.captionSequence))+'">'+runXml+"</w:fldSimple>");
      } else if (safeHref) {
        const rId = `rId${10 + hyperlinks.length}`;
        hyperlinks.push({ rId, target: safeHref });
        parts.push(`<w:hyperlink r:id="${rId}" w:history="1">${runXml}</w:hyperlink>`);
      } else {
        parts.push(runXml);
      }
    } else if (node.type === "footnote") {
      if (node.referenceTo) {
        const bookmark = notes.bookmarks.get(node.referenceTo);
        if (!bookmark) throw new Error("invalid_note_reference");
        const locked = node.lockedReferenceText !== undefined;
        const label = node.lockedReferenceText ?? String(bookmark.number);
        const numberRun = `<w:r>${markerProperties("superscript")}<w:t${locked ? ' xml:space="preserve"' : ""}>${escapeXml(label)}</w:t></w:r>`;
        // Writer prints NOTEREF's value without a clickable destination. Only
        // the disposable PDF copy can use the already resolved bookmark link.
        if (notes.printing) {
          parts.push(`<w:hyperlink w:anchor="${bookmark.name}">${numberRun}</w:hyperlink>`);
          continue;
        }
        parts.push(`<w:r><w:fldChar w:fldCharType="begin"${locked ? ' w:fldLock="true"' : ""}/></w:r>`,
          `<w:r><w:instrText xml:space="preserve"> NOTEREF ${bookmark.name} \\h \\f </w:instrText></w:r>`,
          '<w:r><w:fldChar w:fldCharType="separate"/></w:r>',
          numberRun,
          '<w:r><w:fldChar w:fldCharType="end"/></w:r>');
        continue;
      }
      const kind = node.placement ?? "footnote";
      const numericId = notes[kind].length + 1;
      const markers = node.markers ?? defaultNoteMarkers;
      if (!isNoteMarkers(markers)) throw new Error("invalid_note_markers");
      notes[kind].push({ numericId, ...node, ...(notes.columnWidth && {columnWidth:notes.columnWidth}) });
      const anchor = `<w:r>${markerProperties(markers.reference)}<w:${kind}Reference w:id="${numericId}"/></w:r>`;
      const target=notes.targets.has(node.id);
      if (!target && !node.noteBookmark) parts.push(anchor);
      else {
        const id = target ? notes.bookmarks.size + 1 : notes.nextCellBookmark++;
        const name = node.noteBookmark ?? "NoteRef" + id;
        if (target) notes.bookmarks.set(node.id, {name, number:formatNoteNumber(numericId, kind, notes.settings) });
        parts.push(`<w:bookmarkStart w:id="${id}" w:name="${name}"/>${anchor}<w:bookmarkEnd w:id="${id}"/>`);
      }
    }
  }
  return parts.join("");
}

type TextBlock = Extract<ManuscriptBlockNode,{type:"paragraph"|"heading"|"blockquote"}>;

function paragraphProperties(block:TextBlock,indentChars:number,styles:AcademicStyles,mark="") {
  const f = block.paragraphFormat;
  if (f!==undefined && !validParagraphFormat(f)) throw new Error("invalid_paragraph_format");
  const role = block.type==="heading" ? `heading${block.level}` as const : block.type==="blockquote" ? "quote" : block.styleRole ?? "body";
  const id = role==="title" || role==="caption" ? academicStyleId(role)+"Paragraph" : paragraphId(styles,role);
  const props = ['<w:pStyle w:val="'+id+'"/>'];
  const align = block.align;
  const jc = align && (align!=="left" || f || block.type==="blockquote" || defaultAcademicAlignment(role))
    ? '<w:jc w:val="'+(align==="justify" ? "both" : align)+'"/>' : "";
  if (f) {
    // Direct false values cancel inherited heading and paragraph pagination rules.
    for (const key of ["keepNext","keepLines","pageBreakBefore","widowControl"] as const) {
      if (f[key]!==undefined) props.push("<w:"+key+(f[key] ? "/>" : ' w:val="0"/>'));
    }
    if (block.type==="heading" && f.headingNumbering==="decimal")
      props.push('<w:numPr><w:ilvl w:val="'+(block.level-1)+'"/><w:numId w:val="3"/></w:numPr>');
    if (f.tabs?.length) props.push("<w:tabs>"+f.tabs.map(tab =>
      '<w:tab w:val="'+tab.align+'"'+(tab.leader ? ' w:leader="'+tab.leader+'"' : "")+' w:pos="'+tab.pos+'"/>').join("")+"</w:tabs>");
    const spacing = (f.before!==undefined ? ' w:before="'+f.before+'"' : "") +
      (f.after!==undefined ? ' w:after="'+f.after+'"' : "") +
      (f.line!==undefined ? ' w:line="'+f.line+'" w:lineRule="'+f.lineRule+'"' : "");
    if (spacing) props.push("<w:spacing"+spacing+"/>");
  }
  const left = f?.left ?? (block.type==="blockquote" ? 420 : undefined);
  const right = f?.right ?? (block.type==="blockquote" ? 420 : undefined);
  let ind = (left!==undefined ? ' w:left="'+left+'"' : "")+(right!==undefined ? ' w:right="'+right+'"' : "");
  const local = f?.firstLineChars ?? f?.firstLine;
  if (local!==undefined) {
    const key = (local<0 ? "hanging" : "firstLine")+(f?.firstLineChars!==undefined ? "Chars" : "");
    ind += ' w:'+key+'="'+Math.abs(local)+'"';
  } else if (block.type==="paragraph") {
    if (block.firstLineIndent===false) ind += ' w:firstLine="0"';
    else if (indentChars>0) ind += ` w:firstLineChars="${indentChars * 100}" w:firstLine="${indentChars * 210}"`;
  }
  // Preserve the original ordering of unformatted legacy paragraphs.
  if (!f) props.push(jc);
  if (ind) props.push("<w:ind"+ind+"/>");
  if (f) props.push(jc);
  return "<w:pPr>"+props.join("")+mark+"</w:pPr>";
}

function tableBorder(side:string,width:number) {
  return width ? '<w:'+side+' w:val="single" w:sz="'+width+'" w:space="0" w:color="auto"/>' :
    '<w:'+side+' w:val="nil"/>';
}
function tableBorders(rules:NonNullable<ManuscriptTableFormat["rules"]>) {
  return "<w:tblBorders>"+tableBorder("top",rules.top)+tableBorder("left",rules.sides)+
    tableBorder("bottom",rules.bottom)+tableBorder("right",rules.sides)+
    tableBorder("insideH",rules.insideH)+tableBorder("insideV",rules.insideV)+"</w:tblBorders>";
}

function fitGrid(widths:readonly number[]|undefined, count:number, available:number, constrain:boolean) {
  if (constrain && available < (widths?.length ?? count)) throw new Error("invalid_table_width");
  if (!widths) return Array.from({length:count},(_,i)=>Math.floor(available/count)+(constrain && i<available%count ? 1 : 0));
  const total = widths.reduce((a,b)=>a+b,0);
  if (!constrain || total <= available) return widths;
  // Round boundaries rather than each width so the resized grid still sums to the column.
  let used = 0, last = 0;
  return widths.map((width,i) => {
    used += width;
    const boundary = Math.min(available - widths.length + i + 1,Math.max(last+1,Math.round(used*available/total)));
    const size = boundary-last;
    last = boundary;
    return size;
  });
}

function renderBlock(
  block: Exclude<ManuscriptBlockNode,{type:"toc" | "figure"}>,
  notes: CollectedNotes,
  hyperlinks: CollectedHyperlink[],
  indentChars: number,
  totalTableWidth: number,
  styles:AcademicStyles,
  toc: ReturnType<typeof wordContents>,
  fieldEnd: string,
  review:ReturnType<typeof wordReviewWriter>,
  originalId:string,
): string {
  switch (block.type) {
    case "heading":
    case "paragraph":
    case "blockquote": {
      const destination=(name:string)=>notes.captionLinks ? notes.captionLinks.get(name.toLowerCase()) : name;
      let offset=0, start=0, name:string|undefined, full:string|undefined;
      for (const node of block.children) {
        if (node.type==="footnote") continue;
        if (node.captionSequence?.captionBookmark) full=destination(node.captionSequence.captionBookmark);
        if (node.textBookmark!==name) {
          if (name && destination(name)) review.bookmark(originalId,start,offset,destination(name)!,notes.nextCellBookmark++);
          start=offset;
          name=node.textBookmark;
        }
        offset+=node.text.length;
      }
      if (name && destination(name)) review.bookmark(originalId,start,offset,destination(name)!,notes.nextCellBookmark++);
      let runs = review.render(originalId,block.children,(node,mark)=>renderInlineNodes([node],notes,hyperlinks,undefined,mark)) ?? renderInlineNodes(block.children,notes,hyperlinks);
      if (full) {
        const id=notes.nextCellBookmark++;
        runs='<w:bookmarkStart w:id="'+id+'" w:name="'+escapeXml(full)+'"/>'+runs+'<w:bookmarkEnd w:id="'+id+'"/>';
      }
      return `<w:p>${paragraphProperties(block,indentChars,styles,review.paragraphMarks.get(originalId))}${fieldEnd}${toc && block.type==="heading" ? toc.wrap(block.id,runs) : runs}</w:p>`;
    }
    case "list": {
      const numId = block.ordered ? "2" : "1";
      return block.items
        .map(
          (item) =>
            `<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr></w:pPr>${renderInlineNodes(item, notes, hyperlinks)}</w:p>`,
        )
        .join("");
    }
    case "table": {
      // Direct bold on a SEQ label leaks into refreshed REF results in Word. Inherit Caption instead.
      const captionXml = block.caption
        ? `<w:p><w:pPr><w:pStyle w:val="${paragraphId(styles,"caption")}"/><w:jc w:val="center"/>${styles.caption?.paragraphSpacing ? "" : spacingXml({before:120,after:60})}</w:pPr>${wordCaptionRuns(block.caption,block.captionNumber,(block.captionNumber && !notes.printing) || styles.caption?.bold===false ? "" : "<w:rPr><w:b/><w:bCs/></w:rPr>",escapeXml,()=>notes.nextCellBookmark++,notes.captionLinks)}</w:p>`
        : "";
      if (!validManuscriptTableGrid(block)) throw new Error("invalid_table_grid");
      const format = block.tableFormat;
      const colCount = Math.max(1, ...block.rows.map((r) => r.length));
      const widths = fitGrid(block.columnWidthsTwips,colCount,totalTableWidth,!!notes.columnWidth);
      const tableWidth = block.columnWidthsTwips ? widths.reduce((a,b) => a+b,0) : totalTableWidth;
      const tblGrid = `<w:tblGrid>${widths.map(width => `<w:gridCol w:w="${width}"/>`).join("")}</w:tblGrid>`;
      const tblPr = [
        "<w:tblPr>",
        `<w:tblW w:w="${tableWidth}" w:type="dxa"/>`,
        '<w:tblLayout w:type="fixed"/>',
        ...(format?.rules ? [tableBorders(format.rules)] : format?.borderless ? [] : ["<w:tblBorders>",
        '<w:top w:val="single" w:sz="6" w:space="0" w:color="333333"/>',
        '<w:bottom w:val="single" w:sz="6" w:space="0" w:color="333333"/>',
        '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="CCCCCC"/>',
        '<w:left w:val="none"/><w:right w:val="none"/><w:insideV w:val="none"/>',
        "</w:tblBorders>"]),
        tableMargins(format) || '<w:tblCellMar><w:top w:w="60" w:type="dxa"/><w:bottom w:w="60" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar>',
        "</w:tblPr>",
      ].join("");

      const rowsXml = block.rows
        .map((row, rowIdx) => {
          const isHeader = block.headerRow && rowIdx === 0;
          const keep = format?.cantSplitRows?.[rowIdx];
          const properties = (keep===null ? "" : keep===false ? '<w:cantSplit w:val="0"/>' : "<w:cantSplit/>") +
            (isHeader ? "<w:tblHeader/>" : "");
          const trPr = properties ? "<w:trPr>"+properties+"</w:trPr>" : "";
          const spans = block.columnSpans?.[rowIdx];
          const cellWidths = noteCellWidths(widths, spans);
          const cellsXml = row
            .map((cell, column) => {
              const span = spans?.[column] ?? 1;
              const merge = span === 1 ? "" : `<w:gridSpan w:val="${span}"/>`;
              const separator = rowIdx===0 && format?.rules && block.rows.length>1 && (isHeader || format.rules.header!==format.rules.insideH) ?
                "<w:tcBorders>"+tableBorder("bottom",format.rules.header)+"</w:tcBorders>" : "";
              const shading = isHeader && !format?.rules ? '<w:shd w:val="clear" w:color="auto" w:fill="F2F4F7"/>' : "";
              const tcPr = `<w:tcPr><w:tcW w:w="${cellWidths[column]}" w:type="dxa"/>${merge}${separator}${shading}</w:tcPr>`;
              const style = (isHeader ? "<w:b/><w:bCs/>" : "") + sizeXml(format?.fontSizePt);
              const rPr = style ? `<w:rPr>${style}</w:rPr>` : "";
              const emitCell=(text:string)=>`<w:r>${rPr}${runContent(text)}</w:r>`;
              let content = review.render(originalId,cell,(node,mark)=>!mark && typeof cell==="string" && node.type==="text" ? emitCell(node.text) :
                renderInlineNodes([node],notes,hyperlinks,format?.fontSizePt,mark),rowIdx,column) ??
                (typeof cell === "string" ? emitCell(cell) : renderInlineNodes(cell, notes, hyperlinks, format?.fontSizePt));
              // Document-local Word bookmarks carry only the editorial state. Do not embed project or file IDs.
              const state=block.research?.cells[rowIdx]?.[column]?.status;
              if (state && !notes.printing) {
                const id=notes.nextCellBookmark++;
                content='<w:bookmarkStart w:id="'+id+'" w:name="_AcCell_'+state+'_'+id+'"/>'+content+
                  '<w:bookmarkEnd w:id="'+id+'"/>';
              }
              const spacing = spacingXml(format?.spacing ?? (styles.table ? undefined : {before:20,after:20}));
              const tableStyle = styles.table ? '<w:pStyle w:val="'+academicStyleId("table")+'"/>' : "";
              return `<w:tc>${tcPr}<w:p><w:pPr>${tableStyle}${spacing}<w:ind w:firstLine="0"/>${alignment(format,rowIdx,column)}</w:pPr>${content}</w:p></w:tc>`;
            })
            .join("");
          return `<w:tr>${trPr}${cellsXml}</w:tr>`;
        })
        .join("");

      return `${captionXml}<w:tbl>${tblPr}${tblGrid}${rowsXml}</w:tbl>`;
    }
    case "page_break":
      return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
  }
}

function runContent(text: string, separators = /(\r\n?|\n|\t)/u): string {
  return text.split(separators).map((part, index) => {
    if (index % 2 === 1) return part === "\t" ? "<w:tab/>" : "<w:br/>";
    return `<w:t xml:space="preserve">${escapeXml(part)}</w:t>`;
  }).join("");
}

function buildNotesXml(kind: NoteKind, notes: readonly CollectedNote[], settings: ManuscriptPageSettings, print?: WriterNoteTables): string {
  const styles = settings.academicStyles ?? {};
  const line = styles[kind]?.lineSpacing ? undefined : settings.noteLineSpacing;
  const lineHeight = typeof line === "number" && line >= 1 && line <= 3 ? Math.round(240 * line) : undefined;
  const attributes = lineHeight ? ` w:line="${lineHeight}" w:lineRule="auto"` : "";
  const header = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    `<w:${kind}s xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">`,
    `<w:${kind} w:type="separator" w:id="-1"><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:r><w:separator/></w:r></w:p></w:${kind}>`,
    `<w:${kind} w:type="continuationSeparator" w:id="0"><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:r><w:continuationSeparator/></w:r></w:p></w:${kind}>`,
  ];

  for (const fn of notes) {
    if (fn.noteFormat !== undefined && !validNoteFormat(fn.noteFormat)) throw new Error("invalid_note_format");
    const spacing = spacingXml(fn.noteFormat?.spacing,lineHeight);
    const plainRun = (text:string, pt=fn.noteFormat?.fontSizePt) =>
      `<w:r>${pt ? "<w:rPr>"+sizeXml(pt)+"</w:rPr>" : ""}${runContent(text)}</w:r>`;
    const style = paragraphId(styles,fn.paragraphStyle === "body" ? "body" : kind);
    const markers = fn.markers ?? defaultNoteMarkers;
    const markerRun = `<w:r>${markerProperties(markers.label)}<w:${kind}Ref/></w:r>`;
    if (fn.layout !== undefined) {
      if (!validFootnoteLayout(fn.layout) || footnoteLayoutText(fn.layout) !== fn.text) throw new Error("invalid_note_layout");
      const prefix = (kind === "footnote" ? "Fn" : "En") + fn.numericId + "_";
      const names = new Map(fn.layout.flatMap(block=>block.links ?? []).map(link=>[link.id,link.bookmark ?? prefix+link.id]));
      let ref = markerRun;
      const para = (text: string, properties = "", block?:ManuscriptFootnoteBlock, paragraph = 0) => {
        const mark = ref;
        ref = "";
        const format = block?.type==="table" ? block.tableFormat : undefined;
        const plain = (s:string) => plainRun(s,format?.fontSizePt);
        const run = !block?.links ? plain(text) : noteLabelParts(text,block,paragraph).map(part => {
          if (!part.link) return plain(part.text);
          if (print) print.hasNoteLinks = true;
          const {id,target} = part.link;
          const key = (kind === "footnote" ? 1000000 : 1000000000) + fn.numericId * 2000 + id;
          return `<w:bookmarkStart w:id="${key}" w:name="${names.get(id)}"/>` +
            `<w:hyperlink w:anchor="${names.get(target)}"><w:r>${markerProperties("superscript")}${runContent(part.text)}</w:r></w:hyperlink>` +
            `<w:bookmarkEnd w:id="${key}"/>`;
        }).join("");
        // Writer table rows already specify before/after spacing.
        const paragraphSpacing = format?.spacing ? spacingXml(format.spacing,lineHeight) : spacing;
        properties = properties.includes("<w:spacing") ? properties.replace("<w:spacing", "<w:spacing" + attributes) : paragraphSpacing + properties;
        return `<w:p><w:pPr><w:pStyle w:val="${style}"/>${properties}</w:pPr>${mark}${run}</w:p>`;
      };
      const content = fn.layout.map(block => {
        if (block.type === "paragraph") return para(block.text, "", block);
        const cols = Math.max(...block.rows.map(row => row.length));
        const widths = fitGrid(block.columnWidthsTwips,cols,fn.columnWidth ?? defaultNoteTableWidthTwips,!!fn.columnWidth);
        if (print) {
          if (fn.columnWidth) print.availableTwips = fn.columnWidth;
          const firstMarker = ref ? para("") : "";
          const fontPt = block.tableFormat?.fontSizePt ?? fn.noteFormat?.fontSizePt ?? (fn.paragraphStyle === "body" ? styles.body?.fontSizePt ?? print.bodyFontPt : styles[kind]?.fontSizePt ?? 9);
          return firstMarker + writerNoteTableRows(block, widths, fontPt, print, para);
        }
        const total = block.columnWidthsTwips ? widths.reduce((sum, width) => sum + width, 0) : fn.columnWidth ?? defaultNoteTableWidthTwips;
        const grid = widths.map(width => `<w:gridCol w:w="${width}"/>`).join("");
        let paragraph = 0;
        const rows = block.rows.map((row, r) => {
          const cellWidths = noteCellWidths(widths,block.columnSpans?.[r]);
          const cells = row.map((cell, c) => {
            const span = block.columnSpans?.[r]?.[c] ?? 1;
            const width = cellWidths[c];
            const merge = span > 1 ? `<w:gridSpan w:val="${span}"/>` : "";
            const props = alignment(block.tableFormat,r,c);
            return `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${merge}</w:tcPr>${cell.map(text => para(text, props, block, paragraph++)).join("")}</w:tc>`;
          });
          return "<w:tr>" + cells.join("") + "</w:tr>";
        }).join("");
        const fixed = block.tableFormat?.margins ? '<w:tblLayout w:type="fixed"/>' + tableMargins(block.tableFormat) : "";
        return `<w:tbl><w:tblPr><w:tblW w:w="${total}" w:type="dxa"/>${fixed}</w:tblPr><w:tblGrid>${grid}</w:tblGrid>${rows}</w:tbl>`;
      }).join("");
      header.push(`<w:${kind} w:id="${fn.numericId}">${content}</w:${kind}>`);
      continue;
    }
    header.push(
      `<w:${kind} w:id="${fn.numericId}"><w:p><w:pPr><w:pStyle w:val="${style}"/>${spacing}</w:pPr>`
      + markerRun
      + plainRun(markers.separator + fn.text) + `</w:p></w:${kind}>`,
    );
  }
  header.push(`</w:${kind}s>`);
  return header.join("");
}

const baseStyle:Record<AcademicStyleRole,string> = {
  title:"Title",body:"Normal",heading1:"Heading1",heading2:"Heading2",heading3:"Heading3",quote:"Quote",
  table:"Normal",caption:"Caption",abstract:"Normal",bibliography:"Normal",footnote:"FootnoteText",endnote:"FootnoteText",
};

function paragraphId(styles:AcademicStyles,role:AcademicStyleRole) {
  return styles[role] || role==="abstract" || role==="bibliography" ? academicStyleId(role) : baseStyle[role];
}

function styleProperties(style:AcademicStyles[AcademicStyleRole]) {
  const spacing = spacingXml(style?.paragraphSpacing,style?.lineSpacing && Math.round(style.lineSpacing*240));
  const latin = style?.latinFontFamily && escapeXml(style.latinFontFamily);
  const fonts = (latin ? ' w:ascii="'+latin+'" w:hAnsi="'+latin+'"' : "") +
    (style?.fontFamily ? ' w:eastAsia="'+escapeXml(style.fontFamily)+'"' : "");
  const weight = style?.bold === undefined ? "" : style.bold
    ? "<w:b/><w:bCs/>" : '<w:b w:val="0"/><w:bCs w:val="0"/>';
  const color = style?.color ? '<w:color w:val="'+style.color.slice(1)+'"/>' : "";
  const run = (fonts ? '<w:rFonts'+fonts+'/>' : "") + weight + color + sizeXml(style?.fontSizePt);
  return {spacing,run};
}

function headingStyle(level:1|2|3,styles:AcademicStyles) {
  const role = `heading${level}` as const;
  const {fontSizePt,paragraphSpacing,bold}=resolveAcademicStyle(DEFAULT_MANUSCRIPT_PAGE_SETTINGS,role);
  const {spacing,run}=styleProperties({fontSizePt,paragraphSpacing,bold,...styles[role]});
  return '<w:style w:type="paragraph" w:styleId="Heading'+level+'"><w:name w:val="heading '+level+'"/><w:basedOn w:val="Normal"/>'+
    '<w:pPr><w:keepNext/>'+spacing+'<w:outlineLvl w:val="'+(level-1)+'"/></w:pPr><w:rPr>'+run+'</w:rPr></w:style>';
}

function academicStylesXml(styles:AcademicStyles,blocks:readonly ManuscriptBlockNode[]) {
  return academicStyleRoles.map(role => {
    const style = styles[role];
    if (!style && !((role==="abstract" || role==="bibliography") &&
        blocks.some(block => block.type==="paragraph" && block.styleRole===role))) return "";
    const id = academicStyleId(role);
    const {spacing,run}=styleProperties(style);
    return '<w:style w:type="paragraph" w:customStyle="1" w:styleId="'+id+'"><w:name w:val="Academic '+role+'"/>'+
      '<w:basedOn w:val="'+baseStyle[role]+'"/><w:qFormat/>'+
      (spacing ? "<w:pPr>"+spacing+"</w:pPr>" : "") + (run ? "<w:rPr>"+run+"</w:rPr>" : "") + "</w:style>";
  }).join("");
}

function buildStylesXml({defaultLanguages,academicStyles,noteLineSpacing,fontFamily, latinFontFamily, fontSizePt, lineSpacing, paragraphSpacing, widowControl}: ManuscriptPageSettings,blocks:readonly ManuscriptBlockNode[], styles:AcademicStyles, headingOverrides:AcademicStyles): string {
  const sharedNoteHeight = (academicStyles?.footnote?.lineSpacing || academicStyles?.endnote?.lineSpacing)
    && typeof noteLineSpacing==="number" ? Math.round(noteLineSpacing*240) : 240;
  const halfPt = Math.round(fontSizePt * 2);
  const lineTwips = Math.round(lineSpacing * 240);
  const safeFont = escapeXml(fontFace(fontFamily) ?? "SimSun");
  const languages = defaultLanguages ? runProperties({typography:defaultLanguages}) : "";
  const latin = escapeXml(fontFace(latinFontFamily) ?? "Times New Roman");
  const {before, after} = paragraphSpacing ?? standardParagraphSpacing;
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${latin}" w:hAnsi="${latin}" w:eastAsia="${safeFont}" w:cs="Times New Roman"/><w:sz w:val="${halfPt}"/><w:szCs w:val="${halfPt}"/>${languages}</w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:line="${lineTwips}" w:lineRule="auto" w:before="${before}" w:after="${after}"/></w:pPr></w:pPrDefault></w:docDefaults>`,
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/>${widowControl === false ? '<w:pPr><w:widowControl w:val="0"/></w:pPr>' : ""}</w:style>`,
    '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:pPr><w:jc w:val="center"/><w:spacing w:before="240" w:after="240"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="36"/><w:szCs w:val="36"/></w:rPr></w:style>',
    ...([1,2,3] as const).map(level=>headingStyle(level,headingOverrides)),
    '<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="420" w:right="420"/><w:spacing w:before="100" w:after="100"/></w:pPr><w:rPr><w:rFonts w:eastAsia="KaiTi"/><w:color w:val="333333"/></w:rPr></w:style>',
    '<w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="caption"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:jc w:val="center"/><w:spacing w:before="120" w:after="60"/></w:pPr><w:rPr><w:b/><w:bCs/></w:rPr></w:style>',
    '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="420"/></w:pPr></w:style>',
    `<w:style w:type="paragraph" w:styleId="FootnoteText"><w:name w:val="footnote text"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:line="${sharedNoteHeight}" w:lineRule="auto" w:after="40"/></w:pPr><w:rPr><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:style>`,
    '<w:style w:type="character" w:styleId="FootnoteReference"><w:name w:val="footnote reference"/><w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:style>',
    '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>',
    academicStylesXml(styles,blocks),
    ...(["title","caption"] as const).map(role => blocks.some(b=>b.type==="paragraph" && b.styleRole===role)
      ? '<w:style w:type="paragraph" w:customStyle="1" w:styleId="'+academicStyleId(role)+'Paragraph"><w:name w:val="Academic '+role+' paragraph"/>'+
        '<w:basedOn w:val="'+paragraphId(academicStyles ?? {},role)+'"/><w:qFormat/></w:style>' : ""),
    blocks.some(b=>b.type==="toc") ? contentsStyles : "",
    "</w:styles>",
  ].join("");
}

function buildNumberingXml(blocks:readonly ManuscriptBlockNode[]): string {
  // A separate list instance leaves ordinary lists and unnumbered headings alone.
  const headings=blocks.some(b=>b.type==="heading" && b.paragraphFormat?.headingNumbering==="decimal");
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="420" w:hanging="210"/></w:pPr></w:lvl></w:abstractNum>',
    '<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="420" w:hanging="210"/></w:pPr></w:lvl></w:abstractNum>',
    headings ? '<w:abstractNum w:abstractNumId="2"><w:multiLevelType w:val="multilevel"/>'+
      ["%1","%1.%2","%1.%2.%3"].map((format,index)=>
        '<w:lvl w:ilvl="'+index+'"><w:start w:val="1"/><w:numFmt w:val="decimal"/>'+
        '<w:suff w:val="space"/><w:lvlText w:val="'+format+'"/><w:lvlJc w:val="left"/></w:lvl>'
      ).join("")+'</w:abstractNum>' : "",
    '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>',
    '<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>',
    headings ? '<w:num w:numId="3"><w:abstractNumId w:val="2"/></w:num>' : "",
    "</w:numbering>",
  ].join("");
}

export function runningXml(kind:"header"|"footer",line:RunningLine,templateHeader:boolean, decimalCount=false) {
  const tag = kind === "header" ? "hdr" : "ftr";
  const format=templateHeader ? {bottomBorder:{widthEighths:4,spacePt:4,color:"#CCCCCC"},fontSizePt:9,color:"#666666"} : line.format;
  const rule=format?.bottomBorder;
  const border=rule ? '<w:pBdr><w:bottom w:val="single" w:sz="'+rule.widthEighths+'" w:space="'+rule.spacePt+'" w:color="'+rule.color.slice(1)+'"/></w:pBdr>' : "";
  const properties=(format?.color ? '<w:color w:val="'+format.color.slice(1)+'"/>' : "")+sizeXml(format?.fontSizePt);
  const style=properties ? "<w:rPr>"+properties+"</w:rPr>" : "";
  const runs = line.parts.map(part => {
    if (typeof part==="string") return '<w:r>'+style+'<w:t xml:space="preserve">'+escapeXml(part)+'</w:t></w:r>';
    // Writer applies the section numbering to NUMPAGES too. Its DOCX
    // importer recognises the case-sensitive Arabic switch for the count.
    const field = part.field==="page" ? "PAGE" : decimalCount ? "NUMPAGES \\* Arabic" : "NUMPAGES";
    return '<w:r>'+style+'<w:fldChar w:fldCharType="begin"/></w:r>'+
      '<w:r>'+style+'<w:instrText xml:space="preserve"> '+field+' </w:instrText></w:r>'+
      '<w:r>'+style+'<w:fldChar w:fldCharType="separate"/></w:r><w:r>'+style+'<w:t>1</w:t></w:r>'+
      '<w:r>'+style+'<w:fldChar w:fldCharType="end"/></w:r>';
  }).join("");
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'+
    '<w:'+tag+' xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'+
    '<w:p><w:pPr>'+border+'<w:jc w:val="'+line.align+'"/>'+(runs ? "" : style)+'</w:pPr>'+runs+'</w:p></w:'+tag+'>';
}

export function manuscriptSections(settings:ManuscriptPageSettings,blocks:readonly ManuscriptBlockNode[]) {
  const sections:{settings:ManuscriptPageSettings; section?:SectionSettings; start:number; end:number}[] =
    [{settings,start:0,end:blocks.length}];
  for (const [index,block] of blocks.entries()) {
    if (block.type!=="page_break" || !block.section) continue;
    const previous = sections.at(-1)!;
    previous.end = index;
    const next = resolveSectionSettings(previous.settings,block.section);
    sections.push({settings:next,section:block.section,start:index+1,end:blocks.length});
  }
  return sections;
}

type RunningPart = {kind:string;id:string;name:string;xml:string;blank:boolean};
function noteFormatXml(format: unknown) {
  if (format !== undefined && !isNoteNumberFormat(format)) throw new Error("invalid_note_format");
  return '<w:numFmt w:val="'+(format ?? "decimal")+'"/>';
}

function runningParts(sections:ReturnType<typeof manuscriptSections>, title:string, printing:boolean, endnotes:boolean) {
  const parts:RunningPart[] = [];
  const linked = new Map<RunningLineKey,RunningPart>();
  // evenAndOddHeaders belongs to settings.xml and affects *all* sections.
  const even = sections.some(({settings})=>{
    const enabled = settings.runningElements ?? standardRunningElements;
    return (enabled.header && settings.runningContent?.evenHeader) || (enabled.footer && settings.runningContent?.evenFooter);
  });
  const properties = sections.map(({settings,section},index)=>{
    const enabled = settings.runningElements ?? standardRunningElements;
    const content:RunningContent = settings.runningContent ?? {};
    if (settings.runningContent !== undefined && !isRunningContent(settings.runningContent)) throw new Error("invalid_running_content");
    const decimalCount = printing && !!content.numberFormat && content.numberFormat !== "decimal";
    const references:string[] = [];
    for (const kind of ["header","footer"] as const) {
      const label = kind==="header" ? "Header" : "Footer";
      for (const type of ["default","first","even"] as const) {
        if ((type==="first" && !enabled.differentFirstPage) || (type==="even" && !even)) continue;
        const key:RunningLineKey = type==="default" ? kind : `${type}${label}`;
        const previous = linked.get(key);
        const blank = !enabled[kind] || (type==="first" && !content[key]);
        if (blank && !previous) continue;
        const line:RunningLine = blank ? {align:"center",parts:[]} : resolveRunningLine(content,key,title);
        const fallback = type==="even" && !content[key];
        const normal = fallback ? linked.get(kind) : undefined;
        const xml = normal?.xml ?? runningXml(kind,line,kind==="header" && type==="default" && !content[key] && !blank,decimalCount);
        // Missing references keep Word's native Link to Previous. Disabling a
        // populated header instead needs a real blank part to stop inheritance.
        if (!section?.runningContent?.[key] && previous?.xml===xml && previous.blank===blank) continue;
        const suffix = type==="default" ? blank ? "Blank" : content[key] ? "Custom" : "1" : type==="first" ? "First" : "Even";
        const id = index ? "rIdSection"+(index+1)+label+type :
          type==="default" ? kind==="header" ? "rId6" : "rId5" : "rId"+label+suffix;
        const name = (index ? "section"+(index+1)+"-" : "")+kind+suffix+".xml";
        const part = normal ?? {kind,id,name,xml,blank};
        if (!normal) parts.push(part);
        linked.set(key,part);
        references.push('<w:'+kind+'Reference w:type="'+type+'" r:id="'+part.id+'"/>');
      }
    }
    const attrs = (content.start!==undefined ? ' w:start="'+content.start+'"' : "") +
      (content.numberFormat ? ' w:fmt="'+content.numberFormat+'"' : "");
    const {sheet,margins:m,columnRemainder} = pageGeometry(settings);
    const cols = settings.columns;
    // Before pagination the destination column of a table or tab stop is unknown.
    const width = cols?.custom ? Math.min(...cols.custom.map(col => col.width))
      : Math.floor((sheet.width-m.left-m.right-m.gutter-(cols ? (cols.count-1)*cols.space : 0))/(cols?.count ?? 1));
    const columnsXml = cols
      ? '<w:cols w:equalWidth="'+(cols.custom ? 0 : 1)+'" w:num="'+cols.count+'" w:space="'+cols.space+'" w:sep="'+(cols.separator ? 1 : 0)+'"'+
        (cols.custom ? '>'+cols.custom.map(col => '<w:col w:w="'+col.width+'" w:space="'+col.space+'"/>').join("")+'</w:cols>' : '/>')
      : "";
    const xml = '<w:sectPr>'+references.join("")+
      (settings.footnoteNumberFormat ? "<w:footnotePr>"+noteFormatXml(settings.footnoteNumberFormat)+"</w:footnotePr>" : "")+
      (endnotes ? "<w:endnotePr>"+noteFormatXml(settings.endnoteNumberFormat)+"</w:endnotePr>" : "")+
      (section ? '<w:type w:val="'+section.kind+'"/>' : "")+
      `<w:pgSz w:w="${sheet.width}" w:h="${sheet.height}"${sheet.width > sheet.height ? ' w:orient="landscape"' : ""}/>`+
      `<w:pgMar w:top="${m.top}" w:right="${m.right}" w:bottom="${m.bottom}" w:left="${m.left}" w:header="${m.header}" w:footer="${m.footer}" w:gutter="${m.gutter}"/>`+
      (attrs ? "<w:pgNumType"+attrs+"/>" : "")+
      columnsXml+
      (enabled.differentFirstPage ? "<w:titlePg/>" : "")+
      (settings.lineGridPitch ? '<w:docGrid w:type="lines" w:linePitch="'+settings.lineGridPitch+'"/>' : "")+"</w:sectPr>";
    const printColumns = printing && cols?.custom && cols.count > 1
      ? {remainder:columnRemainder, gaps:cols.custom.slice(0,-1).map(col=>col.space)} : undefined;
    return {xml,width,printColumns};
  });
  return {parts,even,properties};
}

function buildSettingsXml(settings: ManuscriptPageSettings, hasEndnotes: boolean,even:boolean,track:boolean): string {
  const balance = settings.balanceSingleByteDoubleByteWidth;
  const compat = (balance===true ? "<w:balanceSingleByteDoubleByteWidth/>" :
    balance===false ? '<w:balanceSingleByteDoubleByteWidth w:val="0"/>' : "") +
    (settings.adjustLineHeightInTable===true ? "<w:adjustLineHeightInTable/>" : "");
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    track ? "<w:trackRevisions/>" : "",
    '<w:defaultTabStop w:val="420"/>',
    even ? "<w:evenAndOddHeaders/>" : "",
    '<w:footnotePr>'+(settings.footnoteNumberFormat ? noteFormatXml(settings.footnoteNumberFormat) : "")+'<w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr>',
    hasEndnotes ? '<w:endnotePr><w:pos w:val="docEnd"/>'+noteFormatXml(settings.endnoteNumberFormat)+'<w:endnote w:id="-1"/><w:endnote w:id="0"/></w:endnotePr>' : "",
    compat ? "<w:compat>"+compat+"</w:compat>" : "",
    "</w:settings>",
  ].join("");
}

/**
 * Generates an ECMA-376 compliant `.docx` Buffer containing authentic native
 * Word footnotes (`word/footnotes.xml`), headings with outline levels, tables,
 * CJK academic typography, multilingual UTF-8 preservation, and optional CSL bibliography.
 */
export function exportManuscriptToDocx(options: ExportDocxOptions) {
  return buildDocx(options);
}

export function exportManuscriptForWriterPdf(options: ExportDocxOptions, measureTwips: WriterNoteTables["measureTwips"]) {
  const {sheet, margins} = pageGeometry(options.document.pageSettings);
  const print: WriterLayout = {tocLinks:[],columnLayouts:[],availableTwips:sheet.width - margins.left - margins.right - margins.gutter,
    bodyFontPt:options.document.pageSettings.fontSizePt, measureTwips, columnar:0, linear:0, hasNoteLinks:false};
  const result = buildDocx(options, print);
  const noteTableLayout = print.columnar && print.linear ? "mixed" : print.columnar ? "columnar" : print.linear ? "linear" : undefined;
  return {...result, noteTableLayout, hasNoteLinks:print.hasNoteLinks, tocLinks:print.tocLinks,
    columnLayouts:print.columnLayouts.some(c=>c.remainder>0) ? print.columnLayouts : []};
}

type WriterLayout = WriterNoteTables & {tocLinks:boolean[]; columnLayouts:{remainder:number;gaps:number[]}[]};

function buildDocx(options: ExportDocxOptions, print?: WriterLayout): {
  buffer: Buffer;
  footnoteCount: number;
  engineVersion: typeof OOXML_EXPORT_ENGINE_VERSION;
} {
  const review=wordReviewWriter(print ? undefined : options.document.wordReview,refreshCaptionNumbers(options.document.blocks),escapeXml,runContent);
  const targets=manuscriptNoteTargets(review.blocks);
  const notes: CollectedNotes = {settings:options.document.pageSettings,footnote: [], endnote: [], printing:!!print, targets, bookmarks:new Map(),
    nextCellBookmark:targets.size+review.blocks.length+2};
  const hyperlinks: CollectedHyperlink[] = [];
  if (print) notes.captionLinks=printCaptionLinks(review.blocks);
  const {pageSettings} = options.document;
  const blocks = printHeadingIds(review.blocks);
  if (pageSettings.academicStyles !== undefined && !validAcademicStyles(pageSettings.academicStyles))
    throw new Error("invalid_academic_styles");
  // Word SEQ heading switches ignore custom descendants of Heading 1–3.
  // Move the overrides onto the built-ins only when Word must update those fields.
  const styles = {...pageSettings.academicStyles};
  const headingOverrides:AcademicStyles={};
  const maxRestart=print ? 0 : blocks.reduce((level,b)=>b.type==="figure" || b.type==="table"
    ? Math.max(level,b.captionNumber?.restartLevel ?? 0) : b.type==="paragraph"
      ? b.children.reduce((n,r)=>r.type==="text" ? Math.max(n,r.captionSequence?.restartLevel ?? 0) : n,level) : level,0);
  if (maxRestart) for (const b of blocks) {
    if (b.type!=="heading" || b.level>maxRestart) continue;
    const role=`heading${b.level}` as const;
    if (styles[role]) {
      headingOverrides[role]=styles[role];
      delete styles[role];
    }
  }
  const sections = manuscriptSections(pageSettings,blocks);
  const pages = runningParts(sections,options.title,!!print, blocks.some(b=>manuscriptBlockRuns(b).some(n=>n.type==="footnote" && n.placement==="endnote")));
  if (print) for (const {printColumns} of pages.properties) {
    if (printColumns) print.columnLayouts.push(printColumns);
  }
  const titleXml = showManuscriptTitle(options.document) && options.title.trim()
    ? `<w:p><w:pPr><w:pStyle w:val="${paragraphId(styles,"title")}"/></w:pPr><w:r><w:t xml:space="preserve">${escapeXml(options.title.trim())}</w:t></w:r></w:p>`
    : "";

  const bibHeading = options.bibliographyHeading ?? "参考文献 / References";
  const writerStyle = (level:1|2|3) => styles[`heading${level}`] ? "Academic heading"+level : "heading "+level;
  const toc = wordContents(blocks,notes.targets.size+1,escapeXml,print ? {style:writerStyle,links:print.tocLinks} : undefined,options.bibliographyEntries?.length ? bibHeading : undefined);
  const pictures=wordFigureWriter(escapeXml);
  const body = [titleXml];
  for (const [index,{start,end}] of sections.entries()) {
    const {width,xml} = pages.properties[index]!;
    if (sections.length>1 || pageSettings.columns) notes.columnWidth = width;
    let fieldEnd = "";
    for (let i=start;i<end;i++) {
      const block = blocks[i]!;
      if (block.type==="table" && !block.caption && blocks[i-1]?.type==="table") body.push(wordTableSeparator);
      if (block.type==="figure") {
        body.push(pictures.render(block,paragraphId(styles,"caption"),wordCaptionRuns(block.caption,block.captionNumber,"",escapeXml,()=>notes.nextCellBookmark++,notes.captionLinks)));
        continue;
      }
      if (block.type==="toc") {
        const next = blocks[i+1];
        const field = toc!.render(block,width,i+1<end && !!next && "children" in next && next.children.some(n=>n.type!=="text" || n.text.length>0));
        body.push(field.xml);
        fieldEnd = field.tail;
        continue;
      }
      body.push(renderBlock(block,notes,hyperlinks,pageSettings.firstLineIndentChars,width,styles,toc,fieldEnd,review,review.blocks[i]!.id));
      fieldEnd = "";
    }
    if (index===sections.length-1) break;
    const last = body.at(-1)!;
    const offset = last.lastIndexOf("</w:pPr>");
    // Retain an author's empty paragraph independently from a structural
    // boundary, which readers must not import as an extra empty paragraph.
    const tail = blocks[end-1];
    const emptyParagraph = tail?.type==="paragraph" && !tail.children.length;
    if (sections[index+1]?.section?.separateMark) {
      body.push("<w:p><w:pPr>"+xml+"</w:pPr></w:p>");
    } else if (tail?.type!=="toc" && !emptyParagraph && (start<end || index===0) && last.endsWith("</w:p>") && offset>=0) {
      body[body.length-1] = last.slice(0,offset)+xml+last.slice(offset);
    } else {
      body.push(wordTableSeparator.replace("</w:pPr>",()=>xml+"</w:pPr>"));
    }
  }
  const bodyBlocksXml = body.join("");

  let bibliographyXml = "";
  if (options.bibliographyEntries && options.bibliographyEntries.length > 0) {
    const headingRun = `<w:r><w:t xml:space="preserve">${escapeXml(bibHeading)}</w:t></w:r>`;
    bibliographyXml =
      `<w:p><w:pPr><w:pStyle w:val="${paragraphId(styles,"heading1")}"/></w:pPr>${toc ? toc.wrap("",headingRun) : headingRun}</w:p>`
      + options.bibliographyEntries
        .map(
          (entry) =>
            `<w:p><w:pPr><w:pStyle w:val="${styles.bibliography ? academicStyleId("bibliography") : "Normal"}"/><w:ind w:left="420" w:hanging="420"/></w:pPr><w:r><w:t xml:space="preserve">${escapeXml(entry)}</w:t></w:r></w:p>`,
        )
        .join("");
  }

  const sectPr = pages.properties.at(-1)!.xml;
  const documentXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"' + review.namespaces + '>'
    + `<w:body>${bodyBlocksXml}${bibliographyXml}${sectPr}</w:body></w:document>`;

  const hasEndnotes = notes.endnote.length > 0;
  const contentTypesXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    ...pictures.types,
    ...review.types,
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>',
    '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>',
    hasEndnotes ? '<Override PartName="/word/endnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml"/>' : "",
    '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>',
    '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>',
    ...pages.parts.map(p => '<Override PartName="/word/'+p.name+'" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.'+p.kind+'+xml"/>'),
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
    "</Types>",
  ].join("");

  const rootRelsXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>',
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>',
    "</Relationships>",
  ].join("");

  const hyperlinkRelsXml = hyperlinks.map(
    (h) =>
      `<Relationship Id="${h.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${escapeXml(h.target)}" TargetMode="External"/>`,
  );

  const docRelsXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>',
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>',
    '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>',
    ...pages.parts.slice().reverse().map(p => '<Relationship Id="'+p.id+'" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/'+p.kind+'" Target="'+p.name+'"/>'),
    hasEndnotes ? '<Relationship Id="rId7" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/endnotes" Target="endnotes.xml"/>' : "",
    ...pictures.rels,
    ...review.rels,
    ...hyperlinkRelsXml,
    "</Relationships>",
  ].join("");

  const isoNow = (options.exportedAt ?? new Date()).toISOString();
  const corePropsXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
    `<dc:title>${escapeXml(options.title)}</dc:title>`,
    `<dc:creator>${escapeXml(options.author ?? "AcademicCloud")}</dc:creator>`,
    `<dcterms:created xsi:type="dcterms:W3CDTF">${isoNow}</dcterms:created>`,
    `<dcterms:modified xsi:type="dcterms:W3CDTF">${isoNow}</dcterms:modified>`,
    "</cp:coreProperties>",
  ].join("");

  const buffer = buildZipArchive([
    ...review.data,
    { name: "[Content_Types].xml", data: Buffer.from(contentTypesXml, "utf8") },
    { name: "_rels/.rels", data: Buffer.from(rootRelsXml, "utf8") },
    { name: "docProps/core.xml", data: Buffer.from(corePropsXml, "utf8") },
    { name: "word/_rels/document.xml.rels", data: Buffer.from(docRelsXml, "utf8") },
    { name: "word/styles.xml", data: Buffer.from(buildStylesXml(pageSettings,blocks,styles,headingOverrides), "utf8") },
    { name: "word/numbering.xml", data: Buffer.from(buildNumberingXml(blocks), "utf8") },
    { name: "word/settings.xml", data: Buffer.from(buildSettingsXml(pageSettings,hasEndnotes,pages.even,!print && pageSettings.wordTrackRevisions===true), "utf8") },
    ...pages.parts.map(p => ({name:"word/"+p.name,data:Buffer.from(p.xml,"utf8")})),
    { name: "word/footnotes.xml", data: Buffer.from(buildNotesXml("footnote", notes.footnote, pageSettings, print), "utf8") },
    ...(hasEndnotes ? [{ name: "word/endnotes.xml", data: Buffer.from(buildNotesXml("endnote", notes.endnote, pageSettings, print), "utf8") }] : []),
    ...pictures.parts,
    { name: "word/document.xml", data: Buffer.from(documentXml, "utf8") },
  ]);

  return {
    buffer,
    footnoteCount: notes.footnote.length + notes.endnote.length,
    engineVersion: OOXML_EXPORT_ENGINE_VERSION,
  };
}
