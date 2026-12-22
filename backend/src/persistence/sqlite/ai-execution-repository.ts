import { AI_RUN_HISTORY_LIMIT, type AiApprovalRecord, type AiAskPreferencesRecord, type AiExecutionRepository, type AiPresetRecord, type AiRunRecord } from "../../ai-gateway/execution-model.js";
import type { AiUsageTotals } from "../../ai-gateway/execution-contracts.js";
import type { SqliteDatabase } from "./database.js";

const approvalColumns = `account_id AS accountId, profile_id AS profileId, profile_revision AS profileRevision, credential_revision AS credentialRevision,
  max_output_tokens AS maxOutputTokens, daily_run_limit AS dailyRunLimit, revision, approved_at AS approvedAt, revoked_at AS revokedAt`;
const runColumns = `id, account_id AS accountId, profile_id AS profileId, profile_revision AS profileRevision, credential_revision AS credentialRevision,
  adapter_version AS adapterVersion, model_id AS modelId, action, preset_id AS presetId, preset_revision AS presetRevision, role, max_output_tokens AS maxOutputTokens, input_chars AS inputChars, streamed,
  started_at AS startedAt, deadline_at AS deadlineAt, finished_at AS finishedAt, state, reason_code AS reasonCode, finish,
  input_tokens AS inputTokens, output_tokens AS outputTokens, output_chars AS outputChars`;
type StoredRun = Omit<AiRunRecord, "streamed"> & { streamed: number };
const run = ({ streamed, ...row }: StoredRun): AiRunRecord => ({ ...row, streamed: streamed === 1 });
const presetColumns = `account_id AS accountId, id, label, instruction, role, revision, created_at AS createdAt, updated_at AS updatedAt, archived_at AS archivedAt`;

