/**
 * Managed Local PC Compute Controller for AcademicCloud Desktop (L1 / ADR-078).
 *
 * - Probes local CPU, RAM, NVIDIA GPU (via nvidia-smi), and local engine readiness.
 * - Spawns a supervised `utilityProcess` (or Node child_process in tests) to run
 *   `@academiccloud/compute` native PDF extraction directly against verified
 *   `DesktopOriginalCache` files (zero re-download, zero cloud cost).
 * - Stores extracted page text encrypted at rest via `safeStorage` (device-local only
 *   by default per the 2026-11-06 retention policy) and provides instant offline-safe
 *   local full-text search across the signed-in account's processed holdings.
 */
import { execFile, fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { pageModels, paddle as chineseModel } from "./column-ocr.mjs";
import { losesReliableRun, sampleExcerpt, sampleSources, updateBookProfile } from "./adaptive-ocr.mjs";
import { recordCompletedOcrBook } from "./cached-ocr-batch.mjs";
import { pageSamples, pageWindowLimit, pageWindowText } from "./search-page-samples.mjs";
import { SealedBookStore } from "./sealed-book-store.mjs";
import { availableCacheBytes, sameSourceVersion } from "./original-cache.mjs";
import { cpus, freemem, platform, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ocrContract, ocrServicesContract, probeWindowsOcr } from "./windows-ocr.mjs";
import { localOfficeEngine } from "./office-pdf.mjs";

const { chosenOcrService, hasMachinePageText, hasSearchableOcrPage } = await ocrContract();
const { isOcrServiceEngine, ocrServiceEngine, validOcrServicePage } = await ocrServicesContract();
const here = dirname(fileURLToPath(import.meta.url));
const maxReportBooks = 64; // Desktop OCR run envelope, independent of the durable text store.
const ocrWindowPages = 500;
const searchBatchBytes = 32 * 1024 * 1024; // IPC working set, never a storage or result cap.
const keyPattern = /^[a-f0-9]{64}$/u;
const opaqueId = /^[A-Za-z0-9_-]{1,128}$/u;
const retentionPath = "/api/reader/local-ocr/retention/requests";

function runProbe(cmd, args, timeoutMs = 2000) {
  return new Promise(resolve => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      if (error || !stdout) resolve(null);
      else resolve(String(stdout).trim());
    });
  });
}

async function detectGpu() {
  const raw = await runProbe("nvidia-smi", [
    "--query-gpu=name,memory.total,memory.free",
    "--format=csv,noheader,nounits",
  ]);
  if (!raw) return null;
  const firstLine = raw.split(/\r?\n/u)[0]?.trim();
  if (!firstLine) return null;
  const parts = firstLine.split(",").map(s => s.trim());
  if (parts.length < 3) return null;
  const totalMiB = Number(parts[1]);
  const freeMiB = Number(parts[2]);
  if (!parts[0] || !Number.isFinite(totalMiB)) return null;
  return {
    vendor: "nvidia",
    name: parts[0],
    vramTotalMiB: totalMiB,
    vramFreeMiB: Number.isFinite(freeMiB) ? freeMiB : null,
  };
}

function savedOcr(book, physicalPage, region) {
  if (region) return book?.ocrRegions?.find(row => row.page === physicalPage && Array.isArray(row.region) && row.region.length === region.length && row.region.every((n,i) => n === region[i]));
  return book?.ocrPages?.find(row => row.page === physicalPage &&
    (row.engine === "windows_media_ocr" || pageModels.has(row.engine) || isOcrServiceEngine(row.engine)));
}

function needsOcrReview(page) {
  return page.correctedText === undefined && (!hasMachinePageText(page.text) || page.emptyRescan || page.truncated || page.analysis?.review ||
    page.analysis?.regions?.some(region => region.review));
}

// A service whose model or address was changed since then counts as another one.
function sameOcrSettings(saved, strategy, service) {
  if (!saved || service && saved.service?.revision !== service.revision) return false;
  const previous = saved.strategy ?? { language: saved.language, engine: "auto", layout: "auto", direction: "auto" };
  return previous.language === strategy.language && previous.engine === strategy.engine &&
    previous.layout === strategy.layout && previous.direction === strategy.direction;
}

function pendingLayout(book) {
  return book.processedPages === book.pageCount && book.nonEmptyNativePages > 0 &&
    (book.layoutThrough ?? 0) < book.pageCount && book.readerBookTask?.complete !== false;
}

function pendingOcrPages(book, strategy, approvedPages, afterPage = 0, attempt, sampled, service, failed) {
  const previous = new Map((book.ocrPages ?? []).map(item => [item.page, item]));
  const approved = approvedPages && new Set(approvedPages);
  const all = strategy.scope === "all";
  const candidates = all ? book.pages.map(item => item.page) : book.missingTextPages;
  return candidates.filter(page => {
    if (page <= afterPage && !failed?.includes(page) || sampled?.includes(page) || (approved && !approved.has(page))) return false;
    const prior = previous.get(page);
    if (prior?.correctedText !== undefined) return false;
    const missingText = !prior || !hasMachinePageText(prior.text);
    // A new human approval can retry a blank page. A resumed approval must preserve
    // its own empty checkpoints, including pages saved before an interruption.
    if (approved && attempt) return missingText && prior?.emptyAttempt !== attempt;
    return all || (missingText && !sameOcrSettings(prior, strategy, service));
  });
}

// Sample only already authorized, pending full pages. Commit them once as
// normal results. Short jobs learn in order; gap masks cannot describe a book.
function sampleBookPages(book, pages, task, scope) {
  const prior = book.ocrProfile?.version === 1 ? book.ocrProfile.samples : [];
  const used = Math.max(prior.length, task?.sampled?.length ?? 0);
  if (pages.length < 4 || used >= 3 || task?.throughPage) return [];
  const eligible = pages.filter(page => (scope === "all" || !book.pages[page - 1]?.gaps) && !prior.some(item => item.page === page));
  const count = Math.min(eligible.length, 3 - used);
  return Array.from({length:count}, (_,i) => eligible[Math.floor((i + .5) * eligible.length / count)]);
}

// Keep only page numbers and machine revisions in the book checkpoint. Rebuild
// the bounded excerpts from the same authorized edition, never from corrections.
function resumeBookSamples(book, pages, strategy, approvedPages) {
  const saved = book.ocrProfile?.sampling;
  if (!saved || saved.strategy.scope !== strategy.scope || !sameOcrSettings(saved, strategy)) return;
  const remaining = saved.remaining.filter(page => pages.includes(page) &&
    (strategy.scope === "all" || !book.pages[page - 1]?.gaps));
  if (!remaining.length) return;
  const completed = saved.completed.filter(({page, revision}) => {
    if (approvedPages && !approvedPages.includes(page)) return false;
    const row = savedOcr(book, page);
    return row && (row.revision ?? 1) === revision && row.correctedText === undefined &&
      !row.analysis?.supplementalRegions && sameOcrSettings(row, strategy);
  });
  return { remaining, completed };
}

function ocrProgress(book) {
  if (book.nativeScanPending || !book.processedPages) return null;
  const {origin,accountId,checksum,source:{resourceId,sourceId,libraryId},pageCount,processedPages} = book;
  const available = new Map(book.ocrPages?.map(item=>[item.page,item]));
  const untried = [], empty = [];
  for (const page of book.missingTextPages) {
    const saved = available.get(page);
    if (!saved) untried.push(page);
    else if (saved.correctedText === undefined && !hasMachinePageText(saved.text)) empty.push(page);
  }
  return {origin,accountId,checksum,source:{resourceId,sourceId,libraryId},pageCount,processedPages,pendingPages:untried.concat(empty)};
}

/** Pages taken from PDFs at the same time. */
const nativePageReaders = 4;

function bookMatchesGrant(book, grant, origin) {
  return grant?.source && book.key === grant.key && book.origin === origin && book.accountId === grant.accountId && book.checksum === grant.checksum
    && book.source.resourceId === grant.source.resourceId && book.source.sourceId === grant.source.sourceId
    && (book.source.libraryId ?? null) === (grant.source.libraryId ?? null);
}

// Send only break offsets to the worker. Corrections have independent offsets,
// and disjoint supplemental regions cannot establish a continuous reading.
function searchOcrPage({ page, text, correctedText, revision, analysis }) {
  const result = { page, text, correctedText, revision };
  if (analysis?.supplementalRegions) return { ...result, analysis: { supplementalRegions: true } };
  if (!Array.isArray(analysis?.regions)) return result;
  // Only transfer column boundaries across corrections with unchanged line lengths.
  if (typeof correctedText === "string") {
    if (correctedText.length !== text.length) return result;
    for (let i = 0; i < text.length; i++) {
      if ((text[i] === "\n") !== (correctedText[i] === "\n")) return result;
    }
  }
  const upright = box => box?.direction === "ttb" && box.script === "Hani" && box.orientation === 0;
  // A short first column can end a section or belong to the marginalia.
  const tallest = analysis.regions.reduce((h, box) => upright(box) ? Math.max(h, box.height) : h, 0);
  for (let i = 1; i < analysis.regions.length; i++) {
    const a = analysis.regions[i - 1], b = analysis.regions[i];
    if (!upright(a) || !upright(b) || text[a.end] !== "\n" || b.start !== a.end + 1) continue;
    // Look for neighboring right-to-left columns of similar type, aligned
    // at the top. Stacked notes and narrow glosses usually fail these checks.
    const width = (a.width + b.width) / 2;
    const advance = a.x + a.width / 2 - (b.x + b.width / 2);
    if (tallest > 0 && a.height >= .8 * tallest && b.height > 0 &&
        width > 0 && Math.min(a.width, b.width) >= .8 * width && advance >= .65 * width && advance <= 1.8 * width &&
        Math.abs(a.y - b.y) <= .08 * Math.min(a.height, b.height)) {
      (result.columnBreaks ??= []).push(a.end);
    }
  }
  return result;
}

function searchScopeFor(binding, entries) {
  return JSON.stringify([binding.key, entries.map(entry => [entry.key, entry.source.libraryId ?? null]).sort()]);
}

// Bound transient metadata independently of the encrypted corpus and result
// count. A cache miss or larger request always falls back to the full search.
const memoEntries = 16_384;
function searchMemoId(binding, batches, query, options) {
  if (batches.length < 2 || batches.reduce((n, batch) => n + batch.length, 0) > memoEntries) return null;
  return createHash("sha256").update(JSON.stringify([binding.key, query, options,
    batches.map(batch => batch.map(entry => [entry.key, entry.source.libraryId ?? null]))])).digest("hex");
}

function cachedProbe(probe) {
  let pending, value, completedAt;
  return {
    get latest() { return value; },
    read(force) {
      if (pending) return pending;
      if (!force && completedAt !== undefined && Date.now() - completedAt < 60_000) return value;
      pending = Promise.resolve().then(probe).then(result => {
        completedAt = Date.now();
        value = result;
        return result;
      }).finally(() => { pending = null; });
      return pending;
    },
  };
}

export class DesktopLocalCompute {
  #store;
  #worker = null;
  #workerIdleTimer = null;
  #pendingJobs = new Map();
  #jobs = new Map();
  #manualExtraction = false;
  #readerBook = null;
  #automaticExtraction = null;
  #queuedBooks = new Map();
  #incompleteBooks = new Set();
  #nativeRecovery = null;
  #recoveringBooks = null;
  #nativeQueue = Promise.resolve();
  #readingNativePages = 0;
  #nativePageQueue = [];
  // The text of a verified original cannot change. The assistant rereads its sources before every step.
  #nativePageTexts = new Map();
  #savedPages = { epoch: -1, books: new Map() };
  #hardwareProbe;
  #ocrProbe;
  #closing = false;
  #session = new AbortController();
  #searching = false;
  #searchWaiters = [];
  #searchMemo = new Map();

  #rememberSearch(id, value) {
    if (!id) return;
    this.#searchMemo.delete(id);
    this.#searchMemo.set(id, value);
    if (this.#searchMemo.size > 4) this.#searchMemo.delete(this.#searchMemo.keys().next().value);
  }
  #searchScope = null;
  #searchEpoch = 0;
  #instanceId = randomUUID();
  #agentOcrActive = false;
  #ocrSnapshots = new Map();
  #unacknowledgedOcr = new Map();

