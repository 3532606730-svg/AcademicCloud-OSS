import { selectedPrivateQuotation } from "./private-quotation.js";
import { formatMappedPage, type PageNumberingStyle } from "../contracts/page-numbering.js";
import { importedWorkKey } from "../bibliography/import-identity.js";
import { collectionImageLocator, matchesCollectionImage, type CollectionImage } from "../directory/collection-image.js";
import { createHash, randomUUID } from "node:crypto";

import type { AuthenticatedAccount } from "../auth/auth-service.js";
import { cachedPrepare, type SqliteDatabase } from "../persistence/sqlite/database.js";
import type { CanonicalMetadataService } from "../metadata/metadata-service.js";
import type { WorkspaceRepository, WorkspaceResource } from "../workspace/model.js";
import type {
  ComparisonTextBasis,
  EvidenceCardView,
  EvidenceKind,
  FilelessBibliographyInput,
  ProjectSourceView,
  ResearchProjectStatus,
  ResearchProjectSummary,
  SourceFreshnessStatus,
} from "../contracts/manuscripts.js";
import { resolveHoldingInfo, UNAVAILABLE_SOURCE_TITLE, type ProjectSourceLookupRow } from "./bibliography.js";
import {
  ManuscriptError,
  normalizeEvidenceKind,
  normalizeFilelessBibliography,
  normalizeLongText,
  normalizeProjectStatus,
  normalizeShortText,
} from "./validation.js";

interface ProjectRow {
  id: string;
  account_id: string;
  title: string;
  description: string;
  research_question: string;
  status: ResearchProjectStatus;
  revision: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  source_count: number;
  evidence_count: number;
  manuscript_count: number;
}

