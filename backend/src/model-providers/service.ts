import { randomUUID } from "node:crypto";
import type { Persistence } from "../persistence/contracts.js";
import type { AiGatewayRepository } from "../ai-gateway/model.js";
import { aiIdentifier } from "../ai-gateway/model.js";
import { ServerAiCredentialVault } from "../ai-gateway/credential-vault.js";
import { MODEL_REGISTRY_LIMITS,ModelRegistryError,type ModelRegistrySnapshot,type ModelProviderView,type ProviderModelView,
  type CreateModelProvider,type UpdateModelProvider,type ReplaceModelProviderCredential,type ProviderRevision,
  type CreateProviderModel,type UpdateProviderModel,type ImportProviderModels,type SetDefaultProviderModel } from "./contracts.js";
import { PROTOCOL_DIALECTS } from "./discovery-source.js";
import { deviceModelPricing } from "./device-pricing.js";
import { aiRequestThinkingSupported, aiThinkingEnables } from "../ai-gateway/contracts.js";
import { defaultProviderModelAlias,normalizeModelProvider,normalizeProviderModel,parseProviderModelImport,registryObject,registryRevision } from "./policy.js";
import { SqliteModelProviderRepository,type ProviderRecord,type ProviderModelRecord } from "./repository.js";

function fail(code:ConstructorParameters<typeof ModelRegistryError>[0]):never{throw new ModelRegistryError(code);}
function id(value:unknown):string{try{return aiIdentifier(value);}catch{return fail("invalid_input");}}
function bool(value:unknown):boolean{if(typeof value!=="boolean")fail("invalid_input");return value;}
function providerView({accountId:_,...value}:ProviderRecord):ModelProviderView{return value;}
function modelView({accountId:_,...value}:ProviderModelRecord):ProviderModelView{return value;}
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);

/** Account-private control plane. No network/model call occurs in a settings
 * transaction. A declaration or saved key never becomes a capability grant.
 */
