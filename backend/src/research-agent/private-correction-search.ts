import { createHash } from "node:crypto";
import type { LocalOcrService } from "../local-ocr/service.js";
import type { ResearchPageCandidate, SqliteDocumentTextRepository } from "../persistence/sqlite/document-text-repository.js";
import { tokenize } from "../retrieval/document-retrieval.js";
import { listedDocuments, passageRange, RESEARCH_SEARCH_WINDOW, SEARCH_DOCUMENT_LIMIT, type ResearchSearchDocument } from "../retrieval/indexed-passage-window.js";
export { pageRanges, passageRange, type ResearchSearchDocument } from "../retrieval/indexed-passage-window.js";
import { indexTerm, matchAny, queryHighlights, queryUnits } from "../retrieval/text-index.js";
import { isStrictEvidenceScope, type AgentRunState, type CoreExecutionContext, type EvidenceRead, type SourceReadReceipt, type SourceVersion } from "./contracts.js";
import { INDEXED_READER_LIMITS, type IndexedEvidenceRead, type ResearchIndexedReader } from "./indexed-reader.js";
import type { ResearchProjectScope } from "./project-scope.js";
import { providerId, providerJson, providerObject, providerInteger, ResearchProviderError } from "./provider-model.js";
import { privateOcrTextRevision, type ResearchSourceReader } from "./source-reader.js";
import type { SourceReadInput } from "./store.js";

export const CORRECTION_SEARCH_RRF_K = 60;
export const CORRECTION_DISCOVERY_LIMIT = 20;
export { RESEARCH_SEARCH_WINDOW };
// Bound the number of source identities sent back with one window. For
// larger searches each window names exactly the editions it can read.
export { SEARCH_DOCUMENT_LIMIT };
export interface ResearchCombinedSearchResult {
  reads: EvidenceRead[];
  indexedOnly: false;
  privateCorrectionsIncluded: true;
  limitations: [] | ["account_private_machine_text_not_indexed"];
  unsupportedAccountResources: number;
  /** Count across all matching pages, even with windowed documents; `reads` are pages offset to offset + limit of them in rank order. */
  total: number;
  documents: ResearchSearchDocument[];
  matchingDocuments: number;
  offset: number;
  nextOffset: number | null;
}
interface Store {
  inRunTransaction<T>(context: CoreExecutionContext, work: (run: AgentRunState) => T): T;
  recordReads(context: CoreExecutionContext, inputs: readonly SourceReadInput[]): SourceReadReceipt[];
}
interface Window { candidate: ResearchPageCandidate; start: number; end: number; text: string }
/** Omitted/null libraryId names an account-owned project source (no Library holding). */
export interface PrivateOcrDiscoveryInput { libraryId?: string | null; source: SourceVersion; physicalPage: number; limit?: number }
export interface PrivateOcrDiscovery {
  source: SourceVersion; physicalPage: number; hasMore: boolean;
  results: { resultId: string; revision: number; hasCorrection: boolean; authoritative: boolean; textAvailable: boolean; ranges: { start: number; end: number }[] }[];
}
export function parsePrivateOcrDiscovery(value: unknown): PrivateOcrDiscoveryInput {
  providerObject(value, ["source", "physicalPage"], ["libraryId", "limit"]);
  if (value.libraryId !== undefined && value.libraryId !== null) providerId(value.libraryId);
  providerObject(value.source, ["resourceId", "sourceId", "artifactId", "artifactVersionId"]);
  for (const item of Object.values(value.source)) providerId(item);
  providerInteger(value.physicalPage, 1, 1_000_000);
  if (value.limit !== undefined) providerInteger(value.limit, 1, CORRECTION_DISCOVERY_LIMIT);
  return JSON.parse(providerJson(value)) as unknown as PrivateOcrDiscoveryInput;
}
function key(candidate: ResearchPageCandidate): string {
  return [candidate.kind, candidate.source.resourceId, String(candidate.physicalPage).padStart(7, "0"),
    candidate.kind === "indexed" ? candidate.pageTextId : candidate.resultId,
    candidate.range?.start ?? 0, candidate.range?.end ?? "whole"].join(":");
}
const cmp = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
/** Equal-weight reciprocal rank fusion (k=60), using ordinal positions only.
 * Private scores and shared BM25 are never compared. A shared-only stream keeps
 * its exact original order. This is a lexical heuristic, not an accuracy score. */
