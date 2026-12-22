import {createHash} from "node:crypto";
import {LibraryError} from "../library/library-service.js";
import {libraryTextBatchId,type LibraryTextProcessingPort,type LibraryTextBatch} from "../retrieval/library-text-processing.js";
import type {CoreExecutionContext,Json,ToolResult} from "./contracts.js";
import {batchSelection,libraryOf} from "./library-state-tool.js";
import {selectionJson,selectionReceipt} from "../library/holding-selection.js";
import {providerJson} from "./provider-model.js";
import type {ResearchAgentStore} from "./store.js";
import {parseBoundedToolObject} from "./tool-input.js";
import {ResearchToolError,type RegisteredResearchTool} from "./tool-registry.js";

import { START_LIBRARY_TEXT, READ_LIBRARY_TEXT } from "./catalogue-contract.js";
export { START_LIBRARY_TEXT, READ_LIBRARY_TEXT };
export function libraryTextTools(store:ResearchAgentStore,processing:LibraryTextProcessingPort): RegisteredResearchTool[] {
  return [START_LIBRARY_TEXT,READ_LIBRARY_TEXT].map(name => {
    const start = name === START_LIBRARY_TEXT;
    const id = {type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$",minLength:1,maxLength:128};
    const schema:Json = {type:"object",additionalProperties:false,properties:start ? {scope:{enum:["selected","library"]}} : {batchId:id,cursor:id,limit:{type:"integer",minimum:1,maximum:100}}};
    async function perform(context:CoreExecutionContext,input:Json,recover=false):Promise<ToolResult<Json>> {
      const library = libraryOf(store,context), account = context.authenticatedAccountId;
      const args = input as {batchId?:string;cursor?:string;limit?:number;scope?:"selected"|"library"};
      const selected=start ? batchSelection(store,context,args.scope) : undefined;
      const requestId = createHash("sha256").update(JSON.stringify([context.runId,context.toolCallId])).digest("hex");
      const expected = start ? libraryTextBatchId(account,library,requestId) : args.batchId ?? store.latestLibraryBatch(context, library, "ocr");
      let batch:LibraryTextBatch|null;
      try {
        batch = start && !recover ? await processing.start(account,library,requestId,selected) :
          await processing.status(account,library,{...(recover ? {} : args), ...(expected && {batchId:expected})});
      }
      catch(error) {
        if (!(error instanceof LibraryError)) throw error;
        throw new ResearchToolError(error.code === "not_found" ? "not_found_or_forbidden" : error.code === "conflict" ? "idempotency_conflict" : error.code === "invalid_state" ? "capability_unavailable" : "invalid_input");
      }
      if (!batch || batch.libraryId !== library || (expected && batch.batchId !== expected)) throw new ResearchToolError("context_unavailable");
      if (start && batch.selectionDigest!==selectionReceipt(selectionJson(selected)).selectionDigest)
        throw new ResearchToolError("source_changed");
      const value = JSON.parse(providerJson(batch)) as Json;
      return {ok:true,value,receiptIds:[],operationReceiptId:start ? batch.batchId : null};
    }
    return {definition:{name,version:"library_text_processing_v1",effect:start ? "write" : "read",requiredPermissions:["library:read"],
      description:start ? "Submit PDF editions to the zero-cost Local Pull text/OCR worker. Omit scope to use the checked editions, or the current Library when none were selected. Use scope=library with a selection only when the researcher explicitly asks for the entire Library. Reuse native text and OCR only missing pages. Report queued/running as pending."
        : "Read the actual progress and individual job IDs of your shared Library OCR batch. Omit batchId for the most recent one in this Library. Follow nextCursor with cursor to see more jobs. Records with no_text contain no recognized text.",
      inputSchema:schema,outputSchema:{type:"object"},timeoutMs:15_000,maxOutputBytes:131072,replay:start ? "core_operation_receipt":"reauthorize_read"},
      parse:input => parseBoundedToolObject(input,schema),execute:perform,...(start && {recover:async (context:CoreExecutionContext,input:Json) => {
        try { return await perform(context,input,true); }
        catch (error) {
          if (error instanceof ResearchToolError && (error.code === "not_found_or_forbidden" || error.code === "context_unavailable")) return null;
          throw error;
        }
      }}),
      async revalidate(context,input,result) {
        if (!result.ok) return;
        const batch = result.value as unknown as LibraryTextBatch, library = libraryOf(store,context);
        const current = await processing.status(context.authenticatedAccountId,library,{...(start ? {} : input as {cursor?:string;limit?:number}),batchId:batch.batchId});
        if (!current || current.libraryId !== library || current.batchId !== batch.batchId) throw new ResearchToolError("not_found_or_forbidden");
        if (current.selectionDigest!==batch.selectionDigest) throw new ResearchToolError("source_changed");
        if (batch.items.some(row=>!current.items.some(item=>item.resourceId===row.resourceId && item.sourceId===row.sourceId))) throw new ResearchToolError("source_changed");
      }};
  });
}
