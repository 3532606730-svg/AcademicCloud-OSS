import {ACTIVE_CATALOGUE_HOLDINGS, ACTIVE_LIBRARY_HOLDINGS} from "./library-holdings.js";
import { createHash } from "node:crypto";
import { cachedPrepare, type SqliteDatabase } from "./database.js";
import { DOCUMENT_SOURCE_IDENTITIES } from "./document-source-identity.js";
import { indexTerm, pageTerms } from "../../retrieval/text-index.js";
import { pageTokens } from "../../retrieval/document-retrieval.js";
import { OCR_EXTRACTOR, OCR_LIMITS, OCR_PRODUCER_REVISION, TEXT_EXTRACTOR, TEXT_LIMITS, TextExtractionLeaseLost, TextExtractionRejected, unusableTextLayer,
  type ExtractedPage, type LibraryTextStateRow, type OcrEngine, type OcrExtractionClaim, type OcrPage, type TextCoverage, type TextExtractionClaim,
  TRANSIENT_TEXT_ERRORS, type TextExtractionErrorCode } from "../../retrieval/document-text-model.js";
import { hasDocumentText } from "../../retrieval/document-retrieval.js";
import type { SharedReaderPageText } from "../../retrieval/shared-reader-text-model.js";

const HOLDING_TITLE = "COALESCE(NULLIF(scholarly_record_metadata.canonical_title, ''), files.display_name)";

/** Read the current title through the same attached holdings and membership as library discovery. */
export function activeMemberHoldingTitle(database: SqliteDatabase, accountId: string, fileId: string): string | null {
  const row = database.prepare<[string, string], { title: string }>(`SELECT ${HOLDING_TITLE} AS title
    ${ACTIVE_CATALOGUE_HOLDINGS}
    JOIN library_memberships member ON member.library_id = libraries.id AND member.account_id = ?
    WHERE files.id = ? ORDER BY scholarly_artifact_versions.id LIMIT 1`).get(accountId, fileId);
  return row?.title ?? null;
}
const pdfSources = (library: string) => `SELECT DISTINCT files.id AS file_id, current.source_id AS source_id, files.created_at AS created_at
  ${ACTIVE_LIBRARY_HOLDINGS} AND files.media_type = 'application/pdf'
  JOIN document_current_sources current ON current.file_id = files.id
  WHERE ${library}`;
/** Current PDF sources of active holdings of the canonical Library (ADR-059 §1). */
const CANONICAL_PDF_SOURCES = pdfSources("libraries.is_default = 1");
export const LIBRARY_PDF_SOURCES = pdfSources("libraries.id = @libraryId");
const HOLDING_COLUMNS = `files.id AS file_id,scholarly_artifacts.id AS artifact_id,scholarly_artifact_versions.id AS version_id, ${HOLDING_TITLE} AS title
  ${ACTIVE_CATALOGUE_HOLDINGS}
  WHERE libraries.id = @libraryId`;
const LIBRARY_HOLDINGS = `SELECT DISTINCT ${HOLDING_COLUMNS}`;
// Keep machine and native rows indexed for immediate fallback. Recheck the approved
// representation before ranking, resolving evidence or returning a Reader page.
const ACTIVE_PAGE = `SELECT a.id FROM active_ocr_contributions a WHERE a.file_id=page.file_id
  AND a.source_id=page.source_id AND a.physical_page=page.physical_page`;
const ATTRIBUTION = `CASE WHEN page.derivation='donated_transcription' THEN
  (SELECT contributor FROM active_ocr_contributions WHERE id=page.id) END AS contributor`;
const WORKER_PAGE = `page.derivation='ocr_machine' AND page.producer_revision='${OCR_PRODUCER_REVISION}'`;
const NATIVE_FALLBACK = `page.derivation='native_text' AND NOT EXISTS (SELECT 1 FROM derived_page_text ocr
  WHERE ocr.file_id=page.file_id AND ocr.source_id=page.source_id AND ocr.physical_page=page.physical_page
    AND ocr.derivation='ocr_machine' AND ocr.producer_revision='${OCR_PRODUCER_REVISION}')`;
const LEGACY_DONATION = `page.derivation='donated_transcription' AND NOT EXISTS (SELECT 1 FROM ocr_contributions c WHERE c.id=page.id)`;
function sharedText(options:{reader?:boolean;includeLegacy?:boolean}={}) {
  const fallback = [WORKER_PAGE, ...(!options.reader ? [NATIVE_FALLBACK] : []), ...(options.includeLegacy ? [LEGACY_DONATION] : [])];
  return `((page.derivation='donated_transcription' AND page.id=(${ACTIVE_PAGE}))
    OR ((${fallback.join(" OR ")}) AND NOT EXISTS (${ACTIVE_PAGE})))`;
}
const SHARED_TEXT = sharedText();
const READER_TEXT = sharedText({reader:true});
const TRANSIENT = "(" + [...TRANSIENT_TEXT_ERRORS].map(code => "'" + code + "'").join(",") + ")";
// Only spent transient jobs are eligible, and only once the shared cooldown has elapsed.
export const RETRY_NATIVE_TEXT = `n.extractor='${TEXT_EXTRACTOR}' AND n.state='failed'
  AND n.error_code IN ${TRANSIENT} AND n.attempts>=${TEXT_LIMITS.maxAttempts} AND n.retry_after<=@now`;
const TEXT_PAGE = `derivation = 'native_text' AND producer_revision = ''`;
const OCR_PAGE = `derivation = 'ocr_machine' AND producer_revision = '${OCR_PRODUCER_REVISION}'`;
/** A page text's length without spaces, tabs and line breaks, in characters. */
const COMPACT_LENGTH = "length(replace(replace(replace(replace(text, ' ', ''), char(9), ''), char(10), ''), char(13), ''))";
const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const hasText = (text: string) => text.replace(/\s+/gu, "").length >= 20;

interface RunningRow { id: string; file_id: string; source_id: string; extractor: string; window_end:number|null }
type SharedSearch = { libraryId: string; match: string; literal?: string; superseded: boolean; limit: number;
  resourceIds?: string[]; project?: { accountId: string; projectId: string } };
type SearchRow = { page_id: string; file_id: string; source_id: string; artifact_id: string; version_id: string;
  page: number; text: string; rank: number; current: number; title: string; derivation: string; contributor:string|null };

function searchParams(input: SharedSearch) {
  return { libraryId: input.libraryId, match: input.match, superseded: input.superseded ? 1 : 0, limit: input.limit,
    literal: input.literal ?? null, resourceIds: input.resourceIds ? JSON.stringify(input.resourceIds) : null,
    projectId: input.project?.projectId ?? null, accountId: input.project?.accountId ?? null };
}

// Keep BM25 in the MATCH query. The document browser joins catalogue metadata once per
// edition after grouping. The small question window needs the holding before its LIMIT.
const matchingPages = (byDocument=false) => `
      SELECT page.file_id, page.source_id, page.physical_page AS page, page.rowid AS page_rowid,
        bm25(derived_page_text_fts) AS rank
        ${byDocument ? "" : `, page.id AS page_id, page.derivation, ${ATTRIBUTION},
        CASE WHEN current.source_id = page.source_id THEN 1 ELSE 0 END AS current,
        holdings.title, holdings.artifact_id, holdings.version_id`}
      FROM derived_page_text_fts
      JOIN derived_page_text page ON page.rowid = derived_page_text_fts.rowid
      ${byDocument ? `CROSS JOIN files ON files.id = page.file_id AND files.state = 'active'
        AND files.owner_domain_id = (SELECT owner_domain_id FROM libraries WHERE id = @libraryId)`
        : "CROSS JOIN holdings ON holdings.file_id = page.file_id"}
      JOIN document_current_sources current ON current.file_id = page.file_id
      WHERE derived_page_text_fts MATCH @match AND ${sharedText({includeLegacy:byDocument})} AND (@superseded = 1 OR current.source_id = page.source_id)
        AND (@literal IS NULL OR instr(page.text, @literal) > 0)
        AND (@resourceIds IS NULL OR page.file_id IN (SELECT value FROM json_each(@resourceIds)))
        AND (@projectId IS NULL OR EXISTS (
          SELECT 1 FROM research_project_sources s JOIN research_projects p ON p.id = s.project_id AND p.account_id = s.account_id
          WHERE s.project_id = @projectId AND s.account_id = @accountId AND s.library_id = @libraryId
            AND s.file_id = page.file_id AND s.archived_at IS NULL AND p.archived_at IS NULL AND p.status <> 'archived'
            AND (s.source_id = page.source_id OR EXISTS (
              SELECT 1 FROM (${DOCUMENT_SOURCE_IDENTITIES}) identity
              WHERE identity.file_id = page.file_id AND identity.source_id = page.source_id
                AND identity.legacy_version_id = s.source_id))
        ))`;
