import { OCR_ENGINE_MAX_LINE_BOXES, OCR_ENGINE_MAX_TEXT_UNITS } from "./ocr-engine.js";

/**
 * Online text recognition that an account connects itself, the way it connects an AI model: choose a service, enter address and key.
 * One request carries the image of one page. Keys stay in Core's vault; no shape in this file has a field for one.
 */
export const OCR_SERVICE_KINDS = ["paddleocr", "deepseek", "mistral", "vision_model"] as const;
export type OcrServiceKind = (typeof OCR_SERVICE_KINDS)[number];

/** What a service charges, as the researcher or the published price list states it. It is an estimate, never a bill. */
export interface OcrServicePrice { perThousandPages: number; currency: "CNY" | "USD" }

export interface OcrServiceConfig {
  name: string;
  kind: OcrServiceKind;
  baseUrl: string;
  /** Empty where the address alone decides what reads the page. */
  model: string;
  /** The AI connection whose key is used. The page then goes to the address of that connection and nowhere else. */
  providerId: string | null;
  price: OcrServicePrice | null;
}

export interface OcrServiceView extends OcrServiceConfig {
  id: string;
  /** Where the page is sent. Shown to the researcher before anything leaves the computer. */
  host: string;
  /** The address is this computer or its own network, so the page stays there. */
  local: boolean;
  hasKey: boolean;
  /** A page can be sent now. False while a needed key is missing. */
  ready: boolean;
  /** Offered because an AI connection for the same service exists. It is changed in that connection. */
  automatic: boolean;
  revision: number;
  updatedAt: string;
}

/** Why a page could not be read. Every code has its own sentence in the interface. */
export const OCR_SERVICE_FAILURES = [
  "service_missing", "service_key_missing", "service_key_rejected", "service_unpaid", "service_daily_limit", "service_address",
  "service_busy", "service_down", "service_unreachable", "service_timeout", "service_image", "service_refused", "service_reply",
] as const;
export type OcrServiceFailure = (typeof OCR_SERVICE_FAILURES)[number];

/** The next page would fail for the same reason, so a book stops here. Every other reason concerns a single page. */
const LASTING: readonly string[] = ["service_missing", "service_key_missing", "service_key_rejected", "service_unpaid", "service_daily_limit", "service_address"];
export const isOcrServiceFailure = (code: unknown): code is OcrServiceFailure => (OCR_SERVICE_FAILURES as readonly unknown[]).includes(code);
export const stopsOcrBook = (code: string): boolean => LASTING.includes(code);

/** A saved page names the kind of service that read it. The strategy names the service itself (`ocrServiceChoice`). */
export const ocrServiceEngine = (kind: OcrServiceKind): `service_${OcrServiceKind}` => `service_${kind}`;
export const isOcrServiceEngine = (engine: unknown): engine is `service_${OcrServiceKind}` =>
  OCR_SERVICE_KINDS.some(kind => engine === `service_${kind}`);

/** Everything that may have read a page saved on a desktop. Windows is assumed where an older record names nothing. */
export const WINDOWS_PAGE_ENGINE = "windows_media_ocr";
export const isDesktopPageEngine = (engine: unknown): engine is string =>
  engine === WINDOWS_PAGE_ENGINE || engine === "paddle_ppocrv6_small_local" || engine === "paddle_cyrillic_v5_local" || isOcrServiceEngine(engine);

export interface OcrServiceLine {
  text: string;
  /** Position on the submitted image, 0 to 1 from the top left. Missing when the service reports none. */
  box: { x: number; y: number; width: number; height: number } | null;
  /** The service itself marked the text as running from top to bottom. */
  vertical?: true;
}

export interface OcrServicePage {
  /** The service returned its own reading order. Otherwise the lines are sorted by their positions. */
  ordered: boolean;
  lines: OcrServiceLine[];
  truncated: boolean;
  /** The model that answered, when the service names it. */
  model: string | null;
}

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;

/**
 * Bring what a service returned into the limits of a saved page: printable text, 512 lines, 16,000 characters.
 * A box that lies partly outside the image is cut at the edge; one without an area keeps its text and loses the position.
 */
export function ocrServicePage(input: { ordered: boolean; truncated: boolean; model?: unknown;
  lines: readonly { text: string; box?: readonly [number, number, number, number] | null; vertical?: boolean }[] }): OcrServicePage {
  const lines: OcrServiceLine[] = [];
  let length = 0, truncated = input.truncated;
  for (const line of input.lines) {
    const clean = line.text.toWellFormed().replace(/\r\n?/gu, "\n").replace(CONTROL, "").replace(/[ \t]+$/gmu, "").replace(/\n{3,}/gu, "\n\n").trim();
    if (!clean) continue;
    const room = OCR_ENGINE_MAX_TEXT_UNITS - length - (lines.length ? 1 : 0);
    if (lines.length >= OCR_ENGINE_MAX_LINE_BOXES || room <= 0) { truncated = true; break; }
    const text = clean.length <= room ? clean : clean.slice(0, room).replace(/[\uD800-\uDBFF]$/u, "");
    if (text.length < clean.length) truncated = true;
    length += text.length + (lines.length ? 1 : 0);
    lines.push({ text, box: place(line.box), ...(line.vertical === true && { vertical: true as const }) });
  }
  const model = typeof input.model === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,127}$/u.test(input.model) ? input.model : null;
  return { ordered: input.ordered, lines, truncated, model };
}

function place(box: readonly [number, number, number, number] | null | undefined): OcrServiceLine["box"] {
  if (!box || !box.every(Number.isFinite)) return null;
  const cut = (value: number) => Math.max(0, Math.min(1, value));
  const x = cut(Math.min(box[0], box[2])), y = cut(Math.min(box[1], box[3]));
  const width = cut(Math.max(box[0], box[2])) - x, height = cut(Math.max(box[1], box[3])) - y;
  // Leave a hair so that rounding never moves the far edge past the image.
  return width > 1e-6 && height > 1e-6 ? { x, y, width: Math.min(width, 1 - x), height: Math.min(height, 1 - y) } : null;
}

/** Checked again where the page is saved, because it crossed a process boundary. */
export function validOcrServicePage(value: unknown): value is OcrServicePage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { ordered, lines, truncated, model } = value as Partial<OcrServicePage>;
  if (typeof ordered !== "boolean" || typeof truncated !== "boolean" || !Array.isArray(lines) || lines.length > OCR_ENGINE_MAX_LINE_BOXES ||
    (model !== null && (typeof model !== "string" || !model || model.length > 128))) return false;
  let length = 0;
  return lines.every((line: unknown) => {
    if (!line || typeof line !== "object") return false;
    const { text, box, vertical } = line as Partial<OcrServiceLine>;
    if (typeof text !== "string" || !text.trim() || !text.isWellFormed() || (vertical !== undefined && vertical !== true)) return false;
    length += text.length + 1;
    if (length > OCR_ENGINE_MAX_TEXT_UNITS + 1) return false;
    if (box === null) return true;
    if (!box || typeof box !== "object") return false;
    const { x, y, width, height } = box;
    return [x, y, width, height].every(n => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1) &&
      width > 0 && height > 0 && x + width <= 1 && y + height <= 1;
  });
}

/** Estimated charge for a number of pages, or null when the price is not known. */
export function ocrServiceCost(price: OcrServicePrice | null, pages: number): number | null {
  return price ? price.perThousandPages * Math.max(0, pages) / 1000 : null;
}
