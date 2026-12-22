import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";

/** Synthetic probe content derived from the server nonce. Nothing here comes from a user or a document. */

/** Glyphs that are hard to confuse: no 0/O/Q, 1/I, 2/Z, 5/S, 8/B or G. */
export const AI_PROBE_CODE_ALPHABET = "34679ACDEFHJKLMNPRTUVWXY";
const CODE_LENGTH = 6;

/** A six-character code from the nonce; `label` separates independent codes from one nonce. */
export function aiProbeCode(nonce: string, label = "code"): string {
  let code = "";
  for (let round = 0; code.length < CODE_LENGTH; round++) {
    for (const byte of createHash("sha256").update(`${label}\u0000${round}\u0000${nonce}`).digest()) {
      // 240 is a multiple of the alphabet size, so accepted bytes map without bias.
      if (byte < 240) code += AI_PROBE_CODE_ALPHABET[byte % AI_PROBE_CODE_ALPHABET.length];
      if (code.length === CODE_LENGTH) break;
    }
  }
  return code;
}

/** 5x7 bitmaps, top row first. */
const GLYPHS: Record<string, readonly string[]> = {
  "3": ["01110", "10001", "00001", "00110", "00001", "10001", "01110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  J: ["00111", "00010", "00010", "00010", "00010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "10001", "11001", "10101", "10011", "10001", "10001"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "10101", "01010"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
};
const SCALE = 10, GAP = 2, MARGIN = 3; // in glyph pixels
const INK = 0x1a, PAPER = 0xff;
const geometry = (length: number) => ({
  width: (MARGIN * 2 + length * 5 + (length - 1) * GAP) * SCALE,
  height: (MARGIN * 2 + 7) * SCALE,
  cell: (index: number, column: number, row: number) => ({ x: (MARGIN + index * (5 + GAP) + column) * SCALE, y: (MARGIN + row) * SCALE }),
});

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type: string, data: Buffer): Buffer {
  const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const length = Buffer.alloc(4), crc = Buffer.alloc(4);
  length.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** An 8-bit grayscale PNG of the code in large block letters. */
export function renderAiProbeCodePng(code: string): Buffer {
  if (!/^[34679ACDEFHJKLMNPRTUVWXY]{1,12}$/u.test(code)) throw new Error("invalid_probe_code");
  const { width, height, cell } = geometry(code.length);
  const raw = Buffer.alloc(height * (width + 1), PAPER);
  for (let y = 0; y < height; y++) raw[y * (width + 1)] = 0; // filter type None
  [...code].forEach((char, index) => GLYPHS[char]!.forEach((bits, row) => [...bits].forEach((bit, column) => {
    if (bit !== "1") return;
    const { x, y } = cell(index, column, row);
    for (let dy = 0; dy < SCALE; dy++) raw.fill(INK, (y + dy) * (width + 1) + 1 + x, (y + dy) * (width + 1) + 1 + x + SCALE);
  })));
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 0; header[10] = 0; header[11] = 0; header[12] = 0;
  return Buffer.concat([PNG_SIGNATURE, pngChunk("IHDR", header), pngChunk("IDAT", deflateSync(raw, { level: 9 })), pngChunk("IEND", Buffer.alloc(0))]);
}

/** Reads back exactly what renderAiProbeCodePng writes; for tests and the synthetic provider only. */
export function readAiProbeCodePng(png: Buffer, length = CODE_LENGTH): string | null {
  try {
    if (!png.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
    let offset = 8, width = 0, height = 0;
    const data: Buffer[] = [];
    while (offset + 12 <= png.length) {
      const size = png.readUInt32BE(offset), type = png.toString("ascii", offset + 4, offset + 8);
      const body = png.subarray(offset + 8, offset + 8 + size);
      if (type === "IHDR") { width = body.readUInt32BE(0); height = body.readUInt32BE(4); if (body[8] !== 8 || body[9] !== 0) return null; }
      else if (type === "IDAT") data.push(body);
      offset += 12 + size;
    }
    const expected = geometry(length);
    if (width !== expected.width || height !== expected.height) return null;
    const raw = inflateSync(Buffer.concat(data));
    const pixel = (x: number, y: number) => raw[y * (width + 1) + 1 + x]!;
    let code = "";
    for (let index = 0; index < length; index++) {
      const bitmap = Array.from({ length: 7 }, (_, row) => Array.from({ length: 5 }, (_, column) => {
        const { x, y } = expected.cell(index, column, row);
        return pixel(x + SCALE / 2, y + SCALE / 2) < 0x80 ? "1" : "0";
      }).join(""));
      const match = Object.entries(GLYPHS).find(([, rows]) => rows.every((row, i) => row === bitmap[i]));
      if (!match) return null;
      code += match[0];
    }
    return code;
  } catch { return null; }
}

/** A one-page PDF with the code as real text in a standard font, so both text extraction and rendering see it. */
export function renderAiProbeCodePdf(code: string): Buffer {
  if (!/^[34679ACDEFHJKLMNPRTUVWXY]{1,12}$/u.test(code)) throw new Error("invalid_probe_code");
  const content = `BT /F1 16 Tf 40 130 Td (AcademicCloud PDF capability test) Tj 0 -50 Td /F1 30 Tf (Code: ${code}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => { offsets.push(Buffer.byteLength(pdf, "latin1")); pdf += `${index + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((value) => `${String(value).padStart(10, "0")} 00000 n \n`).join("")}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

/** Reads back the code written by renderAiProbeCodePdf; for tests and the synthetic provider only. */
export function readAiProbeCodePdf(pdf: Buffer): string | null {
  return pdf.toString("latin1").match(/\(Code: ([34679ACDEFHJKLMNPRTUVWXY]{6})\) Tj/u)?.[1] ?? null;
}

/** Fixed embedding inputs: the first and third are identical, the second unrelated. */
export function aiEmbeddingProbeInputs(nonce: string): [string, string, string] {
  const related = `AcademicCloud embedding test ${aiProbeCode(nonce)}: a catalogue entry for a bilingual manuscript held in a university archive.`;
  return [related, "A short weather note: light rain is expected tomorrow afternoon.", related];
}

/** Fixed rerank inputs with exactly one relevant passage at a nonce-derived position. */
export function aiRerankProbeInputs(nonce: string): { query: string; documents: [string, string, string, string]; target: number } {
  const distractors = ["The reading room opens at nine in the morning.", "Light rain is expected later this week.",
    "Catalogue cards are filed by call number."];
  const target = createHash("sha256").update(`rerank\u0000${nonce}`).digest()[0]! % 4;
  const documents = [...distractors];
  documents.splice(target, 0, `The verification code for the AcademicCloud reranking test is ${aiProbeCode(nonce, "rerank")}.`);
  return { query: "Which passage gives the verification code for the AcademicCloud reranking test?",
    documents: documents as [string, string, string, string], target };
}
