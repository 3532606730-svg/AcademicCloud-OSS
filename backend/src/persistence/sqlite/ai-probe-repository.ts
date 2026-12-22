import type { AiProbeAttemptRecord, AiProbeObservationRecord, AiProbeRepository } from "../../ai-gateway/probe-model.js";
import { parseAiProbeProof } from "../../ai-gateway/probe-proof.js";
import type { SqliteDatabase } from "./database.js";

const attemptColumns = `id, account_id AS accountId, profile_id AS profileId, capability, profile_revision AS profileRevision,
  credential_revision AS credentialRevision, adapter_version AS adapterVersion, thinking_control AS thinkingControl, max_output_tokens AS maxOutputTokens,
  quoted_at AS quotedAt, consent_expires_at AS consentExpiresAt, consented_at AS consentedAt, deadline_at AS deadlineAt,
  dispatched_at AS dispatchedAt, finished_at AS finishedAt, state, outcome, reason_code AS reasonCode, input_tokens AS inputTokens, output_tokens AS outputTokens, proof_json AS proofJson`;
const observationColumns = `account_id AS accountId, profile_id AS profileId, capability, thinking_control AS thinkingControl,
  profile_revision AS profileRevision, credential_revision AS credentialRevision, adapter_version AS adapterVersion, attempt_id AS attemptId, status,
  reason_code AS reasonCode, checked_at AS checkedAt, expires_at AS expiresAt, proof_json AS proofJson`;
type StoredAttempt = Omit<AiProbeAttemptRecord, "price" | "proof"> & { proofJson: string | null };
type StoredObservation = Omit<AiProbeObservationRecord, "evidence" | "proof"> & { proofJson: string | null };
function decodeProof(value: string | null) {
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > 512) return null;
  try { return parseAiProbeProof(JSON.parse(value)); } catch { return null; }
}
function encodeProof(value: unknown): string | null {
  const proof = parseAiProbeProof(value);
  return proof ? JSON.stringify(proof) : null;
}
const attempt = ({ proofJson, ...row }: StoredAttempt): AiProbeAttemptRecord => ({ ...row, price: "unknown", proof: decodeProof(proofJson) });

