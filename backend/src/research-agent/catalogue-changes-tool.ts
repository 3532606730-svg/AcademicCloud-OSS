import type { CatalogBatchHistoryPage } from "../catalog-batch/history.js";
import { libraryAccess } from "../library/access.js";
import type { Persistence } from "../persistence/contracts.js";
import type { CoreExecutionContext, Json } from "./contracts.js";
import { batchSelection, libraryOf } from "./library-state-tool.js";
import { providerJson } from "./provider-model.js";
import type { ResearchAgentStore } from "./store.js";
import { parseBoundedToolObject } from "./tool-input.js";
import { ResearchToolError, type RegisteredResearchTool } from "./tool-registry.js";

export type CatalogueHistoryReader = (accountId:string, libraryId:string, cursor:number|null) => Promise<CatalogBatchHistoryPage>;
const schema:Json = {type:"object",additionalProperties:false,properties:{cursor:{type:"integer",minimum:1,maximum:Number.MAX_SAFE_INTEGER}}};

export function catalogueChangesTool(store:ResearchAgentStore, persistence:Persistence, device?:CatalogueHistoryReader):RegisteredResearchTool {
  async function read(ctx:CoreExecutionContext, input:Json) {
    const actor=ctx.authenticatedAccountId, libraryId=libraryOf(store,ctx);
    if (batchSelection(store,ctx)) throw new ResearchToolError("tool_not_allowed");
    const cursor=(input as {cursor?:number}).cursor ?? null;
    const page=device ? await device(actor,libraryId,cursor) : persistence.runInTransaction(repos=>{
      if (!libraryAccess(repos,libraryId,actor)?.canCatalogue) throw new ResearchToolError("not_found_or_forbidden");
      return repos.catalogBatchHistory.history(actor,libraryId,cursor);
    });
    if (!Array.isArray(page?.items) || page.items.length>20 ||
        (page.nextCursor!==null && (!Number.isSafeInteger(page.nextCursor) || page.nextCursor<1 || (cursor!==null && page.nextCursor>=cursor))))
      throw new ResearchToolError("context_unavailable");
    const changes=page.items.flatMap(item=>{
      if (!item || !Number.isSafeInteger(item.count) || !Number.isSafeInteger(item.undoneCount) ||
          item.count<0 || item.undoneCount<0 || item.undoneCount>item.count || typeof item.appliedAt!=="string" ||
          !Number.isFinite(Date.parse(item.appliedAt)) || new Date(item.appliedAt).toISOString()!==item.appliedAt)
        throw new ResearchToolError("context_unavailable");
      // History dates refer to the batch opening. Never attribute a batch to a file by count or date.
      return item.count ? [{batchOpenedAt:item.appliedAt, written:item.count, undone:item.undoneCount}] : [];
    });
    return {changes,nextCursor:page.nextCursor};
  }
  return {
    definition:{name:"read_catalogue_changes",version:"catalogue_changes_v1",effect:"read",replay:"reauthorize_read",
      requiredPermissions:["library_metadata_manage"],timeoutMs:10000,maxOutputBytes:8192,
      description:"Read recorded catalogue writes and undos for this account in the open Library, newest batches first. For a requested write check, not a preview. No titles or attachment identity. Pass nextCursor as cursor even after an empty page to continue.",
      inputSchema:schema,outputSchema:{type:"object"}},
    parse:input=>parseBoundedToolObject(input,schema),
    async execute(ctx,input) {
      return {ok:true,value:await read(ctx,input),receiptIds:[],operationReceiptId:null};
    },
    async revalidate(ctx,input,result,phase) {
      if (result.ok && phase!=="fresh" && providerJson(await read(ctx,input))!==providerJson(result.value))
        throw new ResearchToolError("source_changed");
    },
  };
}
