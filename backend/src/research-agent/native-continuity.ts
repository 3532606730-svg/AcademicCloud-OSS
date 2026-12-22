import { createHash, randomUUID } from "node:crypto";
import { SqliteModelProviderRepository } from "../model-providers/repository.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { AgentRunState, CoreExecutionContext, SourceReadReceipt } from "./contracts.js";
import { ResearchModelStepRepository } from "./model-step-repository.js";
import { providerDigest, providerFail, providerId, providerInteger, providerJson, providerObject, providerString,
  PROVIDER_STEP_LIMITS, type ResearchNativeCodecState, type ResearchProviderAuthority } from "./provider-model.js";
import type { ResearchAgentStore } from "./store.js";

const MAX_NATIVE_BYTES = 65_536;
const MAX_RUN_NATIVE_BYTES = 262_144;
const SHA256 = /^[0-9a-f]{64}$/u;
const hashText = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

export interface ResearchNativeHistory {
  /** Private conversation revision frozen by Core at run creation. */
  revision: number;
  /** Zero-based index of the originating assistant message. */
  position: number;
  /** Canonical Core-hydrated history prefix through that message. */
  digest: string;
}
interface NativeRow {
  handle: string;
  account_id: string;
  run_id: string;
  step_id: string;
  call_id: string;
  binding_digest: string;
  evidence_digest: string;
  history_revision: number;
  history_position: number;
  history_digest: string;
  native_state: string;
}
type NativeBindingRow = Pick<NativeRow, "step_id" | "call_id" | "binding_digest" | "evidence_digest" |
  "history_revision" | "history_position" | "history_digest">;
type NativeProtocol = "google_gemini" | "openai_responses";
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function checkedHistory(history: ResearchNativeHistory): ResearchNativeHistory {
  providerObject(history, ["revision", "position", "digest"]);
  providerInteger(history.revision, 1, Number.MAX_SAFE_INTEGER);
  providerInteger(history.position, 0, PROVIDER_STEP_LIMITS.messages - 1);
  if (typeof history.digest !== "string" || !SHA256.test(history.digest)) providerFail("invalid_input");
  return { ...history };
}

function validateCodecState(protocol: NativeProtocol, state: ResearchNativeCodecState) {
  try {
    providerObject(state, ["callId", "nativeState"]);
    providerId(state.callId);
    providerString(state.nativeState, MAX_NATIVE_BYTES);
    if (Buffer.byteLength(state.nativeState) > MAX_NATIVE_BYTES) providerFail("invalid_provider_output");
    const items: unknown = JSON.parse(state.nativeState);
    if (!Array.isArray(items) || !items.length || items.length > PROVIDER_STEP_LIMITS.parts) providerFail("invalid_provider_output");
    providerJson(items, MAX_NATIVE_BYTES);

    if (protocol === "google_gemini") {
      const part: unknown = items.at(-1);
      providerObject(part, ["functionCall", "thoughtSignature"]);
      providerString(part.thoughtSignature, 16_384);
      if (!part.thoughtSignature.trim()
        || ["skip_thought_signature_validator", "context_engineering_is_the_way_to_go"].includes(part.thoughtSignature)) {
        providerFail("invalid_provider_output");
      }
      providerObject(part.functionCall, ["id", "name", "args"]);
      if (part.functionCall.id !== state.callId || !isObject(part.functionCall.args)) providerFail("invalid_provider_output");
      const text = items.slice(0, -1).map(item => {
        providerObject(item,["text"],["thoughtSignature"]);
        providerString(item.text,16_384,item.thoughtSignature !== undefined);
        if (item.thoughtSignature !== undefined) {
          providerString(item.thoughtSignature,16_384);
          if (!item.thoughtSignature.trim() || ["skip_thought_signature_validator","context_engineering_is_the_way_to_go"].includes(item.thoughtSignature)) providerFail("invalid_provider_output");
        }
        return item.text;
      }).join("");
      return { name: part.functionCall.name, args: part.functionCall.args, text };
    }

    // Storage supports the bounded encrypted reasoning/function-call shape.
    // An independently qualified codec still controls protocol execution.
    const call: unknown = items.at(-1);
    if (!isObject(call) || call.type !== "function_call" || call.call_id !== state.callId || typeof call.arguments !== "string") {
      providerFail("invalid_provider_output");
    }
    let reasoning = false;
    const text = items.slice(0, -1).map((item: unknown) => {
      if (isObject(item) && item.type === "reasoning") {
        providerString(item.encrypted_content, MAX_NATIVE_BYTES);
        reasoning = true;
        return "";
      }
      if (!isObject(item) || item.type !== "message" || item.role !== "assistant" || !Array.isArray(item.content)) {
        providerFail("invalid_provider_output");
      }
      return item.content.map((part: unknown) => {
        if (!isObject(part) || part.type !== "output_text" || typeof part.text !== "string") providerFail("invalid_provider_output");
        return part.text;
      }).join("");
    }).join("");
    if (!reasoning) providerFail("invalid_provider_output");
    const args: unknown = JSON.parse(call.arguments);
    if (!isObject(args)) providerFail("invalid_provider_output");
    providerJson(args, MAX_NATIVE_BYTES);
    return { name: call.name, args, text };
  } catch {
    providerFail("invalid_provider_output");
  }
}

