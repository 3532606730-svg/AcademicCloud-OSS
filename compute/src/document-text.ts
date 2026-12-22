import { MAX_PHYSICAL_PAGE, TEXT_WINDOW_PAGES } from "./text-worker-protocol.js";
import type { ReaderOcrRegion } from "@academiccloud/compute-contracts";
import type { PDFPageProxy } from "pdfjs-dist";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { localPdfAssetOptions } from "./local-pdf-assets.js";
import { destroyLoadingTask, PdfRangeTransport, PdfTextInspectionError, pdfRangeAccessPolicy, withTimeout } from "./pdf-text.js";
import { SUGGESTION_LIMITS, type PdfRangeSource } from "./suggestion.js";

export interface TextExtractionLimits {
  maxPages: number;
  maxPageCharacters: number;
  batchPages: number;
  operationTimeoutMilliseconds: number | null;
}
/** ADR-059 §1/§5 bounds for whole-document native text. */
export const TEXT_EXTRACTION_LIMITS: Readonly<TextExtractionLimits> = Object.freeze({
  maxPages: TEXT_WINDOW_PAGES,
  maxPageCharacters: 200_000,
  batchPages: 50,
  operationTimeoutMilliseconds: null,
});

export type TextExtractionCode = "invalid_pdf" | "encrypted_pdf" | "source_unavailable" | "timeout" | "limit_exceeded" | "internal_error";
export class TextExtractionError extends Error {
  constructor(readonly code: TextExtractionCode) { super(code); this.name = "TextExtractionError"; }
}
export interface ExtractedPage { page: number; text: string; truncated: boolean; gaps?: ReaderOcrRegion[] }
/** Upload failures pass through unchanged so the caller can tell a lost lease from an unreadable PDF. */
class BatchFailure extends Error { constructor(readonly original: unknown) { super("batch upload failed"); } }

/** Cuts at the character bound without leaving half of a surrogate pair. */
function bounded(text: string, maximum: number): string {
  if (text.length <= maximum) return text;
  const code = text.charCodeAt(maximum - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? maximum - 1 : maximum);
}

function classify(error: unknown, transport: PdfRangeTransport | undefined): TextExtractionError | "aborted" {
  if (error instanceof TextExtractionError) return error;
  if (error instanceof PdfTextInspectionError) {
    if (error.code === "aborted") return "aborted";
    if (transport?.hasSourceFailure || error.code === "source_unavailable") return new TextExtractionError("source_unavailable");
    if (error.code === "timeout") return new TextExtractionError("timeout");
    if (error.code === "too_large" || error.code === "limit_exceeded") return new TextExtractionError("limit_exceeded");
    if (error.code === "encrypted_pdf") return new TextExtractionError("encrypted_pdf");
    return new TextExtractionError("invalid_pdf");
  }
  if (transport?.hasSourceFailure) return new TextExtractionError("source_unavailable");
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  if (message.includes("password") || message.includes("encrypted")) return new TextExtractionError("encrypted_pdf");
  return new TextExtractionError(error instanceof Error && /pdf/iu.test(error.name) ? "invalid_pdf" : "internal_error");
}

/**
 * Joins text items exactly as the Reader does (ADR-058 R1a), so browser and server text agree. The whole page is read
 * once; cancelling a pdf.js text stream mid-page races its own close, so long pages are cut afterwards instead.
 */
async function pageText(page: PDFPageProxy, maximum: number, timeoutMilliseconds: number | null, signal?: AbortSignal, inspectGaps = false): Promise<Omit<ExtractedPage, "page">> {
  const content = await withTimeout(page.getTextContent(), timeoutMilliseconds, signal);
  let text = "";
  for (const item of content.items) {
    if (!("str" in item)) continue;
    text += item.str + (item.hasEOL ? "\n" : " ");
    if (text.length > maximum) return { text: bounded(text, maximum), truncated: true };
  }
  if (inspectGaps && text.trim()) {
    // Optional on-device layout analysis cannot invalidate a readable layer.
    try {
      const { nativeTextGaps } = await import("./ocr-gaps.js");
      const gaps = await nativeTextGaps(page, content, signal);
      if (gaps.length) return { text, truncated: false, gaps };
    } catch { signal?.throwIfAborted(); }
  }
  return { text, truncated: false };
}

