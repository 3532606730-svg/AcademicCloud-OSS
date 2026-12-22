import type { OcrEngineLineBox } from "@academiccloud/compute-contracts";

import type { OcrLineGeometry } from "./ocr-geometry.js";

/** One recognized line with its image-normalized box. */
interface Line { text: string; x: number; y: number; width: number; height: number }
/** A line left out of the page text, with its box kept (ADR-062 §2). */
export interface OcrMarginLine extends Line { reason: "folio" | "page_number" }
export interface OrderedOcrText { reordered: boolean; text: string; geometry: OcrLineGeometry; margin: OcrMarginLine[] }
export type OcrReadingOrder = "legacy_chinese" | "horizontal" | "vertical_rl" | "vertical_lr";

const TALL = 1.5;                // a line whose pixel height exceeds 1.5 times its width runs vertically, and the reverse runs across
const VERTICAL_SHARE = 0.5;      // a page is vertical when more than half of its characters sit in vertical lines
const SHARE = 0.5;               // a box belongs to a column, a row or a folio strip when half of its own extent lies inside it
const FOLIO_MAX_CHARACTERS = 16; // folio (版心) fragments are short: title, juan, section, leaf number
const FOLIO_REACH = 0.1;         // and lie within a tenth of the text width of the text's centre
const PAGE_NUMBER = /^[0-9０-９]{1,4}$/u;

const characters = (text: string) => [...text].length;
const overlap = (a0: number, a1: number, b0: number, b1: number) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
const inside = (line: Line, x0: number, x1: number) => overlap(line.x, line.x + line.width, x0, x1) > SHARE * line.width;
const sameRow = (a: Line, b: Line) => overlap(a.y, a.y + a.height, b.y, b.y + b.height) > SHARE * Math.min(a.height, b.height);
const centre = (group: readonly Line[]) => (Math.min(...group.map((line) => line.x)) + Math.max(...group.map((line) => line.x + line.width))) / 2;
const top = (group: readonly Line[]) => Math.min(...group.map((line) => line.y));
type ImageSize = { imageWidth: number; imageHeight: number };
const upright = (line: Line, image: ImageSize) => line.height * image.imageHeight > TALL * line.width * image.imageWidth;

/** A short upright box can continue the text between two established columns.
 * Require neighbours on both sides in the same row so an isolated label or
 * marginal numeral cannot establish a column on its own. */
export function isInsetColumn(line: Line, columns: readonly Line[], image: ImageSize): boolean {
  return upright(line, image) &&
    columns.some(other => other.x + other.width <= line.x && sameRow(line, other)) &&
    columns.some(other => line.x + line.width <= other.x && sameRow(line, other));
}

/** Connected groups under `related`, each in input order. */
function groups(lines: readonly Line[], related: (a: Line, b: Line) => boolean): Line[][] {
  const parent = lines.map((_, index) => index);
  const root = (index: number): number => parent[index] === index ? index : (parent[index] = root(parent[index]!));
  for (let a = 0; a < lines.length; a += 1) {
    for (let b = a + 1; b < lines.length; b += 1) if (related(lines[a]!, lines[b]!)) parent[root(a)] = root(b);
  }
  const byRoot = new Map<number, Line[]>();
  lines.forEach((line, index) => byRoot.set(root(index), [...(byRoot.get(root(index)) ?? []), line]));
  return [...byRoot.values()];
}

/**
 * The folio (版心) of a printed spread: short fragments lying mostly inside the strip of a short fragment that names a juan (卷)
 * near the text's centre. Strips are tested directly rather than by clustering, because table tiers do not share column positions
 * and clustering chains whole halves together.
 */
function folioLines(lines: readonly Line[]): Set<Line> {
  const folio = new Set<Line>();
  if (lines.length < 2) return folio;
  const middle = centre(lines), reach = FOLIO_REACH * (Math.max(...lines.map((line) => line.x + line.width)) - Math.min(...lines.map((line) => line.x)));
  const short = lines.filter((line) => characters(line.text) <= FOLIO_MAX_CHARACTERS);
  const seeds = short.filter((line) => line.text.includes("卷") && Math.abs(centre([line]) - middle) <= reach);
  for (const line of short) if (seeds.some((seed) => inside(line, seed.x, seed.x + seed.width))) folio.add(line);
  return folio;
}

/** Horizontal bands separated by empty strips: stacked spreads, or the tiers of a table. */
export function bands(lines: readonly Line[], minGap = 0): Line[][] {
  const result: Line[][] = [];
  let bottom = -Infinity;
  for (const line of [...lines].sort((a, b) => a.y - b.y)) {
    if (line.y > bottom + minGap) result.push([]);
    result.at(-1)!.push(line);
    bottom = Math.max(bottom, line.y + line.height);
  }
  return result;
}

/**
 * A band's columns, right to left. The largest boxes (main text, not the narrow halves of a 双行小注) anchor columns, and every
 * other box joins the anchor that covers most of its width, so a stray wide box cannot chain neighbouring columns together. In a
 * column, rows run top to bottom and side-by-side fragments right to left.
 */
