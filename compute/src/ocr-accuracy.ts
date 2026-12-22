/**
 * Accuracy-based multi-script scholarly OCR evaluation (Q3).
 * Measures genuine recognition accuracy against ground truth (CER, WER, scholarly
 * normalized accuracy, and per-script Han / Latin / Mongolian / Cyrillic accuracy)
 * instead of relying solely on garbled-glyph heuristics.
 */

export interface ScriptAccuracyMetrics {
  readonly referenceChars: number;
  readonly hypothesisChars: number;
  readonly editDistance: number;
  readonly cer: number;
  readonly accuracy: number;
}

export interface OcrAccuracyReport {
  /** Exact Unicode NFC character error rate (edits / reference length). */
  readonly cer: number;
  /** User-perceived character clusters, including combining marks and selectors. */
  readonly graphemeCer: number;
  readonly graphemeReferenceLength: number;
  readonly graphemeHypothesisLength: number;
  /** Exact character accuracy clamped to [0, 1]. */
  readonly charAccuracy: number;
  /** Scholarly normalized CER (ignores whitespace/line-wrap diffs, strict on every letter/character). */
  readonly scholarlyCer: number;
  /** Scholarly normalized character accuracy clamped to [0, 1]. */
  readonly scholarlyCharAccuracy: number;
  /** Token / word error rate (CJK characters treated as individual tokens, Latin/Mongolian words grouped). */
  readonly wer: number;
  readonly wordAccuracy: number;
  readonly referenceLength: number;
  readonly hypothesisLength: number;
  readonly exactEditDistance: number;
  readonly scholarlyEditDistance: number;
  readonly byScript: {
    readonly han: ScriptAccuracyMetrics | null;
    readonly latin: ScriptAccuracyMetrics | null;
    readonly mongolian: ScriptAccuracyMetrics | null;
    readonly cyrillic: ScriptAccuracyMetrics | null;
  };
  readonly verdict: "excellent" | "good" | "acceptable" | "poor";
}

/** O(min(m, n)) memory Levenshtein edit distance over Unicode codepoint / token arrays. */
export function levenshteinArray(a: readonly string[], b: readonly string[]): number {
  let s1 = a;
  let s2 = b;
  if (s1.length < s2.length) {
    s1 = b;
    s2 = a;
  }
  const m = s1.length;
  const n = s2.length;
  if (n === 0) return m;

  let prev = new Int32Array(n + 1);
  let curr = new Int32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ch1 = s1[i - 1]!;
    for (let j = 1; j <= n; j++) {
      const cost = ch1 === s2[j - 1]! ? 0 : 1;
      const del = prev[j]! + 1;
      const ins = curr[j - 1]! + 1;
      const sub = prev[j - 1]! + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n]!;
}

function normalizeExact(text: string): string {
  return text.normalize("NFC").replace(/\r\n?/gu, "\n").trim();
}

function normalizeScholarly(text: string): string {
  return text
    .normalize("NFC")
    // U+202F may be an orthographic suffix separator in Mongolian.
    .replace(/[^\S\u202F]+/gu, "")
    .replace(/[，,]/gu, "，")
    .replace(/[。\.]/gu, "。")
    .replace(/[：:]/gu, "：")
    .replace(/[；;]/gu, "；")
    .replace(/[（(]/gu, "（")
    .replace(/[）)]/gu, "）")
    .replace(/[“”"「」『』]/gu, '"');
}

function tokenizeScholarly(text: string): string[] {
  const tokens: string[] = [];
  const regex = /\p{Script=Han}|[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Mongolian}\d]+/gu;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text.normalize("NFC"))) !== null) {
    tokens.push(m[0]);
  }
  return tokens;
}

function scriptMetrics(refText: string, hypText: string, pattern: RegExp): ScriptAccuracyMetrics | null {
  const refChars = [...refText.normalize("NFC")].filter((c) => pattern.test(c));
  if (refChars.length === 0) return null;
  const hypChars = [...hypText.normalize("NFC")].filter((c) => pattern.test(c));
  const dist = levenshteinArray(refChars, hypChars);
  const cer = dist / refChars.length;
  return {
    referenceChars: refChars.length,
    hypothesisChars: hypChars.length,
    editDistance: dist,
    cer: Number(cer.toFixed(4)),
    accuracy: Number(Math.max(0, 1 - cer).toFixed(4)),
  };
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function errorRate(reference: readonly string[], hypothesis: readonly string[], edits: number) {
  return reference.length ? edits / reference.length : (hypothesis.length ? 1 : 0);
}

export function evaluateOcrAccuracy(groundTruth: string, hypothesis: string): OcrAccuracyReport {
  const refNfc = normalizeExact(groundTruth);
  const hypNfc = normalizeExact(hypothesis);
  const refExact = [...refNfc];
  const hypExact = [...hypNfc];
  const refGraphemes = [...graphemeSegmenter.segment(refNfc)].map(unit => unit.segment);
  const hypGraphemes = [...graphemeSegmenter.segment(hypNfc)].map(unit => unit.segment);
  const graphemeDist = levenshteinArray(refGraphemes, hypGraphemes);
  const exactDist = levenshteinArray(refExact, hypExact);
  const cer = errorRate(refExact, hypExact, exactDist);

  const refSchol = [...normalizeScholarly(groundTruth)];
  const hypSchol = [...normalizeScholarly(hypothesis)];
  const scholDist = levenshteinArray(refSchol, hypSchol);
  const scholarlyCer = errorRate(refSchol, hypSchol, scholDist);

  const refTokens = tokenizeScholarly(groundTruth);
  const hypTokens = tokenizeScholarly(hypothesis);
  const wordDist = levenshteinArray(refTokens, hypTokens);
  const wer = errorRate(refTokens, hypTokens, wordDist);

  const scholarlyCharAccuracy = Math.max(0, 1 - scholarlyCer);
  let verdict: OcrAccuracyReport["verdict"];
  if (scholarlyCharAccuracy >= 0.98) verdict = "excellent";
  else if (scholarlyCharAccuracy >= 0.95) verdict = "good";
  else if (scholarlyCharAccuracy >= 0.88) verdict = "acceptable";
  else verdict = "poor";

  return {
    cer: Number(cer.toFixed(4)),
    graphemeCer: Number(errorRate(refGraphemes, hypGraphemes, graphemeDist).toFixed(4)),
    graphemeReferenceLength: refGraphemes.length,
    graphemeHypothesisLength: hypGraphemes.length,
    charAccuracy: Number(Math.max(0, 1 - cer).toFixed(4)),
    scholarlyCer: Number(scholarlyCer.toFixed(4)),
    scholarlyCharAccuracy: Number(scholarlyCharAccuracy.toFixed(4)),
    wer: Number(wer.toFixed(4)),
    wordAccuracy: Number(Math.max(0, 1 - wer).toFixed(4)),
    referenceLength: refExact.length,
    hypothesisLength: hypExact.length,
    exactEditDistance: exactDist,
    scholarlyEditDistance: scholDist,
    byScript: {
      han: scriptMetrics(groundTruth, hypothesis, /\p{Script=Han}/u),
      latin: scriptMetrics(groundTruth, hypothesis, /\p{Script=Latin}/u),
      mongolian: scriptMetrics(groundTruth, hypothesis, /\p{Script=Mongolian}/u),
      cyrillic: scriptMetrics(groundTruth, hypothesis, /\p{Script=Cyrillic}/u),
    },
    verdict,
  };
}
