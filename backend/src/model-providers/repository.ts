import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { AiGatewayError, type AiCredentialRecord, type AiProfileRecord } from "../ai-gateway/model.js";
import type { AiRevisionInput } from "../ai-gateway/public-contracts.js";
import type { ModelProtocol, ModelProviderView, ProviderModelView } from "./contracts.js";

export interface ProviderRecord extends ModelProviderView { accountId:string }
export interface ProviderModelRecord extends ProviderModelView { accountId:string }
export interface ResolvedExecutionModel { provider:ProviderRecord; model:ProviderModelRecord }
type ProviderRow=Omit<ProviderRecord,"enabled"> & {enabled:number};
type ModelRow=Omit<ProviderModelRecord,"enabled"|"effectiveEnabled"|"capabilities"|"price"> & {
  enabled:number;effectiveEnabled:number;capabilitiesJson:string;priceJson:string|null;
};
const providerColumns=`id,account_id AS accountId,name,protocol,execution,base_url AS baseUrl,enabled,revision,
  credential_revision AS credentialRevision,credential_status AS credentialStatus,created_at AS createdAt,updated_at AS updatedAt,archived_at AS archivedAt`;
const modelColumns=`m.id,m.account_id AS accountId,m.provider_id AS providerId,m.model_id AS remoteModelId,m.label AS alias,
  m.thinking_control AS thinkingControl,m.max_output_tokens AS maxOutputTokens,m.capabilities_json AS capabilitiesJson,m.price_json AS priceJson,
  m.model_revision AS revision,m.revision AS executionRevision,m.enabled,
  (m.enabled=1 AND m.archived_at IS NULL AND p.enabled=1 AND p.archived_at IS NULL) AS effectiveEnabled,
  m.created_at AS createdAt,m.updated_at AS updatedAt,m.archived_at AS archivedAt`;
const toProvider=(row:ProviderRow):ProviderRecord=>({...row,enabled:row.enabled===1});
const toModel=({capabilitiesJson,priceJson,...row}:ModelRow):ProviderModelRecord=>({...row,enabled:row.enabled===1,
  effectiveEnabled:row.effectiveEnabled===1,capabilities:JSON.parse(capabilitiesJson),price:priceJson===null?null:JSON.parse(priceJson)});
export function registrySchemaAvailable(database:SqliteDatabase):boolean{
  return !!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_model_providers'").get();
}
export function legacyToModelProtocol(protocol:AiProfileRecord["protocol"]):ModelProtocol{
  if(protocol==="native_vendor")return "anthropic_messages";
  if(protocol==="openai_compatible"||protocol==="custom_compatible")return "openai_chat";
  throw new AiGatewayError("invalid_input");
}

/** SQLite owns provider/model identities. Frameworks and browser data never
 * select a credential subject. Mutations run inside the caller's Core transaction.
 * Profiles retain only the historical execution ID and compatibility projection.
 */
