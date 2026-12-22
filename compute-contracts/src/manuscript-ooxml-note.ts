import { defaultNoteTableWidthTwips, footnoteLayoutText, isNoteMarkerPosition, validFootnoteLayout, validNoteBookmark, validNoteGrid, type ManuscriptFootnoteBlock, type NoteLabelLink, type NoteMarkerPosition, type NoteMarkers } from "./manuscript-footnote-layout.js";

import { readTableFormat } from "./manuscript-ooxml-typography.js";

/** Structural notes use the same Word text runs as ordinary notes. No XML is retained in the manuscript. */
export interface ImportedNote {
  readonly noteFormat?: import("./manuscript-footnote-layout.js").ManuscriptNoteFormat;
  readonly text: string;
  readonly paragraphStyle?: "body";
  readonly markers?: NoteMarkers;
  readonly layout?: readonly ManuscriptFootnoteBlock[];
}

export type CharacterPosition = (styleId:string) => NoteMarkerPosition | undefined;
export function readMarkerPosition(run:string, lookup?:CharacterPosition): NoteMarkerPosition {
  const direct = /<w:vertAlign\b[^>]*\bw:val=["']([^"']+)["']/u.exec(run)?.[1];
  if (isNoteMarkerPosition(direct)) return direct;
  const style = /<w:rStyle\b[^>]*\bw:val=["']([^"']+)["']/u.exec(run)?.[1];
  if (!style) return "inherit";
  return lookup?.(style) ?? (/^(?:Footnote|Endnote)Reference$/iu.test(style) ? "superscript" : "inherit");
}

export class UnsupportedNoteStructure extends Error {
  constructor() { super("This Word note has an unsupported table structure, unsupported content, or exceeds the note limits."); }
}

