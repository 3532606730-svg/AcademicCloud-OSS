/** Engine descriptors and explicit operator selection for single-engine workers. */
import { OcrError, type OcrAdapter } from "./ocr.js";
import { DeepSeekNativeOcrAdapter, type DeepSeekOcrPurpose } from "./deepseek-ocr.js";
import { createKrakenOcrFromEnv } from "./kraken-ocr.js";
import { VisionLlmOcrAdapter } from "./vision-llm-ocr.js";

export type OcrEngineFamily = "tesseract" | "paddle_local" | "deepseek_ocr" | "baidu_ppocrv6" | "vision_llm" | "kraken_http";

export interface OcrEngineDescriptor {
  readonly id: OcrEngineFamily;
  readonly label: string;
  readonly scripts: readonly string[];
  readonly localOnly: boolean;
  readonly requiresExplicitOptIn: boolean;
}

export const REGISTERED_OCR_ENGINES: readonly OcrEngineDescriptor[] = [
  {
    id: "tesseract",
    label: "Tesseract 5.5 (Local Fast)",
    scripts: ["chi_sim", "chi_tra", "eng"],
    localOnly: true,
    requiresExplicitOptIn: false,
  },
  {
    id: "paddle_local",
    label: "PaddleOCR (Local High-Accuracy CJK)",
    scripts: ["chi_sim", "chi_tra", "eng", "jpn"],
    localOnly: true,
    requiresExplicitOptIn: false,
  },
  {
    id: "deepseek_ocr",
    label: "DeepSeek Official Native OCR API (/v1/tools/ocr)",
    scripts: ["chi_sim", "chi_tra", "eng", "jpn", "mon", "rus", "ara"],
    localOnly: false,
    requiresExplicitOptIn: true,
  },
  {
    id: "vision_llm",
    label: "Vision-LLM OCR (DeepSeek Flash Vision / PaddleOCR-VL / Local vLLM)",
    scripts: ["chi_sim", "chi_tra", "eng", "mon", "jpn", "rus", "ara"],
    localOnly: false,
    requiresExplicitOptIn: true,
  },
  {
    id: "baidu_ppocrv6",
    label: "Baidu PP-OCRv6 Cloud",
    scripts: ["chi_sim", "chi_tra", "eng"],
    localOnly: false,
    requiresExplicitOptIn: true,
  },
  {
    id: "kraken_http",
    label: "Kraken Historical / Vertical Script Bridge",
    scripts: ["mon", "ara", "syr", "lat"],
    localOnly: true,
    requiresExplicitOptIn: true,
  },
];

/** A credential or low-quality page does not grant permission to send that page off-device. */
export function createConfiguredOcrAdapter(
  env: NodeJS.ProcessEnv,
  createDefaultLocal: () => OcrAdapter,
): OcrAdapter {
  const mode = (env.AC_OCR_ENGINE ?? "").trim().toLowerCase();
  if (mode === "deepseek_ocr") {
    const apiKey = (env.AC_DEEPSEEK_OCR_API_KEY ?? env.DEEPSEEK_API_KEY ?? "").trim();
    if (!apiKey) throw new OcrError("engine_unavailable");
    const baseUrl = env.AC_DEEPSEEK_OCR_BASE_URL?.trim();
    const purpose: DeepSeekOcrPurpose = env.AC_DEEPSEEK_OCR_PURPOSE?.trim() === "rich_layout_recognition"
      ? "rich_layout_recognition" : "text_recognition";
    return new DeepSeekNativeOcrAdapter({ apiKey, purpose, ...(baseUrl ? { baseUrl } : {}) });
  }

  if (mode === "vision_llm") {
    const baseUrl = env.AC_VISION_OCR_BASE_URL?.trim();
    const model = env.AC_VISION_OCR_MODEL?.trim();
    if (!baseUrl || !model) throw new OcrError("engine_unavailable");
    const apiKey = env.AC_VISION_OCR_API_KEY?.trim();
    return new VisionLlmOcrAdapter({ baseUrl, model, ...(apiKey ? { apiKey } : {}) });
  }

  if (mode === "kraken_http") {
    return createKrakenOcrFromEnv(env);
  }

  return createDefaultLocal();
}
