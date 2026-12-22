import type { ObjectDiscussionTarget } from "../../backend/src/contracts/shared-projects.ts";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { hasUnreadMention, useDiscussionUnread } from "./discussion-unread.ts";
import { useLiveSharedRead } from "./use-live-shared-read.ts";
import type { SharedProjectsApi } from "./shared-projects-api.ts";
import type { AcademicCloudApi } from "./api.ts";
import { AnnouncementFeed } from "./announcements.tsx";
import { useLanguage } from "./i18n-react.tsx";
import type { OpenSourcePageTarget } from "./manuscript-sidebar.tsx";
import { MemberDiscussionInbox } from "./member-discussions.tsx";
import {contributionLabel} from "./ocr-contributions.tsx";
import type {OcrContributionsApi} from "./local-ocr-api.ts";
import "./workstation-communication.css";

const DirectManuscriptsDialog = lazy(() => import("./direct-manuscripts.tsx").then(module => ({ default: module.DirectManuscriptsDialog })));
const SharedProjectInbox = lazy(() => import("./shared-projects.tsx").then(module => ({ default: module.SharedProjectInbox })));

export type CommunicationTarget = {kind:"direct"; id:string} | {kind:"project"; id:string; editionId?:string; object?:ObjectDiscussionTarget};
type OcrInboxProps = { onReviewOcr?: (trigger:HTMLElement)=>void; ocrRevision?:number };
type CommunicationProps = OcrInboxProps & {
  api: AcademicCloudApi;
  account: string;
  target?: CommunicationTarget | null;
  onOpen?: (target: OpenSourcePageTarget) => void;
};
export function WorkstationCommunication(props: CommunicationProps) {
  return <Communication key={JSON.stringify([props.account, props.target])} {...props}/>;
}
function Communication({ api, account, target, onOpen, onReviewOcr, ocrRevision }: CommunicationProps) {
  const { language, t } = useLanguage();
  const zh = language === "zh-CN";
  const [view, setView] = useState<"discussions" | "projects" | "ocr">(target?.kind === "project" ? "projects" : "discussions");
  const shared = api.manuscripts?.shared;
  const [manuscriptTrigger,setManuscriptTrigger] = useState<HTMLElement | null>(null);

  return <section className="workstation-communication" aria-labelledby="communication-title">
    <header><h1 id="communication-title">{zh ? "学术交流" : "Discussions"}</h1></header>
    <nav className="communication-views" aria-label={zh ? "交流方式" : "Communication views"}>
      <button type="button" aria-pressed={view === "discussions"} onClick={() => setView("discussions")}>
        {zh ? "私聊" : "Direct messages"}
      </button>
      <button type="button" aria-pressed={view === "projects"} onClick={() => setView("projects")}>
        {zh ? "课题群聊" : "Project discussions"}
      </button>
      {api.localOcr?.contributions && <button type="button" aria-pressed={view==="ocr"} onClick={()=>setView("ocr")}>{zh ? "OCR 投稿" : "OCR submissions"}</button>}
      {api.scholarlyV2 && <button type="button" onClick={event => setManuscriptTrigger(event.currentTarget)}>
        {zh ? "协作稿" : "Shared manuscripts"}
      </button>}
    </nav>
    {manuscriptTrigger && <Suspense fallback={null}><DirectManuscriptsDialog api={api} account={account} zh={zh}
      returnFocus={manuscriptTrigger} close={() => setManuscriptTrigger(null)}/></Suspense>}
    {view==="ocr" && api.localOcr?.contributions ? <OcrInbox key={ocrRevision} api={api.localOcr.contributions} zh={zh} review={onReviewOcr}/>
      : !shared ? <p role="status">{zh ? "当前连接无法载入学术交流。" : "Discussions are unavailable on this connection."}</p>
      : view === "discussions" ? <MemberDiscussionInbox key={account} fullApi={api} api={shared.discussions} account={account} zh={zh} recipients={shared.recipients} initialThread={target?.kind === "direct" ? target.id : undefined} onOpen={onOpen}/>
      : <Suspense fallback={<p role="status">{t("shared.loadingItems")}</p>}>
        <SharedProjectInbox key={account} api={shared} fullApi={api} account={account} zh={zh} onOpen={onOpen} participating
          initialProject={target?.kind === "project" ? target.id : undefined}
          initialObject={target?.kind === "project" ? target.object : undefined}
          initialEditionId={target?.kind === "project" ? target.editionId : undefined}/>
      </Suspense>}
  </section>;
}

