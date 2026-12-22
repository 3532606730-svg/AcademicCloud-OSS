import { markObjectMentionsRead } from "./discussion-unread.ts";
import { useLiveSharedRead } from "./use-live-shared-read.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import type { EvidenceCardView, ManuscriptsApi } from "./manuscript-api.ts";
import type { OpenSourcePageTarget } from "./manuscript-sidebar.tsx";
import type { ObjectDiscussionTarget, SharedMaterialTarget } from "../../backend/src/contracts/shared-projects.ts";
import { readSelectedQuotation } from "./shared-projects-api.ts";
import type { SharedCollaborator, SharedProjectsApi, SharedProjectView } from "./shared-projects-api.ts";

type Props={initial?:ObjectDiscussionTarget|undefined;visible?:boolean;account:string;api:SharedProjectsApi;share:SharedProjectView;zh:boolean;cards?:readonly EvidenceCardView[]|undefined;
  projects?:ManuscriptsApi|undefined;
  onOpen?:((target:OpenSourcePageTarget)=>void)|undefined};

export function SharedProjectQuotations(props:Props & {collaborator:SharedCollaborator}) {
  const {share,account,zh}=props;
  const [open,setOpen]=useState(!!props.initial?.entryId);
  if(!share.material || share.members?.length===0)return null;
  const peer=props.collaborator;
  return <section aria-label={zh?"已核原引":"Verified quotations"} className="shared-page-annotations">
    <button type="button" aria-expanded={open} className="button button--quiet" onClick={()=>setOpen(!open)}>{zh?"已核原引":"Verified quotations"}</button>
    {open && <QuotationList key={JSON.stringify([account,share.id,share.revision,share.material.sourceId,peer.id])} {...props}
        target={{readerId:peer.id,sourceId:share.material.sourceId,revision:share.revision}} peer={peer.login}/>}
  </section>;
}

function usePrivateRead<T>(read:((signal:AbortSignal)=>Promise<T>)|undefined) {
  const [result,setResult]=useState<{read:typeof read;value?:T}>();
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    setResult(undefined);
    if (!read) return;
    const controller=new AbortController();
    void read(controller.signal).then(value=>{
      if (!controller.signal.aborted) setResult({read,value});
    }).catch(()=>{if (!controller.signal.aborted) setResult({read});});
    return ()=>controller.abort();
  },[read,retry]);
  const current=result?.read===read ? result : undefined;
  return {value:current?.value,failed:!!current && !current.value,reload:()=>setRetry(n=>n+1)};
}

