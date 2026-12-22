import { GLOBAL_SEARCH_KINDS, type GlobalSearchEntityKind, type GlobalHybridSearchInput, type GlobalSearchMode } from "../contracts/global-search.js";
export type { GlobalSearchEntityKind, GlobalHybridSearchInput, GlobalSearchMode } from "../contracts/global-search.js";
import { withManuscriptText, indexSources } from "./semantic-index-sources.js";
import { foldHistoricalVariants } from "@academiccloud/compute-contracts/han-fold";
export { foldHistoricalVariants };
import { CURRENT_PROJECT_HOLDINGS, DEVICE_PROJECT_EVIDENCE, DEVICE_PROJECT_HOLDINGS, DEVICE_TRANSCRIPTION_SOURCES, READABLE_LIBRARY_SOURCES,
  READABLE_PROJECT_EVIDENCE, READABLE_TRANSCRIPTION_SOURCES, readableBinding } from "../workspace/document-source-access.js";
import { DOCUMENT_SOURCE_IDENTITIES } from "../persistence/sqlite/document-source-identity.js";
import { SqliteDocumentTextRepository } from "../persistence/sqlite/document-text-repository.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { DocumentSearchService } from "./document-search-service.js";
import type { LibraryService } from "../library/library-service.js";
import { SEARCH_QUERY_MAX_LENGTH } from "../library/search.js";
import { LocalSemanticVectorIndex, type SemanticEntityType } from "./semantic-vector-index.js";

export type GlobalSearchMatchKind = "exact" | "variant_folded" | "lexical_similarity" | "semantic_vector";

export interface GlobalHybridSearchHit {
  readonly id: string;
  readonly kind: GlobalSearchEntityKind;
  readonly title: string;
  readonly snippet: string;
  readonly matchKind: GlobalSearchMatchKind;
  readonly machineOcr?: true;
  readonly sharedCorrection?: true;
  readonly score: number;
  readonly locator: {
    readonly libraryId?: string;
    readonly fileId?: string;
    readonly sourceId?: string;
    readonly physicalPage?: number;
    readonly pageTextId?: string;
    readonly projectId?: string;
    readonly manuscriptId?: string;
    readonly entityId: string;
  };
  readonly updatedAt: string | null;
}

export interface SavedCorpusBinding {
  readonly kind: GlobalSearchEntityKind;
  readonly locator: GlobalHybridSearchHit["locator"];
  readonly projectSourceId?: string;
}

export interface GlobalHybridSearchResponse {
  readonly query: string;
  readonly normalizedQuery: string;
  readonly mode: GlobalSearchMode;
  readonly totalHits: number;
  readonly countsByKind: Record<GlobalSearchEntityKind, number>;
  readonly hits: readonly GlobalHybridSearchHit[];
  readonly coverage: { readonly scope: "bounded_candidates"; readonly semanticVectors: boolean; readonly privateFullTextIndex: false };
}

function charNgrams(text: string, n = 2): Map<string, number> {
  const clean = text.replace(/\s+/gu, "");
  const map = new Map<string, number>();
  if (clean.length < n) {
    if (clean) map.set(clean, 1);
    return map;
  }
  for (let i = 0; i <= clean.length - n; i++) {
    const gram = clean.slice(i, i + n);
    map.set(gram, (map.get(gram) ?? 0) + 1);
  }
  return map;
}

function ngramCosine(a: Map<string, number>, b: Map<string, number>): number {
  if (!a.size || !b.size) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (const [k, va] of a) {
    normA += va * va;
    const vb = b.get(k);
    if (vb) dot += va * vb;
  }
  for (const vb of b.values()) normB += vb * vb;
  if (!normA || !normB) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function extractSnippet(text: string, needle: string, foldedNeedle: string): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
  if (normalized.length <= 180) return normalized;
  let idx = normalized.indexOf(needle);
  if (idx < 0) idx = foldHistoricalVariants(normalized).indexOf(foldedNeedle);
  const start = idx > 40 ? idx - 40 : 0;
  const slice = normalized.slice(start, start + 180);
  return `${start > 0 ? "…" : ""}${slice}${start + 180 < normalized.length ? "…" : ""}`;
}

function scoreMatch(
  rawQuery: string,
  foldedQuery: string,
  queryTerms: readonly string[],
  queryGrams: Map<string, number>,
  title: string,
  body: string,
  mode: GlobalSearchMode,
  similar = true,
): { matchKind: GlobalSearchMatchKind; score: number } | null {
  const combinedRaw = `${title}\n${body}`;
  if (combinedRaw.includes(rawQuery)) {
    const inTitle = title.includes(rawQuery);
    return { matchKind: "exact", score: inTitle ? 120 : 100 };
  }
  if (mode === "exact") return null;

  const foldedTitle = foldHistoricalVariants(title);
  const foldedBody = foldHistoricalVariants(body);
  const foldedCombined = `${foldedTitle}\n${foldedBody}`;

  if (foldedCombined.includes(foldedQuery)) {
    return { matchKind: "variant_folded", score: foldedTitle.includes(foldedQuery) ? 95 : 80 };
  }
  let termHits = 0;
  let titleHits = 0;
  for (const term of queryTerms) {
    if (foldedTitle.includes(term)) { termHits++; titleHits++; }
    else if (foldedBody.includes(term)) termHits++;
  }
  if (termHits > 0) {
    const coverage = termHits / Math.max(1, queryTerms.length);
    return { matchKind: "variant_folded", score: Math.round(40 + coverage * 35 + titleHits * 8) };
  }
  if (!similar) return null;
  const sim = ngramCosine(queryGrams, charNgrams(foldedCombined.slice(0, 2000), 2));
  if (sim >= 0.22) {
    return { matchKind: "lexical_similarity", score: Math.round(sim * 55) };
  }
  return null;
}

