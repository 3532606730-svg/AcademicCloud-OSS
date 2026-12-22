import { randomUUID } from "node:crypto";
import type { Persistence } from "../persistence/contracts.js";
import type { AiProfileConfig, AiRole } from "./contracts.js";
import { AiProfileInputError, normalizeAiProfile } from "./profile-policy.js";
import { ServerAiCredentialVault, validateAiSecret } from "./credential-vault.js";
import { AI_PROFILE_LIMIT, AiGatewayError, aiIdentifier, aiRevision, exactAiInput, type AiGatewayRepository, type AiProfileRecord } from "./model.js";
import { AI_ROLES, type AiBindingInput, type AiBindingView, type AiCredentialReplaceInput, type AiProfileCreateInput,
  type AiProfileUpdateInput, type AiProfileView, type AiRevisionInput, type AiSettingsSnapshot } from "./public-contracts.js";
import type { AiProbeSettingsReader } from "./probe-contracts.js";
import type { AiExecutionSettingsReader } from "./execution-contracts.js";

function config(input: unknown): AiProfileConfig {
  try { return normalizeAiProfile(input); }
  catch (error) { if (error instanceof AiProfileInputError) throw new AiGatewayError("invalid_input"); throw error; }
}
function enabled(value: unknown): boolean {
  if (typeof value !== "boolean") throw new AiGatewayError("invalid_input");
  return value;
}
function publicProfile(p: AiProfileRecord): AiProfileView {
  return { id: p.id, label: p.label, protocol: p.protocol, execution: p.execution, baseUrl: p.baseUrl, modelId: p.modelId,
    thinkingControl: p.thinkingControl ?? null,
    enabled: p.enabled, revision: p.revision, credentialRevision: p.credentialRevision,
    credential: { custody: p.credentialStatus === "configured" ? "server_vault" : null, status: p.credentialStatus },
    createdAt: p.createdAt, updatedAt: p.updatedAt, archivedAt: p.archivedAt };
}

