import { ACADEMICCLOUD_CAPABILITY_REGISTRY as features } from "./capability-registry.js";
import type { CoreExecutionContext, Json, ToolDefinition } from "./contracts.js";
import type { ResearchAgentStore } from "./store.js";
import { providerDigest } from "./provider-model.js";
import { ResearchToolError, type RegisteredResearchTool } from "./tool-registry.js";
import { parseBoundedToolObject } from "./tool-input.js";

const domains=[...new Set(features.map(f=>f.domain))];
const schema:Json={type:"object",additionalProperties:false,properties:{domain:{enum:domains}}};
export function workstationInfo(store:ResearchAgentStore,available:(ctx:CoreExecutionContext)=>readonly ToolDefinition[],local:boolean):RegisteredResearchTool{
  function inspect(ctx:CoreExecutionContext,input:Json):Json {
    const domain=(input as {domain?:string}).domain;
    const tools=available(ctx);
    const offered=new Map(tools.map(t=>[t.name,t]));
    const environment=store.inRunTransaction(ctx,run=>({
      workspace:run.envelope.workspace.navigation.module,scope:run.envelope.scope.kind,
      externalResearch:run.envelope.webEnabled===true, model:run.envelope.provider.model,
      core:local?"device":"server",registry:run.envelope.registryVersion,
      attachment:!!run.envelope.attachment
    }));
    return {environment,offeredTools:offered.size,domains,
      guidance:"The list describes product features and tools in scope, not granted data access, execution or machine state. Check live read tools before reporting results. Never infer approval or permission from availability.",
      features:features.filter(f=>!domain || f.domain===domain).map(f=>({
        domain:f.domain,title:f.title,exposure:f.agentExposure,policy:f.approvalPolicy,
        available:f.agentTools.filter(name=>offered.has(name)),
        ...(domain && {tools:f.agentTools.map(name=>({name,available:offered.has(name)}))})
      }))};
  }
  return {definition:{name:"inspect_workstation",version:"v1",effect:"read",requiredPermissions:["workspace:read"],
    description:"Discover AcademicCloud features and tools available in this turn. Inspect all domains with {} or a specific domain. Use live tools for actual results.",
    inputSchema:schema,outputSchema:{type:"object"},timeoutMs:10000,maxOutputBytes:131072,replay:"reauthorize_read"},
    parse(input){return parseBoundedToolObject(input,schema);},
    execute(ctx,input){return {ok:true,value:inspect(ctx,input),operationReceiptId:null,receiptIds:[]};},
    revalidate(ctx,input,result,phase){if(result.ok && phase!=="fresh" && providerDigest(result.value)!==providerDigest(inspect(ctx,input))) throw new ResearchToolError("source_changed");}};
}