export function WorkstationNotifications({ api, revision, account, onOpenDiscussion, onReviewOcr, ocrRevision }: OcrInboxProps & {
  api: AcademicCloudApi; revision: number; account?:string; onOpenDiscussion?:(target:CommunicationTarget)=>void;
}) {
  const { language } = useLanguage();
  return <section className="workstation-notifications" aria-labelledby="workstation-notifications-title">
    <h1 id="workstation-notifications-title">{language === "zh-CN" ? "通知" : "Notifications"}</h1>
    {account && api.manuscripts?.shared && onOpenDiscussion && <DiscussionNotifications key={account} account={account}
      api={api.manuscripts.shared} zh={language === "zh-CN"} onOpen={onOpenDiscussion}/>}
    {account && api.scholarlyV2?.listDirectManuscripts && <ManuscriptNotifications key={"invitations-" + account}
      api={api} account={account} zh={language === "zh-CN"}/>}
    {account && api.localOcr?.contributions && <OcrInbox key={JSON.stringify([account,ocrRevision])} api={api.localOcr.contributions} zh={language==="zh-CN"} review={onReviewOcr}/>}
    <AnnouncementFeed api={api} revision={revision} showStatus/>
  </section>;
}

function ManuscriptNotifications({api, account, zh}: {api: AcademicCloudApi; account: string; zh: boolean}) {
  const [after, setAfter] = useState<string>();
  const [selected, setSelected] = useState<{id: string; trigger: HTMLElement; openReviews:boolean}>();
  const read = useCallback(async (signal: AbortSignal) => {
    const page = await api.scholarlyV2!.listDirectManuscripts(account, after);
    signal.throwIfAborted();
    return page;
  }, [account, after, api]);
  const {value, failed, refresh} = useLiveSharedRead(read);
  const unread = useDiscussionUnread(account);
  const notices = value?.items.filter(item => unread(item.activity) || (!item.isOwner && unread(item.invitation)));
  const title = zh ? "协作稿邀请与审阅" : "Manuscript invitations and reviews";
  return <>
    {(failed || notices?.length || value?.after || after) ? <section className="discussion-notifications" aria-label={title}>
      <h2>{title}</h2>
      {failed && <p role="status">{zh ? "未能读取协作稿通知。" : "Could not check manuscript notifications."}{" "}
        <button type="button" onClick={refresh}>{zh ? "重试" : "Retry"}</button></p>}
      {notices?.length ? <ul>{notices.map(item => <li key={item.id}>
        <span>{hasUnreadMention(account,item.activity)
          ? item.activity?.mentionLogin
            ? item.activity.mentionLogin + (zh ? " 提及了你" : " mentioned you")
            : (zh ? "有人提及你" : "Mentioned you")
          : unread(item.activity) ? (zh ? "新批注或回复" : "New review activity")
            : (zh ? "邀请" : "Invitation") + " · " + item.ownerLogin}</span>{" "}
        <button type="button" onClick={event => setSelected({id:item.id, trigger:event.currentTarget,openReviews:unread(item.activity)})}>{item.title}</button>
      </li>)}</ul> : value && <p>{zh ? "此页协作稿通知均已查看。" : "All manuscript notifications on this page have been viewed."}</p>}
      {value?.after && <button type="button" onClick={() => setAfter(value.after!)}>{zh ? "下一页文稿" : "Next manuscripts"}</button>}
      {after && <button type="button" onClick={() => setAfter(undefined)}>{zh ? "返回首页" : "First manuscripts"}</button>}
    </section> : null}
    {selected && <Suspense fallback={null}><DirectManuscriptsDialog api={api} account={account} zh={zh}
      editionId={selected.id} openReviews={selected.openReviews} returnFocus={selected.trigger} close={() => setSelected(undefined)}/></Suspense>}
  </>;
}

