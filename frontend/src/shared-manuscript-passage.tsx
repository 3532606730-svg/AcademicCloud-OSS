import { DevicePassageEditor,type EditingReference } from "./device-passage-editor.tsx";
import { PassageComparison, versionByline } from "./shared-passage-comparison.tsx";
import {draftDevice} from "./device-passage-drafts.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLiveSharedRead } from "./use-live-shared-read.ts";
import { passageSourceSnapshot, sharableParagraph, type PassageOrigin, type PassageDecision, type PassageEdit, type PassageVersion, type PassageView, type SharedMaterialTarget } from "../../backend/src/contracts/shared-projects.ts";
import type { ManuscriptDetailView } from "./manuscript-api.ts";
import type { SharedCollaborator, SharedProjectsApi, SharedProjectView } from "./shared-projects-api.ts";

export type PassageSource={list:readonly {id:string;title:string}[];get:(id:string,signal?:AbortSignal)=>Promise<ManuscriptDetailView>};
type Props={api:SharedProjectsApi;account:string;share:SharedProjectView;zh:boolean;source?:PassageSource|undefined};
export function SharedManuscriptPassage(props:Props & {collaborator:SharedCollaborator}){
  const {account,share,zh}=props;
  const [open,setOpen]=useState(false);
  if (!share.material || share.members?.length===0) return null;
  const member=props.collaborator;
  return <section className="shared-page-annotations" aria-label={zh?"文稿选段合写":"Manuscript passage"}>
    <button className="button" type="button" aria-expanded={open} onClick={()=>setOpen(!open)}>{zh?"合写文稿选段":"Co-edit a manuscript passage"}</button>
    {open && <PassageSession key={JSON.stringify([account,share.id,member.id,share.revision,share.material.sourceId])} {...props}
        target={{readerId:member.id,sourceId:share.material.sourceId,revision:share.revision}} peer={member.login}/>}
  </section>;
}

