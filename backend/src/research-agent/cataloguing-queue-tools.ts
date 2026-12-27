import { createHash } from "node:crypto";
import { cataloguingBatchId, type CataloguingFilter, type CataloguingQueuePort, type CataloguingQueueResult } from "../suggestions/cataloguing-queue.js";
import { SuggestionError } from "../suggestions/cataloguing-states.js";
import type { CoreExecutionContext, Json, ToolResult } from "./contracts.js";
import { batchSelection, libraryOf } from "./library-state-tool.js";
import { selectionJson, selectionReceipt } from "../library/holding-selection.js";
import { LibraryError } from "../library/library-service.js";
import { providerJson } from "./provider-model.js";
import type { ResearchAgentStore } from "./store.js";
import { parseBoundedToolObject } from "./tool-input.js";
import { ResearchToolError, type RegisteredResearchTool } from "./tool-registry.js";

import { START_CATALOGUING, CATALOGUING_STATUS } from "./catalogue-contract.js";
export { START_CATALOGUING, CATALOGUING_STATUS };
const noBatch = (libraryId:string):ToolResult<Json> => ({
  ok:true, value:{libraryId,state:"no_batch_in_conversation"}, receiptIds:[], operationReceiptId:null,
});

export function cataloguingQueueTools(store:ResearchAgentStore,queue:CataloguingQueuePort):RegisteredResearchTool[] {
  return [START_CATALOGUING,CATALOGUING_STATUS].map(name=>{
    const start=name===START_CATALOGUING;
    const schema:Json=start ? {type:"object",additionalProperties:false,properties:{filter:{enum:["uncatalogued","incomplete"]},scope:{enum:["selected","library"]}}}
      : {type:"object",additionalProperties:false,properties:{batchId:{type:"string",pattern:"^[a-f0-9]{64}$"}}};
    async function run(context:CoreExecutionContext,input:Json,replay:boolean):Promise<ToolResult<Json>> {
      const account=context.authenticatedAccountId, library=libraryOf(store,context);
      const {filter="uncatalogued",batchId,scope} = input as {filter?:CataloguingFilter;batchId?:string;scope?:"selected"|"library"};
      const selected=start ? batchSelection(store,context,scope) : undefined;
      const requestId=createHash("sha256").update(JSON.stringify([context.runId,context.toolCallId])).digest("hex");
      const expected=start ? cataloguingBatchId(account,library,requestId) : batchId ?? store.latestLibraryBatch(context, library, "cataloguing");
      // Only this conversation's receipts are visible here. Do not infer a Library-wide queue state.
      if (expected === undefined) return noBatch(library);
      let status:CataloguingQueueResult;
      try { status=start && !replay ? await queue.start(account,library,filter,requestId,selected) : await queue.status(account,library,expected); }
      catch(error) {
        const code=error instanceof SuggestionError || error instanceof LibraryError ? (error.code==="not_found" ? "not_found_or_forbidden" : error.code==="conflict" ? "idempotency_conflict":"invalid_input")
          : error instanceof ResearchToolError ? error.code : null;
        if (code!=="not_found_or_forbidden" && code!=="idempotency_conflict" && code!=="invalid_input") throw error;
        return {ok:false,error:{code,retry:"never",messageKey:`research_agent.${code}`}};
      }
      if (status.libraryId!==library || status.batchId!==expected || start && (status.filter!==filter ||
        status.selectionDigest!==selectionReceipt(selectionJson(selected)).selectionDigest)) throw new ResearchToolError("source_changed");
      // Timing is live UI telemetry, not evidence for the conversation receipt.
      const value = { ...status };
      for (const key of ["progress", "existing"] as const) {
        if (!status[key]?.timing) continue;
        const { timing, ...counts } = status[key];
        value[key] = counts;
      }
      return {ok:true,value,receiptIds:[],operationReceiptId:start ? status.batchId : null};
    }
    return {definition:{name,version:"library_cataloguing_v1",effect:start?"write":"read",replay:start?"core_operation_receipt":"reauthorize_read",
      requiredPermissions:["library_metadata_manage"],inputSchema:schema,outputSchema:{type:"object"},timeoutMs:15_000,maxOutputBytes:2048,
      description:start?"Queue cataloguing on the zero-cost Local Pull worker. Omit scope to use the checked editions, or the current Library when none were selected. Use scope=library with a selection only when the researcher explicitly asks for the entire Library. Use incomplete for incomplete records. Queued or retried jobs are pending; to count only use discover_uncatalogued_library_pdfs."
        :"Check current cataloguing progress. Omit batchId for the latest request in this conversation and Library. no_batch_in_conversation means no batch is linked here; other requests may be running. Progress covers new work; existing covers earlier jobs reused by this request. Processing success does not establish that metadata was accepted."},
      parse:input=>parseBoundedToolObject(input,schema),execute:(ctx,input)=>run(ctx,input,false),
      ...(start && {recover:(ctx:CoreExecutionContext,input:Json)=>run(ctx,input,true)}),
      async revalidate(ctx,input,result,phase) {
        if (!result.ok || phase === "fresh") return;
        // A later submission must not change the meaning of a previous check, even on replay.
        if (result.value && typeof result.value==="object" && !Array.isArray(result.value) && result.value.state==="no_batch_in_conversation") {
          if (start || providerJson(input)!=="{}" || providerJson(result)!==providerJson(noBatch(libraryOf(store,ctx))))
            throw new ResearchToolError("source_changed");
          return;
        }
        const {progress:previousProgress,existing:previousJobs,...saved}=result.value as unknown as CataloguingQueueResult;
        // Replaying an implicit reference must stay bound to the batch originally observed.
        const current=await run(ctx,start ? input : {batchId:saved.batchId},true);
        if (!current.ok) throw new ResearchToolError(current.error.code);
        const {progress:currentProgress,existing:currentJobs,...fresh}=current.value as unknown as CataloguingQueueResult;
        if (result.operationReceiptId!==current.operationReceiptId || saved.batchId!==fresh.batchId ||
          saved.libraryId!==fresh.libraryId || saved.filter!==fresh.filter ||
          (saved.state==="submitted" && (fresh.state==="scanning" || providerJson(saved)!==providerJson({...fresh,state:saved.state})))) throw new ResearchToolError("source_changed");
      }};
  });
}
