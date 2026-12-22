import { v49PatchSchema, v51PatchSchema, patchSchema, patchContext, patchPreview, applyEditionPatch } from "./shared-patch.js";
import { orderedWordCells, wordReviewSurroundings, wordChangeLocation, type ManuscriptBlockNode } from "@academiccloud/compute-contracts/manuscript-types";
import {reviewGridPosition} from "../manuscripts/review-window.js";
import { editionReview, wordRevisionKey, wordThreads } from "../shared-projects/word-threads.js";
import { validSuggestedWording, sharedCommentSpan, type ReviewRange } from "../contracts/shared-manuscript-edits.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { SharedProjectError } from "../shared-projects/service.js";
import { parseBoundedToolObject } from "./tool-input.js";
import { providerDigest, ResearchProviderError } from "./provider-model.js";
import { reviewFieldText, type SharedManuscriptBlock, type SharedManuscriptsService } from "../shared-projects/shared-manuscripts.js";
import { visibleBlock, snapshot } from "../shared-projects/review-view.js";
export { readSharedReview } from "../shared-projects/review-view.js";
import type { Json } from "./contracts.js";

export const SHARED_REVIEW_WRITES: ReadonlySet<string> = new Set(["propose_shared_review", "decide_shared_review", "propose_shared_manuscript_patch"]);

const string = (maxLength: number): Json => ({ type:"string", minLength:1, maxLength });
const id = string(128);
const offset = { type:"integer", minimum:0 };
const target = { sharedId:id, editionId:id, accessScope:string(512), expectedRevision:{type:"integer",minimum:1} };
export const v49PatchFields = {...target,edits:v49PatchSchema};
export const v51PatchFields = {...target,edits:v51PatchSchema};
export const sharedPatchFields = {...target,edits:patchSchema};
export const sharedReadFields = { sharedId:id, editionId:id, after:id, startBlock:offset, startReview:offset, startWordReview:offset };
export const reviewRequired = ["editionId","accessScope","expectedRevision"];
export const priorReviewFields = {
  ...target, blockId:id, kind:{type:"string",enum:["comment","replace","insert","delete"]},
  parentId:id, rationale:string(2000), quoteText:string(4000), proposedText:string(8000),
  anchor:{type:"object",additionalProperties:false,required:["start","end"],
    properties:{start:offset,end:offset,item:offset,row:offset,column:offset,cellId:id}},
};
export const v46ReviewFields = {
  ...priorReviewFields,
  anchor:{...priorReviewFields.anchor,properties:{...priorReviewFields.anchor.properties,endBlockId:id}},
};
export const v47ReviewFields = {...v46ReviewFields,quoteText:{type:"string",maxLength:4000}};
export const reviewFields = {
  ...v47ReviewFields,
  anchor:{...v47ReviewFields.anchor,properties:{...v47ReviewFields.anchor.properties,endRow:offset,endColumn:offset,endCellId:id}},
};
export const decisionFields = {
  ...target, suggestionId:id, decision:{type:"string",enum:["accepted","rejected","open"]},
};

export function validateReviewText(fields:Record<string,Json>):void {
  const anchor=fields.anchor as unknown as ReviewRange | undefined;
  if (anchor && (fields.parentId || (fields.kind==="insert"
    ? anchor.start!==anchor.end || fields.quoteText
    : !fields.quoteText || (!anchor.endBlockId && anchor.start>=anchor.end))))
    throw new SharedProjectError(400,"invalid_input");
  if (anchor && (anchor.endBlockId || anchor.endRow!==undefined || anchor.endColumn!==undefined || anchor.endCellId!==undefined)) {
    const {row,column,endRow,endColumn,endBlockId}=anchor;
    const table=endBlockId===fields.blockId;
    if (!endBlockId || fields.kind!=="comment" || anchor.item!==undefined || anchor.end===0 ||
        typeof fields.quoteText!=="string" || !fields.quoteText.includes(table && row===endRow ? "\t" : "\n") ||
        (table ? row===undefined || column===undefined || endRow===undefined || endColumn===undefined ||
          !orderedWordCells(row,column,endRow,endColumn)
        : row!==undefined || column!==undefined || anchor.cellId!==undefined ||
          endRow!==undefined || endColumn!==undefined || anchor.endCellId!==undefined))
      throw new SharedProjectError(400,"invalid_input");
  }
  if (fields.kind === "comment" && (!String(fields.proposedText ?? "").trim() || String(fields.proposedText).length > 2000) ||
      (fields.kind === "insert" || fields.kind === "replace") && !validSuggestedWording(fields.proposedText,anchor) ||
      fields.kind === "delete" && fields.proposedText !== undefined)
    throw new SharedProjectError(400,"invalid_input");
}