/** Account-private continuity storage for the Core provider service. The
 * service selects handles from persisted lineage and supplies freshly hydrated
 * history. No browser, tool or SDK callback may invoke this store directly. */
export class ResearchNativeContinuityStore {
  private readonly models: SqliteModelProviderRepository;
  private readonly steps: ResearchModelStepRepository;

  constructor(private readonly database: SqliteDatabase, private readonly store: ResearchAgentStore) {
    this.models = new SqliteModelProviderRepository(database);
    this.steps = new ResearchModelStepRepository(database);
  }

  private conversationRevision(run: AgentRunState): number {
    const envelope = run.envelope;
    const current = this.database.prepare<[string, string], { revision: number }>(
      "SELECT revision FROM research_agent_conversations WHERE account_id=? AND id=?").get(envelope.accountId, envelope.conversationId);
    if (current?.revision !== envelope.conversationRevision) providerFail("context_conflict");
    return current.revision;
  }

  /** Synchronous history fence for the caller's final Core dispatch, finish
   * and saved-result replay transactions. */
  assertConversation(context: CoreExecutionContext): void {
    this.store.inRunTransaction(context, run => { this.conversationRevision(run); });
  }

  private binding(context: CoreExecutionContext, run: AgentRunState, stepId: string, history: ResearchNativeHistory) {
    const accountId = context.authenticatedAccountId, envelope = run.envelope;
    const origin = this.steps.find(accountId, context.runId, stepId);
    if (!origin || origin.state !== "completed" || (origin.dialect !== "google_gemini" && origin.dialect !== "openai_responses")) {
      providerFail("not_found_or_forbidden");
    }
    const resolved = this.models.resolveExecutionModel(accountId, origin.profile_id);
    const frozen = envelope.provider;
    if (!resolved || origin.profile_id !== frozen.profileId || origin.profile_revision !== frozen.profileRevision
      || origin.credential_revision !== frozen.credentialRevision || origin.approval_revision !== frozen.usageApprovalRevision
      || origin.model_id !== frozen.model || origin.dialect !== String(frozen.dialect)) providerFail("source_changed");
    const { provider, model } = resolved;
    if (!model.effectiveEnabled || provider.execution !== "cloud" || provider.credentialStatus !== "configured"
      || provider.protocol !== origin.dialect || model.executionRevision !== origin.profile_revision
      || model.remoteModelId !== origin.model_id || provider.credentialRevision !== origin.credential_revision) providerFail("source_changed");
    const credential = this.database.prepare<[string, string], { handle: string; revision: number; origin: string; key_version: string }>(
      "SELECT handle,credential_revision AS revision,origin,key_version FROM ai_model_provider_credentials WHERE account_id=? AND provider_id=?")
      .get(accountId, provider.id);
    if (!credential || credential.revision !== origin.credential_revision || credential.origin !== new URL(provider.baseUrl).origin) {
      providerFail("source_changed");
    }
    if (history.revision !== this.conversationRevision(run)) providerFail("context_conflict");

    const ids: unknown = JSON.parse(origin.evidence_receipt_ids_json);
    if (!Array.isArray(ids) || ids.length > PROVIDER_STEP_LIMITS.receipts || new Set(ids).size !== ids.length) providerFail("source_changed");
    const receipts = ids.map(id => { providerId(id); return this.store.getReceipt(context, id); });
    const bindingDigest = providerDigest({
      envelope, origin: { stepId, attemptId: origin.attempt_id, request: origin.request_digest,
        epoch: origin.lease_epoch, codec: origin.codec_version, accounting: origin.token_bound_revision },
      provider: { id: provider.id, revision: provider.revision, protocol: provider.protocol, baseUrl: provider.baseUrl },
      model: { id: model.id, revision: model.revision, executionRevision: model.executionRevision, remoteId: model.remoteModelId },
      credential: { revision: credential.revision, fingerprint: providerDigest(credential) }, approval: origin.approval_revision,
    });
    return { origin, receipts, bindingDigest, evidenceDigest: providerDigest(receipts) };
  }

