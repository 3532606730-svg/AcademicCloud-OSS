import type { SqliteDocumentTextRepository } from "../persistence/sqlite/document-text-repository.js";
import { LIBRARY_PASSAGE_LIMITS, LIBRARY_TEXT_STATE_LIMITS, LIBRARY_TEXT_STATES, libraryTextState, type LibraryPassage, type LibraryPassageRef,
  type LibraryPassagesResult, type LibraryTextState, type LibraryTextStateItem, type LibraryTextStates, type TextSearchDocument, type TextSearchPage,
  type TextSearchResult } from "./document-text-model.js";
import { retrievePassages, tokenize } from "./document-retrieval.js";
import { listedDocuments, passageRange, RESEARCH_SEARCH_WINDOW, SEARCH_DOCUMENT_LIMIT, type SharedPassageRequest, type SharedPassageWindow } from "./indexed-passage-window.js";
import { graphemes, sourceSearchText, matchAll, matchAny, queryHighlights, queryTerms, queryUnits } from "./text-index.js";

export const TEXT_SEARCH_LIMITS = { maxQueryChars: 300, documents: 20, pagesPerDocument: 3, snippetChars: 160, snippetLead: 60 } as const;

export type { TextSearchDocument, TextSearchPage, TextSearchResult };

export class DocumentSearchError extends Error {
  constructor(readonly code: "invalid_query" | "invalid_passages" | "passages_changed") { super(code); this.name = "DocumentSearchError"; }
}
const ID = /^[A-Za-z0-9_-]{1,128}$/u;

/** The membership check and the query share one transaction, as in catalogue search. */
export interface LibraryMembership { withMember<T>(accountId: string, libraryId: string, work: (library: { id: string; ownerDomainId: string }) => T): T }

export function pageSnippet(text: string, literals: readonly string[], exact = false): Omit<TextSearchPage, "page"> {
  const project = exact ? (folded:string) => ({folded, range:(from:number, to:number):[number, number] => [from, to]}) : sourceSearchText;
  const page = project(text);
  let first = text.length;
  for (const literal of literals) {
    if (!literal) continue;
    const at = page.folded.indexOf(literal);
    if (at >= 0) first = Math.min(first, page.range(at, at + literal.length)[0]);
  }
  if (first === text.length) first = 0;
  const segments = graphemes.segment(text);
  let start = Math.max(0, first - TEXT_SEARCH_LIMITS.snippetLead);
  if (start > 0) {
    const space = text.indexOf(" ", start);
    if (space >= start && space < start + 20 && space < first) start = space + 1;
    start = segments.containing(start)?.index ?? start;
  }
  const limit = Math.min(text.length, Math.max(start + TEXT_SEARCH_LIMITS.snippetChars - 2, exact ? first + (literals[0]?.length ?? 0) : 0));
  const end = limit === text.length ? limit : segments.containing(limit)?.index ?? limit;
  const original = text.slice(start, end);
  const prefix = start ? "…" : "";
  const excerpt = project(original);
  const highlights: Array<[number, number]> = [];
  for (const literal of literals) {
    if (!literal) continue;
    for (let at = excerpt.folded.indexOf(literal); at >= 0; at = excerpt.folded.indexOf(literal, at + literal.length)) {
      const [from, to] = excerpt.range(at, at + literal.length);
      const range: [number, number] = [prefix.length + from, prefix.length + to];
      if (!highlights.some(([left, right]) => range[0] < right && left < range[1])) highlights.push(range);
    }
  }
  return { snippet: prefix + original + (end < text.length ? "…" : ""),
    quoteRange: [prefix.length, prefix.length + original.length], highlights: highlights.sort((a, b) => a[0] - b[0]) };
}

/** Full-text search over a Library's shared document text (ADR-059 §7). */
export class DocumentSearchService {
  constructor(private readonly libraries: LibraryMembership, private readonly repository: SqliteDocumentTextRepository) {}

