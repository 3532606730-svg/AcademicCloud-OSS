/**
 * Formal daily-workflow integration for Official DeepSeek Native OCR API
 * (`POST https://api.deepseek.com/v1/tools/ocr`), reusing the user's own
 * vault-sealed DeepSeek connection from ModelProviderRegistry.
 *
 * Security, Privacy & Resource Boundaries:
 * - Zero native OCR or PDF rendering dependencies inside Core (browser sends the already-rendered PNG page).
 * - Reuses ONLY the authenticated account's own enabled DeepSeek cloud provider (origin strictly pinned to https://api.deepseek.com).
 * - Requires explicit per-request `consentConfirmed: true` (cost & external transmission opt-in).
 * - API key is unsealed in memory only inside `ServerAiCredentialVault.withProviderCredential`, never logged or persisted.
 * - Results are persisted privately in `personal_local_ocr_results` (ADR-014 isolated, searchable, proofreadable, Agent-readable).
 */
import { randomUUID } from "node:crypto";
import {
  LOCAL_OCR_BOOK_LIMITS,
  LOCAL_OCR_LIMITS,
  OCR_ENGINE_MAX_LINE_BOXES,
  OCR_ENGINE_MAX_TEXT_UNITS,
  parseOcrEnginePageResult,
  type OcrEngineCapabilities,
  type OcrEngineLineBox,
  type OcrEnginePageResult,
} from "@academiccloud/compute-contracts";
import type { ProviderRecord } from "../model-providers/repository.js";
import { MAX_BOUNDED_READ_BYTES } from "../storage/storage-adapter.js";

export type CloudOcrPurpose = "rich_layout_recognition" | "text_recognition";

export interface CloudOcrEngineOption {
  readonly id: string;
  readonly deviceId: string;
  readonly providerId: string;
  readonly providerName: string;
  readonly engineId: "deepseek_ocr";
  readonly purposes: readonly CloudOcrPurpose[];
  readonly defaultPurpose: CloudOcrPurpose;
  readonly estimatedCostCnyPer1000Pages: number;
  readonly endpointOrigin: string;
}

export interface CloudOcrRequestInput {
  readonly clientRequestId: string;
  readonly providerId: string;
  readonly purpose?: CloudOcrPurpose;
  readonly consentConfirmed: boolean;
  readonly resourceId: string;
  readonly sourceId: string;
  readonly physicalPage: number;
  readonly imageBase64: string;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly rotation: 0 | 90 | 180 | 270;
}

