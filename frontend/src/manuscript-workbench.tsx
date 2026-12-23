import { useDefaultLibraryId } from "./holding-picker.tsx";
import { EMPTY_FILELESS, EMPTY_NOTE, ProjectHead, ProjectNotes, ProjectSources } from "./project-page.tsx";
import { DirectManuscriptsDialog, ShareManuscriptDialog } from "./direct-manuscripts.tsx";
import { ManuscriptTabStrip, useManuscriptTabList, useManuscriptTabs, type ManuscriptTabList } from "./manuscript-tabs.tsx";
import { InTitleBar } from "./workbench-tabs-slot.tsx";
import { DraftList, NewDraftButtons, type DraftActions } from "./draft-list.tsx";
import { WritingHome } from "./writing-home.tsx";
import { wordLayoutFallbacks } from "@academiccloud/compute-contracts/manuscript-page-layout";
import { rememberWritingProject } from "./bibliography-project-target.tsx";
import { MANUSCRIPT_STYLE_LABELS } from "./manuscript-editor-utils.ts";
import { ResearchProjectDirectory, ResearchProjectOverview, type ProjectSection } from "./research-project-directory.tsx";
import { importedWorkKey } from "../../backend/src/bibliography/import-identity.ts";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { ApiError, type AcademicCloudApi, type LibraryHolding } from "./api.ts";
import type { Language } from "./i18n.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import type {
  AuthoredReview, ManuscriptDocumentV1,
  DocxImportFidelityReport,
  ManuscriptCitationStyle,
  ManuscriptDetailView, ManuscriptsApi, ManuscriptRevisionView,
  ProjectDetailResponse,
  ResearchProjectSummary,
} from "./manuscript-api.ts";
import { SharedProjectsPanel, type SharingView } from "./shared-projects.tsx";
import { ManuscriptEditor, DraftStorageWarning } from "./manuscript-editor.tsx";
import { clearStoredDraft, recoverableManuscriptDraft, writeStoredDraft, type StoredDraft } from "./manuscript-draft-recovery.ts";
import { TiptapWordEditor } from "./tiptap-word-editor.tsx";
import { ManuscriptWordOutput } from "./manuscript-word-output.tsx";
import { ProjectScholarlyDrawer } from "./v1-scholarly-drawers.tsx";
import type { V1WorkstationApi } from "./v1-workstation-api.ts";
import { desktopHost } from "./desktop-host.ts";
import { desktopCitationStyle, useDesktopPreference } from "./desktop-preference-state.ts";
import { ManuscriptRevisionList, type OpenSourcePageTarget } from "./manuscript-sidebar.tsx";
import { fileToBase64 } from "./manuscript-editor-utils.ts";
import {
  exportSourcesToBibTex,
  exportSourcesToRis,
  parseBibliographyFile,
} from "./bibliography-interop.ts";

export interface ManuscriptWorkbenchContext {
  readonly projectId: string | null;
  readonly projectTitle: string | null;
  readonly manuscriptId: string | null;
  readonly manuscriptTitle: string | null;
}

export interface ManuscriptWorkbenchProps {
  api: AcademicCloudApi;
  language: Language;
  accountId?: string;
  bibliographyRequest?: number;
  defaultLibraryId?: string | null;
  availableHoldings?: readonly LibraryHolding[];
  target?: { projectId?: string | null; manuscriptId?: string | null } | null;
  refreshRevision?: number;
  embedded?: boolean;
  researchHome?: boolean;
  researchHomeRevision?: number;
  newProjectRequest?: number;
  onNewProjectOpened?: (() => void) | undefined;
  newDraftRequest?: number;
  onNewDraftOpened?: (() => void) | undefined;
  /** Open drafts of the whole window; without it the workbench keeps its own. */
  tabList?: ManuscriptTabList | undefined;
  /** The frame shows the open drafts itself while another page covers the writing page. */
  tabsVisible?: boolean;
  /** Names or members of projects and drafts changed. */
  onResearchChanged?: (() => void) | undefined;
  onOpenWriting?: (target: { projectId: string; manuscriptId: string }) => void;
  onOpenReadingWorkspace?: () => void;
  compact?: boolean;
  onOpenSourcePage?: (target: OpenSourcePageTarget) => void;
  onContextChange?: (ctx: ManuscriptWorkbenchContext) => void;
  onRegisterNavigationGuard?: (guard: (() => boolean) | null) => void;
  onClose?: () => void;
  v1Api?: V1WorkstationApi;
}

export interface ManuscriptWorkbenchDialogProps extends Omit<ManuscriptWorkbenchProps, "embedded" | "onClose"> {
  onClose: () => void;
  returnFocus?: HTMLElement | null;
}

function WordImportNotice({ report, zh, close }: { report: DocxImportFidelityReport; zh: boolean; close: () => void }) {
  const { preserved: p, warnings } = report;
  const important = [wordLayoutFallbacks.paragraphRevisions, wordLayoutFallbacks.partialRevisions, wordLayoutFallbacks.revisions, wordLayoutFallbacks.comments, wordLayoutFallbacks.partialComments, wordLayoutFallbacks.reviewParagraphs, wordLayoutFallbacks.images, wordLayoutFallbacks.croppedPictures, wordLayoutFallbacks.figureLayout,
    wordLayoutFallbacks.fields, wordLayoutFallbacks.bookmarks, wordLayoutFallbacks.noteNumbers, wordLayoutFallbacks.headingNumbers, wordLayoutFallbacks.running, wordLayoutFallbacks.sections,
    wordLayoutFallbacks.symbols, wordLayoutFallbacks.lists, wordLayoutFallbacks.paper, wordLayoutFallbacks.languages, wordLayoutFallbacks.noteFonts,
    wordLayoutFallbacks.paragraphs, wordLayoutFallbacks.grid, wordLayoutFallbacks.rowPagination, wordLayoutFallbacks.researchSources];
  const visible = important.filter(item => warnings.includes(item.en));
  const details = [...new Set(warnings)].filter(message => !visible.some(item => item.en === message));
  const count = (n: number, item: string) => n + " " + item + (n === 1 ? "" : "s");
  const summary = zh
    ? `Word 导入报告：保留 ${p.headings} 个标题、${p.tablesOfContents ? `${p.tablesOfContents} 个目录、` : ""}${p.paragraphs} 段正文、${p.tables} 个表格、${p.figures ? `${p.figures} 张图片、` : ""}${p.footnotes} 条脚注${p.endnotes ? `、${p.endnotes} 条尾注` : ""}。`
    : `DOCX import report: preserved ${count(p.headings,"heading")}, ${p.tablesOfContents ? count(p.tablesOfContents,"table") + " of contents, " : ""}${count(p.paragraphs,"paragraph")}, ${count(p.tables,"table")}, ${p.figures ? count(p.figures,"picture") + ", " : ""}${count(p.footnotes,"footnote")}${p.endnotes ? ` and ${count(p.endnotes,"endnote")}` : ""}.`;
  const counts = summary + (p.revisions || p.comments ? (zh
      ? ` 已保留 ${p.revisions ?? 0} 条修订、${p.comments ?? 0} 条批注（含回复）。`
      : ` Retained ${count(p.revisions ?? 0,"revision")} and ${count(p.comments ?? 0,"comment")} (including replies).`) : "");
  return <div className="ms-banner ms-word-import no-print" role="status">
    <div>
      {visible.map(item => <div key={item.en}>{zh ? item.zh : item.en}</div>)}
      {details.length ? <details>
        <summary>{counts} {zh ? `查看 ${details.length} 项核对提示` : `Review details (${details.length})`}</summary>
        <ul>{details.map(message => <li key={message}>{zh
          ? Object.values(wordLayoutFallbacks).find(warning => warning.en === message)?.zh ?? message : message}</li>)}</ul>
      </details> : <span>{counts}</span>}
    </div>
    <button type="button" className="ms-fmt-btn" aria-label={zh ? "关闭导入报告" : "Dismiss import report"} onClick={close}>×</button>
  </div>;
}

