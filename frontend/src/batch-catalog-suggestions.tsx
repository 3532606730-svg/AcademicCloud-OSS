import { useEffect, useEffectEvent, useRef, useState } from "react";
import { MAX_SELECTED_HOLDINGS, type SelectedHolding } from "../../backend/src/drive/document-source.ts";
import type { AcademicCloudApi, CatalogPreview, LibraryHolding, MetadataCataloguingSummary } from "./api.ts";
import { useLanguage } from "./i18n-react.tsx";
import { catalogEdition } from "./assistant-context.tsx";

export type CatalogSubmission = { id: string; editions: SelectedHolding[]; confirmed: number; skipped: number; stoppedAfter?: number };

export function BatchCatalogSuggestions({ api, libraryId, holdings, preview, busy, onBusy, onPreview, onSubmitted, onRefresh,
  interrupted, onInterrupted }: {
  api: AcademicCloudApi; libraryId: string; holdings: LibraryHolding[]; preview: CatalogPreview | null;
  interrupted: CatalogSubmission | null; onInterrupted: (request: CatalogSubmission | null) => void;
  busy: boolean; onBusy: (busy: boolean) => void; onPreview: (next: CatalogPreview) => void; onSubmitted: () => void; onRefresh: () => void;
}) {
  const zh = useLanguage().language === "zh-CN";
  const [states, setStates] = useState<MetadataCataloguingSummary[] | null>(null);
  const stopped = interrupted?.stoppedAfter !== undefined ? interrupted : null;
  const retry = stopped ? null : interrupted;
  const [failed, setFailed] = useState(!!retry);
  const [revision, setRevision] = useState(0);
  const [skipped, setSkipped] = useState(0);
  const [previouslyStopped, setPreviouslyStopped] = useState(() => new Set(
    stopped?.editions.slice(stopped.confirmed, stopped.stoppedAfter).map(item => item.resourceId)));
  const [submission, setSubmission] = useState(retry);
  const active = useRef<AbortSignal | null>(null);
  const hasPreview = useEffectEvent(() => preview !== null);
  const showPreview = useEffectEvent((next: CatalogPreview) => onPreview(next));

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    active.current = signal;
    let timer: number | undefined;
    let ids = holdings.map(item => item.file.id);
    const snapshots = new Map<string, MetadataCataloguingSummary>();
    async function load() {
      try {
        const fresh = await api.getLatestLibraryMetadataSuggestionStates!(libraryId, ids, signal);
        if (signal.aborted) return;
        const expectedIds = new Set(ids);
        if (ids.length !== fresh.length || fresh.some(row => !expectedIds.delete(row.fileId))) throw new Error("incomplete_catalogue_states");
        for (const row of fresh) snapshots.set(row.fileId, row);
        const rows = [...snapshots.values()];
        setStates(rows);
        const ready = holdings.filter(item => item.sourceId && snapshots.get(item.file.id)?.state === "ai_succeeded_reviewable");
        if (ready.length && !hasPreview()) {
          const next = await api.previewCatalogSuggestions!(libraryId, ready.map(catalogEdition), signal);
          if (signal.aborted) return;
          const expected = new Set(ready.map(item => item.file.id));
          if (next.items.length !== expected.size || next.items.some(item => !expected.delete(item.resourceId))) {
            throw new Error("unexpected_catalogue_preview");
          }
          if (!hasPreview()) showPreview(next);
        }
        ids = fresh.filter(row => row.state === "running" || row.state === "queued").map(row => row.fileId);
        if (ids.length) timer = window.setTimeout(load, 5000);
      } catch {
        if (!signal.aborted) setFailed(true);
      }
    }
    if (!retry) void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [api, holdings, libraryId, revision, retry]);

  const byId = new Map(states?.map(row => [row.fileId, row.state]));
  const unsent = stopped && new Set(stopped.editions.slice(stopped.stoppedAfter).map(item => item.resourceId));
  const missing = holdings.filter(item => {
    const state = byId.get(item.file.id);
    return !previouslyStopped.has(item.file.id) && (!unsent || unsent.has(item.file.id)) && item.sourceId && !item.canonicalTitle && !item.materialClass &&
      (state === "not_run" || state === "failed" || state === "filename_inference_only");
  });
  async function start() {
    const signal = active.current;
    if (!api.queueLibraryCataloguing || busy || !signal || signal.aborted || !missing.length && !submission) return;
    // Retain the exact editions and request IDs if an acknowledgement is lost.
    let request: CatalogSubmission = submission ?? { id: crypto.randomUUID(), editions: missing.map(catalogEdition), confirmed: 0, skipped: 0 };
    setSubmission(request);
    onBusy(true);
    setFailed(false);
    try {
      while (request.confirmed < request.editions.length) {
        if (signal.aborted) return;
        const offset = request.confirmed;
        const selected = request.editions.slice(offset, offset + MAX_SELECTED_HOLDINGS);
        const result = await api.queueLibraryCataloguing(libraryId, "uncatalogued", request.id + "-" + offset, selected);
        if (signal.aborted) return;
        if (result.libraryId !== libraryId || result.selectedCount !== selected.length)
          throw new Error("unconfirmed_cataloguing");
        if (result.state === "stopped") {
          setPreviouslyStopped(previous => new Set([...previous, ...selected.map(item => item.resourceId)]));
          request = { ...request, stoppedAfter: offset + selected.length };
          break;
        }
        if (result.state !== "submitted") throw new Error("unconfirmed_cataloguing");
        request = { ...request, confirmed: offset + selected.length, skipped: request.skipped + result.skipped + result.reviewAvailable };
        setSubmission(request);
      }
      setSubmission(null);
      onInterrupted(request.stoppedAfter === undefined ? null : request);
      setSkipped(request.skipped);
      setStates(null);
      setRevision(value => value + 1);
      onSubmitted();
    } catch {
      if (!signal.aborted) {
        setFailed(true);
        onInterrupted(request);
        if (request.confirmed) onSubmitted();
      }
    } finally {
      if (!signal.aborted) onBusy(false);
    }
  }
  const progress = submission && (zh ? `已收到 ${submission.confirmed} / ${submission.editions.length} 份编目回执。`
    : `Submission receipts received for ${submission.confirmed} of ${submission.editions.length} documents. `);
  if (failed) return <div className="alert alert--warning" role="alert">
    {progress}
    {submission
      ? (zh ? "尚未收到完整回执，重试会接着处理本次选择。" : "Submission unconfirmed. Retry to continue this selection.")
      : (zh ? "暂时无法读取编目建议，请刷新或重新选择文献。" : "Could not load suggestions. Refresh or reselect the documents.")}
    <button type="button" className="button button--quiet" disabled={busy} onClick={() => {
      if (submission) void start();
      else { setFailed(false); setRevision(value => value + 1); }
    }}>{zh ? "重试" : "Retry"}</button>
  </div>;
  if (submission) return <p role="status">{progress}</p>;
  const checking = <p role="status">{zh ? "正在检查已有编目建议…" : "Checking for existing cataloguing suggestions…"}</p>;
  if (!states) return checking;
  const queued = states.filter(item => item.state === "queued").length;
  const running = states.filter(item => item.state === "running").length;
  const pending = queued + running;
  const applied = states.filter(item => item.state === "applied").length;
  const shown = new Set(preview?.items.map(item => item.resourceId));
  const unseen = holdings.some(item => item.sourceId && byId.get(item.file.id) === "ai_succeeded_reviewable" && !shown.has(item.file.id));
  const failedIds = new Set(states.filter(row => row.state === "failed" && (!previouslyStopped.has(row.fileId)
    || (row.job?.errorCode && row.job.errorCode !== "compute_authorization_changed"))).map(row => row.fileId));
  const unavailable = holdings.filter(item => !item.sourceId || byId.get(item.file.id) === "extraction_only" || failedIds.has(item.file.id));
  return <>
    {stopped && unsent && <p role="status">{zh
      ? `本段编目已停止。此前已确认 ${stopped.confirmed} 份，后续还有 ${unsent.size} 份未提交。`
      : `Cataloguing stopped for this segment. ${stopped.confirmed} confirmed earlier, ${unsent.size} not yet submitted.`}</p>}
    {pending > 0 && <p role="status">{zh ? `等待编目 ${queued} 份，正在处理 ${running} 份。可关闭窗口，稍后继续审阅。`
      : `${queued} waiting, ${running} processing. You can close this window and review later.`}</p>}
    {applied > 0 && <p role="status">{zh ? `${applied} 份已应用编目结果，可在变更记录中查看。`
      : `${applied} already applied. See cataloguing history for changes.`}</p>}
    {unavailable.length > 0 && <details><summary>{zh ? `${unavailable.length} 份暂时没有可用建议` : `${unavailable.length} without usable suggestions`}</summary>
      <ul>{unavailable.map(item => <li key={item.file.id}>{item.file.displayName} · {!item.sourceId ? (zh ? "来源不可用" : "Source unavailable")
        : byId.get(item.file.id) === "failed" ? (zh ? "上次编目失败" : "Last attempt failed") : (zh ? "未能提取完整书目" : "Incomplete extraction")}</li>)}</ul>
    </details>}
    {skipped > 0 && <p role="status">{zh ? `${skipped} 份已有记录或暂时无法重试。` : `${skipped} already recorded or unavailable for retry.`}</p>}
    {!stopped && !preview && !pending && !missing.length && !applied && !unavailable.length &&
      !states.some(row => row.state === "ai_succeeded_reviewable") && <p role="status">{zh ? "所选文献暂无待审阅的编目建议。" : "No pending suggestions for the selected documents."}</p>}
    {missing.length > 0 && api.queueLibraryCataloguing && (!skipped || stopped) &&
      <button type="button" className="button button--primary" disabled={busy} onClick={() => void start()}>
        {stopped ? (zh ? `提交未发送的文献（${missing.length} 份）` : `Submit remaining documents (${missing.length})`)
          : (zh ? `开始编目（${missing.length} 份）` : `Start cataloguing (${missing.length})`)}
      </button>}
    {unseen && !preview && checking}
    {unseen && preview && <button type="button" className="button button--quiet" disabled={busy} onClick={onRefresh}
      >{zh ? "有新建议，请重新审阅" : "New suggestions available"}</button>}
  </>;
}
