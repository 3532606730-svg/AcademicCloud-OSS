import {validResearchMetadata, validResearchRules, type ResearchTableRules} from "./manuscript-research-table.js";
import { isParagraphSpacing, type ParagraphSpacing } from "./manuscript-page-layout.js";

/** Direct Word formatting shared by note paragraphs and table cells. */
export interface ManuscriptNoteFormat {
  readonly fontSizePt?: number;
  readonly spacing?: ParagraphSpacing;
}
export type CellAlignment = "left" | "right" | "center" | "both";
export interface ManuscriptTableFormat extends ManuscriptNoteFormat {
  readonly spacing?: ParagraphSpacing & {readonly line?: number};
  readonly margins?: Readonly<Record<"top"|"bottom"|"left"|"right",number>>;
  readonly borderless?: boolean;
  readonly rules?: ResearchTableRules;
  readonly alignments?: readonly (readonly (CellAlignment|null)[])[];
  /** Body rows in physical order. null omits w:cantSplit. Older drafts without this array keep rows together. */
  readonly cantSplitRows?: readonly (boolean|null)[];
}

export function validNoteFormat(value: unknown): value is ManuscriptNoteFormat {
  return validFormat(value,false);
}
function validFormat(value:unknown, table:boolean): value is ManuscriptTableFormat {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const allowed = table ? ["fontSizePt","spacing","margins","borderless","alignments","rules","cantSplitRows"] : ["fontSizePt","spacing"];
  if (!Object.keys(value).every(key=>allowed.includes(key))) return false;
  const {fontSizePt,spacing} = value as ManuscriptTableFormat;
  if (fontSizePt !== undefined && !(typeof fontSizePt === "number" && Number.isInteger(fontSizePt*2) && fontSizePt>=4 && fontSizePt<=72)) return false;
  if (spacing === undefined) return true;
  return isParagraphSpacing(spacing) && Object.keys(spacing).every(k=>k==="before" || k==="after" || (table && k==="line")) &&
    (spacing.line === undefined || (Number.isInteger(spacing.line) && spacing.line>=240 && spacing.line<=720));
}
export function validTableFormat(value:unknown, rows:readonly (readonly unknown[])[]): value is ManuscriptTableFormat {
  if (!validFormat(value,true)) return false;
  const {margins, borderless, alignments, cantSplitRows} = value;
  if (cantSplitRows!==undefined) {
    if (!Array.isArray(cantSplitRows) || cantSplitRows.length!==rows.length) return false;
    for (const flag of cantSplitRows) if (flag!==null && typeof flag!=="boolean") return false;
  }
  if (value.rules!==undefined && (borderless || !validResearchRules(value.rules))) return false;
  if (borderless !== undefined && typeof borderless !== "boolean") return false;
  if (margins !== undefined && (!margins || typeof margins !== "object" || Array.isArray(margins) || Object.keys(margins).length!==4 ||
    ![margins.top,margins.bottom,margins.left,margins.right].every(n=>Number.isInteger(n) && n>=0 && n<=31680))) return false;
  return alignments === undefined || (Array.isArray(alignments) && alignments.length===rows.length &&
    alignments.every((row,i)=>Array.isArray(row) && row.length===rows[i]!.length &&
      row.every(v=>v===null || v==="left" || v==="right" || v==="center" || v==="both")));
}

/** Local Word bookmark and hyperlink covering the same label. Paragraphs within a table
 * are numbered in cell order. IDs are local to a single note. */
export type NoteLabelLink = {
  readonly bookmark?: string;
  readonly paragraph: number; readonly offset: number; readonly label: string;
  readonly id: number; readonly target: number;
};

export function validNoteBookmark(name:unknown):name is string {
  return typeof name==="string" && /^[\p{L}_][\p{L}\p{N}_]{0,39}$/u.test(name) &&
    !/^(?:_AcCell_|_TocAC|NoteRef\d+$|AcCaption\d+$|[FE]n\d+_\d+$)/iu.test(name);
}

/** Text and block boundaries for a native Word note. Each table cell holds its paragraphs. */
export type ManuscriptFootnoteBlock = {readonly links?: readonly NoteLabelLink[]} & (
  | { readonly type: "paragraph"; readonly text: string }
  | { readonly type: "table"; readonly rows: readonly (readonly (readonly string[])[])[];
      readonly tableFormat?: ManuscriptTableFormat;
      readonly columnWidthsTwips?: readonly number[];
      /** One Word grid span per actual cell, present only for horizontally merged tables. */
      readonly columnSpans?: readonly (readonly number[])[] });

export const defaultNoteTableWidthTwips = 9026;

/** Used by Word export, the editor and HTML printing to keep link labels in place. */
export function noteLabelParts(text:string, block:ManuscriptFootnoteBlock, paragraph:number) {
  const parts: {text:string; link?:NoteLabelLink}[] = [];
  let offset = 0;
  for (const link of block.links ?? []) {
    if (link.paragraph !== paragraph) continue;
    if (offset < link.offset) parts.push({text:text.slice(offset,link.offset)});
    parts.push({text:link.label,link});
    offset = link.offset + link.label.length;
  }
  if (offset < text.length || !parts.length) parts.push({text:text.slice(offset)});
  return parts;
}

/** Project a validated Word grid onto the actual cells of one row. */
export function noteCellWidths(widths: readonly number[], spans?: readonly number[]) {
  if (!spans) return widths;
  let column = 0;
  return spans.map(span => {
    let value = 0;
    for (let i=0; i<span; i++) value += widths[column++]!;
    return value;
  });
}

