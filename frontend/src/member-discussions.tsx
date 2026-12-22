import {lazy,Suspense,useCallback,useEffect,useEffectEvent,useRef,useState} from "react";
import { PdfIcon, PencilIcon } from "./icons.tsx";
import { submitMessageOnEnter } from "./ime-key.ts";
import {ApiError, type AcademicCloudApi} from "./api.ts";
import { HoldingPicker, useDefaultLibraryId } from "./holding-picker.tsx";
import { holdingAttachment, type ShareHoldingRequest } from "./share-holding.tsx";
import {hasUnreadMention,markDiscussionRead,useDiscussionUnread} from "./discussion-unread.ts";
import {useMemberRecipients} from "./member-recipient-input.tsx";
import {useLiveSharedRead} from "./use-live-shared-read.ts";
import type {SharedProjectsApi} from "./shared-projects-api.ts";
import type { OpenSourcePageTarget } from "./manuscript-sidebar.tsx";

const DiscussionManuscripts = lazy(() => import("./discussion-manuscripts.tsx").then(module => ({default:module.DiscussionManuscripts})));
const DirectManuscriptsDialog = lazy(() => import("./direct-manuscripts.tsx").then(module => ({default:module.DirectManuscriptsDialog})));

type Props={fullApi?:AcademicCloudApi | undefined;api:SharedProjectsApi["discussions"];account:string;zh:boolean;onOpen?:((target:OpenSourcePageTarget)=>void)|undefined};
type InboxProps=Props & {recipients?:SharedProjectsApi["recipients"] | undefined;initialThread?:string | undefined};

export function MemberDiscussionInbox({api,account,zh,recipients,initialThread,onOpen,fullApi}:InboxProps){
  const [before,setBefore]=useState(""),[selected,setSelected]=useState(initialThread ?? ""),[login,setLogin]=useState(""),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const [composerFocus,setComposerFocus]=useState(0);
  const unread=useDiscussionUnread(account);
  const attempt=useRef<{login:string;id:string}|null>(null);
  const query=login.trim();
  const directory=useMemberRecipients(account,recipients,query || undefined);
  const read=useCallback((signal:AbortSignal)=>api.inbox(account,before,signal),[api,account,before]);
  const {value:inbox,failed,refresh}=useLiveSharedRead(read);
  const lost=useCallback(()=>setSelected(""),[]);
  async function start(peer:string){
    if(busy || !peer)return;
    setBusy(true);setError("");
    const request=attempt.current?.login===peer ? attempt.current : {login:peer,id:crypto.randomUUID()};
    attempt.current=request;
    try{
      const discussion=await api.start(account,peer,request.id);
      setSelected(discussion.id);setBefore("");setLogin("");setComposerFocus(focus=>focus+1);
      attempt.current=null;refresh();
    }
    catch{setError(zh?"无法打开私聊，请核对对方的登录名后重试。":"Could not open the conversation. Check the username and try again.");}
    finally{setBusy(false);}
  }
  const matches=directory?.items ?? [];
  const exact=matches.find(member=>member.login.toLowerCase()===query.toLowerCase());
  const canUseUsername=!recipients || !!directory && !matches.length;
  const searchLabel=zh?"查找成员":"Find people";
  const searching=!!query && !!recipients && !directory;
  return <div className="member-discussions-inbox">
    <aside className="discussion-list" aria-label={zh?"私聊列表":"Direct discussions"}>
    <form role="search" aria-label={searchLabel} className="discussion-people-search" aria-busy={searching || busy} onSubmit={event=>{
      event.preventDefault();
      const chosen=exact ?? (matches.length===1 ? matches[0] : undefined);
      if(chosen) void start(chosen.login);
      else if(canUseUsername) void start(query);
    }}>
      <label>{searchLabel}<input type="search" value={login} maxLength={254} autoComplete="off" disabled={busy}
        placeholder={zh?"输入对方的登录名":"Search by username"} onChange={event=>{setLogin(event.target.value);setError("");}}/></label>
      {searching && <p role="status">{zh?"正在查找成员…":"Searching for people…"}</p>}
      {query && (!recipients || directory) && (matches.length ?
        <ul aria-label={zh?"匹配的成员":"Matching people"}>
          {matches.map(member=><li key={member.login}><button type="button" disabled={busy} onClick={()=>void start(member.login)}>{member.login}</button></li>)}
        </ul> : <>
          <p role="status">{!recipients || directory?.unavailable
            ? (zh?"暂时无法搜索成员。":"People search is unavailable.")
            : (zh?"没有匹配的成员。":"No matching people.")}</p>
          <button type="submit" className="button" disabled={busy}>{zh?`给 ${query} 发消息`:`Message ${query}`}</button>
        </>)}
      {busy && <p role="status">{zh?"正在打开私聊…":"Opening conversation…"}</p>}
    </form>
    {error && <p role="status">{error}</p>}
    {!query && (inbox?<><ul>{inbox.items.map(thread=><li key={thread.id}><button type="button" aria-pressed={selected===thread.id}
      onClick={()=>{setSelected(thread.id);setError("");setComposerFocus(focus=>focus+1);}}>{thread.peer}{unread(thread.activity) && <span className="discussion-unread">{zh?"未读":"Unread"}</span>}</button></li>)}</ul>
      {!inbox.items.length && <p>{zh?"目前没有进行中的会员私聊。":"No active member discussions."}</p>}
      {inbox.before && <button type="button" onClick={()=>setBefore(inbox.before!)}>{zh?"更早的私聊":"Earlier discussions"}</button>}
      {before && <button type="button" onClick={()=>setBefore("")}>{zh?"最近的私聊":"Recent discussions"}</button>}</>
      : failed ? <p role="status">{zh?"无法载入私聊。":"Could not load direct messages."} <button type="button" onClick={refresh}>{zh?"重试":"Retry"}</button></p>
      : <p role="status">{navigator.onLine ? (zh?"正在载入会话…":"Loading discussions…") : (zh?"联网后可查看私聊。":"Reconnect to read direct messages.")}</p>)}
    </aside>
    {selected && <Conversation key={account+":"+selected} api={api} account={account} zh={zh} id={selected} lost={lost}
      ended={()=>{lost();refresh();}} focusComposer={composerFocus} onOpen={onOpen} fullApi={fullApi}/>}
  </div>;
}

