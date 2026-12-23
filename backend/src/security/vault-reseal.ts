import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { openSecret, sealSecret } from "./sealed-secret.js";
import { VaultKeyringError, type VaultKeyring } from "./vault-keyring.js";

/**
 * Stored credential domains and the authenticated data each vault binds (ServerAiCredentialVault, ServerSourceCredentialVault, OcrServiceVault).
 * Re-sealing keeps that binding exactly; only the key version, nonce, ciphertext and tag change.
 */
const DOMAINS = [
  { name: "ai", table: "ai_model_provider_credentials", subject: "provider_id", label: "academiccloud-ai-vault-v1" },
  { name: "researchSources", table: "research_source_credentials", subject: "source_account_id", label: "academiccloud-source-vault-v1" },
  { name: "ocrServices", table: "ocr_service_credentials", subject: "service_id", label: "academiccloud-ocr-vault-v1" },
] as const;
type Domain = (typeof DOMAINS)[number]["name"];
interface Row { handle: string; account_id: string; subject: string; credential_revision: number; origin: string; key_version: string; nonce: Buffer; ciphertext: Buffer; tag: Buffer }
const aad = (label: string, row: Row) => Buffer.from(JSON.stringify([label, row.account_id, row.subject, row.credential_revision, row.origin]), "utf8");
const rows = (database: SqliteDatabase, domain: (typeof DOMAINS)[number]) => database.prepare<[], Row>(
  `SELECT handle, account_id, ${domain.subject} AS subject, credential_revision, origin, key_version, nonce, ciphertext, tag FROM ${domain.table} ORDER BY handle`).all();

/** Stored credentials per domain and key version. Reads no secret. */
export function vaultKeyUsage(database: SqliteDatabase): Record<Domain, Record<string, number>> {
  const usage = Object.fromEntries(DOMAINS.map(({ name }) => [name, {}])) as Record<Domain, Record<string, number>>;
  for (const domain of DOMAINS) for (const row of database.prepare<[], { key_version: string; n: number }>(
    `SELECT key_version, count(*) AS n FROM ${domain.table} GROUP BY key_version ORDER BY key_version`).all()) usage[domain.name][row.key_version] = row.n;
  return usage;
}

/**
 * Re-seals every stored credential that is not under the keyring's current key, in one transaction: nothing changes if any credential
 * cannot be opened (a key version the keyring no longer holds, or a damaged record). Secrets exist only transiently in memory.
 */
export function resealCredentials(database: SqliteDatabase, keyring: VaultKeyring): Record<Domain, { resealed: number; current: number }> {
  return database.transaction(() => {
    const result = Object.fromEntries(DOMAINS.map(({ name }) => [name, { resealed: 0, current: 0 }])) as Record<Domain, { resealed: number; current: number }>;
    for (const domain of DOMAINS) {
      const update = database.prepare<[string, Buffer, Buffer, Buffer, string, string]>(
        `UPDATE ${domain.table} SET key_version = ?, nonce = ?, ciphertext = ?, tag = ? WHERE handle = ? AND key_version = ?`);
      for (const row of rows(database, domain)) {
        if (row.key_version === keyring.current.version) { result[domain.name].current++; continue; }
        const bytes = keyring.keys.get(row.key_version);
        if (!bytes) throw new VaultKeyringError("missing_key");
        let secret: string;
        try { secret = openSecret({ version: row.key_version, bytes }, { keyVersion: row.key_version, nonce: row.nonce, ciphertext: row.ciphertext, tag: row.tag }, aad(domain.label, row)); }
        catch { throw new VaultKeyringError("invalid"); }
        const sealed = sealSecret(keyring.current, aad(domain.label, row), secret);
        if (update.run(sealed.keyVersion, Buffer.from(sealed.nonce), Buffer.from(sealed.ciphertext), Buffer.from(sealed.tag), row.handle, row.key_version).changes !== 1) {
          throw new VaultKeyringError("in_use");
        }
        result[domain.name].resealed++;
      }
    }
    return result;
  }).immediate();
}

/**
 * What an operator needs before retiring a key: stored credentials per version, the non-current keyring versions no stored credential
 * uses (safe to retire), and stored credentials that no keyring version opens (a retired key that is still needed: restore it).
 */
export function vaultKeyStatus(database: SqliteDatabase, keyring: VaultKeyring | null): { stored: ReturnType<typeof vaultKeyUsage>; retirable: string[]; unopenable: number } {
  const stored = vaultKeyUsage(database);
  const counts = Object.values(stored).flatMap((versions) => Object.entries(versions));
  const used = new Set(counts.map(([version]) => version));
  return {
    stored,
    retirable: keyring ? [...keyring.keys.keys()].filter((version) => version !== keyring.current.version && !used.has(version)) : [],
    unopenable: counts.reduce((total, [version, count]) => total + (keyring?.keys.has(version) ? 0 : count), 0),
  };
}
