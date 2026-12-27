import { PDF_RANGE_BYTES } from "./remote-pdf-transport.ts";
import { cMapUrl, iccUrl, standardFontDataUrl, wasmUrl, workerUrl } from "./pdf-assets.ts";

export type PdfEngine = typeof import("pdfjs-dist");
let enginePromise: Promise<PdfEngine> | undefined;
export function loadPdfEngine(): Promise<PdfEngine> {
  enginePromise ??= import("pdfjs-dist").then(engine => {
    engine.GlobalWorkerOptions.workerSrc = workerUrl;
    return engine;
  }).catch((error: unknown) => { enginePromise = undefined; throw error; });
  return enginePromise;
}

export const pdfDocumentOptions = {
  cMapPacked: true, cMapUrl, standardFontDataUrl, wasmUrl, iccUrl,
  // Closing a reader can terminate a worker in the middle of ImageDecoder.decode().
  // Electron retains the decoded native buffer in that case. Use PDF.js codecs
  // while keeping OffscreenCanvas, page prefetch and the existing pixel limits.
  isImageDecoderSupported: false,
  disableAutoFetch: true, disableStream: true, rangeChunkSize: PDF_RANGE_BYTES,
  enableXfa: false, verbosity: 0,
};