export class ModelProviderRegistryService {
  constructor(private readonly persistence:Persistence,private readonly repository:SqliteModelProviderRepository,
    private readonly gateway:AiGatewayRepository,private readonly vault:ServerAiCredentialVault,
    private readonly now:()=>Date=()=>new Date(),private readonly newId:()=>string=randomUUID){}
  private account(accountId:string):void{
    const account=this.persistence.repositories.accounts.findById(id(accountId));if(!account||account.state!=="active")fail("not_found");
  }
  private provider(accountId:string,providerId:string,expected?:ProviderRevision):ProviderRecord{
    this.account(accountId);const p=this.repository.provider(accountId,id(providerId));if(!p)fail("not_found");
    if(expected&&(p.revision!==registryRevision(expected.providerRevision,1)||p.credentialRevision!==registryRevision(expected.credentialRevision)))fail("concurrent_change");
    return p;
  }
  private model(accountId:string,modelId:string):ProviderModelRecord{
    const m=this.repository.model(accountId,id(modelId));if(!m)fail("not_found");return m;
  }
  private saveProvider(p:ProviderRecord,expected:ProviderRecord):void{
    if(!this.repository.saveProvider(p,expected))fail("concurrent_change");
  }
  private view(accountId:string):ModelRegistrySnapshot{
    const providers=this.repository.listProviders(accountId),models=this.repository.listModels(accountId);
    if(providers.length>MODEL_REGISTRY_LIMITS.providersPerAccount)fail("provider_limit");
    if(models.length>MODEL_REGISTRY_LIMITS.modelsPerAccount)fail("model_limit");
    const binding=this.gateway.findBinding(accountId,"default");
    const byId = new Map(providers.map(provider => [provider.id, provider]));
    return {providers:providers.map(providerView),models:models.map(model => {
      const pricing = deviceModelPricing(byId.get(model.providerId), model);
      return { ...modelView(model), ...(pricing && { devicePricing: pricing }) };
    }),defaultModel:{id:binding?.profileId??null,revision:binding?.revision??0},vaultAvailable:this.vault.available};
  }
  snapshot(accountId:string):ModelRegistrySnapshot{return this.persistence.runInTransaction(()=>{this.account(accountId);return this.view(accountId);});}
  createProvider(accountId:string,input:CreateModelProvider):ModelProviderView{
    return this.persistence.runInTransaction(()=>{
      this.account(accountId);registryObject(input,["config","enabled"]);const config=normalizeModelProvider(input.config),enabled=bool(input.enabled);
      if(this.repository.listProviders(accountId).length>=MODEL_REGISTRY_LIMITS.providersPerAccount)fail("provider_limit");
      const timestamp=this.now().toISOString(),p:ProviderRecord={...config,id:id(this.newId()),accountId,enabled,revision:1,credentialRevision:0,
        credentialStatus:"missing",createdAt:timestamp,updatedAt:timestamp,archivedAt:null};this.repository.createProvider(p);return providerView(p);
    });
  }
  updateProvider(accountId:string,providerId:string,input:UpdateModelProvider):ModelProviderView{
    return this.persistence.runInTransaction(()=>{
      registryObject(input,["config","enabled","providerRevision","credentialRevision"]);
      const previous=this.provider(accountId,providerId,input);if(previous.archivedAt!==null)fail("invalid_state");
      const config=normalizeModelProvider(input.config),enabled=bool(input.enabled);
      if(same(config,{name:previous.name,protocol:previous.protocol,execution:previous.execution,baseUrl:previous.baseUrl})&&enabled===previous.enabled)return providerView(previous);
      if ((previous.baseUrl!==config.baseUrl || previous.protocol!==config.protocol || previous.execution!==config.execution) &&
          this.repository.listModels(accountId).some(model=>model.providerId===providerId && aiThinkingEnables(model.thinkingControl) &&
            (config.execution!=="cloud" || !aiRequestThinkingSupported(PROTOCOL_DIALECTS[config.protocol],config.baseUrl,model.remoteModelId,model.thinkingControl))))
        fail("invalid_input");
      const identityChanged=config.protocol!==previous.protocol||config.execution!==previous.execution||new URL(config.baseUrl).origin!==new URL(previous.baseUrl).origin;
      const p:ProviderRecord={...previous,...config,enabled,revision:registryRevision(previous.revision,1)+1,updatedAt:this.now().toISOString(),
        credentialRevision:previous.credentialRevision+ +identityChanged,credentialStatus:identityChanged?"revoked":previous.credentialStatus};
      this.saveProvider(p,previous);if(identityChanged)this.repository.deleteCredential(accountId,p.id);this.repository.synchronizeModels(p);
      return providerView(p);
    });
  }
  replaceCredential(accountId:string,providerId:string,input:ReplaceModelProviderCredential):ModelProviderView{
    return this.persistence.runInTransaction(()=>{
      registryObject(input,["providerRevision","credentialRevision","secret"]);const previous=this.provider(accountId,providerId,input);
      if(previous.archivedAt!==null||previous.execution!=="cloud")fail("invalid_state");
      if(!this.vault.available)fail("vault_unavailable");
      const p:ProviderRecord={...previous,revision:registryRevision(previous.revision,1)+1,credentialRevision:registryRevision(previous.credentialRevision)+1,
        credentialStatus:"configured",updatedAt:this.now().toISOString()};
      // The provider ID is also the explicit authenticated legacy AAD subject.
      // No child-model ID is substituted, and no ciphertext is copied per model.
      let sealed;
      try{sealed=this.vault.seal({accountId,profileId:p.id,credentialSubjectId:p.id,credentialRevision:p.credentialRevision,
        origin:new URL(p.baseUrl).origin,handle:id(this.newId())},input.secret);}catch{fail("invalid_input");}
      this.saveProvider(p,previous);this.repository.replaceCredential(sealed);this.repository.synchronizeModels(p);return providerView(p);
    });
  }
  revokeCredential(accountId:string,providerId:string,input:ProviderRevision):ModelProviderView{
    return this.persistence.runInTransaction(()=>{
      registryObject(input,["providerRevision","credentialRevision"]);const previous=this.provider(accountId,providerId,input);
      if(previous.credentialStatus==="revoked")return providerView(previous);
      const p={...previous,revision:registryRevision(previous.revision,1)+1,credentialRevision:registryRevision(previous.credentialRevision)+1,
        credentialStatus:"revoked" as const,updatedAt:this.now().toISOString()};
      this.saveProvider(p,previous);this.repository.deleteCredential(accountId,p.id);this.repository.synchronizeModels(p);return providerView(p);
    });
  }
  archiveProvider(accountId:string,providerId:string,input:ProviderRevision):ModelRegistrySnapshot{
    return this.persistence.runInTransaction(()=>{
      registryObject(input,["providerRevision","credentialRevision"]);const previous=this.provider(accountId,providerId,input);
      if(previous.archivedAt!==null)return this.view(accountId);
      const timestamp=this.now().toISOString(),p={...previous,enabled:false,revision:registryRevision(previous.revision,1)+1,
        credentialRevision:registryRevision(previous.credentialRevision)+1,credentialStatus:"revoked" as const,archivedAt:timestamp,updatedAt:timestamp};
      this.saveProvider(p,previous);this.repository.deleteCredential(accountId,p.id);this.repository.synchronizeModels(p);
      for(const model of this.repository.listModels(accountId))if(model.providerId===p.id)this.gateway.clearProfileBindings(accountId,model.id,timestamp);
      return this.view(accountId);
    });
  }
  restoreProvider(accountId:string,providerId:string,input:ProviderRevision):ModelProviderView{
    return this.persistence.runInTransaction(()=>{
      registryObject(input,["providerRevision","credentialRevision"]);const previous=this.provider(accountId,providerId,input);
      if(previous.archivedAt===null)return providerView(previous);
      const p={...previous,enabled:false,archivedAt:null,revision:registryRevision(previous.revision,1)+1,updatedAt:this.now().toISOString()};
      this.saveProvider(p,previous);this.repository.synchronizeModels(p);return providerView(p);
    });
  }
  private addModel(p:ProviderRecord,input:{config:unknown;enabled:unknown}):ProviderModelRecord{
    const config=normalizeProviderModel(input.config),enabled=bool(input.enabled);
    if(p.archivedAt!==null)fail("invalid_state");
    if((p.execution!=="cloud" && config.thinkingControl!==null) ||
        !aiRequestThinkingSupported(PROTOCOL_DIALECTS[p.protocol],p.baseUrl,config.remoteModelId,config.thinkingControl))fail("invalid_input");
    const models=this.repository.listModels(p.accountId);
    if(models.some(m=>m.providerId===p.id&&m.remoteModelId===config.remoteModelId))fail("invalid_state");
    if(models.length>=MODEL_REGISTRY_LIMITS.modelsPerAccount)fail("model_limit");
    const timestamp=this.now().toISOString(),m:ProviderModelRecord={...config,id:id(this.newId()),accountId:p.accountId,providerId:p.id,revision:1,
      executionRevision:1,enabled,effectiveEnabled:enabled&&p.enabled,createdAt:timestamp,updatedAt:timestamp,archivedAt:null};
    this.repository.createModel(p,m);return m;
  }
  createModel(accountId:string,providerId:string,input:CreateProviderModel):ProviderModelView{
    return this.persistence.runInTransaction(()=>{
      registryObject(input,["config","enabled","providerRevision","credentialRevision"]);return modelView(this.addModel(this.provider(accountId,providerId,input),input));
    });
  }
  updateModel(accountId:string,modelId:string,input:UpdateProviderModel):ProviderModelView{
    return this.persistence.runInTransaction(()=>{
      this.account(accountId);registryObject(input,["config","enabled","providerRevision","credentialRevision","modelRevision"]);
      const previous=this.model(accountId,modelId),p=this.provider(accountId,previous.providerId,input);
      if(previous.revision!==registryRevision(input.modelRevision,1))fail("concurrent_change");
      if(previous.archivedAt!==null||p.archivedAt!==null)fail("invalid_state");
      const config=normalizeProviderModel(input.config),enabled=bool(input.enabled);
      if((p.execution!=="cloud" && config.thinkingControl!==null) ||
        !aiRequestThinkingSupported(PROTOCOL_DIALECTS[p.protocol],p.baseUrl,config.remoteModelId,config.thinkingControl))fail("invalid_input");
      if(this.repository.listModels(accountId).some(m=>m.id!==modelId&&m.providerId===p.id&&m.remoteModelId===config.remoteModelId))fail("invalid_state");
      const old={remoteModelId:previous.remoteModelId,alias:previous.alias,thinkingControl:previous.thinkingControl,maxOutputTokens:previous.maxOutputTokens,capabilities:previous.capabilities,price:previous.price};
      if(same(config,old)&&enabled===previous.enabled)return modelView(previous);
      const m={...previous,...config,enabled,effectiveEnabled:enabled&&p.enabled,revision:registryRevision(previous.revision,1)+1,
        executionRevision:registryRevision(previous.executionRevision,1)+1,updatedAt:this.now().toISOString()};
      if(!this.repository.saveModel(p,m,{revision:previous.revision,executionRevision:previous.executionRevision}))fail("concurrent_change");return modelView(m);
    });
  }
  importModels(accountId:string,providerId:string,input:ImportProviderModels):ModelRegistrySnapshot{
    return this.persistence.runInTransaction(()=>{
      registryObject(input,["providerRevision","credentialRevision","modelIds"]);const p=this.provider(accountId,providerId,input);
      if(p.archivedAt!==null)fail("invalid_state");const ids=parseProviderModelImport(input.modelIds),models=this.repository.listModels(accountId);
      const existing=new Set(models.filter(m=>m.providerId===p.id).map(m=>m.remoteModelId)),missing=ids.filter(remote=>!existing.has(remote));
      if(models.length+missing.length>MODEL_REGISTRY_LIMITS.modelsPerAccount)fail("model_limit");
      for (const remoteModelId of missing) {
        const added = this.addModel(p, { enabled: true, config: { remoteModelId, alias: defaultProviderModelAlias(remoteModelId),
          thinkingControl: null, maxOutputTokens: null, capabilities: {}, price: null } });
        // A cleared default is an explicit preference. Only initialize an untouched account.
        if (p.execution === "member_device" && added.effectiveEnabled && models.length === 0 && ids.length === 1
          && !this.gateway.findBinding(accountId, "default")) {
          this.saveDefault(accountId, added.id, 0);
        }
      }
      return this.view(accountId);
    });
  }
  archiveModel(accountId:string,modelId:string,input:ProviderRevision&{modelRevision:number}):ModelRegistrySnapshot{
    return this.persistence.runInTransaction(()=>{
      this.account(accountId);registryObject(input,["providerRevision","credentialRevision","modelRevision"]);const previous=this.model(accountId,modelId),p=this.provider(accountId,previous.providerId,input);
      if(previous.revision!==registryRevision(input.modelRevision,1))fail("concurrent_change");if(previous.archivedAt!==null)return this.view(accountId);
      const timestamp=this.now().toISOString(),m={...previous,enabled:false,effectiveEnabled:false,archivedAt:timestamp,updatedAt:timestamp,
        revision:registryRevision(previous.revision,1)+1,executionRevision:registryRevision(previous.executionRevision,1)+1};
      if(!this.repository.saveModel(p,m,{revision:previous.revision,executionRevision:previous.executionRevision}))fail("concurrent_change");
      this.gateway.clearProfileBindings(accountId,m.id,timestamp);return this.view(accountId);
    });
  }
  restoreModel(accountId:string,modelId:string,input:ProviderRevision&{modelRevision:number}):ModelRegistrySnapshot{
    return this.persistence.runInTransaction(()=>{
      this.account(accountId);registryObject(input,["providerRevision","credentialRevision","modelRevision"]);
      const previous=this.model(accountId,modelId),p=this.provider(accountId,previous.providerId,input);
      if(previous.revision!==registryRevision(input.modelRevision,1))fail("concurrent_change");if(p.archivedAt!==null)fail("invalid_state");
      if(previous.archivedAt===null)return this.view(accountId);
      const m={...previous,enabled:false,effectiveEnabled:false,archivedAt:null,updatedAt:this.now().toISOString(),
        revision:registryRevision(previous.revision,1)+1,executionRevision:registryRevision(previous.executionRevision,1)+1};
      if(!this.repository.saveModel(p,m,{revision:previous.revision,executionRevision:previous.executionRevision}))fail("concurrent_change");
      return this.view(accountId);
    });
  }
  setDefaultModel(accountId:string,input:SetDefaultProviderModel):ModelRegistrySnapshot{
    return this.persistence.runInTransaction(()=>{
      this.account(accountId);registryObject(input,["modelId","revision"]);const revision=registryRevision(input.revision),previous=this.gateway.findBinding(accountId,"default");
      if((previous?.revision??0)!==revision)fail("concurrent_change");const modelId=input.modelId===null?null:id(input.modelId);
      if(modelId!==null&&!this.model(accountId,modelId).effectiveEnabled)fail("invalid_state");
      if(previous&&previous.profileId===modelId)return this.view(accountId);
      this.saveDefault(accountId, modelId, revision);
      return this.view(accountId);
    });
  }
  private saveDefault(accountId: string, profileId: string | null, revision: number) {
    const binding = { accountId, role: "default" as const, profileId, revision: revision + 1 };
    if (!this.gateway.saveBinding(binding, revision, this.now().toISOString())) fail("concurrent_change");
  }
}
