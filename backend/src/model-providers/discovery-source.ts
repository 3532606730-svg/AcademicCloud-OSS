import type { AiAgentDialect } from "../ai-gateway/agent-ports.js";
import { AiGatewayError, aiIdentifier } from "../ai-gateway/model.js";
import type { Persistence } from "../persistence/contracts.js";
import { ModelRegistryError, type ModelProtocol, type ProviderRevision } from "./contracts.js";
import { registryObject, registryRevision } from "./policy.js";
import type { SqliteModelProviderRepository } from "./repository.js";

export type ProviderDiscoveryRepository = Pick<SqliteModelProviderRepository, "provider" | "credential">;
export interface ProviderCredentialScope<Dialect extends AiAgentDialect = AiAgentDialect> extends ProviderRevision {
  accountId: string;
  accountAuthRevision: number;
  providerId: string;
  baseUrl: string;
  dialect: Dialect;
  origin: string;
}

/** Registry protocol to the wire dialect it speaks; one spelling, shared by discovery and the thinking-shape guard. */
export const PROTOCOL_DIALECTS = {
  openai_chat: "openai",
  anthropic_messages: "anthropic",
  openai_responses: "openai_responses",
  google_gemini: "google_gemini",
} as const satisfies Record<ModelProtocol, AiAgentDialect>;

/** Resolve the exact account and provider key subject within the caller's transaction. */
export function providerCredentialSource(persistence: Persistence, repository: ProviderDiscoveryRepository,
  accountId: string, providerId: string, expected: ProviderRevision, original?: ProviderCredentialScope & { handle: string }) {
  const account = persistence.repositories.accounts.findById(aiIdentifier(accountId));
  if (!account || account.state !== "active" || (original && account.authRevision !== original.accountAuthRevision)) {
    throw new AiGatewayError("not_found");
  }
  registryObject(expected, ["providerRevision", "credentialRevision"]);
  const provider = repository.provider(accountId, aiIdentifier(providerId));
  if (!provider) throw new AiGatewayError("not_found");
  if (provider.revision !== registryRevision(expected.providerRevision, 1)
    || provider.credentialRevision !== registryRevision(expected.credentialRevision)) throw new AiGatewayError("concurrent_change");
  if (!provider.enabled || provider.archivedAt !== null || provider.execution !== "cloud") throw new AiGatewayError("invalid_state");
  if (!Object.hasOwn(PROTOCOL_DIALECTS, provider.protocol)) throw new ModelRegistryError("protocol_unavailable");
  const dialect = PROTOCOL_DIALECTS[provider.protocol];
  const credential = repository.credential(accountId, providerId);
  const origin = new URL(provider.baseUrl).origin;
  if (provider.credentialStatus !== "configured" || !credential || credential.accountId !== accountId
    || credential.credentialSubjectId !== providerId || credential.credentialRevision !== provider.credentialRevision
    || credential.origin !== origin) throw new AiGatewayError("invalid_state");
  const scope: ProviderCredentialScope = {
    accountId, accountAuthRevision: account.authRevision, providerId, providerRevision: provider.revision,
    credentialRevision: provider.credentialRevision, baseUrl: provider.baseUrl, origin,
    dialect,
  };
  if (original && (original.handle !== credential.handle || original.origin !== origin || original.baseUrl !== scope.baseUrl
    || original.dialect !== scope.dialect)) throw new AiGatewayError("concurrent_change");
  return { scope, credential };
}
