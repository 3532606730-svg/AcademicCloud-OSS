import type { PDFPageProxy } from "pdfjs-dist";
import { getDocument, PDFDataRangeTransport } from "pdfjs-dist/legacy/build/pdf.mjs";
import { stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { localPdfAssetOptions } from './local-pdf-assets.js';

import { isUsableBibliographicEvidence } from "./evidence-usability.js";
import { PADDLE_OCR_ENGINE_ID } from "./paddle-ocr.js";
import { cataloguePageIndices, type CataloguePageCache } from "@academiccloud/compute-contracts";
import { OcrError, TesseractCliOcrAdapter, type OcrAdapter, type OcrRecognition } from "./ocr.js";
import {
  SUGGESTION_LIMITS,
  type BoundedPdfTextSource,
  type PdfEmbeddedMetadata,
  type PdfTextInspection,
  type PdfTextPage,
  type PdfRangeSource,
  type SuggestionLimits,
} from "./suggestion.js";

export type PdfTextInspectionErrorCode =
  | "too_large"
  | "timeout"
  | "aborted"
  | "invalid_pdf"
  | "encrypted_pdf"
  | "limit_exceeded"
  | "render_failure"
  | "ocr_engine_unavailable"
  | "ocr_engine_failure"
  | "ocr_language_unavailable"
  | "ocr_timeout"
  | "ocr_capacity"
  | "source_unavailable";

export type PdfTextInspectionDiagnosticStage =
  | "unspecified"
  | "initial_range"
  | "document_load"
  | "page_load"
  | "page_text"
  | "metadata"
  | "ocr_page_load"
  | "render"
  | "ocr";

/** Errors expose only a small, non-sensitive code. */
export class PdfTextInspectionError extends Error {
  constructor(
    readonly code: PdfTextInspectionErrorCode,
    readonly diagnosticStage: PdfTextInspectionDiagnosticStage = "unspecified",
    readonly rangeRequests?: number,
    readonly rangeBytes?: number,
  ) {
    super(code);
    this.name = "PdfTextInspectionError";
  }
}

async function atInspectionStage<T>(
  diagnosticStage: PdfTextInspectionDiagnosticStage,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error: unknown) {
    if (error instanceof PdfTextInspectionError && error.diagnosticStage === "unspecified") {
      throw new PdfTextInspectionError(error.code, diagnosticStage, error.rangeRequests, error.rangeBytes);
    }
    throw error;
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new PdfTextInspectionError("aborted");
}

function remainingBudget(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new PdfTextInspectionError("timeout");
  return remaining;
}

function operationBudget(deadline: number, maximum: number): number {
  return Math.max(1, Math.min(remainingBudget(deadline), maximum));
}

function asBoundedText(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  return value
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0080-\u009f]/g, "")
    .slice(0, limit);
}

function normaliseEmbedded(info: unknown, limits: Readonly<SuggestionLimits>): PdfEmbeddedMetadata {
  if (typeof info !== "object" || info === null) return {};
  const record = info as Record<string, unknown>;
  const values: PdfEmbeddedMetadata = {};
  let total = 0;
  for (const key of ["Title", "Author", "Subject", "Keywords"] as const) {
    const raw = record[key];
    if (typeof raw !== "string" || raw.trim().length === 0 || total >= limits.maxEmbeddedTotalCharacters) continue;
    const remaining = limits.maxEmbeddedTotalCharacters - total;
    const value = asBoundedText(raw, Math.min(limits.maxEmbeddedValueCharacters, remaining)).trim();
    if (!value) continue;
    total += value.length;
    if (key === "Title") values.title = value;
    else if (key === "Author") values.author = value;
    else if (key === "Subject") values.subject = value;
    else values.keywords = value;
  }
  return values;
}

export function selectedPageIndices(pageCount: number, limits: Readonly<SuggestionLimits> = SUGGESTION_LIMITS): number[] {
  const result = cataloguePageIndices(pageCount);
  if (result.length > limits.maxPages) throw new PdfTextInspectionError("limit_exceeded");
  return result;
}

export function isUsableNativeText(text: string): boolean {
  return isUsableBibliographicEvidence(text, "native_text");
}

/** Treat cache rows as hints only. A missing, unsupported or weak page falls
 * through to the normal PDF.js and OCR path without trusting extra fields. */
