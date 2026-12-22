import {splitRuns} from "./manuscript-word-paragraphs.js";
import {MAX_MANUSCRIPT_RUNS,mapRejectedWordRange,validWordReview,
  type ManuscriptBlockNode,type WordReview,type WordReviewAnchor,type WordReviewRevision} from "./manuscript-types.js";

// Removing the destination shifts a later source in the same paragraph.
// Use the recorded offsets even if both passages contain identical words.
function restoredSource(change:WordReviewRevision) {
  const {anchor,moveFrom:source,text}=change;
  if (change.kind!=="move" || !source) return;
  const same=anchor.blockId===source.blockId;
  const remaining=anchor.context.slice(0,anchor.start)+anchor.context.slice(anchor.end);
  const at=same && source.start>=anchor.end ? source.start-text.length : source.start;
  const base=same ? remaining : source.context;
  const context=base.slice(0,at)+text+base.slice(at);
  return {remaining,source:{blockId:source.blockId,context,start:at,end:at}};
}

/** Map a current-reading range when a move is rejected. An entire selection
 * inside the moved passage follows it. Partial intersections are ambiguous. */
export function wordMoveRejection(change:WordReviewRevision) {
  const plan=restoredSource(change);
  if (!plan) return;
  const map=(anchor:WordReviewAnchor,edge?:"head"|"tail",earlier=false)=>{
    const moved=remapMove(change,anchor,earlier,plan);
    if (!moved || !edge) return moved;
    // Moving one end of a multi-paragraph discussion to a different
    // paragraph or extending it to the boundary would quote unrelated text.
    if (moved.blockId!==anchor.blockId || moved.start===moved.end ||
        (edge==="head" ? moved.end!==moved.context.length : moved.start!==0)) return;
    return moved;
  };
  return {source:plan.source,map};
}

function remapMove(change:WordReviewRevision,anchor:WordReviewAnchor,earlier:boolean,plan:NonNullable<ReturnType<typeof restoredSource>>) {
  const {source,remaining}=plan;
  const dest=change.anchor;
  if (anchor.blockId!==source.blockId && anchor.blockId!==dest.blockId) return anchor;
  const {start,end}=anchor;
  if (anchor.context!==(anchor.blockId===dest.blockId ? dest.context : change.moveFrom!.context) ||
      start<0 || end<start || end>anchor.context.length) return;
  if (anchor.blockId===dest.blockId) {
    if (start>=dest.start && end<=dest.end && (start!==end || start>dest.start && start<dest.end)) {
      const delta=source.start-dest.start;
      return {...source,start:start+delta,end:end+delta};
    }
    if (start<dest.end && end>dest.start && (start>dest.start || end<dest.end)) return;
    const range=mapRejectedWordRange(change,start,end);
    if (!range) return;
    anchor={...anchor,...range,context:remaining};
  }
  if (anchor.blockId!==source.blockId) return anchor;
  const range=mapRejectedWordRange({...change,kind:"delete",anchor:source},anchor.start,anchor.end,earlier);
  return range && {...anchor,...range,context:source.context};
}

/** A single decision covers both locations. Rejection moves the original
 * inline runs, including typography, and rebases all other review entries. */
export function decideWordMove(blocks:readonly ManuscriptBlockNode[],review:WordReview,id:string,accept:boolean) {
  const index=review.revisions.findIndex(r=>r.id===id);
  const change=review.revisions[index];
  if (change?.kind!=="move" || !validWordReview(review,blocks)) return;
  const result=[...blocks];
  const revisions=review.revisions.filter(r=>r!==change);
  if (accept) return {blocks:result,wordReview:{comments:review.comments,revisions}};
  const plan=wordMoveRejection(change)!;
  const {source}=plan;
  const dest=change.anchor;
  const to=blocks.findIndex(b=>b.id===dest.blockId);
  const from=blocks.findIndex(b=>b.id===source.blockId);
  const current=result[to];
  if (current?.type!=="paragraph") return;
  const head=splitRuns(current,dest.start);
  const tail=splitRuns({...current,children:head.right},dest.end-dest.start);
  result[to]={...current,children:[...head.left,...tail.right]};
  const prior=result[from];
  if (prior?.type!=="paragraph") return;
  const split=splitRuns(prior,source.start);
  const children=[...split.left,...tail.left,...split.right];
  if (children.length>MAX_MANUSCRIPT_RUNS) return;
  result[from]={...prior,children};
  let ambiguous=false;
  const remap=(a:WordReviewAnchor,earlier=false,edge?:"head"|"tail")=>{
    const updated=plan.map(a,edge,earlier);
    if (!updated) ambiguous=true;
    return updated ?? a;
  };
  const wordReview={
    comments:review.comments.map(c=>({...c,anchor:remap(c.anchor,false,c.endAnchor ? "head" : undefined),
      ...(c.endAnchor && {endAnchor:remap(c.endAnchor,false,"tail")})})),
    revisions:revisions.map((r,i)=>({...r,anchor:remap(r.anchor,i<index && !r.paragraphBreak),
      ...(r.moveFrom && {moveFrom:remap(r.moveFrom,i<index)})})),
  };
  if (ambiguous || !validWordReview(wordReview,result)) return;
  return {blocks:result,wordReview};
}