type GroupControls={grant:string;reference:SharedProjectsApi["groups"]["reference"]};
type MessageDraft = {
  body: string;
  replyTo?: string;
  attachment?: Pick<ShareHoldingRequest,"title"|"target">;
};
type OutgoingMessage = { id:string; draft:MessageDraft; recipient?:string };
const emptyDraft: MessageDraft = {body:""};

export function Conversation({api,fullApi,account,zh,id,lost,ended,group,onOpen,visible=true,showHeading=true,focusComposer=0}:Props & {showHeading?:boolean;visible?:boolean;id:string;lost:()=>void;ended?:()=>void;group?:GroupControls;focusComposer?:number}){
  const [viewRef,setViewRef]=useState("");
  const [pinned,setPinned]=useState("");
  const [before,setBefore]=useState(""),[acting,setActing]=useState(false),[notice,setNotice]=useState(""),[confirm,setConfirm]=useState(false);
  const [picker,setPicker] = useState<"library" | {recipient:string} | null>(null);
  const [edition,setEdition] = useState<{id:string;trigger:HTMLElement} | null>(null);
  const [drafts,setDrafts]=useState<MessageDraft[]>([emptyDraft]);
  const draft=drafts[0]!;
  const {body:text,replyTo,attachment}=draft;
  function edit(next:MessageDraft) {
    setDrafts(previous=>[next,...previous.slice(1)]);
  }
  const [delivery,setDelivery]=useState<{message:OutgoingMessage;uncertain:boolean} | null>(null);
  const sending=useRef<OutgoingMessage | null>(null);
  const busy=acting || !!delivery;
  const read=useCallback(async(signal:AbortSignal)=>{
    try{return await api.messages(account,id,before,signal,group?.grant);}
    catch(e){if(!signal.aborted && e instanceof ApiError && e.status===404)lost();throw e;}
  },[api,account,id,before,lost,group?.grant]);
  const {value:page,refresh,revalidate}=useLiveSharedRead(read);
  const opening = useRef<AbortController | null>(null);
  useEffect(() => () => opening.current?.abort(), [account,id]);
  async function openHolding(entry: string) {
    if (!onOpen || !api.openHolding) return;
    opening.current?.abort();
    const request = new AbortController();
    opening.current = request;
    try {
      const holding = await api.openHolding(account,id,entry,request.signal);
      if (request.signal.aborted) return;
      onOpen({resourceId:holding.fileId,sourceId:holding.sourceId,artifactVersionId:holding.artifactVersionId,
        ...(holding.physicalPage && {physicalPage:holding.physicalPage})});
    } catch {
      if (request.signal.aborted) return;
      setNotice(zh ? "这份原件已不可用。" : "This original is no longer available.");
      refresh();
    }
  }

  const history = useRef<HTMLOListElement>(null);
  const [nearLatest,setNearLatest] = useState(true);
  const latest = page?.items.at(-1);
  const scrollToLatest = useEffectEvent(() => {
    const list = history.current;
    if (list && visible && !before && (nearLatest || latest?.mine)) list.scrollTop = list.scrollHeight;
  });
  useEffect(() => { scrollToLatest(); }, [latest?.id,latest?.mine,before,visible]);
  const composer=useRef<HTMLTextAreaElement>(null);
  const focused=useRef(0);
  const ready=!!page;
  useEffect(()=>{
    if(ready && focused.current!==focusComposer){composer.current?.focus();focused.current=focusComposer;}
  },[ready,focusComposer]);
  const active=visible && !edition && !before && page?.discussion.id===id;
  const readable=active && nearLatest;
  const [mentionNode,setMentionNode]=useState<HTMLElement|null>(null);
  const mention=group && page?.activity?.mentionId;
  const outside=mention && !page.items.some(item=>item.id===mention && !item.withdrawnAt);
  const pending=mention && hasUnreadMention(account,page.activity);
  const acknowledgeMention=useEffectEvent((node:HTMLElement)=>{
    const activity=page?.activity;
    if (!active || !pending || !activity?.mentionPosition || node!==mentionNode || !node.isConnected) return;
    if (outside) setPinned(mention);
    // Jumping to an earlier message must not clear later unseen replies.
    const list=history.current;
    const atEnd=nearLatest && list && list.scrollHeight-list.scrollTop-list.clientHeight<60;
    markDiscussionRead(account,atEnd ? activity : {...activity,position:activity.mentionPosition},"thread",id,api.read);
  });
  const locateMention=useEffectEvent((node:HTMLElement)=>{
    if (nearLatest) node.scrollIntoView?.({block:"nearest"});
  });
  useEffect(()=>{
    if (!active || !pending || !mentionNode || !mentionNode.isConnected) return;
    locateMention(mentionNode);
    if (typeof IntersectionObserver==="undefined") return;
    const observer=new IntersectionObserver(entries=>{
      if (!entries.some(entry=>entry.isIntersecting && entry.intersectionRatio>0)) return;
      observer.disconnect();
      acknowledgeMention(mentionNode);
    });
    observer.observe(mentionNode);
    return ()=>observer.disconnect();
  },[active,pending,mentionNode,mention]);
  // A later page alone cannot acknowledge an unseen mention. Keep the live
  // reference open after the receipt, but never cache its text across grants.
  useEffect(()=>{
    if (readable && !pending && page?.activity)
      markDiscussionRead(account,page.activity,"thread",id,api.read);
  },[page,account,readable,pending,id,api]);
  useEffect(()=>{
    const message=sending.current;
    if(!message) return;
    const received=page?.items.find(m=>m.mine && m.sendId===message.id);
    if(!received) return;
    sending.current=null;
    setDelivery(null);
    setNotice(received.withdrawnAt?(zh?"该消息已撤回。":"Message withdrawn."):(zh?"已发送。":"Message sent."));
  },[page,zh]);

  function restoreRejected(original:MessageDraft) {
    setDrafts(previous=>{
      const current=previous[0]!;
      if (current.body || current.replyTo || current.attachment) return [...previous,original];
      return [original,...previous.slice(1)];
    });
  }

  async function send(retry?:OutgoingMessage) {
    if (!page || acting) return;
    if (retry) {
      if (!delivery?.uncertain || sending.current!==retry) return;
    } else if (sending.current || (!text.trim() && !attachment)) return;
    const message=retry ?? {draft,id:crypto.randomUUID(),
      ...(attachment && "peer" in page.discussion && {recipient:page.discussion.peer})};
    sending.current=message;
    setDelivery({message,uncertain:false});
    setNotice("");
    if (!retry) {
      setPicker(null);
      edit(emptyDraft);
    }
    composer.current?.focus();
    const original=message.draft;
    try {
      if (original.attachment && message.recipient) {
        await api.shareHolding(account,message.recipient,message.id,original.attachment.target,original.body,id);
      } else {
        await api.send(account,id,original.body,message.id,group?.grant,original.replyTo);
      }
      if (sending.current!==message) return;
      sending.current=null;
      setDelivery(null);
      setNotice(zh?"已发送。":"Message sent.");
      if (before) setBefore(""); else revalidate();
    } catch(e) {
      if (sending.current!==message) return;
      if (!(e instanceof ApiError) || ![400,401,403,404,409].includes(e.status)) {
        setDelivery({message,uncertain:true});
        setNotice(zh?"发送结果尚未确认，重试将使用同一条消息。":"Delivery is unconfirmed. Retry to check this same message.");
        return;
      }
      sending.current=null;
      setDelivery(null);
      if (original.attachment && e.status===404) {
        restoreRejected(original);
        setNotice(zh?"未能发送。请核对双方是否仍可打开这份原件。":"Could not send. Check that both of you can still open the original.");
        revalidate();
      } else if ([401,403,404].includes(e.status)) {
        lost();
      } else if (e.code==="reference_unavailable") {
        restoreRejected({body:original.body});
        setNotice(zh?"引用已失效。请核对自己的文字后重新发送。":"The reference is unavailable. Review your text before sending again.");
        revalidate();
      } else if (e.status===400) {
        restoreRejected(original);
        setNotice(zh?"请修改消息内容后发送。":"Edit the message before sending.");
      } else {
        setNotice(zh?"这次发送已结束，请核对最近的消息。":"This send is closed. Check recent messages.");
        if (before) setBefore(""); else revalidate();
      }
    }
  }
  async function act(entry?:string){
    if(!page || busy)return;
    setActing(true);setNotice("");
    try{
      if(entry){await api.withdraw(account,id,entry,group?.grant);refresh();}
      else if(!group){await api.close(account,id);ended?.();}
    }catch(e){if(e instanceof ApiError && e.status===404)lost();else{setNotice(zh?"请联网后重新核对。":"Reconnect to check the discussion.");refresh();}}
    finally{setActing(false);}
  }
  return <article aria-label={group ? (zh?"当前群聊":"Current group discussion") : (zh?"当前私聊":"Current discussion")}>
    {page?<>{showHeading && <header className="discussion-heading">
        <h4>{"title" in page.discussion?page.discussion.title:(zh?"与 "+page.discussion.peer+" 的私聊":"Discussion with "+page.discussion.peer)}</h4>
        {!group && !confirm && <button type="button" disabled={busy} onClick={() => setConfirm(true)}>{zh?"结束私聊":"End discussion"}</button>}
      </header>}
      {confirm && !group && <div className="discussion-close">
        <p>{zh?"结束后双方都不能再读这段记录。你可以另开新会话。":"Ending closes this history for both members. You can start a new discussion."}</p>
        <button type="button" className="button" disabled={busy} onClick={()=>setConfirm(false)}>{zh?"保留会话":"Keep discussion"}</button>
        <button type="button" className="button" disabled={busy} onClick={()=>void act()}>{zh?"确认结束":"Confirm end"}</button>
      </div>}
      {page.manuscripts?.length && fullApi?.scholarlyV2 ? <div className="discussion-sharing">
        {page.manuscripts.map(item => <button type="button" className="button button--quiet" key={item.id}
          onClick={event => setEdition({id:item.id,trigger:event.currentTarget})}>
          <PencilIcon size={16}/>{item.title}
        </button>)}
      </div> : null}
      {group && outside && (pinned===mention || (readable && pending)) &&
        <GroupReference key={mention} lookup={group.reference} account={account} thread={id} grant={group.grant} entry={mention} zh={zh}
          mentionRef={setMentionNode}
          reply={()=>{edit({...draft,replyTo:mention});composer.current?.focus();}}
          close={()=>setPinned("")}/>}
      {page.before && <button type="button" className="discussion-page" onClick={()=>setBefore(page.before!)}>{zh?"更早消息":"Earlier messages"}</button>}
      {before && <button type="button" className="discussion-page" onClick={()=>{setNearLatest(true);setBefore("");}}>{zh?"最新消息":"Latest messages"}</button>}
      <ol className="member-discussion-messages" ref={history} onScroll={event => {
        const list = event.currentTarget;
        setNearLatest(list.scrollHeight - list.scrollTop - list.clientHeight < 60);
      }}>{page.items.map(m=><li key={m.id} className={m.mine ? "is-mine" : undefined}>
        <strong>{m.author}</strong> · <time dateTime={m.sentAt}>{new Date(m.sentAt).toLocaleString(zh?"zh-CN":"en-US")}</time>
        {m.withdrawnAt ? <p>{zh?"该消息已撤回。":"Message withdrawn."}</p> : m.body && <p ref={mention===m.id ? setMentionNode : undefined}>{m.body}</p>}
        {m.holding?.state === "available" && onOpen && <button type="button" className="discussion-document"
          onClick={() => void openHolding(m.id)}>
          <PdfIcon size={20}/>{m.holding.title}{m.holding.physicalPage && (zh ? " · 第 "+m.holding.physicalPage+" 页" : " · p. "+m.holding.physicalPage)}
        </button>}
        {m.holding?.state === "unavailable" && <p>{zh ? "原件已不可用。" : "Original unavailable."}</p>}
        {group && !m.withdrawnAt && <>{m.replyTo && <button type="button" onClick={()=>setViewRef(m.replyTo!)}>{zh?"查看引用消息":"View referenced message"}</button>}
          <button type="button" onClick={()=>{edit({...draft,replyTo:m.id});composer.current?.focus();}}>{zh?"回复此条":"Reply to message"}</button></>}
        {m.mine && !m.withdrawnAt && <button type="button" className="discussion-withdraw" disabled={busy} onClick={()=>void act(m.id)}>{zh?"撤回消息":"Withdraw message"}</button>}
      </li>)}</ol></>:<p role="status">{zh?"当前无法核对会话。":"Cannot currently verify this discussion."}</p>}
    {page && group && viewRef && <GroupReference key={viewRef} lookup={group.reference} account={account} thread={id} grant={group.grant} entry={viewRef} zh={zh} close={()=>setViewRef("")}/>}
    {page && replyTo && <p>{zh?"正在回复一条群消息。":"Replying to a group message."} <button type="button" className="discussion-page" onClick={()=>edit({body:text})}>{zh?"取消引用":"Clear reference"}</button></p>}
    {fullApi && !group && page && <div className="discussion-sharing">
      {attachment ? <div>{attachment.title} <button type="button"
        onClick={() => edit({body:text})}>{zh ? "移除附件" : "Remove attachment"}</button></div> :
        <button type="button" className="button button--quiet"
          aria-expanded={picker === "library"} onClick={() => setPicker(picker === "library" ? null : "library")}>
          <PdfIcon size={16}/>{zh ? "附上文献" : "Attach literature"}
        </button>}
      {fullApi.scholarlyV2 && fullApi.manuscripts && <button type="button"
        className="button button--quiet" aria-expanded={!!picker && picker !== "library"}
        onClick={() => {
          if ("peer" in page.discussion) setPicker(picker && picker !== "library" ? null : {recipient:page.discussion.peer});
        }}>
        <PencilIcon size={16}/>{zh ? "共享文稿" : "Share manuscript"}
      </button>}
      {picker === "library" && <LibraryAttachmentPicker api={fullApi} zh={zh} select={item => {
        setDrafts(([current,...others])=>[{...current!,attachment:item},...others]);
        setPicker(null);
        setNotice("");
        composer.current?.focus();
      }}/>}
    </div>}
    {fullApi && picker && picker !== "library" && <Suspense fallback={null}>
      <DiscussionManuscripts api={fullApi} account={account} recipient={picker.recipient} zh={zh}
        returnFocus={composer.current} close={message => {
          setPicker(null);
          if (message) setNotice(message);
          revalidate();
        }}/>
    </Suspense>}
    {fullApi && edition && <Suspense fallback={null}><DirectManuscriptsDialog api={fullApi} account={account} zh={zh}
      editionId={edition.id} returnFocus={edition.trigger} close={() => {setEdition(null); revalidate();}}/></Suspense>}
    {page && delivery && <div className="discussion-delivery">
      <p dir="auto">{[delivery.message.draft.attachment?.title,delivery.message.draft.body].filter(Boolean).join(" · ")}</p>
      {delivery.uncertain ? <button type="button" className="button" onClick={()=>void send(delivery.message)}>{zh?"核对并重试":"Retry this message"}</button>
        : <span role="status">{zh?"发送中…":"Sending…"}</span>}
    </div>}
    {page && drafts.slice(1).map((item,index)=><div className="discussion-delivery" key={index}>
      <p dir="auto">{[item.attachment?.title,item.body].filter(Boolean).join(" · ")}</p>
      <button type="button" className="button" onClick={()=>{
        const others=drafts.slice(1).filter(other=>other!==item);
        if (text || attachment || replyTo) others.push(draft);
        setPicker(null);
        setDrafts([item,...others]);
        composer.current?.focus();
      }}>{zh?"继续编辑":"Resume editing"}</button>
    </div>)}
    <form className="shared-page-compose" onSubmit={e=>{e.preventDefault();void send();}}>
      <textarea aria-label={zh ? "消息正文" : "Message text"} ref={composer} required={!attachment}
        placeholder={zh ? "输入消息，Ctrl+Enter 发送" : "Write a message · Ctrl+Enter to send"}
        onKeyDown={submitMessageOnEnter} maxLength={2000} value={text} disabled={!page}
        onChange={e=>edit({...draft,body:e.target.value})}/>
      <button className="button button--primary" disabled={!page || busy || (!text.trim() && !attachment)}>{zh?"发送消息":"Send message"}</button>
    </form>
    {notice && <p role="status">{notice}</p>}
  </article>;
}
function GroupReference({account,thread,grant,entry,lookup,zh,close,mentionRef,reply}:{mentionRef?:(node:HTMLElement|null)=>void;reply?:()=>void;account:string;thread:string;grant:string;entry:string;lookup:GroupControls["reference"];zh:boolean;close:()=>void}){
  const read=useCallback((signal:AbortSignal)=>lookup(account,thread,entry,grant,signal),[account,thread,entry,grant,lookup]);
  const {value,failed}=useLiveSharedRead(read);
  const available=value?.id===entry;
  const label=mentionRef ? (zh?"提及你的消息":"Message mentioning you") : (zh?"引用消息":"Referenced message");
  return <aside className="discussion-reference" aria-label={label}>
    {mentionRef && <strong>{label} · </strong>}
    {available?<><strong>{value.author}</strong><blockquote ref={mentionRef}>{value.body}</blockquote>
      {reply && <button type="button" onClick={reply}>{zh?"回复此条":"Reply to mention"}</button>}</>:
      failed?<p>{zh?"当前无法读取这条引用。":"This reference is unavailable."}</p>:<p>{zh?"正在读取…":"Loading…"}</p>}
    {(!mentionRef || available) && <button type="button" onClick={close}>{zh?"关闭引用":"Close reference"}</button>}
  </aside>;
}

function LibraryAttachmentPicker({api,zh,select}: {
  api: AcademicCloudApi; zh: boolean; select: (attachment: Pick<ShareHoldingRequest,"title"|"target">) => void;
}) {
  const libraryId = useDefaultLibraryId(api);
  const [failed,setFailed] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(),[]);
  if (libraryId === undefined) return <p role="status">{zh ? "正在加载文献…" : "Loading documents…"}</p>;
  if (!libraryId) return <p role="alert">{zh ? "资料库暂时无法使用。" : "The Library is unavailable."}</p>;
  return <>
    <HoldingPicker api={api} libraryId={libraryId} zh={zh} onPick={async choice => {
      const request = pending.current = new AbortController();
      setFailed(false);
      try {
        const item = await holdingAttachment(api,libraryId,choice,zh ? "zh-CN" : "en",request.signal);
        if (!request.signal.aborted) select(item);
      } catch { if (!request.signal.aborted) setFailed(true); }
    }}/>
    {failed && <p role="alert">{zh ? "原件已变更或无法读取，请重新选择文献。" : "The original has changed or is unavailable. Choose a document again."}</p>}
  </>;
}
