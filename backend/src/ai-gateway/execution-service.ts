import { randomUUID } from "node:crypto";
import type { SqliteModelProviderRepository } from "../model-providers/repository.js";
import type { Persistence } from "../persistence/contracts.js";
import { aiDialect, anthropicThinkingSupported, isOfficialDeepSeekFlash, type AiCredentialVault, type AiDialect, type AiRole } from "./contracts.js";
import { AiGatewayError, aiIdentifier, aiRevision, exactAiInput, type AiGatewayRepository, type AiProfileRecord } from "./model.js";
import type { AiProbeRepository } from "./probe-model.js";
import { hasAiProbeSupportProof } from "./probe-proof.js";
import { AI_ACTION_DEFINITIONS, AI_RESEARCH_DEFINITION } from "./execution-actions.js";
import { AI_ACTIONS, AI_PRESET_LIMITS, AI_PRESET_ROLES, type AiActionLanguage, type AiActionProfileSummary, type AiActionUnavailable, type AiActionView, type AiActionsView, type AiApprovalInput, type AiApprovalRevokeInput, type AiApprovalView, type AiExecutionSettingsReader, type AiExecutionSettingsView, type AiPresetInput, type AiPresetUpdateInput, type AiPresetView, type AiPresetsView, AI_ASK_PREFERENCES_LIMITS, type AiAskPreferencesInput, type AiAskPreferencesView, type AiRunView, type AiUsageView } from "./execution-contracts.js";
import type { AiApprovalRecord, AiExecutionRepository, AiPresetRecord, AiRunRecord } from "./execution-model.js";

/** An action that cannot run now; nothing was sent and no receipt exists. */
export class AiExecutionUnavailableError extends Error {
  constructor(readonly code: AiActionUnavailable) { super(code); this.name = "AiExecutionUnavailableError"; }
}
type Vault = AiCredentialVault & { readonly available: boolean };
type Route =
  | { ok: true; device: false; profile: AiProfileRecord; approval: AiApprovalRecord; resolvedRole: AiRole; streaming: boolean; runsLeft: number }
  /** Runs in the user's browser against its own local server; Core neither sends nor records anything. */
  | { ok: true; device: true; profile: AiProfileRecord; resolvedRole: AiRole; approval: null }
  | { ok: false; reason: AiActionUnavailable; profile: AiProfileRecord | null; resolvedRole: AiRole | null; approval: AiApprovalRecord | null };
/** Local models cost nothing per run, so the browser uses a fixed, generous cap instead of an approval. */
export const AI_LOCAL_MAX_OUTPUT_TOKENS = 2048;

const DAY_MS = 86_400_000;
const USAGE_WINDOW_MS = 30 * DAY_MS;
/** Every cloud protocol runs through Core: the OpenAI-compatible form or the Anthropic Messages API. */
const cloud = (p: AiProfileRecord) => p.execution === "cloud";
const summary = (p: AiProfileRecord): AiActionProfileSummary => ({ id: p.id, label: p.label, origin: new URL(p.baseUrl).origin, modelId: p.modelId });
const runView = ({ accountId: _a, profileRevision: _p, credentialRevision: _c, adapterVersion: _v, deadlineAt: _d, ...view }: AiRunRecord): AiRunView => view;
const presetView = ({ accountId: _a, ...view }: AiPresetRecord): AiPresetView => view;
function presetText(value: unknown, max: number, multiline: boolean): string {
  if (typeof value !== "string") throw new AiGatewayError("invalid_input");
  const text = value.normalize("NFC").trim();
  if (!text || text.length > max || (multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u : /[\u0000-\u001f\u007f]/u).test(text)) throw new AiGatewayError("invalid_input");
  return text;
}
type ApprovalSubject = Pick<AiProfileRecord,"id" | "revision" | "credentialRevision" | "archivedAt" | "execution" | "credentialStatus">;
function approvalView(a: AiApprovalRecord, profile: ApprovalSubject | null): AiApprovalView {
  return { profileId: a.profileId, profileRevision: a.profileRevision, credentialRevision: a.credentialRevision, maxOutputTokens: a.maxOutputTokens,
    dailyRunLimit: a.dailyRunLimit, revision: a.revision, approvedAt: a.approvedAt, revokedAt: a.revokedAt,
    valid: !!profile && a.revokedAt === null && profile.archivedAt === null && a.profileRevision === profile.revision && a.credentialRevision === profile.credentialRevision };
}

