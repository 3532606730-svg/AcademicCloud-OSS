import type { SqliteDocumentTextRepository } from "../persistence/sqlite/document-text-repository.js";
import { retrievePassages } from "./document-retrieval.js";
import { matchAny, queryTerms } from "./text-index.js";
import { SHARED_READER_LIMITS, type SharedReaderPageResult, type SharedReaderPassage, type SharedReaderPassageCheck,
  type SharedReaderPassagesInput, type SharedReaderPassagesResult, type SharedReaderTextSource } from "./shared-reader-text-model.js";

const ID = /^[A-Za-z0-9_-]{1,128}$/u;
export class SharedReaderTextError extends Error {
  constructor(readonly code: "invalid_input" | "not_found") { super(code); this.name = "SharedReaderTextError"; }
}
export interface SharedReaderSourceAuthority { canRead(accountId: string, resourceId: string, sourceId: string): boolean }
const validPage = (page: unknown): page is number => typeof page === "number" && Number.isSafeInteger(page) && page >= 1 && page <= SHARED_READER_LIMITS.maxPages;
function exact(input: unknown, required: readonly string[], optional: readonly string[] = []): asserts input is Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input) || required.some((key) => !Object.hasOwn(input, key))
    || Object.keys(input).some((key) => !required.includes(key) && !optional.includes(key))) throw new SharedReaderTextError("invalid_input");
}
function source(input: Record<string, unknown>): SharedReaderTextSource {
  if (typeof input.resourceId !== "string" || typeof input.sourceId !== "string" || !ID.test(input.resourceId) || !ID.test(input.sourceId)) {
    throw new SharedReaderTextError("invalid_input");
  }
  return { resourceId: input.resourceId, sourceId: input.sourceId };
}

/** Optional read-only retrieval module. It never invokes an engine or persists account/private OCR. */
export class SharedReaderTextService {
  constructor(private readonly repository: SqliteDocumentTextRepository, private readonly authority: SharedReaderSourceAuthority) {}

  page(accountId: string, input: SharedReaderTextSource & { page: number }): SharedReaderPageResult {
    exact(input, ["resourceId", "sourceId", "page"]);
    const current = source(input);
    if (!validPage(input.page)) throw new SharedReaderTextError("invalid_input");
    return this.read(accountId, current, () => ({ pageText: this.repository.readerOcrPage(current.resourceId, current.sourceId, input.page as number) }));
  }

  passages(accountId: string, input: SharedReaderPassagesInput): SharedReaderPassagesResult {
    exact(input, ["resourceId", "sourceId", "question"], ["excludePages"]);
    const current = source(input);
    if (typeof input.question !== "string") throw new SharedReaderTextError("invalid_input");
    const question = input.question.trim();
    if (!question || question.length > SHARED_READER_LIMITS.questionChars || question.includes("\u0000")) throw new SharedReaderTextError("invalid_input");
    const excludePages = input.excludePages === undefined ? [] : input.excludePages;
    if (!Array.isArray(excludePages) || excludePages.length > SHARED_READER_LIMITS.excludedPages || !excludePages.every(validPage)
      || new Set(excludePages).size !== excludePages.length) throw new SharedReaderTextError("invalid_input");
    return this.read(accountId, current, (total,partial) => {
      this.repository.refreshIndex();
      const terms = queryTerms(question);
      const hits = terms.length ? this.repository.readerOcrSearch(current.resourceId, current.sourceId, matchAny(terms), excludePages, SHARED_READER_LIMITS.rankedPages) : [];
      const pages = new Map(hits.map((hit) => [hit.page, hit]));
      let remaining = SHARED_READER_LIMITS.totalChars;
      const passages = retrievePassages(hits, question).flatMap((passage): SharedReaderPassage[] => {
        const { lineGeometry: _geometry, ...stored } = pages.get(passage.page)!;
        let end = Math.min(passage.end, passage.start + SHARED_READER_LIMITS.passageChars, passage.start + remaining);
        // Retrieval chunks count Unicode code points; request/range limits count UTF-16 units.
        if (end < stored.text.length && /[\uD800-\uDBFF]/u.test(stored.text[end - 1] ?? "") && /[\uDC00-\uDFFF]/u.test(stored.text[end] ?? "")) end--;
        if (end <= passage.start) return [];
        const text = stored.text.slice(passage.start, end); remaining -= text.length;
        return [{ ...stored, text, ref: { pageTextId: stored.pageTextId, start: passage.start, end } }];
      });
      const coverage = this.repository.readerOcrCoverage(current.resourceId, current.sourceId, excludePages);
      return { passages, coverage: { ...coverage, total, limited: partial } };
    });
  }

  /** Repeated by the gateway immediately before the credential is used, through the same exact-source authority. */
  resolveDocumentPassages(accountId: string, resourceId: string, sourceId: string, passages: readonly SharedReaderPassageCheck[]): void {
    const refs = passages.filter((passage) => passage.sharedRef !== undefined);
    if (!refs.length) return;
    if (refs.length > SHARED_READER_LIMITS.passages) throw new SharedReaderTextError("invalid_input");
    for (const passage of refs) {
      exact(passage.sharedRef, ["pageTextId", "start", "end"]);
      const ref = passage.sharedRef;
      if (typeof ref.pageTextId !== "string" || !ID.test(ref.pageTextId) || !Number.isSafeInteger(ref.start) || !Number.isSafeInteger(ref.end)
        || ref.start < 0 || ref.end <= ref.start || ref.end - ref.start > SHARED_READER_LIMITS.passageChars || (passage.origin !== "ocr_machine" && passage.origin !== "human_correction") || !validPage(passage.page)) {
        throw new SharedReaderTextError("invalid_input");
      }
    }
    this.read(accountId, { resourceId, sourceId }, () => {
      const pages = this.repository.readerOcrPageRefs(resourceId, sourceId, refs.map((passage) => passage.sharedRef!.pageTextId));
      let total = 0;
      for (const passage of refs) {
        const ref = passage.sharedRef!, page = pages.get(ref.pageTextId);
        if (page && page.origin !== passage.origin) throw new SharedReaderTextError("invalid_input");
        if (!page || page.page !== passage.page || ref.end > page.text.length || page.text.slice(ref.start, ref.end) !== passage.text) throw new SharedReaderTextError("not_found");
        total += ref.end - ref.start;
      }
      if (total > SHARED_READER_LIMITS.totalChars) throw new SharedReaderTextError("invalid_input");
    });
  }

  private read<T>(accountId: string, current: SharedReaderTextSource, work: (total: number | null,partial:boolean) => T): T {
    const result = this.repository.withReaderSource(current.resourceId, current.sourceId, (total,partial) => {
      if (!this.authority.canRead(accountId, current.resourceId, current.sourceId)) throw new SharedReaderTextError("not_found");
      return work(total,partial);
    });
    if (!result) throw new SharedReaderTextError("not_found");
    return result.result;
  }
}
