import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SealedSecretKey } from "./sealed-secret.js";

/**
 * The deployment's credential master keys (ADR-071). One current key seals new credentials; every listed key opens what it sealed, so a
 * key can be rotated without losing stored credentials. The keys live in a file outside the repository and the database, owned by root
 * and handed to the service by systemd LoadCredential; they are never read from the environment, logged or written to the database.
 */
export interface VaultKeyring { readonly current: SealedSecretKey; readonly keys: ReadonlyMap<string, Uint8Array> }
export const VAULT_KEYRING_CREDENTIAL = "academiccloud-vault-keys";
export const VAULT_KEYRING_FORMAT = "academiccloud-vault-keys-v1";
export const VAULT_KEYRING_LIMITS = { keys: 8, fileBytes: 4096, keyBytes: 32 } as const;
const VERSION = /^[A-Za-z0-9._-]{1,128}$/u;

export type VaultKeyringErrorCode = "unreadable" | "permissions" | "invalid" | "exists" | "in_use" | "missing_key";
/** Messages carry only a code: never a path's contents or key material. */
export class VaultKeyringError extends Error {
  constructor(readonly code: VaultKeyringErrorCode) { super(`vault keyring ${code}`); this.name = "VaultKeyringError"; }
}

/** An explicit file, or the credential the systemd unit loads into $CREDENTIALS_DIRECTORY. Never a key value in the environment. */
export function vaultKeyringPath(env: NodeJS.ProcessEnv): string | null {
  const explicit = env.ACADEMICCLOUD_VAULT_KEYS_FILE?.trim();
  if (explicit) return explicit;
  const directory = env.CREDENTIALS_DIRECTORY?.trim();
  if (directory) { const loaded = join(directory, VAULT_KEYRING_CREDENTIAL); if (existsSync(loaded)) return loaded; }
  return null;
}

export function parseVaultKeyring(text: string): VaultKeyring {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new VaultKeyringError("invalid"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new VaultKeyringError("invalid");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "current,format,keys" || record.format !== VAULT_KEYRING_FORMAT
    || typeof record.current !== "string" || !VERSION.test(record.current) || !record.keys || typeof record.keys !== "object" || Array.isArray(record.keys)) {
    throw new VaultKeyringError("invalid");
  }
  const entries = Object.entries(record.keys as Record<string, unknown>);
  if (!entries.length || entries.length > VAULT_KEYRING_LIMITS.keys) throw new VaultKeyringError("invalid");
  const keys = new Map<string, Uint8Array>();
  for (const [version, encoded] of entries) {
    if (!VERSION.test(version) || typeof encoded !== "string" || !/^[A-Za-z0-9+/]{43}=$/u.test(encoded)) throw new VaultKeyringError("invalid");
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.byteLength !== VAULT_KEYRING_LIMITS.keyBytes) throw new VaultKeyringError("invalid");
    keys.set(version, bytes);
  }
  const current = keys.get(record.current);
  if (!current) throw new VaultKeyringError("invalid");
  return Object.freeze({ current: Object.freeze({ version: record.current, bytes: current }), keys });
}

/** Reads a keyring file. On POSIX the file must not be readable or writable by group or others (systemd hands it over as 0400). */
export function readVaultKeyringFile(path: string, platform: NodeJS.Platform = process.platform): { keyring: VaultKeyring; text: string } {
  let text: string;
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > VAULT_KEYRING_LIMITS.fileBytes) throw new VaultKeyringError("invalid");
    if (platform !== "win32" && (stat.mode & 0o077) !== 0) throw new VaultKeyringError("permissions");
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof VaultKeyringError) throw error;
    throw new VaultKeyringError("unreadable");
  }
  return { keyring: parseVaultKeyring(text), text };
}

/** The production loader: null when no keyring is configured, an error when one is configured but unusable. */
export function loadVaultKeyring(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): VaultKeyring | null {
  const path = vaultKeyringPath(env);
  return path === null ? null : readVaultKeyringFile(path, platform).keyring;
}

const validKey = (version: unknown, bytes: unknown): bytes is Uint8Array =>
  typeof version === "string" && VERSION.test(version) && bytes instanceof Uint8Array && bytes.byteLength === VAULT_KEYRING_LIMITS.keyBytes;

/**
 * Either a single deployment key (tests, disposable fixtures) or a keyring, as one keyring of private copies, so a caller that later
 * changes its buffers cannot change the vault's keys. Invalid input means no vault.
 */
