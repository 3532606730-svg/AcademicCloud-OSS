import { open, type FileHandle } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { parentPort } from "node:worker_threads";
import { createCanvas, type Canvas } from "@napi-rs/canvas";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import { LOCAL_OCR_LIMITS, LOCAL_OCR_BOOK_LIMITS, validReaderOcrRegion, type ReaderOcrRegion } from "@academiccloud/compute-contracts";
import { localPdfAssetOptions } from './local-pdf-assets.js';
import { destroyLoadingTask, PdfRangeTransport, pdfRangeAccessPolicy, withTimeout } from './pdf-text.js';
import { SUGGESTION_LIMITS, type PdfRangeSource } from './suggestion.js';
export * as readingOrder from "./ocr-reading-order.js";

const CHUNK = 1024 * 1024;
const MAX_SOURCE = 1024 * 1024 * 1024;
const ATTEMPTS = 5;
const FALLBACK_PIXELS = 400_000;
async function readRange(file: FileHandle, begin: number, end: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(end - begin);
  let offset = 0;
  while (offset < bytes.length) {
    const read = await file.read(bytes, offset, bytes.length - offset, begin + offset);
    if (read.bytesRead < 1) throw Error('invalid_source');
    offset += read.bytesRead;
  }
  return bytes;
}

// Keep every selected pixel upright and in order. The selection specifies
// the detected or manually adjusted cell count for one vertical column.
export function horizontalCellStrip(source: Canvas, cells: number) {
  if (source.height < cells) throw Object.assign(Error('invalid_input'), {code:'invalid_input'});
  const margin = 20, gap = 8;
  const cellHeight = Math.ceil(source.height / cells);
  const width = 2 * margin + cells * source.width + (cells - 1) * gap;
  const height = cellHeight + 2 * margin;
  const scale = Math.min(1, LOCAL_OCR_LIMITS.maxWidth / width, LOCAL_OCR_LIMITS.maxHeight / height,
    Math.sqrt(LOCAL_OCR_LIMITS.maxPixels / (width * height)));
  const strip = createCanvas(Math.max(1,Math.floor(width*scale)),Math.max(1,Math.floor(height*scale)));
  const context = strip.getContext('2d');
  context.fillStyle = 'white';
  context.fillRect(0,0,strip.width,strip.height);
  context.scale(scale,scale);
  for (let i=0; i<cells; i++) {
    const top=Math.round(source.height*i/cells), bottom=Math.round(source.height*(i+1)/cells);
    context.drawImage(source,0,top,source.width,bottom-top,margin+i*(source.width+gap),margin,source.width,bottom-top);
  }
  return strip;
}

