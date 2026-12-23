import { randomBytes, randomUUID } from "node:crypto";
import type { ModelCapabilityDeclarations } from "../model-providers/contracts.js";
import { providerCredentialSource, type ProviderCredentialScope, type ProviderDiscoveryRepository } from "../model-providers/discovery-source.js";
import type { SqliteModelProviderRepository } from "../model-providers/repository.js";
import type { AiAgentConnectionScope, AiAgentDialect } from "./agent-ports.js";
import type { ServerAiCredentialVault } from "./credential-vault.js";
import type { Persistence } from "../persistence/contracts.js";
import { aiDialect, aiRequestThinkingSupported, aiThinkingEnables, type AiCredentialVault, type AiThinkingControl, type ApprovedAiTarget } from "./contracts.js";
import { AiConnectionError, isGeminiModelId } from "./connection-ports.js";
import { AiGatewayError, aiIdentifier, aiRevision, exactAiInput, type AiGatewayRepository } from "./model.js";
import { AI_OPERATIONS, type AiOperationAdmission } from "./operation-admission.js";
import { AI_PROBE_REASONS, AiProbeError, type AiProbeAttemptRecord, type AiProbeRepository } from "./probe-model.js";
import { AI_PROBE_CAPABILITIES, probeAllowance, AI_PROBE_THINKING_SCOPES, aiProbeThinkingControl, aiProbeThinkingScope, type AiProbeOutputTokens, type AiProbeAttemptView, type AiProbeConsentInput, type AiProbeConsentView,
  type AiProbeCapability, type AiProbeRunInput, type AiProbeRunView, type AiProbeSettingsView } from "./probe-contracts.js";
import type { AiNativeProbeAdapters, AiProbeAdapters, AiProbeEgressPort, AiProbeResult, ApprovedAiNativeProbeTarget } from "./probe-ports.js";
import { hasAiProbeSupportProof, parseAiProbeProof } from "./probe-proof.js";
import { AI_DIALECT_PROBES, AI_NATIVE_PROBE_CAPABILITIES, aiProbeTimeLimit } from "./probe-wire.js";
import { abortCheck, bounded } from "./abort.js";

/** Pass/fail results stay valid until a configuration, key or adapter change; temporary failures are retried soon. */
export const AI_PROBE_RESULT_LIFETIME_MS = 30 * 86_400_000;
export const AI_PROBE_TEMPORARY_LIFETIME_MS = 300_000;

type NativeDialect = "openai_responses" | "google_gemini";
function nativeDialect(value: string): value is NativeDialect { return value === "openai_responses" || value === "google_gemini"; }
type Source = AiAgentConnectionScope & {
  modelId: string; origin: string; handle: string; thinkingControl: AiThinkingControl | null;
  providerScope?: ProviderCredentialScope;
  policy: { capabilities: ModelCapabilityDeclarations; maxOutputTokens: number | null } | undefined;
};
export interface AiNativeProbeOptions {
  registry: ProviderDiscoveryRepository & Pick<SqliteModelProviderRepository,"resolveExecutionModel">;
  vault: Pick<ServerAiCredentialVault,"available" | "withProviderCredential">;
  adapters: AiNativeProbeAdapters;
}
type Vault = AiCredentialVault & { readonly available: boolean };
function attemptView({ accountId: _privateAccount, ...view }: AiProbeAttemptRecord): AiProbeAttemptView {
  return { ...view, proof: parseAiProbeProof(view.proof) };
}
const usageToken = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER ? value : null;
export { probeAllowance };
function safeResult(capability: AiProbeCapability, result: AiProbeResult, minimumStreamBatches: number, allowance: AiProbeOutputTokens): AiProbeResult {
  const proof = parseAiProbeProof(result?.proof);
  if (!result || !["supported", "unsupported", "temporary_failure"].includes(result.status)
    || (result.status === "supported" && result.reasonCode !== null)
    || (result.status === "unsupported" && result.reasonCode !== "probe_mismatch")
    || (result.reasonCode !== null && !AI_PROBE_REASONS.includes(result.reasonCode))
    || (result.proof != null && (!proof || proof.kind !== capability))
    || (result.reasonCode === "stream_not_observed" && (capability !== "stream" || result.status !== "temporary_failure"))) {
    return { status: "temporary_failure", reasonCode: "provider_response_invalid", inputTokens: null, outputTokens: null, proof: null };
  }
  if (result.outputTokens !== null && result.outputTokens > allowance) return { status: "temporary_failure", reasonCode: "provider_response_invalid",
    inputTokens: usageToken(result.inputTokens), outputTokens: usageToken(result.outputTokens), proof };
  if (result.status === "supported" && !hasAiProbeSupportProof(capability, proof, minimumStreamBatches)) {
    return { status: "temporary_failure", reasonCode: capability === "stream" && proof?.kind === "stream" ? "stream_not_observed" : "provider_response_invalid",
      inputTokens: usageToken(result.inputTokens), outputTokens: usageToken(result.outputTokens), proof };
  }
  return { status: result.status, reasonCode: result.reasonCode,
    inputTokens: usageToken(result.inputTokens), outputTokens: usageToken(result.outputTokens), proof };
}

