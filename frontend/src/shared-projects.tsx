import type { ObjectDiscussionTarget } from "../../backend/src/contracts/shared-projects.ts";
import { useLiveSharedRead } from "./use-live-shared-read.ts";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { WritingSourceOpen } from "./writing-source-navigation.ts";
import { ProjectDiscussionGroup, ProjectMembers, type RevokeAccess } from "./project-discussion-group.tsx";
import { MemberRecipientInput } from "./member-recipient-input.tsx";
import { SharedProjectTasks } from "./shared-project-tasks.tsx";
import { SharedProjectQuotations } from "./shared-project-quotations.tsx";
import { useDiscussionUnread } from "./discussion-unread.ts";
import { PersonalPassageDrafts } from "./personal-passage-drafts.tsx";
import { SharedManuscriptPassage, type PassageSource } from "./shared-manuscript-passage.tsx";
import { SharedWritingWorkspace, SharedManuscriptCollabPanel } from "./direct-manuscripts.tsx";
import type { ProjectManuscriptDraft } from "./shared-manuscript-collab.tsx";
import { SharedPageAnnotations } from "./shared-page-annotations.tsx";
import { ApiError, type AcademicCloudApi } from "./api.ts";
import { describeError } from "./i18n.ts";
import { desktopHost } from "./desktop-host.ts";
import type { EvidenceCardView, ProjectSourceView } from "./manuscript-api.ts";
import type { OpenSourcePageTarget } from "./manuscript-sidebar.tsx";
import type { SharedProjectsApi, SharedProjectDraft, SharedProjectView } from "./shared-projects-api.ts";

type Base = { api:SharedProjectsApi; account:string; zh:boolean; fullApi?:AcademicCloudApi|undefined };
type Open = { onOpen?:((target:OpenSourcePageTarget)=>void)|undefined };
type Project = { id:string; title:string; sources:readonly ProjectSourceView[]; cards:readonly EvidenceCardView[]; passage?:PassageSource };

