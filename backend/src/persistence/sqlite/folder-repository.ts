import type { Folder, FolderState, NewFolder } from "../../drive/folder.js";
import type { FolderRepository } from "../../drive/repositories.js";
import type { SqliteDatabase } from "./database.js";
import { fromDatabaseTimestamp, toDatabaseTimestamp } from "./records.js";

interface FolderRow {
  id: string;
  owner_id: string;
  parent_id: string | null;
  name: string;
  state: FolderState;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface FolderParameters {
  id: string;
  ownerId: string;
  parentId: string | null;
  name: string;
  state: FolderState;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

function toFolder(row: FolderRow): Folder {
  return {
    id: row.id,
    ownerId: row.owner_id,
    parentId: row.parent_id,
    name: row.name,
    state: row.state,
    createdAt: fromDatabaseTimestamp(row.created_at)!,
    updatedAt: fromDatabaseTimestamp(row.updated_at)!,
    deletedAt: fromDatabaseTimestamp(row.deleted_at),
  };
}

export class SqliteFolderRepository implements FolderRepository {
  readonly #insert;
  readonly #findById;
  readonly #listRootByState;
  readonly #listChildByState;
  readonly #listDeleted;
  readonly #iterateActive;
  readonly #update;
  readonly #deleteDeleted;

  constructor(database: SqliteDatabase) {
    this.#insert = database.prepare<FolderParameters>(`
      INSERT INTO folders (
        id, owner_domain_id, created_by_account_id, parent_id, name, state,
        created_at, updated_at, deleted_at
      )
      SELECT
        @id, ownership_domains.id, @ownerId, @parentId, @name, @state,
        @createdAt, @updatedAt, @deletedAt
      FROM ownership_domains
      WHERE kind = 'account' AND account_id = @ownerId
    `);
    this.#findById = database.prepare<[string, string], FolderRow>(`
      SELECT
        folders.id, ownership_domains.account_id AS owner_id, folders.parent_id,
        folders.name, folders.state, folders.created_at, folders.updated_at, folders.deleted_at
      FROM folders
      JOIN ownership_domains ON ownership_domains.id = folders.owner_domain_id
      WHERE ownership_domains.kind = 'account'
        AND ownership_domains.account_id = ? AND folders.id = ?
    `);
    this.#listRootByState = database.prepare<[string, FolderState], FolderRow>(`
      SELECT
        folders.id, ownership_domains.account_id AS owner_id, folders.parent_id,
        folders.name, folders.state, folders.created_at, folders.updated_at, folders.deleted_at
      FROM folders
      JOIN ownership_domains ON ownership_domains.id = folders.owner_domain_id
      WHERE ownership_domains.kind = 'account' AND ownership_domains.account_id = ?
        AND folders.parent_id IS NULL AND folders.state = ?
      ORDER BY folders.name COLLATE NOCASE, folders.id
    `);
    this.#listChildByState = database.prepare<[string, string, FolderState], FolderRow>(`
      SELECT
        folders.id, ownership_domains.account_id AS owner_id, folders.parent_id,
        folders.name, folders.state, folders.created_at, folders.updated_at, folders.deleted_at
      FROM folders
      JOIN ownership_domains ON ownership_domains.id = folders.owner_domain_id
      WHERE ownership_domains.kind = 'account' AND ownership_domains.account_id = ?
        AND folders.parent_id = ? AND folders.state = ?
      ORDER BY folders.name COLLATE NOCASE, folders.id
    `);
    this.#listDeleted = database.prepare<[string], FolderRow>(`
      SELECT
        folders.id, ownership_domains.account_id AS owner_id, folders.parent_id, folders.name,
        folders.state, folders.created_at, folders.updated_at, folders.deleted_at
      FROM folders
      JOIN ownership_domains ON ownership_domains.id = folders.owner_domain_id
      JOIN recycle_groups ON recycle_groups.id = folders.recycle_group_id
        AND recycle_groups.owner_domain_id = folders.owner_domain_id
      WHERE ownership_domains.kind = 'account' AND ownership_domains.account_id = ?
        AND folders.state = 'deleted'
        AND recycle_groups.root_kind = 'folder'
        AND recycle_groups.root_id = folders.id
      ORDER BY folders.deleted_at DESC, folders.id
    `);
    this.#iterateActive = database.prepare<[string, string], FolderRow>(`
      SELECT folders.id, ownership_domains.account_id AS owner_id, folders.parent_id,
        folders.name, folders.state, folders.created_at, folders.updated_at, folders.deleted_at
      FROM folders
      JOIN ownership_domains ON ownership_domains.id = folders.owner_domain_id
      WHERE ownership_domains.kind = 'account' AND ownership_domains.account_id = ?
        AND folders.state = 'active' AND folders.id > ?
      ORDER BY folders.id
    `);
    this.#update = database.prepare<FolderParameters>(`
      UPDATE folders
      SET parent_id = @parentId, name = @name, state = @state,
          updated_at = @updatedAt, deleted_at = @deletedAt
      WHERE owner_domain_id = (
        SELECT id FROM ownership_domains WHERE kind = 'account' AND account_id = @ownerId
      ) AND id = @id
    `);
    this.#deleteDeleted = database.prepare<[string, string, string]>(`
      DELETE FROM folders
      WHERE owner_domain_id = (
        SELECT id FROM ownership_domains WHERE kind = 'account' AND account_id = ?
      ) AND id = ? AND state = 'deleted' AND recycle_group_id = ?
    `);
  }

  create(folder: NewFolder): Folder {
    this.#insert.run({
      id: folder.id,
      ownerId: folder.ownerId,
      parentId: folder.parentId,
      name: folder.name,
      state: folder.state,
      createdAt: toDatabaseTimestamp(folder.createdAt)!,
      updatedAt: toDatabaseTimestamp(folder.updatedAt)!,
      deletedAt: toDatabaseTimestamp(folder.deletedAt),
    });

    return this.findById(folder.ownerId, folder.id)!;
  }

  findById(ownerId: string, id: string): Folder | null {
    const row = this.#findById.get(ownerId, id);
    return row ? toFolder(row) : null;
  }

  listByParent(ownerId: string, parentId: string | null, state: FolderState): Folder[] {
    const rows = parentId === null
      ? this.#listRootByState.all(ownerId, state)
      : this.#listChildByState.all(ownerId, parentId, state);
    return rows.map(toFolder);
  }

  listDeleted(ownerId: string): Folder[] {
    return this.#listDeleted.all(ownerId).map(toFolder);
  }

  *iterateActive(ownerId: string, afterId: string): Iterable<Folder> {
    for (const row of this.#iterateActive.iterate(ownerId, afterId)) yield toFolder(row);
  }

  update(folder: Folder): Folder {
    const result = this.#update.run({
      id: folder.id,
      ownerId: folder.ownerId,
      parentId: folder.parentId,
      name: folder.name,
      state: folder.state,
      createdAt: toDatabaseTimestamp(folder.createdAt)!,
      updatedAt: toDatabaseTimestamp(folder.updatedAt)!,
      deletedAt: toDatabaseTimestamp(folder.deletedAt),
    });
    if (result.changes !== 1) {
      throw new Error("folder update target was not found");
    }
    return this.findById(folder.ownerId, folder.id)!;
  }

  deleteDeleted(ownerId: string, folderId: string, groupId: string): boolean {
    return this.#deleteDeleted.run(ownerId, folderId, groupId).changes === 1;
  }
}