function WordRevisionHistory({api,id,current,zh,disabled,onRestoreRevision}:{
  api:ManuscriptsApi;id:string;current:number;zh:boolean;disabled:boolean;onRestoreRevision:(revision:number)=>void;
}) {
  const [open,setOpen]=useState(false);
  const [rows,setRows]=useState<ManuscriptRevisionView[]|null>();
  useEffect(()=>{
    if (!open) return;
    const request=new AbortController();
    setRows(undefined);
    void api.listRevisions(id,request.signal).then(items=>{
      if (!request.signal.aborted) setRows(items.filter(r=>r.manuscriptId===id));
    },()=>{if (!request.signal.aborted) setRows(null);});
    return ()=>request.abort();
  },[open,api,id,current]);
  return <details onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>{zh ? "版本历史" : "Version history"}</summary>
    {open && (rows===undefined ? <p role="status">{zh ? "正在读取版本…" : "Loading versions…"}</p> :
      rows===null ? <p role="alert">{zh ? "未能读取版本。请收起后重新展开。" : "Could not load versions. Close and reopen to retry."}</p> :
      <ManuscriptRevisionList revisions={rows} {...{zh,current,disabled,onRestoreRevision}}/>)}
  </details>;
}

export function ManuscriptWorkbench(props: ManuscriptWorkbenchProps) {
  return <AccountManuscriptWorkbench key={props.accountId ?? ""} {...props} />;
}

