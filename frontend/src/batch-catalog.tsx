import { CatalogueTableImport } from "./catalogue-table-import.tsx";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { MAX_SELECTED_HOLDINGS } from "../../backend/src/drive/document-source.ts";

import type {
  AcademicCloudApi,
  CatalogApplyResult,
  CatalogPreview,
  LibraryHolding,
  LibrarySummary,
  MaterialType,
} from "./api.ts";
import {
  exportCatalogEvidenceLocally,
  LocalCatalogBridgeError,
  localCatalogErrorText,
  localCatalogProgressText,
  localCatalogReadyText,
  localCatalogText,
} from "./catalog-local-bridge.ts";
import { describeError } from "./i18n.ts";
import { AssistantButton } from "./assistant-button.tsx";
import { useAssistantBroker, useCatalogAssistant } from "./assistant-context.tsx";
import { BatchCatalogSuggestions, type CatalogSubmission } from "./batch-catalog-suggestions.tsx";
import { BatchCatalogReview, canSelectCatalogItem, EMPTY_ACKNOWLEDGEMENTS, needsMaterialType, type ReviewAcknowledgements } from "./batch-catalog-review.tsx";
import { BatchCatalogHistory } from "./batch-catalog-history.tsx";
import { QueueCatalogue } from "./catalogue-discovery-results.tsx";
import { clearReviewDraft, getReviewDraft, saveReviewDraft, type CatalogReviewDraft, type CatalogReviewSession } from "./catalog-review-draft.ts";
import { useLanguage } from "./i18n-react.tsx";

const MAX_RESULTS_BYTES = 8 * 1024 * 1024;
const MAX_BATCH_RESOURCES = 500;