function reusablePages(value: unknown, pageCount: number, indices: number[], limits: Readonly<SuggestionLimits>) {
  const pages = new Map<number, CataloguePageCache["pages"][number]>();
  const cache = value as Partial<CataloguePageCache> | null;
  if (cache?.pageCount !== pageCount || !Array.isArray(cache.pages) || cache.pages.length > indices.length) return pages;
  let previous = 0;
  for (const row of cache.pages) {
    if (!row || !indices.includes(row.pageIndex) || row.pageIndex <= previous) {
      pages.clear();
      return pages;
    }
    previous = row.pageIndex;
    const { pageIndex, text } = row;
    if (typeof text !== "string" || text.length > limits.maxPageTextCharacters) continue;
    if (row.evidenceOrigin === "native_text" && pageIndex !== 1 && isUsableNativeText(text)) {
      // The first page needs actual byline positions, which the text index omits.
      pages.set(pageIndex, { pageIndex, text, evidenceOrigin: "native_text" });
    } else if (row.evidenceOrigin === "ocr" && row.ocrEngine === PADDLE_OCR_ENGINE_ID
      && Number.isInteger(row.ocrConfidence) && row.ocrConfidence >= limits.minimumOcrConfidence && row.ocrConfidence <= 100
      && text.length <= limits.maxOcrOutputCharactersPerPage && isUsableBibliographicEvidence(text, "ocr", row)) {
      pages.set(pageIndex, { pageIndex, text, evidenceOrigin: "ocr", ocrEngine: row.ocrEngine, ocrConfidence: row.ocrConfidence });
    }
  }
  return pages;
}

export class PdfRangeTransport extends PDFDataRangeTransport {
  private requests: number;
  private fetchedBytes: number;
  private reservedBytes = 0;
  private reservedRequests: number;
  private closed = false;
  private sourceFailed = false;
  private activeReads = 0;
  private readonly waitingReads: Array<() => void> = [];
  private readonly maximumRequests: number;
  private readonly sourceController = new AbortController();
  private readonly abortFromParent = (): void => this.sourceController.abort();

  constructor(
    private readonly source: PdfRangeSource,
    private readonly limits: Readonly<SuggestionLimits>,
    private readonly signal?: AbortSignal,
    initialData?: Uint8Array,
    private readonly inspection?: { failed: AbortController; parallel: boolean },
  ) {
    // The prefix is deliberately the only progressive data. Marking the
    // progressive stream done forces PDF.js to satisfy later page/xref reads
    // through requestDataRange instead of silently draining the whole object.
    super(source.length, initialData ?? null, true);
    const policy = pdfRangeAccessPolicy(source.length, limits);
    this.maximumRequests = policy.maximumRequests;
    this.requests = initialData === undefined ? 0 : 1;
    this.reservedRequests = this.requests;
    this.fetchedBytes = initialData?.byteLength ?? 0;
    if (initialData) this.reservedBytes = initialData.byteLength;
    if (signal?.aborted) this.sourceController.abort();
    else signal?.addEventListener("abort", this.abortFromParent, { once: true });
  }

  get metrics(): { requests: number; fetchedBytes: number } {
    return { requests: this.requests, fetchedBytes: this.fetchedBytes };
  }

  get hasSourceFailure(): boolean {
    return this.sourceFailed;
  }

  // Bound parallelism across all merged PDF.js spans for this document.
  private async readChunk(begin: number, end: number): Promise<Uint8Array | undefined> {
    const parallel = this.inspection?.parallel;
    if (parallel && this.activeReads >= 2) {
      await new Promise<void>(resume => this.waitingReads.push(resume));
    } else {
      this.activeReads++;
    }
    try {
      if (this.closed || this.sourceController.signal.aborted) return;
      this.requests++;
      const bytes = await this.source.read(begin, end, this.sourceController.signal);
      if (this.closed || this.sourceController.signal.aborted) return;
      if (bytes.byteLength !== end - begin) throw new Error("PDF range length mismatch");
      this.fetchedBytes += bytes.byteLength;
      return bytes;
    } catch (error) {
      if (!this.closed && !this.sourceController.signal.aborted && this.inspection) {
        this.sourceFailed = true;
        // Empty chunks do not reliably unblock PDF.js' loading promise.
        this.inspection.failed.abort();
        this.sourceController.abort();
      }
      throw error;
    } finally {
      const next = this.waitingReads.shift();
      if (next) next();
      else this.activeReads--;
    }
  }

