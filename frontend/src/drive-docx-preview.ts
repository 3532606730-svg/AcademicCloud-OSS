// Preview reads only the document body; relationships, remote images, fields,
// embedded objects, macros and HTML are never interpreted or requested.
export const MAX_DOCX_PREVIEW_BYTES = 20 * 1024 * 1024;
const MAX_DOCUMENT_XML_BYTES = 8 * 1024 * 1024;
const MAX_XML_ELEMENTS = 40_000;
const WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

export interface WordPreviewRun { text: string; bold: boolean; italic: boolean }
export interface WordPreviewParagraph { kind: "paragraph"; runs: WordPreviewRun[]; heading: boolean }
export interface WordPreviewTable { kind: "table"; rows: WordPreviewParagraph[][][] }
export type WordPreviewBlock = WordPreviewParagraph | WordPreviewTable;

export async function readBoundedPreviewBody(response: Response, limit: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.ok || !response.body) throw new Error("preview_unavailable");
  const declaredLength = Number(response.headers.get("content-length"));
  if (declaredLength > limit) {
    await response.body.cancel();
    throw new Error("preview_too_large");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > limit) throw new Error("preview_too_large");
      chunks.push(next.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

function invalid(): never { throw new Error("preview_unavailable"); }

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export async function readOfficeXml(archive: Uint8Array<ArrayBuffer>, signal: AbortSignal, path: string,
  maxBytes = MAX_DOCUMENT_XML_BYTES, optional = false): Promise<string> {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  let end = -1;
  for (let index = archive.byteLength - 22; index >= Math.max(0, archive.byteLength - 65557); index--) {
    if (view.getUint32(index, true) === 0x06054b50 && index + 22 + view.getUint16(index + 20, true) === archive.byteLength) { end = index; break; }
  }
  if (end < 0 || view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0) invalid();
  const entries = view.getUint16(end + 10, true);
  const directorySize = view.getUint32(end + 12, true);
  const directoryStart = view.getUint32(end + 16, true);
  if (entries < 1 || entries > 3000 || entries !== view.getUint16(end + 8, true) || directoryStart + directorySize !== end) invalid();
  let cursor = directoryStart;
  let found: { offset: number; compressedSize: number; size: number; method: number; crc: number } | undefined;
  for (let index = 0; index < entries; index++) {
    signal.throwIfAborted();
    if (cursor + 46 > end || view.getUint32(cursor, true) !== 0x02014b50) invalid();
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const next = cursor + 46 + nameLength + extraLength + commentLength;
    if (next > end) invalid();
    const name = new TextDecoder("utf-8", { fatal: true }).decode(archive.subarray(cursor + 46, cursor + 46 + nameLength));
    if (name === path) {
      if (found || view.getUint16(cursor + 8, true) & 1 || view.getUint16(cursor + 34, true) !== 0) invalid();
      found = { offset: view.getUint32(cursor + 42, true), compressedSize: view.getUint32(cursor + 20, true), size: view.getUint32(cursor + 24, true), method: view.getUint16(cursor + 10, true), crc: view.getUint32(cursor + 16, true) };
    }
    cursor = next;
  }
  if (cursor === end && !found && optional) return "";
  if (cursor !== end || !found || found.size < 1 || found.size > maxBytes) invalid();
  if (found.offset + 30 > directoryStart || view.getUint32(found.offset, true) !== 0x04034b50) invalid();
  if (view.getUint16(found.offset + 6, true) & 1 || view.getUint16(found.offset + 8, true) !== found.method) invalid();
  const localNameLength = view.getUint16(found.offset + 26, true);
  const start = found.offset + 30 + localNameLength + view.getUint16(found.offset + 28, true);
  if (start + found.compressedSize > directoryStart) invalid();
  const localName = new TextDecoder("utf-8", { fatal: true }).decode(archive.subarray(found.offset + 30, found.offset + 30 + localNameLength));
  if (localName !== path) invalid();
  const compressed = archive.slice(start, start + found.compressedSize);
  let bytes: Uint8Array<ArrayBuffer>;
  if (found.method === 0) bytes = compressed;
  else if (found.method === 8 && typeof DecompressionStream !== "undefined") {
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>({ start(controller) { controller.enqueue(compressed); controller.close(); } }).pipeThrough(new DecompressionStream("deflate-raw"));
    bytes = await readBoundedPreviewBody(new Response(body), found.size, signal);
  } else invalid();
  if (bytes.byteLength !== found.size || crc32(bytes) !== found.crc) invalid();
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function wordChildren(element: Element, name: string): Element[] {
  return Array.from(element.children).filter(child => child.namespaceURI === WORD_NS && child.localName === name);
}

function paragraph(element: Element): WordPreviewParagraph {
  const runs: WordPreviewRun[] = [];
  // Walking iteratively avoids stack exhaustion on hostile deeply nested XML.
  const walker = element.ownerDocument.createTreeWalker(element, 1);
  let current = walker.nextNode();
  while (current) {
    const node = current as Element;
    if (node.namespaceURI === WORD_NS && node.localName === "r") {
      let text = "";
      for (const child of node.children) {
        if (child.namespaceURI !== WORD_NS) continue;
        if (child.localName === "t") text += child.textContent ?? "";
        if (child.localName === "tab") text += "\t";
        if (child.localName === "br" || child.localName === "cr") text += "\n";
      }
      const properties = wordChildren(node, "rPr")[0];
      const enabled = (name: string) => {
        const property = properties && wordChildren(properties, name)[0];
        return Boolean(property && !["0", "false", "off"].includes(property.getAttributeNS(WORD_NS, "val") ?? ""));
      };
      if (text) runs.push({ text, bold: enabled("b"), italic: enabled("i") });
    }
    current = walker.nextNode();
  }
  const style = element.getElementsByTagNameNS(WORD_NS, "pStyle")[0]?.getAttributeNS(WORD_NS, "val") ?? "";
  return { kind: "paragraph", runs, heading: /^heading[1-6]$/i.test(style) };
}

export async function parseDocxPreview(archive: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<WordPreviewBlock[]> {
  if (archive.byteLength > MAX_DOCX_PREVIEW_BYTES) throw new Error("preview_too_large");
  const xml = await readOfficeXml(archive, signal, "word/document.xml");
  signal.throwIfAborted();
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) invalid();
  const document = new DOMParser().parseFromString(xml, "application/xml");
  if (document.getElementsByTagName("parsererror").length || document.getElementsByTagName("*").length > MAX_XML_ELEMENTS) invalid();
  const body = document.getElementsByTagNameNS(WORD_NS, "body")[0];
  if (!body) invalid();
  const blocks: WordPreviewBlock[] = [];
  for (const child of body.children) {
    signal.throwIfAborted();
    if (child.namespaceURI !== WORD_NS) continue;
    if (child.localName === "p") blocks.push(paragraph(child));
    if (child.localName === "tbl") blocks.push({ kind: "table", rows: wordChildren(child, "tr").map(row => wordChildren(row, "tc").map(cell => wordChildren(cell, "p").map(paragraph))) });
  }
  if (blocks.length === 0) invalid();
  return blocks;
}
