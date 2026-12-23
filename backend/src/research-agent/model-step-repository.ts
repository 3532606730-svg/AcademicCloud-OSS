import type { AiAgentDialect } from "../ai-gateway/agent-ports.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { AgentErrorCode, ProviderEvent } from "./contracts.js";

export interface ResearchModelStepRecord {
  run_id: string; step_id: string; account_id: string; profile_id: string; profile_revision: number; credential_revision: number; approval_revision: number;
  lease_epoch: number; attempt_id: string; request_digest: string; codec_version: string; token_bound_revision: string;
  dialect: AiAgentDialect; model_id: string; streaming: number; input_reservation: number; output_reservation: number;
  context_window_tokens?: number | null;
  input_tokens: number | null; output_tokens: number | null; tool_calls: number;
  state: "reserved" | "dispatched" | "completed" | "failed" | "outcome_unknown"; reason_code: AgentErrorCode | null;
  /** A bounded, provider-neutral token for why a settled step failed (migration 065); never a message, body or key. */
  provider_error_code: string | null;
  evidence_receipt_ids_json: string; started_at: string; deadline_at: string | null; dispatched_at: string | null; finished_at: string | null;
}
/** Low-level synchronous ledger. Service/store own authentication and the shared
 * immediate SQLite admission transaction; this helper issues no permissions. */
