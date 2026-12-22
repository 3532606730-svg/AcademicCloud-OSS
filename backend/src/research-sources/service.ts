import { randomUUID } from "node:crypto";
import type { Persistence } from "../persistence/contracts.js";
import { ServerSourceCredentialVault, validateSourceSecret } from "./credential-vault.js";
import { validateSourceManifest, type SourceManifestV1 } from "./manifest.js";
import { RESEARCH_SOURCE_ACCOUNT_LIMIT, RESEARCH_SOURCE_DEFINITION_LIMIT, ResearchSourceError,
  type ResearchSourceAccountRecord, type ResearchSourceDefinitionRecord, type ResearchSourceRepository,
  type ResearchSourceTemplateKey, type SourceCredentialVault } from "./model.js";
import type { ResearchSourceAccountCreateInput, ResearchSourceAccountUpdateInput, ResearchSourceAccountView,
  ResearchSourceCredentialReplaceInput, ResearchSourceCredentialRevisionInput, ResearchSourceDefinitionCreateInput,
  ResearchSourceDefinitionUpdateInput, ResearchSourceDefinitionView, ResearchSourceRevisionInput, ResearchSourceSearchInput,
  ResearchSourceSearchResponse, ResearchSourcesSnapshot, ResearchSourceTestInput } from "./public-contracts.js";
import { RESEARCH_SOURCE_TEMPLATES } from "./templates.js";
import type { ResearchSourceDocumentInput } from "./public-contracts.js";
import type { ResearchSourcesRuntime } from "./runtime.js";
import { findGlobalAcademicDatabase, listGlobalAcademicDatabaseCatalog, type GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import type { FederatedAcademicSearchService, FederatedSearchInput, FederatedSearchResponse } from "./federated-search.js";
import type { CbetaSearchMode } from "./cbeta.js";
import { matchesCatalogDefinition } from "./catalog-identity.js";
import { readPublicWebEnvConfig, type PublicWebReadResponse, type PublicWebSearchInput, type PublicWebSearchResponse } from "./public-web.js";
import type { SharedSourceManifestService } from "./shared-manifests.js";

function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(value)) throw new ResearchSourceError("invalid_input");
  return value;
}
function revision(value: unknown, minimum = 1): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value >= Number.MAX_SAFE_INTEGER) throw new ResearchSourceError("invalid_input");
  return value;
}
function exact(input: unknown, required: readonly string[], optional: readonly string[] = []): asserts input is Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(input))
    || required.some((key) => !Object.hasOwn(input, key))
    || Object.keys(input).some((key) => !required.includes(key) && !optional.includes(key))) throw new ResearchSourceError("invalid_input");
}
function label(value: unknown): string {
  if (typeof value !== "string") throw new ResearchSourceError("invalid_input");
  const normalized = value.normalize("NFC").trim();
  if (!normalized || normalized.length > 80 || /[\u0000-\u001f\u007f-\u009f]/u.test(normalized)) throw new ResearchSourceError("invalid_input");
  return normalized;
}
function manifestJson(input: unknown): { manifest: SourceManifestV1; json: string } {
  const manifest = validateSourceManifest(input), json = JSON.stringify(manifest);
  if (json.length > 32768) throw new ResearchSourceError("invalid_manifest", "");
  return { manifest, json };
}
function publicDefinition(d: ResearchSourceDefinitionRecord): ResearchSourceDefinitionView {
  return { id: d.id, label: d.label, origin: d.origin, manifest: validateSourceManifest(JSON.parse(d.manifestJson)), templateKey: d.templateKey,
    revision: d.revision, createdAt: d.createdAt, updatedAt: d.updatedAt, archivedAt: d.archivedAt };
}
function publicAccount(a: ResearchSourceAccountRecord, definition: ResearchSourceDefinitionRecord): ResearchSourceAccountView {
  const needsCredential = a.credentialStatus === "none" && (JSON.parse(definition.manifestJson) as SourceManifestV1).search.auth.kind === "header";
  return { id: a.id, definitionId: a.definitionId, label: a.label, enabled: a.enabled,
    credentialStatus: needsCredential ? "credential_required" : a.credentialStatus, credentialRevision: a.credentialRevision,
    revision: a.revision, createdAt: a.createdAt, updatedAt: a.updatedAt, archivedAt: a.archivedAt };
}

