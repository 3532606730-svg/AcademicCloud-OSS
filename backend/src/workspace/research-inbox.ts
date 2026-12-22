import { insertResearchInboxEntry } from "./inbox-upload-staging.js";
import type { AuthenticatedAccount } from "../auth/auth-service.js";
import { sourceMatchesFile, type DocumentSource } from "../drive/document-source.js";
import type { LibraryHolding } from "../library/library.js";
import { LibraryError, type LibraryService } from "../library/library-service.js";
import type { ResearchProjectsService } from "../manuscripts/projects-service.js";
import type { Persistence } from "../persistence/contracts.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { SUPPORTED_CHECKSUM_ALGORITHMS, type ChecksumAlgorithm, type DuplicateLookupService } from "../research/duplicate-lookup-service.js";
import { WorkspaceError } from "./model.js";

export type InboxState = "pending" | "project" | "archived" | "discarded";
export interface InboxUpdate { revision: number; state: InboxState; projectId?: string }
interface HoldingPin { libraryId: string; fileId: string; sourceId: string }
type UploadResolution = "new_record" | "existing_record";
export type ResolveInboxUpload = { revision: number; choice: "new_record" } |
  { revision: number; choice: "existing_record"; target: HoldingPin };
interface InboxUploadRow {
  resolution: UploadResolution | null;
  existingLibraryId: string | null;
  existingFileId: string | null;
  existingSourceId: string | null;
}
interface InboxRow {
  id: string;
  libraryId: string;
  fileId: string;
  sourceId: string;
  state: InboxState;
  projectId: string | null;
  revision: number;
  createdAt: string;
}
const fields = "id, library_id AS libraryId, file_id AS fileId, source_id AS sourceId, state, project_id AS projectId, revision, created_at AS createdAt";
const notFound = (): never => { throw new WorkspaceError("not_found"); };
const conflict = (): never => { throw new WorkspaceError("concurrent_change"); };

function reference(libraryId: string, holding: LibraryHolding, sourceId: string) {
  return { libraryId, fileId: holding.file.id, sourceId, title: holding.canonicalTitle ?? holding.file.displayName,
    originalFilename: holding.file.displayName, kind: "library" as const };
}

function sameFingerprint(source: DocumentSource, candidate: DocumentSource): boolean {
  return SUPPORTED_CHECKSUM_ALGORITHMS.includes(source.checksumAlgorithm as ChecksumAlgorithm)
    && candidate.checksumAlgorithm === source.checksumAlgorithm
    && candidate.checksum === source.checksum && candidate.sizeBytes === source.sizeBytes;
}

export class ResearchInbox {
  constructor(private readonly persistence: Persistence, private readonly db: SqliteDatabase,
    private readonly library: LibraryService, private readonly duplicates: DuplicateLookupService,
    private readonly projects: ResearchProjectsService) {}

  private run<T>(actor: AuthenticatedAccount, operation: () => T): T {
    return this.persistence.runInTransaction(({ accounts }) => {
      const current = accounts.findById(actor.id);
      if (!current || current.state !== "active" || current.role !== actor.role) notFound();
      return operation();
    });
  }

  private readSource(actor: AuthenticatedAccount, libraryId: string, fileId: string) {
    try {
      return this.library.withMember(actor.id, libraryId, library => {
        const { libraries, files } = this.persistence.repositories;
        const holding = libraries.findHoldingByFile(libraryId, fileId);
        const file = holding && files.findByDomainId(library.ownerDomainId, fileId);
        const source = file && files.findCurrentDocumentSource(fileId);
        return holding && file && file.state === "active" && source && sourceMatchesFile(source, file)
          ? { holding, source } : null;
      });
    } catch (error) {
      if (error instanceof LibraryError && error.code === "not_found") return null;
      throw error;
    }
  }

  private pinnedSource(actor: AuthenticatedAccount, row: InboxRow) {
    const current = this.readSource(actor, row.libraryId, row.fileId);
    return current?.source.sourceId === row.sourceId ? current : null;
  }

  private upload(accountId: string, fileId: string): InboxUploadRow | undefined {
    return this.db.prepare<[string, string], InboxUploadRow>(
      `SELECT resolution, existing_library_id AS existingLibraryId, existing_file_id AS existingFileId,
       existing_source_id AS existingSourceId FROM personal_research_inbox_uploads WHERE account_id=? AND file_id=?`)
      .get(accountId, fileId);
  }

