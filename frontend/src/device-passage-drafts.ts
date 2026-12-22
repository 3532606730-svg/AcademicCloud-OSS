import {desktopHost,type DeviceCoreBridge} from "./desktop-host.ts";

const path="/api/device/passage-drafts";
export type DraftAnchor={id:string;passageId:string;versionId:string;baseRevision:number;start:number;end:number;merge:boolean};
export type PersonalPassageDraft=DraftAnchor & {text:string;localRevision:number;updatedAt:string};
type PrivateDevice=Pick<DeviceCoreBridge,"request">;
export function draftDevice():PrivateDevice|undefined{return desktopHost()?.localCore;}
async function call<T>(device:PrivateDevice,account:string,method:string,url:string,body?:unknown):Promise<T>{
  const result=await device.request({method,path:url,expectedAccountId:account,...(body!==undefined && {body})});
  if(!result.ok)throw new Error(result.code);
  if(result.value.statusCode!==200){
    const reason=(result.value.body as {error?:string}|null)?.error;
    throw new Error(reason==="draft_changed"?"draft_changed":"draft_"+result.value.statusCode);
  }
  return result.value.body as T;
}
export const listPersonalDrafts=(device:PrivateDevice,account:string)=>call<{items:PersonalPassageDraft[]}>(device,account,"GET",path);
export function removePersonalDraft(device:PrivateDevice,account:string,id:string,revision:number){
  return call(device,account,"POST",path+"/remove",{id,expected:revision});
}

// Coalesce keystrokes behind one acknowledged write. An account change or CAS failure never overwrites another draft.
export class PassageDraftWriter {
  private writing:Promise<void>|undefined;
  private saved=0;
  private edit=0;
  forked=false;
  anchor:DraftAnchor;
  revision:number;
  text:string;
  constructor(private device:PrivateDevice,private account:string,anchor:DraftAnchor,initial?:PersonalPassageDraft){
    this.anchor={...anchor};
    this.revision=initial?.localRevision??0;this.text=initial?.text??"";
  }
  change(text:string){this.text=text;this.edit++;return this.flush();}
  get pending(){return this.saved!==this.edit;}
  flush():Promise<void>{
    if(!this.writing && this.pending)this.writing=this.drain().finally(()=>{this.writing=undefined;});
    return this.writing??Promise.resolve();
  }
  private async drain(){
    while(this.pending){
      const edit=this.edit,text=this.text;
      try{
        const {item}=await call<{item:PersonalPassageDraft}>(this.device,this.account,"PUT",path,{...this.anchor,text,expected:this.revision});
        this.revision=item.localRevision;this.saved=edit;
      }catch(error){
        if(!(error instanceof Error) || error.message!=="draft_changed" || this.revision===0)throw error;
        this.anchor={...this.anchor,id:crypto.randomUUID()};this.revision=0;this.forked=true;
      }
    }
  }
}
export function anchorOf(d:DraftAnchor):DraftAnchor{
  return {id:d.id,passageId:d.passageId,versionId:d.versionId,baseRevision:d.baseRevision,start:d.start,end:d.end,merge:d.merge};
}
