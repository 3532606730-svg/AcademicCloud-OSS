import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { openSqliteDatabaseReadOnly, type SqliteDatabase } from "../persistence/sqlite/database.js";
import { assertValidObjectKey } from "../storage/object-key.js";

export const OBJECT_BACKUP_SCHEMA_VERSION = 1 as const;
export const DEFAULT_QUARANTINE_RETENTION_DAYS = 90 as const;

export interface AuthoritativeObjectSpec {
  readonly objectKey: string;
  readonly sizeBytes: number;
  readonly checksumAlgorithm: "md5" | "sha256";
  readonly checksum: string;
}

export interface ObjectBackupManifestEntry {
  readonly objectKey: string;
  readonly sizeBytes: number;
  readonly checksumAlgorithm: "md5" | "sha256";
  readonly checksum: string;
  readonly plaintextSha256: string;
  readonly ciphertextSizeBytes: number;
  readonly ciphertextSha256: string;
  readonly ivHex: string;
  readonly authTagHex: string;
  readonly keyFingerprint?: string;
  readonly backedUpAt: string;
  readonly status: "active" | "quarantined";
  readonly quarantinedSince: string | null;
}

export interface ObjectBackupReceipt {
  readonly schemaVersion: 1;
  readonly completedAt: string;
  readonly targetLabel: string;
  readonly activeObjectCount: number;
  readonly copiedCount: number;
  readonly skippedCount: number;
  readonly verifiedCount: number;
  readonly missingCount: number;
  readonly quarantinedCount: number;
  readonly recoveredOrphanCount: number;
  readonly totalBytes: number;
  readonly databaseBackupSha256: string;
  readonly encryptionKeyFingerprint: string;
  readonly retentionQuarantineDays: number;
}

export type ObjectByteReader = (objectKey: string) => Promise<Readable | null>;

export function generateObjectBackupKey(): Buffer {
  return randomBytes(32);
}

export function fingerprintObjectBackupKey(key: Buffer): string {
  assertValidKey(key);
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function assertValidKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error("object backup encryption key must be exactly 32 bytes (256-bit AES-GCM)");
  }
}

async function sha256FileStreaming(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

function encryptedObjectPath(backupDirectory: string, objectKey: string): string {
  assertValidObjectKey(objectKey);
  const parts = objectKey.split("/");
  return join(resolve(backupDirectory), "objects", parts[1]!, `${parts[2]!}.enc`);
}

function aadForObject(objectKey: string): Buffer {
  return Buffer.from(`academiccloud-object-backup-v1:${objectKey}`, "utf8");
}

/** Both backup targets must cover every file the snapshot can still restore.
 * Receipt "active" counts refer to this backup set, not just visible Drive files. */
export function recoverableObjects(db: SqliteDatabase): AuthoritativeObjectSpec[] {
  const objects = db.prepare<[], AuthoritativeObjectSpec>(`
    SELECT DISTINCT object_key AS objectKey, size_bytes AS sizeBytes,
                    checksum_algorithm AS checksumAlgorithm, checksum
    FROM files WHERE state IN ('active','deleted') ORDER BY object_key
  `).all();
  for (const [index, spec] of objects.entries()) {
    if (!spec.objectKey || !Number.isSafeInteger(spec.sizeBytes) || spec.sizeBytes < 0 ||
        !["md5","sha256"].includes(spec.checksumAlgorithm) || !spec.checksum ||
        objects[index - 1]?.objectKey === spec.objectKey) {
      throw new Error("backup refused: incomplete or inconsistent recoverable object metadata");
    }
  }
  return objects;
}

async function readObjectsFromDatabaseBackup(databaseBackupPath: string) {
  const resolved = resolve(databaseBackupPath);
  const databaseBackupSha256 = await sha256FileStreaming(resolved);
  const db = openSqliteDatabaseReadOnly(resolved);
  try {
    const objects = recoverableObjects(db);
    for (const {objectKey} of objects) assertValidObjectKey(objectKey);
    return { databaseBackupSha256, objects };
  } finally {
    db.close();
  }
}

export function loadObjectBackupManifest(manifestPath: string): Map<string, ObjectBackupManifestEntry> {
  const entries = new Map<string, ObjectBackupManifestEntry>();
  if (!existsSync(manifestPath)) return entries;
  const raw = readFileSync(manifestPath, "utf8");
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = JSON.parse(trimmed) as ObjectBackupManifestEntry;
    assertValidObjectKey(parsed.objectKey);
    entries.set(parsed.objectKey, parsed);
  }
  return entries;
}