// Every record is searched for the words of the query. Resemblance costs far more, so it covers the latest records only.
const SIMILAR_RECORDS = 2000;

// Core and the host's file preselection must match the same fields.
const privateRecords = {
  translation: { table: "document_translations", text: "NULL AS title, source_text, translated_text" },
  transcription: { table: "classical_transcriptions", text: "title, base_text AS source_text, punctuated_text AS translated_text" },
} as const;
type PrivateKind = keyof typeof privateRecords;
interface PrivateSearchText {
  readonly title: string | null;
  readonly source_text: string;
  readonly translated_text: string;
  readonly physical_page: number | null;
}

function privateRecordText(row: PrivateSearchText) {
  const body = row.source_text === row.translated_text ? row.source_text : `${row.source_text} ${row.translated_text}`;
  return {title: row.title ?? (row.physical_page ? `学术译文 (p.${row.physical_page})` : "学术译文"), body};
}

interface PageNoteText { readonly locator: string | null; readonly physical_page: number; readonly body: string }
const pageNoteText = (note: PageNoteText) => ({title: note.locator ?? `Page ${note.physical_page} note`, body: note.body});

interface EvidenceCardText {
  readonly locator: string | null; readonly physical_page: number | null;
  readonly original_text: string; readonly translation_text: string; readonly analysis_note: string;
}
const evidenceCardText = (card: EvidenceCardText) => ({
  title: card.locator ? `证据卡 (${card.locator})` : card.physical_page ? `证据卡 (p.${card.physical_page})` : "证据卡",
  body: `${card.original_text} ${card.translation_text} ${card.analysis_note}`,
});

export type DeviceRecordKind = PrivateKind | "page_note" | "evidence_card";
export const DEVICE_RECORD_KINDS: readonly DeviceRecordKind[] = ["page_note", "evidence_card", "translation", "transcription"];

function deviceRecordSql(kind: DeviceRecordKind) {
  // A page note names its exact original, but no Library. The host's proof supplies it.
  if (kind === "page_note") return `
    SELECT t.file_id, t.source_id, t.locator, t.physical_page, t.body FROM personal_page_notes t
    WHERE t.account_id=@account AND t.deleted_at IS NULL
      AND (@cached IS NULL OR (t.file_id,t.source_id) IN (SELECT value->>'$.resourceId',value->>'$.sourceId' FROM json_each(@cached)
        WHERE @library IS NULL OR value->>'$.libraryId'=@library))
      AND (@project IS NULL OR EXISTS (SELECT 1 FROM research_project_sources s JOIN research_projects p ON p.id=s.project_id AND p.account_id=s.account_id
        WHERE s.account_id=t.account_id AND s.project_id=@project AND s.file_id=t.file_id AND s.source_id=t.source_id
          AND (@library IS NULL OR s.library_id=@library)
          AND s.archived_at IS NULL AND s.kind='library_holding' AND p.archived_at IS NULL AND p.status<>'archived'))
    ORDER BY t.updated_at DESC, t.rowid DESC`;
  const {table, text} = kind === "evidence_card"
    ? {table:"research_project_evidence", text:"t.locator, t.original_text, t.translation_text, t.analysis_note"} : privateRecords[kind];
  return `
    SELECT t.file_id, t.source_id, t.physical_page, ${text} FROM ${table} t
    WHERE t.account_id=@account AND t.archived_at IS NULL AND t.source_id IS NOT NULL
      AND t.file_id IS NOT NULL AND t.library_id IS NOT NULL
      AND (@cached IS NULL OR (t.file_id,t.source_id,t.library_id) IN (SELECT value->>'$.resourceId',value->>'$.sourceId',value->>'$.libraryId' FROM json_each(@cached)))
      AND (@library IS NULL OR t.library_id=@library)
      AND (@project IS NULL OR t.project_id=@project) AND (t.project_id IS NULL OR EXISTS (
        SELECT 1 FROM research_projects p WHERE p.id=t.project_id AND p.account_id=t.account_id AND p.archived_at IS NULL AND p.status<>'archived'))
    ORDER BY t.updated_at DESC, t.rowid DESC`;
}

/** The exact originals quoted by matching private records, best match first. Only local Core and the native host see them.
 * The search itself reads the text again under current per-request grants before any excerpt reaches a renderer or a model. */