type InboxProps = Base & Open & {
  cards?:readonly EvidenceCardView[]|undefined; participating?:boolean;
  initialObject?:ObjectDiscussionTarget|undefined; initialProject?:string|undefined; initialEditionId?:string|undefined;
};
export function SharedProjectInbox(props: InboxProps) {
  return <AccountInbox key={props.account} {...props}/>;
}
// Retain only the mounted editor's project ID. The directory, membership
// and materials are discarded normally. Reconnection remounts the editor
// from fresh project data and restores only a matching grant's edits.
function useProjectEditor() {
  const recovery = useRef<ProjectManuscriptDraft | null>(null);
  const [retained,retainProject]=useState("");
  useEffect(()=>{
    const clear=()=>retainProject("");
    window.addEventListener("online",clear);
    return ()=>window.removeEventListener("online",clear);
  },[]);
  return {retained,retainProject,recovery};
}
function AccountInbox({api,account,zh,onOpen,cards,fullApi,participating=false,initialProject,initialObject,initialEditionId}: InboxProps) {
  const {retained,retainProject,recovery}=useProjectEditor();
  const [after,setAfter]=useState(""), [selected,setSelected]=useState(initialProject ?? "");
  const unread=useDiscussionUnread(account);
  const read=useCallback(async(signal:AbortSignal)=>{
    const page=await api.inbox(account,after || undefined,signal,participating ? "participating" : undefined);
    signal.throwIfAborted();
    let share:SharedProjectView|null=null;
    if (selected) {
      try { share=(await api.read(account,selected,signal)).share; }
      catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) throw error;
      }
    }
    if (share && share.visibleManuscriptIds===undefined && fullApi?.scholarlyV2) {
      signal.throwIfAborted();
      const editions=await fullApi.scholarlyV2.listSharedManuscripts(share.id,account);
      share={...share,visibleManuscriptIds:editions.map(edition=>edition.id)};
    }
    return {...page,share};
  },[api,fullApi?.scholarlyV2,account,after,selected,participating]);
  const {value:data,failed,refresh}=useLiveSharedRead(read);
  useEffect(() => {
    const saved = recovery.current;
    if (saved && (saved.sharedId !== selected || (data && !data.share?.visibleManuscriptIds?.includes(saved.editionId)))) {
      recovery.current = null;
    }
  }, [data,selected]);
  const openRequest=useRef<AbortController|null>(null);
  useEffect(()=>()=>openRequest.current?.abort(),[account,selected]);
  async function openMaterial() {
    if (!data?.share || !onOpen) return;
    const prior=data.share;
    openRequest.current?.abort();
    const stop=openRequest.current=new AbortController();
    try {
      const fresh=(await api.read(account,prior.id,stop.signal)).share, m=fresh.material;
      if (stop.signal.aborted || !navigator.onLine || document.hidden) return;
      if (!m || m.sourceId!==prior.material?.sourceId) {refresh();return;}
      onOpen({resourceId:m.fileId,sourceId:m.sourceId,physicalPage:1});
    } catch {if (!stop.signal.aborted) refresh();}
  }
  const sharedId=data?.share?.id || (retained===selected ? retained : "");
  const title=participating ? (zh?"共同研究课题":"Collaborative projects") : (zh?"收到的共享课题":"Projects shared with me");
  return <section className={participating ? "shared-project-inbox project-discussions-inbox" : "shared-project-inbox"} aria-label={title}>
    {!retained && <div className={participating ? "discussion-list" : undefined}><h3>{title}</h3>
    <button type="button" className="button button--quiet" onClick={refresh}>{zh?"刷新共享列表":"Refresh shared projects"}</button>
    {failed ? <p role="status">{zh?"无法核对共享权限，请联网后刷新。":"Connect and refresh to check access."}</p>
      : !data ? <p role="status">{zh?"正在核对权限…":"Checking access…"}</p>
      : <>
        {!data.items.length && <p>{zh?"目前没有可读的共享课题。":"No shared projects are available."}</p>}
        <ul>{data.items.map(item=><li key={item.id}><button type="button" className="button button--quiet"
          aria-pressed={selected===item.id} onClick={()=>setSelected(item.id)}>{item.title}{item.discussionInvited
            ? <span className="discussion-unread">{zh?"讨论邀请":"Discussion invitation"}</span>
            : participating && (unread(item.activity) || item.objectDiscussions?.some(entry=>unread(entry.activity)) || item.manuscriptReviews?.some(review=>unread(review.activity))) &&
              <span className="discussion-unread">{zh?"未读":"Unread"}</span>}</button>{participating ? <small className="discussion-project-owner">{item.ownerLogin}</small> : <> · {item.ownerLogin}</>}</li>)}</ul>
        {data.after && <button onClick={()=>{setSelected("");setAfter(data.after!);}}>{zh?"下一页":"Next page"}</button>}
        {after && <button onClick={()=>{setSelected("");setAfter("");}}>{zh?"回到首页":"First page"}</button>}
      </>}
    </div>}
        {data && selected === initialProject && initialEditionId && !data.share?.visibleManuscriptIds?.includes(initialEditionId) &&
          <p role="status">{zh?"此协作稿已不可用。":"This shared manuscript is no longer available."}</p>}
        {sharedId && <article aria-label={zh?"共享说明":"Shared brief"}>
          <h4>{data?.share?.title}</h4>{data?.share?.description && <p>{data.share.description}</p>}
          {data?.share?.material ? onOpen ? <button type="button" className="button" onClick={()=>void openMaterial()}>
            {zh?"打开馆藏资料":"Open library material"} · {data.share.material.title}</button> : <p>{data.share.material.title}</p>
            : null}
          <ProjectCollaboration key={sharedId} sharedId={sharedId} retainProject={retainProject} recovery={recovery} api={api} account={account} share={data?.share} zh={zh} fullApi={fullApi} cards={cards} onOpen={onOpen} openDiscussion={participating}
            initialObject={sharedId===initialProject ? initialObject : undefined}
            initialEditionId={sharedId===initialProject ? initialEditionId : undefined}
            invited={!!data?.items.some(item=>item.id===data.share?.id && item.discussionInvited)}/></article>}
  </section>;
}

