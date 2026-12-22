import { HoldingPicker, useDefaultLibraryId } from "./holding-picker.tsx";
import { DirectManuscriptsDialog, ShareManuscriptDialog } from "./direct-manuscripts.tsx";
import { ManuscriptTabStrip, useManuscriptTabs } from "./manuscript-tabs.tsx";
import { writingSourceAction, writingSourceTarget } from "./writing-source-navigation.ts";
import { wordLayoutFallbacks } from "@academiccloud/compute-contracts/manuscript-page-layout";
import { MANUSCRIPT_STYLE_LABELS } from "./manuscript-editor-utils.ts";
import { ResearchProjectDirectory, ResearchProjectOverview, type ProjectSection } from "./research-project-directory.tsx";
import { WatchedBibliographyFolder } from "./watched-bibliography-folder.tsx";
import { BibliographySourceLink } from "./bibliography-source-link.tsx";
import { CollectionEvidenceLink } from "./collection-evidence-link.tsx";
import { importedWorkKey } from "../../backend/src/bibliography/import-identity.ts";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, type AcademicCloudApi, type LibraryHolding } from "./api.ts";
import type { Language } from "./i18n.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import type {
  AuthoredReview, ManuscriptDocumentV1,
  DocxImportFidelityReport,
  EvidenceKind,
  ManuscriptCitationStyle,
  ManuscriptDetailView, ManuscriptsApi, ManuscriptRevisionView,
  ProjectDetailResponse,
  ResearchProjectSummary,
} from "./manuscript-api.ts";
import { SharedProjectsPanel } from "./shared-projects.tsx";
import { ManuscriptEditor, DraftStorageWarning } from "./manuscript-editor.tsx";
import { clearStoredDraft, recoverableManuscriptDraft, writeStoredDraft, type StoredDraft } from "./manuscript-draft-recovery.ts";
import { TiptapWordEditor } from "./tiptap-word-editor.tsx";
import { ManuscriptWordOutput } from "./manuscript-word-output.tsx";
import { ProjectScholarlyDrawer } from "./v1-scholarly-drawers.tsx";
import type { V1WorkstationApi } from "./v1-workstation-api.ts";
import { desktopHost } from "./desktop-host.ts";
import { desktopCitationStyle, useDesktopPreference } from "./desktop-preference-state.ts";
import { ManuscriptRevisionList, type OpenSourcePageTarget } from "./manuscript-sidebar.tsx";
import { fileToBase64, groupProjectEvidence } from "./manuscript-editor-utils.ts";
import {
  exportSourcesToBibTex,
  exportSourcesToRis,
  parseBibliographyFile,
} from "./bibliography-interop.ts";