  /** Workstations obtain one ranked page window and its immutable source versions directly from the Library that owns the index. */
  sharedPassageWindow(accountId:string, request:SharedPassageRequest): SharedPassageWindow {
    const {libraryId,query,offset,limit,source,documentId}=request;
    const terms=queryUnits(query), match=matchAny(terms);
    if (!query.trim() || query.length>1000 || !match || !Number.isSafeInteger(offset) || offset<0 ||
        !Number.isSafeInteger(limit) || limit<1 || limit>RESEARCH_SEARCH_WINDOW.max || (source && documentId)) throw new DocumentSearchError("invalid_query");
    return this.libraries.withMember(accountId,libraryId,() => {
      this.repository.refreshIndex();
      const sources=source ? [source] : null;
      const ranked=this.repository.iterateSharedCandidates(accountId,[{libraryId,sources,wholeSources:sources,selections:[]}],match,-1,documentId ?? source?.resourceId);
      const selected=[];
      let total=0;
      const docs=new Map<string,{source:NonNullable<typeof source>;libraryId:string;pages:number[]}>();
      for (const row of ranked) {
        if (row.kind!=="indexed") continue;
        if (total++ >= offset && selected.length < limit) selected.push(row);
        const doc=docs.get(row.source.resourceId);
        if (doc) doc.pages.push(row.physicalPage);
        else docs.set(row.source.resourceId,{source:row.source,libraryId,pages:[row.physicalPage]});
      }
      const entries:SharedPassageWindow["entries"]=[], literals=queryHighlights(query), tokens=new Set(tokenize(query));
      let bytes=0;
      for (const row of selected) {
        const page=this.repository.researchPage(libraryId,row.source.resourceId,row.source.sourceId,row.physicalPage,row.pageTextId);
        if (!page) throw new DocumentSearchError("passages_changed");
        bytes+=Buffer.byteLength(JSON.stringify(page),"utf8");
        if (entries.length && bytes>1024*1024) break;
        entries.push({source:row.source,page,range:passageRange(page.text,0,page.text.length,literals,tokens)});
      }
      // Bound the document list before serializing the HTTP response. A page window
      // may have shortened at the byte limit, so only project editions actually sent.
      const truncated=docs.size>SEARCH_DOCUMENT_LIMIT;
      const visible=truncated ? [...new Set(entries.map(e=>e.source.resourceId))].map(id=>docs.get(id)!) : [...docs.values()];
      return {libraryId,offset,total,nextOffset:offset+entries.length<total?offset+entries.length:null,
        entries,documents:listedDocuments(visible),...(truncated && {matchingDocuments:docs.size})};
    });
  }

