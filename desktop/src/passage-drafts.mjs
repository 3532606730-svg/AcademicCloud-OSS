import { dirname, join } from "node:path";
import { mkdir } from "node:fs/promises";
import { SealedJsonStore } from "./sealed-store.mjs";
import { localCoreDatabasePath } from "./local-core-process.mjs";

export const passageDraftPath="/api/device/passage-drafts";
const id=value=>typeof value==="string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
const number=(value,min,max)=>Number.isSafeInteger(value) && value>=min && value<=max;
const keys=(item,names)=>item && typeof item==="object" && Object.keys(item).length===names.length && names.every(n=>Object.hasOwn(item,n));
const anchorKeys=["id","passageId","versionId","baseRevision","start","end","merge"];
const valid=item=>anchorKeys.slice(0,3).every(k=>id(item[k])) && number(item.baseRevision,1,Number.MAX_SAFE_INTEGER)
  && number(item.start,0,4000) && number(item.end,item.start,4000) && typeof item.merge==="boolean"
  && typeof item.text==="string" && item.text.length<=4000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(item.text);
const response=(statusCode,body)=>({statusCode,body});
const bad=()=>response(400,{error:"invalid_input"}),denied=()=>response(404,{error:"not_found"});
export async function requestPassageDraft({rootDir,origin,storage,authority,current,request}){
  if (!id(authority.accountId) || request.expectedAccountId!==authority.accountId || !await current())return denied();
  if(!storage.isEncryptionAvailable() || storage.getSelectedStorageBackend?.()==="basic_text")return response(503,{error:"device_storage_unavailable"});
  const dir=dirname(localCoreDatabasePath(rootDir,origin,authority.accountId));
  await mkdir(dir,{recursive:true,mode:0o700});
  // The host already serializes device requests. Keep each account's document in its existing partition.
  const store=new SealedJsonStore(join(dir,"passage-drafts.v1"),storage,4*1024*1024,()=>({version:1,origin,account:authority.accountId,items:[]}),
    s=>s?.version===1 && s.origin===origin && s.account===authority.accountId && Array.isArray(s.items) && s.items.length<=64 &&
      s.items.every(x=>keys(x,[...anchorKeys,"text","localRevision","updatedAt"]) && valid(x) && number(x.localRevision,1,Number.MAX_SAFE_INTEGER) && typeof x.updatedAt==="string"));
  if(request.method==="GET" && request.path===passageDraftPath && request.body===undefined){
    const s=await store.read();return await current()?response(200,{items:s.items}):denied();
  }
  const input=request.body;
  const save=request.method==="PUT" && request.path===passageDraftPath && keys(input,[...anchorKeys,"text","expected"]) && valid(input);
  const remove=request.method==="POST" && request.path===passageDraftPath+"/remove" && keys(input,["id","expected"]) && id(input.id);
  if ((!save && !remove) || !number(input.expected,0,Number.MAX_SAFE_INTEGER-1))return bad();
  let reply,replayed=false;
  const ok=await store.update(async state=>{
    if (!await current()) {reply=denied();return false;}
    const index=state.items.findIndex(x=>x.id===input.id),old=state.items[index];
    if (save && old && anchorKeys.every(k=>old[k]===input[k]) && old.text===input.text &&
      (old.localRevision===input.expected || old.localRevision===input.expected+1)){
      replayed=true;reply=response(200,{item:old});return false;
    }
    if ((old?.localRevision??0)!==input.expected || (old && save && !anchorKeys.every(k=>old[k]===input[k]))){
      reply=response(409,{error:"draft_changed"});return false;
    }
    if(remove){
      if(!old){reply=denied();return false;}
      state.items.splice(index,1);reply=response(200,{removed:true});return true;
    }
    if(!old && state.items.length>=64){reply=response(409,{error:"draft_limit"});return false;}
    const item={...Object.fromEntries(anchorKeys.map(k=>[k,input[k]])),text:input.text,localRevision:input.expected+1,updatedAt:new Date().toISOString()};
    if(old)state.items[index]=item;else state.items.push(item);
    reply=response(200,{item});return true;
  });
  if(!await current())return denied();
  if(!ok && !replayed && (!reply || reply.statusCode===200))return response(503,{error:"device_storage_unavailable"});
  return reply;
}
