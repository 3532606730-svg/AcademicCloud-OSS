/**
 * Official DeepSeek Native OCR API adapter (`POST https://api.deepseek.com/v1/tools/ocr`).
 * Spec reference: https://api-docs.deepseek.com/zh-cn/guides/ocr/
 *
 * - Sends strictly `multipart/form-data` with the two required fields: `purpose` and `file`.
 * - Supports PNG/JPEG/WebP/TIFF images (single-page `OcrAdapter`) and multi-page PDFs (up to 1,000 pages / 100 MiB).
 * - Handles streaming keepalive leading newlines and HTTP-200 error payloads cleanly.
 * - Parses DeepSeek native grounding tags `<｜ref｜>...<｜/ref｜><｜box｜>[[x1,y1,x2,y2]]<｜/box｜>`
 *   (0–1000 normalized coordinates) into clean text + optional `OcrLineGeometry`.
 */
import type { OcrEngineLineBox } from "@academiccloud/compute-contracts";
import { OcrError, type OcrAdapter, type OcrPageInput, type OcrRecognition } from "./ocr.js";
import type { OcrLineGeometry } from "./ocr-geometry.js";
import { normalizeScholarlyOcrText } from "./ocr-quality.js";
import { inspectRenderedPng } from "./rendered-png.js";
import { SUGGESTION_LIMITS } from "./suggestion.js";

export type DeepSeekOcrPurpose = "text_recognition" | "rich_layout_recognition";

export interface DeepSeekNativeOcrConfig {
  readonly baseUrl?: string;
  readonly apiKey: string;
  readonly purpose?: DeepSeekOcrPurpose;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface DeepSeekOcrPageRaw {
  readonly index: number;
  readonly text: string;
  readonly finish_reason: string;
}

export interface DeepSeekOcrDocumentResult {
  readonly id: string;
  readonly purpose: DeepSeekOcrPurpose;
  readonly pageCount: number;
  readonly pages: ReadonlyArray<{
    readonly index: number;
    readonly rawText: string;
    readonly text: string;
    readonly truncated: boolean;
    readonly finishReason: string;
  }>;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
  } | null;
}

function detectFileKind(bytes: Uint8Array): { mime: string; ext: string } | null {
  if (bytes.length < 4) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { mime: "image/png", ext: "png" };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mime: "image/webp", ext: "webp" };
  }
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
    return { mime: "application/pdf", ext: "pdf" };
  }
  return null;
}

/**
 * Strips DeepSeek native grounding markers (`<｜ref｜>...<｜/ref｜><｜box｜>[[x1,y1,x2,y2]]<｜/box｜>`)
 * while extracting normalized 0..1 bounding boxes aligned to the cleaned output text offsets.
 */
