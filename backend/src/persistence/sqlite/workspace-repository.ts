import { catalogueAuthors } from "../../library/catalogue-display.js";
import type { CollectionItem, EvidenceSourceVersion, PageNote, ReadingState, ReaderProgress, TextHighlight, ResearchCollection, ResourceTag, TagItem, WorkspaceRepository, WorkspaceResource } from "../../workspace/model.js";
import { MAX_COLLECTIONS_OR_TAGS } from "../../workspace/model.js";
import { cachedPrepare, type SqliteDatabase } from "./database.js";
import { DOCUMENT_SOURCE_IDENTITIES } from "./document-source-identity.js";

const noteColumns = `id, file_id AS resourceId, source_id AS sourceId, physical_page AS physicalPage,
  locator, body, revision, created_at AS createdAt, updated_at AS updatedAt, deleted_at AS deletedAt`;
const collectionColumns = `c.id, c.name, c.revision, c.created_at AS createdAt, c.updated_at AS updatedAt,
  (SELECT parent_id FROM personal_collection_parents p WHERE p.account_id = c.account_id AND p.collection_id = c.id) AS parentId,
  c.archived_at AS archivedAt, (SELECT count(*) FROM personal_collection_items i
    WHERE i.account_id = c.account_id AND i.collection_id = c.id) AS itemCount`;
const readingColumns = `file_id AS resourceId, status, important, to_cite AS toCite, revision, updated_at AS updatedAt`;
const tagColumns = `t.id, t.name, t.revision, t.created_at AS createdAt, t.updated_at AS updatedAt,
  t.archived_at AS archivedAt, (SELECT count(*) FROM personal_resource_tags i
    WHERE i.account_id = t.account_id AND i.tag_id = t.id) AS itemCount`;
const progressColumns = `p.file_id AS resourceId, p.source_id AS sourceId, p.physical_page AS physicalPage, p.revision, p.updated_at AS updatedAt`;
const highlightColumns = `id, file_id AS resourceId, source_id AS sourceId, physical_page AS physicalPage,
  selected_text AS text, rectangles, color, revision, created_at AS createdAt, updated_at AS updatedAt, deleted_at AS deletedAt`;
type HighlightRow = Omit<TextHighlight, "rects"> & { rectangles: string };
const highlight = ({ rectangles, ...row }: HighlightRow): TextHighlight => ({ ...row, rects: JSON.parse(rectangles) });
type ReadingRow = Omit<ReadingState, "important" | "toCite"> & { important: number; toCite: number };
const reading = (row: ReadingRow): ReadingState => ({ ...row, important: row.important === 1, toCite: row.toCite === 1 });
type ResourceRow = Omit<WorkspaceResource, "authorLabels" | "contributorLabels"> & { authorLabelsJson: string; contributorLabelsJson: string | null };
const labels = (json: string): string[] => {
  const values = JSON.parse(json) as unknown;
  if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) throw new TypeError("invalid workspace catalogue labels");
  return values as string[];
};

export class SqliteWorkspaceRepository implements WorkspaceRepository {
  private readonly sql: SqliteDatabase["prepare"];
  constructor(database: SqliteDatabase) { this.sql = cachedPrepare(database); }

