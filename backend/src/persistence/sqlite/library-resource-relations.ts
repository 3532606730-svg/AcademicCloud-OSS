import type { LibraryResourceRelation, LibraryResourceRelationRepository, ProvenanceReview } from "../../library/resource-relations.js";
import type { SqliteDatabase } from "./database.js";

const columns = `id, library_id AS libraryId, parent_file_id AS parentFileId, parent_source_id AS parentSourceId,
  child_file_id AS childFileId, child_source_id AS childSourceId, kind, revision, created_by_account_id AS createdByAccountId,
  created_at AS createdAt, updated_at AS updatedAt, detached_at AS detachedAt`;

/** Uses the same connection as Persistence's immediate authorization transaction. */
export class SqliteLibraryResourceRelationRepository implements LibraryResourceRelationRepository {
  constructor(readonly database: SqliteDatabase) {}
  list(libraryId: string, parentFileId: string, includeDetached: boolean, beforeId: string | undefined, limit: number): LibraryResourceRelation[] {
    return this.database.prepare<[string, string, number, string | null, string | null, number], LibraryResourceRelation>(`SELECT ${columns} FROM library_resource_relations
      WHERE library_id = ? AND parent_file_id = ? AND (? = 1 OR detached_at IS NULL) AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?`)
      .all(libraryId, parentFileId, includeDetached ? 1 : 0, beforeId ?? null, beforeId ?? null, limit);
  }
  find(libraryId: string, parentFileId: string, id: string): LibraryResourceRelation | null {
    return this.database.prepare<[string, string, string], LibraryResourceRelation>(`SELECT ${columns} FROM library_resource_relations WHERE library_id = ? AND parent_file_id = ? AND id = ?`).get(libraryId, parentFileId, id) ?? null;
  }
  graph(libraryId: string, limit: number): Array<Pick<LibraryResourceRelation, "id" | "parentFileId" | "childFileId">> {
    return this.database.prepare<[string, number], Pick<LibraryResourceRelation, "id" | "parentFileId" | "childFileId">>(`SELECT id, parent_file_id AS parentFileId, child_file_id AS childFileId
      FROM library_resource_relations WHERE library_id = ? AND detached_at IS NULL LIMIT ?`).all(libraryId, limit);
  }
  create(relation: LibraryResourceRelation): void {
    this.database.prepare(`INSERT INTO library_resource_relations (id, library_id, parent_file_id, parent_source_id, child_file_id, child_source_id,
      kind, revision, created_by_account_id, created_at, updated_at, detached_at) VALUES (@id, @libraryId, @parentFileId, @parentSourceId, @childFileId, @childSourceId,
      @kind, @revision, @createdByAccountId, @createdAt, @updatedAt, @detachedAt)`).run(relation);
  }
  update(relation: LibraryResourceRelation, expectedRevision: number): boolean {
    return this.database.prepare(`UPDATE library_resource_relations SET kind = @kind, revision = @revision, updated_at = @updatedAt, detached_at = @detachedAt
      WHERE library_id = @libraryId AND parent_file_id = @parentFileId AND id = @id AND revision = @expectedRevision`).run({ ...relation, expectedRevision }).changes === 1;
  }
  currentVersionLinks(libraryId: string, fileId: string, limit: number): LibraryResourceRelation[] {
    return this.database.prepare<{ libraryId: string; fileId: string; limit: number }, LibraryResourceRelation>(
      `SELECT ${columns} FROM library_resource_relations AS relation
       WHERE relation.library_id = @libraryId AND (relation.parent_file_id = @fileId OR relation.child_file_id = @fileId)
         AND relation.detached_at IS NULL AND relation.kind IN ('alternate_scan', 'edition', 'translation', 'version')
         AND EXISTS (
           SELECT 1 FROM document_current_sources current JOIN files f ON f.id = current.file_id
           WHERE current.file_id = relation.parent_file_id AND current.source_id = relation.parent_source_id AND f.state = 'active')
         AND EXISTS (
           SELECT 1 FROM document_current_sources current JOIN files f ON f.id = current.file_id
           WHERE current.file_id = relation.child_file_id AND current.source_id = relation.child_source_id AND f.state = 'active')
       ORDER BY relation.id LIMIT @limit`).all({ libraryId, fileId, limit });
  }
  findReview(libraryId: string, fileId: string, sourceId: string): ProvenanceReview | null {
    return this.database.prepare<[string, string, string], ProvenanceReview>(
      `SELECT source_id AS sourceId, confidence, edition_label AS editionLabel, source_note AS sourceNote,
        reviewed_at AS reviewedAt, reviewed_by_account_id AS reviewedByAccountId, revision FROM library_provenance_reviews
        WHERE library_id = ? AND file_id = ? AND source_id = ?`).get(libraryId, fileId, sourceId) ?? null;
  }
  saveReview(libraryId: string, fileId: string, review: ProvenanceReview, expectedRevision: number): boolean {
    const params = { libraryId, fileId, ...review };
    if (expectedRevision === 0) {
      return this.database.prepare(`INSERT INTO library_provenance_reviews
        (library_id, file_id, source_id, confidence, edition_label, source_note, reviewed_by_account_id, reviewed_at, revision)
        VALUES (@libraryId, @fileId, @sourceId, @confidence, @editionLabel, @sourceNote, @reviewedByAccountId, @reviewedAt, @revision)
        ON CONFLICT (library_id, file_id, source_id) DO NOTHING`).run(params).changes === 1;
    }
    return this.database.prepare(`UPDATE library_provenance_reviews SET confidence = @confidence,
      edition_label = @editionLabel, source_note = @sourceNote, reviewed_by_account_id = @reviewedByAccountId,
      reviewed_at = @reviewedAt, revision = @revision
      WHERE library_id = @libraryId AND file_id = @fileId AND source_id = @sourceId AND revision = @expectedRevision`)
      .run({ ...params, expectedRevision }).changes === 1;
  }
}
