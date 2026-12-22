import {
  RESEARCH_SOURCE_ACCOUNT_LIMIT, RESEARCH_SOURCE_DEFINITION_LIMIT, RESEARCH_SOURCE_SEARCH_LIMIT,
  type ResearchSourceAccountRecord, type ResearchSourceCredentialRecord, type ResearchSourceDefinitionRecord,
  type ResearchSourceRepository, type ResearchSourceSearchRecord,
} from "../../research-sources/model.js";
import type { SqliteDatabase } from "./database.js";

const definitionColumns = `account_id AS accountId, id, label, origin, manifest_json AS manifestJson, template_key AS templateKey,
  revision, created_at AS createdAt, updated_at AS updatedAt, archived_at AS archivedAt`;
const accountColumns = `account_id AS accountId, id, definition_id AS definitionId, label, enabled, credential_status AS credentialStatus,
  credential_revision AS credentialRevision, revision, created_at AS createdAt, updated_at AS updatedAt, archived_at AS archivedAt`;
const searchColumns = `account_id AS accountId, id, source_account_id AS sourceAccountId, definition_revision AS definitionRevision,
  started_at AS startedAt, duration_ms AS durationMs, status, result_count AS resultCount`;
type AccountRow = Omit<ResearchSourceAccountRecord, "enabled"> & { enabled: number };
const account = (row: AccountRow): ResearchSourceAccountRecord => ({ ...row, enabled: row.enabled === 1 });

export class SqliteResearchSourceRepository implements ResearchSourceRepository {
  constructor(private readonly database: SqliteDatabase) {}