export class ResearchModelStepRepository {
  constructor(private readonly database: SqliteDatabase) {}
  find(accountId: string, runId: string, stepId: string): ResearchModelStepRecord | null {
    return this.database.prepare<[string,string,string],ResearchModelStepRecord>("SELECT * FROM research_agent_model_steps WHERE account_id=? AND run_id=? AND step_id=?")
      .get(accountId,runId,stepId) ?? null;
  }
  /** A new lease ends the requests an earlier one left open, for example when the app was closed. Sent requests keep their full hold. */
  retire(accountId: string, runId: string, epoch: number, now: string) {
    this.database.prepare(`UPDATE research_agent_model_steps SET
      state=CASE WHEN state='reserved' THEN 'failed' ELSE 'outcome_unknown' END,
      reason_code='outcome_unknown', finished_at=?,
      input_tokens=CASE WHEN state='reserved' THEN 0 ELSE NULL END,
      output_tokens=CASE WHEN state='reserved' THEN 0 ELSE NULL END
      WHERE account_id=? AND run_id=? AND lease_epoch<?
      AND (state='dispatched' OR (state='reserved' AND dispatched_at IS NULL))`)
      .run(now,accountId,runId,epoch);
  }
  /** An attempt that cost nothing is not a step. A lost reply to a delegated reading keeps its full hold, but nothing waits for it. */
  usage(accountId: string, runId: string, activeLeaseEpoch?: number, siblingAttempts?: ReadonlySet<string>): { steps: number; input: number; output: number; tools: number; unresolved: number } {
    const epoch = activeLeaseEpoch ?? null;
    return this.database.prepare<[string, number | null, number | null, string, string],{ steps: number; input: number; output: number; tools: number; unresolved: number }>(`SELECT
      coalesce(sum(CASE WHEN state='failed' AND input_tokens=0 AND output_tokens=0 THEN 0 ELSE 1 END),0) AS steps,
      coalesce(sum(CASE WHEN state='outcome_unknown' THEN max(coalesce(input_tokens,input_reservation),input_reservation) ELSE coalesce(input_tokens,input_reservation) END),0) AS input,
      coalesce(sum(CASE WHEN state='outcome_unknown' THEN max(coalesce(output_tokens,output_reservation),output_reservation) ELSE coalesce(output_tokens,output_reservation) END),0) AS output,
      coalesce(sum(tool_calls),0) AS tools,
      coalesce(sum(CASE WHEN (state IN ('reserved','dispatched') AND attempt_id NOT IN (SELECT value FROM json_each(?))) OR (state='outcome_unknown' AND step_id NOT GLOB 'investigate-*' AND (? IS NULL OR lease_epoch>=?)) THEN 1 ELSE 0 END),0) AS unresolved
      FROM research_agent_model_steps WHERE account_id=? AND run_id=?`).get(JSON.stringify([...(siblingAttempts ?? [])]), epoch, epoch, accountId, runId)!;
  }
  reserve(r: ResearchModelStepRecord, branch = 0): void {
    // Omit default values so older ledgers can still reserve steps without these features.
    const columns: string[] = [], values: number[] = [];
    if (branch !== 0) { columns.push("research_branch"); values.push(branch); }
    if (r.context_window_tokens != null) { columns.push("context_window_tokens"); values.push(r.context_window_tokens); }
    this.database.prepare(`INSERT INTO research_agent_model_steps(run_id,step_id,account_id,profile_id,profile_revision,credential_revision,approval_revision,
      lease_epoch,attempt_id,request_digest,codec_version,token_bound_revision,dialect,model_id,streaming,input_reservation,output_reservation,
      input_tokens,output_tokens,tool_calls,state,reason_code,evidence_receipt_ids_json,started_at,deadline_at,dispatched_at,finished_at${columns.length ? "," + columns.join(",") : ""})
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?${",?".repeat(values.length)})`).run(r.run_id,r.step_id,r.account_id,r.profile_id,r.profile_revision,r.credential_revision,r.approval_revision,
        r.lease_epoch,r.attempt_id,r.request_digest,r.codec_version,r.token_bound_revision,r.dialect,r.model_id,r.streaming,r.input_reservation,r.output_reservation,
        r.input_tokens,r.output_tokens,r.tool_calls,r.state,r.reason_code,r.evidence_receipt_ids_json,r.started_at,r.deadline_at,r.dispatched_at,r.finished_at,...values);
  }
  dispatch(r: ResearchModelStepRecord, now: string): boolean {
    return this.database.prepare("UPDATE research_agent_model_steps SET state='dispatched',dispatched_at=? WHERE account_id=? AND run_id=? AND step_id=? AND attempt_id=? AND state='reserved'")
      .run(now,r.account_id,r.run_id,r.step_id,r.attempt_id).changes === 1;
  }
  finish(r: ResearchModelStepRecord, outcome: { state: "completed" | "failed" | "outcome_unknown"; reason: AgentErrorCode | null; input: number | null;
    output: number | null; tools: number; now: string; providerError?: string | null }, events?: readonly ProviderEvent[]): boolean {
    const changed = this.database.prepare(`UPDATE research_agent_model_steps SET state=?,reason_code=?,input_tokens=?,output_tokens=?,tool_calls=?,finished_at=?,provider_error_code=?
      WHERE account_id=? AND run_id=? AND step_id=? AND attempt_id=? AND state IN ('reserved','dispatched')`).run(outcome.state,outcome.reason,outcome.input,outcome.output,outcome.tools,
        outcome.now,outcome.providerError ?? null,r.account_id,r.run_id,r.step_id,r.attempt_id).changes === 1;
    if (changed && events) this.database.prepare("INSERT INTO research_agent_model_step_outputs VALUES(?,?,?,?)").run(r.run_id,r.step_id,r.account_id,JSON.stringify(events));
    return changed;
  }
  output(accountId: string, runId: string, stepId: string): ProviderEvent[] | null {
    const row = this.database.prepare<[string,string,string],{ output_json: string }>("SELECT output_json FROM research_agent_model_step_outputs WHERE account_id=? AND run_id=? AND step_id=?")
      .get(accountId,runId,stepId);
    return row ? JSON.parse(row.output_json) as ProviderEvent[] : null;
  }
  /** Every tool call of a run as the model wrote it. */
  calls(accountId: string, runId: string): Map<string, Extract<ProviderEvent, {kind:"tool_call"}>> {
    const rows = this.database.prepare<[string,string],{ event: string }>(`SELECT part.value AS event
      FROM research_agent_model_step_outputs AS output,json_each(output.output_json) AS part
      WHERE output.account_id=? AND output.run_id=? AND json_extract(part.value,'$.kind')='tool_call'`).all(accountId,runId);
    return new Map(rows.map(row => JSON.parse(row.event) as Extract<ProviderEvent, {kind:"tool_call"}>).map(event => [event.callId, event]));
  }
  callIds(accountId: string, runId: string): Set<string> {
    const rows = this.database.prepare<[string,string],{ id: string }>(`SELECT json_extract(part.value,'$.callId') AS id
      FROM research_agent_model_step_outputs AS output,json_each(output.output_json) AS part
      WHERE output.account_id=? AND output.run_id=? AND json_extract(part.value,'$.kind')='tool_call'`).all(accountId,runId);
    return new Set(rows.map(row=>row.id));
  }
  latestError(accountId: string, runId: string): {
    stepId: string;
    state: ResearchModelStepRecord["state"];
    reasonCode: AgentErrorCode | null;
    providerErrorCode: string | null;
  } | null {
    const row = this.database.prepare<[string, string], {
      step_id: string;
      state: ResearchModelStepRecord["state"];
      reason_code: AgentErrorCode | null;
      provider_error_code: string | null;
    }>(`SELECT step_id, state, reason_code, provider_error_code
      FROM research_agent_model_steps
      WHERE account_id=? AND run_id=? AND state IN ('failed', 'outcome_unknown')
      ORDER BY rowid DESC LIMIT 1`).get(accountId, runId);
    if (!row) return null;
    return {
      stepId: row.step_id,
      state: row.state,
      reasonCode: row.reason_code,
      providerErrorCode: row.provider_error_code,
    };
  }
}
