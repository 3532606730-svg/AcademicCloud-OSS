import { PADDLE_DETECTION_MODEL, PADDLE_OCR_PACKAGE_VERSION, PADDLE_RECOGNITION_MODEL, PADDLE_RUNTIME_VERSION } from "./bibliographic-intelligence.js";
import type { LocalPullWorkerConfig } from "./local-pull.js";
import { MAX_PHYSICAL_PAGE, runTextWindow, TEXT_WINDOW_PAGES, type TextIterationOutcome } from "./text-worker-protocol.js";
import { OcrError, type OcrAdapter } from "./ocr.js";
import { createConfiguredOcrAdapter } from "./ocr-engine-registry.js";
import { orderOcrText } from "./ocr-reading-order.js";
import { PADDLE_OCR_ENGINE_ID, PaddleOcrSidecarAdapter, type PaddleOcrConfig } from "./paddle-ocr.js";
import { PdfTextInspectionError } from "./pdf-text.js";
import { ExplicitPageOcrInspector, ReaderOcrPageOutOfRangeError, type ExplicitPageOcrSource } from "./reader-ocr-inspector.js";
import { SUGGESTION_LIMITS, type PdfRangeSource } from "./suggestion.js";
import { HttpPdfRangeSource, parseWorkerSourceAuthorization, type WorkerSourceAuthorization } from "./worker.js";

const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const HEARTBEAT_MILLISECONDS = 2 * 60_000;
const LEASE_MILLISECONDS = 10 * 60_000;
const MAX_BATCH_BYTES = 900 * 1024;
const MAX_GEOMETRY_BYTES = 64 * 1024;
const MAX_RANGE_CACHE_BYTES = 8 * 1024 * 1024;
const OCR_LIMITS = Object.freeze({ ...SUGGESTION_LIMITS, renderScale: 200 / 72 });

export const SHARED_OCR_ENGINE = Object.freeze({
  id: PADDLE_OCR_ENGINE_ID,
  version: `${PADDLE_OCR_PACKAGE_VERSION}/paddle-${PADDLE_RUNTIME_VERSION}`,
  model: `${PADDLE_DETECTION_MODEL.name}@${PADDLE_DETECTION_MODEL.revision}/${PADDLE_RECOGNITION_MODEL.name}@${PADDLE_RECOGNITION_MODEL.revision}`,
});

export interface TextOcrClaim {
  extraction: { id: string; attemptId: string; fileId: string; sourceId: string; sizeBytes: number; extractor: "paddle-ocr-shared-v1"; pages: number[] };
  lease: { expiresAt: string; heartbeatAfterMilliseconds: number };
  source: WorkerSourceAuthorization;
}
export interface TextOcrPage {
  page: number;
  text: string;
  truncated: boolean;
  confidence: number | null;
  lineGeometry: { imageWidth: number; imageHeight: number; lineBoxes: unknown[]; margin: unknown[] } | null;
}
export interface TextOcrIterationOptions {
  fetchImplementation?: typeof fetch;
  signal?: AbortSignal;
  /** Local synthetic fixtures only; production uses the pinned Paddle adapter. */
  ocrAdapter?: OcrAdapter;
  paddleConfig?: PaddleOcrConfig;
  inspector?: ExplicitPageOcrSource;
}

/** One immutable leased source only: exact ranges, bounded LRU, no disk or cross-job state. */
export function cacheTextOcrSource(source: PdfRangeSource, maximumBytes = MAX_RANGE_CACHE_BYTES): PdfRangeSource {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0 || maximumBytes > MAX_RANGE_CACHE_BYTES) throw new RangeError("OCR source cache limit is invalid");
  const ranges = new Map<string, Uint8Array>();
  let retainedBytes = 0;
  return { length: source.length, async read(begin, end, signal) {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin < 0 || end <= begin || end > source.length) throw new RangeError("OCR source range is invalid");
    const key = `${begin}:${end}`, cached = ranges.get(key);
    if (cached) {
      ranges.delete(key); ranges.set(key, cached);
      // PDF.js may transfer or mutate input buffers. Keep cache-owned bytes private.
      return cached.slice();
    }
    const bytes = await source.read(begin, end, signal);
    signal?.throwIfAborted();
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== end - begin) throw new Error("OCR source range length mismatch");
    if (bytes.byteLength <= maximumBytes) {
      while (retainedBytes + bytes.byteLength > maximumBytes && ranges.size) {
        const oldest = ranges.keys().next().value!;
        retainedBytes -= ranges.get(oldest)!.byteLength; ranges.delete(oldest);
      }
      // A concurrent exact read may have populated this range while ours was in flight.
      retainedBytes -= ranges.get(key)?.byteLength ?? 0;
      ranges.delete(key); ranges.set(key, new Uint8Array(bytes)); retainedBytes += bytes.byteLength;
    }
    return bytes;
  } };
}

