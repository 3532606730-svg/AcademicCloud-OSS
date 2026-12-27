import { useEffect, useRef, useState } from "react";
import type { CatalogBatchHistoryItem, CatalogBatchHistoryPage, CatalogBatchHistoryRow, CataloguingProgress, CatalogUndoResult } from "../../backend/src/catalog-batch/history.ts";
import type { AcademicCloudApi } from "./api.ts";
import { useCatalogFieldDisplay } from "./batch-catalog-review.tsx";
import { CataloguingTiming } from "./cataloguing-timing.tsx";

const undoStatus: Record<CatalogUndoResult["status"], [string, string]> = {
  stopped: ["已停止", "Stopped"], undone: ["已撤销", "Undone"], already_undone: ["此前已撤销", "Previously undone"],
  changed: ["后来已有修改，已保留", "Later edits preserved"], collision: ["原文件名已被占用", "Original filename is in use"],
  unavailable: ["资料不可用", "Resource unavailable"], conflict: ["未能恢复，可重试", "Could not restore; retry available"],
};

export function cataloguingOutcomeText(results: CataloguingProgress["outcomes"], zh: boolean) {
  const parts: string[] = [];
  if (!results) return "";
  const { suggestions, autoApplied, noBibliography, unverified } = results;
  if (suggestions) parts.push(zh ? `已生成建议 ${suggestions} 份` : `Suggestions generated for ${suggestions}`);
  if (autoApplied) parts.push(zh ? `曾自动写入 ${autoApplied} 份` : `Automatic edits made to ${autoApplied}`);
  if (noBibliography) parts.push(zh ? `未生成 AI 题录 ${noBibliography} 份` : `No AI record generated for ${noBibliography}`);
  if (unverified) parts.push(zh ? `缺少 AI 结果记录 ${unverified} 份` : `AI outcome unavailable for ${unverified}`);
  return parts.join(" · ");
}

export function cataloguingProgressText(progress: CataloguingProgress, zh: boolean): string {
  const { queued, running, succeeded, failed, stopped, detached } = progress;
  const parts: string[] = [];
  if (queued) parts.push(zh ? `排队 ${queued} 份` : `${queued} queued`);
  if (running) parts.push(zh ? `正在处理 ${running} 份` : `${running} running`);
  if (succeeded) parts.push(cataloguingOutcomeText(progress.outcomes, zh) ||
    (zh ? `已处理 ${succeeded} 份，题录结果待核实` : `Processed ${succeeded}, catalogue results unverified`));
  if (failed) parts.push(zh ? `处理失败 ${failed} 份` : `${failed} failed`);
  if (stopped) parts.push(zh ? `已停止 ${stopped} 份` : `Stopped ${stopped} ${stopped === 1 ? "task" : "tasks"}`);
  if (detached) parts.push(zh ? `${detached} 份已在其他批次重试` : `${detached} retried in another batch`);
  return parts.join(" · ");
}

export function scheduleBatchRefresh(signal: AbortSignal, refresh: () => void) {
  if (signal.aborted) return;
  const timer = window.setTimeout(check, 5000);
  function cancel() {
    window.clearTimeout(timer);
    document.removeEventListener("visibilitychange", check);
    signal.removeEventListener("abort", cancel);
  }
  function check() {
    if (document.hidden) document.addEventListener("visibilitychange", check);
    else { cancel(); refresh(); }
  }
  signal.addEventListener("abort", cancel, {once: true});
}

function batchSummary(batch: CatalogBatchHistoryItem, zh: boolean) {
  const parts = [new Date(batch.appliedAt).toLocaleString(zh ? "zh-CN" : "en")];
  if (batch.state === "stopped" && !batch.progress?.stopped) parts.push(zh ? "已停止" : "Stopped");
  if (batch.state === "processing") {
    if (!batch.pendingCount) parts.push(zh ? "正在准备编目" : "Preparing batch");
    else if (!batch.progress) parts.push(zh ? `处理中，待完成 ${batch.pendingCount} 项` : `Processing, ${batch.pendingCount} pending`);
  }
  const progress = batch.progress && cataloguingProgressText(batch.progress, zh);
  if (progress) parts.push(progress);
  if (batch.existing) parts.push((zh ? "已有任务 · " : "Existing tasks · ") + cataloguingProgressText(batch.existing, zh));
  if (batch.previousOutcomes) parts.push((zh ? "此前任务 · " : "Prior work · ") + cataloguingOutcomeText(batch.previousOutcomes, zh));
  parts.push(zh ? `已修改 ${batch.count} 项，已撤销 ${batch.undoneCount} 项`
    : `${batch.count} ${batch.count === 1 ? "change" : "changes"}, ${batch.undoneCount} undone`);
  return parts.join(" · ");
}