export function mergeResearchCandidates(streams: readonly (readonly ResearchPageCandidate[])[], limit: number): ResearchPageCandidate[] {
  const candidates = new Map<string, { candidate: ResearchPageCandidate; score: number }>();
  for (const stream of streams) stream.forEach((candidate, index) => {
    const id = key(candidate), prior = candidates.get(id), score = 1 / (CORRECTION_SEARCH_RRF_K + index + 1);
    candidates.set(id, { candidate, score: (prior?.score ?? 0) + score });
  });
  return [...candidates.values()].sort((a, b) => b.score - a.score ||
    Number(a.candidate.kind !== "private_ocr") - Number(b.candidate.kind !== "private_ocr") || cmp(key(a.candidate), key(b.candidate)))
    .slice(0, limit).map(value => value.candidate);
}
function scalar(text: string, at: number): boolean {
  return at === 0 || at === text.length || !(/[\uD800-\uDBFF]/u.test(text[at-1]!) && /[\uDC00-\uDFFF]/u.test(text[at]!));
}
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
function fail(code: "invalid_input" | "source_changed" | "budget_exhausted"): never { throw new ResearchProviderError(code); }

/** Actual account-private search and shared search use one authorized snapshot,
 * one global candidate/text bound and one ordered Core-issued receipt batch. */
export class ResearchPrivateCorrectionSearch {
  constructor(private readonly repository: SqliteDocumentTextRepository, private readonly scopes: ResearchProjectScope,
    private readonly store: Store, private readonly indexed: ResearchIndexedReader, private readonly privateReader: ResearchSourceReader) {}

  discover(context: CoreExecutionContext, value: unknown): PrivateOcrDiscovery {
    const input = parsePrivateOcrDiscovery(value), limit = input.limit ?? 4;
    return this.store.inRunTransaction(context, run => {
      const principal = { accountId: context.authenticatedAccountId, authRevision: context.authRevision };
      if (input.libraryId === undefined || input.libraryId === null) {
        // A direct project member is a whole-source grant; there are no selection-only account grants.
        this.scopes.authorizeAccountProjectSource(context, run, input.source);
        const rows = this.repository.researchDiscoverAccountPrivate(principal.accountId, input.source.resourceId, input.source.sourceId, input.physicalPage, limit + 1);
        return { source: input.source, physicalPage: input.physicalPage, hasMore: rows.length > limit, results: rows.slice(0, limit).map(row => ({
          resultId: row.resultId, revision: row.revision, hasCorrection: row.hasCorrection, authoritative: row.authoritative, textAvailable: row.textAvailable,
          ranges: [{ start: 0, end: row.textUnits }] })) };
      }
      const libraryId = input.libraryId;
      const grant = this.scopes.authorizeSourceForPrincipal(principal, run, input.source, libraryId);
      const scopes = this.scopes.resolveSearch(context, run, { libraryId, ...(grant.projectId === null ? { wholeLibrary: true } : { projectId: grant.projectId }) }).scopes;
      const scope = scopes.find(s => s.libraryId === libraryId)!;
      const whole = scope.wholeSources === null || scope.wholeSources.some(source => source.resourceId === input.source.resourceId && source.sourceId === input.source.sourceId);
      const rows = this.repository.researchDiscoverPrivate(principal.accountId, scopes, input.source.resourceId, input.source.sourceId, input.physicalPage, limit + 1);
      return { source: input.source, physicalPage: input.physicalPage, hasMore: rows.length > limit, results: rows.slice(0, limit).map(row => ({
        resultId: row.resultId, revision: row.revision, hasCorrection: row.hasCorrection, authoritative: row.authoritative, textAvailable: row.textAvailable,
        ranges: whole ? [{ start: 0, end: row.textUnits }] : scope.selections.filter(selection => selection.source.resourceId === input.source.resourceId &&
          selection.source.sourceId === input.source.sourceId && selection.physicalPage === input.physicalPage &&
          selection.textRevision === privateOcrTextRevision(row.resultId, row.revision)).map(({ start, end }) => ({ start, end })),
      })) };
    });
  }

