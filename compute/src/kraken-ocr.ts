/**
 * E1 Loopback-Only Kraken Historical / Vertical Script HTTP Bridge (implements OcrAdapter).
 * Targets Traditional Mongolian (vertical left-to-right), Arabic/Syriac, and archival manuscripts
 * served by a local Kraken recognition daemon on 127.0.0.1 / localhost / [::1].
 *
 * Security & Privacy:
 * - Strictly loopback-only: refuses every non-loopback host so pages never leave the user's device.
 * - Image bytes stay in-memory only, validated against PNG/JPEG magic bytes and bounded at 12 MiB.
 * - Preserves Classical Mongolian Unicode (U+1800..U+18AF, FVS U+180B..U+180F, MVS U+180E, NNBSP U+202F).
 */
import type { OcrEngineLineBox } from "@academiccloud/compute-contracts";
import { OcrError, type OcrAdapter, type OcrPageInput, type OcrRecognition } from "./ocr.js";
import type { OcrLineGeometry } from "./ocr-geometry.js";
import { orderOcrText, type OcrReadingOrder } from "./ocr-reading-order.js";

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 65_536;
const MAX_LINES = 2_000;
const DEFAULT_TIMEOUT_MS = 90_000;

export interface KrakenHttpOcrConfig {
  readonly baseUrl: string;
  readonly model: string;
  readonly readingOrder?: OcrReadingOrder;
  readonly timeoutMs?: number;
}

interface KrakenLineResponse {
  text: unknown;
  bbox?: unknown;
  confidence?: unknown;
}

interface KrakenBridgeResponse {
  lines?: unknown;
  text?: unknown;
  imageWidth?: unknown;
  imageHeight?: unknown;
  confidence?: unknown;
}

function detectImageMime(bytes: Uint8Array): "image/png" | "image/jpeg" | null {
  if (bytes.length < 8) return null;
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  return null;
}

function normalizeLoopbackEndpoint(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new OcrError("engine_unavailable");
  }
  const host = url.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (!isLoopback || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new OcrError("engine_unavailable");
  }
  const cleanPath = url.pathname.replace(/\/+$/u, "");
  url.pathname = cleanPath.endsWith("/recognize") ? cleanPath : `${cleanPath}/recognize`;
  return url.toString();
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function parseReadingOrder(value: string | undefined): OcrReadingOrder {
  const normalized = (value ?? "").trim().toLowerCase();
  if (normalized === "horizontal" || normalized === "vertical_rl" || normalized === "vertical_lr" || normalized === "legacy_chinese") {
    return normalized;
  }
  return "vertical_lr";
}

/** Preserve Mongolian shaping selectors (FVS/MVS/NNBSP) while removing unsafe control chars. */
function preserveScriptText(raw: string): string {
  return raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "").normalize("NFC");
}

export class KrakenHttpOcrAdapter implements OcrAdapter {
  readonly #endpoint: string;
  readonly #model: string;
  readonly #engineId: string;
  readonly #readingOrder: OcrReadingOrder;
  readonly #timeoutMs: number;

