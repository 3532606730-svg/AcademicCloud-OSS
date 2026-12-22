import {manuscriptCellText,orderedWordCells,type ManuscriptBlockNode,type WordReviewAnchor} from "@academiccloud/compute-contracts/manuscript-types";

export interface SharedManuscriptBlock {
  readonly id: string;
  readonly type?: string;
  readonly text?: string;
  readonly [key: string]: unknown;
}

export interface SharedManuscriptDocument {
  readonly version?: number;
  readonly schemaVersion?: number;
  readonly blocks: readonly SharedManuscriptBlock[];
  readonly [key: string]: unknown;
}

export interface ReviewRange {
  start: number;
  end: number;
  endBlockId?: string;
  /** A comment spanning physical cells in one table repeats its block ID. */
  endRow?: number;
  endColumn?: number;
  endCellId?: string;
  item?: number;
  row?: number;
  column?: number;
  cellId?: string;
}

// Only project coordinates. Word's surrounding text stays in the document.
export function nativeReviewRange({start,end,row,column,cellId}:WordReviewAnchor,last?:WordReviewAnchor):ReviewRange {
  return {start,end:last?.end ?? end,...(last && {endBlockId:last.blockId}),
    ...(row!==undefined && column!==undefined && {row,column}),...(cellId && {cellId}),
    ...(last?.row!==undefined && last.column!==undefined && {endRow:last.row,endColumn:last.column}),
    ...(last?.cellId && {endCellId:last.cellId})};
}

// Whitespace is a meaningful edit at an explicit location. It must never
// stand in for an omitted whole-passage replacement or append operation.
export function validSuggestedWording(value:unknown,range?:ReviewRange) {
  return typeof value==="string" && (range ? value.length>0 : value.trim().length>0);
}

// UTF-16 offsets belong to the first and last fields respectively. Notes have no text width.
export function sharedSpanReader(blocks:readonly SharedManuscriptBlock[]) {
  const positions=new Map<string,number>();
  blocks.forEach((b,i)=>positions.set(b.id,positions.has(b.id) ? -1 : i));
  const cache=new Map<number,string>();
  function textAt(index:number) {
    const block=blocks[index];
    if (!block || positions.get(block.id)!==index || !["paragraph","heading","blockquote"].includes(block.type??"") ||
        !Array.isArray(block.children)) return;
    if (!cache.has(index)) {
      if (!block.children.every(run=>run && (run.type==="footnote" || (run.type==="text" && typeof run.text==="string")))) return;
      cache.set(index,manuscriptCellText(block.children));
    }
    return cache.get(index);
  }
  function cellEndpoints(blockId:string,range:ReviewRange) {
    const {row,column,endRow,endColumn,cellId,endCellId}=range;
    if (range.endBlockId!==blockId || range.item!==undefined || row===undefined || column===undefined ||
        endRow===undefined || endColumn===undefined || !orderedWordCells(row,column,endRow,endColumn)) return;
    const index=positions.get(blockId);
    if (index===undefined || index<0) return;
    // Validate coordinates before trusting a client-supplied cell identity.
    const block=blocks[index] as SharedManuscriptBlock & Extract<ManuscriptBlockNode,{type:"table"}>;
    if (block.type!=="table" || !Array.isArray(block.rows) || block.rows[row]?.[column]===undefined || block.rows[endRow]?.[endColumn]===undefined ||
        (cellId!==undefined && block.research?.cells[row]?.[column]?.id!==cellId) ||
        (endCellId!==undefined && block.research?.cells[endRow]?.[endColumn]?.id!==endCellId)) return;
    const firstText=manuscriptCellText(block.rows[row]![column]!);
    const lastText=manuscriptCellText(block.rows[endRow]![endColumn]!);
    const firstId=block.research?.cells[row]?.[column]?.id;
    const lastId=block.research?.cells[endRow]?.[endColumn]?.id;
    const coordinates={row,column,endRow,endColumn,...(firstId && {cellId:firstId}),...(lastId && {endCellId:lastId})};
    return {firstIndex:index,lastIndex:index,firstText,lastText,coordinates};
  }
  function endpoints(blockId:string,range:ReviewRange) {
    if (range.endRow!==undefined || range.endColumn!==undefined) return cellEndpoints(blockId,range);
    if (!range.endBlockId || range.endBlockId.length>128 || range.row!==undefined || range.column!==undefined ||
        range.cellId!==undefined || range.item!==undefined || range.endRow!==undefined ||
        range.endColumn!==undefined || range.endCellId!==undefined) return;
    const firstIndex=positions.get(blockId), lastIndex=positions.get(range.endBlockId);
    if (firstIndex===undefined || lastIndex===undefined || firstIndex<0 || lastIndex<=firstIndex) return;
    const firstText=textAt(firstIndex),lastText=textAt(lastIndex);
    if (firstText===undefined || lastText===undefined) return;
    for (let i=firstIndex+1;i<lastIndex;i++) if (textAt(i)===undefined) return;
    return {firstIndex,lastIndex,firstText,lastText,coordinates:undefined};
  }
  function read(blockId:string,range:ReviewRange,limit=4000) {
    const span=endpoints(blockId,range);
    if (!span) return;
    const {firstIndex,lastIndex,firstText,lastText}=span;
    const {start,end}=range;
    if (!Number.isSafeInteger(start) || start<0 || start>=firstText.length ||
        !Number.isSafeInteger(end) || end<=0 || end>lastText.length) return;
    if (span.coordinates) {
      const {row,column,endRow,endColumn}=span.coordinates;
      const block=blocks[firstIndex] as SharedManuscriptBlock & Extract<ManuscriptBlockNode,{type:"table"}>;
      let quote=firstText.slice(start);
      if (quote.length+end+1>limit) return;
      for (let r=row;r<=endRow;r++) {
        const cells=block.rows[r]!;
        for (let c=r===row ? column+1 : 0;c<=(r===endRow ? endColumn : cells.length-1);c++) {
          quote+=(c===0 ? "\n" : "\t")+(r===endRow && c===endColumn ? lastText.slice(0,end) : manuscriptCellText(cells[c]!));
          if (quote.length>limit) return;
        }
      }
      if (!quote.isWellFormed()) return;
      return {...span,quote};
    }
    const parts=[firstText.slice(start)];
    let length=firstText.length-start+lastIndex-firstIndex+end;
    if (length>limit) return;
    for (let i=firstIndex+1;i<lastIndex;i++) {
      const text=textAt(i);
      if (text===undefined || (length+=text.length)>limit) return;
      parts.push(text);
    }
    parts.push(lastText.slice(0,end));
    const quote=parts.join("\n");
    if (!quote.isWellFormed()) return;
    return {...span,quote};
  }
  return {read,endpoints,textAt};
}