  discoverDevicePrivateOcr(context: CoreExecutionContext, value: unknown, localOcr: Pick<LocalOcrService, "results">): PrivateOcrDiscovery {
    const input = parsePrivateOcrDiscovery(value), limit = input.limit ?? 4;
    if (!input.libraryId) fail("invalid_input");
    return this.store.inRunTransaction(context, run => {
      if (isStrictEvidenceScope(run.envelope.scope) || run.envelope.scope.kind === "reader_selection" || run.envelope.scope.kind === "project") {
        throw new ResearchProviderError("tool_not_allowed");
      }
      if (run.envelope.scope.kind === "objects") {
        const allowed = new Set(run.envelope.scope.objectIds);
        const matched = run.envelope.referents.some(ref => allowed.has(ref.id) && (
          (ref.kind === "source" && ref.source.resourceId === input.source.resourceId && ref.source.sourceId === input.source.sourceId
            && ref.source.artifactId === input.source.artifactId && ref.source.artifactVersionId === input.source.artifactVersionId)
          || (ref.kind === "selection" && ref.selection.source.resourceId === input.source.resourceId && ref.selection.source.sourceId === input.source.sourceId
            && ref.selection.source.artifactId === input.source.artifactId && ref.selection.source.artifactVersionId === input.source.artifactVersionId)
        ));
        if (!matched) throw new ResearchProviderError("context_unavailable");
      } else {
        const expectedLibrary = run.envelope.scope.kind === "library" ? run.envelope.scope.libraryId : run.envelope.workspace.navigation.libraryId;
        if (!expectedLibrary) throw new ResearchProviderError("context_unavailable");
        if (expectedLibrary !== input.libraryId) throw new ResearchProviderError("tool_not_allowed");
      }
      const items = localOcr.results(context.authenticatedAccountId, {
        resourceId: input.source.resourceId, sourceId: input.source.sourceId, physicalPage: input.physicalPage,
      });
      return {
        source: input.source,
        physicalPage: input.physicalPage,
        hasMore: items.length > limit,
        results: items.slice(0, limit).map((item, idx) => {
          const text = item.correctedText !== null ? item.correctedText : item.machine.text;
          return {
            resultId: item.id,
            revision: item.revision,
            hasCorrection: item.correctedText !== null,
            authoritative: idx === 0,
            textAvailable: text !== null,
            ranges: text !== null ? [{ start: 0, end: text.length }] : [],
          };
        }),
      };
    });
  }

