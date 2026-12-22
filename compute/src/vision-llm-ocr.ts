/**
 * Q3 Pluggable OpenAI-Compatible Vision-LLM OCR Adapter (implements OcrAdapter).
 * Compatible with DeepSeek OCR / Vision API, Qwen-VL, GPT-4o, and self-hosted local
 * PaddleOCR-VL / MinerU / vLLM / Ollama OpenAI-compatible vision endpoints.
 *
 * Security & Privacy:
 * - HTTPS required for remote endpoints; http:// allowed strictly on loopback (127.0.0.1 / localhost).
 * - Image bytes stay in-memory only, validated against PNG/JPEG magic bytes and bounded at 12 MiB.
 * - Never leaks API keys or full endpoint URLs in OcrError codes.
 */
import { OcrError, type OcrAdapter, type OcrPageInput, type OcrRecognition } from "./ocr.js";
import { assessOcrQuality, normalizeScholarlyOcrText } from "./ocr-quality.js";

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 65_536;
const DEFAULT_TIMEOUT_MS = 90_000;

export interface VisionLlmOcrConfig {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string | null;
  readonly engineLabel?: string;
  readonly timeoutMs?: number;
  readonly extraPrompt?: string;
}

const SCHOLARLY_OCR_SYSTEM_PROMPT = [
  "You are a precision scholarly OCR transcription engine for historical and academic documents.",
  "Transcribe every readable character on the page accurately in natural reading order.",
  "Preserve original scripts and orthography exactly: keep Traditional Chinese as Traditional, Simplified as Simplified, Classical Mongolian Unicode (U+1800..U+18AF), Japanese, Latin, Cyrillic, and diacritics.",
  "Do NOT translate, paraphrase, modernize characters, summarize, or add commentary.",
  "Output ONLY the transcribed page text (or an empty response if the page has no readable text).",
].join(" ");

function detectImageMime(bytes: Uint8Array): "image/png" | "image/jpeg" | null {
  if (bytes.length < 8) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  return null;
}

function normalizeEndpoint(baseUrl: string): string {
  const url = new URL(baseUrl);
  const isLoopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
    throw new Error("Vision OCR endpoint must use https:// (http:// allowed only on loopback)");
  }
  const cleanPath = url.pathname.replace(/\/+$/u, "");
  url.pathname = cleanPath.endsWith("/chat/completions")
    ? cleanPath
    : cleanPath.endsWith("/v1")
      ? `${cleanPath}/chat/completions`
      : `${cleanPath}/v1/chat/completions`;
  return url.toString();
}

export class VisionLlmOcrAdapter implements OcrAdapter {
  readonly #endpoint: string;
  readonly #model: string;
  readonly #apiKey: string | null;
  readonly #engineId: string;
  readonly #timeoutMs: number;
  readonly #prompt: string;

  constructor(config: VisionLlmOcrConfig) {
    this.#endpoint = normalizeEndpoint(config.baseUrl);
    this.#model = config.model.trim();
    if (!this.#model) throw new Error("Vision OCR requires a non-empty model id");
    this.#apiKey = config.apiKey?.trim() || null;
    const safeLabel = (config.engineLabel ?? this.#model).replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 64);
    this.#engineId = `academiccloud-vision-ocr-v1/${safeLabel}`;
    this.#timeoutMs = Math.max(5_000, Math.min(300_000, config.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    this.#prompt = config.extraPrompt?.trim()
      ? `${SCHOLARLY_OCR_SYSTEM_PROMPT} ${config.extraPrompt.trim()}`
      : SCHOLARLY_OCR_SYSTEM_PROMPT;
  }

  async recognizePage(input: OcrPageInput, signal?: AbortSignal): Promise<OcrRecognition> {
    if (signal?.aborted) throw new OcrError("aborted");
    if (input.imageBytes.byteLength === 0 || input.imageBytes.byteLength > MAX_IMAGE_BYTES) {
      throw new OcrError("input_limit");
    }
    const mime = detectImageMime(input.imageBytes);
    if (!mime) throw new OcrError("input_limit");

    const base64 = Buffer.from(input.imageBytes).toString("base64");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new OcrError("timeout")), this.#timeoutMs);
    timer.unref?.();

    const onExternalAbort = () => controller.abort(new OcrError("aborted"));
    signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (this.#apiKey) headers.authorization = `Bearer ${this.#apiKey}`;

      const response = await fetch(this.#endpoint, {
        method: "POST",
        headers,
        redirect: "error",
        signal: controller.signal,
        body: JSON.stringify({
          model: this.#model,
          temperature: 0,
          messages: [
            { role: "system", content: this.#prompt },
            {
              role: "user",
              content: [
                { type: "text", text: `Transcribe page ${input.pageIndex + 1} faithfully.` },
                { type: "image_url", image_url: { url: `data:${mime};base64,${base64}` } },
              ],
            },
          ],
        }),
      });

      if (response.status === 401 || response.status === 403 || response.status === 429 || response.status >= 500) {
        throw new OcrError("engine_unavailable");
      }
      if (!response.ok) {
        throw new OcrError("engine_failure");
      }

      const payload = (await response.json()) as {
        choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }>;
      };
      const rawContent = payload.choices?.[0]?.message?.content;
      const rawText =
        typeof rawContent === "string"
          ? rawContent
          : Array.isArray(rawContent)
            ? rawContent.map((part) => (typeof part.text === "string" ? part.text : "")).join("\n")
            : "";

      let text = normalizeScholarlyOcrText(rawText);
      let truncated = false;
      if (text.length > MAX_OUTPUT_CHARS) {
        text = text.slice(0, MAX_OUTPUT_CHARS);
        truncated = true;
      }

      if (!text) {
        return {
          status: "no_text",
          text: "",
          confidence: null,
          engine: this.#engineId,
        };
      }

      const quality = assessOcrQuality({ text, confidence: null, truncated });
      return {
        status: quality.grade === "low" ? "low_confidence" : "recognized",
        text,
        confidence: quality.score,
        engine: this.#engineId,
        ...(truncated ? { truncated: true } : {}),
      };
    } catch (error: unknown) {
      if (error instanceof OcrError) throw error;
      if (signal?.aborted) throw new OcrError("aborted");
      if (controller.signal.aborted) {
        throw controller.signal.reason instanceof OcrError ? controller.signal.reason : new OcrError("timeout");
      }
      throw new OcrError("engine_unavailable");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onExternalAbort);
    }
  }
}
