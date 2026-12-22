import { clearStoredDraft, writeStoredDraft, type StoredDraft } from "./manuscript-draft-recovery.ts";
import { formatNoteNumber, noteListStyle } from "@academiccloud/compute-contracts/manuscript-page-layout";
import { bindReviewCells, defaultAcademicAlignment, showManuscriptTitle, countDocumentStats, remapWordReview, validWordReview } from "@academiccloud/compute-contracts/manuscript-types";
import { academicEditorCss } from "./academic-editor-css.ts";
import { FigureDialog, FigurePreview } from "./manuscript-figure.tsx";
import { ManuscriptToc, TocDialog, tocDescription } from "./manuscript-toc.tsx";
import { useModalDialog } from "./use-modal-dialog.ts";
import { isImeKey } from "./ime-key.ts";
import { ManuscriptCommandMenu } from "./manuscript-command-menu.tsx";
import { manuscriptPrintInput, manuscriptSaveNotice, movedCommentNotice } from "./manuscript-print-input.ts";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from "react";
import { useAssistantBroker, usePublishAssistantContext } from "./assistant-context.tsx";
import { AssistantButton } from "./assistant-button.tsx";
import type { ReviewRange } from "../../backend/src/contracts/shared-manuscript-edits.ts";
import type {
  ManuscriptCitationStyle,
  ManuscriptDocumentV1,
  ManuscriptFootnoteSourceLink,
} from "../../backend/src/contracts/manuscripts.ts";
import { prepareProjectCitation, type CitationRequest } from "./manuscript-project-citation.ts";
import { useFootnoteSourceLink } from "./collection-evidence-link.tsx";
import { useProjectCitationCommand } from "./project-citation-command.ts";
import { StructuredFootnote } from "./structured-footnote.tsx";
import { writingSourceAction, writingSourceTarget } from "./writing-source-navigation.ts";
import { ApiError, type AcademicCloudApi } from "./api.ts";
import type { Language } from "./i18n.ts";
import type {
  EvidenceCardView,
  ManuscriptBibliographyResponse,
  ManuscriptDetailView,
  ManuscriptRevisionView,
  ProjectDetailResponse,
  ProjectSourceView,
} from "./manuscript-api.ts";
import {
  MANUSCRIPT_STYLE_LABELS,
  allDocumentFootnotes,
  appendFootnoteToBlock,
  applyLinkToRange,
  blockPlainText,
  blockFootnotes,
  validNoteOrder,
  createBlock,
  makeBlockId, protectEditedTables,
  ensureDocumentV1,
  extractOutline,
  listItemPlainTextOffset,
  reconcileAiReplacementIntoBlock,
  removeFootnoteFromDocument,
  replaceAllInDocument,
  toggleInlineStyleOnRange,
  updateFootnoteInDocument,
  updateFootnoteTexts,
} from "./manuscript-editor-utils.ts";
import { ManuscriptRichBlock } from "./manuscript-rich-block.tsx";
import { desktopHost, type DesktopManuscriptDraft } from "./desktop-host.ts";
import {
  ManuscriptRightSidebar,
  type SidebarTab,
  type OpenSourcePageTarget,
} from "./manuscript-sidebar.tsx";


interface CitationChange {
  id: string;
  number: string;
  original: string;
  replacement: string;
  endnote: boolean;
}

function CitationReview({changes, zh, busy, onClose, onApply}: {
  changes: CitationChange[]; zh: boolean; busy: boolean;
  onClose: () => void; onApply: (selection: CitationChange[]) => void;
}) {
  const ref = useModalDialog(onClose, busy);
  const [selected, setSelected] = useState(new Set<string>());
  const title = zh ? "核对关联注释" : "Review linked notes";
  return <dialog ref={ref} className="ms-picker-dialog no-print" aria-label={title} onKeyDown={event => event.stopPropagation()}>
    <div className="ms-dialog-topbar">
      <strong>{title}</strong>
      <button type="button" className="button button--quiet" disabled={busy} onClick={onClose}>{zh ? "取消" : "Cancel"}</button>
    </div>
    <div className="ms-picker-body">
      <span>{zh ? "勾选后将替换整条注释，包括补充说明和引文。未勾选的注释保持原样。"
        : "Each selection replaces the entire note, including commentary and quotations. Unchecked notes stay unchanged."}</span>
      {changes.length > 1 && <label><input type="checkbox" disabled={busy} checked={selected.size === changes.length}
        onChange={event => setSelected(new Set(event.target.checked ? changes.map(item => item.id) : []))} />
        {zh ? "全选" : "Select all"}</label>}
      {changes.map(item => <label key={item.id} className="ms-picker-source ms-citation-change">
        <strong><input type="checkbox" disabled={busy} checked={selected.has(item.id)} onChange={event => {
          const next = new Set(selected);
          if (event.target.checked) next.add(item.id); else next.delete(item.id);
          setSelected(next);
        }} />{item.endnote ? (zh ? "尾注" : "Endnote") : (zh ? "脚注" : "Footnote")} {item.number}</strong>
        <span dir="auto">{item.original}</span>
        <small>{zh ? "替换为" : "Replace with"}</small>
        <span dir="auto">{item.replacement}</span>
      </label>)}
    </div>
    <div className="ms-picker-actions ms-citation-actions">
      <button type="button" className="button" disabled={busy || selected.size === 0}
        onClick={() => onApply(changes.filter(item => selected.has(item.id)))}>
        {zh ? `替换选中的 ${selected.size} 条注释` : `Replace selected notes (${selected.size})`}
      </button>
    </div>
  </dialog>;
}

interface Props {
  initialDraft?: StoredDraft | null;
  onDraftHandled?: () => void;
  api?: AcademicCloudApi;
  saveOffline?: (revision: number, draft: DesktopManuscriptDraft) => Promise<ManuscriptDetailView | null>;
  language: Language;
  manuscript: ManuscriptDetailView;
  sources: ProjectSourceView[];
  evidence: EvidenceCardView[];
  defaultLibraryId?: string | null;
  compact?: boolean;
  documentCommands?: ReactNode;
  onBack: () => void;
  onUpdated: (updated: ManuscriptDetailView, hasNewerEdits?: boolean) => void;
  accountId?: string | undefined;
  onProjectDataChanged?: (project: ProjectDetailResponse) => void;
  onOpenSourcePage?: (target: OpenSourcePageTarget) => void;
  onRegisterNavigationGuard?: (guard: (() => boolean) | null) => void;
}

export function DraftStorageWarning({zh}: {zh: boolean}) {
  return <span role="alert">{zh ? "最新修改未能写入本机草稿。请勿关闭窗口，请重试保存或先复制修改。" :
    "Could not store your latest edits locally. Keep this window open and retry saving or copy your edits."}</span>;
}

