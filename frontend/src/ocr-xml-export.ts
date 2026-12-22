import type { LocalOcrApi, LocalOcrBook, LocalOcrResult } from "./local-ocr-api.ts";

/**
 * PAGE XML and ALTO export of private book OCR with matching page images (ADR-050 amendment). Tools such as eScriptorium match an XML
 * page to its image by file name, and the line boxes are relative to the frame the OCR engine received, which AcademicCloud never keeps.
 * So the browser renders each page again at the recorded frame size and rotation, and one store-only ZIP carries image and XML side by
 * side. Only machine text is exported line by line; a saved correction is not line-aligned and stays in the TXT/JSONL exports.
 */
export const OCR_XML_EXPORT_LIMITS = { maxPages: 100, jpegQuality: 0.85 } as const;
export type OcrXmlFormat = "page" | "alto";

export interface OcrExportLine { text: string; x0: number; y0: number; x1: number; y1: number; vertical: boolean }
export interface OcrExportPage {
  physicalPage: number;
  imageFilename: string;
  imageWidth: number;
  imageHeight: number;
  lines: OcrExportLine[];
  engine: { engineId: string; engineVersion: string; modelVersion: string | null };
}

const INVALID_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/gu;
const escapeXml = (value: string) => value.replace(INVALID_XML, "").replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;")
  .replace(/"/gu, "&quot;").replace(/'/gu, "&apos;");
const clamp = (value: number, max: number) => Math.min(max, Math.max(0, Math.round(value)));

/** Pixel lines of one saved result: each box scaled to the recorded frame, with the text it covers (whitespace collapsed). */
export function exportLines(result: Pick<LocalOcrResult, "imageWidth" | "imageHeight" | "machine">): OcrExportLine[] {
  const text = result.machine.text ?? "", width = result.imageWidth, height = result.imageHeight;
  const lines: OcrExportLine[] = [];
  for (const box of result.machine.lineBoxes ?? []) {
    const value = text.slice(box.start, box.end).replace(/\s+/gu, " ").trim();
    if (!value) continue;
    let x0 = clamp(box.x * width, width), y0 = clamp(box.y * height, height);
    let x1 = clamp((box.x + box.width) * width, width), y1 = clamp((box.y + box.height) * height, height);
    if (x1 <= x0) { x1 = Math.min(width, x0 + 1); x0 = x1 - 1; }
    if (y1 <= y0) { y1 = Math.min(height, y0 + 1); y0 = y1 - 1; }
    lines.push({ text: value, x0, y0, x1, y1, vertical: y1 - y0 > x1 - x0 });
  }
  return lines;
}

/** Derived from the box, since engines report boxes only: the bottom edge of a horizontal line, the centre line of a vertical one. */
export function baseline(line: OcrExportLine): [[number, number], [number, number]] {
  if (line.vertical) { const x = Math.round((line.x0 + line.x1) / 2); return [[x, line.y0], [x, line.y1]]; }
  return [[line.x0, line.y1], [line.x1, line.y1]];
}
const points = (pairs: readonly (readonly [number, number])[]) => pairs.map(([x, y]) => `${x},${y}`).join(" ");
const bounds = (lines: readonly OcrExportLine[]) => lines.reduce((box, line) => ({ x0: Math.min(box.x0, line.x0), y0: Math.min(box.y0, line.y0),
  x1: Math.max(box.x1, line.x1), y1: Math.max(box.y1, line.y1) }), { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
const software = (engine: OcrExportPage["engine"]) => `${engine.engineId} ${engine.engineVersion}${engine.modelVersion ? ` (${engine.modelVersion})` : ""}`;

export function pageXml(page: OcrExportPage, created: Date): string {
  const stamp = created.toISOString(), id = `p${page.physicalPage}`;
  const region = page.lines.length ? (() => {
    const box = bounds(page.lines);
    const lines = page.lines.map((line, index) => `      <TextLine id="${id}_l${index + 1}">
        <Coords points="${points([[line.x0, line.y0], [line.x1, line.y0], [line.x1, line.y1], [line.x0, line.y1]])}"/>
        <Baseline points="${points(baseline(line))}"/>
        <TextEquiv><Unicode>${escapeXml(line.text)}</Unicode></TextEquiv>
      </TextLine>`).join("\n");
    return `\n    <TextRegion id="${id}_r1">
      <Coords points="${points([[box.x0, box.y0], [box.x1, box.y0], [box.x1, box.y1], [box.x0, box.y1]])}"/>
${lines}
    </TextRegion>\n  `;
  })() : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<PcGts xmlns="http://schema.primaresearch.org/PAGE/gts/pagecontent/2019-07-15" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://schema.primaresearch.org/PAGE/gts/pagecontent/2019-07-15 http://schema.primaresearch.org/PAGE/gts/pagecontent/2019-07-15/pagecontent.xsd">
  <Metadata>
    <Creator>${escapeXml(`AcademicCloud private OCR export; engine ${software(page.engine)}`)}</Creator>
    <Created>${stamp}</Created>
    <LastChange>${stamp}</LastChange>
    <Comments>Machine OCR, not human-verified. Baselines are derived from line boxes.</Comments>
  </Metadata>
  <Page imageFilename="${escapeXml(page.imageFilename)}" imageWidth="${page.imageWidth}" imageHeight="${page.imageHeight}">${region}</Page>
</PcGts>
`;
}

export function altoXml(page: OcrExportPage): string {
  const id = `p${page.physicalPage}`;
  const block = page.lines.length ? (() => {
    const box = bounds(page.lines);
    const lines = page.lines.map((line, index) => {
      const geometry = `HPOS="${line.x0}" VPOS="${line.y0}" WIDTH="${line.x1 - line.x0}" HEIGHT="${line.y1 - line.y0}"`;
      return `          <TextLine ID="${id}_l${index + 1}" ${geometry} BASELINE="${points(baseline(line))}">
            <String CONTENT="${escapeXml(line.text)}" ${geometry}/>
          </TextLine>`;
    }).join("\n");
    return `\n        <TextBlock ID="${id}_b1" HPOS="${box.x0}" VPOS="${box.y0}" WIDTH="${box.x1 - box.x0}" HEIGHT="${box.y1 - box.y0}">
${lines}
        </TextBlock>\n      `;
  })() : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<alto xmlns="http://www.loc.gov/standards/alto/ns-v4#" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.loc.gov/standards/alto/ns-v4# http://www.loc.gov/standards/alto/v4/alto-4-2.xsd">
  <Description>
    <MeasurementUnit>pixel</MeasurementUnit>
    <sourceImageInformation><fileName>${escapeXml(page.imageFilename)}</fileName></sourceImageInformation>
    <OCRProcessing ID="ocr1"><ocrProcessingStep><processingSoftware><softwareName>${escapeXml(page.engine.engineId)}</softwareName><softwareVersion>${escapeXml(page.engine.engineVersion)}</softwareVersion></processingSoftware></ocrProcessingStep></OCRProcessing>
  </Description>
  <Layout>
    <Page ID="${id}" PHYSICAL_IMG_NR="${page.physicalPage}" WIDTH="${page.imageWidth}" HEIGHT="${page.imageHeight}">
      <PrintSpace HPOS="0" VPOS="0" WIDTH="${page.imageWidth}" HEIGHT="${page.imageHeight}">${block}</PrintSpace>
    </Page>
  </Layout>
</alto>
`;
}

// ---------- store-only ZIP (no compression: JPEG is already compressed) ----------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  return table;
})();
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let index = 0; index < bytes.length; index++) c = CRC_TABLE[(c ^ bytes[index]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
export interface ZipEntry { name: string; data: Uint8Array<ArrayBuffer> }
/** One ZIP with UTF-8 names and stored entries. Kept below the classic limits (65,535 entries, 4 GiB), so no ZIP64 is needed. */
export function zipStore(entries: readonly ZipEntry[], modified: Date): Blob {
  if (entries.length > 0xffff) throw new Error("zip_too_many_entries");
  const time = ((modified.getHours() << 11) | (modified.getMinutes() << 5) | Math.floor(modified.getSeconds() / 2)) & 0xffff;
  const date = (((Math.max(1980, modified.getFullYear()) - 1980) << 9) | ((modified.getMonth() + 1) << 5) | modified.getDate()) & 0xffff;
  const encoder = new TextEncoder(), parts: Uint8Array<ArrayBuffer>[] = [], central: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name), crc = crc32(entry.data), size = entry.data.length;
    if (offset + 30 + name.length + size > 0xffffffff) throw new Error("zip_too_large");
    const local = new Uint8Array(30 + name.length), view = new DataView(local.buffer);
    view.setUint32(0, 0x04034b50, true); view.setUint16(4, 20, true); view.setUint16(6, 0x0800, true); view.setUint16(8, 0, true);
    view.setUint16(10, time, true); view.setUint16(12, date, true); view.setUint32(14, crc, true); view.setUint32(18, size, true);
    view.setUint32(22, size, true); view.setUint16(26, name.length, true); view.setUint16(28, 0, true); local.set(name, 30);
    const header = new Uint8Array(46 + name.length), record = new DataView(header.buffer);
    record.setUint32(0, 0x02014b50, true); record.setUint16(4, 20, true); record.setUint16(6, 20, true); record.setUint16(8, 0x0800, true);
    record.setUint16(10, 0, true); record.setUint16(12, time, true); record.setUint16(14, date, true); record.setUint32(16, crc, true);
    record.setUint32(20, size, true); record.setUint32(24, size, true); record.setUint16(28, name.length, true); record.setUint32(42, offset, true);
    header.set(name, 46);
    parts.push(local, entry.data); central.push(header); offset += local.length + size;
  }
  const centralSize = central.reduce((total, header) => total + header.length, 0), end = new Uint8Array(22), view = new DataView(end.buffer);
  view.setUint32(0, 0x06054b50, true); view.setUint16(8, entries.length, true); view.setUint16(10, entries.length, true);
  view.setUint32(12, centralSize, true); view.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: "application/zip" });
}

