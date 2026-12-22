import { requireJson } from "../platform/http-request.js";
import type { FastifyInstance,FastifyReply,FastifyRequest } from "fastify";
import { AI_CAPABILITIES } from "../ai-gateway/contracts.js";
import { MODEL_PROTOCOLS,ModelRegistryError,type CreateModelProvider,type UpdateModelProvider,type ReplaceModelProviderCredential,
  type ProviderRevision,type CreateProviderModel,type UpdateProviderModel,type ImportProviderModels,type SetDefaultProviderModel } from "./contracts.js";
import type { ModelProviderRegistryService } from "./service.js";

const id={type:"string",minLength:1,maxLength:128,pattern:"^[A-Za-z0-9_-]{1,128}$"} as const;
const integer={type:"integer",minimum:1,maximum:Number.MAX_SAFE_INTEGER-1} as const;
const credentialRevision={...integer,minimum:0} as const;
const object=(properties:Record<string,unknown>,required=Object.keys(properties))=>({type:"object",additionalProperties:false,required,properties});
const empty=object({}),params=object({id}),revisions={providerRevision:integer,credentialRevision};
const providerConfig=object({name:{type:"string",minLength:1,maxLength:120},protocol:{enum:MODEL_PROTOCOLS},execution:{enum:["cloud","member_device"]},baseUrl:{type:"string",minLength:1,maxLength:2048}});
const modelConfig=object({remoteModelId:{type:"string",minLength:1,maxLength:512},alias:{type:"string",minLength:1,maxLength:120},
  thinkingControl:{enum:[null,"thinking_disabled","enable_thinking_false","reasoning_effort_minimal","thinking_enabled_low","thinking_enabled_high","thinking_enabled_max"]},
  maxOutputTokens:{anyOf:[{type:"null"},{type:"integer",minimum:64,maximum:4096}]},
  capabilities:object(Object.fromEntries(AI_CAPABILITIES.map(capability=>[capability,{enum:["unknown","declared_supported","disabled"]}])),[]),
  price:{anyOf:[{type:"null"},object({currency:{type:"string",pattern:"^[A-Z]{3}$"},source:{const:"manual"},
    inputPerMillion:{type:["string","null"],maxLength:16},outputPerMillion:{type:["string","null"],maxLength:16}})]}});
function actor(request:FastifyRequest):string{if(!request.authAccount)throw new ModelRegistryError("not_found");return request.authAccount.id;}
function result(reply:FastifyReply,work:()=>unknown):unknown{
  try{return work();}catch(error){
    if(!(error instanceof ModelRegistryError))throw error;
    return reply.code(error.code==="not_found"?404:error.code==="invalid_input"?400:error.code==="vault_unavailable"?503:409).send({error:error.code});
  }
}

export async function registerModelProviderHttp(app:FastifyInstance,service:ModelProviderRegistryService):Promise<void>{
  const root="/api/ai-gateway",mutation={preHandler:app.authenticate,preValidation:requireJson,bodyLimit:524288};
  app.get(`${root}/registry`,{preHandler:app.authenticate,schema:{querystring:empty}},(request,reply)=>result(reply,()=>service.snapshot(actor(request))));
  app.post<{Body:CreateModelProvider}>(`${root}/providers`,{...mutation,schema:{querystring:empty,body:object({config:providerConfig,enabled:{type:"boolean"}})}},
    (request,reply)=>result(reply,()=>({provider:service.createProvider(actor(request),request.body)})));
  app.put<{Params:{id:string};Body:UpdateModelProvider}>(`${root}/providers/:id`,{...mutation,schema:{params,querystring:empty,body:object({...revisions,config:providerConfig,enabled:{type:"boolean"}})}},
    (request,reply)=>result(reply,()=>({provider:service.updateProvider(actor(request),request.params.id,request.body)})));
  app.put<{Params:{id:string};Body:ReplaceModelProviderCredential}>(`${root}/providers/:id/credential`,{...mutation,bodyLimit:32768,
    schema:{params,querystring:empty,body:object({...revisions,secret:{type:"string",minLength:1,maxLength:8192}})}},
    (request,reply)=>result(reply,()=>({provider:service.replaceCredential(actor(request),request.params.id,request.body)})));
  for(const action of ["archive","restore","revoke"] as const){
    app.post<{Params:{id:string};Body:ProviderRevision}>(`${root}/providers/:id/${action==="revoke"?"credential/revoke":action}`,{...mutation,schema:{params,querystring:empty,body:object(revisions)}},
      (request,reply)=>result(reply,()=>action==="archive"?service.archiveProvider(actor(request),request.params.id,request.body):
        {provider:action==="restore"?service.restoreProvider(actor(request),request.params.id,request.body):service.revokeCredential(actor(request),request.params.id,request.body)}));
  }
  app.post<{Params:{id:string};Body:CreateProviderModel}>(`${root}/providers/:id/models`,{...mutation,schema:{params,querystring:empty,body:object({...revisions,config:modelConfig,enabled:{type:"boolean"}})}},
    (request,reply)=>result(reply,()=>({model:service.createModel(actor(request),request.params.id,request.body)})));
  app.post<{Params:{id:string};Body:ImportProviderModels}>(`${root}/providers/:id/models/import`,{...mutation,schema:{params,querystring:empty,
    body:object({...revisions,modelIds:{type:"array",minItems:1,maxItems:200,items:{type:"string",minLength:1,maxLength:512}}})}},
    (request,reply)=>result(reply,()=>service.importModels(actor(request),request.params.id,request.body)));
  app.put<{Params:{id:string};Body:UpdateProviderModel}>(`${root}/models/:id`,{...mutation,schema:{params,querystring:empty,body:object({...revisions,modelRevision:integer,config:modelConfig,enabled:{type:"boolean"}})}},
    (request,reply)=>result(reply,()=>({model:service.updateModel(actor(request),request.params.id,request.body)})));
  for(const action of ["archive","restore"] as const)app.post<{Params:{id:string};Body:ProviderRevision&{modelRevision:number}}>(`${root}/models/:id/${action}`,{...mutation,schema:{params,querystring:empty,body:object({...revisions,modelRevision:integer})}},
    (request,reply)=>result(reply,()=>action==="archive"?service.archiveModel(actor(request),request.params.id,request.body):service.restoreModel(actor(request),request.params.id,request.body)));
  app.put<{Body:SetDefaultProviderModel}>(`${root}/default-model`,{...mutation,schema:{querystring:empty,body:object({modelId:{...id,type:["string","null"]},revision:credentialRevision})}},
    (request,reply)=>result(reply,()=>service.setDefaultModel(actor(request),request.body)));
}