  override requestDataRange(begin: number, end: number): void {
    if (this.closed || this.sourceController.signal.aborted) return;
    const boundedEnd = Math.min(end, this.length);
    const size = boundedEnd - begin;
    const chunks = Math.ceil(size / this.limits.rangeChunkBytes);
    // The aggregate byte budget is reserved synchronously so concurrent PDF.js
    // requests can never collectively exceed the hard ceiling.
    if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin < 0 || size <= 0
      || this.reservedRequests + chunks > this.maximumRequests
      || this.reservedBytes + size > this.source.length) {
      // PDF.js has no public range-error callback. Delivering an empty chunk
      // makes the worker fail closed; the inspection wrapper maps that failure
      // to a bounded invalid/partial result without exposing provider details.
      this.onDataRange(begin, new Uint8Array());
      return;
    }
    this.reservedRequests += chunks;
    this.reservedBytes += size;
    void (async () => {
      // PDF.js can combine several chunks into one range reader. Deliver its
      // complete span once, while keeping each provider read bounded.
      const response = new Uint8Array(size);
      let cursor = begin;
      const readSpan = async () => {
        while (cursor < boundedEnd) {
          if (this.closed || this.sourceController.signal.aborted) return;
          const offset = cursor;
          cursor = Math.min(cursor + this.limits.rangeChunkBytes, boundedEnd);
          const bytes = await this.readChunk(offset, cursor);
          if (!bytes) return;
          response.set(bytes, offset - begin);
        }
      };
      if (this.inspection?.parallel && chunks > 1) await Promise.all([readSpan(), readSpan()]);
      else await readSpan();
      if (this.closed || this.sourceController.signal.aborted) return;
      this.onDataRange(begin, response);
    })().catch(() => {
      if (this.closed || this.sourceController.signal.aborted) return;
      this.sourceFailed = true;
      this.onDataRange(begin, new Uint8Array());
    });
  }

  /**
   * PDF.js can remove a range reader before an outstanding source read settles.
   * Invalidate this adapter first so late callbacks never reach PDF.js' strict
   * range-reader lookup during document teardown.
   */
  override onDataRange(begin: number, chunk: Uint8Array): void {
    if (this.closed) return;
    try {
      super.onDataRange(begin, chunk);
    } catch (error: unknown) {
      // A source response can race PDF.js cancellation and arrive after its
      // range reader has been removed. This is a stale callback, not a PDF
      // parse failure; ignore only PDF.js' exact lifecycle assertion.
      if (error instanceof Error
        && error.message === "#onReceiveData - no `PDFDataTransportStreamRangeReader` instance found.") return;
      throw error;
    }
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.signal?.removeEventListener("abort", this.abortFromParent);
    this.sourceController.abort();
  }

  override abort(): void {
    this.dispose();
  }
}

const LOADING_TASK_DESTROY_TIMEOUT_MILLISECONDS = 1_000;