export function parseDeepSeekOcrMarkup(
  rawText: string,
  imageDimensions?: { width: number; height: number },
): { text: string; geometry: OcrLineGeometry } {
  // Match optional `<｜ref｜>LABEL<｜/ref｜><｜box｜>[[x1, y1, x2, y2], ...]<｜/box｜>` markers
  // supporting both fullwidth vertical bar (｜ U+FF5C) and ASCII pipe (|).
  const markerRegex =
    /<[｜|]ref[｜|]>([\s\S]*?)<[｜|]\/ref[｜|]>\s*<[｜|]box[｜|]>(\[\[[\s\S]*?\]\])<[｜|]\/box[｜|]>\s*/gu;

  const segments: Array<{ text: string; box: [number, number, number, number] | null }> = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let pendingBox: [number, number, number, number] | null = null;
  let hasMarkers = false;

  const parseFirstBox = (boxJson: string): [number, number, number, number] | null => {
    try {
      const parsed = JSON.parse(boxJson) as unknown;
      if (!Array.isArray(parsed) || !Array.isArray(parsed[0]) || parsed[0].length < 4) return null;
      const [x1, y1, x2, y2] = parsed[0].map(Number);
      if (![x1, y1, x2, y2].every((n) => Number.isFinite(n))) return null;
      const nx1 = Math.max(0, Math.min(1000, x1!)) / 1000;
      const ny1 = Math.max(0, Math.min(1000, y1!)) / 1000;
      const nx2 = Math.max(0, Math.min(1000, x2!)) / 1000;
      const ny2 = Math.max(0, Math.min(1000, y2!)) / 1000;
      if (nx2 <= nx1 || ny2 <= ny1) return null;
      return [nx1, ny1, nx2 - nx1, ny2 - ny1];
    } catch {
      return null;
    }
  };

  while ((match = markerRegex.exec(rawText)) !== null) {
    hasMarkers = true;
    const before = rawText.slice(lastIndex, match.index);
    if (before.length > 0) {
      segments.push({ text: before, box: pendingBox });
    }
    pendingBox = parseFirstBox(match[2] ?? "");
    lastIndex = markerRegex.lastIndex;
  }

  const tail = rawText.slice(lastIndex);
  if (tail.length > 0) {
    segments.push({ text: tail, box: pendingBox });
  }

  if (!hasMarkers) {
    return {
      text: normalizeScholarlyOcrText(rawText),
      geometry: { status: "unavailable" },
    };
  }

  // Strip any stray lone grounding tags just in case output truncated mid-tag
  const stripStray = (s: string) =>
    s.replace(/<[｜|]\/?(?:ref|box|det|grounding)[｜|]>/gu, "");

  let combined = "";
  const lineBoxes: OcrEngineLineBox[] = [];
  for (const seg of segments) {
    const cleanedSeg = normalizeScholarlyOcrText(stripStray(seg.text));
    if (!cleanedSeg) continue;
    if (combined.length > 0) combined += "\n";
    const start = combined.length;
    combined += cleanedSeg;
    const end = combined.length;
    if (seg.box && end > start) {
      const [x, y, width, height] = seg.box;
      lineBoxes.push({ start, end, x, y, width, height });
    }
  }

  if (imageDimensions && lineBoxes.length > 0) {
    return {
      text: combined,
      geometry: {
        status: "available",
        imageWidth: imageDimensions.width,
        imageHeight: imageDimensions.height,
        lineBoxes,
      },
    };
  }
  return { text: combined, geometry: { status: "unavailable" } };
}

export class DeepSeekNativeOcrAdapter implements OcrAdapter {
  readonly #endpoint: string;
  readonly #apiKey: string;
  readonly #purpose: DeepSeekOcrPurpose;
  readonly #timeoutMs: number;
  readonly #fetchImpl: typeof fetch;
  readonly engineId: string;

