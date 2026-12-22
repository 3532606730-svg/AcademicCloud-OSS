import {useEffect,useRef,useState} from "react";
import {anchorOf,draftDevice,listPersonalDrafts,PassageDraftWriter,removePersonalDraft,type PersonalPassageDraft} from "./device-passage-drafts.ts";

export function useDraftSave(writer:PassageDraftWriter){
  const [text,setText]=useState(writer.text),[status,setStatus]=useState<"saved"|"saving"|"failed">(writer.pending?"saving":"saved");
  const live=useRef(true);
  useEffect(()=>{
    live.current=true;
    const check=(e:BeforeUnloadEvent)=>{if(writer.pending){e.preventDefault();e.returnValue="";}};
    window.addEventListener("beforeunload",check);
    return ()=>{live.current=false;window.removeEventListener("beforeunload",check);};
  },[writer]);
  function change(value:string){
    setText(value);setStatus("saving");
    void writer.change(value).then(()=>{if(live.current && !writer.pending)setStatus("saved");},()=>{if(live.current)setStatus("failed");});
  }
  return {text,status,change};
}
export function DraftSaveStatus({status,zh,forked=false}:{status:"saving"|"saved"|"failed";zh:boolean;forked?:boolean}){
  if(forked && status==="saved")return <small role="status">{zh?"另一窗口保存了不同文字，本次来稿已在此设备另存一份。":"Another window saved different wording. This device retained both drafts."}</small>;
  return <small role="status">{status==="saved"?(zh?"本人的来稿已保存到此设备。":"Your wording is saved on this device."):
    status==="saving"?(zh?"正在保存本人来稿…":"Saving your wording…"):(zh?"未在此设备保存，请保留窗口并重试。":"Device save failed. Keep this window open and retry.")}</small>;
}
export function PersonalPassageDrafts({account,zh}:{account:string;zh:boolean}){
  const device=draftDevice(),[open,setOpen]=useState(false),[items,setItems]=useState<PersonalPassageDraft[]|null>(null),[failed,setFailed]=useState(false);
  const [reload,setReload]=useState(0),[selected,setSelected]=useState("");
  useEffect(()=>{
    let active=true,running=false;setItems(null);setFailed(false);
    if(!open || !device)return;
    const bound=device;
    async function read(){
      if(document.hidden){setItems(null);return;}if(running)return;
      running=true;
      try{const r=await listPersonalDrafts(bound,account);if(active && !document.hidden){setItems(r.items);setFailed(false);}}
      catch{if(active){setItems(null);setFailed(true);}}
      finally{running=false;}
    }
    void read();const timer=window.setInterval(read,10000);
    window.addEventListener("focus",read);document.addEventListener("visibilitychange",read);
    return ()=>{active=false;clearInterval(timer);window.removeEventListener("focus",read);document.removeEventListener("visibilitychange",read);};
  },[account,device,open,reload]);
  if(!device)return null;
  const record=items?.find(x=>x.id===selected);
  return <section className="shared-page-annotations" aria-label={zh?"我的合写来稿":"My local passage drafts"}>
    <button className="button" type="button" aria-expanded={open} onClick={()=>{setSelected("");setOpen(!open);}}>{zh?"我的本机来稿":"My device drafts"}</button>
    {open && <><button onClick={()=>{setSelected("");setReload(n=>n+1);}}>{zh?"刷新本机来稿":"Reload device drafts"}</button>
      {failed?<p role="alert">{zh?"当前账户无法读取本机来稿。":"Device drafts are unavailable for this account."}</p>:
        <ul>{items?.map((d,i)=><li key={d.id}><button onClick={()=>setSelected(d.id)}>{zh?"打开本人来稿":"Open my draft"} {i+1} · {new Date(d.updatedAt).toLocaleString()}</button></li>)}</ul>}
      {record && <PrivateDraft key={record.id} account={account} zh={zh} record={record} done={()=>{setSelected("");setReload(n=>n+1);}}/>}
      {!failed && items?.length===0 && <p>{zh?"此设备没有待提交的本人来稿。":"No pending personal drafts on this device."}</p>}
    </>}
  </section>;
}
function PrivateDraft({account,zh,record,done}:{account:string;zh:boolean;record:PersonalPassageDraft;done:()=>void}){
  const device=draftDevice()!;
  const [writer]=useState(()=>new PassageDraftWriter(device,account,anchorOf(record),record)),[confirm,setConfirm]=useState(false);
  const draft=useDraftSave(writer);
  return <div className="shared-page-compose"><label>{zh?"仅本人可读的来稿":"My private wording"}<textarea maxLength={4000} value={draft.text} onChange={e=>draft.change(e.target.value)}/></label>
    <DraftSaveStatus zh={zh} status={draft.status} forked={writer.forked}/>
    {draft.status==="failed" && <button onClick={()=>draft.change(draft.text)}>{zh?"重试保存":"Retry device save"}</button>}
    <p>{zh?"联网后打开原合写段落，核对现稿并提交。":"Open the original shared passage online to compare and submit."}</p>
    <button onClick={()=>{if(!confirm){setConfirm(true);return;}void writer.flush().then(()=>removePersonalDraft(device,account,writer.anchor.id,writer.revision)).then(done,()=>setConfirm(false));}}>
      {confirm?(zh?"确认删除本人来稿":"Confirm draft deletion"):(zh?"删除本人来稿":"Delete my draft")}</button>
  </div>;
}
