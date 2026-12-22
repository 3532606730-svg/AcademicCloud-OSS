import { editionReview, wordRevisionKey, wordThreadKey } from "./word-threads.js";
import { position, windowOf, wordFormatUsage, wordMoveUsage } from "../manuscripts/review-window.js";
import { createHash } from "node:crypto";
import type { SharedManuscriptsService, SharedManuscriptBlock } from "./shared-manuscripts.js";
import { SharedProjectError } from "./service.js";

export function visibleBlock(block: SharedManuscriptBlock) {
  if (block.type !== "figure") return block;
  const {type,id,alt,caption,widthTwips,heightTwips,align} = block;
  return {type,id,alt,caption,widthTwips,heightTwips,align};
}

export function snapshot(svc:SharedManuscriptsService, actor:string, sharedId:string|null, editionId:string) {
  const {activity:_activity, invitation:_invitation, citationMaterial:_material, ...edition} = svc.getEdition(actor,sharedId,editionId);
  const suggestions = svc.listSuggestions(actor,sharedId,editionId);
  const contributions = svc.contributionLedger(actor,sharedId,editionId);
  const reviewDigest = createHash("sha256").update(JSON.stringify([edition,suggestions,contributions])).digest("hex");
  return {edition,suggestions,contributions,reviewDigest};
}

export function readSharedReview(svc:SharedManuscriptsService, actor:string, input:Record<string,unknown>) {
  const sharedId = typeof input.sharedId === "string" ? input.sharedId : null;
  if (!input.editionId) {
    if (input.startBlock !== undefined || input.startReview !== undefined || input.startWordReview !== undefined) throw new SharedProjectError(400,"invalid_input");
    const after = String(input.after ?? "");
    if (sharedId === null) {
      const result = svc.listDirectManuscripts(actor,after);
      return {editions:result.items.map(({id,title,ownerLogin,isOwner,permission})=>({id,title,ownerLogin,isOwner,permission})),after:result.after};
    }
    const ids = svc.listEditionIds(actor,sharedId).filter(id=>id>after);
    const editions = ids.slice(0,50).map(id=>{
      const {title,ownerLogin,isOwner,permission} = svc.editionAccess(actor,sharedId,id);
      return {id,title,ownerLogin,isOwner,permission};
    });
    return {editions,after:ids.length>50 ? ids[49] : null};
  }
  if (input.after !== undefined) throw new SharedProjectError(400,"invalid_input");
  const {edition,suggestions,contributions,reviewDigest} = snapshot(svc,actor,sharedId,String(input.editionId));
  const {ownerReview,...visibleEdition}=edition;
  const comments=new Set(ownerReview?.comments), revisions=new Set(ownerReview?.revisions);
  const native = editionReview(edition.document);
  const blocks = windowOf(edition.document.blocks.map(visibleBlock),Number(input.startBlock ?? 0),native ? 32000 : 48000);
  const reviews = windowOf(suggestions,Number(input.startReview ?? 0),native ? 32000 : 48000);
  const word = native && windowOf([
    ...native.comments.map(c=>{
      const {anchor,endAnchor,...item}=c;
      return {...item,...(comments.has(c.id) && {memberLogin:edition.ownerLogin}),anchor:position(anchor),...(endAnchor && {endAnchor:position(endAnchor)}),
        ...(!c.parentId && {sharedThreadId:wordThreadKey(edition.id,c)})};
    }),
    ...native.revisions.map(r=>{
      const {anchor,moveFrom,...item}=r;
      return {...item,...(moveFrom && {moveFrom:position(moveFrom)}),sharedRevisionId:wordRevisionKey(edition.id,edition.revision,r),
        ...(revisions.has(item.id) && {memberLogin:edition.ownerLogin}),anchor:position(anchor)};
    }),
  ],Number(input.startWordReview ?? 0),32000);
  return {
    edition:{...visibleEdition,document:{...edition.document,blocks:blocks.page,
      ...(word && {wordReview:{comments:word.page.filter(row=>"done" in row),revisions:word.page.filter(row=>"kind" in row)}})}},
    ...(native && {wordThreadUsage:
      "File authors are display metadata only. Only memberLogin verifies an account on a native Word entry. Use the root sharedThreadId as parentId for a reply or suggestionId for an explicitly requested resolve/reopen. Use sharedRevisionId as suggestionId for one explicitly requested accept or reject of a tracked edit. Never use raw file ids. Member replies are in suggestions."}),
    ...(word?.page.some(row=>"kind" in row && row.kind==="format") && {wordFormatUsage}),
    ...(word?.page.some(row=>"kind" in row && row.kind==="move") && {wordMoveUsage}),
    suggestions:reviews.page, contributions, reviewDigest,
    nextStartBlock:blocks.next, nextStartReview:reviews.next, nextStartWordReview:word?.next ?? null,
  };
}
