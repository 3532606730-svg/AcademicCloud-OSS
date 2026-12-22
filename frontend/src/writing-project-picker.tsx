import { ProjectTarget } from "./bibliography-project-target.tsx";
import { useRef, useState, type FormEvent } from "react";
import { ApiError, type AcademicCloudApi } from "./api.ts";
import type { Language } from "./i18n.ts";
import type { EvidenceKind, ResearchProjectSummary } from "./manuscript-api.ts";
import { useModalDialog } from "./use-modal-dialog.ts";

export interface WritingProjectPickerProps {
  api: AcademicCloudApi;
  language: Language;
  mode: "link_source" | "save_evidence";
  libraryId: string | null;
  fileId: string;
  capture?: { sourceId: string; expectedAccountId: string };
  sourceTitle: string;
  initialPage?: number | null | undefined;
  initialQuote?: string | undefined;
  initialNote?: string | undefined;
  initialLocator?: string | null | undefined;
  initialKind?: EvidenceKind | undefined;
  returnFocus?: HTMLElement | null | undefined;
  onClose: () => void;
  onCompleted?: ((result: { projectId: string; projectTitle: string; openWriting: boolean }) => void) | undefined;
}

export function WritingProjectPicker({
  api,
  language,
  mode,
  libraryId,
  fileId,
  capture,
  sourceTitle,
  initialPage = null,
  initialQuote = "",
  initialNote = "",
  initialLocator = null,
  initialKind = "primary_quote",
  returnFocus = null,
  onClose,
  onCompleted,
}: WritingProjectPickerProps) {
  const zh = language === "zh-CN";
  const [chosen, setChosen] = useState<ResearchProjectSummary>();
  const selectedProjectId = chosen?.id;
  const [submitting, setSubmitting] = useState(false);
  const dialogRef = useModalDialog(onClose, submitting, returnFocus);
  const lastCapture = useRef<{ content: string; requestId: string } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Evidence fields (only used when mode === "save_evidence")
  const [evidenceKind, setEvidenceKind] = useState<EvidenceKind>(initialKind);
  const [pageInput, setPageInput] = useState(initialPage ? String(initialPage) : "");
  const [originalText, setOriginalText] = useState(initialQuote);
  const [analysisNote, setAnalysisNote] = useState(initialNote);

  async function submit(openWriting: boolean) {
    if (!api.manuscripts || !selectedProjectId || submitting) return;
    if (mode === "save_evidence" && !originalText.trim() && !analysisNote.trim()) {
      setErrorMsg(zh ? "请至少填写原文摘录或分析札记。" : "Enter a quote or analysis note.");
      return;
    }
    const physicalPage = pageInput ? Number(pageInput) : null;
    if (mode === "save_evidence" && (capture || pageInput) &&
        (!physicalPage || !Number.isSafeInteger(physicalPage) || physicalPage < 1 || physicalPage > 1_000_000)) {
      setErrorMsg(zh ? "请填写有效的 PDF 页码。" : "Enter a valid PDF page number.");
      return;
    }
    setSubmitting(true);
    setErrorMsg(null);
    try {
      let linkedSourceId: string | null = null;
      if (libraryId && !(mode === "save_evidence" && capture)) {
        const linked = await api.manuscripts.addLibrarySource(selectedProjectId, { libraryId, fileId });
        linkedSourceId = linked.id;
      }
      if (mode === "save_evidence") {
        const evidence = {
          libraryId,
          fileId,
          physicalPage,
          ...(initialLocator ? { locator: initialLocator } : {}),
          evidenceKind,
          originalText: originalText.trim(),
          analysisNote: analysisNote.trim(),
        };
        if (capture) {
          const content = JSON.stringify([selectedProjectId, capture.sourceId, capture.expectedAccountId, evidence]);
          if (lastCapture.current?.content !== content) lastCapture.current = { content, requestId: crypto.randomUUID() };
          await api.manuscripts.createEvidence(selectedProjectId, { ...evidence, sourceId: capture.sourceId,
            readerCapture: { expectedAccountId: capture.expectedAccountId, requestId: lastCapture.current.requestId } });
        } else {
          await api.manuscripts.createEvidence(selectedProjectId, { ...evidence, projectSourceId: linkedSourceId });
        }
      }
      try {
        window.sessionStorage?.setItem("academiccloud.writing.lastProjectId", selectedProjectId);
      } catch {
        // Ignore storage restriction
      }
      onCompleted?.({
        projectId: selectedProjectId,
        projectTitle: chosen?.title ?? "",
        openWriting,
      });
      onClose();
    } catch (error) {
      if (capture && error instanceof ApiError && error.status === 409) {
        setErrorMsg(zh ? "原件或项目已变更。请重新打开原件后再保存。" : "The original or project changed. Reopen the original before saving.");
        return;
      }
      setErrorMsg(
        mode === "save_evidence"
          ? zh ? "保存证据卡失败，请稍后重试。" : "Failed to save evidence card."
          : zh ? "关联馆藏文献失败，请稍后重试。" : "Failed to link holding to project.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  function handleFormSubmit(e: FormEvent) {
    e.preventDefault();
    void submit(false);
  }

  return (
    <dialog
      ref={dialogRef}
      className="ms-picker-dialog"
      aria-label={
        mode === "save_evidence"
          ? zh ? "存为研究项目证据卡" : "Save as Research Evidence Card"
          : zh ? "将文献送入写作项目" : "Send Holding to Writing Project"
      }
    >
      <div className="ms-dialog-topbar">
        <div className="ms-dialog-title">
          <strong>
            {mode === "save_evidence"
              ? zh ? "存为研究项目证据卡" : "Save as Evidence Card"
              : zh ? "关联文献到研究与写作项目" : "Link Holding to Research Project"}
          </strong>
        </div>
        <button type="button" className="button button--quiet" disabled={submitting} onClick={onClose}>
          {zh ? "关闭" : "Close"}
        </button>
      </div>

      <form className="ms-picker-body" onSubmit={handleFormSubmit}>
        <p className="ms-muted-note">
          {zh ? "当前文献：" : "Source: "}
          <strong>{sourceTitle}</strong>
          {initialPage ? ` · PDF ${initialPage}` : ""}
        </p>

        {errorMsg && (
          <div className="ms-banner ms-banner--warn" role="alert">
            {errorMsg}
          </div>
        )}

        {api.manuscripts && <ProjectTarget api={api.manuscripts} selected={chosen} select={setChosen} busy={submitting} zh={zh} writing />}

        {mode === "save_evidence" && (
          <>
            <div className="ms-row-form">
              <select disabled={submitting} aria-label={zh ? "记录类型" : "Note type"} value={evidenceKind} onChange={(e) => setEvidenceKind(e.target.value as EvidenceKind)}>
                <option value="primary_quote">{zh ? "原始引文" : "Primary quote"}</option>
                <option value="translation">{zh ? "译文" : "Translation"}</option>
                <option value="secondary_argument">{zh ? "学界观点" : "Secondary argument"}</option>
                <option value="data_point">{zh ? "数据/年代" : "Data point"}</option>
                <option value="note">{zh ? "研究札记" : "Research note"}</option>
              </select>
              {!(capture && initialPage) && <input
                type="number"
                min={1}
                max={1_000_000}
                disabled={submitting}
                placeholder={zh ? "PDF 页码" : "PDF page"}
                value={pageInput}
                onChange={(e) => setPageInput(e.target.value)}
              />}
            </div>
            <label className="ms-picker-field">
              <span>{zh ? "摘录原文" : "Original quote"}</span>
              <textarea
                rows={4}
                disabled={submitting}
                value={originalText}
                onChange={(e) => setOriginalText(e.target.value)}
                placeholder={zh ? "原文摘录…" : "Original passage…"}
              />
            </label>
            <label className="ms-picker-field">
              <span>{zh ? "论证分析 / 札记（选填）" : "Analysis note (optional)"}</span>
              <textarea
                rows={2}
                disabled={submitting}
                value={analysisNote}
                onChange={(e) => setAnalysisNote(e.target.value)}
                placeholder={zh ? "这段材料拟用于论证什么观点…" : "How this evidence supports your argument…"}
              />
            </label>
          </>
        )}

        <div className="ms-picker-actions">
          <button type="submit" className="button button--quiet" disabled={!selectedProjectId || submitting}>
            {submitting
              ? zh ? "保存中…" : "Saving…"
              : mode === "save_evidence"
                ? zh ? "仅保存证据卡" : "Save evidence card"
                : zh ? "仅关联到项目" : "Link to project"}
          </button>
          <button
            type="button"
            className="button"
            disabled={!selectedProjectId || submitting}
            onClick={() => void submit(true)}
          >
            {mode === "save_evidence"
              ? zh ? "保存并前往写作工作台" : "Save & open Writing"
              : zh ? "关联并打开写作工作台" : "Link & open Writing"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
