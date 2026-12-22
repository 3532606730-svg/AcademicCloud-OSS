import type { Persistence } from "../persistence/contracts.js";
import { openSecret, sealSecret } from "../security/sealed-secret.js";
import { normalizeVaultKeys, type VaultKeyring } from "../security/vault-keyring.js";
import { providerCredentialSource, type ProviderCredentialScope, type ProviderDiscoveryRepository } from "../model-providers/discovery-source.js";
import type { AiCredentialVault } from "./contracts.js";
import { AiGatewayError, aiIdentifier, aiRevision, type AiCredentialRecord, type AiGatewayRepository } from "./model.js";

/** The deployment supplies this port (a single key or the ADR-071 keyring); no master key is generated or persisted here. */
export interface AiVaultKey { version: string; bytes: Uint8Array }
type CredentialScope = Parameters<AiCredentialVault["withCredential"]>[0];
type SealScope = Pick<AiCredentialRecord, "accountId" | "profileId" | "credentialRevision" | "origin" | "handle" | "credentialSubjectId">;
function aad(scope: Pick<AiCredentialRecord, "accountId" | "profileId" | "credentialRevision" | "origin">): Buffer {
  return Buffer.from(JSON.stringify(["academiccloud-ai-vault-v1", scope.accountId, scope.profileId, scope.credentialRevision, scope.origin]), "utf8");
}
export function validateAiSecret(secret: unknown): asserts secret is string {
  if (typeof secret !== "string" || !secret.trim() || Buffer.byteLength(secret, "utf8") > 8192 || /[\u0000-\u001f\u007f]/u.test(secret)) throw new AiGatewayError("invalid_input");
}

export class ServerAiCredentialVault implements AiCredentialVault {
  readonly #keys: VaultKeyring | null;
  constructor(private readonly persistence: Persistence, private readonly repository: AiGatewayRepository,
    key: AiVaultKey | VaultKeyring | null = null, private readonly now: () => Date = () => new Date()) {
    this.#keys = normalizeVaultKeys(key);
  }
  get available(): boolean { return this.#keys !== null; }

  /** Called only after the settings service validates authority and CAS. */
  seal(scope: SealScope, secret: string): AiCredentialRecord {
    validateAiSecret(secret);
    if (!this.#keys) throw new AiGatewayError("vault_unavailable");
    return { ...scope, ...sealSecret(this.#keys.current, aad({...scope,profileId:scope.credentialSubjectId??scope.profileId}), secret) };
  }

  private open(credential: AiCredentialRecord, scope: Pick<AiCredentialRecord, "accountId" | "credentialRevision" | "origin">, subjectId: string): string {
    // Any keyring version opens what it sealed, so a rotation never strands a stored credential.
    const bytes = this.#keys?.keys.get(credential.keyVersion);
    if (!bytes) throw new AiGatewayError("vault_unavailable");
    try {
      return openSecret({ version: credential.keyVersion, bytes }, credential, aad({ ...scope, profileId: subjectId }));
    } catch { throw new AiGatewayError("vault_unavailable"); }
  }

  async withCredential<T>(scope: CredentialScope, handle: string, work: (secret: string) => Promise<T>): Promise<T> {
    const secret = this.persistence.runInTransaction(() => {
      const account = this.persistence.repositories.accounts.findById(aiIdentifier(scope.accountId));
      if (!account || account.state !== "active") throw new AiGatewayError("not_found");
      const profile = this.repository.findProfile(scope.accountId, aiIdentifier(scope.profileId));
      const credential = this.repository.findCredential(scope.accountId, scope.profileId);
      if (!profile || !credential || !profile.enabled || profile.archivedAt !== null || profile.execution !== "cloud"
        || profile.credentialStatus !== "configured" || profile.revision !== aiRevision(scope.profileRevision, 1)
        || profile.credentialRevision !== aiRevision(scope.credentialRevision, 1) || credential.credentialRevision !== profile.credentialRevision
        || credential.handle !== handle || credential.origin !== scope.origin || new URL(profile.baseUrl).origin !== scope.origin) throw new AiGatewayError("not_found");
      return this.open(credential, scope, credential.credentialSubjectId ?? scope.profileId);
    });
    // The callback is invoked only after the synchronous SQLite transaction closes.
    return work(secret);
  }

  async withProviderCredential<T>(repository: ProviderDiscoveryRepository, scope: ProviderCredentialScope, handle: string,
    work: (secret: string) => Promise<T>): Promise<T> {
    const secret = this.persistence.runInTransaction(() => {
      const { accountId, providerId, providerRevision, credentialRevision } = scope;
      const { credential } = providerCredentialSource(this.persistence, repository, accountId, providerId,
        { providerRevision, credentialRevision }, { ...scope, handle });
      return this.open(credential, scope, providerId);
    });
    return work(secret);
  }

  async revoke(accountId: string, profileId: string, handle: string): Promise<void> {
    this.persistence.runInTransaction(() => {
      const account = this.persistence.repositories.accounts.findById(aiIdentifier(accountId));
      if (!account || account.state !== "active") throw new AiGatewayError("not_found");
      const profile = this.repository.findProfile(accountId, aiIdentifier(profileId));
      const credential = this.repository.findCredential(accountId, profileId);
      if (!profile || !credential || credential.handle !== handle || credential.credentialRevision !== profile.credentialRevision) throw new AiGatewayError("not_found");
      const updated = { ...profile, credentialRevision: aiRevision(profile.credentialRevision) + 1,
        credentialStatus: "revoked" as const, updatedAt: this.now().toISOString() };
      if (!this.repository.saveProfile(updated, profile)) throw new AiGatewayError("concurrent_change");
      this.repository.deleteCredential(accountId, profileId);
    });
  }
}