  listDefinitions(accountId: string): ResearchSourceDefinitionRecord[] {
    return this.database.prepare<[string, number], ResearchSourceDefinitionRecord>(`SELECT ${definitionColumns} FROM research_source_definitions
      WHERE account_id = ? ORDER BY created_at, id LIMIT ?`).all(accountId, RESEARCH_SOURCE_DEFINITION_LIMIT + 1);
  }
  countDefinitions(accountId: string): number {
    return this.database.prepare<[string], { count: number }>("SELECT count(*) AS count FROM research_source_definitions WHERE account_id = ?").get(accountId)!.count;
  }
  findDefinition(accountId: string, id: string): ResearchSourceDefinitionRecord | null {
    return this.database.prepare<[string, string], ResearchSourceDefinitionRecord>(`SELECT ${definitionColumns} FROM research_source_definitions
      WHERE account_id = ? AND id = ?`).get(accountId, id) ?? null;
  }
  createDefinition(d: ResearchSourceDefinitionRecord): void {
    this.database.prepare(`INSERT INTO research_source_definitions
      (account_id, id, label, origin, manifest_json, template_key, revision, created_at, updated_at, archived_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(d.accountId, d.id, d.label, d.origin, d.manifestJson, d.templateKey,
      d.revision, d.createdAt, d.updatedAt, d.archivedAt);
  }
  saveDefinition(d: ResearchSourceDefinitionRecord, expectedRevision: number): boolean {
    return this.database.prepare(`UPDATE research_source_definitions SET label = ?, origin = ?, manifest_json = ?, template_key = ?,
      revision = ?, updated_at = ?, archived_at = ? WHERE account_id = ? AND id = ? AND revision = ?`)
      .run(d.label, d.origin, d.manifestJson, d.templateKey, d.revision, d.updatedAt, d.archivedAt, d.accountId, d.id, expectedRevision).changes === 1;
  }
  listAccounts(accountId: string): ResearchSourceAccountRecord[] {
    return this.database.prepare<[string, number], AccountRow>(`SELECT ${accountColumns} FROM research_source_accounts
      WHERE account_id = ? ORDER BY created_at, id LIMIT ?`).all(accountId, RESEARCH_SOURCE_ACCOUNT_LIMIT + 1).map(account);
  }
  countAccounts(accountId: string): number {
    return this.database.prepare<[string], { count: number }>("SELECT count(*) AS count FROM research_source_accounts WHERE account_id = ?").get(accountId)!.count;
  }
  findAccount(accountId: string, id: string): ResearchSourceAccountRecord | null {
    const row = this.database.prepare<[string, string], AccountRow>(`SELECT ${accountColumns} FROM research_source_accounts WHERE account_id = ? AND id = ?`).get(accountId, id);
    return row ? account(row) : null;
  }
  createAccount(a: ResearchSourceAccountRecord): void {
    this.database.prepare(`INSERT INTO research_source_accounts
      (account_id, id, definition_id, label, enabled, credential_status, credential_revision, revision, created_at, updated_at, archived_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(a.accountId, a.id, a.definitionId, a.label, +a.enabled, a.credentialStatus,
      a.credentialRevision, a.revision, a.createdAt, a.updatedAt, a.archivedAt);
  }
  saveAccount(a: ResearchSourceAccountRecord, expectedRevision: number): boolean {
    return this.database.prepare(`UPDATE research_source_accounts SET label = ?, enabled = ?, credential_status = ?, credential_revision = ?,
      revision = ?, updated_at = ?, archived_at = ? WHERE account_id = ? AND id = ? AND revision = ?`)
      .run(a.label, +a.enabled, a.credentialStatus, a.credentialRevision, a.revision, a.updatedAt, a.archivedAt, a.accountId, a.id, expectedRevision).changes === 1;
  }
  findCredential(accountId: string, sourceAccountId: string): ResearchSourceCredentialRecord | null {
    return this.database.prepare<[string, string], ResearchSourceCredentialRecord>(`SELECT handle, account_id AS accountId, source_account_id AS sourceAccountId,
      credential_revision AS credentialRevision, origin, key_version AS keyVersion, nonce, ciphertext, tag FROM research_source_credentials
      WHERE account_id = ? AND source_account_id = ?`).get(accountId, sourceAccountId) ?? null;
  }
  replaceCredential(c: ResearchSourceCredentialRecord): void {
    this.database.prepare(`INSERT INTO research_source_credentials
      (handle, account_id, source_account_id, credential_revision, origin, key_version, nonce, ciphertext, tag)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(account_id, source_account_id) DO UPDATE SET handle = excluded.handle,
      credential_revision = excluded.credential_revision, origin = excluded.origin, key_version = excluded.key_version,
      nonce = excluded.nonce, ciphertext = excluded.ciphertext, tag = excluded.tag`)
      .run(c.handle, c.accountId, c.sourceAccountId, c.credentialRevision, c.origin, c.keyVersion, c.nonce, c.ciphertext, c.tag);
  }
  deleteCredential(accountId: string, sourceAccountId: string): void {
    this.database.prepare("DELETE FROM research_source_credentials WHERE account_id = ? AND source_account_id = ?").run(accountId, sourceAccountId);
  }
  createSearch(s: ResearchSourceSearchRecord): void {
    this.database.transaction(() => {
      this.database.prepare(`INSERT INTO research_source_searches
        (account_id, id, source_account_id, definition_revision, started_at, duration_ms, status, result_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(s.accountId, s.id, s.sourceAccountId, s.definitionRevision, s.startedAt, s.durationMs, s.status, s.resultCount);
      this.pruneSearches(s.accountId);
    }).immediate();
  }
  listSearches(accountId: string): ResearchSourceSearchRecord[] {
    return this.database.prepare<[string, number], ResearchSourceSearchRecord>(`SELECT ${searchColumns} FROM research_source_searches
      WHERE account_id = ? ORDER BY started_at DESC, id DESC LIMIT ?`).all(accountId, RESEARCH_SOURCE_SEARCH_LIMIT);
  }
  pruneSearches(accountId: string): void {
    this.database.prepare(`DELETE FROM research_source_searches WHERE account_id = ? AND id IN (
      SELECT id FROM research_source_searches WHERE account_id = ? ORDER BY started_at DESC, id DESC LIMIT -1 OFFSET ?)`)
      .run(accountId, accountId, RESEARCH_SOURCE_SEARCH_LIMIT);
  }
}
