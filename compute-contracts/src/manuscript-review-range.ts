import { mapWordCommentAnchors, manuscriptCellText, type ManuscriptBlockNode, type WordReview, type WordReviewAnchor } from "./manuscript-types.js";

// Words in an unchanged prefix/suffix keep their offsets relative to that
// boundary. Never pick the nearest occurrence when the edit is ambiguous.
export function mapReviewRange(before:string, after:string, start:number, end:number) {
  if (start < 0 || end < start || end > before.length) return;
  if (before === after) return {start,end};
  let left=0, right=0;
  const common=Math.min(before.length,after.length);
  while (left<common && before[left]===after[left]) left++;
  while (right<common && before[before.length-right-1]===after[after.length-right-1]) right++;
  const delta=after.length-before.length;
  const fixed=end<=left, shifted=start>=before.length-right;
  // A repeated run may have been removed at either end. Neither the first
  // nor the last surviving occurrence proves which original was deleted.
  if (delta!==0 && left+right>common) {
    const lo=common-right, hi=left+Math.max(0,-delta);
    if (start<hi && end>lo || start===end && start>=lo && start<=hi) return;
  }
  const quote=before.slice(start,end);
  // A rewrite can delete the first copy and leave another at the same edge.
  // Trust repeated text only if the original survives a pure insertion, or
  // all copies stay together in the same unchanged prefix or suffix.
  if (quote && left+right<before.length) {
    const first=before.indexOf(quote), last=before.lastIndexOf(quote);
    if (first!==last && !(last+quote.length<=left || first>=before.length-right)) return;
  }
  if (fixed) return {start,end};
  if (shifted) return {start:start+delta,end:end+delta};
  // More than one change may surround an intact unique quotation.
  const at=after.indexOf(quote);
  if (quote && at>=0 && after.lastIndexOf(quote)===at && before.indexOf(quote)===start && before.lastIndexOf(quote)===start)
    return {start:at,end:at+quote.length};
  if (start<=left && end>=before.length-right && end+delta>start && (start<left || end>before.length-right))
    return {start,end:end+delta};
  return;
}

function mapReviewAnchors(review:WordReview,update:(a:WordReviewAnchor)=>WordReviewAnchor):WordReview {
  return {comments:review.comments.map(c=>mapWordCommentAnchors(c,update)),
    revisions:review.revisions.map(r=>({...r,anchor:update(r.anchor),...(r.moveFrom && {moveFrom:update(r.moveFrom)})}))};
}

// Bind legacy or newly enabled tables before changing their physical order.
// The same coordinates can contain the same text in several historical sources.
export function bindReviewCells(review:WordReview,blocks:readonly ManuscriptBlockNode[]):WordReview {
  const unbound=(a:WordReviewAnchor)=>a.row!==undefined && a.cellId===undefined;
  if (!review.comments.some(c=>unbound(c.anchor) || (c.endAnchor && unbound(c.endAnchor))) &&
      !review.revisions.some(r=>unbound(r.anchor))) return review;
  const byId=new Map(blocks.map(b=>[b.id,b]));
  return mapReviewAnchors(review,a=>{
    if (a.row===undefined || a.column===undefined || a.cellId!==undefined) return a;
    const block=byId.get(a.blockId);
    const cellId=block?.type==="table" && block.research?.cells[a.row]?.[a.column]?.id;
    return cellId ? {...a,cellId} : a;
  });
}

// Reuse one index per table while remapping a revision's threads.
export function researchCellLocator() {
  const indices=new Map<string,Map<string,{row:number;column:number}>>();
  return (block:Extract<ManuscriptBlockNode,{type:"table"}>,id:string)=>{
    if (!block.research) return;
    let cells=indices.get(block.id);
    if (!cells) {
      cells=new Map();
      block.research.cells.forEach((line,row)=>line.forEach((cell,column)=>cells!.set(cell.id,{row,column})));
      indices.set(block.id,cells);
    }
    return cells.get(id);
  };
}

export function remapWordReview(review:WordReview, blocks:readonly ManuscriptBlockNode[]) {
  const locate=researchCellLocator();
  const byId=new Map(blocks.map(b=>[b.id,b]));
  function update(anchor:WordReviewAnchor):WordReviewAnchor {
    const block=byId.get(anchor.blockId);
    if (anchor.cellId!==undefined && block?.type==="table" && block.research) {
      const target=locate(block,anchor.cellId);
      // A removed cell remains invalid even when the replacement text matches.
      if (!target) return anchor;
      anchor={...anchor,...target};
    }
    const cell=block && "children" in block && anchor.row===undefined ? block.children :
      block?.type==="table" && anchor.row!==undefined && anchor.column!==undefined ? block.rows[anchor.row]?.[anchor.column] : undefined;
    if (cell===undefined) return anchor;
    const context=manuscriptCellText(cell);
    if (context===anchor.context) return anchor;
    const range=mapReviewRange(anchor.context,context,anchor.start,anchor.end);
    return range ? {...anchor,...range,context} : anchor;
  }
  return mapReviewAnchors(review,update);
}
