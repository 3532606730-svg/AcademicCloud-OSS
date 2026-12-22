import { createPortal } from "react-dom";
import { lazy, Suspense, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { WritingSourceOpen } from "./writing-source-navigation.ts";
import { ApiError, type AcademicCloudApi } from "./api.ts";
import { useAssistantBroker } from "./assistant-context.tsx";
import { describeError } from "./i18n.ts";
import type { ManuscriptDetailView } from "./manuscript-api.ts";
import { MemberRecipientInput } from "./member-recipient-input.tsx";
import type { DirectManuscriptAccess, DirectManuscriptInvite, DirectManuscriptListItem, ManuscriptPermission } from "./scholarly-v2-api.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import "./direct-manuscripts.css";

// Discussion and invitation lists should not load the Word engine.
const SharedEditor = lazy(()=>import("./shared-manuscript-collab.tsx").then(module=>({default:module.SharedManuscriptCollabPanel})));
export function SharedManuscriptCollabPanel(props:ComponentProps<typeof SharedEditor>) {
  return <Suspense fallback={<p role="status">{props.zh?"正在加载协作稿…":"Loading shared manuscript…"}</p>}>
    <SharedEditor {...props}/>
  </Suspense>;
}

type Props = {
  api: AcademicCloudApi;
  account: string;
  zh: boolean;
  close: () => void;
  returnFocus?: HTMLElement | null;
};
type ShareProps = Props & { manuscript: ManuscriptDetailView; recipient?: string; onShared?: (notice: string) => void };
type Grant = DirectManuscriptAccess["members"][number];
const permissions = ["view", "comment", "edit"] as const;
const label = (permission: ManuscriptPermission, zh: boolean) =>
  (zh ? {view:"只读",comment:"可评论和建议",edit:"可编辑"} : {view:"View",comment:"Comment and suggest",edit:"Edit"})[permission];

export function ShareManuscriptDialog(props: ShareProps) {
  return <ManuscriptDialog key={JSON.stringify([props.account, props.manuscript.id, props.recipient])} {...props}/>;
}

type DirectTarget = {editionId?: string | undefined; openReviews?: boolean};
export function DirectManuscriptsDialog(props: Props & DirectTarget) {
  return <ManuscriptDialog key={JSON.stringify([props.account,props.editionId])} {...props}/>;
}

function ManuscriptManager({dismiss,busy,returnFocus,heading,children}:{
  dismiss:()=>void; busy:boolean; returnFocus:HTMLElement|null|undefined; heading:string; children:ReactNode;
}) {
  const ref = useModalDialog(dismiss,busy,returnFocus);
  return <dialog ref={ref} className="workbench-dialog direct-manuscripts" aria-labelledby={heading}>{children}</dialog>;
}

export function SharedWritingWorkspace({zh,title,dirty,sealed,back,close,returnFocus,children}:{
  zh:boolean; title:string; dirty:boolean; sealed:boolean; back:()=>void; close?:()=>void; returnFocus?:HTMLElement|null|undefined; children:ReactNode;
}) {
  const heading = useId();
  const source = useRef<HTMLSpanElement>(null);
  const workspace = useRef<HTMLElement>(null);
  const reading = useContext(WritingSourceOpen);
  const assistant = useAssistantBroker();
  const initialPresentation = useRef(assistant?.presentation);
  const currentAssistant = useRef(assistant);
  currentAssistant.current = assistant;
  const t = (cn:string,en:string) => zh ? cn : en;
  const canLeave = () => (!dirty || window.confirm(sealed
    ? t("未发修改已在本机加密保存。下次打开时需联网核对权限。现在离开吗？","Unsent edits are encrypted on this device. Reopening requires online verification. Leave now?")
    : t("尚未确认本机草稿已保存，离开可能丢失修改。仍要离开吗？","This draft may not be saved on this device. Leave and risk losing changes?")));

  useEffect(()=>{
    if (!dirty) return;
    const warn = (event:BeforeUnloadEvent) => {event.preventDefault();event.returnValue=true;};
    window.addEventListener("beforeunload",warn);
    return ()=>window.removeEventListener("beforeunload",warn);
  },[dirty]);
  // Reading a citation moves the existing assistant to the reader temporarily.
  // Restore the discussion's presentation only when leaving the manuscript.
  useLayoutEffect(()=>()=>{
    const broker=currentAssistant.current;
    if (broker && initialPresentation.current && broker.presentation!==initialPresentation.current) {
      broker.setPresentation(initialPresentation.current);
    }
  },[]);
  useLayoutEffect(()=>{
    const anchor = source.current;
    if (!anchor || reading) return;
    const previous = returnFocus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const parentDialog = anchor.closest("dialog[open]");
    if (parentDialog instanceof HTMLDialogElement) parentDialog.close?.();
    // Keep the originating conversation mounted, including its scroll position.
    let host:HTMLElement = anchor;
    while (host.parentElement && host.parentElement!==document.body) host=host.parentElement;
    const pause = host!==document.body && !host.hasAttribute("inert");
    if (pause) host.setAttribute("inert","");
    workspace.current?.focus({preventScroll:true});
    return ()=>{
      if (pause) host.removeAttribute("inert");
      if (parentDialog instanceof HTMLDialogElement && parentDialog.isConnected && !parentDialog.open) parentDialog.showModal?.();
      previous?.focus({preventScroll:true});
    };
  },[reading]);
  return <><span ref={source} hidden/>{createPortal(
    <div className="shared-writing-layout" hidden={reading} inert={reading} data-assistant={assistant?.presentation} ref={!reading && assistant?.available ? assistant.setDialogHost : undefined}>
    <main ref={workspace} className="shared-writing-workspace" tabIndex={-1} aria-labelledby={heading} inert={assistant?.presentation==="expanded"}>
      <header className="direct-ms-bar">
        <button type="button" className="button button--quiet" onClick={()=>{if(canLeave())back();}}>{t("返回","Back")}</button>
        <h2 id={heading}>{title}</h2>
        {close && <button type="button" className="button button--quiet" onClick={()=>{if(canLeave())close();}}>{t("关闭","Close")}</button>}
      </header>
      <div className="shared-writing-content">{children}</div>
    </main>
    </div>,document.body)}</>;
}

function ManuscriptDialog({ api, account, manuscript, recipient, zh, close, returnFocus, editionId, onShared, openReviews }: Props & DirectTarget & Partial<Pick<ShareProps, "manuscript" | "recipient" | "onShared">>) {
  const t = (cn:string,en:string) => zh ? cn : en;
  const heading = useId();
  const [active,setActive] = useState<DirectManuscriptListItem | null>(null);
  const [suspended,setSuspended] = useState(false);
  const [opening,setOpening] = useState(Boolean(editionId));
  const [busy,setBusy] = useState(false);
  const [dirty,setDirty] = useState(false);
  const [sealed,setSealed] = useState(false);
  const [error,setError] = useState("");
  const v2 = api.scholarlyV2;
  const dismiss = () => { if (!busy) close(); };

  useEffect(() => {
    if (!editionId || !v2) return;
    let live = true;
    void v2.manuscriptEditionAccess(account,editionId).then(item => {
      if (item.id !== editionId) throw new Error("edition_changed");
      if (live) setActive(item);
    }).catch(() => {
      if (live) setError(t("无法打开此协作稿，请核对访问权限。","Could not open this manuscript. Check your access."));
    }).finally(() => { if (live) setOpening(false); });
    return () => { live = false; };
  }, [account,editionId,v2]);

  function closeEdition(unavailable: boolean) {
    setActive(null);
    setError(unavailable
      ? t("连接中断，已关闭协作稿。请重新连接后打开。","Manuscript closed. Reconnect to open it again.")
      : t("访问权限已变更，已关闭协作稿。","Manuscript closed. Your access has changed."));
  }

  const open = (item: DirectManuscriptListItem) => { setError(""); setActive(item); };
  if (active && v2) return <SharedWritingWorkspace zh={zh} title={suspended ? t("协作稿","Shared manuscripts") : active.title}
    returnFocus={returnFocus} dirty={dirty} sealed={sealed} back={editionId ? close : ()=>setActive(null)} close={close}>
    <SharedManuscriptCollabPanel api={api} accountId={account} zh={zh} sharedId={null}
      directEditionId={active.id} initialEditionId={openReviews && editionId===active.id ? editionId : undefined}
      onDirtyChange={setDirty} onProtectionChange={setSealed} onAccessLost={closeEdition} onSuspendedChange={setSuspended}/>
  </SharedWritingWorkspace>;
  return <ManuscriptManager {...{dismiss,busy,returnFocus,heading}}>
    <header className="direct-ms-bar">
      <h2 id={heading}>{manuscript ? t("共享文稿","Share manuscript") : t("协作稿","Shared manuscripts")}</h2>
      <button type="button" className="button button--quiet" disabled={busy} onClick={dismiss}>{t("关闭","Close")}</button>
    </header>
    {error && <p role="alert">{error}</p>}
    {!v2 ? <p role="alert">{t("暂时无法使用协作功能。","Collaboration is unavailable.")}</p> : opening ? <p role="status">{t("正在核对权限…","Checking access…")}</p> :
      manuscript ? <AccessForm {...{api,account,manuscript,zh,busy,setBusy,open}} {...(recipient && {recipient})} {...(onShared && {onShared})}/> :
        <DirectInbox api={api} account={account} zh={zh} open={open}/>}
  </ManuscriptManager>;
}

type Pane = Pick<Props,"api"|"account"|"zh"> & {open: (item: DirectManuscriptListItem) => void};
function AccessForm({api, account, manuscript, zh, recipient, busy, setBusy, open, onShared}: Pane & Pick<ShareProps,"manuscript"|"recipient"|"onShared"> &
  {busy:boolean;setBusy:(busy:boolean) => void}) {
  const t = (cn:string,en:string) => zh ? cn : en;
  const v2 = api.scholarlyV2!;
  const [access,setAccess] = useState<DirectManuscriptAccess>();
  const [login,setLogin] = useState(recipient ?? "");
  const [permission,setPermission] = useState<ManuscriptPermission>("comment");
  const [error,setError] = useState("");
  const [notice,setNotice] = useState("");
  const [reload,setReload] = useState(0);
  const pending = useRef<DirectManuscriptInvite | null>(null);
  useEffect(() => {
    let live = true;
    void v2.directManuscriptAccess(account,manuscript.id).then(data => {
      if (live) setAccess(data);
    }, caught => {
      if (!live) return;
      // A new local manuscript may not have reached the account yet. Only an explicit invite can prepare it.
      if (caught instanceof ApiError && caught.status === 404) setAccess({edition:null,members:[]});
      else setError(t("联网后可管理共享权限。","Connect to manage access."));
    });
    return () => { live = false; };
  },[account,manuscript.id,v2,reload,zh]);

  async function update(work: () => Promise<DirectManuscriptAccess>, action: {invite:string} | {revoke:string} | "change") {
    if (busy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const current = await work();
      setAccess(current);
      pending.current = null;
      if (action === "change") {
        setNotice(t("已更新权限。","Access updated."));
      } else if ("invite" in action) {
        const message = t("已共享给 ","Shared with ") + action.invite;
        if (onShared) return onShared(message);
        setNotice(message);
        if (!recipient) setLogin("");
        setPermission("comment");
      } else if (current.members.some(member => member.login === action.revoke)) {
        setError(t("该成员的权限已变更，仍可访问。请核对当前权限。","This member's permission changed. They still have access. Check the current permission."));
      } else setNotice(t("已撤销访问权限。","Access revoked."));
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "member_limit") {
        pending.current = null;
        setError(describeError(caught, zh ? "zh-CN" : "en"));
      } else if (caught instanceof ApiError && caught.status === 409) {
        pending.current = null;
        setAccess(undefined); setReload(n => n+1);
        setError(t("成员或权限已变化，请核对最新列表。","Access changed. Check the current list."));
      } else if (caught instanceof ApiError && [400,403,404,422].includes(caught.status)) {
        pending.current = null;
        setError(t("未能共享，请核对成员、文稿和引文来源。","Check the member, manuscript and citation sources."));
      } else setError(t("结果尚未确认，请联网后重试。","Unconfirmed. Reconnect and retry."));
    } finally { setBusy(false); }
  }
  function grant(name:string, role:ManuscriptPermission, previous?:Grant) {
    if (!access || !name || busy || /\s/u.test(name)) return;
    const last = pending.current;
    const input: DirectManuscriptInvite = last && last.recipient === name && last.permission === role && last.previousGrant === previous?.id
      ? last : {recipient:name,permission:role,requestId:crypto.randomUUID(),...(previous && {previousGrant:previous.id}),
        ...(access.edition ? {editionId:access.edition.id} : {snapshot:{title:manuscript.title,document:manuscript.content,...(manuscript.authoredReview && {authoredReview:manuscript.authoredReview})}})};
    pending.current = input;
    void update(() => v2.inviteDirectManuscript(account,manuscript.id,input),previous ? "change" : {invite:name});
  }
  const name = login.trim();
  const member = access?.members.find(m => m.login.toLowerCase() === name.toLowerCase());
  const members = member ? [member] : recipient ? [] : access?.members ?? [];
  const invalidName = /\s/u.test(name);
  const edition = access?.edition;
  const options = permissions.map(p => <option key={p} value={p}>{label(p,zh)}</option>);
  return <>
    <h3>{edition?.title ?? manuscript.title}</h3>
    {!access && !error && <p role="status">{t("正在核对权限…","Checking access…")}</p>}
    {access && <p className="direct-ms-description">{edition ?
      t("邀请对方加入现有协作稿。","Invite this person to the existing shared manuscript.") :
      t("共享正文和注释。私人原稿会保留。","Share the text and notes in a separate manuscript.")}</p>}
    {access && !(recipient && member) && <form className="direct-ms-form" onSubmit={event => {event.preventDefault(); if (!member) grant(name,permission);}}>
      {recipient ? <div className="direct-ms-recipient"><span>{t("共享给","Share with")}</span><strong>{recipient}</strong></div> : <label>{t("共享给","Share with")}
        <MemberRecipientInput account={account} value={login} onChange={setLogin} lookup={api.manuscripts?.shared?.recipients}
          zh={zh} autoFocus required disabled={busy}/>
      </label>}
      {!member && <>
        <label>{t("权限","Permission")}<select aria-label={t("权限","Permission")} value={permission} disabled={busy}
          onChange={event => setPermission(event.target.value as ManuscriptPermission)}>{options}</select></label>
        <button type="submit" className="button button--primary" disabled={busy || !name || invalidName}>{t("共享","Share")}</button>
      </>}
    </form>}
    {!recipient && member && <p role="status">{t("该成员已有访问权限，可在下方调整。","This member already has access. Change their permission below.")}</p>}
    {error && <p role="alert">{error} {!access && <button type="button" className="button" onClick={() => {setError("");setReload(n => n+1);}}>{t("重试","Retry")}</button>}</p>}
    {notice && <p role="status">{notice}</p>}
    {members.length > 0 && <section className="direct-ms-members" aria-label={t("已共享成员","Members")}>
      {members.map(m => <div key={m.id} className="direct-ms-bar">
        <strong>{m.login}</strong>
        <select aria-label={t("权限 · ","Permission for ") + m.login} disabled={busy} value={m.permission}
          onChange={event => grant(m.login,event.target.value as ManuscriptPermission,m)}>{options}</select>
        <button type="button" className="button button--quiet" disabled={busy} onClick={() => void update(
          () => v2.revokeDirectMember(account,manuscript.id,m.id),{revoke:m.login})}>{t("撤销权限","Revoke access")}</button>
      </div>)}
    </section>}
    {edition && <div className="workbench-picker-actions"><button type="button" className="button" disabled={busy} onClick={() => open(edition)}>
      {t("打开协作稿","Open shared manuscript")}</button></div>}
  </>;
}

