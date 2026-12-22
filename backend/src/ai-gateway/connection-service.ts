import type { Persistence } from "../persistence/contracts.js";
import { ModelRegistryError, type ProviderModelDiscoveryView, type ProviderRevision } from "../model-providers/contracts.js";
import { providerCredentialSource, type ProviderCredentialScope, type ProviderDiscoveryRepository } from "../model-providers/discovery-source.js";
import type { AiAgentConnectionScope } from "./agent-ports.js";
import { aiDialect, type AiCredentialVault, type ApprovedAiTarget } from "./contracts.js";
import { AiConnectionError, type AiEgressPort, type AiModelsAdapter, type AiModelsResult, type ApprovedAiNativeModelsTarget } from "./connection-ports.js";
import type { ServerAiCredentialVault } from "./credential-vault.js";
import { AI_DISCOVERY_TIME_LIMIT_MS } from "./egress-policy.js";
import { AiGatewayError, aiIdentifier, aiRevision, exactAiInput, type AiGatewayRepository } from "./model.js";
import type { AiModelDiscoveryView, AiRevisionInput } from "./public-contracts.js";
import { AiOperationAdmission } from "./operation-admission.js";

type DiscoverySource = AiAgentConnectionScope & { origin: string; handle: string };
type ConnectionVault = AiCredentialVault & { readonly available: boolean };
type ProviderDiscovery = {
  repository: ProviderDiscoveryRepository;
  vault: Pick<ServerAiCredentialVault, "available" | "withProviderCredential">;
};
type DiscoveryMetadata = Omit<AiModelDiscoveryView, "profileId" | "profileRevision" | "credentialRevision">;
const DEADLINE_MS = AI_DISCOVERY_TIME_LIMIT_MS;

function checkCancellation(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason instanceof AiConnectionError ? signal.reason : new AiConnectionError("connection_cancelled");
}

/** Bound waiting even when a port fails to settle after receiving cancellation. */
function cancellable<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", abort);
    const abort = () => { cleanup(); try { checkCancellation(signal); } catch (error) { reject(error); } };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    try {
      work().then((value) => { cleanup(); resolve(value); }, (error: unknown) => { cleanup(); reject(error); });
    } catch (error) { cleanup(); reject(error); }
  });
}

export class AiConnectionService {
  constructor(private readonly persistence: Persistence, private readonly repository: AiGatewayRepository,
    private readonly vault: ConnectionVault, private readonly egress: AiEgressPort, private readonly adapter: AiModelsAdapter,
    private readonly now: () => Date = () => new Date(), private readonly admission: AiOperationAdmission = new AiOperationAdmission(),
    private readonly providerDiscovery?: ProviderDiscovery) {}

  /** Called only in a synchronous transaction, including after asynchronous work. */
  private source(accountId: string, profileId: string, expected: AiRevisionInput, original?: DiscoverySource): DiscoverySource {
    const account = this.persistence.repositories.accounts.findById(aiIdentifier(accountId));
    if (!account || account.state !== "active") throw new AiGatewayError("not_found");
    exactAiInput(expected, ["revision", "credentialRevision"]);
    const profile = this.repository.findProfile(accountId, aiIdentifier(profileId));
    if (!profile) throw new AiGatewayError("not_found");
    if (profile.revision !== aiRevision(expected.revision, 1) || profile.credentialRevision !== aiRevision(expected.credentialRevision)) throw new AiGatewayError("concurrent_change");
    if (!profile.enabled || profile.archivedAt !== null || profile.execution !== "cloud" || profile.credentialStatus !== "configured") throw new AiGatewayError("invalid_state");
    const credential = this.repository.findCredential(accountId, profileId);
    const origin = new URL(profile.baseUrl).origin, dialect = aiDialect(profile.protocol);
    if (!credential || credential.accountId !== accountId || credential.profileId !== profileId
      || credential.credentialRevision !== profile.credentialRevision || credential.origin !== origin) throw new AiGatewayError("invalid_state");
    if (original && (original.handle !== credential.handle || original.origin !== origin || original.baseUrl !== profile.baseUrl || original.dialect !== dialect)) throw new AiGatewayError("concurrent_change");
    if (!this.vault.available) throw new AiGatewayError("vault_unavailable");
    return { accountId, profileId, profileRevision: profile.revision, credentialRevision: profile.credentialRevision,
      baseUrl: profile.baseUrl, dialect, origin, handle: credential.handle };
  }

  async discoverModels(accountId: string, profileId: string, expected: AiRevisionInput, signal: AbortSignal): Promise<AiModelDiscoveryView> {
    return this.discover(accountId, signal,
      (original?: DiscoverySource) => this.source(accountId, profileId, original
        ? { revision: original.profileRevision, credentialRevision: original.credentialRevision } : expected, original),
      ({ profileRevision, credentialRevision, origin, handle }, work) => this.vault.withCredential({
        accountId, profileId, profileRevision, credentialRevision, origin,
      }, handle, work),
      (source, metadata) => ({ profileId, profileRevision: source.profileRevision, credentialRevision: source.credentialRevision, ...metadata }));
  }

