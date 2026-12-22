import type { AiRole, AiRoleBinding } from "../../ai-gateway/contracts.js";
import { AI_PROFILE_LIMIT, type AiCredentialRecord, type AiGatewayRepository, type AiProfileRecord } from "../../ai-gateway/model.js";
import type { AiRevisionInput } from "../../ai-gateway/public-contracts.js";
import type { SqliteDatabase } from "./database.js";
import { registrySchemaAvailable, SqliteModelProviderRepository } from "../../model-providers/repository.js";

const profileColumns = `id, account_id AS accountId, label, protocol, execution, base_url AS baseUrl, model_id AS modelId, thinking_control AS thinkingControl,
  enabled, revision, credential_revision AS credentialRevision, credential_status AS credentialStatus,
  created_at AS createdAt, updated_at AS updatedAt, archived_at AS archivedAt`;
type ProfileRow = Omit<AiProfileRecord, "enabled"> & { enabled: number };
const profile = (row: ProfileRow): AiProfileRecord => ({ ...row, enabled: row.enabled === 1 });
const bindingColumns = "account_id AS accountId, role, profile_id AS profileId, revision";

export class SqliteAiGatewayRepository implements AiGatewayRepository {
  constructor(private readonly database: SqliteDatabase) {}
  // Historical migration fixtures exercise045–057 with their original schema.
  // Serving already requires assertMigrationsCurrent; current execution always
  // resolves through the single provider/model authority introduced in058.
  private get registry():SqliteModelProviderRepository|null{
    return registrySchemaAvailable(this.database)?new SqliteModelProviderRepository(this.database):null;
  }
  credentialSubjectId(accountId:string,profileId:string):string{
    const registry=this.registry;if(!registry)return profileId;
    const model=registry.model(accountId,profileId);
    if(!model)throw new Error("credential model unavailable");
    return model.providerId;
  }
  listProfiles(accountId: string): AiProfileRecord[] {
    const registry=this.registry;
    if(registry)return registry.listModels(accountId).map(model=>registry.legacyProfile(accountId,model.id)).filter((p):p is AiProfileRecord=>p!==null);
    return this.database.prepare<[string, number], ProfileRow>(`SELECT ${profileColumns} FROM ai_gateway_profiles WHERE account_id = ? ORDER BY created_at, id LIMIT ?`)
      .all(accountId, AI_PROFILE_LIMIT + 1).map(profile);
  }
  countProfiles(accountId: string): number {
    return this.database.prepare<[string], { count: number }>("SELECT count(*) AS count FROM ai_gateway_profiles WHERE account_id = ?").get(accountId)!.count;
  }
  findProfile(accountId: string, id: string): AiProfileRecord | null {
    const registry=this.registry;if(registry)return registry.legacyProfile(accountId,id);
    const row = this.database.prepare<[string, string], ProfileRow>(`SELECT ${profileColumns} FROM ai_gateway_profiles WHERE account_id = ? AND id = ?`).get(accountId, id);
    return row ? profile(row) : null;
  }
  createProfile(p: AiProfileRecord): void {
    const registry=this.registry;if(registry){registry.createLegacy(p);return;}
    this.database.prepare(`INSERT INTO ai_gateway_profiles
      (id, account_id, label, protocol, execution, base_url, model_id, thinking_control, enabled, revision, credential_revision, credential_status, created_at, updated_at, archived_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(p.id, p.accountId, p.label, p.protocol, p.execution, p.baseUrl, p.modelId, p.thinkingControl ?? null,
      +p.enabled, p.revision, p.credentialRevision, p.credentialStatus, p.createdAt, p.updatedAt, p.archivedAt);
  }
  saveProfile(p: AiProfileRecord, expected: AiRevisionInput): boolean {
    const registry=this.registry;if(registry)return registry.saveLegacy(p,expected);
    return this.database.prepare(`UPDATE ai_gateway_profiles SET label = ?, protocol = ?, execution = ?, base_url = ?, model_id = ?, thinking_control = ?, enabled = ?,
      revision = ?, credential_revision = ?, credential_status = ?, updated_at = ?, archived_at = ?
      WHERE account_id = ? AND id = ? AND revision = ? AND credential_revision = ?`).run(p.label, p.protocol, p.execution, p.baseUrl, p.modelId, p.thinkingControl ?? null,
      +p.enabled, p.revision, p.credentialRevision, p.credentialStatus, p.updatedAt, p.archivedAt, p.accountId, p.id, expected.revision, expected.credentialRevision).changes === 1;
  }
  listBindings(accountId: string): AiRoleBinding[] {
    return this.database.prepare<[string], AiRoleBinding>(`SELECT ${bindingColumns} FROM ai_gateway_role_bindings WHERE account_id = ? ORDER BY role LIMIT 8`).all(accountId);
  }
  findBinding(accountId: string, role: AiRole): AiRoleBinding | null {
    return this.database.prepare<[string, string], AiRoleBinding>(`SELECT ${bindingColumns} FROM ai_gateway_role_bindings WHERE account_id = ? AND role = ?`).get(accountId, role) ?? null;
  }
  saveBinding(b: AiRoleBinding, expectedRevision: number, now: string): boolean {
    if (expectedRevision === 0) return this.database.prepare(`INSERT INTO ai_gateway_role_bindings (account_id, role, profile_id, revision, updated_at)
      VALUES (?, ?, ?, 1, ?) ON CONFLICT(account_id, role) DO NOTHING`).run(b.accountId, b.role, b.profileId, now).changes === 1;
    return this.database.prepare(`UPDATE ai_gateway_role_bindings SET profile_id = ?, revision = ?, updated_at = ? WHERE account_id = ? AND role = ? AND revision = ?`)
      .run(b.profileId, b.revision, now, b.accountId, b.role, expectedRevision).changes === 1;
  }
  clearProfileBindings(accountId: string, profileId: string, now: string): void {
    this.database.prepare("UPDATE ai_gateway_role_bindings SET profile_id = NULL, revision = revision + 1, updated_at = ? WHERE account_id = ? AND profile_id = ?")
      .run(now, accountId, profileId);
  }
  findCredential(accountId: string, profileId: string): AiCredentialRecord | null {
    const registry=this.registry;
    if(registry){const model=registry.model(accountId,profileId);return model?registry.credential(accountId,model.providerId,profileId):null;}
    return this.database.prepare<[string, string], AiCredentialRecord>(`SELECT handle, account_id AS accountId, profile_id AS profileId,
      credential_revision AS credentialRevision, origin, key_version AS keyVersion, nonce, ciphertext, tag
      FROM ai_gateway_credentials WHERE account_id = ? AND profile_id = ?`).get(accountId, profileId) ?? null;
  }
  replaceCredential(c: AiCredentialRecord): void {
    const registry=this.registry;if(registry){
      if((c.credentialSubjectId??c.profileId)!==this.credentialSubjectId(c.accountId,c.profileId))throw new Error("credential subject mismatch");
      registry.replaceCredential(c);return;
    }
    this.database.prepare(`INSERT INTO ai_gateway_credentials (handle, account_id, profile_id, credential_revision, origin, key_version, nonce, ciphertext, tag)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(account_id, profile_id) DO UPDATE SET handle = excluded.handle,
      credential_revision = excluded.credential_revision, origin = excluded.origin, key_version = excluded.key_version,
      nonce = excluded.nonce, ciphertext = excluded.ciphertext, tag = excluded.tag`)
      .run(c.handle, c.accountId, c.profileId, c.credentialRevision, c.origin, c.keyVersion, c.nonce, c.ciphertext, c.tag);
  }
  deleteCredential(accountId: string, profileId: string): void {
    const registry=this.registry;if(registry){registry.deleteCredential(accountId,this.credentialSubjectId(accountId,profileId));return;}
    this.database.prepare("DELETE FROM ai_gateway_credentials WHERE account_id = ? AND profile_id = ?").run(accountId, profileId);
  }
}
