import { remainingOcrPages, ocrRecoveryMessage } from "./desktop-ocr-progress.ts";
import { pdfNoteLayoutNotice } from "./manuscript-print-input.ts";
import { useCallback, useEffect, useId, useState } from "react";
import {
  desktopHost,
  type DesktopCacheSummary,
  type CachedOcrStatus,
  type DesktopComputeCapabilities,
  type DesktopComputeJob,
  type DesktopExportReceipt,
  type DesktopLocalBookCoverage,
  type DesktopLocalSearchResult,
  type DesktopSearchRebuildState,
} from "./desktop-host.ts";
import { DesktopOcrRetentionPanel } from "./desktop-ocr-retention-panel.tsx";
import { useLanguage } from "./i18n-react.tsx";
import type { DesktopRetentionApi } from "./local-ocr-api.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import { automaticOcr, installedOcrLanguages, ocrFallbackNotice, OcrLanguageOptions } from "./desktop-ocr-options.tsx";
import { useUsualOcrEngine } from "./use-ocr-services.ts";
import { marked, searchMatchLabel } from "./search-match.tsx";
import "./desktop-workstation-panel.css";

/** A page that a recognition service could not read is done with for now, but nothing was saved for it. */
function savedPages(job: DesktopComputeJob): number { return job.processedPages - (job.failedPages ?? 0); }

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

type WorkstationActions = {
  retentionApi?: DesktopRetentionApi | undefined;
  onOpenOffline?: (() => void) | undefined;
  /** Without a page the document opens where it was left. */
  onOpenCachedPage?: ((target: { key: string; resourceId: string; sourceId: string; page?: number }) => void) | undefined;
  onCacheChanged?: (() => void) | undefined;
  disabled?: boolean;
  accountId?: string;
  section?: "ocr" | "compute" | "storage" | "export" | "advanced";
};

export function DesktopWorkstationControl(actions: WorkstationActions) {
  const { language } = useLanguage();
  const host = desktopHost();
  const [open, setOpen] = useState(false);
  if (!host) return null;
  return <>
    <button type="button" className="desktop-mode desktop-mode--trigger" aria-haspopup="dialog"
      aria-expanded={open} disabled={actions.disabled} onClick={() => setOpen(true)}>
      {language === "zh-CN" ? "桌面工作站" : "Desktop"}
    </button>
    {open && <DesktopWorkstationDialog host={host} onClose={() => setOpen(false)} {...actions} />}
  </>;
}

/** How much of a downloaded book can be searched, in one phrase. */
function textOf(coverage: DesktopLocalBookCoverage, zh: boolean): string {
  const { pageCount, nonEmptyNativePages, nativeScanPending } = coverage, recognized = coverage.recognizedMissingPages ?? coverage.ocrTextPages ?? 0;
  if (nativeScanPending) return zh ? `共 ${pageCount} 页，还没有读取文字` : `${pageCount} pages, text not read yet`;
  const searchable = Math.min(pageCount, nonEmptyNativePages + recognized);
  return searchable >= pageCount ? (zh ? `共 ${pageCount} 页，全部可以搜索` : `all ${pageCount} pages searchable`)
    : searchable ? (zh ? `共 ${pageCount} 页，${searchable} 页可以搜索` : `${searchable} of ${pageCount} pages searchable`)
    : (zh ? `共 ${pageCount} 页，是扫描图，还不能搜索` : `${pageCount} scanned pages, not searchable yet`);
}

