import type { ObjectDiscussionTarget } from "../../backend/src/contracts/shared-projects.ts";
import { markObjectMentionsRead } from "./discussion-unread.ts";
import "./shared-page-annotations.css";
import {useAssistantBroker} from "./assistant-context.tsx";
import { useLiveSharedRead } from "./use-live-shared-read.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import type { OpenSourcePageTarget } from "./manuscript-sidebar.tsx";
import type { SharedPagePeer, SharedPageTarget, SharedCollaborator, SharedProjectsApi, SharedProjectView } from "./shared-projects-api.ts";

type Props={initial?:ObjectDiscussionTarget|undefined;visible?:boolean;api:SharedProjectsApi;account:string;zh:boolean;onOpen?:((target:OpenSourcePageTarget)=>void)|undefined};

export function SharedPageAnnotations(props:Props & {share:SharedProjectView;collaborator:SharedCollaborator}) {
  const {share,zh,account}=props;
  const initial=props.initial?.entryId ? undefined : props.initial;
  const [open,setOpen]=useState(!!initial),[page,setPage]=useState(String(initial?.physicalPage ?? 1));
  const member=props.collaborator;
  const physicalPage=Number(page),material=share.material;
  if (!material || share.members?.length===0) return null;
  return <section className="shared-page-annotations" aria-label={zh?"按页交流":"Page discussion"}>
    <button className="button button--quiet" type="button" aria-expanded={open} onClick={()=>setOpen(!open)}>{zh?"共享页批注":"Shared page annotations"}</button>
    {open && <><div className="shared-page-fields">
      <label>{zh?"原件物理页":"Physical PDF page"}<input type="number" min="1" max="1000000" value={page} onChange={e=>setPage(e.target.value)}/></label></div>
      {Number.isInteger(physicalPage) && physicalPage>0 && physicalPage<=1000000 && <Discussion key={JSON.stringify([account,share.id,share.revision,member.id,material.sourceId,physicalPage])}
        {...props} initial={initial?.physicalPage===physicalPage ? initial : undefined} shareId={share.id} fileId={material.fileId} target={{sourceId:material.sourceId,readerId:member.id,revision:share.revision,physicalPage}} peer={member.login}/>}
    </>}
  </section>;
}

const peerKey = (peer:SharedPagePeer) => JSON.stringify([peer.shareId,peer.readerId]);
type PageDraft = {body:string;reply:string;requestId:string|null};

export function ReaderPageAnnotations({api,account,zh,fileId,sourceId,page}:Props & {fileId:string;sourceId:string;page:number|null}) {
  const [choice,setChoice]=useState("");
  const drafts=useRef(new Map<string,PageDraft>());
  const read=useCallback((signal:AbortSignal)=>api.pagePeers(account,fileId,sourceId,signal),[api,account,fileId,sourceId]);
  const {value,failed,refresh}=useLiveSharedRead(read);
  useEffect(()=>{
    if (!value) drafts.current.clear();
  },[value]);
  if (!value) return <p role="status">{!navigator.onLine ? (zh?"联网后可查看共享批注。":"Connect to view shared annotations.")
    : failed ? <button type="button" className="button" onClick={refresh}>{zh?"重新读取共享批注":"Retry shared annotations"}</button>
    : (zh?"正在读取共享批注…":"Loading shared annotations…")}</p>;
  const peers=value.items;
  if (!peers.length) return <p role="status">{zh?"这份文献还没有共同研究的成员。可用“发送文献”直接讨论当前页。":"No collaborators for this edition. Use Send literature to discuss this page directly."}</p>;
  const peer=choice ? peers.find(item=>peerKey(item)===choice) : peers.length===1 ? peers[0] : undefined;
  const draftKey=JSON.stringify([account,fileId,sourceId,peer?.shareId,peer?.readerId,peer?.revision,page]);
  return <section className="shared-page-annotations" aria-label={zh?"按页交流":"Page discussion"}>
    {peers.length===1 && peer ? <strong>{peer.title}</strong> : <label>{zh?"选择课题和成员":"Project and collaborator"}
      <select value={peer ? peerKey(peer) : ""} onChange={event=>setChoice(event.target.value)}>
        <option value="">{zh?"请选择":"Choose a collaborator"}</option>
        {peers.map(item=><option key={peerKey(item)} value={peerKey(item)}>{item.title} · {item.peerLogin}</option>)}
      </select></label>}
    {peer && (page ? <Discussion key={draftKey} api={api} account={account} zh={zh} fileId={fileId} shareId={peer.shareId} peer={peer.peerLogin}
      drafts={drafts.current} draftKey={draftKey} target={{readerId:peer.readerId,revision:peer.revision,sourceId,physicalPage:page}}/>
      : <p role="status">{zh?"正在打开原页…":"Opening page…"}</p>)}
  </section>;
}