function ProjectCollaboration({share,sharedId,retainProject,api,account,zh,fullApi,cards,passage,onOpen,openDiscussion=false,invited=false,revoke,selection,ownerPane,recovery,initialObject,initialEditionId}:Base & Open & {
  initialObject?:ObjectDiscussionTarget|undefined; initialEditionId?:string|undefined;
  recovery: React.RefObject<ProjectManuscriptDraft | null>;
  share:SharedProjectView|null|undefined; sharedId:string; retainProject:(id:string)=>void; cards?:readonly EvidenceCardView[]|undefined; passage?:PassageSource|undefined; openDiscussion?:boolean;
  invited?:boolean; revoke?:RevokeAccess; selection?:{id:string;choose:(id:string)=>void}; ownerPane?:"members"|"collaboration"|null|undefined;
}) {
  const object=initialObject && share && initialObject.sourceId===share.material?.sourceId && initialObject.revision===share.revision &&
    (share.members ? share.members.some(member=>member.id===initialObject.readerId) : initialObject.readerId===account) ? initialObject : undefined;
  const [localChoice,setLocalChoice]=useState(object?.readerId ?? "");
  const choice=selection?.id ?? localChoice;
  const setChoice=selection?.choose ?? setLocalChoice;
  const [materials,setMaterials]=useState<"unopened"|"open"|"closed">(
    () => {
      const saved=recovery.current;
      const resume=saved?.reopen && saved.sharedId===sharedId && share?.visibleManuscriptIds?.includes(saved.editionId);
      return object || resume || initialEditionId && share?.visibleManuscriptIds?.includes(initialEditionId) ? "open" : "unopened";
    });
  const [ownerMaterialsOpened,setOwnerMaterialsOpened]=useState(ownerPane==="collaboration");
  useEffect(()=>{if(ownerPane==="collaboration")setOwnerMaterialsOpened(true);},[ownerPane]);
  const members=share?.members;
  const peer=!share ? undefined : members === undefined ? {id:account,login:share.ownerLogin}
    : members.length===1 ? members[0] : members.find(member=>member.id===choice);
  const common=share && {api,account,share,zh,onOpen};
  const discussion={initial:object?.readerId===peer?.id ? object : undefined,
    visible:openDiscussion ? materials==="open" : ownerPane===undefined || ownerPane==="collaboration"};
  const [dirty,setDirty]=useState(false), [sealed,setSealed]=useState(false);
  const reading=useContext(WritingSourceOpen);
  const hasManuscripts=fullApi?.scholarlyV2 && (share?.visibleManuscriptIds?.length!==0 || !!passage?.list.length);
  return <>
    {share && initialObject && !object && <p role="status">{zh?"资料或成员已变更，请刷新通知。":"Material or membership changed. Refresh notifications."}</p>}
    {common && share && (api.groups ? <ProjectDiscussionGroup {...common} initiallyOpen={!initialObject && !initialEditionId && (openDiscussion || invited || ownerPane!==undefined)} revoke={revoke} onInvited={setChoice} ownerPane={ownerPane}/>
      : revoke && <ProjectMembers share={share} zh={zh} revoke={revoke}/>)}
    {share && openDiscussion && (hasManuscripts || share.material) && <button type="button" className="button button--quiet" aria-expanded={materials==="open"}
      onClick={()=>setMaterials(materials==="open" ? "closed" : "open")}>{zh?"共享资料":"Shared materials"}</button>}
    {(ownerPane===undefined ? !openDiscussion || materials!=="unopened" : ownerMaterialsOpened || ownerPane==="collaboration") &&
      <div hidden={openDiscussion ? materials!=="open" : ownerPane!==undefined && ownerPane!=="collaboration"}>
    {hasManuscripts && <SharedManuscriptCollabPanel visible={discussion.visible && !reading} recovery={recovery} retainProject={retainProject} api={fullApi} accountId={account} sharedId={sharedId} zh={zh}
      {...(share?.id===sharedId && {sharedProjectTitle:share.title})}
      {...(share?.id===sharedId && share.material && onOpen && {material:share.material,onOpen})}
      onDirtyChange={setDirty} onProtectionChange={setSealed}
      renderWorkspace={(content,leave)=><SharedWritingWorkspace zh={zh} title={zh?"课题协作稿":"Project manuscript"}
        dirty={dirty} sealed={sealed} back={leave}>{content}</SharedWritingWorkspace>}
      {...(initialEditionId && share?.visibleManuscriptIds?.includes(initialEditionId) && {initialEditionId})}
      {...(share && (members === undefined || openDiscussion ? {visibleManuscriptIds:share.visibleManuscriptIds ?? []} : {privateManuscripts:passage?.list ?? []}))}/>}
    {share?.material && !!members && members.length>1 && <label>{zh?"与哪位会员协作":"Collaborate with"}
      <select value={peer?.id ?? ""} onChange={event=>setChoice(event.target.value)}>
        <option value="">{zh?"选择会员":"Choose a member"}</option>
        {members.map(member=><option key={member.id} value={member.id}>{member.login}</option>)}
      </select></label>}
    {common && share?.material && peer && <div key={peer.id}>
      <SharedProjectTasks {...common} collaborator={peer}/>
      <SharedProjectQuotations {...common} {...discussion} collaborator={peer} cards={cards}
        projects={cards === undefined ? fullApi?.manuscripts : undefined}/>
      <SharedManuscriptPassage {...common} collaborator={peer} source={passage}/>
      <SharedPageAnnotations {...common} {...discussion} collaborator={peer}/>
    </div>}</div>}
  </>;
}

