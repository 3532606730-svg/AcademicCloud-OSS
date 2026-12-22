import { nativeReviewRange } from "../contracts/shared-manuscript-edits.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { remapWordReview, type ManuscriptBlockNode, type WordReview, type WordReviewComment, type WordReviewRevision } from "@academiccloud/compute-contracts/manuscript-types";
import type { SharedManuscriptEditionView, SharedManuscriptDocument, SharedManuscriptSuggestionView } from "./shared-manuscripts.js";

// A file can choose arbitrary author strings and comment IDs. The key names
// the thread in one edition. It never represents a member or a permission.
// Text edits move offsets, and research cells can move with their stable IDs.
export function wordThreadKey(editionId:string, item:WordReviewComment) {
  const {id,author,text,date,dateUtc,anchor,endAnchor,parentId}=item;
  return "word_"+createHash("sha256").update(JSON.stringify([
    editionId,id,parentId,author,text,date,dateUtc,anchor.blockId,
    anchor.cellId ?? [anchor.row,anchor.column],endAnchor?.blockId,
    // Only native cross-cell threads add a key component. Keep existing thread IDs.
    ...(endAnchor?.row!==undefined ? [endAnchor.cellId ?? [endAnchor.row,endAnchor.column]] : []),
  ])).digest("hex");
}

// A decision is bound to this version and location, even for two identical
// changes in one sentence. The raw Word revision ID confers no authority.
export function wordRevisionKey(editionId:string, revision:number, change:WordReviewRevision) {
  const {id,kind,text,author,date,dateUtc,anchor:{blockId,row,column,start,end}}=change;
  return "word_change_"+createHash("sha256").update(JSON.stringify([
    editionId,revision,id,kind,text,author,date,dateUtc,blockId,row,column,start,end,
    ...(change.paragraphBreak===undefined ? [] : [change.paragraphBreak]),
    ...(change.moveFrom ? [change.moveFrom.blockId,change.moveFrom.start] : []),
    ...(change.formatChange===undefined ? [] : [change.formatChange]),
  ])).digest("hex");
}

// Only schema 1 passes the manuscript validator. Earlier opaque editions
// cannot introduce file threads by including a wordReview property.
export function editionReview(doc:SharedManuscriptDocument) {
  return doc.schemaVersion===1 ? doc.wordReview as WordReview | undefined : undefined;
}

// A whole-document replacement can carry valid offsets for a *different*
// occurrence of the same words. Compare to the editor's normal remapping
// before allowing an existing member reply to follow that file thread.
export function keepsWordReplyTargets(editionId:string, previous:SharedManuscriptDocument,
  next:SharedManuscriptDocument, keys:Set<string>, owned?:SharedManuscriptEditionView["ownerReview"]) {
  const file=editionReview(next);
  if (!file || (!keys.size && !owned)) return true;
  const comments=new Set(owned?.comments), revisions=new Set(owned?.revisions);
  const roots=new Map<string,WordReviewComment>();
  for (const c of file.comments) {
    if (c.parentId && comments.has(c.id)) comments.add(c.parentId);
    if (!c.parentId && keys.size && keys.has(wordThreadKey(editionId,c))) comments.add(c.id);
  }
  for (const c of file.comments) if (comments.has(c.id)) roots.set(wordThreadKey(editionId,c),c);
  if (!roots.size && !revisions.size) return true;
  const prior=editionReview(previous);
  if (!prior) return false;
  const selected=prior.comments.filter(c=>roots.has(wordThreadKey(editionId,c)));
  if (selected.length!==roots.size) return false;
  const edits=prior.revisions.filter(r=>revisions.has(r.id));
  const currentEdits=new Map(file.revisions.map(r=>[r.id,r]));
  // An editor can change the text, but cannot transfer a verified author's
  // comment or revision to a different occurrence of the same passage.
  const mapped=remapWordReview({comments:selected,revisions:edits},next.blocks as readonly ManuscriptBlockNode[]);
  return mapped.revisions.every(r=>isDeepStrictEqual(r.anchor,currentEdits.get(r.id)?.anchor) &&
    isDeepStrictEqual(r.moveFrom,currentEdits.get(r.id)?.moveFrom)) && mapped.comments.every(c=>{
    const current=roots.get(wordThreadKey(editionId,c));
    return current && isDeepStrictEqual(current.anchor,c.anchor) && isDeepStrictEqual(current.endAnchor,c.endAnchor);
  });
}

export function wordThreads(editionId:string, revision:number, review:WordReview,
  edition:{ownerLogin:string;ownerReview?:SharedManuscriptEditionView["ownerReview"]}):SharedManuscriptSuggestionView[] {
  const owned=new Set(edition.ownerReview?.comments);
  const byId=new Map<string,string>();
  const rows=review.comments.map<SharedManuscriptSuggestionView>(c=>{
    const {blockId,start,end,context}=c.anchor;
    const id=wordThreadKey(editionId,c);
    byId.set(c.id,id);
    const parentId=c.parentId===undefined ? undefined : byId.get(c.parentId);
    const anchor=nativeReviewRange(c.anchor,c.endAnchor);
    // Do not invent an original quote for a file. Only the current anchors
    // and the current reading are available. Long ranges use Show passage.
    const quoteText=parentId || c.endAnchor || end-start>4000 ? "" : context.slice(start,end);
    return {id,editionId,blockId,kind:"comment",origin:"document",fileAuthor:c.author,authorLogin:owned.has(c.id) ? edition.ownerLogin : "",isOwn:false,
      proposedText:c.text,rationale:"",quoteText,anchor,...(parentId && {parentId}),
      status:c.done ? "accepted" : "open",baseRevision:revision,createdAt:c.dateUtc ?? c.date ?? "",
      resolvedByLogin:null,resolvedAt:null};
  });
  const revisions=new Set(edition.ownerReview?.revisions);
  for (const r of review.revisions) {
    const {blockId}=r.anchor;
    rows.push({id:wordRevisionKey(editionId,revision,r),editionId,blockId,kind:r.kind,origin:"document",
      fileAuthor:r.author,authorLogin:revisions.has(r.id) ? edition.ownerLogin : "",isOwn:false,
      ...(r.paragraphBreak && {paragraphBreak:r.paragraphBreak}),
      ...(r.moveFrom && {moveFrom:{blockId:r.moveFrom.blockId,start:r.moveFrom.start,end:r.moveFrom.end}}),
      ...(r.formatChange && {formatChange:r.formatChange}),
      proposedText:r.text,rationale:"",quoteText:"",anchor:nativeReviewRange(r.anchor),
      status:"open",baseRevision:revision,createdAt:r.dateUtc ?? r.date ?? "",resolvedByLogin:null,resolvedAt:null});
  }
  return rows;
}