/** Action availability, account approvals, saved prompts and usage history. */
export class AiExecutionService implements AiExecutionSettingsReader {
  constructor(private readonly persistence: Persistence, private readonly gateway: AiGatewayRepository, private readonly vault: Vault,
    private readonly probes: AiProbeRepository, private readonly executions: AiExecutionRepository,
    private readonly probeAdapterVersions: Readonly<Record<AiDialect, string>>,
    private readonly now: () => Date = () => new Date(), private readonly newId: () => string = randomUUID,
    private readonly providerModels?: Pick<SqliteModelProviderRepository,"resolveExecutionModel">) {}

  private account(accountId: string): void {
    const account = this.persistence.repositories.accounts.findById(aiIdentifier(accountId));
    if (!account || account.state !== "active") throw new AiGatewayError("not_found");
  }
  private resolve(accountId: string, role: AiRole, now: Date, plainDialogue = false): Route {
    const bindings = this.gateway.listBindings(accountId);
    const own = bindings.find((binding) => binding.role === role)?.profileId ?? null;
    const fallback = bindings.find((binding) => binding.role === "default")?.profileId ?? null;
    const resolvedRole: AiRole | null = own ? role : fallback ? "default" : null;
    const profileId = own ?? fallback;
    const none = { profile: null, resolvedRole, approval: null };
    if (!profileId) return { ok: false, reason: "not_configured", ...none };
    const profile = this.gateway.findProfile(accountId, profileId);
    if (!profile) return { ok: false, reason: "not_configured", ...none };
    const approval = this.executions.findApproval(accountId, profile.id);
    const fail = (reason: AiActionUnavailable): Route => ({ ok: false, reason, profile, resolvedRole, approval });
    if (profile.archivedAt !== null || !profile.enabled) return fail("disabled");
    if (aiDialect(profile.protocol) === "anthropic" && !anthropicThinkingSupported(profile.modelId, profile.thinkingControl)) return fail("capability_unsupported");
    if(profile.modelPolicy?.capabilities.chat==="disabled")return fail("capability_unsupported");
    if (profile.execution === "member_device") return { ok: true, device: true, profile, resolvedRole: resolvedRole!, approval: null };
    if (!cloud(profile) || profile.credentialStatus !== "configured") return fail("profile_unsupported");
    if (!this.vault.available) return fail("vault_unavailable");
    if (!approval || !approvalView(approval, profile).valid) return fail("approval_required");
    const timestamp = now.toISOString();
    const observations = this.probes.observations(accountId);
    const evidence = (capability: "chat" | "stream") => observations.find((o) => o.profileId === profile.id && o.capability === capability
      && o.profileRevision === profile.revision && o.credentialRevision === profile.credentialRevision && o.adapterVersion === this.probeAdapterVersions[aiDialect(profile.protocol)]
      && o.expiresAt > timestamp && (o.status !== "supported" || hasAiProbeSupportProof(capability, o.proof)));
    const qualifiedFlash = isOfficialDeepSeekFlash(aiDialect(profile.protocol), profile.baseUrl, profile.modelId)
      && (profile.thinkingControl == null || profile.thinkingControl === "thinking_disabled");
    if (!qualifiedFlash && !plainDialogue) {
      const chat = evidence("chat");
      if (!chat) return fail("capability_untested");
      if (chat.status === "unsupported") return fail("capability_unsupported");
      if (chat.status === "temporary_failure") return fail("temporary_failure");
    }
    const used = this.executions.countRunsSince(accountId, profile.id, new Date(now.getTime() - DAY_MS).toISOString());
    if (used >= approval.dailyRunLimit) return fail("daily_limit");
    return { ok: true, device: false, profile, approval:{...approval,maxOutputTokens:Math.min(approval.maxOutputTokens,profile.modelPolicy?.maxOutputTokens??4096)},
      resolvedRole: resolvedRole!, streaming: profile.modelPolicy?.capabilities.stream!=="disabled"&&evidence("stream")?.status === "supported", runsLeft: approval.dailyRunLimit - used };
  }