function writeAtomicTextFile(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    renameSync(tmpPath, targetPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

/**
 * Crash-recovery hygiene:
 * 1. Remove abandoned `.tmp-*` partial files under `objects/`.
 * 2. Relocate any `.enc` blob on disk that has no manifest entry (e.g. written right
 *    before an abrupt crash before manifest flush) into `orphans/<stamp>/` rather than
 *    silently deleting it or failing resume with a no-clobber error.
 */
function recoverInterruptedArtifacts(
  backupDir: string,
  priorManifest: ReadonlyMap<string, ObjectBackupManifestEntry>,
  stamp: string,
): number {
  const objectsRoot = join(backupDir, "objects");
  if (!existsSync(objectsRoot)) return 0;

  let recoveredOrphanCount = 0;
  const orphanRoot = join(backupDir, "orphans", stamp.replace(/[:.]/gu, "-"));

  for (const prefixDir of readdirSync(objectsRoot, { withFileTypes: true })) {
    if (!prefixDir.isDirectory()) continue;
    const subDir = join(objectsRoot, prefixDir.name);
    for (const fileEntry of readdirSync(subDir, { withFileTypes: true })) {
      if (!fileEntry.isFile()) continue;
      const fullPath = join(subDir, fileEntry.name);
      if (fileEntry.name.includes(".tmp-")) {
        rmSync(fullPath, { force: true });
        continue;
      }
      if (!fileEntry.name.endsWith(".enc")) continue;
      const digestPart = fileEntry.name.slice(0, -4);
      const candidateKey = `objects/${prefixDir.name}/${digestPart}`;
      if (!priorManifest.has(candidateKey)) {
        const orphanDest = join(orphanRoot, prefixDir.name, fileEntry.name);
        mkdirSync(dirname(orphanDest), { recursive: true });
        renameSync(fullPath, orphanDest);
        recoveredOrphanCount += 1;
      }
    }
  }
  return recoveredOrphanCount;
}

/**
 * Enforce key fingerprint consistency across runs: refuses to mix objects
 * encrypted under two different keys inside the same backup directory.
 */
function assertKeyConsistency(
  receiptPath: string,
  priorManifest: ReadonlyMap<string, ObjectBackupManifestEntry>,
  currentKeyFingerprint: string,
): void {
  if (existsSync(receiptPath)) {
    const priorReceipt = JSON.parse(readFileSync(receiptPath, "utf8")) as Partial<ObjectBackupReceipt>;
    if (
      typeof priorReceipt.encryptionKeyFingerprint === "string"
      && priorReceipt.encryptionKeyFingerprint !== currentKeyFingerprint
    ) {
      throw new Error(
        `encryption key fingerprint mismatch: backup directory uses ${priorReceipt.encryptionKeyFingerprint}, provided key is ${currentKeyFingerprint}`,
      );
    }
  }
  for (const entry of priorManifest.values()) {
    if (entry.keyFingerprint && entry.keyFingerprint !== currentKeyFingerprint) {
      throw new Error(
        `encryption key fingerprint mismatch in manifest for ${entry.objectKey}: expected ${entry.keyFingerprint}, got ${currentKeyFingerprint}`,
      );
    }
  }
}

async function copyAndEncryptSingleObject(options: {
  spec: AuthoritativeObjectSpec;
  targetPath: string;
  key: Buffer;
  keyFingerprint: string;
  reader: ObjectByteReader;
  backedUpAt: string;
}): Promise<ObjectBackupManifestEntry | null> {
  const { spec, targetPath, key, keyFingerprint, reader, backedUpAt } = options;
  if (existsSync(targetPath)) {
    throw new Error(`no-clobber refusal: encrypted object already exists at ${targetPath}`);
  }
  const sourceStream = await reader(spec.objectKey);
  if (!sourceStream) return null;

  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${randomBytes(6).toString("hex")}`;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aadForObject(spec.objectKey));

  const md5Hash = createHash("md5");
  const plaintextSha256Hash = createHash("sha256");
  const ciphertextSha256Hash = createHash("sha256");
  let actualPlaintextBytes = 0;
  let actualCiphertextBytes = 0;

  try {
    await pipeline(
      sourceStream,
      new Transform({
        transform(chunk: Buffer, _encoding, done) {
          actualPlaintextBytes += chunk.length;
          md5Hash.update(chunk);
          plaintextSha256Hash.update(chunk);
          done(null, chunk);
        },
      }),
      cipher,
      new Transform({
        transform(chunk: Buffer, _encoding, done) {
          actualCiphertextBytes += chunk.length;
          ciphertextSha256Hash.update(chunk);
          done(null, chunk);
        },
      }),
      createWriteStream(tmpPath, { flags: "wx", mode: 0o600 }),
    );

    if (actualPlaintextBytes !== spec.sizeBytes) {
      throw new Error(
        `size mismatch for ${spec.objectKey}: expected ${spec.sizeBytes}, got ${actualPlaintextBytes}`,
      );
    }
    const actualMd5 = md5Hash.digest("base64");
    const actualSha256 = plaintextSha256Hash.digest("hex");
    const actualExpected = spec.checksumAlgorithm === "md5" ? actualMd5 : actualSha256;
    if (actualExpected !== spec.checksum) {
      throw new Error(
        `checksum mismatch (${spec.checksumAlgorithm}) for ${spec.objectKey}`,
      );
    }

    const authTagHex = cipher.getAuthTag().toString("hex");
    const ciphertextSha256 = ciphertextSha256Hash.digest("hex");
    renameSync(tmpPath, targetPath);

    return {
      objectKey: spec.objectKey,
      sizeBytes: spec.sizeBytes,
      checksumAlgorithm: spec.checksumAlgorithm,
      checksum: spec.checksum,
      plaintextSha256: actualSha256,
      ciphertextSizeBytes: actualCiphertextBytes,
      ciphertextSha256,
      ivHex: iv.toString("hex"),
      authTagHex,
      keyFingerprint,
      backedUpAt,
      status: "active",
      quarantinedSince: null,
    };
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

export function backupConcurrency(value = 4): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 8) {
    throw new Error("backup concurrency must be an integer from 1 to 8");
  }
  return value;
}

export interface SyncObjectByteBackupOptions {
  readonly databaseBackupPath: string;
  readonly backupDirectory: string;
  readonly key: Buffer;
  readonly targetLabel: string;
  readonly reader: ObjectByteReader;
  readonly concurrency?: number;
  readonly retentionQuarantineDays?: number;
  readonly now?: () => Date;
  readonly onProgress?: (progress: {
    processed: number;
    total: number;
    copied: number;
    skipped: number;
    missing: number;
    bytesCopied: number;
  }) => void;
}

/**
 * OPS-OBJECTBACKUP01 Phase 2 (ADR-075):
 * Incremental, no-clobber, AES-256-GCM encrypted independent second copy of
 * authoritative active and recoverable object bytes with:
 * - Fail-closed encryption key fingerprint consistency across runs;
 * - Streaming ciphertext SHA-256 verification before trusting any skipped local blob;
 * - Crash recovery & safe relocation of unindexed orphan `.enc` files;
 * - 90-day delayed deletion quarantine (ADR-028);
 * - Secret-free manifest and receipt.
 */
export async function syncObjectByteBackup(
  options: SyncObjectByteBackupOptions,
): Promise<{
  receipt: ObjectBackupReceipt;
  manifestPath: string;
  receiptPath: string;
  missingObjectKeys: string[];
}> {
  assertValidKey(options.key);
  const keyFingerprint = fingerprintObjectBackupKey(options.key);
  const targetLabel = options.targetLabel.trim();
  if (!targetLabel || targetLabel.length > 120) {
    throw new Error("targetLabel must be a non-empty bounded opaque label");
  }
  const concurrency = backupConcurrency(options.concurrency);
  const retentionQuarantineDays = options.retentionQuarantineDays ?? DEFAULT_QUARANTINE_RETENTION_DAYS;
  const now = options.now ?? (() => new Date());
  const backupDir = resolve(options.backupDirectory);
  mkdirSync(join(backupDir, "objects"), { recursive: true });

  const manifestPath = join(backupDir, "object-backup-manifest.jsonl");
  const receiptPath = join(backupDir, "object-backup-receipt.json");
  const priorManifest = loadObjectBackupManifest(manifestPath);

  // Fail closed immediately if the backup directory was created with a different key.
  assertKeyConsistency(receiptPath, priorManifest, keyFingerprint);

  // Recover any stale `.tmp-*` files and relocate unindexed orphan `.enc` blobs safely.
  const recoveredOrphanCount = recoverInterruptedArtifacts(
    backupDir,
    priorManifest,
    now().toISOString(),
  );

  const { databaseBackupSha256, objects } = await readObjectsFromDatabaseBackup(
    options.databaseBackupPath,
  );
  const activeKeySet = new Set(objects.map((o) => o.objectKey));
  const nextManifest = new Map<string, ObjectBackupManifestEntry>();

  let copiedCount = 0;
  let skippedCount = 0;
  let verifiedCount = 0;
  let missingCount = 0;
  let bytesCopied = 0;
  let totalBytes = 0;
  let processed = 0;
  const missingObjectKeys: string[] = [];

  let cursor = 0;

  const persistManifestCheckpoint = () => {
    const merged = new Map<string, ObjectBackupManifestEntry>(priorManifest);
    for (const [k, v] of nextManifest) merged.set(k, v);
    const lines = Array.from(merged.values())
      .sort((a, b) => a.objectKey.localeCompare(b.objectKey))
      .map((entry) => JSON.stringify(entry))
      .join("\n");
    writeAtomicTextFile(manifestPath, lines.length > 0 ? `${lines}\n` : "");
  };

  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= objects.length) return;
      const spec = objects[idx]!;
      const targetPath = encryptedObjectPath(backupDir, spec.objectKey);
      const existing = priorManifest.get(spec.objectKey);

      let verifiedExisting = false;
      if (
        existing !== undefined
        && existing.checksumAlgorithm === spec.checksumAlgorithm
        && existing.checksum === spec.checksum
        && existing.sizeBytes === spec.sizeBytes
        && existsSync(targetPath)
        && statSync(targetPath).size === existing.ciphertextSizeBytes
      ) {
        const diskCipherSha256 = await sha256FileStreaming(targetPath);
        if (diskCipherSha256 === existing.ciphertextSha256) {
          verifiedExisting = true;
        } else {
          // Existing encrypted blob failed integrity verification: quarantine it to orphans/
          // and fail closed or re-fetch from authoritative source cleanly.
          const corruptDest = join(
            backupDir,
            "orphans",
            `corrupt-${now().toISOString().replace(/[:.]/gu, "-")}`,
            `${spec.objectKey.replace(/\//gu, "_")}.enc`,
          );
          mkdirSync(dirname(corruptDest), { recursive: true });
          renameSync(targetPath, corruptDest);
        }
      }

      if (verifiedExisting && existing) {
        nextManifest.set(spec.objectKey, {
          ...existing,
          keyFingerprint: existing.keyFingerprint ?? keyFingerprint,
          status: "active",
          quarantinedSince: null,
        });
        skippedCount += 1;
        verifiedCount += 1;
        totalBytes += spec.sizeBytes;
      } else {
        const entry = await copyAndEncryptSingleObject({
          spec,
          targetPath,
          key: options.key,
          keyFingerprint,
          reader: options.reader,
          backedUpAt: now().toISOString(),
        });
        if (!entry) {
          missingCount += 1;
          missingObjectKeys.push(spec.objectKey);
        } else {
          nextManifest.set(spec.objectKey, entry);
          copiedCount += 1;
          verifiedCount += 1;
          bytesCopied += spec.sizeBytes;
          totalBytes += spec.sizeBytes;
        }
      }

      processed += 1;
      persistManifestCheckpoint();
      options.onProgress?.({
        processed,
        total: objects.length,
        copied: copiedCount,
        skipped: skippedCount,
        missing: missingCount,
        bytesCopied,
      });
    }
  };

  // Do not let a failed run keep writing checkpoints after the caller starts a retry.
  const workers = Array.from({ length: concurrency }, () => worker());
  try {
    await Promise.all(workers);
  } catch (error) {
    cursor = objects.length;
    await Promise.allSettled(workers);
    throw error;
  }
  if (verifiedCount + missingCount !== objects.length) {
    throw new Error("incomplete object backup accounting");
  }

  // ADR-028 interaction: never mirror permanent deletes immediately.
  // Recycled files remain recoverable. Only absent objects enter delayed quarantine.
  const completedAt = now().toISOString();
  let quarantinedCount = 0;
  for (const [objectKey, entry] of priorManifest) {
    if (activeKeySet.has(objectKey)) continue;
    nextManifest.set(objectKey, {
      ...entry,
      keyFingerprint: entry.keyFingerprint ?? keyFingerprint,
      status: "quarantined",
      quarantinedSince: entry.quarantinedSince ?? completedAt,
    });
    quarantinedCount += 1;
  }

  const finalLines = Array.from(nextManifest.values())
    .sort((a, b) => a.objectKey.localeCompare(b.objectKey))
    .map((entry) => JSON.stringify(entry))
    .join("\n");
  writeAtomicTextFile(manifestPath, finalLines.length > 0 ? `${finalLines}\n` : "");

  const receipt: ObjectBackupReceipt = {
    schemaVersion: OBJECT_BACKUP_SCHEMA_VERSION,
    completedAt,
    targetLabel,
    activeObjectCount: objects.length,
    copiedCount,
    skippedCount,
    verifiedCount,
    missingCount,
    quarantinedCount,
    recoveredOrphanCount,
    totalBytes,
    databaseBackupSha256,
    encryptionKeyFingerprint: keyFingerprint,
    retentionQuarantineDays,
  };
  writeAtomicTextFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);

  return { receipt, manifestPath, receiptPath, missingObjectKeys };
}

