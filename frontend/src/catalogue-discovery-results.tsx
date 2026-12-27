import { isSelectedHoldings, MAX_SELECTED_HOLDINGS, type SelectedHolding } from "../../backend/src/drive/document-source.ts";
import { useEffect, useState } from "react";
import type { LibraryTextBatch } from "../../backend/src/retrieval/library-text-processing.ts";
import type { AcademicCloudApi, CatalogueDiscoveryPage, CataloguingQueueResult } from "./api.ts";
import { useLanguage } from "./i18n-react.tsx";
import { CataloguingTiming } from "./cataloguing-timing.tsx";
import { cataloguingOutcomeText, cataloguingProgressText, scheduleBatchRefresh } from "./batch-catalog-history.tsx";

type Filter = CataloguingQueueResult["filter"];
type Props = { api: AcademicCloudApi; libraryId: string };

export function CatalogueDiscoveryResults({ api, libraryId }: Props) {
  const zh = useLanguage().language === "zh-CN";
  const [filter, setFilter] = useState<Filter>("uncatalogued");
  return <section className="agent-decision" aria-label={zh ? "馆藏编目清单" : "Library catalogue results"}>
    <label>{zh ? "书目状态" : "Catalogue status"} <select value={filter} onChange={event => setFilter(event.target.value === "incomplete" ? "incomplete" : "uncatalogued")}>
      <option value="uncatalogued">{zh ? "未编目" : "Uncatalogued"}</option>
      <option value="incomplete">{zh ? "元数据不完整" : "Incomplete metadata"}</option>
    </select></label>
    <CatalogueRows key={libraryId+filter} api={api} libraryId={libraryId} filter={filter} />
  </section>;
}

function CatalogueRows({ api, libraryId, filter }: Props & {filter:Filter}) {
  const zh = useLanguage().language === "zh-CN";
  const [cursor, setCursor] = useState<string | null>(null), [retry,setRetry] = useState(0);
  const [page, setPage] = useState<CatalogueDiscoveryPage | null>(), [seen, setSeen] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setPage(undefined);
    async function load() {
      const visited = new Set<string | null>();
      let after = cursor;
      // Discovery pages follow the holding cursor and may contain no matching PDFs.
      while (!visited.has(after)) {
        visited.add(after);
        const next = await api.discoverLibraryCatalogue!(libraryId,filter,after,controller.signal);
        controller.signal.throwIfAborted();
        if (next.entries.length || next.nextCursor === null) { setPage(next); return; }
        after = next.nextCursor;
      }
      throw new Error("catalogue_cursor_repeated");
    }
    void load().catch(() => { if (!controller.signal.aborted) setPage(null); });
    return () => controller.abort();
  },[api,libraryId,filter,cursor,retry]);
  const ocr = { shared: zh ? "有共享 OCR" : "Shared OCR", personal: zh ? "有我的 OCR" : "My OCR",
    none: zh ? "无留存 OCR" : "No retained OCR", no_current_source: zh ? "当前来源不可用" : "No current source" };
  const index = { indexed: zh ? "已索引（至少一页）" : "Indexed (one or more pages)", unindexed: zh ? "未索引" : "Not indexed",
    no_current_source: zh ? "当前来源不可用" : "No current source" };
  return <>
    {page === undefined ? <p role="status">{zh ? "正在读取馆藏清单…" : "Loading catalogue results…"}</p> : page === null
      ? <p role="alert">{zh ? "未能读取馆藏清单。" : "Could not read the catalogue."} <button type="button" onClick={() => setRetry(n=>n+1)}>{zh ? "重试" : "Retry"}</button></p>
      : <><details open><summary>{seen && !page.entries.length ? (zh ? `共 ${seen} 份 PDF` : `${seen} PDFs`) : seen || page.nextCursor ? (zh ? `第 ${seen+1}–${seen+page.entries.length} 份` : `PDFs ${seen+1}–${seen+page.entries.length}`)
        : (zh ? `共 ${page.entries.length} 份 PDF` : `${page.entries.length} PDFs`)}</summary>
        <ul>{page.entries.map(row=><li key={row.holding.file.id}><span dir="auto">{row.holding.file.displayName}</span> · {ocr[row.retainedOcr]} · {index[row.sharedIndex]}</li>)}</ul>
      </details>
      {page.nextCursor && <button type="button" onClick={() => {setSeen(seen+page.entries.length);setCursor(page.nextCursor);}}>{zh ? "下一页" : "Next page"}</button>}
      {seen>0 && <button type="button" onClick={() => {setSeen(0);setCursor(null);}}>{zh ? "回到首页" : "First page"}</button>}
      </>}
    {api.queueLibraryCataloguing && <QueueCatalogue api={api} libraryId={libraryId} filter={filter} visible={!!page?.canQueue && (seen>0 || page.entries.length>0)} />}
  </>;
}