export class SqliteAiProbeRepository implements AiProbeRepository {
  constructor(private readonly database: SqliteDatabase) {}
  findAttempt(accountId: string, profileId: string, id: string): AiProbeAttemptRecord | null {
    const row = this.database.prepare<[string, string, string], StoredAttempt>(`SELECT ${attemptColumns} FROM ai_gateway_probe_attempts WHERE account_id = ? AND profile_id = ? AND id = ? AND thinking_control != 'legacy_unrecorded'`).get(accountId, profileId, id);
    return row ? attempt(row) : null;
  }
  createAttempt(a: AiProbeAttemptRecord): void {
    this.database.prepare(`INSERT INTO ai_gateway_probe_attempts (id, account_id, profile_id, capability, profile_revision, credential_revision,
      adapter_version, thinking_control, max_output_tokens, quoted_at, consent_expires_at, consented_at, deadline_at, dispatched_at, finished_at, state, outcome, reason_code, input_tokens, output_tokens, proof_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(a.id, a.accountId, a.profileId, a.capability, a.profileRevision, a.credentialRevision,
      a.adapterVersion, a.thinkingControl, a.maxOutputTokens, a.quotedAt, a.consentExpiresAt, a.consentedAt, a.deadlineAt, a.dispatchedAt, a.finishedAt, a.state, a.outcome, a.reasonCode, a.inputTokens, a.outputTokens, encodeProof(a.proof));
  }
  transition(a: AiProbeAttemptRecord, expectedState: AiProbeAttemptRecord["state"]): boolean {
    return this.database.prepare(`UPDATE ai_gateway_probe_attempts SET consented_at = ?, deadline_at = ?, dispatched_at = ?, finished_at = ?,
      state = ?, outcome = ?, reason_code = ?, input_tokens = ?, output_tokens = ?, proof_json = ? WHERE account_id = ? AND profile_id = ? AND id = ? AND state = ?`)
      .run(a.consentedAt, a.deadlineAt, a.dispatchedAt, a.finishedAt, a.state, a.outcome, a.reasonCode, a.inputTokens, a.outputTokens, encodeProof(a.proof),
        a.accountId, a.profileId, a.id, expectedState).changes === 1;
  }
  recoverExpired(accountId: string | undefined, now: string): void {
    this.database.prepare(`UPDATE ai_gateway_probe_attempts SET state = 'interrupted', reason_code = 'interrupted', finished_at = ?
      WHERE state = 'pending' AND deadline_at <= ?${accountId === undefined ? "" : " AND account_id = ?"}`).run(now, now, ...(accountId === undefined ? [] : [accountId]));
  }
  makeRoom(accountId: string, now: string): boolean {
    this.database.prepare("DELETE FROM ai_gateway_probe_attempts WHERE account_id = ? AND state = 'quoted' AND consent_expires_at <= ?").run(accountId, now);
    const count = this.database.prepare<[string], { total: number }>("SELECT count(*) AS total FROM ai_gateway_probe_attempts WHERE account_id = ?").get(accountId)!.total;
    if (count >= 1024) this.database.prepare(`DELETE FROM ai_gateway_probe_attempts WHERE account_id = ? AND id IN (
      SELECT a.id FROM ai_gateway_probe_attempts a WHERE a.account_id = ? AND a.state NOT IN ('quoted', 'pending')
      AND NOT EXISTS (SELECT 1 FROM ai_gateway_capability_observations o WHERE o.account_id = a.account_id AND o.attempt_id = a.id)
      ORDER BY a.quoted_at, a.id LIMIT ?)`).run(accountId, accountId, count - 1023);
    return this.database.prepare<[string], { total: number }>("SELECT count(*) AS total FROM ai_gateway_probe_attempts WHERE account_id = ?").get(accountId)!.total < 1024;
  }
  countQuotes(accountId: string): number {
    return this.database.prepare<[string], { total: number }>("SELECT count(*) AS total FROM ai_gateway_probe_attempts WHERE account_id = ? AND state = 'quoted'").get(accountId)!.total;
  }
  countPending(accountId?: string): number {
    const statement = this.database.prepare<unknown[], { total: number }>(`SELECT count(*) AS total FROM ai_gateway_probe_attempts WHERE state = 'pending'${accountId === undefined ? "" : " AND account_id = ?"}`);
    return statement.get(...(accountId === undefined ? [] : [accountId]))!.total;
  }
  observations(accountId: string, profileId?: string): AiProbeObservationRecord[] {
    const rows = profileId === undefined
      ? this.database.prepare<[string], StoredObservation>(`SELECT ${observationColumns} FROM ai_gateway_capability_observations WHERE account_id = ? ORDER BY profile_id, capability, thinking_control LIMIT 801`)
        .all(accountId)
      : this.database.prepare<[string,string],StoredObservation>(`SELECT ${observationColumns}
          FROM ai_gateway_capability_observations WHERE account_id=? AND profile_id=? ORDER BY capability, thinking_control LIMIT 64`).all(accountId,profileId);
    return rows.map(({ proofJson, ...row }) => ({ ...row, evidence: "probe", proof: decodeProof(proofJson) }));
  }
  recentAttempts(accountId: string): AiProbeAttemptRecord[] {
    return this.database.prepare<[string], StoredAttempt>(`SELECT ${attemptColumns} FROM ai_gateway_probe_attempts WHERE account_id = ? AND state != 'quoted' AND thinking_control != 'legacy_unrecorded' ORDER BY quoted_at DESC, id DESC LIMIT 20`).all(accountId).map(attempt);
  }
  saveObservation(o: AiProbeObservationRecord): void {
    this.database.prepare(`INSERT INTO ai_gateway_capability_observations (account_id, profile_id, capability, thinking_control, profile_revision, credential_revision, adapter_version,
      attempt_id, status, reason_code, checked_at, expires_at, proof_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, profile_id, capability, thinking_control) DO UPDATE SET profile_revision = excluded.profile_revision, credential_revision = excluded.credential_revision,
      adapter_version = excluded.adapter_version, attempt_id = excluded.attempt_id, status = excluded.status, reason_code = excluded.reason_code,
      checked_at = excluded.checked_at, expires_at = excluded.expires_at, proof_json = excluded.proof_json`).run(o.accountId, o.profileId, o.capability, o.thinkingControl, o.profileRevision, o.credentialRevision, o.adapterVersion,
        o.attemptId, o.status, o.reasonCode, o.checkedAt, o.expiresAt, encodeProof(o.proof));
  }
}