  actions(accountId: string): AiActionsView {
    return this.persistence.runInTransaction(() => {
      this.account(accountId);
      const now = this.now(), preferences = this.preferences(accountId);
      const view = (role: AiRole, instructions: Record<AiActionLanguage, string>, plainDialogue = false): Omit<AiActionView, "id"> => {
        const route = this.resolve(accountId, role, now, plainDialogue);
        const approval = route.approval && route.profile && approvalView(route.approval, route.profile).valid ? route.approval : null;
        const local = route.ok && route.device ? { endpoint: route.profile.baseUrl, modelId: route.profile.modelId,
          maxOutputTokens:Math.min(AI_LOCAL_MAX_OUTPUT_TOKENS,route.profile.modelPolicy?.maxOutputTokens??AI_LOCAL_MAX_OUTPUT_TOKENS),instructions,
          ...(route.profile.modelPolicy?.capabilities.stream==="disabled"?{streaming:false}:{}) } : null;
        return { role, resolvedRole: route.resolvedRole, available: route.ok, reason: route.ok ? null : route.reason,
          profile: route.profile ? summary(route.profile) : null, streaming: route.ok && (route.device ? route.profile.modelPolicy?.capabilities.stream!=="disabled" : route.streaming),
          maxOutputTokens: local?.maxOutputTokens ?? approval?.maxOutputTokens ?? null,
          runsLeftToday: route.ok ? (route.device ? null : route.runsLeft) : route.reason === "daily_limit" ? 0 : null,
          execution: route.profile?.execution ?? null, local };
      };
      return {
        actions: AI_ACTIONS.map((id): AiActionView => {
          const definition = AI_ACTION_DEFINITIONS[id];
          return { id, ...view(definition.role, { "zh-CN": definition.instruction("zh-CN"), en: definition.instruction("en") }) };
        }),
        presets: this.executions.listPresets(accountId).filter((preset) => preset.archivedAt === null)
          .map((preset) => ({ id: "preset" as const, presetId: preset.id, label: preset.label, ...view(preset.role, { "zh-CN": preset.instruction, en: preset.instruction }) })),
        research: { id: "research" as const, ...view(AI_RESEARCH_DEFINITION.role,
          { "zh-CN": AI_RESEARCH_DEFINITION.instruction("zh-CN", preferences), en: AI_RESEARCH_DEFINITION.instruction("en", preferences) }, true) },
      };
    });
  }

  private nativeApprovalSubject(accountId: string, modelId: string): ApprovalSubject | null {
    const resolved = this.providerModels?.resolveExecutionModel(accountId,modelId);
    if (!resolved) return null;
    const { provider,model } = resolved;
    if (provider.protocol !== "openai_responses" && provider.protocol !== "google_gemini") return null;
    return { id:model.id,revision:model.executionRevision,credentialRevision:provider.credentialRevision,
      execution:provider.execution,archivedAt:model.archivedAt ?? provider.archivedAt,credentialStatus:provider.credentialStatus };
  }

  executionSettingsView(accountId: string): AiExecutionSettingsView {
    const profiles = new Map(this.gateway.listProfiles(accountId).map((p) => [p.id, p]));
    return { approvals: this.executions.listApprovals(accountId).map((a) => approvalView(a, profiles.get(a.profileId) ?? this.nativeApprovalSubject(accountId,a.profileId))) };
  }