// ---------- the export ----------
export interface OcrExportImageSource {
  /** A JPEG of the page rendered at exactly this size and rotation, from the source the reader has open. */
  exportImage(physicalPage: number, frame: { width: number; height: number; rotation: 0 | 90 | 180 | 270 }, signal: AbortSignal): Promise<Blob>;
}
export interface OcrXmlExportInput {
  api: Pick<LocalOcrApi, "bookProgress" | "result">;
  book: LocalOcrBook;
  images: OcrExportImageSource;
  format: OcrXmlFormat;
  /** Physical pages, inclusive; at most OCR_XML_EXPORT_LIMITS.maxPages. */
  from: number;
  to: number;
  signal: AbortSignal;
  onProgress?: (done: number, total: number) => void;
  now?: () => Date;
}
export interface OcrXmlExport { blob: Blob; filename: string; pages: number; pagesWithoutLines: number }

const pad = (page: number) => String(page).padStart(4, "0");
export async function buildOcrXmlExport(input: OcrXmlExportInput): Promise<OcrXmlExport> {
  const { api, book, images, format, from, to, signal } = input, now = input.now?.() ?? new Date();
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from || to > book.pageCount) throw new Error("export_range_invalid");
  if (to - from + 1 > OCR_XML_EXPORT_LIMITS.maxPages) throw new Error("export_range_too_large");
  const progress = await api.bookProgress(book, signal);
  if (progress.resourceId !== book.resourceId || progress.sourceId !== book.sourceId) throw new Error("source_changed");
  const saved = progress.pages.filter((page) => page.physicalPage >= from && page.physicalPage <= to).sort((a, b) => a.physicalPage - b.physicalPage);
  if (!saved.length) throw new Error("export_no_saved_pages");
  const entries: ZipEntry[] = [], encoder = new TextEncoder();
  let pagesWithoutLines = 0;
  for (const [index, page] of saved.entries()) {
    if (signal.aborted) throw new Error("export_cancelled");
    input.onProgress?.(index, saved.length);
    const result = await api.result(page.resultId, signal);
    if (result.resourceId !== book.resourceId || result.sourceId !== book.sourceId || result.physicalPage !== page.physicalPage) throw new Error("source_changed");
    const image = await images.exportImage(page.physicalPage, { width: result.imageWidth, height: result.imageHeight, rotation: result.rotation }, signal);
    if (signal.aborted) throw new Error("export_cancelled");
    const exported: OcrExportPage = { physicalPage: page.physicalPage, imageFilename: `page-${pad(page.physicalPage)}.jpg`, imageWidth: result.imageWidth,
      imageHeight: result.imageHeight, lines: exportLines(result), engine: result.machine.provenance };
    if (!exported.lines.length) pagesWithoutLines++;
    entries.push({ name: exported.imageFilename, data: new Uint8Array(await image.arrayBuffer()) });
    entries.push({ name: `page-${pad(page.physicalPage)}.xml`, data: encoder.encode(format === "page" ? pageXml(exported, now) : altoXml(exported)) });
  }
  input.onProgress?.(saved.length, saved.length);
  const readme = `AcademicCloud private OCR export (${format === "page" ? "PAGE XML 2019" : "ALTO v4"})
Resource ${book.resourceId}, source ${book.sourceId}; physical pages ${from}-${to}; ${saved.length} saved page(s), ${pagesWithoutLines} without line boxes.

- Each page-NNNN.xml belongs to page-NNNN.jpg; coordinates are pixels of that image, which is the page rendered again at the size
  and rotation the OCR engine received. Import the ZIP into a PAGE/ALTO tool such as eScriptorium as one archive.
- Text is the engine's machine OCR, not human-verified. Baselines are derived from the line boxes (bottom edge of a horizontal line,
  centre line of a vertical one). Saved corrections are not line-aligned and are only in the TXT and JSONL exports.
- The images come from the source you opened in AcademicCloud; keep them within the source's terms of use.

AcademicCloud 私有 OCR 导出：每个 page-NNNN.xml 对应同名 .jpg，坐标是该图像的像素（按识别时的尺寸和旋转重新渲染）。
文字为机器识别结果，未经人工核对；基线由行框推算。已保存的修订不按行对齐，只在 TXT/JSONL 导出中。图像来自你在 AcademicCloud 打开的原件，请按原件的使用条件保管。
`;
  entries.unshift({ name: "README.txt", data: encoder.encode(readme) });
  const stamp = now.toISOString().slice(0, 10);
  return { blob: zipStore(entries, now), filename: `academiccloud-ocr-${format}-p${from}-${to}-${stamp}.zip`, pages: saved.length, pagesWithoutLines };
}
