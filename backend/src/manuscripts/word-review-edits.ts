import {z} from "zod";
import {
  addWordComment, wordChangeLocation, wordReviewSurroundings, decideWordFormatting, decideWordMove, decideWordParagraphBreak, decideWordRevision, manuscriptCellText, setWordThreadDone, validWordReview,
  type ManuscriptBlockNode, type WordReview, type WordReviewAnchor, type WordReviewComment,
  type WordReviewRevision,
} from "@academiccloud/compute-contracts/manuscript-types";
import {reviewGridPosition} from "./review-window.js";
import {ManuscriptError} from "./validation.js";
import {revertWordText,wordDecisionSummary} from "./review-text.js";

const entryId=z.string().min(1).max(256);
const body=z.string().min(1).max(4000).refine(s=>!!s.trim() && !s.includes("\r"));
const index=z.int().min(1).max(5000);
export const reviewEdits=[
  z.strictObject({op:z.literal("review"),decision:z.enum(["accept","reject","resolve","reopen"]),id:entryId}),
  z.strictObject({op:z.literal("comment"),blockIndex:index,row:index.optional(),column:index.optional(),quote:body,text:body}),
  z.strictObject({op:z.literal("reply"),parentId:entryId,text:body}),
] as const;
type ReviewEdit=z.infer<typeof reviewEdits[number]>;
export type ReviewStamp={id:string;date:string;dateUtc:string};
export function isReviewEdit(edit:{op:string}):edit is ReviewEdit {
  return edit.op==="review" || edit.op==="comment" || edit.op==="reply";
}
function conflict():never { throw new ManuscriptError("conflict","review_anchor_changed"); }

function commentTarget(block:ManuscriptBlockNode,edit:Extract<ReviewEdit,{op:"comment"}>):WordReviewAnchor {
  const {row,column,quote}=edit;
  const cell=row!==undefined && column!==undefined && block.type==="table" ? block.rows[row-1]?.[column-1] :
    row===undefined && column===undefined && "children" in block ? block.children : undefined;
  if (cell===undefined) return conflict();
  const context=manuscriptCellText(cell);
  const start=context.indexOf(quote);
  if (start<0 || context.lastIndexOf(quote)!==start) return conflict();
  return {blockId:block.id,context,start,end:start+quote.length,
    ...(row!==undefined && column!==undefined && {row:row-1,column:column-1})};
}

function revertBlock(block:ManuscriptBlockNode,change:WordReviewRevision):ManuscriptBlockNode {
  if ("children" in block) {
    const children=revertWordText(block.children,change);
    if (!children || typeof children==="string") return conflict();
    return {...block,children};
  }
  const {row,column}=change.anchor;
  // Tracked text cannot replace a research cell behind its evidence/manual protection.
  if (block.type!=="table" || block.research || row===undefined || column===undefined) return conflict();
  const cell=block.rows[row]?.[column] ?? conflict();
  const rows=block.rows.map(r=>[...r]);
  rows[row]![column]=revertWordText(cell,change) ?? conflict();
  return {...block,rows};
}

export function applyWordReviewEdit(blocks:ManuscriptBlockNode[],review:WordReview,edit:ReviewEdit,
  signature?:ReviewStamp & {login:string}) {
  const locate=(a:WordReviewAnchor)=>blocks.findIndex(b=>b.id===a.blockId);
  let target:WordReviewComment|WordReviewRevision;
  let location:ReturnType<typeof wordChangeLocation>;
  let next:WordReview;
  let summary:string;
  let added:WordReviewComment|undefined;
  if (edit.op==="review" && (edit.decision==="accept" || edit.decision==="reject")) {
    const change=review.revisions.find(r=>r.id===edit.id) ?? conflict();
    location=wordChangeLocation(blocks,change) ?? conflict();
    const accepted=edit.decision==="accept";
    if (change.kind==="move" || change.kind==="format" || change.paragraphBreak!==undefined) {
      const decide=change.kind==="move" ? decideWordMove : change.kind==="format" ? decideWordFormatting : decideWordParagraphBreak;
      const result=decide(blocks,review,change.id,accepted) ?? conflict();
      blocks=result.blocks;
      next=result.wordReview;
    } else {
      next=decideWordRevision(review,change.id,accepted) ?? conflict();
      const i=locate(change.anchor);
      if (!accepted) blocks[i]=revertBlock(blocks[i] ?? conflict(),change);
    }
    target=change;
    summary=wordDecisionSummary(change,accepted);
  } else {
    const rootId=edit.op==="review" ? edit.id : edit.op==="reply" ? edit.parentId : undefined;
    const root=rootId===undefined ? undefined : review.comments.find(c=>c.id===rootId && !c.parentId) ?? conflict();
    if (edit.op==="review") {
      const done=edit.decision==="resolve";
      target=root ?? conflict();
      next=setWordThreadDone(review,target.id,done) ?? conflict();
      summary=done ? "解决 Word 批注" : "重新打开 Word 批注";
    } else {
      if (!signature?.login) return conflict();
      const {id,date,dateUtc,login}=signature;
      const anchor=edit.op==="comment" ? commentTarget(blocks[edit.blockIndex-1] ?? conflict(),edit) : root!.anchor;
      added={id,author:login,date,dateUtc,text:"【AI 助手】"+edit.text.trim(),done:false,anchor,
        ...(root && {parentId:root.id,...(root.endAnchor && {endAnchor:root.endAnchor})})};
      next=addWordComment(review,added) ?? conflict();
      target=root ?? added;
      summary=root ? "回复 Word 批注" : "添加 Word 批注";
    }
  }
  if (!validWordReview(next,blocks)) return conflict();
  const {anchor,author,text}=target;
  const {row,column,start,end,context}=anchor;
  const tail="endAnchor" in target ? target.endAnchor : undefined;
  if (!("kind" in target) && !tail && start===end)
    location={blockIndex:locate(anchor)+1,...wordReviewSurroundings(context.slice(0,start),context.slice(start))};
  const excerpt=(s:string)=>s.length<=4000 ? s : s.slice(0,3999).toWellFormed()+"…";
  const quote=tail ? excerpt(context.slice(start,end))+" … "+excerpt(tail.context.slice(0,tail.end)) : excerpt(context.slice(start,end));
  const index=locate(anchor),block=blocks[index];
  const grid=block?.type==="table" ? reviewGridPosition(block,{...anchor,
    ...(tail?.row!==undefined && tail.column!==undefined && {endRow:tail.row,endColumn:tail.column})}) : undefined;
  const wordReviewChange={
    blockIndex:index+1,author,text,...(location && {location}),
    ...(row!==undefined && column!==undefined && {row:row+1,column:(grid?.column ?? column)+1}),
    ...(tail && {endBlockIndex:locate(tail)+1}),
    ...(tail?.row!==undefined && tail.column!==undefined && {endRow:tail.row+1,endColumn:(grid?.endColumn ?? tail.column)+1}),
    ...("kind" in target ? {kind:target.kind,...(target.paragraphBreak && {paragraphBreak:target.paragraphBreak}),
      ...(target.formatChange && {formatChange:target.formatChange})} : {kind:"comment",quote,
      replyCount:review.comments.filter(c=>c.parentId===target.id).length}),
    ...(added && {signedBy:added.author,signedText:added.text}),
  };
  return {blocks,next,wordReviewChange,summary:"AI 助手"+summary};
}