function DiscussionNotifications({account, api, zh, onOpen}: {
  account:string; api:SharedProjectsApi; zh:boolean; onOpen:(target:CommunicationTarget)=>void;
}) {
  const [cursors, setCursors] = useState<{direct?:string|null; project?:string|null}>({});
  const read = useCallback(async (signal:AbortSignal) => {
    const [direct, projects] = await Promise.allSettled([
      cursors.direct === null ? {items:[], before:null, activityAvailable:true} : api.discussions.inbox(account, cursors.direct, signal),
      cursors.project === null ? {items:[], after:null, activityAvailable:true} : api.inbox(account, cursors.project, signal, "participating"),
    ]);
    signal.throwIfAborted();
    if (direct.status === "rejected" && projects.status === "rejected") throw direct.reason;
    return {direct:direct.status === "fulfilled" ? direct.value : null, projects:projects.status === "fulfilled" ? projects.value : null};
  }, [account, api, cursors]);
  const {value, failed, refresh} = useLiveSharedRead(read);
  const unread = useDiscussionUnread(account);
  const rows = value && [
    ...(value.direct?.items ?? []).filter(item => unread(item.activity)).map(item => ({target:{kind:"direct" as const,id:item.id},label:item.peer})),
    ...(value.projects?.items ?? []).filter(item => item.discussionInvited || unread(item.activity)).map(item => ({
      target:{kind:"project" as const,id:item.id},label:item.title,mentioned:hasUnreadMention(account,item.activity),invited:item.discussionInvited,
    })),
    ...(value.projects?.items ?? []).flatMap(project => (project.objectDiscussions ?? [])
      .filter(item => hasUnreadMention(account,item.activity)).map(({activity,...object}) => ({
        target:{kind:"project" as const,id:project.id,object},mentioned:true,
        label:project.title+" · "+(object.entryId ? (zh?"已核原引":"Verified quotation") : "PDF")+" · "+(zh?`第 ${object.physicalPage} 页`:`Page ${object.physicalPage}`),
      }))),
    ...(value.projects?.items ?? []).flatMap(project => (project.manuscriptReviews ?? [])
      .filter(edition => unread(edition.activity)).map(edition => ({
        target:{kind:"project" as const,id:project.id,editionId:edition.id},mentioned:hasUnreadMention(account,edition.activity),label:project.title + " · " + edition.title,
      }))),
  ];
  const checked = value?.direct?.activityAvailable && value.projects?.activityAvailable;
  const title = zh ? "未读讨论" : "Unread discussions";
  return <section className="discussion-notifications" aria-label={title}>
    <h2>{title}</h2>
    {!value && (failed ? <p role="status">{zh ? "无法核对未读讨论。" : "Could not check unread discussions."}
      {" "}<button type="button" onClick={refresh}>{zh ? "重试" : "Retry"}</button></p>
      : <p role="status">{navigator.onLine ? (zh ? "正在核对讨论权限…" : "Checking discussion access…") : (zh ? "联网后可核对未读讨论。" : "Reconnect to check unread discussions.")}</p>)}
    {value && !checked && <p role="status">{zh ? "当前连接无法核对全部未读讨论。" : "This connection could not verify all unread discussions."}{" "}
      <button type="button" onClick={refresh}>{zh ? "重试" : "Retry"}</button></p>}
    {rows && (rows.length ? <ul>{rows.map(row => <li key={JSON.stringify(row.target)}>
      <span>{row.target.kind === "direct" ? (zh ? "私聊" : "Direct") :
        "mentioned" in row && row.mentioned ? (zh ? "有人提及你" : "Mentioned you") :
        "editionId" in row.target ? (zh ? "新批注或回复" : "New review activity") :
        "invited" in row && row.invited ? (zh ? "讨论邀请" : "Discussion invitation") : (zh ? "课题" : "Project")}</span>{" "}
      <button type="button" onClick={()=>onOpen(row.target)}>{row.label}</button>
    </li>)}</ul> : checked && <p>{zh ? "本页没有未读讨论。" : "No unread discussions on this page."}</p>)}
    {value?.direct && value.projects && (value.direct.before || value.projects.after) && <button type="button"
      onClick={()=>setCursors({direct:value.direct?.before ?? null,project:value.projects?.after ?? null})}>{zh?"下一页讨论":"Next discussions"}</button>}
    {(cursors.direct !== undefined || cursors.project !== undefined) && <button type="button"
      onClick={()=>setCursors({})}>{zh?"返回首页":"First page"}</button>}
  </section>;
}