export function BatchCatalogHistory({ api, libraryId, initialBatchId, busy, onBusy, onUndo }: { api: AcademicCloudApi; libraryId: string; initialBatchId?: string | undefined;
  busy: boolean; onBusy: (busy: boolean) => void; onUndo: (batchId: string) => void }) {
  const { zh, label, value, changedReference } = useCatalogFieldDisplay();
  function describeChange({ field, before, after }: CatalogBatchHistoryRow["fields"][number]) {
    const from = value(before, field), to = value(after, field);
    if (field === "authorityLinks" && from === to) return changedReference(from);
    return `${from} → ${to}`;
  }
  const [cursors, setCursors] = useState<Array<number | undefined>>([undefined]);
  const cursor = cursors.at(-1);
  const [page, setPage] = useState<CatalogBatchHistoryPage | null>(null);
  const [selected, setSelected] = useState<string | null>(initialBatchId ?? null);
  const selectedBatch = page?.items.find(batch => batch.batchId === selected);
  const [rows, setRows] = useState<CatalogBatchHistoryRow[] | null>(null);
  const [outcomes, setOutcomes] = useState<CatalogUndoResult[] | null>(null);
  const [historyError, setHistoryError] = useState(false);
  const [rowsError, setRowsError] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [revision, setRevision] = useState(0);
  const [rowsRevision, setRowsRevision] = useState(0);
  const submitting = useRef(false);
  const historyRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    historyRequest.current = controller;
    async function load() {
      if (controller.signal.aborted) return;
      try {
        const result = await api.catalogBatchHistory!(libraryId, cursor, controller.signal);
        if (controller.signal.aborted) return;
        setPage(result);
        setHistoryError(false);
        setRechecking(false);
        if (result.items.some(batch => batch.state === "processing" || batch.existing?.queued || batch.existing?.running)) {
          scheduleBatchRefresh(controller.signal, load);
        }
      } catch { if (!controller.signal.aborted) setHistoryError(true); }
    }
    void load();
    return () => controller.abort();
  }, [api, libraryId, cursor, revision]);
  const batchId = selectedBatch?.batchId;
  const count = selectedBatch?.count;
  const undoneCount = selectedBatch?.undoneCount;
  useEffect(() => {
    if (!batchId || !count) return;
    const controller = new AbortController();
    void api.catalogBatchHistoryRows!(libraryId, batchId, controller.signal).then(result => {
      if (!controller.signal.aborted) { setRows(result.items); setRowsError(false); }
    }, () => { if (!controller.signal.aborted) setRowsError(true); });
    return () => controller.abort();
  }, [api, libraryId, batchId, count, undoneCount, rowsRevision]);

  async function resume() {
    if (!selectedBatch?.scan || submitting.current || !api.resumeLibraryCataloguing) return;
    submitting.current = true;
    historyRequest.current?.abort();
    onBusy(true);
    try {
      const result = await api.resumeLibraryCataloguing(libraryId, selectedBatch.batchId);
      if (result.libraryId !== libraryId || result.batchId !== selectedBatch.batchId || result.filter !== selectedBatch.scan.filter) {
        throw new Error("cataloguing_scope_changed");
      }
      setRechecking(true);
      setRevision(current => current + 1);
    } catch {
      setHistoryError(true);
    } finally { submitting.current = false; onBusy(false); }
  }

  async function undo() {
    if (!selected || submitting.current) return;
    submitting.current = true;
    historyRequest.current?.abort();
    onBusy(true);
    try {
      const { results } = await api.undoCatalogBatch!(libraryId, selected);
      setOutcomes(results);
      setRechecking(true);
      setRevision(current => current + 1);
      // The plan is closed even when later edits prevent every restoration.
      onUndo(selected);
    } catch {
      setHistoryError(true);
    } finally { submitting.current = false; onBusy(false); }
  }
  const outcomeById = new Map(outcomes?.map(result => [result.resourceId, result]));
  function openBatch(id: string | null) {
    setSelected(id); setRows(null); setOutcomes(null); setRowsError(false);
  }
  function changePage(next: Array<number | undefined>) {
    openBatch(null); setPage(null); setHistoryError(false); setCursors(next);
  }
  return <section aria-label={zh ? "编目变更记录" : "Cataloguing change history"}>
    {(historyError || rowsError) && <p role="alert">{zh ? "暂时无法核实操作结果。" : "Could not verify the result."} <button type="button" disabled={busy} onClick={() => {
      if (historyError) setRevision(n => n + 1);
      if (rowsError) setRowsRevision(n => n + 1);
    }}>{zh ? "刷新记录" : "Refresh history"}</button></p>}
    {!page && !historyError && <p role="status">{zh ? "正在读取编目记录…" : "Loading cataloguing history…"}</p>}
    {page?.items.length === 0 && <p>{zh ? "本账户暂无批量编目变更记录。" : "No recorded cataloguing batches for this account."}</p>}
    {page && page.items.length > 0 && <ul>{page.items.map(batch => <li key={batch.batchId}>
      <button className="button button--quiet" type="button" disabled={busy} aria-expanded={batch.batchId === selected}
        onClick={() => openBatch(selected === batch.batchId ? null : batch.batchId)}>
        {batchSummary(batch, zh)}
      </button>
      {!historyError && !rechecking && <CataloguingTiming batch={batch} zh={zh} estimating={batch.state !== "stopped" && !batch.scan} />}
      {batch.batchId === selected && <>
        {batch.scan && <p>
          {batch.scan.filter === "uncatalogued" ? (zh ? "未编目文献" : "Uncatalogued documents") : (zh ? "不完整书目" : "Incomplete records")}
          {zh ? `已检查 ${batch.scan.scanned} 份，尚未扫描完毕。` : ` · ${batch.scan.scanned} checked. Scan incomplete.`}
          {api.resumeLibraryCataloguing && <button type="button" className="button" disabled={busy || historyError || rechecking} onClick={() => void resume()}>
            {zh ? "继续扫描本批文献" : "Resume this scan"}</button>}
        </p>}
        {!!rows?.length && <ul>{rows.map(row => <li key={row.resourceId}>
          <details><summary>{row.beforeName === row.afterName ? row.afterName : `${row.beforeName} → ${row.afterName}`}</summary>
            {row.fields.filter(field => field.field !== "displayName").map(field => <p key={field.field}><strong>{label(field.field)}</strong>{" "}
              {describeChange(field)}</p>)}
          </details>
          {outcomeById.has(row.resourceId) ? <span>{undoStatus[outcomeById.get(row.resourceId)!.status][zh ? 0 : 1]}</span> : row.undone && <span>{undoStatus.undone[zh ? 0 : 1]}</span>}
        </li>)}</ul>}
        {outcomes?.some(row => row.status === "unavailable") && <p>{zh ? "部分资料已不可用。" : "Some resources are unavailable."}</p>}
        {batch.count === 0 && batch.state !== "processing" && <p>{zh ? "本批没有写入书目修改。" : "No catalogue changes were written in this batch."}</p>}
        {(batch.state === "processing" || (batch.undoneCount < batch.count && rows?.some(row => !row.undone))) && <button className="button" type="button" disabled={busy || historyError || rechecking} onClick={() => void undo()}>
          {batch.state === "processing"
            ? batch.count > batch.undoneCount
              ? (zh ? "停止本批并撤销已写入的修改" : "Stop batch and undo its changes")
              : (zh ? "停止本批编目" : "Stop cataloguing batch")
            : (zh ? "撤销本批编目修改" : "Undo this cataloguing batch")}</button>}
      </>}
    </li>)}</ul>}
    {cursors.length > 1 && <button type="button" disabled={busy} onClick={() => changePage(cursors.slice(0,-1))}>{zh ? "上一页记录" : "Previous history page"}</button>}
    {page?.nextCursor && <button type="button" disabled={busy} onClick={() => changePage([...cursors,page.nextCursor!])}>{zh ? "下一页记录" : "Next history page"}</button>}
  </section>;
}