  constructor({ origin, profile, storage, offline, originals, spawnWorker, onOcrProgress, onTextReady,
    probes = { detectGpu, localOfficeEngine, probeWindowsOcr } }) {
    this.#hardwareProbe = cachedProbe(() => this.#probeHardware(probes));
    this.#ocrProbe = cachedProbe(async () => {
      const ocr = await probes.probeWindowsOcr();
      return {
        id: "windows_media_ocr",
        label: "Windows OCR",
        status: ocr ? "ready" : "not_configured",
        cost: "free_local",
        accelerator: "system",
        languages: ocr?.languages ?? [],
      };
    });
    this.origin = origin;
    this.#store = new SealedBookStore(join(profile, "local-text.v1"), storage, () => this.invalidateSearch(), "text", ocrProgress, book => {
      const stats = this.#projectCoverage(book);
      delete stats.title;
      // Legacy books can lack telemetry. Match the sealed JSON representation on first read.
      for (const field of Object.keys(stats)) if (stats[field] === undefined) delete stats[field];
      return {origin:book.origin,accountId:book.accountId,checksum:book.checksum,stats};
    });
    this.offline = offline;
    this.originals = originals;
    this.spawnWorker = spawnWorker ?? null;
    this.onOcrProgress = onOcrProgress;
    this.onTextReady = onTextReady;
  }

  async probeCapabilities(force = false, purpose) {
    const ocr = this.#ocrProbe.read(force);
    if (purpose === "ocr") return { engines: [await ocr] };
    const [hardware] = await Promise.all([this.#hardwareProbe.read(force), ocr]);
    // A newer OCR refresh may have completed while Office was still starting.
    const engines = [...hardware.engines];
    engines.splice(1, 0, this.#ocrProbe.latest);
    return { ...hardware, engines };
  }

  async #probeHardware(probes) {
    const cpuList = cpus();
    const [gpu, soffice] = await Promise.all([probes.detectGpu(), probes.localOfficeEngine()]);
    return {
      platform: platform(),
      cpuModel: cpuList[0]?.model?.trim() || "Unknown CPU",
      cpuCores: cpuList.length,
      totalMemoryBytes: totalmem(),
      freeMemoryBytes: freemem(),
      gpu,
      retentionPolicy: "device_local_only_by_default",
      engines: [
        {
          id: "local_native_pdfjs",
          label: "本机 PDF 原生文本提取",
          status: "ready",
          cost: "free_local",
          accelerator: "cpu",
        },
        {
          id: "desktop_chromium_print",
          label: "本机出版级 PDF 排版 (Chromium)",
          status: "ready",
          cost: "free_local",
          accelerator: "cpu",
          version: process.versions.chrome || "electron",
        },
        {
          id: "desktop_ooxml_native",
          label: "本机 Word (.docx) 读写",
          status: "ready",
          cost: "free_local",
          accelerator: "cpu",
        },
        {
          id: "libreoffice_headless",
          label: "LibreOffice 排版引擎",
          status: soffice ? "ready" : "not_configured",
          cost: "free_local",
          accelerator: "cpu",
          ...(soffice ? { version: soffice.version } : {}),
        },
      ],
      probedAt: new Date().toISOString(),
    };
  }

  #ensureWorker() {
    if (this.#workerIdleTimer) {
      clearTimeout(this.#workerIdleTimer);
      this.#workerIdleTimer = null;
    }
    if (this.#worker) return this.#worker;

    const workerScript = join(here, "compute-worker.mjs");
    const child = this.spawnWorker
      ? this.spawnWorker(workerScript)
      : fork(workerScript, [], { stdio: ["ignore", "ignore", "ignore", "ipc"] });

    const onMessage = message => {
      if (!message || typeof message !== "object") return;
      const pending = this.#pendingJobs.get(message.jobId);
      if (!pending) return;
      if (message.type === "read_range" && pending.readRange) {
        const respond = bytes => {
          if (this.#pendingJobs.get(message.jobId) === pending) this.#postToWorker(child, {type:"range_result",jobId:message.jobId,id:message.id,bytes});
        };
        void pending.readRange(message.begin, message.end).then(bytes => respond(Buffer.from(bytes).toString("base64")),
          () => respond(null)).catch(() => { /* Worker closed before the range arrived. */ });
      } else if (message.type === "ocr_service" && pending.onService) {
        const respond = result => {
          if (this.#pendingJobs.get(message.jobId) === pending) this.#postToWorker(child, {type:"ocr_service_result",jobId:message.jobId,id:message.id,...result});
        };
        void pending.onService(message).catch(() => ({code:"service_unreachable"})).then(respond).catch(() => { /* Worker closed before the page arrived. */ });
      } else if (message.type === "ocr_page" && pending.onPage || message.type === "ocr_page_failed" && pending.onFailure || message.type === "ocr_decision" && pending.onDecision) {
        const deciding = message.type === "ocr_decision";
        void (deciding ? pending.onDecision : message.type === "ocr_page_failed" ? pending.onFailure : pending.onPage)(message).then(value => {
          if (this.#pendingJobs.get(message.jobId) === pending) {
            this.#postToWorker(child, { jobId:message.jobId, page:message.page,
              ...(deciding ? {type:"ocr_decided",value} : {type:"page_saved",profile:value}) });
          }
        }).catch(error => {
          pending.checkpointError = error;
          if (this.#pendingJobs.get(message.jobId) === pending) this.#sendAbort(child,message.jobId,pending);
        });
      } else if (message.type === "progress") {
        const job = this.#jobs.get(message.jobId)?.state;
        if (job) {
          job.processedPages = message.processedPages;
          job.nonEmptyPages = message.nonEmptyPages;
          job.missingCount = message.missingCount;
          job.totalBytesRead = message.totalBytesRead;
        }
        pending.onProgress?.(message);
      } else if (message.type === "done") {
        this.#pendingJobs.delete(message.jobId);
        pending.resolve(message);
        this.#scheduleIdleShutdown();
      } else if (message.type === "error") {
        this.#pendingJobs.delete(message.jobId);
        pending.reject(pending.checkpointError ?? Object.assign(new Error(message.message || message.code), { code: message.code }));
        this.#scheduleIdleShutdown();
      }
    };

    child.on("message", onMessage);
    const disconnect = code => {
      if (this.#worker !== child) return;
      this.#worker = null;
      this.#searchScope = null;
      for (const [jobId, pending] of this.#pendingJobs) {
        pending.reject(Object.assign(new Error(code), { code }));
        this.#pendingJobs.delete(jobId);
      }
    };
    child.once("error", () => disconnect("worker_exited"));
    child.once("exit", () => disconnect("worker_exited"));

    this.#worker = child;
    return child;
  }

  #scheduleIdleShutdown() {
    if (this.#pendingJobs.size > 0 || !this.#worker) return;
    if (this.#workerIdleTimer) clearTimeout(this.#workerIdleTimer);
    this.#workerIdleTimer = setTimeout(() => {
      this.#workerIdleTimer = null;
      if (this.#pendingJobs.size === 0 && this.#worker) {
        this.#stopWorker();
      }
    }, 30_000);
    this.#workerIdleTimer.unref?.();
  }

  invalidateSession() {
    this.#session.abort();
    this.#ocrSnapshots.clear();
    this.#unacknowledgedOcr.clear();
    this.#queuedBooks.clear();
    this.#incompleteBooks.clear();
    this.#nativeRecovery = null;
    this.#recoveringBooks = null;
    this.#session = new AbortController();
    this.#searchEpoch++;
    this.#searchMemo.clear();
    for (const entry of this.#jobs.values()) if (entry.state.state === "running") entry.controller?.abort();
    this.#stopWorker();
  }

  shutdown() {
    this.#closing = true;
    this.invalidateSession();
    this.#session.abort();
  }

  #stopWorker() {
    if (this.#workerIdleTimer) { clearTimeout(this.#workerIdleTimer); this.#workerIdleTimer = null; }
    const worker = this.#worker;
    this.#worker = null;
    this.#searchScope = null;
    const active=[...this.#pendingJobs];
    this.#pendingJobs.clear();
    for(const [jobId,pending] of active) {
      this.#sendAbort(worker,jobId,pending);
      pending.reject(Object.assign(new Error("aborted"),{code:"aborted"}));
    }
    const terminate=()=>{ try { worker?.kill(); } catch { /* already exited */ } };
    // Give a cancelled WinRT process time to close its own child before terminating the retired worker.
    if (worker && active.length) setTimeout(terminate,1500).unref();
    else terminate();
  }

  async stopOcr() {
    this.#closing = true;
    this.#session.abort();
    const entry = [...this.#jobs.values()].find(job => job.state.kind === "ocr" && job.state.state === "running");
    if (!entry) return;
    this.#cancelJob(entry);
    await entry.finished.promise;
  }

  #postToWorker(worker, payload) {
    if (typeof worker.postMessage === "function") worker.postMessage(payload);
    else if (typeof worker.send === "function") worker.send(payload);
    else throw new Error("worker_ipc_unavailable");
  }

  invalidateSearch() {
    this.#searchScope = null;
    this.#searchMemo.clear();
    this.#searchEpoch += 1;
    if (this.#worker) {
      try { this.#postToWorker(this.#worker, { type: "search_clear" }); } catch { /* worker already exited */ }
    }
  }

  #runSearchWork(payload, signal, readRange) {
    const worker = this.#ensureWorker();
    const jobId = randomUUID();
    signal?.throwIfAborted();
    const abort = () => { try {this.#postToWorker(worker,{type:"abort",jobId});} catch { /* worker already exited */ } };
    signal?.addEventListener("abort",abort,{once:true});
    return new Promise((resolve, reject) => {
      this.#pendingJobs.set(jobId, { resolve, reject, readRange });
      try { this.#postToWorker(worker, { ...payload, jobId }); }
      catch (error) { this.#pendingJobs.delete(jobId); reject(error); }
    }).finally(()=>signal?.removeEventListener("abort",abort));
  }

  /** Several readers can ask at once. Each waits for its turn, since "busy" must never look like "no text". */
  #nativePageTurn(signal) {
    signal.throwIfAborted();
    if (this.#readingNativePages < nativePageReaders) { this.#readingNativePages++; return; }
    return new Promise((resolve, reject) => {
      const waiting = () => { signal.removeEventListener("abort", leave); this.#readingNativePages++; resolve(); };
      const leave = () => { this.#nativePageQueue = this.#nativePageQueue.filter(item => item !== waiting); reject(signal.reason); };
      signal.addEventListener("abort", leave, { once: true });
      this.#nativePageQueue.push(waiting);
    });
  }

  /** The text layer of one page. Null when the page has none; an interrupted read throws. */
  async readNativeOriginalPage(original, physicalPage, requestSignal) {
    if (this.#closing || !Number.isSafeInteger(physicalPage) || physicalPage < 1 || physicalPage > 1000000) return null;
    const signal=AbortSignal.any([this.#session.signal,AbortSignal.timeout(30_000),...(requestSignal?[requestSignal]:[])]);
    await this.#nativePageTurn(signal);
    try {
      let input, readRange, known;
      if (typeof original.read === "function") {
        input = { remoteRanges: true, sizeBytes: original.size };
        readRange = (begin, end) => original.read(begin, end, signal);
      } else {
        const verified = await this.originals.resolveVerifiedPathForCompute(original.key, signal);
        if (!verified || verified.accountId !== original.accountId || verified.binding !== original.binding || verified.checksum !== original.checksum ||
          verified.source.resourceId !== original.source.resourceId || verified.source.sourceId !== original.source.sourceId ||
          (verified.source.libraryId ?? null) !== (original.source.libraryId ?? null)) throw new Error("source_unavailable");
        input = { pdfPath: verified.path, identity: verified.identity, sizeBytes: verified.size };
        known = JSON.stringify([verified.path,verified.identity,verified.checksum,physicalPage]);
        if (this.#nativePageTexts.has(known)) return this.#nativePageTexts.get(known);
      }
      const result = await this.#runSearchWork({type:"extract_native_page",physicalPage,...input}, signal, readRange);
      signal.throwIfAborted();
      const found=result.pages?.[0];
      const page=found?.page===physicalPage && typeof found.text==="string" && found.text.trim() && found.text.length<=pageWindowLimit ? found : null;
      if (known) {
        this.#nativePageTexts.set(known,page);
        if (this.#nativePageTexts.size>512) this.#nativePageTexts.delete(this.#nativePageTexts.keys().next().value);
      }
      return page;
    } finally {
      this.#readingNativePages--;
      this.#nativePageQueue.shift()?.();
    }
  }

  /** What was recognised or corrected on this computer for a page of a cached original. */
  async #savedPage(entry, physicalPage) {
    const epoch = this.#searchEpoch;
    if (this.#savedPages.epoch !== epoch) this.#savedPages = { epoch, books: new Map() };
    const { books } = this.#savedPages;
    if (!books.has(entry.key)) {
      if (books.size >= 16) books.delete(books.keys().next().value);
      books.set(entry.key, this.#store.read([entry.key], false, ({ key, origin, accountId, checksum, source, ocrPages }) => ({
        key, origin, accountId, checksum, source, ocrPages: new Map(ocrPages?.map(({ page, text, correctedText, truncated, analysis }) => [page,
          { text, correctedText, truncated, ...(analysis?.supplementalRegions && { analysis: { supplementalRegions: true } }) }])) })));
    }
    let state;
    try { state = await books.get(entry.key); }
    catch (error) { books.delete(entry.key); throw error; }
    return this.#findBook(state, entry)?.ocrPages.get(physicalPage);
  }

  /** A page as the assistant reads it. With correctionOnly, just the researcher's own correction of it. */
  async readAgentPage(original, physicalPage, signal, correctionOnly = false) {
    const { pageReading } = await import("./page-reading.mjs");
    // The text of the PDF itself stays readable when the store of recognised pages cannot be opened.
    const saved = typeof original.read === "function" ? undefined : await this.#savedPage(original, physicalPage).catch(() => undefined);
    if (correctionOnly) return typeof saved?.correctedText === "string" ? pageReading(null, saved) : null;
    return pageReading(await this.readNativeOriginalPage(original, physicalPage, signal), saved);
  }

  /** How many pages of a cached original have text on this computer, from its text layer or from recognition. */
  async agentTextPages(entry) {
    let count = null;
    await this.#store.coverage([entry.key], (key, { origin, accountId, checksum, stats }) => {
      if (bookMatchesGrant({ key, origin, accountId, checksum, source: stats }, entry, this.origin))
        count = { pageCount: stats.pageCount, readable: stats.nonEmptyNativePages + stats.recognizedMissingPages };
    });
    return count;
  }

  resumeCachedBooks(accountId) {
    if (this.#closing || !accountId) return;
    if (this.#nativeRecovery) return this.#nativeRecovery;
    const signal = this.#session.signal;
    const progress = {accountId, pending:null, observed:new Set()};
    this.#recoveringBooks = progress;
    const recovery = this.#resumeNative(progress, signal).catch(() => false).then(ok => {
      if (this.#recoveringBooks === progress) {
        this.#recoveringBooks = null;
        if (progress.observed.size && !signal.aborted) this.onTextReady?.({automatic:true});
      }
      if (!ok && this.#nativeRecovery === recovery) this.#nativeRecovery = null;
      return ok;
    });
    this.#nativeRecovery = recovery;
    return recovery;
  }

  async #resumeNative(progress, signal) {
    const {accountId} = progress;
    const { binding, entries } = await this.offline.listForCurrentSession();
    if (!binding || signal.aborted) return false;
    const eligible = entries.filter(entry => entry.accountId === accountId && entry.binding === binding.key);
    if (!eligible.length) return true;
    const { pending, unknown } = await this.#store.nativeWork(eligible);
    if (signal.aborted || !await this.offline.isCurrentBinding(binding.key)) return false;
    // A restart validates one edition at a time. Later editions are still
    // pending even before they enter the extraction queue.
    progress.pending = new Set([...pending,...unknown].map(entry=>entry.key));
    let checked = true;
    const resume = async entry => {
      if (signal.aborted) return;
      const valid = await this.originals.validateSearchGrants(binding.key, [entry.key], {
        signal, ...(entry.sourceVersion && { expectedVersions: new Map([[entry.key, entry.sourceVersion]]) }),
      }).catch(() => {
        checked = false;
        if (!signal.aborted) this.#incompleteBooks.add(entry.key);
        return [];
      });
      progress.pending.delete(entry.key);
      if (!signal.aborted && valid.includes(entry.key)) {
        const task = this.queueCachedBook(entry);
        const queued = this.#queuedBooks.get(entry.key);
        if (queued && progress.observed.delete(entry.key)) queued.observed = true;
        const result = await task;
        if (result?.code === "source_unavailable") checked = false;
      }
    };
    for (const entry of pending) {
      signal.throwIfAborted();
      await resume(entry);
    }
    if (unknown.length) {
      const recovered = await this.#store.nativePending(unknown.map(entry=>entry.key),signal);
      if (!recovered.readable) checked = false;
      for (const entry of unknown) {
        signal.throwIfAborted();
        if (recovered.pending.has(entry.key)) await resume(entry);
      }
    }
    return checked && !signal.aborted;
  }

  queueCachedBook({ key, binding, accountId, source, checksum }) {
    if (this.#closing || !keyPattern.test(key) || !binding || !accountId) return;
    if (this.#queuedBooks.has(key)) return this.#queuedBooks.get(key).task;
    const queued = {binding, observed:false};
    const signal = this.#session.signal;
    const task = this.#nativeQueue.then(async () => {
      for (;;) {
        await delay(350, undefined, { signal });
        if (this.originals.writing || this.#manualExtraction || this.#agentOcrActive || this.#readingNativePages || this.#searching) continue;
        const result = await this.extractCachedBook(key, undefined, signal, { key, binding, accountId, source, checksum });
        if (result.code !== "busy") return result;
      }
    }).catch(() => ({ ok: false, code: signal.aborted ? "aborted" : "source_unavailable" })).then(result => {
      if (this.#queuedBooks.get(key) === queued) {
        this.#queuedBooks.delete(key);
        if (result.ok) this.#incompleteBooks.delete(key);
        else if (!signal.aborted && result.code !== "session_changed") this.#incompleteBooks.add(key);
        // A failed or already finished extraction may have produced no page write.
        if (queued.observed && !signal.aborted) this.onTextReady?.({automatic:true});
      }
      return result;
    });
    queued.task = task;
    this.#queuedBooks.set(key, queued);
    this.#nativeQueue = task;
    return task;
  }

  // The caller reserves the manual slot first so the automatic queue yields after its current window.
  async #waitForAutomaticExtraction(signal) {
    const wait = new AbortController();
    try {
      const timeout = delay(60_000, "busy", { signal: AbortSignal.any([signal, wait.signal]) });
      return await Promise.race([this.#automaticExtraction.promise, timeout]);
    } finally { wait.abort(); }
  }

  async extractCachedBook(key, onProgress, stopSignal, savedGrant) {
    if (typeof key !== "string" || !keyPattern.test(key)) {
      return { ok: false, code: "invalid_input" };
    }
    if (this.#closing) return { ok:false, code:"aborted" };
    if (this.#manualExtraction || this.#automaticExtraction) return { ok: false, code: "busy" };
    if (savedGrant) this.#automaticExtraction = Promise.withResolvers();
    else this.#manualExtraction = true;
    const signal = stopSignal ? AbortSignal.any([this.#session.signal, stopSignal]) : this.#session.signal;
    try {
      signal.throwIfAborted();
      if (savedGrant) {
        const { binding, entries } = await this.offline.listForCurrentSession([key]);
        const grant = entries.find(entry => entry.key === key);
        if (binding?.key !== savedGrant.binding || !bookMatchesGrant({ ...savedGrant, origin: this.origin }, grant, this.origin)) {
          return { ok: false, code: "session_changed" };
        }
        const state = await this.#store.read([key]);
        signal.throwIfAborted();
        const book = this.#findBook(state, savedGrant);
        if (book && !book.nativeScanPending && book.processedPages === book.pageCount) return { ok: true, coverage: this.#projectCoverage(book) };
        if (this.originals.writing) return { ok: false, code: "busy" };
      }
      const verified = await this.originals.resolveVerifiedPathForCompute(key, signal);
      signal.throwIfAborted();
      if (!verified) return { ok: false, code: "original_not_cached" };
      if (savedGrant && (verified.binding !== savedGrant.binding || !bookMatchesGrant({ ...verified, origin: this.origin }, savedGrant, this.origin))) {
        return { ok: false, code: "session_changed" };
      }
      const cached = this.#findBook(await this.#store.read([verified.key]), verified);
      return await this.#extract(verified, cached, onProgress, signal, savedGrant);
    }
    catch { return { ok: false, code: signal.aborted ? "aborted" : "source_unavailable" }; }
    finally {
      if (savedGrant) {
        this.#automaticExtraction.resolve();
        this.#automaticExtraction = null;
      } else this.#manualExtraction = false;
    }
  }

  async #extract(verified, cached, onProgress, signal, savedGrant, reader) {
    const refreshLayout = cached && pendingLayout(cached);
    let offset = refreshLayout ? cached.layoutThrough ?? 0 :
      cached && cached.processedPages < cached.pageCount ? cached.processedPages : 0;
    while (true) {
      signal.throwIfAborted();
      const result = await this.#extractWindow(verified, offset, onProgress, signal, savedGrant, reader, refreshLayout);
      if (!result.ok || !result.nextLayoutPage && result.coverage.processedPages === result.coverage.pageCount) return result;
      if (savedGrant && this.#manualExtraction) return { ok: false, code: "busy" };
      offset = result.nextLayoutPage ?? result.coverage.processedPages;
    }
  }

  async #extractWindow(verified, offset, onProgress, signal, savedGrant, reader, refreshLayout) {
    const { key } = verified;
    const jobId = randomUUID();
    const jobState = {
      jobId,
      key: verified.key,
      title: verified.title,
      resourceId: verified.source.resourceId,
      sourceId: verified.source.sourceId,
      state: "running",
      processedPages: 0,
      nonEmptyPages: 0,
      missingCount: 0,
      totalBytesRead: 0,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      errorCode: null,
    };
    if (this.#jobs.size >= 20) this.#jobs.delete(this.#jobs.keys().next().value);
    this.#jobs.set(jobId, { state: jobState, binding: verified.binding });

    const finished = Promise.withResolvers();
    const stop = () => this.#abortWorkerJob(jobId, finished.promise);
    try {
      signal.throwIfAborted();
      const worker = this.#ensureWorker();
      signal.addEventListener("abort", stop, { once: true });
      const result = await new Promise((resolve, reject) => {
        this.#pendingJobs.set(jobId, { resolve, reject, onProgress });
        this.#postToWorker(worker, {
          type: "extract_native_text",
          fromPage: offset + 1,
          jobId,
          pdfPath: verified.path,
          identity: verified.identity,
          sizeBytes: verified.size,
        });
      });

      const bindingNow = (await this.offline.sessionKey())?.key;
      if (signal.aborted || bindingNow !== verified.binding) {
        jobState.state = "cancelled";
        jobState.finishedAt = new Date().toISOString();
        return { ok: false, code: signal.aborted ? "aborted" : "session_changed" };
      }

      if (!Number.isSafeInteger(result.processedPages) || result.processedPages < 1 || result.processedPages > ocrWindowPages ||
          offset + result.processedPages > result.pageCount || result.pages.length !== result.processedPages ||
          result.pages.some((entry, index) => entry.page !== offset + index + 1)) {
        throw Object.assign(new Error("invalid_result"), { code: "invalid_result" });
      }
      const extractedAt = new Date().toISOString();
      const record = {
        origin: this.origin,
        accountId: verified.accountId,
        key: verified.key,
        source: verified.source,
        checksum: verified.checksum,
        title: verified.title,
        engine: "local_native_pdfjs",
        retention: "device_local",
        pageCount: result.pageCount,
        processedPages: result.processedPages,
        layoutThrough: offset + result.processedPages,
        nonEmptyNativePages: result.nonEmptyPages,
        missingTextPages: result.missingTextPages,
        truncatedPages: result.truncatedPages,
        totalBytesRead: result.totalBytesRead,
        elapsedMs: result.elapsedMs,
        peakRssKiB: result.peakRssKiB,
        extractedAt,
        pages: result.pages,
        ...(reader && { readerBookTask: { strategy: reader.strategy, throughPage: 0, complete: false } }),
      };

      let saveError = "storage_unavailable";
      const saved = await this.#store.update([verified.key], async state => {
        const { binding, entries } = await this.offline.listForCurrentSession([key]);
        if (signal.aborted || binding?.key !== verified.binding || !entries.some(entry => entry.key === key && entry.accountId === verified.accountId)) return false;
        const previous = this.#findBook(state, verified);
        if (refreshLayout) {
          // A legacy full scan already supplies searchable text. An interrupted
          // upgrade must never replace it with a partial extraction window.
          if (!previous || previous.pageCount !== record.pageCount || (previous.layoutThrough ?? 0) !== offset) return false;
          const missing = new Set(previous.missingTextPages);
          for (const row of record.pages) {
            const original = previous.pages[row.page - 1];
            if (row.gaps && original?.page === row.page && original.text === row.text) {
              original.gaps = row.gaps;
              missing.add(row.page);
            }
          }
          previous.missingTextPages = [...missing].sort((a,b) => a-b);
          previous.layoutThrough = record.layoutThrough;
          Object.assign(record, previous);
          return true;
        }
        if (offset > 0) {
          if (previous?.processedPages !== offset || previous.pageCount !== record.pageCount) return false;
          record.pages = previous.pages.concat(record.pages);
          record.missingTextPages = previous.missingTextPages.concat(record.missingTextPages);
          record.processedPages += offset;
          record.nonEmptyNativePages += previous.nonEmptyNativePages;
          record.truncatedPages += previous.truncatedPages;
          record.totalBytesRead += previous.totalBytesRead;
          record.elapsedMs += previous.elapsedMs;
          record.peakRssKiB = Math.max(previous.peakRssKiB, record.peakRssKiB);
        }
        if (previous) {
          if (previous.pageCount !== record.pageCount && (previous.ocrRegions?.length || previous.ocrPages?.length)) return false;
          Object.assign(previous, record);
          delete previous.nativeScanPending;
        } else {
          state.books.unshift(record);
        }
        return true;
      }, async () => {
        if (reader && !await reader.current()) { saveError = "source_unavailable"; return false; }
        return !signal.aborted && await this.offline.isCurrentBinding(verified.binding);
      });
      if (!saved) {
        jobState.state = "failed";
        jobState.errorCode = saveError;
        jobState.finishedAt = new Date().toISOString();
        return { ok: false, code: saveError };
      }

      jobState.state = "succeeded";
      jobState.processedPages = record.processedPages;
      jobState.nonEmptyPages = record.nonEmptyNativePages;
      jobState.missingCount = record.missingTextPages.length;
      jobState.totalBytesRead = record.totalBytesRead;
      jobState.finishedAt = extractedAt;

      if (!await this.offline.isCurrentBinding(verified.binding)) return { ok: false, code: "session_changed" };
      if (record.processedPages === record.pageCount) this.#incompleteBooks.delete(key);
      const queued = this.#queuedBooks.get(key);
      if (queued) queued.observed = false;
      this.onTextReady?.({ automatic: !!savedGrant });
      return {
        ok: true,
        coverage: this.#projectCoverage(record),
        ...(refreshLayout && record.layoutThrough < record.pageCount && { nextLayoutPage: record.layoutThrough }),
      };
    } catch (error) {
      const code = signal.aborted ? "aborted" : typeof error?.code === "string" ? error.code : "internal_error";
      jobState.state = code === "aborted" ? "cancelled" : "failed";
      jobState.errorCode = code;
      jobState.finishedAt = new Date().toISOString();
      return { ok: false, code };
    } finally {
      signal.removeEventListener("abort", stop);
      this.#pendingJobs.delete(jobId);
      finished.resolve();
    }
  }

  #findBook(state, verified) {
    return state.books.find(book => bookMatchesGrant(book, verified, this.origin));
  }

  async readDevicePage(handle, physicalPage, accountId) {
    if (!Number.isSafeInteger(physicalPage) || physicalPage<1 || !await this.originals.deviceOriginalCurrent(handle,accountId)) return null;
    const grant=await this.originals.ocrAuthority(handle);
    if (!grant || grant.accountId!==accountId) return null;
    const readBook = async () => this.#findBook(await this.#store.read([grant.key]),grant);
    let book=await readBook(), extracted;
    // A cached PDF can paint before its background index reaches this page.
    // Use the existing single-page reader and prefer any edits saved while it ran.
    if ((!book || physicalPage > book.processedPages && physicalPage <= book.pageCount) &&
        !book?.ocrPages?.some(page=>page.page===physicalPage) && grant.current()) {
      extracted=await this.readNativeOriginalPage(grant,physicalPage).catch(()=>null);
      if (!grant.current()) return null;
      book=await readBook();
    }
    const nativePage=book?.pages.find(page=>page.page===physicalPage) ?? extracted;
    const native=nativePage?.text;
    const recognized=book?.ocrPages?.find(page=>page.page===physicalPage && (page.correctedText !== undefined || hasMachinePageText(page.text)));
    const correction=recognized?.analysis?.supplementalRegions && !recognized.correctedText?.trim() && native?.trim()
      ? undefined : recognized?.correctedText;
    const text=correction ?? (native?.trim() ? native : recognized?.text);
    if (!text?.trim() || !grant.current() || !await this.originals.deviceOriginalCurrent(handle,accountId)) return null;
    return {resourceId:grant.source.resourceId,sourceId:grant.source.sourceId,libraryId:grant.source.libraryId ?? null,physicalPage,
      text:pageWindowText(text),textSource:correction !== undefined ? "private_ocr_correction" : native?.trim() ? "native" : "device_ocr",
      ...(correction !== undefined && {correctionRevision:recognized.revision}),truncated:text.length>pageWindowLimit ||
        (correction === undefined && (native?.trim() ? !!nativePage.truncated : recognized?.truncated === true))};
  }

  /** What is saved for an opened original: null before the first scan, undefined once the right to read it is gone. */
  async #openedBook(handle) {
    if (typeof handle !== "string" || !opaqueId.test(handle)) return undefined;
    const grant = await this.originals.ocrAuthority(handle);
    if (!grant) return undefined;
    if (!grant.offline && !(await this.originals.validateSearchGrants(grant.binding, [grant.key])).includes(grant.key)) return undefined;
    const { books } = await this.#store.read([grant.key]);
    const book = books.find(item => item.key === grant.key && bookMatchesGrant(item, grant, this.origin));
    const current = await this.offline.listForCurrentSession([grant.key]);
    if (current.binding?.key !== grant.binding || !current.entries.some(entry => entry.key === grant.key) ||
      !grant.current() || !await this.originals.ocrAuthority(handle)) return undefined;
    return book ?? null;
  }

  /** Every recognised page of an opened original, corrections first, so that the reader can search and export a scanned book. */
  async readBookOcr(handle) {
    try {
      const book = await this.#openedBook(handle);
      if (book === undefined) return null;
      return (book?.ocrPages ?? []).filter(row => savedOcr(book, row.page) === row)
        .map(({ page, text, correctedText, analysis }) => ({ page, text: correctedText ?? text, ...(analysis?.supplementalRegions && { supplement: true }) }))
        .filter(row => row.text.trim());
    } catch { return null; }
  }

  async readPageOcr(handle, physicalPage, region) {
    const unavailable = { state: "unavailable" };
    if (!Number.isSafeInteger(physicalPage) || physicalPage < 1) return unavailable;
    try {
      if (region !== undefined && !(await ocrContract()).validReaderOcrRegion(region)) return unavailable;
      const book = await this.#openedBook(handle);
      if (book === undefined) return unavailable;
      if (!book || physicalPage > book.pageCount) return { state: "empty" };
      const savedRegions = !region && book.ocrRegions?.filter(row => row.page === physicalPage).map(row => row.region);
      const scopes = savedRegions && savedRegions.length ? { savedRegions } : {};
      const result = savedOcr(book, physicalPage, region);
      if (!result) return { state: "empty", ...scopes };
      const recognition = { ...(result.strategy && { strategy: result.strategy }), ...(result.analysis && { analysis: result.analysis }) };
      if (result.emptyRescan) recognition.emptyRescan = result.emptyRescan;
      // An empty scan is still a versioned page that the reader can transcribe.
      const { text, language, engineVersion, truncated } = result;
      const frame = !region && result.analysis?.frame;
      const geometry = result.geometry ?? (frame && {
        ...frame, lineBoxes: result.analysis.regions.map(({ x, y, width, height, start, end }) => ({ x, y, width, height, start, end })),
      });
      return { state: "ready", text, language, engineVersion, truncated, physicalPage, revision:result.revision ?? 1, ...scopes, ...recognition, ...(region && {region}),
        ...(pageModels.has(result.engine) && { engine: result.engine, modelVersion: result.modelVersion }),
        ...(result.service && { engine: result.engine, modelVersion: result.modelVersion ?? null, service: result.service }),
        ...(geometry && { geometry }),
        ...(typeof result.correctedText === "string" && { correctedText:result.correctedText, correctedAt:result.correctedAt }) };
    } catch { return unavailable; }
  }

  async correctPageOcr(handle,physicalPage,revision,correctedText,region) {
    const unavailable = {ok:false,code:"source_unavailable"};
    if (typeof handle !== "string" || !opaqueId.test(handle) || !Number.isSafeInteger(physicalPage) || physicalPage < 1)
      return {ok:false,code:"invalid_input"};
    try {
      const {validPrivateOcrCorrection, validReaderOcrRegion} = await ocrContract();
      if ((region !== undefined && !validReaderOcrRegion(region)) || !validPrivateOcrCorrection(revision,correctedText)) return {ok:false,code:"invalid_input"};
      const grant = await this.originals.ocrAuthority(handle);
      if (!grant) return unavailable;
      const current = async () => grant.current() && (await this.originals.validateSearchGrants(grant.binding,[grant.key])).includes(grant.key) &&
        !!await this.originals.ocrAuthority(handle) && grant.current();
      if (!await current()) return unavailable;
      let code = "storage_unavailable";
      const saved = await this.#store.update([grant.key], state => {
        const book = state.books.find(item => bookMatchesGrant(item,grant,this.origin));
        const result = savedOcr(book, physicalPage, region);
        if (!result) {code="source_unavailable";return false;}
        if ((result.revision ?? 1) !== revision) {code="concurrent_change";return false;}
        result.correctedText=correctedText;result.correctedAt=new Date().toISOString();result.revision=revision+1;
        return true;
      },async () => {const valid=await current();if (!valid) code="source_unavailable";return valid;});
      if (!saved) return {ok:false,code};
      if (!await current()) return unavailable;
      if (!region) this.onTextReady?.();
      return {ok:true,revision:revision+1};
    } catch {return unavailable;}
  }

  // A batch records the explicit selection, never a new grant. The cache key
  // includes origin, account, resource, source generation and checksum.
  async saveBatchSelection(binding, language, keys, batchId) {
    const strategy = (await ocrContract()).desktopOcrStrategy(language, "missing");
    if (!strategy || keys.some(key => !keyPattern.test(key))) return false;
    return this.#store.update([], state => {
      const tasks = (state.cachedOcr ?? []).filter(task => task.binding !== binding || task.origin !== this.origin);
      if (keys.length) tasks.push({ binding, origin: this.origin, strategy, keys, batchId });
      state.cachedOcr = tasks;
      return true;
    }, () => this.offline.isCurrentBinding(binding), true);
  }

  get textRevision() { return this.#searchEpoch; }

  async loadBatchSelection(binding) {
    const state = await this.#store.read([], true);
    const task = state.cachedOcr?.find(task => task.binding === binding && task.origin === this.origin);
    if (!task || !Array.isArray(task.keys) || !task.keys.length ||
        task.keys.some(key => !keyPattern.test(key)) || !(await ocrContract()).desktopOcrStrategy(task.strategy, "missing")) return null;
    const current = await this.offline.listForCurrentSession(task.keys);
    if (binding !== current.binding?.key) return null;
    const grants = new Map(current.entries.map(entry => [entry.key, entry]));
    const status = { language: task.strategy.language, total: task.keys.length, completed: 0, searchable: 0, empty: 0, failed: 0, reason: null };
    const { books } = await this.#store.read(task.keys.filter(key => grants.has(key)), false, book => {
      if (!bookMatchesGrant(book, grants.get(book.key), this.origin)) return;
      if (task.batchId && book.ocrBatch?.id === task.batchId) status.undoToken ??= randomUUID();
      if (book.nativeScanPending || book.processedPages !== book.pageCount ||
          pendingOcrPages(book, task.strategy).length) return;
      return this.#projectCoverage(book);
    });
    if (!await this.offline.isCurrentBinding(binding)) return null;
    for (const coverage of books) recordCompletedOcrBook(status, coverage);
    return { keys: task.keys, batchId:task.batchId, status: { ...status, state: status.completed === status.total ? "finished" : "stopped" } };
  }

  async undoCachedOcr(binding, batchId, keys) {
    if (!batchId || this.#closing || this.#manualExtraction || this.#readerBook || this.#automaticExtraction) return null;
    this.#manualExtraction = true;
    let undonePages = 0, skippedBooks = 0;
    try {
      // One sealed book at a time. Never use a renderer-supplied list of originals.
      const {entries, binding:session} = await this.offline.listForCurrentSession(keys);
      if (session?.key !== binding) return null;
      const grants = new Map(entries.map(entry=>[entry.key,entry]));
      skippedBooks = keys.filter(key=>!grants.has(key)).length;
      const targets = await this.#store.read(keys.filter(key=>grants.has(key)),false,book=>
        book.ocrBatch?.id === batchId && bookMatchesGrant(book,grants.get(book.key),this.origin) ? book.key : undefined);
      for (const key of targets.books) {
        if (this.#closing || !await this.offline.isCurrentBinding(binding)) return null;
        if (!(await this.originals.validateSearchGrants(binding,[key])).includes(key)) { skippedBooks++; continue; }
        let changed = 0;
        const saved = await this.#store.update([key],state=>{
          const book = state.books[0];
          if (!book || !bookMatchesGrant(book,grants.get(key),this.origin) || book.ocrBatch?.id !== batchId ||
              !state.cachedOcr?.some(t=>t.binding===binding && t.origin===this.origin && t.batchId===batchId && t.keys.includes(key))) return false;
          const journal = book.ocrBatch;
          book.ocrPages = book.ocrPages.flatMap(row=>{
            const change = journal.pages[row.page];
            if (!change || row.correctedText !== undefined || (row.revision ?? 1) !== change.revision) return [row];
            changed++;
            // A stale correction dialog must not match a newly recognized page.
            if (change.before) return [{...change.before, revision:change.revision+1}];
            (book.removedOcrRevisions ??= {})[row.page] = change.revision;
            return [];
          });
          if (changed && changed === Object.keys(journal.pages).length && journal.profileAfter === JSON.stringify(book.ocrProfile)) {
            book.ocrProfile = journal.profileBefore;
            book.ocrPlanning = journal.planningBefore;
          }
          delete book.ocrBatch;
          return true;
        },async()=>{
          const current = await this.offline.listForCurrentSession([key]);
          return !this.#closing && current.binding?.key === binding &&
            current.entries.some(entry=>entry.key===key && entry.checksum===grants.get(key).checksum);
        },true);
        if (saved) undonePages+=changed;
        else skippedBooks++;
      }
      if (!skippedBooks && !await this.#store.update([],state=>{
        const tasks = state.cachedOcr ?? [];
        state.cachedOcr = tasks.filter(t=>t.binding!==binding || t.origin!==this.origin || t.batchId!==batchId);
        return state.cachedOcr.length < tasks.length;
      },()=>this.offline.isCurrentBinding(binding),true)) return null;
      return {undonePages,skippedBooks};
    } finally {
      this.#manualExtraction = false;
      if (undonePages && await this.offline.isCurrentBinding(binding)) this.onTextReady?.();
    }
  }

  async agentOcrReport(preferred, selection) {
    // Targeted reads originate in Core after the same version and file checks as
    // catalogue reads. Renderer hints can only reorder the initial snapshot.
    if (selection && selection.instanceId !== this.#instanceId) return null;
    const {binding,entries:current} = await this.offline.listForCurrentSession(selection ? [...selection.grants.keys()] : null);
    if (selection && binding?.key !== selection.binding) return null;
    const entries = selection ? current.filter(entry=>{
      const original=selection.grants.get(entry.key);
      return original && entry.accountId===original.accountId && entry.checksum===original.checksum &&
        entry.source.libraryId===original.source.libraryId && sameSourceVersion(entry.sourceVersion,original.sourceVersion);
    }) : current;
    if (!binding || !entries.length) return null;
    // The open edition precedes up to 100 selected holdings. Hints never grant access.
    const priorities = new Map();
    if (Array.isArray(preferred)) for (const source of preferred.slice(0, 101)) {
      if (source?.sourceId && !priorities.has(source.resourceId)) priorities.set(source.resourceId, { source, rank: priorities.size });
    }
    const allowed = new Map(entries.map(entry => [entry.key, entry]));
    const rank = entry => {
      const hint = priorities.get(entry.source.resourceId);
      return hint && hint.source.libraryId === (entry.source.libraryId ?? null) &&
        sameSourceVersion(entry.sourceVersion, hint.source) ? hint.rank : priorities.size;
    };
    const ordered = [...allowed.values()];
    if (priorities.size) ordered.sort((a,b)=>rank(a)-rank(b));
    // Completed editions must not obscure a later gap. Stop when no later
    // edition can displace a preferred or incomplete book in this snapshot.
    const sources = new Map(), complete = new Map();
    await this.#store.ocrProgress(ordered.map(entry=>entry.key), (key,book) => {
      const grant = allowed.get(key);
      if (!bookMatchesGrant({...book,key},grant,this.origin)) return;
      const {resourceId,sourceId,libraryId} = book.source;
      if (sources.has(resourceId) || complete.has(resourceId)) return;
      const {pageCount,processedPages,pendingPages} = book;
      const target = rank(grant) < priorities.size || pendingPages.length || processedPages < pageCount ? sources : complete;
      if (target.size < maxReportBooks) target.set(resourceId,{resourceId,sourceId,libraryId:libraryId ?? null,
        pageCount,scannedPages:processedPages,pendingPageCount:pendingPages.length,pendingPages});
      return sources.size < maxReportBooks;
    });
    for (const [id, book] of complete) {
      if (sources.size === maxReportBooks) break;
      sources.set(id, book);
    }
    if (!sources.size) return null;
    const engine = (await this.probeCapabilities(false, "ocr")).engines.find(item => item.id === "windows_media_ocr" && item.status === "ready");
    if (!engine || !await this.offline.isCurrentBinding(binding.key)) return null;
    // Reserve room in the run envelope for workspace context, even with six-digit physical pages.
    const window = Math.min(ocrWindowPages, Math.floor(16_000 / sources.size));
    const report = [...sources.values()].map(book => {
      const summary = { ...book, pendingPages: book.pendingPages.slice(0, window) };
      if (book.pendingPageCount <= window || book.scannedPages !== book.pageCount) return summary;
      // Keep the exact reviewed gaps on the originating desktop. One bit per physical page,
      // at most two full device inventories. An evicted approval must be refreshed, never widened.
      const bits = Buffer.alloc(Math.ceil(book.pageCount / 8));
      for (const page of book.pendingPages) bits[(page - 1) >> 3] |= 1 << ((page - 1) & 7);
      const entry = entries.find(item => item.source.resourceId === book.resourceId && item.source.sourceId === book.sourceId &&
        (item.source.libraryId ?? null) === book.libraryId);
      const snapshotId = createHash("sha256").update(JSON.stringify([this.#instanceId, entry.key, entry.checksum, book.pageCount])).update(bits).digest("hex");
      this.#ocrSnapshots.delete(snapshotId);
      this.#ocrSnapshots.set(snapshotId, { bits, binding: binding.key, key: entry.key, checksum: entry.checksum, pageCount: book.pageCount });
      if (this.#ocrSnapshots.size > maxReportBooks * 2) this.#ocrSnapshots.delete(this.#ocrSnapshots.keys().next().value);
      return { ...summary, snapshotId };
    });
    return { instanceId: this.#instanceId, automaticLanguage: true, languages: [...engine.languages], books: report };
  }

  async #retentionBook(key) {
    if (typeof key !== "string" || !keyPattern.test(key)) return null;
    const { binding, entries } = await this.offline.listForCurrentSession([key]);
    const entry = entries.find(item => item.key === key);
    if (!binding || !entry) return null;
    const { books } = await this.#store.read([key]);
    const book = books.find(item => item.key === key && bookMatchesGrant(item, entry, this.origin));
    return book && await this.offline.isCurrentBinding(binding.key) ? { binding, entry, book } : null;
  }

  async listRetentionPages(key) {
    const context = await this.#retentionBook(key);
    return context ? (context.book.ocrPages ?? []).filter(page => hasMachinePageText(page.correctedText ?? page.text))
      .map(({ page, language, engine, engineVersion, correctedText }) => ({ physicalPage: page, language, engine, engineVersion, ...(correctedText !== undefined && { corrected: true }) })) : null;
  }

  async uploadRetainedOcr(key, requestId) {
    if (typeof requestId !== "string" || !opaqueId.test(requestId)) return { ok: false, code: "invalid_request" };
    const signal = this.#session.signal;
    try {
      const selected = await this.#retentionBook(key);
      signal.throwIfAborted();
      if (!selected) return { ok: false, code: "original_not_cached" };
      const { binding, entry, book } = selected;
      const options = { redirect: "error", cache: "no-store", credentials: "include", signal, headers:{"x-ac-workspace-account":entry.accountId} };
      const url = this.origin + retentionPath + "/" + requestId;
      const planResponse = await this.offline.session.fetch(url, options);
      if (!planResponse.ok) return { ok: false, code: "approval_unavailable" };
      const plan = await planResponse.json();
      if (!await this.offline.isCurrentBinding(binding.key)) return { ok: false, code: "session_changed" };
      if (plan?.id !== requestId || (plan.state !== "approved" && plan.state !== "stored") || plan.resourceId !== entry.source.resourceId ||
        plan.sourceId !== entry.source.sourceId || !Array.isArray(plan.physicalPages) ||
        plan.physicalPages.length < 1 || plan.physicalPages.length > 32) return { ok: false, code: "approval_unavailable" };
      if (plan.state === "stored") return { ok: true };
      const currentKeys = await this.originals.validateSearchGrants(binding.key, [key],{signal});
      if (!currentKeys.includes(key) || !await this.offline.isCurrentBinding(binding.key)) {
        return { ok: false, code: "source_unavailable" };
      }
      const byPage = new Map((book.ocrPages ?? []).map(page => [page.page, page]));
      const pages = [];
      for (const physicalPage of plan.physicalPages) {
        const saved = byPage.get(physicalPage);
        // The text of the backup is what the researcher sees: the own correction where there is one.
        const text = saved?.correctedText ?? saved?.text;
        if (!hasMachinePageText(text) || saved.engine !== plan.engine || saved.language !== plan.language || saved.engineVersion !== plan.engineVersion ||
          (saved.correctedText !== undefined) !== !!plan.correctedPages?.includes(physicalPage)) {
          return { ok: false, code: "local_pages_missing" };
        }
        pages.push({ physicalPage, text, truncated: saved.correctedText === undefined && !!saved.truncated });
      }
      const sent = await this.offline.session.fetch(url + "/upload", {
        ...options, method: "POST",
        headers: { ...options.headers, "Content-Type": "application/json", Origin: this.origin }, body: JSON.stringify({ pages }),
      });
      if (!await this.offline.isCurrentBinding(binding.key)) return { ok: false, code: "session_changed" };
      if (!sent.ok) return { ok: false, code: sent.status === 429 ? "limit_exceeded" : "approval_unavailable" };
      const result = await sent.json();
      return result.id === requestId && result.state === "stored" ? { ok: true } : { ok: false, code: "approval_unavailable" };
    } catch { return { ok: false, code: signal.aborted ? "session_changed" : "approval_unavailable" }; }
  }

  async runApprovedOcr(proposalId, actuator, onProgress, plan) {
    if (typeof proposalId !== "string" || !opaqueId.test(proposalId)) return { ok: false, code: "invalid_input" };
    if (this.#agentOcrActive || this.#closing) return { ok: false, code: "busy" };
    this.#agentOcrActive = true;
    const signal = this.#session.signal;
    try {
      const { binding, entries } = await this.offline.listForCurrentSession();
      if (!binding) return { ok: false, code: "session_changed" };
      const request = async (path, body) => {
        if (!await this.offline.isCurrentBinding(binding.key)) throw new Error("session_changed");
        signal.throwIfAborted();
        const {statusCode,body:result} = await actuator(binding.key,proposalId,path,{ instanceId:this.#instanceId,...body });
        signal.throwIfAborted();
        if (!await this.offline.isCurrentBinding(binding.key)) throw new Error("session_changed");
        if (statusCode<200 || statusCode>=300) throw new Error(typeof result?.error === "string" ? result.error : "approval_unavailable");
        return result;
      };
      let settlement = this.#unacknowledgedOcr.get(proposalId);
      if (settlement?.binding !== binding.key) settlement = undefined;
      if (!settlement) {
        const command = await request("desktop-ocr", {});
        const entry = entries.find(item => item.source.resourceId === command.resourceId && item.source.sourceId === command.sourceId &&
          (item.source.libraryId ?? null) === command.libraryId);
        if (!entry) return { ok: false, code: "original_not_cached" };
        let approvedPages = command.pages;
        if (command.wholeBook) {
          const { snapshotId, pageCount, pendingPageCount } = command.wholeBook;
          const snapshot = this.#ocrSnapshots.get(snapshotId);
          if (command.pages !== null || !snapshot || snapshot.binding !== binding.key || snapshot.key !== entry.key ||
              snapshot.checksum !== entry.checksum || snapshot.pageCount !== pageCount) return { ok: false, code: "context_unavailable" };
          approvedPages = [];
          for (let index = 0; index < pageCount; index++) {
            if (snapshot.bits[index >> 3] & (1 << (index & 7))) approvedPages.push(index + 1);
          }
          if (approvedPages.length !== pendingPageCount) return { ok: false, code: "approval_mismatch" };
        } else if (!Array.isArray(approvedPages) || !approvedPages.length || approvedPages.length > ocrWindowPages ||
          !approvedPages.every(page => Number.isSafeInteger(page) && page > 0 && page <= 1_000_000)) return { ok: false, code: "original_not_cached" };
        const current = await this.originals.validateSearchGrants(binding.key, [entry.key],{signal});
        if (signal.aborted || !await this.offline.isCurrentBinding(binding.key)) return { ok: false, code: "session_changed" };
        if (!current.includes(entry.key)) return { ok: false, code: "original_not_cached" };
        const recheckApproval = async () => {
          const next = await request("desktop-ocr", {});
          if (next.operationKey !== command.operationKey || next.wholeBook?.snapshotId !== command.wholeBook?.snapshotId ||
              next.resourceId !== command.resourceId || next.sourceId !== command.sourceId || next.libraryId !== command.libraryId ||
              next.language !== command.language) throw new Error("approval_mismatch");
          const allowed = await this.originals.validateSearchGrants(binding.key, [entry.key], { signal });
          if (!allowed.includes(entry.key)) throw new Error("source_unavailable");
        };
        if (typeof command.operationKey !== "string" || !command.operationKey) return { ok: false, code: "approval_mismatch" };
        const attempt = createHash("sha256").update(command.operationKey).digest("base64url");
        const result = await this.recognizeMissing(entry.key, command.language, approvedPages, signal, recheckApproval, { attempt, onProgress, plan });
        if (!result.ok) return result;
        const { books } = await this.#store.read([entry.key]);
        const book = books.find(item => item.key === entry.key && bookMatchesGrant(item, entry, this.origin));
        if (!book) return { ok: false, code: "source_unavailable" };
        const pages = new Set(approvedPages);
        const saved = (book.ocrPages ?? []).filter(page => pages.has(page.page));
        if (saved.length !== pages.size) return { ok: false, code: "partial" };
        const reviewPages = saved.filter(needsOcrReview).length;
        const report = { operationKey: command.operationKey, savedPages: saved.length, searchablePages: saved.filter(hasSearchableOcrPage).length,
          ...(reviewPages && { reviewPages }) };
        settlement = { report, binding: binding.key };
        if (this.#unacknowledgedOcr.size >= 20) this.#unacknowledgedOcr.delete(this.#unacknowledgedOcr.keys().next().value);
        this.#unacknowledgedOcr.set(proposalId, settlement);
      }
      const report = await request("desktop-ocr-result", settlement.report);
      if (report.reportedBy !== "desktop_client" || report.savedPages !== settlement.report.savedPages ||
        report.searchablePages !== settlement.report.searchablePages ||
        (report.reviewPages ?? 0) !== (settlement.report.reviewPages ?? 0)) return { ok: false, code: "approval_unavailable" };
      this.#unacknowledgedOcr.delete(proposalId);
      return { ok: true, savedPages: report.savedPages, searchablePages: report.searchablePages,
        ...(report.reviewPages && { reviewPages: report.reviewPages }) };
    } catch (error) {
      const code = signal.aborted ? "session_changed" : error?.message;
      return { ok: false, code: typeof code === "string" && /^[a-z_]{1,40}$/u.test(code) ? code : "approval_unavailable" };
    } finally {
      this.#agentOcrActive = false;
    }
  }

  async readerBookCoverage(handle) {
    if (typeof handle !== "string" || !opaqueId.test(handle)) return null;
    const signal = this.#session.signal;
    try {
      const grant = await this.originals.ocrAuthority(handle);
      if (!grant) return null;
      if (!grant.offline && !(await this.originals.validateSearchGrants(grant.binding, [grant.key], { signal })).includes(grant.key)) return null;
      const book = this.#findBook(await this.#store.read([grant.key]), grant);
      if (!book || !bookMatchesGrant(book, grant, this.origin)) return null;
      const { binding, entries } = await this.offline.listForCurrentSession([grant.key]);
      if (binding?.key !== grant.binding || !entries.some(entry => entry.key === grant.key && bookMatchesGrant(book, entry, this.origin)) ||
        !await this.originals.ocrAuthority(handle) || !grant.current() || signal.aborted) return null;
      return this.#projectCoverage(book, true);
    } catch { return null; }
  }

  async cancelReaderBook(handle) {
    const task = this.#readerBook;
    if (!task || task.handle !== handle || task.controller.signal.aborted) return false;
    if (!await this.originals.ocrAuthority(handle) || this.#readerBook !== task || task.controller.signal.aborted) return false;
    task.controller.abort();
    return true;
  }

  async recognizeReaderBook(handle, input, plan, openService) {
    if (typeof handle !== "string" || !opaqueId.test(handle)) {
      return { ok: false, code: "invalid_input" };
    }
    if (this.#closing) return { ok: false, code: "aborted" };
    if (this.#readerBook || this.#manualExtraction) return { ok: false, code: "busy" };
    const controller = new AbortController();
    this.#readerBook = { handle, controller };
    const signal = AbortSignal.any([this.#session.signal, controller.signal]);
    try {
      const grant = await this.originals.ocrAuthority(handle);
      signal.throwIfAborted();
      if (!grant) return { ok: false, code: "source_unavailable" };
      const current = async () => grant.current() && !!await this.originals.ocrAuthority(handle) && grant.current() && !signal.aborted;
      const recheck = async () => {
        if (!(await this.originals.validateSearchGrants(grant.binding, [grant.key], { signal })).includes(grant.key) || !await current()) {
          throw new Error("source_unavailable");
        }
      };
      const result = await this.recognizeMissing(grant.key, input, undefined, signal, recheck, { grant, current, plan, openService });
      if (signal.aborted) return { ok: false, code: "aborted" };
      return result.ok && !await current() ? { ok: false, code: "source_unavailable" } : result;
    } catch { return { ok: false, code: signal.aborted ? "aborted" : "source_unavailable" }; }
    finally { this.#readerBook = null; }
  }

  async recognizeMissing(key, input, approvedPages, stopSignal, recheckApproval, { grant, current, attempt, onProgress, plan, batchId, openService } = {}) {
    if (typeof key !== "string" || !keyPattern.test(key)) {
      return { ok: false, code: "invalid_input" };
    }
    if (this.#closing) return { ok: false, code: "aborted" };
    let reader = grant && { grant, current };
    if (this.#manualExtraction || (this.#readerBook && !reader) || (this.#automaticExtraction && approvedPages)) return { ok: false, code: "busy" };
    this.#manualExtraction = true;
    const signal = stopSignal ? AbortSignal.any([this.#session.signal, stopSignal]) : this.#session.signal;
    try {
      const strategy = (await ocrContract()).desktopOcrStrategy(input, "missing");
      signal.throwIfAborted();
      if (!strategy || (!reader && strategy.scope === "all")) return { ok: false, code: "invalid_input" };
      const service = await this.#openService(strategy, openService);
      if (service?.code) return { ok: false, code: service.code };
      signal.throwIfAborted();
      if (reader) reader = { ...reader, strategy };
      if (this.#automaticExtraction && await this.#waitForAutomaticExtraction(signal)) return { ok: false, code: "busy" };
      signal.throwIfAborted();
      const verified = await this.originals.resolveVerifiedPathForCompute(key,signal);
      signal.throwIfAborted();
      if (!verified) return { ok: false, code: "original_not_cached" };
      if (reader) {
        if (verified.binding !== reader.grant.binding || verified.key !== reader.grant.key ||
          !bookMatchesGrant({ ...verified, origin: this.origin }, reader.grant, this.origin)) return { ok: false, code: "source_unavailable" };
        await recheckApproval();
      }
      let book = this.#findBook(await this.#store.read([verified.key]), verified);
      if (reader && book && !bookMatchesGrant(book, reader.grant, this.origin)) return { ok: false, code: "source_unavailable" };
      if (!book || book.nativeScanPending || book.processedPages < book.pageCount ||
          (!approvedPages && strategy.scope === "missing" && pendingLayout(book))) {
        // An approved Agent selection is tied to the scan that produced it.
        if (approvedPages) return { ok: false, code: "text_extraction_required" };
        const scan = await this.#extract(verified, book, undefined, signal, undefined, reader);
        if (!scan.ok) return scan;
        if (reader) await recheckApproval();
        book = this.#findBook(await this.#store.read([verified.key]), verified);
        if (!book) return { ok: false, code: "source_unavailable" };
      }
      const task = reader && book.readerBookTask;
      const resume = task && !task.complete && task.strategy.scope === strategy.scope && sameOcrSettings(task, strategy);
      const throughPage = resume ? task.throughPage : 0;
      const pages = pendingOcrPages(book, strategy, approvedPages, throughPage, attempt, resume ? task.sampled : undefined, service, resume ? task.failed : undefined);
      if (!await this.offline.isCurrentBinding(verified.binding)) return { ok: false, code: "session_changed" };
      if (this.#closing || signal.aborted) return { ok: false, code: "aborted" };
      if (reader && (!resume || !pages.length)) {
        const saved = await this.#store.update([verified.key], store => {
          const current = this.#findBook(store, verified);
          if (!current) return false;
          current.readerBookTask = { strategy, throughPage, complete: !pages.length };
          if (!resume && pages.length) delete current.ocrPlanning;
          delete current.readerBookLanguage;
          book = current;
          return true;
        }, async () => !signal.aborted && await reader.current() && await this.offline.isCurrentBinding(verified.binding));
        if (!saved) return { ok: false, code: signal.aborted ? "aborted" : "storage_unavailable" };
      }
      if (pages.length === 0) return { ok: true, coverage: this.#projectCoverage(book, !!reader) };
      const blocked = service ? null : await this.#windowsOcrProblem(strategy.language);
      if (blocked) return { ok: false, code: blocked };
      signal.throwIfAborted();
      return await this.#recognize(verified, strategy, book, pages, undefined, undefined, stopSignal, recheckApproval, reader, { attempt, onProgress, plan, approvedPages, batchId, service });
    } catch { return { ok: false, code: signal.aborted ? "aborted" : "source_unavailable" }; }
    finally { this.#manualExtraction = false; }
  }

  async #windowsOcrProblem(language) {
    const engine = (await this.probeCapabilities(false, "ocr")).engines.find(item => item.id === "windows_media_ocr");
    if (engine?.status !== "ready") return "engine_unavailable";
    return language !== "auto" && !engine.languages.includes(language) ? "language_unavailable" : null;
  }

  // The service chosen for a job, checked and approved by the researcher before the first page (local-core-host.mjs).
  async #openService(strategy, openService) {
    const id = chosenOcrService(strategy.engine);
    if (!id) return null;
    return await openService?.(id) ?? { code: "service_missing" };
  }

  async recognizeReaderPage(handle, physicalPage, input, region, plan, openService) {
    if (typeof handle !== "string" || !opaqueId.test(handle) || !Number.isSafeInteger(physicalPage) || physicalPage < 1)
      return { ok: false, code: "invalid_input" };
    if (this.#closing) return { ok: false, code: "aborted" };
    if (this.#manualExtraction || this.#readerBook) return { ok: false, code: "busy" };
    // Reserve the next slot before waiting so another queued book cannot take it.
    this.#manualExtraction = true;
    const signal = this.#session.signal;
    try {
      const { desktopOcrStrategy, validReaderOcrRegion } = await ocrContract();
      signal.throwIfAborted();
      const strategy = desktopOcrStrategy(input, region ? "region" : "page");
      if (!strategy || (region !== undefined && !validReaderOcrRegion(region))) return { ok: false, code: "invalid_input" };
      const service = await this.#openService(strategy, openService);
      if (service?.code) return { ok: false, code: service.code };
      signal.throwIfAborted();
      if (this.#automaticExtraction && await this.#waitForAutomaticExtraction(signal)) return { ok: false, code: "busy" };
      signal.throwIfAborted();
      const grant = await this.originals.ocrAuthority(handle);
      if (!grant) return { ok: false, code: "source_unavailable" };
      const current = async () => !signal.aborted && grant.current() && (await this.originals.validateSearchGrants(grant.binding, [grant.key],{signal})).includes(grant.key)
        && Boolean(await this.originals.ocrAuthority(handle)) && grant.current() && !signal.aborted;
      const verified = await this.originals.resolveVerifiedPathForCompute(grant.key,signal);
      if (!verified || verified.binding !== grant.binding || !bookMatchesGrant({ ...verified, origin: this.origin }, grant, this.origin)
        || !await current()) return { ok: false, code: "source_unavailable" };
      const book = this.#findBook(await this.#store.read([verified.key]), verified);
      if (!grant.current() || !await this.offline.isCurrentBinding(verified.binding) || signal.aborted) return {ok:false,code:"source_unavailable"};
      if (book && physicalPage > book.pageCount) return { ok: false, code: "invalid_input" };
      const prior = savedOcr(book, physicalPage, region);
      if (region && !prior && (book?.ocrRegions ?? []).filter(row => row.page === physicalPage).length >= 32) return { ok:false, code:"limit_exceeded" };
      // The local engines give the same answer again. A service may not, and somebody who asks once more wants it read once more.
      if (prior?.correctedText !== undefined || (!service && !prior?.analysis?.supplementalRegions && sameOcrSettings(prior, strategy))) return { ok: true };
      const blocked = service ? null : await this.#windowsOcrProblem(strategy.language);
      if (blocked) return { ok: false, code: blocked };
      if (!await current() || signal.aborted || this.#closing) return { ok: false, code: "source_unavailable" };
      const result = await this.#recognize(verified, strategy, book, [physicalPage], current, region, undefined, undefined, undefined, { plan, service });
      return result.ok ? { ok: true } : result;
    } catch { return { ok: false, code: signal.aborted ? "aborted" : "source_unavailable" }; }
    finally { this.#manualExtraction = false; }
  }

  async #recognize(verified, strategy, book, pages, readerCurrent, region, stopSignal, recheckApproval, reader, { attempt, onProgress, plan, approvedPages, batchId, service } = {}) {
    const { language } = strategy;
    // Samples, profiles and planning choose between the local engines. A service reads every page the same way.
    const adaptive = !readerCurrent && language === "auto" && !service;
    const resumed = adaptive ? resumeBookSamples(book, pages, strategy, approvedPages) : undefined;
    const samples = resumed?.remaining ?? (adaptive ? sampleBookPages(book, pages, reader && book.readerBookTask, strategy.scope) : []);
    const completedSamples = [...(resumed?.completed ?? [])];
    if (samples.length) pages = samples.concat(pages.filter(page => !samples.includes(page)));
    const jobId = randomUUID();
    const state = { jobId, kind: "ocr", key: verified.key, title: verified.title,
      resourceId: verified.source.resourceId, sourceId: verified.source.sourceId, state: "running",
      processedPages: 0, nonEmptyPages: 0, missingCount: pages.length, totalBytesRead: 0,
      startedAt: new Date().toISOString(), finishedAt: null, errorCode: null };
    let failedPages = 0, failure = null;
    const controller = new AbortController();
    const finished = Promise.withResolvers();
    if (this.#jobs.size >= 20) this.#jobs.delete(this.#jobs.keys().next().value);
    const job = { state, binding: verified.binding, controller, finished };
    this.#jobs.set(jobId, job);
    const stop = () => this.#cancelJob(job);
    if (stopSignal?.aborted) stop();
    else stopSignal?.addEventListener("abort", stop, { once: true });
    const progress = () => {
      const counts = { saved: state.processedPages - failedPages, total: pages.length, ...(failedPages && { failed: failedPages }) };
      this.onOcrProgress?.(counts);
      onProgress?.(counts);
    };
    progress();
    let searchableTextSaved = false;
    // The model receives only the running job's page and approved sample
    // observations. No cached corrections, file paths or account identifiers.
    const planning = !!plan && language === "auto" && strategy.engine === "auto" && !region?.[4];
    let unavailable = false;
    const granted = async () => {
      if (controller.signal.aborted || !await this.offline.isCurrentBinding(verified.binding)) return false;
      if (readerCurrent && !await readerCurrent() || reader && !await reader.current()) return false;
      const {binding,entries} = await this.offline.listForCurrentSession([verified.key]);
      return binding?.key === verified.binding && entries.some(item => item.key === verified.key &&
        item.accountId === verified.accountId && item.checksum === verified.checksum);
    };
    // Each page of the job goes out at most once per run, and only while the original may still be read.
    const sent = new Set(), waiting = new AbortController();
    const onService = async ({page,image,width,height}) => {
      if (!service || sent.has(page) || !pages.includes(page) || typeof image !== "string") return {code:"invalid_result"};
      sent.add(page);
      const reply = await service.read({bytes:image,width,height,language}, granted, AbortSignal.any([controller.signal,waiting.signal]));
      if (reply?.ok !== true) return {code:typeof reply?.code === "string" ? reply.code : "service_reply"};
      return validOcrServicePage(reply.page) ? {page:reply.page} : {code:"service_reply"};
    };
    const onDecision = async ({page,request}) => {
      if (!planning || unavailable || page !== pages[state.processedPages]) return null;
      if (!await granted()) throw Object.assign(Error("source_unavailable"),{code:"source_unavailable"});
      const reply = await plan(verified.binding,verified.accountId,request,granted,controller.signal);
      if (!reply) unavailable = true;
      return reply;
    };
    const decodePage = message => {
      if (typeof message.text !== "string" || message.text.length > 16_000 ||
        typeof message.truncated !== "boolean" || !/^\d+(?:\.\d+){2,3}$/u.test(message.engineVersion)) {
        throw Object.assign(new Error("invalid_result"), { code: "invalid_result" });
      }
      const paddle = pageModels.get(message.engine);
      const allowedPaddle = region?.[4] && strategy.layout !== "horizontal" ? message.engine === chineseModel && (language === "auto" || language.startsWith("zh-")) && [...message.text].length === region[4]
        : language === "auto" && message.analysis?.engine === message.engine && message.analysis?.regions?.length > 0;
      const served = !!service && message.engine === ocrServiceEngine(service.kind) && message.analysis?.engine === message.engine;
      if (service ? !served : message.engine !== undefined && (!paddle || strategy.engine !== "auto" || !allowedPaddle || message.engineVersion !== "3.7.0")) {
        throw Object.assign(new Error("invalid_result"), { code: "invalid_result" });
      }
      const detected = message.language ?? "und";
      if (typeof detected !== "string" || detected === "auto" || !/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,5}$/u.test(detected)) {
        throw Object.assign(new Error("invalid_result"), { code: "invalid_result" });
      }
      const usable = region ? !!message.text.trim() : hasMachinePageText(message.text);
      const page = { page: message.page, text: message.text, language: detected, strategy, truncated: message.truncated,
        ...(message.decision && {decision:message.decision}),
        ...(!usable && attempt && { emptyAttempt: attempt }),
        ...(message.analysis && { analysis: message.analysis }),
        engine: message.engine ?? "windows_media_ocr", engineVersion: message.engineVersion,
        ...(paddle && { modelVersion: paddle.revision }),
        ...(served && { modelVersion: message.modelVersion ?? (service.model || null), service: { id:service.id, name:service.name, host:service.host, revision:service.revision } }),
        ...(!region && message.geometry && { geometry: message.geometry }) };
      return {page,usable};
    };
    const onPage = async message => {
      if (message.page !== pages[state.processedPages]) throw Object.assign(Error("invalid_result"), {code:"invalid_result"});
      let {page,usable} = decodePage(message);
      let updated;
      let code = "storage_unavailable";
      const saved = await this.#store.update([verified.key], async store => {
        const { binding, entries } = await this.offline.listForCurrentSession([verified.key]);
        if (controller.signal.aborted) { code = "aborted"; return false; }
        if (binding?.key !== verified.binding || !entries.some(entry => entry.key === verified.key &&
          entry.accountId === verified.accountId && entry.checksum === verified.checksum)) { code = "session_changed"; return false; }
        let current = this.#findBook(store, verified);
        if (readerCurrent && !current) {
          if (!Number.isSafeInteger(message.pageCount) || page.page > message.pageCount) return false;
          current = { key: verified.key, accountId: verified.accountId, source: verified.source, checksum: verified.checksum,
            origin: this.origin, title: verified.title, retention: "device_local", engine: "local_native_pdfjs", nativeScanPending: true,
            pageCount: message.pageCount, processedPages: 0, nonEmptyNativePages: 0, pages: [], missingTextPages: [], truncatedPages: 0,
            totalBytesRead: 0, elapsedMs: 0, peakRssKiB: 0, extractedAt: new Date().toISOString() };
          store.books.push(current);
        }
        if (!current || (!readerCurrent && strategy.scope !== "all" && !current.missingTextPages.includes(page.page))) { code = "source_unavailable"; return false; }
        const prior = region ? savedOcr(current,page.page,region) : current.ocrPages?.find(row=>row.page===page.page);
        const sampling = samples.includes(page.page);
        if (reader) {
          const task = current.readerBookTask;
          // Out-of-order samples never advance the contiguous resume cursor.
          const sampled = task.sampled ?? [];
          const failed = task.failed?.filter(number => number !== page.page) ?? [];
          current.readerBookTask = { strategy, throughPage: sampling ? task.throughPage : Math.max(task.throughPage, page.page),
            complete: state.processedPages + 1 === pages.length && !failed.length, ...(failed.length && { failed }),
            ...(sampling || sampled.length ? { sampled:sampling ? [...sampled,page.page] : sampled } : {}) };
        }
        if (prior?.correctedText !== undefined) {
          updated = current;
          return true;
        }
        if (batchId && current.ocrBatch?.id !== batchId) {
          current.ocrBatch = {id:batchId, pages:{}, profileBefore:structuredClone(current.ocrProfile), planningBefore:current.ocrPlanning};
        }
        const record = (next,old) => {
          if (!batchId) return;
          const rows = current.ocrBatch.pages;
          const existing = rows[next.page];
          rows[next.page] = {revision:next.revision ?? 1, before:existing && existing.revision === (old?.revision ?? 1) ? existing.before : old};
        };
        if (planning && sampling && page.page === samples.at(-1) && message.decision?.action === "plan_review") {
          const primary = message.modelPlan?.primary;
          const checked = new Set();
          // Recheck the saved revision and the current approval at the same
          // checkpoint as the plan. A resumed job can have narrower access.
          for (const candidate of message.reviewedSamples ?? []) {
            const previous = candidate.page === page.page ? page : savedOcr(current,candidate.page);
            const checkpoint = completedSamples.find(item=>item.page === candidate.page);
            if (!previous || !needsOcrReview(previous) || previous.analysis?.supplementalRegions ||
                candidate.page !== page.page && (!checkpoint || checkpoint.revision !== (previous.revision ?? 1)) ||
                approvedPages && !approvedPages.includes(candidate.page) || checked.has(candidate.page)) continue;
            checked.add(candidate.page);
            if (candidate.failed) {
              if (previous.analysis) {
                previous.analysis.review = true;
                previous.analysis.reasons = [...new Set([...(previous.analysis.reasons ?? []),"engine_failed"])];
              }
              continue;
            }
            if (!primary || candidate.engine !== (pageModels.has(primary) ? primary : undefined)) continue;
            const {page:revised,usable:readable} = decodePage(candidate);
            if (!readable || revised.truncated || !revised.analysis?.regions?.length ||
                !revised.analysis.regions.every(row=>row.source === message.modelPlan?.primary)) continue;
            if (losesReliableRun(previous.analysis?.regions ?? [],revised.analysis.regions)) continue;
            revised.decision = message.decision;
            revised.analysis.ocrPlanning = "model";
            const missing = message.analysis?.missingWindowsLanguages;
            if (missing) revised.analysis.missingWindowsLanguages = missing;
            revised.analysis.attempts += previous.analysis?.attempts ?? 0;
            if (previous.text.trim() && previous.text !== revised.text) {
              revised.analysis.review = true;
              revised.analysis.reasons = [...new Set([...(revised.analysis.reasons ?? []),"conflicting_readings"])];
            }
            if (candidate.page === page.page) {
              page = revised;
              usable = true;
            } else {
              revised.revision = (previous.revision ?? 1) + 1;
              record(revised, previous);
              current.ocrPages[current.ocrPages.indexOf(previous)] = revised;
              current.ocrProfile = updateBookProfile(current.ocrProfile, revised, true);
              searchableTextSaved = true;
            }
          }
        }
        if (!usable && prior && (region ? prior.text.trim() : hasMachinePageText(prior.text))) {
          if (reader) {
            // Complete the checkpoint without replacing a viable transcription
            // or changing its correction revision when re-running the book.
            prior.emptyRescan = { strategy, engine: page.engine, engineVersion: page.engineVersion,
              ...(page.analysis?.missingWindowsLanguages && { missingWindowsLanguages: page.analysis.missingWindowsLanguages }),
              ...(page.text.trim() && { text: page.text }) };
            updated = current;
            return true;
          }
          code = "no_text";
          return false;
        }
        if (prior) page.revision = (prior.revision ?? 1) + 1;
        else if (!region && current.removedOcrRevisions?.[page.page]) {
          page.revision = current.removedOcrRevisions[page.page]+1;
          delete current.removedOcrRevisions[page.page];
        }
        if (adaptive) {
          current.ocrProfile = updateBookProfile(current.ocrProfile, { ...page, pairedNotes:message.pairedNotes, columnEvidence:message.columnEvidence }, sampling);
          if (sampling) {
            const remaining = samples.slice(samples.indexOf(page.page) + 1);
            if (remaining.length) {
              completedSamples.push({page:page.page, revision:page.revision ?? 1});
              current.ocrProfile.sampling = { strategy, remaining, completed:[...completedSamples] };
            } else delete current.ocrProfile.sampling;
          }
          if (page.analysis?.ocrPlanning) current.ocrPlanning = page.analysis.ocrPlanning;
          if (message.modelPlan && !page.analysis?.supplementalRegions) current.ocrProfile.modelPlan = message.modelPlan;
        }
        if (region) {
          if (!prior) {
            current.ocrRegions ??= [];
            if (current.ocrRegions.filter(row => row.page === page.page).length >= 32) { code = "limit_exceeded"; return false; }
            current.ocrRegions.push({ ...page, region });
          } else current.ocrRegions[current.ocrRegions.indexOf(prior)] = { ...page, region };
          updated = current;
          return true;
        }
        record(page, prior);
        if (batchId) current.ocrBatch.profileAfter = JSON.stringify(current.ocrProfile);
        current.ocrPages = [...(current.ocrPages ?? []).filter(item => item.page !== page.page), page].sort((a, b) => a.page - b.page);
        updated = current;
        return true;
      }, async () => {
        if (controller.signal.aborted) { code = "aborted"; return false; }
        if (!await this.offline.isCurrentBinding(verified.binding) || readerCurrent && !await readerCurrent() || reader && !await reader.current()) {
          code = "source_unavailable";
          return false;
        }
        return true;
      });
      if (!saved) throw Object.assign(new Error(code), { code });
      if (!region && usable && updated.ocrPages.includes(page)) searchableTextSaved = true;
      book = updated;
      state.processedPages += 1;
      if (usable) state.nonEmptyPages += 1;
      progress();
      return adaptive ? book.ocrProfile : undefined;
    };
    // The page stays open: nothing is saved for it, and the next run asks for it again.
    const onFailure = async ({page,code}) => {
      if (page !== pages[state.processedPages] || typeof code !== "string" || !/^[a-z_]{1,40}$/u.test(code)) throw Object.assign(Error("invalid_result"), {code:"invalid_result"});
      if (reader) {
        const saved = await this.#store.update([verified.key], store => {
          const current = this.#findBook(store, verified);
          if (!current?.readerBookTask) return false;
          const {failed = [], ...task} = current.readerBookTask;
          current.readerBookTask = {...task, throughPage:Math.max(task.throughPage, page), complete:false, failed:[...new Set([...failed,page])].sort((a,b) => a-b)};
          book = current;
          return true;
        }, async () => !controller.signal.aborted && await reader.current() && await this.offline.isCurrentBinding(verified.binding));
        if (!saved) throw Object.assign(new Error("source_unavailable"), { code: "source_unavailable" });
      }
      failure = code;
      state.failedPages = failedPages += 1;
      state.processedPages += 1;
      progress();
    };
    try {
      if (!await this.offline.isCurrentBinding(verified.binding) || controller.signal.aborted) {
        return { ok: false, code: "aborted" };
      }
      const gaps = new Map(strategy.scope === "missing" ? book.pages.filter(row => row.gaps).map(row => [row.page, row.gaps]) : []);
      for (let offset = 0; offset < pages.length; offset += ocrWindowPages) {
        if (offset && recheckApproval) {
          try { await recheckApproval(); }
          catch (error) {
            const code = /^[a-z_]{1,40}$/u.test(error?.message) ? error.message : "approval_unavailable";
            throw Object.assign(new Error(code), { code });
          }
        }
        if (controller.signal.aborted) return { ok: false, code: "aborted" };
        // An approval check can outlast the idle worker between windows.
        const worker = this.#ensureWorker();
        const window = pages.slice(offset, offset + ocrWindowPages);
        const result = await new Promise((resolve, reject) => {
          this.#pendingJobs.set(jobId, { resolve, reject, onPage, onDecision, onService, onFailure });
          try {
            this.#postToWorker(worker, { type: "recognize_pages", jobId, pages: window, strategy, language, readerPage: !!readerCurrent,
              planning, ...(service && { service:{ engine:ocrServiceEngine(service.kind), lanes:service.local ? 2 : 4 } }),
              ...(adaptive && { profile:book.ocrProfile, samples }),
              ...(planning && !offset && resumed && {
                reviewableSamples:resumed.completed.filter(({page})=>needsOcrReview(savedOcr(book,page)))
                  .map(({page})=>sampleSources(page,savedOcr(book,page))),
                sampleExcerpts:resumed.completed.map(({page}) =>
                sampleExcerpt(page,savedOcr(book,page).text)) }),
              ...(gaps.size && { gaps: Object.fromEntries(window.filter(page => gaps.has(page)).map(page => [page, gaps.get(page)])) }),
              ...(region && {region}), identity: verified.identity, pdfPath: verified.path, sizeBytes: verified.size });
          } catch (error) { this.#pendingJobs.delete(jobId); reject(error); }
        });
        state.totalBytesRead += result.totalBytesRead ?? 0;
        if (state.processedPages !== offset + window.length) throw Object.assign(new Error("partial"), { code: "partial" });
      }
      if (!await this.offline.isCurrentBinding(verified.binding)) return { ok: false, code: "session_changed" };
      if (controller.signal.aborted) return { ok: false, code: "aborted" };
      // Pages that failed on their own do not undo the others. Without a single success the reason is the result.
      if (failedPages === pages.length) throw Object.assign(new Error(failure), { code: failure });
      state.state = "succeeded";
      return { ok: true, coverage: this.#projectCoverage(book, !!reader), ...(failedPages && { failedPages, failure }) };
    } catch (error) {
      const code = typeof error?.code === "string" ? error.code : "internal_error";
      state.errorCode = code;
      state.state = code === "aborted" || code === "session_changed" ? "cancelled" : "failed";
      return { ok: false, code };
    } finally {
      // Pages still on their way are of no use to anybody.
      waiting.abort();
      if (state.state === "running") state.state = "cancelled";
      state.finishedAt = new Date().toISOString();
      stopSignal?.removeEventListener("abort", stop);
      finished.resolve();
      this.onOcrProgress?.(null);
      // A stopped job can still have committed pages. Refresh once for the entire job.
      if (searchableTextSaved && !this.#closing && await this.offline.isCurrentBinding(verified.binding)) this.onTextReady?.();
    }
  }

  #cancelJob(job) {
    job.controller.abort();
    this.#abortWorkerJob(job.state.jobId, job.finished.promise);
  }

  #sendAbort(worker,jobId,pending) {
    if (pending.abortSent) return true;
    pending.abortSent = true;
    try { this.#postToWorker(worker,{type:"abort",jobId}); return true; }
    catch { return false; }
  }

  #abortWorkerJob(jobId, finished) {
    const worker=this.#worker;
    const pending=this.#pendingJobs.get(jobId);
    if (!worker || !pending) return;
    if (!this.#sendAbort(worker,jobId,pending)) { this.#stopWorker(); return; }
    const grace=setTimeout(()=>{
      if (this.#worker===worker && this.#pendingJobs.has(jobId)) this.#stopWorker();
    },1500);
    grace.unref();
    void finished.then(()=>clearTimeout(grace));
  }

  async cancelOcr(jobId) {
    const job = this.#jobs.get(jobId);
    if (!job?.controller || job.state.state !== "running" || !await this.offline.isCurrentBinding(job.binding)) return false;
    this.#cancelJob(job);
    return true;
  }

  #projectCoverage(book, includeReviewPages = false) {
    const ocrPages = book.ocrPages ?? [];
    const ocrTextPages = ocrPages.filter(hasSearchableOcrPage).length;
    const missing = new Set(book.missingTextPages);
    const ocrOnMissing = ocrPages.filter(item => missing.has(item.page));
    const emptyByLanguage = Map.groupBy(ocrOnMissing.filter(item => item.correctedText === undefined && !hasMachinePageText(item.text)), item => item.strategy?.language ?? item.language);
    const task = includeReviewPages && book.readerBookTask;
    const review = ocrPages.filter(needsOcrReview);
    const missingWindowsLanguages = new Set();
    if (includeReviewPages) for (const page of ocrPages) {
      if (page.correctedText !== undefined) continue;
      const scan = page.emptyRescan ?? page.analysis;
      for (const code of scan?.missingWindowsLanguages ?? []) missingWindowsLanguages.add(code);
    }
    // Missing planning metadata also occurs on manual reads, initial samples
    // and older books. Count only explicit fallbacks still in the machine text.
    const fallbackPages = ocrPages.filter(item => item.correctedText === undefined &&
      (item.analysis?.ocrPlanning === "unavailable" || item.analysis?.ocrPlanning === "invalid")).length;
    return {
      key: book.key,
      title: book.title,
      resourceId: book.source.resourceId,
      sourceId: book.source.sourceId,
      libraryId: book.source.libraryId ?? null,
      engine: book.engine,
      retention: book.retention,
      pageCount: book.pageCount,
      processedPages: book.processedPages,
      nonEmptyNativePages: book.nonEmptyNativePages,
      ...((book.nativeScanPending || book.processedPages < book.pageCount) && { nativeScanPending: true }),
      ...(pendingLayout(book) && { layoutReviewPending: true }),
      missingTextPagesCount: book.missingTextPages.length,
      missingTextPagesSample: book.missingTextPages.slice(0, 20),
      ocrPages: ocrPages.length,
      ocrTextPages,
      recognizedMissingPages: ocrOnMissing.filter(hasSearchableOcrPage).length,
      ...(book.ocrPlanning && (!task || task.strategy.language === "auto" && task.strategy.engine === "auto") && {ocrPlanning:book.ocrPlanning}),
      ...(task && { readerBookStrategy: task.strategy,
        remainingPages: task.complete ? 0 : pendingOcrPages(book, task.strategy, undefined, task.throughPage, undefined, task.sampled, undefined, task.failed).length,
        ...(task.failed?.length && !task.complete && { failedPages: task.failed.length }) }),
      reviewPageCount: review.length,
      ...(fallbackPages && { fallbackPages }),
      ...(missingWindowsLanguages.size && { missingWindowsLanguages: [...missingWindowsLanguages] }),
      ...(includeReviewPages && { reviewPages: review.map(item => item.page) }),
      ocrEmptyPagesByLanguage: Object.fromEntries(Array.from(emptyByLanguage, ([language, items]) => [language, items.length])),
      ...(includeReviewPages && { ocrReviewPages: Object.fromEntries(Array.from(emptyByLanguage,
        ([language, items]) => [language, items.map(item => item.page)])) }),
      truncatedPages: book.truncatedPages,
      totalBytesRead: book.totalBytesRead,
      elapsedMs: book.elapsedMs,
      peakRssKiB: book.peakRssKiB,
      extractedAt: book.extractedAt,
    };
  }

  async listLocalCoverage() {
    const { binding, entries } = await this.offline.listForCurrentSession();
    if (!binding) return [];
    const allowed = new Map(entries.map(e => [e.key, e]));
    const books = [];
    try {
      await this.#store.coverage(allowed.keys(), (key, {origin,accountId,checksum,stats}) => {
        const grant = allowed.get(key);
        if (bookMatchesGrant({key,origin,accountId,checksum,source:stats},grant,this.origin))
          books.push({...stats,title:grant.title});
      });
    } catch { return []; }
    return await this.offline.isCurrentBinding(binding.key) ? books : [];
  }

  async #loadSearchIndex(binding, entries, epoch, rebuildScope, scanOnly = false, nativeOnly = false, signal, missingHints) {
    signal?.throwIfAborted();
    const scope = (nativeOnly ? "native:" : scanOnly ? "scan:" : "") + searchScopeFor(binding, entries);
    if (!rebuildScope && this.#searchScope === scope && this.#worker !== null) return { scope, reusedIndex: true };

    if (this.#searchEpoch !== epoch) return null;
    const allowed = new Map(entries.map(entry => [entry.key, entry]));
    // Keep page geometry, OCR alternatives and private regions out of the search worker.
    const capture = scanOnly && (!!rebuildScope || !!missingHints?.size);
    const project = book => {
      if (!bookMatchesGrant(book, allowed.get(book.key), this.origin)) return;
      const { key, title, source, retention, pageCount, processedPages, nativeScanPending, truncatedPages } = book;
      return { key, title, source, retention, pageCount, processedPages, nativeScanPending, truncatedPages,
        pages: book.pages.map(({ page, text, truncated }) => ({ page, text, truncated })),
        ocrPages: book.ocrPages?.map(searchOcrPage),
      };
    };
    const { books: eligible, versions } = await this.#store.read(allowed.keys(), false, project, capture)
      .catch(error => {
        if (!capture) throw error;
        // An unavailable optional index must not block a read of the original.
        return this.#store.read(allowed.keys(), false, project);
      });
    if (!await this.offline.isCurrentBinding(binding.key) || this.#searchEpoch !== epoch) return null;
    signal?.throwIfAborted();
    if (rebuildScope && eligible.length === 0) return { scope, empty: true };
    this.#searchScope = null;
    const worker = this.#ensureWorker();
    const hintKeys = versions && eligible.map(book => book.key).filter(key => rebuildScope || missingHints.has(key));
    const { hints } = await this.#runSearchWork({ type: "search_load", scope, books: eligible, scanOnly, nativeOnly, hintKeys, rebuild: !!rebuildScope }, signal);
    signal?.throwIfAborted();
    if (hints?.length && this.#searchEpoch === epoch) {
      // Leave space for the journal and the next original or correction.
      const available = await availableCacheBytes(dirname(this.#store.path)).catch(() => 0);
      const estimate = hints.reduce((sum, [,hint]) => sum + hint.length + 4096, 0);
      if (available > 2 * estimate && !signal?.aborted && this.#searchEpoch === epoch) {
        await this.#store.saveSearchHints(hints, versions).catch(() => {});
      }
    }
    signal?.throwIfAborted();
    let stillCurrent;
    if (rebuildScope) {
      const current = await this.offline.listForCurrentSession();
      stillCurrent = !!current.binding && searchScopeFor(current.binding, current.entries) === rebuildScope;
    } else {
      stillCurrent = await this.offline.isCurrentBinding(binding.key);
    }
    if (!stillCurrent || this.#searchEpoch !== epoch || this.#worker !== worker) {
      this.invalidateSearch();
      throw Object.assign(new Error("search_changed"), { code: "search_changed" });
    }
    this.#searchScope = scope;
    return { scope, reusedIndex: false };
  }

  // One worker owns one active index. Hand the slot directly to the oldest
  // waiter; abandoning a queued request must not cancel another reader.
  #takeSearch(signal) {
    signal.throwIfAborted();
    if (!this.#searching) {
      this.#searching = true;
      return;
    }
    const guard = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    return new Promise((resolve, reject) => {
      const ready = () => {
        guard.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = () => {
        this.#searchWaiters.splice(this.#searchWaiters.indexOf(ready), 1);
        reject(guard.reason);
      };
      this.#searchWaiters.push(ready);
      guard.addEventListener("abort", cancel, {once:true});
    });
  }

  #releaseSearch() {
    const next = this.#searchWaiters.shift();
    if (next) next();
    else this.#searching = false;
  }

  async rebuildLocalSearch() {
    if (this.#searching || this.#closing) return { state: "busy" };
    this.#searching = true;
    this.#searchMemo.clear();
    const epoch = this.#searchEpoch;
    try {
      const { binding, entries } = await this.offline.listForCurrentSession();
      if (this.#searchEpoch !== epoch) return { state: "changed" };
      if (!binding) {
        this.invalidateSearch();
        return { state: "unavailable" };
      }
      if (entries.length === 0) {
        this.invalidateSearch();
        return { state: "empty" };
      }
      await this.#store.whenIdle();
      const scope = searchScopeFor(binding, entries);
      let ready = false;
      const batches = await this.#store.batches(entries, searchBatchBytes);
      for (const batch of batches) {
        const result = await this.#loadSearchIndex(binding, batch, epoch, scope, batches.length > 1);
        if (!result) return { state: "changed" };
        if (!result.empty) ready = true;
      }
      if (!ready) this.invalidateSearch();
      return { state: ready ? "ready" : "empty" };
    } catch (error) {
      return { state: this.#searchEpoch !== epoch || error?.code === "search_changed" ? "changed" : "unavailable" };
    } finally {
      this.#releaseSearch();
    }
  }

  async searchNativePages(bindingKey, query, keys, signal, withCoverage = false) {
    if (this.#closing || !keys.length) return null;
    // Concurrent research assistants share the loaded index. A busy foreground
    // query must not be mistaken for an empty result.
    const guard = AbortSignal.any([this.#session.signal, AbortSignal.timeout(30000), ...(signal ? [signal] : [])]);
    await this.#takeSearch(guard);
    try {
      guard.throwIfAborted();
      const {binding,entries} = await this.offline.listForCurrentSession();
      if (binding?.key !== bindingKey) return null;
      await this.#store.whenIdle();
      const epoch = this.#searchEpoch;
      // BM25 statistics belong to the exact requested corpus, never a subset of a larger index.
      const requested = new Set(keys);
      const selected = entries.filter(entry => requested.has(entry.key));
      const batches = await this.#store.batches(selected, searchBatchBytes);
      if (!batches.length) return null;
      const nativeOnly = batches.length > 1;
      // Only cache page numbers, edition keys and digests, never source text.
      // Missing requested editions affect the coverage flag even on a cache hit.
      const id = searchMemoId(binding, batches, query, ["native", requested.size !== selected.length]);
      const stats = [];
      const cached = this.#searchMemo.get(id);
      let window = cached ? structuredClone(cached.window) : null;
      if (!window) {
        for (const batch of batches) {
          guard.throwIfAborted();
          const index = await this.#loadSearchIndex(binding, batch, epoch, undefined, false, nativeOnly, guard);
          if (!index) return null;
          const result = await this.#runSearchWork({type:"search_native",scope:index.scope,query,
            keys:nativeOnly ? batch.map(entry => entry.key) : keys, nativeOnly},guard);
          if (!result.window || guard.aborted || epoch !== this.#searchEpoch) return null;
          if (nativeOnly) stats.push(result.window);
          else window = result.window;
        }
        if (nativeOnly) {
          const { rankNativeBatches } = await import("./local-search-index.mjs");
          window = rankNativeBatches(stats);
          if (window && requested.size !== selected.length) window.partial = true;
        }
      }
      if (!await this.offline.isCurrentBinding(bindingKey) || guard.aborted || epoch !== this.#searchEpoch) return null;
      if (!cached && id && window && window.matches.length <= memoEntries) {
        this.#rememberSearch(id, {window:structuredClone(window)});
      }
      return withCoverage ? window : window?.matches ?? null;
    } finally { this.#releaseSearch(); }
  }

  async searchLocalText(query, limit = 30, libraryId, matchMode = "hybrid", sources, pageOffset, requestSignal) {
    const trimmed = typeof query === "string" ? query.trim() : "";
    const empty = { query: trimmed.slice(0, 300), totalHits: 0, hits: [] };
    if (!trimmed || trimmed.length > 300) return empty;
    if (this.#closing) throw new Error("search_unavailable");
    const signal = requestSignal ? AbortSignal.any([this.#session.signal, requestSignal]) : this.#session.signal;
    await this.#takeSearch(signal);
    try {
      signal.throwIfAborted();
      const { binding, entries } = await this.offline.listForCurrentSession();
      if (!binding || entries.length === 0) {
        if (this.#searchScope || this.#searchMemo.size) this.invalidateSearch();
        return empty;
      }
      await this.#store.whenIdle();
      const epoch = this.#searchEpoch;
      signal.throwIfAborted();
      const limitForRequest = Number.isSafeInteger(limit) ? Math.max(1, Math.min(100, limit)) : 30;
      const candidates = entries.filter(entry => (!libraryId || entry.source.libraryId === libraryId) &&
        (!sources || sources.get(entry.source.resourceId) === entry.source.sourceId));
      // Browsing uses a stable edition/page order, independent of grant renewal and batch boundaries.
      const browsing = Number.isSafeInteger(pageOffset) && pageOffset >= 0;
      if (browsing) candidates.sort((a,b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
      const batches = await this.#store.batches(candidates, searchBatchBytes);
      if (!batches.length) return empty;
      // Counts outlive the idle worker. Never cache excerpts or grants.
      // Session, edition, correction and rebuild changes retire the results.
      const id = searchMemoId(binding, batches, trimmed, ["text", matchMode]);
      const previous = this.#searchMemo.get(id)?.groups;
      const filter = !previous && batches.length > 1
        ? (await import("./local-search-index.mjs")).searchHintFilter(trimmed, matchMode) : null;
      const groups = [];
      const keys = [], excerpts = new Map(), windowHits = [];
      let totalHits = 0, reusedIndex = true, mode;
      for (const batch of batches) {
        signal.throwIfAborted();
        let index, result = previous?.[groups.length];
        if (!result) {
          let candidates = batch;
          const missing = new Set();
          if (filter) {
            const hints = await this.#store.readSearchHints(batch.map(entry => entry.key)).catch(() => new Map());
            signal.throwIfAborted();
            candidates = batch.filter(({ key }) => {
              const possible = filter(hints.get(key));
              if (possible === undefined) missing.add(key);
              return possible !== false;
            });
          }
          if (candidates.length) {
            index = await this.#loadSearchIndex(binding, candidates, epoch, undefined, batches.length > 1, false, signal, missing);
            if (!index) return empty;
            reusedIndex &&= index.reusedIndex;
            result = await this.#runSearchWork({ type: "search_matches", scope:index.scope, query: trimmed, matchMode }, signal);
          } else result = { mode: "literal_scan", groups: [] };
        }
        signal.throwIfAborted();
        groups.push({mode:result.mode, groups:result.groups});
        if (!mode || result.mode === "literal_scan") mode = result.mode;
        const allowed = await this.originals.validateSearchGrants(binding.key, result.groups.map(([key]) => key), {signal});
        signal.throwIfAborted();
        if (this.#searchEpoch !== epoch) throw new Error("search_changed");
        const permitted = new Set(allowed);
        const batchStart = totalHits;
        for (const [key, count] of result.groups) {
          if (!permitted.has(key)) continue;
          totalHits += count;
          keys.push(key);
        }
        if (!allowed.length) continue;
        if (browsing && (totalHits <= pageOffset || windowHits.length >= limitForRequest)) continue;
        const count = limitForRequest - windowHits.length;
        let offset = browsing ? Math.max(0, pageOffset - batchStart) : 0;
        let matching = batch.filter(entry => permitted.has(entry.key));
        if (!index) {
          // Reopen only the authorized editions needed for this page. Keep
          // the offset relative to the first edition that will be reopened.
          if (browsing) {
            const counts = new Map(result.groups);
            const page = [];
            let available = 0;
            for (const entry of matching) {
              const pages = counts.get(entry.key);
              if (!page.length && offset >= pages) { offset -= pages; continue; }
              page.push(entry);
              available += pages;
              if (available >= offset + count) break;
            }
            matching = page;
          }
          index = await this.#loadSearchIndex(binding, matching, epoch, undefined, true, false, signal);
          if (!index) return empty;
          reusedIndex &&= index.reusedIndex;
        }
        const { hits } = await this.#runSearchWork({ type: "search_hits", scope:index.scope, query: trimmed, matchMode,
          keys: browsing ? matching.map(entry => entry.key) : allowed,
          limit: count, ...(browsing && {offset}) }, signal);
        for (const hit of hits) {
          if (!permitted.has(hit.key)) continue;
          if (browsing) { windowHits.push(hit); continue; }
          if (!excerpts.has(hit.key)) excerpts.set(hit.key, []);
          excerpts.get(hit.key).push(hit);
        }
      }
      const current = await this.offline.listForCurrentSession();
      signal.throwIfAborted();
      if (current.binding?.key !== binding.key) { this.invalidateSearch(); return empty; }
      if (this.#searchEpoch !== epoch) throw new Error("search_changed");
      const currentKeys = new Set(current.entries.map(entry => entry.key));
      if (keys.some(key => !currentKeys.has(key))) {
        this.invalidateSearch();
        throw new Error("search_changed");
      }
      if (entries.some(entry => !currentKeys.has(entry.key))) this.invalidateSearch();
      else this.#rememberSearch(id, {groups});
      const hits = browsing ? windowHits : pageSamples([...excerpts.values()], limitForRequest, hit => hit.matchKind === "exact");
      // Only disclose the state of editions still in this authorized search.
      let indexState;
      const recovery = this.#recoveringBooks;
      if (recovery || this.#queuedBooks.size || this.#incompleteBooks.size) {
        for (const {key,accountId,binding:session} of candidates) {
          if (!currentKeys.has(key)) continue;
          const queued = this.#queuedBooks.get(key);
          if (queued?.binding === binding.key) {
            queued.observed = true;
            indexState = "indexing";
            break;
          }
          if (recovery && accountId === recovery.accountId && session === binding.key &&
              (!recovery.pending || recovery.pending.has(key))) {
            recovery.observed.add(key);
            indexState = "indexing";
            break;
          }
          if (this.#incompleteBooks.has(key)) indexState = "incomplete";
        }
      }
      return { query: trimmed, totalHits, hits, mode, reusedIndex, ...(indexState && {indexState}) };
    } finally {
      this.#releaseSearch();
    }
  }

  async removeLocalText(key) {
    if (typeof key !== "string" || !keyPattern.test(key)) return false;
    return this.clearSessionLocalText([key]);
  }

  async clearSessionLocalText(keys) {
    const keySet = new Set(keys);
    if (keySet.size === 0) return false;
    const signal = this.#session.signal;
    const removed = await this.#store.update(keys, state => {
      const before = state.books.length;
      state.books = state.books.filter(book => !(book.origin === this.origin && keySet.has(book.key)));
      let changed = state.books.length !== before;
      for (const task of state.cachedOcr ?? []) {
        if (task.origin !== this.origin || !task.keys.some(key => keySet.has(key))) continue;
        task.keys = task.keys.filter(key => !keySet.has(key));
        changed = true;
      }
      return changed;
    }, undefined, true);
    if (removed && !signal.aborted) this.onTextReady?.();
    return removed;
  }

  async listJobs() {
    const binding = (await this.offline.sessionKey())?.key;
    return binding ? [...this.#jobs.values()].filter(job => job.binding === binding).map(job => job.state).reverse() : [];
  }
}