export function normalizeVaultKeys(key: SealedSecretKey | VaultKeyring | null | undefined): VaultKeyring | null {
  if (!key) return null;
  const entries: [unknown, unknown][] = "current" in key
    ? key.keys instanceof Map && key.keys.size <= VAULT_KEYRING_LIMITS.keys ? [...key.keys] : []
    : [[(key as SealedSecretKey).version, (key as SealedSecretKey).bytes]];
  const keys = new Map<string, Uint8Array>();
  for (const [version, bytes] of entries) { if (!validKey(version, bytes)) return null; keys.set(version as string, Buffer.from(bytes)); }
  const currentKey: unknown = "current" in key ? key.current : key;
  const { version, bytes } = (currentKey ?? {}) as Partial<SealedSecretKey>;
  const current = typeof version === "string" ? keys.get(version) : undefined;
  if (!current || !validKey(version, bytes) || !Buffer.from(bytes).equals(current)) return null;
  return Object.freeze({ current: Object.freeze({ version: version as string, bytes: current }), keys });
}

const serialize = (current: string, keys: ReadonlyMap<string, Uint8Array>) =>
  `${JSON.stringify({ format: VAULT_KEYRING_FORMAT, current, keys: Object.fromEntries([...keys].map(([version, bytes]) => [version, Buffer.from(bytes).toString("base64")])) }, null, 2)}\n`;
const newVersion = (now: Date) => `k${now.toISOString().replace(/[-:]/gu, "").replace(/\.\d+Z$/u, "z").toLowerCase()}`;

export function newVaultKeyringText(version = newVersion(new Date())): string {
  if (!VERSION.test(version)) throw new VaultKeyringError("invalid");
  return serialize(version, new Map([[version, randomBytes(VAULT_KEYRING_LIMITS.keyBytes)]]));
}
/** Adds a fresh key as current. Older keys stay so existing credentials still open until they are re-sealed. */
export function rotateVaultKeyringText(text: string, version = newVersion(new Date())): string {
  const keyring = parseVaultKeyring(text);
  if (!VERSION.test(version) || keyring.keys.has(version)) throw new VaultKeyringError("invalid");
  if (keyring.keys.size >= VAULT_KEYRING_LIMITS.keys) throw new VaultKeyringError("invalid");
  return serialize(version, new Map([...keyring.keys, [version, randomBytes(VAULT_KEYRING_LIMITS.keyBytes)]]));
}
/** Removes a non-current key; the caller first proves no stored credential still uses it. */
export function retireVaultKeyringText(text: string, version: string): string {
  const keyring = parseVaultKeyring(text);
  if (!keyring.keys.has(version) || keyring.current.version === version) throw new VaultKeyringError("invalid");
  return serialize(keyring.current.version, new Map([...keyring.keys].filter(([known]) => known !== version)));
}

/** Copies one key from a backup keyring into this one, never as current: brings back a retired key that stored credentials still need. */
export function restoreVaultKeyringText(text: string, backupText: string, version: string): string {
  const keyring = parseVaultKeyring(text), bytes = parseVaultKeyring(backupText).keys.get(version);
  if (!bytes || keyring.keys.has(version) || keyring.keys.size >= VAULT_KEYRING_LIMITS.keys) throw new VaultKeyringError("invalid");
  return serialize(keyring.current.version, new Map([...keyring.keys, [version, bytes]]));
}

/** Creates an owner-only file that did not exist and flushes it to disk; a file this call did not create is never touched. */
function createDurably(path: string, text: string): void {
  const descriptor = openSync(path, "wx", 0o600);
  try { writeFileSync(descriptor, text, "utf8"); fsyncSync(descriptor); }
  catch (error) { closeSync(descriptor); rmSync(path, { force: true }); throw error; }
  closeSync(descriptor);
}
/** Flushes a directory entry change (creation or rename). Windows cannot open a directory for this and needs no such step. */
function syncDirectory(path: string): void {
  if (process.platform === "win32") return;
  const descriptor = openSync(dirname(path), "r");
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

/** Creates a keyring file readable only by its owner; an existing file is never overwritten. */
export function writeNewVaultKeyringFile(path: string, text: string): void {
  parseVaultKeyring(text);
  try { createDurably(path, text); syncDirectory(path); }
  catch (error) { throw new VaultKeyringError((error as { code?: string }).code === "EEXIST" ? "exists" : "unreadable"); }
}
/**
 * Replaces a keyring file atomically and durably: an owner-only temporary file in the same directory is flushed, renamed over the old
 * file and the directory flushed, so a crash leaves either the old keyring or the new one, never a partial file.
 */
export function replaceVaultKeyringFile(path: string, text: string): void {
  parseVaultKeyring(text);
  const temporary = join(dirname(path), `.${VAULT_KEYRING_CREDENTIAL}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try { createDurably(temporary, text); } catch { throw new VaultKeyringError("unreadable"); }
  try { renameSync(temporary, path); } catch { rmSync(temporary, { force: true }); throw new VaultKeyringError("unreadable"); }
  try { syncDirectory(path); } catch { throw new VaultKeyringError("unreadable"); }
}
