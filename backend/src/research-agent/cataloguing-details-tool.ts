import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { Persistence } from "../persistence/contracts.js";
import { catalogueDetails, detailProperties, pageSize, type DetailsInput, type DetailsReader, type DetailsPage } from "../suggestions/cataloguing-details.js";
import { LibraryError } from "../library/library-service.js";
import type { ResearchAgentStore } from "./store.js";
import { batchSelection, libraryOf } from "./library-state-tool.js";
import type { CoreExecutionContext, Json } from "./contracts.js";
import { parseBoundedToolObject } from "./tool-input.js";
import { providerJson } from "./provider-model.js";
import { ResearchToolError, type RegisteredResearchTool } from "./tool-registry.js";

export type ReadCataloguingDetails = DetailsReader;
export const CATALOGUING_DETAILS = "read_cataloguing_details";
const schema: Json = {type:"object", additionalProperties:false, properties:detailProperties};
const id = /^[A-Za-z0-9_-]{1,128}$/u;
const keys = new Set(["resourceId","name","state","title","contributors","publisher","date","errorCode"]);
function validate(page:DetailsPage, libraryId:string, input:DetailsInput) {
  const allowed = input.selectedHoldings && new Set(input.selectedHoldings.map(row=>row.resourceId));
  if (page?.libraryId!==libraryId || !Array.isArray(page.items) || page.items.length>pageSize ||
      Object.keys(page).some(key=>!["libraryId","batchId","items","nextCursor"].includes(key)) ||
      (input.batchId && page.batchId!==input.batchId) ||
      (page.batchId===undefined ? page.items.length || page.nextCursor : typeof page.batchId!=="string" || !/^[a-f0-9]{64}$/u.test(page.batchId)) ||
      (page.nextCursor!==undefined && (typeof page.nextCursor!=="string" || !id.test(page.nextCursor) ||
        page.nextCursor <= (input.cursor ?? "") || (allowed && !allowed.has(page.nextCursor)))) ||
      page.items.some(item=>!item || typeof item.resourceId!=="string" || !id.test(item.resourceId) ||
        (allowed && !allowed.has(item.resourceId)) || typeof item.name!=="string" || typeof item.state!=="string" ||
        Object.entries(item).some(([k,v])=>!keys.has(k) || (k==="contributors"
          ? !Array.isArray(v) || v.length>64 || v.some(s=>typeof s!=="string" || s.length>255)
          : typeof v!=="string" || v.length>1024)))) throw new ResearchToolError("context_unavailable");
}

export function cataloguingDetailsTool(store:ResearchAgentStore, db:SqliteDatabase, persistence:Persistence,
  device?:ReadCataloguingDetails):RegisteredResearchTool {
  const read = device ?? catalogueDetails(db,persistence);
  async function lookup(ctx:CoreExecutionContext, raw:Json, savedBatch?:string) {
    const libraryId = libraryOf(store,ctx);
    const input = raw as DetailsInput;
    const selectedHoldings = batchSelection(store,ctx);
    const batchId = input.batchId ?? savedBatch ?? store.latestLibraryBatch(ctx,libraryId,"cataloguing");
    const query = {...input,...(batchId && {batchId}),...(selectedHoldings && {selectedHoldings})};
    try {
      const page = await read(ctx.authenticatedAccountId,libraryId,query);
      validate(page,libraryId,query);
      return page;
    } catch(error) {
      if (error instanceof LibraryError) throw new ResearchToolError("not_found_or_forbidden");
      throw error;
    }
  }
  return {
    definition:{name:CATALOGUING_DETAILS, version:"cataloguing_details_v1", effect:"read", replay:"reauthorize_read",
      requiredPermissions:["library_metadata_manage"], timeoutMs:10000,maxOutputBytes:262144,
      description:"Read individual catalogue suggestions or failure codes for the Owner's own batch in this Library. Checked editions restrict results. Default: latest batch in this conversation, otherwise latest own request. Use filter suggestions, failed or all. Continue with returned batchId and nextCursor as cursor. Only active matching versions appear. Suggestions are not accepted metadata. A page with nextCursor is incomplete even when empty. Read further before inferring absence.",
      inputSchema:schema,outputSchema:{type:"object"}},
    parse:input=>parseBoundedToolObject(input,schema),
    async execute(ctx,input) {
      return {ok:true,value:await lookup(ctx,input),receiptIds:[],operationReceiptId:null};
    },
    async revalidate(ctx,input,result,phase) {
      if (!result.ok || phase==="fresh") return;
      const saved=result.value as DetailsPage;
      const current=await lookup(ctx,input,saved.batchId);
      // Pending rows were observations of progress. Recheck their authorized
      // batch, position, source and name without adding later results to replay.
      const items=current.items.map((item,index)=>{
        const prior=saved.items[index];
        if (saved.batchId && prior && (prior.state==="queued" || prior.state==="running")) {
          return {resourceId:item.resourceId,name:item.name,state:prior.state};
        }
        return item;
      });
      if (providerJson({...current,items})!==providerJson(result.value)) throw new ResearchToolError("source_changed");
    },
  };
}
