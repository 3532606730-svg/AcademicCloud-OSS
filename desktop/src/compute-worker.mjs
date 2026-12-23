/**
 * Managed local compute worker for AcademicCloud Desktop (L1 / ADR-078).
 * Runs inside Electron's sandboxed `utilityProcess` (or Node child_process in tests),
 * reusing `@academiccloud/compute`'s exact `extractNativePages` directly over verified
 * local original cache files with zero network traffic.
 */
import { existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { originalFileIdentity, sameOriginalFile } from "./original-cache.mjs";
import { pageWindowLimit } from "./search-page-samples.mjs";
import { ocrServicesContract, openWindowsOcr } from "./windows-ocr.mjs";
import { recognizeFrame, reviewSample, sampleSources, columnResult, sampleExcerpt, serviceResult } from "./adaptive-ocr.mjs";
import { readChineseColumn, readLocalPage, runningLocalCompute, hasCyrillicModel, paddle, cyrillic } from "./column-ocr.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const port = process.parentPort ?? null;

function send(message) {
  if (port) port.postMessage(message);
  else if (typeof process.send === "function") process.send(message);
}

let cachedRuntime;
async function loadRuntime() {
  if (cachedRuntime) return cachedRuntime;
  const candidates = [
    resolve(here, "..", "compute-runtime", "document-text.js"),
    resolve(here, "..", "..", "compute", "dist", "document-text.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const type = Object.getOwnPropertyDescriptor(process, "type");
      // This utility process exposes Node file APIs but PDF.js 6.2 classifies it
      // as a renderer. Load both parser modules with their Node data factories.
      if (type?.value === "utility") Object.defineProperty(process, "type", { ...type, value: undefined });
      let extractNativePages, LocalBookPdfDocument, horizontalCellStrip, readingOrder;
      try {
        ({ extractNativePages } = await import(pathToFileURL(candidate).href));
        const { createRequire } = await import("node:module");
        const worker = createRequire(candidate).resolve("pdfjs-dist/legacy/build/pdf.worker.mjs");
        await import(pathToFileURL(worker).href);
        ({ LocalBookPdfDocument, horizontalCellStrip, readingOrder } = await import(pathToFileURL(resolve(dirname(candidate), "member-book-pdf-worker.js")).href));
      } finally {
        if (type?.value === "utility") Object.defineProperty(process, "type", type);
      }
      cachedRuntime = { extractNativePages, LocalBookPdfDocument, horizontalCellStrip, readingOrder };
      return cachedRuntime;
    }
  }
  throw new Error("compute_runtime_unavailable");
}

function createLocalFileRangeSource(fileHandle, sizeBytes, onBytesRead, remainingBytes = Infinity) {
  return {
    length: sizeBytes,
    async read(start, end, signal) {
      if (signal?.aborted) throw new Error("aborted");
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > sizeBytes) {
        throw new Error("invalid_range");
      }
      const length = end - start;
      if (length > remainingBytes) throw Object.assign(new Error("page_read_limit"),{code:"limit_exceeded"});
      remainingBytes -= length;
      const buffer = Buffer.allocUnsafe(length);
      let offset = 0;
      while (offset < length) {
        if (signal?.aborted) throw new Error("aborted");
        const { bytesRead } = await fileHandle.read(buffer, offset, length - offset, start + offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      onBytesRead(offset);
      return new Uint8Array(buffer.buffer, buffer.byteOffset, offset);
    },
  };
}

const pendingRanges = new Map();
let rangeSequence = 0;
function parentRange(jobId, begin, end, signal) {
  signal.throwIfAborted();
  const id = ++rangeSequence;
  let abort;
  return new Promise((resolve, reject) => {
    abort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", abort, {once:true});
    pendingRanges.set(id, { jobId, finish(encoded) {
      if (typeof encoded !== "string" || encoded.length !== Math.ceil((end - begin) / 3) * 4) return reject(new Error("source_unavailable"));
      const bytes = Buffer.from(encoded, "base64");
      if (bytes.length !== end - begin) return reject(new Error("source_unavailable"));
      resolve(bytes);
    } });
    send({type:"read_range",jobId,id,begin,end});
  }).finally(() => {
    signal.removeEventListener("abort", abort);
    pendingRanges.delete(id);
  });
}

/** Ask the main process to have one page read by the chosen service. Address, key and connection stay outside this worker. */
const pendingServicePages = new Map();
function servicePage(jobId, page, frame, signal) {
  signal.throwIfAborted();
  const id = ++rangeSequence;
  const reply = Promise.withResolvers();
  const abort = () => reply.reject(signal.reason);
  signal.addEventListener("abort", abort, {once:true});
  pendingServicePages.set(id, { jobId, resolve:reply.resolve });
  send({type:"ocr_service",jobId,id,page,image:Buffer.from(frame.image).toString("base64"),width:frame.imageWidth,height:frame.imageHeight});
  return reply.promise.finally(() => {
    signal.removeEventListener("abort", abort);
    pendingServicePages.delete(id);
  });
}

const activeControllers = new Map();
const pendingCheckpoints = new Map();
let searchIndex;
let searchEpoch = 0;

function clearSearch() {
  searchEpoch += 1;
  searchIndex?.index.close();
  searchIndex = undefined;
}

async function handleSearch(message) {
  const { jobId, scope, query, keys, limit } = message;
  try {
    if (message.type === "search_load") {
      clearSearch();
      const epoch = searchEpoch;
      const { LocalSearchIndex } = await import("./local-search-index.mjs");
      if (epoch !== searchEpoch) throw new Error("search_changed");
      searchIndex = { scope, index: new LocalSearchIndex(message.books, message.scanOnly, message.nativeOnly) };
      if (message.rebuild) searchIndex.index.prepareFoldedSearch();
      const hints = message.hintKeys?.length ? searchIndex.index.searchHints(message.hintKeys) : undefined;
      send({ type: "done", jobId, hints });
      return;
    }
    if (searchIndex?.scope !== scope) throw new Error("search_changed");
    if (message.type === "search_native") send({ type:"done",jobId,window:searchIndex.index.nativeWindow(query,keys,message.nativeOnly) });
    else if (message.type === "search_matches") send({ type: "done", jobId, ...searchIndex.index.groups(query, message.matchMode) });
    else send({ type: "done", jobId, hits: searchIndex.index.hits(query, keys, limit, message.matchMode, message.offset) });
  } catch (error) {
    send({ type: "error", jobId, code: error?.message === "search_changed" ? "search_changed" : "search_unavailable" });
  }
}

async function checkpoint(jobId, page, payload, signal, type = "ocr_page") {
  signal.throwIfAborted();
  const reply = Promise.withResolvers();
  const abort = () => reply.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  pendingCheckpoints.set(jobId, { page, type, resolve: reply.resolve });
  try {
    send({ type, jobId, page, ...payload });
    return await reply.promise;
  } finally {
    pendingCheckpoints.delete(jobId);
    signal.removeEventListener("abort", abort);
  }
}

function compactFrame(result) {
  if (result.geometry && result.geometry.lineBoxes.length === result.analysis.regions.length) {
    const { imageWidth, imageHeight, rotation } = result.geometry;
    result.analysis.frame = { imageWidth, imageHeight, rotation };
    delete result.geometry;
  }
}

/**
 * Several pages wait for the service at the same time and are saved in page order. A page that could not be read is reported and left
 * open; the book stops when the next pages would fail for the same reason.
 */
async function recognizeWithService(runtime, document, count, fileHandle, message, signal) {
  const { jobId, pages, identity, service, region, strategy } = message;
  const { stopsOcrBook } = await ocrServicesContract();
  const unchanged = async () => {
    if (!sameOriginalFile(identity, originalFileIdentity(await fileHandle.stat()))) {
      throw Object.assign(new Error("source_unavailable"), { code: "source_unavailable" });
    }
  };
  let drawing = Promise.resolve();
  const read = async page => {
    const gaps = strategy.scope === "missing" ? message.gaps?.[page] : undefined;
    // One page is drawn at a time. Only the waiting overlaps.
    const drawn = drawing.then(() => document.capture(page, signal, region?.slice(0, 4), gaps)).catch(() => null);
    drawing = drawn;
    const frame = await drawn;
    signal.throwIfAborted();
    await unchanged();
    // A damaged page does not end the book.
    if (!frame) return { code: "page_image_unavailable" };
    const reply = await servicePage(jobId, page, frame, signal);
    if (reply.code) return { code: reply.code };
    const result = await serviceResult(reply.page, frame, service.engine, runtime.readingOrder);
    if (gaps) result.analysis.supplementalRegions = gaps;
    if (region) delete result.geometry;
    else compactFrame(result);
    return result;
  };
  const reading = new Map();
  let failedInARow = 0;
  for (const [index, page] of pages.entries()) {
    for (const ahead of pages.slice(index, index + service.lanes)) {
      if (reading.has(ahead)) continue;
      const work = read(ahead);
      work.catch(() => {});
      reading.set(ahead, work);
    }
    const result = await reading.get(page);
    reading.delete(page);
    signal.throwIfAborted();
    if (result.code) {
      if (message.readerPage) throw Object.assign(new Error(result.code), { code: result.code });
      failedInARow++;
      await checkpoint(jobId, page, { code: result.code }, signal, "ocr_page_failed");
      if (stopsOcrBook(result.code) || failedInARow >= 5) throw Object.assign(new Error(result.code), { code: result.code });
      continue;
    }
    failedInARow = 0;
    await unchanged();
    await checkpoint(jobId, page, { ...result, pageCount: count }, signal);
  }
}

async function recognizePages(runtime, source, fileHandle, message, signal) {
  const { jobId, pages, identity, language } = message;
  if (!Array.isArray(pages) || pages.length < 1 || pages.length > 500 || typeof language !== "string") {
    throw Object.assign(new Error("invalid_input"), { code: "invalid_input" });
  }
  const document = new runtime.LocalBookPdfDocument();
  let engine;
  const retryLocalAfter = new Map();
  const readPage = async (frame, signal, model = paddle) => {
    // One unavailable local runtime should not cause a process launch per page.
    if (Date.now() < retryLocalAfter.get(model)) return null;
    const result = await readLocalPage(frame, signal, model);
    if (!result) retryLocalAfter.set(model, Date.now() + 30_000);
    return result;
  };
  try {
    const single = message.readerPage === true;
    if (single && pages.length !== 1) throw Object.assign(new Error("invalid_input"), { code: "invalid_input" });
    // This worker receives a bounded list of physical pages, including later windows of long PDFs.
    const count = await document.openRange(source, signal, "page");
    if (new Set(pages).size !== pages.length || pages.some(page => !Number.isSafeInteger(page) || page < 1 || page > count)) {
      throw Object.assign(new Error("invalid_input"), { code: "invalid_input" });
    }
    if (message.service) {
      await recognizeWithService(runtime, document, count, fileHandle, message, signal);
      return;
    }
    const cells = single && message.strategy?.layout !== "horizontal" && message.region?.[4];
    const region = single && message.region ? message.region.slice(0, cells ? 5 : 4) : undefined;
    let profile = message.profile;
    let localAvailable, planning = message.planning;
    const discoverModels = async () => {
      if (!localAvailable) {
        const wsl = await runningLocalCompute(signal);
        localAvailable = !wsl ? [] : await hasCyrillicModel(wsl, signal) ? [paddle, cyrillic] : [paddle];
      }
      return localAvailable.filter(id => !(Date.now() < retryLocalAfter.get(id)));
    };
    const sampleExcerpts = message.sampleExcerpts ?? [];
    const reviewable = [...(message.reviewableSamples ?? [])];
    for (const page of pages) {
      signal.throwIfAborted();
      const gaps = !single && message.strategy?.scope === "missing" ? message.gaps?.[page] : undefined;
      const frame = await document.capture(page, signal, region, gaps);
      if (!sameOriginalFile(identity, originalFileIdentity(await fileHandle.stat()))) {
        throw Object.assign(new Error("source_unavailable"), { code: "source_unavailable" });
      }
      const column = cells && message.strategy?.engine !== "windows" && (language === "auto" || language.startsWith("zh-"))
        ? await readChineseColumn(frame.image, cells, signal) : null;
      signal.throwIfAborted();
      let result = column && columnResult(column, language);
      if (!result) {
        engine ??= await openWindowsOcr(language, signal, true);
        const sampling = message.samples?.includes(page);
        const decide = planning && (!sampling || message.samples.at(-1) === page)
          ? async request => {
            const response = await checkpoint(jobId,page,{request},signal,"ocr_decision");
            if (!response) planning = false;
            return response;
          } : undefined;
        if (decide && !cells) await discoverModels();
        const localModels = cells ? [] : (localAvailable ?? [paddle]).filter(id => !(Date.now() < retryLocalAfter.get(id)));
        const detector = localModels.length ? readPage : undefined;
        result = await recognizeFrame(engine,frame,{...message.strategy, language, cells, sampling, decide, localModels, discoverModels,
          profile:single || gaps ? undefined : profile, sampleExcerpts:sampling ? sampleExcerpts : undefined},
          signal,runtime.horizontalCellStrip,runtime.readingOrder,detector);
        if (!sampling && message.planning && !decide) result.analysis.ocrPlanning = "unavailable";
        if (sampling && !decide) sampleExcerpts.push(sampleExcerpt(page,result.text));
        if (sampling && !region && !gaps && (result.analysis.review || result.analysis.regions.some(row=>row.review))) {
          reviewable.push(sampleSources(page,result));
        }
        if (sampling && result.decision?.action === "plan_review") {
          const primary = result.modelPlan.primary;
          const revisions = [];
          for (const sample of reviewable) {
            if (sample.sources.includes(primary)) continue;
            signal.throwIfAborted();
            if (Date.now() < retryLocalAfter.get(primary)) {
              revisions.push({page:sample.page, failed:true});
              continue;
            }
            const raster = sample.page === page ? frame : await document.capture(sample.page,signal);
            const revised = await reviewSample(engine,raster,message.strategy,primary,signal,runtime.readingOrder,readPage);
            if (revised) compactFrame(revised);
            revisions.push({page:sample.page, ...(revised ?? {failed:true})});
          }
          result.reviewedSamples = revisions;
        }
        if (gaps) result.analysis.supplementalRegions = gaps;
        // Retain one copy of each line. The reader can reconstruct a full
        // page overlay from the analyzed regions, including book checkpoints.
        if (region) delete result.geometry;
        else compactFrame(result);
      }
      if (!sameOriginalFile(identity, originalFileIdentity(await fileHandle.stat()))) {
        throw Object.assign(new Error("source_unavailable"), { code: "source_unavailable" });
      }
      profile = await checkpoint(jobId, page, { ...result, pageCount: count }, signal);
    }
  } finally {
    try { await engine?.close(); } finally { await document.close(); }
  }
}

async function handleMessage(raw) {
  const message = raw && typeof raw === "object" && "data" in raw ? raw.data : raw;
  if (!message || typeof message !== "object") return;
  if (message.type === "range_result") {
    const pending = pendingRanges.get(message.id);
    if (pending?.jobId === message.jobId) pending.finish(message.bytes);
    return;
  }
  if (message.type === "ocr_service_result") {
    const pending = pendingServicePages.get(message.id);
    if (pending?.jobId === message.jobId) pending.resolve(message);
    return;
  }
  if (message.type === "search_clear") { clearSearch(); return; }
  if (message.type === "search_native" || message.type === "search_load" || message.type === "search_matches" || message.type === "search_hits") {
    await handleSearch(message);
    return;
  }
  if (message.type === "abort" && typeof message.jobId === "string") {
    activeControllers.get(message.jobId)?.abort();
    return;
  }
  if (message.type === "page_saved" || message.type === "ocr_decided") {
    const pending = pendingCheckpoints.get(message.jobId);
    const deciding = message.type === "ocr_decided";
    if (pending?.page === message.page && (pending.type === "ocr_decision") === deciding) {
      pending.resolve(deciding ? message.value : message.profile);
    }
    return;
  }
  const single = message.type === "extract_native_page";
  if (single && (!Number.isSafeInteger(message.physicalPage) || message.physicalPage < 1 || message.physicalPage > 1000000)) return;
  if (!single && message.type !== "extract_native_text" && message.type !== "recognize_pages") return;
  const { jobId, pdfPath, identity, sizeBytes } = message;
  const remote = single && message.remoteRanges === true;
  if (typeof jobId !== "string" || (!remote && (typeof pdfPath !== "string" || !identity)) || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    send({ type: "error", jobId, code: "invalid_input" });
    return;
  }

  const controller = new AbortController();
  activeControllers.set(jobId, controller);
  const started = performance.now();
  let fileHandle;
  try {
    const runtime = await loadRuntime();
    if (!remote) {
      fileHandle = await open(pdfPath, "r");
      const stat = await fileHandle.stat();
      if (!stat.isFile() || !sameOriginalFile(identity, originalFileIdentity(stat))) throw Object.assign(new Error("size_mismatch"), {code:"source_unavailable"});
    }
    let totalBytesRead = 0;
    let rangeReads = 0;
    let processedPages = 0;
    let nonEmptyPages = 0;
    let truncatedPages = 0;
    let textBytes = 0;
    const missingTextPages = [];
    const pages = [];

    const counted = bytes => { rangeReads++; totalBytesRead += bytes; };
    const source = remote ? { length: sizeBytes, async read(begin, end) {
      const bytes = await parentRange(jobId, begin, end, controller.signal);
      counted(bytes.length);
      return bytes;
    } } : createLocalFileRangeSource(fileHandle, sizeBytes, counted, single ? 16 * 1024 * 1024 : Infinity);
    if (message.type === "recognize_pages") {
      await recognizePages(runtime, source, fileHandle, message, controller.signal);
      await fileHandle.close();
      fileHandle = null;
      send({ type: "done", jobId, totalBytesRead });
      return;
    }

    const maxTextBytes = 12 * 1024 * 1024;
    const maxPageCharacters = single ? pageWindowLimit : 65_536;
    const batchPages = 16;
    const { pageCount } = await runtime.extractNativePages(source, {
      fromPage: single ? message.physicalPage : message.fromPage ?? 1,
      inspectGaps: !single && !remote,
      ...(single && {throughPage:message.physicalPage}),
      signal: controller.signal,
      limits: { maxPages: single ? 1 : 500, maxPageCharacters, batchPages },
      async onBatch(batch) {
        for (const entry of batch) {
          textBytes += Buffer.byteLength(entry.text);
          if (textBytes > maxTextBytes) throw Object.assign(new Error("text_limit"), { code: "limit_exceeded" });
          processedPages += 1;
          const trimmed = entry.text.trim();
          if (trimmed.length > 0) nonEmptyPages += 1;
          if (!trimmed || entry.gaps) missingTextPages.push(entry.page);
          if (entry.truncated) truncatedPages += 1;
          pages.push(entry);
        }
        send({
          type: "progress",
          jobId,
          processedPages,
          nonEmptyPages,
          missingCount: missingTextPages.length,
          totalBytesRead,
          rangeReads,
        });
        // A warm PDF.js range cache can resolve a whole window in microtasks.
        // Let queued cancellation messages reach the controller between batches.
        await new Promise(resolve => setImmediate(resolve));
        controller.signal.throwIfAborted();
        // Each UTF-16 code unit needs at most three UTF-8 bytes. Commit before
        // another full batch could overflow so the next window reads it once.
        if (maxTextBytes - textBytes < batchPages * maxPageCharacters * 3) return "stop";
      },
    });

    if (fileHandle && !sameOriginalFile(identity, originalFileIdentity(await fileHandle.stat()))) {
      throw Object.assign(new Error("source_changed"), { code: "source_unavailable" });
    }
    send({
      type: "done",
      jobId,
      pageCount,
      processedPages,
      nonEmptyPages,
      missingTextPages,
      truncatedPages,
      totalBytesRead,
      rangeReads,
      elapsedMs: Math.round(performance.now() - started),
      peakRssKiB: process.resourceUsage().maxRSS,
      pages,
    });
  } catch (error) {
    const code = controller.signal.aborted
      ? "aborted"
      : typeof error?.code === "string"
        ? error.code
        : "internal_error";
    send({ type: "error", jobId, code, message: String(error?.message ?? code).slice(0, 300) });
  } finally {
    activeControllers.delete(jobId);
    await fileHandle?.close().catch(() => {});
  }
}

if (port) {
  port.on("message", event => void handleMessage(event));
  port.start();
} else {
  process.on("message", msg => void handleMessage(msg));
}
send({ type: "ready" });
