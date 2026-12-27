import { createHash } from "node:crypto";
import type { CataloguingProgress } from "../catalog-batch/history.js";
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

type ObservedProgress = CataloguingProgress & Pick<CataloguingQueueResult, "workerObservation">;
function snapshot(progress: ObservedProgress, report?: CataloguingQueueResult["workerObservation"]): ObservedProgress {
  const { timing, workerObservation: _discarded, ...counts } = progress;
  if (!report) return counts;
  const { samples, nuExtract3, paddleConfigured, paddleInvoked } = report;
  if (samples === 0 && nuExtract3 === 0 && paddleConfigured === 0 && paddleInvoked === 0)
    return { ...counts, workerObservation: { samples, nuExtract3, paddleConfigured, paddleInvoked } };
  if (!timing?.stagesMs) return counts;
  const { download, parse, inference, submit } = timing.stagesMs;
  const valid = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 99_999_999;
  if (![samples, nuExtract3, paddleConfigured, paddleInvoked].every(valid) ||
    !samples || samples > Math.min(100, counts.succeeded) || nuExtract3 > samples || paddleConfigured > nuExtract3 ||
    paddleInvoked > paddleConfigured || !valid(download) || !valid(parse) || !valid(inference) || !valid(submit)) return counts;
  return { ...counts, workerObservation: { samples, nuExtract3, paddleConfigured, paddleInvoked },
    timing: { stagesMs: { download, parse, inference, submit } } };
}

export function cataloguingQueueTools(store:ResearchAgentStore,queue:CataloguingQueuePort):RegisteredResearchTool[] {
  return [START_CATALOGUING,CATALOGUING_STATUS].map(name=>{
    const start=name===START_CATALOGUING;
    const schema:Json=start ? {type:"object",additionalProperties:false,properties:{filter:{enum:["uncatalogued","incomplete"]},scope:{enum:["selected","library"]}}}
      : {type:"object",additionalProperties:false,properties:{batchId:{type:"string",pattern:"^[a-f0-9]{64}$"}}};
    async function run(context:CoreExecutionContext,input:Json,replay:boolean):Promise<ToolResult<Json>> {
      const account=context.authenticatedAccountId, library=libraryOf(store,context);
      const {filter="uncatalogued",batchId,scope} = input as {filter?:CataloguingFilter;batchId?:string;scope?:"selected"|"library"};
      const selected=batchSelection(store,context,start ? scope : undefined);
      const requestId=createHash("sha256").update(JSON.stringify([context.runId,context.toolCallId])).digest("hex");
      let expected=start ? cataloguingBatchId(account,library,requestId) : batchId ?? store.latestLibraryBatch(context, library, "cataloguing");
      let status:CataloguingQueueResult;
      try {
        expected ??= await queue.latestOwnBatch?.(account,library,selected);
        if (expected === undefined) return noBatch(library);
        status=start && !replay ? await queue.start(account,library,filter,requestId,selected) : await queue.status(account,library,expected);
        if (!start && selected && status.selectionDigest!==selectionReceipt(selectionJson(selected)).selectionDigest)
          throw new SuggestionError("not_found");
      }
      catch(error) {
        const code=error instanceof SuggestionError || error instanceof LibraryError ? (error.code==="not_found" ? "not_found_or_forbidden" : error.code==="conflict" ? "idempotency_conflict":"invalid_input")
          : error instanceof ResearchToolError ? error.code : null;
        if (code!=="not_found_or_forbidden" && code!=="idempotency_conflict" && code!=="invalid_input") throw error;
        return {ok:false,error:{code,retry:"never",messageKey:`research_agent.${code}`}};
      }
      if (status.libraryId!==library || status.batchId!==expected || start && (status.filter!==filter ||
        status.selectionDigest!==selectionReceipt(selectionJson(selected)).selectionDigest)) throw new ResearchToolError("source_changed");
      // Snapshot only the Owner's bounded successful attempts. Never persist
      // live ETA or engine information in a write receipt or followed jobs.
      const {workerObservation,...value} = status;
      for (const key of ["progress", "existing"] as const) {
        if (status[key]) value[key] = snapshot(status[key], !start && key === "progress" ? workerObservation : undefined);
      }
      return {ok:true,value,receiptIds:[],operationReceiptId:start ? status.batchId : null};
    }
    return {definition:{name,version:"library_cataloguing_v1",effect:start?"write":"read",replay:start?"core_operation_receipt":"reauthorize_read",
      requiredPermissions:["library_metadata_manage"],inputSchema:schema,outputSchema:{type:"object"},timeoutMs:15_000,maxOutputBytes:2048,
      description:start?"Queue cataloguing on the zero-cost Local Pull worker. Omit scope to use the checked editions, or the current Library when none were selected. Use scope=library with a selection only when the researcher explicitly asks for the entire Library. Use incomplete for incomplete records. Queued or retried jobs are pending; to count only use discover_uncatalogued_library_pdfs."
        :"Check cataloguing progress, observed engines and speed. Omit batchId for the latest request in this conversation and Library, otherwise the latest own request in this Library when available. Checked editions require an exact selection match. no_batch_in_conversation means no linked or accessible fallback batch. Others may be running. Progress covers new work. Existing covers reused jobs. Success does not establish acceptance. Owner progress.workerObservation counts up to 100 recent local successes in memory. nuExtract3 counts NuExtract3 bibliography extraction reports. paddleConfigured counts workers configured for PaddleOCR scan recognition by job, paddleInvoked counts jobs actually calling it. No report means unknown. Never infer GPU or current configuration. timing.stagesMs are sample means in ms. Parse includes OCR and rules, inference includes waiting, submit is Core processing. Stages can overlap."},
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
        if (!start && (!saved.batchId || (typeof input==="object" && input && !Array.isArray(input) && input.batchId && input.batchId!==saved.batchId)))
          throw new ResearchToolError("source_changed");
        // Replaying an implicit reference must stay bound to the batch originally observed.
        const current=await run(ctx,start ? input : {batchId:saved.batchId},true);
        if (!current.ok) throw new ResearchToolError(current.error.code);
        const {progress:currentProgress,existing:currentJobs,...fresh}=current.value as unknown as CataloguingQueueResult;
        if ((previousProgress as ObservedProgress | undefined)?.workerObservation && !(currentProgress as ObservedProgress | undefined)?.workerObservation) {
          // An authorized Owner still sees zero counts after eviction.
          throw new ResearchToolError("source_changed");
        }
        if (result.operationReceiptId!==current.operationReceiptId || saved.batchId!==fresh.batchId ||
          saved.libraryId!==fresh.libraryId || saved.filter!==fresh.filter ||
          (saved.state==="submitted" && (fresh.state==="scanning" || providerJson(saved)!==providerJson({...fresh,state:saved.state})))) throw new ResearchToolError("source_changed");
      }};
  });
}