function attribution(row:{contributor:string|null}) { return row.contributor ? {contributor:row.contributor} : {}; }
function pageHit(row: SearchRow): TextPageHit {
  return { pageTextId: row.page_id, fileId: row.file_id, sourceId: row.source_id, page: row.page, text: row.text, rank: row.rank,
    ...(row.current === 1 && {source:{resourceId:row.file_id,sourceId:row.source_id,artifactId:row.artifact_id,artifactVersionId:row.version_id}}),
    current: row.current === 1, title: row.title, machineOcr: row.derivation === "ocr_machine", ...attribution(row) };
}

export interface TextPageHit {
  source?: import("../../drive/document-source.js").SourceVersion;
  pageTextId: string; fileId: string; sourceId: string; page: number; text: string; rank: number; current: boolean; title: string; machineOcr: boolean; contributor?:string;
}
/** Exact immutable indexed representation, for Core evidence receipts. */
export interface ResearchIndexedPage {
  pageTextId: string; resourceId: string; sourceId: string; physicalPage: number;
  derivation: "native_text" | "ocr_machine" | "donated_transcription"; contributor?:string; producerRevision: string;
  text: string; textDigest: string; truncated: boolean; rank: number;
}
export interface ResearchCandidateScope {
  libraryId: string;
  sources: readonly { resourceId: string; sourceId: string; artifactId: string; artifactVersionId: string }[] | null;
  wholeSources: ResearchCandidateScope["sources"];
  selections: readonly { source: { resourceId: string; sourceId: string }; physicalPage: number; textRevision: string; start: number; end: number }[];
}
type ResearchCandidateBase = {
  source: { resourceId: string; sourceId: string; artifactId: string; artifactVersionId: string };
  physicalPage: number; rank: number; range?: { start: number; end: number };
};
export type ResearchIndexedCandidate = ResearchCandidateBase & { ownership: "library"; libraryId: string; kind: "indexed"; pageTextId: string };
export type ResearchPrivateCandidate = ResearchCandidateBase & { kind: "private_ocr"; resultId: string; resultRevision: number } &
  ({ ownership: "library"; libraryId: string } | { ownership: "account"; libraryId: null });
export type ResearchPageCandidate = ResearchIndexedCandidate | ResearchPrivateCandidate;
interface CandidateRow {
  library_id: string | null; file_id: string; source_id: string; artifact_id: string; version_id: string; physical_page: number;
  id: string; revision: number; rank: number; start?: number; end?: number;
}
const RESEARCH_LIBRARY_ELIGIBLE = `SELECT DISTINCT libraries.id AS library_id,files.id AS file_id,current.source_id,
  scholarly_artifacts.id AS artifact_id,scholarly_artifact_versions.id AS version_id,grants.value AS scope ${ACTIVE_LIBRARY_HOLDINGS}
  JOIN document_current_sources current ON current.file_id=files.id
  JOIN json_each(@scopes) grants ON json_extract(grants.value,'$.libraryId')=libraries.id
  JOIN library_memberships member ON member.library_id=libraries.id AND member.account_id=@accountId
  WHERE files.media_type='application/pdf' AND (json_type(grants.value,'$.sources')='null' OR EXISTS(
    SELECT 1 FROM json_each(grants.value,'$.sources') allowed WHERE json_extract(allowed.value,'$.resourceId')=files.id
      AND json_extract(allowed.value,'$.sourceId')=current.source_id AND json_extract(allowed.value,'$.artifactId')=scholarly_artifacts.id
      AND json_extract(allowed.value,'$.artifactVersionId')=scholarly_artifact_versions.id))`;
const RESEARCH_ELIGIBLE = `WITH eligible AS MATERIALIZED (${RESEARCH_LIBRARY_ELIGIBLE})`;
const RESEARCH_DOCUMENT = `WITH eligible AS MATERIALIZED (${RESEARCH_LIBRARY_ELIGIBLE} AND files.id=@documentId)`;
// Core resolves exact direct project grants in this same transaction. Account
// sources can participate only in the private correction projection, never shared text.
const RESEARCH_CORRECTION_ELIGIBLE = `WITH eligible AS MATERIALIZED (${RESEARCH_LIBRARY_ELIGIBLE}
  UNION ALL
  SELECT DISTINCT NULL AS library_id,files.id AS file_id,current.source_id,artifacts.id AS artifact_id,versions.id AS version_id,
    json_object('wholeSources',NULL,'selections',json('[]')) AS scope
  FROM json_each(@accountSources) allowed
  JOIN files ON files.id=json_extract(allowed.value,'$.resourceId') AND files.state='active' AND files.media_type='application/pdf'
  JOIN ownership_domains owner ON owner.id=files.owner_domain_id AND owner.kind='account' AND owner.account_id=@accountId
  JOIN accounts actor ON actor.id=owner.account_id AND actor.state='active'
  JOIN document_current_sources current ON current.file_id=files.id AND current.source_id=json_extract(allowed.value,'$.sourceId')
  JOIN scholarly_artifact_versions versions ON versions.stored_file_id=files.id AND versions.owner_domain_id=owner.id
    AND versions.id=json_extract(allowed.value,'$.artifactVersionId')
  JOIN scholarly_artifacts artifacts ON artifacts.id=versions.artifact_id AND artifacts.owner_domain_id=owner.id
    AND artifacts.id=json_extract(allowed.value,'$.artifactId') AND artifacts.attachment_state='attached'
  JOIN scholarly_records records ON records.id=artifacts.record_id AND records.owner_domain_id=owner.id)`;
const RESEARCH_WHOLE = `(json_type(eligible.scope,'$.wholeSources')='null' OR EXISTS(SELECT 1 FROM json_each(eligible.scope,'$.wholeSources') allowed
  WHERE json_extract(allowed.value,'$.resourceId')=eligible.file_id AND json_extract(allowed.value,'$.sourceId')=eligible.source_id))`;
const RESEARCH_IDENTITIES = "eligible.library_id,eligible.file_id,eligible.source_id,eligible.artifact_id,eligible.version_id";
const LATEST_CORRECTION = `NOT EXISTS(SELECT 1 FROM personal_local_ocr_results newer WHERE newer.account_id=private.account_id
  AND newer.file_id=private.file_id AND newer.source_id=private.source_id AND newer.physical_page=private.physical_page
  AND newer.corrected_text IS NOT NULL AND (newer.updated_at>private.updated_at OR (newer.updated_at=private.updated_at AND newer.id>private.id)))`;