interface SourceRow {
  id: string;
  project_id: string;
  account_id: string;
  kind: "library_holding" | "fileless_bibliography";
  library_id: string | null;
  file_id: string | null;
  source_id: string | null;
  legacy_source_id: string | null;
  bibliography_json: string | null;
  note: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

interface EvidenceRow {
  numbering_style?: PageNumberingStyle | null;
  printed_start_number?: number;
  physical_start?: number;
  citation_prefix?: string;
  collection_image_json: string | null;
  comparison_id: string | null;
  comparison_text_basis: ComparisonTextBasis | null;
  id: string;
  project_id: string;
  account_id: string;
  project_source_id: string | null;
  library_id: string | null;
  file_id: string | null;
  source_id: string | null;
  physical_page: number | null;
  locator: string | null;
  evidence_kind: EvidenceKind;
  original_text: string;
  translation_text: string;
  analysis_note: string;
  revision: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

export interface CreateEvidenceInput {
  projectSourceId?: string | null;
  libraryId?: string | null;
  fileId?: string | null;
  sourceId?: string | null;
  physicalPage?: number | null;
  locator?: string | null;
  evidenceKind?: unknown;
  originalText?: unknown;
  translationText?: unknown;
  analysisNote?: unknown;
  readerCapture?: { expectedAccountId: string; requestId?: string };
}

export function collectionImageEvidenceId(accountId: string, projectId: string, sourceId: string, image: CollectionImage): string {
  const identity = [accountId, projectId, sourceId, image.number, image.imageUrl];
  return "iiif_" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function mapProjectRow(row: ProjectRow): ResearchProjectSummary {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    researchQuestion: row.research_question,
    status: row.status,
    revision: row.revision,
    sourceCount: Number(row.source_count ?? 0),
    evidenceCount: Number(row.evidence_count ?? 0),
    manuscriptCount: Number(row.manuscript_count ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
  };
}

export class ResearchProjectsService {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly metadata: Pick<CanonicalMetadataService, "getHoldingSource">,
    private readonly readerSources: Pick<WorkspaceRepository, "resolveResources"> & {
      agentCollectionSource?(account: string, resourceId: string, sourceId: string): {source: import("../research-agent/contracts.js").SourceVersion; libraryId: string} | null;
      scopedHolding?(accountId: string, libraryId: string, fileId: string, metadataOnly?: boolean): WorkspaceResource | undefined;
    },
  ) {}

  resolveHolding(actor: AuthenticatedAccount, libraryId: string | null, fileId: string | null, sourceId: string | null, metadataOnly = false): ReturnType<typeof resolveHoldingInfo> & {
    edition?: import("../research-agent/contracts.js").SourceVersion;
  } {
    if (!this.readerSources.scopedHolding) return resolveHoldingInfo(this.metadata, actor, libraryId, fileId, sourceId);
    const resource = libraryId && fileId && this.readerSources.scopedHolding(actor.id, libraryId, fileId, metadataOnly);
    if (!resource) return {status:"unavailable", detail:null, displayTitle:UNAVAILABLE_SOURCE_TITLE, authors:[], year:null,
      currentSourceId:null, legacyVersionId:null};
    const proof = metadataOnly && this.readerSources.agentCollectionSource?.(actor.id,resource.resourceId,resource.sourceId);
    return {status:sourceId && resource.sourceId !== sourceId ? "source_changed" : "current", detail:null,
      ...(proof && proof.libraryId === libraryId && { edition:proof.source }),
      displayTitle:resource.title,authors:resource.contributorLabels ?? resource.authorLabels ?? [],year:resource.date,
      currentSourceId:resource.sourceId,legacyVersionId:null};
  }

  listProjects(actor: AuthenticatedAccount, includeArchived = false): ResearchProjectSummary[] {
    const rows = this.db
      .prepare<[string, number], ProjectRow>(
        `SELECT p.*,
          (SELECT COUNT(*) FROM research_project_sources s WHERE s.project_id = p.id AND s.account_id = p.account_id AND s.archived_at IS NULL) AS source_count,
          (SELECT COUNT(*) FROM research_project_evidence e WHERE e.project_id = p.id AND e.account_id = p.account_id AND e.archived_at IS NULL) AS evidence_count,
          (SELECT COUNT(*) FROM research_manuscripts m WHERE m.project_id = p.id AND m.account_id = p.account_id AND m.archived_at IS NULL) AS manuscript_count
         FROM research_projects p
         WHERE p.account_id = ? AND (? = 1 OR p.archived_at IS NULL)
         ORDER BY p.updated_at DESC, p.id ASC`,
      )
      .all(actor.id, includeArchived ? 1 : 0);
    return rows.map(mapProjectRow);
  }

  getProject(actor: AuthenticatedAccount, projectId: string): ResearchProjectSummary {
    const row = this.db
      .prepare<[string, string], ProjectRow>(
        `SELECT p.*,
          (SELECT COUNT(*) FROM research_project_sources s WHERE s.project_id = p.id AND s.account_id = p.account_id AND s.archived_at IS NULL) AS source_count,
          (SELECT COUNT(*) FROM research_project_evidence e WHERE e.project_id = p.id AND e.account_id = p.account_id AND e.archived_at IS NULL) AS evidence_count,
          (SELECT COUNT(*) FROM research_manuscripts m WHERE m.project_id = p.id AND m.account_id = p.account_id AND m.archived_at IS NULL) AS manuscript_count
         FROM research_projects p
         WHERE p.id = ? AND p.account_id = ?`,
      )
      .get(projectId, actor.id);
    if (!row) throw new ManuscriptError("not_found");
    return mapProjectRow(row);
  }

  // Authorization needs the project row, not a fresh count of every source,
  // evidence card and manuscript for each item in a batch.
  private projectAccess(actor: AuthenticatedAccount, projectId: string) {
    const row = cachedPrepare(this.db)<[string, string], {status:ResearchProjectStatus;archivedAt:string|null}>(
      "SELECT status, archived_at AS archivedAt FROM research_projects WHERE id = ? AND account_id = ?",
    ).get(projectId, actor.id);
    if (!row) throw new ManuscriptError("not_found");
    return row;
  }

  requireActiveProject(actor: AuthenticatedAccount, projectId: string): void {
    const project = this.projectAccess(actor, projectId);
    if (project.archivedAt || project.status === "archived") throw new ManuscriptError("not_found");
  }

  evidenceDestinations(actor: AuthenticatedAccount, expectedAccountId: string): { id: string; title: string }[] {
    if (actor.id !== expectedAccountId) throw new ManuscriptError("not_found");
    return this.db.prepare<[string], { id: string; title: string }>(
      "SELECT id, title FROM research_projects WHERE account_id = ? AND archived_at IS NULL AND status <> 'archived' ORDER BY updated_at DESC, id ASC LIMIT 128",
    ).all(actor.id);
  }

  createProject(
    actor: AuthenticatedAccount,
    input: { title: unknown; description?: unknown; researchQuestion?: unknown },
    id: string = randomUUID(),
  ): ResearchProjectSummary {
    const title = normalizeShortText(input.title, 240, true);
    const description = normalizeLongText(input.description ?? "", 4000);
    const researchQuestion = normalizeLongText(input.researchQuestion ?? "", 4000);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO research_projects (id, account_id, title, description, research_question, status, revision, created_at, updated_at, archived_at)
         VALUES (?, ?, ?, ?, ?, 'active', 1, ?, ?, NULL)`,
      )
      .run(id, actor.id, title, description, researchQuestion, now, now);
    return this.getProject(actor, id);
  }

  updateProject(
    actor: AuthenticatedAccount,
    projectId: string,
    input: {
      title?: unknown;
      description?: unknown;
      researchQuestion?: unknown;
      status?: unknown;
      archived?: boolean;
      revision: number;
    },
  ): ResearchProjectSummary {
    const existing = this.getProject(actor, projectId);
    if (existing.revision !== input.revision) throw new ManuscriptError("conflict");
    const title = input.title !== undefined ? normalizeShortText(input.title, 240, true) : existing.title;
    const description =
      input.description !== undefined ? normalizeLongText(input.description, 4000) : existing.description;
    const researchQuestion =
      input.researchQuestion !== undefined
        ? normalizeLongText(input.researchQuestion, 4000)
        : existing.researchQuestion;
    const status = input.status !== undefined ? normalizeProjectStatus(input.status) : existing.status;
    const now = new Date().toISOString();
    const archivedAt =
      input.archived === true ? existing.archivedAt ?? now : input.archived === false ? null : existing.archivedAt;

    const res = this.db
      .prepare(
        `UPDATE research_projects
         SET title = ?, description = ?, research_question = ?, status = ?, archived_at = ?, revision = revision + 1, updated_at = ?
         WHERE id = ? AND account_id = ? AND revision = ?`,
      )
      .run(title, description, researchQuestion, status, archivedAt, now, projectId, actor.id, input.revision);
    if (res.changes !== 1) throw new ManuscriptError("conflict");
    return this.getProject(actor, projectId);
  }

  listProjectSourceRows(actor: AuthenticatedAccount, projectId: string): ProjectSourceLookupRow[] {
    this.projectAccess(actor, projectId);
    const rows = this.db
      .prepare<[string, string], SourceRow>(
        `SELECT * FROM research_project_sources
         WHERE project_id = ? AND account_id = ? AND archived_at IS NULL
         ORDER BY created_at ASC, id ASC`,
      )
      .all(projectId, actor.id);
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      libraryId: row.library_id,
      fileId: row.file_id,
      sourceId: row.source_id,
      legacySourceId: row.legacy_source_id,
      bibliography: row.bibliography_json ? (JSON.parse(row.bibliography_json) as FilelessBibliographyInput) : null,
    }));
  }

  private mapSourceRow(actor: AuthenticatedAccount, row: SourceRow): ProjectSourceView {
    if (row.kind === "fileless_bibliography") {
      const bib = row.bibliography_json ? (JSON.parse(row.bibliography_json) as FilelessBibliographyInput) : null;
      return {
        id: row.id,
        projectId: row.project_id,
        kind: row.kind,
        libraryId: null,
        fileId: null,
        sourceId: null,
        sourceStatus: "fileless",
        displayTitle: bib?.title ?? "(Untitled reference)",
        authors: bib?.authors ?? [],
        year: bib?.year ?? null,
        bibliography: bib,
        note: row.note,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    }
    const resolved = this.resolveHolding(actor, row.library_id, row.file_id, row.source_id,true);
    return {
      id: row.id,
      projectId: row.project_id,
      kind: row.kind,
      libraryId: row.library_id,
      fileId: row.file_id,
      sourceId: resolved.status === "current" ? resolved.currentSourceId : row.source_id,
      sourceStatus: resolved.status,
      displayTitle: resolved.displayTitle,
      authors: resolved.authors,
      year: resolved.year,
      bibliography: null,
      note: resolved.status === "current" ? row.note : "",
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  existingFilelessWorkKeys(actor: AuthenticatedAccount, projectId: string, candidates: ReadonlySet<string>): Set<string> {
    return this.db.transaction(() => {
      this.requireActiveProject(actor, projectId);
      if (!candidates.size) return new Set<string>();
      const sql = cachedPrepare(this.db);
      // A connection-local index of digests for the last project only. Keep its
      // cursor in the same transaction as the data, including savepoint rollbacks.
      this.db.exec(`
        CREATE TEMP TABLE IF NOT EXISTS import_cursor(account TEXT, project TEXT, version INTEGER);
        CREATE TEMP TABLE IF NOT EXISTS import_keys(id TEXT PRIMARY KEY, digest TEXT NOT NULL) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS temp.import_digest ON import_keys(digest);
      `);
      const prior = sql<[], {account:string;project:string;version:number}>("SELECT * FROM temp.import_cursor").get();
      const same = prior?.account === actor.id && prior.project === projectId;
      const top = sql<[string],{version:number}>(
        "SELECT COALESCE(MAX(version),0) version FROM workstation_sync_versions WHERE account_id=?",
      ).get(actor.id)!.version;
      const digest = (key: string) => createHash("sha256").update(key).digest("hex");
      if (!same || top !== prior.version) {
        const update = sql("INSERT OR REPLACE INTO temp.import_keys(id,digest) VALUES(?,?)");
        const remove = sql("DELETE FROM temp.import_keys WHERE id=?");
        const rebuild = !same || top < prior.version;
        if (rebuild) sql("DELETE FROM temp.import_keys").run();
        // Sync heads include pre-existing records and tombstones. Read a bounded
        // page before updating the index: SQLite cannot write during iteration.
        const changes = sql<[string,number,string],{id:string;version:number;body:string|null}>(`
          SELECT v.entity_id AS id, v.version, s.bibliography_json AS body
          FROM workstation_sync_versions v LEFT JOIN research_project_sources s
            ON s.account_id=v.account_id AND s.project_id=v.project_id AND s.id=v.entity_id
            AND s.kind='fileless_bibliography' AND s.archived_at IS NULL
          WHERE v.account_id=? AND v.version>? AND v.project_id=? AND v.kind='project_source'
          ORDER BY v.version LIMIT 256
        `);
        let after = rebuild ? 0 : prior.version;
        while (after < top) {
          const rows = changes.all(actor.id,after,projectId);
          if (!rows.length) break;
          for (const row of rows) {
            if (row.body === null) remove.run(row.id);
            else update.run(row.id,digest(importedWorkKey(JSON.parse(row.body))));
            after = row.version;
          }
        }
        sql("DELETE FROM temp.import_cursor").run();
        sql("INSERT INTO temp.import_cursor VALUES(?,?,?)").run(actor.id,projectId,top);
      }
      const found = sql<[string],{n:number}>("SELECT 1 n FROM temp.import_keys WHERE digest=? LIMIT 1");
      const matches = new Set<string>();
      for (const key of candidates) if (found.get(digest(key))) matches.add(key);
      return matches;
    })();
  }

  listSources(actor: AuthenticatedAccount, projectId: string): ProjectSourceView[] {
    this.projectAccess(actor, projectId);
    const rows = this.db
      .prepare<[string, string], SourceRow>(
        `SELECT * FROM research_project_sources
         WHERE project_id = ? AND account_id = ? AND archived_at IS NULL
         ORDER BY created_at DESC, id ASC`,
      )
      .all(projectId, actor.id);
    return rows.map((r) => this.mapSourceRow(actor, r));
  }

  addLibrarySource(
    actor: AuthenticatedAccount,
    projectId: string,
    input: { libraryId: string; fileId: string; note?: unknown; expectedSourceId?: string; reuse?: boolean },
    id: string = randomUUID(),
  ): ProjectSourceView {
    return this.db.transaction(() => {
      this.projectAccess(actor, projectId);
      const libraryId = normalizeShortText(input.libraryId, 128, true);
      const fileId = normalizeShortText(input.fileId, 128, true);
      const note = normalizeLongText(input.note ?? "", 8000);
      // Verify live read authority via CanonicalMetadataService (enforces library membership & holding existence)
      const resolved = this.resolveHolding(actor, libraryId, fileId, input.expectedSourceId ?? null,true);
      if (!resolved.currentSourceId) {
        throw new ManuscriptError("not_found", "library holding not accessible");
      }
      if (resolved.status !== "current") throw new ManuscriptError("conflict");
      if (input.reuse) {
        const saved = this.db.prepare<[string, string, string, string, string, string | null], SourceRow>(
          `SELECT * FROM research_project_sources WHERE project_id = ? AND account_id = ? AND library_id = ?
           AND file_id = ? AND source_id IN (?, ?) AND archived_at IS NULL ORDER BY created_at, id LIMIT 1`,
        ).get(projectId, actor.id, libraryId, fileId, resolved.currentSourceId, resolved.legacyVersionId);
        if (saved) return this.mapSourceRow(actor, saved);
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO research_project_sources
            (id, project_id, account_id, kind, library_id, file_id, source_id, bibliography_json, note, created_at, updated_at, archived_at)
           VALUES (?, ?, ?, 'library_holding', ?, ?, ?, NULL, ?, ?, ?, NULL)`,
        )
        .run(id, projectId, actor.id, libraryId, fileId, resolved.currentSourceId, note, now, now);
      const row = this.db
        .prepare<[string, string], SourceRow>(`SELECT * FROM research_project_sources WHERE id = ? AND account_id = ?`)
        .get(id, actor.id)!;
      return this.mapSourceRow(actor, row);
    }).immediate();
  }

  saveCollectionImage(actor: AuthenticatedAccount, projectId: string, bibliography: FilelessBibliographyInput,
    note: string, image: CollectionImage, expectedProjectSourceId?: string, allowArchivedSource = false) {
    if (!matchesCollectionImage(image, bibliography.url ?? null)) throw new Error("invalid_input");
    return this.db.transaction(() => {
      this.requireActiveProject(actor, projectId);
      // A work can have several digitized copies. Match the institution's record, even if the title changed.
      const existing = this.db.prepare<[string, string, string, string | null, string | null, number], { id: string }>(
        `SELECT id FROM research_project_sources WHERE project_id = ? AND account_id = ?
          AND kind = 'fileless_bibliography' AND json_extract(bibliography_json, '$.url') = ?
          AND (? IS NULL OR id = ?) AND (archived_at IS NULL OR ? = 1) ORDER BY created_at, id LIMIT 1`,
      ).get(projectId, actor.id, bibliography.url!, expectedProjectSourceId ?? null, expectedProjectSourceId ?? null,
        allowArchivedSource && expectedProjectSourceId ? 1 : 0);
      if (expectedProjectSourceId !== undefined && !existing) throw new ManuscriptError("not_found");
      const source = existing ?? this.addFilelessSource(actor, projectId, { bibliography, note });
      const locator = collectionImageLocator(image);
      const evidenceId = collectionImageEvidenceId(actor.id, projectId, source.id, image);
      const prior = this.db.prepare<[string, string, string], EvidenceRow>(
        `SELECT * FROM research_project_evidence WHERE id = ? AND project_id = ? AND account_id = ?`,
      ).get(evidenceId, projectId, actor.id);
      if (prior) {
        if (prior.archived_at || prior.project_source_id !== source.id || prior.locator !== locator ||
          !prior.collection_image_json || prior.evidence_kind !== "data_point") throw new Error("concurrent_change");
        const saved: CollectionImage = JSON.parse(prior.collection_image_json);
        if (saved.imageUrl !== image.imageUrl || saved.key !== image.key || saved.nativeId !== image.nativeId ||
          saved.number !== image.number || saved.count !== image.count) throw new Error("concurrent_change");
      } else {
        this.writeEvidence(actor, projectId, { projectSourceId: source.id, evidenceKind: "data_point", locator },
          undefined, evidenceId, image);
      }
      return { evidenceId, revision: prior?.revision ?? 1, sourceId: source.id, added: !existing };
    }).immediate();
  }

  addFilelessSource(
    actor: AuthenticatedAccount,
    projectId: string,
    input: { bibliography: unknown; note?: unknown },
    id: string = randomUUID(),
  ): ProjectSourceView {
    this.projectAccess(actor, projectId);
    const bib = normalizeFilelessBibliography(input.bibliography);
    const note = normalizeLongText(input.note ?? "", 8000);
    const now = new Date().toISOString();
    const row = cachedPrepare(this.db)<[string,string,string,string,string,string,string], SourceRow>(
      `INSERT INTO research_project_sources
        (id, project_id, account_id, kind, library_id, file_id, source_id, bibliography_json, note, created_at, updated_at, archived_at)
       VALUES (?, ?, ?, 'fileless_bibliography', NULL, NULL, NULL, ?, ?, ?, ?, NULL) RETURNING *`,
    ).get(id, projectId, actor.id, JSON.stringify(bib), note, now, now)!;
    return this.mapSourceRow(actor, row);
  }

  archiveSource(actor: AuthenticatedAccount, projectId: string, sourceId: string): { archived: true } {
    this.projectAccess(actor, projectId);
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE research_project_sources SET archived_at = ?, updated_at = ?, revision = revision + 1
         WHERE id = ? AND project_id = ? AND account_id = ? AND archived_at IS NULL`,
      )
      .run(now, now, sourceId, projectId, actor.id);
    if (res.changes !== 1) throw new ManuscriptError("not_found");
    return { archived: true };
  }

  projectEvidenceText(actor: AuthenticatedAccount, row: Pick<EvidenceRow,
    "library_id" | "file_id" | "source_id" | "comparison_id" | "original_text" | "translation_text" | "analysis_note"
  >) {
    const bound = !!(row.library_id || row.file_id || row.source_id);
    let sourceStatus: SourceFreshnessStatus = bound ? "unavailable" : "fileless";
    let sourceTitle: string | undefined;
    if (row.library_id && row.file_id && row.source_id) {
      const resolved = this.resolveHolding(actor, row.library_id, row.file_id, row.source_id);
      sourceStatus = resolved.status;
      if (sourceStatus === "current") {
        sourceTitle = row.comparison_id && resolved.detail ? resolved.detail.holding.file.displayName : resolved.displayTitle;
      }
    } else if (!row.library_id && row.file_id && row.source_id) {
      const source = this.readerSources.resolveResources(actor.id, [row.file_id])[0];
      sourceStatus = source && source.libraryId === null && source.mediaType === "application/pdf"
        ? (source.sourceId === row.source_id ? "current" : "source_changed") : "unavailable";
      if (sourceStatus === "current") sourceTitle = source?.title;
    }
    const canQuote = !bound || sourceStatus === "current";
    const canReadNotes = !this.readerSources.scopedHolding || canQuote;
    return {
      sourceStatus,
      ...(sourceTitle ? { sourceTitle } : {}),
      originalText: canQuote ? row.original_text : "",
      translationText: canReadNotes ? row.translation_text : "",
      analysisNote: canReadNotes ? row.analysis_note : "",
    };
  }

  private mapEvidenceRow(actor: AuthenticatedAccount, row: EvidenceRow): EvidenceCardView {
    const text = this.projectEvidenceText(actor, row);
    const mappedLocator = text.sourceStatus === "current" && !row.locator && row.numbering_style && row.physical_page &&
      row.physical_start && row.printed_start_number !== undefined && row.citation_prefix !== undefined
      ? formatMappedPage(row.numbering_style, row.printed_start_number, row.physical_page - row.physical_start, row.citation_prefix).citation
      : undefined;
    return {
      id: row.id,
      ...(mappedLocator && { mappedLocator }),
      ...(row.collection_image_json ? { collectionImage: JSON.parse(row.collection_image_json) as CollectionImage } : {}),
      ...(row.comparison_id ? { comparisonId: row.comparison_id } : {}),
      ...(row.comparison_text_basis ? { comparisonTextBasis: row.comparison_text_basis } : {}),
      ...text,
      projectId: row.project_id,
      projectSourceId: row.project_source_id,
      libraryId: row.library_id,
      fileId: row.file_id,
      sourceId: row.source_id,
      physicalPage: row.physical_page,
      locator: row.locator,
      evidenceKind: row.evidence_kind,
      revision: row.revision,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      archivedAt: row.archived_at,
    };
  }

  selectedQuotation(actor:AuthenticatedAccount,project:string,card:string) {
    const quote=selectedPrivateQuotation(this.db,actor.id,project,card);
    if(!quote || this.resolveHolding(actor,quote.libraryId,quote.fileId,quote.sourceId).status!=="current")throw new ManuscriptError("not_found");
    return quote;
  }

  listEvidence(actor: AuthenticatedAccount, projectId: string): EvidenceCardView[] {
    this.projectAccess(actor, projectId);
    const rows = this.db
      .prepare<[string, string], EvidenceRow>(
        `SELECT e.*, m.numbering_style, m.printed_start_number, m.physical_start, m.citation_prefix
         FROM research_project_evidence e
         LEFT JOIN document_page_mappings m ON e.locator IS NULL AND m.account_id = e.account_id
           AND m.library_id = e.library_id AND m.file_id = e.file_id AND m.source_id = e.source_id
           AND m.archived_at IS NULL AND e.physical_page BETWEEN m.physical_start AND m.physical_end
         WHERE e.project_id = ? AND e.account_id = ? AND e.archived_at IS NULL
         ORDER BY e.updated_at DESC, e.id ASC`,
      )
      .all(projectId, actor.id);
    return rows.map((r) => this.mapEvidenceRow(actor, r));
  }

  createEvidence(actor: AuthenticatedAccount, projectId: string, input: CreateEvidenceInput, stableId?: string,
    verifiedPage?: import("../research-agent/contracts.js").SourceReadReceipt): EvidenceCardView {
    if (input.readerCapture && input.readerCapture.expectedAccountId !== actor.id) {
      throw new ManuscriptError("not_found");
    }
    return this.db.transaction(() => this.writeEvidence(actor, projectId, input, undefined, stableId, undefined, verifiedPage))();
  }

  createEvidenceComparison(
    actor: AuthenticatedAccount, projectId: string,
    inputs: readonly { evidence: Omit<CreateEvidenceInput, "readerCapture">; textBasis: ComparisonTextBasis }[],
    verifiedPages?: readonly import("../research-agent/contracts.js").SourceReadReceipt[],
  ): EvidenceCardView[] {
    if (inputs.length < 2 || inputs.length > 16) throw new ManuscriptError("invalid_input");
    return this.db.transaction(() => {
      const project = this.projectAccess(actor, projectId);
      if (project.archivedAt || project.status === "archived") throw new ManuscriptError("conflict");
      const comparisonId = randomUUID();
      return inputs.map(({ evidence, textBasis }, index) => this.writeEvidence(actor, projectId, evidence,
        { id: comparisonId, textBasis }, undefined, undefined, verifiedPages?.[index]));
    })();
  }

  private writeEvidence(
    actor: AuthenticatedAccount, projectId: string, input: CreateEvidenceInput,
    comparison?: { id: string; textBasis: ComparisonTextBasis }, stableId?: string, image?: CollectionImage,
    verifiedPage?: import("../research-agent/contracts.js").SourceReadReceipt,
  ): EvidenceCardView {
    const project = this.projectAccess(actor, projectId);
    const evidenceKind = input.evidenceKind !== undefined ? normalizeEvidenceKind(input.evidenceKind) : "primary_quote";
    const originalText = normalizeLongText(input.originalText ?? "", 40_000);
    const translationText = normalizeLongText(input.translationText ?? "", 40_000);
    const analysisNote = normalizeLongText(input.analysisNote ?? "", 40_000);
    if (!image && !originalText.trim() && !translationText.trim() && !analysisNote.trim()) {
      throw new ManuscriptError("invalid_input", "evidence card must have text");
    }

    let projectSourceId: string | null = null;
    let libraryId: string | null = input.libraryId ? normalizeShortText(input.libraryId, 128, false) || null : null;
    let fileId: string | null = input.fileId ? normalizeShortText(input.fileId, 128, false) || null : null;
    let sourceId: string | null = input.sourceId ? normalizeShortText(input.sourceId, 128, false) || null : null;
    const requestedPage = input.physicalPage;
    const physicalPage = typeof requestedPage === "number" && Number.isInteger(requestedPage) && requestedPage >= 1 && requestedPage <= 1_000_000
      ? requestedPage : null;
    const locator = typeof input.locator === "string" && input.locator.trim() ? normalizeShortText(input.locator, 200, false) : null;
    const requestId = input.readerCapture?.requestId;
    const id = requestId ? "ev_" + createHash("sha256").update(JSON.stringify([actor.id, requestId])).digest("hex") : stableId ?? randomUUID();

    // Only a page revalidated by Core in this transaction can accompany a metadata-only holding.
    // HTTP input never supplies this argument. It does not grant access to other cards or pages.
    const verifyPage = () => {
      if (!verifiedPage) return false;
      if (!originalText.trim() || verifiedPage.accountId !== actor.id || verifiedPage.location.kind !== "page_text" ||
          verifiedPage.location.physicalPage !== physicalPage || verifiedPage.source.resourceId !== fileId ||
          verifiedPage.source.sourceId !== sourceId) throw new ManuscriptError("conflict");
      return true;
    };
    if (input.readerCapture) {
      if (project.archivedAt || project.status === "archived") throw new ManuscriptError("conflict");
      if (!fileId || !sourceId || !physicalPage || input.projectSourceId) throw new ManuscriptError("invalid_input");
      const source = this.readerSources.resolveResources(actor.id, [fileId])[0];
      if (!source || source.libraryId !== libraryId || source.mediaType !== "application/pdf") throw new ManuscriptError("not_found");
      if (source.sourceId !== sourceId) throw new ManuscriptError("conflict");
      if (requestId) {
        const first = this.db.prepare<[string, string], EvidenceRow>(
          "SELECT * FROM research_project_evidence WHERE id = ? AND account_id = ?",
        ).get(id, actor.id);
        if (first) {
          if (first.archived_at || first.project_id !== projectId || first.library_id !== libraryId || first.file_id !== fileId || first.source_id !== sourceId ||
            first.physical_page !== physicalPage || first.locator !== locator || first.evidence_kind !== evidenceKind ||
            first.original_text !== originalText || first.translation_text !== translationText || first.analysis_note !== analysisNote) {
            throw new ManuscriptError("conflict");
          }
          return this.mapEvidenceRow(actor, first);
        }
      }
      if (libraryId) {
        projectSourceId = this.addLibrarySource(actor, projectId, { libraryId, fileId, expectedSourceId: sourceId, reuse: true }).id;
      }
    } else if (image && input.projectSourceId) {
      // saveCollectionImage already verified the exact record in this transaction, including archived sync parents.
      projectSourceId = input.projectSourceId;
    } else if (input.projectSourceId) {
      const srcRow = this.db
        .prepare<[string, string, string], SourceRow>(
          `SELECT * FROM research_project_sources WHERE id = ? AND project_id = ? AND account_id = ? AND archived_at IS NULL`,
        )
        .get(input.projectSourceId, projectId, actor.id);
      if (!srcRow) throw new ManuscriptError("not_found", "project source not found");
      projectSourceId = srcRow.id;
      if (srcRow.kind === "library_holding") {
        libraryId = srcRow.library_id;
        fileId = srcRow.file_id;
        const resolved = this.resolveHolding(actor, libraryId, fileId, srcRow.source_id, verifyPage());
        if (!resolved.currentSourceId) throw new ManuscriptError("not_found");
        if (resolved.status !== "current" || (sourceId && sourceId !== resolved.currentSourceId && sourceId !== resolved.legacyVersionId)) throw new ManuscriptError("conflict");
        sourceId = resolved.currentSourceId;
      }
    } else if (libraryId && fileId) {
      const resolved = this.resolveHolding(actor, libraryId, fileId, sourceId, verifyPage());
      if (!resolved.currentSourceId) throw new ManuscriptError("not_found", "library holding not accessible");
      if (resolved.status !== "current") throw new ManuscriptError("conflict");
      sourceId = resolved.currentSourceId;
    }

    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO research_project_evidence
          (id, project_id, account_id, project_source_id, library_id, file_id, source_id, physical_page, locator, evidence_kind, original_text, translation_text, analysis_note, revision, created_at, updated_at, archived_at, comparison_id, comparison_text_basis, collection_image_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        projectId,
        actor.id,
        projectSourceId,
        libraryId,
        fileId,
        sourceId,
        physicalPage,
        locator,
        evidenceKind,
        originalText,
        translationText,
        analysisNote,
        now,
        now,
        comparison?.id ?? null,
        comparison?.textBasis ?? null,
        image ? JSON.stringify(image) : null,
      );
    const row = this.db
      .prepare<[string, string], EvidenceRow>(`SELECT * FROM research_project_evidence WHERE id = ? AND account_id = ?`)
      .get(id, actor.id)!;
    return this.mapEvidenceRow(actor, row);
  }

  updateEvidence(
    actor: AuthenticatedAccount,
    evidenceId: string,
    input: {
      evidenceKind?: unknown;
      physicalPage?: number | null;
      locator?: string | null;
      originalText?: unknown;
      translationText?: unknown;
      analysisNote?: unknown;
      archived?: boolean;
      revision: number;
    },
  ): EvidenceCardView {
    const existing = this.db
      .prepare<[string, string], EvidenceRow>(`SELECT * FROM research_project_evidence WHERE id = ? AND account_id = ?`)
      .get(evidenceId, actor.id);
    if (!existing) throw new ManuscriptError("not_found");
    if (existing.revision !== input.revision) throw new ManuscriptError("conflict");
    if (existing.comparison_id && (
      (input.physicalPage !== undefined && input.physicalPage !== existing.physical_page)
      || (input.originalText !== undefined && input.originalText !== existing.original_text)
    )) throw new ManuscriptError("invalid_input", "comparison page and quotation are immutable");

    const evidenceKind =
      input.evidenceKind !== undefined ? normalizeEvidenceKind(input.evidenceKind) : existing.evidence_kind;
    const originalText =
      input.originalText !== undefined ? normalizeLongText(input.originalText, 40_000) : existing.original_text;
    const translationText =
      input.translationText !== undefined ? normalizeLongText(input.translationText, 40_000) : existing.translation_text;
    const analysisNote =
      input.analysisNote !== undefined ? normalizeLongText(input.analysisNote, 40_000) : existing.analysis_note;
    const physicalPage =
      input.physicalPage === undefined
        ? existing.physical_page
        : input.physicalPage === null
          ? null
          : Number.isInteger(input.physicalPage) && input.physicalPage >= 1
            ? input.physicalPage
            : existing.physical_page;
    const locator =
      input.locator === undefined
        ? existing.locator
        : input.locator === null || input.locator.trim() === ""
          ? null
          : normalizeShortText(input.locator, 200, false);
    if (existing.collection_image_json && (locator !== existing.locator || physicalPage !== null || evidenceKind !== existing.evidence_kind)) {
      throw new ManuscriptError("invalid_input", "collection image location and link are immutable");
    }
    const now = new Date().toISOString();
    const archivedAt =
      input.archived === true ? existing.archived_at ?? now : input.archived === false ? null : existing.archived_at;

    const res = this.db
      .prepare(
        `UPDATE research_project_evidence
         SET evidence_kind = ?, physical_page = ?, locator = ?, original_text = ?, translation_text = ?, analysis_note = ?, archived_at = ?, revision = revision + 1, updated_at = ?
         WHERE id = ? AND account_id = ? AND revision = ?`,
      )
      .run(
        evidenceKind,
        physicalPage,
        locator,
        originalText,
        translationText,
        analysisNote,
        archivedAt,
        now,
        evidenceId,
        actor.id,
        input.revision,
      );
    if (res.changes !== 1) throw new ManuscriptError("conflict");
    const updated = this.db
      .prepare<[string, string], EvidenceRow>(`SELECT * FROM research_project_evidence WHERE id = ? AND account_id = ?`)
      .get(evidenceId, actor.id)!;
    return this.mapEvidenceRow(actor, updated);
  }
}