export class SqliteAiExecutionRepository implements AiExecutionRepository {
  constructor(private readonly database: SqliteDatabase) {}
  findApproval(accountId: string, profileId: string): AiApprovalRecord | null {
    return this.database.prepare<[string, string], AiApprovalRecord>(`SELECT ${approvalColumns} FROM ai_gateway_execution_approvals WHERE account_id = ? AND profile_id = ?`)
      .get(accountId, profileId) ?? null;
  }
  listApprovals(accountId: string): AiApprovalRecord[] {
    return this.database.prepare<[string], AiApprovalRecord>(`SELECT ${approvalColumns} FROM ai_gateway_execution_approvals WHERE account_id = ? ORDER BY profile_id LIMIT 101`).all(accountId);
  }
  saveApproval(a: AiApprovalRecord, expectedRevision: number): boolean {
    if (expectedRevision === 0) {
      return this.database.prepare(`INSERT INTO ai_gateway_execution_approvals (account_id, profile_id, profile_revision, credential_revision, max_output_tokens,
        daily_run_limit, revision, approved_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(account_id, profile_id) DO NOTHING`)
        .run(a.accountId, a.profileId, a.profileRevision, a.credentialRevision, a.maxOutputTokens, a.dailyRunLimit, a.revision, a.approvedAt, a.revokedAt).changes === 1;
    }
    return this.database.prepare(`UPDATE ai_gateway_execution_approvals SET profile_revision = ?, credential_revision = ?, max_output_tokens = ?, daily_run_limit = ?,
      revision = ?, approved_at = ?, revoked_at = ? WHERE account_id = ? AND profile_id = ? AND revision = ?`)
      .run(a.profileRevision, a.credentialRevision, a.maxOutputTokens, a.dailyRunLimit, a.revision, a.approvedAt, a.revokedAt, a.accountId, a.profileId, expectedRevision).changes === 1;
  }
  createRun(r: AiRunRecord): void {
    this.database.prepare(`INSERT INTO ai_gateway_execution_runs (id, account_id, profile_id, profile_revision, credential_revision, adapter_version, model_id,
      action, preset_id, preset_revision, role, max_output_tokens, input_chars, streamed, started_at, deadline_at, finished_at, state, reason_code, finish, input_tokens, output_tokens, output_chars)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(r.id, r.accountId, r.profileId, r.profileRevision, r.credentialRevision, r.adapterVersion,
      r.modelId, r.action, r.presetId, r.presetRevision, r.role, r.maxOutputTokens, r.inputChars, r.streamed ? 1 : 0, r.startedAt, r.deadlineAt, r.finishedAt, r.state, r.reasonCode, r.finish,
      r.inputTokens, r.outputTokens, r.outputChars);
  }
  finishRun(r: AiRunRecord): boolean {
    return this.database.prepare(`UPDATE ai_gateway_execution_runs SET finished_at = ?, state = ?, reason_code = ?, finish = ?, input_tokens = ?, output_tokens = ?,
      output_chars = ? WHERE account_id = ? AND id = ? AND state = 'pending'`).run(r.finishedAt, r.state, r.reasonCode, r.finish, r.inputTokens, r.outputTokens,
      r.outputChars, r.accountId, r.id).changes === 1;
  }
  findRun(accountId: string, id: string): AiRunRecord | null {
    const row = this.database.prepare<[string, string], StoredRun>(`SELECT ${runColumns} FROM ai_gateway_execution_runs WHERE account_id = ? AND id = ?`).get(accountId, id);
    return row ? run(row) : null;
  }
  recoverExpired(now: string): void {
    this.database.prepare(`UPDATE ai_gateway_execution_runs SET state = 'interrupted', reason_code = 'interrupted', finished_at = ?
      WHERE state = 'pending' AND deadline_at <= ?`).run(now, now);
  }
  makeRoom(accountId: string): void {
    const count = this.database.prepare<[string], { total: number }>("SELECT count(*) AS total FROM ai_gateway_execution_runs WHERE account_id = ?").get(accountId)!.total;
    if (count < AI_RUN_HISTORY_LIMIT) return;
    this.database.prepare(`DELETE FROM ai_gateway_execution_runs WHERE account_id = ? AND id IN (
      SELECT id FROM ai_gateway_execution_runs WHERE account_id = ? AND state != 'pending' ORDER BY started_at, id LIMIT ?)`)
      .run(accountId, accountId, count - AI_RUN_HISTORY_LIMIT + 1);
  }
  countRunsSince(accountId: string, profileId: string, since: string): number {
    const legacy = this.database.prepare<[string, string, string], { total: number }>(`SELECT count(*) AS total FROM ai_gateway_execution_runs
      WHERE account_id = ? AND profile_id = ? AND started_at > ?`).get(accountId, profileId, since)!.total;
    if (!this.database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='research_agent_model_steps'").get()) return legacy;
    return legacy + this.database.prepare<[string,string,string],{total:number}>(`SELECT count(*) AS total FROM research_agent_model_steps
      WHERE account_id=? AND profile_id=? AND started_at>?`).get(accountId,profileId,since)!.total;
  }
  recentRuns(accountId: string, limit: number): AiRunRecord[] {
    return this.database.prepare<[string, number], StoredRun>(`SELECT ${runColumns} FROM ai_gateway_execution_runs WHERE account_id = ? ORDER BY started_at DESC, id DESC LIMIT ?`)
      .all(accountId, limit).map(run);
  }
  totalsSince(accountId: string, since: string): AiUsageTotals[] {
    return this.database.prepare<[string, string], AiUsageTotals>(`SELECT profile_id AS profileId, count(*) AS runs, coalesce(sum(input_tokens), 0) AS inputTokens,
      coalesce(sum(output_tokens), 0) AS outputTokens FROM ai_gateway_execution_runs WHERE account_id = ? AND started_at > ? GROUP BY profile_id ORDER BY profile_id`)
      .all(accountId, since);
  }
  listPresets(accountId: string): AiPresetRecord[] {
    return this.database.prepare<[string], AiPresetRecord>(`SELECT ${presetColumns} FROM ai_gateway_presets WHERE account_id = ? ORDER BY created_at, id LIMIT 101`).all(accountId);
  }
  findPreset(accountId: string, id: string): AiPresetRecord | null {
    return this.database.prepare<[string, string], AiPresetRecord>(`SELECT ${presetColumns} FROM ai_gateway_presets WHERE account_id = ? AND id = ?`).get(accountId, id) ?? null;
  }
  createPreset(p: AiPresetRecord): void {
    this.database.prepare(`INSERT INTO ai_gateway_presets (account_id, id, label, instruction, role, revision, created_at, updated_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(p.accountId, p.id, p.label, p.instruction, p.role, p.revision, p.createdAt, p.updatedAt, p.archivedAt);
  }
  savePreset(p: AiPresetRecord, expectedRevision: number): boolean {
    return this.database.prepare(`UPDATE ai_gateway_presets SET label = ?, instruction = ?, role = ?, revision = ?, updated_at = ?, archived_at = ?
      WHERE account_id = ? AND id = ? AND revision = ?`).run(p.label, p.instruction, p.role, p.revision, p.updatedAt, p.archivedAt, p.accountId, p.id, expectedRevision).changes === 1;
  }
  findAskPreferences(accountId: string): AiAskPreferencesRecord | null {
    return this.database.prepare<[string], AiAskPreferencesRecord>(`SELECT account_id AS accountId, text, revision, updated_at AS updatedAt
      FROM ai_ask_preferences WHERE account_id = ?`).get(accountId) ?? null;
  }
  saveAskPreferences(p: AiAskPreferencesRecord, expectedRevision: number): boolean {
    if (expectedRevision === 0) {
      return this.database.prepare(`INSERT INTO ai_ask_preferences (account_id, text, revision, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(account_id) DO NOTHING`)
        .run(p.accountId, p.text, p.revision, p.updatedAt).changes === 1;
    }
    return this.database.prepare(`UPDATE ai_ask_preferences SET text = ?, revision = ?, updated_at = ? WHERE account_id = ? AND revision = ?`)
      .run(p.text, p.revision, p.updatedAt, p.accountId, expectedRevision).changes === 1;
  }
}