/**
 * Reads the native text layer within the current lease window, handing batches of at most 50 pages to `onBatch`.
 * One page at a time is parsed and released; the whole object is never buffered beyond PDF.js's own range cache.
 */
export async function extractNativePages(source: PdfRangeSource, options: {
  fromPage: number;
  throughPage?: number;
  inspectGaps?: boolean;
  signal?: AbortSignal;
  /** Return "stop" to finish this window after the accepted batch, retaining the full page count. */
  onBatch: (pages: ExtractedPage[]) => Promise<void | "stop">;
  limits?: Partial<TextExtractionLimits>;
}): Promise<{ pageCount: number }> {
  const limits = { ...TEXT_EXTRACTION_LIMITS, ...options.limits };
  const signal = options.signal;
  let transport: PdfRangeTransport | undefined;
  let task: ReturnType<typeof getDocument> | undefined;
  try {
    pdfRangeAccessPolicy(source.length, SUGGESTION_LIMITS);
    const prefix = Math.min(source.length, SUGGESTION_LIMITS.rangeChunkBytes);
    const initial = await withTimeout(source.read(0, prefix, signal), limits.operationTimeoutMilliseconds, signal).catch((error: unknown) => {
      if (signal?.aborted) throw new PdfTextInspectionError("aborted");
      throw error instanceof PdfTextInspectionError ? error : new PdfTextInspectionError("source_unavailable");
    });
    if (initial.byteLength !== prefix) throw new PdfTextInspectionError("source_unavailable");
    transport = new PdfRangeTransport(source, SUGGESTION_LIMITS, signal, initial);
    task = getDocument({
      ...await localPdfAssetOptions(),
      range: transport, rangeChunkSize: SUGGESTION_LIMITS.rangeChunkBytes,
      disableAutoFetch: true, disableRange: false, disableStream: true, enableXfa: false,
      isImageDecoderSupported: false, isOffscreenCanvasSupported: false, stopAtErrors: true, verbosity: 0,
    });
    const document = await withTimeout(task.promise, limits.operationTimeoutMilliseconds, signal);
    const pageCount = document.numPages;
    if (!Number.isSafeInteger(pageCount) || pageCount < 0 || pageCount > MAX_PHYSICAL_PAGE) throw new PdfTextInspectionError("limit_exceeded");
    const last = Math.min(pageCount, options.throughPage ?? pageCount, options.fromPage + limits.maxPages - 1);
    let batch: ExtractedPage[] = [];
    for (let number = Math.max(1, options.fromPage); number <= last; number += 1) {
      signal?.throwIfAborted();
      let page: PDFPageProxy | undefined;
      try {
        page = await withTimeout(document.getPage(number), limits.operationTimeoutMilliseconds, signal);
        const extracted = await pageText(page, limits.maxPageCharacters, limits.operationTimeoutMilliseconds, signal, options.inspectGaps);
        batch.push({ page: number, ...extracted });
      } finally {
        page?.cleanup();
      }
      if (batch.length === limits.batchPages || number === last) {
        try {
          if (await options.onBatch(batch) === "stop") break;
        } catch (error: unknown) { throw new BatchFailure(error); }
        batch = [];
      }
    }
    return { pageCount };
  } catch (error: unknown) {
    if (error instanceof BatchFailure) throw error.original;
    const classified = classify(error, transport);
    if (classified === "aborted" || signal?.aborted) throw signal?.reason ?? new DOMException("Text extraction was cancelled.", "AbortError");
    throw classified;
  } finally {
    transport?.dispose();
    if (task && !task.destroyed) await destroyLoadingTask(task);
  }
}
