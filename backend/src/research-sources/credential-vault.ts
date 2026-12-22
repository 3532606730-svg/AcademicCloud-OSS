import type { AiVaultKey } from "../ai-gateway/credential-vault.js";
import type { Persistence } from "../persistence/contracts.js";
import { openSecret, sealSecret } from "../security/sealed-secret.js";
import { normalizeVaultKeys, type VaultKeyring } from "../security/vault-keyring.js";
import { ResearchSourceError, type ResearchSourceCredentialRecord, type ResearchSourceRepository,
  type SourceCredentialScope, type SourceCredentialSealScope, type SourceCredentialVault } from "./model.js";

function aad(scope: Pick<ResearchSourceCredentialRecord, "accountId" | "sourceAccountId" | "credentialRevision" | "origin">): Buffer {
  return Buffer.from(JSON.stringify(["academiccloud-source-vault-v1", scope.accountId, scope.sourceAccountId, scope.credentialRevision, scope.origin]), "utf8");
}
function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(value)) throw new ResearchSourceError("invalid_input");
  return value;
}
function revision(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new ResearchSourceError("invalid_input");
  return value;
}
export function validateSourceSecret(secret: unknown): asserts secret is string {
  if (typeof secret !== "string" || Buffer.byteLength(secret, "utf8") < 1 || Buffer.byteLength(secret, "utf8") > 8192
    || /[\u0000-\u001f\u007f-\u009f]/u.test(secret)) throw new ResearchSourceError("invalid_input");
}

export class ServerSourceCredentialVault implements SourceCredentialVault {
  readonly #keys: VaultKeyring | null;
  constructor(private readonly persistence: Persistence, private readonly repository: ResearchSourceRepository, key: AiVaultKey | VaultKeyring | null = null) {
    this.#keys = normalizeVaultKeys(key);
  }
  get available(): boolean { return this.#keys !== null; }

  /** The service performs authority and CAS validation before calling this synchronous sealing step. */
  seal(scope: SourceCredentialSealScope, secret: string): ResearchSourceCredentialRecord {
    validateSourceSecret(secret);
    if (!this.#keys) throw new ResearchSourceError("vault_unavailable");
    return { ...scope, ...sealSecret(this.#keys.current, aad(scope), secret) };
  }

  async withCredential<T>(scope: SourceCredentialScope, handle: string, work: (secret: string) => Promise<T>): Promise<T> {
    const secret = this.persistence.runInTransaction(() => {
      const account = this.persistence.repositories.accounts.findById(identifier(scope.accountId));
      if (!account || account.id !== scope.accountId || account.state !== "active") throw new ResearchSourceError("not_found");
      const sourceAccount = this.repository.findAccount(scope.accountId, identifier(scope.sourceAccountId));
      const definition = this.repository.findDefinition(scope.accountId, identifier(scope.definitionId));
      const credential = this.repository.findCredential(scope.accountId, scope.sourceAccountId);
      if (!sourceAccount || !definition || !credential || sourceAccount.accountId !== scope.accountId || sourceAccount.id !== scope.sourceAccountId
        || definition.accountId !== scope.accountId || definition.id !== scope.definitionId || sourceAccount.definitionId !== definition.id
        || !sourceAccount.enabled || sourceAccount.archivedAt !== null || definition.archivedAt !== null || sourceAccount.credentialStatus !== "configured"
        || sourceAccount.revision !== revision(scope.sourceAccountRevision) || definition.revision !== revision(scope.definitionRevision)
        || sourceAccount.credentialRevision !== revision(scope.credentialRevision) || credential.credentialRevision !== sourceAccount.credentialRevision
        || credential.accountId !== scope.accountId || credential.sourceAccountId !== scope.sourceAccountId || credential.handle !== handle
        || credential.origin !== scope.origin || definition.origin !== scope.origin) throw new ResearchSourceError("not_found");
      // Any keyring version opens what it sealed (ADR-071 rotation).
      const bytes = this.#keys?.keys.get(credential.keyVersion);
      if (!bytes) throw new ResearchSourceError("vault_unavailable");
      try {
        const opened = openSecret({ version: credential.keyVersion, bytes }, credential, aad(scope));
        validateSourceSecret(opened);
        return opened;
      } catch { throw new ResearchSourceError("vault_unavailable"); }
    });
    // No asynchronous work or secret-bearing callback runs inside the SQLite transaction.
    return work(secret);
  }
}