// Imported reviews and recovered drafts can refer to files outside the input batch.
// Only Library holdings carry the edition identity needed by the assistant.
function useReviewHoldings(api: AcademicCloudApi, libraryId: string, holdings: LibraryHolding[],
  preview: CatalogPreview | null, ids: ReadonlySet<string>) {
  const available = useAssistantBroker()?.available;
  const [cache, setCache] = useState<{ api: AcademicCloudApi; preview: CatalogPreview; rows: Map<string, LibraryHolding> }>();
  const extra = cache?.api === api && cache.preview === preview ? cache.rows : undefined;
  const previousRows = useEffectEvent(() => extra);
  useEffect(() => {
    if (!available || !preview || !ids.size || ids.size > MAX_SELECTED_HOLDINGS) return;
    const rows = new Map(previousRows());
    const known = new Set(holdings.map(row => row.file.id));
    const missing = [...ids].filter(id => !known.has(id) && !rows.has(id));
    if (!missing.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function resolveRows() {
      for (let offset = 0; offset < missing.length && !signal.aborted; offset += 4) {
        await Promise.all(missing.slice(offset, offset + 4).map(async id => {
          try {
            const { holding } = await api.getLibraryHoldingDetails(libraryId, id, signal);
            if (holding?.file.id === id) rows.set(id, holding);
          } catch { /* An incomplete set keeps automatic scope disabled until reselected. */ }
        }));
      }
    }
    void resolveRows().then(() => {
      if (!signal.aborted) setCache({ api, preview, rows });
    });
    return () => controller.abort();
  }, [api, available, holdings, ids, libraryId, preview]);
  if (!extra?.size) return holdings;
  const byId = new Map(extra);
  for (const row of holdings) byId.set(row.file.id, row);
  return [...ids].flatMap(id => byId.get(id) ?? []);
}
function isPdfHolding(holding: LibraryHolding): boolean {
  return holding.file.mediaType?.toLowerCase() === "application/pdf";
}

interface HoldingBatch {
  holdings: LibraryHolding[];
  resourceIds: ReadonlySet<string>;
  reviewIds?: ReadonlySet<string>;
  interrupted?: CatalogSubmission | null;
}

function holdingBatch(holdings: LibraryHolding[]): HoldingBatch {
  return { holdings, resourceIds: new Set(holdings.map(item => item.file.id)) };
}

interface DiscoveryTail {
  remaining: LibraryHolding[];
  cursor: string | null;
  visited: Set<string>;
}

async function loadUncataloguedPdfHoldings(
  api: AcademicCloudApi,
  libraryId: string,
  signal: AbortSignal,
  tail: DiscoveryTail | null,
  earlier: HoldingBatch[],
): Promise<{ batch: HoldingBatch; next: DiscoveryTail | null }> {
  if (!api.discoverLibraryCatalogue) throw new Error("catalogue_discovery_unavailable");

  const selected = [...(tail?.remaining ?? [])];
  const selectedIds = new Set(earlier.flatMap(batch => batch.holdings.map(item => item.file.id)));
  for (const item of selected) selectedIds.add(item.file.id);
  const visited = new Set(tail?.visited);
  let cursor = tail?.cursor;

  // Keep the lookahead page, including a partial page that straddles the review limit.
  while (selected.length <= MAX_BATCH_RESOURCES && cursor !== null) {
    if (cursor !== undefined) {
      if (visited.has(cursor)) throw new Error("invalid_input");
      visited.add(cursor);
    }
    const page = await api.discoverLibraryCatalogue(libraryId, "uncatalogued", cursor ?? null, signal);
    signal.throwIfAborted();
    for (const { holding, sourceId } of page.entries) {
      if (selectedIds.has(holding.file.id)) throw new Error("invalid_input");
      selected.push({ ...holding, sourceId });
      selectedIds.add(holding.file.id);
    }
    cursor = page.nextCursor;
  }
  const remaining = selected.slice(MAX_BATCH_RESOURCES);
  return { batch: holdingBatch(selected.slice(0, MAX_BATCH_RESOURCES)), next: remaining.length ? { remaining, cursor: cursor ?? null, visited } : null };
}

interface EvidenceDownload {
  filename: string;
  blob: Blob;
  url: string;
  api: AcademicCloudApi;
  libraryId: string;
  accountId: string | undefined;
}

export function BatchCatalogDialog(props: Parameters<typeof CatalogSession>[0]) {
  return <CatalogSession key={JSON.stringify([props.reviewSession?.accountId, props.library.id, props.historyOnly])} {...props} />;
}

function CatalogSession({
  api,
  library,
  initialHoldings,
  covered = false,
  onPreviewPage,
  historyOnly = false,
  reviewSession,
  onClose,
  onApplied,
  onSubmitted,
}: {
  api: AcademicCloudApi;
  library: LibrarySummary;
  initialHoldings: LibraryHolding[];
  covered?: boolean;
  onPreviewPage?: (holding: LibraryHolding, page: number, trigger: HTMLElement) => void;
  historyOnly?: boolean;
  reviewSession?: CatalogReviewSession;
  onClose: () => void;
  onApplied: () => void;
  onSubmitted?: () => void;
}) {
  const { language, t } = useLanguage();
  const direct = !!api.previewCatalogSuggestions && !!api.getLatestLibraryMetadataSuggestionStates;
  const zh = language === "zh-CN";
  const dialogRef = useRef<HTMLDialogElement>(null);
  const reviewFileRef = useRef<HTMLInputElement>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const discoveryAbortRef = useRef<AbortController | null>(null);
  const evidenceDownloadRef = useRef<EvidenceDownload | null>(null);
  const closedRef = useRef(false);
  const [batches, setBatches] = useState(() => {
    const pdfs = initialHoldings.filter(isPdfHolding);
    const pages: HoldingBatch[] = [];
    for (let offset = 0; offset < pdfs.length; offset += MAX_BATCH_RESOURCES) {
      pages.push(holdingBatch(pdfs.slice(offset, offset + MAX_BATCH_RESOURCES)));
    }
    return pages.length ? pages : [holdingBatch([])];
  });
  const [batchIndex, setBatchIndex] = useState(0);
  const [tail, setTail] = useState<DiscoveryTail | null>(null);
  const [emptyDiscovery, setEmptyDiscovery] = useState(false);
  const { holdings, resourceIds, reviewIds, interrupted } = batches[batchIndex]!;
  const hasNext = batchIndex + 1 < batches.length || tail !== null;
  const selectedHoldings = useMemo(() => holdings.filter(item => resourceIds.has(item.file.id)), [holdings, resourceIds]);
  const [selectionOpen, setSelectionOpen] = useState(resourceIds.size === 0);
  const [reviewRevision, setReviewRevision] = useState(0);
  const [acknowledgements, setAcknowledgements] = useState<ReviewAcknowledgements>({ ...EMPTY_ACKNOWLEDGEMENTS });
  const [preview, replacePreview] = useState<CatalogPreview | null>(null);
  const [materialTypes, setMaterialTypes] = useState<ReadonlyMap<string, MaterialType>>(new Map());
  const [selectedPreviewIds, setSelectedPreviewIds] = useState<ReadonlySet<string>>(new Set());
  const [applyResults, setApplyResults] = useState<CatalogApplyResult[] | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyRevision, setHistoryRevision] = useState(0);
  const [exportStatus, setExportStatus] = useState<string>("");
  const [exportStatusKind, setExportStatusKind] = useState<"progress" | "success" | "warning">("progress");
  const [evidenceDownload, setEvidenceDownload] = useState<EvidenceDownload | null>(null);
  const [localExportError, setLocalExportError] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [resultsDocument, setResultsDocument] = useState<unknown>(null);
  const [resumeDraft, setResumeDraft] = useState<CatalogReviewDraft | null>(() => getReviewDraft(reviewSession, library.id));
  const [refreshRecoveryAvailable, setRefreshRecoveryAvailable] = useState(true);
  const accountId = reviewSession?.accountId;
  function setPreview(next: CatalogPreview | null) {
    replacePreview(next);
    setMaterialTypes(new Map());
  }
  function submitted() {
    setHistoryRevision(value => value + 1);
    onSubmitted?.();
  }
  function refreshSuggestions(): void {
    setPreview(null);
    setApplyResults(null);
    changeSelection(new Set());
    setError(null);
    setReviewRevision(value => value + 1);
  }

  function showSuggestions(next: CatalogPreview): void {
    if (closedRef.current || resultsDocument !== null) return;
    setError(null);
    setPreview(next);
    // Selection is carried forward only for non-destructive changes. Evidence still needs a fresh decision.
    changeSelection(new Set(next.items.filter(item => canSelectCatalogItem(item) && !needsMaterialType(item)
      && !item.requiresAcknowledgement.humanConflict && !item.requiresAcknowledgement.clear
      && (!reviewIds || reviewIds.has(item.resourceId))).map(item => item.resourceId)));
  }

  function releaseEvidenceDownload(): void {
    const previous = evidenceDownloadRef.current;
    evidenceDownloadRef.current = null;
    if (previous) URL.revokeObjectURL(previous.url);
  }

  function clearEvidenceDownload(): void {
    releaseEvidenceDownload();
    setEvidenceDownload(null);
  }

  useEffect(() => {
    if (resultsDocument === null) return;
    setRefreshRecoveryAvailable(saveReviewDraft(reviewSession, { libraryId: library.id, document: resultsDocument,
      selectedResourceIds: [...selectedPreviewIds], results: applyResults ?? [] }));
  }, [applyResults, library.id, resultsDocument, reviewSession, selectedPreviewIds]);

  useEffect(() => {
    closedRef.current = false;
    setEvidenceDownload(null);
    setExportStatus("");
    setExportStatusKind("progress");
    setLocalExportError("");
    setBusy(false);
    if (!dialogRef.current?.open) dialogRef.current?.showModal();
    return () => {
      closedRef.current = true;
      exportAbortRef.current?.abort();
      exportAbortRef.current = null;
      discoveryAbortRef.current?.abort();
      discoveryAbortRef.current = null;
      releaseEvidenceDownload();
    };
  }, [accountId, api, library.id]);

  const exportActive = busy && exportAbortRef.current !== null;
  const currentDownload = evidenceDownload !== null && evidenceDownload.accountId === accountId
    && evidenceDownload.api === api && evidenceDownload.libraryId === library.id ? evidenceDownload : null;

  function closeDialog(): void {
    if (closedRef.current) return;
    closedRef.current = true;
    exportAbortRef.current?.abort();
    exportAbortRef.current = null;
    discoveryAbortRef.current?.abort();
    discoveryAbortRef.current = null;
    clearEvidenceDownload();
    setExportStatus("");
    if (resultsDocument !== null) {
      saveReviewDraft(reviewSession, {
        libraryId: library.id,
        document: resultsDocument,
        selectedResourceIds: [...selectedPreviewIds],
        results: applyResults ?? [],
      });
    }
    onClose();
  }

  function toggleResource(resourceId: string): void {
    const next = new Set(resourceIds);
    if (next.has(resourceId)) next.delete(resourceId); else next.add(resourceId);
    selectResources(next);
  }

  function selectResources(ids: ReadonlySet<string>) {
    if (direct) resetSelectionReview();
    setBatches(current => current.with(batchIndex, { holdings, resourceIds: ids }));
  }

  function resetSelectionReview(): void {
    if (direct && resultsDocument === null) refreshSuggestions();
    clearEvidenceDownload();
    setExportStatus("");
    setLocalExportError("");
  }

  function switchBatch(index: number, pages = batches) {
    if (preview && resultsDocument === null) {
      pages = pages.with(batchIndex, { ...pages[batchIndex]!, reviewIds: selectedPreviewIds });
    }
    resetSelectionReview();
    setBatches(pages);
    setBatchIndex(index);
  }

  async function selectUncatalogued(more = false): Promise<void> {
    if (discoveryAbortRef.current) return;
    const controller = new AbortController();
    discoveryAbortRef.current = controller;
    setBusy(true); setError(null);
    try {
      const selection = await loadUncataloguedPdfHoldings(api, library.id, controller.signal, more ? tail : null, more ? batches : []);
      if (closedRef.current || controller.signal.aborted) return;
      setEmptyDiscovery(!selection.batch.holdings.length);
      if (!selection.batch.holdings.length) return;
      if (more) switchBatch(batchIndex + 1, [...batches, selection.batch]);
      else {
        resetSelectionReview();
        setBatches([selection.batch]);
        setBatchIndex(0);
        if (direct) setSelectionOpen(false);
      }
      setTail(selection.next);
    } catch (caught: unknown) {
      if (!closedRef.current && !controller.signal.aborted) setError(caught);
    } finally {
      if (discoveryAbortRef.current === controller) {
        discoveryAbortRef.current = null;
        if (!closedRef.current) setBusy(false);
      }
    }
  }

  async function exportRequest(): Promise<void> {
    if (closedRef.current || !api.createCatalogBatchExportRequest || resourceIds.size < 1 || resourceIds.size > MAX_BATCH_RESOURCES) return;
    const controller = new AbortController();
    exportAbortRef.current?.abort();
    exportAbortRef.current = controller;
    clearEvidenceDownload();
    setBusy(true); setError(null); setExportStatus(""); setExportStatusKind("progress"); setLocalExportError("");
    try {
      const request = await api.createCatalogBatchExportRequest(library.id, [...resourceIds]);
      if (controller.signal.aborted || closedRef.current) return;
      const localPackage = await exportCatalogEvidenceLocally(request, fetch, controller.signal, (progress) => {
        if (controller.signal.aborted || closedRef.current) return;
        setExportStatusKind("progress");
        setExportStatus(localCatalogProgressText(language, progress));
      });
      if (controller.signal.aborted || closedRef.current) return;
      const download = {
        filename: localPackage.filename,
        blob: localPackage.blob,
        url: URL.createObjectURL(localPackage.blob),
        api,
        libraryId: library.id,
        accountId,
      };
      evidenceDownloadRef.current = download;
      setEvidenceDownload(download);
      setExportStatusKind(localPackage.failedResources > 0 ? "warning" : "success");
      setExportStatus(localCatalogReadyText(language, request.manifest.resources.length, localPackage.failedResources));
    } catch (caught: unknown) {
      if (controller.signal.aborted || closedRef.current) return;
      if (caught instanceof LocalCatalogBridgeError) {
        if (caught.code === "cancelled" || closedRef.current) return;
        setExportStatus("");
        setLocalExportError(localCatalogErrorText(language, caught.code));
      } else if (!closedRef.current) {
        setError(caught);
      }
    } finally {
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null;
        if (!closedRef.current) setBusy(false);
      }
    }
  }

  async function importResults(file: File): Promise<void> {
    setError(null);
    setAcknowledgements({ ...EMPTY_ACKNOWLEDGEMENTS });
    if (file.size < 2 || file.size > MAX_RESULTS_BYTES || !api.previewCatalogBatchResults) {
      setError(Object.assign(new Error("catalog_results_invalid"), { code: "catalog_results_invalid" })); return;
    }
    setBusy(true);
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      const nextPreview = await api.previewCatalogBatchResults(library.id, parsed);
      if (closedRef.current) return;
      setLocalExportError("");
      setApplyResults(null); setResumeDraft(null); setRefreshRecoveryAvailable(true);
      setResultsDocument(parsed);
      setPreview(nextPreview);
      setSelectedPreviewIds(new Set());
    } catch (caught: unknown) {
      if (!closedRef.current) setError(caught instanceof SyntaxError
        ? Object.assign(new Error("catalog_results_invalid"), { code: "catalog_results_invalid" }) : caught);
    } finally { if (!closedRef.current) setBusy(false); }
  }

  async function resumeReview(): Promise<void> {
    const draft = resumeDraft;
    if (!draft || !api.previewCatalogBatchResults) return;
    setResumeDraft(null);
    setBusy(true); setError(null); setAcknowledgements({ ...EMPTY_ACKNOWLEDGEMENTS });
    try {
      const nextPreview = await api.previewCatalogBatchResults(library.id, draft.document);
      if (closedRef.current) return;
      const reviewableIds = new Set(nextPreview.items.filter(item => canSelectCatalogItem(item) && !needsMaterialType(item)).map((entry) => entry.resourceId));
      // A fresh server preview can make a row reviewable again after undo or a later edit.
      const results = draft.results.filter(entry => entry.status !== "stale" && (!api.catalogBatchHistory || !reviewableIds.has(entry.resourceId)
        || (entry.status !== "applied" && entry.status !== "unchanged")));
      const completedIds = new Set(results.filter((entry) => entry.status === "applied" || entry.status === "unchanged").map((entry) => entry.resourceId));
      const selected = new Set(draft.selectedResourceIds.filter((resourceId) => reviewableIds.has(resourceId) && !completedIds.has(resourceId)));
      setResultsDocument(draft.document);
      setPreview(nextPreview);
      setApplyResults(results.length > 0 ? results : null);
      setSelectedPreviewIds(selected);
      clearReviewDraft(reviewSession, library.id);
    } catch (caught: unknown) {
      if (!closedRef.current) { setResumeDraft(draft); setError(caught); }
    } finally { if (!closedRef.current) setBusy(false); }
  }

  function changeSelection(ids: ReadonlySet<string>): void {
    setSelectedPreviewIds(ids);
    setAcknowledgements({ ...EMPTY_ACKNOWLEDGEMENTS });
  }

  function changeTypes(ids: string[], type: MaterialType | undefined) {
    const next = new Map(materialTypes);
    const selected = new Set(selectedPreviewIds);
    for (const id of ids) {
      if (type) {
        next.set(id, type);
        selected.add(id);
      } else {
        next.delete(id);
        selected.delete(id);
      }
    }
    setMaterialTypes(next);
    changeSelection(selected);
  }

  const selectedItems = preview?.items.filter((item) => selectedPreviewIds.has(item.resourceId)) ?? [];
  const acknowledged = selectedItems.every((item) =>
    (!needsMaterialType(item) || materialTypes.has(item.resourceId))
    && (!item.requiresAcknowledgement.evidence || acknowledgements.evidence)
    && (!item.requiresAcknowledgement.humanConflict || acknowledgements.humanConflict)
    && (!item.requiresAcknowledgement.clear || acknowledgements.clear));

  async function apply(): Promise<void> {
    if (!preview || !api.applyCatalogBatchResults || selectedPreviewIds.size < 1 || !acknowledged) return;
    setBusy(true); setError(null);
    try {
      const response = await api.applyCatalogBatchResults(
        library.id,
        preview.planId,
        selectedItems.map((entry) => ({
          resourceId: entry.resourceId,
          previewVersion: entry.previewVersion,
          ...(needsMaterialType(entry) ? { materialType: materialTypes.get(entry.resourceId)! } : {}),
          ...(entry.requiresAcknowledgement.evidence && acknowledgements.evidence ? { acknowledgeEvidence: true as const } : {}),
          ...(entry.requiresAcknowledgement.humanConflict && acknowledgements.humanConflict ? { acknowledgeHumanConflict: true as const } : {}),
          ...(entry.requiresAcknowledgement.clear && acknowledgements.clear ? { acknowledgeClear: true as const } : {}),
        })),
      );
      if (closedRef.current) return;
      setApplyResults((previous) => [...new Map([...(previous ?? []), ...response.results].map((entry) => [entry.resourceId, entry])).values()]);
      const outcomes = new Map(response.results.map(entry => [entry.resourceId, entry.status]));
      changeSelection(new Set(selectedItems.filter(item => canSelectCatalogItem(item, outcomes.get(item.resourceId)))
        .map(item => item.resourceId)));
      if (response.results.some((entry) => entry.status === "applied")) {
        setHistoryRevision(n => n + 1);
        onApplied();
      }
    } catch (caught: unknown) {
      if (!closedRef.current) setError(caught);
    } finally { if (!closedRef.current) setBusy(false); }
  }

  // The review selection supersedes the input batch.
  const history = historyOnly || historyOpen;
  const reviewHoldings = useReviewHoldings(api, library.id, holdings, history ? null : preview, selectedPreviewIds);
  const assistant = useCatalogAssistant(library.id, reviewHoldings, preview ? selectedPreviewIds : resourceIds, zh, history, covered);
  // Only a server preview requested with these exact editions can open the original.
  const originals = useMemo(() => new Map(selectedHoldings.filter(row => row.sourceId && row.file.mediaType === "application/pdf")
    .map(row => [row.file.id, row])), [selectedHoldings]);

  const Exchange = direct ? "details" : "div";
  const Selection = direct ? "details" : "div";
  const importLabel = direct ? (zh ? "导入核验结果" : "Import review results") : t("batchCatalog.importTitle");
  return (
    <dialog ref={dialogRef} data-assistant={assistant?.presentation} className="batch-naming-modal batch-catalog-modal catalog-dialog" aria-labelledby="batch-catalog-title" onClose={closeDialog} onCancel={(event) => {
      event.preventDefault();
      if (!busy || exportActive) closeDialog();
    }}>
      <div ref={assistant?.available ? assistant.setDialogHost : undefined} />
      <div className="batch-catalog-body" inert={assistant?.presentation === "expanded"}>
      <div className="batch-naming-heading">
        <h2 id="batch-catalog-title">{historyOnly ? (language === "zh-CN" ? "编目记录" : "Cataloguing history") : t("batchCatalog.title")}</h2>
        <AssistantButton zh={zh} className="button button--quiet" />
        <button className="button button--quiet" type="button" disabled={busy && !exportActive} onClick={closeDialog}>{t("batchCatalog.close")}</button>
      </div>
      {error !== null && <div className="alert alert--error" role="alert">
        {direct && !resultsDocument && typeof error === "object" && "code" in error && error.code === "plan_expired"
          ? (zh ? "建议已过期。请重新核对后应用，已完成的修改仍会保留。" : "Refresh the suggestions before applying. Previous changes are retained.")
          : describeError(error, language)}
      </div>}
      {api.catalogBatchHistory && api.catalogBatchHistoryRows && api.undoCatalogBatch && <>
        {!historyOnly && <button type="button" className="button button--quiet" aria-expanded={historyOpen} disabled={busy}
          onClick={() => setHistoryOpen(open => !open)}>{language === "zh-CN" ? "编目变更记录与撤销" : "Cataloguing history and undo"}</button>}
        {(historyOnly || historyOpen) && <BatchCatalogHistory key={historyRevision} api={api} libraryId={library.id}
          initialBatchId={applyResults?.some(row => row.status === "applied") ? preview?.planId : undefined}
          busy={busy} onBusy={setBusy} onUndo={batchId => {
          if (preview?.planId === batchId) {
            if (resultsDocument !== null) {
              setResultsDocument(null); setResumeDraft(null);
              clearReviewDraft(reviewSession, library.id);
            }
            refreshSuggestions();
          }
          onApplied();
        }} />}
      </>}
      {!historyOnly && <>
      {api.previewCatalogueTable && api.discoverLibraryCatalogue && api.applyCatalogBatchResults &&
        <CatalogueTableImport api={api} libraryId={library.id} zh={zh} busy={busy} onBusy={setBusy}
          selected={holdings.length || initialHoldings.length ? selectedHoldings : undefined}
          onApplied={() => { setHistoryRevision(n => n + 1); onApplied(); }} />}
      {localExportError && <div className="alert alert--error" role="alert">{direct ? <>
        {zh ? "暂时无法准备这些文献的核验材料。" : "Could not prepare the selected documents for review."}
        <details><summary>{zh ? "故障详情" : "Troubleshooting"}</summary>{localExportError}</details>
      </> : localExportError}</div>}
      {resumeDraft && <div className="alert alert--warning" role="status">
        <span>{t("batchCatalog.resumeHint")}</span>
        <button className="button button--small" type="button" disabled={busy} onClick={() => void resumeReview()}>{t("batchCatalog.resume")}</button>
      </div>}
      {resultsDocument !== null && !refreshRecoveryAvailable && <div className="alert alert--warning" role="status">
        {language === "zh-CN"
          ? "浏览器存储不可用或已满。当前页面仍可继续审阅；刷新前请完成审阅，刷新后可能无法恢复这份草稿。"
          : "Browser storage is unavailable or full. You can keep reviewing on this page, but this draft may not survive a refresh."}
      </div>}
      {busy && (!direct || !exportStatus) && <p className="catalog-busy" role="status">
        {exportActive && direct ? (zh ? "正在读取所选文献…" : "Reading the selected documents…")
          : (zh ? "正在处理，请稍候…" : "Working, please wait…")}
      </p>}
      <div className="catalog-preparation">
      <section aria-label={direct ? (zh ? "选择文献" : "Select documents") : t("batchCatalog.exportTitle")}>
        {!direct && <h3>{t("batchCatalog.exportTitle")}</h3>}
        {direct && !initialHoldings.length && api.queueLibraryCataloguing &&
          <QueueCatalogue api={api} libraryId={library.id} filter="uncatalogued" visible={!holdings.length && resultsDocument === null}
            disabled={busy} onBusy={setBusy} onSubmitted={submitted} />}
        <Selection className={direct ? "catalog-selection" : undefined} {...(direct && {
          open: selectionOpen, onToggle: (event: React.ToggleEvent<HTMLElement>) => setSelectionOpen((event.currentTarget as HTMLDetailsElement).open),
        })}>
        {direct && <summary>{holdings.length ? <>{t("batchCatalog.selected", { count: resourceIds.size })} · {zh ? "更改选择" : "Change selection"}</>
          : (zh ? "选择文献" : "Select documents")}</summary>}
        <div className="batch-catalog-selection-actions">
          {(!direct || !holdings.length) && api.discoverLibraryCatalogue && <button className="button button--quiet" type="button" disabled={busy} onClick={() => void selectUncatalogued()}>
            {direct ? (zh ? "分批审阅未编目 PDF" : "Review uncatalogued PDFs in batches") : (zh ? "选择未编目 PDF" : "Select uncatalogued PDFs")}</button>}
          {holdings.length > 0 && <><button className="button button--quiet" type="button" disabled={busy} onClick={() => selectResources(new Set(holdings.map(entry => entry.file.id)))}>{t("batchCatalog.selectAll", { count: holdings.length })}</button>
          <button className="button button--quiet" type="button" disabled={busy} onClick={() => selectResources(new Set())}>{t("batchCatalog.clear")}</button></>}
          {!direct && <strong>{t("batchCatalog.selected", { count: resourceIds.size })}</strong>}
        </div>
        {emptyDiscovery && <p role="status">{zh ? "当前没有未编目的 PDF。" : "No uncatalogued PDFs found."}</p>}
        {!direct && batchIndex === 0 && hasNext && (
          <div className="alert alert--warning" role="status">
            {language === "zh-CN"
              ? "已选择前 500 个未编目 PDF；仍有更多未编目 PDF，请分批处理。"
              : "Selected the first 500 uncatalogued PDFs; more remain and require another batch."}
          </div>
        )}
        <div className="batch-catalog-resource-list">
          {holdings.map((holding) => (
            <label key={holding.file.id}>
              <input type="checkbox" checked={resourceIds.has(holding.file.id)} disabled={busy} onChange={() => toggleResource(holding.file.id)} />
              <span>{holding.file.displayName}</span>
            </label>
          ))}
        </div>
        </Selection>
        {(batchIndex > 0 || hasNext) && <nav className="catalog-review-pages" aria-label={zh ? "文献分批" : "Document batches"}>
          {batchIndex > 0 && <button type="button" disabled={busy} onClick={() => switchBatch(batchIndex - 1)}>{zh ? "上一批" : "Previous batch"}</button>}
          <span>{zh ? `第 ${batchIndex + 1} 批 · 仅处理本批所选文献` : `Batch ${batchIndex + 1} · Actions apply to this batch only`}</span>
          {hasNext && <button type="button" disabled={busy} onClick={() => {
            if (batchIndex + 1 < batches.length) switchBatch(batchIndex + 1);
            else void selectUncatalogued(true);
          }}>{zh ? "下一批" : "Next batch"}</button>}
        </nav>}
        {direct && selectedHoldings.length > 0 && resultsDocument === null &&
          <BatchCatalogSuggestions key={reviewRevision} api={api} libraryId={library.id} holdings={selectedHoldings}
            preview={preview} busy={busy} onBusy={setBusy} onPreview={showSuggestions} onRefresh={refreshSuggestions}
            interrupted={interrupted ?? null} onInterrupted={request => setBatches(current =>
              current.with(batchIndex, { ...current[batchIndex]!, interrupted: request }))}
            onSubmitted={submitted} />}
        {direct && resultsDocument === null && preview && (error !== null || applyResults?.some(row => row.status === "stale" || row.status === "conflict")) &&
          <button type="button" className="button button--quiet" disabled={busy} onClick={refreshSuggestions}>
            {zh ? "重新核对建议" : "Refresh suggestions"}
          </button>}
      </section>
      <Exchange className="catalog-preparation">
        {direct && <summary>{zh ? "导出证据包或导入外部审阅结果" : "Export evidence or import external reviews"}</summary>}
        <section>
        {api.createCatalogBatchExportRequest && (!direct || (!exportActive && !currentDownload && resourceIds.size > 0)) &&
          <button className="button button--primary" type="button" disabled={busy || resourceIds.size < 1} onClick={() => void exportRequest()}>
            {localCatalogText(language, "generate")}
          </button>}
        {exportStatus && (
          <div className={`alert ${exportStatusKind === "success" ? "alert--success" : "alert--warning"}`} role="status">
            {exportStatus}
          </div>
        )}
        {currentDownload && (
          <a className="button button--quiet" href={currentDownload.url} download={currentDownload.filename} onClick={(event) => {
            if (closedRef.current || evidenceDownloadRef.current !== currentDownload) event.preventDefault();
          }}>{localCatalogText(language, "download")}</a>
        )}
      </section>
      <section aria-label={importLabel}>
        {!direct && <h3>{importLabel}</h3>}
        {direct && <button className="button button--quiet" type="button" disabled={busy} onClick={() => reviewFileRef.current?.click()}>{importLabel}</button>}
        <input ref={reviewFileRef} hidden={direct} aria-label={importLabel} type="file" accept="application/json,.json" disabled={busy} onChange={(event) => {
          const file = event.target.files?.[0]; if (file) void importResults(file); event.currentTarget.value = "";
        }} />
      </section>
      </Exchange>
      </div>
      {preview && (
        <section aria-labelledby="batch-catalog-preview-title">
          <h3 id="batch-catalog-preview-title">{direct ? (zh ? "审阅编目建议" : "Review cataloguing suggestions") : t("batchCatalog.previewTitle")}</h3>
          <BatchCatalogReview key={preview.planId} preview={preview} selected={selectedPreviewIds}
            openPageFor={id => {
              const holding = originals.get(id);
              return holding && onPreviewPage && resultsDocument === null
                ? (page, trigger) => onPreviewPage(holding, page, trigger) : undefined;
            }}
            materialTypes={materialTypes} onTypesChange={changeTypes}
            onSelectionChange={changeSelection} acknowledgements={acknowledgements} onAcknowledge={setAcknowledgements}
            busy={busy} results={applyResults} />
          <button className="button button--primary" type="button" disabled={busy || selectedPreviewIds.size < 1 || !acknowledged} onClick={() => void apply()}>{t("batchCatalog.apply", { count: selectedPreviewIds.size })}</button>
        </section>
      )}
      {applyResults && <div className={`alert ${applyResults.every((item) => item.status === "applied" || item.status === "unchanged") ? "alert--success" : "alert--warning"}`} role="status">{t("batchCatalog.applyResult", { applied: applyResults.filter((entry) => entry.status === "applied").length, total: applyResults.length })}</div>}
      </>}
      </div>
    </dialog>
  );
}