export function verticalColumns(lines: readonly Line[], direction: -1 | 1): Line[][] {
  const anchors: Array<{ x0: number; x1: number; members: Line[]; merged: boolean }> = [];
  for (const line of [...lines].sort((a, b) => b.width * b.height - a.width * a.height)) {
    const cover = (anchor: { x0: number; x1: number }) => overlap(line.x, line.x + line.width, anchor.x0, anchor.x1);
    const matches = anchors.filter((anchor) => inside(line, anchor.x0, anchor.x1) ||
      (line.width > anchor.x1 - anchor.x0 && cover(anchor) > SHARE * (anchor.x1 - anchor.x0) &&
        !anchor.members.some(member => sameRow(line, member)))).sort((a, b) => cover(b) - cover(a));
    // A short heading (e.g. name above tall 双行小注) can have smaller area than either sub-column;
    // if it overlaps two unmerged side-by-side sub-columns without sharing their row, reunite the pair.
    if (matches.length >= 2) {
      const [first, second] = matches;
      const sideBySide = first!.members.some((a) => second!.members.some((b) => sameRow(a, b)));
      const disjointFromLine = !first!.members.some((m) => sameRow(line, m)) && !second!.members.some((m) => sameRow(line, m));
      const combinedWidth = Math.max(first!.x1, second!.x1) - Math.min(first!.x0, second!.x0);
      if (sideBySide && disjointFromLine && !first!.merged && !second!.merged && combinedWidth <= 2 * line.width) {
        first!.x0 = Math.min(first!.x0, second!.x0);
        first!.x1 = Math.max(first!.x1, second!.x1);
        first!.members.push(...second!.members, line);
        first!.merged = true;
        anchors.splice(anchors.indexOf(second!), 1);
        continue;
      }
    }
    if (matches[0]) matches[0].members.push(line);
    else anchors.push({ x0: line.x, x1: line.x + line.width, members: [line], merged: false });
  }
  return anchors.sort((a, b) => direction * (a.x0 + a.x1 - b.x0 - b.x1)).map(({ members }) =>
    groups(members, sameRow).sort((a, b) => top(a) - top(b)).flatMap((row) => {
      // A long annotation can overlap two fragments of its partner. Keep the
      // fragments on the same side in reading order despite horizontal jitter.
      const lanes = groups(row, (a, b) => !sameRow(a, b) &&
        overlap(a.x, a.x + a.width, b.x, b.x + b.width) > SHARE * Math.max(a.width, b.width));
      return lanes.sort((a, b) => direction * (centre(a) - centre(b))).flatMap(lane => lane.sort((a, b) => a.y - b.y));
    }));
}

/**
 * Reading order for machine OCR (ADR-062 §2, TASK_BOARD H3). PP-OCRv6 lists lines top to bottom and then left to right, which
 * scrambles vertical pages. On a vertical page this sets folio fragments and reprint page numbers apart, splits the page into bands
 * at empty strips, and reads each band's columns from right to left, straight across the folio. Lines that run across a vertical
 * page come first in their band. Fragments of one column join without a separator; columns are separate lines. Horizontal pages,
 * and pages without complete geometry, keep the engine's order. A configured
 * vertical layout supplies its column direction explicitly.
 */
export function orderOcrText(text: string, geometry: OcrLineGeometry, order: OcrReadingOrder = "legacy_chinese"): OrderedOcrText {
  const unchanged: OrderedOcrText = { reordered: false, text, geometry, margin: [] };
  if (order === "horizontal" || geometry.status !== "available" || geometry.lineBoxes.length === 0) return unchanged;
  const lines: Line[] = geometry.lineBoxes.map((box) => ({ text: text.slice(box.start, box.end), x: box.x, y: box.y, width: box.width, height: box.height }));
  if (lines.map((line) => line.text).join("\n") !== text) return unchanged;
  const { imageWidth, imageHeight } = geometry;
  const across = (line: Line) => line.width * imageWidth > TALL * line.height * imageHeight && characters(line.text) >= 3;
  let counted = 0, verticalCount = 0;
  for (const line of lines) {
    const count = characters(line.text);
    if (count < 3) continue;
    counted += count;
    if (upright(line, geometry)) verticalCount += count;
  }
  if (order === "legacy_chinese" && (counted === 0 || verticalCount / counted <= VERTICAL_SHARE)) return unchanged;

  const margin: OcrMarginLine[] = [];
  // Folio detection is part of the existing Chinese gazetteer policy. Other
  // explicitly configured layouts retain their lines and numerals.
  const numerals = order === "legacy_chinese" ? lines.filter(line => PAGE_NUMBER.test(line.text)) : [];
  const textLines = order === "legacy_chinese" ? lines.filter(line => !PAGE_NUMBER.test(line.text)) : [];
  const folio = folioLines(textLines.filter(line => !across(line)));
  const textBody = textLines.filter(line => !folio.has(line));
  const textTop = Math.min(...textBody.map(line => line.y));
  const textBottom = Math.max(...textBody.map(line => line.y + line.height));
  // A number overlapping the text block can be part of a column or table cell.
  const pageNumbers = new Set(textBody.length === 0 ? [] : numerals.filter(line =>
    line.y + line.height <= textTop || line.y >= textBottom));
  for (const line of lines) {
    if (pageNumbers.has(line)) margin.push({ ...line, reason: "page_number" });
    else if (folio.has(line)) margin.push({ ...line, reason: "folio" });
  }
  const body = lines.filter((line) => !pageNumbers.has(line) && !folio.has(line));
  const segments = bands(body).flatMap((band) => [...band.filter(across).map((line) => [line]), ...verticalColumns(band.filter((line) => !across(line)), order === "vertical_lr" ? 1 : -1)]);
  const lineBoxes: OcrEngineLineBox[] = [];
  let ordered = "";
  for (const segment of segments) {
    if (ordered) ordered += "\n";
    for (const line of segment) {
      lineBoxes.push({ start: ordered.length, end: ordered.length + line.text.length, x: line.x, y: line.y, width: line.width, height: line.height });
      ordered += line.text;
    }
  }
  return { reordered: true, text: ordered, geometry: { status: "available", imageWidth, imageHeight, lineBoxes }, margin };
}