const evidenceLabels = {
  primary_quote: ["原始引文", "Primary quote"], translation: ["译文", "Translation"],
  secondary_argument: ["学界观点", "Secondary argument"], data_point: ["数据/年代", "Data point"],
  note: ["研究札记", "Research note"],
} satisfies Record<EvidenceKind, [string, string]>;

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
  const documentTabs = useManuscriptTabs(accountId, api.manuscripts, detail, activeManuscript, !researchHome);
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
      const next = pending ? { ...saved, content: pending.doc } : saved;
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
  const consumedDraftRequest = useRef(0);
  const manuscriptTitleInput = useRef<HTMLInputElement>(null);
  const [writingProjectRequest, setWritingProjectRequest] = useState(0);
  const [homeDraft, setHomeDraft] = useState({title:"",question:""});
  const [writingDraft, setWritingDraft] = useState({title:"",question:""});
  const {title:projectTitleDraft,question:projectQuestionDraft} = researchHome ? homeDraft : writingDraft;
  const setProjectDraft = researchHome ? setHomeDraft : setWritingDraft;
  const setProjectTitleDraft = (title:string) => setProjectDraft(draft=>({...draft,title}));
  const setProjectQuestionDraft = (question:string) => setProjectDraft(draft=>({...draft,question}));
  const [newMsTitle, setNewMsTitle] = useState("");
  const defaultCitationStyle = useDesktopPreference(`citations:${accountId ?? ""}`, "lishi_yanjiu");
  const [chosenCitationStyle, setNewMsStyle] = useState<ManuscriptCitationStyle | null>(null);
  const newMsStyle = chosenCitationStyle ?? (desktopHost()?.workstation ? desktopCitationStyle(defaultCitationStyle) : "lishi_yanjiu");
  const [removingSource,setRemovingSource]=useState<string|null>(null);
  const [filelessTitle, setFilelessTitle] = useState("");
  const [filelessAuthors, setFilelessAuthors] = useState("");
  const [filelessYear, setFilelessYear] = useState("");
  const [filelessPublisher, setFilelessPublisher] = useState("");
  const [evSourceId, setEvSourceId] = useState("");
  const [evKind, setEvKind] = useState<EvidenceKind>("primary_quote");
  const [evPage, setEvPage] = useState("");
  const [evOriginal, setEvOriginal] = useState("");
  const [evTranslation, setEvTranslation] = useState("");
  const [evAnalysis, setEvAnalysis] = useState("");

  const projectDraft = Boolean(projectTitleDraft || projectQuestionDraft || newMsTitle || filelessTitle || filelessAuthors || filelessYear || filelessPublisher || evPage || evOriginal || evTranslation || evAnalysis);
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
    setProjectTitleDraft(""); setProjectQuestionDraft(""); setNewMsTitle("");
    setFilelessTitle(""); setFilelessAuthors(""); setFilelessPublisher(""); setFilelessYear("");
    setEvOriginal(""); setEvPage(""); setEvTranslation(""); setEvAnalysis("");
    setShowProjectGuard(false);
  }

  const selectProject = useCallback((id: string | null) => {
    navigationRevision.current++;
    if (selectedProject.current !== id) {
      detailRequest.current++;
      setDetail(null);
      setEvSourceId("");
      setRemovingSource(null);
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
    }
  }

  useEffect(() => {
    if (newDraftRequest <= consumedDraftRequest.current || !manuscriptTitleInput.current) return;
    consumedDraftRequest.current = newDraftRequest;
    manuscriptTitleInput.current.focus();
  }, [newDraftRequest, activeManuscript?.id, projectTab, detail?.project.id]);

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
    if (missing) {
      selectProject(null);
    } else if (!researchHome && !current && list[0] && navigationRevision.current === requestedAt && !target?.projectId && !target?.manuscriptId) {
      selectProject(list[0].id);
    }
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
      try {
        window.sessionStorage?.setItem("academiccloud.writing.lastProjectId", selectedProjectId);
      } catch {
        // Ignore storage error
      }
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

  async function handleCreateManuscript(e: FormEvent) {
    e.preventDefault();
    if (!api.manuscripts || !selectedProjectId || !newMsTitle.trim()) return;
    const requestedAt = navigationRevision.current;
    setErrorMsg(null);
    try {
      const created = await api.manuscripts.createManuscript(selectedProjectId, {
        title: newMsTitle.trim(),
        citationStyle: newMsStyle,
      });
      setNewMsTitle("");
      await loadProjectDetail(selectedProjectId);
      if (navigationRevision.current === requestedAt && selectedProject.current === created.projectId) {
        if (researchHome && onOpenWriting) setCreatedDraft({ projectId: created.projectId, manuscriptId: created.id, requestedAt });
        else showManuscript(created);
      }
    } catch {
      setErrorMsg(zh ? "新建文稿失败。" : "Failed to create manuscript.");
    }
  }

  async function handleImportDocx(file: File | null) {
    if (!api.manuscripts || !selectedProjectId || !file || importingDocx) return;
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
      const res = await api.manuscripts.importDocx(selectedProjectId, {
        docxBase64,
        fallbackTitle: file.name.replace(/\.docx$/iu, ""),
        citationStyle: newMsStyle,
      });
      await loadProjectDetail(selectedProjectId);
      if (navigationRevision.current === requestedAt && selectedProject.current === res.manuscript.projectId) {
        setImportReport(res.fidelityReport);
        if (researchHome && onOpenWriting) setCreatedDraft({ projectId: res.manuscript.projectId, manuscriptId: res.manuscript.id, requestedAt });
        else showManuscript(res.manuscript);
      }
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
    setRemovingSource(null);
    try {
      await api.manuscripts.archiveSource(project,source);
      await loadProjectDetail(project);
    } catch {
      setErrorMsg(zh ? "未能移除此来源关联。" : "Could not remove the project source link.");
    }
  }

  async function handleImportBibFile(file: File | null) {
    if (!api.manuscripts || !selectedProjectId || !file || importingBib) return;
    if (file.size === 0 || file.size > 2 * 1024 * 1024) {
      setErrorMsg(zh ? "书目文件须在 1 字节至 2 MiB 之间（支持 .bib / .ris）。" : "Bibliography file must be between 1 byte and 2 MiB (.bib / .ris).");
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
      if (selectedProject.current === detail.project.id) selectProject(researchHome ? null : remaining[0]?.id ?? null);
    } catch {
      setErrorMsg(zh ? "归档研究项目失败，请稍后重试。" : "Failed to archive research project.");
    }
  }

  async function handleAddFileless(e: FormEvent) {
    e.preventDefault();
    if (!api.manuscripts || !selectedProjectId || !filelessTitle.trim()) return;
    setErrorMsg(null);
    try {
      const authors = filelessAuthors
        .split(/[,，;；]/u)
        .map((s) => s.trim())
        .filter(Boolean);
      await api.manuscripts.addFilelessSource(selectedProjectId, {
        bibliography: {
          title: filelessTitle.trim(),
          authors,
          year: filelessYear.trim() || null,
          publisher: filelessPublisher.trim() || null,
          itemType: "book",
        },
      });
      setFilelessTitle("");
      setFilelessAuthors("");
      setFilelessYear("");
      setFilelessPublisher("");
      await loadProjectDetail(selectedProjectId);
    } catch {
      setErrorMsg(zh ? "添加无文件书目失败。" : "Failed to add fileless bibliography entry.");
    }
  }

  async function handleAddEvidence(e: FormEvent) {
    e.preventDefault();
    if (!api.manuscripts || !selectedProjectId) return;
    if (!evOriginal.trim() && !evTranslation.trim() && !evAnalysis.trim()) return;
    setErrorMsg(null);
    try {
      const pageNum = evPage.trim() ? Number.parseInt(evPage.trim(), 10) : null;
      await api.manuscripts.createEvidence(selectedProjectId, {
        projectSourceId: evSourceId || null,
        evidenceKind: evKind,
        physicalPage: Number.isInteger(pageNum) && (pageNum ?? 0) >= 1 ? pageNum : null,
        originalText: evOriginal,
        translationText: evTranslation,
        analysisNote: evAnalysis,
      });
      setEvPage("");
      setEvOriginal("");
      setEvTranslation("");
      setEvAnalysis("");
      await loadProjectDetail(selectedProjectId);
    } catch {
      setErrorMsg(zh ? "添加证据卡片失败。" : "Failed to create evidence card.");
    }
  }

  const linkedFileIds = new Set(detail?.sources.map((s) => s.fileId).filter((id): id is string => Boolean(id)) ?? []);
  async function closeManuscriptTab(id: string) {
    if (id !== activeManuscript?.id) { navigationRevision.current++; documentTabs.remove(id); return; }
    if (!navigationGuard.current()) return;
    const index = documentTabs.items.findIndex(tab => tab.id === id);
    const neighbor = documentTabs.items[index + 1] ?? documentTabs.items[index - 1];
    if (neighbor) {
      if (!await openManuscript(neighbor.id, neighbor.projectId)) return;
    } else {
      selectProject(selectedProjectId);
      setProjectTab("manuscripts");
    }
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
      {!researchHome && <ManuscriptTabStrip tabs={documentTabs.items} {...(activeManuscript && { activeId: activeManuscript.id })} zh={zh}
        collaboration={accountId && api.scholarlyV2?.listDirectManuscripts && api.manuscripts?.shared && <>
          {activeManuscript && <button type="button" className="ms-directory-tab" onClick={event => {
            if (navigationGuard.current()) setCollaboration({trigger:event.currentTarget, draft:activeManuscript});
          }}>{zh ? "共享" : "Share"}</button>}
          <button type="button" className="ms-directory-tab" onClick={event => setCollaboration({trigger:event.currentTarget})}>
            {zh ? "协作稿" : "Shared manuscripts"}
          </button>
        </>}
        open={tab => { if (activeManuscript?.id !== tab.id) void openManuscript(tab.id, tab.projectId); }}
        close={id => void closeManuscriptTab(id)} directory={() => { if (navigationGuard.current()) { selectProject(selectedProjectId); setProjectTab("manuscripts"); } }} />}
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
                  <button type="button" onClick={() => { if (canLeaveWordEditor()) { setActiveManuscript(null); if (selectedProjectId) void loadProjectDetail(selectedProjectId); } }}>{zh ? "返回项目" : "Back to project"}</button>
                  {editorModeCommands}{outputCommands}
                </>}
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
                  if (tiptapSaveTimerRef.current !== null) window.clearTimeout(tiptapSaveTimerRef.current);
                  tiptapSaveTimerRef.current = window.setTimeout(() => {
                    tiptapSaveTimerRef.current = null;
                    flushTiptapSave();
                  }, 400);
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
              onBack={() => {
                setActiveManuscript(null);
                if (selectedProjectId) void loadProjectDetail(selectedProjectId);
              }}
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
      ) : (
        <div className={`ms-projects-layout${researchHome ? " ms-projects-layout--research" : ""}`}>
          {(!researchHome || !selectedProjectId) && <ResearchProjectDirectory key={researchHome ? "projects" : "writing"} api={api} projects={projects} selectedId={selectedProjectId}
            newProjectRequest={researchHome ? newProjectRequest : writingProjectRequest}
            onNewProjectOpened={researchHome ? onNewProjectOpened : () => setWritingProjectRequest(0)}
            loading={loading} home={researchHome} language={language} title={projectTitleDraft} question={projectQuestionDraft} setTitle={setProjectTitleDraft} setQuestion={setProjectQuestionDraft}
            onSelect={id => { if (!canLeaveProject()) return; selectProject(id); if (researchHome) setProjectTab("overview"); }}
            onCreate={handleCreateProject} onWriting={onOpenWriting} onSource={onOpenSourcePage} onReading={onOpenReadingWorkspace} />}
          {(!researchHome || selectedProjectId || (accountId && api.manuscripts?.shared)) && <section className="ms-project-main">
            {researchHome && selectedProjectId && <button type="button" className="button button--quiet project-directory-back"
              onClick={() => { if (!canLeaveProject()) return; selectProject(null); setProjectTab("overview"); }}>{zh ? "返回课题列表" : "Back to projects"}</button>}
            {!selectedProjectId && accountId && api.manuscripts?.shared && <SharedProjectsPanel key={accountId} account={accountId} api={api.manuscripts.shared} fullApi={api} zh={zh}
              {...(onOpenSourcePage && {onOpen:onOpenSourcePage})}/>}
            {!detail ? (researchHome ? (selectedProjectId && !errorMsg ? <p role="status">{zh ? "正在读取课题…" : "Loading project…"}</p> : null) :
              <div className="ms-empty-state">
                {selectedProjectId ? (!errorMsg && <p role="status">{zh ? "正在读取课题…" : "Loading project…"}</p>) : <>
                  <h2>{zh ? "选择或创建课题，开始写作" : "Choose or create a project to start writing"}</h2>
                  <p>{zh ? "从课题列表选择已有课题，或先创建一个课题。然后在“文稿”中选择“新建文稿”或“导入 Word (.docx)”。文稿会保存在所选课题下。" :
                    "Select a project from the list or create one. In Manuscripts, choose New draft or Import .docx. Your manuscript will be saved in that project."}</p>
                  <button type="button" className="button" onClick={() => setWritingProjectRequest(1)}>
                    {zh ? "填写新课题信息" : "Open new project form"}
                  </button>
                </>}
              </div>
            ) : (
              <>
                <header className="ms-project-header">
                  <div className="ms-mini-card-head">
                    <h2>{detail.project.title}</h2>
                    <button
                      type="button"
                      className="button button--small button--quiet"
                      onClick={() => void handleArchiveProject()}
                    >
                      {zh ? "归档项目" : "Archive project"}
                    </button>
                  </div>
                  {detail.project.researchQuestion && <p className="ms-muted-note">{detail.project.researchQuestion}</p>}
                  {detail.project.id===selectedProjectId && accountId && api.manuscripts?.shared &&
                    <SharedProjectsPanel key={accountId+":"+selectedProjectId} account={accountId} api={api.manuscripts.shared} fullApi={api} zh={zh}
                      project={{id:detail.project.id,title:detail.project.title,sources:detail.sources,cards:detail.evidence,
                        passage:{list:detail.manuscripts.filter(m=>!m.archivedAt),get:api.manuscripts.getManuscript}}} onOpen={onOpenSourcePage}/>}
                  <div className="ms-project-tabs" role="tablist" aria-label={zh ? "课题内容" : "Project contents"}>
                    {(["overview", "sources", "evidence", "manuscripts"] as const).map(section => <button type="button" role="tab" key={section}
                      aria-selected={projectTab === section} className={`ms-tab${projectTab === section ? " is-active" : ""}`} onClick={() => setProjectTab(section)}>
                      {{overview: zh ? "概览" : "Overview", sources: zh ? "文献" : "Sources", evidence: zh ? "笔记" : "Notes", manuscripts: zh ? "文稿" : "Manuscripts"}[section]}</button>)}
                  </div>
                </header>
                {projectTab === "overview" && <ResearchProjectOverview detail={detail} language={language} onTab={setProjectTab}
                  onDraft={id => void openManuscript(id, detail.project.id)} />}

                {projectTab === "manuscripts" && (
                  <div className="ms-section-body">
                    <form className="ms-row-form" onSubmit={(e) => void handleCreateManuscript(e)}>
                      <input
                        type="text"
                        ref={manuscriptTitleInput}
                        placeholder={zh ? "新文稿标题（如：元代站赤与欧亚驿传考）" : "New manuscript title"}
                        value={newMsTitle}
                        onChange={(e) => setNewMsTitle(e.target.value)}
                        required
                      />
                      <select value={newMsStyle} onChange={(e) => setNewMsStyle(e.target.value as ManuscriptCitationStyle)}>
                        <option value="lishi_yanjiu">{zh ? "《历史研究》" : "Lishi Yanjiu"}</option>
                        <option value="wenshizhe">{zh ? "《文史哲》" : "Wenshizhe"}</option>
                        <option value="gbt7714">GB/T 7714—2025</option>
                        <option value="chicago">Chicago</option>
                      </select>
                      <button type="submit" className="button">{zh ? "+ 新建文稿" : "+ New draft"}</button>
                      <label className="button button--quiet ms-upload-label" aria-busy={importingDocx}>
                        {importingDocx ? (zh ? "正在导入 Word…" : "Importing .docx…") : (zh ? "导入 Word (.docx)" : "Import .docx")}
                        <input
                          type="file"
                          accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                          disabled={importingDocx}
                          hidden
                          onChange={(e) => {
                            const f = e.target.files?.[0] ?? null;
                            e.target.value = "";
                            void handleImportDocx(f);
                          }}
                        />
                      </label>
                    </form>

                    <div className="ms-grid-cards">
                      {detail.manuscripts.length === 0 ? (
                        <p className="ms-muted-note">{zh ? "此项目尚无文稿，可直接新建或导入 .docx。" : "No manuscripts yet. Create one or import a .docx file."}</p>
                      ) : (
                        detail.manuscripts.map((m) => (
                          <article key={m.id} className="ms-card">
                            <div className="ms-mini-card-head">
                              <strong>{m.title}</strong>
                              <span className="ms-badge">{zh ? `修订 #${m.revision}` : `Rev #${m.revision}`}</span>
                            </div>
                            <p className="ms-mini-meta">
                              {zh ? `${m.wordCount} 字 · ${m.footnoteCount} 条注释` : `${m.wordCount} words · ${m.footnoteCount} notes`}
                            </p>
                            <button type="button" className="button" onClick={() => void openManuscript(m.id, selectedProjectId)}>
                              {zh ? "打开写作工作台" : "Open editor"}
                            </button>
                          </article>
                        ))
                      )}
                    </div>
                  </div>
                )}

                {projectTab === "sources" && (
                  <div className="ms-section-body">
                    {effectiveLibraryId && (
                      <div className="ms-library-linker">
                        <h4>{zh ? "添加课题文献" : "Add project sources"}</h4>
                        <HoldingPicker key={effectiveLibraryId} api={api} libraryId={effectiveLibraryId} zh={zh}
                          {...(availableHoldings && {available:availableHoldings})} linked={linkedFileIds}
                          onPick={choice => handleLinkHoldingById(choice.fileId)}/>
                      </div>
                    )}

                    {selectedProjectId && desktopHost()?.bibliographyFolder && <WatchedBibliographyFolder key={selectedProjectId}
                      projectId={selectedProjectId} bridge={desktopHost()!.bibliographyFolder!} zh={zh} onImport={loadProjectDetail}/>}
                    <form className="ms-fileless-form" onSubmit={(e) => void handleAddFileless(e)}>
                      <div className="ms-mini-card-head">
                        <h4>{zh ? "添加无文件书目与 Zotero / BibTeX / RIS 互操作" : "Add Fileless Entry & Zotero / BibTeX / RIS Interop"}</h4>
                        <div className="ms-mini-actions">
                          {v1Api && <button type="button" className="button button--quiet ms-mini-btn" onClick={() => setScholarlyDrawerTab("import")}>
                            {zh ? "导入网页采集 / CSL-JSON" : "Import web capture / CSL-JSON"}
                          </button>}
                          <label className="button button--quiet ms-upload-label ms-mini-btn" aria-busy={importingBib}>
                            {importingBib ? (zh ? "正在导入…" : "Importing…") : (zh ? "导入 BibTeX / RIS" : "Import .bib / .ris")}
                            <input
                              type="file"
                              accept=".bib,.ris,text/plain"
                              hidden
                              disabled={importingBib}
                              onChange={(e) => {
                                const f = e.target.files?.[0] ?? null;
                                e.target.value = "";
                                void handleImportBibFile(f);
                              }}
                            />
                          </label>
                          <button
                            type="button"
                            className="button button--quiet ms-mini-btn"
                            disabled={detail.sources.length === 0 || exportingBib}
                            onClick={() => void handleExportBibliographyFile("bibtex")}
                          >
                            {zh ? "导出 .bib" : "Export .bib"}
                          </button>
                          <button
                            type="button"
                            className="button button--quiet ms-mini-btn"
                            disabled={detail.sources.length === 0 || exportingBib}
                            onClick={() => void handleExportBibliographyFile("ris")}
                          >
                            {zh ? "导出 .ris" : "Export .ris"}
                          </button>
                        </div>
                      </div>
                      {bibNotice && <p className="ms-info-banner" role="status">{bibNotice}</p>}
                      <div className="ms-row-form">
                        <input type="text" placeholder={zh ? "题名*" : "Title*"} value={filelessTitle} onChange={(e) => setFilelessTitle(e.target.value)} required />
                        <input type="text" placeholder={zh ? "作者（逗号分隔）" : "Authors (comma-separated)"} value={filelessAuthors} onChange={(e) => setFilelessAuthors(e.target.value)} />
                        <input type="text" placeholder={zh ? "年份" : "Year"} value={filelessYear} onChange={(e) => setFilelessYear(e.target.value)} />
                        <input type="text" placeholder={zh ? "出版者 / 期刊" : "Publisher / Journal"} value={filelessPublisher} onChange={(e) => setFilelessPublisher(e.target.value)} />
                        <button type="submit" className="button">{zh ? "+ 添加书目" : "+ Add entry"}</button>
                      </div>
                    </form>

                    <div className="ms-grid-cards">
                      {detail.sources.map((src) => (
                        <article key={src.id} className="ms-card">
                          <div className="ms-mini-card-head">
                            <strong>{src.displayTitle}</strong>
                            <span className={`ms-badge ms-badge--${src.sourceStatus}`}>
                              {src.sourceStatus === "current"
                                ? zh ? "馆藏正常" : "Current"
                                : src.sourceStatus === "fileless"
                                  ? zh ? "无文件书目" : "Fileless"
                                  : src.sourceStatus === "source_changed"
                                    ? zh ? "源文件已更新" : "Changed"
                                    : zh ? "源不可用" : "Unavailable"}
                            </span>
                          </div>
                          <p className="ms-mini-meta">{[src.authors.join("、"), src.year].filter(Boolean).join(" · ") || (zh ? "未填作者/年代" : "No author/year")}</p>
                          {src.note && <details><summary>{zh ? "来源笔记" : "Source note"}</summary><p style={{ whiteSpace: "pre-wrap" }}>{src.note}</p></details>}
                          {removingSource===src.id ? <div className="ms-mini-actions">
                            <span>{zh?"移除后，引用及分享将无法通过这条关联打开资料。":"Citations and shares using this link will lose access to the material."}</span>
                            <button type="button" className="button button--quiet ms-mini-btn" onClick={()=>void removeSource(detail.project.id,src.id)}>{zh?"确认移除":"Confirm removal"}</button>
                            <button type="button" className="button button--quiet ms-mini-btn" onClick={()=>setRemovingSource(null)}>{zh?"取消":"Cancel"}</button>
                          </div> : <button type="button" className="button button--quiet ms-mini-btn" onClick={()=>setRemovingSource(src.id)}>{zh?"移除课题关联":"Remove project link"}</button>}
                          {src.kind === "fileless_bibliography" && src.sourceStatus === "fileless" &&
                            <BibliographySourceLink url={src.bibliography?.url} zh={zh} className="button button--quiet ms-mini-btn" />}
                          {onOpenSourcePage && src.fileId && src.sourceStatus === "current" && (
                            <div className="ms-mini-actions">
                              <button
                                type="button"
                                className="button button--quiet ms-mini-btn"
                                onClick={() => onOpenSourcePage({ resourceId: src.fileId!, sourceId: src.sourceId ?? "" })}
                              >
                                {zh ? "在阅读器中打开原件" : "Open in PDF Reader"}
                              </button>
                            </div>
                          )}
                        </article>
                      ))}
                    </div>
                  </div>
                )}

                {projectTab === "evidence" && (
                  <div className="ms-section-body">
                    <details key={detail.project.id} className="ms-evidence-add" open={detail.evidence.length === 0 || undefined}>
                      <summary>{zh ? "手动添加证据" : "Add evidence manually"}</summary>
                      <form className="ms-evidence-form" onSubmit={(e) => void handleAddEvidence(e)}>
                        <div className="ms-row-form">
                          <select value={evSourceId} onChange={(e) => setEvSourceId(e.target.value)}>
                            <option value="">{zh ? "关联文献（可选）" : "Linked source (optional)"}</option>
                            {detail.sources.map((s) => (
                              <option key={s.id} value={s.id}>{s.displayTitle}</option>
                            ))}
                          </select>
                          <select value={evKind} onChange={(e) => setEvKind(e.target.value as EvidenceKind)}>
                            {Object.entries(evidenceLabels).map(([kind, labels]) => <option key={kind} value={kind}>{labels[zh ? 0 : 1]}</option>)}
                          </select>
                          <input type="number" min={1} placeholder={zh ? "页码" : "Page #"} value={evPage} onChange={(e) => setEvPage(e.target.value)} />
                        </div>
                        <textarea rows={2} placeholder={zh ? "原文摘录…" : "Original quote…"} value={evOriginal} onChange={(e) => setEvOriginal(e.target.value)} />
                        <textarea rows={2} placeholder={zh ? "译文 / 现代汉语释读（选填）…" : "Translation (optional)…"} value={evTranslation} onChange={(e) => setEvTranslation(e.target.value)} />
                        <textarea rows={2} placeholder={zh ? "论证分析与使用意图（选填）…" : "Analysis note (optional)…"} value={evAnalysis} onChange={(e) => setEvAnalysis(e.target.value)} />
                        <button type="submit" className="button">{zh ? "+ 保存证据卡片" : "+ Save evidence card"}</button>
                      </form>
                    </details>

                    <div className="ms-grid-cards">
                      {groupProjectEvidence(detail.evidence).map(({ comparisonId, cards }) => (
                        <div key={comparisonId ?? cards[0]?.id} className={comparisonId ? "ms-evidence-comparison" : undefined}>
                          {comparisonId && <h4>{zh ? "版本对勘" : "Version comparison"}</h4>}
                          {cards.map(ev => {
                            const source = detail.sources.find(item => item.id === ev.projectSourceId);
                            const title = ev.sourceTitle || source?.displayTitle;
                            const locator = ev.locator ?? ev.mappedLocator;
                            const caption = title && (locator === title || locator?.startsWith(title + " "))
                              ? locator : [title, locator].filter(Boolean).join(" · ");
                            return <article key={ev.id} className="ms-card">
                              <div className="ms-mini-card-head">
                                <span className="ms-badge">{ev.collectionImage ? (zh ? "馆藏影像" : "Collection image") : evidenceLabels[ev.evidenceKind][zh ? 0 : 1]}</span>
                                {ev.physicalPage && <span className="ms-badge">{zh ? `第 ${ev.physicalPage} 页` : `p. ${ev.physicalPage}`}</span>}
                                {ev.comparisonTextBasis === "ocr" && <span className="ms-badge">{zh ? "OCR 文本" : "OCR text"}</span>}
                                {ev.collectionImage ? !source && <span className="ms-badge">{zh ? "来源已移除" : "Source removed"}</span> : <span className={`ms-badge ms-badge--${ev.sourceStatus}`}>{{
                                  current: zh ? "当前版本" : "Current version",
                                  fileless: zh ? "无关联原件" : "No linked file",
                                  source_changed: zh ? "版本已变" : "Version changed",
                                  unavailable: zh ? "不可用" : "Unavailable",
                                }[ev.sourceStatus]}</span>}
                              </div>
                              <p className="ms-mini-meta">{caption}</p>
                              {ev.originalText && <p className="ms-mini-quote">“{ev.originalText}”</p>}
                              {ev.translationText && <p className="ms-mini-meta">{zh ? "译：" : "Trans: "}{ev.translationText}</p>}
                              <CollectionEvidenceLink evidence={ev} source={source} zh={zh} />
                              {onOpenSourcePage && ev.fileId && ev.sourceStatus === "current" && (
                                <div className="ms-mini-actions">
                                  <button
                                    type="button"
                                    className="button button--quiet ms-mini-btn"
                                    onClick={() =>
                                      onOpenSourcePage(writingSourceTarget(ev.fileId!,ev.sourceId,ev.physicalPage))
                                    }
                                  >
                                    {writingSourceAction(ev.sourceId,ev.physicalPage,zh)}
                                  </button>
                                </div>
                              )}
                            </article>;
                          })}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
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
