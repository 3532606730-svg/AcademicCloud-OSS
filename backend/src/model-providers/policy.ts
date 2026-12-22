import { AI_CAPABILITIES, AI_THINKING_CONTROLS } from "../ai-gateway/contracts.js";
import { normalizeAiEndpoint } from "../ai-gateway/profile-policy.js";
import { MODEL_PROTOCOLS,MODEL_REGISTRY_LIMITS,ModelRegistryError,type ModelProviderConfig,type ProviderModelConfig,type ModelPrice } from "./contracts.js";

function fail():never{throw new ModelRegistryError("invalid_input");}
export function registryObject(value:unknown,required:readonly string[],optional:readonly string[]=[]):asserts value is Record<string,unknown>{
  if(!value||typeof value!=="object"||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value) as object|null))fail();
  const d=Object.getOwnPropertyDescriptors(value),keys=Reflect.ownKeys(d);
  if(required.some(k=>!Object.hasOwn(d,k))||keys.some(k=>typeof k!=="string"||!required.includes(k)&&!optional.includes(k)||!Object.hasOwn(d[k]!,"value")))fail();
}
function text(value:unknown,max:number):string{
  if(typeof value!=="string"||!value.isWellFormed())fail();const out=value.normalize("NFC").trim();
  if(!out||out.length>max||/[\u0000-\u001f\u007f]/u.test(out))fail();return out;
}
function remoteId(value:unknown):string{
  if(typeof value!=="string"||!value.isWellFormed())fail();const out=value.trim();
  // An API identifier is opaque. Do not case-fold or Unicode-normalize two
  // different upstream IDs into a single model identity.
  if(!out||out.length>MODEL_REGISTRY_LIMITS.remoteModelIdUnits||/[\u0000-\u001f\u007f]/u.test(out))fail();return out;
}
/** Display aliases may normalize; opaque upstream IDs may not. Truncate only
 * after NFC expansion and never split a supplementary Unicode scalar. */
export function defaultProviderModelAlias(value:unknown):string{
  const normalized=remoteId(value).normalize("NFC");let end=Math.min(normalized.length,MODEL_REGISTRY_LIMITS.nameUnits);
  if(end<normalized.length&&/[\uD800-\uDBFF]/u.test(normalized[end-1]!)&&/[\uDC00-\uDFFF]/u.test(normalized[end]!))end--;
  return normalized.slice(0,end);
}
export function registryRevision(value:unknown,min=0):number{
  if(typeof value!=="number"||!Number.isSafeInteger(value)||value<min||value>=Number.MAX_SAFE_INTEGER)fail();return value;
}
function price(value:unknown):ModelPrice|null{
  if(value===null)return null;registryObject(value,["currency","inputPerMillion","outputPerMillion","source"]);
  if(typeof value.currency!=="string"||!/^[A-Z]{3}$/u.test(value.currency)||value.source!=="manual")fail();
  for(const amount of [value.inputPerMillion,value.outputPerMillion]){
    if(amount!==null&&(typeof amount!=="string"||! /^(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,8})?$/u.test(amount)))fail();
  }
  return {currency:value.currency,inputPerMillion:value.inputPerMillion as string|null,outputPerMillion:value.outputPerMillion as string|null,source:"manual"};
}
export function normalizeModelProvider(value:unknown):ModelProviderConfig{
  registryObject(value,["name","protocol","execution","baseUrl"]);
  if(!MODEL_PROTOCOLS.includes(value.protocol as never)||!["cloud","member_device"].includes(value.execution as string))fail();
  if(value.execution==="member_device"&&value.protocol!=="openai_chat")fail();
  try{return {name:text(value.name,MODEL_REGISTRY_LIMITS.nameUnits),protocol:value.protocol as ModelProviderConfig["protocol"],
    execution:value.execution as ModelProviderConfig["execution"],baseUrl:normalizeAiEndpoint(value.baseUrl,{execution:value.execution as ModelProviderConfig["execution"],anthropicRoot:value.protocol==="anthropic_messages"})};}
  catch{fail();}
}
export function normalizeProviderModel(value:unknown):ProviderModelConfig{
  registryObject(value,["remoteModelId","alias","thinkingControl","maxOutputTokens","capabilities","price"]);
  if(value.thinkingControl!==null&&!AI_THINKING_CONTROLS.includes(value.thinkingControl as never))fail();
  if(value.maxOutputTokens!==null&&(registryRevision(value.maxOutputTokens,64)>MODEL_REGISTRY_LIMITS.maxOutputTokens))fail();
  registryObject(value.capabilities,[],AI_CAPABILITIES);
  const capabilities:ProviderModelConfig["capabilities"]={};
  for(const [key,claim] of Object.entries(value.capabilities)){
    if(!["unknown","declared_supported","disabled"].includes(claim as string))fail();
    capabilities[key as typeof AI_CAPABILITIES[number]]=claim as "unknown"|"declared_supported"|"disabled";
  }
  return {remoteModelId:remoteId(value.remoteModelId),alias:text(value.alias,MODEL_REGISTRY_LIMITS.nameUnits),
    thinkingControl:value.thinkingControl as ProviderModelConfig["thinkingControl"],maxOutputTokens:value.maxOutputTokens as number|null,capabilities,price:price(value.price)};
}
export function parseProviderModelImport(value:unknown):string[]{
  if(!Array.isArray(value)||Object.getPrototypeOf(value)!==Array.prototype||!value.length||value.length>MODEL_REGISTRY_LIMITS.importBatch)fail();
  const d=Object.getOwnPropertyDescriptors(value);
  if(Reflect.ownKeys(d).length!==value.length+1)fail();
  const result=Array.from({length:value.length},(_,i)=>{const field=d[String(i)];if(!field||!Object.hasOwn(field,"value"))fail();return remoteId(field.value);});
  return [...new Set(result)];
}
