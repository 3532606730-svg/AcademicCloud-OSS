import type { SharedReaderPageText, SharedReaderTextApi } from "./document-text-api.ts";
import type { ReaderLocalOcr } from "./local-ocr-ui.tsx";
import { hasDocumentText } from "./document-retrieval.ts";
import { OCR_PRODUCER_REVISION, unusableTextLayer } from "../../backend/src/retrieval/document-text-model.ts";
import { hasSearchableOcrPage } from "@academiccloud/compute-contracts";
import type { DesktopPageOcr } from "./desktop-host.ts";

export interface ReaderSharedText { api: SharedReaderTextApi; resourceId: string; sourceId: string }
export interface RecognizedReaderPage { page: number; text: string; origin: "ocr_machine" | "human_correction"; shared: boolean; /** Read on this computer or by a service it asked. */ device?: true; contributor?: string; geometry: unknown; rotation: number; engineId?: string; truncated?: boolean }
export const usableReaderNative = (text: string) => hasDocumentText(text) && !unusableTextLayer(text);

/** The researcher's own reading of a page. An edited text no longer fits the boxes of the machine. */
export function deviceReading(value: DesktopPageOcr, page: number): RecognizedReaderPage | null {
  if (value.state !== "ready" || value.physicalPage !== page || value.region || !hasSearchableOcrPage(value)) return null;
  const corrected = value.correctedText !== undefined, upright = new Set(value.analysis?.regions.filter(region => region.direction === "ttb").map(region => region.start));
  return { page, text: value.correctedText ?? value.text, origin: corrected ? "human_correction" : "ocr_machine", shared: false, device: true,
    rotation: value.geometry?.rotation ?? 0, truncated: !corrected && value.truncated,
    geometry: corrected || !value.geometry ? null : { ...value.geometry, lineBoxes: value.geometry.lineBoxes.map(box => upright.has(box.start) ? { ...box, vertical: true } : box) } };
}

/** An empty page needs no recognition. Looks at a small copy of what was painted. */
export function looksBlank(canvas: HTMLCanvasElement | null): boolean {
  try {
    const width = 60, height = 80, copy = document.createElement("canvas");
    copy.width = width; copy.height = height;
    const context = copy.getContext("2d", { willReadFrequently: true })!;
    context.drawImage(canvas!, 0, 0, width, height);
    const { data } = context.getImageData(0, 0, width, height);
    const light = Array.from({ length: width * height }, (_, index) => data[index * 4]! * .3 + data[index * 4 + 1]! * .59 + data[index * 4 + 2]! * .11);
    const paper = [...light].sort((a, b) => a - b)[light.length >> 1]!;
    return light.filter(value => Math.abs(value - paper) > 30).length < light.length * .002;
  } catch { return false; }
}

/** Release UI ownership promptly even when an injected transport ignores cancellation. */
function boundedRead<T>(work: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = new AbortController();
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", cancel); };
    const cancel = () => { child.abort(); cleanup(); reject(new DOMException("Cancelled", "AbortError")); };
    const timer = setTimeout(() => { child.abort(); cleanup(); reject(Object.assign(new Error("Shared text read timed out"), { code: "connection_timeout" })); }, 15_000);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) { cancel(); return; }
    void work(child.signal).then((value) => { cleanup(); resolve(value); }, (error: unknown) => { cleanup(); reject(error); });
  });
}

/** Authority remains in Core; these checks also discard a malformed or late response from a different source. */
export function matchesSharedPage(page: SharedReaderPageText, source: ReaderSharedText, physicalPage: number): boolean {
  return page.resourceId === source.resourceId && page.sourceId === source.sourceId && page.page === physicalPage
    && Number.isSafeInteger(physicalPage) && physicalPage >= 1 && physicalPage <= 1_000_000
    && ((page.origin === "ocr_machine" && page.producerRevision === OCR_PRODUCER_REVISION)
      || (page.origin === "human_correction" && page.pageTextId === page.producerRevision && typeof page.contributor === "string" && !!page.contributor.trim()))
    && typeof page.pageTextId === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(page.pageTextId)
    && typeof page.text === "string" && page.text.length <= 200_000;
}

/** Read retained data only. Corrections cannot borrow machine geometry after their text was edited. */
export function readRecognizedPage(source: ReaderSharedText, local: ReaderLocalOcr | undefined, page: number, signal: AbortSignal): Promise<RecognizedReaderPage | null> {
  return boundedRead((bounded) => retainedPage(source, local, page, bounded), signal);
}
async function retainedPage(source: ReaderSharedText, local: ReaderLocalOcr | undefined, page: number, signal: AbortSignal): Promise<RecognizedReaderPage | null> {
  if (local && local.resourceId === source.resourceId && local.sourceId === source.sourceId) {
    try {
      const results = await local.api.results({ resourceId: source.resourceId, sourceId: source.sourceId, physicalPage: page }, signal);
      signal.throwIfAborted();
      const latest = results.find((result) => result.resourceId === source.resourceId && result.sourceId === source.sourceId && result.physicalPage === page);
      if (latest) {
        const corrected = latest.correctedText !== null, text = latest.correctedText ?? latest.machine.text ?? "";
        if (corrected || hasDocumentText(text)) return { page, text, origin: corrected ? "human_correction" : "ocr_machine", shared: false,
          rotation: latest.rotation, engineId: latest.machine.provenance.engineId, truncated: latest.machine.truncated,
          geometry: corrected ? null : { imageWidth: latest.imageWidth, imageHeight: latest.imageHeight, lineBoxes: latest.machine.lineBoxes ?? [] } };
      }
    } catch { signal.throwIfAborted(); }
  }
  const { pageText } = await source.api.sharedPage({ resourceId: source.resourceId, sourceId: source.sourceId, page }, signal);
  signal.throwIfAborted();
  if (!pageText) return null;
  if (!matchesSharedPage(pageText, source, page)) throw new Error("source_changed");
  return { page, text: pageText.text, origin: pageText.origin, shared: true, rotation: 0, truncated: pageText.truncated,
    ...(pageText.origin === "human_correction" ? {geometry:null, contributor:pageText.contributor!}
      : {geometry:pageText.lineGeometry, ...(pageText.engineId && {engineId:pageText.engineId})}) };
}