export function QueueCatalogue({ api, libraryId, filter, visible, onSubmitted, onBusy, disabled }: Props & {
  filter: Filter; visible: boolean; onSubmitted?: () => void; onBusy?: (busy: boolean) => void; disabled?: boolean;
}) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const [requestId] = useState(() => crypto.randomUUID());
  const [result, setResult] = useState<"idle"|"submitting"|"failed"|CataloguingQueueResult>("idle");
  const batch = typeof result === "object" ? result : null;
  async function queue() {
    onBusy?.(true);
    setResult("submitting");
    try {
      const next = await api.queueLibraryCataloguing!(libraryId,filter,requestId);
      setResult(next);
      if (next.state === "submitted") onSubmitted?.();
    } catch { setResult("failed"); }
    finally { onBusy?.(false); }
  }
  if (!visible) return null;
  if (batch && batch.state !== "scanning") return <LibraryBatchProgress api={api} libraryId={libraryId} batchId={batch.batchId} initial={batch} />;
  const action = filter === "uncatalogued" ? (zh ? "编目全部未编目文献" : "Catalogue all uncatalogued PDFs")
    : (zh ? "补全全部不完整书目" : "Catalogue all incomplete records");
  return <>
    <button type="button" className="button" disabled={disabled || result === "submitting"} onClick={() => void queue()}>{result === "submitting"
      ? (zh ? "正在检查文献…" : "Checking documents…") : result === "failed" || batch ? (zh ? "继续编目" : "Resume cataloguing") : action}</button>
    {result === "failed" && <p role="alert">{zh ? "连接中断，可从上次进度继续。" : "Connection interrupted. Resume from the last saved position."}</p>}
  </>;
}

function describeBatch(batch: CataloguingQueueResult, zh: boolean) {
  const parts = [zh ? `已检查 ${batch.scanned} 份` : `Checked ${batch.scanned}`];
  if (batch.state === "stopped" && !batch.progress?.stopped) parts.push(zh ? "已停止" : "Stopped");
  if (batch.state === "scanning") parts.push(zh ? "正在检查馆藏" : "Checking the library");
  if (batch.progress) parts.push(cataloguingProgressText(batch.progress, zh));
  else if (batch.queued + batch.retried) parts.push(zh ? `已提交 ${batch.queued + batch.retried} 份` : `Submitted ${batch.queued + batch.retried}`);
  if (batch.existing) parts.push((zh ? "已有任务 · " : "Existing tasks · ") + cataloguingProgressText(batch.existing, zh));
  else if (batch.active) parts.push(zh ? `提交时已有 ${batch.active} 份在处理` : `${batch.active} already in progress at submission`);
  if (batch.previousOutcomes) parts.push((zh ? "此前任务 · " : "Prior work · ") + cataloguingOutcomeText(batch.previousOutcomes, zh));
  else if (batch.succeeded) parts.push(zh ? `此前已处理 ${batch.succeeded} 份` : `${batch.succeeded} previously processed`);
  if (batch.reviewAvailable) parts.push(zh ? `已有 ${batch.reviewAvailable} 份可审阅` : `${batch.reviewAvailable} ready for review at submission`);
  if (batch.skipped) parts.push(zh ? `跳过 ${batch.skipped} 份` : `${batch.skipped} skipped`);
  return parts.join(" · ");
}

function describeOcr(batch: LibraryTextBatch, zh: boolean) {
  if (!batch.total) return zh ? "没有可识别的 PDF" : "No PDFs to process";
  const { queued, running, ready, failed, no_text, unavailable } = batch.counts;
  const parts = [zh ? `文字识别 · 共 ${batch.total} 份` : `OCR · ${batch.total} ${batch.total === 1 ? "PDF" : "PDFs"}`];
  const retry = batch.automaticRetry;
  const waiting = queued - (retry?.count ?? 0);
  if (waiting) parts.push(zh ? `等待处理 ${waiting} 份` : `${waiting} queued`);
  if (retry) {
    const earliest = new Date(retry.earliestAt);
    const time = earliest.toLocaleString(zh ? "zh-CN" : "en", {hour:"numeric",minute:"2-digit"});
    const when = earliest.getTime() > Date.now() ? (zh ? `，最早 ${time}` : ` from ${time}`) : "";
    parts.push(zh ? `${retry.count} 份将自动重试${when}` : `${retry.count} awaiting automatic retry${when}`);
  }
  if (running) parts.push(zh ? `处理中 ${running} 份` : `${running} in progress`);
  if (ready) parts.push(zh ? `可检索 ${ready} 份` : `${ready} searchable`);
  if (no_text) parts.push(zh ? `未识别出文字 ${no_text} 份` : `${no_text} with no text`);
  if (failed) parts.push(zh ? `处理失败 ${failed} 份` : `${failed} failed`);
  if (unavailable) parts.push(zh ? `原件不可用 ${unavailable} 份` : `${unavailable} unavailable`);
  return parts.join(" · ");
}

