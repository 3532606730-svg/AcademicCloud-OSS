/**
 * Q3 Scholarly OCR Quality Assessment & Non-Destructive Multi-Script Normalization.
 * Strictly preserves traditional Chinese characters, variant glyphs, Classical Mongolian Unicode
 * (U+1800..U+18AF), and intentional line/paragraph breaks — never silently converts traditional -> simplified.
 */

export type OcrQualityGrade = "high" | "medium" | "low" | "empty";

export type OcrQualityIssue =
  | "empty_text"
  | "low_confidence"
  | "garbled_glyphs"
  | "excessive_fragmentation"
  | "truncated_output";

export interface OcrScriptBreakdown {
  readonly han: number;
  readonly latin: number;
  readonly mongolian: number;
  readonly cyrillic: number;
  readonly otherLetters: number;
  readonly totalChars: number;
}

export interface OcrQualityReport {
  readonly grade: OcrQualityGrade;
  readonly score: number; // 0..100 composite advisory score
  readonly issues: readonly OcrQualityIssue[];
  readonly scripts: OcrScriptBreakdown;
  readonly garbledRatio: number;
  readonly lineCount: number;
}

export function normalizeScholarlyOcrText(raw: string): string {
  return raw
    .replace(/\uFEFF/gu, "") // strip BOM
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, "") // strip non-printable control chars (preserve \t, \n, \r)
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/gu, ""))
    .join("\n")
    .replace(/\n{4,}/gu, "\n\n\n")
    .trim();
}

export function detectOcrScripts(text: string): OcrScriptBreakdown {
  const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  const latin = text.match(/\p{Script=Latin}/gu)?.length ?? 0;
  const mongolian = text.match(/[\u1800-\u18AF]/gu)?.length ?? 0;
  const cyrillic = text.match(/\p{Script=Cyrillic}/gu)?.length ?? 0;
  const allLetters = text.match(/\p{Letter}/gu)?.length ?? 0;
  const otherLetters = Math.max(0, allLetters - (han + latin + mongolian + cyrillic));
  const totalChars = [...text.replace(/\s+/gu, "")].length;
  return { han, latin, mongolian, cyrillic, otherLetters, totalChars };
}

export function assessOcrQuality(options: {
  text: string;
  confidence: number | null;
  truncated?: boolean;
}): OcrQualityReport {
  const normalized = normalizeScholarlyOcrText(options.text);
  const scripts = detectOcrScripts(normalized);
  const lines = normalized ? normalized.split("\n").filter((l) => l.trim().length > 0) : [];

  if (scripts.totalChars === 0) {
    return {
      grade: "empty",
      score: 0,
      issues: ["empty_text"],
      scripts,
      garbledRatio: 0,
      lineCount: 0,
    };
  }

  const issues: OcrQualityIssue[] = [];
  const replacementChars = normalized.match(/\uFFFD/gu)?.length ?? 0;
  const suspiciousSymbols = normalized.match(/[~`^|\\§¤¦¨¬¯´¸¿¡]{2,}/gu)?.length ?? 0;
  const garbledCount = replacementChars + suspiciousSymbols * 2;
  const garbledRatio = Number(Math.min(1, garbledCount / scripts.totalChars).toFixed(4));

  if (garbledRatio >= 0.04 || replacementChars >= 3) {
    issues.push("garbled_glyphs");
  }

  // Detect extreme single-character horizontal fragmentation on multi-line pages (not normal short labels)
  const singleCharLines = lines.filter((l) => [...l.trim()].length === 1).length;
  if (lines.length >= 12 && singleCharLines / lines.length > 0.65) {
    issues.push("excessive_fragmentation");
  }

  if (options.confidence !== null && options.confidence < 65) {
    issues.push("low_confidence");
  }
  if (options.truncated) {
    issues.push("truncated_output");
  }

  let score = options.confidence !== null ? options.confidence : 82;
  if (issues.includes("garbled_glyphs")) score -= Math.round(Math.min(45, garbledRatio * 200 + 15));
  if (issues.includes("excessive_fragmentation")) score -= 20;
  if (issues.includes("truncated_output")) score -= 10;
  score = Math.max(0, Math.min(100, Math.round(score)));

  const grade: OcrQualityGrade =
    score >= 80 && issues.length === 0
      ? "high"
      : score >= 55 && !issues.includes("garbled_glyphs")
        ? "medium"
        : "low";

  return {
    grade,
    score,
    issues,
    scripts,
    garbledRatio,
    lineCount: lines.length,
  };
}