function QuotationList({initial,visible=true,api,account,share,target,peer,cards,projects,onOpen,zh}:Props & {target:SharedMaterialTarget;peer:string}) {
  const [before,setBefore]=useState(""), [opened,setOpened]=useState(initial?.entryId ?? "");
  const [focused,setFocused]=useState(initial?.entryId);
  const [selected,setSelected]=useState(""),[busy,setBusy]=useState(false),[notice,setNotice]=useState("");
  const alive=useRef(true),attempt=useRef<{key:string;id:string}|null>(null);
  useEffect(()=>{alive.current=true;return ()=>{alive.current=false;};},[]);
  const {readerId,sourceId,revision}=target, material=share.material!;
  const read=useCallback(async(signal:AbortSignal)=>{
    const current={readerId,sourceId,revision};
    if (!focused) return api.quotations(account,share.id,current,before,signal);
    const {entry}=await api.quotation(account,share.id,current,focused,signal);
    return {items:[entry],before:null};
  },[api,account,share.id,readerId,sourceId,revision,before,focused]);
  const {value:data,refresh,revalidate}=useLiveSharedRead(read);
  const [choosing,setChoosing]=useState(false),[projectId,setProjectId]=useState("");
  const list=useCallback(async(signal:AbortSignal)=>(await projects!.listProjects(false,signal))
    .filter(p=>!p.archivedAt && p.status!=="archived"),[projects]);
  const options=usePrivateRead(choosing && data && projects ? list : undefined);
  const load=useCallback(async(signal:AbortSignal)=>{
    const {project,evidence}=await projects!.getProjectDetail(projectId,signal);
    if (project.id!==projectId || project.archivedAt || project.status==="archived") throw new Error("Project unavailable");
    return evidence.filter(c=>c.projectId===projectId);
  },[projects,projectId]);
  const evidence=usePrivateRead(options.value?.some(p=>p.id===projectId) ? load : undefined);
  const eligible=(cards ?? evidence.value)?.filter(c=>!c.archivedAt && c.sourceStatus==="current" && c.fileId===material.fileId && c.sourceId===sourceId && c.libraryId===material.libraryId &&
    c.projectSourceId && c.physicalPage && c.evidenceKind==="primary_quote" && c.originalText.trim() && c.originalText.length<=4000)??[];
  const card=eligible.find(c=>c.id===selected);
  const key=card?JSON.stringify([card.id,card.revision,card.physicalPage,card.originalText]):"";
  async function save(withdraw?:string) {
    if(!data || busy)return;
    setBusy(true);setNotice("");
    try {
      if(withdraw){await api.withdrawQuotation(account,share.id,target,withdraw);if(alive.current && opened===withdraw)setOpened("");}
      else {
        if(!card?.projectSourceId || !card.physicalPage || !key)return;
        if(attempt.current?.key!==key)attempt.current={key,id:crypto.randomUUID()};
        await api.confirmQuotation(account,share.id,{...target,physicalPage:card.physicalPage},{projectId:card.projectId,projectSourceId:card.projectSourceId,
          cardId:card.id,cardRevision:card.revision,quotation:card.originalText,requestId:attempt.current.id,confirmed:true});
      }
      if(alive.current){
        setSelected("");attempt.current=null;
        if(!opened || opened===withdraw){setBefore("");setFocused(undefined);}
        setNotice(withdraw?(zh?"原引已撤回。":"Quotation withdrawn."):(zh?"原引已共享。":"Quotation shared."));
      }
    } catch {if(alive.current){setNotice(zh?"请核对权限、同步课题来源并重新确认原引。":"Check access, sync the project sources and confirm the quotation again.");}}
    finally {if(alive.current){setBusy(false);revalidate();}}
  }
  async function openPage(page:number,entryId?:string) {
    try {
      const selection=entryId ? {...target,shareId:share.id,entryId,resourceId:material.fileId,physicalPage:page} : undefined;
      if(selection)await readSelectedQuotation(api,account,selection);
      else await api.quotations(account,share.id,target,before);
      if(alive.current && !document.hidden && navigator.onLine)
        onOpen?.({resourceId:material.fileId,sourceId,physicalPage:page,...(selection && {sharedQuotation:selection})});
    } catch {if(alive.current){refresh();setNotice(zh?"无法核对这条引文的原页。":"The original page for this quotation could not be verified.");}}
  }
  return <><p>{zh?"与之共享的会员":"Shared with"} · {peer}</p>
    {focused && <button type="button" onClick={()=>setFocused(undefined)}>{zh?"全部原引":"All quotations"}</button>}
    {notice && <p role="status">{notice}</p>}
    {!data ? <button type="button" className="button button--quiet" onClick={refresh}>{zh?"重新核对访问权限":"Recheck quotation access"}</button>
    : <>{!data.items.length && <p>{zh?"尚无公开给这位会员的原引。":"No quotations shared with this member."}</p>}
      <ul>{data.items.map(q=><li key={q.id}><blockquote>{q.quotation}</blockquote>
        <small>{q.authorLogin} · {zh?"核对原页":"Checked against the original"} · {q.physicalPage}</small>
        {onOpen && <button className="button button--quiet" onClick={()=>void openPage(q.physicalPage,q.id)}>{zh?"查看原页":"View PDF page"} {q.physicalPage}</button>}
        <button type="button" className="button button--quiet" aria-expanded={opened===q.id}
          onClick={()=>setOpened(opened===q.id ? "" : q.id)}>{zh?"讨论原引":"Discuss quotation"}</button>
        {q.mine && <button className="button button--quiet" disabled={busy} onClick={()=>void save(q.id)}>{zh?"撤回原引":"Withdraw quotation"}</button>}
        {opened===q.id && <QuotationDiscussion visible={visible} initial={focused===q.id ? initial : undefined} api={api} account={account} shareId={share.id} target={target} entry={q.id} peer={peer} zh={zh}/>}
      </li>)}</ul>
      {data.before && <button onClick={()=>setBefore(data.before!)}>{zh?"更早的原引":"Earlier quotations"}</button>}
      {before && <button onClick={()=>setBefore("")}>{zh?"最新原引":"Latest quotations"}</button>}
      {projects && <button type="button" className="button button--quiet" disabled={busy} aria-expanded={choosing}
        onClick={()=>{setChoosing(!choosing);setProjectId("");setSelected("");}}>
        {zh?"从我的课题选择原引":"Choose a quotation from my projects"}</button>}
      {choosing && (options.failed ? <button type="button" onClick={options.reload}>{zh?"重新读取课题":"Reload projects"}</button>
        : !options.value ? <p role="status">{zh?"正在读取课题…":"Loading projects…"}</p>
        : !options.value.length ? <p>{zh?"暂无可选课题。":"No projects available."}</p>
        : <><label>{zh?"我的研究课题":"My research project"}<select disabled={busy} value={projectId}
          onChange={e=>{setSelected("");setProjectId(e.target.value);}}>
          <option value="">{zh?"选择课题":"Choose a project"}</option>
          {options.value.map(p=><option key={p.id} value={p.id}>{p.title}</option>)}
        </select></label>
        {projectId && (evidence.failed ? <button type="button" onClick={evidence.reload}>{zh?"重新读取证据卡":"Reload evidence"}</button>
          : !evidence.value ? <p role="status">{zh?"正在读取证据卡…":"Loading evidence…"}</p>
          : !eligible.length && <p>{zh?"这个课题没有可共享的同版本原引。":"No shareable quotations for this edition in this project."}</p>)}</>)}
      {eligible.length>0 && <><label>{zh?"本人当前课题的一条原引":"Quotation from my selected project"}<select disabled={busy} value={selected} onChange={e=>setSelected(e.target.value)}>
        <option value="">{zh?"选择证据卡":"Select an evidence card"}</option>{eligible.map(c=><option key={c.id} value={c.id}>{c.physicalPage} · {c.originalText.slice(0,80)}</option>)}</select></label>
        {card && <><p>{zh?"接收人可见你的登录名、此段原引、馆藏版本与物理页码。":"The recipient will see your login, this quotation, the library edition and physical page."}</p><blockquote>{card.originalText}</blockquote>
          {onOpen && <button type="button" className="button button--quiet" onClick={()=>void openPage(card.physicalPage!)}>{zh?"核对原件":"Check original"} · {card.physicalPage}</button>}
          <button className="button" disabled={busy} onClick={()=>void save()}>{zh?
            `已核对第 ${card.physicalPage} 页，共享这段原引`:`Confirm page ${card.physicalPage} and share this quotation`}</button></>}</>}
    </>}</>;
}