  private privateSource(actor: AuthenticatedAccount, row: InboxRow) {
    const { files } = this.persistence.repositories;
    const file = files.findById(actor.id, row.fileId);
    const source = file && files.findCurrentDocumentSource(file.id);
    return file?.state === "active" && source?.sourceId === row.sourceId && sourceMatchesFile(source, file)
      ? { file, source } : null;
  }

  private view(actor: AuthenticatedAccount, row: InboxRow) {
    const current = this.pinnedSource(actor, row);
    const upload = this.upload(actor.id, row.fileId);
    const own = upload && !current ? this.privateSource(actor, row) : null;
    const chosen = upload?.existingLibraryId && upload.existingFileId
      ? this.readSource(actor, upload.existingLibraryId, upload.existingFileId) : null;
    const existing = chosen && upload?.existingLibraryId && chosen.source.sourceId === upload.existingSourceId
      ? reference(upload.existingLibraryId, chosen.holding, chosen.source.sourceId) : null;
    const { research, contributions } = this.persistence.repositories;
    const artifact = upload?.resolution === "new_record" && own
      ? research?.findArtifactByStoredFile(actor.id, row.fileId) : null;
    const review = artifact ? contributions.findLatestByArtifact(row.libraryId, artifact.id)?.state ?? null : null;
    const titleHint = own && !upload?.resolution ? own.file.displayName.replace(/\.pdf$/iu, "").trim() : null;
    return { id: row.id, state: row.state, revision: row.revision, createdAt: row.createdAt, projectId: row.projectId,
      source: current ? reference(row.libraryId, current.holding, row.sourceId) : own
        ? { libraryId: null, fileId: row.fileId, sourceId: row.sourceId, title: own.file.displayName,
          originalFilename: own.file.displayName, kind: "upload" as const } : null,
      upload: upload ? { resolution: upload.resolution, review: upload.resolution === "new_record" && current ? "approved" as const : review,
        existing, titleHint: titleHint ? { value: titleHint, basis: "filename" as const } : null } : null };
  }

  private row(accountId: string, id: string): InboxRow {
    return this.db.prepare<[string, string], InboxRow>(`SELECT ${fields} FROM personal_research_inbox WHERE account_id=? AND id=?`)
      .get(accountId, id) ?? notFound();
  }

  list(actor: AuthenticatedAccount, beforeId: string | undefined, limit: number) {
    return this.run(actor, () => {
      const before = beforeId ? this.row(actor.id, beforeId) : null;
      const rows = this.db.prepare<[string, string | null, string | null, string | null, number], InboxRow>(
        `SELECT ${fields} FROM personal_research_inbox WHERE account_id=?
         AND (? IS NULL OR (created_at, id) < (?, ?))
         ORDER BY created_at DESC, id DESC LIMIT ?`).all(actor.id, before?.id ?? null, before?.createdAt ?? null, before?.id ?? null, limit + 1);
      return { items: rows.slice(0, limit).map(row => this.view(actor, row)), nextBeforeId: rows.length > limit ? rows[limit - 1]!.id : null };
    });
  }

  capture(actor: AuthenticatedAccount, libraryId: string, fileId: string) {
    return this.run(actor, () => {
      const { source, holding } = this.readSource(actor, libraryId, fileId) ?? notFound();
      if (holding.file.mediaType !== "application/pdf") throw new WorkspaceError("invalid_input");
      insertResearchInboxEntry(this.db, actor.id, libraryId, fileId, source.sourceId, new Date());
      const row = this.db.prepare<[string, string, string, string], InboxRow>(
        `SELECT ${fields} FROM personal_research_inbox WHERE account_id=? AND library_id=? AND file_id=? AND source_id=?`)
        .get(actor.id, libraryId, fileId, source.sourceId) ?? notFound();
      return this.view(actor, row);
    });
  }