export function devicePrivateRecordMatches(database: SqliteDatabase, account: string,
  cached: readonly {resourceId: string; sourceId: string; libraryId: string}[] | "online", input: Record<string, unknown>,
  allowed: readonly DeviceRecordKind[] = DEVICE_RECORD_KINDS): {resourceId: string; sourceId: string}[] {
  const query = typeof input.query === "string" ? input.query.trim().normalize("NFC") : "";
  if (!query || query.length > 300 || !cached.length || (input.kinds !== undefined &&
    (!Array.isArray(input.kinds) || input.kinds.some(kind => !GLOBAL_SEARCH_KINDS.includes(kind))))) return [];
  if ((input.projectId !== undefined && typeof input.projectId !== "string") || (input.libraryId !== undefined && typeof input.libraryId !== "string")) return [];
  const folded = foldHistoricalVariants(query);
  const terms = folded.split(/[\s,;:，；：]+/u).filter(Boolean).slice(0, 12);
  const grams = charNgrams(folded);
  const matches = new Map<string, {resourceId: string; sourceId: string; score: number}>();
  type Row = PrivateSearchText & PageNoteText & EvidenceCardText & {file_id: string; source_id: string};
  for (const kind of allowed) {
    if (Array.isArray(input.kinds) && input.kinds.length && !input.kinds.includes(kind)) continue;
    const text = kind === "page_note" ? pageNoteText : kind === "evidence_card" ? evidenceCardText : privateRecordText;
    const rows = database.prepare<{account:string; cached:string|null; project:string|null; library:string|null}, Row>(deviceRecordSql(kind)).iterate({
      account, cached:cached === "online" ? null : JSON.stringify(cached), project: input.projectId ?? null, library: input.libraryId ?? null,
    });
    let read = 0;
    for (const row of rows) {
      const {title, body} = text(row);
      const match = scoreMatch(query, folded, terms, grams, title, body, input.mode === "exact" ? "exact" : "hybrid", ++read <= SIMILAR_RECORDS);
      if (!match) continue;
      const key = JSON.stringify([row.file_id, row.source_id]), known = matches.get(key);
      if (!known || match.score > known.score) matches.set(key, {resourceId:row.file_id, sourceId:row.source_id, score:match.score});
    }
  }
  return [...matches.values()].sort((a,b) => b.score - a.score).map(({resourceId, sourceId}) => ({resourceId, sourceId}));
}

export function devicePrivateRecordSearchTargets(database: SqliteDatabase, account: string,
  cached: readonly {resourceId: string; sourceId: string; libraryId: string}[] | "online", input: Record<string, unknown>) {
  return [...new Set(devicePrivateRecordMatches(database, account, cached, input).map(match => match.resourceId))];
}