function lexicalCounts(text: string): [string, number][] {
  const counts = new Map<string, number>();
  for (const term of pageTokens(text).map(indexTerm).filter(Boolean)) counts.set(term, (counts.get(term) ?? 0) + 1);
  return [...counts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}
/** Per-row lexical rank only: no private corpus statistics or another account's row. */
function lexicalScore(counts: readonly [string, number][], query: readonly string[], tokenCount: number): number {
  const frequencies = new Map(counts); let coverage = 0, frequency = 0;
  for (const term of query) { const count = frequencies.get(term) ?? 0; if (count) coverage++; frequency += Math.min(count, 4); }
  return coverage * 1_000_000 + frequency / (8 + tokenCount);
}
function candidate(row: CandidateRow, kind: "indexed" | "private_ocr"): ResearchPageCandidate {
  const common = { source: { resourceId: row.file_id, sourceId: row.source_id,
    artifactId: row.artifact_id, artifactVersionId: row.version_id }, physicalPage: row.physical_page, rank: row.rank,
    ...(row.start === undefined ? {} : { range: { start: row.start, end: row.end! } }) };
  if (kind === "indexed") {
    if (row.library_id === null) throw new Error("Indexed candidates require a Library holding");
    return { ...common, ownership: "library", libraryId: row.library_id, kind, pageTextId: row.id };
  }
  const identity = row.library_id === null ? { ownership: "account" as const, libraryId: null }
    : { ownership: "library" as const, libraryId: row.library_id };
  return { ...common, ...identity, kind, resultId: row.id, resultRevision: row.revision };
}
interface ReaderOcrRow {
  derivation: string; contributor: string|null;
  id: string; file_id: string; source_id: string; physical_page: number; text: string; engine_id: string|null; engine_version: string|null;
  model_version: string|null; producer_revision: string; confidence: number | null; truncated: number; line_geometry: string | null;
}
function readerOcrPage(row: ReaderOcrRow): SharedReaderPageText {
  let lineGeometry: unknown | null = null;
  if (row.line_geometry !== null && row.line_geometry.length <= OCR_LIMITS.maxGeometryChars) {
    try { lineGeometry = JSON.parse(row.line_geometry) as unknown; } catch { /* Unavailable geometry never invents page coordinates. */ }
  }
  return { pageTextId: row.id, resourceId: row.file_id, sourceId: row.source_id, page: row.physical_page, text: row.text, origin: row.derivation==="donated_transcription" ? "human_correction" : "ocr_machine", ...attribution(row),
    engineId: row.engine_id, engineVersion: row.engine_version, modelVersion: row.model_version, producerRevision: row.producer_revision,
    confidence: row.confidence, truncated: row.truncated === 1, lineGeometry };
}

/** Count each physical page once across usable representations. Without an
 * account the statement never reads the private OCR table. Authorize first. */
export function researchCoverageCounts(database: SqliteDatabase, fileId: string, sourceId: string, accountId?: string) {
  const privateRows = accountId === undefined ? "" : `
    UNION ALL SELECT physical_page, 'private_ocr' FROM personal_local_ocr_results
    WHERE account_id = @accountId AND file_id = @fileId AND source_id = @sourceId`;
  const params = { fileId, sourceId, ...(accountId !== undefined && { accountId }) };
  return database.prepare<[typeof params], {
    native_usable: number; shared_ocr_usable: number; private_ocr_pages: number; covered_pages: number;
  }>(`WITH usable(physical_page, kind) AS (
    SELECT physical_page, derivation FROM derived_page_text page
    WHERE file_id = @fileId AND source_id = @sourceId AND ((${TEXT_PAGE}) OR (${OCR_PAGE})
      OR (page.derivation='donated_transcription' AND page.id=(${ACTIVE_PAGE})))
      AND ${COMPACT_LENGTH} >= 20
    ${privateRows}
  ) SELECT
    count(DISTINCT physical_page) FILTER (WHERE kind='native_text') AS native_usable,
    count(DISTINCT physical_page) FILTER (WHERE kind IN ('ocr_machine','donated_transcription')) AS shared_ocr_usable,
    count(DISTINCT physical_page) FILTER (WHERE kind='private_ocr') AS private_ocr_pages,
    count(DISTINCT physical_page) AS covered_pages FROM usable`).get(params)!;
}

export class SqliteDocumentTextRepository {
  private readonly sql: SqliteDatabase["prepare"];
  constructor(private readonly database: SqliteDatabase) {
    this.sql = cachedPrepare(database);
    database.function("research_text_length", { deterministic: true }, value => typeof value === "string" ? value.length : 0);
    database.function("research_indexed_revision", { deterministic: true }, (id, hash, producer) => `indexed:${String(id)}:${String(hash)}:${encodeURIComponent(String(producer))}`);
    database.function("research_correction_score", { deterministic: true }, (counts, query, total) =>
      lexicalScore(JSON.parse(String(counts)) as [string, number][], JSON.parse(String(query)) as string[], Number(total)));
    database.function("research_window_score", { deterministic: true }, (value, start, end, query) => {
      if (typeof value !== "string" || typeof start !== "number" || typeof end !== "number" || start < 0 || end < start || end > value.length) return -1;
      const scalar = (at: number) => at === 0 || at === value.length || !(/[\uD800-\uDBFF]/u.test(value[at-1]!) && /[\uDC00-\uDFFF]/u.test(value[at]!));
      if (!scalar(start) || !scalar(end)) return -1;
      const counts = lexicalCounts(value.slice(start, end));
      return lexicalScore(counts, JSON.parse(String(query)) as string[], counts.reduce((n, [, count]) => n + count, 0));
    });
  }

  sharedPageCoverage(fileId: string, sourceId: string) {
    const rows = this.sql<[string, string], { extractor:string; page_count:number|null }>(
      "SELECT extractor, page_count FROM document_text_extractions WHERE file_id=? AND source_id=?"
    ).all(fileId,sourceId);
    const pageCount = rows.find(row=>row.extractor===TEXT_EXTRACTOR)?.page_count
      ?? rows.find(row=>row.extractor===OCR_EXTRACTOR)?.page_count ?? null;
    const counts = researchCoverageCounts(this.database,fileId,sourceId);
    return { pageCount, nativeTextPages:counts.native_usable, sharedOcrPages:counts.shared_ocr_usable,
      coveredPages:counts.covered_pages };
  }

  /** One bounded, transaction-owned batch. The caller commits derived progress,
   * yields to cancellation and reauthorizes before requesting another batch.
   * Selection-only grants never index text outside their frozen window. */
  refreshResearchCorrections(accountId: string, scopes: readonly ResearchCandidateScope[], check: () => void, accountSources: NonNullable<ResearchCandidateScope["sources"]> = []): number {
    let refreshed = 0;
    const rows = this.sql<[{ accountId: string; scopes: string; accountSources: string }], { rowid: number; id: string; revision: number; corrected_text: string | null }>(`${RESEARCH_CORRECTION_ELIGIBLE}
      SELECT DISTINCT private.rowid,private.id,private.revision,private.corrected_text FROM personal_ocr_correction_dirty dirty
      JOIN personal_local_ocr_results private ON private.rowid=dirty.result_rowid AND private.account_id=@accountId
      JOIN eligible ON eligible.file_id=private.file_id AND eligible.source_id=private.source_id
      WHERE ${RESEARCH_WHOLE} ORDER BY private.rowid LIMIT 8`);
    const remove = this.sql("DELETE FROM personal_ocr_correction_fts WHERE rowid=?"),
      removeProjection = this.sql("DELETE FROM personal_ocr_correction_search WHERE result_rowid=?"),
      add = this.sql("INSERT INTO personal_ocr_correction_fts(rowid,terms) VALUES(?,?)"),
      save = this.sql("INSERT INTO personal_ocr_correction_search VALUES(?,?,?,?,?,?)"),
      clean = this.sql("DELETE FROM personal_ocr_correction_dirty WHERE result_rowid=?");
      check(); const batch = rows.all({ accountId, scopes: JSON.stringify(scopes), accountSources: JSON.stringify(accountSources) });
      for (const row of batch) {
        check(); remove.run(row.rowid); removeProjection.run(row.rowid);
        if (row.corrected_text !== null) {
          const counts = lexicalCounts(row.corrected_text), count = counts.reduce((n, [, frequency]) => n + frequency, 0);
          const terms = pageTerms(row.corrected_text); if (terms) add.run(row.rowid, terms);
          save.run(row.rowid, accountId, row.id, row.revision, JSON.stringify(counts), count);
        }
        clean.run(row.rowid); refreshed++;
      }
    return refreshed;
  }

  /** Text-free candidate refs across every authorized Library. The original
   * shared BM25 order is retained, with own corrections excluded before LIMIT. */
  researchSharedCandidates(accountId: string, scopes: readonly ResearchCandidateScope[], match: string, limit: number): ResearchPageCandidate[] {
    return [...this.iterateSharedCandidates(accountId, scopes, match, limit)];
  }

  *iterateSharedCandidates(accountId: string, scopes: readonly ResearchCandidateScope[], match: string, limit: number, documentId?: string): Iterable<ResearchPageCandidate> {
    // Restrict the live holding set before ranking, still enforcing any exact edition grants.
    const params = { accountId, scopes: JSON.stringify(scopes), match, limit, ...(documentId !== undefined && { documentId }) };
    const rows = this.sql<[typeof params], CandidateRow>(`${documentId === undefined ? RESEARCH_ELIGIBLE : RESEARCH_DOCUMENT}
      SELECT ${RESEARCH_IDENTITIES},page.id,page.physical_page,bm25(derived_page_text_fts) AS rank FROM derived_page_text_fts
      JOIN derived_page_text page ON page.rowid=derived_page_text_fts.rowid
      JOIN eligible ON eligible.file_id=page.file_id AND eligible.source_id=page.source_id
      WHERE derived_page_text_fts MATCH @match AND ${SHARED_TEXT}
        AND page.physical_page<=${TEXT_LIMITS.maxPages} AND ${RESEARCH_WHOLE}
        AND NOT EXISTS(SELECT 1 FROM personal_local_ocr_results private WHERE private.account_id=@accountId
          AND private.file_id=page.file_id AND private.source_id=page.source_id AND private.physical_page=page.physical_page AND private.corrected_text IS NOT NULL)
      ORDER BY rank,page.id LIMIT @limit`).iterate(params);
    for (const row of rows) yield candidate(row, "indexed");
  }

  researchCorrectionCandidates(accountId: string, scopes: readonly ResearchCandidateScope[], match: string, terms: readonly string[], limit: number, accountSources: NonNullable<ResearchCandidateScope["sources"]> = []): ResearchPageCandidate[] {
    const rows = this.sql<[{ accountId: string; scopes: string; match: string; terms: string; limit: number; accountSources: string }], CandidateRow>(`${RESEARCH_CORRECTION_ELIGIBLE}
      SELECT ${RESEARCH_IDENTITIES},private.id,private.revision,private.physical_page,
        research_correction_score(projection.token_counts_json,@terms,projection.token_count) AS rank
      FROM personal_ocr_correction_fts JOIN personal_ocr_correction_search projection ON projection.result_rowid=personal_ocr_correction_fts.rowid
      JOIN personal_local_ocr_results private ON private.rowid=projection.result_rowid AND private.account_id=@accountId AND private.revision=projection.revision
      JOIN eligible ON eligible.file_id=private.file_id AND eligible.source_id=private.source_id
      WHERE personal_ocr_correction_fts MATCH @match AND private.corrected_text IS NOT NULL AND ${LATEST_CORRECTION} AND ${RESEARCH_WHOLE}
      ORDER BY rank DESC,eligible.file_id,private.physical_page,private.id LIMIT @limit`).all({ accountId, scopes: JSON.stringify(scopes), match, terms: JSON.stringify(terms), limit, accountSources: JSON.stringify(accountSources) });
    return rows.map(row => candidate(row, "private_ocr"));
  }

  /** Exact selection identities/ranges are applied before lexical ranking. A
   * whole-page term outside the selection cannot consume the rank limit. */
  researchSelectionCandidates(accountId: string, scopes: readonly ResearchCandidateScope[], terms: readonly string[], limit: number): ResearchPageCandidate[] {
    const params = { accountId, scopes: JSON.stringify(scopes), terms: JSON.stringify(terms), limit };
    const common = `JOIN eligible ON eligible.file_id=page.file_id AND eligible.source_id=page.source_id
      JOIN json_each(eligible.scope,'$.selections') selected ON json_extract(selected.value,'$.source.resourceId')=page.file_id
        AND json_extract(selected.value,'$.source.sourceId')=page.source_id AND json_extract(selected.value,'$.physicalPage')=page.physical_page`;
    const rows = this.sql<[typeof params], CandidateRow & { kind: "indexed" | "private_ocr" }>(`${RESEARCH_ELIGIBLE}, windows AS (
      SELECT ${RESEARCH_IDENTITIES},page.id,0 AS revision,page.physical_page,'indexed' AS kind,
        json_extract(selected.value,'$.start') AS start,json_extract(selected.value,'$.end') AS end,
        research_window_score(page.text,json_extract(selected.value,'$.start'),json_extract(selected.value,'$.end'),@terms) AS rank
      FROM derived_page_text page ${common}
      WHERE NOT ${RESEARCH_WHOLE} AND ${SHARED_TEXT} AND page.physical_page<=${TEXT_LIMITS.maxPages}
        AND json_extract(selected.value,'$.textRevision')=research_indexed_revision(page.id,page.text_digest,page.producer_revision)
        AND NOT EXISTS(SELECT 1 FROM personal_local_ocr_results private WHERE private.account_id=@accountId AND private.file_id=page.file_id
          AND private.source_id=page.source_id AND private.physical_page=page.physical_page AND private.corrected_text IS NOT NULL)
      UNION ALL
      SELECT ${RESEARCH_IDENTITIES},private.id,private.revision,private.physical_page,'private_ocr' AS kind,
        json_extract(selected.value,'$.start') AS start,json_extract(selected.value,'$.end') AS end,
        research_window_score(private.corrected_text,json_extract(selected.value,'$.start'),json_extract(selected.value,'$.end'),@terms) AS rank
      FROM personal_local_ocr_results private JOIN eligible ON eligible.file_id=private.file_id AND eligible.source_id=private.source_id
      JOIN json_each(eligible.scope,'$.selections') selected ON json_extract(selected.value,'$.source.resourceId')=private.file_id
        AND json_extract(selected.value,'$.source.sourceId')=private.source_id AND json_extract(selected.value,'$.physicalPage')=private.physical_page
        AND json_extract(selected.value,'$.textRevision')='private_ocr:'||private.id||':'||private.revision
      WHERE private.account_id=@accountId AND private.corrected_text IS NOT NULL AND ${LATEST_CORRECTION} AND NOT ${RESEARCH_WHOLE}
    ) SELECT * FROM windows WHERE rank>=1000000 ORDER BY rank DESC,file_id,physical_page,id,start LIMIT @limit`).all(params);
    return rows.map(row => candidate(row, row.kind));
  }

  researchCorrectionText(accountId: string, resultId: string, revision: number): { text: string; length: number } | null {
    const row = this.sql<[string, string, number], { corrected_text: string }>(`SELECT corrected_text FROM personal_local_ocr_results private
      WHERE private.account_id=? AND private.id=? AND private.revision=? AND private.corrected_text IS NOT NULL AND ${LATEST_CORRECTION}`)
      .get(accountId, resultId, revision);
    return row ? { text: row.corrected_text, length: row.corrected_text.length } : null;
  }

  researchDiscoverPrivate(accountId: string, scopes: readonly ResearchCandidateScope[], resourceId: string, sourceId: string, physicalPage: number, limit: number):
    { resultId: string; revision: number; hasCorrection: boolean; authoritative: boolean; textAvailable: boolean; textUnits: number }[] {
    const rows = this.sql<[{ accountId: string; scopes: string; resourceId: string; sourceId: string; physicalPage: number; limit: number }],
      { resultId: string; revision: number; hasCorrection: number; authoritative: number; textAvailable: number; textUnits: number }>(`${RESEARCH_ELIGIBLE}
      SELECT private.id AS resultId,private.revision,private.corrected_text IS NOT NULL AS hasCorrection,
        private.corrected_text IS NOT NULL AND ${LATEST_CORRECTION} AS authoritative,
        private.corrected_text IS NOT NULL OR json_type(private.machine_json,'$.text')='text' AS textAvailable,
        research_text_length(COALESCE(private.corrected_text,json_extract(private.machine_json,'$.text'))) AS textUnits
      FROM personal_local_ocr_results private JOIN eligible ON eligible.file_id=private.file_id AND eligible.source_id=private.source_id
      WHERE private.account_id=@accountId AND private.file_id=@resourceId AND private.source_id=@sourceId AND private.physical_page=@physicalPage
        AND (${RESEARCH_WHOLE} OR EXISTS(SELECT 1 FROM json_each(eligible.scope,'$.selections') selected
          WHERE json_extract(selected.value,'$.source.resourceId')=private.file_id AND json_extract(selected.value,'$.source.sourceId')=private.source_id
            AND json_extract(selected.value,'$.physicalPage')=private.physical_page
            AND json_extract(selected.value,'$.textRevision')='private_ocr:'||private.id||':'||private.revision))
      ORDER BY authoritative DESC,hasCorrection DESC,private.updated_at DESC,private.id DESC LIMIT @limit`)
      .all({ accountId, scopes: JSON.stringify(scopes), resourceId, sourceId, physicalPage, limit });
    return rows.map(row => ({ ...row, hasCorrection: !!row.hasCorrection, authoritative: !!row.authoritative, textAvailable: !!row.textAvailable }));
  }

  /** Account-owned project PDFs have no Library holding, so no RESEARCH_ELIGIBLE grant
   * applies. Core first authorizes the exact project source, private-record artifact
   * and current source in the same run transaction; this rechecks active account
   * ownership/current source and returns only the account's own result handles. */
  researchDiscoverAccountPrivate(accountId: string, resourceId: string, sourceId: string, physicalPage: number, limit: number):
    { resultId: string; revision: number; hasCorrection: boolean; authoritative: boolean; textAvailable: boolean; textUnits: number }[] {
    const rows = this.sql<[{ accountId: string; resourceId: string; sourceId: string; physicalPage: number; limit: number }],
      { resultId: string; revision: number; hasCorrection: number; authoritative: number; textAvailable: number; textUnits: number }>(`
      SELECT private.id AS resultId,private.revision,private.corrected_text IS NOT NULL AS hasCorrection,
        private.corrected_text IS NOT NULL AND ${LATEST_CORRECTION} AS authoritative,
        private.corrected_text IS NOT NULL OR json_type(private.machine_json,'$.text')='text' AS textAvailable,
        research_text_length(COALESCE(private.corrected_text,json_extract(private.machine_json,'$.text'))) AS textUnits
      FROM personal_local_ocr_results private
      JOIN files ON files.id=private.file_id AND files.state='active' AND files.media_type='application/pdf'
      JOIN ownership_domains owner ON owner.id=files.owner_domain_id AND owner.kind='account' AND owner.account_id=@accountId
      JOIN document_current_sources current ON current.file_id=private.file_id AND current.source_id=private.source_id
      WHERE private.account_id=@accountId AND private.file_id=@resourceId AND private.source_id=@sourceId AND private.physical_page=@physicalPage
      ORDER BY authoritative DESC,hasCorrection DESC,private.updated_at DESC,private.id DESC LIMIT @limit`)
      .all({ accountId, resourceId, sourceId, physicalPage, limit });
    return rows.map(row => ({ ...row, hasCorrection: !!row.hasCorrection, authoritative: !!row.authoritative, textAvailable: !!row.textAvailable }));
  }

  /** Source/project allowlist and account-private correction exclusions precede
   * FTS ranking/LIMIT. Callers separately authorize the Library in one Core transaction. */
  researchSearchPages(input: { accountId: string; libraryId: string; match: string; sources: readonly { resourceId: string; sourceId: string }[] | null; limit: number }): ResearchIndexedPage[] {
    const rows = this.sql<[{ accountId: string; libraryId: string; match: string; sources: string | null; limit: number }], {
      id: string; file_id: string; source_id: string; physical_page: number; derivation: ResearchIndexedPage["derivation"]; contributor:string|null;
      producer_revision: string; text: string; text_digest: string; truncated: number; rank: number }>(`
      WITH holdings AS (${LIBRARY_HOLDINGS})
      SELECT page.*, ${ATTRIBUTION}, bm25(derived_page_text_fts) AS rank FROM derived_page_text_fts
      JOIN derived_page_text page ON page.rowid=derived_page_text_fts.rowid
      JOIN holdings ON holdings.file_id=page.file_id
      JOIN document_current_sources current ON current.file_id=page.file_id AND current.source_id=page.source_id
      WHERE derived_page_text_fts MATCH @match AND ${SHARED_TEXT} AND page.physical_page<=${TEXT_LIMITS.maxPages}
        AND (@sources IS NULL OR EXISTS(SELECT 1 FROM json_each(@sources) allowed
          WHERE json_extract(allowed.value,'$.resourceId')=page.file_id AND json_extract(allowed.value,'$.sourceId')=page.source_id))
        AND NOT EXISTS(SELECT 1 FROM personal_local_ocr_results private WHERE private.account_id=@accountId
          AND private.file_id=page.file_id AND private.source_id=page.source_id AND private.physical_page=page.physical_page AND private.corrected_text IS NOT NULL)
      ORDER BY rank,page.file_id,page.physical_page LIMIT @limit`).all({ ...input, sources: input.sources === null ? null : JSON.stringify(input.sources) });
    return rows.map(row => ({ pageTextId: row.id, resourceId: row.file_id, sourceId: row.source_id, physicalPage: row.physical_page,
      derivation: row.derivation, ...attribution(row), producerRevision: row.producer_revision, text: row.text, textDigest: row.text_digest, truncated: row.truncated === 1, rank: row.rank }));
  }

  /** Exact page representation of an active, current Library holding. No native
   * fallback when the current shared OCR representation supersedes that row. */
  researchPage(libraryId: string, resourceId: string, sourceId: string, physicalPage: number, pageTextId: string | null = null): ResearchIndexedPage | null {
    const row = this.sql<[{ libraryId: string; resourceId: string; sourceId: string; physicalPage: number; pageTextId: string | null }], {
      id: string; file_id: string; source_id: string; physical_page: number; derivation: ResearchIndexedPage["derivation"]; contributor:string|null;
      producer_revision: string; text: string; text_digest: string; truncated: number }>(`
      WITH holdings AS (${LIBRARY_HOLDINGS}) SELECT page.*, ${ATTRIBUTION} FROM derived_page_text page
      JOIN holdings ON holdings.file_id=page.file_id
      JOIN document_current_sources current ON current.file_id=page.file_id AND current.source_id=page.source_id
      WHERE page.file_id=@resourceId AND page.source_id=@sourceId AND page.physical_page=@physicalPage
        AND (@pageTextId IS NULL OR page.id=@pageTextId) AND ${SHARED_TEXT} AND page.physical_page<=${TEXT_LIMITS.maxPages}
      ORDER BY page.id LIMIT 1`).get({ libraryId,resourceId,sourceId,physicalPage,pageTextId });
    return row ? { pageTextId: row.id, resourceId: row.file_id, sourceId: row.source_id, physicalPage: row.physical_page,
      derivation: row.derivation, ...attribution(row), producerRevision: row.producer_revision, text: row.text, textDigest: row.text_digest, truncated: row.truncated === 1, rank: 0 } : null;
  }

  /** Only opaque handles for this actor's own authored corrections; no OCR text
   * or another member's correction enters indexed-search outputs. */
  researchPrivateCorrections(accountId: string, resourceId: string, sourceId: string, physicalPage: number): { resultId: string; revision: number }[] {
    return this.sql<[string,string,string,number], { resultId: string; revision: number }>(`
      SELECT id AS resultId,revision FROM personal_local_ocr_results WHERE account_id=? AND file_id=? AND source_id=?
        AND physical_page=? AND corrected_text IS NOT NULL ORDER BY updated_at DESC,id DESC LIMIT 4`).all(accountId,resourceId,sourceId,physicalPage);
  }

  /** Queues missing work, turns expired leases into transient failures and claims the oldest eligible row. */
  claim(input: { workerId: string; attemptId: string; now: string; createId: () => string; windows?:boolean }): TextExtractionClaim | null {
    return this.database.transaction(() => {
      const leaseExpiresAt = new Date(Date.parse(input.now) + TEXT_LIMITS.leaseMilliseconds).toISOString();
      this.#expire(input.now);
      const missing = this.sql<[number], { file_id: string; source_id: string }>(`SELECT file_id, source_id FROM (${CANONICAL_PDF_SOURCES}) eligible
        WHERE NOT EXISTS (SELECT 1 FROM document_text_extractions e WHERE e.file_id = eligible.file_id AND e.source_id = eligible.source_id AND e.extractor = '${TEXT_EXTRACTOR}')
        ORDER BY created_at, file_id LIMIT ?`).all(TEXT_LIMITS.queuePerPull);
      const queue = this.sql(`INSERT INTO document_text_extractions (id, file_id, source_id, extractor, state, attempts, created_at, updated_at)
        VALUES (?, ?, ?, '${TEXT_EXTRACTOR}', 'queued', 0, ?, ?)`);
      for (const row of missing) queue.run(input.createId(), row.file_id, row.source_id, input.now, input.now);
      // Only a source that is still current for an active canonical holding is worth extracting.
      const next = this.sql<[string, number, number], { id: string; file_id: string; source_id: string; size_bytes: number }>(`
        SELECT e.id, e.file_id, e.source_id, s.size_bytes FROM document_text_extractions e
        JOIN document_sources s ON s.file_id = e.file_id AND s.id = e.source_id
        JOIN (${CANONICAL_PDF_SOURCES}) eligible ON eligible.file_id = e.file_id AND eligible.source_id = e.source_id
        WHERE e.extractor = '${TEXT_EXTRACTOR}' AND (e.state = 'queued' OR (e.state = 'failed' AND e.error_code IN ${TRANSIENT} AND e.retry_after <= ? AND e.attempts < ?))
          AND (?=1 OR (COALESCE(e.pages_indexed,0)<=${TEXT_LIMITS.pagesPerLease} AND COALESCE(e.page_count,0)<=${TEXT_LIMITS.pagesPerLease}))
        ORDER BY e.created_at, e.id LIMIT 1`).get(input.now, TEXT_LIMITS.maxAttempts,Number(input.windows === true));
      if (!next) return null;
      const nextPage = this.#storedPages(next.file_id,next.source_id)+1;
      const endPage = input.windows ? Math.min(TEXT_LIMITS.maxPages,nextPage+TEXT_LIMITS.pagesPerLease-1) : TEXT_LIMITS.pagesPerLease;
      this.sql(`UPDATE document_text_extractions SET state = 'running', attempts = attempts + 1, attempt_id = ?, worker_id = ?,
        lease_expires_at = ?, window_end=?,error_code = NULL, retry_after = NULL, finished_at = NULL, updated_at = ? WHERE id = ?`)
        .run(input.attemptId, input.workerId, leaseExpiresAt,endPage, input.now, next.id);
      return { id: next.id, attemptId: input.attemptId, fileId: next.file_id, sourceId: next.source_id, sizeBytes: next.size_bytes,
        nextPage,endPage,leaseExpiresAt };
    })();
  }

  heartbeat(input: { id: string; attemptId: string; workerId: string; now: string }): string {
    return this.database.transaction(() => {
      this.#running(input);
      const leaseExpiresAt = new Date(Date.parse(input.now) + TEXT_LIMITS.leaseMilliseconds).toISOString();
      this.sql("UPDATE document_text_extractions SET lease_expires_at = ?, updated_at = ? WHERE id = ?").run(leaseExpiresAt, input.now, input.id);
      return leaseExpiresAt;
    })();
  }

  /** The source a live attempt reads; callers renew its authorization. */
  runningSource(input: { id: string; attemptId: string; workerId: string; now: string }): { fileId: string; sourceId: string } {
    const row = this.#running(input);
    return { fileId: row.file_id, sourceId: row.source_id };
  }

  /** Stores the next contiguous pages of a live attempt and indexes them in the same transaction. */
  appendPages(input: { id: string; attemptId: string; workerId: string; now: string; pages: readonly ExtractedPage[]; createId: () => string }): number {
    return this.database.transaction(() => {
      const row = this.#running(input);
      if (row.extractor !== TEXT_EXTRACTOR) throw new TextExtractionRejected("invalid_pages");
      let expected = this.#storedPages(row.file_id, row.source_id) + 1;
      const insert = this.sql(`INSERT INTO derived_page_text (id, file_id, source_id, physical_page, derivation, engine_id, engine_version,
        model_version, producer_revision, text, text_digest, line_geometry, confidence, truncated, recorded_at)
        VALUES (?, ?, ?, ?, 'native_text', NULL, NULL, NULL, '', ?, ?, NULL, NULL, ?, ?)`);
      for (const page of input.pages) {
        if (page.page !== expected || page.page > (row.window_end ?? TEXT_LIMITS.pagesPerLease) || page.text.length > TEXT_LIMITS.maxPageChars) throw new TextExtractionRejected("invalid_pages");
        insert.run(input.createId(), row.file_id, row.source_id, page.page, page.text, digest(page.text), page.truncated ? 1 : 0, input.now);
        expected += 1;
      }
      this.sql("UPDATE document_text_extractions SET updated_at = ? WHERE id = ?").run(input.now, input.id);
      this.refreshIndex(input.pages.length);
      this.sql("UPDATE document_text_extractions SET pages_indexed=?,updated_at=? WHERE id=?").run(expected-1,input.now,input.id);
      return expected - 1;
    })();
  }

  /** Native completion also queues the source's OCR job (ADR-062 §3); OCR completion needs every unusable page recognized. */
  complete(input: { id: string; attemptId: string; workerId: string; now: string; pageCount: number; createId: () => string }): "queued"|"succeeded" {
    return this.database.transaction(() => {
      const row = this.#running(input);
      const end = row.window_end ?? TEXT_LIMITS.pagesPerLease;
      if (row.extractor === OCR_EXTRACTOR) {
        if (this.#missingOcrPages(row.file_id,row.source_id,1,end).length) throw new TextExtractionRejected("incomplete_pages");
        if (this.#missingOcrPages(row.file_id,row.source_id,1,TEXT_LIMITS.maxPages,end).length) {
          this.#nextWindow(input.id,input.now);
          return "queued" as const;
        }
        this.#finishOcr(input.id, row.file_id, row.source_id, input.now);
        return "succeeded" as const;
      }
      const stored = this.#storedPages(row.file_id, row.source_id);
      if (stored !== Math.min(input.pageCount,end)) throw new TextExtractionRejected("incomplete_pages");
      if (stored < input.pageCount) {
        this.sql("UPDATE document_text_extractions SET page_count=?,pages_indexed=? WHERE id=?").run(input.pageCount,stored,input.id);
        this.#nextWindow(input.id,input.now);
        return "queued" as const;
      }
      const withText = this.sql<[string, string], { count: number }>(`SELECT count(*) AS count FROM derived_page_text
        WHERE file_id = ? AND source_id = ? AND ${TEXT_PAGE}
          AND length(replace(replace(replace(replace(text, ' ', ''), char(9), ''), char(10), ''), char(13), '')) >= 20`).get(row.file_id, row.source_id)!.count;
      this.sql(`UPDATE document_text_extractions SET state = 'succeeded', page_count = ?, pages_indexed = ?, pages_with_text = ?,
        finished_at = ?, updated_at = ?, attempt_id = NULL, worker_id = NULL, lease_expires_at = NULL WHERE id = ?`)
        .run(input.pageCount, stored, withText, input.now, input.now, input.id);
      this.#queueOcr(row.file_id, row.source_id, input.now, input.createId);
      return "succeeded" as const;
    })();
  }

  /**
   * ADR-062 §3: queues OCR jobs for sources whose native text was completed earlier, then claims the oldest OCR job with pages left.
   * A job whose pages were all stored before its last attempt ended is finished here, without a worker.
   */
  claimOcr(input: { workerId: string; attemptId: string; now: string; createId: () => string;windows?:boolean }): OcrExtractionClaim | null {
    return this.database.transaction(() => {
      const leaseExpiresAt = new Date(Date.parse(input.now) + TEXT_LIMITS.leaseMilliseconds).toISOString();
      this.#expire(input.now);
      const unqueued = this.sql<[number], { file_id: string; source_id: string }>(`SELECT e.file_id, e.source_id FROM document_text_extractions e
        JOIN (${CANONICAL_PDF_SOURCES}) eligible ON eligible.file_id = e.file_id AND eligible.source_id = e.source_id
        WHERE e.extractor = '${TEXT_EXTRACTOR}' AND e.state = 'succeeded' AND NOT EXISTS (SELECT 1 FROM document_text_extractions o
          WHERE o.file_id = e.file_id AND o.source_id = e.source_id AND o.extractor = '${OCR_EXTRACTOR}')
        ORDER BY e.finished_at, e.id LIMIT ?`).all(OCR_LIMITS.sweepPerPull);
      for (const row of unqueued) this.#queueOcr(row.file_id, row.source_id, input.now, input.createId);
      const candidates = this.sql<[string, number, number, number], { id: string; file_id: string; source_id: string; size_bytes: number }>(`
        SELECT e.id, e.file_id, e.source_id, s.size_bytes FROM document_text_extractions e
        JOIN document_sources s ON s.file_id = e.file_id AND s.id = e.source_id
        JOIN (${CANONICAL_PDF_SOURCES}) eligible ON eligible.file_id = e.file_id AND eligible.source_id = e.source_id
        WHERE e.extractor = '${OCR_EXTRACTOR}' AND (e.state = 'queued' OR (e.state = 'failed' AND e.error_code IN ${TRANSIENT} AND e.retry_after <= ? AND e.attempts < ?))
          AND EXISTS (SELECT 1 FROM document_text_extractions n WHERE n.file_id=e.file_id AND n.source_id=e.source_id
            AND n.extractor='${TEXT_EXTRACTOR}' AND n.state='succeeded' AND (?=1 OR n.page_count<=${TEXT_LIMITS.pagesPerLease}))
        ORDER BY e.created_at, e.id LIMIT ?`).all(input.now, TEXT_LIMITS.maxAttempts,Number(input.windows === true), OCR_LIMITS.claimScan);
      for (const next of candidates) {
        const pages = this.#missingOcrPages(next.file_id,next.source_id,TEXT_LIMITS.pagesPerLease);
        this.sql(`UPDATE document_text_extractions SET state = 'running', attempts = attempts + 1, attempt_id = ?, worker_id = ?,
          lease_expires_at = ?,window_end=?, error_code = NULL, retry_after = NULL, finished_at = NULL, updated_at = ? WHERE id = ?`)
          .run(input.attemptId, input.workerId, leaseExpiresAt,pages.at(-1) ?? null,input.now, next.id);
        if (pages.length) return { id: next.id, attemptId: input.attemptId, fileId: next.file_id, sourceId: next.source_id, sizeBytes: next.size_bytes, pages, leaseExpiresAt };
        this.#finishOcr(next.id, next.file_id, next.source_id, input.now);
      }
      return null;
    })();
  }

  /** Stores recognized pages of a live OCR attempt, each an unusable page not yet recognized, ascending, and indexes them (ADR-062 §3). */
  appendOcrPages(input: { id: string; attemptId: string; workerId: string; now: string; engine: OcrEngine; pages: readonly OcrPage[]; createId: () => string }): number {
    return this.database.transaction(() => {
      const row = this.#running(input);
      if (row.extractor !== OCR_EXTRACTOR) throw new TextExtractionRejected("invalid_pages");
      const insert = this.sql(`INSERT INTO derived_page_text (id, file_id, source_id, physical_page, derivation, engine_id, engine_version,
        model_version, producer_revision, text, text_digest, line_geometry, confidence, truncated, recorded_at)
        VALUES (?, ?, ?, ?, 'ocr_machine', ?, ?, ?, '${OCR_PRODUCER_REVISION}', ?, ?, ?, ?, ?, ?)`);
      let previous = 0;
      for (const page of input.pages) {
        if (page.page <= previous || page.page > (row.window_end ?? TEXT_LIMITS.pagesPerLease) || page.text.length > TEXT_LIMITS.maxPageChars
          || !this.#missingOcrPages(row.file_id,row.source_id,1,page.page,page.page-1).length) {
          throw new TextExtractionRejected("invalid_pages");
        }
        insert.run(input.createId(), row.file_id, row.source_id, page.page, input.engine.id, input.engine.version, input.engine.model, page.text, digest(page.text),
          page.lineGeometry === null || page.lineGeometry === undefined ? null : JSON.stringify(page.lineGeometry), page.confidence, page.truncated ? 1 : 0, input.now);
        previous = page.page;
      }
      this.sql("UPDATE document_text_extractions SET updated_at = ? WHERE id = ?").run(input.now, input.id);
      this.refreshIndex(input.pages.length);
      const count = this.sql<[string,string],{n:number}>(`SELECT count(*) n FROM derived_page_text WHERE file_id=? AND source_id=? AND ${OCR_PAGE}`).get(row.file_id,row.source_id)!.n;
      this.sql("UPDATE document_text_extractions SET pages_indexed=?,updated_at=? WHERE id=?").run(count,input.now,input.id);
      return count;
    })();
  }

  fail(input: { id: string; attemptId: string; workerId: string; now: string; code: TextExtractionErrorCode; retryAfter: string | null }): void {
    this.database.transaction(() => {
      this.#running(input);
      this.sql(`UPDATE document_text_extractions SET state = 'failed', error_code = ?, retry_after = ?, finished_at = ?, updated_at = ?,
        attempt_id = NULL, worker_id = NULL, lease_expires_at = NULL WHERE id = ?`).run(input.code, input.retryAfter, input.now, input.now, input.id);
    })();
  }

  /** Indexes rows still marked dirty, oldest first; returns how many were processed. */
  refreshIndex(limit: number = TEXT_LIMITS.indexBatch, pageTextId?:string): number {
    return this.database.transaction(() => {
      const params = pageTextId === undefined ? {limit} : {limit,pageTextId};
      const rows = this.sql<[typeof params], { rowid: number; text: string; derivation: string; producer_revision: string }>(`SELECT dirty.page_rowid AS rowid,
        page.text, page.derivation, page.producer_revision
        FROM derived_page_text_dirty dirty JOIN derived_page_text page ON page.rowid = dirty.page_rowid
        ${pageTextId === undefined ? '' : 'WHERE page.id=@pageTextId'} ORDER BY dirty.page_rowid LIMIT @limit`).all(params);
      if (rows.length === 0) return 0;
      const remove = this.sql("DELETE FROM derived_page_text_fts WHERE rowid = ?");
      const add = this.sql("INSERT INTO derived_page_text_fts (rowid, terms) VALUES (?, ?)");
      const clean = this.sql("DELETE FROM derived_page_text_dirty WHERE page_rowid = ?");
      for (const row of rows) {
        remove.run(row.rowid);
        // Native text, donated transcriptions and the shared machine OCR of ADR-062 belong to the shared index; no other OCR does.
        const terms = row.derivation === "ocr_machine" && row.producer_revision !== OCR_PRODUCER_REVISION ? "" : pageTerms(row.text);
        if (terms) add.run(row.rowid, terms);
        clean.run(row.rowid);
      }
      return rows.length;
    })();
  }

  /** Empties the index and re-indexes every row; running it twice yields the same index (ADR-052 A10). */
  rebuildIndex(): void {
    this.database.transaction(() => {
      this.sql("INSERT INTO derived_page_text_fts (derived_page_text_fts) VALUES ('delete-all')").run();
      this.sql("INSERT OR IGNORE INTO derived_page_text_dirty (page_rowid) SELECT rowid FROM derived_page_text").run();
    })();
    while (this.refreshIndex() > 0) { /* bounded batches */ }
  }

  coverage(libraryId: string): TextCoverage {
    const row = this.sql<[{ libraryId: string; maxAttempts: number }], TextCoverage>(`SELECT count(*) AS pdfHoldings,
        count(CASE WHEN e.state = 'succeeded' THEN 1 END) AS indexed,
        count(CASE WHEN e.state = 'failed' AND (e.error_code NOT IN ${TRANSIENT} OR e.attempts >= @maxAttempts) THEN 1 END) AS failed,
        count(CASE WHEN EXISTS (SELECT 1 FROM derived_page_text ocr WHERE ocr.file_id = eligible.file_id AND ocr.source_id = eligible.source_id
          AND ${OCR_PAGE}) THEN 1 END) AS machineOcr
      FROM (${LIBRARY_PDF_SOURCES}) eligible
      LEFT JOIN document_text_extractions e ON e.file_id = eligible.file_id AND e.source_id = eligible.source_id AND e.extractor = '${TEXT_EXTRACTOR}'`)
      .get({ libraryId, maxAttempts: TEXT_LIMITS.maxAttempts })!;
    return { ...row, pending: row.pdfHoldings - row.indexed - row.failed };
  }

  /** Every current PDF source of a Library with its native-text and OCR rows, newest first; libraryTextState() classifies each with coverage()'s rules. */
  textStates(libraryId: string): Iterable<LibraryTextStateRow> {
    return this.sql<[{ libraryId: string; now:string }], LibraryTextStateRow>(`SELECT files.id AS fileId, current.source_id AS sourceId,
        (libraries.is_default=1 AND ${RETRY_NATIVE_TEXT}) AS retryAvailable,
        files.created_at AS createdAt, ${HOLDING_TITLE} AS title,
        n.state AS textState, n.error_code AS textError, n.attempts AS textAttempts,
        o.state AS ocrState, o.error_code AS ocrError, o.attempts AS ocrAttempts,
        EXISTS (SELECT 1 FROM derived_page_text native WHERE native.file_id = files.id AND native.source_id = current.source_id
          AND ${TEXT_PAGE} AND ${COMPACT_LENGTH} >= ${OCR_LIMITS.minCharacters}) AS nativeText,
        EXISTS (SELECT 1 FROM derived_page_text native WHERE native.file_id = files.id AND native.source_id = current.source_id
          AND ${TEXT_PAGE} AND ${COMPACT_LENGTH} < ${OCR_LIMITS.minCharacters}) AS nativeGaps,
        EXISTS (SELECT 1 FROM derived_page_text ocr WHERE ocr.file_id = files.id AND ocr.source_id = current.source_id AND ${OCR_PAGE}) AS machineOcr
      ${ACTIVE_CATALOGUE_HOLDINGS}
      JOIN document_current_sources current ON current.file_id = files.id
      LEFT JOIN document_text_extractions n ON n.file_id = files.id AND n.source_id = current.source_id AND n.extractor = '${TEXT_EXTRACTOR}'
      LEFT JOIN document_text_extractions o ON o.file_id = files.id AND o.source_id = current.source_id AND o.extractor = '${OCR_EXTRACTOR}'
      WHERE libraries.id = @libraryId AND files.media_type = 'application/pdf'
      ORDER BY files.created_at DESC, files.id`).iterate({ libraryId, now:new Date().toISOString() });
  }

  /** Ranked pages for the bounded question evidence window. */
  searchPages(input: SharedSearch): TextPageHit[] {
    const params = searchParams(input);
    return this.sql<[typeof params], SearchRow>(`
      WITH holdings AS (SELECT ${HOLDING_COLUMNS}),
      samples AS MATERIALIZED (${matchingPages()} ORDER BY rank, page.file_id, page.physical_page LIMIT @limit)
      SELECT samples.*, page.text FROM samples JOIN derived_page_text page ON page.rowid = samples.page_rowid
      ORDER BY samples.rank, samples.file_id, samples.page`).all(params).map(pageHit);
  }

  /** A long book must not consume the candidate window of another authorized document. */
  searchDocuments(input: SharedSearch & { offset: number; pagesPerDocument: number }) {
    const params = { ...searchParams(input), offset: input.offset, samples: input.pagesPerDocument };
    const rows = this.sql<[typeof params], SearchRow & { total: number; hits: number }>(`
      WITH matches AS MATERIALIZED (${matchingPages(true)}),
      ranked AS (
        SELECT file_id, source_id, min(rank) AS best, count(*) AS hits
        FROM matches GROUP BY file_id, source_id
      ),
      holdings AS (SELECT ${HOLDING_COLUMNS}),
      docs AS MATERIALIZED (
        SELECT ranked.*, holdings.title, holdings.artifact_id, holdings.version_id
        FROM ranked CROSS JOIN holdings USING(file_id)
      ),
      selected AS (
        SELECT * FROM docs ORDER BY best, title, file_id, source_id LIMIT @limit OFFSET @offset
      ),
      samples AS (
        SELECT d.*, m.page, m.page_rowid, m.rank,
          row_number() OVER (PARTITION BY m.file_id, m.source_id ORDER BY m.rank, m.page, page.id) AS sample
        FROM matches m JOIN selected d USING(file_id, source_id)
        CROSS JOIN derived_page_text page ON page.rowid = m.page_rowid
      )
      SELECT totals.total, samples.*, page.id AS page_id, page.derivation, ${ATTRIBUTION}, page.text,
        CASE WHEN current.source_id = page.source_id THEN 1 ELSE 0 END AS current
      FROM (SELECT count(*) AS total FROM docs) totals
      LEFT JOIN samples ON samples.sample <= @samples
      LEFT JOIN derived_page_text page ON page.rowid = samples.page_rowid
      LEFT JOIN document_current_sources current ON current.file_id = page.file_id
      ORDER BY samples.best, samples.title, samples.file_id, samples.source_id, samples.sample`).all(params);
    return { totalDocuments: rows[0]!.total, pages: rows.filter(row => row.page_id != null).map(row => ({...pageHit(row), hitPages: row.hits})) };
  }

  /** Shared text of the current generation of a Library's active holdings, by page-text id (question passages, ADR-059 §8, ADR-062 §5). */
  libraryPageTexts(libraryId: string, pageTextIds: readonly string[]): Map<string, TextPageHit> {
    const rows = this.sql<[{ libraryId: string; ids: string }], { page_id: string; file_id: string; source_id: string; page: number; text: string; title: string;
      derivation: string; contributor:string|null }>(`
      -- The requested ids drive the lookup; holdings are computed only for their files (the whole-Library CTE scanned every holding).
      WITH page AS (SELECT page.* FROM json_each(@ids) requested CROSS JOIN derived_page_text page ON page.id = requested.value),
      holdings AS (${LIBRARY_HOLDINGS} AND files.id IN (SELECT file_id FROM page))
      SELECT page.id AS page_id, page.file_id, page.source_id, page.physical_page AS page, page.text, page.derivation, ${ATTRIBUTION}, holdings.title
      FROM page
      JOIN holdings ON holdings.file_id = page.file_id
      JOIN document_current_sources current ON current.file_id = page.file_id AND current.source_id = page.source_id
      WHERE ${SHARED_TEXT}`).all({ libraryId, ids: JSON.stringify(pageTextIds) });
    return new Map(rows.map((row) => [row.page_id, { pageTextId: row.page_id, fileId: row.file_id, sourceId: row.source_id, page: row.page, text: row.text,
      rank: 0, current: true, title: row.title, machineOcr: row.derivation === "ocr_machine", ...attribution(row) }]));
  }

  /** Read authority and the exact active canonical source are checked in the same SQLite snapshot as the bounded read. */
  withReaderSource<T>(fileId: string, sourceId: string, work: (pageCount: number | null,partial:boolean) => T): { result: T } | null {
    return this.database.transaction(() => {
      const source = this.sql<[string, string], { page_count: number | null;pages_indexed:number|null }>(`SELECT e.page_count,e.pages_indexed
        FROM (${CANONICAL_PDF_SOURCES}) eligible
        LEFT JOIN document_text_extractions e ON e.file_id = eligible.file_id AND e.source_id = eligible.source_id
          AND e.extractor = '${TEXT_EXTRACTOR}'
        WHERE eligible.file_id = ? AND eligible.source_id = ?`).get(fileId, sourceId);
      return source ? { result: work(source.page_count,source.page_count !== null && (source.pages_indexed ?? 0)<source.page_count) } : null;
    })();
  }

  /** The Reader supplies native text locally. Return only current approved or machine text. */
  readerOcrPage(fileId: string, sourceId: string, page: number): SharedReaderPageText | null {
    const row = this.sql<[string, string, number], ReaderOcrRow>(`SELECT page.*, ${ATTRIBUTION} FROM derived_page_text page
      WHERE file_id = ? AND source_id = ? AND physical_page = ? AND ${READER_TEXT}`).get(fileId, sourceId, page);
    return row ? readerOcrPage(row) : null;
  }

  readerOcrPageRefs(fileId: string, sourceId: string, ids: readonly string[]): Map<string, SharedReaderPageText> {
    const rows = this.sql<[string, string, string], ReaderOcrRow>(`SELECT page.*, ${ATTRIBUTION} FROM derived_page_text page
      WHERE file_id = ? AND source_id = ? AND physical_page <= ${TEXT_LIMITS.maxPages} AND ${READER_TEXT}
        AND id IN (SELECT value FROM json_each(?))`).all(fileId, sourceId, JSON.stringify(ids));
    return new Map(rows.map((row) => [row.id, readerOcrPage(row)]));
  }

  /** At most 40 matching shared pages of one document, with exclusions applied before the rank limit. */
  readerOcrSearch(fileId: string, sourceId: string, match: string, excludePages: readonly number[], limit: number): SharedReaderPageText[] {
    return this.sql<[string, string, string, string, number], ReaderOcrRow>(`SELECT page.*, ${ATTRIBUTION} FROM derived_page_text_fts
      JOIN derived_page_text page ON page.rowid = derived_page_text_fts.rowid
      WHERE page.file_id = ? AND page.source_id = ? AND ${READER_TEXT}
        AND page.physical_page <= ${TEXT_LIMITS.maxPages} AND derived_page_text_fts MATCH ?
        AND page.physical_page NOT IN (SELECT value FROM json_each(?))
      ORDER BY bm25(derived_page_text_fts), page.physical_page LIMIT ?`).all(fileId, sourceId, match, JSON.stringify(excludePages), limit).map(readerOcrPage);
  }

  /** Iteration bounds resident memory to one page; coverage does not load a whole book into Core's heap. */
  readerOcrCoverage(fileId: string, sourceId: string, excludePages: readonly number[]) {
    let withText = 0, machineOcr = 0;
    const rows = this.sql<[string, string, string], { text: string; derivation:string }>(`SELECT text,derivation FROM derived_page_text page
      WHERE file_id = ? AND source_id = ? AND ${READER_TEXT} AND physical_page <= ${TEXT_LIMITS.maxPages}
        AND physical_page NOT IN (SELECT value FROM json_each(?))`).iterate(fileId, sourceId, JSON.stringify(excludePages));
    for (const row of rows) if (hasDocumentText(row.text)) { withText++; if(row.derivation==="ocr_machine") machineOcr++; }
    return {withText,machineOcr};
  }

  /** The immutable stored object of one source generation. */
  sourceObject(fileId: string, sourceId: string): { objectKey: string; sizeBytes: number; checksumAlgorithm: string; checksum: string } | null {
    const row = this.sql<[string, string], { object_key: string; size_bytes: number; checksum_algorithm: string; checksum: string }>(
      "SELECT object_key, size_bytes, checksum_algorithm, checksum FROM document_sources WHERE file_id = ? AND id = ?").get(fileId, sourceId);
    return row ? { objectKey: row.object_key, sizeBytes: row.size_bytes, checksumAlgorithm: row.checksum_algorithm, checksum: row.checksum } : null;
  }

  #storedPages(fileId: string, sourceId: string): number {
    return this.sql<[string, string], { pages: number }>(`SELECT count(*) AS pages FROM derived_page_text
      WHERE file_id = ? AND source_id = ? AND ${TEXT_PAGE}`).get(fileId, sourceId)!.pages;
  }

  /** Turns expired leases of either job family into transient failures. */
  #expire(now: string): void {
    const retryAfter = new Date(Date.parse(now) + TEXT_LIMITS.retryAfterMilliseconds).toISOString();
    this.sql(`UPDATE document_text_extractions SET state = 'failed', error_code = 'timeout', retry_after = ?, finished_at = ?,
      updated_at = ?, attempt_id = NULL, worker_id = NULL, lease_expires_at = NULL WHERE state = 'running' AND lease_expires_at <= ?`).run(retryAfter, now, now, now);
  }

  #nextWindow(id:string,now:string) {
    this.sql(`UPDATE document_text_extractions SET state='queued',attempts=0,attempt_id=NULL,worker_id=NULL,lease_expires_at=NULL,
      error_code=NULL,retry_after=NULL,finished_at=NULL,updated_at=? WHERE id=?`).run(now,id);
  }
  /** Stream native pages one at a time. Already stored OCR and authorized shared transcriptions
   * take precedence, and at most one lease's page numbers are retained in memory. */
  #missingOcrPages(fileId:string,sourceId:string,limit:number,end:number=TEXT_LIMITS.maxPages,after=0):number[] {
    const rows = this.sql<[string,string,number,number],{page:number;text:string}>(`SELECT p.physical_page page,p.text FROM derived_page_text p
      WHERE p.file_id=? AND p.source_id=? AND p.physical_page>? AND p.physical_page<=? AND ${TEXT_PAGE}
      AND NOT EXISTS (SELECT 1 FROM derived_page_text o WHERE o.file_id=p.file_id AND o.source_id=p.source_id AND o.physical_page=p.physical_page
        AND ((${OCR_PAGE}) OR (o.derivation='donated_transcription' AND length(trim(o.text))>0
          AND (EXISTS(SELECT 1 FROM active_ocr_contributions WHERE id=o.id) OR NOT EXISTS(SELECT 1 FROM ocr_contributions WHERE id=o.id))))) ORDER BY p.physical_page`).iterate(fileId,sourceId,after,end);
    const missing:number[] = [];
    for (const row of rows) if (unusableTextLayer(row.text)) {
      missing.push(row.page);
      if (missing.length === limit) break;
    }
    return missing;
  }

  /** The source's OCR job: queued when some page is unusable, otherwise recorded as finished with nothing to recognize. */
  #queueOcr(fileId: string, sourceId: string, now: string, createId: () => string): void {
    if (this.#missingOcrPages(fileId, sourceId,1).length) {
      this.sql(`INSERT OR IGNORE INTO document_text_extractions (id, file_id, source_id, extractor, state, attempts, created_at, updated_at)
        VALUES (?, ?, ?, '${OCR_EXTRACTOR}', 'queued', 0, ?, ?)`).run(createId(), fileId, sourceId, now, now);
    } else {
      this.sql(`INSERT OR IGNORE INTO document_text_extractions (id, file_id, source_id, extractor, state, attempts, page_count, pages_indexed,
        pages_with_text, created_at, updated_at, finished_at) VALUES (?, ?, ?, '${OCR_EXTRACTOR}', 'succeeded', 0, 0, 0, 0, ?, ?, ?)`).run(createId(), fileId, sourceId, now, now, now);
    }
  }

  #finishOcr(id: string, fileId: string, sourceId: string, now: string): void {
    const texts = this.sql<[string, string], { text: string }>(`SELECT text FROM derived_page_text WHERE file_id = ? AND source_id = ? AND ${OCR_PAGE}`).iterate(fileId,sourceId);
    let recognized=0,withText=0;
    for (const row of texts) {recognized++; if (hasText(row.text)) withText++;}
    this.sql(`UPDATE document_text_extractions SET state = 'succeeded', page_count = ?, pages_indexed = ?, pages_with_text = ?,
      finished_at = ?, updated_at = ?, attempt_id = NULL, worker_id = NULL, lease_expires_at = NULL WHERE id = ?`)
      .run(recognized,recognized,withText,now,now,id);
  }

  #running(input: { id: string; attemptId: string; workerId: string; now: string }): RunningRow {
    const row = this.sql<[string, string, string, string], RunningRow>(`SELECT id, file_id, source_id, extractor,window_end FROM document_text_extractions
      WHERE id = ? AND state = 'running' AND attempt_id = ? AND worker_id = ? AND lease_expires_at > ?`).get(input.id, input.attemptId, input.workerId, input.now);
    if (!row) throw new TextExtractionLeaseLost();
    return row;
  }
}