export class AiProbeService {
  constructor(private readonly persistence: Persistence, private readonly gateway: AiGatewayRepository, private readonly vault: Vault,
    private readonly repository: AiProbeRepository, private readonly egress: AiProbeEgressPort, private readonly adapters: AiProbeAdapters,
    private readonly admission: AiOperationAdmission, private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = randomUUID, private readonly newNonce: () => string = () => randomBytes(12).toString("hex"),
    private readonly native?: AiNativeProbeOptions) {}

  private account(accountId: string) {
    const account = this.persistence.repositories.accounts.findById(aiIdentifier(accountId));
    if (!account || account.state !== "active") throw new AiGatewayError("not_found");
  }

  private nativeModel(accountId: string, profileId: string) {
    const resolved = this.native?.registry.resolveExecutionModel(accountId,profileId);
    if (!resolved || !nativeDialect(resolved.provider.protocol)) return null;
    return resolved;
  }

  private source(accountId: string, profileId: string, revisions: { profileRevision: number; credentialRevision: number }, original?: Source): Source {
    this.account(accountId);
    aiIdentifier(profileId);
    const p = this.gateway.findProfile(accountId,profileId);
    let source: Source;
    if (p) {
      if (p.revision !== aiRevision(revisions.profileRevision,1) || p.credentialRevision !== aiRevision(revisions.credentialRevision)) throw new AiGatewayError("concurrent_change");
      if (!p.enabled || p.archivedAt !== null || p.execution !== "cloud" || p.credentialStatus !== "configured") throw new AiGatewayError("invalid_state");
      const credential = this.gateway.findCredential(accountId,profileId), origin = new URL(p.baseUrl).origin;
      if (!credential || credential.credentialRevision !== p.credentialRevision || credential.origin !== origin) throw new AiGatewayError("invalid_state");
      if (!this.vault.available) throw new AiGatewayError("vault_unavailable");
      source = { accountId,profileId,profileRevision:p.revision,credentialRevision:p.credentialRevision,
        modelId:p.modelId,baseUrl:p.baseUrl,dialect:aiDialect(p.protocol),origin,handle:credential.handle,thinkingControl:p.thinkingControl ?? null,
        policy:p.modelPolicy };
    } else {
      const resolved = this.nativeModel(accountId,profileId);
      if (!resolved || !this.native) throw new AiGatewayError("not_found");
      const { provider,model } = resolved;
      if (model.executionRevision !== aiRevision(revisions.profileRevision,1) || provider.credentialRevision !== aiRevision(revisions.credentialRevision)) {
        throw new AiGatewayError("concurrent_change");
      }
      if (!model.effectiveEnabled || provider.execution !== "cloud" || provider.credentialStatus !== "configured" ||
        model.thinkingControl !== null ||
        (provider.protocol === "google_gemini" && !isGeminiModelId(model.remoteModelId))) throw new AiGatewayError("invalid_state");
      if (!this.native.vault.available) throw new AiGatewayError("vault_unavailable");
      const { scope,credential } = providerCredentialSource(this.persistence,this.native.registry,accountId,provider.id,
        { providerRevision:provider.revision,credentialRevision:provider.credentialRevision },original?.providerScope && { ...original.providerScope,handle:original.handle });
      source = { accountId,profileId,profileRevision:model.executionRevision,credentialRevision:provider.credentialRevision,
        modelId:model.remoteModelId,baseUrl:scope.baseUrl,dialect:scope.dialect,origin:scope.origin,handle:credential.handle,
        thinkingControl:null,providerScope:scope,policy:model };
    }
    if (original && (original.handle !== source.handle || original.origin !== source.origin || original.baseUrl !== source.baseUrl
      || original.modelId !== source.modelId || original.dialect !== source.dialect)) throw new AiGatewayError("concurrent_change");
    // The saved thinking shape is part of the profile revision compared above, so a shape change already fails there. A probe may
    // deliberately test a shape the profile does not save (ADR-073), so the shape itself is not drift.
    return source;
  }

