import { useEffect, useMemo, useRef, useState } from "react";

import type {
  AcademicCloudApi,
  LibraryHolding,
  LibrarySummary,
  MetadataRecoveryItem,
  MetadataRecoveryResult,
} from "./api.ts";
import { useLanguage } from "./i18n-react.tsx";
import { libraryHoldingDisplayTitle } from "./library-display-title.ts";
import { useModalDialog } from "./use-modal-dialog.ts";

// The Core checks at most 100 source versions in one transaction.
const BATCH_SIZE = 100;

function orderedResponse<T extends { fileId: string }>(ids: string[], items: T[]): T[] {
  const byId = new Map(items.map(item => [item.fileId, item]));
  if (items.length !== ids.length || byId.size !== ids.length || ids.some(id => !byId.has(id))) {
    throw new Error("incomplete_recovery_response");
  }
  return ids.map(id => byId.get(id)!);
}

function canRecover(item: MetadataRecoveryItem): boolean {
  return item.status === "missing" || item.status === "retryable";
}

/** Explicit, bounded recovery of selected holdings through the durable queue. */
export function MetadataRecoveryDialog({
  api,
  library,
  holdings,
  returnFocus,
  onClose,
  onSettled,
}: {
  api: AcademicCloudApi;
  library: LibrarySummary;
  holdings: LibraryHolding[];
  returnFocus?: HTMLElement | null;
  onClose: () => void;
  onSettled: (results: MetadataRecoveryResult[] | null) => void;
}) {
  const { language, t } = useLanguage();
  // Parent refreshes must not replace the user's reviewed selection/snapshot.
  const [selection] = useState(() => ({ library, holdings: [...holdings] }));
  const [items, setItems] = useState<MetadataRecoveryItem[] | null>(null);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [results, setResults] = useState<MetadataRecoveryResult[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [submissionUnknown, setSubmissionUnknown] = useState(false);
  const [unknownIds, setUnknownIds] = useState<ReadonlySet<string>>(new Set());
  const [unsentIds, setUnsentIds] = useState<ReadonlySet<string>>(new Set());
  const [submitted, setSubmitted] = useState(false);
  const [revision, setRevision] = useState(0);
  const submittedRef = useRef(false);
  const closedRef = useRef(false);
  const ids = useMemo(() => selection.holdings.map(holding => holding.file.id), [selection]);
  const validSelection = selection.library.role === "manager" && ids.length > 0 && new Set(ids).size === ids.length;
  const dialogRef = useModalDialog(() => { closedRef.current = true; onClose(); }, false, returnFocus);

  useEffect(() => {
    closedRef.current = false;
    return () => { closedRef.current = true; };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setReadFailed(false);
    setItems(null);
    setSelectedIds(new Set());
    if (!validSelection || !api.getLibraryMetadataRecovery) {
      setLoading(false);
      setReadFailed(true);
      return () => controller.abort();
    }
    async function read() {
      const ordered: MetadataRecoveryItem[] = [];
      for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
        controller.signal.throwIfAborted();
        const batch = ids.slice(offset, offset + BATCH_SIZE);
        const page = await api.getLibraryMetadataRecovery!(selection.library.id, batch, controller.signal);
        ordered.push(...orderedResponse(batch, page));
      }
      if (controller.signal.aborted || closedRef.current) return;
      setItems(ordered);
      setUnknownIds(new Set());
      if (!submittedRef.current) setSelectedIds(new Set(ordered.filter(canRecover).map((item) => item.fileId)));
    }
    void read().catch(() => {
      if (!controller.signal.aborted && !closedRef.current) setReadFailed(true);
    }).finally(() => {
      if (!controller.signal.aborted && !closedRef.current) setLoading(false);
    });
    return () => controller.abort();
  }, [api, ids, revision, selection, validSelection]);

  const chosen = items?.filter((item) => canRecover(item) && selectedIds.has(item.fileId)) ?? [];
  const resultsById = new Map(results?.map((result) => [result.fileId, result]) ?? []);
  const itemsById = new Map(items?.map((item) => [item.fileId, item]) ?? []);

  function close() {
    closedRef.current = true;
    onClose();
  }

  async function submit() {
    if (submittedRef.current || loading || !validSelection || chosen.length === 0 || !api.recoverLibraryMetadata) return;
    // Synchronous guard also blocks a second activation before React rerenders.
    submittedRef.current = true;
    setSubmitted(true);
    setSubmitting(true);
    const request = chosen.map((item) => ({
      fileId: item.fileId,
      sourceVersion: item.sourceVersion,
      expectedJobId: item.job?.id ?? null,
      expectedAttempts: item.job?.attempts ?? null,
    }));
    const confirmed: MetadataRecoveryResult[] = [];
    let offset = 0;
    try {
      for (; offset < request.length && !closedRef.current; offset += BATCH_SIZE) {
        const batch = request.slice(offset, offset + BATCH_SIZE);
        const response = await api.recoverLibraryMetadata(selection.library.id, batch);
        confirmed.push(...orderedResponse(batch.map(item => item.fileId), response));
      }
    } catch {
      if (!closedRef.current) {
        setSubmissionUnknown(true);
        setUnknownIds(new Set(request.slice(offset, offset + BATCH_SIZE).map(item => item.fileId)));
        setUnsentIds(new Set(request.slice(offset + BATCH_SIZE).map(item => item.fileId)));
      }
    } finally {
      if (!closedRef.current) {
        if (confirmed.length) setResults(confirmed);
        setSubmitting(false);
      }
      // Even a closed dialog must reconcile jobs accepted by the server.
      onSettled(confirmed.length ? confirmed : null);
    }
  }

  function statusText(item: MetadataRecoveryItem | MetadataRecoveryResult): string {
    if (item.status === "active") {
      return t(item.job?.state === "running" ? "metadataRecovery.running" : "metadataRecovery.active");
    }
    return t(`metadataRecovery.${item.status}`);
  }

  return <dialog ref={dialogRef} className="batch-naming-modal metadata-recovery-modal" aria-labelledby="metadata-recovery-title">
    <div className="batch-naming-heading">
      <h2 id="metadata-recovery-title">{t("metadataRecovery.title")}</h2>
      <button className="button button--quiet" type="button" onClick={close}>{t("preview.close")}</button>
    </div>
    <p>{t("metadataRecovery.intro")}</p>
    <p className="muted">{t("metadataRecovery.persistent")}</p>
    {loading && <p role="status">{t("metadataRecovery.loading")}</p>}
    {readFailed && <p className="alert alert--error" role="alert">{t("metadataRecovery.readFailed")}</p>}
    {submissionUnknown && <p className="alert alert--error" role="alert">{t("metadataRecovery.submissionUnknown")}</p>}
    {results !== null && <p role="status">{t("metadataRecovery.resultSummary", {
      queued: results.filter((item) => item.status === "queued" || item.status === "retried").length,
      unchanged: results.filter((item) => item.status !== "queued" && item.status !== "retried").length,
    })}</p>}
    <ul className="metadata-recovery-list">
      {selection.holdings.map((holding) => {
        const item = itemsById.get(holding.file.id);
        const result = resultsById.get(holding.file.id);
        const title = libraryHoldingDisplayTitle(holding, language);
        return <li className="batch-naming-item" key={holding.file.id}>
          <label className="batch-naming-select">
            <input type="checkbox" aria-label={t("bulk.selectAria", { name: title })}
              checked={selectedIds.has(holding.file.id)}
              disabled={submitted || loading || !item || !canRecover(item)}
              onChange={() => setSelectedIds((current) => {
                const next = new Set(current);
                if (next.has(holding.file.id)) next.delete(holding.file.id);
                else next.add(holding.file.id);
                return next;
              })} />
            <span className="batch-naming-main"><strong>{title}</strong>
              {result ? <span>{statusText(result)}</span> : unknownIds.has(holding.file.id) ? <span>{t("metadataRecovery.unknownItem")}</span>
                : unsentIds.has(holding.file.id) ? <span>{t("metadataRecovery.notSubmitted")}</span> : item && <span>{statusText(item)}</span>}
            </span>
          </label>
        </li>;
      })}
    </ul>
    {!loading && items !== null && !submitted && chosen.length === 0 && <p>{t("metadataRecovery.noEligible")}</p>}
    <div className="batch-naming-actions">
      {(results === null || submissionUnknown) && !submitting && <button className="button button--quiet" type="button"
        disabled={loading || !validSelection} onClick={() => setRevision((value) => value + 1)}>{t("metadataRecovery.refresh")}</button>}
      {!submitted && <button className="button" type="button" disabled={loading || readFailed || chosen.length === 0 || !api.recoverLibraryMetadata}
        onClick={() => void submit()}>{t("metadataRecovery.submit", { count: chosen.length })}</button>}
      {submitting && <span role="status">{t("metadataRecovery.submitting")}</span>}
    </div>
  </dialog>;
}