function PassageSession({api,account,share,zh,source,target,peer}:Props & {target:SharedMaterialTarget;peer:string}){
  const query=useRef<Parameters<SharedProjectsApi["passageDirectory"]>[3]>({});
  const [adding,setAdding]=useState(false),[editing,setEditing]=useState(false),[publishing,setPublishing]=useState(false);
  const {readerId,sourceId,revision}=target;
  const read=useCallback(async(signal:AbortSignal)=>{
    const options=query.current;
    const result=await api.passageDirectory(account,share.id,{readerId,sourceId,revision},options,signal);
    signal.throwIfAborted();
    if (query.current===options && !options.selected && result.passage) query.current={...options,selected:result.passage.id};
    return {...result,after:options.after,before:options.before};
  },[api,account,share.id,readerId,sourceId,revision]);
  const {value:directory,failed:error,refresh,revalidate}=useLiveSharedRead(read);
  const data=directory?.passage,after=directory?.after,before=directory?.before;
  function historyPage(cursor?:string) {
    query.current={...query.current,before:cursor};
    revalidate();
  }
  const fresh=()=>historyPage();
  function show(id?:string,page:string|null|undefined=after){
    query.current={selected:id,after:page??undefined};
    setAdding(false);setEditing(false);refresh();
  }
  async function publish(origin:PassageOrigin){
    setPublishing(true);
    try {
      const saved=await api.publishPassage(account,share.id,target,origin);
      show(saved.id);
    } finally {setPublishing(false);}
  }
  return <>{!share.members && <p>{zh?"合写会员":"Co-author"} · {peer}</p>}
    {directory && (!!after || directory.next || directory.items.length>1 || (!data && directory.items.length>0)) && <div>
      <label>{zh?"已分享段落":"Shared paragraphs"}<select aria-label={zh?"已分享段落":"Shared paragraphs"} value={data?.id??""} disabled={editing || publishing} onChange={e=>show(e.target.value)}>
        {!data && <option value="">{zh?"选择已分享段落":"Choose a shared paragraph"}</option>}
        {data && !directory.items.some(p=>p.id===data.id) && <option value={data.id}>{data.head.body.slice(0,70)}</option>}
        {directory.items.map((p,i)=><option key={p.id} value={p.id}>{i+1}. {p.preview}</option>)}</select></label>
      {after && <button disabled={editing || publishing} onClick={()=>show(undefined,null)}>{zh?"返回首批段落":"First paragraphs"}</button>}
      {directory.next && <button disabled={editing || publishing} onClick={()=>show(undefined,directory.next!)}>{zh?"更多段落":"More paragraphs"}</button>}
    </div>}
    {data && source && <button className="button" disabled={editing || publishing} aria-expanded={adding} onClick={()=>setAdding(!adding)}>
      {adding?(zh?"取消选段":"Cancel paragraph selection"):(zh?"另选一段合写":"Share another paragraph")}</button>}
    {data && adding && source && !editing && <SelectPassage zh={zh} source={source} publish={publish}/>}
    {data===undefined ? error && <button onClick={fresh}>{zh?"重新验证合写权限":"Check passage access again"}</button>
    : data===null ? source ? <SelectPassage zh={zh} source={source} publish={publish}/>
    : <p>{directory?.items.length?(zh?"请选择仍在分享的段落。":"Choose an available shared paragraph."):(zh?"尚未分享文稿段落。":"No manuscript passage has been shared.")}</p>
    : adding ? null : <EditPassage key={data.id} account={account} onEditing={setEditing} current={async()=>(await api.passageDirectory(account,share.id,target,{selected:data.id})).passage} data={data} zh={zh} refresh={fresh} older={()=>historyPage(data.before??undefined)} latest={before!==undefined?fresh:undefined}
        version={id=>api.passageVersion(account,share.id,target,data.id,id)} save={input=>api.editPassage(account,share.id,target,data.id,input)}
        review={(proposal,input)=>api.reviewSuggestion(account,share.id,target,data.id,proposal,input)}
        withdraw={share.members ? async()=>{await api.withdrawPassage(account,share.id,target,data.id);show(undefined);} : undefined}/>}
  </>;
}
function SelectPassage({source,zh,publish}:{source:PassageSource;zh:boolean;publish:(origin:PassageOrigin)=>Promise<void>}){
  const [id,setId]=useState(""),[doc,setDoc]=useState<ManuscriptDetailView|null>(null),[block,setBlock]=useState("");
  const [failed,setFailed]=useState(false),[busy,setBusy]=useState(false);
  const receipt=useRef<string|null>(null);
  useEffect(()=>{
    setDoc(null);setBlock("");setFailed(false);receipt.current=null;
    const stop=new AbortController();
    if(id)void source.get(id,stop.signal).then(r=>{if(!stop.signal.aborted && r.id===id)setDoc(r);},()=>{if(!stop.signal.aborted)setFailed(true);});
    return ()=>stop.abort();
  },[id,source.get]);
  const options=doc?.content.blocks.flatMap(b=>{const text=sharableParagraph(b);return text===null?[]:[{id:b.id,text}];})??[];
  const chosen=options.find(b=>b.id===block);
  async function submit(){
    if(!doc || !chosen || busy)return;
    setBusy(true);setFailed(false);
    try {
      receipt.current??=crypto.randomUUID();
      const bytes=new TextEncoder().encode(passageSourceSnapshot(doc.title,doc.manuscriptType,doc.citationStyle,doc.content));
      const sourceHash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),n=>n.toString(16).padStart(2,"0")).join("");
      await publish({manuscriptId:doc.id,sourceHash,blockId:chosen.id,text:chosen.text,requestId:receipt.current});
    }catch{setFailed(true);}finally{setBusy(false);}
  }
  return <div className="shared-page-compose">
    <label>{zh?"本人已保存的文稿":"My saved manuscript"}<select aria-label={zh?"本人已保存的文稿":"My saved manuscript"} disabled={busy} value={id} onChange={e=>setId(e.target.value)}>
      <option value="">{zh?"选择文稿":"Choose a manuscript"}</option>{source.list.map(m=><option key={m.id} value={m.id}>{m.title}</option>)}</select></label>
    {doc && <label>{zh?"选择单段正文":"Choose a text paragraph"}<select aria-label={zh?"选择单段正文":"Choose a text paragraph"} disabled={busy} value={block} onChange={e=>{setBlock(e.target.value);receipt.current=null;}}>
      <option value="">{zh?"选择段落":"Choose a paragraph"}</option>{options.map((b,i)=><option key={b.id} value={b.id}>{i+1}. {b.text.slice(0,70)}</option>)}</select></label>}
    {doc && !options.length && <p>{zh?"可共享不含脚注、最多 4000 字的正文段落。":"Choose a plain paragraph of up to 4,000 characters without footnotes."}</p>}
    {chosen && <><blockquote>{chosen.text}</blockquote><button type="button" className="button" disabled={busy} onClick={()=>void submit()}>{zh?"分享此段并开始合写":"Share this paragraph for co-editing"}</button></>}
    {failed && <p role="alert">{zh?"请先同步私人稿件，重新选择已保存的版本并核对权限。":"Sync the private manuscript, reselect its saved version, and check access."}</p>}
  </div>;
}

