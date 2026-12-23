import type { PDFDocumentLoadingTask, PDFWorker, RenderTask } from "pdfjs-dist";
import type { AcademicCloudApi } from "./api.ts";
import { desktopHost, desktopLocalPdf } from "./desktop-host.ts";
import { requestDeviceOriginal, type OpenedDeviceOriginal } from "./device-original-access.ts";
import { localPdfTransport, type LocalPdfSource } from "./local-pdf-transport.ts";
import { loadPdfEngine, pdfDocumentOptions } from "./pdf-engine.ts";
import { readRemotePdfRange } from "./remote-pdf-transport.ts";
import { authorizeResourceOriginal } from "./resource-original.ts";
import type { WorkspaceResource } from "./workspace-api.ts";

// A cover is optional; never download a whole monograph to build the bookshelf. A file on this computer costs no traffic.
const BYTE_LIMIT = 8 * 1024 * 1024, DEVICE_BYTE_LIMIT = 96 * 1024 * 1024;

export async function renderBookCover(api: AcademicCloudApi, resource: WorkspaceResource, parent: AbortSignal) {
  const control = new AbortController();
  const signal = AbortSignal.any([parent, control.signal]);
  let timeout = window.setTimeout(() => control.abort(), 15_000);
  let releaseOriginal: (() => Promise<void>) | undefined;
  let loading: PDFDocumentLoadingTask | undefined;
  let worker: PDFWorker | undefined;
  let render: RenderTask | undefined;
  let canvas: HTMLCanvasElement | undefined;
  const stopped = Promise.withResolvers<never>();
  void stopped.promise.catch(() => {});
  const abort = () => { render?.cancel(); stopped.reject(signal.reason); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const { resourceId, sourceId, libraryId } = resource;
    const host = desktopHost();
    let file: LocalPdfSource | undefined;
    if (host?.localCore && host.originals) {
      const cache = host.originals;
      const opened = await requestDeviceOriginal<OpenedDeviceOriginal>(host.localCore, "open", { source: { resourceId, sourceId, libraryId } }).catch(() => null);
      if (opened) {
        releaseOriginal = () => cache.release(opened.original.handle);
        if (opened.source.resourceId !== resourceId || opened.source.sourceId !== sourceId || opened.source.libraryId !== libraryId) throw new Error("Source changed");
        file = desktopLocalPdf(opened.original, cache);
        clearTimeout(timeout);
        timeout = window.setTimeout(() => control.abort(), 45_000);
      }
    }
    signal.throwIfAborted();
    if (!file) {
      const grant = await authorizeResourceOriginal(api, resource);
      const size = grant.sizeBytes;
      if (!size || !Number.isSafeInteger(size) || size <= 0) throw new Error("PDF size unavailable");
      file = { size, readRange: (begin, end) => readRemotePdfRange(grant.url, size, begin, end, signal) };
    }
    const source = file, limit = releaseOriginal ? DEVICE_BYTE_LIMIT : BYTE_LIMIT;
    const engine = await loadPdfEngine();
    signal.throwIfAborted();
    let consumed = 0;
    const range = localPdfTransport(engine.PDFDataRangeTransport, {
      size: source.size,
      async readRange(begin, end) {
        signal.throwIfAborted();
        consumed += end - begin;
        if (consumed > limit) throw new Error("Cover exceeds range budget");
        return source.readRange(begin, end);
      },
    }, error => control.abort(error));
    worker = new engine.PDFWorker({ verbosity: 0 });
    loading = engine.getDocument({
      ...pdfDocumentOptions, range, worker,
      canvasMaxAreaInBytes: BYTE_LIMIT,
    });
    const pdf = await Promise.race([loading.promise, stopped.promise]);
    const page = await Promise.race([pdf.getPage(1), stopped.promise]);
    const natural = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: Math.min(256 / natural.width, 320 / natural.height) });
    canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    render = page.render({ canvas, viewport });
    await Promise.race([render.promise, stopped.promise]);
    signal.throwIfAborted();
    return { canvas, pageCount: pdf.numPages };
  } catch (error) {
    if (canvas) canvas.width = canvas.height = 0;
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
    const interrupted = signal.aborted;
    control.abort();
    try {
      // After a rejected range PDF.js can still await its worker reply. The
      // cover owns this worker and can terminate it without delaying other books.
      const closed = loading?.destroy().catch(() => {});
      if (!interrupted) await closed;
    } finally {
      worker?.destroy();
      await releaseOriginal?.().catch(() => {});
    }
  }
}