export interface ReaderTextBox { start: number; end: number; x: number; y: number; width: number; height: number; /** Known only for readings on this computer. */ vertical?: boolean }
export function recognizedLineBoxes(value: Pick<RecognizedReaderPage, "text" | "geometry">): ReaderTextBox[] {
  const geometry = value.geometry;
  if (!geometry || typeof geometry !== "object" || !("lineBoxes" in geometry) || !Array.isArray(geometry.lineBoxes)
    || geometry.lineBoxes.length > 2000) return [];
  let previous = 0;
  for (const box of geometry.lineBoxes) {
    if (!box || typeof box !== "object" || !Number.isSafeInteger(box.start) || !Number.isSafeInteger(box.end)
      || box.start < previous || box.end <= box.start || box.end > value.text.length
      || ![box.x, box.y, box.width, box.height].every((n) => typeof n === "number" && Number.isFinite(n))
      || box.x < 0 || box.y < 0 || box.width <= 0 || box.height <= 0 || box.x + box.width > 1.000001 || box.y + box.height > 1.000001) return [];
    previous = box.end;
  }
  return geometry.lineBoxes as ReaderTextBox[];
}

export function recognizedFrameStyle(dimensions: { imageWidth?: number; imageHeight?: number }, width: number, height: number, rotation: number) {
  if (![0, 90, 180, 270].includes(rotation) || !(width > 0 && height > 0)) return null;
  const baseWidth = rotation % 180 ? height : width, baseHeight = rotation % 180 ? width : height;
  if (dimensions.imageWidth && dimensions.imageHeight
    && Math.abs((dimensions.imageWidth / dimensions.imageHeight) / (baseWidth / baseHeight) - 1) > .03) return null;
  return { width: baseWidth, height: baseHeight, transformOrigin: "0 0",
    transform: rotation === 90 ? `translate(${width}px, 0) rotate(90deg)`
      : rotation === 180 ? `translate(${width}px, ${height}px) rotate(180deg)`
      : rotation === 270 ? `translate(0, ${height}px) rotate(270deg)` : "none" };
}

/** Positions come only from retained OCR boxes. Without usable boxes the Reader offers plain text instead. */
export function recognizedTextLayer(value: RecognizedReaderPage, width: number, height: number, rotation: number): HTMLDivElement | null {
  const boxes = recognizedLineBoxes(value);
  if (!boxes.length) return null;
  const style = recognizedFrameStyle(value.geometry as { imageWidth?: number; imageHeight?: number }, width, height, rotation);
  if (!style) return null;
  const { width: baseWidth, height: baseHeight } = style;
  const layer = document.createElement("div");
  layer.className = "pdf-reader__text textLayer pdf-reader__recognized";
  layer.dataset.origin = value.origin;
  Object.assign(layer.style, style, { width: `${baseWidth}px`, height: `${baseHeight}px` });
  const context = document.createElement("canvas").getContext("2d");
  for (const box of boxes) {
    const span = document.createElement("span"), text = value.text.slice(box.start, box.end);
    const boxWidth = box.width * baseWidth, boxHeight = box.height * baseHeight;
    // Services often return whole paragraphs. Their text is set over the area it came from, line by line.
    const letters = [...text].reduce((sum, letter) => sum + (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uff60]/u.test(letter) ? 1 : .5), 0);
    const type = Math.sqrt(boxWidth * boxHeight / Math.max(1, letters * 1.5));
    if (Math.min(boxWidth, boxHeight) > type * 2.4) {
      span.textContent = text; span.dir = "auto";
      Object.assign(span.style, { left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${boxWidth}px`, height: `${boxHeight}px`,
        fontSize: `${type * .97}px`, lineHeight: "1.5", whiteSpace: "pre-wrap", overflow: "hidden", overflowWrap: "anywhere" });
      if (box.vertical) { span.style.writingMode = "vertical-rl"; span.style.textOrientation = "mixed"; }
      layer.append(span, document.createTextNode("\n"));
      continue;
    }
    const vertical = boxHeight > boxWidth * 2;
    const size = Math.max(1, (vertical ? boxWidth : boxHeight) * .9);
    span.textContent = text; span.dir = "auto";
    span.style.left = `${box.x * 100}%`; span.style.top = `${box.y * 100}%`;
    span.style.fontSize = `${size}px`; span.style.lineHeight = "1";
    if (vertical) {
      span.style.writingMode = /\p{Script=Mongolian}/u.test(text) ? "vertical-lr" : "vertical-rl";
      span.style.textOrientation = "mixed";
    } else if (context) {
      context.font = `${size}px "Segoe UI", "Microsoft YaHei", sans-serif`;
      const measured = context.measureText(text).width;
      if (measured > 0) span.style.transform = `scaleX(${box.width * baseWidth / measured})`;
    }
    layer.append(span, document.createTextNode("\n"));
  }
  return layer;
}
