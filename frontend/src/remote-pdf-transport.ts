import type { PDFDataRangeTransport } from "pdfjs-dist";

import { readRemotePdfRange } from "../../desktop/src/pdf-byte-range.mjs";
export { readRemotePdfRange };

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
    constructor() { super(size, new Uint8Array(), true); }
    override requestDataRange(begin: number, end: number): void {
      void (async () => {
        const url = await getUrl();
        if (this.controller.signal.aborted) return;
        const bytes = await readRemotePdfRange(url, size, begin, end, this.controller.signal, fetcher);
        if (!this.controller.signal.aborted) this.onDataRange(begin, bytes);
      })().catch((error: unknown) => {
        if (this.controller.signal.aborted) return;
        this.controller.abort(); onError(error);
      });
    }
    override abort(): void { this.controller.abort(); }
  }();
}