export function ManuscriptEditor({
  initialDraft = null, onDraftHandled,
  api,
  saveOffline,
  language,
  manuscript,
  sources,
  evidence,
  defaultLibraryId = null,
  compact = false,
  documentCommands,
  onBack,
  onUpdated,
  accountId,
  onProjectDataChanged,
  onOpenSourcePage,
  onRegisterNavigationGuard,
}: Props) {
  const zh = language === "zh-CN";
  const desktop = desktopHost();
  const [title, setTitle] = useState(manuscript.title);
  const [citationStyle, setCitationStyle] = useState<ManuscriptCitationStyle>(manuscript.citationStyle);
  const [doc, setDoc] = useState<ManuscriptDocumentV1>(() => ensureDocumentV1(manuscript.content));
  const [undoStack, setUndoStack] = useState<ManuscriptDocumentV1[]>([]);
  const [redoStack, setRedoStack] = useState<ManuscriptDocumentV1[]>([]);
  const [inputResets,setInputResets] = useState(new Map<string,number>());
  const [revision, setRevision] = useState(manuscript.revision);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [autoSaveState, setAutoSaveState] = useState<"idle" | "saving" | "saved">("idle");
  const [offlineSaveFailed, setOfflineSaveFailed] = useState(false);
  const [cachingOffline, setCachingOffline] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [conflictDetected, setConflictDetected] = useState(false);
  const [activeBlockId, setActiveBlockId] = useState<string>(() => ensureDocumentV1(manuscript.content).blocks[0]?.id ?? "");
  const [citingEvidence, setCitingEvidence] = useState(false);
  const citationRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    setCitingEvidence(false);
    return () => { citationRequest.current?.abort(); citationRequest.current = null; };
  }, [manuscript.id, api?.manuscripts]);
  const [showOutline, setShowOutline] = useState(true);
  const [showRightPanel, setShowRightPanel] = useState(() => !window.matchMedia?.("(max-width: 900px)").matches);
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>(() =>
    sources.length === 0 && defaultLibraryId ? "library" : "sources");
  useProjectCitationCommand(manuscript.id, !saveOffline && api?.manuscripts ? () => {
    setSidebarTab(evidence.length ? "evidence" : sources.length || !defaultLibraryId ? "sources" : "library");
    setShowRightPanel(true);
  } : null);
  useEffect(() => { if (compact) setShowRightPanel(false); }, [compact]);
  useEffect(() => {
    const narrow = window.matchMedia?.("(max-width: 900px)");
    const onResize = (event: MediaQueryListEvent) => { if (event.matches) setShowRightPanel(false); };
    narrow?.addEventListener("change", onResize);
    return () => narrow?.removeEventListener("change", onResize);
  }, []);
  const [figurePanel, setFigurePanel] = useState<{id:string | null; manuscriptId:string} | null>(null);
  const currentFigure = doc.blocks.find(block => block.id === figurePanel?.id && block.type === "figure");
  const [tocPanel, setTocPanel] = useState<{id:string | null; manuscriptId:string} | null>(null);
  const currentToc = doc.blocks.find(block => block.id === tocPanel?.id);
  const [previewMode, setPreviewMode] = useState(false);
  const [showFindBar, setShowFindBar] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [replaceQuery, setReplaceQuery] = useState("");
  const [syncingNotes, setSyncingNotes] = useState(false);
  const [noteReview, setNoteReview] = useState<{doc: ManuscriptDocumentV1; style: ManuscriptCitationStyle; changes: CitationChange[]} | null>(null);
  const [editingFootnoteId, setEditingFootnoteId] = useState<string | null>(null);
  const [bibliography, setBibliography] = useState<ManuscriptBibliographyResponse | null>(null);
  const bibliographyByNote = useMemo(() => new Map(bibliography?.footnotes.map(item => [item.id, item])), [bibliography]);
  const [revisions, setRevisions] = useState<ManuscriptRevisionView[]>([]);
  const [draftState, setDraftState] = useState<"saving"|"stored"|"failed">("stored");
  const recoveredReview = useRef<StoredDraft["authoredReview"]>(undefined);
  const [recoverableDraft, setRecoverableDraft] = useState<StoredDraft | null>(initialDraft);
  const [showDraftCompare, setShowDraftCompare] = useState(false);
  const [exitBlockedBySaveFailure, setExitBlockedBySaveFailure] = useState(false);
  const blockRefs = useRef(new Map<string, HTMLElement>());
  const caretSelectionRef = useRef<{ blockId: string; start: number; end: number }>({ blockId: "", start: -1, end: -1 });
  const editSeqRef = useRef(0);
  const savedSeqRef = useRef(0);
  const revisionRef = useRef(manuscript.revision);
  const latestStateRef = useRef({ title, citationStyle, doc, activeBlockId });
  const activeSavePromiseRef = useRef<Promise<ManuscriptDetailView | null> | null>(null);
  latestStateRef.current = { title, citationStyle, doc, activeBlockId };

  const prevManuscriptIdRef = useRef(manuscript.id);

  useEffect(() => {
    if (prevManuscriptIdRef.current === manuscript.id) return;
    prevManuscriptIdRef.current = manuscript.id;
    recoveredReview.current = undefined;
    setDraftState("stored");
    setTitle(manuscript.title);
    setCitationStyle(manuscript.citationStyle);
    const nextDoc = ensureDocumentV1(manuscript.content);
    setDoc(nextDoc);
    setFigurePanel(null);
    setUndoStack([]);
    setRedoStack([]);
    revisionRef.current = manuscript.revision;
    setRevision(manuscript.revision);
    editSeqRef.current = 0;
    savedSeqRef.current = 0;
    setDirty(false);
    setAutoSaveState("idle");
    setConflictDetected(false);
    setExitBlockedBySaveFailure(false);
    setShowDraftCompare(false);
    setActiveBlockId(nextDoc.blocks[0]?.id ?? "");
    setRecoverableDraft(initialDraft);
  }, [manuscript.id, saveOffline]);

  function finishRecovery() {
    setRecoverableDraft(null);
    onDraftHandled?.();
  }

  // Persist crash-recovery local draft whenever unsaved edits exist
  useEffect(() => {
    if (!saveOffline && dirty && editSeqRef.current > savedSeqRef.current) {
      let current=true;
      setDraftState("saving");
      void writeStoredDraft(manuscript.id, {
        ...(accountId && {accountId}), ...(accountId && recoveredReview.current && {authoredReview: recoveredReview.current}),
        revision: revisionRef.current,
        savedAt: new Date().toISOString(),
        title,
        citationStyle,
        doc,
      }).then(ok=>{ if (current) setDraftState(ok ? "stored" : "failed"); });
      return ()=>{ current=false; };
    }
  }, [dirty, manuscript.id, title, citationStyle, doc, saveOffline, accountId]);

  const loadAux = useCallback(async () => {
    if (!api?.manuscripts) return;
    try {
      const [bib, revs] = await Promise.all([
        api.manuscripts.getBibliography(manuscript.id, citationStyle),
        api.manuscripts.listRevisions(manuscript.id),
      ]);
      setBibliography(bib);
      setRevisions(revs);
    } catch {
      // Keep local editor usable even if auxiliary metadata fetch fails transiently
    }
  }, [api?.manuscripts, manuscript.id, citationStyle]);

  useEffect(() => {
    void loadAux();
  }, [loadAux]);

  const stats = useMemo(() => countDocumentStats(doc), [doc.blocks]);
  const outline = useMemo(() => extractOutline(doc), [doc]);
  const allFootnotes = useMemo(() => allDocumentFootnotes(doc), [doc]);
  const externalSourceLink = useFootnoteSourceLink(manuscript.projectId, sources, evidence, zh);
  const footnoteIndexById = useMemo(() => {
    const index = new Map(allFootnotes.map(f => [f.id, formatNoteNumber(f.number,f.placement,doc.pageSettings)]));
    for (const note of doc.blocks.flatMap(blockFootnotes)) {
      if (note.referenceTo) index.set(note.id, note.lockedReferenceText ?? index.get(note.referenceTo) ?? "?");
    }
    return index;
  }, [allFootnotes, doc.blocks, doc.pageSettings]);
  const activeBlockIndex = useMemo(() => {
    const idx = doc.blocks.findIndex((b) => b.id === activeBlockId);
    return idx >= 0 ? idx : 0;
  }, [doc.blocks, activeBlockId]);
  const activeBlock = doc.blocks[activeBlockIndex] ?? doc.blocks[0];
  const assistant = useAssistantBroker();
  const writingAssistant = !!assistant?.available && !saveOffline;
  const [position,setPosition] = useState<{blocks:ManuscriptDocumentV1["blocks"];blockId:string;anchor:ReviewRange|null}>();
  function locate(blockId:string,anchor:ReviewRange|null) {
    if (anchor === null) caretSelectionRef.current = {blockId:"",start:-1,end:-1};
    if (writingAssistant) setPosition({blocks:doc.blocks,blockId,anchor});
  }
  // A recovered or edited text may have different offsets. Publish only a
  // location measured on this version, never the contents of a private draft.
  const anchor = position && position.blocks===doc.blocks && position.blockId===activeBlock?.id ? position.anchor : undefined;
  const wordPending = dirty || saving || conflictDetected || !!recoverableDraft || prevManuscriptIdRef.current!==manuscript.id;
  usePublishAssistantContext({
    module:"research",title,projectId:manuscript.projectId,projectTitle:manuscript.projectTitle,
    manuscriptId:manuscript.id,libraryId:defaultLibraryId ?? null,splitWriting:compact,wordPending,
    ...(anchor === null && {wordSelectionUnavailable:true}),
    ...(!wordPending && {word:{revision,...(activeBlock && {blockId:activeBlock.id,blockIndex:activeBlockIndex}),...(anchor && {anchor})}}),
  },20,writingAssistant);

  const markEdited = useCallback(() => {
    editSeqRef.current += 1;
    setDirty(true);
    setAutoSaveState("idle");
    setOfflineSaveFailed(false);
  }, []);

  const reviewWarning = zh ? "无法确定批注或修订的位置，已保留原文。请缩小修改范围后重试。"
    : "This edit would leave a comment or tracked change without a clear location. The original text was kept. Try a smaller edit.";
  const mutateDoc = useCallback(
    (updater: (prev: ManuscriptDocumentV1) => ManuscriptDocumentV1, inputId?: string) => {
      const prev = latestStateRef.current.doc;
      let next = protectEditedTables(prev,updater(prev));
      if (next === prev) return false;
      function reject(message:string) {
        // Native contenteditable input has already changed the DOM even though the document stays unchanged.
        if (inputId) setInputResets(resets => new Map(resets).set(inputId,(resets.get(inputId) ?? 0)+1));
        setStatusMessage(message);
        return false;
      }
      if (!validNoteOrder(next.blocks)) {
        return reject(zh ? "请先移除交叉引用，或将原注保留在引用之前。" : "Remove cross-references first or keep the original note before them.");
      }
      if (prev.wordReview) {
        const wordReview = remapWordReview(bindReviewCells(prev.wordReview,prev.blocks),next.blocks);
        if (!validWordReview(wordReview,next.blocks)) return reject(reviewWarning);
        next = {...next,wordReview};
        setStatusMessage(message => message === reviewWarning ? null : message);
      }
      latestStateRef.current = {...latestStateRef.current,doc:next};
      setDoc(next);
      setUndoStack(stack => [...stack.slice(-59),prev]);
      setRedoStack([]);
      markEdited();
      return true;
    },
    [markEdited, reviewWarning, zh],
  );

  const handleUndo = useCallback(() => {
    setUndoStack((stack) => {
      if (stack.length === 0) return stack;
      const previous = stack[stack.length - 1]!;
      setDoc((current) => {
        setRedoStack((r) => [...r.slice(-59), current]);
        return previous;
      });
      markEdited();
      setStatusMessage(null);
      return stack.slice(0, -1);
    });
  }, [markEdited]);

  const handleRedo = useCallback(() => {
    setRedoStack((stack) => {
      if (stack.length === 0) return stack;
      const next = stack[stack.length - 1]!;
      setDoc((current) => {
        setUndoStack((u) => [...u.slice(-59), current]);
        return next;
      });
      markEdited();
      setStatusMessage(null);
      return stack.slice(0, -1);
    });
  }, [markEdited]);

  const executeSingleSave = useCallback(
    async (changeSummary?: string, isAutoSave = false): Promise<ManuscriptDetailView | null> => {
      if (!saveOffline && !api?.manuscripts) return null;
      const capturedSeq = editSeqRef.current;
      const snap = latestStateRef.current;
      const baseRevision = revisionRef.current;
      setSaving(true);
      if (isAutoSave) setAutoSaveState("saving");
      else setStatusMessage(null);
      setConflictDetected(false);
      try {
        const draft = {
          title: snap.title.trim() || manuscript.title,
          citationStyle: snap.citationStyle,
          content: snap.doc,
        };
        const updated = saveOffline ? await saveOffline(baseRevision, draft) : await api?.manuscripts?.updateManuscript(manuscript.id, {
          ...draft,
          ...(accountId && {expectedAccountId: accountId}),
          ...(accountId && recoveredReview.current && {authoredReview: recoveredReview.current}),
          revision: baseRevision,
          changeSummary: changeSummary ?? (isAutoSave ? (zh ? "自动保存" : "Auto-save") : (zh ? "手动保存" : "Saved")),
          createRevisionSnapshot: !isAutoSave,
        });
        if (!updated) throw new Error("manuscript save unavailable");
        setOfflineSaveFailed(false);
        recoveredReview.current = undefined;
        revisionRef.current = updated.revision;
        setRevision(updated.revision);
        savedSeqRef.current = Math.max(savedSeqRef.current, capturedSeq);
        onUpdated(updated, editSeqRef.current !== capturedSeq);

        // CRITICAL: Only clear dirty & crash-recovery draft when NO newer edits arrived during flight!
        if (editSeqRef.current === capturedSeq) {
          setDirty(false);
          setAutoSaveState("saved");
          if (!saveOffline) void clearStoredDraft(manuscript.id,accountId);
          finishRecovery();
        } else {
          setDirty(true);
          setAutoSaveState("idle");
        }
        if (!isAutoSave) {
          setStatusMessage(saveOffline ? (zh ? "已保存到本机。" : "Saved on this device.") :
            (zh ? `已保存（修订 #${updated.revision}）` : `Saved (revision #${updated.revision})`));
        }
        void loadAux();
        return updated;
      } catch (error: unknown) {
        setAutoSaveState("idle");
        if (saveOffline) {
          setOfflineSaveFailed(true);
          setStatusMessage(zh ? "本机保存失败，当前修改仍在编辑器中。请重试保存。" : "Local save failed. Your edits are still in the editor. Save again to retry.");
        } else if (error instanceof ApiError && error.status === 409) {
          setConflictDetected(true);
          setStatusMessage(
            zh
              ? "检测到稿件在其他窗口被更新（版本冲突）。请先重新加载最新版本，或复制您的当前内容后再保存。"
              : "This manuscript was modified elsewhere (revision conflict). Reload the latest version before saving.",
          );
        } else if (!isAutoSave) {
          setStatusMessage(zh ? "保存失败，请检查网络或重试。" : "Failed to save manuscript. Check the connection and retry.");
        }
        return null;
      } finally {
        setSaving(false);
      }
    },
    [api?.manuscripts, loadAux, manuscript.id, manuscript.title, onUpdated, saveOffline, accountId, zh],
  );

  const saveManuscript = useCallback(
    async (changeSummary?: string, isAutoSave = false): Promise<ManuscriptDetailView | null> => {
      if (!saveOffline && !api?.manuscripts) return null;

      if (recoverableDraft) return null;
      // Serialize concurrent saves so manual Save / Ctrl+S / Export / Back NEVER drop edits!
      while (activeSavePromiseRef.current) {
        if (isAutoSave) return null;
        const pendingResult = await activeSavePromiseRef.current;
        if (editSeqRef.current <= savedSeqRef.current) {
          return pendingResult;
        }
        if (!pendingResult) return null;
      }

      // Track the complete flush, including its follow-up, so another explicit
      // action cannot mistake the first successful request for a fully saved draft.
      const promise = (async () => {
        let result = await executeSingleSave(changeSummary, isAutoSave);
        if (result && editSeqRef.current > savedSeqRef.current && !isAutoSave) {
          result = await executeSingleSave(changeSummary, false);
        }
        if (!isAutoSave && editSeqRef.current > savedSeqRef.current) {
          if (result) {
            setStatusMessage(zh ? "仍有新修改未保存，请再次保存后重试。" : "New edits remain unsaved. Save again before retrying.");
          }
          return null;
        }
        return result;
      })();
      activeSavePromiseRef.current = promise;
      try {
        return await promise;
      } finally {
        if (activeSavePromiseRef.current === promise) {
          activeSavePromiseRef.current = null;
        }
      }
    },
    [api?.manuscripts, executeSingleSave, saveOffline, zh, recoverableDraft],
  );

  // Parent renders can replace callbacks while the manuscript is idle. Only edits restart the timer.
  const flushAutoSave = useEffectEvent(() => { void saveManuscript(undefined, true); });
  const saveDelay = saveOffline ? 500 : 2500;
  useEffect(() => {
    if (!dirty || conflictDetected || saving || offlineSaveFailed) return;
    if (editSeqRef.current <= savedSeqRef.current) return;
    const timer = window.setTimeout(flushAutoSave, saveDelay);
    return () => window.clearTimeout(timer);
  }, [dirty, conflictDetected, saving, doc, title, citationStyle, revision, saveDelay, offlineSaveFailed, manuscript.id]);

  // Warn browser before closing tab with unsaved changes
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  useEffect(() => {
    if (!onRegisterNavigationGuard) return;
    onRegisterNavigationGuard(() => {
      if (!conflictDetected && editSeqRef.current === savedSeqRef.current && !activeSavePromiseRef.current) return true;
      setStatusMessage(zh ? "请保存文稿或解决版本冲突后再切换。" : "Save the manuscript or resolve its version conflict before switching.");
      return false;
    });
    return () => onRegisterNavigationGuard(null);
  }, [conflictDetected, onRegisterNavigationGuard, zh]);

  async function reloadLatest() {
    if (!api?.manuscripts) return;
    const requested = editSeqRef.current;
    const latest = await api.manuscripts.getManuscript(manuscript.id);
    if (latest.id !== manuscript.id || requested !== editSeqRef.current || activeSavePromiseRef.current) return;
    recoveredReview.current = undefined;
    setTitle(latest.title);
    setCitationStyle(latest.citationStyle);
    setDoc(ensureDocumentV1(latest.content));
    revisionRef.current = latest.revision;
    setRevision(latest.revision);
    editSeqRef.current = 0;
    savedSeqRef.current = 0;
    setDirty(false);
    setConflictDetected(false);
    void clearStoredDraft(manuscript.id,accountId);
    finishRecovery();
    onUpdated(latest);
    setStatusMessage(zh ? `已重新加载最新版本（修订 #${latest.revision}）` : `Reloaded revision #${latest.revision}`);
  }

  async function cacheOfflineManuscript() {
    if (!desktop?.manuscripts || cachingOffline) return;
    setCachingOffline(true);
    try {
      if ((dirty || activeSavePromiseRef.current) && !await saveManuscript()) return;
      const saved = await desktop.manuscripts.cache(manuscript.id);
      setStatusMessage(saved ? (zh ? "已保存离线副本，可从本机文稿打开。" : "Offline copy ready in Local manuscripts.") :
        (zh ? "未能保存离线副本，请检查连接和本机空间。" : "Couldn't keep an offline copy. Check the connection and local storage."));
    } catch {
      setStatusMessage(zh ? "保存离线副本失败，请重试。" : "Couldn't keep an offline copy. Try again.");
    } finally { setCachingOffline(false); }
  }

  async function handleExportDocx() {
    if (!desktop?.saveManuscriptDocx && !api?.manuscripts) return;
    setExporting(true);
    setStatusMessage(null);
    try {
      if (dirty || activeSavePromiseRef.current) {
        const saved = await saveManuscript(zh ? "导出 Word 前自动保存" : "Auto-save before .docx export");
        if (!saved) {
          setExporting(false);
          return;
        }
      }
      if (desktop?.saveManuscriptDocx) {
        const res = await desktop.saveManuscriptDocx(await manuscriptPrintInput({
          title, document: doc, manuscriptId: manuscript.id, manuscriptRevision: revisionRef.current, citationStyle,
        }, saveOffline ? undefined : api?.manuscripts));
        if (res.status === "saved") {
          setStatusMessage(manuscriptSaveNotice(doc, res.receipt, zh));
        } else if (res.status === "exists") {
          setStatusMessage(zh ? "此文件已存在，请选择另一个名称。" : "Choose a different name because the .docx file already exists.");
        } else if (res.status === "failed") {
          setStatusMessage(zh ? "导出 .docx 失败，请重试。" : "Failed to export .docx.");
        }
        return;
      }
      const res = await api!.manuscripts!.exportDocx(manuscript.id, { includeBibliography: true, style: citationStyle });
      const url = URL.createObjectURL(res.blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = res.filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5_000);
      setStatusMessage(
        (zh
          ? `已导出 Word 文档：${res.filename}`
          : `Exported Word document: ${res.filename}`) + movedCommentNotice(doc,zh),
      );
    } catch {
      setStatusMessage(zh ? "导出 .docx 失败，请重试。" : "Failed to export .docx.");
    } finally {
      setExporting(false);
    }
  }

  async function handleRestoreRevision(targetRev: number) {
    if (!api?.manuscripts) return;
    setSaving(true);
    try {
      const restored = await api.manuscripts.restoreRevision(manuscript.id, targetRev, revisionRef.current);
      setTitle(restored.title);
      setDoc(ensureDocumentV1(restored.content));
      revisionRef.current = restored.revision;
      setRevision(restored.revision);
      editSeqRef.current = 0;
      savedSeqRef.current = 0;
      setDirty(false);
      void clearStoredDraft(manuscript.id,accountId);
      finishRecovery();
      onUpdated(restored);
      setStatusMessage(zh ? `已从修订 #${targetRev} 恢复为修订 #${restored.revision}` : `Restored revision #${targetRev} as #${restored.revision}`);
      await loadAux();
    } catch {
      setStatusMessage(zh ? "恢复历史版本失败。" : "Failed to restore revision.");
    } finally {
      setSaving(false);
    }
  }

  function insertBlockAfterActive(kind: Parameters<typeof createBlock>[0], initialText = "") {
    insertAfterActive(createBlock(kind, initialText));
  }

  function insertAfterActive(newBlock: ManuscriptDocumentV1["blocks"][number]) {
    mutateDoc((prev) => {
      const idx = prev.blocks.findIndex((b) => b.id === activeBlockId);
      const next = [...prev.blocks];
      if (idx >= 0) next.splice(idx + 1, 0, newBlock);
      else next.push(newBlock);
      return { ...prev, blocks: next };
    });
    setActiveBlockId(newBlock.id);
  }

  function moveBlock(id: string, delta: -1 | 1) {
    mutateDoc((prev) => {
      const idx = prev.blocks.findIndex((b) => b.id === id);
      const target = idx + delta;
      if (idx < 0 || target < 0 || target >= prev.blocks.length) return prev;
      const next = [...prev.blocks];
      const [item] = next.splice(idx, 1);
      next.splice(target, 0, item!);
      return { ...prev, blocks: next };
    });
  }

  function deleteBlock(id: string) {
    mutateDoc((prev) => {
      const next = prev.blocks.filter((b) => b.id !== id);
      return { ...prev, blocks: next.length > 0 ? next : [createBlock("paragraph", "")] };
    });
  }

  function insertFootnote(text: string, sourceLink: ManuscriptFootnoteSourceLink | null = null) {
    const targetBlock =
      activeBlock && (activeBlock.type === "paragraph" || activeBlock.type === "heading" || activeBlock.type === "blockquote" || activeBlock.type === "list")
        ? activeBlock
        : doc.blocks.find((b) => b.type === "paragraph" || b.type === "blockquote");
    if (!targetBlock) {
      const p = createBlock("paragraph", "");
      mutateDoc((prev) => appendFootnoteToBlock({ ...prev, blocks: [...prev.blocks, p] }, p.id, text, sourceLink));
      setActiveBlockId(p.id);
      return;
    }
    const sel = caretSelectionRef.current;
    const offset = sel.blockId === targetBlock.id && sel.start >= 0 ? sel.end : undefined;
    mutateDoc((prev) => appendFootnoteToBlock(prev, targetBlock.id, text, sourceLink, offset));
  }

  async function insertProjectCitation(request: CitationRequest) {
    if (!api?.manuscripts || citationRequest.current || !activeBlockId) return;
    const controller = new AbortController();
    citationRequest.current = controller;
    const anchor = caretSelectionRef.current;
    setCitingEvidence(true);
    try {
      const result = await prepareProjectCitation(api, manuscript.projectId, citationStyle, request, zh, controller.signal, accountId, onProjectDataChanged);
      if (controller.signal.aborted) return;
      if (!result) {
        setStatusMessage(zh ? "已加入课题。" : "Added to project.");
        return;
      }
      const latest = latestStateRef.current;
      const caret = caretSelectionRef.current;
      if (latest.doc.blocks !== doc.blocks || latest.activeBlockId !== activeBlockId || latest.citationStyle !== citationStyle ||
          caret.blockId !== anchor.blockId || caret.start !== anchor.start || caret.end !== anchor.end) {
        setStatusMessage(zh ? "文稿或插入位置已变化，请在当前位置重新插入。" : "The draft or cursor changed. Insert again at the current position.");
        return;
      }
      if ("note" in result) {
        insertFootnote(result.note.text, result.note.sourceLink);
        setStatusMessage(zh ? "已插入脚注。" : "Inserted the footnote.");
        return;
      }
      const { blocks } = result;
      mutateDoc(previous => {
        const at = previous.blocks.findIndex(block => block.id === activeBlockId);
        if (at < 0) return previous;
        return {...previous, blocks:[...previous.blocks.slice(0, at + 1), ...blocks, ...previous.blocks.slice(at + 1)]};
      });
      setActiveBlockId(blocks.at(-1)!.id);
      const linked = blocks.every(block => block.type === "blockquote" && block.children.some(run => run.type === "footnote" && run.sourceLink));
      setStatusMessage(linked ? (zh ? `已插入 ${blocks.length} 段原引及对应出处。` : `Inserted ${blocks.length} source-linked quotations.`)
        : (zh ? "已插入笔记内容。" : "Inserted the note text."));
    } catch (error) {
      if (!controller.signal.aborted) setStatusMessage(error instanceof Error && error.message === "capture_failed"
        ? (zh ? "证据保存失败，请重试。" : "Could not save the excerpt. Try again.")
        : (zh ? "暂时无法核实课题资料，请刷新后重试。" : "Could not verify the project material. Refresh and try again."));
    } finally {
      if (citationRequest.current === controller) { citationRequest.current = null; setCitingEvidence(false); }
    }
  }

  async function handleSyncFootnotesToStyle(selection?: CitationChange[]) {
    if (!api?.manuscripts || syncingNotes) return;
    const id = manuscript.id;
    setSyncingNotes(true);
    try {
      if (dirty || activeSavePromiseRef.current) {
        const saved = await saveManuscript(zh ? "同步脚注格式前自动保存" : "Auto-save before syncing footnotes", false);
        if (!saved) return;
      }
      const bib = await api.manuscripts.getBibliography(id, citationStyle);
      if (prevManuscriptIdRef.current !== id) return;
      if (latestStateRef.current.doc !== doc || latestStateRef.current.citationStyle !== citationStyle || bib.style !== citationStyle)
        throw new Error("draft_changed");
      setBibliography(bib);
      const byId = new Map(bib.footnotes.map(item => [item.id, item]));
      const changes: CitationChange[] = [];
      let skipped = 0;
      for (const note of allFootnotes) {
        if (!note.sourceLink?.fileId && !note.sourceLink?.projectSourceId) continue;
        const item = byId.get(note.id);
        const replacement = item?.renderedCitation?.trim();
        if (!item || !replacement || note.layout || item.text !== note.text ||
            (item.sourceStatus !== "current" && item.sourceStatus !== "fileless")) {
          skipped++;
          continue;
        }
        if (replacement !== note.text) changes.push({ id:note.id, number:formatNoteNumber(note.number,note.placement,doc.pageSettings), original:note.text,
          replacement, endnote:note.placement === "endnote" });
      }
      if (!selection) {
        if (!changes.length) {
          setStatusMessage(skipped ? (zh ? "没有可替换的注释。已保留复杂排版或无法核实的注释。" : "No replacements available. Structured or unverified notes were kept.")
            : (zh ? "关联注释已符合当前引文规范。" : "Linked citations match the active style."));
          return;
        }
        setNoteReview({doc, style:citationStyle, changes});
        return;
      }
      // Do not apply an old preview after a change of edition, authorization, or note text.
      const fresh = new Map(changes.map(item => [item.id, item]));
      const replacements = new Map<string, string>();
      for (const chosen of selection) {
        const item = fresh.get(chosen.id);
        if (!item || item.original !== chosen.original || item.replacement !== chosen.replacement) throw new Error("source_changed");
        replacements.set(item.id, item.replacement);
      }
      mutateDoc(prev => prev === doc ? updateFootnoteTexts(prev, replacements) : prev);
      setStatusMessage(zh ? `已更新 ${selection.length} 条注释。` : selection.length === 1 ? "Updated one note." : `Updated ${selection.length} notes.`);
    } catch {
      setStatusMessage(zh ? "无法核对文稿或出处，未替换注释。请刷新后重试。" : "Could not verify the draft or sources. No notes were replaced. Refresh and try again.");
    } finally {
      if (selection) setNoteReview(null);
      setSyncingNotes(false);
    }
  }

  function toggleInlineStyle(flag: "bold" | "italic" | "underline") {
    if (!activeBlock || (activeBlock.type !== "paragraph" && activeBlock.type !== "heading" && activeBlock.type !== "blockquote")) return;
    const sel = caretSelectionRef.current;
    const start = sel.blockId === activeBlock.id ? sel.start : -1;
    const end = sel.blockId === activeBlock.id ? sel.end : -1;
    mutateDoc((prev) => ({
      ...prev,
      blocks: prev.blocks.map((b) => (b.id === activeBlock.id ? toggleInlineStyleOnRange(b, start, end, flag) : b)),
    }));
  }

  function setBlockAlign(align: "left" | "center" | "right" | "justify") {
    if (!activeBlock || (activeBlock.type !== "paragraph" && activeBlock.type !== "heading")) return;
    mutateDoc((prev) => ({
      ...prev,
      blocks: prev.blocks.map((b) =>
        b.id === activeBlock.id && (b.type === "paragraph" || b.type === "heading")
          ? { ...b, align }
          : b,
      ),
    }));
  }

  function toggleFirstLineIndent() {
    if (!activeBlock || activeBlock.type !== "paragraph") return;
    mutateDoc((prev) => ({
      ...prev,
      blocks: prev.blocks.map((b) =>
        b.id === activeBlock.id && b.type === "paragraph"
          ? { ...b, firstLineIndent: !b.firstLineIndent }
          : b,
      ),
    }));
  }

  function handleInsertLink() {
    if (!activeBlock || (activeBlock.type !== "paragraph" && activeBlock.type !== "heading" && activeBlock.type !== "blockquote")) return;
    const sel = caretSelectionRef.current;
    if (sel.blockId !== activeBlock.id || sel.start < 0 || sel.end <= sel.start) {
      setStatusMessage(zh ? "请先在段落中选中要添加超链接的文字。" : "Select text in a paragraph first to add a hyperlink.");
      return;
    }
    const url = window.prompt(zh ? "输入超链接地址（仅支持 https:// 或 http://，留空可移除链接）：" : "Enter hyperlink URL (https:// or http://; leave empty to remove):", "https://");
    if (url === null) return;
    const trimmed = url.trim();
    if (trimmed && !/^https?:\/\//iu.test(trimmed)) {
      setStatusMessage(zh ? "链接必须以 https:// 或 http:// 开头。" : "Hyperlink must start with https:// or http://.");
      return;
    }
    mutateDoc((prev) => ({
      ...prev,
      blocks: prev.blocks.map((b) => (b.id === activeBlock.id ? applyLinkToRange(b, sel.start, sel.end, trimmed || null) : b)),
    }));
  }

  async function handlePrintPdf() {
    if (dirty || activeSavePromiseRef.current) {
      const saved = await saveManuscript(zh ? "打印 PDF 前自动保存" : "Auto-save before Print/PDF", false);
      if (!saved) return;
    }
    if (desktop) {
      try {
        const raw = await desktop.saveManuscriptPdf(await manuscriptPrintInput({
          title, document: doc, manuscriptId: manuscript.id, manuscriptRevision: revisionRef.current, citationStyle,
        }, saveOffline ? undefined : api?.manuscripts));
        const status = typeof raw === "string" ? raw : raw.status;
        const receipt = typeof raw === "string" ? null : raw.status === "saved" ? raw.receipt : null;
        if (status === "saved") {
          if (receipt) {
            setStatusMessage(manuscriptSaveNotice(doc, receipt, zh));
          } else {
            setStatusMessage(zh ? "已保存 PDF。" : "PDF saved.");
          }
        } else if (status === "exists") {
          setStatusMessage(zh ? "此文件已存在，请选择另一个名称。" : "Choose a different name because the PDF already exists.");
        } else if (status === "failed") {
          setStatusMessage(zh ? "PDF 保存失败，请重试。" : "Could not save the PDF. Try again.");
        }
        return;
      } catch {
        setStatusMessage(zh ? "PDF 保存失败，请重试。" : "Could not save the PDF. Try again.");
        return;
      }
    }
    if (api?.manuscripts?.exportPrintHtml) {
      try {
        const res = await api.manuscripts.exportPrintHtml(manuscript.id, { includeBibliography: true, style: citationStyle });
        const win = window.open("", "_blank", "noopener,noreferrer");
        if (win) {
          win.document.open();
          win.document.write(res.html);
          win.document.close();
          win.focus();
          setTimeout(() => win.print(), 250);
          return;
        }
      } catch {
        // Fall back to window.print() below in browser mode.
      }
    }
    window.print();
  }

  async function handleSafeBack() {
    if (conflictDetected) {
      setExitBlockedBySaveFailure(true);
      setStatusMessage(
        zh
          ? "存在未解决的版本冲突，已阻止直接离开。请先重新加载或确认放弃后离开。"
          : "Unresolved revision conflict; navigation paused. Reload latest or explicitly leave anyway.",
      );
      return;
    }
    if (dirty || activeSavePromiseRef.current) {
      await saveManuscript(zh ? "返回前自动保存" : "Auto-save on exit", false);
      if (editSeqRef.current > savedSeqRef.current) {
        setExitBlockedBySaveFailure(true);
        setStatusMessage(saveOffline
          ? (zh ? "请重试保存后返回文稿列表。" : "Save again to return to the manuscript list.")
          : zh
            ? "返回前保存失败，已阻止退出以防丢失修改。请重试保存。"
            : "Save failed before exiting. Retry saving before leaving.",
        );
        return;
      }
    }
    setExitBlockedBySaveFailure(false);
    onBack();
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (isImeKey(e.nativeEvent) || recoverableDraft) return;
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    const k = e.key.toLowerCase();
    if (k === "s") {
      e.preventDefault();
      void saveManuscript(zh ? "快捷键保存" : "Saved via Ctrl+S", false);
    } else if (k === "z" && !e.shiftKey) {
      if (undoStack.length > 0 && document.activeElement?.tagName !== "INPUT") {
        e.preventDefault();
        handleUndo();
      }
    } else if (k === "y" || (k === "z" && e.shiftKey)) {
      if (redoStack.length > 0) {
        e.preventDefault();
        handleRedo();
      }
    } else if (k === "f") {
      e.preventDefault();
      setShowFindBar((v) => !v);
    } else if (k === "b") {
      e.preventDefault();
      toggleInlineStyle("bold");
    } else if (k === "i") {
      e.preventDefault();
      toggleInlineStyle("italic");
    } else if (k === "u") {
      e.preventDefault();
      toggleInlineStyle("underline");
    }
  }

  return (
    <div className="ms-editor-shell" data-testid="manuscript-editor" onKeyDown={handleKeyDown}>
      {figurePanel?.manuscriptId === manuscript.id && (figurePanel.id === null || currentFigure?.type === "figure") &&
        <FigureDialog doc={doc} zh={zh} current={currentFigure?.type === "figure" ? currentFigure : undefined}
          close={() => setFigurePanel(null)} apply={value => {
            if (currentFigure?.type === "figure") {
              if (!value) deleteBlock(currentFigure.id);
              else mutateDoc(prev => ({...prev, blocks:prev.blocks.map(b => b.id === currentFigure.id ? value : b)}));
            } else if (value) insertAfterActive(value);
            setFigurePanel(null);
          }}/>}
      {tocPanel?.manuscriptId === manuscript.id && (tocPanel.id === null || currentToc?.type === "toc") &&
        <TocDialog blocks={doc.blocks} current={currentToc?.type === "toc" ? currentToc : undefined} zh={zh}
          close={() => setTocPanel(null)} apply={settings => {
            if (currentToc?.type === "toc") {
              if (!settings) deleteBlock(currentToc.id);
              else mutateDoc(prev => ({...prev, blocks:prev.blocks.map(b => b.id === currentToc.id ? {...currentToc, ...settings} : b)}));
            } else if (settings) insertAfterActive({type:"toc", id:makeBlockId(), ...settings});
            setTocPanel(null);
          }}/>}
      <header className="ms-toolbar no-print">
        <div inert={!!recoverableDraft} className="ms-toolbar-row ms-toolbar-row--format ms-edit-commands" role="toolbar" aria-label={zh ? "文稿编辑" : "Manuscript editing"}>
          <ManuscriptCommandMenu label={zh ? "文件" : "File"}>
          <button type="button" className="button button--quiet" onClick={() => void handleSafeBack()}>
            ← {saveOffline ? (zh ? "本机文稿" : "Local manuscripts") : (zh ? "返回项目" : "Projects")}
          </button>
            {documentCommands}
          {!saveOffline && desktop?.manuscripts && <button type="button" className="button button--quiet" disabled={saving || cachingOffline}
            onClick={() => void cacheOfflineManuscript()}>{zh ? "保存离线副本" : "Keep an offline copy"}</button>}
          {(desktop?.saveManuscriptDocx || !saveOffline) && <button type="button" className="button button--quiet" disabled={exporting} onClick={() => void handleExportDocx()}>
            {exporting ? (zh ? "导出中…" : "Exporting…") : (zh ? "导出 Word (.docx)" : "Export .docx")}
          </button>}
          {(desktop || !saveOffline) && <button type="button" className="button button--quiet" onClick={() => void handlePrintPdf()}>
            {desktop ? (zh ? "保存 PDF" : "Save PDF") : (zh ? "打印 / 保存 PDF" : "Print / PDF")}
          </button>}
          </ManuscriptCommandMenu>
          <input
            type="text"
            className="ms-title-input"
            aria-label={zh ? "文稿标题" : "Manuscript title"}
            value={title}
            onChange={(e) => {
              setTitle(e.target.value);
              markEdited();
            }}
          />
          <div className="ms-fmt-group" role="group" aria-label={zh ? "编辑与导航" : "Edit and navigation"}>
            <button type="button" className={`ms-fmt-btn${showOutline ? " ms-fmt-btn--accent" : ""}`} onClick={() => setShowOutline((v) => !v)}>
              {zh ? "大纲" : "Outline"}
            </button>
            <button type="button" className="ms-fmt-btn" disabled={undoStack.length === 0} title="Ctrl+Z" onClick={handleUndo}>
              ↶ {zh ? "撤销" : "Undo"}
            </button>
            <button type="button" className="ms-fmt-btn" disabled={redoStack.length === 0} title="Ctrl+Y" onClick={handleRedo}>
              ↷ {zh ? "重做" : "Redo"}
            </button>
            <button type="button" className={`ms-fmt-btn${showFindBar ? " ms-fmt-btn--accent" : ""}`} title="Ctrl+F" onClick={() => setShowFindBar((v) => !v)}>
              {zh ? "查找替换" : "Find"}
            </button>
          </div>
          <ManuscriptCommandMenu label={zh ? "插入" : "Insert"}>
            <button type="button" className="ms-fmt-btn" onClick={() => setFigurePanel({id:null, manuscriptId:manuscript.id})}>{zh ? "+ 图片" : "+ Picture"}</button>
            <button type="button" className="ms-fmt-btn" onClick={() => insertBlockAfterActive("h1", zh ? "一、新章节标题" : "1. New Section")}>+ H1</button>
            <button type="button" className="ms-fmt-btn" onClick={() => insertBlockAfterActive("h2", zh ? "（一）小节标题" : "1.1 Subsection")}>+ H2</button>
            <button type="button" className="ms-fmt-btn" onClick={() => insertBlockAfterActive("h3", zh ? "1. 次级标题" : "1.1.1 Subheading")}>+ H3</button>
            <button type="button" className="ms-fmt-btn" onClick={() => insertBlockAfterActive("paragraph", "")}>{zh ? "+ 段落" : "+ Para"}</button>
            <button type="button" className="ms-fmt-btn" onClick={() => insertBlockAfterActive("blockquote", "")}>{zh ? "+ 引文" : "+ Quote"}</button>
            <button type="button" className="ms-fmt-btn" onClick={() => insertBlockAfterActive("ul", "")}>{zh ? "+ 列表" : "+ List"}</button>
            <button type="button" className="ms-fmt-btn" onClick={() => insertBlockAfterActive("table")}>{zh ? "+ 表格" : "+ Table"}</button>
            <button type="button" className="ms-fmt-btn" onClick={() => setTocPanel({manuscriptId:manuscript.id, id:null})}>{zh ? "+ 目录" : "+ Table of contents"}</button>
            <button type="button" className="ms-fmt-btn" onClick={() => insertBlockAfterActive("page_break")}>{zh ? "+ 分页" : "+ Page Break"}</button>
          </ManuscriptCommandMenu>
          <div className="ms-fmt-group" role="group" aria-label={zh ? "文字格式" : "Inline formatting"}>
            <button type="button" className="ms-fmt-btn" title={zh ? "加粗" : "Bold"} onClick={() => toggleInlineStyle("bold")}><strong>B</strong></button>
            <button type="button" className="ms-fmt-btn" title={zh ? "斜体" : "Italic"} onClick={() => toggleInlineStyle("italic")}><em>I</em></button>
            <button type="button" className="ms-fmt-btn" title={zh ? "下划线" : "Underline"} onClick={() => toggleInlineStyle("underline")}><u>U</u></button>
            <button type="button" className="ms-fmt-btn" title={zh ? "为选中文本添加超链接" : "Insert hyperlink"} onClick={handleInsertLink}>
              {zh ? "链接" : "Link"}
            </button>
          </div>
          <ManuscriptCommandMenu label={zh ? "段落" : "Paragraph"}>
            {(["left", "center", "right", "justify"] as const).map((al) => {
              const labels = {
                left: zh ? "左对齐" : "Left",
                center: zh ? "居中" : "Center",
                right: zh ? "右对齐" : "Right",
                justify: zh ? "两端" : "Justify",
              };
              const isActiveAlign =
                activeBlock &&
                (activeBlock.type === "paragraph" || activeBlock.type === "heading") &&
                (activeBlock.align ?? (activeBlock.type === "paragraph" ? defaultAcademicAlignment(activeBlock.styleRole ?? "body") ?? "justify" : "left")) === al;
              return (
                <button
                  key={al}
                  type="button"
                  className={`ms-fmt-btn${isActiveAlign ? " ms-fmt-btn--accent" : ""}`}
                  disabled={!activeBlock || (activeBlock.type !== "paragraph" && activeBlock.type !== "heading")}
                  onClick={() => setBlockAlign(al)}
                >
                  {labels[al]}
                </button>
              );
            })}
            <button
              type="button"
              className={`ms-fmt-btn${activeBlock?.type === "paragraph" && activeBlock.firstLineIndent ? " ms-fmt-btn--accent" : ""}`}
              disabled={activeBlock?.type !== "paragraph"}
              title={zh ? "切换中文段落首行缩进两字符" : "Toggle first-line indent"}
              onClick={toggleFirstLineIndent}
            >
              {zh ? "首行缩进" : "Indent"}
            </button>
          </ManuscriptCommandMenu>
          <ManuscriptCommandMenu label={zh ? "引用与排版" : "Citations and layout"}>
          <select
            className="ms-select"
            aria-label={zh ? "引文格式" : "Citation style"}
            value={citationStyle}
            onChange={(e) => {
              setCitationStyle(e.target.value as ManuscriptCitationStyle);
              markEdited();
            }}
          >
            {(Object.keys(MANUSCRIPT_STYLE_LABELS) as ManuscriptCitationStyle[]).map((styleKey) => (
              <option key={styleKey} value={styleKey}>
                {zh ? MANUSCRIPT_STYLE_LABELS[styleKey].zh : MANUSCRIPT_STYLE_LABELS[styleKey].en}
              </option>
            ))}
          </select>
            <button
              type="button"
              className="ms-fmt-btn ms-fmt-btn--accent"
              onClick={() => insertFootnote(zh ? "请输入脚注出处与页码" : "Enter footnote citation")}
            >
              {zh ? "+ 插入脚注" : "+ Footnote"}
            </button>
            <button
              type="button"
              className={`ms-fmt-btn${previewMode ? " ms-fmt-btn--accent" : ""}`}
              onClick={() => setPreviewMode((v) => !v)}
            >
              {previewMode ? (zh ? "返回编辑" : "Edit") : (zh ? "排版预览" : "Preview")}
            </button>
          </ManuscriptCommandMenu>
          {writingAssistant && <AssistantButton zh={zh} selected={!!anchor && anchor.start!==anchor.end}/>}
          {!saveOffline && <button type="button" className={`ms-fmt-btn${showRightPanel ? " ms-fmt-btn--accent" : ""}`} aria-expanded={showRightPanel} onClick={() => setShowRightPanel((v) => !v)}>
            {zh ? assistant ? "资料与版本" : "资料与 AI" : "Panel"}
          </button>}
        </div>

        {showFindBar && (
          <div className="ms-find-bar no-print">
            <input
              type="text"
              placeholder={zh ? "查找文本…" : "Find text…"}
              value={findQuery}
              onChange={(e) => setFindQuery(e.target.value)}
            />
            <input
              type="text"
              placeholder={zh ? "替换为…" : "Replace with…"}
              value={replaceQuery}
              onChange={(e) => setReplaceQuery(e.target.value)}
            />
            <button
              type="button"
              className="ms-fmt-btn"
              disabled={!findQuery}
              onClick={() => {
                const res = replaceAllInDocument(doc, findQuery, replaceQuery);
                if (res.replacements > 0) {
                  if (mutateDoc(() => res.doc))
                    setStatusMessage(zh ? `已替换 ${res.replacements} 处` : `Replaced ${res.replacements} occurrences`);
                } else {
                  setStatusMessage(zh ? "未找到匹配文本" : "No matches found");
                }
              }}
            >
              {zh ? "全部替换" : "Replace all"}
            </button>
            <button type="button" className="ms-fmt-btn" onClick={() => setShowFindBar(false)}>×</button>
          </div>
        )}

        {draftState==="failed" && dirty && <DraftStorageWarning zh={zh}/>}
        {recoverableDraft && !dirty && (() => {
          const isOlderThanServer = recoverableDraft.revision < revision;
          return (
            <div className="ms-banner ms-banner--warn" role="status" style={{ flexWrap: "wrap" }}>
              <span>
                {isOlderThanServer
                  ? zh
                    ? `检测到本地旧草稿（基于修订 #${recoverableDraft.revision}，保存于 ${new Date(recoverableDraft.savedAt).toLocaleString()}），但服务器已有更新版本（修订 #${revision}）。为避免覆盖服务器新内容，请先对比确认。`
                    : `Local draft is based on older revision #${recoverableDraft.revision} while server is at #${revision}. Compare before replacing newer server content.`
                  : zh
                    ? `检测到上次未保存的本地草稿（${new Date(recoverableDraft.savedAt).toLocaleString()}），是否恢复？`
                    : `Unsaved local draft found (${new Date(recoverableDraft.savedAt).toLocaleString()}). Recover it?`}
              </span>
              {isOlderThanServer ? (
                <button
                  type="button"
                  className="button button--quiet"
                  onClick={() => setShowDraftCompare((v) => !v)}
                >
                  {showDraftCompare ? (zh ? "收起对比" : "Hide compare") : (zh ? "对比本地旧草稿" : "Compare older draft")}
                </button>
              ) : (
                <button
                  type="button"
                  className="button"
                  onClick={() => {
                    recoveredReview.current = accountId === recoverableDraft.accountId ? recoverableDraft.authoredReview : undefined;
                    setTitle(recoverableDraft.title);
                    setCitationStyle(recoverableDraft.citationStyle);
                    setDoc(ensureDocumentV1(recoverableDraft.doc));
                    finishRecovery();
                    setShowDraftCompare(false);
                    markEdited();
                    setStatusMessage(zh ? "已恢复本地草稿，请确认后保存。" : "Recovered local draft; review and save.");
                  }}
                >
                  {zh ? "恢复本地草稿" : "Recover draft"}
                </button>
              )}
              <button
                type="button"
                className="button button--quiet"
                onClick={() => {
                  void clearStoredDraft(manuscript.id,accountId);
                  finishRecovery();
                  setShowDraftCompare(false);
                }}
              >
                {isOlderThanServer ? (zh ? "保留服务器最新版并清除旧草稿" : "Keep server version & discard draft") : (zh ? "忽略" : "Discard")}
              </button>
              {isOlderThanServer && showDraftCompare && (
                <div style={{ width: "100%", marginTop: "8px", padding: "8px", background: "var(--surface-1, #fff)", border: "1px solid var(--border, #d0d7de)", borderRadius: "6px" }}>
                  <p style={{ margin: "0 0 6px", fontWeight: 600 }}>
                    {zh ? `本地旧草稿内容预览（标题：${recoverableDraft.title}）` : `Local older draft preview (${recoverableDraft.title})`}
                  </p>
                  <pre style={{ margin: "0 0 8px", maxHeight: "140px", overflow: "auto", whiteSpace: "pre-wrap", fontSize: "12px" }}>
                    {recoverableDraft.doc.blocks.map((b) => b.type === "toc" ? tocDescription(b, zh) : blockPlainText(b)).filter(Boolean).join("\n\n")}
                  </pre>
                  <button
                    type="button"
                    className="button"
                    onClick={() => {
                      recoveredReview.current = accountId === recoverableDraft.accountId ? recoverableDraft.authoredReview : undefined;
                      setTitle(recoverableDraft.title);
                      setCitationStyle(recoverableDraft.citationStyle);
                      setDoc(ensureDocumentV1(recoverableDraft.doc));
                      finishRecovery();
                      setShowDraftCompare(false);
                      markEdited();
                      setStatusMessage(zh ? "已按您确认加载本地旧草稿，请检查后手动保存。" : "Loaded older local draft by explicit confirmation; review and save.");
                    }}
                  >
                    {zh ? "确认用旧草稿覆盖当前内容" : "Confirm overwrite with older draft"}
                  </button>
                </div>
              )}
            </div>
          );
        })()}

        {(statusMessage || conflictDetected || exitBlockedBySaveFailure) && (
          <div className={`ms-banner${conflictDetected || exitBlockedBySaveFailure ? " ms-banner--warn" : ""}`} role="status">
            <span>{statusMessage}</span>
            {conflictDetected && (
              <button type="button" className="button button--quiet" disabled={draftState!=="stored" && dirty} onClick={() => void reloadLatest()}>
                {zh ? "重新加载最新版本" : "Reload latest"}
              </button>
            )}
            {exitBlockedBySaveFailure && (
              <>
                {!conflictDetected && (
                  <button
                    type="button"
                    className="button"
                    onClick={() => void handleSafeBack()}
                  >
                    {zh ? "重试保存并退出" : "Retry save & exit"}
                  </button>
                )}
                {!saveOffline && draftState==="stored" && <button type="button" className="button button--quiet" onClick={() => {
                  setExitBlockedBySaveFailure(false);
                  onBack();
                }}>
                  {zh ? "放弃本次保存并直接返回（本地草稿已保留）" : "Leave anyway (local draft preserved)"}
                </button>}
              </>
            )}
          </div>
        )}
      </header>

      <div inert={!!recoverableDraft} className="ms-workspace-grid">
        {showOutline && (
          <aside className="ms-outline-sidebar no-print" aria-label={zh ? "文档大纲" : "Document outline"}>
            <h3>{zh ? "文档大纲" : "Outline"}</h3>
            {outline.length === 0 ? (
              <p className="ms-muted-note">{zh ? "添加 H1/H2/H3 标题后将在此自动生成可点击大纲。" : "Add H1/H2/H3 headings to build a clickable outline."}</p>
            ) : (
              <ul className="ms-outline-list">
                {outline.map((item) => (
                  <li key={item.id} className={`ms-outline-item ms-outline-item--l${item.level}`}>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveBlockId(item.id);
                        blockRefs.current.get(item.id)?.scrollIntoView({ behavior: "smooth", block: "center" });
                      }}
                    >
                      {item.text}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </aside>
        )}

        <main className="ms-canvas-scroll">
          <article className="ms-a4-paper" aria-label={zh ? "稿件正文" : "Manuscript text"}>
            <style>{academicEditorCss(doc.pageSettings)}</style>
            {showManuscriptTitle(doc) && title.trim() && <h1 className="ms-paper-title">{title}</h1>}

            {doc.blocks.map((block, index) => {
              const isSelected = block.id === activeBlockId;
              const protectedTable = block.type === "table" && (block.research || block.columnWidthsTwips || block.columnSpans ||
                block.rows.some(row => row.some(cell => typeof cell !== "string")));

              return (
                <div
                  key={block.id}
                  ref={(el) => {
                    if (el) blockRefs.current.set(block.id, el);
                    else blockRefs.current.delete(block.id);
                  }}
                  data-ms-role={block.type === "paragraph" ? block.styleRole : undefined}
                  className={`ms-block ms-block--${block.type}${isSelected ? " is-selected" : ""}`}
                  onClick={() => setActiveBlockId(block.id)}
                >
                  <div className="ms-block-controls no-print">
                    <span className="ms-block-tag">
                      {block.type === "heading" ? `H${block.level}` : block.type === "blockquote" ? (zh ? "引文" : "Quote") : block.type === "table" ? (zh ? "表格" : "Table") : block.type === "list" ? (block.ordered ? "1." : "•") : block.type === "figure" ? (zh ? "图片" : "Picture") : block.type === "toc" ? (zh ? "目录" : "TOC") : block.type === "page_break" ? (zh ? "分页" : "Break") : (zh ? "段落" : "P")}
                    </span>
                    <button type="button" aria-label={zh ? "上移" : "Move up"} disabled={index === 0} onClick={(e) => { e.stopPropagation(); moveBlock(block.id, -1); }}>↑</button>
                    <button type="button" aria-label={zh ? "下移" : "Move down"} disabled={index === doc.blocks.length - 1} onClick={(e) => { e.stopPropagation(); moveBlock(block.id, 1); }}>↓</button>
                    <button type="button" aria-label={zh ? "删除块" : "Delete block"} onClick={(e) => { e.stopPropagation(); deleteBlock(block.id); }}>×</button>
                  </div>

                  {block.type === "figure" ? (
                    <FigurePreview figure={block} zh={zh} edit={previewMode ? undefined : () => setFigurePanel({id:block.id, manuscriptId:manuscript.id})}/>
                  ) : block.type === "toc" ? (
                    <ManuscriptToc blocks={doc.blocks} settings={block} zh={zh}
                      edit={previewMode ? undefined : () => setTocPanel({manuscriptId:manuscript.id, id:block.id})}
                      jump={id => {
                        setActiveBlockId(id);
                        blockRefs.current.get(id)?.scrollIntoView({behavior:"smooth", block:"center"});
                      }}/>
                  ) : block.type === "page_break" ? (
                    <hr className="ms-page-break-line" />
                  ) : block.type === "table" ? (
                    <div className="ms-table-wrap">
                      <input
                        type="text"
                        className="ms-table-caption-input"
                        value={block.caption ?? ""}
                        placeholder={zh ? "表题（如：表 1 史料对照表，导出 Word/PDF 自动居中显示）" : "Table caption (optional)"}
                        aria-label={zh ? "表格标题" : "Table caption"}
                        onChange={(e) => {
                          const caption = e.target.value;
                          mutateDoc((prev) => ({
                            ...prev,
                            blocks: prev.blocks.map((b) =>
                              b.id === block.id && b.type === "table"
                                ? { ...b, ...(caption ? { caption } : { caption: "" }) }
                                : b,
                            ),
                          }));
                        }}
                      />
                      <table className="ms-table">
                        <tbody>
                          {block.rows.map((row, rIdx) => (
                            <tr key={rIdx}>
                              {row.map((cell, cIdx) => (
                                <td key={cIdx} colSpan={block.columnSpans?.[rIdx]?.[cIdx]} className={block.headerRow && rIdx === 0 ? "ms-th" : undefined}>
                                  {typeof cell !== "string" ? <ManuscriptRichBlock
                                    key={inputResets.get(`${block.id}::cell::${rIdx}::${cIdx}`)}
                                    blockId={`${block.id}::cell::${rIdx}::${cIdx}`}
                                    className="ms-block-input ms-block-input--cell"
                                    placeholder={`Row ${rIdx + 1} Column ${cIdx + 1}`}
                                    readOnly={previewMode || cell.some(node => node.type === "footnote")}
                                    childrenNodes={cell} footnoteIndexById={footnoteIndexById}
                                    onFocusBlock={(_,sel) => {setActiveBlockId(block.id);locate(block.id,{...sel,row:rIdx,column:cIdx});}}
                                    onSelectionChange={(_,sel) => locate(block.id,sel && {...sel,row:rIdx,column:cIdx})}
                                    onClickFootnote={id => setEditingFootnoteId(id)}
                                    onChangeChildren={(id, children) => mutateDoc(prev => ({
                                      ...prev, blocks: prev.blocks.map(b => b.id === block.id && b.type === "table"
                                        ? { ...b, rows: b.rows.map((row, ri) => ri === rIdx
                                          ? row.map((c, ci) => ci === cIdx ? children : c) : row) } : b),
                                    }),id)}
                                  /> : <input
                                    type="text"
                                    value={cell}
                                    aria-label={`Row ${rIdx + 1} Column ${cIdx + 1}`}
                                    onFocus={()=>setActiveBlockId(block.id)}
                                    onSelect={({currentTarget:input})=>locate(block.id,{row:rIdx,column:cIdx,start:input.selectionStart??0,end:input.selectionEnd??0})}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      mutateDoc((prev) => ({
                                        ...prev,
                                        blocks: prev.blocks.map((b) =>
                                          b.id === block.id && b.type === "table"
                                            ? {
                                                ...b,
                                                rows: b.rows.map((r, ri) =>
                                                  ri === rIdx ? r.map((c, ci) => (ci === cIdx ? val : c)) : r,
                                                ),
                                              }
                                            : b,
                                        ),
                                      }));
                                    }}
                                  />}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      {protectedTable ? <p className="no-print">{zh ? "请在 Word 编辑器中修改带注释的单元格和表格结构。" : "Use the Word editor to change cells with notes or table structure."}</p> :
                      <div className="ms-table-actions no-print">
                        <button
                          type="button"
                          className="ms-fmt-btn"
                          onClick={() =>
                            mutateDoc((prev) => ({
                              ...prev,
                              blocks: prev.blocks.map((b) =>
                                b.id === block.id && b.type === "table"
                                  ? { ...b, rows: [...b.rows, new Array<string>(b.rows[0]?.length ?? 3).fill("")] }
                                  : b,
                              ),
                            }))
                          }
                        >
                          {zh ? "+ 添加行" : "+ Add row"}
                        </button>
                        <button
                          type="button"
                          className="ms-fmt-btn"
                          onClick={() =>
                            mutateDoc((prev) => ({
                              ...prev,
                              blocks: prev.blocks.map((b) =>
                                b.id === block.id && b.type === "table"
                                  ? { ...b, rows: b.rows.map((r) => [...r, ""]) }
                                  : b,
                              ),
                            }))
                          }
                        >
                          {zh ? "+ 添加列" : "+ Add col"}
                        </button>
                        {block.rows.length > 1 && (
                          <button
                            type="button"
                            className="ms-fmt-btn"
                            onClick={() =>
                              mutateDoc((prev) => ({
                                ...prev,
                                blocks: prev.blocks.map((b) =>
                                  b.id === block.id && b.type === "table" && b.rows.length > 1
                                    ? { ...b, rows: b.rows.slice(0, -1) }
                                    : b,
                                ),
                              }))
                            }
                          >
                            {zh ? "- 删除末行" : "- Del row"}
                          </button>
                        )}
                        {(block.rows[0]?.length ?? 0) > 1 && (
                          <button
                            type="button"
                            className="ms-fmt-btn"
                            onClick={() =>
                              mutateDoc((prev) => ({
                                ...prev,
                                blocks: prev.blocks.map((b) =>
                                  b.id === block.id && b.type === "table" && (b.rows[0]?.length ?? 0) > 1
                                    ? { ...b, rows: b.rows.map((r) => r.slice(0, -1)) }
                                    : b,
                                ),
                              }))
                            }
                          >
                            {zh ? "- 删除末列" : "- Del col"}
                          </button>
                        )}
                      </div>}
                    </div>
                  ) : block.type === "list" ? (
                    <div className="ms-list-block-wrap">
                      {(() => {
                        const ListTag = block.ordered ? "ol" : "ul";
                        const items = block.items.length > 0 ? block.items : [[{ type: "text" as const, text: "" }]];
                        return (
                          <ListTag className={`ms-list-block${block.ordered ? " ms-list-block--ordered" : ""}`}>
                            {items.map((itemNodes, li) => (
                              <li key={`${block.id}-item-${li}`} className="ms-list-row">
                                <ManuscriptRichBlock
                                  blockId={`${block.id}::item::${li}`}
                                  className="ms-block-input ms-block-input--list-item"
                                  placeholder={zh ? `列表条目 ${li + 1}…` : `List item ${li + 1}…`}
                                  readOnly={previewMode}
                                  childrenNodes={itemNodes}
                                  footnoteIndexById={footnoteIndexById}
                                  onFocusBlock={(_bid, sel) => {
                                    setActiveBlockId(block.id);
                                    locate(block.id,{...sel,item:li});
                                    const itemOffset = listItemPlainTextOffset(block, li);
                                    caretSelectionRef.current = { blockId: block.id, start: itemOffset + sel.start, end: itemOffset + sel.end };
                                  }}
                                  onSelectionChange={(_bid, sel) => {
                                    if (!sel) return locate(block.id,null);
                                    locate(block.id,{...sel,item:li});
                                    const itemOffset = listItemPlainTextOffset(block, li);
                                    caretSelectionRef.current = { blockId: block.id, start: itemOffset + sel.start, end: itemOffset + sel.end };
                                  }}
                                  onChangeChildren={(_bid, nextChildren) => {
                                    mutateDoc((prev) => ({
                                      ...prev,
                                      blocks: prev.blocks.map((b) =>
                                        b.id === block.id && b.type === "list"
                                          ? {
                                              ...b,
                                              items: (b.items.length > 0 ? b.items : [[{ type: "text" as const, text: "" }]]).map(
                                                (existing, idx) => (idx === li ? nextChildren : existing),
                                              ),
                                            }
                                          : b,
                                      ),
                                    }));
                                  }}
                                  onClickFootnote={(fnId) => {
                                    setEditingFootnoteId((cur) => (cur === fnId ? null : fnId));
                                    setTimeout(() => {
                                      document.getElementById(`ms-fn-${fnId}`)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                                    }, 20);
                                  }}
                                />
                                {!previewMode && items.length > 1 && (
                                  <button
                                    type="button"
                                    className="ms-list-item-remove no-print"
                                    aria-label={zh ? "删除此条目" : "Remove list item"}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      mutateDoc((prev) => ({
                                        ...prev,
                                        blocks: prev.blocks.map((b) =>
                                          b.id === block.id && b.type === "list" && b.items.length > 1
                                            ? { ...b, items: b.items.filter((_, idx) => idx !== li) }
                                            : b,
                                        ),
                                      }));
                                    }}
                                  >
                                    ×
                                  </button>
                                )}
                              </li>
                            ))}
                          </ListTag>
                        );
                      })()}
                      {!previewMode && (
                        <div className="ms-list-actions no-print">
                          <button
                            type="button"
                            className="ms-fmt-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              mutateDoc((prev) => ({
                                ...prev,
                                blocks: prev.blocks.map((b) =>
                                  b.id === block.id && b.type === "list"
                                    ? { ...b, items: [...b.items, [{ type: "text" as const, text: "" }]] }
                                    : b,
                                ),
                              }));
                            }}
                          >
                            {zh ? "+ 添加条目" : "+ Add item"}
                          </button>
                          <button
                            type="button"
                            className="ms-fmt-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              mutateDoc((prev) => ({
                                ...prev,
                                blocks: prev.blocks.map((b) =>
                                  b.id === block.id && b.type === "list" ? { ...b, ordered: !b.ordered } : b,
                                ),
                              }));
                            }}
                          >
                            {block.ordered ? (zh ? "切换为无序" : "Switch to bullets") : (zh ? "切换为编号" : "Switch to numbered")}
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="ms-text-block-wrap">
                      <ManuscriptRichBlock
                        key={inputResets.get(block.id)}
                        blockId={block.id}
                        className={`ms-block-input ms-block-input--${block.type}${block.type === "heading" ? ` ms-h${block.level}` : ""}`}
                        style={{
                          ...(block.type === "paragraph" || block.type === "heading" ? { textAlign: block.align } : {}),
                          ...(block.type === "paragraph"
                            ? { textIndent: block.firstLineIndent ? "2em" : "0" }
                            : {}),
                        }}
                        placeholder={block.type === "heading" ? (zh ? "输入章节标题…" : "Heading…") : (zh ? "在此直接进行富文本写作…" : "Write rich scholarly prose here…")}
                        readOnly={previewMode}
                        childrenNodes={block.children}
                        footnoteIndexById={footnoteIndexById}
                        onFocusBlock={(bid, sel) => {
                          setActiveBlockId(bid);
                          locate(bid,sel);
                          caretSelectionRef.current = { blockId: bid, start: sel.start, end: sel.end };
                        }}
                        onSelectionChange={(bid, sel) => {
                          locate(bid,sel);
                          if (!sel) return;
                          caretSelectionRef.current = { blockId: bid, start: sel.start, end: sel.end };
                        }}
                        onChangeChildren={(bid, nextChildren) => {
                          mutateDoc((prev) => ({
                            ...prev,
                            blocks: prev.blocks.map((b) =>
                              b.id === bid && (b.type === "heading" || b.type === "paragraph" || b.type === "blockquote")
                                ? { ...b, children: nextChildren }
                                : b,
                            ),
                          }),bid);
                        }}
                        onClickFootnote={(fnId) => {
                          setEditingFootnoteId((cur) => (cur === fnId ? null : fnId));
                          setTimeout(() => {
                            document.getElementById(`ms-fn-${fnId}`)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                          }, 20);
                        }}
                      />
                    </div>
                  )}
                </div>
              );
            })}

            {allFootnotes.length > 0 && (
              <section className="ms-paper-footnotes" aria-label={zh ? "文稿注释" : "Manuscript notes"}>
                <hr className="ms-fn-rule" />
                <div className="ms-fn-head-row">
                  <h4>{zh ? "文稿注释" : "Manuscript notes"}</h4>
                  {allFootnotes.some((fn) => fn.sourceLink?.fileId || fn.sourceLink?.projectSourceId) && (
                    <button
                      type="button"
                      className="ms-fmt-btn no-print"
                      aria-disabled={syncingNotes}
                      aria-busy={syncingNotes}
                      onClick={() => void handleSyncFootnotesToStyle()}
                    >
                      {zh ? "按当前规范同步关联脚注" : "Sync linked citations"}
                    </button>
                  )}
                </div>
                <ol className="ms-fn-list">
                  {allFootnotes.map((fn) => {
                    const bibMeta = bibliographyByNote.get(fn.id);
                    const link = fn.sourceLink ?? null;
                    const canJump = Boolean(onOpenSourcePage && link?.fileId && bibMeta?.sourceStatus !== "unavailable" && bibMeta?.sourceStatus !== "source_changed");
                    return (
                      <li key={fn.id} id={`ms-fn-${fn.id}`} className="ms-fn-item" value={fn.number} style={{listStyleType:noteListStyle(fn.placement,doc.pageSettings)}}>
                        {fn.placement === "endnote" && <span>{zh ? "尾注 " : "Endnote "}</span>}
                        {fn.layout ? <StructuredFootnote layout={fn.layout} zh={zh} onChange={(text, layout) =>
                          mutateDoc(prev => updateFootnoteInDocument(prev, fn.id, text, layout))} /> : editingFootnoteId === fn.id ? (
                          <div className="ms-fn-edit-row no-print">
                            <input
                              type="text"
                              className="ms-fn-edit-input"
                              value={fn.text}
                              onChange={(e) => mutateDoc((prev) => updateFootnoteInDocument(prev, fn.id, e.target.value))}
                            />
                            <button type="button" className="ms-fmt-btn" onClick={() => setEditingFootnoteId(null)}>
                              {zh ? "完成" : "Done"}
                            </button>
                            <button
                              type="button"
                              className="ms-fmt-btn"
                              onClick={() => {
                                mutateDoc((prev) => removeFootnoteFromDocument(prev, fn.id));
                                setEditingFootnoteId(null);
                              }}
                            >
                              {zh ? "删除" : "Remove"}
                            </button>
                          </div>
                        ) : (
                          <div className="ms-fn-display-row">
                            <span onClick={() => setEditingFootnoteId(fn.id)} style={{ cursor: "pointer" }}>
                              {fn.text}
                            </span>
                            {bibMeta?.sourceStatus === "source_changed" && (
                              <span className="ms-badge ms-badge--source_changed no-print">
                                {zh ? "源文件已更新" : "Source changed"}
                              </span>
                            )}
                            {bibMeta?.sourceStatus === "unavailable" && (
                              <span className="ms-badge ms-badge--unavailable no-print">
                                {zh ? "源不可用" : "Unavailable"}
                              </span>
                            )}
                            {canJump && (
                              <button
                                type="button"
                                className="ms-fn-jump-btn no-print"
                                onClick={() =>
                                  onOpenSourcePage!(writingSourceTarget(link!.fileId!,link!.sourceId,link!.physicalPage))
                                }
                              >
                                {writingSourceAction(link!.sourceId,link!.physicalPage,zh)}
                              </button>
                            )}
                          </div>
                        )}
                        {externalSourceLink(link)}
                      </li>
                    );
                  })}
                </ol>
              </section>
            )}

            {bibliography && bibliography.bibliographyEntries.length > 0 && (
              <section className="ms-paper-bibliography" aria-label={zh ? "参考文献" : "Bibliography"}>
                <h3>{citationStyle === "chicago" ? "Bibliography" : "参考文献"}</h3>
                <ul>
                  {bibliography.bibliographyEntries.map((entry) => (
                    <li key={entry.sourceId}>{entry.rendered}</li>
                  ))}
                </ul>
              </section>
            )}
          </article>
        </main>

        {showRightPanel && api && (
          <div className="no-print">
            <ManuscriptRightSidebar
              tab={sidebarTab}
              setTab={setSidebarTab}
              api={api}
              language={language}
              projectTitle={manuscript.projectTitle}
              projectId={manuscript.projectId}
              manuscriptId={manuscript.id}
              defaultLibraryId={defaultLibraryId}
              sources={sources}
              evidence={evidence}
              revisions={revisions}
              activeBlockId={activeBlock?.id ?? ""}
              activeBlockIndex={activeBlockIndex + 1}
              selectedBlockText={activeBlock ? blockPlainText(activeBlock) : ""}
              onInsertSourceFootnote={source => void insertProjectCitation({ source })}
              onCiteEvidencePages={(cards, wholeGroup = false) => void insertProjectCitation({ cards, wholeGroup })}
              citingEvidence={citingEvidence}
              onInsertEvidenceQuote={card => void insertProjectCitation({ cards: [card] })}
              onInsertEvidenceFootnote={card => void insertProjectCitation({ cards: [card], footnoteOnly: true })}
              onCiteLibrary={request => void insertProjectCitation(request)}
              onRestoreRevision={(rev) => void handleRestoreRevision(rev)}
              {...(onOpenSourcePage ? { onOpenSourcePage } : {})}
              onApplySuggestion={async (targetBlockId, original, suggestion) => {
                const currentBlock = () => latestStateRef.current.doc.blocks.find(block => block.id === targetBlockId);
                const target = currentBlock();
                if (!target || blockPlainText(target) !== original) {
                  return {ok:false, reason:zh ? "原段落已更改或删除。请重新选择段落生成建议。" : "The original paragraph changed or was deleted. Select it again to refresh the suggestion."};
                }
                if (!["paragraph", "heading", "blockquote", "list"].includes(target.type)) {
                  return {ok:false, reason:zh ? "请选择正文、标题、引文或列表。" : "Select a paragraph, heading, quotation or list."};
                }
                if (typeof suggestion !== "string") {
                  const citation = suggestion;
                  const tooLong = {ok:false as const, reason:zh ? "建议超过单条脚注的长度上限。请精简后插入。" : "The suggestion is too long for one footnote. Shorten it before inserting."};
                  // Reject an oversized proposal before adding a new source to the project.
                  const proposed = citation.formatNote?.(null);
                  if (proposed && proposed.length > 20_000) return tooLong;
                  const result = await prepareProjectCitation(api, manuscript.projectId, citationStyle, citation.request, zh,
                    citation.signal, accountId, onProjectDataChanged);
                  const current = currentBlock();
                  if (citation.signal.aborted || !current || current.type !== target.type || blockPlainText(current) !== original ||
                      latestStateRef.current.citationStyle !== citationStyle || !result || !("note" in result) || !result.note.sourceLink) {
                    return {ok:false, reason:zh ? "文稿或出处已变化，请重新核证。" : "The draft or source changed. Verify again."};
                  }
                  const { locator } = result.note.sourceLink;
                  const text = (locator ? citation.formatNote?.(locator) : proposed) || result.note.text;
                  if (text.length > 20_000) return tooLong;
                  mutateDoc(prev => appendFootnoteToBlock(prev, targetBlockId, text, result.note.sourceLink));
                  return {ok:true};
                }
                mutateDoc(prev => ({
                  ...prev, blocks: prev.blocks.map(block => block.id === targetBlockId ? reconcileAiReplacementIntoBlock(block, suggestion) : block),
                }));
                return {ok:true};
              }}
            />
          </div>
        )}
      </div>
      {noteReview?.doc === doc && noteReview.style === citationStyle && <CitationReview changes={noteReview.changes}
        busy={syncingNotes} zh={zh} onClose={() => setNoteReview(null)} onApply={items => void handleSyncFootnotesToStyle(items)} />}
      <footer className="tt-statusbar no-print">
          <span className="ms-stats">
            {zh ? `${stats.wordCount} 字 · ${stats.footnoteCount} 条注释 · 修订 #${revision}` : `${stats.wordCount} words · ${stats.footnoteCount} notes · rev #${revision}`}
          </span>
        <span>{MANUSCRIPT_STYLE_LABELS[citationStyle][zh ? "zh" : "en"]}</span>
          <button
            type="button"
            className="button ms-save-btn"
            data-save-state={saving ? "saving" : dirty ? "dirty" : "saved"}
            disabled={saving || !!recoverableDraft}
            onClick={() => void saveManuscript(undefined, false)}
          >
            {saving
              ? autoSaveState === "saving"
                ? zh ? "自动保存中…" : "Auto-saving…"
                : zh ? "保存中…" : "Saving…"
              : dirty
                ? zh ? "保存*" : "Save*"
                : saveOffline ? (zh ? "已保存到本机" : "Saved on this device") : autoSaveState === "saved"
                  ? zh ? "已自动保存" : "Auto-saved"
                  : zh ? "已保存" : "Saved"}
          </button>
      </footer>
    </div>
  );
}
