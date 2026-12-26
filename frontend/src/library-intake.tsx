import { lazy, useMemo, Suspense, useEffect, useRef, useState } from "react";
import { ApiError, type AcademicCloudApi } from "./api.ts";
import { uploadName } from "./upload-job.ts";
import type { useUploadManager } from "./upload-manager.ts";
import { BibliographyImportForm } from "./bibliography-import-form.tsx";
import type { RecoverableFileHandle } from "./file-source-recovery.ts";
import { useLanguage } from "./i18n-react.tsx";
import { intakeNames, pickLiteratureFiles, readLiteratureDrop, LiteratureComparison, selectedLiteratureFiles, type LiteratureFile, type LiteratureSelection } from "./literature-files.ts";
import { ProjectTarget } from "./bibliography-project-target.tsx";
import type { ResearchProjectSummary } from "./manuscript-api.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import "./library-intake.css";

export { readLiteratureDrop, type LiteratureSelection };
const PdfReader = lazy(() => import("./pdf-reader.tsx").then(module => ({ default: module.PdfReader })));
type Kind = "original" | "reference" | "skip" | "local" | "private";
type Upload = (file: File, handle: RecoverableFileHandle | null, displayName?: string) => string | void;
const localPdf = (file: File) => file.size > 0 && /\.pdf$/iu.test(file.name);
type Entry = LiteratureFile & { kind: Kind; comparison?: "same" | "unverified" };

function projectFileKind(file: File, bibliography: boolean): Kind {
  if (!file.size) return "skip";
  if (bibliography && /\.(bib|ris|json)$/iu.test(file.name)) return "reference";
  if (/\.(pdf|epub|djvu?|docx?|odt|rtf|txt|md|xml|tei|html?|jpe?g|png|tiff?|webp)$/iu.test(file.name)) return "original";
  return "skip";
}