export function checkSharedReview(svc:SharedManuscriptsService, actor:string, action:string, fields:Record<string,Json>, preparing:boolean, includeText=true) {
  const sharedId = typeof fields.sharedId === "string" ? fields.sharedId : null;
  const editionId = String(fields.editionId);
  const deciding = action === "decide_shared_review";
  const patch=action==="propose_shared_manuscript_patch";
  const access = svc.editionAccess(actor,sharedId,editionId);
  if (!access.accessScope || fields.accessScope !== access.accessScope ||
      (access.permission !== "edit" && (patch || deciding || access.permission !== "comment")))
    throw new SharedProjectError(404,"not_found");
  // Receipts for a successful edit remain readable after that edit advances the revision.
  if (!preparing) return;
  const {edition,suggestions,reviewDigest} = snapshot(svc,actor,sharedId,editionId);
  if (fields.expectedRevision !== edition.revision) throw new SharedProjectError(409,"revision_conflict");
  if (patch) return {action,title:edition.title,ownerLogin:edition.ownerLogin,revision:edition.revision,
    reviewVersion:access.reviewVersion,reviewDigest,...patchContext(edition.document,fields,includeText)};
  const targetId = deciding ? fields.suggestionId : fields.parentId;
  const file = typeof targetId==="string" && targetId.startsWith("word_") ? editionReview(edition.document) : undefined;
  const suggestion = (file ? wordThreads(editionId,edition.revision,file,edition) : suggestions).find(item=>item.id===targetId);
  if (targetId && !suggestion) throw new SharedProjectError(404,"not_found");
  if (suggestion?.parentId) throw new SharedProjectError(400,"invalid_input");
  if (deciding) {
    if (suggestion?.origin==="document" && suggestion.kind==="comment" && fields.decision==="rejected") throw new SharedProjectError(400,"invalid_input");
    if (fields.decision === "open" ? suggestion?.kind !== "comment" || suggestion.status !== "accepted"
      : suggestion?.status !== "open") throw new SharedProjectError(409,"revision_conflict");
  } else {
    if (suggestion?.origin==="document" && suggestion.kind!=="comment") throw new SharedProjectError(400,"invalid_input");
    if (includeText) {
      validateReviewText(fields);
      const range=fields.anchor as unknown as ReviewRange | undefined;
      if (range?.endBlockId && sharedCommentSpan(edition.document.blocks,String(fields.blockId),range)?.quote!==fields.quoteText)
        throw new SharedProjectError(409,"revision_conflict");
    }
    if (suggestion ? fields.kind !== "comment" || (fields.blockId !== undefined && fields.blockId !== suggestion.blockId) : !fields.blockId)
      throw new SharedProjectError(400,"invalid_input");
    if (suggestion && suggestion.status !== "open") throw new SharedProjectError(409,"revision_conflict");
  }
  const change=deciding && file && suggestion?.kind!=="comment"
    ? file.revisions.find(r=>wordRevisionKey(editionId,edition.revision,r)===targetId) : undefined;
  const passage=suggestion?.origin==="document" && suggestion.anchor?.endBlockId
    ? sharedCommentSpan(edition.document.blocks,suggestion.blockId,suggestion.anchor)?.quote : undefined;
  const blockId = suggestion?.blockId ?? fields.blockId;
  const index = edition.document.blocks.findIndex(row=>row.id===blockId);
  const block = edition.document.blocks[index];
  const range=suggestion?.anchor ?? fields.anchor as unknown as ReviewRange | undefined;
  const gridPosition=range && block?.type==="table" && reviewGridPosition({columnSpans:block.columnSpans},range);
  let location=change && wordChangeLocation(edition.document.blocks as readonly ManuscriptBlockNode[],change);
  const point=suggestion?.kind==="comment" && suggestion.anchor;
  if (block && point && point.endBlockId===undefined && point.item===undefined && point.start===point.end) {
    // A member's original quote may survive deletion. Locate the point in the current text.
    const context=reviewFieldText(block,point,"",true);
    location={blockIndex:index+1,...wordReviewSurroundings(context.slice(0,point.start),context.slice(point.start))};
  }
  if (!block && !suggestion && (fields.kind !== "insert" || fields.anchor)) throw new SharedProjectError(409,"revision_conflict");
  return {action,title:edition.title,ownerLogin:edition.ownerLogin,revision:edition.revision,blockId,reviewVersion:access.reviewVersion,
    ...(!includeText && !suggestion && fields.kind==="comment" && block?.type==="table" && {tableIndex:index}),
    ...(location && {location}),...(gridPosition && {gridPosition}),
    ...(!location && (suggestion?.kind ?? fields.kind)!=="comment" && {blockIndex:index+1}),
    ...(block && Buffer.byteLength(JSON.stringify(visibleBlock(block))) <= 8000 && {block:visibleBlock(block)}),
    ...(suggestion && {suggestion:passage ? {...suggestion,quoteText:passage} : suggestion}), reviewDigest};
}