  async discoverProviderModels(accountId: string, providerId: string, expected: ProviderRevision, signal: AbortSignal): Promise<ProviderModelDiscoveryView> {
    const discovery = this.providerDiscovery;
    if (!discovery) throw new ModelRegistryError("protocol_unavailable");
    return this.discover(accountId, signal,
      (original?: DiscoverySource & { provider: ProviderCredentialScope }) => {
        const revision = original
          ? { providerRevision: original.provider.providerRevision, credentialRevision: original.provider.credentialRevision }
          : expected;
        const { scope, credential } = providerCredentialSource(this.persistence, discovery.repository, accountId, providerId,
          revision, original && { ...original.provider, handle: original.handle });
        if (!discovery.vault.available) throw new AiGatewayError("vault_unavailable");
        // The pinned transport's subject fields also bind provider-only discovery.
        return { accountId, profileId: scope.providerId, profileRevision: scope.providerRevision, credentialRevision: scope.credentialRevision,
          baseUrl: scope.baseUrl, dialect: scope.dialect, origin: scope.origin, handle: credential.handle, provider: scope };
      },
      (source, work) => discovery.vault.withProviderCredential(discovery.repository, source.provider, source.handle, work),
      (source, metadata) => ({ providerId, providerRevision: source.provider.providerRevision,
        credentialRevision: source.provider.credentialRevision, ...metadata }));
  }

  private async discover<Source extends DiscoverySource, View>(accountId: string, signal: AbortSignal,
    loadSource: (original?: Source) => Source,
    withCredential: (source: Source, work: (secret: string) => Promise<AiModelsResult>) => Promise<AiModelsResult>,
    view: (source: Source, metadata: DiscoveryMetadata) => View): Promise<View> {
    const started = performance.now();
    checkCancellation(signal);
    const source = this.persistence.runInTransaction(() => loadSource());
    const { profileId, profileRevision, credentialRevision, baseUrl, dialect, origin } = source;
    const release = this.admission.acquire(accountId);
    const controller = new AbortController();
    const cancel = () => controller.abort(new AiConnectionError("connection_cancelled"));
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    const timeout = setTimeout(() => controller.abort(new AiConnectionError("connection_timeout")), Math.max(0, DEADLINE_MS - (performance.now() - started)));
    timeout.unref();
    const current = () => {
      checkCancellation(controller.signal);
      if (performance.now() - started >= DEADLINE_MS) throw new AiConnectionError("connection_timeout");
    };
    const revalidate = () => {
      current();
      this.persistence.runInTransaction(() => loadSource(source));
      current();
    };
    try {
      current();
      const adapterVersion = this.adapter.version;
      const target = await cancellable<ApprovedAiTarget | ApprovedAiNativeModelsTarget>(controller.signal, () => {
        const scope = { accountId, profileId, profileRevision, credentialRevision, baseUrl };
        if (dialect === "openai" || dialect === "anthropic") {
          return this.egress.approve({ ...scope, dialect }, controller.signal);
        }
        if (!this.egress.approveNativeModels || !this.adapter.discoverNativeModels) throw new ModelRegistryError("protocol_unavailable");
        return this.egress.approveNativeModels({ ...scope, dialect }, controller.signal);
      });
      current();
      if (target.accountId !== accountId || target.profileId !== profileId || target.profileRevision !== profileRevision
        || target.credentialRevision !== credentialRevision || target.origin !== origin || target.dialect !== dialect) throw new AiConnectionError("egress_denied");
      revalidate();
      const discovery = await cancellable(controller.signal, () => withCredential(source, async (secret) => {
        revalidate();
        if (!("kind" in target)) return this.adapter.discover(target, secret, controller.signal);
        if (!this.adapter.discoverNativeModels) throw new ModelRegistryError("protocol_unavailable");
        return this.adapter.discoverNativeModels(target, secret, controller.signal);
      }));
      current();
      const result = view(source, { adapterVersion,
        checkedAt: this.now().toISOString(), models: discovery.models.map(({ id }) => ({ id })), truncated: discovery.truncated,
        capabilities: "untested", price: "unknown" });
      revalidate();
      return result;
    } catch (error) {
      if (controller.signal.aborted) checkCancellation(controller.signal);
      if (error instanceof AiGatewayError || error instanceof AiConnectionError || error instanceof ModelRegistryError) throw error;
      throw new AiConnectionError("connection_failed");
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", cancel);
      release();
    }
  }
}
