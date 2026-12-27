import { setTimeout as wait } from "node:timers/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { CATALOGUE_ENGINE_HEADER, type CatalogueEngineReport } from "@academiccloud/compute-contracts";
import type {
  DerivedComputeErrorCode,
  DerivedComputeResult,
  MetadataSuggestionComputeOutput,
} from "@academiccloud/compute-contracts";

import { extractSuggestions } from "./extractor.js";
import { PdfJsFrontMatterInspector, PdfTextInspectionError } from "./pdf-text.js";
import { OcrError, TesseractCliOcrAdapter } from "./ocr.js";
import { createConfiguredOcrAdapter } from "./ocr-engine-registry.js";
import { PaddleOcrSidecarAdapter } from "./paddle-ocr.js";
import {
  BibliographicIntelligenceError,
  deriveIntelligentBibliography,
  LlamaServerBibliographicReasoner,
  type BibliographicReasoner,
} from "./bibliographic-intelligence.js";
import { SUGGESTION_LIMITS, type BoundedPdfTextSource, type PdfRangeSource } from "./suggestion.js";
import { boundedNetworkSignal, cancelledBy } from "./network.js";

const JOB_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const MAX_HTTP_RANGE_BYTES = 2 * 1024 * 1024;
const MAX_CALLBACK_RESULT_BYTES = 256 * 1024;
const RESULT_CALLBACK_RETRY_DELAYS_MS = [100, 250] as const;
const SOURCE_RANGE_TIMEOUT_MILLISECONDS = 45_000;
const CORE_REQUEST_TIMEOUT_MILLISECONDS = 15_000;
const SOURCE_RENEWAL_MARGIN_MILLISECONDS = 60_000;

export interface ComputeWorkerNetworkTimeouts {
  coreRequestMilliseconds: number;
  sourceRangeMilliseconds: number;
}

const DEFAULT_NETWORK_TIMEOUTS: Readonly<ComputeWorkerNetworkTimeouts> = {
  coreRequestMilliseconds: CORE_REQUEST_TIMEOUT_MILLISECONDS,
  sourceRangeMilliseconds: SOURCE_RANGE_TIMEOUT_MILLISECONDS,
};

export interface ComputeWorkerInput {
  coreBaseUrl: string;
  jobId: string;
  attemptId: string;
  bootstrapSecret: string;
}

export interface WorkerClaim {
  job: { id: string; attemptId: string; kind: "metadata_suggestion" };
  capability: { token: string; expiresAt: string };
  source: { readonly cachedPages?: unknown; method: "GET"; url: string; sizeBytes: number; mediaType: "application/pdf"; expiresAt: string };
  callbackUrl: string;
}

export type WorkerSourceAuthorization = WorkerClaim["source"];

export interface WorkerMemoryEvidence {
  cleanStartRssBytes: number;
  peakRssBytes: number;
  postJobRssBytes: number;
}

export interface ComputeWorkerOutcome {
  result: DerivedComputeResult;
  memory: WorkerMemoryEvidence;
  sourceAccess?: {
    sourceBytes: number;
    rangeBudgetBytes: number;
    rangeRequests: number;
    rangeBytes: number;
  };
  failureDiagnostic?: {
    code: PdfTextInspectionError["code"] | BibliographicIntelligenceError["code"] | "unclassified_error";
    stage: PdfTextInspectionError["diagnosticStage"] | ComputeWorkerStage;
    detail?: BibliographicIntelligenceError["diagnostic"];
    rangeRequests?: number;
    rangeBytes?: number;
  };
}

export interface ComputeWorkerRuntime {
  inspector: BoundedPdfTextSource;
  reasoner?: BibliographicReasoner;
  close(): Promise<void>;
}

