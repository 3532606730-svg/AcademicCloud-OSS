import type { PDFDataRangeTransport } from "pdfjs-dist";

import { readRemotePdfRange } from "../../desktop/src/pdf-byte-range.mjs";
export { readRemotePdfRange };
export const PDF_RANGE_BYTES = 256 * 1024;

function canPrefetch() {
  if (typeof document === "undefined" || document.hidden) return false;
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  return !connection?.saveData && !connection?.effectiveType?.includes("2g");
}

function predict(url: string, size: number, begin: number, end: number, signal: AbortSignal, fetcher: typeof fetch) {
  const controller = new AbortController();
  const combined = AbortSignal.any([controller.signal, signal, AbortSignal.timeout(8000)]);
  const bytes = readRemotePdfRange(url, size, begin, end, combined, fetcher).catch(() => null);
  return { begin, end, url, controller, bytes };
}

// Start the mandatory first range while the module and worker initialize.
// Recheck authorization at handoff, and never retain bytes across opens.
export function startRemotePdf(size: number, getUrl: () => Promise<string>, fetcher: typeof fetch = fetch) {
  const controller = new AbortController();
  const end = Math.min(PDF_RANGE_BYTES, size);
  const head = (async () => {
    const url = await getUrl();
    if (controller.signal.aborted) return;
    const bytes = readRemotePdfRange(url, size, 0, end, controller.signal, fetcher).catch(() => null);
    const last = Math.floor((size - 1) / PDF_RANGE_BYTES) * PDF_RANGE_BYTES;
    const tail = last >= end && canPrefetch() ? predict(url, size, last, size, controller.signal, fetcher) : undefined;
    return { url, bytes, tail };
  })().catch(() => undefined);
  return { end, head, abort: () => controller.abort() };
}

/** Renew the authorized URL per needed range while retaining PDF.js's page cache. */
export function remotePdfTransport(
  Transport: typeof PDFDataRangeTransport,
  size: number,
  getUrl: () => Promise<string>,
  onError: (error: unknown) => void,
  fetcher: typeof fetch = fetch,
  startup?: ReturnType<typeof startRemotePdf>,
): PDFDataRangeTransport {
  return new class extends Transport {
    private controller = new AbortController();
    // PDF.js keeps delivered chunks. Track only indices, never transferred buffers.
    private requested = new Set<number>();
    // One speculative range per open document, never shared across sources.
    private warm: ReturnType<typeof predict> | undefined;
    constructor() { super(size, new Uint8Array(), true); }
    private prepare(url: string, begin: number, end: number) {
      if (this.requested.has(begin)) return;
      if (this.warm?.url === url && this.warm.begin === begin) return;
      if (begin >= end || this.controller.signal.aborted || !canPrefetch()) return;
      this.warm?.controller.abort();
      this.warm = predict(url, size, begin, end, this.controller.signal, fetcher);
    }
    override requestDataRange(begin: number, end: number): void {
      if (this.controller.signal.aborted) return;
      const chunk = PDF_RANGE_BYTES;
      if (Number.isSafeInteger(begin) && begin >= 0) {
        for (let offset = begin; offset < Math.min(end, size); offset += chunk) this.requested.add(offset);
      }
      void (async () => {
        const url = await getUrl();
        if (this.controller.signal.aborted) return;
        const last = Math.floor((size - 1) / chunk) * chunk;
        const warm = this.warm;
        const hit = warm && warm.url === url && warm.begin === begin && warm.end === end;
        if (hit) this.warm = undefined;
        else if (warm && warm.url !== url) { warm.controller.abort(); this.warm = undefined; }
        // Read the cross-reference tail concurrently with the header, then
        // stay just one chunk ahead when reading forward. A failed prediction
        // is discarded, never treated as a failure of the visible page.
        const request = () => readRemotePdfRange(url, size, begin, end, this.controller.signal, fetcher);
        const first = startup;
        startup = undefined;
        const head = first && begin === 0 && end === first.end ? await first.head : undefined;
        if (this.controller.signal.aborted) { first?.abort(); return; }
        if (head?.url !== url) first?.abort();
        else if (first) {
          this.controller.signal.addEventListener("abort", first.abort, { once: true });
          this.warm = head.tail;
        }
        const pending = head?.url === url ? head.bytes : hit ? warm.bytes : request();
        if (begin === 0 && end === chunk && last >= end) this.prepare(url, last, size);
        else if (begin > 0 && begin < last && end < last && end % chunk === 0) this.prepare(url, end, end + chunk);
        let bytes = await pending;
        if (this.controller.signal.aborted) return;
        if (!bytes) bytes = await request();
        if (!this.controller.signal.aborted) this.onDataRange(begin, bytes);
      })().catch((error: unknown) => {
        if (this.controller.signal.aborted) return;
        this.abort(); onError(error);
      });
    }
    override abort(): void { this.controller.abort(); startup?.abort(); this.warm = undefined; this.requested.clear(); }
  }();
}
