/**
 * ADR-079: deterministic collation of witnesses that Core has already read and verified.
 * The model interprets variants; this module only aligns the exact texts it is given.
 * Nothing here reads a source, calls a model or decides what a difference means.
 */
import { LOCAL_RESEARCH_LIMITS } from "./local-research.js";
import { foldHan } from "./han-fold.js";

export interface CollationOptions {
  /** Drop punctuation units before alignment (modern editors often add or change punctuation). */
  ignorePunctuation: boolean;
  /** Treat traditional and simplified forms of the same Han character as equal (variants are still reported in their written form). */
  foldVariants: boolean;
}
export interface CollationUnit { text: string; key: string; start: number; end: number }
export type VariantKind = "substitution" | "omission" | "addition";
export interface CollationVariant {
  kind: VariantKind;
  /** Base witness text in its written form ("" for an addition in the compared witness). */
  base: string;
  /** Compared witness text in its written form ("" for an omission). */
  witness: string;
  baseStart: number;
  witnessStart: number;
  /** Up to eight units of base text before the variant, for orientation only. */
  context: string;
}
export interface CollationComparison {
  comparable: boolean;
  reason?: "too_divergent" | "too_long";
  baseUnits: number;
  witnessUnits: number;
  matchedUnits: number;
  /** matchedUnits / max(baseUnits, witnessUnits); 1 when both are empty. */
  similarity: number;
  variantCount: number;
  variants: CollationVariant[];
  variantsTruncated: boolean;
}

export const COLLATION_LIMITS = Object.freeze({ units: LOCAL_RESEARCH_LIMITS.witnessTextChars, edits: 2_000, variants: 300, contextUnits: 8 });

const HAN_LIKE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Tangut}\p{Script=Khitan_Small_Script}]/u;
const WORD = /[\p{L}\p{M}\p{N}\u202F\u180E]/u;
const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" });
const SPACE = /\s/u;

/** Han-like characters are compared one by one; other letters and digits as whole words; every other visible character alone. */
export function collationUnits(text: string, options: CollationOptions): CollationUnit[] {
  const units: CollationUnit[] = [];
  let word: { text: string; start: number } | null = null;
  const flush = (end: number) => {
    if (!word) return;
    units.push({ text: word.text, key: word.text.normalize("NFKC").toLocaleLowerCase("und"), start: word.start, end });
    word = null;
  };
  let offset = 0;
  for (const {segment: character} of graphemes.segment(text)) {
    const start = offset;
    offset += character.length;
    if (HAN_LIKE.test(character)) {
      flush(start);
      const key = character.normalize("NFKC");
      units.push({ text: character, key: options.foldVariants ? foldHan(key) : key, start, end: offset });
    } else if (WORD.test(character)) {
      if (word) word.text += character; else word = { text: character, start };
    } else {
      flush(start);
      if (SPACE.test(character) || options.ignorePunctuation) continue;
      units.push({ text: character, key: character.normalize("NFKC"), start, end: offset });
    }
  }
  flush(offset);
  return units;
}

type Op = { kind: "equal" | "delete" | "insert"; a: number; b: number };

/** Myers O((N+M)D) shortest edit script over unit keys. Returns null when more than `maxEdits` edits are needed. */
export function shortestEditScript(a: readonly string[], b: readonly string[], maxEdits: number): Op[] | null {
  const n = a.length, m = b.length, max = n + m, offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= Math.min(max, maxEdits); d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[k - 1 + offset]! < v[k + 1 + offset]!) ? v[k + 1 + offset]! : v[k - 1 + offset]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[k + offset] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
    if (found >= 0) break;
    trace.push(v.slice(offset - d, offset + d + 1));
  }
  if (found < 0) return null;
  const ops: Op[] = [];
  let x = n, y = m;
  for (let d = found; d > 0; d--) {
    const previous = trace[d - 1]!;
    const at = (k: number) => previous[k + (d - 1)]!;
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const previousK = down ? k + 1 : k - 1;
    const previousX = at(previousK), previousY = previousX - previousK;
    const startX = down ? previousX : previousX + 1;
    while (x > startX) { x--; y--; ops.push({ kind: "equal", a: x, b: y }); }
    if (down) ops.push({ kind: "insert", a: previousX, b: previousY });
    else ops.push({ kind: "delete", a: previousX, b: previousY });
    x = previousX; y = previousY;
  }
  while (x > 0 && y > 0) { x--; y--; ops.push({ kind: "equal", a: x, b: y }); }
  return ops.reverse();
}