export const CLOUD_OCR_DEVICE_PREFIX = "cloud-ds-";
export const DEEPSEEK_OFFICIAL_ORIGIN = "https://api.deepseek.com";
export const CLOUD_OCR_ESTIMATED_COST_CNY_PER_1000_PAGES = 1.5;
export const CLOUD_OCR_ESTIMATED_CNY_PER_USD = 7.2;
export const CLOUD_OCR_MAX_PDF_BYTES = MAX_BOUNDED_READ_BYTES;
export const CLOUD_OCR_MAX_PDF_PAGES = LOCAL_OCR_BOOK_LIMITS.maxPhysicalPages;
export const CLOUD_OCR_MAX_PAGE_RESPONSE_BYTES = 1024 * 1024;
export const CLOUD_OCR_MAX_PDF_RESPONSE_BYTES = 32 * 1024 * 1024;
const DEFAULT_CLOUD_OCR_TIMEOUT_MS = 90_000;
const DEFAULT_CLOUD_OCR_PDF_TIMEOUT_MS = 300_000;
const GROUNDING_TAG_REGEX =
  /<[|｜]ref[|｜]>(.*?)<[|｜]\/ref[|｜]><[|｜]box[|｜]>\[\[(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\]\]<[|｜]\/box[|｜]>/gu;

export function estimateCloudOcrCost(pagesToBill: number): {
  pagesToBill: number;
  estimatedCostCny: number;
  estimatedCostUsd: number;
} {
  const safePages = Math.max(0, Math.floor(pagesToBill));
  const cny = Number(((safePages * CLOUD_OCR_ESTIMATED_COST_CNY_PER_1000_PAGES) / 1000).toFixed(4));
  const usd = Number((cny / CLOUD_OCR_ESTIMATED_CNY_PER_USD).toFixed(4));
  return { pagesToBill: safePages, estimatedCostCny: cny, estimatedCostUsd: usd };
}

export function isCloudOcrVirtualDeviceId(deviceId: string): boolean {
  return deviceId.startsWith(CLOUD_OCR_DEVICE_PREFIX);
}

export function isEligibleDeepSeekOcrProvider(
  provider: ProviderRecord,
  allowedOrigins: ReadonlySet<string> = new Set([DEEPSEEK_OFFICIAL_ORIGIN]),
): boolean {
  if (!provider.enabled || provider.archivedAt !== null) return false;
  if (provider.execution !== "cloud" || provider.credentialStatus !== "configured") return false;
  try {
    const origin = new URL(provider.baseUrl).origin;
    return allowedOrigins.has(origin);
  } catch {
    return false;
  }
}

export function toCloudOcrEngineOption(provider: ProviderRecord): CloudOcrEngineOption {
  return {
    id: `deepseek_ocr:${provider.id}`,
    deviceId: `${CLOUD_OCR_DEVICE_PREFIX}${provider.id}`,
    providerId: provider.id,
    providerName: provider.name,
    engineId: "deepseek_ocr",
    purposes: ["rich_layout_recognition", "text_recognition"],
    defaultPurpose: "rich_layout_recognition",
    estimatedCostCnyPer1000Pages: 1.5,
    endpointOrigin: new URL(provider.baseUrl).origin,
  };
}

export function deepSeekCloudCapabilities(purpose: CloudOcrPurpose): OcrEngineCapabilities {
  return {
    engineId: "deepseek_ocr",
    engineVersion: "api-v1",
    modelVersion: purpose,
    inputMimeTypes: ["image/png"],
    scriptHints: ["zh-Hans", "zh-Hant", "en", "ja", "mn", "ru", "ar"],
    maxImageBytes: LOCAL_OCR_LIMITS.maxImageBytes,
    canReturnGeometry: true,
  };
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

/**
 * Parse DeepSeek official `/v1/tools/ocr` grounding markup into clean text +
 * normalized 0..1 `OcrEngineLineBox[]` compatible with `parseOcrEnginePageResult`.
 */
export function parseDeepSeekNativePageMarkup(rawText: string): {
  text: string;
  truncated: boolean;
  lineBoxes: OcrEngineLineBox[];
} {
  const normalized = rawText.replace(/\r\n?/gu, "\n");
  const lines: string[] = [];
  const rawBoxes: Array<{ x: number; y: number; width: number; height: number } | null> = [];

  for (const rawLine of normalized.split("\n")) {
    let box: { x: number; y: number; width: number; height: number } | null = null;
    GROUNDING_TAG_REGEX.lastIndex = 0;
    const stripped = rawLine
      .replace(GROUNDING_TAG_REGEX, (_full, _ref: string, x1s: string, y1s: string, x2s: string, y2s: string) => {
        const x1 = Number(x1s);
        const y1 = Number(y1s);
        const x2 = Number(x2s);
        const y2 = Number(y2s);
        if (x2 > x1 && y2 > y1) {
          box = {
            x: clamp01(x1 / 1000),
            y: clamp01(y1 / 1000),
            width: clamp01((x2 - x1) / 1000),
            height: clamp01((y2 - y1) / 1000),
          };
        }
        return "";
      })
      .trim();

    if (stripped.length > 0) {
      lines.push(stripped);
      rawBoxes.push(box);
    }
  }

  let text = "";
  let truncated = false;
  const lineBoxes: OcrEngineLineBox[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const separator = text.length > 0 ? "\n" : "";
    const start = text.length + separator.length;
    const end = start + line.length;

    if (end > OCR_ENGINE_MAX_TEXT_UNITS) {
      const remaining = OCR_ENGINE_MAX_TEXT_UNITS - start;
      if (remaining > 0) {
        // Respect UTF-16 surrogate pair boundary
        let cut = remaining;
        const code = line.charCodeAt(cut - 1);
        if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
        if (cut > 0) text += separator + line.slice(0, cut);
      }
      truncated = true;
      break;
    }

    text += separator + line;
    const b = rawBoxes[i];
    if (b && b.width > 0 && b.height > 0 && lineBoxes.length < OCR_ENGINE_MAX_LINE_BOXES) {
      lineBoxes.push({ start, end, x: b.x, y: b.y, width: b.width, height: b.height });
    }
  }

  return { text: text.trim(), truncated, lineBoxes };
}

export class DeepSeekCloudOcrError extends Error {
  constructor(
    readonly code: "engine_failed" | "engine_busy" | "expired" | "invalid_result" | "cancelled",
    message?: string,
  ) {
    super(message ?? code);
    this.name = "DeepSeekCloudOcrError";
  }
}

/** Keep the deadline and cancellation active until the bounded body is consumed. */
function ocrRequestBody(purpose: CloudOcrPurpose, file: Buffer, format: "pdf" | "png"): Blob {
  // A Blob has a known length and avoids Undici's FormData producer continuing
  // to enqueue chunks after a PDF upload is cancelled.
  const boundary = `academiccloud-${randomUUID()}`;
  const type = format === "pdf" ? "application/pdf" : "image/png";
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="purpose"\r\n\r\n${purpose}\r\n`
    + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="document.${format}"\r\nContent-Type: ${type}\r\n\r\n`;
  return new Blob([head, new Uint8Array(file), `\r\n--${boundary}--\r\n`], { type: `multipart/form-data; boundary=${boundary}` });
}

async function postDeepSeekOcr(input: {
  endpointOrigin: string; apiKey: string; body: Blob; timeoutMs: number;
  signal?: AbortSignal; fetchImpl?: typeof fetch;
}, maxResponseBytes: number): Promise<string> {
  const controller = new AbortController();
  let stopped: DeepSeekCloudOcrError | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let bodyCancelled = false;
  const cancelBody = () => {
    if (!reader || bodyCancelled) return;
    bodyCancelled = true;
    void reader.cancel().catch(() => {});
  };
  const stop = (code: "cancelled" | "expired") => {
    if (stopped) return;
    stopped = new DeepSeekCloudOcrError(code);
    // Once a reader owns the body, it also owns its cancellation. Aborting fetch
    // and cancelling its reader together can make Undici enqueue into a closed stream.
    if (reader) cancelBody();
    else controller.abort(stopped);
  };
  const onExternalAbort = () => stop("cancelled");
  if (input.signal?.aborted) throw new DeepSeekCloudOcrError("cancelled");
  input.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => stop("expired"), input.timeoutMs);
  timer.unref?.();
  try {
    const response = await (input.fetchImpl ?? fetch)(`${input.endpointOrigin.replace(/\/+$/u, "")}/v1/tools/ocr`, {
      method: "POST", headers: { authorization: `Bearer ${input.apiKey}` }, body: input.body,
      signal: controller.signal, redirect: "error",
    });
    reader = response.body?.getReader();
    if (stopped) throw stopped;
    if (response.status === 429) throw new DeepSeekCloudOcrError("engine_busy");
    if (!response.ok) throw new DeepSeekCloudOcrError("engine_failed");
    const declaredBytes = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredBytes) && declaredBytes > maxResponseBytes) throw new DeepSeekCloudOcrError("invalid_result");
    const chunks: Buffer[] = [];
    let bytes = 0;
    if (!reader) throw new DeepSeekCloudOcrError("invalid_result");
    while (true) {
      const chunk = await reader.read();
      if (stopped) throw stopped;
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxResponseBytes) throw new DeepSeekCloudOcrError("invalid_result");
      chunks.push(Buffer.from(chunk.value));
    }
    return Buffer.concat(chunks, bytes).toString("utf8").trim();
  } catch (error) {
    if (stopped) throw stopped;
    if (error instanceof DeepSeekCloudOcrError) throw error;
    throw new DeepSeekCloudOcrError("engine_failed");
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onExternalAbort);
    cancelBody();
    reader?.releaseLock();
  }
}

