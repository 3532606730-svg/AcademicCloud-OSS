import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import type { Json } from "./contracts.js";
import type { ResearchWorkstationWriteInput } from "./operations.js";
import { ResearchToolError } from "./tool-registry.js";
import { sharedCommentSpan, type ReviewRange, type SharedManuscriptBlock } from "../contracts/shared-manuscript-edits.js";
import { reviewGridPosition } from "../manuscripts/review-window.js";
import { patchLocations } from "./shared-patch.js";
import { validateReviewText } from "./shared-review.js";

export type ReviewRequest = "shared_review_page"|"shared_review_check"|"shared_review_apply"|"shared_review_receipt";
type Grant = {account:string;action:string;fields:Json;before:Json|null};
const digest=(s:unknown):s is string=>typeof s==="string" && /^[a-f0-9]{64}$/u.test(s);
const invalid=():never=>{throw new ResearchToolError("source_changed");};

// Only identifiers and coordinates needed for access and preview leave the
// Core before approval. The full proposed text travels once, on dispatch.
function target(input:ResearchWorkstationWriteInput) {
  const fields=input.input as Record<string,Json>;
  const keys=["sharedId","editionId","accessScope","expectedRevision","parentId","blockId","kind","suggestionId","decision"];
  return {action:input.workstationWriteAction,fields:Object.fromEntries(keys.filter(k=>Object.hasOwn(fields,k)).map(k=>[k,fields[k]!]))};
}

export class DeviceSharedReview {
  private readonly active=new AsyncLocalStorage<Grant>();
  constructor(private readonly host:(account:string,kind:ReviewRequest,input:unknown)=>Promise<unknown>) {}

  private async request(account:string,kind:ReviewRequest,input:unknown) {
    const unknown=()=>new ResearchToolError(kind==="shared_review_apply" ? "outcome_unknown" : "capability_unavailable");
    let response:{statusCode:number;body?:Record<string,Json>}|null;
    try {
      response=await this.host(account,kind,input) as typeof response;
      // A transient read failure can occur during post-commit revalidation.
      // The host checks current membership again. Never repeat the mutation.
      if (kind!=="shared_review_apply" && response?.statusCode===503 && response.body?.error==="service_unreachable")
        response=await this.host(account,kind,input) as typeof response;
    } catch { throw unknown(); }
    if (response?.statusCode===200 && response.body && typeof response.body==="object") return response.body;
    if (response?.statusCode===400) throw new ResearchToolError("invalid_input");
    if (response?.statusCode===409) throw new ResearchToolError(response.body?.error==="conflict" ? "idempotency_conflict" : "source_changed");
    if (response && [401,403,404].includes(response.statusCode)) throw new ResearchToolError("not_found_or_forbidden");
    throw unknown();
  }
  read(account:string,query:Record<string,unknown>) {
    return this.request(account,"shared_review_page",query);
  }

  async withTarget<T>(account:string,input:ResearchWorkstationWriteInput,work:()=>T|Promise<T>,preparing:boolean) {
    const {action,fields}=target(input);
    if (preparing && action==="propose_shared_manuscript_patch")
      Object.assign(fields,patchLocations((input.input as Record<string,Json>).edits));
    const {before,tableIndex}=await this.request(account,"shared_review_check",{action,fields,preparing});
    if (preparing && (!before || typeof before!=="object" || Array.isArray(before) ||
        before.action!==action || before.revision!==fields.expectedRevision || !digest(before.reviewDigest))) return invalid();
    const proposal=input.input as Record<string,Json>;
    const anchor=proposal.anchor as unknown as ReviewRange | undefined;
    if (preparing && action==="propose_shared_review" && anchor?.endRow!==undefined) {
      const preview=before as Record<string,Json>;
      let table=preview.block as unknown as SharedManuscriptBlock | undefined;
      if (!table && Number.isSafeInteger(tableIndex)) {
        // Large tables are absent from bounded previews. Fetch the same page without revealing the selection.
        const page=await this.read(account,{editionId:fields.editionId,...(fields.sharedId && {sharedId:fields.sharedId}),startBlock:tableIndex});
        if (page.reviewDigest!==preview.reviewDigest) return invalid();
        table=(page.edition as unknown as {document?:{blocks?:SharedManuscriptBlock[]}})?.document?.blocks?.[0];
      }
      if (!table || table.type!=="table" || typeof proposal.quoteText!=="string" ||
          sharedCommentSpan([table],String(fields.blockId),anchor)?.quote!==proposal.quoteText) return invalid();
      const gridPosition=reviewGridPosition({columnSpans:table.columnSpans},anchor);
      if (gridPosition) preview.gridPosition=gridPosition;
    }
    return this.active.run({account,action,fields:input.input,before:before??null},work);
  }

  inspect(account:string,action:string,fields:Record<string,Json>,preparing:boolean) {
    const current=this.active.getStore();
    if (current?.account!==account || current.action!==action || !isDeepStrictEqual(current.fields,fields))
      throw new ResearchToolError("not_found_or_forbidden");
    if (!preparing) return;
    if (action==="propose_shared_review") validateReviewText(fields);
    return current.before ?? invalid();
  }

  async result(account:string,input:ResearchWorkstationWriteInput,operationKey:string,proposalDigest:string,before:Json,apply:boolean) {
    const ref=target(input);
    const reviewDigest=(before as Record<string,Json>)?.reviewDigest;
    if (!digest(reviewDigest)) return invalid();
    const reply=await this.request(account,apply ? "shared_review_apply" : "shared_review_receipt",
      {...ref,...(apply && {fields:input.input}),operationKey,proposalDigest,reviewDigest});
    if (!apply && reply.receipt===null) return null;
    const result=reply.result;
    if (reply.operationKey!==operationKey || reply.proposalDigest!==proposalDigest ||
      !result || typeof result!=="object" || Array.isArray(result) || typeof result.entityId!=="string" ||
      !Number.isSafeInteger(result.revision) || !digest(result.reviewDigest)) throw new ResearchToolError("outcome_unknown");
    return {entityId:result.entityId,revision:result.revision!,changeId:null,reviewDigest:result.reviewDigest};
  }
}
