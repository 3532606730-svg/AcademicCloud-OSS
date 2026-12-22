import { createJsonWriter, type ApiRequest } from "./api-request.ts";
import type {
  ResearchSourcesSnapshot, ResearchSourceDefinitionView, ResearchSourceAccountView,
  ResearchSourceDefinitionCreateInput, ResearchSourceDefinitionUpdateInput, ResearchSourceAccountCreateInput,
  ResearchSourceAccountUpdateInput, ResearchSourceCredentialReplaceInput, ResearchSourceCredentialRevisionInput,
  ResearchSourceRevisionInput, ResearchSourceSearchInput, ResearchSourceTestInput, ResearchSourceSearchResponse,
} from "../../backend/src/research-sources/public-contracts.ts";
import type { SourceManifestV1 } from "../../backend/src/research-sources/manifest.ts";
import type { GlobalDatabaseCatalogEntry } from "../../backend/src/research-sources/global-catalog.ts";
import type { FederatedSearchInput, FederatedSearchResponse } from "../../backend/src/research-sources/federated-search.ts";
import type { PublicWebReadResponse } from "../../backend/src/research-sources/public-web.ts";
export type * from "../../backend/src/research-sources/public-contracts.ts";
export type { SourceManifestV1, SourceRecord } from "../../backend/src/research-sources/manifest.ts";
export type { GlobalDatabaseCatalogEntry, FederatedSearchInput, FederatedSearchResponse, PublicWebReadResponse };

export type DatabaseChoice = Pick<GlobalDatabaseCatalogEntry, "key" | "name" | "nativeName">;

export interface ResearchSourcesApi {
  settings(signal?: AbortSignal): Promise<ResearchSourcesSnapshot>;
  createDefinition(input: ResearchSourceDefinitionCreateInput): Promise<ResearchSourceDefinitionView>;
  updateDefinition(id: string, input: ResearchSourceDefinitionUpdateInput): Promise<ResearchSourceDefinitionView>;
  archiveDefinition(id: string, input: ResearchSourceRevisionInput): Promise<ResearchSourcesSnapshot>;
  restoreDefinition(id: string, input: ResearchSourceRevisionInput): Promise<ResearchSourcesSnapshot>;
  exportDefinition(id: string, signal?: AbortSignal): Promise<SourceManifestV1>;
  createAccount(input: ResearchSourceAccountCreateInput): Promise<ResearchSourceAccountView>;
  updateAccount(id: string, input: ResearchSourceAccountUpdateInput): Promise<ResearchSourceAccountView>;
  replaceCredential(id: string, input: ResearchSourceCredentialReplaceInput): Promise<ResearchSourceAccountView>;
  revokeCredential(id: string, input: ResearchSourceCredentialRevisionInput): Promise<ResearchSourceAccountView>;
  archiveAccount(id: string, input: ResearchSourceRevisionInput): Promise<ResearchSourcesSnapshot>;
  restoreAccount(id: string, input: ResearchSourceRevisionInput): Promise<ResearchSourcesSnapshot>;
  test(id: string, input: ResearchSourceTestInput, signal?: AbortSignal): Promise<ResearchSourceSearchResponse>;
  search(input: ResearchSourceSearchInput, signal?: AbortSignal): Promise<ResearchSourceSearchResponse>;
  catalog?(filter?: { region?: string; authModel?: string; query?: string; federated?: boolean }, signal?: AbortSignal): Promise<{ catalog: GlobalDatabaseCatalogEntry[]; choices?: DatabaseChoice[] }>;
  activateCatalogEntry?(key: string): Promise<{ definition: ResearchSourceDefinitionView; account: ResearchSourceAccountView; created: boolean }>;
  federatedSearch?(input: FederatedSearchInput, signal?: AbortSignal): Promise<FederatedSearchResponse>;
  readPublicWebpage?(input: { url: string; startCharacter?: number; maxCharacters?: number; expectedTextSha256?: string }, signal?: AbortSignal): Promise<PublicWebReadResponse>;
}

/** Only the authenticated same-origin gateway receives configuration and secrets. */
export function createResearchSourcesApi(request: ApiRequest): ResearchSourcesApi {
  const root = "/api/research-sources";
  const definition = (id: string) => `${root}/definitions/${encodeURIComponent(id)}`;
  const account = (id: string) => `${root}/accounts/${encodeURIComponent(id)}`;
  const write = createJsonWriter(request);
  return {
    settings: (signal) => request(root, signal ? { signal } : {}),
    createDefinition: (input) => write<{ definition: ResearchSourceDefinitionView }>(`${root}/definitions`, "POST", { manifest: input.manifest, ...(input.templateKey ? { templateKey: input.templateKey } : {}) }).then((r) => r.definition),
    updateDefinition: (id, input) => write<{ definition: ResearchSourceDefinitionView }>(definition(id), "PUT", { manifest: input.manifest, revision: input.revision }).then((r) => r.definition),
    archiveDefinition: (id, input) => write(`${definition(id)}/archive`, "POST", { revision: input.revision }),
    restoreDefinition: (id, input) => write(`${definition(id)}/restore`, "POST", { revision: input.revision }),
    exportDefinition: (id, signal) => request(`${definition(id)}/export`, signal ? { signal } : {}),
    createAccount: (input) => write<{ account: ResearchSourceAccountView }>(`${root}/accounts`, "POST", { definitionId: input.definitionId, label: input.label }).then((r) => r.account),
    updateAccount: (id, input) => write<{ account: ResearchSourceAccountView }>(account(id), "PUT", { label: input.label, enabled: input.enabled, revision: input.revision }).then((r) => r.account),
    replaceCredential: (id, input) => write<{ account: ResearchSourceAccountView }>(`${account(id)}/credential`, "PUT", { secret: input.secret, revision: input.revision, credentialRevision: input.credentialRevision }).then((r) => r.account),
    revokeCredential: (id, input) => write<{ account: ResearchSourceAccountView }>(`${account(id)}/credential/revoke`, "POST", { revision: input.revision, credentialRevision: input.credentialRevision }).then((r) => r.account),
    archiveAccount: (id, input) => write(`${account(id)}/archive`, "POST", { revision: input.revision }),
    restoreAccount: (id, input) => write(`${account(id)}/restore`, "POST", { revision: input.revision }),
    test: (id, input, signal) => write(`${account(id)}/test`, "POST", { query: input.query }, signal),
    search: (input, signal) => write(`${root}/search`, "POST", { query: input.query, ...(input.accountIds ? { accountIds: input.accountIds } : {}) }, signal),
    catalog: (filter, signal) => {
      const qs = new URLSearchParams();
      if (filter?.region) qs.set("region", filter.region);
      if (filter?.authModel) qs.set("authModel", filter.authModel);
      if (filter?.query) qs.set("query", filter.query);
      if (filter?.federated) qs.set("federated", "1");
      const qStr = qs.toString();
      return request(`${root}/catalog${qStr ? `?${qStr}` : ""}`, signal ? { signal } : {});
    },
    activateCatalogEntry: (key) => request(`${root}/catalog/${encodeURIComponent(key)}/activate`, { method: "POST" }),
    federatedSearch: (input, signal) => write(`${root}/federated-search`, "POST", input, signal),
    readPublicWebpage: (input, signal) => write(`${root}/web/read`, "POST", input, signal),
  };
}