// An inspector is shared across concurrent documents. Only a real adapter
// call counts as OCR activity, never a page read from a previous OCR cache.
const paddleActivity = new AsyncLocalStorage<{ called: boolean }>();
const paddleInspectors = new WeakSet<BoundedPdfTextSource>();
export function createDefaultComputeWorkerRuntime(): ComputeWorkerRuntime {
  const emergencyLegacyOcr = process.env.ACADEMICCLOUD_OCR_EMERGENCY_LEGACY === "1";
  const ocrAdapter = createConfiguredOcrAdapter(process.env, () =>
    process.env.NODE_ENV === "production" && !emergencyLegacyOcr
      ? new PaddleOcrSidecarAdapter()
      : new TesseractCliOcrAdapter(),
  );
  const paddle = ocrAdapter instanceof PaddleOcrSidecarAdapter;
  const inspector = new PdfJsFrontMatterInspector(paddle ? {
    recognizePage(input, signal) {
      const activity = paddleActivity.getStore();
      if (activity) activity.called = true;
      return ocrAdapter.recognizePage(input, signal);
    },
    close: () => ocrAdapter.close(),
  } : ocrAdapter, true);
  if (paddle) paddleInspectors.add(inspector);
  const reasoner = process.env.NODE_ENV === "production" ? new LlamaServerBibliographicReasoner() : undefined;
  return {
    inspector,
    ...(reasoner === undefined ? {} : { reasoner }),
    async close(): Promise<void> {
      const cleanup = await Promise.allSettled([
        Promise.resolve().then(() => inspector.close?.()),
        Promise.resolve().then(() => reasoner?.close?.()),
      ]);
      const failure = cleanup.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    },
  };
}

export type ComputeWorkerStage =
  | "pdf_inspection"
  | "deterministic_extraction"
  | "bibliographic_reasoning"
  | "callback_fitting";