type ShareEdit = { base: string; value: string };

function editField(edit: ShareEdit | null, published: string, value: string) {
  return value === published ? null : {base: edit?.base ?? published, value};
}

function Publisher({api,account,zh,project,onOpen,fullApi,online}:Base & Open & {project:Project;online:boolean}) {
  const {retained,retainProject,recovery}=useProjectEditor();
  const [current,setCurrent]=useState<SharedProjectView|null|undefined>();
  const [editedTitle,setTitle]=useState<ShareEdit|null>(null), [editedDescription,setDescription]=useState<ShareEdit|null>(null), [recipient,setRecipient]=useState("");
  const [attachment,setAttachment]=useState<ShareEdit|null>(null), [notice,setNotice]=useState<{message:string;reload?:boolean}|null>(null), [busy,setBusy]=useState(false),[revision,setRevision]=useState(0);
  const pendingInvite=useRef<{draft:string;id:string}|null>(null);
  const accessCheck=useRef<AbortSignal | null>(null);
  const [collaborator,setCollaborator]=useState("");
  const [inviteToGroup,setInviteToGroup]=useState(true);
  const [ownerPane,setOwnerPane]=useState<"members"|"collaboration"|null>(null);
  const [ownerOpened,setOwnerOpened]=useState(false);
  function openPane(pane:"members"|"collaboration") {
    setOwnerOpened(true);
    setOwnerPane(current=>current===pane?null:pane);
  }
  const publishedTitle = current?.title ?? project.title;
  const publishedDescription = current?.description ?? "";
  const publishedSource = current?.selectedProjectSourceId ? "source:" + current.selectedProjectSourceId : "none";
  const title = editedTitle?.value ?? publishedTitle;
  const description = editedDescription?.value ?? publishedDescription;
  const selected = attachment?.value ?? "keep";
  const sources=project.sources.filter(s=>s.kind==="library_holding" && s.sourceStatus==="current" && s.libraryId && s.fileId && s.sourceId);
  const versions=new Map<string,number>();
  for (const s of sources) versions.set(s.sourceId!,1+(versions.get(s.sourceId!) ?? 0));
  useEffect(()=>{
    setCurrent(undefined);setNotice(null);setBusy(false);
    if (!online) return;
    const stop=new AbortController();
    accessCheck.current=stop.signal;
    void api.owned(account,project.id,stop.signal).then(r=>{
      if (stop.signal.aborted) return;
      if (!r.share?.members?.length || r.share.id !== recovery.current?.sharedId) recovery.current = null;
      setCurrent(r.share);
      const sharedSource = r.share?.selectedProjectSourceId ? "source:" + r.share.selectedProjectSourceId : "none";
      setAttachment(edit => edit?.value === sharedSource ? null : edit);
      setTitle(edit => edit?.value.trim() === (r.share?.title ?? project.title) ? null : edit);
      setDescription(edit => edit?.value.trim() === (r.share?.description ?? "") ? null : edit);
    },error=>{
      if(stop.signal.aborted) return;
      if (desktopHost()?.localCore && error instanceof ApiError && error.status === 404) setCurrent(null);
      else setNotice({message:zh?"无法读取共享设置，请联网后重试。":"Could not load sharing settings. Connect and retry.",reload:true});
    });
    return ()=>stop.abort();
  },[api,account,project.id,revision,zh,online]);
  function failed(e:unknown) {
    if (e instanceof ApiError && e.code === "revision_conflict") {
      setRevision(n => n + 1);
      return;
    }
    if (e instanceof ApiError && e.code === "member_limit") {
      pendingInvite.current = null;
      setNotice({message:describeError(e, zh ? "zh-CN" : "en")});
      return;
    }
    const stale=e instanceof ApiError && e.status===409;
    if(pendingInvite.current && (!(e instanceof ApiError) || e.status===0 || e.status>=500)) {
      setNotice({reload:true,message:zh?"尚未确认邀请结果。可原样重试或重新读取成员列表。":"Invitation unconfirmed. Retry the same invitation or reload the member list."});
      return;
    }
    setNotice({reload:stale,message:stale ? (zh?"共享设置已改变，请重新读取再编辑。":"Sharing has changed. Reload before editing.")
      : (zh?"未能保存共享设置，请核对接收会员和所选内容后重试。":"Could not save sharing. Check the recipient and content, then try again.")});
  }
  const source = sources.find(s=>"source:"+s.id === selected);
  const attachmentTitle = selected === "keep" ? current?.material?.title : source?.displayTitle;
  const changingVersion = !!current?.material && selected !== "keep";
  const members = current?.members?.length ?? 0;
  const updating = !!current && members > 0 && (title.trim() !== current.title || description.trim() !== current.description || selected !== "keep");
  const existingMember=current?.members?.find(member=>member.login.toLowerCase()===recipient.trim().toLowerCase());
  const alreadyShared=!!existingMember;
  const activePane=ownerPane ?? (existingMember ? "members" : null);
  const adding=!!recipient.trim() && !alreadyShared && !/\s/u.test(recipient.trim());
  const invite = adding && Boolean(api.groups) && inviteToGroup;
  const missingSource = selected.startsWith("source:") && (!source?.libraryId || !source.fileId || !source.sourceId);
  const conflicts = [
    {label:zh?"共享题名":"Shared title", edit:editedTitle, published:publishedTitle, set:setTitle},
    {label:zh?"附言":"Shared description", edit:editedDescription, published:publishedDescription, set:setDescription},
    {label:zh?"文献":"Attachment", edit:attachment, published:publishedSource, set:setAttachment,
      remote:current?.material?.title ?? (zh?"未附文献":"No attachment"), local:source?.displayTitle ?? (zh?"未附文献":"No attachment")},
  ].filter(({edit,published}) => edit && edit.base !== published && edit.value.trim() !== published);
  const canPublish = !busy && current !== undefined && !conflicts.length && !!title.trim() && !missingSource && (adding || (updating && !recipient.trim()));
  async function publish() {
    const access=accessCheck.current;
    if (!canPublish || !access || access.aborted) return;
    setBusy(true);setNotice(null);
    const draft:SharedProjectDraft={title:title.trim(),description:description.trim(),revision:current?.revision ?? 0,
      ...(selected === "none" ? {material:null} : source?.libraryId && source.fileId && source.sourceId
        ? {material:{projectSourceId:source.id,libraryId:source.libraryId,fileId:source.fileId,sourceId:source.sourceId}} : {}),
      ...(adding && {recipient:recipient.trim()})};
    try {
      if(!invite)pendingInvite.current=null;
      const key=JSON.stringify(draft);
      if(invite && pendingInvite.current?.draft!==key)pendingInvite.current={draft:key,id:crypto.randomUUID()};
      const result=await api.publish(account,project.id,invite ? {...draft,discussionRequestId:pendingInvite.current!.id} : draft);
      if (access.aborted) return;
      const added=adding ? result.share.members?.find(member=>!current?.members?.some(previous=>member.id===previous.id)) : undefined;
      if (added) setCollaborator(added.id);
      pendingInvite.current=null;
      setCurrent(result.share);setTitle(null);setDescription(null);setAttachment(null);setRecipient("");
      setNotice({message:!invite ? (adding ? (zh?"已共享课题。":"Project shared.") : (zh?"已更新共享内容。":"Shared content updated.")) : result.discussion?.state==="joined" && result.discussion.members.some(m=>m.id===added?.id)
        ? (zh?`已共享课题并邀请 ${recipient.trim()} 加入讨论。`:`Project shared. ${recipient.trim()} was invited to discuss.`)
        : (zh?"已共享课题，讨论邀请尚未确认。请在成员列表中核对。":"Project shared. Check the member list to confirm the invitation.")});
    } catch(e){if (!access.aborted) failed(e);} finally {if (!access.aborted) setBusy(false);}
  }
  async function revoke(member:string) {
    const access=accessCheck.current;
    if(!current || busy || !access || access.aborted)return;
    setBusy(true);setNotice(null);
    try {
      const {share}=await api.revoke(account,current.id,member,current.revision);
      if (access.aborted) return;
      pendingInvite.current=null;
      if (existingMember?.id === member) setRecipient("");
      setCurrent(share);
      if (!share.members?.length) setOwnerPane(null);
      setNotice({message:zh?"已撤销该会员访问权。":"Member access revoked."});
    }
    catch(e){if (!access.aborted) failed(e);} finally{if (!access.aborted) setBusy(false);}
  }
  if (!online && !retained) return null;
  const sharedId=online ? current?.id : retained;
  return <section aria-label={zh?"分享当前课题":"Share current project"}>
    {online && notice && <p role="status">{notice.message}</p>}
    {online && current===undefined && !notice && <p role="status">{zh?"正在读取共享设置…":"Loading sharing settings…"}</p>}
    {(current!==undefined || retained) && <div className="project-sharing-layout">
      {online && <form className="ms-inline-form ms-sharing-form" onSubmit={event=>{event.preventDefault();if (!updating) void publish();}}>
        <div className="project-invite-line">
          <label>{zh?"邀请成员":"Recipient"}<MemberRecipientInput account={account} lookup={api.recipients} value={recipient}
            onChange={value=>{setRecipient(value);if(ownerPane==="collaboration")setOwnerPane(null);}}
            autoFocus required={!updating} zh={zh} disabled={busy}/></label>
          {!updating && !alreadyShared && <button type="submit" className="button button--primary" disabled={!canPublish}>
            {api.groups && inviteToGroup ? (zh?"邀请协作":"Invite collaborator") : (zh?"共享课题":"Share access")}
          </button>}
        </div>
        {alreadyShared && <p role="status">{zh?"这位成员已在课题中。":"This person already has access."}</p>}
        {api.groups && !alreadyShared && <label className="project-discussion-option"><input type="checkbox" checked={inviteToGroup} disabled={busy}
          onChange={event=>setInviteToGroup(event.target.checked)}/>{zh?"同时邀请加入讨论":"Include a discussion invitation"}</label>}
        <p className="ms-muted-note" aria-live="polite">
          {zh?"对方可见：":"Visible to recipients: "}<bdi>{title.trim()}</bdi>
          {attachmentTitle && <> · {attachmentTitle}</>}
          {!!current?.visibleManuscriptIds?.length && (zh?" · 可编辑已共享的协作文稿":" · Members can edit collaborative manuscripts.")}
        </p>
        {missingSource && <p role="alert">{zh?"所选文献已不可用，请重新选择。":"The selected document is unavailable. Choose again."}</p>}
        {conflicts.map(({label,edit,published,set,remote,local}) => edit && <fieldset key={label} disabled={busy}>
          <legend>{label} · {zh?"另一台设备也修改了此项":"Also changed on another device"}</legend>
          <p>{zh?"已共享内容":"Shared version"} · <bdi>{(remote ?? published) || (zh?"空白":"Empty")}</bdi></p>
          <p>{zh?"我的修改":"My edit"} · <bdi>{(local ?? edit.value) || (zh?"空白":"Empty")}</bdi></p>
          <button type="button" className="button" onClick={()=>set(null)}>{zh?"采用共享版本":"Use shared version"}</button>
          <button type="button" className="button" onClick={()=>set({...edit,base:published})}>{zh?"保留我的修改":"Keep my edit"}</button>
        </fieldset>)}
        <details className="project-share-options">
          <summary>{zh?"编辑共享内容":"Shared content and options"}</summary>
          <label>{zh?"共享题名":"Shared title"}<input disabled={busy} maxLength={240} value={title} onChange={e=>setTitle(editField(editedTitle,publishedTitle,e.target.value))}/></label>
          <label>{zh?"附言":"Shared description (optional)"}<textarea disabled={busy} maxLength={4000} value={description} onChange={e=>setDescription(editField(editedDescription,publishedDescription,e.target.value))}/></label>
          {(sources.length>0 || current?.material || missingSource) && <label>{zh?"随课题共享的文献":"Library version (optional)"}<select disabled={busy} value={selected} onChange={e=>setAttachment(e.target.value === "keep" ? null : editField(attachment,publishedSource,e.target.value))}>
            <option value="keep">{current?.material?.title ?? (zh?"暂不附文献":"No attachment")}</option>
            {current?.selectedProjectSourceId && <option value="none">{zh?"移除文献":"Remove attachment"}</option>}
            {sources.filter(s=>s.id!==current?.selectedProjectSourceId).map(s=><option key={s.id} value={"source:"+s.id}>{s.displayTitle}
              {(versions.get(s.sourceId!) ?? 0)>1 ? " · "+(s.note || new Date(s.createdAt).toLocaleString()) : ""}</option>)}
          </select></label>}
        </details>
        {changingVersion && <p>{zh?"更换或移除文献会关闭旧版共享批注、段落、任务和引文。协作稿会保留出处，但无法再打开旧版原页。":"Changing the attachment closes shared annotations, passages, tasks and quotations for the previous document. Shared manuscripts keep the citations but can no longer open pages from that version."}</p>}
        {updating && <div className="ms-row-form">
          <span>{zh?`更改将同步给现有 ${members} 位成员。`:`Changes will apply to all current members (${members}).`}</span>
          <button type="button" className="button button--primary" disabled={!canPublish} onClick={()=>void publish()}>
            {recipient.trim() ? invite ? (zh?"更新并邀请协作":"Update and invite collaborator") : (zh?"更新并共享":"Update and share access")
              : changingVersion ? (zh?"确认更改文献":"Confirm attachment change") : (zh?"保存共享内容":"Save shared content")}
          </button>
          <button type="button" className="button button--quiet" disabled={busy} onClick={()=>{setTitle(null);setDescription(null);setAttachment(null);}}>{zh?"放弃更改":"Discard changes"}</button>
        </div>}
      </form>}
      {sharedId && (members>0 || retained) && <div className="project-share-tools">
        {online && <div className="ms-row-form">
          {existingMember ? <button type="button" className="button button--quiet" disabled={busy}
            onClick={()=>{setRecipient("");setOwnerOpened(true);setOwnerPane("members");}}>{zh?"全部成员":"All members"} · {members}</button> :
            <button type="button" className="button button--quiet" aria-expanded={ownerPane==="members"}
              onClick={()=>openPane("members")}>{zh?"管理成员":"Manage members"} · {members}</button>}
          <button type="button" className="button button--quiet" aria-expanded={activePane==="collaboration"}
            onClick={()=>{
              if(existingMember && activePane!=="collaboration") setCollaborator(existingMember.id);
              openPane("collaboration");
            }}>{zh?"共同研究":"Work together"}</button>
        </div>}
        {(ownerOpened || existingMember) && <div hidden={!activePane}><ProjectCollaboration key={sharedId} sharedId={sharedId} retainProject={retainProject} recovery={recovery} api={api} account={account} share={online ? current : null}
          zh={zh} fullApi={fullApi} cards={project.cards} passage={project.passage} onOpen={onOpen}
          {...(activePane==="members" && {revoke:{busy,run:revoke,memberId:existingMember?.id}})}
          ownerPane={activePane} selection={{id:collaborator,choose:setCollaborator}}/></div>}
      </div>}
    </div>}
    {online && notice?.reload && <button className="button button--quiet" type="button" disabled={busy} onClick={()=>setRevision(n=>n+1)}>{zh?"重新读取共享设置":"Reload sharing settings"}</button>}
  </section>;
}

