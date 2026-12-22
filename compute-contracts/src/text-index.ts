import { foldHistoricalVariants } from "./han-fold.js";

const STOPWORDS = new Set("a an and are as at be by for from has have in is it its of on or that the this to was were which with".split(" "));
const CJK_RUN = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+)/u;
const IS_CJK = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u;
const WORD = /[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}'’-]*/gu;

/** ADR-058 lexical matching only; evidence always retains the untouched source text. */
export function tokenize(text: string): string[] {
  return lexicalTokens(text, false);
}

/** Keep query bigrams contiguous. Append single characters only on the document
 * side, so a multi-character question never broadens to an OR of individual glyphs. */
export function pageTokens(text: string): string[] {
  return lexicalTokens(text, true);
}

function lexicalTokens(text: string, document: boolean): string[] {
  // Project index terms, query terms and highlights identically.
  const normalized = foldHistoricalVariants(text).replace(/\s+/gu, " ");
  const tokens: string[] = [];
  for (const part of normalized.split(CJK_RUN)) {
    if (IS_CJK.test(part)) {
      const characters = Array.from(part);
      if (characters.length === 1) tokens.push(characters[0]!);
      else {
        for (let i = 0; i < characters.length - 1; i++) tokens.push(characters[i]! + characters[i + 1]!);
        if (document) for (const character of characters) tokens.push(character);
      }
    } else for (const match of part.matchAll(WORD)) {
      const token = match[0];
      if (!/^[\x00-\x7F]$/u.test(token) && !STOPWORDS.has(token)) tokens.push(token);
    }
  }
  return tokens;
}

/** unicode61 splits at these characters, so index and query drop them alike (ADR-059 §4). */
export const indexTerm = (token: string): string => token.replace(/['’-]/gu, "");

/** Space-joined terms of one page in text order, duplicates kept, for the contentless FTS5 index. */
export function pageTerms(text: string): string {
  return pageTokens(text).map(indexTerm).filter(Boolean).join(" ");
}

const quoted = (terms: readonly string[]) => `"${terms.join(" ")}"`;

/** Each CJK run is a phrase of its bigrams; every other token is one quoted term. Empty when nothing is searchable. */
export function queryUnits(question: string): string[] {
  const normalized = foldHistoricalVariants(question).replace(/\s+/gu, " ");
  const units: string[] = [];
  for (const part of normalized.split(CJK_RUN)) {
    const terms = tokenize(part).map(indexTerm).filter(Boolean);
    if (!terms.length) continue;
    if (IS_CJK.test(part)) units.push(quoted(terms));
    else for (const term of terms) units.push(quoted([term]));
  }
  return [...new Set(units)];
}

/** Every distinct index term of a question, quoted alone: question retrieval ORs them so BM25 can rank partial matches. */
export function queryTerms(question: string): string[] {
  return [...new Set(tokenize(question).map(indexTerm).filter(Boolean))].map((term) => quoted([term]));
}

/** Literal strings a snippet highlights, folded like the index: CJK runs whole, other units as their single term. */
export function queryHighlights(question: string): string[] {
  const normalized = foldHistoricalVariants(question).replace(/\s+/gu, " ");
  const literals: string[] = [];
  for (const part of normalized.split(CJK_RUN)) {
    if (IS_CJK.test(part)) { if (part) literals.push(part); continue; }
    literals.push(...tokenize(part));
  }
  return [...new Set(literals)].sort((left, right) => right.length - left.length);
}

export const matchAll = (units: readonly string[]) => units.join(" AND ");
export const matchAny = (units: readonly string[]) => units.join(" OR ");