  getProgress(accountId: string, resourceId: string, sourceId: string): ReaderProgress | null {
    return this.sql<[string, string, string], ReaderProgress>(`SELECT ${progressColumns} FROM personal_reader_progress p
      WHERE p.account_id = ? AND p.file_id = ? AND p.source_id = ?`).get(accountId, resourceId, sourceId) ?? null;
  }
  saveProgress(accountId: string, p: ReaderProgress, expectedRevision: number): boolean {
    if (expectedRevision === 0) return this.sql(`INSERT INTO personal_reader_progress
      (account_id, file_id, source_id, physical_page, revision, updated_at) VALUES (?, ?, ?, ?, 1, ?)
      ON CONFLICT(account_id, file_id, source_id) DO NOTHING`).run(accountId, p.resourceId, p.sourceId, p.physicalPage, p.updatedAt).changes === 1;
    return this.sql(`UPDATE personal_reader_progress SET physical_page = ?, revision = revision + 1, updated_at = ?
      WHERE account_id = ? AND file_id = ? AND source_id = ? AND revision = ?`)
      .run(p.physicalPage, p.updatedAt, accountId, p.resourceId, p.sourceId, expectedRevision).changes === 1;
  }
  listProgress(accountId: string, beforeId: string | null, limit: number, currentOnly = true, sources?: [string,string][]): ReaderProgress[] {
    return this.sql<{ accountId: string; beforeId: string | null; limit: number; sources?: string }, ReaderProgress>(`
      SELECT ${progressColumns} FROM personal_reader_progress p
      ${currentOnly ? "JOIN document_current_sources s ON s.file_id = p.file_id AND s.source_id = p.source_id" : ""}
      WHERE p.account_id = @accountId AND (@beforeId IS NULL OR (p.updated_at, p.source_id) <
        (SELECT updated_at, source_id FROM personal_reader_progress WHERE account_id = @accountId AND source_id = @beforeId))
      ${sources ? "AND (p.file_id,p.source_id) IN (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(@sources))" : ""}
      ORDER BY p.updated_at DESC, p.source_id DESC LIMIT @limit
    `).all({ accountId, beforeId, limit, ...(sources && { sources: JSON.stringify(sources) }) });
  }
  getHighlight(accountId: string, id: string): TextHighlight | null {
    const row = this.sql<[string, string], HighlightRow>(`SELECT ${highlightColumns} FROM personal_text_highlights WHERE account_id = ? AND id = ?`).get(accountId, id);
    return row ? highlight(row) : null;
  }
  listHighlights(accountId: string, filter: { resourceId?: string; sourceId?: string; deleted?: boolean; beforeId: string | null; limit: number }): TextHighlight[] {
    return this.sql<{ accountId: string; resourceId: string | null; sourceId: string | null; deleted: number | null; beforeId: string | null; limit: number }, HighlightRow>(`
      SELECT ${highlightColumns} FROM personal_text_highlights WHERE account_id = @accountId
        AND (@resourceId IS NULL OR file_id = @resourceId) AND (@sourceId IS NULL OR source_id = @sourceId)
        AND (@deleted IS NULL OR (deleted_at IS NOT NULL) = @deleted)
        AND (@beforeId IS NULL OR id < @beforeId) ORDER BY id DESC LIMIT @limit
    `).all({ accountId, resourceId: filter.resourceId ?? null, sourceId: filter.sourceId ?? null,
      deleted: filter.deleted === undefined ? null : +filter.deleted, beforeId: filter.beforeId, limit: filter.limit }).map(highlight);
  }
  createHighlight(accountId: string, h: TextHighlight): void {
    this.sql(`INSERT INTO personal_text_highlights
      (id, account_id, file_id, source_id, physical_page, selected_text, rectangles, color, revision, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(h.id, accountId, h.resourceId, h.sourceId, h.physicalPage,
      h.text, JSON.stringify(h.rects), h.color, h.revision, h.createdAt, h.updatedAt, h.deletedAt);
  }
  saveHighlight(accountId: string, h: TextHighlight, expectedRevision: number): boolean {
    return this.sql(`UPDATE personal_text_highlights SET color = ?, revision = revision + 1, updated_at = ?, deleted_at = ?
      WHERE account_id = ? AND id = ? AND revision = ?`).run(h.color, h.updatedAt, h.deletedAt, accountId, h.id, expectedRevision).changes === 1;
  }

  resolveResources(accountId: string, ids: string[]): WorkspaceResource[] {
    if (!ids.length) return [];
    // Bounded page IDs first. The attached version and effective membership
    // gates mirror Library holdings; uploader identity is not file authority.
    return this.sql<{ accountId: string; ids: string }, ResourceRow>(`
      WITH accessible AS (
        SELECT f.id, f.display_name, f.media_type, f.owner_domain_id,
          l.id AS library_id, a.record_id, a.id AS artifact_id, v.id AS version_id
        FROM json_each(@ids) requested JOIN files f ON f.id = requested.value
        JOIN ownership_domains d ON d.id = f.owner_domain_id
        LEFT JOIN libraries l ON l.owner_domain_id = d.id
        LEFT JOIN scholarly_artifact_versions v ON v.stored_file_id = f.id AND v.owner_domain_id = f.owner_domain_id
        LEFT JOIN scholarly_artifacts a ON a.id = v.artifact_id AND a.owner_domain_id = v.owner_domain_id AND a.attachment_state = 'attached'
        LEFT JOIN scholarly_records r ON r.id = a.record_id AND r.owner_domain_id = a.owner_domain_id
        WHERE f.state = 'active'
          AND EXISTS (SELECT 1 FROM accounts WHERE id = @accountId AND state = 'active')
          AND ((d.kind = 'account' AND d.account_id = @accountId) OR (
            d.kind = 'library' AND r.id IS NOT NULL
            AND EXISTS (SELECT 1 FROM library_memberships lm WHERE lm.library_id = l.id AND lm.account_id = @accountId)
          ))
      )
      SELECT a.id AS resourceId, COALESCE(NULLIF(m.canonical_title, ''), a.display_name) AS title,
        a.media_type AS mediaType, a.library_id AS libraryId, s.source_id AS sourceId,
        a.artifact_id AS artifactId, a.version_id AS artifactVersionId,
        (SELECT json_group_array(label) FROM (
          SELECT authority.canonical_label AS label FROM scholarly_record_authority_links link
            JOIN scholarly_authorities authority ON authority.id = link.authority_id AND authority.owner_domain_id = link.owner_domain_id
          WHERE link.record_id = a.record_id AND link.owner_domain_id = a.owner_domain_id AND link.role = 'author'
          ORDER BY link.position
        )) AS authorLabelsJson,
        CASE WHEN b.record_id IS NULL THEN NULL ELSE (SELECT json_group_array(json_object('label', label, 'role', role)) FROM (
          SELECT contributor.label, contributor.role FROM scholarly_bibliographic_contributors contributor
          WHERE contributor.record_id = a.record_id AND contributor.owner_domain_id = a.owner_domain_id
          ORDER BY contributor.position
        )) END AS contributorLabelsJson,
        COALESCE(b.publication_date, m.date_statement) AS date, b.material_class AS materialClass
      FROM accessible a JOIN document_current_sources s ON s.file_id = a.id
      LEFT JOIN scholarly_record_metadata m ON m.record_id = a.record_id AND m.owner_domain_id = a.owner_domain_id
      LEFT JOIN scholarly_bibliographic_profiles b ON b.record_id = a.record_id AND b.owner_domain_id = a.owner_domain_id
    `).all({ accountId, ids: JSON.stringify([...new Set(ids)]) }).map(({ authorLabelsJson, contributorLabelsJson, artifactId, artifactVersionId, ...resource }) => {
      const contributors: Array<{label:string;role:string}> | undefined = contributorLabelsJson === null ? undefined : JSON.parse(contributorLabelsJson);
      const authorLabels = catalogueAuthors(contributors, labels(authorLabelsJson));
      // Match Library catalogue composition: ordered, normalized, unique profile
      // contributors when present; otherwise the existing author authority labels.
      const contributorLabels = [...new Set((contributors?.map(entry=>entry.label) ?? authorLabels).map((label) => label.normalize("NFC").trim()).filter(Boolean))];
      return { ...resource, ...(resource.libraryId && artifactId && artifactVersionId && {artifactId, artifactVersionId}),
        authorLabels: authorLabels.length ? authorLabels : null, contributorLabels: contributorLabels.length ? contributorLabels : null };
    });
  }
  async evidenceSourceVersions(accountId: string, ids: string[]): Promise<EvidenceSourceVersion[]> {
    const resources = this.resolveResources(accountId, ids);
    if (!resources.length) return [];
    const rows = this.sql<[string], {file_id:string;source_id:string;legacy_version_id:string|null}>(`
      SELECT current.file_id,current.source_id,current.legacy_version_id FROM json_each(?) wanted
      JOIN (${DOCUMENT_SOURCE_IDENTITIES}) current ON current.file_id=wanted.value
    `).all(JSON.stringify(resources.map(resource => resource.resourceId)));
    const current = new Map(rows.map(row => [row.file_id, row]));
    return resources.flatMap(({resourceId, libraryId, sourceId}) => {
      const row = current.get(resourceId);
      return row?.source_id === sourceId ? [{resourceId, libraryId, sourceId, legacyVersionId: row.legacy_version_id}] : [];
    });
  }
  getReading(accountId: string, resourceId: string): ReadingState | null {
    const row = this.sql<[string, string], ReadingRow>(`SELECT ${readingColumns} FROM personal_reading_states WHERE account_id = ? AND file_id = ?`).get(accountId, resourceId);
    return row ? reading(row) : null;
  }
  saveReading(accountId: string, state: ReadingState, expectedRevision: number): boolean {
    if (expectedRevision === 0) return this.sql(`INSERT INTO personal_reading_states
      (account_id, file_id, status, important, to_cite, revision, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(account_id, file_id) DO NOTHING`).run(accountId, state.resourceId, state.status, +state.important, +state.toCite, state.updatedAt).changes === 1;
    return this.sql(`UPDATE personal_reading_states SET status = ?, important = ?, to_cite = ?, revision = revision + 1, updated_at = ?
      WHERE account_id = ? AND file_id = ? AND revision = ?`).run(state.status, +state.important, +state.toCite, state.updatedAt, accountId, state.resourceId, expectedRevision).changes === 1;
  }
  listReading(accountId: string, beforeId: string | null, limit: number, activeOnly = false, resourceIds?: string[]): ReadingState[] {
    // Retain cleared rows for CAS and export, while list pages are filled only
    // with currently authored reading status or flags before applying LIMIT.
    const only = resourceIds ? JSON.stringify(resourceIds) : null;
    return this.sql<[string, string | null, string | null, string | null, string | null, number], ReadingRow>(`SELECT ${readingColumns} FROM personal_reading_states
      WHERE account_id = ? AND (? IS NULL OR file_id < ?)
        AND (? IS NULL OR file_id IN (SELECT value FROM json_each(?)))
        ${activeOnly ? "AND (status IS NOT NULL OR important = 1 OR to_cite = 1)" : ""}
      ORDER BY file_id DESC LIMIT ?`).all(accountId, beforeId, beforeId, only, only, limit).map(reading);
  }
  listCollections(accountId: string): ResearchCollection[] {
    return this.sql<[string], ResearchCollection>(`SELECT ${collectionColumns} FROM personal_collections c WHERE c.account_id = ? ORDER BY c.created_at DESC, c.id DESC LIMIT ${MAX_COLLECTIONS_OR_TAGS + 1}`).all(accountId);
  }
  getCollection(accountId: string, id: string): ResearchCollection | null {
    return this.sql<[string, string], ResearchCollection>(`SELECT ${collectionColumns} FROM personal_collections c WHERE c.account_id = ? AND c.id = ?`).get(accountId, id) ?? null;
  }
  createCollection(accountId: string, c: ResearchCollection): void {
    this.sql(`INSERT INTO personal_collections (id, account_id, name, revision, created_at, updated_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(c.id, accountId, c.name, c.revision, c.createdAt, c.updatedAt, c.archivedAt);
    this.saveCollectionParent(accountId, c);
  }
  saveCollection(accountId: string, c: ResearchCollection, expectedRevision: number): boolean {
    const saved = this.sql(`UPDATE personal_collections SET name = ?, revision = revision + 1, updated_at = ?, archived_at = ? WHERE account_id = ? AND id = ? AND revision = ?`)
      .run(c.name, c.updatedAt, c.archivedAt, accountId, c.id, expectedRevision).changes === 1;
    if (saved) this.saveCollectionParent(accountId, c);
    return saved;
  }
  private saveCollectionParent(accountId: string, c: ResearchCollection): void {
    if (c.parentId === null) {
      this.sql("DELETE FROM personal_collection_parents WHERE account_id = ? AND collection_id = ?").run(accountId, c.id);
    } else {
      this.sql(`INSERT INTO personal_collection_parents (account_id, collection_id, parent_id) VALUES (?, ?, ?)
        ON CONFLICT(account_id, collection_id) DO UPDATE SET parent_id = excluded.parent_id`).run(accountId, c.id, c.parentId);
    }
  }
  listCollectionItems(accountId: string, collectionId: string, beforeId: string | null, limit: number): CollectionItem[] {
    return this.sql<[string, string, string | null, string | null, number], CollectionItem>(`SELECT collection_id AS collectionId, file_id AS resourceId, created_at AS createdAt
      FROM personal_collection_items WHERE account_id = ? AND collection_id = ? AND (? IS NULL OR file_id < ?) ORDER BY file_id DESC LIMIT ?`).all(accountId, collectionId, beforeId, beforeId, limit);
  }
  listResourceCollections(accountId: string, resourceId: string): string[] {
    return this.sql<[string, string], { id: string }>(`SELECT collection_id AS id FROM personal_collection_items WHERE account_id = ? AND file_id = ? ORDER BY collection_id`).all(accountId, resourceId).map((row) => row.id);
  }
  setCollectionItem(accountId: string, collectionId: string, resourceId: string, included: boolean, now: string): boolean {
    if (included) return this.sql(`INSERT INTO personal_collection_items (account_id, collection_id, file_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(accountId, collectionId, resourceId, now).changes === 1;
    return this.sql(`DELETE FROM personal_collection_items WHERE account_id = ? AND collection_id = ? AND file_id = ?`).run(accountId, collectionId, resourceId).changes === 1;
  }
  listTags(accountId: string): ResourceTag[] {
    return this.sql<[string], ResourceTag>(`SELECT ${tagColumns} FROM personal_tags t WHERE t.account_id = ? ORDER BY t.created_at DESC, t.id DESC LIMIT ${MAX_COLLECTIONS_OR_TAGS + 1}`).all(accountId);
  }
  getTag(accountId: string, id: string): ResourceTag | null {
    return this.sql<[string, string], ResourceTag>(`SELECT ${tagColumns} FROM personal_tags t WHERE t.account_id = ? AND t.id = ?`).get(accountId, id) ?? null;
  }
  createTag(accountId: string, t: ResourceTag): void {
    this.sql(`INSERT INTO personal_tags (id, account_id, name, revision, created_at, updated_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(t.id, accountId, t.name, t.revision, t.createdAt, t.updatedAt, t.archivedAt);
  }
  saveTag(accountId: string, t: ResourceTag, expectedRevision: number): boolean {
    return this.sql(`UPDATE personal_tags SET name = ?, revision = revision + 1, updated_at = ?, archived_at = ? WHERE account_id = ? AND id = ? AND revision = ?`)
      .run(t.name, t.updatedAt, t.archivedAt, accountId, t.id, expectedRevision).changes === 1;
  }
  listTagItems(accountId: string, tagId: string, beforeId: string | null, limit: number): TagItem[] {
    return this.sql<[string, string, string | null, string | null, number], TagItem>(`SELECT tag_id AS tagId, file_id AS resourceId, created_at AS createdAt
      FROM personal_resource_tags WHERE account_id = ? AND tag_id = ? AND (? IS NULL OR file_id < ?) ORDER BY file_id DESC LIMIT ?`).all(accountId, tagId, beforeId, beforeId, limit);
  }
  listResourceTags(accountId: string, resourceId: string): string[] {
    return this.sql<[string, string], { id: string }>(`SELECT tag_id AS id FROM personal_resource_tags WHERE account_id = ? AND file_id = ? ORDER BY tag_id`).all(accountId, resourceId).map((row) => row.id);
  }
  setTagItem(accountId: string, tagId: string, resourceId: string, included: boolean, now: string): boolean {
    if (included) return this.sql(`INSERT INTO personal_resource_tags (account_id, tag_id, file_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(accountId, tagId, resourceId, now).changes === 1;
    return this.sql(`DELETE FROM personal_resource_tags WHERE account_id = ? AND tag_id = ? AND file_id = ?`).run(accountId, tagId, resourceId).changes === 1;
  }
  getNote(accountId: string, id: string): PageNote | null {
    return this.sql<[string, string], PageNote>(`SELECT ${noteColumns} FROM personal_page_notes WHERE account_id = ? AND id = ?`).get(accountId, id) ?? null;
  }
  listNotes(accountId: string, filter: { resourceId?: string; sources?: [string,string][]; deleted?: boolean; beforeId: string | null; limit: number }): PageNote[] {
    return this.sql<{ accountId: string; resourceId: string | null; sources: string | null; deleted: number | null; beforeId: string | null; limit: number }, PageNote>(`
      SELECT ${noteColumns} FROM personal_page_notes WHERE account_id = @accountId
        AND (@resourceId IS NULL OR file_id = @resourceId)
        AND (@sources IS NULL OR (file_id,source_id) IN (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(@sources)))
        AND (@deleted IS NULL OR (deleted_at IS NOT NULL) = @deleted)
        AND (@beforeId IS NULL OR (created_at, id) < (SELECT created_at, id FROM personal_page_notes WHERE account_id = @accountId AND id = @beforeId))
      ORDER BY created_at DESC, id DESC LIMIT @limit
    `).all({ accountId, resourceId: filter.resourceId ?? null, sources: filter.sources ? JSON.stringify(filter.sources) : null, deleted: filter.deleted === undefined ? null : +filter.deleted, beforeId: filter.beforeId, limit: filter.limit });
  }
  createNote(accountId: string, n: PageNote): void {
    this.sql(`INSERT INTO personal_page_notes (id, account_id, file_id, source_id, physical_page, locator, body, revision, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(n.id, accountId, n.resourceId, n.sourceId, n.physicalPage, n.locator, n.body, n.revision, n.createdAt, n.updatedAt, n.deletedAt);
  }
  saveNote(accountId: string, n: PageNote, expectedRevision: number): boolean {
    return this.sql(`UPDATE personal_page_notes SET locator = ?, body = ?, revision = revision + 1, updated_at = ?, deleted_at = ? WHERE account_id = ? AND id = ? AND revision = ?`)
      .run(n.locator, n.body, n.updatedAt, n.deletedAt, accountId, n.id, expectedRevision).changes === 1;
  }
}