  constructor(config: KrakenHttpOcrConfig) {
    this.#endpoint = normalizeLoopbackEndpoint(config.baseUrl);
    this.#model = config.model.trim();
    if (!this.#model || this.#model.length > 128) throw new OcrError("engine_unavailable");
    const safeModel = this.#model.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 64);
    this.#engineId = `academiccloud-kraken-http-v1/${safeModel}`;
    this.#readingOrder = config.readingOrder ?? "vertical_lr";
    this.#timeoutMs = Math.max(5_000, Math.min(300_000, config.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  }

  async recognizePage(input: OcrPageInput, signal?: AbortSignal): Promise<OcrRecognition> {
    if (signal?.aborted) throw new OcrError("aborted");
    if (input.imageBytes.byteLength === 0 || input.imageBytes.byteLength > MAX_IMAGE_BYTES) {
      throw new OcrError("input_limit");
    }
    const mime = detectImageMime(input.imageBytes);
    if (!mime) throw new OcrError("input_limit");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new OcrError("timeout")), this.#timeoutMs);
    timer.unref?.();
    const onAbort = () => controller.abort(new OcrError("aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const response = await fetch(this.#endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        redirect: "error",
        signal: controller.signal,
        body: JSON.stringify({
          model: this.#model,
          mimeType: mime,
          imageBase64: Buffer.from(input.imageBytes).toString("base64"),
          readingOrder: this.#readingOrder,
          includeGeometry: Boolean(input.includeGeometry),
        }),
      });
      if (!response.ok) {
        throw new OcrError(response.status === 404 || response.status === 503 ? "engine_unavailable" : "engine_failure");
      }
      const payload = (await response.json()) as KrakenBridgeResponse;
      if (typeof payload !== "object" || payload === null) throw new OcrError("engine_failure");

      const imageWidth = typeof payload.imageWidth === "number" && payload.imageWidth > 0 ? Math.round(payload.imageWidth) : 0;
      const imageHeight = typeof payload.imageHeight === "number" && payload.imageHeight > 0 ? Math.round(payload.imageHeight) : 0;

      if (Array.isArray(payload.lines)) {
        const lineEntries = payload.lines.slice(0, MAX_LINES) as KrakenLineResponse[];
        const boxes: OcrEngineLineBox[] = [];
        const scores: number[] = [];
        let joined = "";
        let truncated = payload.lines.length > MAX_LINES;
        let allHaveBoxes = imageWidth > 0 && imageHeight > 0 && lineEntries.length > 0;

        for (const entry of lineEntries) {
          if (typeof entry !== "object" || entry === null || typeof entry.text !== "string") continue;
          const cleaned = preserveScriptText(entry.text).replace(/\r?\n/gu, " ").trim();
          if (!cleaned) continue;
          if (joined.length + cleaned.length + 1 > MAX_OUTPUT_CHARS) {
            truncated = true;
            break;
          }
          if (joined) joined += "\n";
          const start = joined.length;
          joined += cleaned;
          const end = joined.length;
          if (typeof entry.confidence === "number" && Number.isFinite(entry.confidence)) {
            scores.push(entry.confidence <= 1 ? entry.confidence * 100 : entry.confidence);
          }
          if (
            allHaveBoxes
            && Array.isArray(entry.bbox)
            && entry.bbox.length === 4
            && entry.bbox.every((n) => typeof n === "number" && Number.isFinite(n))
          ) {
            const [rawX0, rawY0, rawX1, rawY1] = entry.bbox as [number, number, number, number];
            const normalized = rawX1 <= 1.001 && rawY1 <= 1.001 && rawX0 >= 0 && rawY0 >= 0;
            const x = clamp01(normalized ? rawX0 : rawX0 / imageWidth);
            const y = clamp01(normalized ? rawY0 : rawY0 / imageHeight);
            const width = clamp01(normalized ? rawX1 - rawX0 : (rawX1 - rawX0) / imageWidth);
            const height = clamp01(normalized ? rawY1 - rawY0 : (rawY1 - rawY0) / imageHeight);
            if (width > 0 && height > 0) {
              boxes.push({ start, end, x, y, width, height });
            } else {
              allHaveBoxes = false;
            }
          } else {
            allHaveBoxes = false;
          }
        }

        if (!joined) {
          return {
            status: "no_text",
            text: "",
            confidence: null,
            engine: this.#engineId,
            ...(input.includeGeometry ? { geometry: { status: "unavailable" } } : {}),
          };
        }

        const rawGeometry: OcrLineGeometry = allHaveBoxes && boxes.length > 0
          ? { status: "available", imageWidth, imageHeight, lineBoxes: boxes }
          : { status: "unavailable" };
        const ordered = orderOcrText(joined, rawGeometry, this.#readingOrder);
        const avgConfidence = scores.length
          ? Math.max(0, Math.min(100, Math.round(scores.reduce((sum, s) => sum + s, 0) / scores.length)))
          : null;
        return {
          status: avgConfidence !== null && avgConfidence < 45 ? "low_confidence" : "recognized",
          text: ordered.text,
          confidence: avgConfidence,
          engine: this.#engineId,
          ...(truncated ? { truncated: true } : {}),
          ...(input.includeGeometry ? { geometry: ordered.geometry } : {}),
        };
      }

      if (typeof payload.text === "string") {
        const cleaned = preserveScriptText(payload.text).trim();
        const truncated = cleaned.length > MAX_OUTPUT_CHARS;
        const text = truncated ? cleaned.slice(0, MAX_OUTPUT_CHARS) : cleaned;
        const conf = typeof payload.confidence === "number" && Number.isFinite(payload.confidence)
          ? Math.max(0, Math.min(100, Math.round(payload.confidence <= 1 ? payload.confidence * 100 : payload.confidence)))
          : null;
        return {
          status: !text ? "no_text" : conf !== null && conf < 45 ? "low_confidence" : "recognized",
          text,
          confidence: text ? conf : null,
          engine: this.#engineId,
          ...(truncated ? { truncated: true } : {}),
          ...(input.includeGeometry ? { geometry: { status: "unavailable" } } : {}),
        };
      }

      throw new OcrError("engine_failure");
    } catch (error) {
      if (error instanceof OcrError) throw error;
      if (controller.signal.aborted) {
        const reason = controller.signal.reason;
        throw reason instanceof OcrError ? reason : new OcrError("aborted");
      }
      throw new OcrError("engine_unavailable");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

export function createKrakenOcrFromEnv(env: NodeJS.ProcessEnv): KrakenHttpOcrAdapter {
  const baseUrl = (env.AC_KRAKEN_OCR_URL ?? "").trim();
  const model = (env.AC_KRAKEN_OCR_MODEL ?? "").trim();
  if (!baseUrl || !model) throw new OcrError("engine_unavailable");
  return new KrakenHttpOcrAdapter({
    baseUrl,
    model,
    readingOrder: parseReadingOrder(env.AC_KRAKEN_READING_ORDER),
  });
}