export function sharedCommentSpan(blocks:readonly SharedManuscriptBlock[],blockId:string,range:ReviewRange) {
  return sharedSpanReader(blocks).read(blockId,range);
}

export type SharedManuscriptSave = {
  accessScope?: string;
  expectedRevision: number;
  summary?: string;
} & (
  | { document: SharedManuscriptDocument; title?: string; changes?: never }
  | { changes: readonly SharedManuscriptBlock[]; document?: never; title?: never }
);

// Replacements address stable block IDs. Only the current edition owns document
// layout, block order, additions and deletions. Ambiguous IDs never match.
function uniqueBlocks(document: SharedManuscriptDocument) {
  const index = new Map<string, SharedManuscriptBlock | undefined>();
  for (const block of document.blocks) index.set(block.id, index.has(block.id) ? undefined : block);
  return index;
}

export function mergeManuscriptEdits(
  base: SharedManuscriptDocument, current: SharedManuscriptDocument, changes: readonly SharedManuscriptBlock[],
  equal: (a: SharedManuscriptBlock, b: SharedManuscriptBlock) => boolean = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b),
) {
  const original = uniqueBlocks(base);
  const head = base === current ? original : uniqueBlocks(current);
  const replacements = new Map<string, SharedManuscriptBlock>();
  const conflicts: { mine: SharedManuscriptBlock; theirs: SharedManuscriptBlock | undefined }[] = [];
  for (const mine of changes) {
    const before = original.get(mine.id);
    const theirs = head.get(mine.id);
    if (!before || !theirs || mine.type !== before.type) {
      conflicts.push({ mine, theirs });
    } else if (!equal(mine, before) && !equal(mine, theirs)) {
      if (equal(before, theirs)) replacements.set(mine.id, mine);
      else conflicts.push({ mine, theirs });
    }
  }
  return {
    document: replacements.size ? { ...current, blocks: current.blocks.map(block => replacements.get(block.id) ?? block) } : current,
    conflicts,
  };
}
