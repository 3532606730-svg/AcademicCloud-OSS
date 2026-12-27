import type { PDFDataRangeTransport } from "pdfjs-dist";

export interface LocalPdfSource {
  size: number;
  name?: string;
  readRange(begin: number, end: number): Promise<Uint8Array<ArrayBuffer>>;
}

/** Read the first chunk in parallel with the PDF.js module import. The
 * transport consumes the promise once, only for the same range. */
export async function localPdfHead(file: File | LocalPdfSource, length: number) {
  const end = Math.min(length, file.size);
  if ("readRange" in file) return file.readRange(0, end);
  return new Uint8Array(await file.slice(0, end).arrayBuffer());
}

export function localPdfTransport(
  Transport: typeof PDFDataRangeTransport,
  file: File | LocalPdfSource,
  onError: (error: unknown) => void,
  initial?: { end: number; bytes: Promise<Uint8Array<ArrayBuffer> | null> },
): PDFDataRangeTransport {
  return new class extends Transport {
    private stopped = false;
    constructor() { super(file.size, new Uint8Array(), true, file.name); }
    override requestDataRange(begin: number, end: number): void {
      if (this.stopped) return;
      const read = () => "readRange" in file ? file.readRange(begin, end) : file.slice(begin, end).arrayBuffer().then(buffer => new Uint8Array(buffer));
      const first = initial;
      initial = undefined;
      const work = first && begin === 0 && end === first.end
        ? first.bytes.then(bytes => bytes?.byteLength === end ? bytes : this.stopped ? new Uint8Array() : read()) : read();
      void work.then((bytes) => {
        if (!this.stopped) this.onDataRange(begin, bytes);
      }).catch((error: unknown) => { if (!this.stopped) { this.stopped = true; onError(error); } });
    }
    override abort(): void { this.stopped = true; }
  }();
}
