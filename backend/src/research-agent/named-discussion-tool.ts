import type { NamedDiscussion, SharedPageLocator } from "../contracts/shared-projects.js";
import type { CoreExecutionContext, ToolResult, Json } from "./contracts.js";
import type { ResearchAgentStore } from "./store.js";
import { ResearchToolError, type RegisteredResearchTool } from "./tool-registry.js";

export type DiscussionLookup = (account:string, selection:NamedDiscussion)=>SharedPageLocator|null|Promise<SharedPageLocator|null>;

export async function verifyDiscussion(lookup:DiscussionLookup,account:string,selection:NamedDiscussion) {
  let result:SharedPageLocator|null = null;
  try { result = await lookup(account,selection); } catch { /* A hidden/withdrawn selection has the same outward result. */ }
  if (!result || result.sourceId!==selection.sourceId || result.physicalPage!==selection.physicalPage || typeof result.resourceId!=="string" || !result.resourceId)
    throw new ResearchToolError("not_found_or_forbidden");
  if (typeof result.pageCount!=="number" || !Number.isSafeInteger(result.pageCount) || result.pageCount < selection.physicalPage) throw new ResearchToolError("context_unavailable");
  return result;
}
export function namedDiscussionTool(store:ResearchAgentStore,lookup:DiscussionLookup):RegisteredResearchTool {
  async function check(context:CoreExecutionContext) {
    const scope=store.inRunTransaction(context,run=>run.envelope.scope);
    if(scope.kind!=="shared_page") throw new ResearchToolError("tool_not_allowed");
    return verifyDiscussion(lookup,context.authenticatedAccountId,scope);
  }
  return {
    definition:{name:"locate_named_discussion",version:"v1",description:"Verify the one annotation the researcher selected in a named shared project and return its physical PDF page.",
      inputSchema:{type:"object",properties:{},additionalProperties:false},outputSchema:{type:"object",properties:{physicalPage:{type:"integer"}},required:["physicalPage"],additionalProperties:false},
      effect:"read",requiredPermissions:["workspace:read"],timeoutMs:12_000,maxOutputBytes:256,replay:"reauthorize_read"},
    parse(input) {
      if(input===null || typeof input!=="object" || Array.isArray(input) || Object.keys(input).length) throw new ResearchToolError("invalid_input");
      return {};
    },
    async execute(context):Promise<ToolResult<Json>> {
      const result=await check(context);
      return {ok:true,value:{physicalPage:result.physicalPage},receiptIds:[],operationReceiptId:null};
    },
    async revalidate(context,_input,result) { if(result.ok) await check(context); }
  };
}
