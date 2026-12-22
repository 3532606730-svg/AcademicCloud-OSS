import { createCanvas } from "@napi-rs/canvas";
import type { PDFPageProxy } from "pdfjs-dist";
import { OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { TextContent } from "pdfjs-dist/types/src/display/api.js";
import type { ReaderOcrRegion } from "@academiccloud/compute-contracts";
import { withTimeout } from "./pdf-text.js";

type Span = [number, number];

// Rendering thousands of already extracted glyphs can dominate a native scan.
// Only pay for a separate operator list on dense pages. Unknown operators,
// Type 3 glyphs and text missing from the native layer need the normal ink check.
const textOnly = new Set([OPS.beginText, OPS.endText, OPS.dependency, OPS.setFont,
  OPS.moveText, OPS.setTextMatrix, OPS.nextLine, OPS.setLeading, OPS.setLeadingMoveText,
  OPS.setCharSpacing, OPS.setWordSpacing, OPS.setHScale, OPS.setTextRise, OPS.save,
  OPS.restore, OPS.transform, OPS.setFillRGBColor, OPS.setFillGray]);

async function onlyExtractedText(page: PDFPageProxy, content: TextContent, signal?: AbortSignal) {
  const { fnArray, argsArray } = await withTimeout(page.getOperatorList(), null, signal);
  const expected = content.items.map(item => "str" in item ? item.str : "").join("").replace(/\s/gu, "");
  let offset = 0;
  for (const [index, op] of fnArray.entries()) {
    if (textOnly.has(op)) continue;
    if (op !== OPS.showText) return false;
    for (const glyph of argsArray[index][0]) {
      if (typeof glyph === "number") continue;
      if (glyph.isSpace && glyph.unicode === " " && glyph.fontChar === " " && !glyph.operatorListId) continue;
      if (glyph.operatorListId || !glyph.isInFont || !glyph.unicode) return false;
      if (!expected.startsWith(glyph.unicode, offset)) return false;
      offset += glyph.unicode.length;
    }
  }
  return offset > 0 && offset === expected.length;
}

function runs(values: Uint8Array, threshold: number): Span[] {
  const result: Span[] = [];
  let start = 0;
  for (let i = 0; i <= values.length; i++) {
    if (values[i]) {
      if (i - start >= threshold) result.push([start, i]);
      start = i + 1;
    } else if (i === values.length && i - start >= threshold) result.push([start, i]);
  }
  return result;
}

// Require repeated bands of separated glyphs. A page number above a blank
// sheet, solid rules and continuous-tone illustrations are not OCR evidence.
function hasLines(pixels: Uint8ClampedArray, width: number, height: number, span: Span, transpose: boolean) {
  const length = transpose ? height : width;
  let lines = 0, thickness = 0;
  for (let i = span[0]; i <= span[1]; i++) {
    let count = 0, transitions = 0, last = false;
    if (i < span[1]) for (let j = 0; j < length; j++) {
      const offset = (transpose ? j * width + i : i * width + j) * 4;
      const dark = pixels[offset + 1]! < 160;
      if (dark) { count++; if (!last) transitions++; }
      last = dark;
    }
    if (transitions >= 5 && count < length * .55) thickness++;
    else if (count < 4) {
      if (thickness >= 3 && thickness <= length / 8) lines++;
      thickness = 0;
    }
  }
  return lines >= 2;
}

// Derive a conservative set of disjoint bands from this page only. Reject
// complex text transforms instead of painting over existing native glyphs.
export async function nativeTextGaps(page: PDFPageProxy, content: TextContent, signal?: AbortSignal): Promise<ReaderOcrRegion[]> {
  const base = page.getViewport({ scale: 1 });
  const scale = 640 / Math.max(base.width, base.height);
  if (!Number.isFinite(scale) || scale <= 0) return [];
  const viewport = page.getViewport({ scale });
  const width = Math.ceil(viewport.width), height = Math.ceil(viewport.height);
  if (Math.min(width, height) < 80) return [];
  const rows = new Uint8Array(height), columns = new Uint8Array(width);
  let characters = 0;
  for (const item of content.items) {
    if (!("str" in item) || !item.str.trim()) continue;
    characters += item.str.length;
    const [a, b, c, d, x, y] = item.transform as number[];
    if (b !== 0 || c !== 0 || !a || !d || a < 0 || d < 0 || !Number.isFinite(x) || !Number.isFinite(y) ||
        content.styles[item.fontName]?.vertical || !item.width || !item.height) return [];
    const [x0, y0] = viewport.convertToViewportPoint(x!, y! - .5 * item.height);
    const [x1, y1] = viewport.convertToViewportPoint(x! + item.width, y! + 1.25 * item.height);
    const mark = (axis: Uint8Array, left: number, right: number) => axis.fill(1,
      Math.max(0, Math.floor(Math.min(left, right)) - 2), Math.max(0, Math.ceil(Math.max(left, right)) + 2));
    mark(rows, y0!, y1!);
    mark(columns, x0!, x1!);
  }
  // Outer margins on ordinary printed pages are often broad. Avoid decoding
  // a full scan for those margins alone, especially on long image-backed books.
  const axes = [rows, columns].map(axis => runs(axis, Math.ceil(.18 * axis.length))
    .filter(([from, to]) => (from > 0 && to < axis.length) || to - from >= .35 * axis.length));
  if (!axes.some(spans => spans.length)) return [];
  if (characters >= 8192) {
    try {
      if (await onlyExtractedText(page, content, signal)) return [];
    } catch { signal?.throwIfAborted(); }
  }
  const canvas = createCanvas(width, height);
  try {
    const ctx = canvas.getContext("2d");
    // Inspect rendered ink directly, including bitmap masks and outlined glyphs.
    const render = page.render({ canvas: canvas as never, canvasContext: ctx as never, viewport, background: "white" });
    try { await withTimeout(render.promise, null, signal); }
    catch (error) { render.cancel(); throw error; }
    const pixels = ctx.getImageData(0, 0, width, height).data;
    const result: ReaderOcrRegion[] = [];
    for (const [axis, spans] of axes.entries()) for (const span of spans) {
      if (!hasLines(pixels, width, height, span, axis === 1)) continue;
      const length = axis === 0 ? height : width;
      const from = Math.ceil(10000 * span[0] / length), to = Math.floor(10000 * span[1] / length);
      result.push(axis === 0 ? [0, from, 10000, to] : [from, 0, to, 10000]);
    }
    return result;
  } finally { canvas.width = canvas.height = 1; }
}