// Workstation checks do not send proposed text or anchors before approval.
export function reviewPreview(before:Record<string,Json>,fields:Record<string,Json>,current:boolean):Record<string,unknown> {
  if (before.action==="propose_shared_manuscript_patch") return patchPreview(before,fields);
  const {blockIndex,...original}=before;
  const change=(before.suggestion ?? fields) as Record<string,Json>;
  if (!current) {
    if (change.kind==="comment") delete original.location;
    return original;
  }
  if (fields.kind==="insert" && (String(fields.blockId).trim()!==fields.blockId || (change.anchor && blockIndex===0)))
    throw new SharedProjectError(400,"invalid_input");
  if (!change.anchor || change.origin==="document" || change.kind==="comment" || fields.parentId || !before.block)
    return before;
  const range=change.anchor as unknown as ReviewRange;
  const text=reviewFieldText(before.block as unknown as SharedManuscriptBlock,range,String(change.quoteText ?? ""),change.kind==="insert");
  return {...before,location:{blockIndex,...wordReviewSurroundings(text.slice(0,range.start),text.slice(range.end))}};
}

export function applySharedPatch(svc:SharedManuscriptsService,actor:string,input:Record<string,unknown>) {
  const project=typeof input.sharedId==="string" ? input.sharedId : null;
  const id=String(input.editionId);
  const edition=svc.getEdition(actor,project,id);
  if (edition.revision!==input.expectedRevision) throw new SharedProjectError(409,"revision_conflict");
  const document=applyEditionPatch(edition.document,input.edits,edition.revision);
  svc.saveRevision(actor,project,id,{expectedRevision:edition.revision,accessScope:String(input.accessScope),document},"agent");
  const saved=snapshot(svc,actor,project,id);
  return {entityId:id,value:{entry:{id,revision:saved.edition.revision,reviewDigest:saved.reviewDigest}}};
}

export function applySharedReview(svc:SharedManuscriptsService, actor:string, input:Record<string,unknown>, deciding:boolean) {
  const {sharedId=null,editionId, ...fields} = input;
  const project = sharedId as string|null, id = String(editionId);
  const suggestion = deciding
    ? svc.resolveSuggestion(actor,project,id,String(fields.suggestionId),fields.decision as "accepted"|"rejected"|"open","agent",String(fields.accessScope),Number(fields.expectedRevision)).suggestion
    : svc.addSuggestion(actor,project,id,fields as Parameters<SharedManuscriptsService["addSuggestion"]>[3],"agent");
  const {edition,reviewDigest} = snapshot(svc,actor,project,id);
  return {entityId:suggestion.id,value:{entry:{id:suggestion.id,revision:edition.revision,reviewDigest}}};
}

type ReviewEndpoint = "check" | "apply" | "receipt";
type ReviewRequest = {
  action:string; fields:Record<string,Json>; preparing:boolean;
  operationKey:string; proposalDigest:string; reviewDigest:string;
};
const digestField = {type:"string",pattern:"^[a-f0-9]{64}$"};
const receiptFields = {
  operationKey:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"},
  proposalDigest:digestField, reviewDigest:digestField,
};
const proposalTarget = {...target,blockId:id,kind:reviewFields.kind,parentId:id};