  approve(accountId: string, profileId: string, input: AiApprovalInput): AiApprovalView {
    exactAiInput(input, ["revision", "credentialRevision", "approvalRevision", "maxOutputTokens", "dailyRunLimit"]);
    const maxOutputTokens = aiRevision(input.maxOutputTokens, 64), dailyRunLimit = aiRevision(input.dailyRunLimit, 1), expected = aiRevision(input.approvalRevision);
    if (maxOutputTokens > 4096 || dailyRunLimit > 500) throw new AiGatewayError("invalid_input");
    return this.persistence.runInTransaction(() => {
      this.account(accountId);
      const id = aiIdentifier(profileId);
      const profile = this.gateway.findProfile(accountId,id) ?? this.nativeApprovalSubject(accountId,id);
      if (!profile) throw new AiGatewayError("not_found");
      if (profile.revision !== aiRevision(input.revision, 1) || profile.credentialRevision !== aiRevision(input.credentialRevision)) throw new AiGatewayError("concurrent_change");
      if (profile.archivedAt !== null || profile.execution !== "cloud" || profile.credentialStatus !== "configured") throw new AiGatewayError("invalid_state");
      const existing = this.executions.findApproval(accountId, profile.id);
      if ((existing?.revision ?? 0) !== expected) throw new AiGatewayError("concurrent_change");
      const record: AiApprovalRecord = { accountId, profileId: profile.id, profileRevision: profile.revision, credentialRevision: profile.credentialRevision,
        maxOutputTokens, dailyRunLimit, revision: expected + 1, approvedAt: this.now().toISOString(), revokedAt: null };
      if (!this.executions.saveApproval(record, expected)) throw new AiGatewayError("concurrent_change");
      return approvalView(record, profile);
    });
  }

  revokeApproval(accountId: string, profileId: string, input: AiApprovalRevokeInput): AiApprovalView {
    exactAiInput(input, ["approvalRevision"]);
    const expected = aiRevision(input.approvalRevision, 1);
    return this.persistence.runInTransaction(() => {
      this.account(accountId);
      const id = aiIdentifier(profileId);
      const profile = this.gateway.findProfile(accountId,id) ?? this.nativeApprovalSubject(accountId,id);
      const existing = profile ? this.executions.findApproval(accountId, profile.id) : null;
      if (!profile || !existing) throw new AiGatewayError("not_found");
      if (existing.revision !== expected) throw new AiGatewayError("concurrent_change");
      if (existing.revokedAt !== null) return approvalView(existing, profile);
      const record = { ...existing, revision: expected + 1, revokedAt: this.now().toISOString() };
      if (!this.executions.saveApproval(record, expected)) throw new AiGatewayError("concurrent_change");
      return approvalView(record, profile);
    });
  }

  presets(accountId: string): AiPresetsView {
    return this.persistence.runInTransaction(() => { this.account(accountId); return { presets: this.executions.listPresets(accountId).map(presetView) }; });
  }

  private presetInput(input: unknown, fields: readonly string[]): AiPresetInput {
    exactAiInput(input, fields);
    if (!(AI_PRESET_ROLES as readonly unknown[]).includes(input.role)) throw new AiGatewayError("invalid_input");
    return { label: presetText(input.label, AI_PRESET_LIMITS.label, false), instruction: presetText(input.instruction, AI_PRESET_LIMITS.instruction, true),
      role: input.role as AiPresetInput["role"] };
  }

  createPreset(accountId: string, input: AiPresetInput): AiPresetView {
    const values = this.presetInput(input, ["label", "instruction", "role"]);
    return this.persistence.runInTransaction(() => {
      this.account(accountId);
      const existing = this.executions.listPresets(accountId);
      if (existing.filter((preset) => preset.archivedAt === null).length >= AI_PRESET_LIMITS.active || existing.length >= 100) throw new AiGatewayError("preset_limit");
      const timestamp = this.now().toISOString();
      const record: AiPresetRecord = { accountId, id: aiIdentifier(this.newId()), ...values, revision: 1, createdAt: timestamp, updatedAt: timestamp, archivedAt: null };
      this.executions.createPreset(record);
      return presetView(record);
    });
  }