export type SharingView = "share" | "inbox" | null;
/** Whether this project holds a quotation that can be offered to a project shared by someone else. */
export const canContribute = (cards: Project["cards"]) => cards.some(card=>!card.archivedAt && card.evidenceKind==="primary_quote");

export function SharedProjectsPanel({api,account,project,zh,onOpen,fullApi,view:chosen,onView}:Base & Open & {project?:Project;
  /** The project page opens the parts from its own header. */ view?:SharingView; onView?:(view:SharingView)=>void}) {
  const [ownView,setOwnView]=useState<SharingView>(null),[online,setOnline]=useState(navigator.onLine);
  const view=onView ? chosen ?? null : ownView, setView=onView ?? setOwnView;
  useEffect(()=>{
    const change=()=>setOnline(navigator.onLine);
    window.addEventListener("online",change);window.addEventListener("offline",change);
    return ()=>{window.removeEventListener("online",change);window.removeEventListener("offline",change);};
  },[]);
  return <div className="ms-section-body">
    {online && !onView && <div className="ms-row-form">
    {project && <button type="button" className="button" aria-expanded={view==="share"} onClick={()=>setView(view==="share" ? null : "share")}>
      {zh?"共享当前课题":"Share this project"}</button>}
    {(!project || canContribute(project.cards)) &&
      <button type="button" className="button button--quiet" aria-expanded={view==="inbox"} onClick={()=>setView(view==="inbox" ? null : "inbox")}>
        {project ? (zh?"向获邀课题提供原引":"Contribute a quotation") : (zh?"收到的共享课题":"Project sharing")}</button>}
    </div>}
    {view && !online && <p>{zh?"请联网以核对共享权限。":"Connect to check project access."}</p>}
    {view==="share" && project && <Publisher key={account+":"+project.id} online={online} {...(onOpen && {onOpen})} {...(fullApi && {fullApi})} api={api} account={account} zh={zh} project={project}/>}
    {view==="inbox" && <><SharedProjectInbox key={"incoming:"+account} cards={project?.cards} api={api} account={account} zh={zh} {...(onOpen && {onOpen})} {...(fullApi && {fullApi})}/>
      {online && <PersonalPassageDrafts key={"drafts:"+account} account={account} zh={zh}/>}</>}
  </div>;
}