  async searchPassages(context: CoreExecutionContext, value: unknown): Promise<ResearchCombinedSearchResult> {
    providerObject(value, ["query"], ["libraryId", "projectId", "source", "documentId", "wholeLibrary", "limit", "offset"]);
    if (typeof value.query !== "string" || !value.query.trim() || value.query.length > INDEXED_READER_LIMITS.queryChars ||
      !value.query.isWellFormed() || value.query.includes("\0")) fail("invalid_input");
    if (value.libraryId !== undefined) providerId(value.libraryId); if (value.projectId !== undefined) providerId(value.projectId);
    if (value.documentId !== undefined) providerId(value.documentId);
    if (value.source !== undefined) { providerObject(value.source, ["resourceId", "sourceId", "artifactId", "artifactVersionId"]); for (const item of Object.values(value.source)) providerId(item); }
    if (value.wholeLibrary !== undefined && typeof value.wholeLibrary !== "boolean") fail("invalid_input");
    const limit = value.limit ?? RESEARCH_SEARCH_WINDOW.default; providerInteger(limit, 1, RESEARCH_SEARCH_WINDOW.max);
    const offset = value.offset ?? 0; providerInteger(offset, 0, Number.MAX_SAFE_INTEGER);
    // Each Chinese run is matched as written and each other word whole; a page matches when it holds any of them, so the count is exact.
    const query = value.query.trim(), units = queryUnits(query), match = matchAny(units), terms = [...new Set(tokenize(query).map(indexTerm).filter(Boolean))];
    if (!units.length || !terms.length) fail("invalid_input");
    const literals = queryHighlights(query), tokens = new Set(tokenize(query));
    const filters = { ...(value.libraryId === undefined ? {} : { libraryId: value.libraryId }), ...(value.projectId === undefined ? {} : { projectId: value.projectId }),
      ...(value.source === undefined ? {} : { source: value.source as unknown as SourceVersion }), ...(value.documentId === undefined ? {} : { documentId: value.documentId }),
      ...(value.wholeLibrary === undefined ? {} : { wholeLibrary: value.wholeLibrary as boolean }) };
    // Derived index progress has no evidence authority. Commit bounded batches
    // independently so cancellation/lease expiry can run and a later receipt
    // failure cannot roll back an entire corpus rebuild. Every batch resolves
    // current authorization again; no source text survives across the yield.
    while (true) {
      const refreshed = this.store.inRunTransaction(context, run => {
        const { scopes,accountSources } = this.scopes.resolveSearch(context, run, filters);
        return this.repository.refreshResearchCorrections(context.authenticatedAccountId, scopes,
          () => this.store.inRunTransaction(context, () => undefined),accountSources);
      });
      if (!refreshed) break;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    return this.store.inRunTransaction(context, run => {
      const resolved = this.scopes.resolveSearch(context, run, filters), scopes = resolved.scopes;
      const check = () => this.store.inRunTransaction(context, () => undefined);
      this.repository.refreshIndex();
      // Every matching page, not the best few, so the model can say how many there are and where (Owner, 18 November 2026).
      const shared = this.repository.researchSharedCandidates(context.authenticatedAccountId, scopes, match, -1);
      const corrected = this.repository.researchCorrectionCandidates(context.authenticatedAccountId, scopes, match, terms, -1, resolved.accountSources);
      const selections = this.repository.researchSelectionCandidates(context.authenticatedAccountId, scopes, terms, -1);
      // Shared results already have their final order when no corrections or
      // selection ranges participated. Avoid a second map and sort for that path.
      const ranked = corrected.length || selections.length
        ? mergeResearchCandidates([corrected, shared, selections], shared.length + corrected.length + selections.length)
        : shared;
      const window = ranked.slice(offset, offset + limit);
      const matched = new Set<string>();
      for (const row of ranked) matched.add(row.source.resourceId);
      const listed = matched.size > SEARCH_DOCUMENT_LIMIT ? new Set(window.map(row => row.source.resourceId)) : matched;
      const documents = new Map<string, { source: SourceVersion; libraryId: string | null; pages: number[] }>();
      for (const candidate of ranked) {
        if (!listed.has(candidate.source.resourceId)) continue;
        const entry = documents.get(candidate.source.resourceId);
        if (entry) entry.pages.push(candidate.physicalPage);
        else documents.set(candidate.source.resourceId, { source: candidate.source as SourceVersion, libraryId: candidate.libraryId, pages: [candidate.physicalPage] });
      }
      const picked: Window[] = [];
      for (const candidate of window) {
        check();
        if (candidate.ownership === "account") this.scopes.authorizeAccountProjectSource(context,run,candidate.source);
        else this.scopes.authorizeSource(context,run,candidate.source,candidate.libraryId);
        let text: string;
        if (candidate.kind === "private_ocr") {
          const actual = this.repository.researchCorrectionText(context.authenticatedAccountId, candidate.resultId, candidate.resultRevision);
          if (!actual) return fail("source_changed");
          text = actual.text;
        } else {
          const actual = this.repository.researchPage(candidate.libraryId, candidate.source.resourceId, candidate.source.sourceId, candidate.physicalPage, candidate.pageTextId);
          if (!actual || sha(actual.text) !== actual.textDigest) return fail("source_changed");
          text = actual.text;
        }
        const { start, end } = candidate.range ?? { start: 0, end: text.length };
        if (!text.isWellFormed() || end > text.length || start > end || !scalar(text, start) || !scalar(text, end)) return fail("source_changed");
        const passage = passageRange(text, start, end, literals, tokens);
        picked.push({ candidate, ...passage, text: text.slice(passage.start, passage.end) });
      }
      const prepared = picked.map(({ candidate, start, end }) => candidate.kind === "private_ocr"
        ? this.privateReader.preparePrivateOcr(context, { libraryId: candidate.libraryId, source: candidate.source, physicalPage: candidate.physicalPage,
          resultId: candidate.resultId, resultRevision: candidate.resultRevision, range: { start, end } })
        : this.indexed.preparePage(context, { libraryId: candidate.libraryId, source: candidate.source, physicalPage: candidate.physicalPage,
          pageTextId: candidate.pageTextId, range: { start, end } }));
      if (prepared.reduce((n, current) => n + current.input.contentBytes, 0) > INDEXED_READER_LIMITS.totalBytes) return fail("budget_exhausted");
      const receipts = prepared.length ? this.store.recordReads(context, prepared.map(current => current.input)) : [];
      return { reads: prepared.map((current, i) => ({ evidenceId: receipts[i]!.id, receipt: receipts[i]!, text: current.text,
        ...("representation" in current ? { representation: current.representation as IndexedEvidenceRead["representation"] } : {}) })),
      indexedOnly: false, privateCorrectionsIncluded: true, limitations: resolved.accountSources.length ? ["account_private_machine_text_not_indexed"] : [], unsupportedAccountResources: resolved.unsupportedAccountResources,
      total: ranked.length, offset, nextOffset: offset + limit < ranked.length ? offset + limit : null,
      matchingDocuments: matched.size, documents: listedDocuments([...documents.values()]) };
    });
  }
}