export function LibraryIntake({ api, initialSelection, onUpload, onPrivateUpload, onUploadBatch, uploadQueue, onClose, requiresReview = false }: {
  api: AcademicCloudApi;
  requiresReview?: boolean;
  initialSelection?: Promise<LiteratureSelection> | undefined;
  onUpload: Upload;
  onUploadBatch?: (entries: { file: File; handle: RecoverableFileHandle | null; displayName?: string }[], privateInbox: boolean) => (string | undefined)[];
  onPrivateUpload?: Upload;
  uploadQueue?: Pick<ReturnType<typeof useUploadManager>, "jobs" | "retryJob">;
  onClose: () => void;
}) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const [entries, setEntries] = useState<Entry[]>([]);
  const [unreadable, setUnreadable] = useState<string[]>([]);
  const [project, setProject] = useState<ResearchProjectSummary>();
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [notice, setNotice] = useState("");
  const fileInput = useRef<HTMLInputElement>(null), directoryInput = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  const queued = useRef(new Map<Entry, string>());
  const chunks = useRef(new WeakMap<File, string[]>());
  const queuedIds = useRef(new Set<string>());
  const [attempt, setAttempt] = useState(0);
  const [offline, setOffline] = useState(false);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    if (!api.listLibraries) return;
    const controller = new AbortController();
    setChecking(true);
    api.listLibraries(controller.signal).then(() => {
      if (!controller.signal.aborted) setOffline(false);
    }, error => {
      if (!controller.signal.aborted) setOffline(error instanceof TypeError ||
        (error instanceof ApiError && ["service_unreachable","service_unavailable"].includes(error.code)));
    }).finally(() => { if (!controller.signal.aborted) setChecking(false); });
    return () => controller.abort();
  }, [api, attempt]);
  const currentJobs = uploadQueue?.jobs.filter(job => queuedIds.current.has(job.id)) ?? [];
  const failed = currentJobs.filter(job => job.phase === "error");
  const pending = currentJobs.filter(job => !["complete","abandoned","error","paused","resumable"].includes(job.phase));
  const [preview, setPreview] = useState<File | null>(null);
  const [page, setPage] = useState(1);
  const back = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  function closePreview() {
    setPreview(null);
  }
  useEffect(() => {
    if (preview) back.current?.focus();
    else trigger.current?.focus();
  }, [preview]);
  const dialog = useModalDialog(preview ? closePreview : onClose, busy);
  const references = !!api.v1Workstation && !!api.manuscripts;
  const [selectionPage, setSelectionPage] = useState(0);
  const pageSize = 50;
  const lastPage = Math.max(0, Math.ceil(entries.length / pageSize) - 1);
  const currentPage = Math.min(selectionPage, lastPage);
  const offset = currentPage * pageSize;
  const { selectedReferences, originals, privatePdfs, localCount, skipped, names } = useMemo(() => {
    const selectedReferences = entries.filter(entry => entry.kind === "reference").map(entry => entry.file);
    const originals = entries.filter(entry => entry.kind === "original");
    const privatePdfs = entries.filter(entry => entry.kind === "private" && localPdf(entry.file));
    const localCount = entries.filter(entry => entry.kind === "local").length;
    const skipped = entries.filter(entry => entry.kind === "skip").length;
    const priorNames = (kind: Kind) => [...queued.current].filter(([entry]) => entry.kind === kind).map(([,name]) => name);
    const names = new Map([...intakeNames(originals, priorNames("original")), ...intakeNames(privatePdfs, priorNames("private"))]);
    return { selectedReferences, originals, privatePdfs, localCount, skipped, names };
  }, [entries]);

  function enqueue(batch: Entry[], upload: Upload) {
    const ids = onUploadBatch?.(batch.map(entry => {
      const displayName = names.get(entry);
      return { file: entry.file, handle: entry.handle, ...(displayName ? { displayName } : {}) };
    }), batch[0]?.kind === "private");
    for (const [index, entry] of batch.entries()) {
      const name = names.get(entry);
      const id = ids ? ids[index] : name ? upload(entry.file, entry.handle, name) : upload(entry.file, entry.handle);
      if (typeof id === "string") queuedIds.current.add(id);
      else if (ids || uploadQueue) continue;
      queued.current.set(entry, name ?? entry.file.name);
    }
    setSelectionPage(0);
    setEntries(list => list.filter(item => !queued.current.has(item)));
    if (batch.some(item => !queued.current.has(item))) {
      setNotice(zh ? "有文件未加入队列，请检查文件是否为空。" : "Some files were not queued. Check for empty files.");
    } else if (uploadQueue) setNotice("");
    else if (batch[0]?.kind === "private") setNotice(zh ? "已加入私人上传队列，完成后可从「待整理」打开。" : "Queued for private upload. Reopen from the research inbox once uploaded.");
    else setNotice(requiresReview
      ? (zh ? `已将 ${batch.length} 份投稿加入上传队列。上传完成后可在「我的投稿」查看审核进度。` : `Queued ${batch.length} submissions. After upload, check My submissions for review status.`)
      : (zh ? `已将 ${batch.length} 份原件加入上传队列。` : `Queued ${batch.length} originals for upload.`));
  }

  async function stage(selection: LiteratureSelection) {
    const signal = active.current?.signal;
    if (!signal || signal.aborted) return;
    setPicking(true);
    setUnreadable(current => [...current, ...selection.unreadable]);
    setNotice(!selection.sources.length && !selection.unreadable.length ? (zh ? "没有选中文件。" : "No files selected.") : "");
    const candidates = new LiteratureComparison(signal, chunks.current);
    for (const prior of entries) {
      if (signal.aborted) return;
      await candidates.add(prior);
    }
    for (const prior of queued.current.keys()) {
      if (signal.aborted) return;
      await candidates.add(prior);
    }
    const additions: Entry[] = [];
    for (const source of selection.sources) {
      const entry: Entry = { ...source, kind: projectFileKind(source.file, references) };
      if (requiresReview && entry.kind === "original") entry.kind = localPdf(entry.file) ? "local" : "skip";
      const comparison = await candidates.add(source);
      if (signal.aborted) return;
      if (comparison) entry.comparison = comparison;
      if (comparison === "same") entry.kind = "skip";
      additions.push(entry);
    }
    setEntries(current => [...current, ...additions]);
    setPicking(false);
  }
  const stageRef = useRef(stage); stageRef.current = stage;
  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    if (initialSelection) {
      setPicking(true);
      void initialSelection.then(result => { if (!controller.signal.aborted) return stageRef.current(result); })
        .catch(() => { if (!controller.signal.aborted) { setUnreadable(["—"]); setPicking(false); } });
    }
    return () => { controller.abort(); active.current = null; };
  }, [initialSelection]);

  async function choose(kind: "files" | "folder") {
    setPicking(true);
    try {
      const selected = await pickLiteratureFiles(kind);
      if (selected) await stage(selected);
      else (kind === "files" ? fileInput : directoryInput).current?.click();
    } catch (error) {
      if (active.current && !(error instanceof DOMException && error.name === "AbortError")) {
        (kind === "files" ? fileInput : directoryInput).current?.click();
      }
    } finally { if (active.current) setPicking(false); }
  }

  async function drop(transfer: DataTransfer) {
    setPicking(true);
    try { await stage(await readLiteratureDrop(transfer)); }
    catch { if (active.current) setUnreadable(current => [...current, "—"]); }
    finally { if (active.current) setPicking(false); }
  }

  return <dialog ref={dialog} className={preview ? "library-intake library-intake--reading" : "library-intake"}
    aria-labelledby={preview ? "intake-preview-title" : "library-intake-title"}
    onDragOver={e => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); e.stopPropagation(); } }}
    onDrop={e => {
      if (!e.dataTransfer.types.includes("Files")) return;
      e.preventDefault(); e.stopPropagation();
      if (preview) return;
      if (busy || picking) setNotice(zh ? "请在当前操作结束后重新拖入这些文件。" : "Drop these files again after the current operation.");
      else void drop(e.dataTransfer);
    }}
    onPaste={e => { if (!e.clipboardData.files.length || busy || picking || preview) return; e.preventDefault(); stage(selectedLiteratureFiles(Array.from(e.clipboardData.files))); }}>
    {preview && <>
      <header><h2 id="intake-preview-title">{zh ? "本机临时阅读" : "Read locally"} · <bdi>{preview.name}</bdi></h2>
        <button ref={back} className="button button--quiet" type="button" onClick={closePreview}>{zh ? "返回文件列表" : "Back to files"}</button>
      </header>
      <Suspense fallback={<p role="status">{zh ? "正在打开…" : "Opening…"}</p>}>
        <PdfReader inModal manuscriptPreview localFile={preview} url="local-intake" title={preview.name} page={page} onPageChange={setPage}/>
      </Suspense>
    </>}
    <div hidden={!!preview}>
    <header><h2 id="library-intake-title">{zh ? "添加文献" : "Add literature"}</h2>
      <button type="button" className="button button--quiet" disabled={busy} onClick={onClose}>{zh ? "关闭" : "Close"}</button>
    </header>
    {requiresReview ? <p>{zh
      ? "PDF 默认仅在本机临时阅读，不上传、不入库，关闭后需重新选择。要分享原件，请逐份选择「投稿至共享馆藏」。馆长审核通过后才能在馆藏中阅读、识别或加入课题。"
      : "PDFs open locally without uploading or saving to the Library. Choose them again after closing. To share a file, select Submit to shared Library. Reading, OCR and project use in the Library require approval."}</p>
      : <p>{zh ? "上传的原件会直接加入共享馆藏。仅供自己阅读的 PDF 可改选「本机临时阅读」。"
        : "Uploaded originals go directly to the shared Library. Choose Read locally for private PDF reading."}</p>}
    {offline && <div role="alert" className="alert alert--error">
      {zh ? "暂时连不上共享馆藏，无法上传。可先在本机阅读 PDF，恢复连接后再提交。"
        : "The shared Library is unavailable. You can read PDFs locally and submit after reconnecting."}
      <button type="button" className="button button--quiet" disabled={checking} onClick={() => setAttempt(n => n + 1)}>
        {zh ? "重新连接" : "Reconnect"}
      </button>
    </div>}
    <div className="intake-dropzone">
      <p>{zh ? "拖入文献或书目文件" : "Drop documents or bibliography files"}</p>
      <div><button type="button" className="button" disabled={picking || busy} onClick={() => void choose("files")}>{zh ? "选择文件" : "Choose files"}</button>
        <button type="button" className="button button--quiet" disabled={picking || busy} onClick={() => void choose("folder")}>{zh ? "选择文件夹" : "Choose folder"}</button></div>
      <input hidden type="file" ref={fileInput} multiple onChange={e => { stage(selectedLiteratureFiles(Array.from(e.currentTarget.files ?? []))); e.currentTarget.value = ""; }}/>
      <input hidden type="file" ref={directoryInput} multiple {...{ webkitdirectory: "" }} onChange={e => { stage(selectedLiteratureFiles(Array.from(e.currentTarget.files ?? []))); e.currentTarget.value = ""; }}/>
    </div>
    {picking && <p role="status">{zh ? "正在读取所选文件…" : "Reading selected files…"}</p>}
    {unreadable.length > 0 && <p role="alert">{zh ? "无法读取 " : "Could not read "}{unreadable.join("、")}</p>}
    {lastPage > 0 && <div>
      <button type="button" className="button button--quiet" disabled={!currentPage}
        onClick={() => setSelectionPage(currentPage - 1)}>{zh ? "上一页" : "Previous"}</button>
      <span aria-live="polite">{offset + 1}–{Math.min(entries.length, offset + pageSize)} / {entries.length}</span>
      <button type="button" className="button button--quiet" disabled={currentPage === lastPage}
        onClick={() => setSelectionPage(currentPage + 1)}>{zh ? "下一页" : "Next"}</button>
    </div>}
    {entries.length > 0 && <ul key={currentPage} className="intake-selection">{entries.slice(offset, offset + pageSize).map((entry, i) => <li key={i}>
      <span title={entry.path}>{entry.path}
        {entry.comparison === "same" && <small>{zh ? " · 内容相同" : " · Identical contents"}</small>}
        {entry.comparison === "unverified" && <small>{zh ? " · 未能核对内容，请确认" : " · Could not compare contents. Please check."}</small>}
        {names.has(entry) && <small>{entry.kind === "private" ? (zh ? " · 保存名 " : " · Saved as ") : (zh ? " · 入库名 " : " · Library name ")}{names.get(entry)}</small>}
      </span>
      <select aria-label={(zh ? "处理方式 " : "Use for ") + entry.path} value={entry.kind} disabled={busy || picking || !entry.file.size}
        onChange={e => { const kind = e.target.value as Kind; setEntries(list => list.map((item, index) => index === offset + i ? { ...item, kind } : item)); }}>
        {localPdf(entry.file) && <option value="local">{zh ? "本机临时阅读" : "Read locally"}</option>}
        {onPrivateUpload && localPdf(entry.file) && <option value="private">{zh ? "待整理（私人云端）" : "Private research inbox (cloud)"}</option>}
        <option value="original">{requiresReview ? (zh ? "投稿至共享馆藏" : "Submit to shared Library") : (zh ? "资料库原件" : "Library original")}</option>
        {references && <option value="reference">{zh ? "课题书目" : "Project references"}</option>}
        <option value="skip">{!entry.file.size ? (zh ? "空文件" : "Empty file") : (zh ? "跳过" : "Skip")}</option>
      </select>
      {entry.kind === "local" && <button type="button" className="button button--quiet" disabled={busy || picking}
        aria-label={(zh ? "本机阅读 " : "Read locally ") + entry.path}
        onClick={event => { trigger.current = event.currentTarget; setPage(1); setPreview(entry.file); }}>{zh ? "阅读" : "Read"}</button>}
    </li>)}</ul>}
    {requiresReview && entries.length > 0 && <p aria-live="polite">{zh
      ? `本机阅读 ${localCount} 份 · 共享投稿 ${originals.length} 份 · 跳过 ${skipped} 份`
      : `Local reading ${localCount} · Shared submissions ${originals.length} · Skipped ${skipped}`}
      {selectedReferences.length > 0 && (zh ? ` · 课题书目 ${selectedReferences.length} 份` : ` · Project references ${selectedReferences.length}`)}</p>}
    {onPrivateUpload && !!privatePdfs.length && <>
      <p>{zh ? "保存到个人云端，可从「待整理」重新打开。不会自动加入共享馆藏。" : "Save to your personal cloud and reopen from Tools → Research inbox. Nothing is shared automatically."}</p>
      <button type="button" className="button" disabled={picking || busy || offline || checking}
        onClick={() => enqueue(privatePdfs, onPrivateUpload)}>{zh ? `保存 ${privatePdfs.length} 份 PDF 至私人云端` : `Save ${privatePdfs.length} privately in the cloud`}</button>
    </>}
    {!!originals.length && <button type="button" className="button button--primary" disabled={picking || busy || offline || checking}
      onClick={() => enqueue(originals, onUpload)}>{requiresReview ? (zh ? `上传 ${originals.length} 份原件并提交审核` : `Upload ${originals.length} for review`)
      : (zh ? `上传 ${originals.length} 份原件至资料库` : `Upload ${originals.length} originals to the Library`)}</button>}
    {notice && <p role="status">{notice}</p>}
    {!!pending.length && <p role="status">{zh ? `正在排队或上传 ${pending.length} 份文件，可在活动中心查看进度。` :
      `${pending.length} file(s) queued or uploading. Check the Activity Center for progress.`}</p>}
    {currentJobs.some(job => job.phase === "complete" && job.destination === "research_inbox") && <p role="status">{zh
      ? "私人 PDF 已保存，可从「待整理」打开。" : "Private PDFs saved. Open them from the research inbox."}</p>}
    {currentJobs.some(job => job.phase === "complete" && !job.destination) && <p role="status">{requiresReview
      ? (zh ? "已上传的投稿可在「我的投稿」查看审核进度。" : "Check My submissions for review status on uploaded files.")
      : (zh ? "上传成功的原件已加入资料库。" : "Successfully uploaded originals are now in the Library.")}</p>}
    {!!failed.length && <div role="alert" className="alert alert--error">
      {failed.some(job => !job.fileId) && <p>{zh ? "部分上传尚未确认。请在退出前重试，重启后可能需要重新选择原件。"
        : "Some uploads are unconfirmed. Retry before quitting. You may need to select the originals again after restarting."}</p>}
      <ul className="intake-selection">{failed.map(job => <li key={job.id}>
        <span><bdi>{uploadName(job)}</bdi> · {job.error}</span>
        <button type="button" className="button" disabled={offline || checking}
          onClick={() => uploadQueue?.retryJob(job)}>{zh ? "重试上传" : "Retry upload"}</button>
      </li>)}</ul>
    </div>}
    {api.v1Workstation && api.manuscripts && <BibliographyImportForm api={api.v1Workstation} files={selectedReferences}
      onFilesChange={remaining => setEntries(list => list.filter(item => item.kind !== "reference" || remaining.includes(item.file)))}
      projectId={project?.id ?? ""} zh={zh} onBusy={setBusy}
      projectPicker={<ProjectTarget api={api.manuscripts} selected={project} select={setProject} busy={busy} zh={zh}/>}/>}
    </div>
  </dialog>;
}