export class SqliteModelProviderRepository {
  constructor(private readonly database:SqliteDatabase){}
  listProviders(accountId:string):ProviderRecord[]{
    return this.database.prepare<[string],ProviderRow>(`SELECT ${providerColumns} FROM ai_model_providers WHERE account_id=? ORDER BY created_at,id LIMIT 101`).all(accountId).map(toProvider);
  }
  provider(accountId:string,id:string):ProviderRecord|null{
    const row=this.database.prepare<[string,string],ProviderRow>(`SELECT ${providerColumns} FROM ai_model_providers WHERE account_id=? AND id=?`).get(accountId,id);
    return row?toProvider(row):null;
  }
  listModels(accountId:string):ProviderModelRecord[]{
    return this.database.prepare<[string],ModelRow>(`SELECT ${modelColumns} FROM ai_gateway_profiles m JOIN ai_model_providers p ON p.account_id=m.account_id AND p.id=m.provider_id
      WHERE m.account_id=? ORDER BY m.created_at,m.id LIMIT 101`).all(accountId).map(toModel);
  }
  model(accountId:string,id:string):ProviderModelRecord|null{
    const row=this.database.prepare<[string,string],ModelRow>(`SELECT ${modelColumns} FROM ai_gateway_profiles m JOIN ai_model_providers p ON p.account_id=m.account_id AND p.id=m.provider_id
      WHERE m.account_id=? AND m.id=?`).get(accountId,id);
    return row?toModel(row):null;
  }
  resolveExecutionModel(accountId:string,id:string):ResolvedExecutionModel|null{
    const model=this.model(accountId,id);if(!model)return null;
    const provider=this.provider(accountId,model.providerId);return provider?{provider,model}:null;
  }
  createProvider(p:ProviderRecord):void{
    this.database.prepare(`INSERT INTO ai_model_providers(id,account_id,name,protocol,execution,base_url,enabled,revision,credential_revision,credential_status,created_at,updated_at,archived_at)
      VALUES(@id,@accountId,@name,@protocol,@execution,@baseUrl,@enabled,@revision,@credentialRevision,@credentialStatus,@createdAt,@updatedAt,@archivedAt)`)
      .run({...p,enabled:+p.enabled});
  }
  saveProvider(p:ProviderRecord,expected:{revision:number;credentialRevision:number}):boolean{
    return this.database.prepare(`UPDATE ai_model_providers SET name=@name,protocol=@protocol,execution=@execution,base_url=@baseUrl,enabled=@enabled,
      revision=@revision,credential_revision=@credentialRevision,credential_status=@credentialStatus,updated_at=@updatedAt,archived_at=@archivedAt
      WHERE account_id=@accountId AND id=@id AND revision=@expectedRevision AND credential_revision=@expectedCredentialRevision`)
      .run({...p,enabled:+p.enabled,expectedRevision:expected.revision,expectedCredentialRevision:expected.credentialRevision}).changes===1;
  }
  createModel(p:ProviderRecord,m:ProviderModelRecord,legacyProtocol?:AiProfileRecord["protocol"]):void{
    this.database.prepare(`INSERT INTO ai_gateway_profiles(id,account_id,provider_id,label,protocol,execution,base_url,model_id,thinking_control,
      enabled,revision,credential_revision,credential_status,created_at,updated_at,archived_at,model_revision,max_output_tokens,capabilities_json,price_json)
      VALUES(@id,@accountId,@providerId,@alias,@protocol,@execution,@baseUrl,@remoteModelId,@thinkingControl,@enabled,@executionRevision,@credentialRevision,
      @credentialStatus,@createdAt,@updatedAt,@archivedAt,@revision,@maxOutputTokens,@capabilitiesJson,@priceJson)`)
      .run({...m,enabled:+m.enabled,protocol:legacyProtocol??p.protocol,execution:p.execution,baseUrl:p.baseUrl,credentialRevision:p.credentialRevision,
        credentialStatus:m.archivedAt!==null?"revoked":p.credentialStatus,capabilitiesJson:JSON.stringify(m.capabilities),priceJson:m.price===null?null:JSON.stringify(m.price)});
  }
  saveModel(p:ProviderRecord,m:ProviderModelRecord,expected:{revision:number;executionRevision:number}):boolean{
    return this.database.prepare(`UPDATE ai_gateway_profiles SET label=@alias,model_id=@remoteModelId,thinking_control=@thinkingControl,enabled=@enabled,
      revision=@executionRevision,model_revision=@revision,max_output_tokens=@maxOutputTokens,capabilities_json=@capabilitiesJson,price_json=@priceJson,
      credential_revision=@credentialRevision,credential_status=@credentialStatus,updated_at=@updatedAt,archived_at=@archivedAt
      WHERE account_id=@accountId AND id=@id AND provider_id=@providerId AND model_revision=@expectedRevision AND revision=@expectedExecutionRevision`)
      .run({...m,enabled:+m.enabled,credentialRevision:p.credentialRevision,credentialStatus:m.archivedAt!==null?"revoked":p.credentialStatus,
        capabilitiesJson:JSON.stringify(m.capabilities),priceJson:m.price===null?null:JSON.stringify(m.price),expectedRevision:expected.revision,expectedExecutionRevision:expected.executionRevision}).changes===1;
  }
  /**
   * Provider changes invalidate every sibling's old proof/approval/run binding. A model keeps its thinking control only where migrations
   * 061/063 allow it for the provider's protocol: the chat-documented shapes for OpenAI chat, thinking.type shapes for Anthropic Messages,
   * none elsewhere or locally (ADR-056 amendments).
   */
  synchronizeModels(p:ProviderRecord,advanceExecution=true):void{
    this.database.prepare(`UPDATE ai_gateway_profiles SET protocol=CASE WHEN @protocol='openai_chat' AND protocol IN ('openai_compatible','custom_compatible') THEN protocol
      WHEN @protocol='anthropic_messages' AND protocol='native_vendor' THEN protocol ELSE @protocol END,execution=@execution,base_url=@baseUrl,
      thinking_control=CASE WHEN @execution<>'cloud' THEN NULL WHEN @protocol='openai_chat' THEN thinking_control
        WHEN @protocol='anthropic_messages' AND thinking_control IN ('thinking_disabled','thinking_enabled_low','thinking_enabled_high','thinking_enabled_max')
          THEN thinking_control ELSE NULL END,
      credential_revision=@credentialRevision,credential_status=CASE WHEN archived_at IS NOT NULL THEN 'revoked' ELSE @credentialStatus END,
      revision=revision+@advance,updated_at=@updatedAt WHERE account_id=@accountId AND provider_id=@id`)
      .run({protocol:p.protocol,execution:p.execution,baseUrl:p.baseUrl,credentialRevision:p.credentialRevision,credentialStatus:p.credentialStatus,
        advance:+advanceExecution,updatedAt:p.updatedAt,accountId:p.accountId,id:p.id});
  }
  childCount(accountId:string,providerId:string):number{
    return this.database.prepare<[string,string],{n:number}>("SELECT count(*) AS n FROM ai_gateway_profiles WHERE account_id=? AND provider_id=?").get(accountId,providerId)!.n;
  }
  credential(accountId:string,providerId:string,modelId=providerId):AiCredentialRecord|null{
    const row=this.database.prepare<[string,string],Omit<AiCredentialRecord,"profileId">>(`SELECT handle,account_id AS accountId,provider_id AS credentialSubjectId,
      credential_revision AS credentialRevision,origin,key_version AS keyVersion,nonce,ciphertext,tag FROM ai_model_provider_credentials WHERE account_id=? AND provider_id=?`).get(accountId,providerId);
    return row?{...row,profileId:modelId}:null;
  }
  replaceCredential(c:AiCredentialRecord):void{
    this.database.prepare(`INSERT INTO ai_model_provider_credentials(handle,account_id,provider_id,credential_revision,origin,key_version,nonce,ciphertext,tag)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(account_id,provider_id) DO UPDATE SET handle=excluded.handle,credential_revision=excluded.credential_revision,
      origin=excluded.origin,key_version=excluded.key_version,nonce=excluded.nonce,ciphertext=excluded.ciphertext,tag=excluded.tag`)
      .run(c.handle,c.accountId,c.credentialSubjectId??c.profileId,c.credentialRevision,c.origin,c.keyVersion,c.nonce,c.ciphertext,c.tag);
  }
  deleteCredential(accountId:string,providerId:string):void{this.database.prepare("DELETE FROM ai_model_provider_credentials WHERE account_id=? AND provider_id=?").run(accountId,providerId);}