export interface RestoreBackedUpObjectOptions {
  readonly backupDirectory: string;
  readonly objectKey: string;
  readonly key: Buffer;
  readonly outputPath: string;
  readonly expected?: Pick<AuthoritativeObjectSpec, "sizeBytes" | "checksumAlgorithm" | "checksum">;
}

export interface RestoreBackedUpObjectResult {
  readonly objectKey: string;
  readonly outputPath: string;
  readonly sizeBytes: number;
  readonly md5Base64: string;
  readonly sha256Hex: string;
  readonly ciphertextVerified: boolean;
}

/**
 * Isolated, no-clobber single-object restore & verification.
 * Verifies key fingerprint (when recorded), ciphertext SHA-256, AES-256-GCM
 * auth tag + AAD, decrypted byte count, and authoritative checksum before
 * exposing the restored file.
 */
export async function restoreBackedUpObjectToIsolatedFile(
  options: RestoreBackedUpObjectOptions,
): Promise<RestoreBackedUpObjectResult> {
  assertValidKey(options.key);
  assertValidObjectKey(options.objectKey);
  const keyFingerprint = fingerprintObjectBackupKey(options.key);

  const outputPath = resolve(options.outputPath);
  if (existsSync(outputPath)) {
    throw new Error(`no-clobber refusal: restore output already exists at ${outputPath}`);
  }

  const backupDir = resolve(options.backupDirectory);
  const manifest = loadObjectBackupManifest(join(backupDir, "object-backup-manifest.jsonl"));
  const entry = manifest.get(options.objectKey);
  if (!entry) {
    throw new Error(`object not found in backup manifest: ${options.objectKey}`);
  }
  if (entry.keyFingerprint && entry.keyFingerprint !== keyFingerprint) {
    throw new Error(
      `encryption key fingerprint mismatch: entry uses ${entry.keyFingerprint}, provided key is ${keyFingerprint}`,
    );
  }

  const encPath = encryptedObjectPath(backupDir, options.objectKey);
  if (!existsSync(encPath)) {
    throw new Error(`encrypted backup blob missing: ${encPath}`);
  }

  // Verify ciphertext integrity before decrypting
  const actualCiphertextSha256 = await sha256FileStreaming(encPath);
  if (actualCiphertextSha256 !== entry.ciphertextSha256) {
    throw new Error(`ciphertext SHA-256 mismatch for ${options.objectKey}`);
  }

  const decipher = createDecipheriv(
    "aes-256-gcm",
    options.key,
    Buffer.from(entry.ivHex, "hex"),
  );
  decipher.setAAD(aadForObject(options.objectKey));
  decipher.setAuthTag(Buffer.from(entry.authTagHex, "hex"));

  mkdirSync(dirname(outputPath), { recursive: true });
  const tmpPath = `${outputPath}.tmp-${randomBytes(6).toString("hex")}`;
  const md5Hash = createHash("md5");
  const sha256Hash = createHash("sha256");
  let actualBytes = 0;

  try {
    const input = createReadStream(encPath);
    const out = createWriteStream(tmpPath, { flags: "wx", mode: 0o600 });

    await pipeline(
      input,
      decipher,
      async function* (source) {
        for await (const chunk of source) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          actualBytes += buf.length;
          md5Hash.update(buf);
          sha256Hash.update(buf);
          yield buf;
        }
      },
      out,
    );

    const md5Base64 = md5Hash.digest("base64");
    const sha256Hex = sha256Hash.digest("hex");

    if (actualBytes !== entry.sizeBytes) {
      throw new Error(`restored size mismatch: expected ${entry.sizeBytes}, got ${actualBytes}`);
    }
    if (sha256Hex !== entry.plaintextSha256) {
      throw new Error(`restored plaintext SHA-256 mismatch for ${options.objectKey}`);
    }
    const expected = options.expected ?? entry;
    if (actualBytes !== expected.sizeBytes) {
      throw new Error(`expected size mismatch: expected ${expected.sizeBytes}, got ${actualBytes}`);
    }
    const actualChecksum = expected.checksumAlgorithm === "md5" ? md5Base64 : sha256Hex;
    if (actualChecksum !== expected.checksum) {
      throw new Error(`expected ${expected.checksumAlgorithm} checksum mismatch for ${options.objectKey}`);
    }

    renameSync(tmpPath, outputPath);
    return {
      objectKey: options.objectKey,
      outputPath,
      sizeBytes: actualBytes,
      md5Base64,
      sha256Hex,
      ciphertextVerified: true,
    };
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}