  findDuplicates(actor: AuthenticatedAccount, id: string) {
    return this.run(actor, () => {
      const row = this.row(actor.id, id);
      const original = this.pinnedSource(actor, row) ?? (this.upload(actor.id, row.fileId) && this.privateSource(actor, row));
      const { source } = original || notFound();
      const algorithm = source.checksumAlgorithm as ChecksumAlgorithm;
      if (!SUPPORTED_CHECKSUM_ALGORITHMS.includes(algorithm)) return { matches: [], limited: false };
      const limit = 25;
      const { matches } = this.duplicates.lookupDuplicates(actor, { scope: "library", algorithm, checksum: source.checksum, limit });
      const seen = new Set<string>([row.fileId]);
      const visible = [];
      for (const match of matches) {
        if (!match.libraryId || seen.has(match.fileId)) continue;
        const current = this.readSource(actor, match.libraryId, match.fileId);
        if (!current || current.holding.file.mediaType !== "application/pdf" || !sameFingerprint(source, current.source)) continue;
        seen.add(match.fileId);
        visible.push(reference(match.libraryId, current.holding, current.source.sourceId));
      }
      return { matches: visible, limited: matches.length === limit };
    });
  }

  resolveUpload(actor: AuthenticatedAccount, id: string, input: ResolveInboxUpload) {
    return this.run(actor, () => {
      const row = this.row(actor.id, id);
      const upload = this.upload(actor.id, row.fileId) ?? notFound();
      const target = input.choice === "existing_record" ? input.target : null;
      if (upload.resolution) {
        const sameTarget = !target || (target.libraryId === upload.existingLibraryId &&
          target.fileId === upload.existingFileId && target.sourceId === upload.existingSourceId);
        if (upload.resolution === input.choice && sameTarget && row.revision === input.revision + 1) return this.view(actor, row);
        return conflict();
      }
      if (row.revision !== input.revision || row.state !== "pending") return conflict();
      const { source } = this.privateSource(actor, row) ?? notFound();
      if (target) {
        const match = this.readSource(actor, target.libraryId, target.fileId);
        if (!match || match.source.sourceId !== target.sourceId || match.holding.file.mediaType !== "application/pdf"
          || target.fileId === row.fileId || !sameFingerprint(source, match.source)) return notFound();
      } else {
        this.library.publishStagedUpload(actor, row.libraryId, row.fileId, row.sourceId);
      }
      this.db.prepare(`UPDATE personal_research_inbox_uploads SET resolution=?, existing_library_id=?, existing_file_id=?, existing_source_id=?
        WHERE file_id=? AND account_id=?`).run(input.choice, target?.libraryId ?? null, target?.fileId ?? null, target?.sourceId ?? null, row.fileId, actor.id);
      this.updateState(actor.id, row, "archived", null);
      return this.view(actor, this.row(actor.id, row.id));
    });
  }

  triage(actor: AuthenticatedAccount, id: string, update: InboxUpdate) {
    return this.run(actor, () => {
      const row = this.row(actor.id, id);
      const projectId = update.projectId ?? null;
      if ((update.state === "project") !== Boolean(projectId)) throw new WorkspaceError("invalid_input");
      if (this.upload(actor.id, row.fileId)?.resolution) conflict();
      if (row.state === update.state && row.projectId === projectId &&
        (row.revision === update.revision || row.revision === update.revision + 1)) return this.view(actor, row);
      if (row.revision !== update.revision) conflict();
      if (row.state === "project" || (row.state === "discarded" && update.state !== "pending")
        || (row.state === "archived" && update.state === "project")) conflict();
      if (projectId) {
        this.pinnedSource(actor, row) ?? notFound();
        if (this.projects.getProject(actor, projectId).archivedAt) conflict();
        this.projects.addLibrarySource(actor, projectId, { libraryId: row.libraryId, fileId: row.fileId, expectedSourceId: row.sourceId, reuse: true });
      }
      this.updateState(actor.id, row, update.state, projectId);
      return this.view(actor, this.row(actor.id, id));
    });
  }

  private updateState(accountId: string, row: InboxRow, state: InboxState, projectId: string | null) {
    const result = this.db.prepare(`UPDATE personal_research_inbox SET state=?, project_id=?, revision=revision+1
      WHERE account_id=? AND id=? AND revision=?`).run(state, projectId, accountId, row.id, row.revision);
    if (result.changes !== 1) conflict();
  }
}