function EditPassage({data,account,current,onEditing,zh,refresh,older,latest,version,save,review,withdraw}:{account:string;current:()=>Promise<PassageView|null>;onEditing:(editing:boolean)=>void;data:PassageView;zh:boolean;refresh:()=>void;older:()=>void;latest:(()=>void)|undefined;
  version:(id:string)=>Promise<PassageVersion>;save:(input:PassageEdit)=>Promise<{id:string;revision:number|null}>;review:(proposal:string,input:PassageDecision)=>Promise<{id:string;revision:number|null}>;withdraw:(()=>Promise<void>)|undefined}){
  const device=!!draftDevice(),[reference,setReference]=useState<EditingReference|null>(null);
  const [edit,setEdit]=useState<{base:number;body:string;merge?:string;reviewing?:boolean}|null>(null),[selected,setSelected]=useState<PassageVersion|null>(null);
  const [baseline,setBaseline]=useState<PassageVersion|null>(null);
  const [pinned,setPinned]=useState<PassageVersion|null>(null),[origin,setOrigin]=useState<PassageVersion|null>(null);
  const [restoreHead,setRestoreHead]=useState<PassageVersion|null>(null);
  const history=useRef<HTMLDetailsElement>(null);
  const [notice,setNotice]=useState(""),[busy,setBusy]=useState(false),[confirm,setConfirm]=useState(false);
  const retry=useRef<string|null>(null),viewRequest=useRef(0);
  const composing=!!(edit || reference || busy);
  useEffect(()=>{onEditing(composing);return ()=>onEditing(false);},[composing,onEditing]);
  const head=data.head.revision!;
  function begin(body:string,merge?:string){
    if(device){const source=merge ? selected : data.head;if(source)setReference({source,base:head,merge:!!merge,ticket:crypto.randomUUID()});setNotice("");return;}
    retry.current=null;setEdit({base:head,body,...(merge && {merge,reviewing:!!selected?.suggestion})});setNotice("");}
  async function inspect(id:string){
    const request=++viewRequest.current;
    setSelected(null);setBaseline(null);setOrigin(null);setRestoreHead(null);setNotice("");retry.current=null;
    try {
      const result=await version(id),baseId=result.baselineId??result.suggestion?.baseId,attribution=result.restoredId??result.mergedId;
      const [base,contributor]=await Promise.all([baseId?version(baseId):null,attribution?version(attribution):null]);
      if(request===viewRequest.current){setSelected(result);setBaseline(base);setOrigin(contributor);if(history.current)history.current.open=true;}
    }
    catch {if(request===viewRequest.current){setSelected(null);setNotice(zh?"版本不可读取。":"This version is unavailable.");refresh();}}
  }
  async function saveEdited(input:PassageEdit){
    if(input.mergeId && (await version(input.mergeId)).suggestion){
      if(input.body===undefined)throw new Error("missing_review_text");
      return review(input.mergeId,{baseRevision:input.baseRevision,requestId:input.requestId,decision:"accepted",resolution:input.body});
    }
    return save(input);
  }
  async function decide(decision:"accepted"|"rejected"){
    if(busy || !selected?.suggestion)return;
    setBusy(true);
    try{
      retry.current??=crypto.randomUUID();
      await review(selected.id,{baseRevision:head,requestId:retry.current,decision});
      retry.current=null;setSelected(null);setBaseline(null);
      setNotice(decision==="accepted"?(zh?"已采纳建议并保存新修订。":"Suggestion accepted in a new revision."):(zh?"已拒绝建议。":"Suggestion rejected."));
    } catch {setNotice(zh?"审阅状态或当前版本已变，请重新查看。":"The review or current revision changed. Check the suggestion again.");}
    finally{setBusy(false);refresh();}
  }
  async function prepareRestore(){
    if(!selected || selected.revision===null || busy)return;
    const request=viewRequest.current;
    setBusy(true);setNotice("");
    try {
      const live=await current();
      if(request!==viewRequest.current)return;
      if(!live || live.id!==data.id)throw new Error("passage_unavailable");
      setRestoreHead(live.head);retry.current=null;
    }catch{if(request===viewRequest.current){setRestoreHead(null);setSelected(null);setNotice(zh?"无法核对当前稿。":"Cannot verify the current passage.");refresh();}}
    finally{setBusy(false);}
  }
  async function submit(restoreId?:string,suggest=false){
    if(busy || (restoreId ? !restoreHead || restoreHead.revision!<head || selected?.id!==restoreId : !edit))return;
    setBusy(true);
    try{
      retry.current??=crypto.randomUUID();
      const r=await saveEdited(restoreId ? {baseRevision:restoreHead!.revision!,requestId:retry.current,restoreId} :
        {baseRevision:edit!.base,body:edit!.body,requestId:retry.current,...(suggest && {suggest:true}),...(edit!.merge && {mergeId:edit!.merge})});
      retry.current=null;setEdit(null);setSelected(null);setRestoreHead(null);
      setNotice(suggest?(zh?"已提交修改建议，等待合作者审阅。":"Suggestion sent for co-author review."):r.revision===null ? (zh?"另一位会员已改稿。你的提交已单列为待合并稿，双方可从修订记录打开。":"Another revision arrived. Your submitted text is saved as a competing draft in the history.") :
        (zh?"已保存修订。":"Revision saved."));
    }catch{setNotice(restoreId?(zh?"恢复尚未确认，请重新核对当前稿。":"Restore was not confirmed. Recheck the current revision."):(zh?"未确认保存，请重查后再试。":"Could not confirm the save. Check access and try again."));}
    finally{setBusy(false);refresh();}
  }
  const comparison=pinned??baseline;
  const currentForRestore=restoreHead && restoreHead.revision!>head?restoreHead:data.head;
  const decision=selected && (data.history.find(v=>v.id===selected.id)?.suggestion??selected.suggestion);
  return <div className="shared-page-annotations">
    <p>{zh?"当前合写稿":"Current shared passage"} · v{head} · {data.head.author}{data.head.proposedBy && (zh?" · 采纳建议来自 ":" · Suggested by ")+data.head.proposedBy}</p><blockquote>{data.head.body}</blockquote>
    {!!data.pendingSuggestions?.length && <section aria-label={zh?"待审改文":"Suggestions awaiting review"}>
      <h4>{zh?"待审改文":"Suggestions awaiting review"}</h4>{data.pendingSuggestions.map(s=><button className="button button--quiet" type="button" key={s.id}
        onClick={()=>void inspect(s.id)}>{zh?"查看建议":"View suggestion"} · {s.author} · v{s.baseRevision}</button>)}</section>}
    {device && <DevicePassageEditor account={account} data={data} zh={zh} reference={reference} select={setReference} version={version} current={current} save={saveEdited}
      done={(competing,suggested)=>{setReference(null);setNotice(suggested?(zh?"已提交修改建议，等待合作者审阅。":"Suggestion sent for co-author review."):competing?(zh?"来稿已单列为待合并稿。":"Your submitted text is saved as a competing draft in the history."):(zh?"已保存修订。":"Revision saved."));refresh();}}/>}
    {!edit ? !reference && <button className="button" onClick={()=>begin(data.head.body)}>{zh?"编辑合写段落":"Edit shared passage"}</button> :
      <form className="shared-page-compose" onSubmit={e=>{e.preventDefault();void submit();}}>
        {edit.reviewing && head!==edit.base && <><p>{zh?"审阅时又有新修订，请核对当前稿。":"Another revision arrived during review. Compare the current passage with your wording."}</p>
          <button type="button" onClick={()=>{retry.current=null;setEdit({...edit,base:head});}}>{zh?`我已核对当前 v${head}`:`I checked current v${head}`}</button></>}
        {head!==edit.base && !edit.reviewing && <p>{zh?"已有更新，提交此稿会保留为待合并稿。":"A newer revision exists. Saving retains your text as a competing draft."}</p>}
        <label>{zh?"合写正文":"Shared passage text"}<textarea value={edit.body} disabled={busy} maxLength={4000} onChange={e=>{retry.current=null;setEdit({...edit,body:e.target.value});}}/></label>
        <button className="button" disabled={busy || !edit.body.trim() || (edit.reviewing && head!==edit.base)}>{edit.reviewing?(zh?`对照 v${head} 后采纳此改文`:`Accept compared wording against v${head}`):(zh?"提交修订":"Save revision")}</button>
        {!edit.merge && <button type="button" disabled={busy || !edit.body.trim()} onClick={()=>void submit(undefined,true)}>{zh?"提交给合作者审阅":"Send suggestion for review"}</button>}
        <button type="button" disabled={busy} onClick={()=>{setEdit(null);retry.current=null;}}>{zh?"取消修改":"Cancel edit"}</button>
      </form>}
    {notice && <p role="status">{notice}</p>}
    <details ref={history}><summary>{zh?"修订记录":"Passage history"}</summary><ol>{data.history.map(v=><li key={v.id}>
      <button type="button" onClick={()=>void inspect(v.id)}>{v.suggestion?(zh?"修改建议":"Suggestion"):v.revision===null?(zh?"待合并稿":"Competing draft"):"v"+v.revision} · {v.author}</button>
      {v.suggestion && (v.suggestion.state==="pending"?(zh?" · 待审":" · Awaiting review"):
        (v.suggestion.state==="accepted"?(zh?" · 已采纳 · ":" · Accepted by "):(zh?" · 已拒绝 · ":" · Rejected by "))+v.suggestion.reviewer)}
      {v.proposedBy && (zh?" · 原建议来自 ":" · Suggested by ")+v.proposedBy}
      {v.mergedAs && (zh?" · 已并入 v":" · Merged in v")+v.mergedAs}{v.restoredId && (zh?" · 恢复":" · Restored")}{v.mergedId && (zh?" · 合并":" · Merged")}
    </li>)}</ol>
      {data.before && <button onClick={older}>{zh?"更早修订":"Earlier revisions"}</button>}{latest && <button onClick={latest}>{zh?"最新修订":"Latest revisions"}</button>}
      {selected && <>{decision && baseline && <><h4>{zh?"建议所据原文":"Original wording for the suggestion"} · v{selected.baseRevision}</h4>
        <blockquote>{baseline.body}</blockquote><h4>{zh?"建议改为":"Proposed wording"} · {selected.author}</h4></>}
        <blockquote>{selected.body}</blockquote>
        {selected.revision!==null && <section aria-label={zh?"版本贡献":"Revision contribution"}>
          <h4>{zh?"所选修订":"Selected revision"} · {versionByline(selected,zh)}</h4>
          {origin && <p>{selected.restoredId?(zh?"恢复自":"Restored from"):(origin.suggestion?(zh?"原建议":"Original suggestion"):(zh?"合并来稿":"Merged draft"))} · {versionByline(origin,zh)}</p>}
          {comparison && comparison.id!==selected.id && <PassageComparison before={comparison} after={selected} zh={zh} title={zh?"修订差异":"Revision changes"}/>}
          {origin && selected.mergedId && <details><summary>{zh?"对照来稿与定稿":"Compare submitted wording"}</summary>
            <PassageComparison before={origin} after={selected} zh={zh} title={zh?"来稿与定稿的差异":"Submitted and published wording"}/></details>}
          {pinned && <p>{zh?"对照起点":"Comparison starts at"} · {versionByline(pinned,zh)}</p>}
          {(!pinned || pinned.id!==selected.id) && <button type="button" onClick={()=>setPinned(selected)}>{zh?"用此版作对照起点":"Use this revision as comparison start"}</button>}
          {pinned && <button type="button" onClick={()=>setPinned(null)}>{zh?"返回与上一版对照":"Compare with the preceding revision"}</button>}
        </section>}
        {decision?.canReview && decision.state==="pending" && !edit && !reference && <>
          {selected.baseRevision===head ? <button disabled={busy} onClick={()=>void decide("accepted")}>{zh?"采纳为新修订":"Accept as a new revision"}</button> :
            <><p>{zh?`此建议基于 v${selected.baseRevision}。当前为 v${head}，请对照后再定稿。`:`Suggested on v${selected.baseRevision}. Compare with current v${head} before accepting.`}</p>
              <button disabled={busy} onClick={()=>begin(selected.body,selected.id)}>{zh?"对照当前稿并定稿":"Compare and resolve suggestion"}</button></>}
          <button disabled={busy} onClick={()=>void decide("rejected")}>{zh?"拒绝此建议":"Reject suggestion"}</button></>}
        {!decision && !edit && !reference && (selected.revision===null ?
        !selected.mergedAs && !data.history.find(v=>v.id===selected.id)?.mergedAs && <button onClick={()=>begin(selected.body,selected.id)}>{zh?"与当前稿对照合并":"Compare and merge"}</button> :
        selected.revision!==head && (restoreHead?<section aria-label={zh?"恢复预览":"Restore preview"}>
          <PassageComparison before={currentForRestore} after={selected} zh={zh} title={zh?"恢复将替换的文字":"Wording that restoring would replace"}/>
          {restoreHead.id!==currentForRestore.id && <><p role="status">{zh?"预览后已有新修订，请重新核对。":"Another revision arrived after this preview."}</p>
            <button disabled={busy} onClick={()=>void prepareRestore()}>{zh?"核对当前 v"+currentForRestore.revision:"Review current v"+currentForRestore.revision}</button></>}
          <button disabled={busy || restoreHead.id!==currentForRestore.id} onClick={()=>void submit(selected.id)}>{zh?"恢复为新修订":"Restore as a new revision"}</button>
          <button disabled={busy} onClick={()=>setRestoreHead(null)}>{zh?"取消恢复":"Cancel restore"}</button>
        </section>:<button disabled={busy} onClick={()=>void prepareRestore()}>{zh?"预览恢复":"Preview restore"}</button>))}</>}
    </details>
    {withdraw && <button className="button button--quiet" disabled={busy} onClick={()=>{if(!confirm){setConfirm(true);return;}void withdraw().catch(()=>{setConfirm(false);refresh();});}}>
      {confirm?(zh?"确认撤回合写段落":"Confirm passage withdrawal"):(zh?"撤回合写段落":"Withdraw shared passage")}</button>}
  </div>;
}