export class ResearchSourcesService {
  private readonly vault: SourceCredentialVault;
  private federatedService: FederatedAcademicSearchService | undefined;
  private sharedManifests: SharedSourceManifestService | undefined;
  constructor(private readonly persistence: Persistence, private readonly repository: ResearchSourceRepository,
    vault?: SourceCredentialVault, private readonly now: () => Date = () => new Date(), private readonly newId: () => string = randomUUID,
    private readonly runtime?: ResearchSourcesRuntime, federated?: FederatedAcademicSearchService, sharedManifests?: SharedSourceManifestService) {
    this.vault = vault ?? new ServerSourceCredentialVault(persistence, repository);
    this.federatedService = federated;
    this.sharedManifests = sharedManifests;
  }
  setFederatedSearch(federated: FederatedAcademicSearchService): void {
    this.federatedService = federated;
  }
  setSharedManifests(sharedManifests: SharedSourceManifestService): void {
    this.sharedManifests = sharedManifests;
  }
  getSharedManifests(): SharedSourceManifestService | undefined {
    return this.sharedManifests;
  }
  catalog(filter?: { region?: GlobalDatabaseCatalogEntry["region"]; authModel?: string; query?: string }): GlobalDatabaseCatalogEntry[] {
    const builtIn = listGlobalAcademicDatabaseCatalog(filter);
    if (!this.sharedManifests) return builtIn;
    const dynamic = this.sharedManifests.listActiveCatalogEntries().filter((entry) => {
      if (filter?.region && entry.region !== filter.region) return false;
      if (filter?.authModel && entry.authModel !== filter.authModel) return false;
      if (filter?.query?.trim()) {
        const q = filter.query.trim().toLowerCase();
        const hay = `${entry.key} ${entry.name} ${entry.nativeName} ${entry.domain}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return [...builtIn, ...dynamic];
  }
  activateCatalogEntry(accountId: string, key: string): { definition: ResearchSourceDefinitionView; account: ResearchSourceAccountView; created: boolean } {
    return this.persistence.runInTransaction(() => {
      this.requireAccount(accountId);
      const entry = findGlobalAcademicDatabase(key) ?? this.sharedManifests?.findCatalogEntry(key);
      if (!entry) throw new ResearchSourceError("not_found");
      const origin = new URL(entry.manifest.baseUrl).origin;
      const existingDefs = this.repository.listDefinitions(accountId);
      let def = existingDefs.find((d) => d.archivedAt === null && d.origin === origin && d.label === entry.manifest.label
        && matchesCatalogDefinition(entry, publicDefinition(d).manifest));
      let created = false;
      if (!def) {
        if (this.repository.countDefinitions(accountId) >= RESEARCH_SOURCE_DEFINITION_LIMIT) throw new ResearchSourceError("source_limit");
        const now = this.now().toISOString();
        const templateKey: ResearchSourceTemplateKey | null = key === "crossref_works" || key === "openalex_works" ? key : null;
        def = {
          accountId, id: identifier(this.newId()), label: entry.manifest.label, origin,
          manifestJson: JSON.stringify(entry.manifest), templateKey, revision: 1,
          createdAt: now, updatedAt: now, archivedAt: null,
        };
        this.repository.createDefinition(def);
        created = true;
      }
      const existingAccs = this.repository.listAccounts(accountId);
      let acc = existingAccs.find((a) => a.archivedAt === null && a.definitionId === def!.id);
      if (!acc) {
        if (this.repository.countAccounts(accountId) >= RESEARCH_SOURCE_ACCOUNT_LIMIT) throw new ResearchSourceError("source_limit");
        const now = this.now().toISOString();
        acc = {
          accountId, id: identifier(this.newId()), definitionId: def.id, label: entry.nativeName.slice(0, 80),
          enabled: true, credentialStatus: "none", credentialRevision: 0, revision: 1,
          createdAt: now, updatedAt: now, archivedAt: null,
        };
        this.repository.createAccount(acc);
        created = true;
      }
      return { definition: publicDefinition(def), account: publicAccount(acc, def), created };
    });
  }
  async federatedSearch(accountId: string, input: FederatedSearchInput, signal: AbortSignal): Promise<FederatedSearchResponse> {
    this.persistence.runInTransaction(() => this.requireAccount(accountId));
    if (!this.federatedService) throw new ResearchSourceError("invalid_state");
    return this.federatedService.search(accountId, input, signal);
  }
  async readPublicWebpage(
    accountId: string,
    input: { url: string; startCharacter?: number; maxCharacters?: number; expectedTextSha256?: string },
    signal: AbortSignal,
  ): Promise<PublicWebReadResponse> {
    this.persistence.runInTransaction(() => this.requireAccount(accountId));
    if (!this.federatedService) throw new ResearchSourceError("invalid_state");
    return this.federatedService.publicWeb.readWebpage(accountId, input, signal);
  }
  async searchPublicWeb(
    accountId: string,
    input: PublicWebSearchInput,
    signal: AbortSignal,
  ): Promise<PublicWebSearchResponse> {
    this.persistence.runInTransaction(() => this.requireAccount(accountId));
    if (!this.federatedService) throw new ResearchSourceError("invalid_state");
    return this.federatedService.publicWeb.searchWeb(accountId, {
      ...input,
      includeWikisource: input.includeWikisource ?? true,
      includeInstantAnswer: input.includeInstantAnswer ?? true,
    }, signal, readPublicWebEnvConfig());
  }
  private requireAccount(accountId: string): void {
    const account = this.persistence.repositories.accounts.findById(identifier(accountId));
    if (!account || account.state !== "active") throw new ResearchSourceError("not_found");
  }
  private requireDefinition(accountId: string, id: string, expected?: ResearchSourceRevisionInput): ResearchSourceDefinitionRecord {
    this.requireAccount(accountId);
    const definition = this.repository.findDefinition(accountId, identifier(id));
    if (!definition) throw new ResearchSourceError("not_found");
    if (expected && definition.revision !== revision(expected.revision)) throw new ResearchSourceError("concurrent_change");
    return definition;
  }
  private requireSourceAccount(accountId: string, id: string, expected: ResearchSourceRevisionInput): ResearchSourceAccountRecord {
    this.requireAccount(accountId);
    const sourceAccount = this.repository.findAccount(accountId, identifier(id));
    if (!sourceAccount) throw new ResearchSourceError("not_found");
    if (sourceAccount.revision !== revision(expected.revision)) throw new ResearchSourceError("concurrent_change");
    return sourceAccount;
  }
  private saveDefinition(definition: ResearchSourceDefinitionRecord, expectedRevision: number): void {
    if (!this.repository.saveDefinition(definition, expectedRevision)) throw new ResearchSourceError("concurrent_change");
  }
  private saveAccount(sourceAccount: ResearchSourceAccountRecord, expectedRevision: number): void {
    if (!this.repository.saveAccount(sourceAccount, expectedRevision)) throw new ResearchSourceError("concurrent_change");
  }
  private snapshot(accountId: string): ResearchSourcesSnapshot {
    const definitions = this.repository.listDefinitions(accountId), accounts = this.repository.listAccounts(accountId);
    if (definitions.length > RESEARCH_SOURCE_DEFINITION_LIMIT || accounts.length > RESEARCH_SOURCE_ACCOUNT_LIMIT) throw new ResearchSourceError("source_limit");
    return { templates: (Object.keys(RESEARCH_SOURCE_TEMPLATES) as ResearchSourceTemplateKey[]).map((key) => {
      const manifest = validateSourceManifest(RESEARCH_SOURCE_TEMPLATES[key]);
      return { key, label: manifest.label, manifest };
    }), definitions: definitions.map(publicDefinition), accounts: accounts.map((a) => {
      const definition = definitions.find((d) => d.id === a.definitionId);
      if (!definition) throw new ResearchSourceError("not_found");
      return publicAccount(a, definition);
    }), vaultAvailable: this.vault.available };
  }
  settings(accountId: string): ResearchSourcesSnapshot {
    return this.persistence.runInTransaction(() => { this.requireAccount(accountId); return this.snapshot(accountId); });
  }
  async search(accountId: string, input: ResearchSourceSearchInput, signal: AbortSignal, cbetaMode?: CbetaSearchMode): Promise<ResearchSourceSearchResponse> {
    this.persistence.runInTransaction(() => this.requireAccount(accountId));
    if (!this.runtime) throw new ResearchSourceError("invalid_state");
    return this.runtime.search(accountId, input, signal, cbetaMode);
  }
  async test(accountId: string, id: string, input: ResearchSourceTestInput, signal: AbortSignal): Promise<ResearchSourceSearchResponse> {
    this.persistence.runInTransaction(() => this.requireAccount(accountId));
    if (!this.runtime) throw new ResearchSourceError("invalid_state");
    return this.runtime.test(accountId, id, input, signal);
  }
  readDocument(accountId: string, input: ResearchSourceDocumentInput, signal: AbortSignal) {
    this.persistence.runInTransaction(() => this.requireAccount(accountId));
    if (!this.runtime) throw new ResearchSourceError("invalid_state");
    return this.runtime.readDocument(accountId, input, signal);
  }
  revalidateDocument(accountId: string, documentHandle: string) {
    this.persistence.runInTransaction(() => this.requireAccount(accountId));
    if (!this.runtime) throw new ResearchSourceError("invalid_state");
    return this.runtime.revalidateDocument(accountId, documentHandle);
  }
  createDefinition(accountId: string, input: ResearchSourceDefinitionCreateInput): ResearchSourceDefinitionView {
    return this.persistence.runInTransaction(() => {
      this.requireAccount(accountId);
      exact(input, ["manifest"], ["templateKey"]);
      const { manifest, json } = manifestJson(input.manifest);
      if (Object.hasOwn(input, "templateKey") && input.templateKey !== "crossref_works" && input.templateKey !== "openalex_works") throw new ResearchSourceError("invalid_input");
      if (this.repository.countDefinitions(accountId) >= RESEARCH_SOURCE_DEFINITION_LIMIT) throw new ResearchSourceError("source_limit");
      const now = this.now().toISOString();
      const definition: ResearchSourceDefinitionRecord = { accountId, id: identifier(this.newId()), label: manifest.label,
        origin: new URL(manifest.baseUrl).origin, manifestJson: json, templateKey: input.templateKey ?? null, revision: 1,
        createdAt: now, updatedAt: now, archivedAt: null };
      this.repository.createDefinition(definition);
      return publicDefinition(definition);
    });
  }
  updateDefinition(accountId: string, id: string, input: ResearchSourceDefinitionUpdateInput): ResearchSourceDefinitionView {
    return this.persistence.runInTransaction(() => {
      exact(input, ["manifest", "revision"]);
      const previous = this.requireDefinition(accountId, id, input);
      if (previous.archivedAt !== null) throw new ResearchSourceError("invalid_state");
      const { manifest, json } = manifestJson(input.manifest);
      if (previous.manifestJson === json) return publicDefinition(previous);
      const now = this.now().toISOString(), origin = new URL(manifest.baseUrl).origin;
      const definition = { ...previous, label: manifest.label, origin, manifestJson: json, revision: revision(previous.revision) + 1, updatedAt: now };
      this.saveDefinition(definition, previous.revision);
      if (previous.origin !== origin) {
        const accounts = this.repository.listAccounts(accountId);
        if (accounts.length > RESEARCH_SOURCE_ACCOUNT_LIMIT) throw new ResearchSourceError("source_limit");
        // Every linked account is revoked, including disabled, archived and never-configured accounts.
        for (const sourceAccount of accounts.filter((a) => a.definitionId === id)) {
          this.saveAccount({ ...sourceAccount, credentialStatus: "revoked", credentialRevision: revision(sourceAccount.credentialRevision, 0) + 1,
            revision: revision(sourceAccount.revision) + 1, updatedAt: now }, sourceAccount.revision);
          this.repository.deleteCredential(accountId, sourceAccount.id);
        }
      }
      return publicDefinition(definition);
    });
  }
  archiveDefinition(accountId: string, id: string, input: ResearchSourceRevisionInput): ResearchSourcesSnapshot {
    return this.changeDefinitionArchive(accountId, id, input, true);
  }
  restoreDefinition(accountId: string, id: string, input: ResearchSourceRevisionInput): ResearchSourcesSnapshot {
    return this.changeDefinitionArchive(accountId, id, input, false);
  }
  private changeDefinitionArchive(accountId: string, id: string, input: ResearchSourceRevisionInput, archive: boolean): ResearchSourcesSnapshot {
    return this.persistence.runInTransaction(() => {
      exact(input, ["revision"]);
      const previous = this.requireDefinition(accountId, id, input);
      if ((previous.archivedAt !== null) === archive) return this.snapshot(accountId);
      const now = this.now().toISOString();
      this.saveDefinition({ ...previous, archivedAt: archive ? now : null, revision: revision(previous.revision) + 1, updatedAt: now }, previous.revision);
      return this.snapshot(accountId);
    });
  }
  exportDefinition(accountId: string, id: string): string {
    return this.persistence.runInTransaction(() => this.requireDefinition(accountId, id).manifestJson);
  }
  createAccount(accountId: string, input: ResearchSourceAccountCreateInput): ResearchSourceAccountView {
    return this.persistence.runInTransaction(() => {
      exact(input, ["definitionId", "label"]);
      const definition = this.requireDefinition(accountId, identifier(input.definitionId));
      if (definition.archivedAt !== null) throw new ResearchSourceError("invalid_state");
      const accountLabel = label(input.label);
      if (this.repository.countAccounts(accountId) >= RESEARCH_SOURCE_ACCOUNT_LIMIT) throw new ResearchSourceError("source_limit");
      const now = this.now().toISOString();
      const sourceAccount: ResearchSourceAccountRecord = { accountId, id: identifier(this.newId()), definitionId: definition.id, label: accountLabel,
        enabled: true, credentialStatus: "none", credentialRevision: 0, revision: 1, createdAt: now, updatedAt: now, archivedAt: null };
      this.repository.createAccount(sourceAccount);
      return publicAccount(sourceAccount, definition);
    });
  }
  updateAccount(accountId: string, id: string, input: ResearchSourceAccountUpdateInput): ResearchSourceAccountView {
    return this.persistence.runInTransaction(() => {
      exact(input, ["label", "enabled", "revision"]);
      const previous = this.requireSourceAccount(accountId, id, input), definition = this.requireDefinition(accountId, previous.definitionId);
      if (previous.archivedAt !== null || definition.archivedAt !== null) throw new ResearchSourceError("invalid_state");
      const accountLabel = label(input.label);
      if (typeof input.enabled !== "boolean") throw new ResearchSourceError("invalid_input");
      if (previous.label === accountLabel && previous.enabled === input.enabled) return publicAccount(previous, definition);
      const sourceAccount = { ...previous, label: accountLabel, enabled: input.enabled, revision: revision(previous.revision) + 1, updatedAt: this.now().toISOString() };
      this.saveAccount(sourceAccount, previous.revision);
      return publicAccount(sourceAccount, definition);
    });
  }
  replaceCredential(accountId: string, id: string, input: ResearchSourceCredentialReplaceInput): ResearchSourceAccountView {
    return this.persistence.runInTransaction(() => {
      exact(input, ["secret", "revision", "credentialRevision"]);
      const previous = this.requireSourceAccount(accountId, id, input), definition = this.requireDefinition(accountId, previous.definitionId);
      if (previous.credentialRevision !== revision(input.credentialRevision, 0)) throw new ResearchSourceError("concurrent_change");
      if (previous.archivedAt !== null || definition.archivedAt !== null) throw new ResearchSourceError("invalid_state");
      validateSourceSecret(input.secret);
      const sourceAccount: ResearchSourceAccountRecord = { ...previous, credentialStatus: "configured", credentialRevision: revision(previous.credentialRevision, 0) + 1,
        revision: revision(previous.revision) + 1, updatedAt: this.now().toISOString() };
      const credential = this.vault.seal({ accountId, sourceAccountId: id, credentialRevision: sourceAccount.credentialRevision,
        origin: definition.origin, handle: identifier(this.newId()) }, input.secret);
      this.saveAccount(sourceAccount, previous.revision);
      this.repository.replaceCredential(credential);
      return publicAccount(sourceAccount, definition);
    });
  }
  revokeCredential(accountId: string, id: string, input: ResearchSourceCredentialRevisionInput): ResearchSourceAccountView {
    return this.persistence.runInTransaction(() => {
      exact(input, ["revision", "credentialRevision"]);
      const previous = this.requireSourceAccount(accountId, id, input), definition = this.requireDefinition(accountId, previous.definitionId);
      if (previous.credentialRevision !== revision(input.credentialRevision, 0)) throw new ResearchSourceError("concurrent_change");
      if (previous.credentialStatus === "revoked") return publicAccount(previous, definition);
      const sourceAccount: ResearchSourceAccountRecord = { ...previous, credentialStatus: "revoked", credentialRevision: revision(previous.credentialRevision, 0) + 1,
        revision: revision(previous.revision) + 1, updatedAt: this.now().toISOString() };
      this.saveAccount(sourceAccount, previous.revision);
      this.repository.deleteCredential(accountId, id);
      return publicAccount(sourceAccount, definition);
    });
  }
  archiveAccount(accountId: string, id: string, input: ResearchSourceRevisionInput): ResearchSourcesSnapshot {
    return this.changeAccountArchive(accountId, id, input, true);
  }
  restoreAccount(accountId: string, id: string, input: ResearchSourceRevisionInput): ResearchSourcesSnapshot {
    return this.changeAccountArchive(accountId, id, input, false);
  }
  private changeAccountArchive(accountId: string, id: string, input: ResearchSourceRevisionInput, archive: boolean): ResearchSourcesSnapshot {
    return this.persistence.runInTransaction(() => {
      exact(input, ["revision"]);
      const previous = this.requireSourceAccount(accountId, id, input), definition = this.requireDefinition(accountId, previous.definitionId);
      if ((previous.archivedAt !== null) === archive) return this.snapshot(accountId);
      if (!archive && definition.archivedAt !== null) throw new ResearchSourceError("invalid_state");
      const now = this.now().toISOString();
      // Like AI profiles, restoring a credential-owning account requires explicit re-enabling and a new key.
      this.saveAccount({ ...previous, enabled: false, credentialStatus: "revoked", credentialRevision: archive ? revision(previous.credentialRevision, 0) + 1 : previous.credentialRevision,
        revision: revision(previous.revision) + 1, archivedAt: archive ? now : null, updatedAt: now }, previous.revision);
      if (archive) this.repository.deleteCredential(accountId, id);
      return this.snapshot(accountId);
    });
  }
}