  private version(dialect: AiAgentDialect): string | undefined {
    return nativeDialect(dialect)
      ? (this.egress.approveNativeProbe ? this.native?.adapters[dialect].version : undefined)
      : this.adapters[dialect].version;
  }

  /** Historical profiles have no policy. A named probe mode can differ from the saved mode. */
  private restriction({dialect,policy,baseUrl,modelId}: Pick<Source,"dialect" | "policy" | "baseUrl" | "modelId">,
    probe: Pick<AiProbeAttemptRecord,"capability" | "thinkingControl"> & { maxOutputTokens?: number }) {
    const control = aiProbeThinkingControl(probe.thinkingControl);
    const supported = nativeDialect(dialect)
      ? AI_NATIVE_PROBE_CAPABILITIES.some(candidate => candidate === probe.capability)
      : AI_DIALECT_PROBES[dialect].includes(probe.capability);
    if (!supported || policy?.capabilities[probe.capability] === "disabled"
      || !AI_PROBE_THINKING_SCOPES.includes(probe.thinkingControl) || !aiRequestThinkingSupported(dialect,baseUrl,modelId,control)
      || (dialect === "openai" && aiThinkingEnables(control) && !["chat","tools","stream","json"].includes(probe.capability))) return "invalid_input";
    const allowance = probeAllowance(control);
    if ((policy?.maxOutputTokens ?? allowance) < allowance
      || (probe.maxOutputTokens !== undefined && probe.maxOutputTokens !== allowance)) return "invalid_state";
    return null;
  }

  private withCredential<T>(source: Source, work: (secret: string) => Promise<T>): Promise<T> {
    if (!source.providerScope) return this.vault.withCredential(source,source.handle,work);
    if (!this.native) throw new AiGatewayError("invalid_state");
    return this.native.vault.withProviderCredential(this.native.registry,source.providerScope,source.handle,work);
  }
  private find(accountId: string, profileId: string, id: string) {
    this.account(accountId);
    if (!this.gateway.findProfile(accountId,aiIdentifier(profileId)) && !this.nativeModel(accountId,profileId)) throw new AiGatewayError("not_found");
    const attempt = this.repository.findAttempt(accountId, profileId, aiIdentifier(id));
    if (!attempt) throw new AiGatewayError("not_found");
    return attempt;
  }
  adapterVersions(): AiProbeSettingsView["adapterVersions"] {
    const adapterVersions: AiProbeSettingsView["adapterVersions"] = { openai:this.adapters.openai.version,anthropic:this.adapters.anthropic.version };
    for (const dialect of ["openai_responses","google_gemini"] as const) {
      const version = this.version(dialect);
      if (version) adapterVersions[dialect] = version;
    }
    return adapterVersions;
  }