type Batch = CataloguingQueueResult | LibraryTextBatch;
export function LibraryBatchProgress({api, libraryId, batchId, initial, kind = "cataloguing"}: Props & {
  batchId: string; kind?: "cataloguing" | "ocr"; initial?: Batch;
}) {
  const zh = useLanguage().language === "zh-CN";
  const [batch, setBatch] = useState<Batch | undefined>(initial);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const lookup = kind === "ocr" ? api.libraryOcrStatus?.bind(api) : api.libraryCataloguingStatus?.bind(api);
    if (!lookup) return;
    const controller = new AbortController();
    function follow(current: Batch) {
      const pending = "counts" in current ? current.counts.queued || current.counts.running
        : current.state === "scanning" || current.progress?.running || current.progress?.queued || current.existing?.running || current.existing?.queued;
      if (pending) {
        scheduleBatchRefresh(controller.signal, load);
      }
    }
    async function load() {
      try {
        const current = await lookup!(libraryId, batchId, controller.signal);
        if (controller.signal.aborted) return;
        if (current.libraryId !== libraryId || current.batchId !== batchId) throw new Error("library_batch_changed");
        setBatch(current);
        follow(current);
      } catch { if (!controller.signal.aborted) setFailed(true); }
    }
    if (initial && !retry) follow(initial);
    else void load();
    return () => controller.abort();
  }, [api, libraryId, batchId, initial, retry, kind]);
  if (failed) return <p role="alert">{kind === "ocr" ? (zh ? "暂时无法核对文字识别进度。" : "OCR progress is unavailable.")
    : (zh ? "暂时无法核对编目进度。" : "Cataloguing progress is unavailable.")} <button type="button" onClick={() => {
    setBatch(undefined); setFailed(false); setRetry(value => value + 1);
  }}>{zh ? "刷新进度" : "Refresh progress"}</button></p>;
  if (!batch) return <p role="status">{zh ? "正在核对进度…" : "Checking progress…"}</p>;
  if ("counts" in batch) return <p role="status">{describeOcr(batch, zh)}</p>;
  return <div role="status">
    <p>{describeBatch(batch, zh)}</p>
    <CataloguingTiming batch={batch} zh={zh} estimating={batch.state === "submitted"} />
  </div>;
}

/** One request names at most this many editions. */
function parts(editions: SelectedHolding[]): SelectedHolding[][] {
  const result = [];
  for (let at = 0; at < editions.length || at === 0; at += MAX_SELECTED_HOLDINGS) result.push(editions.slice(at, at + MAX_SELECTED_HOLDINGS));
  return result;
}

export function SharedOcrSelection({api, libraryId, editions}: Props & { editions: SelectedHolding[] }) {
  if (!api.requestLibraryTextProcessing || !parts(editions).every(isSelectedHoldings)) return null;
  return <OcrSubmission key={JSON.stringify([libraryId, editions])} api={api} libraryId={libraryId} editions={editions} />;
}

function OcrSubmission({api, libraryId, editions}: Props & { editions: SelectedHolding[] }) {
  const zh = useLanguage().language === "zh-CN";
  const [requests] = useState(() => parts(editions).map(part => ({ id: crypto.randomUUID(), editions: part })));
  const [batches, setBatches] = useState<LibraryTextBatch[]>([]);
  const [state, setState] = useState<"idle" | "pending" | "failed">("idle");
  async function submit() {
    if (state === "pending" || !api.requestLibraryTextProcessing) return;
    setState("pending");
    try {
      const sent = [...batches];
      for (const request of requests.slice(sent.length)) {
        const result = await api.requestLibraryTextProcessing(libraryId, request.id, request.editions);
        if (result.libraryId !== libraryId || result.selectedCount !== request.editions.length) throw new Error("library_selection_changed");
        sent.push(result);
        setBatches([...sent]);
      }
    } catch { setState("failed"); }
  }
  return <>
    {batches.map(batch => <LibraryBatchProgress key={batch.batchId} api={api} kind="ocr" libraryId={libraryId} batchId={batch.batchId} initial={batch} />)}
    {batches.length < requests.length && <button type="button" className="button button--small" disabled={state === "pending"} onClick={() => void submit()}
      title={zh ? "复用已有公共识别结果，仅处理所选馆藏的缺失文字。" : "Reuse shared results and process missing text in the selected PDFs."}>
      {state === "pending" ? (zh ? "正在提交…" : "Submitting…") : (zh ? "识别文字" : "Shared OCR")}
    </button>}
    {state === "failed" && <span role="alert">{zh ? "无法确认识别任务，请重试或刷新馆藏。" : "Could not verify shared OCR. Retry or refresh the library."}</span>}
  </>;
}