export class AiGatewayService {
  private readonly vault: ServerAiCredentialVault;
  constructor(private readonly persistence: Persistence, private readonly repository: AiGatewayRepository,
    vault?: ServerAiCredentialVault, private readonly now: () => Date = () => new Date(), private readonly newId: () => string = randomUUID,
    private readonly probes?: AiProbeSettingsReader, private readonly execution?: AiExecutionSettingsReader) {
    this.vault = vault ?? new ServerAiCredentialVault(persistence, repository);
  }
  private requireAccount(accountId: string): void {
    const account = this.persistence.repositories.accounts.findById(aiIdentifier(accountId));
    if (!account || account.state !== "active") throw new AiGatewayError("not_found");
  }
  private requireProfile(accountId: string, id: string, expected: AiRevisionInput): AiProfileRecord {
    this.requireAccount(accountId);
    const profile = this.repository.findProfile(accountId, aiIdentifier(id));
    if (!profile) throw new AiGatewayError("not_found");
    if (profile.revision !== aiRevision(expected.revision, 1) || profile.credentialRevision !== aiRevision(expected.credentialRevision)) throw new AiGatewayError("concurrent_change");
    return profile;
  }
  private save(profile: AiProfileRecord, expected: AiRevisionInput): void {
    if (!this.repository.saveProfile(profile, expected)) throw new AiGatewayError("concurrent_change");
  }
  private snapshot(accountId: string): AiSettingsSnapshot {
    const profiles = this.repository.listProfiles(accountId);
    if (profiles.length > AI_PROFILE_LIMIT) throw new AiGatewayError("profile_limit");
    const saved = this.repository.listBindings(accountId);
    return { profiles: profiles.map(publicProfile), bindings: AI_ROLES.map((role) => {
      const binding = saved.find((item) => item.role === role);
      return { role, profileId: binding?.profileId ?? null, revision: binding?.revision ?? 0 };
    }), vaultAvailable: this.vault.available, ...(this.probes ? { probes: this.probes.settingsView(accountId) } : {}),
      ...(this.execution ? { execution: this.execution.executionSettingsView(accountId) } : {}) };
  }
  settings(accountId: string): AiSettingsSnapshot {
    return this.persistence.runInTransaction(() => { this.requireAccount(accountId); return this.snapshot(accountId); });
  }
  createProfile(accountId: string, input: AiProfileCreateInput): AiProfileView {
    return this.persistence.runInTransaction(() => {
      this.requireAccount(accountId);
      exactAiInput(input, ["config", "enabled"]);
      const normalized = config(input.config);
      const isEnabled = enabled(input.enabled);
      if (this.repository.countProfiles(accountId) >= AI_PROFILE_LIMIT) throw new AiGatewayError("profile_limit");
      const now = this.now().toISOString();
      const profile: AiProfileRecord = { ...normalized, id: aiIdentifier(this.newId()), accountId, enabled: isEnabled, revision: 1, credentialRevision: 0,
        credentialStatus: "missing", createdAt: now, updatedAt: now, archivedAt: null };
      this.repository.createProfile(profile);
      return publicProfile(profile);
    });
  }
  updateProfile(accountId: string, id: string, input: AiProfileUpdateInput): AiProfileView {
    return this.persistence.runInTransaction(() => {
      exactAiInput(input, ["config", "enabled", "revision", "credentialRevision"]);
      const previous = this.requireProfile(accountId, id, input);
      if (previous.archivedAt !== null) throw new AiGatewayError("invalid_state");
      const normalized = config(input.config);
      const isEnabled = enabled(input.enabled);
      if (previous.label === normalized.label && previous.protocol === normalized.protocol && previous.execution === normalized.execution
        && previous.baseUrl === normalized.baseUrl && previous.modelId === normalized.modelId
        && (previous.thinkingControl ?? null) === normalized.thinkingControl && previous.enabled === isEnabled) return publicProfile(previous);
      const identityChanged = previous.protocol !== normalized.protocol || previous.execution !== normalized.execution
        || new URL(previous.baseUrl).origin !== new URL(normalized.baseUrl).origin;
      const profile: AiProfileRecord = { ...previous, ...normalized, enabled: isEnabled, revision: aiRevision(previous.revision, 1) + 1,
        credentialRevision: previous.credentialRevision + +identityChanged, credentialStatus: identityChanged ? "revoked" : previous.credentialStatus,
        updatedAt: this.now().toISOString() };
      if (identityChanged) { aiRevision(previous.credentialRevision); this.repository.deleteCredential(accountId, id); }
      this.save(profile, input);
      return publicProfile(profile);
    });
  }
  replaceCredential(accountId: string, id: string, input: AiCredentialReplaceInput): AiProfileView {
    return this.persistence.runInTransaction(() => {
      exactAiInput(input, ["revision", "credentialRevision", "secret"]);
      const previous = this.requireProfile(accountId, id, input);
      if (previous.archivedAt !== null || previous.execution !== "cloud") throw new AiGatewayError("invalid_state");
      validateAiSecret(input.secret);
      const profile: AiProfileRecord = { ...previous, credentialRevision: aiRevision(previous.credentialRevision) + 1,
        credentialStatus: "configured", updatedAt: this.now().toISOString() };
      const credential = this.vault.seal({ accountId, profileId: id, credentialRevision: profile.credentialRevision,
        credentialSubjectId:this.repository.credentialSubjectId(accountId,id),
        origin: new URL(profile.baseUrl).origin, handle: aiIdentifier(this.newId()) }, input.secret);
      this.save(profile, input);
      this.repository.replaceCredential(credential);
      return publicProfile(profile);
    });
  }
  revokeCredential(accountId: string, id: string, input: AiRevisionInput): AiProfileView {
    return this.persistence.runInTransaction(() => {
      exactAiInput(input, ["revision", "credentialRevision"]);
      const previous = this.requireProfile(accountId, id, input);
      if (previous.credentialStatus === "revoked") return publicProfile(previous);
      const profile: AiProfileRecord = { ...previous, credentialRevision: aiRevision(previous.credentialRevision) + 1,
        credentialStatus: "revoked", updatedAt: this.now().toISOString() };
      this.save(profile, input);
      this.repository.deleteCredential(accountId, id);
      return publicProfile(profile);
    });
  }
  archiveProfile(accountId: string, id: string, input: AiRevisionInput): AiSettingsSnapshot {
    return this.persistence.runInTransaction(() => {
      exactAiInput(input, ["revision", "credentialRevision"]);
      const previous = this.requireProfile(accountId, id, input);
      if (previous.archivedAt !== null) return this.snapshot(accountId);
      const now = this.now().toISOString();
      this.save({ ...previous, enabled: false, archivedAt: now, revision: aiRevision(previous.revision, 1) + 1,
        credentialRevision: aiRevision(previous.credentialRevision) + 1, credentialStatus: "revoked", updatedAt: now }, input);
      this.repository.deleteCredential(accountId, id);
      this.repository.clearProfileBindings(accountId, id, now);
      return this.snapshot(accountId);
    });
  }
  restoreProfile(accountId: string, id: string, input: AiRevisionInput): AiSettingsSnapshot {
    return this.persistence.runInTransaction(() => {
      exactAiInput(input, ["revision", "credentialRevision"]);
      const previous = this.requireProfile(accountId, id, input);
      if (previous.archivedAt === null) return this.snapshot(accountId);
      this.save({ ...previous, enabled: false, archivedAt: null, revision: aiRevision(previous.revision, 1) + 1,
        credentialStatus: "revoked", updatedAt: this.now().toISOString() }, input);
      return this.snapshot(accountId);
    });
  }
  bindRole(accountId: string, role: AiRole, input: AiBindingInput): AiBindingView {
    return this.persistence.runInTransaction(() => {
      this.requireAccount(accountId);
      if (!AI_ROLES.includes(role)) throw new AiGatewayError("invalid_input");
      exactAiInput(input, ["profileId", "revision"]);
      const expectedRevision = aiRevision(input.revision);
      const previous = this.repository.findBinding(accountId, role);
      if ((previous?.revision ?? 0) !== expectedRevision) throw new AiGatewayError("concurrent_change");
      const profileId = input.profileId === null ? null : aiIdentifier(input.profileId);
      if (profileId !== null) {
        const profile = this.repository.findProfile(accountId, profileId);
        if (!profile) throw new AiGatewayError("not_found");
        if (!profile.enabled || profile.archivedAt !== null) throw new AiGatewayError("invalid_state");
      }
      if (previous && previous.profileId === profileId) return { role, profileId, revision: previous.revision };
      const binding = { accountId, role, profileId, revision: expectedRevision + 1 };
      if (!this.repository.saveBinding(binding, expectedRevision, this.now().toISOString())) throw new AiGatewayError("concurrent_change");
      return { role, profileId, revision: binding.revision };
    });
  }
}