  /** Existing consumers resolve through the parent; an unimplemented protocol
   * is refused here rather than silently interpreted as Chat Completions. */
  legacyProfile(accountId:string,id:string):AiProfileRecord|null{
    const resolved=this.resolveExecutionModel(accountId,id);if(!resolved)return null;
    const {provider:p,model:m}=resolved;
    if(p.protocol!=="openai_chat"&&p.protocol!=="anthropic_messages")return null;
    const saved=this.database.prepare<[string,string],{protocol:string}>("SELECT protocol FROM ai_gateway_profiles WHERE account_id=? AND id=?").get(accountId,id)!;
    const protocol=p.protocol==="anthropic_messages"?"native_vendor":saved.protocol==="openai_compatible"?"openai_compatible":"custom_compatible";
    return {id:m.id,accountId,label:m.alias,protocol,execution:p.execution,baseUrl:p.baseUrl,modelId:m.remoteModelId,thinkingControl:m.thinkingControl,
      enabled:m.effectiveEnabled,revision:m.executionRevision,credentialRevision:p.credentialRevision,credentialStatus:m.archivedAt!==null?"revoked":p.credentialStatus,
      modelPolicy:{maxOutputTokens:m.maxOutputTokens,capabilities:m.capabilities},
      createdAt:m.createdAt,updatedAt:m.updatedAt,archivedAt:m.archivedAt??p.archivedAt};
  }
  createLegacy(profile:AiProfileRecord):void{
    const p:ProviderRecord={id:profile.id,accountId:profile.accountId,name:profile.label,protocol:legacyToModelProtocol(profile.protocol),execution:profile.execution,
      baseUrl:profile.baseUrl,enabled:profile.archivedAt===null,revision:1,credentialRevision:profile.credentialRevision,credentialStatus:profile.credentialStatus,
      createdAt:profile.createdAt,updatedAt:profile.updatedAt,archivedAt:profile.archivedAt};
    this.database.transaction(()=>{
      this.createProvider(p);this.createModel(p,{id:profile.id,accountId:p.accountId,providerId:p.id,remoteModelId:profile.modelId,alias:profile.label,
        thinkingControl:profile.thinkingControl??null,maxOutputTokens:null,capabilities:{},price:null,revision:1,executionRevision:profile.revision,
        enabled:profile.enabled,effectiveEnabled:profile.enabled,createdAt:profile.createdAt,updatedAt:profile.updatedAt,archivedAt:profile.archivedAt},profile.protocol);
    })();
  }
  saveLegacy(next:AiProfileRecord,expected:AiRevisionInput):boolean{
    return this.database.transaction(()=>{
      const previous=this.legacyProfile(next.accountId,next.id),resolved=this.resolveExecutionModel(next.accountId,next.id);
      if(!previous||!resolved||previous.revision!==expected.revision||previous.credentialRevision!==expected.credentialRevision)return false;
      const {provider:p,model:m}=resolved,protocol=legacyToModelProtocol(next.protocol);
      const parentChange=p.protocol!==protocol||p.execution!==next.execution||p.baseUrl!==next.baseUrl||p.credentialRevision!==next.credentialRevision||
        p.credentialStatus!==next.credentialStatus||m.archivedAt!==next.archivedAt;
      if(parentChange&&this.childCount(next.accountId,p.id)>1)throw new AiGatewayError("invalid_state");
      // Only a paired legacy parent+child archival may be restored through the
      // old DTO. An independently restored but disabled provider stays disabled.
      if((!p.enabled&&(p.archivedAt===null||m.archivedAt===null))||(p.archivedAt!==null&&m.archivedAt===null))throw new AiGatewayError("invalid_state");
      const modelChange=m.alias!==next.label||m.remoteModelId!==next.modelId||m.thinkingControl!==(next.thinkingControl??null)||m.enabled!==next.enabled||m.archivedAt!==next.archivedAt;
      const changedProvider:ProviderRecord={...p,protocol,execution:next.execution,baseUrl:next.baseUrl,credentialRevision:next.credentialRevision,
        credentialStatus:next.credentialStatus,revision:p.revision+ +parentChange,updatedAt:next.updatedAt,
        ...(m.archivedAt!==next.archivedAt?{archivedAt:next.archivedAt,enabled:next.archivedAt===null}:{})};
      if(parentChange&&!this.saveProvider(changedProvider,p))return false;
      const changed:ProviderModelRecord={...m,alias:next.label,remoteModelId:next.modelId,thinkingControl:next.thinkingControl??null,enabled:next.enabled,
        executionRevision:next.revision,revision:m.revision+ +modelChange,archivedAt:next.archivedAt,updatedAt:next.updatedAt};
      if(!this.saveModel(changedProvider,changed,{revision:m.revision,executionRevision:m.executionRevision}))throw new AiGatewayError("concurrent_change");
      if(parentChange)this.synchronizeModels(changedProvider,false);
      return true;
    })();
  }
}