function object(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/** Reject malformed or over-broad claims before any source read, rendering or OCR. */
export function parseTextOcrClaim(value: unknown): TextOcrClaim {
  if (!object(value, ["extraction", "lease", "source"])
    || !object(value.extraction, ["id", "attemptId", "fileId", "sourceId", "sizeBytes", "extractor", "pages"])
    || !object(value.lease, ["expiresAt", "heartbeatAfterMilliseconds"])
    || !object(value.source, ["method", "url", "sizeBytes", "mediaType", "expiresAt"])) throw new Error("OCR extraction claim is invalid");
  const extraction = value.extraction, lease = value.lease;
  const expiresAt = typeof lease.expiresAt === "string" ? Date.parse(lease.expiresAt) : NaN;
  if (![extraction.id, extraction.attemptId, extraction.fileId, extraction.sourceId].every((id) => typeof id === "string" && ID.test(id))
    || extraction.extractor !== "paddle-ocr-shared-v1" || !Number.isSafeInteger(extraction.sizeBytes)
    || !Array.isArray(extraction.pages) || extraction.pages.length < 1 || extraction.pages.length > TEXT_WINDOW_PAGES
    || !extraction.pages.every((page: unknown, index: number, pages: unknown[]) => typeof page === "number" && Number.isSafeInteger(page)
      && page >= 1 && page <= MAX_PHYSICAL_PAGE && (index === 0 || page > Number(pages[index - 1])))
    || lease.heartbeatAfterMilliseconds !== HEARTBEAT_MILLISECONDS || !Number.isFinite(expiresAt)
    || expiresAt <= Date.now() || expiresAt > Date.now() + LEASE_MILLISECONDS) throw new Error("OCR extraction claim is invalid");
  return { extraction: extraction as unknown as TextOcrClaim["extraction"], lease: lease as unknown as TextOcrClaim["lease"],
    source: parseWorkerSourceAuthorization(value.source, extraction.sizeBytes as number) };
}

export interface ReportedOcrEngine {
  readonly id: string;
  readonly version: string;
  readonly model: string;
}

export function resolveSharedOcrEngine(engineId: string, env: NodeJS.ProcessEnv = process.env): ReportedOcrEngine | null {
  if (engineId === PADDLE_OCR_ENGINE_ID) return SHARED_OCR_ENGINE;
  if (engineId === "deepseek_ocr") {
    const purpose = env.AC_DEEPSEEK_OCR_PURPOSE?.trim() === "rich_layout_recognition"
      ? "rich_layout_recognition"
      : "text_recognition";
    return { id: "deepseek_ocr", version: "api-v1", model: purpose };
  }
  if (engineId === "vision_llm" || engineId.startsWith("vision_llm:")) {
    const cleanId = engineId.replace(/[^\x20-\x7e]/gu, "").slice(0, 128) || "vision_llm";
    const cleanModel = (env.AC_VISION_OCR_MODEL?.trim() || "vision-llm").replace(/[^\x20-\x7e]/gu, "").slice(0, 128) || "vision-llm";
    return { id: cleanId, version: "openai-compatible-v1", model: cleanModel };
  }
  return null;
}

/** Count the complete UTF-8 request, including attempt and engine provenance. */
function batchBody(
  attempt: { attemptId: string; workerId: string },
  pages: readonly TextOcrPage[],
  engine: ReportedOcrEngine = SHARED_OCR_ENGINE,
) {
  return { ...attempt, engine, pages };
}

function failureCode(error: unknown): string {
  if (error instanceof ReaderOcrPageOutOfRangeError) return "invalid_pdf";
  if (error instanceof OcrError) {
    if (["engine_unavailable", "engine_version_mismatch", "language_data_unavailable"].includes(error.code)) return "engine_unavailable";
    if (error.code === "timeout") return "timeout";
  }
  if (error instanceof PdfTextInspectionError) {
    if (["ocr_engine_unavailable", "ocr_language_unavailable"].includes(error.code)) return "engine_unavailable";
    if (["timeout", "ocr_timeout"].includes(error.code)) return "timeout";
    if (["invalid_pdf", "encrypted_pdf", "source_unavailable"].includes(error.code)) return error.code;
    if (["limit_exceeded", "too_large"].includes(error.code)) return "limit_exceeded";
  }
  return error instanceof Error && error.name === "TimeoutError" ? "timeout" : "internal_error";
}

function createOcrInspector(options: TextOcrIterationOptions): ExplicitPageOcrSource {
  if (options.inspector) return options.inspector;
  let ready = false;
  let usedLocalPaddle = false;
  const adapter = options.ocrAdapter ?? createConfiguredOcrAdapter(process.env, () => {
    usedLocalPaddle = true;
    return new PaddleOcrSidecarAdapter(options.paddleConfig, (phase) => { if (phase === "startup") ready = true; });
  });
  const boundedAdapter: OcrAdapter = {
    async recognizePage(input, signal) {
      try { return await adapter.recognizePage(input, signal); } catch (error: unknown) {
        // A child that exits before the ready handshake is unavailable, not a bad page.
        if (!options.ocrAdapter && usedLocalPaddle && !ready && error instanceof OcrError && ["engine_failure", "engine_unavailable", "engine_version_mismatch"].includes(error.code)) {
          throw new OcrError("engine_unavailable");
        }
        throw error;
      }
    },
    close: () => adapter.close?.(),
  };
  return new ExplicitPageOcrInspector(boundedAdapter, OCR_LIMITS, { includeGeometry: true });
}

/** One shared-OCR claim; the Local Pull loop owns the shared native concurrency guard. */
export async function runTextOcrIteration(config: LocalPullWorkerConfig, options: TextOcrIterationOptions = {}): Promise<TextIterationOutcome> {
  let inspector: ExplicitPageOcrSource | undefined;
  try {
    return await runTextWindow(config, options, {
      kind: "ocr", parseClaim: parseTextOcrClaim, failureCode,
      async run(claim, { attempt, call, signal, fetchImplementation }) {
        inspector = createOcrInspector(options);
        const source = cacheTextOcrSource(new HttpPdfRangeSource(claim.source.url, claim.source.sizeBytes, fetchImplementation, {
          expiresAt: claim.source.expiresAt,
          renew: async () => parseWorkerSourceAuthorization(((await (await call("/source")).json()) as { source?: unknown }).source, claim.source.sizeBytes),
        }));
        let batch: TextOcrPage[] = [], batchEngine: ReportedOcrEngine = SHARED_OCR_ENGINE, pageCount = 0;
        const flush = async (): Promise<void> => {
          if (!batch.length) return;
          await call("/ocr-pages", { engine: batchEngine, pages: batch });
          batch = [];
        };
        for (const page of claim.extraction.pages) {
          signal.throwIfAborted();
          const result = await inspector.inspectRange(source, page, signal);
          signal.throwIfAborted();
          const reportedEngine = resolveSharedOcrEngine(result.engine);
          if (result.physicalPage !== page || !Number.isSafeInteger(result.pageCount) || result.pageCount < page || result.pageCount > MAX_PHYSICAL_PAGE
            || (pageCount > 0 && pageCount !== result.pageCount) || !reportedEngine) throw new Error("OCR page identity is invalid");
          pageCount = result.pageCount;
          const ordered = orderOcrText(result.text, result.geometry ?? { status: "unavailable" });
          const geometry = ordered.geometry;
          let lineGeometry: TextOcrPage["lineGeometry"] = "lineBoxes" in geometry
            ? { imageWidth: geometry.imageWidth, imageHeight: geometry.imageHeight, lineBoxes: geometry.lineBoxes, margin: ordered.margin } : null;
          // Oversize geometry is unavailable; never cut boxes or invent an alignment.
          if (lineGeometry && Buffer.byteLength(JSON.stringify(lineGeometry)) > MAX_GEOMETRY_BYTES) lineGeometry = null;
          const recognized: TextOcrPage = { page, text: ordered.text, truncated: result.truncated,
            confidence: result.confidence === null ? null : result.confidence / 100, lineGeometry };
          if (Buffer.byteLength(JSON.stringify(batchBody(attempt, [recognized], reportedEngine))) > MAX_BATCH_BYTES) throw new Error("OCR page exceeds batch limit");
          if (batch.length && (
            batchEngine.id !== reportedEngine.id
            || batchEngine.model !== reportedEngine.model
            || batch.length === 10
            || Buffer.byteLength(JSON.stringify(batchBody(attempt, [...batch, recognized], reportedEngine))) > MAX_BATCH_BYTES
          )) await flush();
          batchEngine = reportedEngine;
          batch.push(recognized);
          if (batch.length === 10) await flush();
        }
        await flush();
        return pageCount;
      },
    });
  } finally {
    await inspector?.close?.();
  }
}
