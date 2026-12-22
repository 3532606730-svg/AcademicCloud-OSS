import { pageTokens, tokenize } from "@academiccloud/compute-contracts/text-index";
export { pageTokens, tokenize };


export type DocumentTextOrigin = "native_text" | "ocr_machine" | "human_correction";
/** `document` distinguishes pages of several documents (ADR-059 §8); a single reader document leaves it unset. */
export interface DocumentTextPage { page: number; text: string; origin?: DocumentTextOrigin; document?: string }
export interface DocumentTextChunk extends DocumentTextPage { start: number; end: number }
export interface RetrievedPassage extends DocumentTextChunk { score: number }
export interface RetrievalOptions { perDocumentLimit?: number }

const SENTENCE_END = /[。！？.!?\n]/u;
export const hasDocumentText = (text: string) => Array.from(text.replace(/\s/gu, "")).length >= 20;
const representationKey = (page: DocumentTextPage) => `${page.document ?? ""}\u0000${page.page}:${page.origin ?? "native_text"}`;
const byDocument = (left: DocumentTextPage, right: DocumentTextPage) => {
  const a = left.document ?? "", b = right.document ?? "";
  return a < b ? -1 : a > b ? 1 : 0;
};

export function chunkPages(pages: readonly DocumentTextPage[]): DocumentTextChunk[] {
  const chunks: DocumentTextChunk[] = [];
  for (const source of pages) {
    const { page, text } = source;
    if (!hasDocumentText(text)) continue;
    // Count Unicode characters without cutting surrogate pairs; offsets still address the original JS string.
    const characters = Array.from(text), offsets = [0];
    for (const character of characters) offsets.push(offsets[offsets.length - 1]! + character.length);
    for (let start = 0; start < characters.length;) {
      let end = Math.min(start + 600, characters.length);
      if (end < characters.length) {
        for (let cut = end; cut >= Math.max(start + 1, end - 80); cut--) {
          if (SENTENCE_END.test(characters[cut - 1]!)) { end = cut; break; }
        }
      }
      const sourceStart = offsets[start]!, sourceEnd = offsets[end]!;
      chunks.push({ page, ...(source.origin === undefined ? {} : { origin: source.origin }), ...(source.document === undefined ? {} : { document: source.document }),
        start: sourceStart, end: sourceEnd, text: text.slice(sourceStart, sourceEnd) });
      if (end === characters.length) break;
      start = end - 150;
    }
  }
  return chunks;
}

export function retrievePassages(pages: readonly DocumentTextPage[], question: string, options: RetrievalOptions = {}): RetrievedPassage[] {
  const query = [...new Set(tokenize(question))];
  if (!query.length) return [];
  const chunks = chunkPages(pages), size = chunks.length;
  if (!size) return [];
  const terms = chunks.map((chunk) => pageTokens(chunk.text));
  const averageLength = terms.reduce((total, tokens) => total + tokens.length, 0) / size;
  if (!averageLength) return [];
  const frequencies = terms.map((tokens) => {
    const counts = new Map<string, number>();
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    return counts;
  });
  const documentFrequency = new Map(query.map((token) => [token, frequencies.reduce((count, terms) => count + Number(terms.has(token)), 0)]));
  const ranked = chunks.map((chunk, index) => {
    let score = 0;
    for (const token of query) {
      const frequency = frequencies[index]!.get(token) ?? 0;
      if (!frequency) continue;
      const matching = documentFrequency.get(token)!;
      const idf = Math.log(1 + (size - matching + 0.5) / (matching + 0.5));
      score += idf * frequency * (1.2 + 1) / (frequency + 1.2 * (1 - 0.75 + 0.75 * terms[index]!.length / averageLength));
    }
    return { ...chunk, score };
  }).sort((left, right) => right.score - left.score || byDocument(left, right) || left.page - right.page || left.start - right.start);
  const selected: RetrievedPassage[] = [];
  const perDocument = new Map<string, number>();
  let selectedChars = 0;
  for (const chunk of ranked) {
    if (chunk.score <= 0 || selected.length === 8) break;
    if (selectedChars + chunk.text.length > 12_000) continue;
    const used = perDocument.get(chunk.document ?? "") ?? 0;
    if (options.perDocumentLimit !== undefined && used >= options.perDocumentLimit) continue;
    selected.push(chunk); selectedChars += chunk.text.length; perDocument.set(chunk.document ?? "", used + 1);
  }
  selected.sort((left, right) => byDocument(left, right) || left.page - right.page || left.start - right.start);
  const sourceText = new Map(pages.map((page) => [representationKey(page), page.text]));
  const result: RetrievedPassage[] = [];
  for (const chunk of selected) {
    const previous = result[result.length - 1];
    if (previous && representationKey(previous) === representationKey(chunk) && chunk.start < previous.end) {
      previous.end = Math.max(previous.end, chunk.end);
      previous.text = sourceText.get(representationKey(chunk))!.slice(previous.start, previous.end);
      previous.score = Math.max(previous.score, chunk.score);
    } else result.push({ ...chunk });
  }
  return result;
}

export function coverage(pages: readonly DocumentTextPage[], total: number): { withText: number; total: number; textless: number; limited: boolean } {
  const withText = pages.filter((page) => hasDocumentText(page.text)).length;
  return { withText, total, textless: pages.length - withText, limited: total > 500 };
}