export function readStructuredNote(inner: string, decode: (s:string)=>string,
  fields?:ReadonlyMap<number,{anchor:string;end:number}>): ImportedNote {
  const blocks: ManuscriptFootnoteBlock[] = [];
  let table: string[][][] | undefined, row: string[][] | undefined, cell: string[] | undefined;
  let widths: number[] | undefined;
  const spans: number[][] = [];
  let span: number | undefined, inCellProperties = false;
  let paragraph: string | undefined, inRun = false;
  const fail = (): never => { throw new UnsupportedNoteStructure(); };
  let characters = 0;
  // A table label and its explanation can each bookmark a link to the other.
  // Keep positions in the existing text projection, never the source markup.
  const links: (Omit<NoteLabelLink,"id"|"target"> & {block:number; name:string; anchor:string})[] = [];
  let tableParagraph = 0;
  let tableStart = 0;
  let mark: {name:string; id:string; offset:number; anchor?:string; end?:number;fieldEnd?:number} | undefined;
  function append(text: string) {
    characters += text.length;
    if (characters > 20_000 || paragraph === undefined) return fail();
    paragraph += text;
  }
  // Grid spans describe a single cell. Continuation cells and tracked changes need a different representation.
  if (/<(?:w:(?:vMerge|hMerge|gridBefore|gridAfter|tcPrChange|drawing|pict|object|sdt|altChunk|ins|del|txbxContent)|mc:AlternateContent)\b/u.test(inner)) fail();
  const tokens = /<w:t\b[^>]*?\/>|<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<(\/?)(?:w:)(tbl|tr|tc|tcPr|gridSpan|p|r|br|tab|cr|bookmarkStart|bookmarkEnd|hyperlink|fldChar)\b([^>]*)>|<w:tblGrid\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:tblGrid>)/gu;
  for (const token of inner.matchAll(tokens)) {
    if (table && token[5] !== undefined) {
      const currentGrid = token[5].replace(/<w:tblGridChange\b[^>]*>[\s\S]*?<\/w:tblGridChange>/gu, "");
      widths = [];
      for (const col of currentGrid.matchAll(/<w:gridCol\b([^>]*)>/gu)) {
        if (widths.length >= 100) return fail();
        widths.push(Number(/\bw:w\s*=\s*["'](\d+)["']/u.exec(col[1]!)?.[1]));
      }
      continue;
    }
    if (token[1] !== undefined) {
      append(decode(token[1]).replace(/\r\n?/gu, "\n"));
      continue;
    }
    if (!token[3]) continue; // An empty w:t contributes no characters.
    const tag = token[3], closing = token[2] === "/", empty = token[4]!.trimEnd().endsWith("/");
    if (tag==="fldChar") {
      if (mark && paragraph!==undefined) {
        const field=fields?.get(token.index);
        if (field && mark.offset===paragraph.length && !mark.anchor) {
          mark.anchor=field.anchor;
          mark.fieldEnd=field.end;
        } else if (mark.fieldEnd===token.index+token[0].length) mark.end=paragraph.length;
        else if (!mark.fieldEnd || token.index>=mark.fieldEnd) mark=undefined;
      }
      continue;
    }
    if (tag === "bookmarkStart" || tag === "bookmarkEnd" || tag === "hyperlink") {
      const attrs = token[4]!;
      const id = /\bw:id=["'](\d+)["']/u.exec(attrs)?.[1];
      if (tag === "bookmarkStart") {
        const name = /\bw:name=["']([^"']+)["']/u.exec(attrs)?.[1];
        // A bookmark at the very start of a label may precede w:p or w:tc.
        mark = id && name ? {name, id, offset:paragraph?.length ?? 0} : undefined;
      } else if (paragraph===undefined) {
        mark=undefined;
      } else if (tag === "hyperlink" && mark) {
        const anchor = /\bw:anchor=["']([^"']+)["']/u.exec(attrs)?.[1];
        if (closing && mark.anchor) mark.end = paragraph.length;
        else if (anchor && !mark.anchor && paragraph.length === mark.offset && !/\br:id=/u.test(attrs)) mark.anchor = anchor;
        else mark = undefined;
      } else if (tag === "bookmarkEnd" && mark) {
        if (mark.id === id && mark.anchor && mark.end === paragraph.length && mark.offset < mark.end) {
          links.push({block:blocks.length, paragraph:cell ? tableParagraph : 0, offset:mark.offset,
            label:paragraph.slice(mark.offset), name:mark.name, anchor:mark.anchor});
        }
        mark = undefined;
      }
      continue;
    }
    if (paragraph===undefined && (tag==="tr" || tag==="tbl" || (tag==="tc" && closing))) mark=undefined;
    if (tag === "tcPr") {
      if (!cell || inCellProperties !== closing) return fail();
      inCellProperties = !closing && !empty;
      continue;
    }
    if (tag === "gridSpan") {
      if (!inCellProperties) return fail();
      if (!closing) {
        if (span !== undefined) return fail();
        span = Number(/\bw:val\s*=\s*["'](\d+)["']/u.exec(token[4]!)?.[1]);
        if (!Number.isInteger(span) || span < 1 || span > 100) return fail();
      }
      continue;
    }
    if (tag === "r") { inRun = !closing && !empty; continue; }
    if (tag === "tab" || tag === "br" || tag === "cr") {
      if (inRun && !closing && paragraph !== undefined) append(tag === "tab" ? "\t" : "\n");
      continue;
    }
    if (!closing) {
      if (tag === "p") { if (paragraph !== undefined || (table && !cell) || blocks.length >= 2_000 || (cell && cell.length >= 2_000)) fail(); paragraph = ""; }
      if (tag === "tbl") { if (table || paragraph !== undefined) fail(); table = []; tableParagraph = 0; tableStart = token.index; }
      if (tag === "tr") { if (!table || table.length >= 2_000 || row) fail(); row = []; spans.push([]); }
      if (tag === "tc") { if (!row || row.length >= 100 || cell) fail(); cell = []; }
      if (!empty) continue;
    }
    if (tag === "p") {
      if (paragraph === undefined || ++characters > 20_001) return fail();
      if (cell) { cell.push(paragraph); tableParagraph++; } else blocks.push({type:"paragraph",text:paragraph});
      mark = undefined;
      paragraph = undefined;
    } else if (tag === "tc") {
      if (!cell?.length || !row || paragraph !== undefined || inCellProperties) return fail();
      spans[spans.length-1]!.push(span ?? 1);
      span = undefined;
      row.push(cell); cell = undefined;
    } else if (tag === "tr") {
      if (!row?.length || !table || cell) return fail();
      table.push(row); row = undefined;
    } else if (tag === "tbl") {
      if (!table?.length || row) return fail();
      const merged = spans.some(row=>row.some(value=>value > 1));
      const columns = merged ? widths?.length ?? 0 : Math.max(...table.map(item => item.length));
      if (!columns) return fail();
      const defaultWidth = Math.floor(defaultNoteTableWidthTwips / columns);
      const customGrid = validNoteGrid(widths, columns) && (merged || widths.some(width => width !== defaultWidth)) ? widths : undefined;
      const format = readTableFormat(inner.slice(tableStart,token.index),table);
      blocks.push({type:"table",rows:table,...format,...(customGrid && {columnWidthsTwips:customGrid}),...(merged && {columnSpans:spans.slice()})});
      spans.length = 0;
      table = undefined; widths = undefined;
    }
  }
  if (links.length) {
    const names = new Map(links.map((link,i) => [link.name.toLowerCase(),i+1]));
    if (names.size !== links.length) return fail();
    const byBlock = new Map<number, NoteLabelLink[]>();
    for (const {block,name,anchor,...location} of links) {
      const target = names.get(anchor.toLowerCase());
      if (!target || links[target-1]!.anchor.toLowerCase() !== name.toLowerCase()) continue;
      const group = byBlock.get(block) ?? [];
      group.push({...location, id:names.get(name.toLowerCase())!, target,...(validNoteBookmark(name) && {bookmark:name})});
      byBlock.set(block,group);
    }
    for (const [index,group] of byBlock) blocks[index] = {...blocks[index]!, links:group};
  }
  if (table || paragraph !== undefined || !validFootnoteLayout(blocks)) return fail();
  return {text:footnoteLayoutText(blocks),layout:blocks};
}
