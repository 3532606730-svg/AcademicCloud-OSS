import type { LibraryService } from "../library/library-service.js";
import { prepareSearch, type LibrarySearchFilters, type LibrarySearchSort } from "../library/search.js";
import type { Persistence } from "../persistence/contracts.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { WorkspaceError } from "./model.js";

export interface SavedLibraryViewInput {
  revision: number;
  name: string;
  libraryId: string;
  definition: { version: 1; query: string; filters: LibrarySearchFilters; sort: LibrarySearchSort };
  position: number;
}

type SavedLibraryViewRow = Omit<SavedLibraryViewInput, "definition"> & {
  id: string; definitionJson: string; createdAt: string; updatedAt: string; archivedAt: string | null;
};
const fields = "id, library_id AS libraryId, name, definition_json AS definitionJson, position, revision, created_at AS createdAt, updated_at AS updatedAt, archived_at AS archivedAt";
const maximumViews = 100;
const notFound = (): never => { throw new WorkspaceError("not_found"); };
const concurrentChange = (): never => { throw new WorkspaceError("concurrent_change"); };

function viewOf({ definitionJson, ...row }: SavedLibraryViewRow) {
  return { ...row, definition: JSON.parse(definitionJson) as SavedLibraryViewInput["definition"] };
}

export class SavedLibraryViews {
  constructor(private readonly persistence: Persistence, private readonly db: SqliteDatabase, private readonly library: LibraryService,
    private readonly now: () => Date = () => new Date()) {}

  private requireActive(accountId: string) {
    if (this.persistence.repositories.accounts.findById(accountId)?.state !== "active") notFound();
  }

  private row(accountId: string, id: string): SavedLibraryViewRow {
    return this.db.prepare<[string, string], SavedLibraryViewRow>(
      `SELECT ${fields} FROM personal_saved_library_views WHERE account_id=? AND id=?`).get(accountId, id) ?? notFound();
  }

  list(accountId: string, includeArchived: boolean) {
    return this.persistence.runInTransaction(() => {
      this.requireActive(accountId);
      const rows = this.db.prepare<[string, number, number], SavedLibraryViewRow>(
        `SELECT ${fields} FROM personal_saved_library_views WHERE account_id=? AND (? OR archived_at IS NULL)
         ORDER BY position, id LIMIT ?`).all(accountId, Number(includeArchived), maximumViews);
      return rows.map(viewOf);
    });
  }

  save(accountId: string, id: string, input: SavedLibraryViewInput) {
    return this.persistence.runInTransaction(() => {
      this.requireActive(accountId);
      this.library.withMember(accountId, input.libraryId, () => {});
      const name = input.name.normalize("NFC").trim();
      if (!name || name.length > 120 || /[\u0000-\u001f\u007f]/u.test(name) || input.definition.version !== 1) throw new WorkspaceError("invalid_input");
      const { query, filters, sort } = prepareSearch(input.definition.query, 1, null, input.definition.filters, input.definition.sort,
        { accountId, libraryId: input.libraryId });
      const definitionJson = JSON.stringify({ version: 1, query, filters, sort });
      const current = this.db.prepare<[string, string], SavedLibraryViewRow>(
        `SELECT ${fields} FROM personal_saved_library_views WHERE account_id=? AND id=?`).get(accountId, id);
      const now = this.now().toISOString();
      if (current) {
        if (current.archivedAt !== null) concurrentChange();
        const unchanged = current.libraryId === input.libraryId && current.name === name &&
          current.position === input.position && current.definitionJson === definitionJson;
        if (input.revision === 0 && current.revision === 1 && unchanged) return viewOf(current);
        if (current.revision !== input.revision) concurrentChange();
        if (unchanged) return viewOf(current);
        const saved = this.db.prepare(`UPDATE personal_saved_library_views SET library_id=?, name=?, definition_json=?,
          position=?, revision=revision+1, updated_at=? WHERE account_id=? AND id=? AND revision=?`)
          .run(input.libraryId, name, definitionJson, input.position, now, accountId, id, input.revision);
        if (saved.changes !== 1) concurrentChange();
      } else {
        if (input.revision !== 0) notFound();
        const count = this.db.prepare<[string], number>("SELECT count(*) FROM personal_saved_library_views WHERE account_id=?")
          .pluck().get(accountId) ?? 0;
        if (count >= maximumViews) throw new WorkspaceError("limit_exceeded");
        this.db.prepare(`INSERT INTO personal_saved_library_views
          (account_id,id,library_id,name,definition_json,position,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,1,?,?)`)
          .run(accountId, id, input.libraryId, name, definitionJson, input.position, now, now);
      }
      return viewOf(this.row(accountId, id));
    });
  }

  archive(accountId: string, id: string, revision: number, archived: boolean) {
    return this.persistence.runInTransaction(() => {
      this.requireActive(accountId);
      const row = this.row(accountId, id);
      if (row.revision !== revision) concurrentChange();
      if (Boolean(row.archivedAt) === archived) return viewOf(row);
      const now = this.now().toISOString();
      const saved = this.db.prepare(`UPDATE personal_saved_library_views SET archived_at=?, revision=revision+1,
        updated_at=? WHERE account_id=? AND id=? AND revision=?`).run(archived ? now : null, now, accountId, id, revision);
      if (saved.changes !== 1) concurrentChange();
      return viewOf(this.row(accountId, id));
    });
  }

  execute(accountId: string, id: string, revision: number, limit: number, cursor: string | null) {
    return this.persistence.runInTransaction(() => {
      this.requireActive(accountId);
      const view = viewOf(this.row(accountId, id));
      if (view.archivedAt !== null) notFound();
      if (view.revision !== revision) concurrentChange();
      const { version, query, filters, sort } = view.definition;
      if (version !== 1) throw new WorkspaceError("invalid_input");
      return this.library.searchHoldings(accountId, view.libraryId, query, limit, cursor, filters, sort);
    });
  }
}