export async function destroyLoadingTask(task: ReturnType<typeof getDocument>): Promise<void> {
  if (task.destroyed) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      task.destroy().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, LOADING_TASK_DESTROY_TIMEOUT_MILLISECONDS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface PdfRangeAccessPolicy {
  maximumBytes: number;
  maximumRequests: number;
}

/**
 * Derive the aggregate range allowance from the admitted object itself. This
 * avoids a fixture-sized byte ceiling while retaining a separate PDF.js
 * allocation guard and the fixed per-request provider bound.
 */
export function pdfRangeAccessPolicy(
  sourceLength: number,
  limits: Readonly<SuggestionLimits> = SUGGESTION_LIMITS,
): PdfRangeAccessPolicy {
  if (!Number.isSafeInteger(sourceLength) || sourceLength < 5
    || sourceLength > limits.maxObjectSizeBytes
    || sourceLength > limits.maxPdfJsBufferBytes) {
    throw new PdfTextInspectionError("too_large");
  }
  return {
    maximumBytes: sourceLength,
    maximumRequests: Math.ceil(sourceLength / limits.rangeChunkBytes),
  };
}

export async function withTimeout<T>(operation: Promise<T>, timeoutMilliseconds: number | null, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortHandler: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    abortHandler = () => reject(new PdfTextInspectionError("aborted"));
    if (signal?.aborted) abortHandler();
    else signal?.addEventListener("abort", abortHandler, { once: true });
  });
  const timeoutPromise = new Promise<never>((_, reject) => {
    if (timeoutMilliseconds !== null) timer = setTimeout(() => reject(new PdfTextInspectionError("timeout")), timeoutMilliseconds);
  });
  try {
    return await Promise.race([operation, abortPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (abortHandler) signal?.removeEventListener("abort", abortHandler);
  }
}

type NativeLayout = Array<NonNullable<PdfTextPage["nativeLayout"]>[number]>;

async function readBoundedPageText(
  page: PDFPageProxy,
  maximumCharacters: number,
  deadline: number,
  operationTimeoutMilliseconds: number,
  signal?: AbortSignal,
  layout?: NativeLayout,
): Promise<string> {
  const stream = page.streamTextContent({ disableNormalization: false });
  const reader = stream.getReader();
  let result = "";
  let closed = false;
  try {
    while (result.length < maximumCharacters) {
      throwIfAborted(signal);
      const chunk = await withTimeout(
        reader.read(),
        operationBudget(deadline, operationTimeoutMilliseconds),
        signal,
      );
      if (chunk.done) {
        closed = true;
        break;
      }
      for (const item of chunk.value.items) {
        if (!("str" in item) || typeof item.str !== "string" || item.str.length === 0) continue;
        const separator = result.length === 0 ? "" : "\n";
        const remaining = maximumCharacters - result.length - separator.length;
        if (remaining <= 0) break;
        const text = asBoundedText(item.str, remaining);
        if (text.length > 0) {
          const start = result.length + separator.length;
          result += separator + text;
          if (layout && text.trim() && item.transform[1] === 0 && item.transform[2] === 0
            && item.transform[3] > 0 && item.height > 0) {
            layout.push({ start, end: result.length, y: item.transform[5], height: item.height, font: item.fontName });
          }
        }
      }
    }
    if (result.length >= maximumCharacters) {
      await reader.cancel();
      closed = true;
    }
    return result;
  } finally {
    try {
      if (!closed) {
        try {
          await reader.cancel();
        } catch {
          // Preserve the bounded parser/cancellation failure that led here.
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}

class OcrRequestGate {
  #active = 0;
  readonly #queue = new Set<() => void>();

  async acquire(maximum:number,deadline:number,signal?:AbortSignal) {
    throwIfAborted(signal);
    const release=this.tryAcquire(maximum);
    if (release) return release;
    return new Promise<()=>void>((resolve,reject)=>{
      const clear=()=>{
        this.#queue.delete(resume);
        signal?.removeEventListener("abort",cancel);
        clearTimeout(timer);
      };
      const cancel=()=>{clear();reject(new PdfTextInspectionError("aborted"));};
      const resume=()=>{
        const held=this.tryAcquire(maximum);
        if (!held) return;
        clear();
        resolve(held);
      };
      const timer=setTimeout(()=>{clear();reject(new PdfTextInspectionError("timeout"));},Math.max(0,deadline-Date.now()));
      this.#queue.add(resume);
      signal?.addEventListener("abort",cancel,{once:true});
    });
  }

  tryAcquire(maximum: number): (() => void) | null {
    if (this.#active >= maximum) return null;
    this.#active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#active -= 1;
      this.#queue.values().next().value?.();
    };
  }
}

const DEFAULT_OCR_REQUEST_GATE = new OcrRequestGate();

function mapOcrError(error: OcrError): PdfTextInspectionError {
  switch (error.code) {
    case "aborted": return new PdfTextInspectionError("aborted");
    case "timeout": return new PdfTextInspectionError("ocr_timeout");
    case "engine_unavailable":
    case "engine_version_mismatch": return new PdfTextInspectionError("ocr_engine_unavailable");
    case "language_data_unavailable": return new PdfTextInspectionError("ocr_language_unavailable");
    case "input_limit":
    case "output_limit": return new PdfTextInspectionError("limit_exceeded");
    case "engine_failure": return new PdfTextInspectionError("ocr_engine_failure");
  }
}

export async function recognizeWithDeadline(options: {
  ocr: OcrAdapter;
  imageBytes: Uint8Array;
  pageIndex: number;
  deadline: number;
  limits: Readonly<SuggestionLimits>;
  signal?: AbortSignal;
  readerMode?: boolean;
  includeGeometry?: boolean;
}) {
  throwIfAborted(options.signal);
  const startedAt = Date.now();
  const pageDeadline = Math.min(options.deadline, startedAt + options.limits.perPageOcrTimeoutMilliseconds);
  const timeoutBudget = pageDeadline - startedAt;
  if (timeoutBudget <= 0) throw new PdfTextInspectionError("ocr_timeout");
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutBudget);
  const onAbort = (): void => controller.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  let recognition: OcrRecognition;
  try {
    recognition = await options.ocr.recognizePage(
      { imageBytes: options.imageBytes, pageIndex: options.pageIndex, ...(options.readerMode ? { readerMode: true } : {}),
        ...(options.includeGeometry ? { includeGeometry: true } : {}) },
      controller.signal,
    );
  } catch (error: unknown) {
    // A caller's cancellation outranks the page budget: reporting `ocr_timeout` would let the partial-window branch keep
    // results from a run the caller already abandoned.
    if (options.signal?.aborted) throw new PdfTextInspectionError("aborted");
    if (timedOut) throw new PdfTextInspectionError("ocr_timeout");
    if (error instanceof OcrError) throw mapOcrError(error);
    throw new PdfTextInspectionError("ocr_engine_failure");
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", onAbort);
  }
  // Keep the OCR slot until the adapter settles, then discard evidence delivered past its deadline or after cancellation.
  throwIfAborted(options.signal);
  if (timedOut || Date.now() >= pageDeadline) throw new PdfTextInspectionError("ocr_timeout");
  return recognition;
}

export function renderedDimensions(
  page: { getViewport(options: { scale: number }): { width: number; height: number } },
  limits: Readonly<SuggestionLimits>,
): { viewport: ReturnType<typeof page.getViewport>; width: number; height: number; scale: number } {
  const baseViewport = page.getViewport({ scale: 1 });
  if (!Number.isFinite(baseViewport.width) || !Number.isFinite(baseViewport.height)
    || baseViewport.width <= 0 || baseViewport.height <= 0) {
    throw new PdfTextInspectionError("limit_exceeded");
  }
  const basePixels = baseViewport.width * baseViewport.height;
  const maximumPixels = Math.min(limits.maxRenderedPagePixels, Math.floor(limits.maxRenderedBitmapBytes / 4));
  let scale = Math.min(
    limits.renderScale,
    limits.maxRenderedPageWidthPixels / baseViewport.width,
    limits.maxRenderedPageHeightPixels / baseViewport.height,
    Math.sqrt(maximumPixels / basePixels),
  );
  // Below 0.1 PDF viewport units per source unit the raster is not meaningful
  // OCR evidence. Fail closed instead of accepting a technically bounded blur.
  if (!Number.isFinite(scale) || scale < 0.1) throw new PdfTextInspectionError("limit_exceeded");
  if (scale < limits.renderScale) scale *= 0.999_999;
  const viewport = page.getViewport({ scale });
  const width = Math.ceil(viewport.width);
  const height = Math.ceil(viewport.height);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new PdfTextInspectionError("limit_exceeded");
  }
  const pixels = width * height;
  const bitmapBytes = pixels * 4;
  if (!Number.isSafeInteger(pixels)
    || width > limits.maxRenderedPageWidthPixels
    || height > limits.maxRenderedPageHeightPixels
    || pixels > limits.maxRenderedPagePixels
    || bitmapBytes > limits.maxRenderedBitmapBytes) {
    throw new PdfTextInspectionError("limit_exceeded");
  }
  return { viewport, width, height, scale };
}

async function inspectPdf(options: {
  bytes?: Uint8Array;
  source?: PdfRangeSource;
  file?: { path: string; length: number };
  limits: Readonly<SuggestionLimits>;
  signal?: AbortSignal;
  ocr?: OcrAdapter;
  gate?: OcrRequestGate;
  localPull?: boolean;
}): Promise<PdfTextInspection> {
  const { bytes, source, file, limits, ocr } = options;
  const failed = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, failed.signal]) : failed.signal;
  throwIfAborted(signal);
  if ([bytes, source, file].filter((value) => value !== undefined).length !== 1) {
    throw new PdfTextInspectionError("invalid_pdf");
  }
  if (bytes && bytes.byteLength > limits.maxObjectBytes) throw new PdfTextInspectionError("too_large");
  if (source && (!Number.isSafeInteger(source.length) || source.length < 5 || source.length > limits.maxObjectSizeBytes)) {
    throw new PdfTextInspectionError("too_large");
  }
  if (source) pdfRangeAccessPolicy(source.length, limits);
  if (file) pdfRangeAccessPolicy(file.length, limits);
  if (bytes && (bytes.byteLength < 5 || new TextDecoder("ascii").decode(bytes.subarray(0, 5)) !== "%PDF-")) {
    throw new PdfTextInspectionError("invalid_pdf");
  }

  let loadingTask: ReturnType<typeof getDocument> | undefined;
  let rangeTransport: PdfRangeTransport | undefined;
  const startedAt = Date.now();
  // Three windows, not one. A parse stage is bounded by `timeoutMilliseconds`. The document load may also draw on the
  // larger aggregate budget — a range-backed PDF spends most of it resolving structure — but never on less than a parse
  // stage gets. Extraction then opens its own aggregate window, so the load cannot consume the time promised to the pages
  // that do complete.
  const loadBudget = ocr === undefined
    ? limits.timeoutMilliseconds
    : Math.max(limits.timeoutMilliseconds, limits.totalRequestTimeoutMilliseconds);
  // One ceiling still governs the call: the load window and the extraction window are separate budgets, but neither may push
  // the inspection past `maxInspectionMilliseconds`.
  const inspectDeadline = startedAt + limits.maxInspectionMilliseconds;
  const loadDeadline = Math.min(startedAt + loadBudget, inspectDeadline);
  let releaseOcrRequest: (() => void) | undefined;
  try {
    const initialData = source
      ? await atInspectionStage("initial_range", async () => {
        const expectedBytes = Math.min(source.length, limits.rangeChunkBytes);
        try {
          const data = await withTimeout(
            source.read(0, expectedBytes, signal),
            operationBudget(loadDeadline, loadBudget),
            signal,
          );
          if (data.byteLength !== expectedBytes) throw new PdfTextInspectionError("source_unavailable");
          return data;
        } catch (error: unknown) {
          if (error instanceof PdfTextInspectionError && error.code === "aborted") throw error;
          throw new PdfTextInspectionError("source_unavailable");
        }
      })
      : undefined;
    rangeTransport = source ? new PdfRangeTransport(source, limits, signal, initialData, {
      failed, parallel: options.localPull === true,
    }) : undefined;
    loadingTask = getDocument({
      ...await localPdfAssetOptions(),
      ...(bytes
        ? { data: new Uint8Array(bytes) }
        : source
          ? { range: rangeTransport!, length: source.length, rangeChunkSize: limits.rangeChunkBytes }
          : { url: pathToFileURL(file!.path).href, rangeChunkSize: limits.rangeChunkBytes }),
      disableAutoFetch: true,
      disableRange: bytes ? true : false,
      disableStream: true,
      enableXfa: false,
      isImageDecoderSupported: false,
      isOffscreenCanvasSupported: false,
      stopAtErrors: true,
      verbosity: 0,
    });
    const document = await atInspectionStage("document_load", () => withTimeout(
      loadingTask!.promise,
      operationBudget(loadDeadline, loadBudget),
      signal,
    ));
    // Range-backed PDF.js may need most of a large object merely to resolve its document structure, so the parser stages
    // after the load get their own `timeoutMilliseconds` window, still capped by the load budget.
    const parseDeadline = Math.min(loadDeadline, Date.now() + limits.timeoutMilliseconds);
    const pageCount = document.numPages;
    if (!Number.isSafeInteger(pageCount) || pageCount < 1 || pageCount > 100_000) {
      throw new PdfTextInspectionError("limit_exceeded");
    }
    const pageIndices = selectedPageIndices(pageCount, limits);
    const cachedPages = reusablePages(source?.cachedPages, pageCount, pageIndices, limits);
    // Retain only bounded derived text between phases. PDFPageProxy objects
    // own parser/font/image caches and must not accumulate across the exact
    // first-15/last-5 window.
    const firstPageLayout: NativeLayout = [];
    const inspectedPages: Array<{ pageIndex: number; nativeText: string }> = [];
    let decodedTextCharacters = 0;
    let complete = true;
    for (const pageIndex of pageIndices) {
      throwIfAborted(signal);
      let page: PDFPageProxy | undefined;
      try {
        const cached = cachedPages.get(pageIndex);
        if (cached?.evidenceOrigin === "native_text" && decodedTextCharacters + cached.text.length <= limits.maxTotalTextCharacters) {
          inspectedPages.push({ pageIndex, nativeText: cached.text });
          decodedTextCharacters += cached.text.length;
          continue;
        }
        page = await atInspectionStage("page_load", () => withTimeout(
          document.getPage(pageIndex),
          operationBudget(parseDeadline, limits.timeoutMilliseconds),
          signal,
        ));
        const remainingText = limits.maxTotalTextCharacters - decodedTextCharacters;
        if (remainingText <= 0) {
          complete = false;
          break;
        }
        const nativeText = await atInspectionStage("page_text", () => readBoundedPageText(
          page!,
          Math.min(limits.maxPageTextCharacters, remainingText),
          parseDeadline,
          limits.timeoutMilliseconds,
          signal,
          pageIndex === 1 && page!.rotate === 0 ? firstPageLayout : undefined,
        ));
        decodedTextCharacters += nativeText.length;
        inspectedPages.push({ pageIndex, nativeText });
      } catch (error: unknown) {
        if (error instanceof PdfTextInspectionError && ["aborted", "timeout", "limit_exceeded"].includes(error.code)) {
          if (error.code === "aborted" || error.code === "timeout") throw error;
          complete = false;
          break;
        }
        complete = false;
      } finally {
        try {
          page?.cleanup();
        } catch {
          // The document-level destroy remains the final cleanup boundary.
        }
      }
    }

    let embeddedMetadata: PdfEmbeddedMetadata = {};
    try {
      const metadata = await atInspectionStage("metadata", () => withTimeout(
        document.getMetadata(),
        operationBudget(parseDeadline, limits.timeoutMilliseconds),
        signal,
      ));
      embeddedMetadata = normaliseEmbedded(metadata.info, limits);
    } catch (error: unknown) {
      if (error instanceof PdfTextInspectionError && ["timeout", "aborted", "limit_exceeded"].includes(error.code)) {
        throw error;
      }
    }

    // The aggregate extraction window opens after rendering the first OCR page. Later pages share that window for rendering and
    // recognition. A window that closes before any page completes still fails closed.
    let ocrDeadline: number | undefined;
    const pages: PdfTextPage[] = [];
    let totalCharacters = decodedTextCharacters;
    let totalOcrCharacters = 0;
    function countOcrText(text: string) {
      totalOcrCharacters += text.length;
      totalCharacters += text.length;
      if (totalOcrCharacters > limits.maxTotalOcrOutputCharacters || totalCharacters > limits.maxTotalTextCharacters) {
        throw new PdfTextInspectionError("limit_exceeded");
      }
    }
    let nativePageCount = 0;
    let ocrPageCount = 0;
    let ocrStopped = false;

    for (const { pageIndex, nativeText } of inspectedPages) {
      throwIfAborted(signal);
      // The native pass already finished, including pages after a timed-out scan.
      if (isUsableNativeText(nativeText)) {
        nativePageCount += 1;
        pages.push({ pageIndex, text: nativeText, evidenceOrigin: "native_text", ocrEngine: null, ocrConfidence: null,
          ...(pageIndex === 1 && firstPageLayout.length ? { nativeLayout: firstPageLayout } : {}) });
        continue;
      }

      if (ocr === undefined) {
        pages.push({ pageIndex, text: nativeText, evidenceOrigin: "native_text", ocrEngine: null, ocrConfidence: null });
        continue;
      }
      // Shared OCR can cover a short but valid native title. Prefer the native
      // layer above before deciding whether a second recognition is needed.
      const cached = cachedPages.get(pageIndex);
      if (cached?.evidenceOrigin === "ocr") {
        countOcrText(cached.text);
        pages.push(cached);
        ocrPageCount++;
        continue;
      }
      if (ocrStopped || (ocrDeadline !== undefined && Date.now() >= ocrDeadline)) {
        if (pages.length === 0) throw new PdfTextInspectionError("ocr_timeout");
        complete = false;
        continue;
      }
      if (releaseOcrRequest === undefined) {
        const gate=options.gate ?? DEFAULT_OCR_REQUEST_GATE;
        const release = options.localPull
          ? await gate.acquire(limits.maxConcurrentOcrRequests,inspectDeadline,signal)
          : gate.tryAcquire(limits.maxConcurrentOcrRequests);
        if (!release) throw new PdfTextInspectionError("ocr_capacity");
        releaseOcrRequest = release;
      }
      if (limits.maxConcurrentPageOcrJobs !== 1) throw new PdfTextInspectionError("limit_exceeded");
      // The native text pass has ended. Loading and rendering an OCR page each get a parser timeout, within the overall
      // ceiling for the first page and the remaining extraction window for subsequent pages.
      const pageDeadline = ocrDeadline ?? inspectDeadline;
      let page: PDFPageProxy | undefined;
      try {
        page = await atInspectionStage("ocr_page_load", () => {
          const budget = operationBudget(pageDeadline, limits.timeoutMilliseconds);
          return withTimeout(document.getPage(pageIndex), budget, signal);
        });
        const dimensions = renderedDimensions(page, limits);
        // Native canvas is an OCR-only dependency. Native-text PDFs never
        // load its backing runtime into the clean worker process.
        const { createCanvas } = await import("@napi-rs/canvas");
        const canvas = createCanvas(dimensions.width, dimensions.height);
        const context = canvas.getContext("2d");
        let renderTask: ReturnType<typeof page.render> | undefined;
        try {
          await atInspectionStage("render", () => {
            const budget = operationBudget(pageDeadline, limits.timeoutMilliseconds);
            renderTask = page!.render({
              canvas: canvas as never,
              canvasContext: context as never,
              viewport: dimensions.viewport as never,
            });
            return withTimeout(renderTask.promise, budget, signal);
          });
        } catch (error: unknown) {
          renderTask?.cancel();
          if (error instanceof PdfTextInspectionError) throw error;
          throw new PdfTextInspectionError("render_failure");
        }
        try {
          // Buffer is already a Uint8Array. Passing it directly avoids the
          // former full encoded-image copy.
          const imageBytes: Uint8Array = canvas.toBuffer("image/png");
          if (imageBytes.byteLength > limits.maxEncodedPageImageBytes) throw new PdfTextInspectionError("limit_exceeded");
          ocrPageCount += 1;
          ocrDeadline ??= Math.min(Date.now() + limits.totalRequestTimeoutMilliseconds, inspectDeadline);
          const ocrWindow = ocrDeadline;
          const recognized = await atInspectionStage("ocr", () => recognizeWithDeadline({
            ocr,
            imageBytes,
            pageIndex,
            deadline: ocrWindow,
            limits,
            ...(signal === undefined ? {} : { signal }),
          }));
          const boundedRecognition = recognized.status === "recognized"
            ? asBoundedText(recognized.text, limits.maxOcrOutputCharactersPerPage)
            : "";
          // Paddle/Tesseract confidence describes glyph recognition only. A
          // separate script-neutral gate decides whether the result may enter
          // bibliography extraction or Qwen reasoning as usable evidence.
          const text = isUsableBibliographicEvidence(
            boundedRecognition,
            "ocr",
            { ocrConfidence: recognized.confidence },
          ) ? boundedRecognition : "";
          countOcrText(text);
          pages.push({
            pageIndex,
            text,
            evidenceOrigin: "ocr",
            ocrEngine: recognized.engine,
            ocrConfidence: recognized.confidence,
            ocrRenderScale: dimensions.scale,
          });
        } finally {
          // @napi-rs/canvas has no explicit dispose method. Resizing drops the
          // backing surface deterministically before the next page.
          canvas.width = 1;
          canvas.height = 1;
        }
      } catch (error: unknown) {
        // Preserve the existing partial-window contract. A recognition timeout
        // may also end optional OCR when we already have usable native evidence.
        // Never take text from the failed page or start another OCR attempt.
        throwIfAborted(signal);
        if (error instanceof PdfTextInspectionError && !rangeTransport?.hasSourceFailure
          && ((error.code === "ocr_timeout" && nativePageCount > 0)
            || (["timeout", "ocr_timeout"].includes(error.code) && ocrDeadline !== undefined
              && Date.now() >= ocrDeadline && pages.length > 0))) {
          complete = false;
          ocrStopped = true;
          continue;
        }
        throw error;
      } finally {
        try {
          page?.cleanup();
        } catch {
          // The document-level destroy remains the final cleanup boundary.
        }
      }
    }
    return {
      pageCount,
      pageIndices,
      pages,
      embeddedMetadata,
      complete: complete && pages.length === pageIndices.length,
      hasUsableTextLayer: pages.some((page) => page.evidenceOrigin === "native_text" && isUsableNativeText(page.text)),
      hasUsableEvidence: pages.some((page) => isUsableBibliographicEvidence(
        page.text,
        page.evidenceOrigin === "ocr" ? "ocr" : "native_text",
        { ocrConfidence: page.ocrConfidence },
      )),
      nativePageCount,
      ocrPageCount,
    };
  } catch (error: unknown) {
    if (error instanceof PdfTextInspectionError) {
      const metrics = rangeTransport?.metrics;
      const code = !options.signal?.aborted && rangeTransport?.hasSourceFailure
        ? "source_unavailable"
        : error.code;
      throw new PdfTextInspectionError(
        code,
        error.diagnosticStage,
        metrics?.requests,
        metrics?.fetchedBytes,
      );
    }
    const message = error instanceof Error ? error.message.toLowerCase() : "";
    if (message.includes("password") || message.includes("encrypted")) throw new PdfTextInspectionError("encrypted_pdf");
    throw new PdfTextInspectionError("invalid_pdf");
  } finally {
    releaseOcrRequest?.();
    rangeTransport?.dispose();
    if (loadingTask && !loadingTask.destroyed) {
      await destroyLoadingTask(loadingTask);
    }
  }
}

/** Text-layer-only compatibility path retained for focused parser tests. */
export function inspectPdfText(
  bytes: Uint8Array,
  limits: Readonly<SuggestionLimits> = SUGGESTION_LIMITS,
  signal?: AbortSignal,
): Promise<PdfTextInspection> {
  return inspectPdf({ bytes, limits, ...(signal === undefined ? {} : { signal }) });
}

/** Native-text-first bounded inspection with local OCR fallback. */
export function inspectPdfFrontMatter(
  bytes: Uint8Array,
  ocr: OcrAdapter,
  limits: Readonly<SuggestionLimits> = SUGGESTION_LIMITS,
  signal?: AbortSignal,
): Promise<PdfTextInspection> {
  return inspectPdf({ bytes, limits, ocr, ...(signal === undefined ? {} : { signal }) });
}

export function inspectPdfFrontMatterRange(
  source: PdfRangeSource,
  ocr: OcrAdapter,
  limits: Readonly<SuggestionLimits> = SUGGESTION_LIMITS,
  signal?: AbortSignal,
): Promise<PdfTextInspection> {
  return inspectPdf({ source, limits, ocr, ...(signal === undefined ? {} : { signal }) });
}

/**
 * Exceptional catalog-export fallback using PDF.js' own local-file transport.
 * The caller is responsible for streaming and identity-verifying the temporary
 * file before this method is entered.
 */
export async function inspectPdfFrontMatterFile(
  path: string,
  length: number,
  ocr: OcrAdapter,
  limits: Readonly<SuggestionLimits> = SUGGESTION_LIMITS,
  signal?: AbortSignal,
): Promise<PdfTextInspection> {
  const details = await stat(path);
  if (!details.isFile() || details.size !== length) throw new PdfTextInspectionError("source_unavailable");
  return inspectPdf({ file: { path, length }, limits, ocr, ...(signal === undefined ? {} : { signal }) });
}

export class PdfJsTextInspector implements BoundedPdfTextSource {
  inspect(bytes: Uint8Array, limits: Readonly<SuggestionLimits>, signal?: AbortSignal): Promise<PdfTextInspection> {
    return inspectPdfText(bytes, limits, signal);
  }
}

export class PdfJsFrontMatterInspector implements BoundedPdfTextSource {
  readonly #ocr: OcrAdapter;

  constructor(ocr: OcrAdapter = new TesseractCliOcrAdapter(), private readonly localPull=false) {
    this.#ocr = ocr;
  }

  inspect(bytes: Uint8Array, limits: Readonly<SuggestionLimits>, signal?: AbortSignal): Promise<PdfTextInspection> {
    return inspectPdfFrontMatter(bytes, this.#ocr, limits, signal);
  }

  inspectRange(source: PdfRangeSource, limits: Readonly<SuggestionLimits>, signal?: AbortSignal): Promise<PdfTextInspection> {
    return inspectPdf({source,ocr:this.#ocr,limits,localPull:this.localPull,...(signal && {signal})});
  }

  inspectFile(path: string, length: number, limits: Readonly<SuggestionLimits>, signal?: AbortSignal): Promise<PdfTextInspection> {
    return inspectPdfFrontMatterFile(path, length, this.#ocr, limits, signal);
  }

  close(): Promise<void> | void {
    return this.#ocr.close?.();
  }
}

export class PdfJsTextSource extends PdfJsTextInspector {}
export class PdfJsFrontMatterSource extends PdfJsFrontMatterInspector {}