const joinUnits = (units: readonly CollationUnit[], source: string): string =>
  units.length ? source.slice(units[0]!.start, units[units.length - 1]!.end) : "";

/** Align one witness against the base and group every run of edits into one variant. */
export function collateWitness(baseText: string, witnessText: string, options: CollationOptions): CollationComparison {
  const base = collationUnits(baseText, options), witness = collationUnits(witnessText, options);
  const empty = { baseUnits: base.length, witnessUnits: witness.length, matchedUnits: 0, similarity: 0, variantCount: 0, variants: [], variantsTruncated: false };
  if (base.length > COLLATION_LIMITS.units || witness.length > COLLATION_LIMITS.units) return { comparable: false, reason: "too_long", ...empty };
  // Equal margins cost no edits. Keep the original cursors for citations and context.
  if (Math.abs(base.length - witness.length) > COLLATION_LIMITS.edits) return { comparable: false, reason: "too_divergent", ...empty };
  const shared = Math.min(base.length, witness.length);
  let prefix = 0, suffix = 0;
  while (prefix < shared && base[prefix]!.key === witness[prefix]!.key) prefix++;
  while (prefix + suffix < shared && base[base.length - 1 - suffix]!.key === witness[witness.length - 1 - suffix]!.key) suffix++;
  const keys = (units: CollationUnit[]) => units.slice(prefix, units.length - suffix).map(unit => unit.key);
  const ops = shortestEditScript(keys(base), keys(witness), COLLATION_LIMITS.edits);
  if (!ops) return { comparable: false, reason: "too_divergent", ...empty };
  const variants: CollationVariant[] = [];
  let matched = prefix + suffix, count = 0, deleted: CollationUnit[] = [], inserted: CollationUnit[] = [], baseCursor = prefix, witnessCursor = prefix;
  const close = () => {
    if (!deleted.length && !inserted.length) return;
    count++;
    if (variants.length < COLLATION_LIMITS.variants) {
      const before = base.slice(Math.max(0, baseCursor - deleted.length - COLLATION_LIMITS.contextUnits), baseCursor - deleted.length);
      variants.push({
        kind: deleted.length && inserted.length ? "substitution" : deleted.length ? "omission" : "addition",
        base: joinUnits(deleted, baseText), witness: joinUnits(inserted, witnessText),
        baseStart: deleted[0]?.start ?? base[baseCursor - deleted.length]?.start ?? baseText.length,
        witnessStart: inserted[0]?.start ?? witness[witnessCursor - inserted.length]?.start ?? witnessText.length,
        context: joinUnits(before, baseText),
      });
    }
    deleted = []; inserted = [];
  };
  for (const op of ops) {
    if (op.kind === "equal") { close(); matched++; baseCursor++; witnessCursor++; }
    else if (op.kind === "delete") { deleted.push(base[prefix + op.a]!); baseCursor++; }
    else { inserted.push(witness[prefix + op.b]!); witnessCursor++; }
  }
  close();
  const longest = Math.max(base.length, witness.length);
  return { comparable: true, baseUnits: base.length, witnessUnits: witness.length, matchedUnits: matched,
    similarity: longest === 0 ? 1 : Number((matched / longest).toFixed(4)), variantCount: count, variants, variantsTruncated: count > variants.length };
}
