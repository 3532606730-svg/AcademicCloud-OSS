import type { NamedTaskSelection, TaskStatusView } from "../contracts/shared-projects.js";
import type { CoreExecutionContext, Json } from "./contracts.js";
import type { ResearchAgentStore } from "./store.js";
import { ResearchToolError, type RegisteredResearchTool } from "./tool-registry.js";

export type NamedTaskLookup=(account:string,task:NamedTaskSelection)=>TaskStatusView|null|Promise<TaskStatusView|null>;
export async function verifyNamedTask(lookup:NamedTaskLookup,account:string,selection:NamedTaskSelection):Promise<TaskStatusView> {
  let current:TaskStatusView|null=null;
  try {current=await lookup(account,selection);} catch { /* A closed assignment has the same response as a missing one. */ }
  if (!current || !["open","claimed","completed"].includes(current.status) || !Number.isSafeInteger(current.revision) || current.revision<1)throw new ResearchToolError("not_found_or_forbidden");
  return {status:current.status,revision:current.revision};
}
export function namedTaskTool(store:ResearchAgentStore,lookup:NamedTaskLookup):RegisteredResearchTool {
  async function check(context:CoreExecutionContext) {
    const scope=store.inRunTransaction(context,run=>run.envelope.scope);
    if(scope.kind!=="shared_task")throw new ResearchToolError("tool_not_allowed");
    return verifyNamedTask(lookup,context.authenticatedAccountId,scope);
  }
  return {
    definition:{name:"check_named_task_status",version:"v1",description:"Check the current status of the one shared assignment selected by the researcher.",
      inputSchema:{type:"object",properties:{},additionalProperties:false},outputSchema:{type:"object",properties:{status:{enum:["open","claimed","completed"]},revision:{type:"integer"}},required:["status","revision"],additionalProperties:false},
      effect:"read",requiredPermissions:["workspace:read"],timeoutMs:12000,maxOutputBytes:128,replay:"reauthorize_read"},
    parse(input){if(!input || typeof input!=="object" || Array.isArray(input) || Object.keys(input).length)throw new ResearchToolError("invalid_input");return {};},
    async execute(context){return {ok:true,value:{...await check(context)},receiptIds:[],operationReceiptId:null};},
    async revalidate(context,_input,result){
      if(!result.ok)return;
      const current=await check(context),value=result.value as Record<string,Json>;
      if(value.status!==current.status || value.revision!==current.revision)throw new ResearchToolError("source_changed");
    }
  };
}