function parseRequest(endpoint:ReviewEndpoint, input:Json) {
  const properties = {action:{type:"string",enum:[...SHARED_REVIEW_WRITES]},fields:{type:"object"},
    ...(endpoint==="check" ? {preparing:{type:"boolean"}} : receiptFields)};
  const request = parseBoundedToolObject(input,{type:"object",properties,required:Object.keys(properties),additionalProperties:false}) as ReviewRequest;
  const deciding = request.action==="decide_shared_review";
  if (request.action==="propose_shared_manuscript_patch") {
    const preview={...target,previewSelection:{type:"object",additionalProperties:false,required:["blockId","anchor"],
      properties:{blockId:id,anchor:reviewFields.anchor}},previewBlocks:{type:"array",items:{type:"integer",minimum:1,maximum:5000},maxItems:64},
      previewNotes:{type:"array",items:string(64),maxItems:64},
      previewNoteTexts:{type:"array",items:string(64),minItems:1,maxItems:64,uniqueItems:true},
      previewSources:{type:"array",items:string(64),minItems:1,maxItems:64,uniqueItems:true}};
    parseBoundedToolObject(request.fields,{type:"object",additionalProperties:false,
      properties:endpoint==="apply" ? sharedPatchFields : endpoint==="check" && request.preparing ? preview : target,
      required:endpoint==="apply" ? [...reviewRequired,"edits"] : reviewRequired});
    return request;
  }
  parseBoundedToolObject(request.fields,{type:"object",additionalProperties:false,
    properties:deciding ? decisionFields : endpoint==="apply" ? reviewFields : proposalTarget,
    required:[...reviewRequired,...(deciding ? ["suggestionId","decision"] : ["kind"])]});
  if (!deciding && (request.fields.parentId ? request.fields.kind!=="comment" : !request.fields.blockId))
    throw new SharedProjectError(400,"invalid_input");
  return request;
}

export function runSharedReview(database:SqliteDatabase, svc:SharedManuscriptsService, actor:string, endpoint:ReviewEndpoint, input:Json) {
  try {
    const {action,fields,preparing,operationKey,proposalDigest,reviewDigest} = parseRequest(endpoint,input);
    const transaction = database.transaction(()=>{
      const before = checkSharedReview(svc,actor,action,fields,endpoint==="check" && preparing,false);
      if (endpoint==="check") {
        if (!before) return {before:null};
        if ("originals" in before) return {before};
        // Keep the page cursor outside the saved preview so old approvals retain their digest.
        const {tableIndex,...preview}=before;
        return {before:preview,...(!preview.block && tableIndex!==undefined && {tableIndex})};
      }

      // Recheck the live grant above, even for a replay. An earlier write may
      // itself have changed the edition, so check the snapshot only on first use.
      const deciding = action==="decide_shared_review";
      const keys = action==="propose_shared_manuscript_patch" ? target : deciding ? decisionFields : proposalTarget;
      const targetDigest = providerDigest([action,Object.fromEntries(Object.entries(fields).filter(([key])=>Object.hasOwn(keys,key)))]);
      const inputDigest = providerDigest(fields);
      const prior = database.prepare<[string,string],{
        proposal_digest:string; review_digest:string; target_digest:string; input_digest:string;
        entity_id:string; revision:number; result_digest:string;
      }>("SELECT * FROM shared_review_receipts WHERE account_id=? AND operation_key=?").get(actor,operationKey);
      if (prior) {
        if (prior.proposal_digest!==proposalDigest || prior.review_digest!==reviewDigest || prior.target_digest!==targetDigest ||
            endpoint==="apply" && prior.input_digest!==inputDigest) throw new SharedProjectError(409,"conflict");
        return {operationKey,proposalDigest,result:{entityId:prior.entity_id,changeId:null,revision:prior.revision,reviewDigest:prior.result_digest}};
      }
      if (endpoint==="receipt") return {receipt:null};
      if (checkSharedReview(svc,actor,action,fields,true)?.reviewDigest!==reviewDigest)
        throw new SharedProjectError(409,"revision_conflict");
      const {entityId,value:{entry}} = action==="propose_shared_manuscript_patch" ? applySharedPatch(svc,actor,fields) : applySharedReview(svc,actor,fields,deciding);
      database.prepare(`INSERT INTO shared_review_receipts
        (account_id,operation_key,proposal_digest,review_digest,target_digest,input_digest,entity_id,revision,result_digest)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(actor,operationKey,proposalDigest,reviewDigest,targetDigest,inputDigest,entityId,entry.revision,entry.reviewDigest);
      return {operationKey,proposalDigest,result:{entityId,changeId:null,revision:entry.revision,reviewDigest:entry.reviewDigest}};
    });
    return endpoint==="apply" ? transaction.immediate() : transaction();
  } catch (error) {
    if (error instanceof ResearchProviderError && error.code==="invalid_input") throw new SharedProjectError(400,"invalid_input");
    throw error;
  }
}