function rankSearchHits(a: GlobalHybridSearchHit, b: GlobalHybridSearchHit) {
  return b.score - a.score || (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.id.localeCompare(b.id);
}

export function globalSearchResult(query:string, normalizedQuery:string, mode:GlobalSearchMode, hits:GlobalHybridSearchHit[], limit:number, semanticVectors = false):GlobalHybridSearchResponse {
  const countsByKind:Record<GlobalSearchEntityKind,number>={library_holding:0,library_page:0,page_note:0,evidence_card:0,project:0,project_memory:0,translation:0,transcription:0,manuscript:0};
  for(const hit of hits) countsByKind[hit.kind]++;
  return {query,normalizedQuery,mode,totalHits:hits.length,countsByKind,hits:hits.slice(0,limit),
    coverage:{scope:"bounded_candidates",semanticVectors,privateFullTextIndex:false}};
}

export class GlobalHybridSearchService {
  readonly semanticIndex: LocalSemanticVectorIndex;
  private readonly pageText: SqliteDocumentTextRepository;
  private readonly bindings: Record<PrivateKind, string>;
  constructor(
    private readonly database: SqliteDatabase,
    private readonly libraries: Pick<LibraryService, "listLibraries" | "listHoldings" | "searchHoldings" | "getHolding">,
    private readonly documentSearch: Pick<DocumentSearchService, "search">,
    private readonly deviceOnly = false,
  ) {
    this.bindings = {
      translation: readableBinding("t", "t.account_id", deviceOnly ? "device_transcription" : "document"),
      transcription: readableBinding("t", "t.account_id", deviceOnly ? "device_transcription" : "transcription"),
    };
    this.semanticIndex = new LocalSemanticVectorIndex(database);
    this.pageText = new SqliteDocumentTextRepository(database);
  }

  private resolveAuthorizedSemanticLocator(
    accountId: string,
    entityType: SemanticEntityType,
    entityId: string,
    projectId?: string,
    libraryId?: string,
  ): GlobalHybridSearchHit["locator"] | null {
    if (entityType === "page_note") {
      const row = this.database.prepare<[string, string], { file_id: string; source_id: string; physical_page: number }>(
        "SELECT file_id, source_id, physical_page FROM personal_page_notes WHERE id = ? AND account_id = ? AND deleted_at IS NULL",
      ).get(entityId, accountId);
      if (!row || !this.canReadSource(accountId, row.file_id, row.source_id, libraryId)) return null;
      if (projectId) {
        const linked = this.database.prepare(`SELECT 1 FROM (${CURRENT_PROJECT_HOLDINGS})
          WHERE project_id=? AND account_id=? AND file_id=? AND ? IN (source_id,legacy_version_id)`)
          .get(projectId, accountId, row.file_id, row.source_id);
        if (!linked) return null;
      }
      return { fileId: row.file_id, sourceId: row.source_id, physicalPage: row.physical_page, entityId };
    }
    if (entityType === "evidence_card") {
      const row = this.database.prepare<[string, string], { project_id: string; library_id: string | null; file_id: string | null; source_id: string | null; physical_page: number | null }>(
        `SELECT e.project_id, e.library_id, e.file_id, e.source_id, e.physical_page FROM research_project_evidence e
         JOIN research_projects p ON p.id = e.project_id AND p.account_id = e.account_id AND p.archived_at IS NULL AND p.status <> 'archived'
         WHERE e.id = ? AND e.account_id = ? AND e.archived_at IS NULL AND ${READABLE_PROJECT_EVIDENCE}`,
      ).get(entityId, accountId);
      if (!row || (projectId && row.project_id !== projectId) || !this.canReadSource(accountId, row.file_id, row.source_id, libraryId)) return null;
      return {
        projectId: row.project_id,
        ...(row.library_id ? { libraryId: row.library_id } : {}),
        ...(row.file_id ? { fileId: row.file_id } : {}),
        ...(row.source_id ? { sourceId: row.source_id } : {}),
        ...(row.physical_page ? { physicalPage: row.physical_page } : {}),
        entityId,
      };
    }
    if (entityType === "project_memory") {
      const row = this.database.prepare<[string, string], { project_id: string }>(
        `SELECT m.project_id FROM research_project_memory m
         JOIN research_projects p ON p.id = m.project_id AND p.account_id = m.account_id AND p.archived_at IS NULL AND p.status <> 'archived'
         WHERE m.id = ? AND m.account_id = ? AND m.archived_at IS NULL`,
      ).get(entityId, accountId);
      if (!row || (projectId && row.project_id !== projectId)) return null;
      return { projectId: row.project_id, entityId };
    }
    if (entityType === "manuscript") {
      const row = this.database.prepare<[string, string], { project_id: string }>(
        `SELECT ms.project_id FROM research_manuscripts ms
         JOIN research_projects p ON p.id = ms.project_id AND p.account_id = ms.account_id AND p.archived_at IS NULL AND p.status <> 'archived'
         WHERE ms.id = ? AND ms.account_id = ? AND ms.archived_at IS NULL`,
      ).get(entityId, accountId);
      if (!row || (projectId && row.project_id !== projectId)) return null;
      return { projectId: row.project_id, manuscriptId: entityId, entityId };
    }
    if (entityType === "translation") {
      const row = this.database.prepare<[string, string], { library_id: string | null; file_id: string | null; source_id: string | null; project_id: string | null; physical_page: number | null }>(
        `SELECT t.library_id, t.file_id, t.source_id, t.project_id, t.physical_page FROM document_translations t
         WHERE t.id = ? AND t.account_id = ? AND t.archived_at IS NULL
           AND ${readableBinding("t", "t.account_id", "document")}`,
      ).get(entityId, accountId);
      if (!row || (projectId && row.project_id !== projectId) || !this.canReadSource(accountId, row.file_id, row.source_id, libraryId)) return null;
      return {
        ...(row.library_id ? { libraryId: row.library_id } : {}),
        ...(row.file_id ? { fileId: row.file_id } : {}),
        ...(row.source_id ? { sourceId: row.source_id } : {}),
        ...(row.project_id ? { projectId: row.project_id } : {}),
        ...(row.physical_page ? { physicalPage: row.physical_page } : {}),
        entityId,
      };
    }
    if (entityType === "library_holding") {
      const sources = projectId ? CURRENT_PROJECT_HOLDINGS : READABLE_LIBRARY_SOURCES;
      const row = this.database.prepare<{account:string; file:string; library:string|null; project:string|null}, {library_id:string; source_id:string}>(`
        SELECT library_id,source_id FROM (${sources}) WHERE account_id=@account AND file_id=@file
        AND (@library IS NULL OR library_id=@library) ${projectId ? "AND project_id=@project" : ""} LIMIT 1`)
        .get({account:accountId, file:entityId, library:libraryId ?? null, project:projectId ?? null});
      if (!row) return null;
      return { libraryId: row.library_id, fileId: entityId, sourceId: row.source_id, entityId };
    }
    return null;
  }

  // Capture the exact search result and its active project association. Revalidate both
  // before projecting any persisted excerpt, even when the account still owns the report.
  savedCorpusBinding(accountId: string, projectId: string | null, kind: GlobalSearchEntityKind,
    locator: GlobalHybridSearchHit["locator"]): SavedCorpusBinding | null {
    if (kind === "transcription" || !locator?.entityId) return null;
    if (kind === "project") {
      const row = this.database.prepare("SELECT id FROM research_projects WHERE id=? AND account_id=? AND archived_at IS NULL AND status <> 'archived'")
        .get(locator.entityId, accountId);
      return row && (!projectId || projectId === locator.entityId) ? {kind, locator: {entityId:locator.entityId, projectId:locator.entityId}} : null;
    }
    const libraryHit = kind === "library_page" || kind === "library_holding";
    const current = libraryHit ? locator : this.resolveAuthorizedSemanticLocator(accountId, kind, locator.entityId, projectId ?? undefined, locator.libraryId);
    if (!current) return null;
    if (!current.fileId) return !libraryHit && !current.sourceId ? {kind, locator:current} : null;
    const {fileId, libraryId} = current;
    if (libraryHit && !libraryId) return null;
    const generation = this.readableSource(accountId, fileId, libraryId);
    if (!generation || (!current.sourceId && kind !== "library_holding")) return null;
    if (current.sourceId && current.sourceId !== generation.source_id && current.sourceId !== generation.legacy_version_id) return null;
    if (kind === "library_page" && (!libraryId || !current.physicalPage || !current.pageTextId ||
      !this.pageText.researchPage(libraryId, fileId, generation.source_id, current.physicalPage, current.pageTextId))) return null;
    let projectSourceId: string | undefined;
    if (projectId && (libraryHit || kind === "page_note")) {
      projectSourceId = this.database.prepare<[string,string,string,string], {id:string}>(`SELECT id FROM (${CURRENT_PROJECT_HOLDINGS})
        WHERE account_id=? AND project_id=? AND file_id=? AND source_id=? ORDER BY id LIMIT 1`)
        .get(accountId, projectId, fileId, generation.source_id)?.id;
      if (!projectSourceId) return null;
    }
    return {kind, locator:{...current, sourceId:generation.source_id}, ...(projectSourceId && {projectSourceId})};
  }

  canReadSavedCorpus(accountId: string, projectId: string | null, binding: SavedCorpusBinding | undefined): boolean {
    if (!binding || !GLOBAL_SEARCH_KINDS.includes(binding.kind)) return false;
    const current = this.savedCorpusBinding(accountId, projectId, binding.kind, binding.locator);
    if (!current) return false;
    return current.projectSourceId === binding.projectSourceId && current.locator.fileId === binding.locator.fileId &&
      current.locator.sourceId === binding.locator.sourceId && current.locator.libraryId === binding.locator.libraryId &&
      current.locator.projectId === binding.locator.projectId && current.locator.physicalPage === binding.locator.physicalPage;
  }

  private readableSource(accountId: string, fileId: string, libraryId?: string) {
    return this.database.prepare<{account:string; file:string; library:string|null}, {source_id:string; legacy_version_id:string|null}>(
      `SELECT source_id, legacy_version_id FROM (${READABLE_LIBRARY_SOURCES})
       WHERE account_id=@account AND file_id=@file AND (@library IS NULL OR library_id=@library)
       UNION ALL SELECT source_id, legacy_version_id FROM (${DOCUMENT_SOURCE_IDENTITIES})
       WHERE @library IS NULL AND file_id=@file AND owner_domain_id='account:' || @account LIMIT 1`,
    ).get({account:accountId, file:fileId, library:libraryId ?? null});
  }

  private canReadSource(accountId: string, fileId: string | null, sourceId: string | null, libraryId?: string): boolean {
    if (!fileId && !sourceId) return true;
    if (!fileId || !sourceId) return false;
    const current = this.readableSource(accountId, fileId, libraryId);
    return !!current && (sourceId === current.source_id || sourceId === current.legacy_version_id);
  }
  search(accountId: string, input: GlobalHybridSearchInput, includeLibraryIndex = true, representedHoldings?: ReadonlySet<string>): GlobalHybridSearchResponse {
    return this.searchScoped(accountId, input, includeLibraryIndex, representedHoldings);
  }

  /** Agent reads of transcriptions require separate authorization via scholarly tools. */
  searchForUser(accountId: string, input: GlobalHybridSearchInput): GlobalHybridSearchResponse {
    return this.searchScoped(accountId, input, true, undefined, undefined, true);
  }

  /** Collection membership is supplied by Core, separately from any user-supplied filters. */
  searchCollection(accountId: string, input: GlobalHybridSearchInput, resourceIds: string[]): GlobalHybridSearchResponse {
    const { projectId: _ignored, ...filters } = input;
    return this.searchScoped(accountId, filters, true, undefined, resourceIds);
  }

  private searchScoped(accountId: string, input: GlobalHybridSearchInput, includeLibraryIndex: boolean,
    representedHoldings?: ReadonlySet<string>, resourceIds?: string[], includePrivateTranscriptions = false): GlobalHybridSearchResponse {
    const rawQuery = typeof input.query === "string" ? input.query.trim().normalize("NFC") : "";
    if (!rawQuery || rawQuery.length > 300) {
      throw Object.assign(new Error("invalid_query"), { code: "invalid_query" });
    }
    const mode: GlobalSearchMode = input.mode === "exact" ? "exact" : "hybrid";
    if (input.kinds && (!Array.isArray(input.kinds) || input.kinds.some((kind) => !GLOBAL_SEARCH_KINDS.includes(kind)))) throw Object.assign(new Error("invalid_query"), { code: "invalid_query" });
    const allowedKinds = new Set<GlobalSearchEntityKind>(input.kinds?.length ? input.kinds : GLOBAL_SEARCH_KINDS);
    if (!includePrivateTranscriptions) allowedKinds.delete("transcription");
    const limit = Math.max(1, Math.min(80, input.limit ?? 40));
    const foldedQuery = foldHistoricalVariants(rawQuery);
    const terms = foldedQuery.split(/[\s,;:，；：]+/u).filter((t) => t.length >= 1).slice(0, 12);
    const queryGrams = charNgrams(foldedQuery, 2);
    if (input.projectId && !this.database.prepare("SELECT 1 FROM research_projects WHERE id = ? AND account_id = ? AND archived_at IS NULL AND status <> 'archived'").get(input.projectId, accountId)) throw new Error("not_found");

    const hits: GlobalHybridSearchHit[] = [];

    // 1. Authorized Library holdings & full-text pages
    if (resourceIds && !resourceIds.length) return globalSearchResult(rawQuery, foldedQuery, mode, [], limit);
    if (includeLibraryIndex && (allowedKinds.has("library_holding") || allowedKinds.has("library_page"))) {
      const libs = resourceIds
        ? this.database.prepare<[string, string, string | null, string | null], { id: string }>(
          `SELECT DISTINCT library_id AS id FROM (${READABLE_LIBRARY_SOURCES})
           WHERE account_id=? AND file_id IN (SELECT value FROM json_each(?))
             AND (? IS NULL OR library_id=?) ORDER BY library_id`
        ).all(accountId, JSON.stringify(resourceIds), input.libraryId ?? null, input.libraryId ?? null)
        : input.libraryId ? [{ id: input.libraryId }] : input.projectId
        ? this.database.prepare("SELECT DISTINCT library_id AS id FROM research_project_sources WHERE project_id = ? AND account_id = ? AND archived_at IS NULL AND library_id IS NOT NULL ORDER BY library_id").all(input.projectId, accountId) as Array<{ id: string }>
        : this.libraries.listLibraries(accountId);
      for (const lib of libs) {
        if (allowedKinds.has("library_holding")) {
          const candidates = new Map<string, ReturnType<LibraryService["getHolding"]>>();
          const projectSources = input.projectId ? this.database.prepare(`SELECT DISTINCT file_id FROM (${CURRENT_PROJECT_HOLDINGS})
              WHERE project_id=? AND account_id=? AND library_id=? ORDER BY file_id LIMIT 1000`)
              .all(input.projectId, accountId, lib.id) as Array<{ file_id: string }> : undefined;
          const catalogueQuery = [...rawQuery].length <= SEARCH_QUERY_MAX_LENGTH;
          const literal = mode === "exact" && catalogueQuery;
          if (resourceIds || literal) {
            const ids = resourceIds ?? projectSources?.map(source => source.file_id);
            if (catalogueQuery && (!ids || ids.length)) {
              const matches = this.libraries.searchHoldings(accountId, lib.id, rawQuery, 100, null, {}, "relevance", mode, ids);
              for (const result of matches.results) candidates.set(result.fileId, result.holding);
            }
          } else if (projectSources) {
            for (const source of projectSources) {
              try { candidates.set(source.file_id, this.libraries.getHolding(accountId, lib.id, source.file_id)); }
              catch (error) { if (!(error instanceof Error && "code" in error && (error.code === "not_found" || error.code === "authorization_denied"))) throw error; }
            }
          } else {
            if (catalogueQuery) {
              for (const query of new Set([rawQuery, foldedQuery])) {
                try {
                  for (const result of this.libraries.searchHoldings(accountId, lib.id, query, 100, null).results) candidates.set(result.holding.file.id, result.holding);
                } catch (error) {
                  if (!(error instanceof Error && "code" in error && (error.code === "empty_query" || error.code === "query_too_long"))) throw error;
                }
              }
            }
            for (const holding of this.libraries.listHoldings(accountId, lib.id, 100)) if (!candidates.has(holding.file.id)) candidates.set(holding.file.id, holding);
          }
          const holdings = [...candidates.values()];
          for (const h of holdings) {
            const title = h.canonicalTitle ?? h.file.displayName;
            const metaText = `${h.file.displayName} ${h.catalogueDisplayTitle} ${h.authorLabels.join(" ")} ${h.publisher ?? ""} ${h.date ?? ""} ${h.materialClass ?? ""}`;
            // The catalogue already matched a complete field, possibly an identifier
            // or alternate title not present in the compact holding displayed here.
            const m = literal
              ? { matchKind: "exact" as const, score: title.normalize("NFC").includes(rawQuery) ? 120 : 100 }
              : scoreMatch(rawQuery, foldedQuery, terms, queryGrams, title, metaText, mode);
            if (m) {
              hits.push({
                id: `holding:${h.file.id}`,
                kind: "library_holding",
                title,
                snippet: extractSnippet(metaText, rawQuery, foldedQuery),
                matchKind: m.matchKind,
                score: m.score + 5,
                locator: { libraryId: lib.id, fileId: h.file.id, entityId: h.file.id },
                updatedAt: h.file.updatedAt,
              });
            }
          }
        }
        if (allowedKinds.has("library_page")) {
          try {
            const pageRes = this.documentSearch.search(accountId, lib.id, rawQuery, false, { ...(resourceIds && { resourceIds }), ...(input.projectId ? { projectId: input.projectId } : {}), exact: mode === "exact", includePageTextId: true });
            for (const doc of pageRes.documents) {
              for (const p of doc.pages) {
                const isExact = mode === "exact" || p.snippet.includes(rawQuery);
                hits.push({
                  id: `page:${doc.fileId}:${doc.sourceId}:${p.page}`,
                  kind: "library_page",
                  title: `${doc.title} (p.${p.page})`,
                  snippet: p.snippet,
                  // Keep the shared reading type without exposing the contributor's identity.
                  ...(p.machineOcr && { machineOcr: true }),
                  ...(p.contributor && { sharedCorrection: true }),
                  matchKind: isExact ? "exact" : "variant_folded",
                  score: isExact ? 115 : 88,
                  locator: { libraryId: lib.id, fileId: doc.fileId, sourceId: doc.sourceId, physicalPage: p.page, ...(p.pageTextId && { pageTextId:p.pageTextId }), entityId: `${doc.fileId}:${p.page}` },
                  updatedAt: null,
                });
              }
            }
          } catch (error) {
            // Query may be punctuation-only for FTS5, or a project-linked remote library may be absent/revoked in Local Core; continue searching other entities
            if (!(error instanceof Error && "code" in error && (error.code === "invalid_query" || (!input.libraryId && (error.code === "not_found" || error.code === "authorization_denied"))))) throw error;
          }
        }
      }
    }

    if (resourceIds) {
      hits.sort(rankSearchHits);
      return globalSearchResult(rawQuery, foldedQuery, mode, hits, limit);
    }

    // 2. Private Page Notes
    if (allowedKinds.has("page_note")) {
      const within = `(@library IS NULL OR s.library_id=@library) ${input.projectId ? "AND s.project_id=@project" : ""}`;
      const readable = this.deviceOnly
        ? `(n.file_id,n.source_id) IN (SELECT s.file_id, s.source_id FROM (${input.projectId ? DEVICE_PROJECT_HOLDINGS : DEVICE_TRANSCRIPTION_SOURCES}) s
            WHERE s.account_id=@account AND ${within})`
        : `EXISTS (SELECT 1 FROM (${input.projectId ? CURRENT_PROJECT_HOLDINGS : READABLE_TRANSCRIPTION_SOURCES}) s
            WHERE s.account_id=n.account_id AND s.file_id=n.file_id AND n.source_id IN (s.source_id,s.legacy_version_id) AND ${within})`;
      const sourceTitle = this.database.prepare<{file:string; source:string}, {title:string | null}>(this.deviceOnly
        ? "SELECT title FROM device_transcription_sources WHERE file_id=@file AND source_id=@source LIMIT 1"
        : "SELECT display_name AS title FROM files WHERE id=@file");
      const notes = this.database.prepare<{account:string; library:string|null; project:string|null},
        PageNoteText & { id: string; file_id: string; source_id: string; updated_at: string }>(`
        SELECT id, file_id, source_id, physical_page, locator, body, updated_at FROM personal_page_notes n
        WHERE n.account_id=@account AND n.deleted_at IS NULL AND ${readable}
        ORDER BY updated_at DESC, n.rowid DESC
      `).iterate({account:accountId, library:input.libraryId ?? null, project:input.projectId ?? null});
      let read = 0;
      for (const n of notes) {
        const text = pageNoteText(n);
        const m = scoreMatch(rawQuery, foldedQuery, terms, queryGrams, text.title, text.body, mode, ++read <= SIMILAR_RECORDS);
        if (m) {
          const title = sourceTitle.get({file:n.file_id, source:n.source_id})?.title || "阅读批注";
          hits.push({
            id: `note:${n.id}`, kind: "page_note", title: `${title} (${n.locator ?? `p.${n.physical_page}`})`,
            snippet: extractSnippet(n.body, rawQuery, foldedQuery), matchKind: m.matchKind, score: m.score,
            locator: { fileId: n.file_id, sourceId: n.source_id, physicalPage: n.physical_page, entityId: n.id },
            updatedAt: n.updated_at,
          });
        }
      }
    }

    // 3. Private Research Projects
    if (allowedKinds.has("project")) {
      const projects = this.database.prepare(`
        SELECT id, title, description, research_question, updated_at
        FROM research_projects
        WHERE account_id = ? AND archived_at IS NULL
          AND status <> 'archived' AND (? IS NULL OR id = ?)
        ORDER BY updated_at DESC LIMIT 300
      `).all(accountId, input.projectId ?? null, input.projectId ?? null) as Array<{ id: string; title: string; description: string; research_question: string; updated_at: string }>;
      for (const p of projects) {
        if (input.projectId && p.id !== input.projectId) continue;
        const body = `${p.research_question} ${p.description}`;
        const m = scoreMatch(rawQuery, foldedQuery, terms, queryGrams, p.title, body, mode);
        if (m) {
          hits.push({
            id: `project:${p.id}`, kind: "project", title: p.title,
            snippet: extractSnippet(body || p.title, rawQuery, foldedQuery), matchKind: m.matchKind, score: m.score,
            locator: { projectId: p.id, entityId: p.id }, updatedAt: p.updated_at,
          });
        }
      }
    }

    // 4. Private Project Memory
    if (allowedKinds.has("project_memory")) {
      const mems = this.database.prepare(`
        SELECT id, project_id, entry_kind, title, content, updated_at
        FROM research_project_memory
        WHERE account_id = ? AND archived_at IS NULL
          AND (? IS NULL OR project_id = ?)
          AND EXISTS (SELECT 1 FROM research_projects p WHERE p.id = research_project_memory.project_id AND p.account_id = research_project_memory.account_id AND p.archived_at IS NULL AND p.status <> 'archived')
        ORDER BY updated_at DESC, rowid DESC
      `).iterate(accountId, input.projectId ?? null, input.projectId ?? null) as Iterable<{ id: string; project_id: string; entry_kind: string; title: string; content: string; updated_at: string }>;
      let read = 0;
      for (const mem of mems) {
        const m = scoreMatch(rawQuery, foldedQuery, terms, queryGrams, mem.title, mem.content, mode, ++read <= SIMILAR_RECORDS);
        if (m) {
          hits.push({
            id: `memory:${mem.id}`, kind: "project_memory", title: `[${mem.entry_kind}] ${mem.title}`,
            snippet: extractSnippet(mem.content, rawQuery, foldedQuery), matchKind: m.matchKind, score: m.score + 2,
            locator: { projectId: mem.project_id, entityId: mem.id }, updatedAt: mem.updated_at,
          });
        }
      }
    }

    // 5. Private Evidence Cards
    if (allowedKinds.has("evidence_card")) {
      const cards = this.database.prepare(`
        SELECT id, project_id, library_id, file_id, source_id, physical_page, locator, original_text, translation_text, analysis_note, updated_at
        FROM research_project_evidence e
        WHERE account_id = ? AND archived_at IS NULL
          AND (? IS NULL OR project_id = ?)
          AND ${this.deviceOnly ? DEVICE_PROJECT_EVIDENCE : READABLE_PROJECT_EVIDENCE}
        ORDER BY updated_at DESC, e.rowid DESC
      `).iterate(accountId, input.projectId ?? null, input.projectId ?? null) as Iterable<EvidenceCardText & {
        id: string; project_id: string; library_id: string | null; file_id: string | null; source_id: string | null; updated_at: string;
      }>;
      let read = 0;
      for (const c of cards) {
        if (this.deviceOnly ? c.file_id && input.libraryId && c.library_id !== input.libraryId
          : !this.canReadSource(accountId, c.file_id, c.source_id, input.libraryId)) continue;
        const {title, body} = evidenceCardText(c);
        const m = scoreMatch(rawQuery, foldedQuery, terms, queryGrams, title, body, mode, ++read <= SIMILAR_RECORDS);
        if (m) {
          hits.push({
            id: `evidence:${c.id}`, kind: "evidence_card", title,
            snippet: extractSnippet(body, rawQuery, foldedQuery), matchKind: m.matchKind, score: m.score + 3,
            locator: {
              projectId: c.project_id,
              ...(c.library_id ? { libraryId: c.library_id } : {}),
              ...(c.file_id ? { fileId: c.file_id } : {}),
              ...(c.source_id ? { sourceId: c.source_id } : {}),
              ...(c.physical_page ? { physicalPage: c.physical_page } : {}),
              entityId: c.id,
            },
            updatedAt: c.updated_at,
          });
        }
      }
    }

    // 6. Private records stay out of the shared page and vector indexes.
    for (const kind of ["translation", "transcription"] as const) {
      if (!allowedKinds.has(kind)) continue;
      const {table, text} = privateRecords[kind];
      const trs = this.database.prepare<(string | null)[], PrivateSearchText & {
        id: string; library_id: string | null; file_id: string | null; source_id: string | null;
        project_id: string | null; updated_at: string;
      }>(`
        SELECT id, library_id, file_id, source_id, project_id, physical_page, ${text}, updated_at
        FROM ${table} t
        WHERE account_id = ? AND archived_at IS NULL
          AND (? IS NULL OR project_id = ?)
          AND (? IS NULL OR ${kind === "translation" ? "file_id IS NULL OR" : ""} library_id = ?)
          AND ${this.bindings[kind]}
        ORDER BY updated_at DESC, t.rowid DESC
      `).iterate(accountId, input.projectId ?? null, input.projectId ?? null, input.libraryId ?? null, input.libraryId ?? null);
      let read = 0;
      for (const tr of trs) {
        const {title, body} = privateRecordText(tr);
        const m = scoreMatch(rawQuery, foldedQuery, terms, queryGrams, title, body, mode, ++read <= SIMILAR_RECORDS);
        if (m) {
          hits.push({
            id: `${kind}:${tr.id}`, kind, title,
            snippet: extractSnippet(body, rawQuery, foldedQuery), matchKind: m.matchKind, score: m.score,
            locator: {
              ...(tr.library_id ? { libraryId: tr.library_id } : {}),
              ...(tr.file_id ? { fileId: tr.file_id } : {}),
              ...(tr.source_id ? { sourceId: tr.source_id } : {}),
              ...(tr.project_id ? { projectId: tr.project_id } : {}),
              ...(tr.physical_page ? { physicalPage: tr.physical_page } : {}),
              entityId: tr.id,
            },
            updatedAt: tr.updated_at,
          });
        }
      }
    }

    // 7. Private Manuscripts
    if (allowedKinds.has("manuscript")) {
      withManuscriptText(this.database,accountId,readText => {
        const mss = this.database.prepare<{account:string; project:string|null},{id:string;project_id:string;title:string;updated_at:string}>(`
          SELECT id, project_id, title, updated_at FROM (${indexSources.manuscript.sql})
          WHERE (@project IS NULL OR project_id=@project)
          ORDER BY updated_at DESC LIMIT 300
        `).iterate({account:accountId,project:input.projectId ?? null});
        for (const ms of mss) {
          const plain = readText(ms.id);
          const m = scoreMatch(rawQuery, foldedQuery, terms, queryGrams, ms.title, plain, mode);
          if (m) {
            hits.push({
              id: `manuscript:${ms.id}`, kind: "manuscript", title: ms.title,
              snippet: extractSnippet(plain, rawQuery, foldedQuery), matchKind: m.matchKind, score: m.score + 4,
              locator: { projectId: ms.project_id, manuscriptId: ms.id, entityId: ms.id },
              updatedAt: ms.updated_at,
            });
          }
        }
      });
    }

    // 8. Local Semantic Vector RRF Fusion (hybrid mode only; never compromises strict exact mode)
    let usedSemanticVectors = false;
    if (mode === "hybrid") {
      const semanticAllowed = (["library_holding", "page_note", "evidence_card", "project_memory", "manuscript", "translation"] as const)
        .filter((k) => allowedKinds.has(k));
      if (semanticAllowed.length > 0) {
        const vecHits = this.semanticIndex.search(accountId, rawQuery, { entityTypes: semanticAllowed, limit: Math.min(40, limit * 2), minSimilarity: 0.2,
          ...(input.projectId && {projectId:input.projectId}), ...(input.libraryId && {libraryId:input.libraryId}) });
        if (vecHits.length > 0) {
          const byKey = new Map<string, number>();
          hits.forEach((h, idx) => byKey.set(`${h.kind}:${h.locator.entityId}`, idx));
          vecHits.forEach((vh, rank) => {
            if (vh.entityType === "library_holding" && representedHoldings?.has(vh.entityId)) return;
            const key = `${vh.entityType}:${vh.entityId}`;
            const rrfBoost = Math.round((60 / (60 + rank + 1)) * 28 * vh.similarity);
            const existingIdx = byKey.get(key);
            if (existingIdx !== undefined) {
              usedSemanticVectors = true;
              const cur = hits[existingIdx]!;
              hits[existingIdx] = { ...cur, score: cur.score + rrfBoost };
              return;
            }
            const locator = this.resolveAuthorizedSemanticLocator(accountId, vh.entityType, vh.entityId, input.projectId, input.libraryId);
            if (!locator) return;
            usedSemanticVectors = true;
            hits.push({
              id: `semantic:${vh.entityType}:${vh.entityId}`,
              kind: vh.entityType,
              title: vh.title,
              snippet: extractSnippet(vh.chunkText, rawQuery, foldedQuery),
              matchKind: "semantic_vector",
              score: Math.max(15, Math.round(vh.similarity * 65) + rrfBoost),
              locator,
              updatedAt: vh.updatedAt,
            });
          });
        }
      }
    }

    hits.sort(rankSearchHits);
    return globalSearchResult(rawQuery, foldedQuery, mode, hits, limit, usedSemanticVectors);
  }
}