function DirectInbox({api,account,zh,open}:Pane) {
  const t = (cn:string,en:string) => zh ? cn : en;
  const v2 = api.scholarlyV2!;
  const [items,setItems] = useState<DirectManuscriptListItem[]>([]);
  const [after,setAfter] = useState<string|null>(null);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState(false);
  const sequence = useRef(0);
  async function load(cursor?:string) {
    const request = ++sequence.current;
    if (!navigator.onLine) {
      setItems([]); setAfter(null); setError(true); setBusy(false);
      return;
    }
    setBusy(true);setError(false);
    try {
      const page = await v2.listDirectManuscripts(account,cursor);
      if (sequence.current !== request) return;
      setItems(old => cursor ? [...old,...page.items] : page.items);
      setAfter(page.after);
    } catch {
      if (sequence.current === request) {setItems([]);setAfter(null);setError(true);}
    } finally { if (sequence.current === request) setBusy(false); }
  }
  useEffect(() => {
    const refresh = () => void load();
    const offline = () => { sequence.current++; setItems([]); setAfter(null); setError(true); setBusy(false); };
    refresh();
    window.addEventListener("focus",refresh);
    window.addEventListener("online",refresh);
    window.addEventListener("offline",offline);
    return () => {
      sequence.current++;
      window.removeEventListener("focus",refresh);
      window.removeEventListener("online",refresh);
      window.removeEventListener("offline",offline);
    };
  },[account,v2]);
  return <>
    <button type="button" className="button button--quiet" disabled={busy} onClick={() => void load()}>{t("刷新","Refresh")}</button>
    {error ? <p role="alert">{t("联网后可查看协作稿。","Connect to see shared manuscripts.")}</p> :
      !busy && !items.length && <p>{t("尚无协作稿。打开文稿，选择“共享”即可邀请成员。","No shared manuscripts yet. Open a draft and choose Share.")}</p>}
    {items.map(item => <div key={item.id} className="direct-ms-bar">
      <strong>{item.title}</strong>
      <span>{item.isOwner ? t("我发起的","Shared by me") : item.ownerLogin + " · " + label(item.permission,zh)}</span>
      <button type="button" className="button" onClick={() => open(item)}>{t("打开","Open")}</button>
    </div>)}
    {after && <button type="button" className="button" disabled={busy} onClick={() => void load(after)}>{t("更多","More")}</button>}
  </>;
}
