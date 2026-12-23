import { useEffect, useId, useRef, useState } from "react";
import { CloseIcon } from "./icons.tsx";
import { describeError, type Language } from "./i18n.ts";
import type { ManuscriptsApi, ResearchProjectSummary } from "./manuscript-api.ts";
import type { InboxItem, InboxSource, ResearchInboxApi } from "./research-inbox-api.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import { useNetworkStatus } from "./use-network-status.ts";

export function ResearchInboxDialog({ api, manuscripts, language, returnFocus, onClose, onRead,
  onUpload, uploadRevision, uploading, owner }: {
  api: ResearchInboxApi;
  manuscripts: ManuscriptsApi;
  language: Language;
  returnFocus: HTMLElement;
  onClose: () => void;
  onRead: (source: InboxSource) => void;
  onUpload: (files: readonly File[]) => void;
  uploadRevision: number;
  uploading: boolean;
  owner: boolean;
}) {
  const zh = language === "zh-CN";
  const online = useNetworkStatus();
  const titleId = useId();
  const [items, setItems] = useState<InboxItem[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [projectItem, setProjectItem] = useState<string | null>(null);
  const [projectId, setProjectId] = useState("");
  const [projects, setProjects] = useState<ResearchProjectSummary[] | null>(null);
  const [matchingItem, setMatchingItem] = useState<string | null>(null);
  const [duplicates, setDuplicates] = useState<{ matches: InboxSource[]; limited: boolean } | null>(null);
  const [uploadError, setUploadError] = useState("");
  const operation = useRef<AbortController | null>(null);
  const loadedUploadRevision = useRef(uploadRevision);
  const dialog = useModalDialog(onClose, busy, returnFocus);

  async function run(work: (signal: AbortSignal) => Promise<void>) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError(null);
    try { await work(controller.signal); }
    catch (caught) { if (!controller.signal.aborted) setError(caught); }
    finally {
      if (operation.current === controller) operation.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function load(signal: AbortSignal, before?: string) {
    const page = await api.list(signal, before);
    if (signal.aborted) return;
    setItems(current => before ? [...(current ?? []), ...page.items] : page.items);
    setCursor(page.nextBeforeId);
  }

  useEffect(() => {
    if (!online) {
      setBusy(false);
      setItems(null);
      setCursor(null);
      setProjectItem(null);
      setMatchingItem(null);
      return;
    }
    loadedUploadRevision.current = uploadRevision;
    void run(load);
    return () => { operation.current?.abort(); operation.current = null; };
  }, [api, online]);

  useEffect(() => {
    if (!online || busy || operation.current || loadedUploadRevision.current === uploadRevision) return;
    loadedUploadRevision.current = uploadRevision;
    void run(load);
  }, [online, busy, uploadRevision]);

  function acceptFiles(files: File[]) {
    const pdfs = files.filter(file => file.size > 0 &&
      (file.type === "application/pdf" || (!file.type && /\.pdf$/iu.test(file.name))));
    if (pdfs.length !== files.length) setUploadError(zh ? "只暂存有内容的 PDF。" : "Choose non-empty PDF files.");
    else setUploadError("");
    if (pdfs.length > 0) onUpload(pdfs);
  }

  function saveItem(item: InboxItem, request: () => Promise<{ item: InboxItem }>) {
    void run(async signal => {
      const result = await request();
      if (signal.aborted) return;
      setItems(current => current?.map(row => row.id === item.id ? result.item : row) ?? null);
      setProjectItem(null);
      setMatchingItem(null);
    });
  }
  function update(item: InboxItem, state: InboxItem["state"], target?: string) {
    saveItem(item, () => api.triage(item, state, target));
  }

  const labels = zh ? { pending: "待处理", project: "已送入项目", archived: "已归档", discarded: "已移除" }
    : { pending: "To review", project: "Added to project", archived: "Archived", discarded: "Removed" };
  const reviewLabels = zh ? { submitted: "待审核", approved: "已入库", rejected: "审核未通过", withdrawn: "已撤回" }
    : { submitted: "Awaiting review", approved: "Added to Library", rejected: "Rejected", withdrawn: "Withdrawn" };
  const renderSource = (source: InboxSource) =>
    <button className="button button--quiet research-inbox-source" type="button" disabled={busy}
      onClick={() => onRead(source)}><bdi>{source.title}</bdi></button>;

  return <dialog ref={dialog} className="library-search-filter-dialog" aria-labelledby={titleId} aria-modal="true">
    <form onSubmit={event => event.preventDefault()}>
      <header className="library-search-filter-header">
        <h2 id={titleId}>{zh ? "待整理" : "Research inbox"}</h2>
        <button className="library-search-filter-close" type="button" disabled={busy} aria-label={zh ? "关闭" : "Close"} onClick={onClose}><CloseIcon size={18} /></button>
      </header>
      {!online ? <p role="status">{zh ? "待整理的资料保存在云端，不同步到本机。请联网后查看或上传 PDF。" : "Inbox records are stored in the cloud only. Reconnect to view the research inbox and upload PDFs."}</p> :
      <div className="library-saved-views" aria-busy={busy}>
        <div className="research-inbox-drop" onDragOver={event => {
          if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; }
        }} onDrop={event => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          event.stopPropagation();
          acceptFiles(Array.from(event.dataTransfer.files));
        }}>
          <label><strong>{zh ? "选择或拖入 PDF" : "Choose or drop PDFs"}</strong>
            <small>{zh ? "先存入你的个人云端，点击题名就能阅读。加入共享馆藏需另行提交。" : "Uploads go to your personal cloud. Open a title to read it. Sharing with the Library is a separate action."}</small>
            <input type="file" accept=".pdf,application/pdf" multiple onChange={event => {
            acceptFiles(Array.from(event.target.files ?? []));
            event.target.value = "";
          }} /></label>
        </div>
        {uploading && <p role="status">{zh ? "正在上传，可在任务中心查看进度。" : "Uploading. See Activity for progress."}</p>}
        {uploadError && <p role="alert">{uploadError}</p>}
        {busy && <p role="status">{zh ? "处理中…" : "Working…"}</p>}
        {error !== null && <div role="alert" className="alert alert--error">
          {describeError(error, language)} <button className="button button--quiet" type="button" disabled={busy}
            onClick={() => { setProjectItem(null); setMatchingItem(null); void run(load); }}>{zh ? "重新加载" : "Reload"}</button>
        </div>}
        {items?.length === 0 && <p className="muted">{zh ? "暂时没有待整理的资料。可从馆藏 PDF 的资料详情加入。" : "Save a PDF from its Library details to start organizing."}</p>}
        {items?.map(item => <section key={item.id} className="research-inbox-item">
          <div className="research-inbox-actions">
            {item.source ? renderSource(item.source) : <span>{zh ? "原件已变更或不可访问" : "Source changed or no longer available"}</span>}
            <span className="muted">{item.upload?.review ? reviewLabels[item.upload.review]
              : item.upload?.resolution === "existing_record" ? (zh ? "已关联馆藏原件" : "Linked to a Library source")
                : labels[item.state]}</span>
          </div>
          {item.state === "pending" && item.upload?.titleHint && <small className="muted">
            {zh ? "文件名推定题名" : "Title suggested by filename"} · <bdi>{item.upload.titleHint.value}</bdi>
          </small>}
          {item.upload?.resolution === "existing_record" && <div>{item.upload.existing ? renderSource(item.upload.existing)
            : <span>{zh ? "已关联原件不可访问" : "Linked source is unavailable"}</span>}</div>}
          <div className="research-inbox-actions">
            {item.state === "pending" && item.source && <>
              <button className="button button--quiet" type="button" disabled={busy} onClick={() => {
                setMatchingItem(item.id); setDuplicates(null);
                void run(async signal => {
                  const result = await api.duplicates(item.id, signal);
                  if (!signal.aborted) setDuplicates(result);
                });
              }}>{zh ? "查重" : "Find duplicates"}</button>
              {item.source.kind === "upload" ? <button className="button button--quiet" type="button" disabled={busy}
                onClick={() => saveItem(item, () => api.resolveUpload(item))}>{zh ? (owner ? "作为新资料入库" : "提交入库审核")
                  : (owner ? "Add as a new holding" : "Submit for review")}</button>
                : <button className="button button--quiet" type="button" disabled={busy} onClick={() => {
                setProjectItem(item.id); setProjectId(""); setProjects(null);
                void run(async signal => {
                  const result = await manuscripts.listProjects(false, signal);
                  if (!signal.aborted) setProjects(result);
                });
              }}>{zh ? "送入项目" : "Add to project"}</button>}
            </>}
            {item.state === "pending" && <button className="button button--quiet" type="button" disabled={busy} onClick={() => update(item, "archived")}>{zh ? "归档" : "Archive"}</button>}
            {!item.upload?.resolution && (item.state === "pending" || item.state === "archived") && <button className="button button--quiet" type="button" disabled={busy}
              onClick={() => update(item, "discarded")}>{zh ? "从待整理移除" : "Remove from this list"}</button>}
            {!item.upload?.resolution && (item.state === "discarded" || item.state === "archived") && <button className="button button--quiet" type="button" disabled={busy}
              onClick={() => update(item, "pending")}>{zh ? "恢复待处理" : "Restore to review"}</button>}
          </div>
          {projectItem === item.id && projects !== null && (projects.length > 0 ? <div className="research-inbox-actions">
            <label>{zh ? "研究项目" : "Research project"} <select value={projectId} disabled={busy} onChange={event => setProjectId(event.target.value)}>
              <option value="">{zh ? "选择项目" : "Choose a project"}</option>
              {projects.map(project => <option value={project.id} key={project.id}>{project.title}</option>)}
            </select></label>
            <button className="button button--primary" type="button" disabled={busy || !projectId} onClick={() => update(item, "project", projectId)}>{zh ? "确认送入" : "Confirm"}</button>
            <button className="button button--quiet" type="button" disabled={busy} onClick={() => setProjectItem(null)}>{zh ? "取消" : "Cancel"}</button>
          </div> : <p>{zh ? "请先在写作工作台建立研究项目。" : "Create a project in the writing workbench first."}</p>)}
          {matchingItem === item.id && duplicates && <div>
            <p>{duplicates.matches.length > 0 ? (zh ? "同指纹原件" : "Matching fingerprints") : (zh ? "未找到可访问的同指纹原件。" : "No accessible matching fingerprints.")}</p>
            {duplicates.matches.map(match => <div key={match.fileId} className="research-inbox-actions">{renderSource(match)}
              {match.title !== match.originalFilename && <bdi className="muted">{match.originalFilename}</bdi>}
              {item.source?.kind === "upload" && item.state === "pending" && <button className="button" type="button" disabled={busy}
                onClick={() => saveItem(item, () => api.resolveUpload(item, match))}>{zh ? "使用馆藏原件" : "Use this Library source"}</button>}
            </div>)}
            {duplicates.limited && <p className="muted">{zh ? "已达到查重结果上限。" : "Duplicate results reached the display limit."}</p>}
          </div>}
        </section>)}
        {cursor && <button className="button button--quiet" type="button" disabled={busy} onClick={() => void run(signal => load(signal, cursor))}>
          {zh ? "加载更多" : "Load more"}</button>}
      </div>}
    </form>
  </dialog>;
}