  settingsView(accountId: string): AiProbeSettingsView {
    return this.persistence.runInTransaction(() => {
      this.account(accountId);
      const now = this.now().toISOString();
      this.repository.recoverExpired(accountId, now);
      const profiles = new Map(this.gateway.listProfiles(accountId).map((p) => [p.id, p]));
      const nativeModels = new Map<string, ReturnType<AiProbeService["nativeModel"]>>();
      const adapterVersions = this.adapterVersions();
      const observations = this.repository.observations(accountId);
      if (observations.length > 800) throw new AiProbeError("probe_limit");
      return { adapterVersions, observations:observations.map(({ accountId: _privateAccount, ...o }) => {
          const p = profiles.get(o.profileId);
          if (!p && !nativeModels.has(o.profileId)) nativeModels.set(o.profileId,this.nativeModel(accountId,o.profileId));
          const resolved = nativeModels.get(o.profileId);
          const proof = parseAiProbeProof(o.proof);
          const validProof = o.checkedAt <= now && o.expiresAt > now && (o.status !== "supported" || hasAiProbeSupportProof(o.capability,proof,resolved ? 2 : 1));
          let valid = false;
          if (p) {
            const dialect = aiDialect(p.protocol);
            valid = !this.restriction({ dialect,policy:p.modelPolicy,baseUrl:p.baseUrl,modelId:p.modelId },o) && p.enabled && p.archivedAt === null && p.execution === "cloud" && p.credentialStatus === "configured"
              && p.revision === o.profileRevision && p.credentialRevision === o.credentialRevision && o.adapterVersion === adapterVersions[dialect];
          } else if (resolved && nativeDialect(resolved.provider.protocol)) {
            const { provider,model } = resolved;
            const dialect = resolved.provider.protocol;
            valid = !this.restriction({ dialect,policy:model,baseUrl:provider.baseUrl,modelId:model.remoteModelId },o) && model.effectiveEnabled
              && provider.execution === "cloud" && provider.credentialStatus === "configured" && model.thinkingControl === null
              && (dialect !== "google_gemini" || isGeminiModelId(model.remoteModelId))
              && model.executionRevision === o.profileRevision && provider.credentialRevision === o.credentialRevision && o.adapterVersion === adapterVersions[dialect];
          }
          return { ...o,proof,valid:valid && validProof };
        }), recentAttempts: this.repository.recentAttempts(accountId).map(attemptView) };
    });
  }
  profileView(accountId: string, profileId: string): AiProbeSettingsView {
    return this.persistence.runInTransaction(() => {
      this.account(accountId);
      if (!this.gateway.findProfile(accountId,aiIdentifier(profileId)) && !this.nativeModel(accountId,profileId)) throw new AiGatewayError("not_found");
      const snapshot = this.settingsView(accountId);
      return { ...snapshot, observations: snapshot.observations.filter((o) => o.profileId === profileId),
        recentAttempts: snapshot.recentAttempts.filter((a) => a.profileId === profileId) };
    });
  }
  prepareConsent(accountId: string, profileId: string, input: AiProbeConsentInput): AiProbeConsentView {
    return this.persistence.runInTransaction(() => {
      const base = ["revision", "credentialRevision", "capability", "adapterVersion"];
      exactAiInput(input, input.thinkingControl === undefined ? base : [...base, "thinkingControl"]);
      if (!AI_PROBE_CAPABILITIES.includes(input.capability)) throw new AiGatewayError("invalid_input");
      const source = this.source(accountId, profileId, { profileRevision: input.revision, credentialRevision: input.credentialRevision });
      // ADR-073: a consent may name the shape it tests, so one profile can qualify several modes without changing its saved shape. A
      // shape the protocol cannot carry is refused here, before a quote exists.
      const scope = input.thinkingControl ?? aiProbeThinkingScope(source.thinkingControl);
      const restriction = this.restriction(source,{capability:input.capability,thinkingControl:scope});
      if (restriction) throw new AiGatewayError(restriction);
      const adapterVersion = this.version(source.dialect);
      if (!adapterVersion || input.adapterVersion !== adapterVersion) throw new AiGatewayError("invalid_input");
      const now = this.now(), timestamp = now.toISOString();
      this.repository.recoverExpired(undefined, timestamp);
      if (!this.repository.makeRoom(accountId, timestamp) || this.repository.countQuotes(accountId) >= 16) throw new AiProbeError("probe_limit");
      const attempt: AiProbeAttemptRecord = { id: aiIdentifier(this.newId()), accountId, profileId, capability: input.capability,
        profileRevision: source.profileRevision, credentialRevision: source.credentialRevision, adapterVersion,
        thinkingControl: scope, maxOutputTokens: probeAllowance(aiProbeThinkingControl(scope)),
        price: "unknown", quotedAt: timestamp, consentExpiresAt: new Date(now.getTime() + 300_000).toISOString(),
        consentedAt: null, deadlineAt: null, dispatchedAt: null, finishedAt: null, state: "quoted", outcome: null, reasonCode: null,
        inputTokens: null, outputTokens: null, proof: null };
      this.repository.createAttempt(attempt);
      return { consentId: attempt.id, profileId, capability: attempt.capability, profileRevision: attempt.profileRevision,
        credentialRevision: attempt.credentialRevision, adapterVersion: attempt.adapterVersion, thinkingControl: attempt.thinkingControl,
        maxOutputTokens: attempt.maxOutputTokens, price: "unknown", expiresAt: attempt.consentExpiresAt };
    });
  }
  private response(attempt: AiProbeAttemptRecord): AiProbeRunView {
    return { attempt: attemptView(attempt), probes: this.settingsView(attempt.accountId) };
  }