function Discussion({initial,visible=true,api,account,shareId,zh,onOpen,target,peer,fileId,drafts,draftKey=""}:Props & {
  shareId:string;target:SharedPageTarget;peer:string;fileId:string;drafts?:Map<string,PageDraft>;draftKey?:string;
}) {
  const assistant=useAssistantBroker();
  const [before,setBefore]=useState(initial?.before ?? "");
  const [entry,setEntry]=useState<PageDraft>(()=>drafts?.get(draftKey) ?? {body:"",reply:"",requestId:null});
  const {body:draft,reply}=entry;
  const [busy,setBusy]=useState(false);
  const [writeError,setWriteError]=useState(false);
  function edit(body:string,parent:string,requestId:string|null=null) {
    const next={body,reply:parent,requestId};
    if (body || parent) drafts?.set(draftKey,next);
    else drafts?.delete(draftKey);
    setEntry(next);
  }
  const active=useRef(true),pendingOpen=useRef<AbortController|null>(null);
  useEffect(()=>{active.current=true;return ()=>{active.current=false;pendingOpen.current?.abort();};},[]);
  const {readerId,sourceId,revision,physicalPage}=target;
  const read=useCallback((signal:AbortSignal)=>api.annotations(account,shareId,{readerId,sourceId,revision,physicalPage},before,signal),
    [api,account,shareId,readerId,sourceId,revision,physicalPage,before]);
  const {value:page,failed,refresh}=useLiveSharedRead(read);
  useEffect(()=>{
    if (!page && (failed || document.hidden || !navigator.onLine)) {
      drafts?.delete(draftKey);
      setEntry({body:"",reply:"",requestId:null});
    }
  },[page,failed,drafts,draftKey]);
  async function save(noteToWithdraw?:string) {
    if (busy || !page || (!noteToWithdraw && !draft.trim())) return;
    setBusy(true);setWriteError(false);
    try {
      if (noteToWithdraw) await api.withdraw(account,shareId,target,noteToWithdraw);
      else {
        const requestId=entry.requestId ?? crypto.randomUUID();
        edit(draft,reply,requestId);
        await api.annotate(account,shareId,target,{body:draft,requestId,...(reply && {parentId:reply})});
        if (drafts?.get(draftKey)?.requestId===requestId) drafts.delete(draftKey);
        if(active.current){edit("","");setBefore("");}
      }
    } catch {if(active.current)setWriteError(true);}
    finally {if(active.current){setBusy(false);refresh();}}
  }
  async function openPage() {
    if (!onOpen) return;
    pendingOpen.current?.abort();
    const stop=pendingOpen.current=new AbortController();
    try {
      const current=await api.annotations(account,shareId,target,"",stop.signal);
      if (current.pageCount!=null && physicalPage>current.pageCount) throw new Error("page_out_of_range");
      if (active.current && !stop.signal.aborted && !document.hidden && navigator.onLine)
        onOpen({resourceId:fileId,sourceId,physicalPage});
    } catch {if(active.current && !stop.signal.aborted){refresh();}}
  }
  const outside=page?.pageCount!=null && physicalPage>page.pageCount;
  useEffect(()=>{
    if (visible && !outside && page) markObjectMentionsRead(account,"page",page.items,api.discussions?.read);
  },[visible,outside,page,account,api]);
  const replyingTo=reply ? page?.items.find(item=>item.id===reply) : undefined;
  return <>
    <p>{drafts && (zh?`第 ${physicalPage} 页 · `:`Page ${physicalPage} · `)}{zh?`仅与 ${peer} 共享`:`Shared only with ${peer}`}</p>
    <p>{zh?`可输入 @${peer} 提及对方。`:`Type @${peer} to mention them.`}</p>
    {failed && <p role="status">{zh?"请联网核对权限并重新读取本页。":"Connect and check page access again."}</p>}
    {writeError && <p role="alert">{zh?"未确认保存，请核对权限后重试。":"Could not confirm this change. Check access before retrying."}</p>}
    {!page && failed && <button className="button button--quiet" onClick={refresh}>{zh?"重新读取本页":"Reload page annotations"}</button>}
    {page && <>
      {outside && <p role="status">{zh?`此版 PDF 共 ${page.pageCount} 页，没有第 ${physicalPage} 页。`:`This PDF has ${page.pageCount} pages. Page ${physicalPage} is outside this edition.`}</p>}
      {page.pageCount==null && <p>{zh?"此版总页数尚未核实，请在原件中确认页码。":"The page count has not been verified for this edition. Check the page in the original PDF."}</p>}
      {!outside && onOpen && <button type="button" className="button button--quiet" onClick={()=>void openPage()}>{zh?"打开此原页":"Open this PDF page"}</button>}
      {!outside && !page.items.length && <p>{zh?"本页还没有共享批注。":"No shared annotations on this page."}</p>}
      <ul>{page.items.map(n=><li key={n.id}>
        <small>{n.authorLogin}{n.activity && (zh?" · 提及了你":" · Mentioned you")}{n.parentId && (zh?" · 回复":" · Reply")}</small>{n.replyingTo && <blockquote>{n.replyingTo}</blockquote>}<p>{n.body}</p>
        {!outside && page.pageCount!=null && assistant?.available && <button type="button" className="button button--quiet" onClick={()=>assistant.ask({
          scope:"discussion",namedDiscussion:{selection:{...target,shareId,noteId:n.id},resourceId:fileId},send:false,
          message:zh?"请定位这条讨论所指的原件页。":"Locate the original PDF page for this discussion."
        })}>{zh?"在研究助手中定位":"Locate in research assistant"}</button>}
        {!outside && !n.parentId && <button className="button button--quiet" disabled={busy} onClick={()=>edit(draft,n.id)}>{zh?"回复此条":"Reply to annotation"}</button>}
        {n.mine && <button className="button button--quiet" disabled={busy} onClick={()=>void save(n.id)}>{zh?"撤回此条":"Withdraw annotation"}</button>}
      </li>)}</ul>
      {page.before && <button onClick={()=>setBefore(page.before!)}>{zh?"更早的批注":"Earlier annotations"}</button>}
      {before && <button onClick={()=>setBefore("")}>{zh?"最新批注":"Latest annotations"}</button>}
      {!outside && <form className="shared-page-compose" onSubmit={e=>{e.preventDefault();void save();}}>
        {reply && (replyingTo ? <blockquote>{replyingTo.body}</blockquote> : <p role="status">{zh?"原批注已不可用，请取消回复。":"This annotation is no longer available. Cancel the reply."}</p>)}
        <label>{reply ? (zh?"共享回复":"Shared reply") : (zh?"共享批注正文":"Shared annotation text")}
          <textarea required disabled={busy} maxLength={2000} value={draft} onChange={e=>edit(e.target.value,reply)}/></label>
        {reply && <button type="button" disabled={busy} onClick={()=>edit(draft,"")}>{zh?"取消回复":"Cancel reply"}</button>}
        <button className="button" disabled={busy || !draft.trim() || (!!reply && !replyingTo)}>{reply ? (zh?"发送回复":"Send reply") : (zh?"分享此条批注":"Share this annotation")}</button>
      </form>}
    </>}
  </>;
}