/** CPU PDF decoding/rendering is isolated from the connector's network heartbeat loop. */
export class LocalBookPdfDocument {
  private file: FileHandle | undefined;
  private loading: ReturnType<typeof getDocument> | undefined;
  private document: PDFDocumentProxy | undefined;
  private range: PdfRangeTransport | undefined;
  async open(path: string, size: number): Promise<number> {
    if (this.file || !isAbsolute(path) || /[\x00\r\n]/u.test(path) || !Number.isSafeInteger(size) || size < 5 || size > MAX_SOURCE) throw Error('invalid_source');
    this.file = await open(path, 'r');
    if ((await this.file.stat()).size !== size) throw Error('invalid_source');
    const prefix = await readRange(this.file, 0, 5);
    if (new TextDecoder('ascii').decode(prefix.subarray(0, 5)) !== '%PDF-') throw Error('invalid_source');
    // PDF.js' Node file stream supplies range chunks from this verified private
    // file. A URL from a grant never reaches the decoder or this worker.
    this.loading = getDocument({ url: pathToFileURL(path).href, rangeChunkSize: CHUNK,
      ...await localPdfAssetOptions(),
      disableAutoFetch: true, disableStream: true, enableXfa: false, isImageDecoderSupported: false,
      isOffscreenCanvasSupported: false, stopAtErrors: true, verbosity: 0 });
    this.document = await this.loading.promise;
    if (!Number.isSafeInteger(this.document.numPages) || this.document.numPages < 1 || this.document.numPages > LOCAL_OCR_BOOK_LIMITS.maxPhysicalPages) throw Error('invalid_source');
    return this.document.numPages;
  }
  async openRange(source: PdfRangeSource, signal: AbortSignal, scope: "book" | "page" = "book"): Promise<number> {
    if (this.loading || source.length < 5 || source.length > MAX_SOURCE) throw Error('invalid_source');
    pdfRangeAccessPolicy(source.length, SUGGESTION_LIMITS);
    const prefix = await withTimeout(source.read(0, Math.min(source.length, SUGGESTION_LIMITS.rangeChunkBytes), signal), null, signal);
    if (new TextDecoder('ascii').decode(prefix.subarray(0, 5)) !== '%PDF-') throw Error('invalid_source');
    this.range = new PdfRangeTransport(source, SUGGESTION_LIMITS, signal, prefix);
    this.loading = getDocument({ range: this.range, rangeChunkSize: SUGGESTION_LIMITS.rangeChunkBytes,
      ...await localPdfAssetOptions(),
      disableAutoFetch: true, disableStream: true, enableXfa: false, isImageDecoderSupported: false,
      isOffscreenCanvasSupported: false, stopAtErrors: true, verbosity: 0 });
    this.document = await withTimeout(this.loading.promise, null, signal);
    const pageLimit = scope === "page" ? 1_000_000 : LOCAL_OCR_BOOK_LIMITS.maxPhysicalPages;
    if (!Number.isSafeInteger(this.document.numPages) || this.document.numPages < 1 || this.document.numPages > pageLimit) throw Error('invalid_source');
    return this.document.numPages;
  }
  async capture(physicalPage: number, signal?: AbortSignal, region?: ReaderOcrRegion, gaps?: ReaderOcrRegion[]): Promise<{ image: Uint8Array; imageWidth: number; imageHeight: number; rotation: 0 | 90 | 180 | 270; renderMs: number }> {
    if (!this.document || !Number.isSafeInteger(physicalPage) || physicalPage < 1 || physicalPage > this.document.numPages) throw Error('invalid_page');
    if (region !== undefined && !validReaderOcrRegion(region)) throw Error('invalid_region');
    if (gaps && (region || gaps.length === 0 || gaps.length > 10 || gaps.some(gap => !validReaderOcrRegion(gap) || gap.length !== 4))) throw Error("invalid_region");
    const started = performance.now();
    let page: PDFPageProxy | undefined;
    const canvas = createCanvas(1, 1);
    try {
      page = await withTimeout(this.document.getPage(physicalPage), null, signal);
      const rotation = page.rotate;
      if (![0, 90, 180, 270].includes(rotation)) throw Error('invalid_page');
      const original = page.getViewport({ scale: 1, rotation });
      if (!Number.isFinite(original.width) || !Number.isFinite(original.height) || original.width <= 0 || original.height <= 0) throw Error('invalid_page');
      let scale = Math.min(LOCAL_OCR_LIMITS.maxWidth / original.width, LOCAL_OCR_LIMITS.maxHeight / original.height,
        Math.sqrt(LOCAL_OCR_LIMITS.maxPixels / (original.width * original.height)));
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        canvas.width = 1; canvas.height = 1;
        const fullWidth = Math.max(1, Math.floor(original.width * scale));
        const fullHeight = Math.max(1, Math.floor(original.height * scale));
        const left = region ? Math.floor(fullWidth * region[0] / 10000) : 0;
        const top = region ? Math.floor(fullHeight * region[1] / 10000) : 0;
        const imageWidth = region ? Math.ceil(fullWidth * region[2] / 10000) - left : fullWidth;
        const imageHeight = region ? Math.ceil(fullHeight * region[3] / 10000) - top : fullHeight;
        canvas.width = imageWidth; canvas.height = imageHeight;
        const render = page.render({ canvas: canvas as never, canvasContext: canvas.getContext('2d') as never,
          ...(region && { transform: [1,0,0,1,-left,-top] }),
          viewport: page.getViewport({ scale, rotation }), background: 'rgb(255,255,255)' });
        try { await withTimeout(render.promise, null, signal); }
        catch (error) { render.cancel(); throw error; }
        if (gaps) {
          // Keep the full-page coordinate system so all review line boxes
          // remain on the original. Only the uncovered strips retain ink.
          const context = canvas.getContext("2d");
          context.beginPath();
          for (const [left, top, right, bottom] of gaps) {
            context.rect(fullWidth * left / 10000, fullHeight * top / 10000,
              fullWidth * (right - left) / 10000, fullHeight * (bottom - top) / 10000);
          }
          context.globalCompositeOperation = "destination-in";
          context.fill();
          context.globalCompositeOperation = "destination-over";
          context.fillStyle = "white";
          context.fillRect(0, 0, fullWidth, fullHeight);
          context.globalCompositeOperation = "source-over";
        }
        const input = region?.[4] ? horizontalCellStrip(canvas,region[4]) : canvas;
        let image: Buffer | undefined = input.toBuffer('image/png');
        const rasterWidth = input.width, rasterHeight = input.height;
        if (input !== canvas) { input.width=1; input.height=1; }
        canvas.width = 1; canvas.height = 1;
        if (image.byteLength <= LOCAL_OCR_LIMITS.maxImageBytes) return { image: new Uint8Array(image), imageWidth:rasterWidth, imageHeight:rasterHeight,
          rotation: rotation as 0 | 90 | 180 | 270, renderMs: performance.now() - started };
        const encoded = image.byteLength; image = undefined;
        if (attempt === ATTEMPTS - 1) throw Error('invalid_frame');
        const next = scale * Math.min(0.85, Math.sqrt(LOCAL_OCR_LIMITS.maxImageBytes / encoded) * 0.9);
        scale = attempt === ATTEMPTS - 2 ? Math.min(next, Math.sqrt(FALLBACK_PIXELS / (original.width * original.height))) : next;
      }
      throw Error('invalid_frame');
    } finally { canvas.width = 1; canvas.height = 1; page?.cleanup(); }
  }
  async close(): Promise<void> {
    this.range?.dispose();
    try { if (this.loading && !this.loading.destroyed) await destroyLoadingTask(this.loading); }
    finally { await this.file?.close(); this.file = undefined; this.document = undefined; }
  }
}

if (parentPort) {
  const port = parentPort, document = new LocalBookPdfDocument();
  let active = false;
  port.on('message', (value: unknown) => {
    const v = value as { id?: unknown; type?: unknown; path?: unknown; size?: unknown; physicalPage?: unknown };
    if (!v || typeof v !== 'object' || !Number.isSafeInteger(v.id) || active) { port.postMessage({ id: v?.id, error: true }); return; }
    active = true;
    void (async () => {
      try {
        if (v.type === 'open' && typeof v.path === 'string' && typeof v.size === 'number') port.postMessage({ id: v.id, pageCount: await document.open(v.path, v.size) });
        else if (v.type === 'page' && typeof v.physicalPage === 'number') {
          const frame = await document.capture(v.physicalPage);
          port.postMessage({ id: v.id, frame }, [frame.image.buffer as ArrayBuffer]);
        } else throw Error('invalid_request');
      } catch { port.postMessage({ id: v.id, error: true }); }
      finally { active = false; }
    })();
  });
}