export function validNoteGrid(widths: unknown, columns: number): widths is readonly number[] {
  return Array.isArray(widths) && widths.length === columns && columns > 0 && columns <= 100 &&
    widths.every(width => Number.isInteger(width) && width > 0) && widths.reduce((sum, width) => sum + width, 0) <= 31680;
}

/** Widths are per logical column, spans per physical cell, for both body and note tables. */
export function validManuscriptTableGrid(table: {
  readonly rows: readonly (readonly unknown[])[];
  readonly research?: unknown;
  readonly tableFormat?: unknown;
  readonly columnWidthsTwips?: unknown;
  readonly columnSpans?: unknown;
}): boolean {
  const {rows, columnWidthsTwips:widths, columnSpans:spans} = table;
  if (table.research!==undefined && !validResearchMetadata(table.research,rows)) return false;
  if (table.tableFormat !== undefined && !validTableFormat(table.tableFormat,rows)) return false;
  if (spans === undefined) return widths === undefined || validNoteGrid(widths, Math.max(...rows.map(row => row.length)));
  if (!Array.isArray(widths) || !validNoteGrid(widths,widths.length) ||
      !Array.isArray(spans) || spans.length !== rows.length) return false;
  return spans.every((row, i) => Array.isArray(row) && row.length === rows[i]!.length &&
    row.every(span => Number.isInteger(span) && span >= 1 && span <= widths.length) &&
    row.reduce((sum,span)=>sum+span,0) === widths.length);
}

export type NoteMarkerPosition = "inherit" | "baseline" | "superscript" | "subscript";
export interface NoteMarkers {
  readonly reference: NoteMarkerPosition;
  readonly label: NoteMarkerPosition;
  readonly separator: string;
}
export const defaultNoteMarkers: NoteMarkers = {reference:"superscript",label:"superscript",separator:" "};
export function isNoteMarkerPosition(v:unknown): v is NoteMarkerPosition {
  return v === "inherit" || v === "baseline" || v === "superscript" || v === "subscript";
}
export function isNoteMarkers(v:unknown): v is NoteMarkers {
  return typeof v === "object" && v !== null && "reference" in v && isNoteMarkerPosition(v.reference) &&
    "label" in v && isNoteMarkerPosition(v.label) && "separator" in v && typeof v.separator === "string" &&
    /^[ \u00a0\u2000-\u200a\u202f\u3000]{0,32}$/u.test(v.separator);
}

export function footnoteLayoutText(layout: readonly ManuscriptFootnoteBlock[]): string {
  return layout.map(block => block.type === "paragraph" ? block.text :
    block.rows.map(row => row.map(cell => cell.join("\n")).join("\t")).join("\n")).join("\n");
}

/** Match the manuscript's 20,000-character note limit, including cell/paragraph separators. */
export function validFootnoteLayout(value: unknown): value is readonly ManuscriptFootnoteBlock[] {
  if (!Array.isArray(value) || !value.length || value.length > 2_000) return false;
  let size = 0;
  function text(part: unknown): part is string {
    if (typeof part !== "string") return false;
    size += part.length + 1;
    return size <= 20_001 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(part);
  }
  const targets = new Map<number,number>();
  const names = new Set<string>();
  const valid = value.every(block => {
    if (!block || typeof block !== "object") return false;
    if (block.type === "paragraph") return Object.keys(block).every(key=>["type","text","links"].includes(key)) && text(block.text);
    if (block.type !== "table" || !Object.keys(block).every(key=>["type","rows","columnWidthsTwips","columnSpans","links","tableFormat"].includes(key))) return false;
    if (!Array.isArray(block.rows) || !block.rows.length || block.rows.length > 2_000) return false;
    const validRows = block.rows.every((row: unknown) => Array.isArray(row) && row.length > 0 && row.length <= 100 &&
      row.every(cell => Array.isArray(cell) && cell.length > 0 && cell.every(text)));
    return validRows && block.tableFormat?.cantSplitRows===undefined && validManuscriptTableGrid(block);
  });
  if (!valid) return false;
  for (const block of value as ManuscriptFootnoteBlock[]) {
    if (block.links === undefined) continue;
    if (!Array.isArray(block.links) || !block.links.length || block.links.length > 2000) return false;
    const paragraphs = block.type === "paragraph" ? [block.text] : block.rows.flat(2);
    let previous = -1, end = 0;
    for (const link of block.links) {
      if (!link || typeof link !== "object" || Object.keys(link).length !== (link.bookmark===undefined ? 5 : 6) ||
          !Number.isInteger(link.paragraph) || link.paragraph < 0 || link.paragraph < previous ||
          !Number.isInteger(link.offset) || link.offset < (link.paragraph === previous ? end : 0) ||
          !Number.isInteger(link.id) || link.id < 1 || link.id > 2000 || targets.has(link.id) ||
          !Number.isInteger(link.target) || link.target === link.id ||
          typeof link.label !== "string" || !link.label.length || link.label.length > 128 ||
          !paragraphs[link.paragraph]?.startsWith(link.label,link.offset)) return false;
      if (link.bookmark!==undefined) {
        if (!validNoteBookmark(link.bookmark) || names.has(link.bookmark.toLowerCase())) return false;
        names.add(link.bookmark.toLowerCase());
      }
      targets.set(link.id,link.target);
      previous = link.paragraph;
      end = link.offset + link.label.length;
    }
  }
  return [...targets].every(([id,target]) => targets.get(target) === id);
}
