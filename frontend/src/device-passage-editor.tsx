import {useEffect,useRef,useState} from "react";
import type {PassageEdit,PassageVersion,PassageView} from "../../backend/src/contracts/shared-projects.ts";
import {anchorOf,draftDevice,listPersonalDrafts,PassageDraftWriter,removePersonalDraft,type PersonalPassageDraft} from "./device-passage-drafts.ts";
import {DraftSaveStatus,useDraftSave} from "./personal-passage-drafts.tsx";

export type EditingReference={source:PassageVersion;base:number;merge:boolean;ticket:string;record?:PersonalPassageDraft};
type Props={account:string;data:PassageView;zh:boolean;reference:EditingReference|null;select:(r:EditingReference|null)=>void;
  version:(id:string)=>Promise<PassageVersion>;current:()=>Promise<PassageView|null>;
  save:(input:PassageEdit)=>Promise<{id:string;revision:number|null}>;done:(competing:boolean,suggested?:boolean)=>void};
export function DevicePassageEditor(props:Props){
  const {data,account,reference,select,zh,version,current}=props,device=draftDevice()!;
  const [records,setRecords]=useState<PersonalPassageDraft[]>([]),[failed,setFailed]=useState(false);
  const live=useRef(true);
  useEffect(()=>{live.current=true;return ()=>{live.current=false;};},[]);
  useEffect(()=>{
    let available=true;setFailed(false);
    if(!reference)void listPersonalDrafts(device,account).then(r=>{if(available)setRecords(r.items.filter(d=>d.passageId===data.id));},
      ()=>{if(available){setRecords([]);setFailed(true);}});
    return ()=>{available=false;};
  },[device,account,data.id,reference]);
  async function recover(record:PersonalPassageDraft){
    try{
      const fresh=await current();
      if(fresh?.id!==record.passageId)throw new Error();
      const source=await version(record.versionId);
      if(source.id!==record.versionId || record.end>source.body.length || (!record.merge && source.revision!==record.baseRevision) ||
        (record.merge && (source.revision!==null || source.mergedAs || (source.suggestion && !source.suggestion.canReview))))throw new Error();
      if(live.current)select({source,base:record.baseRevision,merge:record.merge,ticket:crypto.randomUUID(),record});
    }catch{if(live.current)setFailed(true);}
  }
  if(reference)return <Compose key={reference.ticket} {...props} refData={reference}/>;
  return <>{records.map((record,i)=><button key={record.id} className="button" onClick={()=>void recover(record)}>{zh?"恢复本人的本机来稿":"Recover my device draft"} {i+1}</button>)}
    {failed && <p role="alert">{zh?"无法核对该来稿，请在本机来稿中保留自己的文字。":"This draft could not be verified. Your wording remains in My device drafts."}</p>}</>;
}
function Compose(props:Props & {refData:EditingReference}){
  const {refData:r,data,zh,account}=props;
  const [range,setRange]=useState({start:r.record?.start??0,end:r.record?.end??r.source.body.length});
  const ref=useRef<HTMLTextAreaElement>(null),[locked,setLocked]=useState(!!r.record);
  return <div className="shared-page-annotations">
    <label>{zh?"所据版本原文":"Reference wording"}<textarea ref={ref} aria-label={zh?"所据版本原文":"Reference wording"} readOnly value={r.source.body}/></label>
    {!locked && <p>{zh?"可以在原文中选择要替换的字词，也可以在下方重写整段。":"Select words above for a partial change, or write a replacement paragraph below."}</p>}
    {!locked && <button type="button" onClick={()=>{if(ref.current)setRange({start:ref.current.selectionStart,end:ref.current.selectionEnd});}}>
      {zh?"仅替换选中范围":"Replace selected range"}</button>}
    {(range.start!==0 || range.end!==r.source.body.length) && <p>{zh?"替换范围":"Replacement range"} · {range.start}–{range.end}</p>}
    <Wording key={range.start+"-"+range.end} {...props} range={range} lock={()=>setLocked(true)} account={account} data={data}/>
  </div>;
}
function Wording({account,data,zh,refData:r,range,lock,select,version,current,save,done}:Props & {refData:EditingReference;range:{start:number;end:number};lock:()=>void}){
  const device=draftDevice()!;
  const [writer]=useState(()=>new PassageDraftWriter(device,account,r.record?anchorOf(r.record):
    {id:crypto.randomUUID(),passageId:data.id,versionId:r.source.id,baseRevision:r.base,...range,merge:r.merge},r.record));
  const draft=useDraftSave(writer),[busy,setBusy]=useState(false),[error,setError]=useState(""),[observed,setObserved]=useState<number|null>(null);
  const head=Math.max(data.head.revision!,observed??0),changed=head!==r.base;
  const length=r.source.body.length-(range.end-range.start)+draft.text.length;
  const reviewing=r.merge && !!r.source.suggestion;
  const [reviewBasis,setReviewBasis]=useState(r.base);
  async function submit(suggest=false){
    if(busy)return;
    setBusy(true);setError("");
    try{
      await writer.flush();const fresh=await current();
      if(fresh?.id!==writer.anchor.passageId)throw new Error();
      const previous=await version(writer.anchor.versionId);
      if(previous.id!==r.source.id || previous.body!==r.source.body || (r.merge && (previous.mergedAs || (previous.suggestion && !previous.suggestion.canReview))))throw new Error();
      if(fresh.head.revision!==head || (reviewing && reviewBasis!==head)){setObserved(fresh.head.revision);return;}
      const body=previous.body.slice(0,range.start)+writer.text+previous.body.slice(range.end);
      const ack=await save({requestId:"draft-"+writer.anchor.id+"-"+writer.revision,baseRevision:reviewing?reviewBasis:r.base,body,...(suggest && {suggest:true}),...(r.merge && {mergeId:r.source.id})});
      if(!ack?.id || (ack.revision!==null && !Number.isSafeInteger(ack.revision)))throw new Error();
      await removePersonalDraft(device,account,writer.anchor.id,writer.revision);
      done(ack.revision===null,suggest);
    }catch{setError(zh?"无法确认提交。本人来稿保留在此设备，请重新核对权限与修订。":"Could not confirm submission. Your device draft is retained. Check access and revision again.");}
    finally{setBusy(false);}
  }
  return <form className="shared-page-compose" onSubmit={e=>{e.preventDefault();void submit();}}>
    <label>{zh?"本人新写的文字":"My proposed wording"}<textarea value={draft.text} maxLength={4000} disabled={busy}
      onChange={e=>{lock();setError("");draft.change(e.target.value);}}/></label>
    {writer.revision===0 && !draft.text && <button type="button" onClick={()=>{lock();draft.change("");}}>{zh?"准备离线来稿":"Prepare a draft for offline writing"}</button>}
    {!!(draft.text || writer.revision || draft.status==="failed") && <DraftSaveStatus zh={zh} status={draft.status} forked={writer.forked}/>}
    {draft.status==="failed" && <button type="button" onClick={()=>draft.change(draft.text)}>{zh?"重试本机保存":"Retry device save"}</button>}
    {reviewing && reviewBasis!==head && <><p>{zh?"审阅时又有新修订，请核对当前稿。本人改文仍在本机。":"Another revision arrived during review. Compare the current passage with your retained wording."}</p>
      <button type="button" onClick={()=>setReviewBasis(head)}>{zh?`我已核对当前 v${head}`:`I checked current v${head}`}</button></>}
    {changed && !reviewing && <p>{zh?"已有新修订。提交后将单列本人来稿供合并。":"A newer revision exists. Saving retains your text as a competing draft."}</p>}
    {error && <p role="alert">{error}</p>}
    <button className="button" disabled={busy || (reviewing && reviewBasis!==head) || !length || length>4000 || (!draft.text && (range.end===range.start || writer.revision===0))}>
      {reviewing?(zh?`对照 v${head} 后采纳此改文`:`Accept compared wording against v${head}`):changed?(zh?"另存为待合并稿":"Save as competing draft"):(zh?"提交修订":"Save revision")}</button>
    {!r.merge && <button type="button" className="button" disabled={busy || !draft.text.trim() || !length || length>4000}
      onClick={()=>void submit(true)}>{zh?"提交给合作者审阅":"Send suggestion for review"}</button>}
    <button type="button" disabled={busy} onClick={()=>{if(!writer.pending || (!writer.revision && !draft.text)){select(null);return;}
      void writer.flush().then(()=>select(null),()=>setError(zh?"本机保存失败。":"Device save failed."));}}>{zh?"返回合写段落":"Back to shared passage"}</button>
  </form>;
}