export function DesktopWorkstationDialog({ host, onClose, onOpenOffline, onOpenCachedPage, onCacheChanged, retentionApi, section, accountId }: WorkstationActions & {
  host: NonNullable<ReturnType<typeof desktopHost>>;
  onClose: () => void;
}) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const dialog = useModalDialog(onClose);
  const [loading, setLoading] = useState(false);
  const [caps, setCaps] = useState<DesktopComputeCapabilities | null>(null);
  const [cache, setCache] = useState<DesktopCacheSummary | null>(null);
  const [coverage, setCoverage] = useState<DesktopLocalBookCoverage[]>([]);
  const [extractingKey, setExtractingKey] = useState<string | null>(null);
  const [ocrKey, setOcrKey] = useState<string | null>(null);
  const [ocrJob, setOcrJob] = useState<DesktopComputeJob | null>(null);
  const [cachedOcr, setCachedOcr] = useState<CachedOcrStatus | null>(null);
  const [undoToken, confirmUndo] = useState<string>();
  const [requestingBatch, setRequestingBatch] = useState(false);
  const [statusRefresh, setStatusRefresh] = useState(0);
  const [statusUnavailable, setStatusUnavailable] = useState(false);
  const [jobs, setJobs] = useState<DesktopComputeJob[] | null>(null);
  const [languageChoice, setLanguageChoice] = useState<string>();
  const [usualEngine] = useUsualOcrEngine(accountId);
  useEffect(() => { setLanguageChoice(undefined); setCachedOcr(null); }, [accountId]);
  useEffect(() => { confirmUndo(undefined); }, [accountId,section,cachedOcr?.undoToken]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [removeRequest, setRemoveRequest] = useState<{ key: string; title?: string } | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResult, setSearchResult] = useState<DesktopLocalSearchResult | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchRepair, setSearchRepair] = useState<"idle" | "confirm" | "running" | DesktopSearchRebuildState>("idle");
  const [retentionKey, setRetentionKey] = useState<string | null>(null);
  const [convertingDocx, setConvertingDocx] = useState(false);
  const [exportReceipt, setExportReceipt] = useState<DesktopExportReceipt | null>(null);
  const exportHelpId = useId();
  const officeStatus = caps?.engines.find(engine => engine.id === "libreoffice_headless")?.status;

  const refresh = useCallback(async (forceProbe = false) => {
    if (!host) return;
    setLoading(true);
    if (forceProbe) setStatusRefresh(value => value + 1);
    try {
      const [nextCaps, nextCache, nextCov] = await Promise.all([
        host.compute?.capabilities(forceProbe).catch(() => null) ?? Promise.resolve(null),
        host.originals?.summary?.().catch(() => null) ?? Promise.resolve(null),
        host.compute?.coverage().catch(() => []) ?? Promise.resolve([]),
      ]);
      setCaps(nextCaps);
      setCache(nextCache);
      setCoverage(nextCov);
    } finally {
      setLoading(false);
    }
  }, [host]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => host.compute?.onTextReady?.(() => {
    setStatusRefresh(value => value + 1);
    void refresh();
  }), [host, refresh]);
  useEffect(() => {
    setConfirmClear(false);
    setRemoveRequest(null);
    setStatusMessage("");
    setSearchRepair(current => current === "confirm" ? "idle" : current);
  }, [section]);
  const batchRunning = cachedOcr?.state === "running" || cachedOcr?.state === "stopping";
  const workingOcr = Boolean(ocrKey || ocrJob || batchRunning);
  useEffect(() => {
    if (requestingBatch) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function update() {
      const [jobs, batch] = await Promise.all([
        host.compute?.jobs().catch(() => []),
        host.compute?.cachedOcr?.("status").catch(() => undefined),
      ]);
      if (disposed) return;
      const job = jobs?.find(item => item.kind === "ocr" && item.state === "running") ?? null;
      if (section === "compute") setJobs(jobs ?? null);
      setOcrJob(job);
      const failed = !!host.compute?.cachedOcr && batch === undefined;
      setStatusUnavailable(failed);
      if (failed) {
        timer = setTimeout(() => void update(), 3000);
        return;
      }
      setCachedOcr(batch ?? null);
      const activeBatch = batch?.state === "running" || batch?.state === "stopping";
      if (job || ocrKey || activeBatch) timer = setTimeout(() => void update(), 500);
      else if (section === "compute") timer = setTimeout(() => void update(), 3000);
      if (!job && !ocrKey && !activeBatch && workingOcr) void refresh();
    }
    void update();
    return () => { disposed = true; clearTimeout(timer); };
  }, [host, ocrKey, refresh, section, workingOcr, requestingBatch, statusRefresh]);

  const ocrLanguages = installedOcrLanguages(caps);
  const interrupted = cachedOcr && !batchRunning && (cachedOcr.state === "stopped" || cachedOcr.failed > 0);
  const batchChoice = languageChoice ?? (interrupted ? cachedOcr.language : undefined) ?? "auto";
  // The service chosen in the settings reads these pages too. It finds the language itself.
  const service = usualEngine === "auto" ? null : usualEngine;
  const ocrLanguage = service ? "auto" : ocrLanguages.length ? (ocrLanguages.includes(batchChoice) ? batchChoice : "auto") : "";
  const ocrMethod = service ? automaticOcr("missing", service) : ocrLanguage;
  const languageNames = ocrLanguages.length ? new Intl.DisplayNames([language], { type: "language" }) : null;
  const computing = Boolean(extractingKey || workingOcr || requestingBatch);

  async function requestBatch(action: "start" | "resume" | "stop" | "undo") {
    if (!host.compute?.cachedOcr || requestingBatch) return;
    setRequestingBatch(true);
    try {
      const status = await host.compute.cachedOcr(action, action === "undo" ? undoToken : ocrMethod);
      if (action === "undo") {
        confirmUndo(undefined);
        setStatusMessage(status?.undonePages === undefined
          ? (zh ? "未能确认撤销结果，请核对最新记录。" : "Undo could not be confirmed. Check the latest records.")
          : (zh ? `已撤销 ${status.undonePages} 页，跳过 ${status.skippedBooks} 本。已校订或重新识别的页面保留。`
            : `Pages undone: ${status.undonePages}. Books skipped: ${status.skippedBooks}. Edited and rescanned pages were kept.`));
        void refresh();
        return;
      }
      setCachedOcr(status);
      if (!status && action === "resume") {
        setStatusMessage(zh ? "未能继续原批次，请核对缓存和访问权限。" : "Could not resume the previous batch. Check cached files and access.");
        void refresh(true);
      } else {
        setStatusMessage(status ? "" : zh ? "无法读取当前账户的原件缓存。" : "This account’s cached originals are unavailable.");
      }
    } catch {
      setStatusMessage(zh ? "批量识别请求未完成，请刷新状态。" : "The batch request did not finish. Refresh its status.");
    } finally { setRequestingBatch(false); }
  }

  const coverageByKey = new Map(coverage.map(item => [item.key, item]));
  const batchState = cachedOcr && (zh
    ? { running: "批量识别中", stopping: "正在停止", stopped: "已停止", finished: "处理结束" }
    : { running: "Running", stopping: "Stopping", stopped: "Stopped", finished: "Finished" })[cachedOcr.state];
  const batchLanguage = cachedOcr?.language;
  const batchLanguageName = batchLanguage === "auto" ? (zh ? "自动判断" : "Automatic") : batchLanguage && ocrLanguages.includes(batchLanguage)
    ? languageNames?.of(batchLanguage) : batchLanguage;
  let remainingPages: number | null = 0;
  for (const entry of cache?.entries ?? []) {
    const book = coverageByKey.get(entry.key);
    if (!book || book.nativeScanPending || book.layoutReviewPending || book.processedPages < book.pageCount) {
      remainingPages = null;
      break;
    }
    remainingPages += remainingOcrPages(book, ocrLanguage);
  }
  const resumeLabel = remainingPages === null || cachedOcr?.total !== cache?.entries.length
    ? (zh ? "继续识别剩余页面" : "Resume remaining pages")
    : (zh ? `继续识别剩余 ${remainingPages} 页` : `Resume ${remainingPages} remaining ${remainingPages === 1 ? "page" : "pages"}`);
  const retentionEntry = cache?.entries.find(entry => entry.key === retentionKey);
  const stale = cache?.stale ?? [];
  const cachedCount = (cache?.entries.length ?? 0) + stale.length;
  const usedRatio = cache && cache.maxBytes > 0 ? Math.min(100, Math.round((cache.totalBytes / cache.maxBytes) * 100)) : 0;

  async function handleExtract(key: string, title: string) {
    if (!host?.compute || computing) return;
    setExtractingKey(key);
    setStatusMessage(zh ? `正在本机提取《${title}》原生文本（零云端流量）…` : `Extracting native text locally for "${title}"…`);
    try {
      const res = await host.compute.extract(key);
      if (res.ok) {
        setStatusMessage(
          zh
            ? `《${title}》本机提取完成：${res.coverage.nonEmptyNativePages}/${res.coverage.pageCount} 页含原生文本，${res.coverage.missingTextPagesCount} 页缺文本（耗时 ${(res.coverage.elapsedMs / 1000).toFixed(1)}s，仅存本机）。`
            : `Extracted "${title}" locally: ${res.coverage.nonEmptyNativePages}/${res.coverage.pageCount} native text pages, ${res.coverage.missingTextPagesCount} missing (${(res.coverage.elapsedMs / 1000).toFixed(1)}s, device-local only).`,
        );
        await refresh(false);
      } else {
        setStatusMessage(res.code === "busy" ? (zh ? "已有一份文献正在提取。" : "Another document is being processed.") :
          res.code === "text_store_full" || res.code === "storage_unavailable" ? ocrRecoveryMessage(res.code, zh) :
          res.code === "limit_exceeded" ? (zh ? "这份文献超过本机单次提取上限。" : "This document exceeds the local extraction limit.") :
            res.code === "original_not_cached" ? (zh ? "请重新缓存这份原件后再提取。" : "Cache the original again before extracting text.") :
              (zh ? "本机提取未完成，可重新试一次。" : "Local extraction stopped. You can try again."));
      }
    } catch {
      setStatusMessage(zh ? "本机提取异常中断。" : "Local extraction interrupted.");
    } finally {
      setExtractingKey(null);
    }
  }

  async function handleOcr(key: string) {
    if (!host.compute?.ocr || computing || !ocrLanguage) return;
    setOcrKey(key);
    setStatusMessage(zh ? "正在识别缺少文字的页面。结果保存到本机。" : "Recognizing pages without text and saving the results on this device.");
    try {
      const result = await host.compute.ocr(key, ocrMethod);
      if (result.ok) {
        const recognized = result.coverage.ocrTextPages ?? 0;
        const missing = result.coverage.missingTextPagesCount;
        setStatusMessage(missing === 0 ? (zh ? "全书已有可检索文字。" : "All pages already have searchable text.")
          : zh ? `识别完成，${recognized} 页获得可检索文字。` : `OCR finished. ${recognized} ${recognized === 1 ? "page has" : "pages have"} searchable text.`);
      } else {
        setStatusMessage(ocrRecoveryMessage(result.code, zh));
      }
    } catch {
      setStatusMessage(zh ? "本机 OCR 已中断。" : "Device OCR was interrupted.");
    } finally {
      setOcrKey(null);
      await refresh();
    }
  }

  async function handleConvertDocxToPdf() {
    if (!host.convertDocxToPdf || convertingDocx) return;
    setConvertingDocx(true);
    setStatusMessage(zh ? "正在本机转换 Word (.docx) 为出版级 PDF（不上传云端）…" : "Converting local .docx to publication PDF on this device…");
    try {
      const result = await host.convertDocxToPdf();
      if (result.status === "saved") {
        setExportReceipt(result.receipt);
        const layout = pdfNoteLayoutNotice(undefined,result.receipt,zh);
        setStatusMessage(
          zh
            ? `已在本机完成 DOCX→PDF 转换：${result.receipt.outputFileName}（${result.receipt.pageCount} 页 · ${result.receipt.footnoteCount} 条注释 · ${formatBytes(result.receipt.bytes)} · SHA-256 ${result.receipt.outputSha256.slice(0, 10)}）。${layout}`
            : `Converted .docx to PDF locally: ${result.receipt.outputFileName} (${result.receipt.pageCount} pages · ${result.receipt.footnoteCount} notes · ${formatBytes(result.receipt.bytes)} · SHA-256 ${result.receipt.outputSha256.slice(0, 10)}).${layout}`,
        );
      } else if (result.status === "exists") {
        setStatusMessage(zh ? "目标 PDF 文件已存在，请换一个文件名。" : "The target PDF already exists. Choose a different file name.");
      } else if (result.status === "cancelled") {
        setStatusMessage("");
      } else if (result.code === "busy") {
        setStatusMessage(zh ? "本机正在导出其他文件，请稍后重试。" : "Another export is in progress. Try again shortly.");
      } else {
        setStatusMessage(zh ? "本地 DOCX→PDF 转换失败：请确认文件是有效且不超过 16 MiB 的标准 .docx 文档。" : "Local .docx to PDF conversion failed. Check that the file is a valid .docx up to 16 MiB.");
      }
    } catch {
      setStatusMessage(zh ? "本地 DOCX→PDF 转换异常中断。" : "Local .docx to PDF conversion was interrupted.");
    } finally {
      setConvertingDocx(false);
    }
  }

  function requestRemoval(key: string, title?: string) {
    if (section) {
      setConfirmClear(false);
      setRemoveRequest(title ? { key, title } : { key });
    }
    else void handleRemove(key, title);
  }

  async function handleRemove(key: string, title?: string) {
    if (!host?.originals?.remove || busyKey) return;
    setBusyKey(key);
    try {
      const ok = await host.originals.remove(key);
      if (ok) {
        setRemoveRequest(null);
        setStatusMessage(title ? (zh ? `已移除《${title}》的本机缓存。` : `Removed the cached copy of “${title}”.`) :
          (zh ? "已移除失效的本机缓存。" : "Removed the inactive cached copy."));
        setSearchResult(null);
        onCacheChanged?.();
        await refresh(false);
      } else setStatusMessage(zh ? "未能移除缓存。" : "Could not remove the cached original.");
    } catch {
      setStatusMessage(zh ? "未能移除缓存。" : "Could not remove the cached original.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRenew(key: string) {
    if (!host?.originals?.renew || busyKey) return;
    setBusyKey(key);
    setStatusMessage("");
    try {
      if (!(await host.originals.renew(key))) throw new Error("Renewal failed");
      setStatusMessage(zh ? "离线授权已续期。" : "Offline access renewed.");
      onCacheChanged?.();
      await refresh(false);
    } catch {
      setStatusMessage(zh ? "续期失败。请在阅读器中打开当前原件并重新缓存。" : "Renewal failed. Open the current original in the reader and cache it again.");
    } finally { setBusyKey(null); }
  }

  async function handleClearAll() {
    if (!host?.originals?.clear || busyKey) return;
    setBusyKey("__clear__");
    try {
      const res = await host.originals.clear();
      if (!res) throw new Error("Cache unavailable");
      setConfirmClear(false);
      setSearchResult(null);
      if (res.removed) onCacheChanged?.();
      setStatusMessage(zh ? `已移除 ${res.removed} 份原件${res.failed ? `，${res.failed} 份未能移除` : ""}。` :
        `Removed ${res.removed} originals${res.failed ? `, with ${res.failed} remaining` : ""}.`);
      await refresh(false);
    } catch {
      setStatusMessage(zh ? "未能清空缓存。" : "Could not clear the cache.");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleLocalSearch(event: React.FormEvent) {
    event.preventDefault();
    if (!host?.compute || !searchQuery.trim() || searching || searchRepair === "confirm" || searchRepair === "running") return;
    setSearching(true);
    try {
      const result = await host.compute.search(searchQuery.trim(), 25);
      setSearchResult(result);
    } catch {
      setSearchResult(null);
      setStatusMessage(zh ? "本机检索失败，可稍后重试。" : "Local search failed. Try again later.");
    } finally {
      setSearching(false);
    }
  }

  async function rebuildSearch() {
    if (!host.compute?.rebuildSearch || searchRepair !== "confirm" || searching) return;
    setSearchRepair("running");
    setSearchResult(null);
    setStatusMessage("");
    try {
      const { state } = await host.compute.rebuildSearch();
      setSearchRepair(state);
    } catch {
      setSearchRepair("unavailable");
    }
  }

  const searchRepairNotice = {
    idle: "",
    confirm: "",
    running: zh ? "正在重建本机索引…" : "Rebuilding the local index…",
    ready: zh ? "本机索引已重建，可以继续检索。" : "Local index rebuilt. Search is ready.",
    empty: zh ? "当前没有可用于重建的文字。请先在「缓存与存储」提取原件文字。" : "No text to rebuild from. Extract text from a cached original in Cache & Storage.",
    changed: zh ? "会话或本机文字有变动，请重新重建。" : "Your session or local text changed. Rebuild again.",
    busy: zh ? "本机检索仍在运行，请稍后重试。" : "A local search is running. Try again shortly.",
    unavailable: zh ? "暂时无法重建本机索引，请检查登录状态后重试。" : "Couldn't rebuild the local index. Check your sign-in and try again.",
  }[searchRepair];

  const refreshButton = <button type="button" className="button button--quiet button--small" onClick={() => void refresh(true)} disabled={loading}>
    {zh ? "刷新状态" : "Refresh"}
  </button>;
  const content = <>
    {section !== "export" && <header className="dw-header">
      {!section && <h2>{zh ? "桌面研究工作站" : "Desktop Research Workstation"}</h2>}
      <div className="dw-header-actions">
        {onOpenOffline && (
          <button
            type="button"
            className="button button--small"
            onClick={() => { onClose(); onOpenOffline(); }}
          >
            {zh ? "打开离线工作台" : "Offline library"}
          </button>
        )}
        {refreshButton}
        {!section && <button type="button" className="button button--quiet button--small" onClick={onClose}>{zh ? "关闭" : "Close"}</button>}
      </div>
    </header>}

    {statusMessage && <p className="dw-status" role="status">{statusMessage}</p>}
    {ocrJob && <div className="dw-status">
      <span>{zh ? `正在识别《${ocrJob.title}》 · 已保存 ${savedPages(ocrJob)}/${ocrJob.missingCount} 页${ocrJob.failedPages ? ` · ${ocrJob.failedPages} 页没有读出` : ""}` :
        `Recognizing “${ocrJob.title}” · ${savedPages(ocrJob)}/${ocrJob.missingCount} pages saved${ocrJob.failedPages ? ` · ${ocrJob.failedPages} not read` : ""}`}</span>
      {host.compute?.backgroundOcr && <small>{zh ? "关闭窗口后可在系统托盘查看进度。" : "Close the window to follow progress in the system tray."}</small>}
      {host.compute?.cancelOcr && !batchRunning && <button type="button" className="button button--quiet button--small"
        onClick={() => { void host.compute?.cancelOcr?.(ocrJob.jobId).catch(() => false); }}>{zh ? "停止识别" : "Stop OCR"}</button>}
    </div>}

    <div className="dw-grid">
      {(!section || section === "compute" || section === "export") && <div className="dw-card">
        {section !== "export" && <><div className="dw-card-head">
          <h3>{zh ? "本机算力与硬件" : "Local PC Compute"}</h3>
          <span className="dw-pill dw-pill--local">{zh ? "仅存本机 · 零费用" : "Device-local · Free"}</span>
        </div>
        {caps ? (
          <dl className="dw-specs">
            <div>
              <dt>{zh ? "处理器" : "CPU"}</dt>
              <dd>{caps.cpuModel}（{caps.cpuCores} {zh ? "线程" : "threads"}）</dd>
            </div>
            <div>
              <dt>{zh ? "内存" : "Memory"}</dt>
              <dd>{formatBytes(caps.freeMemoryBytes)} {zh ? "可用" : "free"} / {formatBytes(caps.totalMemoryBytes)}</dd>
            </div>
            <div>
              <dt>{zh ? "显卡 / GPU" : "GPU"}</dt>
              <dd>
                {caps.gpu
                  ? `${caps.gpu.name} · ${(caps.gpu.vramTotalMiB / 1024).toFixed(1)} GB VRAM`
                  : (zh ? "未检测到独立 NVIDIA GPU（使用 CPU）" : "No discrete NVIDIA GPU detected (CPU mode)")}
              </dd>
            </div>
          </dl>
        ) : (
          <p className="muted">{loading ? (zh ? "正在检测本机硬件…" : "Probing hardware…") : (zh ? "本机算力信息暂不可用。" : "Hardware info unavailable.")}</p>
        )}
        {caps && (
          <div className="dw-engines">
            {caps.engines.map(engine => (
              <span key={engine.id} className={`dw-engine-badge dw-engine-badge--${engine.status}`}>
                {engine.id === "local_native_pdfjs"
                  ? (zh ? "PDF 文字提取" : "PDF text extraction")
                  : engine.id === "desktop_chromium_print"
                    ? (zh ? "本机 PDF 排版" : "Local PDF print")
                    : engine.id === "desktop_ooxml_native"
                      ? (zh ? "本机 Word 读写" : "Local Word (.docx)")
                      : engine.id === "libreoffice_headless"
                      ? (engine.status === "ready" ? "LibreOffice" : (zh ? "LibreOffice 暂不可用" : "LibreOffice unavailable"))
                      : engine.status === "ready" ? "Windows OCR" : (zh ? "本机 OCR 不可用" : "Device OCR unavailable")}
              </span>
            ))}
          </div>
        )}
        </>}
        {section === "export" && <div className="dw-card-head">
          <h3>{zh ? "本机文稿转换" : "Local document conversion"}</h3>
          {refreshButton}
        </div>}
        {section === "export" && !host.convertDocxToPdf && <p className="muted">
          {zh ? "当前客户端不支持本机文稿转换。" : "Local conversion is unavailable in this client."}
        </p>}
        {(!section || section === "export") && host.convertDocxToPdf && (
          <div className="dw-export-box">
            <p className="muted" id={exportHelpId}>
              {zh ? "选择本机的 .docx 文件（最大 16 MiB），再选择 PDF 保存位置。文件不会上传。"
                : "Choose a local .docx file up to 16 MiB, then select where to save the PDF. Files stay on this device."}
            </p>
            {section === "export" && officeStatus === "not_configured" && <small>
              {zh ? "LibreOffice 暂不可用。可在导出时重试，确认使用简化排版后才会将脚注集中到文末。"
                : "LibreOffice was not detected. Retry during export. Footnotes move to the end only if you accept simplified layout."}
            </small>}
            <div className="dw-cache-actions">
              <button
                type="button"
                className="button button--primary"
                aria-describedby={exportHelpId}
                aria-busy={convertingDocx}
                disabled={convertingDocx}
                onClick={() => void handleConvertDocxToPdf()}
              >
                {convertingDocx
                  ? (zh ? "正在本机转换…" : "Converting locally…")
                  : (zh ? "本地 Word (.docx) 转出版 PDF" : "Convert local .docx to PDF")}
              </button>
            </div>
            {exportReceipt && (
              <small className="dw-coverage-line">
                {zh
                  ? `最近回执：${exportReceipt.outputFileName} · ${exportReceipt.pageCount} 页 · ${exportReceipt.characterCount.toLocaleString()} 字 · ${exportReceipt.footnoteCount} 注释 · ${exportReceipt.engineVersion} · SHA-256 ${exportReceipt.outputSha256.slice(0, 12)}`
                  : `Receipt: ${exportReceipt.outputFileName} · ${exportReceipt.pageCount} pages · ${exportReceipt.characterCount.toLocaleString()} chars · ${exportReceipt.footnoteCount} notes · ${exportReceipt.engineVersion} · SHA-256 ${exportReceipt.outputSha256.slice(0, 12)}`}
                {exportReceipt.fidelityReport && exportReceipt.fidelityReport.warnings.length > 0
                  ? (zh ? `（提示 ${exportReceipt.fidelityReport.warnings.length} 条）` : ` (${exportReceipt.fidelityReport.warnings.length} warnings)`)
                  : ""}
              </small>
            )}
          </div>
        )}
      </div>}

      {(!section || section === "storage" || section === "ocr") && <div className="dw-card">
        <div className="dw-card-head">
          <h3>{zh ? "已下载的文献" : "Local Original Cache"}</h3>
          {cache && (
            <span className="muted">
              {cachedCount} {zh ? "本" : cachedCount === 1 ? "item" : "items"} · {formatBytes(cache.totalBytes)} / {formatBytes(cache.maxBytes)}
            </span>
          )}
        </div>
        <p className="muted">{zh ? "下载后断网也能阅读，最长 24 小时，之后联网一次即可续上。单份 PDF 最大 512 MB，磁盘需另留 512 MB。"
          : "Each PDF can be up to 512 MiB. Keep another 512 MiB free on disk. Offline access lasts up to 24 hours in this session. Reconnect to renew it."}</p>
        {service && host.compute?.ocr && !!cache?.entries.length && <p className="muted">{zh ? "识别时使用你在“文字识别”里选定的服务。"
          : "Recognition uses the service you chose under Text recognition."}</p>}
        {host.compute?.ocr && !service && ocrLanguage && (section === "ocr" || Boolean(host.compute.cachedOcr && cache?.entries.length) || coverage.some(item => item.missingTextPagesCount > (item.recognizedMissingPages ?? item.ocrTextPages ?? 0))) && (
          <label>{zh ? "识别语言" : "OCR language"}{" "}
            <select value={ocrLanguage} disabled={computing} onChange={event => setLanguageChoice(event.target.value)}>
              <OcrLanguageOptions languages={ocrLanguages} zh={zh}/>
            </select>
          </label>
        )}
        {host.compute?.ocr && section === "ocr" && !loading && !ocrLanguage && <small role="status">{ocrRecoveryMessage("engine_unavailable", zh)}</small>}
        {statusUnavailable && <small role="status">{zh ? "暂时无法获取识别进度，正在重新连接…" : "Reconnecting to check OCR progress…"}</small>}
        {host.compute?.cachedOcr && (cachedOcr || (!!cache?.entries.length && ocrLanguage)) && <div className="dw-cache-actions">
          {batchRunning ? <button className="button button--small" type="button" disabled={requestingBatch || cachedOcr?.state === "stopping"} onClick={() => void requestBatch("stop")}>
            {zh ? "停止批量识别" : "Stop batch OCR"}
          </button> : ocrLanguage && !!cache?.entries.length && <button className="button button--small" type="button" disabled={computing || Boolean(busyKey) || remainingPages === 0}
            onClick={() => void requestBatch(interrupted ? "resume" : "start")}>{interrupted && remainingPages !== 0
            ? resumeLabel
            : (zh ? "识别还没有文字的页" : "Recognize missing text in cached PDFs")}</button>}
          {!batchRunning && !statusUnavailable && cachedOcr?.undoToken && (undoToken === cachedOcr.undoToken ? <>
            <small>{zh ? "仅撤销上批机器录文。保留人工校订、后续重识别和原件。" : "Undo the last batch only. Corrections, rescans and originals are kept."}</small>
            <button type="button" className="button button--small" disabled={computing || Boolean(busyKey)} onClick={() => void requestBatch("undo")}>
              {zh ? "确认撤销" : "Confirm undo"}</button>
            <button type="button" className="button button--small" disabled={computing} onClick={() => confirmUndo(undefined)}>{zh ? "取消" : "Cancel"}</button>
          </> : <button type="button" className="button button--small" disabled={computing || Boolean(busyKey)}
            onClick={() => confirmUndo(cachedOcr.undoToken)}>{zh ? "撤销上批识别" : "Undo last OCR batch"}</button>)}
          {cachedOcr && !statusUnavailable && <small role="status">{batchLanguageName && `${batchLanguageName} · `}{batchState} ·{" "}
            {batchRunning && !cachedOcr.completed && !cachedOcr.failed
              ? (zh ? `共 ${cachedOcr.total} 本` : `${cachedOcr.total} ${cachedOcr.total === 1 ? "PDF" : "PDFs"}`)
              : zh
                ? `${cachedOcr.completed}/${cachedOcr.total} 本完成，${cachedOcr.failed} 本处理失败。已完成资料中 ${cachedOcr.searchable} 页有 OCR 文字，${cachedOcr.empty} 页未识别出文字。`
                : `${cachedOcr.completed}/${cachedOcr.total} PDFs complete, ${cachedOcr.failed} failed. Completed PDFs have ${cachedOcr.searchable} searchable OCR pages and ${cachedOcr.empty} with no text detected.`}
            {!!cachedOcr.fallbackPages && <> {ocrFallbackNotice(cachedOcr.fallbackPages, zh)}</>}
            {!!cachedOcr.reviewPages && (zh ? `共 ${cachedOcr.reviewPages} 页需在阅读器核对。`
              : ` Review ${cachedOcr.reviewPages} ${cachedOcr.reviewPages === 1 ? "page" : "pages"} in the reader.`)}
          </small>}
          {interrupted && !statusUnavailable &&
            <small>{ocrRecoveryMessage(cachedOcr.reason, zh)}</small>}
        </div>}
        <div className="dw-quota-track" aria-hidden="true">
          <div className="dw-quota-fill" style={{ width: `${usedRatio}%` }} />
        </div>
        {cache && cachedCount > 0 ? (
          <>
            <ul className="dw-cache-list">
              {cache.entries.map(entry => {
                const cov = coverageByKey.get(entry.key);
                const isExtracting = extractingKey === entry.key;
                const needsScan = !cov || cov.nativeScanPending || cov.layoutReviewPending || cov.processedPages < cov.pageCount;
                const remainingOcr = cov ? remainingOcrPages(cov, ocrLanguage) : 0;
                const canRecognize = Boolean(host.compute?.ocr && ocrLanguage);
                return (
                  <li key={entry.key} className="dw-cache-item">
                    <div className="dw-cache-meta">
                      {onOpenCachedPage ? <button type="button" className="dw-cache-title" title={zh ? "打开" : "Open"}
                        onClick={() => onOpenCachedPage({ key: entry.key, resourceId: entry.resourceId, sourceId: entry.sourceId })}><bdi>{entry.title}</bdi></button>
                        : <strong title={entry.title}><bdi>{entry.title}</bdi></strong>}
                      <small className="muted">
                        {formatBytes(entry.size)}{cov && " · " + textOf(cov, zh)}{!!cov?.reviewPageCount && (zh ? ` · ${cov.reviewPageCount} 页建议核对` : ` · review ${cov.reviewPageCount} ${cov.reviewPageCount === 1 ? "page" : "pages"}`)}
                      </small>
                      <small className="muted">{zh ? "断网可读至" : "Readable offline until"} {new Date(entry.expiresAt).toLocaleString(language, { dateStyle: "medium", timeStyle: "short" })}</small>
                    </div>
                    <div className="dw-cache-actions">
                      {host.compute && needsScan && !canRecognize && (
                        <button
                          type="button"
                          className="button button--small"
                          disabled={computing || Boolean(busyKey)}
                          onClick={() => void handleExtract(entry.key, entry.title)}
                        >
                          {isExtracting
                            ? (zh ? "提取中…" : "Extracting…")
                            : (zh ? "本机提取文本" : "Extract text locally")}
                        </button>
                      )}
                      {canRecognize && (needsScan || remainingOcr > 0) && (
                        <button type="button" className="button button--small" disabled={computing || Boolean(busyKey)}
                          onClick={() => void handleOcr(entry.key)}>
                          {needsScan ? (zh ? "识别整本文字" : "Recognize book text")
                            : zh ? `${service ? "" : "本机"}识别 ${remainingOcr} 页` : `Recognize ${remainingOcr} ${remainingOcr === 1 ? "page" : "pages"}${service ? "" : " locally"}`}
                        </button>
                      )}
                      {retentionApi && host.compute?.retentionPages && host.compute.retainOcr && cache.online &&
                        !!cov?.ocrTextPages && <button type="button" className="button button--small button--quiet"
                          aria-expanded={retentionKey === entry.key} disabled={computing || Boolean(busyKey)}
                          onClick={() => setRetentionKey(key => key === entry.key ? null : entry.key)}>
                          {zh ? "备份识别文字" : "Back up recognized text"}
                        </button>}
                      {host.originals?.remove && (
                        <button
                          type="button"
                          className="button button--quiet button--small"
                          disabled={computing || Boolean(busyKey)}
                          onClick={() => requestRemoval(entry.key, entry.title)}
                        >
                          {zh ? "移除" : "Remove"}
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
              {stale.map((entry, index) => <li key={entry.key} className="dw-cache-item">
                <div className="dw-cache-meta">
                  <strong>{zh ? `待续期缓存 ${index + 1}` : `Inactive copy ${index + 1}`}</strong>
                  <small className="muted">{formatBytes(entry.size)} · {entry.renewable
                    ? (zh ? "联网验证后可继续阅读" : "Verify access online to resume reading")
                    : (zh ? "请重新缓存当前原件" : "Cache the current original again")}</small>
                </div>
                <div className="dw-cache-actions">
                  {cache.online && entry.renewable && host.originals?.renew && <button type="button" className="button button--small"
                    disabled={computing || Boolean(busyKey)} onClick={() => void handleRenew(entry.key)}>
                    {zh ? "续期" : "Renew access"}
                  </button>}
                  {host.originals?.remove && <button type="button" className="button button--quiet button--small"
                    disabled={computing || Boolean(busyKey)} onClick={() => requestRemoval(entry.key)}>
                    {zh ? "移除" : "Remove"}
                  </button>}
                </div>
              </li>)}
            </ul>
            {removeRequest && <div className="dw-clear-row">
              <span className="muted">{zh ? "移除这份本机原件、已提取的文字和本机 OCR 校订？云端原件及研究标注会保留。" : "Remove this local original, extracted text and local OCR corrections? The cloud copy and annotations are kept."}</span>
              <button type="button" className="button button--danger button--small" disabled={computing || Boolean(busyKey)}
                onClick={() => void handleRemove(removeRequest.key, removeRequest.title)}>{zh ? "确认移出" : "Confirm removal"}</button>
              <button type="button" className="button button--quiet button--small" onClick={() => setRemoveRequest(null)}>{zh ? "取消移出" : "Cancel removal"}</button>
            </div>}
            {host.originals?.clear && (
              <div className="dw-clear-row">
                {confirmClear ? (
                  <>
                    <span className="muted">{zh ? "移除全部已下载的原件、提取的文字和本机 OCR 校订？页注、高亮和文稿会保留。" : "Clear cached originals, extracted text and local OCR corrections? Notes, highlights and manuscripts are kept."}</span>
                    <button type="button" className="button button--danger button--small" disabled={computing || Boolean(busyKey)} onClick={() => void handleClearAll()}>
                      {zh ? "确认清空" : "Confirm clear"}
                    </button>
                    <button type="button" className="button button--quiet button--small" onClick={() => setConfirmClear(false)}>
                      {zh ? "取消" : "Cancel"}
                    </button>
                  </>
                ) : (
                  <button type="button" className="button button--quiet button--small" onClick={() => { setRemoveRequest(null); setConfirmClear(true); }}>
                    {zh ? "清空本账号缓存" : "Clear account cache"}
                  </button>
                )}
              </div>
            )}
          </>
        ) : loading && !cache ? (
          <p className="muted">{zh ? "正在检查本机原件…" : "Checking cached originals…"}</p>
        ) : host.originals?.summary && (!cache || cache.unavailable) ? (
          <p className="muted">{zh ? "暂时无法查看本机缓存。" : "Cached originals are temporarily unavailable."}</p>
        ) : (
          <p className="muted">
            {zh
              ? "还没有下载文献。在阅读器中点击「原件与下载 → 缓存到本机」后，即可离线阅读并零流量执行本机文本提取。"
              : "No cached originals yet. Cache a PDF from the Reader to enable offline reading and zero-cost local text extraction."}
          </p>
        )}
      </div>}
    </div>

    {section === "compute" && <div className="dw-card">
      <h3>{zh ? "本机任务" : "Local tasks"}</h3>
      {jobs === null ? <p className="muted">{zh ? "正在读取本机任务…" : "Checking local tasks…"}</p>
        : jobs.length === 0 ? <p className="muted">{zh ? "当前会话没有本机任务。" : "No local tasks in this session."}</p>
          : <ul className="dw-cache-list">{jobs.slice(-8).reverse().map(job => <li className="dw-cache-item" key={job.jobId}>
            <span><bdi>{job.title}</bdi> · {job.kind === "ocr" ? "OCR" : zh ? "文字提取" : "Text extraction"}</span>
            <small>{(zh ? { running: "执行中", succeeded: "已完成", failed: "失败", cancelled: "已取消" }
              : { running: "Running", succeeded: "Completed", failed: "Failed", cancelled: "Cancelled" })[job.state]}
              {" · "}{savedPages(job)} {zh ? "页" : "pages"}</small>
          </li>)}</ul>}
    </div>}

    {retentionApi && retentionEntry && cache?.online &&
      <DesktopOcrRetentionPanel key={retentionEntry.key} api={retentionApi} entry={retentionEntry} />}

    {(!section || section === "advanced") && host.compute && (coverage.length > 0 || section === "advanced") && (
      <div className="dw-card dw-search-card">
        <div className="dw-card-head">
          <h3>{zh ? "在已下载的文献里检索" : "Device-Local Encrypted Search"}</h3>
          <span className="muted">
            {zh ? `${coverage.length} 份文献可检索` : `${coverage.length} documents searchable`}
          </span>
        </div>
        <form className="dw-search-form" onSubmit={event => void handleLocalSearch(event)}>
          <input
            type="search"
            value={searchQuery}
            placeholder={zh ? "在本机已提取文献中检索关键词…" : "Search keywords across locally extracted books…"}
            aria-label={zh ? "本机全文检索" : "Device-local full-text search"}
            onChange={event => setSearchQuery(event.target.value)}
          />
          <button type="submit" className="button button--primary button--small"
            disabled={searching || !searchQuery.trim() || searchRepair === "confirm" || searchRepair === "running"}>
            {searching ? (zh ? "检索中…" : "Searching…") : (zh ? "本机检索" : "Search locally")}
          </button>
        </form>
        {section === "advanced" && host.compute.rebuildSearch && <div className="dw-clear-row">
          {searchRepair === "confirm" ? <>
            <span className="muted">{zh ? "用已保存的本机文字重建检索索引。PDF、识别文字和标注均会保留。"
              : "Rebuild search from saved text. PDFs, recognized text, and annotations are kept."}</span>
            <button type="button" className="button button--small" onClick={() => void rebuildSearch()}>
              {zh ? "确认重建" : "Confirm rebuild"}
            </button>
            <button type="button" className="button button--quiet button--small" onClick={() => setSearchRepair("idle")}>
              {zh ? "取消" : "Cancel"}
            </button>
          </> : <>
            <button type="button" className="button button--quiet button--small" disabled={searching || searchRepair === "running"}
              onClick={() => setSearchRepair("confirm")}>{zh ? "重建本机索引" : "Rebuild local index"}</button>
            {searchRepairNotice && <span role="status">{searchRepairNotice}</span>}
          </>}
        </div>}
        {searchResult && (
          <div className="dw-search-results">
            <p className="muted">
              {zh ? `共命中 ${searchResult.totalHits} 页（展示前 ${searchResult.hits.length} 条）` : `${searchResult.totalHits} page hits (showing ${searchResult.hits.length})`}
            </p>
            {searchResult.hits.length > 0 && (
              <ul className="dw-hit-list">
                {searchResult.hits.map((hit, idx) => (
                  <li key={`${hit.key}-${hit.physicalPage}-${idx}`} className="dw-hit-item">
                    <div className="dw-hit-head">
                      <strong><bdi>{hit.title}</bdi></strong>
                      <span>{zh ? `第 ${hit.physicalPage} 页` : `Page ${hit.physicalPage}`}</span>
                      {hit.matchKind && <span>{searchMatchLabel(hit.matchKind, zh)}</span>}
                      <span className="dw-pill dw-pill--local">{hit.textSource === "private_ocr_correction" ? (zh ? "我的 OCR 校订" : "My OCR correction") : hit.textSource === "device_ocr" ?
                        (zh ? "本机 OCR" : "Device OCR") : (zh ? "原生文本" : "Native text")}</span>
                      {onOpenCachedPage && (
                        <button
                          type="button"
                          className="button button--quiet button--small"
                          onClick={() => {
                            onClose();
                            onOpenCachedPage({ key: hit.key, resourceId: hit.resourceId, sourceId: hit.sourceId, page: hit.physicalPage });
                          }}
                        >
                          {zh ? "跳至该页" : "Open page"}
                        </button>
                      )}
                    </div>
                    <p className="dw-hit-snippet">{marked(hit.snippet, hit.matchRange && [hit.matchRange])}</p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    )}
  </>;
  return section ? <section className="dw-panel dw-panel--embedded">{content}</section>
    : <dialog ref={dialog} className="dw-panel" aria-modal="true" aria-label={zh ? "桌面研究工作站与本机算力" : "Desktop Research Workstation & Local Compute"}>{content}</dialog>;
}