  private changePreset(accountId: string, id: string, revision: unknown, change: (preset: AiPresetRecord) => Partial<AiPresetRecord>): AiPresetView {
    const expected = aiRevision(revision, 1);
    return this.persistence.runInTransaction(() => {
      this.account(accountId);
      const preset = this.executions.findPreset(accountId, aiIdentifier(id));
      if (!preset) throw new AiGatewayError("not_found");
      if (preset.revision !== expected) throw new AiGatewayError("concurrent_change");
      const record: AiPresetRecord = { ...preset, ...change(preset), revision: expected + 1, updatedAt: this.now().toISOString() };
      if (!this.executions.savePreset(record, expected)) throw new AiGatewayError("concurrent_change");
      return presetView(record);
    });
  }

  /** A member's private 问答偏好 (ADR-061): `{ text: "", revision: 0 }` until the first save. */
  askPreferences(accountId: string): AiAskPreferencesView {
    return this.persistence.runInTransaction(() => {
      this.account(accountId);
      const record = this.executions.findAskPreferences(accountId);
      return { text: record?.text ?? "", revision: record?.revision ?? 0 };
    });
  }

  /** Compare-and-set on the revision; NFC, trimmed, up to 1,000 characters, line breaks and tabs only. An empty text clears them. */
  updateAskPreferences(accountId: string, input: AiAskPreferencesInput): AiAskPreferencesView {
    exactAiInput(input, ["text", "revision"]);
    if (typeof input.text !== "string") throw new AiGatewayError("invalid_input");
    const text = input.text.normalize("NFC").trim(), expected = aiRevision(input.revision);
    if (text.length > AI_ASK_PREFERENCES_LIMITS.textChars || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) throw new AiGatewayError("invalid_input");
    return this.persistence.runInTransaction(() => {
      this.account(accountId);
      if ((this.executions.findAskPreferences(accountId)?.revision ?? 0) !== expected) throw new AiGatewayError("concurrent_change");
      const record = { accountId, text, revision: expected + 1, updatedAt: this.now().toISOString() };
      if (!this.executions.saveAskPreferences(record, expected)) throw new AiGatewayError("concurrent_change");
      return { text: record.text, revision: record.revision };
    });
  }

  /** Read inside the caller's transaction, when a run is described or the catalog is built. */
  private preferences(accountId: string): string {
    return this.executions.findAskPreferences(accountId)?.text ?? "";
  }

  updatePreset(accountId: string, id: string, input: AiPresetUpdateInput): AiPresetView {
    const values = this.presetInput(input, ["label", "instruction", "role", "revision"]);
    return this.changePreset(accountId, id, input.revision, (preset) => {
      if (preset.archivedAt !== null) throw new AiGatewayError("invalid_state");
      return values;
    });
  }

  archivePreset(accountId: string, id: string, input: { revision: number }): AiPresetView {
    exactAiInput(input, ["revision"]);
    return this.changePreset(accountId, id, input.revision, (preset) => {
      if (preset.archivedAt !== null) throw new AiGatewayError("invalid_state");
      return { archivedAt: this.now().toISOString() };
    });
  }

  restorePreset(accountId: string, id: string, input: { revision: number }): AiPresetView {
    exactAiInput(input, ["revision"]);
    return this.changePreset(accountId, id, input.revision, (preset) => {
      if (preset.archivedAt === null) throw new AiGatewayError("invalid_state");
      if (this.executions.listPresets(accountId).filter((item) => item.archivedAt === null).length >= AI_PRESET_LIMITS.active) throw new AiGatewayError("preset_limit");
      return { archivedAt: null };
    });
  }

  usage(accountId: string): AiUsageView {
    return this.persistence.runInTransaction(() => {
      this.account(accountId);
      const now = this.now();
      this.executions.recoverExpired(now.toISOString());
      const since = new Date(now.getTime() - USAGE_WINDOW_MS).toISOString();
      return { since, totals: this.executions.totalsSince(accountId, since), recentRuns: this.executions.recentRuns(accountId, 50).map(runView) };
    });
  }
}
