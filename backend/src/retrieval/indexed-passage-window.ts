import { chunkPages, pageTokens } from "./document-retrieval.js";
import { sourceSearchText } from "./text-index.js";
import { TOOL_CALL_RECEIPTS, type SourceVersion } from "../research-agent/contracts.js";
import type { ResearchIndexedPage } from "../persistence/sqlite/document-text-repository.js";

/** A passage starts this many characters before the first match and runs to at least this length. */
const PASSAGE = { lead: 150, chars: 450 } as const;
/** Count all matching pages. A window can issue at most one receipt per returned passage. */
export const RESEARCH_SEARCH_WINDOW = { default: 20, max: TOOL_CALL_RECEIPTS } as const;
export const SEARCH_DOCUMENT_LIMIT = 128;
export interface ResearchSearchDocument { documentId: string; libraryId: string | null; source: SourceVersion; matchingPages: number; pages: string }
/** "2, 18, 51–53": a document's matching pages with runs collapsed. */
export function pageRanges(pages: readonly number[]): string {
  const sorted = [...new Set(pages)].sort((a, b) => a - b), parts: string[] = [];
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++;
    parts.push(j === i ? String(sorted[i]) : `${sorted[i]}–${sorted[j]}`);
    i = j + 1;
  }
  return parts.join(", ");
}
const lowSurrogate = (text: string, at: number) => at > 0 && at < text.length && /[\uDC00-\uDFFF]/u.test(text[at]!);
/** Where a page's passage sits within [start, end): around the first query word on it, else the chunk with the most query words. */
export function passageRange(text: string, start: number, end: number, literals: readonly string[], tokens: ReadonlySet<string>): { start: number; end: number } {
  const slice = text.slice(start, end), projection = sourceSearchText(slice);
  let first = -1, length = 0;
  for (const literal of literals) {
    if (!literal) continue;
    const at = projection.folded.indexOf(literal);
    if (at >= 0 && (first < 0 || at < first)) { first = at; length = literal.length; }
  }
  let from: number, to: number;
  if (first >= 0) {
    const [left, right] = projection.range(first, first + length);
    from = Math.max(0, left - PASSAGE.lead); to = Math.min(slice.length, Math.max(right, from + PASSAGE.chars));
  } else {
    // The index matched a form the literal search misses (a compatibility character, a word split differently).
    const chunks = chunkPages([{ page: 1, text: slice }]);
    if (!chunks.length) return { start, end };
    let best = chunks[0]!, score = -1;
    for (const chunk of chunks) {
      const hits = pageTokens(chunk.text).filter(token => tokens.has(token)).length;
      if (hits > score) { best = chunk; score = hits; }
    }
    from = best.start; to = best.end;
  }
  if (lowSurrogate(slice, from)) from -= 1;
  if (lowSurrogate(slice, to)) to += 1;
  return { start: start + from, end: start + to };
}
/** Page lists of documents past what one stored tool result holds keep only their counts; a documentId search lists their pages. */
const LISTED_PAGE_CHARS = 120_000;
export function listedDocuments(entries: { source: SourceVersion; libraryId: string | null; pages: number[] }[]): ResearchSearchDocument[] {
  let used = 0;
  return entries.sort((a, b) => b.pages.length - a.pages.length).map(entry => {
    const pages = pageRanges(entry.pages);
    used += pages.length;
    return { documentId: entry.source.resourceId, libraryId: entry.libraryId, source: entry.source, matchingPages: new Set(entry.pages).size,
      pages: used <= LISTED_PAGE_CHARS ? pages : "" };
  });
}

export interface SharedPassageRequest { libraryId: string; query: string; offset: number; limit: number; documentId?: string; source?: SourceVersion }
export interface SharedPassageWindow { libraryId: string; total: number; offset: number; nextOffset: number | null; matchingDocuments?: number; documents: ResearchSearchDocument[]; entries: { source: SourceVersion; page: ResearchIndexedPage; range: {start:number;end:number} }[] }

export type DeviceSourceFilter = Pick<SourceVersion,"resourceId"|"sourceId"> &
  Partial<Pick<SourceVersion,"artifactId"|"artifactVersionId">> & {libraryId?:string};
export type DevicePassageRequest = Omit<SharedPassageRequest,"libraryId"> & {
  libraryId:string|null; resourceIds?:string[]; sourceFilters?:DeviceSourceFilter[]; cacheOnly?:boolean; sharedOnly?:boolean;
};
export type DevicePassageWindow = Omit<SharedPassageWindow,"libraryId"|"entries"> & {
  libraryId:string|null; cached?:boolean; partial?:boolean;
  entries:(SharedPassageWindow["entries"][number] & {libraryId?:string})[];
};