  async runProbe(accountId: string, profileId: string, input: AiProbeRunInput, signal: AbortSignal): Promise<AiProbeRunView> {
    exactAiInput(input, ["consentId", "approved", "acceptUnknownPrice"]);
    if (input.approved !== true || input.acceptUnknownPrice !== true) throw new AiGatewayError("invalid_input");
    const consentId = aiIdentifier(input.consentId);
    abortCheck(signal);
    const previous = this.persistence.runInTransaction(() => {
      this.account(accountId);
      this.repository.recoverExpired(undefined, this.now().toISOString());
      return this.find(accountId, profileId, consentId);
    });
    if (previous.state !== "quoted") return this.response(previous);
    const release = this.admission.acquire(accountId);
    let attempt: AiProbeAttemptRecord, source: Source;
    try {
      ({ attempt, source } = this.persistence.runInTransaction(() => {
        abortCheck(signal);
        const a = this.find(accountId, profileId, consentId), now = this.now();
        if (a.state !== "quoted") return { attempt: a, source: null as unknown as Source };
        if (!AI_PROBE_CAPABILITIES.includes(a.capability)) throw new AiGatewayError("invalid_input");
        if (a.consentExpiresAt <= now.toISOString()) throw new AiProbeError("consent_expired");
        const source = this.source(accountId, profileId, a);
        if (a.adapterVersion !== this.version(source.dialect) || this.restriction(source,a)) throw new AiGatewayError("concurrent_change");
        if (this.repository.countPending(accountId) >= AI_OPERATIONS.perAccount || this.repository.countPending() >= AI_OPERATIONS.total) {
          throw new AiConnectionError("connection_busy");
        }
        const pending: AiProbeAttemptRecord = { ...a, state: "pending", consentedAt: now.toISOString(),
          deadlineAt: new Date(Math.min(now.getTime() + aiProbeTimeLimit(a.capability), Date.parse(a.consentExpiresAt))).toISOString() };
        if (!this.repository.transition(pending, "quoted")) throw new AiGatewayError("concurrent_change");
        return { attempt: pending, source };
      }));
      if (attempt.state !== "pending" || !source) { release(); return this.response(attempt); }
    } catch (error) { release(); throw error; }

    const controller = new AbortController(), started = performance.now();
    const duration = Math.min(aiProbeTimeLimit(attempt.capability), Date.parse(attempt.deadlineAt!) - this.now().getTime());
    const cancel = () => controller.abort(new AiConnectionError("connection_cancelled"));
    signal.addEventListener("abort", cancel, { once: true }); if (signal.aborted) cancel();
    const timer = setTimeout(() => controller.abort(new AiConnectionError("connection_timeout")), Math.max(0, duration));
    const current = () => {
      abortCheck(controller.signal);
      if (performance.now() - started >= duration || this.now().toISOString() >= attempt.deadlineAt!) throw new AiConnectionError("connection_timeout");
    };
    let result: AiProbeResult | null = null, cancelled = false;
    try {
      current();
      // The consent names the shape, so the wire sends exactly that shape (ADR-073); `provider_default` sends no thinking fields at all.
      const challenge = { capability:attempt.capability,modelId:source.modelId,nonce:this.newNonce(),maxOutputTokens:attempt.maxOutputTokens,
        thinkingControl:aiProbeThinkingControl(attempt.thinkingControl) };
      const { accountId:scopeAccount,profileId:scopeModel,profileRevision,credentialRevision,baseUrl,dialect } = source;
      const scope = { accountId:scopeAccount,profileId:scopeModel,profileRevision,credentialRevision,baseUrl };
      const target = await bounded<ApprovedAiTarget | ApprovedAiNativeProbeTarget>(controller.signal,() => {
        if (!nativeDialect(dialect)) return this.egress.approveProbe({ ...scope,dialect },challenge,controller.signal,attempt.id);
        if (!this.egress.approveNativeProbe) throw new AiConnectionError("egress_denied");
        return this.egress.approveNativeProbe({ ...scope,dialect },challenge,controller.signal);
      });
      current();
      if (target.accountId !== accountId || target.profileId !== profileId || target.profileRevision !== source.profileRevision
        || target.credentialRevision !== source.credentialRevision || target.origin !== source.origin || target.dialect !== source.dialect
        || (nativeDialect(source.dialect) && target.probeCapability !== attempt.capability)) throw new AiConnectionError("egress_denied");
      this.persistence.runInTransaction(() => {
        if (this.restriction(this.source(accountId, profileId, attempt, source),attempt)) throw new AiGatewayError("concurrent_change");
      });
      result = safeResult(attempt.capability, await bounded(controller.signal, () => this.withCredential(source,async (secret) => {
        this.persistence.runInTransaction(() => {
          current();
          const live = this.source(accountId, profileId, attempt, source);
          const fresh = this.find(accountId, profileId, consentId);
          if (fresh.state !== "pending" || fresh.dispatchedAt !== null || fresh.adapterVersion !== this.version(source.dialect) || this.restriction(live,fresh)) throw new AiGatewayError("concurrent_change");
          const dispatched = { ...fresh, dispatchedAt: this.now().toISOString() };
          if (!this.repository.transition(dispatched, "pending")) throw new AiGatewayError("concurrent_change");
        });
        current();
        if (!("kind" in target)) return this.adapters[target.dialect].probe(target,secret,controller.signal);
        if (!this.native) throw new AiConnectionError("egress_denied");
        const output = await this.native.adapters[target.dialect].probe(target,secret,controller.signal);
        if (output.status === "supported" && ((usageToken(output.inputTokens) ?? 0) < 1 || (usageToken(output.outputTokens) ?? 0) < 1)) {
          return { ...output,status:"temporary_failure" as const,reasonCode:"provider_response_invalid" as const,proof:null };
        }
        return output;
      })),nativeDialect(dialect) ? 2 : 1, attempt.maxOutputTokens);
      current();
    } catch (error) {
      cancelled = signal.aborted || (error instanceof AiConnectionError && error.code === "connection_cancelled");
      result = { status: "temporary_failure", reasonCode: error instanceof AiConnectionError ? error.code : "connection_failed", inputTokens: null, outputTokens: null };
    } finally {
      clearTimeout(timer); signal.removeEventListener("abort", cancel);
      // Final source validation, receipt CAS and observation write are one transaction.
      try {
        attempt = this.persistence.runInTransaction(() => {
          const fresh = this.repository.findAttempt(accountId, profileId, consentId);
          if (!fresh) throw new AiGatewayError("not_found");
          if (fresh.state !== "pending") return fresh;
          const now = this.now(), timestamp = now.toISOString();
          let stale = false;
          try {
            const live = this.source(accountId, profileId, fresh, source);
            stale = this.version(live.dialect) !== fresh.adapterVersion || this.restriction(live,fresh) !== null;
          } catch { stale = true; }
          if (stale || cancelled) {
            const terminal: AiProbeAttemptRecord = { ...fresh, state: stale ? "stale" : "cancelled", outcome: null,
              reasonCode: stale ? "source_changed" : "connection_cancelled", finishedAt: timestamp, proof: null };
            if (!this.repository.transition(terminal, "pending")) throw new AiGatewayError("concurrent_change");
            return terminal;
          }
          const outcome = timestamp >= fresh.deadlineAt! || performance.now() - started >= duration
            ? { status: "temporary_failure" as const, reasonCode: "connection_timeout" as const, inputTokens: result?.inputTokens ?? null, outputTokens: result?.outputTokens ?? null, proof: null }
            : result ?? { status: "temporary_failure" as const, reasonCode: "connection_failed" as const, inputTokens: null, outputTokens: null, proof: null };
          const terminal: AiProbeAttemptRecord = { ...fresh, state: "completed", outcome: outcome.status, reasonCode: outcome.reasonCode,
            finishedAt: timestamp, inputTokens: outcome.inputTokens, outputTokens: outcome.outputTokens, proof: parseAiProbeProof(outcome.proof) };
          if (!this.repository.transition(terminal, "pending")) throw new AiGatewayError("concurrent_change");
          this.repository.saveObservation({ accountId, profileId, capability: fresh.capability, thinkingControl: fresh.thinkingControl,
            profileRevision: fresh.profileRevision,
            credentialRevision: fresh.credentialRevision, adapterVersion: fresh.adapterVersion, attemptId: fresh.id, evidence: "probe",
            status: outcome.status, reasonCode: outcome.reasonCode, checkedAt: timestamp, proof: terminal.proof ?? null,
            expiresAt: new Date(now.getTime() + (outcome.status === "temporary_failure" ? AI_PROBE_TEMPORARY_LIFETIME_MS : AI_PROBE_RESULT_LIFETIME_MS)).toISOString() });
          return terminal;
        });
      } finally { release(); }
    }
    return this.response(attempt);
  }
}