function QuotationDiscussion({initial,visible,api,account,shareId,target,entry,peer,zh}:Pick<Props,"api"|"account"|"zh"|"initial"|"visible">&{
  shareId:string;target:SharedMaterialTarget;entry:string;peer:string;
}) {
  const {readerId,sourceId,revision}=target;
  const [before,setBefore]=useState(initial?.before ?? "");
  const read=useCallback((signal:AbortSignal)=>api.quotationMessages(account,shareId,{readerId,sourceId,revision},entry,before,signal),
    [api,account,shareId,readerId,sourceId,revision,entry,before]);
  const {value:page,failed,refresh}=useLiveSharedRead(read);
  const [body,setBody]=useState(""),[reply,setReply]=useState("");
  const [busy,setBusy]=useState(false),[error,setError]=useState(false);
  const attempt=useRef<{key:string;id:string}|null>(null),active=useRef(true);
  useEffect(()=>{active.current=true;return ()=>{active.current=false;};},[]);
  useEffect(()=>{
    if (visible && page) markObjectMentionsRead(account,"quotation",page.items,api.discussions?.read);
  },[visible,page,account,api]);
  const parent=reply && page?.items.find(item=>item.id===reply);
  async function save(withdraw?:string) {
    if (!page || busy || (!withdraw && (!body.trim() || (reply && !parent)))) return;
    setBusy(true);setError(false);
    try {
      if (withdraw) {
        await api.withdrawQuotationMessage(account,shareId,target,entry,withdraw);
        if (active.current && reply===withdraw) setReply("");
      } else {
        const key=JSON.stringify([body,reply]);
        if (attempt.current?.key!==key) attempt.current={key,id:crypto.randomUUID()};
        await api.sendQuotationMessage(account,shareId,target,entry,{body,requestId:attempt.current.id,...(reply && {parentId:reply})});
        if (active.current) {attempt.current=null;setBody("");setReply("");setBefore("");}
      }
    } catch { if (active.current) setError(true); }
    finally { if (active.current) {setBusy(false);refresh();} }
  }
  if (!page) return failed ? <button type="button" className="button button--quiet" onClick={refresh}>
    {zh?"重新核对原引讨论权限":"Recheck quotation discussion access"}</button> :
    <p role="status">{zh?"正在读取原引讨论…":"Loading quotation discussion…"}</p>;
  return <section aria-label={zh?"原引讨论":"Quotation discussion"} className="shared-page-annotations">
    <p>{zh?`仅与 ${peer} 共享。可输入 @${peer} 提及对方。`:`Shared only with ${peer}. Type @${peer} to mention them.`}</p>
    {error && <p role="alert">{zh?"未确认保存，请核对成员与原引权限后重试。":"Change unconfirmed. Check the member and quotation access, then retry."}</p>}
    {!page.items.length && <p>{zh?"还没有讨论。":"No messages yet."}</p>}
    <ul>{page.items.map(message=><li key={message.id}>
      <small>{message.authorLogin}{message.activity && (zh?" · 提及了你":" · Mentioned you")}{message.parentId && (zh?" · 回复":" · Reply")}</small>
      {message.replyingTo && <blockquote>{message.replyingTo}</blockquote>}
      <p>{message.body}</p>
      {!message.parentId && <button type="button" disabled={busy} className="button button--quiet" onClick={()=>setReply(message.id)}>
        {zh?"回复":"Reply"}</button>}
      {message.mine && <button type="button" disabled={busy} className="button button--quiet" onClick={()=>void save(message.id)}>
        {zh?"撤回消息":"Withdraw message"}</button>}
    </li>)}</ul>
    {page.before && <button type="button" disabled={busy} onClick={()=>setBefore(page.before!)}>{zh?"更早消息":"Earlier messages"}</button>}
    {before && <button type="button" disabled={busy} onClick={()=>setBefore("")}>{zh?"最新消息":"Latest messages"}</button>}
    <form className="shared-page-compose" onSubmit={event=>{event.preventDefault();void save();}}>
      {reply && (parent ? <blockquote>{parent.body}</blockquote> : <p role="status">{zh?"原消息不可用，请取消回复。":"Original message unavailable. Cancel the reply."}</p>)}
      <label>{reply ? (zh?"回复内容":"Reply text") : (zh?"原引讨论内容":"Quotation message")}
        <textarea required maxLength={2000} disabled={busy} value={body} onChange={event=>setBody(event.target.value)}/></label>
      {reply && <button type="button" className="button button--quiet" disabled={busy} onClick={()=>setReply("")}>{zh?"取消回复":"Cancel reply"}</button>}
      <button className="button" disabled={busy || !body.trim() || (!!reply && !parent)}>
        {reply ? (zh?"发送回复":"Send reply") : (zh?"发送消息":"Send message")}</button>
    </form>
  </section>;
}
