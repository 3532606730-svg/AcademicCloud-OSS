import type { SqliteDatabase } from "../persistence/sqlite/database.js";

const activeHoldings = `FROM research_project_sources s
  JOIN research_projects p ON p.id=s.project_id AND p.account_id=s.account_id
  WHERE s.account_id=? AND p.archived_at IS NULL AND p.status<>'archived'
    AND s.archived_at IS NULL AND s.kind='library_holding'
    AND s.library_id IS NOT NULL AND s.file_id IS NOT NULL AND s.source_id IS NOT NULL`;

/** A project link limits eligible editions. Reading still requires current Library access. */
export function projectHoldings(database: SqliteDatabase, account: string, project: string) {
  return database.prepare<[string, string], { libraryId: string; resourceId: string; sourceId: string }>(
    `SELECT DISTINCT s.library_id AS libraryId, s.file_id AS resourceId, s.source_id AS sourceId
     ${activeHoldings} AND s.project_id=? ORDER BY s.file_id, s.library_id, s.source_id`).all(account, project);
}

export function projectHoldingId(database: SqliteDatabase, account: string, project: string,
  book: { libraryId: string; resourceId: string; sourceId: string }) {
  return database.prepare<[string, string, string, string, string], { id: string }>(
    `SELECT s.id ${activeHoldings} AND s.project_id=? AND s.library_id=? AND s.file_id=? AND s.source_id=? ORDER BY s.id LIMIT 1`)
    .get(account, project, book.libraryId, book.resourceId, book.sourceId)?.id;
}

/** Local automatic discovery may follow an existing project link, never a replacement edition. */
export function projectForHolding(database: SqliteDatabase, account: string,
  book: { libraryId: string; resourceId: string; sourceId: string }) {
  return database.prepare<[string, string, string, string], { projectId: string }>(
    `SELECT s.project_id AS projectId ${activeHoldings} AND s.library_id=? AND s.file_id=? AND s.source_id=?
     ORDER BY s.project_id LIMIT 1`).get(account, book.libraryId, book.resourceId, book.sourceId)?.projectId;
}
