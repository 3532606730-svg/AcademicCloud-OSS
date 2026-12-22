import type { WordReviewAnchor } from "@academiccloud/compute-contracts/manuscript-types";

export const wordMoveUsage="A Word move is a single change. Accept to keep the text at anchor, or reject to return it to moveFrom. Never propose a move revision.";
export const wordFormatUsage="For a Word format revision, acceptance keeps formatChange.after and rejection restores formatChange.before. Only changed properties are listed. An omitted property on one side clears its override. Both decisions keep the selected text. Never propose a format revision.";

// Anchors address physical cells. Only a display copy uses logical columns
// so merged cells count the same way as in the shared editor.
export function reviewGridPosition(block:{columnSpans?:unknown}, anchor:{
  row?:number; column?:number; endRow?:number; endColumn?:number;
}) {
  const {row,column,endRow,endColumn}=anchor;
  const spans=block.columnSpans;
  if (!Array.isArray(spans) || row===undefined || column===undefined) return;
  const grid=(r:number,c:number)=>{
    const line=spans[r];
    return Array.isArray(line) && c>=0 && c<line.length ? line.slice(0,c).reduce((n,width)=>n+width,0) as number : c;
  };
  return {row,column:grid(row,column),...(endRow!==undefined && endColumn!==undefined && {endRow,endColumn:grid(endRow,endColumn)})};
}

// Both endpoints refer to blocks already available by id, including on other pages.
export function position({context:_context,...anchor}:WordReviewAnchor) {
  return anchor;
}

export function windowOf<T>(rows:T[], start:number, bytes:number) {
  const page:T[] = [];
  for (const row of rows.slice(start,start+50)) {
    bytes -= Buffer.byteLength(JSON.stringify(row));
    if (bytes < 0 && page.length) break;
    page.push(row);
  }
  const end = start+page.length;
  return {page,next:end < rows.length ? end : null};
}
