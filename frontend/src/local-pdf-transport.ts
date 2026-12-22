import type { PDFDataRangeTransport } from "pdfjs-dist";

export interface LocalPdfSource {
  size: number;
  name?: string;
  readRange(begin: number, end: number): Promise<Uint8Array<ArrayBuffer>>;
}

/** Only read the PDF.js requested ranges, including from the desktop cache. */
export function localPdfTransport(
  Transport: typeof PDFDataRangeTransport,
  file: File | LocalPdfSource,
  onError: (error: unknown) => void,
): PDFDataRangeTransport {
  return new class extends Transport {
    private stopped = false;
    constructor() { super(file.size, new Uint8Array(), true, file.name); }
    override requestDataRange(begin: number, end: number): void {
      const work = "readRange" in file ? file.readRange(begin, end) : file.slice(begin, end).arrayBuffer().then(buffer => new Uint8Array(buffer));
      void work.then((bytes) => {
        if (!this.stopped) this.onDataRange(begin, bytes);
      }).catch((error: unknown) => { if (!this.stopped) { this.stopped = true; onError(error); } });
    }
    override abort(): void { this.stopped = true; }
  }();
}