  /** Insert immediately after the originating step's successful finish in its
   * outer Core transaction. A thrown error rolls back both completion and state. */
  record(context: CoreExecutionContext, input: {
    stepId: string; attemptId: string; history: ResearchNativeHistory; state: ResearchNativeCodecState;
  }): string {
    if (!this.database.inTransaction) providerFail("context_conflict");
    providerId(input.stepId);
    providerId(input.attemptId);
    const history = checkedHistory(input.history);
    return this.store.inRunTransaction(context, run => {
      const binding = this.binding(context, run, input.stepId, history);
      const { origin } = binding;
      if (origin.attempt_id !== input.attemptId || origin.lease_epoch !== context.leaseEpoch) providerFail("lease_lost");
      const state = input.state, projection = validateCodecState(origin.dialect as NativeProtocol, state);
      const events = this.steps.output(context.authenticatedAccountId, context.runId, input.stepId);
      const terminal = events?.at(-1), calls = events?.filter(event => event.kind === "tool_call");
      const text = events?.flatMap(event => event.kind === "text_delta" ? [event.text] : []).join("");
      if (origin.tool_calls !== 1 || calls?.length !== 1 || calls[0]!.callId !== state.callId || calls[0]!.name !== projection.name
        || providerDigest(calls[0]!.input) !== providerDigest(projection.args) || text !== projection.text
        || terminal?.kind !== "finish" || terminal.reason !== "tool_calls" || terminal.continuationId !== null) {
        providerFail("invalid_provider_output");
      }
      const previous = this.database.prepare<[string, string, string, string, number], NativeRow>(
        `SELECT * FROM research_agent_native_continuity WHERE account_id=? AND run_id=? AND (step_id=? OR call_id=? OR history_position=?)`)
        .all(context.authenticatedAccountId, context.runId, input.stepId, state.callId, history.position);
      if (previous.length) {
        const row = previous[0]!;
        if (previous.length !== 1 || row.step_id !== input.stepId || row.call_id !== state.callId || row.native_state !== state.nativeState
          || row.binding_digest !== binding.bindingDigest || row.evidence_digest !== binding.evidenceDigest
          || row.history_revision !== history.revision || row.history_position !== history.position || row.history_digest !== history.digest) {
          providerFail("idempotency_conflict");
        }
        return row.handle;
      }
      const used = this.database.prepare<[string], { bytes: number }>(
        "SELECT coalesce(sum(length(CAST(native_state AS BLOB))),0) AS bytes FROM research_agent_native_continuity WHERE run_id=?")
        .get(context.runId)!.bytes;
      if (used + Buffer.byteLength(state.nativeState) > MAX_RUN_NATIVE_BYTES) providerFail("budget_exhausted");
      const handle = randomUUID();
      this.database.prepare(`INSERT INTO research_agent_native_continuity(handle,account_id,run_id,step_id,call_id,binding_digest,evidence_digest,
        history_revision,history_position,history_digest,native_state) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
        handle, context.authenticatedAccountId, context.runId, input.stepId, state.callId, binding.bindingDigest,
        binding.evidenceDigest, history.revision, history.position, history.digest, state.nativeState);
      return handle;
    });
  }

  /** Opaque handles remain in the Core service. A historical call ID is only
   * a lookup key, and conveys neither native state nor replay authority. */
  findHandle(context: CoreExecutionContext, callId: string): string | null {
    providerId(callId);
    return this.store.inRunTransaction(context, () => this.database.prepare<[string, string, string], { handle: string }>(
      `SELECT handle FROM research_agent_native_continuity JOIN research_agent_model_steps USING(account_id,run_id,step_id)
      WHERE account_id=? AND run_id=? AND call_id=? AND state='completed'`)
      .get(context.authenticatedAccountId, context.runId, callId)?.handle ?? null);
  }

  /** Admission compares this count with the distinct resolved historical calls
   * so dropping an entire signed turn cannot turn a continuation into a reset. */
  countForRun(context: CoreExecutionContext): number {
    return this.store.inRunTransaction(context, () => this.database.prepare<[string, string], { count: number }>(
      `SELECT count(*) AS count FROM research_agent_native_continuity JOIN research_agent_model_steps USING(account_id,run_id,step_id)
      WHERE account_id=? AND run_id=? AND state='completed'`).get(context.authenticatedAccountId, context.runId)!.count);
  }

  async resolve(context: CoreExecutionContext, input: { handle: string; codecVersion: string; history: ResearchNativeHistory },
    revalidateEvidence: ResearchProviderAuthority["revalidateEvidence"]): Promise<ResearchNativeCodecState> {
    const { handle, codecVersion } = input;
    providerId(handle);
    providerString(codecVersion, 128);
    const history = checkedHistory(input.history);
    const scope = [context.authenticatedAccountId, context.runId, handle] as const;
    const snapshot = <T>(use: (row: NativeBindingRow, receipts: SourceReadReceipt[]) => T) =>
      this.store.inRunTransaction(context, run => {
        const row = this.database.prepare<[string, string, string], NativeBindingRow>(
          `SELECT step_id,call_id,history_revision,history_position,history_digest,binding_digest,evidence_digest
            FROM research_agent_native_continuity WHERE account_id=? AND run_id=? AND handle=?`).get(...scope);
        if (!row) providerFail("not_found_or_forbidden");
        if (row.history_revision !== history.revision || row.history_position !== history.position || row.history_digest !== history.digest) {
          providerFail("context_conflict");
        }
        const binding = this.binding(context, run, row.step_id, history);
        if (binding.bindingDigest !== row.binding_digest || binding.evidenceDigest !== row.evidence_digest
          || binding.origin.codec_version !== codecVersion) providerFail("source_changed");
        return use(row, binding.receipts);
      });
    const originReceipts = snapshot((_row, receipts) => receipts);
    if (originReceipts.length) {
      if (typeof revalidateEvidence !== "function") providerFail("capability_unavailable");
      const reads = await revalidateEvidence(context, originReceipts.map(receipt => receipt.id));
      if (!Array.isArray(reads) || reads.length !== originReceipts.length) providerFail("source_changed");
      const receipts = new Map(originReceipts.map(receipt => [receipt.id, receipt]));
      for (const read of reads) {
        const receipt = receipts.get(read?.evidenceId);
        if (!receipt || !read.receipt || providerDigest(read.receipt) !== providerDigest(receipt)
          || typeof read.text !== "string" || read.text.length > receipt.contentBytes
          || Buffer.byteLength(read.text) !== receipt.contentBytes || hashText(read.text) !== receipt.contentSha256) providerFail("source_changed");
        receipts.delete(receipt.id);
      }
    }
    return snapshot(row => {
      const opaque = this.database.prepare<[string, string, string], { nativeState: string }>(
        "SELECT native_state AS nativeState FROM research_agent_native_continuity WHERE account_id=? AND run_id=? AND handle=?")
        .get(...scope);
      if (!opaque) providerFail("not_found_or_forbidden");
      return { callId: row.call_id, nativeState: opaque.nativeState };
    });
  }
}