  search(accountId: string, libraryId: string, query: string, superseded: boolean, options: { projectId?: string; resourceIds?: string[]; exact?: boolean; includePageTextId?: boolean; offset?: number; limit?: number } = {}): TextSearchResult {
    const units = queryUnits(query);
    if (!query.trim() || query.length > TEXT_SEARCH_LIMITS.maxQueryChars || !units.length) throw new DocumentSearchError("invalid_query");
    const offset = options.offset ?? 0, limit = options.limit ?? TEXT_SEARCH_LIMITS.documents;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > TEXT_SEARCH_LIMITS.documents)
      throw new DocumentSearchError("invalid_query");
    const match = matchAll(units), literals = options.exact ? [query] : queryHighlights(query);
    return this.libraries.withMember(accountId, libraryId, (library) => {
      this.repository.refreshIndex();
      const { totalDocuments, pages } = this.repository.searchDocuments({ libraryId: library.id, match, superseded,
        offset, limit, pagesPerDocument: TEXT_SEARCH_LIMITS.pagesPerDocument,
        ...(options.exact && { literal: query }),
        ...(options.resourceIds && { resourceIds: options.resourceIds }),
        ...(options.projectId && { project: { accountId, projectId: options.projectId } }) });
      const documents: TextSearchDocument[] = [];
      for (const hit of pages) {
        let doc = documents.at(-1);
        if (!doc || doc.fileId !== hit.fileId || doc.sourceId !== hit.sourceId) {
          doc = { ...(hit.source && {source:hit.source}), fileId:hit.fileId, sourceId:hit.sourceId,
            current:hit.current, title:hit.title, hitPages:hit.hitPages, pages:[] };
          documents.push(doc);
        }
        doc.pages.push({ page:hit.page, ...(options.includePageTextId && {pageTextId:hit.pageTextId}),
          ...pageSnippet(hit.text, literals, options.exact), ...(hit.contributor && {contributor:hit.contributor}), ...(hit.machineOcr && {machineOcr:true}) });
      }
      const end = offset + documents.length;
      return { ...(options.exact && {mode:"exact" as const}), documents, totalDocuments, offset,
        nextOffset: end < totalDocuments ? end : null, coverage: this.repository.coverage(library.id) };
    });
  }

  /**
   * Resume after a file in the complete ordered Library, not an offset in a changing job queue.
   * A finished job can leave the requested state between calls without skipping its neighbour.
   */
  textStates(accountId: string, libraryId: string, state: LibraryTextState, cursor?: string): LibraryTextStates {
    if (!LIBRARY_TEXT_STATES.includes(state)) throw new DocumentSearchError("invalid_query");
    return this.libraries.withMember(accountId, libraryId, (library) => {
      const counts = { text_waiting: 0, text_failed: 0, ocr_waiting: 0, ocr_failed: 0, no_text: 0, ready: 0 };
      const items: LibraryTextStateItem[] = [];
      let bytes = 0, afterCursor = cursor === undefined, more = false;
      for (const row of this.repository.textStates(library.id)) {
        const classified = libraryTextState(row);
        counts[classified.state]++;
        if (!afterCursor) { afterCursor = row.fileId === cursor; continue; }
        if (classified.state !== state || more) continue;
        if (items.length >= LIBRARY_TEXT_STATE_LIMITS.items) { more = true; continue; }
        const item: LibraryTextStateItem = { fileId: row.fileId, sourceId: row.sourceId, title: [...row.title].slice(0, LIBRARY_TEXT_STATE_LIMITS.titleChars).join(""), reason: classified.reason };
        if (state === "text_failed" && row.retryAvailable) item.retryAvailable = true;
        bytes += Buffer.byteLength(JSON.stringify(item));
        if (bytes > LIBRARY_TEXT_STATE_LIMITS.itemBytes) more = true;
        else items.push(item);
      }
      if (!afterCursor) throw new DocumentSearchError("invalid_query");
      return { counts, items, ...(cursor && {cursor}), ...(more && { nextCursor: items.at(-1)!.fileId }) };
    });
  }

  /** Server-side retrieval for a Library question: OR query, 40 best current pages, then R1 passages, at most 3 per document. */
  passages(accountId: string, libraryId: string, question: string): LibraryPassagesResult {
    const trimmed = question.trim(), terms = queryTerms(trimmed);
    if (!trimmed || trimmed.length > LIBRARY_PASSAGE_LIMITS.questionChars || !terms.length) throw new DocumentSearchError("invalid_query");
    return this.libraries.withMember(accountId, libraryId, (library) => {
      this.repository.refreshIndex();
      const hits = this.repository.searchPages({ libraryId: library.id, match: matchAny(terms), superseded: false, limit: LIBRARY_PASSAGE_LIMITS.rankedPages });
      const byPage = new Map(hits.map((hit) => [`${hit.fileId}\u0000${hit.page}`, hit]));
      const passages = retrievePassages(hits.map((hit) => ({ page: hit.page, text: hit.text, document: hit.fileId })), trimmed,
        { perDocumentLimit: LIBRARY_PASSAGE_LIMITS.perDocument }).map((passage): LibraryPassage => {
        const hit = byPage.get(`${passage.document}\u0000${passage.page}`)!;
        return { ref: { pageTextId: hit.pageTextId, start: passage.start, end: passage.end }, fileId: hit.fileId, sourceId: hit.sourceId, page: hit.page,
          title: hit.title, text: passage.text, ...(hit.contributor && {contributor:hit.contributor}), ...(hit.machineOcr ? { machineOcr: true as const } : {}) };
      });
      return { passages, coverage: this.repository.coverage(library.id) };
    });
  }

  /** Reloads passage refs for the ask route: member, active holding, current generation, exact bounds; any change fails closed. */
  resolvePassages(accountId: string, libraryId: string, refs: readonly LibraryPassageRef[]): LibraryPassage[] {
    if (!Array.isArray(refs) || refs.length < 1 || refs.length > LIBRARY_PASSAGE_LIMITS.passages) throw new DocumentSearchError("invalid_passages");
    for (const ref of refs) {
      if (!ref || typeof ref !== "object" || !ID.test(String(ref.pageTextId)) || !Number.isSafeInteger(ref.start) || !Number.isSafeInteger(ref.end)
        || ref.start < 0 || ref.end <= ref.start || ref.end - ref.start > LIBRARY_PASSAGE_LIMITS.passageChars) throw new DocumentSearchError("invalid_passages");
    }
    return this.libraries.withMember(accountId, libraryId, (library) => {
      const pages = this.repository.libraryPageTexts(library.id, [...new Set(refs.map((ref) => ref.pageTextId))]);
      let total = 0;
      const resolved = refs.map((ref): LibraryPassage => {
        const page = pages.get(ref.pageTextId);
        if (!page || ref.end > page.text.length) throw new DocumentSearchError("passages_changed");
        const text = page.text.slice(ref.start, ref.end);
        total += text.length;
        return { ref: { ...ref }, fileId: page.fileId, sourceId: page.sourceId, page: page.page, title: page.title, text, ...(page.contributor && {contributor:page.contributor}), ...(page.machineOcr ? { machineOcr: true as const } : {}) };
      });
      if (total > LIBRARY_PASSAGE_LIMITS.totalChars || resolved.some((passage, index) => resolved.some((other, at) => at !== index
        && other.ref.pageTextId === passage.ref.pageTextId && other.ref.start < passage.ref.end && passage.ref.start < other.ref.end))) throw new DocumentSearchError("invalid_passages");
      return resolved;
    });
  }
}