function OcrInbox({api,zh,review}:{api:OcrContributionsApi;zh:boolean;review:OcrInboxProps["onReviewOcr"]}) {
  return <>
    {review && <OcrNotices api={api} zh={zh} review={review}/>}
    <OcrNotices api={api} zh={zh} review={undefined}/>
  </>;
}

function OcrNotices({api,zh,review}:{api:OcrContributionsApi;zh:boolean;review:OcrInboxProps["onReviewOcr"]}) {
  const [query,setQuery]=useState<{after?:string}>({});
  const [page,setPage]=useState<{items:{id:string;label:string}[];next:string|null}>();
  const [failed,setFailed]=useState(false);
  const title=review ? (zh?"公共 OCR 待审核":"Pending public OCR reviews") : (zh?"我的 OCR 投稿":"My OCR submissions");
  const view=review?"pending":"mine";
  useEffect(()=>{
    const controller=new AbortController();
    setPage(undefined); setFailed(false);
    void api.list(view,undefined,query.after,controller.signal).then(result=>{
      if(controller.signal.aborted) return;
      // Leave transcription text and model output in the authorized review/reader surfaces.
      const items=result.items.filter(row=>view==="mine" || row.state==="pending").map(row=>{
        const manual=view==="pending" && row.aiReview && !row.aiReview.approved;
        const status=manual ? (zh?"核验转人工":"Manual review required") : "";
        return {id:row.id,label:[status,row.displayName,contributionLabel(row,zh)].filter(Boolean).join(" · ")};
      });
      setPage({items,next:result.nextAfter});
    }).catch(()=>{if(!controller.signal.aborted)setFailed(true);});
    return ()=>controller.abort();
  },[api,view,query,zh]);
  return <section className="discussion-notifications" aria-label={title}>
    <h2>{title}</h2>
    {failed ? <p role="status">{zh?"无法读取 OCR 投稿。":"Could not load OCR submissions."}</p>
      : !page ? <p role="status">{zh?"正在读取…":"Loading…"}</p>
      : page.items.length ? <ul>{page.items.map(row=><li key={row.id}>{row.label}</li>)}</ul>
      : <p>{zh?"此页没有相关投稿。":"No matching submissions on this page."}</p>}
    <div className="shared-library-actions">
      {review && !!page?.items.length && <button type="button" className="button button--small" onClick={event=>review(event.currentTarget)}>
        {zh?"打开 OCR 审核队列":"Open OCR review queue"}</button>}
      {page?.next && <button type="button" className="button button--quiet" onClick={()=>setQuery({after:page.next!})}>{zh?"下一页":"Next page"}</button>}
      {query.after && <button type="button" className="button button--quiet" onClick={()=>setQuery({})}>{zh?"返回首页":"First page"}</button>}
      <button type="button" className="button button--quiet" disabled={!page&&!failed} onClick={()=>setQuery({...query})}>
        {failed ? (zh?"重试":"Retry") : (zh?"刷新":"Refresh")}</button>
    </div>
  </section>;
}
