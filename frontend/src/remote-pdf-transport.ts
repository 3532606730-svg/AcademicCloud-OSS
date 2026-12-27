import type { PDFDataRangeTransport } from "pdfjs-dist";

import { readRemotePdfRange } from "../../desktop/src/pdf-byte-range.mjs";
export { readRemotePdfRange };
export const PDF_RANGE_BYTES = 256 * 1024;

/** Renew the authorized URL per needed range while retaining PDF.js's page cache. */
export function remotePdfTransport(
  Transport: typeof PDFDataRangeTransport,
  size: number,
  getUrl: () => Promise<string>,
  onError: (error: unknown) => void,
  fetcher: typeof fetch = fetch,
): PDFDataRangeTransport {
  return new class extends Transport {
    private controller = new AbortController();
    // One speculative range per open document, never shared across sources.
    private warm?: { begin: number; end: number; url: string; controller: AbortController; bytes: Promise<Uint8Array | null> } | undefined;
    constructor() { super(size, new Uint8Array(), true); }
    private prepare(url: string, begin: number, end: number) {
      if (begin >= end || this.controller.signal.aborted || typeof document === "undefined" || document.hidden) return;
      const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
      if (connection?.saveData || connection?.effectiveType?.includes("2g")) return;
      this.warm?.controller.abort();
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, this.controller.signal, AbortSignal.timeout(8000)]);
      const bytes = readRemotePdfRange(url, size, begin, end, signal, fetcher).catch(() => null);
      this.warm = { begin, end, url, controller, bytes };
    }
    override requestDataRange(begin: number, end: number): void {
      void (async () => {
        const url = await getUrl();
        if (this.controller.signal.aborted) return;
        const chunk = PDF_RANGE_BYTES;
        const last = Math.floor((size - 1) / chunk) * chunk;
        const warm = this.warm;
        const hit = warm && warm.url === url && warm.begin === begin && warm.end === end;
        if (hit) this.warm = undefined;
        else if (warm && warm.url !== url) { warm.controller.abort(); this.warm = undefined; }
        // Read the cross-reference tail concurrently with the header, then
        // stay just one chunk ahead when reading forward. A failed prediction
        // is discarded, never treated as a failure of the visible page.
        const request = () => readRemotePdfRange(url, size, begin, end, this.controller.signal, fetcher);
        const pending = hit ? warm.bytes : request();
        if (begin === 0 && end === chunk && last >= end) this.prepare(url, last, size);
        else if (begin > 0 && begin < last && end < last && end % chunk === 0) this.prepare(url, end, end + chunk);
        let bytes = await pending;
        if (this.controller.signal.aborted) return;
        if (!bytes) bytes = await request();
        if (!this.controller.signal.aborted) this.onDataRange(begin, bytes);
      })().catch((error: unknown) => {
        if (this.controller.signal.aborted) return;
        this.controller.abort(); onError(error);
      });
    }
    override abort(): void { this.controller.abort(); this.warm = undefined; }
  }();
}