export interface DeepSeekOcrHttpCall {
  readonly endpointOrigin: string;
  readonly apiKey: string;
  readonly purpose: CloudOcrPurpose;
  readonly pngBytes: Buffer;
  readonly physicalPage: number;
  readonly requestId: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export async function callDeepSeekNativeOcrPage(input: DeepSeekOcrHttpCall): Promise<OcrEnginePageResult> {
  const bodyText = await postDeepSeekOcr({
    endpointOrigin: input.endpointOrigin, apiKey: input.apiKey, body: ocrRequestBody(input.purpose, input.pngBytes, "png"),
    timeoutMs: input.timeoutMs ?? DEFAULT_CLOUD_OCR_TIMEOUT_MS,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  }, CLOUD_OCR_MAX_PAGE_RESPONSE_BYTES);

  let payload: {
    pages?: Array<{ index?: number; text?: string; finish_reason?: string }>;
    error?: { message?: string; code?: string } | string;
  };
  try {
    payload = JSON.parse(bodyText) as typeof payload;
  } catch {
    throw new DeepSeekCloudOcrError("invalid_result");
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new DeepSeekCloudOcrError("invalid_result");
  if (payload.error) {
    throw new DeepSeekCloudOcrError("engine_failed");
  }

  const firstPage = Array.isArray(payload.pages) ? payload.pages[0] : undefined;
  if (payload.pages?.length !== 1 || firstPage?.index !== 0 || typeof firstPage.text !== "string"
    || !["stop", "length"].includes(firstPage.finish_reason ?? "")) throw new DeepSeekCloudOcrError("invalid_result");
  const rawPageText = firstPage.text;
  const parsed = parseDeepSeekNativePageMarkup(rawPageText);
  const truncated = parsed.truncated || firstPage?.finish_reason === "length";
  const capabilities = deepSeekCloudCapabilities(input.purpose);

  const candidate: OcrEnginePageResult = parsed.text
    ? {
        requestId: input.requestId,
        status: "recognized",
        text: parsed.text,
        truncated,
        // The service reports no confidence. A made-up number would pass for a measurement.
        confidence: null,
        provenance: {
          engineId: capabilities.engineId,
          engineVersion: capabilities.engineVersion,
          modelVersion: capabilities.modelVersion,
        },
        ...(parsed.lineBoxes.length > 0 ? { lineBoxes: parsed.lineBoxes } : {}),
      }
    : {
        requestId: input.requestId,
        status: "no_text",
        text: null,
        truncated: false,
        confidence: null,
        provenance: {
          engineId: capabilities.engineId,
          engineVersion: capabilities.engineVersion,
          modelVersion: capabilities.modelVersion,
        },
      };

  try {
    return parseOcrEnginePageResult(candidate, { requestId: input.requestId, capabilities });
  } catch {
    throw new DeepSeekCloudOcrError("invalid_result");
  }
}

export interface DeepSeekOcrPdfHttpCall {
  readonly endpointOrigin: string;
  readonly apiKey: string;
  readonly purpose: CloudOcrPurpose;
  readonly pdfBytes: Buffer;
  readonly jobId: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface DeepSeekOcrPdfPageOutcome {
  readonly physicalPage: number;
  readonly result: OcrEnginePageResult;
}

export interface DeepSeekOcrPdfResult {
  readonly pageCount: number;
  readonly pages: readonly DeepSeekOcrPdfPageOutcome[];
}

/**
 * Call Official DeepSeek Native OCR API (`POST /v1/tools/ocr`) directly with
 * an `application/pdf` payload (up to 1,000 pages / 100 MiB upstream; Core
 * enforces its bounded read limit and 500-page book limit).
 * Zero PDF renderer / canvas dependencies are required inside Core.
 */
export async function callDeepSeekNativeOcrPdf(input: DeepSeekOcrPdfHttpCall): Promise<DeepSeekOcrPdfResult> {
  const bodyText = await postDeepSeekOcr({
    endpointOrigin: input.endpointOrigin, apiKey: input.apiKey, body: ocrRequestBody(input.purpose, input.pdfBytes, "pdf"),
    timeoutMs: input.timeoutMs ?? DEFAULT_CLOUD_OCR_PDF_TIMEOUT_MS,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  }, CLOUD_OCR_MAX_PDF_RESPONSE_BYTES);

  let payload: {
    page_count?: number;
    pages?: Array<{ index?: number; text?: string; finish_reason?: string }>;
    error?: { message?: string; code?: string } | string;
  };
  try {
    payload = JSON.parse(bodyText) as typeof payload;
  } catch {
    throw new DeepSeekCloudOcrError("invalid_result");
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new DeepSeekCloudOcrError("invalid_result");
  if (payload.error) {
    throw new DeepSeekCloudOcrError("engine_failed");
  }
  if (!Array.isArray(payload.pages) || payload.pages.length === 0) {
    throw new DeepSeekCloudOcrError("invalid_result");
  }
  if (payload.page_count !== undefined && (!Number.isSafeInteger(payload.page_count)
    || payload.page_count < 1 || payload.page_count > CLOUD_OCR_MAX_PDF_PAGES)) throw new DeepSeekCloudOcrError("invalid_result");

  const capabilities = deepSeekCloudCapabilities(input.purpose);
  const pages: DeepSeekOcrPdfPageOutcome[] = [];
  const seenPages = new Set<number>();

  for (let i = 0; i < payload.pages.length; i++) {
    const raw = payload.pages[i];
    if (!raw || !Number.isSafeInteger(raw.index) || raw.index! < 0 || typeof raw.text !== "string"
      || !["stop", "length"].includes(raw.finish_reason ?? "")) throw new DeepSeekCloudOcrError("invalid_result");
    const index = raw.index!;
    const physicalPage = index + 1;
    if (physicalPage < 1 || physicalPage > CLOUD_OCR_MAX_PDF_PAGES || seenPages.has(physicalPage)) throw new DeepSeekCloudOcrError("invalid_result");
    seenPages.add(physicalPage);

    const rawPageText = typeof raw?.text === "string" ? raw.text : "";
    const parsed = parseDeepSeekNativePageMarkup(rawPageText);
    const truncated = parsed.truncated || raw?.finish_reason === "length";
    const pageRequestId = `${input.jobId}-${physicalPage}`;

    const candidate: OcrEnginePageResult = parsed.text
      ? {
          requestId: pageRequestId,
          status: "recognized",
          text: parsed.text,
          truncated,
          confidence: null,
          provenance: {
            engineId: capabilities.engineId,
            engineVersion: capabilities.engineVersion,
            modelVersion: capabilities.modelVersion,
          },
          ...(parsed.lineBoxes.length > 0 ? { lineBoxes: parsed.lineBoxes } : {}),
        }
      : {
          requestId: pageRequestId,
          status: "no_text",
          text: null,
          truncated: false,
          confidence: null,
          provenance: {
            engineId: capabilities.engineId,
            engineVersion: capabilities.engineVersion,
            modelVersion: capabilities.modelVersion,
          },
        };

    try {
      const validated = parseOcrEnginePageResult(candidate, { requestId: pageRequestId, capabilities });
      pages.push({ physicalPage, result: validated });
    } catch {
      throw new DeepSeekCloudOcrError("invalid_result");
    }
  }

  pages.sort((a, b) => a.physicalPage - b.physicalPage);
  if (pages.length === 0) {
    throw new DeepSeekCloudOcrError("invalid_result");
  }
  return { pageCount: payload.page_count ?? payload.pages.length, pages };
}