function AccountManuscriptWorkbench({
  api,
  language,
  accountId,
  bibliographyRequest = 0,
  defaultLibraryId = null,
  availableHoldings,
  target = null,
  refreshRevision = 0,
  embedded = false,
  researchHome = false,
  researchHomeRevision = 0,
  newProjectRequest = 0,
  onNewProjectOpened,
  newDraftRequest = 0,
  onNewDraftOpened,
  tabList,
  tabsVisible = true,
  onResearchChanged,
  onOpenWriting,
  onOpenReadingWorkspace,
  compact = false,
  onOpenSourcePage,
  onContextChange,
  onRegisterNavigationGuard,
  onClose,
  v1Api,
}: ManuscriptWorkbenchProps) {
  const zh = language === "zh-CN";
  const [projects, setProjects] = useState<ResearchProjectSummary[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(target?.projectId ?? null);
  const selectedProject = useRef(selectedProjectId);
  const navigationRevision = useRef(0);
  const detailRequest = useRef(0);
  const [detail, setDetail] = useState<ProjectDetailResponse | null>(null);
  const [activeManuscript, setActiveManuscript] = useState<ManuscriptDetailView | null>(null);
  const ownTabs = useManuscriptTabList(tabList ? undefined : accountId);
  const tabs = tabList ?? ownTabs;
  const documentTabs = useManuscriptTabs(tabs, api.manuscripts, detail, activeManuscript, !researchHome);
  const [externalRevision, setExternalRevision] = useState(0);
  const preferredEditor = useRef<"structured" | "tiptap">(desktopHost() ? "tiptap" : "structured");
  const [wordEngineMode, setWordEngineMode] = useState(preferredEditor.current);
  const [initialDraft,setInitialDraft]=useState<StoredDraft|null>(null);
  function showManuscript(manuscript: ManuscriptDetailView, recovery:StoredDraft|null=null) {
    setInitialDraft(recovery);
    setWordEngineMode(recovery ? "structured" : preferredEditor.current);
    setActiveManuscript(manuscript);
  }
  const [scholarlyDrawerTab, setScholarlyDrawerTab] = useState<"memory" | "import" | null>(null);
  const tiptapSaveTimerRef = useRef<number | null>(null);
  const tiptapInFlightRef = useRef(false);
  const tiptapPendingDocRef = useRef<{id:string;doc:ManuscriptDocumentV1;authoredReview?:AuthoredReview} | null>(null);
  const tiptapMsRef = useRef<ManuscriptDetailView | null>(null);
  tiptapMsRef.current = activeManuscript;
  const [wordSaveState, setWordSaveState] = useState<"saved" | "pending" | "saving" | "failed">("saved");
  const [wordSaveError, setWordSaveError] = useState<string | null>(null);

  const [draftUnavailable, setDraftUnavailable] = useState(false);
  const draftWrite=useRef(0);
  async function storeWordDraft(ms: ManuscriptDetailView, edit: NonNullable<typeof tiptapPendingDocRef.current>, verify = false) {
    const sequence=++draftWrite.current;
    const stored = await writeStoredDraft(ms.id, {
      revision: ms.revision, savedAt: new Date().toISOString(), title: ms.title, citationStyle: ms.citationStyle,
      doc: edit.doc, ...(accountId && {accountId}), ...(accountId && edit.authoredReview && {authoredReview: edit.authoredReview}),
    }, verify);
    if (sequence!==draftWrite.current || tiptapMsRef.current?.id!==ms.id) return false;
    setDraftUnavailable(!stored);
    return stored;
  }

  const [restoringWord,setRestoringWord]=useState(false);
  async function restoreWordVersion(targetRevision:number) {
    const current=tiptapMsRef.current;
    if (!api.manuscripts || !current || current!==activeManuscript || !canLeaveWordEditor() ||
        targetRevision<1 || targetRevision>=current.revision || current.archivedAt || wordSaveState!=="saved" || initialDraft) return;
    tiptapInFlightRef.current=true;
    setRestoringWord(true);
    setWordSaveError(null);
    try {
      const restored=await api.manuscripts.restoreRevision(current.id,targetRevision,current.revision);
      if (restored.id!==current.id || restored.revision<=current.revision) throw new Error("unexpected_revision");
      if (tiptapMsRef.current!==current || tiptapPendingDocRef.current) return;
      tiptapMsRef.current=restored;
      setExternalRevision(value=>value+1);
      showManuscript(restored);
      setWordSaveState("saved");
      setWordSaveError(zh ? `已从第 ${targetRevision} 版恢复为第 ${restored.revision} 版` :
        `Restored revision ${targetRevision} as revision ${restored.revision}`);
    } catch {
      if (tiptapMsRef.current===current) setWordSaveError(zh ? "未能确认恢复结果，请重新打开文稿核对最新版本。" :
        "Could not confirm the restore. Reopen the manuscript to check its latest version.");
    } finally {
      tiptapInFlightRef.current=false;
      setRestoringWord(false);
    }
  }

  const flushTiptapSave = () => {
    const ms = tiptapMsRef.current;
    const edit = tiptapPendingDocRef.current;
    if (!ms || !edit || edit.id!==ms.id || !api.manuscripts || tiptapInFlightRef.current) return;
    if (tiptapSaveTimerRef.current !== null) {
      window.clearTimeout(tiptapSaveTimerRef.current);
      tiptapSaveTimerRef.current = null;
    }
    tiptapPendingDocRef.current = null;
    tiptapInFlightRef.current = true;
    setWordSaveState("saving");
    setWordSaveError(null);
    let failed = false;
    void api.manuscripts.updateManuscript(ms.id, {
      title: ms.title,
      citationStyle: ms.citationStyle,
      content: edit.doc,
      ...(accountId && {expectedAccountId: accountId}),
      ...(accountId && edit.authoredReview && {authoredReview: edit.authoredReview}),
      revision: ms.revision,
      changeSummary: "Word-mode edit",
    }).then((saved) => {
      // A response acknowledges only the document sent. Keep any typing that
      // arrived while that request was in flight, while advancing the CAS revision.
      if (tiptapMsRef.current?.id!==ms.id) return;
      if (saved.id!==ms.id) throw new Error("unexpected_manuscript");
      const pending = tiptapPendingDocRef.current;
      const next = pending ? { ...saved, content: pending.doc, title: tiptapMsRef.current.title, citationStyle: tiptapMsRef.current.citationStyle } : saved;
      if (saved.title !== savedName.current) { savedName.current = saved.title; researchChanged(); }
      if (pending) storeWordDraft(saved, pending);
      else void clearStoredDraft(ms.id,accountId);
      tiptapMsRef.current = next;
      // Only server documents may be compared against the recovery copy.
      setActiveManuscript(next);
      setWordSaveState(pending ? "pending" : "saved");
    }).catch((error: unknown) => {
      failed = true;
      if (tiptapMsRef.current?.id!==ms.id) return;
      tiptapPendingDocRef.current ??= edit;
      storeWordDraft(ms, tiptapPendingDocRef.current);
      setWordSaveState("failed");
      setWordSaveError(zh ? "文稿未保存。请重试或处理版本冲突。" : "Not saved. Retry or resolve the version conflict.");
      console.warn("Manuscript save failed", error instanceof Error ? error.name : "request_failed");
    }).finally(() => {
      tiptapInFlightRef.current = false;
      if (!failed && tiptapPendingDocRef.current) flushTiptapSave();
    });
  };

  // Re-read under the active account. A notification is only a hint, never a document payload.
  useEffect(() => {
    if (!activeManuscript || !api.manuscripts) return;
    let disposed = false;
    const refresh = () => {
      const current = tiptapMsRef.current;
      if (!current || tiptapPendingDocRef.current || tiptapInFlightRef.current) return;
      void api.manuscripts!.getManuscript(current.id).then(latest => {
        if (disposed || current !== tiptapMsRef.current || latest.id !== current.id || latest.revision <= current.revision ||
          tiptapPendingDocRef.current || tiptapInFlightRef.current || initialDraft ||
          (wordEngineMode === "structured" && !structuredGuard.current?.())) return;
        setExternalRevision(value => value + 1);
        setActiveManuscript(latest);
      }).catch(() => {
        if (!disposed) setErrorMsg(zh ? "无法刷新文稿，请重新打开。" : "Could not refresh the manuscript. Reopen it to check the latest version.");
      });
    };
    window.addEventListener("academiccloud:operation-committed", refresh);
    return () => { disposed = true; window.removeEventListener("academiccloud:operation-committed", refresh); };
  }, [activeManuscript, api.manuscripts, wordEngineMode, zh, initialDraft]);

  const savedName = useRef("");
  useLayoutEffect(() => { savedName.current = tiptapMsRef.current?.title ?? ""; }, [activeManuscript?.id]);
  function scheduleWordSave(delay: number) {
    if (tiptapSaveTimerRef.current !== null) window.clearTimeout(tiptapSaveTimerRef.current);
    tiptapSaveTimerRef.current = window.setTimeout(() => {
      tiptapSaveTimerRef.current = null;
      flushTiptapSave();
    }, delay);
  }
  /** The name and the citation style travel with the text, through the same saving and recovery. */
  function changeWordDraft(change: { title?: string; citationStyle?: ManuscriptCitationStyle }) {
    const ms = tiptapMsRef.current;
    if (!ms || initialDraft || restoringWord) return;
    const next = { ...ms, ...change };
    tiptapMsRef.current = next;
    setActiveManuscript(next);
    tiptapPendingDocRef.current ??= { id: ms.id, doc: ms.content };
    void storeWordDraft(next, tiptapPendingDocRef.current);
    setWordSaveState("pending");
    setWordSaveError(null);
    scheduleWordSave(700);
  }
  const canLeaveWordEditor = () => {
    if (!tiptapPendingDocRef.current && !tiptapInFlightRef.current) return true;
    setWordSaveError(zh ? "请等待文稿保存成功后再切换。保存失败时可重试。" : "Wait for the manuscript to save before switching. Retry if saving failed.");
    return false;
  };
  useEffect(() => {
    if (wordEngineMode !== "tiptap" || !activeManuscript) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!tiptapPendingDocRef.current && !tiptapInFlightRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [wordEngineMode, activeManuscript?.id]);
  useLayoutEffect(() => () => {
    tiptapMsRef.current = null;
    if (tiptapSaveTimerRef.current !== null) window.clearTimeout(tiptapSaveTimerRef.current);
  }, []);
  const [projectTab, setProjectTab] = useState<ProjectSection>(bibliographyRequest ? "sources" : researchHome ? "overview" : "manuscripts");
  useEffect(() => { if (bibliographyRequest) setProjectTab("sources"); }, [bibliographyRequest]);
  const [loading, setLoading] = useState(true);
  const [importingDocx, setImportingDocx] = useState(false);
  const [importingBib, setImportingBib] = useState(false);
  const [exportingBib, setExportingBib] = useState(false);
  const [bibNotice, setBibNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [importReport, setImportReport] = useState<DocxImportFidelityReport | null>(null);
  const effectiveLibraryId = useDefaultLibraryId(api,defaultLibraryId) ?? null;

  // Forms
  const [projectTitleDraft, setProjectTitleDraft] = useState("");
  const [projectQuestionDraft, setProjectQuestionDraft] = useState("");
  const defaultCitationStyle = useDesktopPreference(`citations:${accountId ?? ""}`, "lishi_yanjiu");
  const newMsStyle = desktopHost()?.workstation ? desktopCitationStyle(defaultCitationStyle) : "lishi_yanjiu";
  const [creatingDraft, setCreatingDraft] = useState(false);
  const [freshDraft, setFreshDraft] = useState<string | null>(null);
  const [draftsRevision, setDraftsRevision] = useState(0);
  const [opening, setOpening] = useState(!researchHome && !!target?.manuscriptId);
  const openingRequest = useRef(0);
  const [sharing, setSharing] = useState<SharingView>(null);
  const [fileless, setFileless] = useState(EMPTY_FILELESS);
  const [noteDraft, setNoteDraft] = useState(EMPTY_NOTE);

  const projectDraft = Boolean(projectTitleDraft || projectQuestionDraft || Object.values(fileless).some(Boolean)
    || noteDraft.page || noteDraft.original || noteDraft.translation || noteDraft.analysis);
  const [showProjectGuard, setShowProjectGuard] = useState(false);
  useLayoutEffect(() => { setShowProjectGuard(false); }, [researchHome]);
  const canLeaveProject = () => {
    if (!projectDraft && !importingDocx && !importingBib) return true;
    setShowProjectGuard(true);
    return false;
  };
  const structuredGuard = useRef<(() => boolean) | null>(null);
  const registerStructuredGuard = useCallback((guard: (() => boolean) | null) => { structuredGuard.current = guard; }, []);
  const navigationGuard = useRef<() => boolean>(() => true);
  navigationGuard.current = !activeManuscript ? canLeaveProject : wordEngineMode === "tiptap" ? canLeaveWordEditor : () => structuredGuard.current?.() ?? true;
  useLayoutEffect(() => {
    onRegisterNavigationGuard?.(() => navigationGuard.current());
    return () => onRegisterNavigationGuard?.(null);
  }, [onRegisterNavigationGuard]);
  useEffect(() => {
    if (!projectDraft || activeManuscript) return;
    const protect = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, [projectDraft, activeManuscript]);
  function discardProjectForm() {
    setProjectTitleDraft(""); setProjectQuestionDraft("");
    setFileless(EMPTY_FILELESS); setNoteDraft(EMPTY_NOTE);
    setShowProjectGuard(false);
  }

  const selectProject = useCallback((id: string | null) => {
    navigationRevision.current++;
    if (selectedProject.current !== id) {
      detailRequest.current++;
      setDetail(null);
      setNoteDraft(draft => ({ ...draft, sourceId: "" }));
      setSharing(null);
    }
    selectedProject.current = id;
    setSelectedProjectId(id);
    setActiveManuscript(null);
  }, []);

  async function openManuscript(manuscriptId: string, expectedProject: string | null) {
    if (!api.manuscripts) return;
    if (!navigationGuard.current()) return false;
    if (researchHome && expectedProject && onOpenWriting) {
      onOpenWriting({ projectId: expectedProject, manuscriptId });
      return;
    }
    const request = ++navigationRevision.current;
    const own = ++openingRequest.current;
    setOpening(true);
    setErrorMsg(null);
    try {
      const full = await api.manuscripts.getManuscript(manuscriptId);
      if (navigationRevision.current !== request || !navigationGuard.current()) return false;
      if (full.id !== manuscriptId || (expectedProject && full.projectId !== expectedProject)) throw new Error("manuscript_target_changed");
      if (full.archivedAt) { documentTabs.remove(manuscriptId); throw new Error("manuscript_archived"); }
      let recovery: StoredDraft | null;
      try {
        recovery=await recoverableManuscriptDraft(full,accountId);
      } catch {
        if (navigationRevision.current === request) setErrorMsg(zh
          ? "暂时无法读取本机恢复草稿。为避免覆盖未保存的修改，已暂停打开文稿。请检查本机存储后重新打开。"
          : "Could not check the local recovery draft. Opening stopped to protect unsaved edits. Check device storage and try opening again.");
        return false;
      }
      if (navigationRevision.current!==request || !navigationGuard.current()) return false;
      selectProject(full.projectId);
      showManuscript(full,recovery);
      return true;
    } catch (caught) {
      if (navigationRevision.current === request && caught instanceof ApiError && [403, 404].includes(caught.status)) documentTabs.remove(manuscriptId);
      if (navigationRevision.current === request) setErrorMsg(zh ? "打开文稿失败。" : "Failed to open manuscript.");
    } finally {
      if (openingRequest.current === own) setOpening(false);
    }
  }

  const followTarget = useEffectEvent((location: NonNullable<ManuscriptWorkbenchProps["target"]>) => {
    selectProject(location.projectId ?? null);
    if (location.manuscriptId) void openManuscript(location.manuscriptId, location.projectId ?? null);
  });
  useLayoutEffect(() => {
    if (researchHome) {
      selectProject(target?.projectId ?? null);
      setProjectTab("overview");
    } else if (target) {
      setProjectTab("manuscripts");
      followTarget(target);
    } else if (!bibliographyRequest) {
      setProjectTab("manuscripts");
    }
    return () => { navigationRevision.current++; };
  }, [target, researchHome, researchHomeRevision, selectProject]);

  useLayoutEffect(() => {
    const currentManuscript = activeManuscript?.projectId === selectedProjectId ? activeManuscript : null;
    onContextChange?.({
      projectId: selectedProjectId,
      projectTitle: detail?.project.id === selectedProjectId ? detail.project.title : null,
      manuscriptId: currentManuscript?.id ?? null,
      manuscriptTitle: currentManuscript?.title ?? null,
    });
  }, [activeManuscript?.projectId, activeManuscript?.id, activeManuscript?.title, detail?.project.id, detail?.project.title, onContextChange, selectedProjectId]);

  const acceptProjects = useEffectEvent((list: ResearchProjectSummary[], requestedAt: number) => {
    const current = selectedProject.current;
    const missing = current !== null && !list.some(project => project.id === current);
    if (missing && navigationRevision.current !== requestedAt) return;
    setProjects(list);
    if (missing) selectProject(null);
  });
  useEffect(() => {
    if (!api.manuscripts) return;
    const controller = new AbortController();
    const requestedAt = navigationRevision.current;
    setLoading(true);
    void api.manuscripts.listProjects(false, controller.signal).then(list => {
      if (!controller.signal.aborted) acceptProjects(list, requestedAt);
    }).catch(() => {
      if (!controller.signal.aborted) setErrorMsg(zh ? "无法加载研究项目列表。" : "Failed to load research projects.");
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [api.manuscripts, refreshRevision, zh]);

  const acceptProjectDetail = useCallback((next: ProjectDetailResponse) => {
    if (selectedProject.current !== next.project.id) return;
    detailRequest.current++;
    setDetail(next);
    setProjects(previous => previous.map(project => project.id === next.project.id ? next.project : project));
  }, []);

  const loadProjectDetail = useCallback(
    async (projectId: string) => {
      if (!api.manuscripts || selectedProject.current !== projectId) return;
      const request = ++detailRequest.current;
      try {
        const d = await api.manuscripts.getProjectDetail(projectId);
        if (detailRequest.current === request) acceptProjectDetail(d);
      } catch {
        if (detailRequest.current === request) setErrorMsg(zh ? "无法加载研究项目详情。" : "Failed to load project details.");
      }
    },
    [api.manuscripts, zh, acceptProjectDetail],
  );

  useEffect(() => {
    if (selectedProjectId) {
      void loadProjectDetail(selectedProjectId);
      rememberWritingProject(selectedProjectId);
    } else {
      setDetail(null);
    }
  }, [selectedProjectId, loadProjectDetail, refreshRevision]);

  useEffect(() => {
    if (!selectedProjectId) return;
    const refresh = () => { void loadProjectDetail(selectedProjectId); };
    window.addEventListener("academiccloud:operation-committed", refresh);
    return () => window.removeEventListener("academiccloud:operation-committed", refresh);
  }, [selectedProjectId, loadProjectDetail]);

  async function handleCreateProject(title: string, researchQuestion: string) {
    if (!api.manuscripts) return false;
    const requestedAt = ++navigationRevision.current;
    setErrorMsg(null);
    try {
      const created = await api.manuscripts.createProject({
        title, researchQuestion,
      });
      setProjects((prev) => [created, ...prev.filter(project => project.id !== created.id)]);
      onResearchChanged?.();
      if (navigationRevision.current === requestedAt) selectProject(created.id);
      return true;
    } catch {
      setErrorMsg(zh ? "创建研究项目失败。" : "Failed to create project.");
      return false;
    }
  }

  // The App guard must see the cleared title or completed import before routing to Writing.
  const [createdDraft, setCreatedDraft] = useState<{ projectId: string; manuscriptId: string; requestedAt: number } | null>(null);
  useEffect(() => {
    if (!createdDraft || importingDocx) return;
    setCreatedDraft(null);
    if (navigationRevision.current === createdDraft.requestedAt && selectedProject.current === createdDraft.projectId) {
      onOpenWriting?.({ projectId: createdDraft.projectId, manuscriptId: createdDraft.manuscriptId });
    }
  }, [createdDraft, importingDocx, onOpenWriting]);

  function researchChanged() {
    setDraftsRevision(value => value + 1);
    onResearchChanged?.();
  }

  /** The first draft needs no project of its own choosing: it gets one that can be renamed later. */
  async function draftProject(projectId: string | null) {
    if (projectId) return projectId;
    const created = await api.manuscripts!.createProject({ title: zh ? "我的文稿" : "My drafts", researchQuestion: "" });
    setProjects(previous => [created, ...previous]);
    return created.id;
  }

  function openNewDraft(draft: ManuscriptDetailView, requestedAt: number) {
    if (navigationRevision.current !== requestedAt) return;
    if (researchHome && onOpenWriting) setCreatedDraft({ projectId: draft.projectId, manuscriptId: draft.id, requestedAt });
    else { selectProject(draft.projectId); showManuscript(draft); }
  }

  async function handleCreateManuscript(projectId: string | null) {
    if (!api.manuscripts || creatingDraft || !navigationGuard.current()) return;
    const requestedAt = navigationRevision.current;
    setErrorMsg(null);
    setCreatingDraft(true);
    try {
      const created = await api.manuscripts.createManuscript(await draftProject(projectId), {
        title: zh ? "未命名文稿" : "Untitled draft",
        citationStyle: newMsStyle,
      });
      setFreshDraft(created.id);
      researchChanged();
      openNewDraft(created, requestedAt);
    } catch {
      setErrorMsg(zh ? "新建文稿失败，请稍后重试。" : "Could not create the draft. Try again.");
    } finally {
      setCreatingDraft(false);
    }
  }

  async function changeDraft(draft: { id: string; revision: number }, input: { title?: string; archived?: boolean }) {
    if (!api.manuscripts) return false;
    setErrorMsg(null);
    try {
      await api.manuscripts.updateManuscript(draft.id, { ...input, revision: draft.revision });
      if (input.archived) documentTabs.remove(draft.id);
      const title = input.title;
      if (title) tabs.setTabs(current => current.map(tab => tab.id === draft.id ? { ...tab, title } : tab));
      return true;
    } catch (error) {
      setErrorMsg(error instanceof ApiError && error.status === 409
        ? (zh ? "这份文稿刚刚有新的修改，列表已更新，请再试一次。" : "This draft has just changed. The list is up to date again, please retry.")
        : (zh ? "未能保存这项修改，请稍后重试。" : "Could not save the change. Try again."));
      return false;
    } finally {
      researchChanged();
      if (selectedProject.current) void loadProjectDetail(selectedProject.current);
    }
  }

  async function handleImportDocx(file: File, projectId: string | null) {
    if (!api.manuscripts || importingDocx || !navigationGuard.current()) return;
    const requestedAt = navigationRevision.current;
    setErrorMsg(null);
    setImportReport(null);
    if (file.size === 0 || file.size > 16 * 1024 * 1024) {
      setErrorMsg(
        zh
          ? "Word 文档大小须在 1 字节至 16 MiB 之间。"
          : "Word (.docx) file size must be between 1 byte and 16 MiB.",
      );
      return;
    }
    setImportingDocx(true);
    try {
      const docxBase64 = await fileToBase64(file);
      const res = await api.manuscripts.importDocx(await draftProject(projectId), {
        docxBase64,
        fallbackTitle: file.name.replace(/\.docx$/iu, ""),
        citationStyle: newMsStyle,
      });
      researchChanged();
      if (navigationRevision.current === requestedAt) setImportReport(res.fidelityReport);
      openNewDraft(res.manuscript, requestedAt);
    } catch (error) {
      if (error instanceof ApiError && error.code === "unsupported_note_layout") {
        setErrorMsg(zh ? "未导入文稿。表内注号、交叉引用或复杂注释可能丢失。原文件未改动，请用 Word 打开。" : "Import stopped to protect footnotes and endnotes. Table references, cross-references or complex notes may be lost. Open the unchanged original in Word.");
        return;
      }
      setErrorMsg(zh ? "导入 .docx 失败：请确认文件是标准未损坏的 Word 文档。" : "Failed to import .docx file.");
    } finally {
      setImportingDocx(false);
    }
  }

  async function handleLinkHoldingById(fileId: string) {
    if (!api.manuscripts || !selectedProjectId || !effectiveLibraryId || !fileId) return;
    setErrorMsg(null);
    try {
      await api.manuscripts.addLibrarySource(selectedProjectId, {
        libraryId: effectiveLibraryId,
        fileId,
      });
      await loadProjectDetail(selectedProjectId);
    } catch {
      setErrorMsg(zh ? "关联馆藏文献失败。" : "Failed to link Library holding.");
    }
  }

  async function removeSource(project:string,source:string) {
    if (!api.manuscripts) return;
    try {
      await api.manuscripts.archiveSource(project,source);
      await loadProjectDetail(project);
    } catch {
      setErrorMsg(zh ? "未能移除此来源关联。" : "Could not remove the project source link.");
    }
  }

  async function handleImportBibFile(file: File | null) {
    if (!api.manuscripts || !selectedProjectId || !file || importingBib) return;
    if (file.size === 0 || file.size > 8 * 1024 * 1024) {
      setErrorMsg(zh ? "请选择 8 MiB 以内的非空书目文件（.bib 或 .ris）。" : "Choose a non-empty bibliography file of up to 8 MiB (.bib / .ris).");
      return;
    }
    setImportingBib(true);
    setErrorMsg(null);
    setBibNotice(null);
    try {
      const text = await file.text();
      const { format, entries } = parseBibliographyFile(file.name, text);
      if (entries.length === 0) {
        setErrorMsg(zh ? "未从文件中解析出有效书目条目（请确认是标准的 BibTeX .bib 或 Zotero/EndNote RIS .ris 文件）。" : "No valid BibTeX or RIS entries found in the selected file.");
        return;
      }
      const currentProject = await api.manuscripts.getProjectDetail(selectedProjectId);
      const existingKeys = new Set(currentProject.sources.flatMap(source => source.bibliography ? [importedWorkKey(source.bibliography)] : []));
      let imported = 0;
      let skipped = 0;
      for (const entry of entries) {
        const key = importedWorkKey(entry);
        if (existingKeys.has(key)) {
          skipped += 1;
          continue;
        }
        await api.manuscripts.addFilelessSource(selectedProjectId, { bibliography: entry });
        existingKeys.add(key);
        imported += 1;
      }
      await loadProjectDetail(selectedProjectId);
      const fmtLabel = format === "bibtex" ? "BibTeX" : "RIS";
      setBibNotice(
        zh
          ? `已从 ${fmtLabel} 本机解析并导入 ${imported} 条书目${skipped > 0 ? `（跳过 ${skipped} 条重复项）` : ""}。`
          : `Imported ${imported} entries from ${fmtLabel}${skipped > 0 ? ` (${skipped} duplicates skipped)` : ""}.`,
      );
    } catch {
      setErrorMsg(zh ? "导入 BibTeX / RIS 书目失败，请检查文件编码（建议 UTF-8）。" : "Failed to import BibTeX / RIS bibliography file.");
    } finally {
      setImportingBib(false);
    }
  }

  async function handleExportBibliographyFile(format: "bibtex" | "ris") {
    if (!detail || detail.sources.length === 0 || exportingBib) return;
    setBibNotice(null);
    setErrorMsg(null);
    const save = desktopHost()?.saveProjectBibliography;
    if (save) {
      const label = format === "bibtex" ? "BibTeX" : "RIS";
      const denied = zh ? "当前账户无法导出本项目书目。" : "This account cannot export this project's bibliography.";
      if (!accountId) { setErrorMsg(denied); return; }
      setExportingBib(true);
      try {
        const result = await save({ projectId: detail.project.id, expectedAccountId: accountId, format });
        if (result.status === "saved") setBibNotice(zh ? `已保存 ${result.count} 条${label} 书目。` : `Saved ${result.count} entries as ${label}.`);
        else if (result.status === "cancelled") setBibNotice(zh ? "已取消保存书目。" : "Bibliography save cancelled.");
        else if (result.status === "exists") setErrorMsg(zh ? "文件已存在，请另选文件名。" : "File already exists. Choose a different name.");
        else if (result.status === "denied") setErrorMsg(denied);
        else if (result.status === "busy") setErrorMsg(zh ? "请先完成当前保存操作。" : "Finish the current save first.");
        else setErrorMsg(zh ? "书目保存失败。" : "Could not save the bibliography.");
      } catch {
        setErrorMsg(zh ? "书目保存失败。" : "Could not save the bibliography.");
      } finally {
        setExportingBib(false);
      }
      return;
    }
    const content = format === "bibtex" ? exportSourcesToBibTex(detail.sources) : exportSourcesToRis(detail.sources);
    const ext = format === "bibtex" ? "bib" : "ris";
    const mime = format === "bibtex" ? "application/x-bibtex;charset=utf-8" : "application/x-research-info-systems;charset=utf-8";
    const safeTitle = detail.project.title.replace(/[<>:"/\\|?*\x00-\x1f]/gu, "_").trim() || "bibliography";
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${safeTitle}.${ext}`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5_000);
    setBibNotice(
      zh
        ? `已请求下载 ${detail.sources.length} 条书目至 ${safeTitle}.${ext}。`
        : `Requested download of ${detail.sources.length} entries to ${safeTitle}.${ext}.`,
    );
  }

  async function handleChangeProject(input: { title?: string; researchQuestion?: string }) {
    if (!api.manuscripts || !detail) return;
    const { id, revision } = detail.project;
    setErrorMsg(null);
    setDetail(current => current?.project.id === id ? { ...current, project: { ...current.project, ...input } } : current);
    try {
      const saved = await api.manuscripts.updateProject(id, { ...input, revision });
      setProjects(current => current.map(project => project.id === id ? { ...project, ...saved } : project));
      onResearchChanged?.();
    } catch (error) {
      setErrorMsg(error instanceof ApiError && error.status === 409
        ? (zh ? "这个课题刚刚有新的修改，已载入最新内容，请再改一次。" : "This project has just changed. The latest version is shown, please edit it again.")
        : (zh ? "未能保存课题信息，请稍后重试。" : "Could not save the project. Try again."));
    } finally {
      if (selectedProject.current === id) await loadProjectDetail(id);
    }
  }

  async function handleArchiveProject() {
    if (!api.manuscripts || !detail || !canLeaveProject()) return;
    if (!window.confirm(zh ? `确定归档研究项目「${detail.project.title}」吗？归档后将从活动列表隐藏。` : `Archive research project "${detail.project.title}"?`)) {
      return;
    }
    setErrorMsg(null);
    try {
      await api.manuscripts.updateProject(detail.project.id, {
        archived: true,
        revision: detail.project.revision,
      });
      const remaining = projects.filter((p) => p.id !== detail.project.id);
      setProjects(remaining);
      onResearchChanged?.();
      if (selectedProject.current === detail.project.id) selectProject(null);
    } catch {
      setErrorMsg(zh ? "归档研究项目失败，请稍后重试。" : "Failed to archive research project.");
    }
  }

  async function handleAddFileless() {
    if (!api.manuscripts || !selectedProjectId || !fileless.title.trim()) return;
    setErrorMsg(null);
    try {
      const authors = fileless.authors
        .split(/[,，;；]/u)
        .map((s) => s.trim())
        .filter(Boolean);
      await api.manuscripts.addFilelessSource(selectedProjectId, {
        bibliography: {
          title: fileless.title.trim(),
          authors,
          year: fileless.year.trim() || null,
          publisher: fileless.publisher.trim() || null,
          itemType: "book",
        },
      });
      setFileless(EMPTY_FILELESS);
      await loadProjectDetail(selectedProjectId);
    } catch {
      setErrorMsg(zh ? "未能添加这条书目，内容已保留，请重试。" : "Could not add this reference. Your input is kept; try again.");
    }
  }

  async function handleAddNote() {
    if (!api.manuscripts || !selectedProjectId) return false;
    if (!noteDraft.original.trim() && !noteDraft.translation.trim() && !noteDraft.analysis.trim()) return false;
    setErrorMsg(null);
    try {
      const page = noteDraft.page.trim() ? Number.parseInt(noteDraft.page.trim(), 10) : null;
      await api.manuscripts.createEvidence(selectedProjectId, {
        projectSourceId: noteDraft.sourceId || null,
        evidenceKind: noteDraft.kind,
        physicalPage: Number.isInteger(page) && (page ?? 0) >= 1 ? page : null,
        originalText: noteDraft.original,
        translationText: noteDraft.translation,
        analysisNote: noteDraft.analysis,
      });
      setNoteDraft(draft => ({ ...EMPTY_NOTE, sourceId: draft.sourceId, kind: draft.kind }));
      await loadProjectDetail(selectedProjectId);
      return true;
    } catch {
      setErrorMsg(zh ? "未能保存这则笔记，内容已保留，请重试。" : "Could not save this note. Your input is kept; try again.");
      return false;
    }
  }

  async function closeManuscriptTab(id: string) {
    if (id !== activeManuscript?.id) { navigationRevision.current++; documentTabs.remove(id); return; }
    if (!navigationGuard.current()) return;
    const index = documentTabs.items.findIndex(tab => tab.id === id);
    const neighbor = documentTabs.items[index + 1] ?? documentTabs.items[index - 1];
    if (neighbor) {
      if (!await openManuscript(neighbor.id, neighbor.projectId)) return;
    } else selectProject(null);
    documentTabs.remove(id);
  }

  function chooseEditor(mode: "structured" | "tiptap") {
    if (mode === wordEngineMode || !navigationGuard.current()) return;
    if (mode === "tiptap" && activeManuscript && initialDraft) {
      setErrorMsg(zh ? "请先在文稿中恢复或清除未保存的草稿。" : "Recover or discard the unsaved draft before switching editors.");
      return;
    }
    setErrorMsg(null);
    preferredEditor.current = mode;
    setWordEngineMode(mode);
  }

  const [collaboration,setCollaboration] = useState<{ trigger: HTMLElement; draft?: ManuscriptDetailView } | null>(null);
  const canCollaborate = Boolean(accountId && api.scholarlyV2?.listDirectManuscripts && api.manuscripts?.shared);
  const draftActions: DraftActions = {
    open: draft => void openManuscript(draft.id, draft.projectId),
    rename: (draft, title) => changeDraft(draft, { title }),
    archive: (draft, archived) => changeDraft(draft, { archived }),
    share: canCollaborate ? (draft, trigger) => {
      void api.manuscripts!.getManuscript(draft.id).then(full => setCollaboration({ trigger, draft: full }))
        .catch(() => setErrorMsg(zh ? "暂时无法读取这份文稿，请稍后重试。" : "Could not read this draft. Try again."));
    } : undefined,
  };
  const editorModeCommands = <>
    <button type="button" className="ms-fmt-btn" aria-pressed={wordEngineMode === "structured"} onClick={() => chooseEditor("structured")}>{zh ? "结构化块编辑" : "Structured"}</button>
    <button type="button" className="ms-fmt-btn" aria-pressed={wordEngineMode === "tiptap"} onClick={() => chooseEditor("tiptap")}>{zh ? "Word 编辑" : "Word editor"}</button>
    {v1Api && <button type="button" className="ms-fmt-btn" onClick={() => setScholarlyDrawerTab("memory")}>{zh ? "课题工具" : "Project tools"}</button>}
  </>;

  return (
    <div className={embedded ? "ms-workbench-embedded" : "ms-workbench-surface"}>
      {!embedded && (
        <div className="ms-dialog-topbar no-print">
          <div className="ms-dialog-title">
            <strong>{zh ? "研究项目与写作工作台" : "Research Projects & Writing Workbench"}</strong>
            {detail && !activeManuscript && <span className="ms-muted-note">· {detail.project.title}</span>}
          </div>
          {onClose && (
            <button type="button" className="button button--quiet" onClick={onClose}>
              {zh ? "关闭" : "Close"}
            </button>
          )}
        </div>
      )}

      {!activeManuscript && showProjectGuard && (projectDraft || importingBib || importingDocx) && <div className="ms-banner" role="status">
        {importingBib || importingDocx ? (zh ? "正在导入课题资料。" : "Project materials are being imported.") : <>{zh ? "请先保存或放弃当前课题的草稿。" : "Save or discard the current project draft before leaving."}
          <button type="button" className="button button--quiet" onClick={discardProjectForm}>{zh ? "放弃草稿" : "Discard draft"}</button></>}
      </div>}
      {importReport && <WordImportNotice report={importReport} zh={zh} close={() => setImportReport(null)} />}

      {errorMsg && (
        <div className="ms-banner ms-banner--warn no-print" role="alert">
          {errorMsg}
        </div>
      )}

      {v1Api && scholarlyDrawerTab && selectedProjectId && detail?.project.id === selectedProjectId && (
        <ProjectScholarlyDrawer key={selectedProjectId} api={v1Api} projectId={selectedProjectId}
          manuscripts={detail.manuscripts} initialTab={scholarlyDrawerTab} open
          onClose={() => setScholarlyDrawerTab(null)} onImported={loadProjectDetail} zh={zh} />
      )}
      {accountId && collaboration && (collaboration.draft ?
        <ShareManuscriptDialog api={api} account={accountId} zh={zh} manuscript={collaboration.draft}
          returnFocus={collaboration.trigger} close={() => setCollaboration(null)}/> :
        <DirectManuscriptsDialog api={api} account={accountId} zh={zh} returnFocus={collaboration.trigger} close={() => setCollaboration(null)}/>)}
      {!researchHome && tabsVisible && <InTitleBar><ManuscriptTabStrip tabs={documentTabs.items} {...(activeManuscript && { activeId: activeManuscript.id })} zh={zh}
        open={tab => { if (activeManuscript?.id !== tab.id) void openManuscript(tab.id, tab.projectId); }}
        close={id => void closeManuscriptTab(id)}/></InTitleBar>}
      {activeManuscript && detail && !researchHome ? (
        <div inert={restoringWord} style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
          {wordEngineMode === "tiptap" ? (
            <ManuscriptWordOutput key={activeManuscript.id + ":" + externalRevision} manuscript={activeManuscript} api={api.manuscripts} zh={zh}
              saved={wordSaveState === "saved"} statusActions={<div className="tt-save-status" role="status">
                <span>{wordSaveError ?? (wordSaveState === "saving" ? (zh ? "正在保存…" : "Saving…") : wordSaveState === "pending" ? (zh ? "有未保存修改" : "Unsaved changes") : (zh ? "已保存" : "Saved"))}</span>
                {draftUnavailable && wordSaveState !== "saved" && <DraftStorageWarning zh={zh}/>}
                {(wordSaveState === "failed" || wordSaveState === "pending") && <button type="button" className="ms-fmt-btn" onClick={flushTiptapSave}>{zh ? "保存 / 重试" : "Save / Retry"}</button>}
                {wordSaveState === "failed" && <button type="button" className="ms-fmt-btn" onClick={() => {
                  const pending = tiptapPendingDocRef.current;
                  if (!api.manuscripts || !pending || tiptapInFlightRef.current) return;
                  if (tiptapSaveTimerRef.current !== null) { window.clearTimeout(tiptapSaveTimerRef.current); tiptapSaveTimerRef.current = null; }
                  void api.manuscripts.getManuscript(activeManuscript.id).then(async (latest) => {
                    if (pending !== tiptapPendingDocRef.current || tiptapInFlightRef.current ||
                        latest.id !== pending.id || tiptapMsRef.current !== activeManuscript ||
                        !await storeWordDraft(activeManuscript, pending, true)) return;
                    const recovery=await recoverableManuscriptDraft(latest,accountId);
                    if (pending!==tiptapPendingDocRef.current || tiptapInFlightRef.current || tiptapMsRef.current!==activeManuscript) return;
                    tiptapPendingDocRef.current = null;
                    tiptapMsRef.current = latest;
                    showManuscript(latest,recovery);
                    setWordSaveError(null);
                    setWordSaveState("saved");
                    setWordEngineMode("structured");
                  }).catch(() => setWordSaveError(zh ? "暂时无法读取最新版本，请重试。" : "Could not load the latest version. Try again."));
                }}>{zh ? "打开草稿恢复 / 处理冲突" : "Recover draft / Resolve conflict"}</button>}
              </div>}>
              {(outputCommands, saveStatus) => <TiptapWordEditor
                key={activeManuscript.id + ":" + externalRevision}
                citationContext={{ api, accountId, project: detail, style: activeManuscript.citationStyle,
                  defaultLibraryId: effectiveLibraryId, updateProject: acceptProjectDetail, reloadProject: loadProjectDetail }}
                documentCommands={<>
                  <button type="button" onClick={() => { if (canLeaveWordEditor()) { researchChanged(); selectProject(null); } }}>{zh ? "全部文稿" : "All drafts"}</button>
                  {editorModeCommands}{outputCommands}
                </>}
                onTitleChange={title => changeWordDraft({ title })}
                titleFocus={freshDraft === activeManuscript.id} onTitleFocused={() => setFreshDraft(null)}
                onCitationStyleChange={citationStyle => changeWordDraft({ citationStyle })}
                {...(canCollaborate && { onShare: (trigger: HTMLElement) => {
                  if (navigationGuard.current()) setCollaboration({ trigger, draft: activeManuscript });
                } })}
                revisionHistory={api.manuscripts && <WordRevisionHistory key={JSON.stringify([accountId,activeManuscript.id,activeManuscript.revision])}
                  api={api.manuscripts} id={activeManuscript.id} current={activeManuscript.revision} zh={zh}
                  disabled={wordSaveState!=="saved" || restoringWord} onRestoreRevision={rev=>void restoreWordVersion(rev)}/>}
                saveStatus={saveStatus}
                citationLabel={MANUSCRIPT_STYLE_LABELS[activeManuscript.citationStyle][zh ? "zh" : "en"]}
                manuscriptId={activeManuscript.id}
                assistantDocument={{revision:activeManuscript.revision,saved:wordSaveState==="saved" && !restoringWord,
                  restoreWordChange:(id,revision)=>{
                    if (id===activeManuscript.id && revision===activeManuscript.revision && !restoringWord)
                      void restoreWordVersion(revision-1);
                  },
                  projectId:activeManuscript.projectId,projectTitle:detail.project.title,libraryId:effectiveLibraryId,splitWriting:compact}}
                title={activeManuscript.title}
                document={activeManuscript.content}
                zh={zh}
                {...(v1Api ? { v1Api } : {})}
                authoredReview={accountId ? activeManuscript.authoredReview : undefined}
                onChange={(nextDoc, authoredReview) => {
                  if (tiptapMsRef.current?.id!==activeManuscript.id) return;
                  setActiveManuscript((prev) => (prev?.id===activeManuscript.id ? { ...prev, content: nextDoc } : prev));
                  tiptapPendingDocRef.current = {id:activeManuscript.id,doc:nextDoc,...(authoredReview && {authoredReview})};
                  storeWordDraft(activeManuscript, tiptapPendingDocRef.current);
                  setWordSaveState("pending");
                  setWordSaveError(null);
                  scheduleWordSave(400);
                }}
                {...(onOpenSourcePage && {onJumpToSource:onOpenSourcePage})}
              />}
            </ManuscriptWordOutput>
          ) : (
            <ManuscriptEditor
              key={activeManuscript.id + ":" + externalRevision}
              initialDraft={initialDraft} onDraftHandled={()=>setInitialDraft(null)}
              documentCommands={editorModeCommands}
              api={api}
              language={language}
              manuscript={activeManuscript}
              sources={detail.sources}
              evidence={detail.evidence}
              defaultLibraryId={effectiveLibraryId}
              compact={compact}
              onBack={() => { researchChanged(); selectProject(null); }}
              onUpdated={(updated, hasNewerEdits) => {
                if (hasNewerEdits) setActiveManuscript(updated);
                else showManuscript(updated);
              }}
              accountId={accountId}
              onProjectDataChanged={acceptProjectDetail}
              {...(onOpenSourcePage ? { onOpenSourcePage } : {})}
              onRegisterNavigationGuard={registerStructuredGuard}
            />
          )}
        </div>
      ) : !researchHome ? (opening || activeManuscript ? <p className="ms-opening" role="status">{zh ? "正在打开文稿…" : "Opening the draft…"}</p>
        : api.manuscripts && <WritingHome api={api.manuscripts} projects={projects} projectId={selectedProjectId} language={language}
          revision={draftsRevision + ":" + refreshRevision} busy={creatingDraft || loading} importing={importingDocx} actions={draftActions}
          request={loading ? 0 : newDraftRequest} onRequestHandled={onNewDraftOpened}
          onFilter={selectProject} onCreate={projectId => void handleCreateManuscript(projectId)} onImport={(file, projectId) => void handleImportDocx(file, projectId)}
          onShared={canCollaborate ? trigger => setCollaboration({ trigger }) : undefined}/>
      ) : (
        <div className="ms-projects-layout ms-projects-layout--research">
          {!selectedProjectId && <ResearchProjectDirectory api={api} projects={projects}
            newProjectRequest={newProjectRequest} onNewProjectOpened={onNewProjectOpened}
            loading={loading} language={language} title={projectTitleDraft} question={projectQuestionDraft} setTitle={setProjectTitleDraft} setQuestion={setProjectQuestionDraft}
            onSelect={id => { if (!canLeaveProject()) return; selectProject(id); setProjectTab("overview"); }}
            onCreate={handleCreateProject} onWriting={onOpenWriting} onSource={onOpenSourcePage} onReading={onOpenReadingWorkspace} />}
          {(selectedProjectId || (accountId && api.manuscripts?.shared)) && <section className="ms-project-main">
            {!selectedProjectId && accountId && api.manuscripts?.shared && <SharedProjectsPanel key={accountId} account={accountId} api={api.manuscripts.shared} fullApi={api} zh={zh}
              {...(onOpenSourcePage && {onOpen:onOpenSourcePage})}/>}
            {!detail ? (selectedProjectId && !errorMsg ? <p role="status">{zh ? "正在读取课题…" : "Loading project…"}</p> : null) : (
              <>
                <ProjectHead detail={detail} section={projectTab} language={language} onSection={setProjectTab}
                  onBack={() => { if (!canLeaveProject()) return; selectProject(null); setProjectTab("overview"); }}
                  onChange={input => void handleChangeProject(input)} onArchive={() => void handleArchiveProject()}
                  onTools={v1Api ? () => setScholarlyDrawerTab("memory") : undefined}
                  {...(accountId && api.manuscripts?.shared && { sharing, onSharing: setSharing })}>
                  {accountId && api.manuscripts?.shared && sharing &&
                    <SharedProjectsPanel key={accountId+":"+selectedProjectId} view={sharing} onView={setSharing} account={accountId} api={api.manuscripts.shared} fullApi={api} zh={zh}
                      project={{id:detail.project.id,title:detail.project.title,sources:detail.sources,cards:detail.evidence,
                        passage:{list:detail.manuscripts.filter(m=>!m.archivedAt),get:api.manuscripts.getManuscript}}} onOpen={onOpenSourcePage}/>}
                </ProjectHead>
                {projectTab === "overview" && <ResearchProjectOverview detail={detail} language={language} onTab={setProjectTab}
                  onDraft={id => void openManuscript(id, detail.project.id)} />}
                {projectTab === "manuscripts" && <section className="project-section">
                  <div className="project-tools"><span/>
                    <NewDraftButtons projects={projects} projectId={detail.project.id} language={language} busy={creatingDraft} importing={importingDocx}
                      onCreate={projectId => void handleCreateManuscript(projectId)} onImport={(file, projectId) => void handleImportDocx(file, projectId)}/></div>
                  {detail.manuscripts.length === 0
                    ? <p className="project-empty">{zh ? "这个课题还没有文稿。" : "This project has no drafts yet."}</p>
                    : <DraftList drafts={detail.manuscripts} language={language} actions={draftActions}/>}
                </section>}
                {projectTab === "sources" && <ProjectSources key={detail.project.id} api={api} v1Api={v1Api} detail={detail} libraryId={effectiveLibraryId}
                  available={availableHoldings} language={language} startAdding={bibliographyRequest > 0} fileless={fileless} onFileless={setFileless} onAddFileless={handleAddFileless}
                  onLink={handleLinkHoldingById} onRemove={source => removeSource(detail.project.id, source)}
                  onImportFile={file => void handleImportBibFile(file)} importing={importingBib}
                  onExport={format => void handleExportBibliographyFile(format)} exporting={exportingBib} notice={bibNotice}
                  onReload={loadProjectDetail} onOpen={onOpenSourcePage}/>}
                {projectTab === "evidence" && <ProjectNotes key={detail.project.id} detail={detail} language={language}
                  draft={noteDraft} onDraft={setNoteDraft} onAdd={handleAddNote} onOpen={onOpenSourcePage}/>}
              </>
            )}
          </section>}
        </div>
      )}
    </div>
  );
}

export function ManuscriptWorkbenchDialog({
  onClose,
  returnFocus = null,
  ...props
}: ManuscriptWorkbenchDialogProps) {
  const zh = props.language === "zh-CN";
  const dialogRef = useModalDialog(onClose, false, returnFocus);
  return (
    <dialog
      ref={dialogRef}
      className="ms-workbench-dialog"
      aria-label={zh ? "研究项目与写作工作台" : "Research Projects & Writing Workbench"}
    >
      <ManuscriptWorkbench {...props} embedded={false} onClose={onClose} />
    </dialog>
  );
}