function safeUrl(value: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} is invalid`);
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["127.0.0.1", "localhost"].includes(parsed.hostname))) {
    throw new Error(`${label} must use HTTPS outside loopback development`);
  }
  return parsed;
}

function bearer(secret: string): Record<string, string> {
  if (secret.length < 32 || secret.length > 512 || /[\u0000\r\n]/u.test(secret)) {
    throw new Error("compute bootstrap secret is invalid");
  }
  return { authorization: `Bearer ${secret}`, "content-type": "application/json" };
}

export function parseWorkerClaim(value: unknown, input: Pick<ComputeWorkerInput, "jobId" | "attemptId">): WorkerClaim {
  if (typeof value !== "object" || value === null) throw new Error("compute claim is invalid");
  const claim = value as Partial<WorkerClaim>;
  if (claim.job?.id !== input.jobId || claim.job.attemptId !== input.attemptId || claim.job.kind !== "metadata_suggestion") {
    throw new Error("compute claim identity mismatch");
  }
  const source = parseWorkerSourceAuthorization(claim.source);
  safeUrl(claim.callbackUrl!, "compute callback URL");
  if (typeof claim.capability?.token !== "string" || claim.capability.token.length < 32 || claim.capability.token.length > 512) {
    throw new Error("compute result capability is invalid");
  }
  return { ...(claim as WorkerClaim), source };
}

export function parseWorkerSourceAuthorization(value: unknown, expectedSizeBytes?: number): WorkerSourceAuthorization {
  if (typeof value !== "object" || value === null) throw new Error("compute source descriptor is invalid");
  const source = value as Partial<WorkerSourceAuthorization>;
  if (source.method !== "GET" || source.mediaType !== "application/pdf"
    || !Number.isSafeInteger(source.sizeBytes) || source.sizeBytes! < 5
    || source.sizeBytes! > SUGGESTION_LIMITS.maxObjectSizeBytes
    || (expectedSizeBytes !== undefined && source.sizeBytes !== expectedSizeBytes)
    || typeof source.url !== "string" || typeof source.expiresAt !== "string") {
    throw new Error("compute source descriptor is invalid");
  }
  safeUrl(source.url, "compute source URL");
  const expiresAt = Date.parse(source.expiresAt);
  const now = Date.now();
  if (!Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > now + 30 * 60_000) {
    throw new Error("compute source descriptor expiry is invalid");
  }
  return source as WorkerSourceAuthorization;
}

export class HttpPdfRangeSource implements PdfRangeSource {
  readonly length: number;
  #url: string;
  readonly #fetch: typeof fetch;
  readonly #renew: ((signal?: AbortSignal) => Promise<WorkerSourceAuthorization>) | undefined;
  readonly #requestTimeoutMilliseconds: number;
  #expiresAt: number;
  #renewing: Promise<void> | undefined;
  readonly cachedPages?: unknown;
  #reading = 0;
  #readingSince = 0;
  #downloadMs = 0;
  get downloadMs() { return this.#downloadMs; }
  #rangeRequests = 0;
  #rangeBytes = 0;

  constructor(
    url: string,
    length: number,
    fetchImplementation: typeof fetch = fetch,
    options: {
      cachedPages?: unknown;
      expiresAt?: string;
      renew?: (signal?: AbortSignal) => Promise<WorkerSourceAuthorization>;
      requestTimeoutMilliseconds?: number;
    } = {},
  ) {
    safeUrl(url, "compute source URL");
    if (!Number.isSafeInteger(length) || length < 5 || length > SUGGESTION_LIMITS.maxObjectSizeBytes) {
      throw new RangeError("compute source length is invalid");
    }
    this.cachedPages = options.cachedPages;
    this.#url = url;
    this.length = length;
    this.#fetch = fetchImplementation;
    this.#renew = options.renew;
    this.#requestTimeoutMilliseconds = options.requestTimeoutMilliseconds ?? SOURCE_RANGE_TIMEOUT_MILLISECONDS;
    boundedNetworkSignal(undefined, this.#requestTimeoutMilliseconds);
    this.#expiresAt = options.expiresAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(options.expiresAt);
    if (!Number.isFinite(this.#expiresAt) && options.expiresAt !== undefined) throw new Error("compute source expiry is invalid");
  }

  get metrics(): { rangeRequests: number; rangeBytes: number } {
    return { rangeRequests: this.#rangeRequests, rangeBytes: this.#rangeBytes };
  }

  async read(begin: number, end: number, signal?: AbortSignal): Promise<Uint8Array> {
    // PDF.js can request overlapping ranges. Measure their wall-clock union.
    if (++this.#reading === 1) this.#readingSince = performance.now();
    try { return await this.#readRange(begin,end,signal); }
    finally { if (--this.#reading === 0) this.#downloadMs += performance.now() - this.#readingSince; }
  }

  async #readRange(begin:number,end:number,signal?:AbortSignal):Promise<Uint8Array> {
    if (!Number.isSafeInteger(begin) || begin < 0 || !Number.isSafeInteger(end) || end <= begin
      || end > this.length || end - begin > MAX_HTTP_RANGE_BYTES) {
      throw new RangeError("compute source range is invalid");
    }
    await this.#ensureAuthorization(signal, false);
    const requestSignal = boundedNetworkSignal(signal, this.#requestTimeoutMilliseconds);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      this.#rangeRequests += 1;
      requestSignal.throwIfAborted();
      let response: Response;
      let buffer: ArrayBuffer | undefined;
      const requestedUrl = this.#url;
      try {
        response = await this.#fetch(requestedUrl, {
          method: "GET",
          headers: { range: `bytes=${begin}-${end - 1}` },
          signal: requestSignal,
        });
        if (response.status === 206) buffer = await response.arrayBuffer();
        // cancel() closes the stream immediately. Transport cleanup can settle
        // later and must not hold up renewal, retry backoff or error delivery.
        else void response.body?.cancel().catch(() => undefined);
      } catch (error: unknown) {
        if (signal?.aborted) throw cancelledBy(signal);
        if (requestSignal.aborted) throw requestSignal.reason ?? error;
        if (attempt === 0) continue;
        throw error;
      }
      if ([401, 403].includes(response.status) && attempt === 0 && this.#renew) {
        if (requestedUrl === this.#url) await this.#ensureAuthorization(requestSignal, true);
        continue;
      }
      if (attempt === 0 && [408, 429, 500, 502, 503, 504].includes(response.status)) {
        // A single bounded retry shares the original range deadline. Do not
        // ignore long Retry-After instructions or retry an unsolicited 429.
        const after = response.headers.get("retry-after");
        const delay = after === null ? (response.status === 429 ? Infinity : 250)
          : /^\d+$/u.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
        if (Number.isFinite(delay) && delay <= 2000) {
          await wait(Math.max(100, delay), undefined, { signal: requestSignal });
          continue;
        }
      }
      if (!buffer) throw new Error("compute source range unavailable");
      const bytes = new Uint8Array(buffer);
      if (bytes.byteLength !== end - begin) throw new Error("compute source range length mismatch");
      this.#rangeBytes += bytes.byteLength;
      return bytes;
    }
    throw new Error("compute source range unavailable");
  }

  async #ensureAuthorization(signal: AbortSignal | undefined, force: boolean): Promise<void> {
    if (!this.#renew || (!force && Date.now() + SOURCE_RENEWAL_MARGIN_MILLISECONDS < this.#expiresAt)) return;
    if (!this.#renewing) {
      this.#renewing = this.#renew(signal).then((authorization) => {
        const parsed = parseWorkerSourceAuthorization(authorization, this.length);
        const expiresAt = Date.parse(parsed.expiresAt);
        this.#url = parsed.url;
        this.#expiresAt = expiresAt;
      }).finally(() => { this.#renewing = undefined; });
    }
    await this.#renewing;
  }
}

function classifyWorkerError(error: unknown): DerivedComputeErrorCode {
  if (error instanceof PdfTextInspectionError) {
    switch (error.code) {
      case "timeout":
      case "ocr_timeout": return "compute_timeout";
      case "too_large":
      case "limit_exceeded":
      case "ocr_capacity": return "compute_limit_exceeded";
      case "invalid_pdf":
      case "encrypted_pdf": return "compute_invalid_pdf";
      case "ocr_engine_unavailable":
      case "ocr_language_unavailable": return "compute_ocr_unavailable";
      case "aborted": return "compute_timeout";
      case "render_failure":
      case "ocr_engine_failure": return "compute_internal_error";
    }
  }
  if (error instanceof OcrError) {
    if (error.code === "timeout" || error.code === "aborted") return "compute_timeout";
    if (["engine_unavailable", "engine_version_mismatch", "language_data_unavailable"].includes(error.code)) {
      return "compute_ocr_unavailable";
    }
    if (error.code === "input_limit" || error.code === "output_limit") return "compute_limit_exceeded";
  }
  if (error instanceof BibliographicIntelligenceError) {
    if (error.code === "invalid_result") return "compute_invalid_result";
    if (error.code === "reasoner_timeout") return "compute_timeout";
    // No inference was dispatched. ADR-047 permits a fresh explicit batch
    // after infrastructure recovery, never a retry of a model output error.
    if (error.diagnostic === "server_start_failed") return "compute_dispatch_failed";
    return "compute_internal_error";
  }
  if (error instanceof Error && /source|range|fetch/iu.test(error.message)) return "compute_source_unavailable";
  return "compute_internal_error";
}

export async function computeMetadataSuggestions(
  source: PdfRangeSource,
  inspector: BoundedPdfTextSource = new PdfJsFrontMatterInspector(),
  signal?: AbortSignal,
  reasoner?: BibliographicReasoner,
  legacyOcrFallback = false,
  onStage?: (stage: ComputeWorkerStage) => void,
  closeResources = true,
): Promise<MetadataSuggestionComputeOutput> {
  if (!inspector.inspectRange) throw new Error("compute inspector requires bounded range support");
  // Only a claimed job in a retained runtime can overlap cold startup with
  // inspection. The shared server detaches cancelled waiters independently.
  signal?.throwIfAborted();
  const preparing = new AbortController();
  const startup = !closeResources && reasoner instanceof LlamaServerBibliographicReasoner
    ? reasoner.prepare(signal ? AbortSignal.any([signal, preparing.signal]) : preparing.signal)
    : undefined;
  // Observe an early failure immediately, then surface it at the reasoning
  // boundary. A failed inspection still owns its original diagnostic.
  void startup?.catch(() => {});
  let inspection;
  try {
    onStage?.("pdf_inspection");
    inspection = await inspector.inspectRange(source, SUGGESTION_LIMITS, signal);
  } catch (error) {
    preparing.abort();
    await startup?.catch(() => {});
    throw error;
  } finally {
    try {
      if (closeResources) await inspector.close?.();
    } catch {
      // The single-job provider process exits after the callback. A cleanup
      // failure must not erase valid evidence or mask the primary boundary;
      // the OS remains the final child-process cleanup boundary.
    }
  }
  onStage?.("deterministic_extraction");
  const extraction = extractSuggestions({
    pages: inspection.pages,
    embeddedMetadata: inspection.embeddedMetadata,
    filename: "",
    hasUsableTextLayer: inspection.hasUsableTextLayer,
  });
  let bibliography;
  try {
    onStage?.("bibliographic_reasoning");
    // Extraction and OCR are evidence stages, not successful AI cataloguing.
    // A successful callback must retain one schema-validated Qwen result.
    if (reasoner === undefined) throw new BibliographicIntelligenceError("reasoner_unavailable");
    await startup;
    bibliography = await deriveIntelligentBibliography(inspection, reasoner, signal, legacyOcrFallback);
  } finally {
    try {
      if (closeResources) await reasoner?.close?.();
    } catch {
      // See the inspector cleanup boundary above.
    }
  }
  onStage?.("callback_fitting");
  return fitCallbackOutput({
    status: extraction.status,
    window: {
      firstPages: 15,
      lastPages: 5,
      pageCount: inspection.pageCount,
      pageIndices: [...inspection.pageIndices],
      complete: inspection.complete,
    },
    candidates: extraction.candidates.map((candidate, position) => ({ ...candidate, position })),
    ...(bibliography === undefined ? {} : { bibliography }),
  });
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  fetchImplementation: typeof fetch,
  signal: AbortSignal | undefined,
  timeoutMilliseconds: number,
): Promise<Response> {
  try {
    return await fetchImplementation(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: boundedNetworkSignal(signal, timeoutMilliseconds),
    });
  } catch (error: unknown) {
    if (signal?.aborted) throw cancelledBy(signal);
    throw error;
  }
}

export function fitCallbackOutput(output: MetadataSuggestionComputeOutput): MetadataSuggestionComputeOutput {
  // Never shrink a callback by deleting the proof that Qwen completed.
  if (output.bibliography === undefined) {
    throw new BibliographicIntelligenceError("invalid_result", "result_schema_invalid");
  }
  let candidates = output.candidates;
  const callbackBytes = (value: MetadataSuggestionComputeOutput): number => Buffer.byteLength(JSON.stringify({
    jobId: "x".repeat(128),
    attemptId: "x".repeat(128),
    kind: "metadata_suggestion",
    state: "succeeded",
    output: value,
  }), "utf8");
  while (candidates.length > 0 && callbackBytes({ ...output, candidates }) > MAX_CALLBACK_RESULT_BYTES) {
    candidates = candidates.slice(0, -1);
  }
  const fitted = candidates.length === output.candidates.length ? output : { ...output, candidates };
  if (callbackBytes(fitted) > MAX_CALLBACK_RESULT_BYTES) {
    throw new BibliographicIntelligenceError("invalid_result", "response_too_large");
  }
  return fitted;
}

async function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new DOMException("The compute callback was cancelled.", "AbortError");
  await new Promise<void>((resolve, reject) => {
    const finish = (callback: () => void): void => {
      signal?.removeEventListener("abort", onAbort);
      callback();
    };
    const timer = setTimeout(() => finish(resolve), milliseconds);
    const onAbort = (): void => {
      clearTimeout(timer);
      finish(() => reject(new DOMException("The compute callback was cancelled.", "AbortError")));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function postResultWithRetry(
  claim: WorkerClaim,
  result: DerivedComputeResult,
  fetchImplementation: typeof fetch,
  signal?: AbortSignal,
  timeoutMilliseconds = CORE_REQUEST_TIMEOUT_MILLISECONDS,
  beforeRequest?: () => void | Promise<void>,
  stages?: string,
  engines?: CatalogueEngineReport,
): Promise<void> {
  const headers = { ...(stages && {"x-ac-catalogue-ms":stages}), ...(engines && { [CATALOGUE_ENGINE_HEADER]: engines }),
    authorization: `Bearer ${claim.capability.token}`, "content-type": "application/json" };
  let lastError: unknown;
  for (let attempt = 0; attempt <= RESULT_CALLBACK_RETRY_DELAYS_MS.length; attempt += 1) {
    await beforeRequest?.();
    let response: Response | undefined;
    try {
      response = await postJson(claim.callbackUrl, headers, result, fetchImplementation, signal, timeoutMilliseconds);
    } catch (error: unknown) {
      lastError = error;
      if (signal?.aborted) throw cancelledBy(signal);
    }
    if (response?.ok) return;
    if (response) {
      lastError = new Error(`compute callback failed with status ${response.status}`);
      // Authentication, identity, and validation failures are stable for this
      // exact payload. Only server/transient responses receive bounded retry.
      if (response.status < 500 && response.status !== 429) throw lastError;
    }
    const retryDelay = RESULT_CALLBACK_RETRY_DELAYS_MS[attempt];
    if (retryDelay !== undefined) await delay(retryDelay, signal);
  }
  throw lastError;
}

export async function runComputeWorker(
  input: ComputeWorkerInput,
  options: {
    fetchImplementation?: typeof fetch;
    inspector?: BoundedPdfTextSource;
    reasoner?: BibliographicReasoner;
    claim?: WorkerClaim;
    signal?: AbortSignal;
    sourceAuthorizationRenewal?: (signal?: AbortSignal) => Promise<WorkerSourceAuthorization>;
    networkTimeouts?: Partial<ComputeWorkerNetworkTimeouts>;
    retainRuntime?: boolean;
    /** Last fail-closed lease check before any terminal callback leaves the worker. */
    beforeResultCallback?: () => void | Promise<void>;
  } = {},
): Promise<ComputeWorkerOutcome> {
  if (!JOB_ID.test(input.jobId) || !JOB_ID.test(input.attemptId)) throw new Error("compute job identity is invalid");
  const core = safeUrl(input.coreBaseUrl, "compute Core URL");
  if (core.pathname !== "/" || core.search || core.hash) throw new Error("compute Core URL must be an exact origin");
  const fetchImplementation = options.fetchImplementation ?? fetch;
  const networkTimeouts = { ...DEFAULT_NETWORK_TIMEOUTS, ...options.networkTimeouts };
  boundedNetworkSignal(undefined, networkTimeouts.coreRequestMilliseconds);
  boundedNetworkSignal(undefined, networkTimeouts.sourceRangeMilliseconds);
  const cleanStartRssBytes = process.memoryUsage.rss();
  let peakRssBytes = cleanStartRssBytes;
  const sample = (): void => { peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss()); };
  const sampler = setInterval(sample, 10);
  sampler.unref();
  try {
    let claim: WorkerClaim;
    if (options.claim) {
      claim = parseWorkerClaim(options.claim, input);
    } else {
      const claimResponse = await postJson(
        new URL(`/api/internal/compute/jobs/${encodeURIComponent(input.jobId)}/claim`, core).href,
        bearer(input.bootstrapSecret),
        { attemptId: input.attemptId },
        fetchImplementation,
        options.signal,
        networkTimeouts.coreRequestMilliseconds,
      );
      if (!claimResponse.ok) throw new Error(`compute claim failed with status ${claimResponse.status}`);
      claim = parseWorkerClaim(await claimResponse.json(), input);
    }
    let result: DerivedComputeResult;
    let failureDiagnostic: ComputeWorkerOutcome["failureDiagnostic"];
    let sourceAccess: ComputeWorkerOutcome["sourceAccess"];
    let source: HttpPdfRangeSource | undefined;
    let workerStage: ComputeWorkerStage = "pdf_inspection";
    let engines: CatalogueEngineReport | undefined;
    const inspectionStart = performance.now();
    let inferenceStart = inspectionStart, inferenceEnd = inspectionStart;
    try {
      source = new HttpPdfRangeSource(claim.source.url, claim.source.sizeBytes, fetchImplementation, {
        ...(options.claim && process.env.ACADEMICCLOUD_OCR_EMERGENCY_LEGACY !== "1" && {cachedPages:claim.source.cachedPages}),
        expiresAt: claim.source.expiresAt,
        ...(options.sourceAuthorizationRenewal === undefined ? {} : { renew: options.sourceAuthorizationRenewal }),
        requestTimeoutMilliseconds: networkTimeouts.sourceRangeMilliseconds,
      });
      const emergencyLegacyOcr = process.env.ACADEMICCLOUD_OCR_EMERGENCY_LEGACY === "1";
      const inspector = options.inspector ?? new PdfJsFrontMatterInspector(
        process.env.NODE_ENV === "production" && !emergencyLegacyOcr
          ? new PaddleOcrSidecarAdapter()
          : new TesseractCliOcrAdapter(),
      );
      const reasoner = options.reasoner ?? (process.env.NODE_ENV === "production" ? new LlamaServerBibliographicReasoner() : undefined);
      const activity = { called: false };
      const output = await paddleActivity.run(activity, computeMetadataSuggestions,
        source,
        inspector,
        options.signal,
        reasoner,
        emergencyLegacyOcr,
        (stage) => {
          workerStage = stage;
          if (stage === "bibliographic_reasoning") inferenceStart = performance.now();
          if (stage === "callback_fitting") inferenceEnd = performance.now();
        },
        !options.retainRuntime,
      );
      if (options.claim && reasoner instanceof LlamaServerBibliographicReasoner && process.env.NODE_ENV === "production") {
        engines = !paddleInspectors.has(inspector) ? "nuextract3+other"
          : activity.called ? "nuextract3+paddleocr" : "nuextract3+paddleocr-idle";
      }
      result = { jobId: input.jobId, attemptId: input.attemptId, kind: "metadata_suggestion", state: "succeeded", output };
    } catch (error: unknown) {
      if (error instanceof PdfTextInspectionError) {
        failureDiagnostic = {
          code: error.code,
          stage: error.diagnosticStage,
          ...(error.rangeRequests === undefined ? {} : { rangeRequests: error.rangeRequests }),
          ...(error.rangeBytes === undefined ? {} : { rangeBytes: error.rangeBytes }),
        };
      } else {
        failureDiagnostic = {
          code: error instanceof BibliographicIntelligenceError ? error.code : "unclassified_error",
          stage: workerStage,
          ...(error instanceof BibliographicIntelligenceError ? { detail: error.diagnostic } : {}),
        };
      }
      result = {
        jobId: input.jobId,
        attemptId: input.attemptId,
        kind: "metadata_suggestion",
        state: "failed",
        errorCode: classifyWorkerError(error),
      };
    }
    if (source !== undefined) {
      sourceAccess = {
        sourceBytes: source.length,
        rangeBudgetBytes: Math.min(source.length, SUGGESTION_LIMITS.maxPdfJsBufferBytes),
        ...source.metrics,
      };
    }
    sample();
    try {
      await postResultWithRetry(
        claim,
        result,
        fetchImplementation,
        options.signal,
        networkTimeouts.coreRequestMilliseconds,
        options.beforeResultCallback,
        options.claim && source && result.state === "succeeded"
          ? [source.downloadMs, inferenceStart - inspectionStart - source.downloadMs, inferenceEnd - inferenceStart]
              .map(ms => Math.max(0,Math.round(ms))).join(",") : undefined,
        engines,
      );
    } catch (callbackError: unknown) {
      if (options.signal?.aborted) throw callbackError;
      // A successful extraction whose result cannot be durably committed must
      // not strand the job in `running` until its two-hour deadline. After the
      // exact result has exhausted bounded retry, report a stable failed
      // terminal result through the same single-job capability. This update is
      // best-effort: a fully unavailable Core still expires the job normally.
      if (result.state === "succeeded") {
        const failed: DerivedComputeResult = {
          jobId: input.jobId,
          attemptId: input.attemptId,
          kind: "metadata_suggestion",
          state: "failed",
          errorCode: "compute_internal_error",
        };
        try {
          await postResultWithRetry(
            claim,
            failed,
            fetchImplementation,
            options.signal,
            networkTimeouts.coreRequestMilliseconds,
            options.beforeResultCallback,
          );
        } catch {
          // Preserve the original callback failure for the provider log.
        }
      }
      throw callbackError;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    globalThis.gc?.();
    sample();
    return {
      result,
      memory: { cleanStartRssBytes, peakRssBytes, postJobRssBytes: process.memoryUsage.rss() },
      ...(sourceAccess === undefined ? {} : { sourceAccess }),
      ...(failureDiagnostic === undefined ? {} : { failureDiagnostic }),
    };
  } finally {
    clearInterval(sampler);
  }
}