  constructor(config: DeepSeekNativeOcrConfig) {
    const base = (config.baseUrl ?? "https://api.deepseek.com").replace(/\/+$/u, "");
    const parsed = new URL(base);
    const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
      throw new Error("DeepSeek OCR baseUrl must use https:// (http:// permitted only for loopback tests)");
    }
    const key = config.apiKey.trim();
    if (!key) throw new Error("DeepSeek OCR apiKey is required");
    this.#endpoint = base.endsWith("/v1/tools/ocr") ? base : `${base}/v1/tools/ocr`;
    this.#apiKey = key;
    this.#purpose = config.purpose ?? "text_recognition";
    this.#timeoutMs = Math.max(10_000, Math.min(185_000, config.timeoutMs ?? 175_000));
    this.#fetchImpl = config.fetchImpl ?? fetch;
    this.engineId = `academiccloud-deepseek-ocr-v1/${this.#purpose}`;
  }

  async recognizeDocument(
    bytes: Uint8Array,
    filename: string,
    options: { purpose?: DeepSeekOcrPurpose; signal?: AbortSignal } = {},
  ): Promise<DeepSeekOcrDocumentResult> {
    if (bytes.byteLength < 4 || bytes.byteLength > 100 * 1024 * 1024) {
      throw new OcrError("input_limit");
    }
    const detected = detectFileKind(bytes);
    if (!detected) throw new OcrError("input_limit");

    const purpose = options.purpose ?? this.#purpose;
    const form = new FormData();
    // Official DeepSeek OCR spec: strictly 2 fields (`purpose` and `file`); any extra field returns HTTP 400.
    form.append("purpose", purpose);
    form.append("file", new Blob([new Uint8Array(bytes)], { type: detected.mime }), filename || `document.${detected.ext}`);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new OcrError("timeout")), this.#timeoutMs);
    timer.unref?.();
    const onAbort = () => controller.abort(new OcrError("aborted"));
    options.signal?.addEventListener("abort", onAbort, { once: true });

    let response: Response;
    try {
      response = await this.#fetchImpl(this.#endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.#apiKey}`,
        },
        body: form,
        signal: controller.signal,
      });
    } catch (error) {
      if (options.signal?.aborted) throw new OcrError("aborted");
      if (controller.signal.aborted) throw new OcrError("timeout");
      if (error instanceof OcrError) throw error;
      throw new OcrError("engine_unavailable");
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }

    if (response.status === 408 || response.status === 504) throw new OcrError("timeout");
    if (response.status === 413 || response.status === 400) throw new OcrError("input_limit");
    if (response.status === 401 || response.status === 402 || response.status === 403 || response.status === 429 || response.status === 503) {
      throw new OcrError("engine_unavailable");
    }
    if (!response.ok) throw new OcrError("engine_failure");

    let rawBody: string;
    try {
      rawBody = await response.text();
    } catch {
      throw new OcrError("engine_failure");
    }

    let payload: {
      id?: string;
      object?: string;
      purpose?: DeepSeekOcrPurpose;
      page_count?: number;
      pages?: DeepSeekOcrPageRaw[];
      usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
      error?: { message?: string; type?: string; code?: string };
    };
    try {
      // Leading keepalive newlines are valid JSON whitespace
      payload = JSON.parse(rawBody) as typeof payload;
    } catch {
      throw new OcrError("engine_failure");
    }

    // Per DeepSeek OCR docs: after recognition starts HTTP status is already 200; failure returns `{ error: {...} }`!
    if (payload.error) {
      const code = String(payload.error.code ?? payload.error.type ?? "");
      if (/timeout/iu.test(code) || /time/iu.test(String(payload.error.message ?? ""))) {
        throw new OcrError("timeout");
      }
      if (/password|format|decode|1000 pages|too large/iu.test(String(payload.error.message ?? ""))) {
        throw new OcrError("input_limit");
      }
      throw new OcrError("engine_unavailable");
    }

    const rawPages = Array.isArray(payload.pages) ? payload.pages : [];
    const pages = rawPages.map((p) => {
      const parsed = parseDeepSeekOcrMarkup(typeof p.text === "string" ? p.text : "");
      return {
        index: Number(p.index ?? 0),
        rawText: typeof p.text === "string" ? p.text : "",
        text: parsed.text,
        truncated: p.finish_reason === "length",
        finishReason: String(p.finish_reason ?? "stop"),
      };
    });

    return {
      id: String(payload.id ?? "ocr-unknown"),
      purpose: payload.purpose ?? purpose,
      pageCount: Number(payload.page_count ?? pages.length),
      pages,
      usage: payload.usage
        ? {
            inputTokens: Number(payload.usage.input_tokens ?? 0),
            outputTokens: Number(payload.usage.output_tokens ?? 0),
            totalTokens: Number(payload.usage.total_tokens ?? 0),
          }
        : null,
    };
  }

  async recognizePage(input: OcrPageInput, signal?: AbortSignal): Promise<OcrRecognition> {
    if (input.imageBytes.byteLength < 1 || input.imageBytes.byteLength > SUGGESTION_LIMITS.maxEncodedPageImageBytes) {
      throw new OcrError("input_limit");
    }
    const detected = detectFileKind(input.imageBytes);
    if (!detected || detected.mime === "application/pdf") {
      throw new OcrError("input_limit");
    }

    let imageDims: { width: number; height: number } | undefined;
    if (input.includeGeometry && detected.mime === "image/png") {
      try {
        imageDims = inspectRenderedPng(input.imageBytes);
      } catch {
        // Proceed without geometry if PNG dimension probe fails
      }
    }

    const docResult = await this.recognizeDocument(
      input.imageBytes,
      `page-${input.pageIndex}.${detected.ext}`,
      { purpose: this.#purpose, ...(signal ? { signal } : {}) },
    );

    const firstPage = docResult.pages[0];
    if (!firstPage || !firstPage.rawText.trim()) {
      return { status: "no_text", text: "", confidence: null, engine: this.engineId };
    }

    const parsed = parseDeepSeekOcrMarkup(firstPage.rawText, imageDims);
    let text = parsed.text;
    let truncated = firstPage.truncated;
    if (text.length > SUGGESTION_LIMITS.maxOcrOutputCharactersPerPage) {
      text = text.slice(0, SUGGESTION_LIMITS.maxOcrOutputCharactersPerPage);
      truncated = true;
    }

    if (!text) {
      return { status: "no_text", text: "", confidence: null, engine: this.engineId };
    }

    return {
      status: "recognized",
      text,
      confidence: truncated ? 80 : 95,
      engine: this.engineId,
      ...(truncated ? { truncated: true } : {}),
      ...(input.includeGeometry ? { geometry: parsed.geometry } : {}),
    };
  }
}
