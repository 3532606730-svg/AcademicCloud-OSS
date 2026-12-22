/**
 * ADR-077 Cloud-Independent Automatic Disaster Recovery engine.
 * - Zero dependency on Owner's personal computer.
 * - Client-side streaming AES-256-GCM encryption (96-bit random IV + AAD + 128-bit auth tag).
 * - Works with any S3-compatible independent cloud bucket (Cloudflare R2, Backblaze B2, AWS S3, cross-region OSS).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt } from "node:crypto";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough, Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip, gunzipSync, gzipSync } from "node:zlib";
import { openSqliteDatabaseReadOnly } from "../persistence/sqlite/database.js";

import { fingerprintObjectBackupKey, recoverableObjects, type AuthoritativeObjectSpec, type ObjectByteReader } from "./object-backup.js";
import type { S3CompatibleClient } from "./s3-sigv4-client.js";

const CLOUD_DR_MAGIC = Buffer.from("ACDR1\0", "ascii"); // 6 bytes
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface GfsRetentionPolicy {
  readonly keepDaily?: number;
  readonly keepWeekly?: number;
  readonly keepMonthly?: number;
}

export interface GfsRetentionPlan {
  readonly retain: string[];
  readonly prune: string[];
  readonly buckets: {
    readonly daily: number;
    readonly weekly: number;
    readonly monthly: number;
  };
}

function toIsoWeekKey(year: number, month: number, day: number): string {
  const d = new Date(Date.UTC(year, month - 1, day));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

/**
 * Grandfather-Father-Son (GFS) retention planner for daily encrypted DB backups.
 * Default low-cost policy: keep newest 7 daily, 4 weekly (ISO weeks), and 6 monthly snapshots (~14-17 files max).
 */
export function planGfsDatabaseRetention(
  keys: readonly string[],
  currentKey: string,
  policy: GfsRetentionPolicy = {},
): GfsRetentionPlan {
  const keepDaily = Math.max(1, policy.keepDaily ?? 7);
  const keepWeekly = Math.max(0, policy.keepWeekly ?? 4);
  const keepMonthly = Math.max(0, policy.keepMonthly ?? 6);

  const parsed = keys
    .filter((k) => k.startsWith("db/daily/") && k.endsWith(".sqlite.gz.enc"))
    .map((key) => {
      const m = /-(\d{4})(\d{2})(\d{2})-[a-f0-9]{8}\.sqlite\.gz\.enc$/u.exec(key);
      if (!m) return null;
      const year = Number(m[1]);
      const month = Number(m[2]);
      const day = Number(m[3]);
      return {
        key,
        stamp: `${m[1]}${m[2]}${m[3]}`,
        dayKey: `${m[1]}-${m[2]}-${m[3]}`,
        weekKey: toIsoWeekKey(year, month, day),
        monthKey: `${m[1]}-${m[2]}`,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((a, b) => (a.stamp === b.stamp ? (a.key < b.key ? 1 : -1) : a.stamp < b.stamp ? 1 : -1));

  const keptDays = new Set<string>();
  const keptWeeks = new Set<string>();
  const keptMonths = new Set<string>();
  const retained = new Set<string>([currentKey]);

  // First pass: prefer 1st-of-month snapshots for the monthly retention bucket (newest keepMonthly months)
  if (keepMonthly > 0) {
    for (const item of parsed) {
      if (item.dayKey.endsWith("-01") && !keptMonths.has(item.monthKey) && keptMonths.size < keepMonthly) {
        keptMonths.add(item.monthKey);
        retained.add(item.key);
      }
    }
  }

  for (const item of parsed) {
    let keep = item.key === currentKey;
    if (!keptDays.has(item.dayKey) && keptDays.size < keepDaily) {
      keptDays.add(item.dayKey);
      keep = true;
    }
    if (keepWeekly > 0 && !keptWeeks.has(item.weekKey) && keptWeeks.size < keepWeekly) {
      keptWeeks.add(item.weekKey);
      keep = true;
    }
    if (keepMonthly > 0 && !keptMonths.has(item.monthKey) && keptMonths.size < keepMonthly) {
      keptMonths.add(item.monthKey);
      keep = true;
    }
    if (keep) retained.add(item.key);
  }

  const retain: string[] = [];
  const prune: string[] = [];
  for (const item of parsed) {
    if (retained.has(item.key)) retain.push(item.key);
    else prune.push(item.key);
  }
  return {
    retain,
    prune,
    buckets: { daily: keptDays.size, weekly: keptWeeks.size, monthly: keptMonths.size },
  };
}

/**
 * Generates native Aliyun OSS Lifecycle XML enforcing true server-side GFS retention
 * even when DR RAM credentials have ZERO oss:DeleteObject permission:
 * - <prefix>/db/daily/    -> expire current & non-current versions after 7 days
 * - <prefix>/db/weekly/   -> expire current & non-current versions after 28 days (4 weeks)
 * - <prefix>/db/monthly/  -> expire current & non-current versions after 180 days (6 months)
 * - <prefix>/objects/manifests/ -> expire immutable generations after 30 days;
 *   the selected receipt retains a compressed recovery copy across expiration
 * - <prefix>/             -> expire non-current metadata/receipt versions after 30 days & abort incomplete multipart after 3 days
 */
export function buildAliyunOssGfsLifecycleXml(options: {
  prefix?: string;
  dailyDays?: number;
  weeklyDays?: number;
  monthlyDays?: number;
  noncurrentMetaDays?: number;
} = {}): string {
  const p = (options.prefix ?? "prod").replace(/^\/+|\/+$/gu, "");
  const pfx = (sub: string) => (p ? `${p}/${sub}` : sub);
  const dailyDays = Math.max(1, options.dailyDays ?? 7);
  const weeklyDays = Math.max(7, options.weeklyDays ?? 28);
  const monthlyDays = Math.max(30, options.monthlyDays ?? 180);
  const noncurrentMetaDays = Math.max(7, options.noncurrentMetaDays ?? 30);

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<LifecycleConfiguration>`,
    `  <Rule>`,
    `    <ID>ac-gfs-db-daily-${dailyDays}d</ID>`,
    `    <Prefix>${pfx("db/daily/")}</Prefix>`,
    `    <Status>Enabled</Status>`,
    `    <Expiration><Days>${dailyDays}</Days></Expiration>`,
    `    <NoncurrentVersionExpiration><NoncurrentDays>${dailyDays}</NoncurrentDays></NoncurrentVersionExpiration>`,
    `  </Rule>`,
    `  <Rule>`,
    `    <ID>ac-gfs-db-weekly-${weeklyDays}d</ID>`,
    `    <Prefix>${pfx("db/weekly/")}</Prefix>`,
    `    <Status>Enabled</Status>`,
    `    <Expiration><Days>${weeklyDays}</Days></Expiration>`,
    `    <NoncurrentVersionExpiration><NoncurrentDays>${weeklyDays}</NoncurrentDays></NoncurrentVersionExpiration>`,
    `  </Rule>`,
    `  <Rule>`,
    `    <ID>ac-gfs-db-monthly-${monthlyDays}d</ID>`,
    `    <Prefix>${pfx("db/monthly/")}</Prefix>`,
    `    <Status>Enabled</Status>`,
    `    <Expiration><Days>${monthlyDays}</Days></Expiration>`,
    `    <NoncurrentVersionExpiration><NoncurrentDays>${monthlyDays}</NoncurrentDays></NoncurrentVersionExpiration>`,
    `  </Rule>`,
    `  <Rule>`,
    `    <ID>ac-cleanup-db-receipt-noncurrent-${noncurrentMetaDays}d</ID>`,
    `    <Prefix>${pfx("db/latest-cloud-dr-receipt.json")}</Prefix>`,
    `    <Status>Enabled</Status>`,
    `    <NoncurrentVersionExpiration><NoncurrentDays>${noncurrentMetaDays}</NoncurrentDays></NoncurrentVersionExpiration>`,
    `  </Rule>`,
    `  <Rule>`,
    `    <ID>ac-cleanup-objects-noncurrent-${noncurrentMetaDays}d</ID>`,
    `    <Prefix>${pfx("objects/")}</Prefix>`,
    `    <Status>Enabled</Status>`,
    `    <NoncurrentVersionExpiration><NoncurrentDays>${noncurrentMetaDays}</NoncurrentDays></NoncurrentVersionExpiration>`,
    `  </Rule>`,
    `  <Rule>`,
    `    <ID>ac-cleanup-manifest-generations-${noncurrentMetaDays}d</ID>`,
    `    <Prefix>${pfx("objects/manifests/")}</Prefix>`,
    `    <Status>Enabled</Status>`,
    `    <Expiration><Days>${noncurrentMetaDays}</Days></Expiration>`,
    `  </Rule>`,
    `  <Rule>`,
    `    <ID>ac-cleanup-multipart-3d</ID>`,
    `    <Prefix>${p ? `${p}/` : ""}</Prefix>`,
    `    <Status>Enabled</Status>`,
    `    <AbortMultipartUpload><Days>3</Days></AbortMultipartUpload>`,
    `  </Rule>`,
    `</LifecycleConfiguration>`,
  ].join("\n");
}

export interface CloudDrDatabaseReceipt {
  readonly schemaVersion: 1;
  readonly targetLabel: string;
  readonly completedAt: string;
  readonly remoteKey: string;
  readonly weeklyRemoteKey?: string | null;
  readonly monthlyRemoteKey?: string | null;
  readonly databaseSchemaVersion: number;
  readonly plaintextBytes: number;
  readonly plaintextSha256: string;
  readonly ciphertextBytes: number;
  readonly ciphertextSha256: string;
  readonly encryptionKeyFingerprint: string;
  readonly sourceCommit: string | null;
  readonly prunedCount?: number;
  readonly prunedSkippedNoDelete?: boolean;
  readonly retentionPolicy?: { readonly daily: number; readonly weekly: number; readonly monthly: number };
}

export interface CloudDrObjectManifestEntry {
  readonly objectKey: string;
  readonly remoteKey: string;
  readonly plaintextBytes: number;
  readonly plaintextSha256: string;
  readonly plaintextMd5Base64: string;
  readonly ciphertextBytes: number;
  readonly ciphertextSha256: string;
  readonly encryptionKeyFingerprint: string;
  readonly backedUpAt: string;
}

export interface CloudDrObjectReceipt {
  readonly schemaVersion: 1;
  readonly targetLabel: string;
  readonly completedAt: string;
  readonly databaseSchemaVersion: number;
  readonly encryptionKeyFingerprint: string;
  readonly activeObjectCount: number;
  readonly copiedCount: number;
  readonly skippedCount: number;
  readonly missingCount: number;
  readonly copiedBytes: number;
  readonly manifestRemoteKey: string;
  readonly manifestSha256: string;
  // The receipt is the atomic commit point. Its compressed recovery copy preserves
  // the selected manifest even after old immutable generations expire by lifecycle.
  readonly manifestRecoveryGzipBase64?: string;
  readonly activeObjectKeys?: readonly string[];
  readonly partial?: boolean;
}

function assertKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error("Cloud DR encryption key must be exactly 32 bytes (256-bit)");
  }
}

function readDbMeta(sqlitePath: string, includeObjects = false) {
  const db = openSqliteDatabaseReadOnly(sqlitePath);
  try {
    const qc = db.pragma("quick_check", { simple: true });
    if (qc !== "ok") throw new Error(`SQLite quick_check failed before cloud DR push: ${String(qc)}`);
    const verRow = db.prepare<[], { v: number | null }>("SELECT MAX(version) AS v FROM schema_migrations").get();
    const schemaVersion = Number(verRow?.v ?? 0);
    return { schemaVersion, activeObjects: includeObjects ? recoverableObjects(db) : [] };
  } finally {
    db.close();
  }
}

/**
 * Encrypts a readable stream into format:
 *   [6B MAGIC "ACDR1\0"][12B IV][ciphertext...][16B GCM auth tag]
 * Backpressure spans every stage; memory is bounded by the multipart part and
 * stream buffers rather than the source object's length.
 */
async function encryptAndUploadStream(options: {
  client: S3CompatibleClient;
  remoteKey: string;
  source: Readable;
  expected?: AuthoritativeObjectSpec;
  key: Buffer;
  compressGzip: boolean;
  partSizeBytes?: number;
}): Promise<{ plaintextBytes: number; plaintextSha256: string; plaintextMd5Base64: string; ciphertextBytes: number; ciphertextSha256: string }> {
  assertKey(options.key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", options.key, iv);
  cipher.setAAD(Buffer.from(options.remoteKey, "utf8"));

  const plainSha = createHash("sha256");
  const plainMd5 = createHash("md5");
  let plaintextBytes = 0;

  const cipherSha = createHash("sha256");
  let ciphertextBytes = 0;

  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      plaintextBytes += chunk.length;
      plainSha.update(chunk);
      plainMd5.update(chunk);
      callback(null, chunk);
    },
    flush(callback) {
      // Refuse bad bytes before ending the upload. The DR writer needs no delete rights.
      const expected = options.expected;
      if (expected) {
        if (plaintextBytes !== expected.sizeBytes) return callback(new Error(`size mismatch for ${expected.objectKey}`));
        const digest = expected.checksumAlgorithm === "md5"
          ? plainMd5.copy().digest("base64") : plainSha.copy().digest("hex");
        if (digest !== expected.checksum) return callback(new Error(`${expected.checksumAlgorithm} checksum mismatch for ${expected.objectKey}`));
      }
      callback();
    },
  });
  let headerWritten = false;
  const writeFrame = (stream: Transform, chunk: Buffer) => {
    cipherSha.update(chunk);
    ciphertextBytes += chunk.length;
    stream.push(chunk);
  };
  const writeHeader = (stream: Transform) => {
    if (!headerWritten) {
      writeFrame(stream, Buffer.concat([CLOUD_DR_MAGIC, iv]));
      headerWritten = true;
    }
  };
  const framing = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      writeHeader(this);
      writeFrame(this, chunk);
      callback();
    },
    flush(callback) {
      writeHeader(this);
      writeFrame(this, cipher.getAuthTag());
      callback();
    },
  });
  const outStream = new PassThrough();
  const encryptionPromise = options.compressGzip
    ? pipeline(options.source, meter, createGzip({ level: 6 }), cipher, framing, outStream)
    : pipeline(options.source, meter, cipher, framing, outStream);
  const uploadPromise = options.client.putObjectStreamMultipart(
    options.remoteKey,
    outStream,
    "application/octet-stream",
    options.partSizeBytes,
  );
  try {
    await Promise.all([encryptionPromise, uploadPromise]);
  } catch (error) {
    // An upload failure must cancel its producer, and vice versa. Settle both
    // promises so network/source errors never become unhandled rejections.
    outStream.destroy(error instanceof Error ? error : new Error(String(error)));
    await Promise.allSettled([encryptionPromise, uploadPromise]);
    throw error;
  }

  return {
    plaintextBytes,
    plaintextSha256: plainSha.digest("hex"),
    plaintextMd5Base64: plainMd5.digest("base64"),
    ciphertextBytes,
    ciphertextSha256: cipherSha.digest("hex"),
  };
}

/**
 * Downloads via constant-memory streaming, verifies ciphertext SHA-256, decrypts AES-256-GCM
 * (and optional gunzip), and writes atomically to an isolated output file
 * (forbids overwriting an existing target; peak RAM < 8 MiB even for multi-hundred-MiB blobs).
 */
export async function downloadAndDecryptCloudArtifact(options: {
  client: S3CompatibleClient;
  remoteKey: string;
  key: Buffer;
  outputPath: string;
  decompressGzip: boolean;
  expectedCiphertextSha256?: string;
  expectedPlaintextSha256?: string;
}): Promise<{ plaintextBytes: number; plaintextSha256: string; ciphertextBytes: number; ciphertextSha256: string }> {
  assertKey(options.key);
  const resolvedOut = resolve(options.outputPath);
  if (existsSync(resolvedOut)) {
    throw new Error(`refusing to overwrite existing output file: ${resolvedOut}`);
  }
  mkdirSync(dirname(resolvedOut), { recursive: true });

  const remoteStream = await options.client.getObjectStream(options.remoteKey);
  if (!remoteStream) throw new Error(`remote cloud DR object not found: ${options.remoteKey}`);

  const tmpEnc = `${resolvedOut}.enc-${randomBytes(6).toString("hex")}`;
  const tmpOut = `${resolvedOut}.tmp-${randomBytes(6).toString("hex")}`;

  try {
    // Stage 1: stream encrypted bytes to temp file while hashing ciphertext SHA-256
    const cipherSha = createHash("sha256");
    let ciphertextBytes = 0;
    const cipherMeter = new PassThrough();
    cipherMeter.on("data", (chunk: Buffer) => {
      ciphertextBytes += chunk.length;
      cipherSha.update(chunk);
    });
    await pipeline(remoteStream, cipherMeter, createWriteStream(tmpEnc, { mode: 0o600 }));

    const minLen = CLOUD_DR_MAGIC.length + IV_BYTES + TAG_BYTES;
    if (ciphertextBytes < minLen) {
      throw new Error("invalid cloud DR artifact header");
    }

    const actualCipherSha = cipherSha.digest("hex");
    if (options.expectedCiphertextSha256 && actualCipherSha !== options.expectedCiphertextSha256) {
      throw new Error(`cloud DR ciphertext SHA-256 mismatch: expected ${options.expectedCiphertextSha256}, got ${actualCipherSha}`);
    }

    // Stage 2: read 6B magic + 12B IV + trailing 16B GCM auth tag without loading payload into RAM
    const headerBuf = Buffer.alloc(CLOUD_DR_MAGIC.length + IV_BYTES);
    const tag = Buffer.alloc(TAG_BYTES);
    const fd = openSync(tmpEnc, "r");
    try {
      const hRead = readSync(fd, headerBuf, 0, headerBuf.length, 0);
      const tRead = readSync(fd, tag, 0, TAG_BYTES, ciphertextBytes - TAG_BYTES);
      if (hRead !== headerBuf.length || tRead !== TAG_BYTES) {
        throw new Error("invalid cloud DR artifact framing");
      }
    } finally {
      closeSync(fd);
    }

    if (!headerBuf.subarray(0, CLOUD_DR_MAGIC.length).equals(CLOUD_DR_MAGIC)) {
      throw new Error("invalid cloud DR artifact header");
    }
    const iv = headerBuf.subarray(CLOUD_DR_MAGIC.length, CLOUD_DR_MAGIC.length + IV_BYTES);

    // Stage 3: stream-decrypt ciphertext slice -> (optional gunzip) -> plaintext SHA-256 -> tmpOut
    const decipher = createDecipheriv("aes-256-gcm", options.key, iv);
    decipher.setAAD(Buffer.from(options.remoteKey, "utf8"));
    decipher.setAuthTag(tag);

    const plainSha = createHash("sha256");
    let plaintextBytes = 0;
    const plainMeter = new PassThrough();
    plainMeter.on("data", (chunk: Buffer) => {
      plaintextBytes += chunk.length;
      plainSha.update(chunk);
    });

    const cipherStart = CLOUD_DR_MAGIC.length + IV_BYTES;
    const cipherEndInclusive = ciphertextBytes - TAG_BYTES - 1;
    const sourceStream =
      cipherEndInclusive >= cipherStart
        ? createReadStream(tmpEnc, { start: cipherStart, end: cipherEndInclusive })
        : Readable.from([]);

    if (options.decompressGzip) {
      await pipeline(sourceStream, decipher, createGunzip(), plainMeter, createWriteStream(tmpOut, { mode: 0o600 }));
    } else {
      await pipeline(sourceStream, decipher, plainMeter, createWriteStream(tmpOut, { mode: 0o600 }));
    }

    const actualPlainSha = plainSha.digest("hex");
    if (options.expectedPlaintextSha256 && actualPlainSha !== options.expectedPlaintextSha256) {
      throw new Error(`cloud DR plaintext SHA-256 mismatch: expected ${options.expectedPlaintextSha256}, got ${actualPlainSha}`);
    }
    renameSync(tmpOut, resolvedOut);
    return {
      plaintextBytes,
      plaintextSha256: actualPlainSha,
      ciphertextBytes,
      ciphertextSha256: actualCipherSha,
    };
  } catch (error) {
    rmSync(tmpOut, { force: true });
    throw error;
  } finally {
    rmSync(tmpEnc, { force: true });
  }
}

export async function pushEncryptedDatabaseBackupToCloud(options: {
  client: S3CompatibleClient;
  sqliteBackupPath: string;
  key: Buffer;
  targetLabel: string;
  sourceCommit?: string | null;
  localReceiptPath?: string | null;
  partSizeBytes?: number;
  allowKeyRotation?: boolean;
  keepDaily?: number;
  keepWeekly?: number;
  keepMonthly?: number;
}): Promise<CloudDrDatabaseReceipt> {
  assertKey(options.key);
  const keyFingerprint = fingerprintObjectBackupKey(options.key);
  const resolved = resolve(options.sqliteBackupPath);
  if (!existsSync(resolved)) throw new Error(`SQLite backup not found: ${resolved}`);
  const { schemaVersion } = readDbMeta(resolved);
  const fileSize = statSync(resolved).size;
  if (fileSize === 0) throw new Error("SQLite backup is empty");

  // Cross-run key-fingerprint guard: refuse silent key divergence against existing cloud DR DB receipt
  if (!options.allowKeyRotation) {
    const prevBuf = await options.client.getObjectBuffer("db/latest-cloud-dr-receipt.json");
    if (prevBuf) {
      let prevReceipt: Partial<CloudDrDatabaseReceipt> | null = null;
      try {
        prevReceipt = JSON.parse(prevBuf.toString("utf8")) as Partial<CloudDrDatabaseReceipt>;
      } catch {
        throw new Error("cloud DR existing db/latest-cloud-dr-receipt.json is corrupted");
      }
      if (
        typeof prevReceipt.encryptionKeyFingerprint === "string" &&
        prevReceipt.encryptionKeyFingerprint !== keyFingerprint
      ) {
        throw new Error(
          `cloud DR DB encryption key mismatch: remote uses ${prevReceipt.encryptionKeyFingerprint}, provided key is ${keyFingerprint}`,
        );
      }
    }
  }

  // Compute deterministic plaintext sha prefix for unique no-clobber remote key
  const preSha = createHash("sha256");
  for await (const chunk of createReadStream(resolved)) preSha.update(chunk as Buffer);
  const preShaHex = preSha.digest("hex");

  const now = new Date();
  const stamp = now.toISOString().slice(0, 10).replace(/-/gu, "");
  const isoWeek = toIsoWeekKey(now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate());
  const monthStamp = now.toISOString().slice(0, 7);
  const remoteKey = `db/daily/academiccloud-schema${schemaVersion}-${stamp}-${preShaHex.slice(0, 8)}.sqlite.gz.enc`;

  const uploaded = await encryptAndUploadStream({
    client: options.client,
    remoteKey,
    source: createReadStream(resolved),
    key: options.key,
    compressGzip: true,
    ...(options.partSizeBytes ? { partSizeBytes: options.partSizeBytes } : {}),
  });

  if (uploaded.plaintextSha256 !== preShaHex) {
    throw new Error("SQLite backup file mutated during cloud DR upload");
  }

  // Tiered GFS prefix snapshots for server-side OSS Lifecycle rules (db/weekly/ 28d, db/monthly/ 180d).
  // Uploaded at most once per ISO week / once per calendar month (zero redundant uploads on other days).
  const keepDaily = options.keepDaily ?? 7;
  const keepWeekly = options.keepWeekly ?? 4;
  const keepMonthly = options.keepMonthly ?? 6;

  let weeklyRemoteKey: string | null = null;
  if (keepWeekly > 0) {
    const existingWeekly = (await options.client.listObjects("db/weekly/")).map((o) =>
      options.client.relativeKeyFromFull(o.key),
    );
    const hasCurrentWeek = existingWeekly.some((k) => k.includes(`-${isoWeek}-`) && k.endsWith(".sqlite.gz.enc"));
    if (!hasCurrentWeek) {
      weeklyRemoteKey = `db/weekly/academiccloud-schema${schemaVersion}-${isoWeek}-${preShaHex.slice(0, 8)}.sqlite.gz.enc`;
      await encryptAndUploadStream({
        client: options.client,
        remoteKey: weeklyRemoteKey,
        source: createReadStream(resolved),
        key: options.key,
        compressGzip: true,
        ...(options.partSizeBytes ? { partSizeBytes: options.partSizeBytes } : {}),
      });
    }
  }

  let monthlyRemoteKey: string | null = null;
  if (keepMonthly > 0) {
    const existingMonthly = (await options.client.listObjects("db/monthly/")).map((o) =>
      options.client.relativeKeyFromFull(o.key),
    );
    const hasCurrentMonth = existingMonthly.some((k) => k.includes(`-${monthStamp}-`) && k.endsWith(".sqlite.gz.enc"));
    if (!hasCurrentMonth) {
      monthlyRemoteKey = `db/monthly/academiccloud-schema${schemaVersion}-${monthStamp}-${preShaHex.slice(0, 8)}.sqlite.gz.enc`;
      await encryptAndUploadStream({
        client: options.client,
        remoteKey: monthlyRemoteKey,
        source: createReadStream(resolved),
        key: options.key,
        compressGzip: true,
        ...(options.partSizeBytes ? { partSizeBytes: options.partSizeBytes } : {}),
      });
    }
  }

  // Optional client-side GFS pruning (gracefully skips on HTTP 403 when append-only RAM relies on OSS Lifecycle rules).
  let prunedCount = 0;
  let prunedSkippedNoDelete = false;
  const tryPrune = async (keysToDelete: readonly string[]) => {
    for (const k of keysToDelete) {
      if (prunedSkippedNoDelete) break;
      try {
        await options.client.deleteObject(k);
        prunedCount += 1;
      } catch (err) {
        if (err instanceof Error && /HTTP 403/u.test(err.message)) {
          prunedSkippedNoDelete = true;
          break;
        }
        throw err;
      }
    }
  };

  if (keepDaily > 0) {
    const dailyObjs = await options.client.listObjects("db/daily/");
    const relKeys = dailyObjs.map((o) => options.client.relativeKeyFromFull(o.key));
    const plan = planGfsDatabaseRetention(relKeys, remoteKey, { keepDaily, keepWeekly, keepMonthly });
    await tryPrune(plan.prune);
  }
  if (keepWeekly > 0 && !prunedSkippedNoDelete) {
    const weeklyKeys = (await options.client.listObjects("db/weekly/"))
      .map((o) => options.client.relativeKeyFromFull(o.key))
      .filter((k) => k.startsWith("db/weekly/") && k.endsWith(".sqlite.gz.enc"))
      .sort()
      .reverse();
    await tryPrune(weeklyKeys.slice(keepWeekly).filter((k) => k !== weeklyRemoteKey));
  }
  if (keepMonthly > 0 && !prunedSkippedNoDelete) {
    const monthlyKeys = (await options.client.listObjects("db/monthly/"))
      .map((o) => options.client.relativeKeyFromFull(o.key))
      .filter((k) => k.startsWith("db/monthly/") && k.endsWith(".sqlite.gz.enc"))
      .sort()
      .reverse();
    await tryPrune(monthlyKeys.slice(keepMonthly).filter((k) => k !== monthlyRemoteKey));
  }

  const receipt: CloudDrDatabaseReceipt = {
    schemaVersion: 1,
    targetLabel: options.targetLabel,
    completedAt: now.toISOString(),
    remoteKey,
    ...(weeklyRemoteKey ? { weeklyRemoteKey } : {}),
    ...(monthlyRemoteKey ? { monthlyRemoteKey } : {}),
    databaseSchemaVersion: schemaVersion,
    plaintextBytes: uploaded.plaintextBytes,
    plaintextSha256: uploaded.plaintextSha256,
    ciphertextBytes: uploaded.ciphertextBytes,
    ciphertextSha256: uploaded.ciphertextSha256,
    encryptionKeyFingerprint: keyFingerprint,
    sourceCommit: options.sourceCommit ?? null,
    prunedCount,
    ...(prunedSkippedNoDelete ? { prunedSkippedNoDelete: true } : {}),
    retentionPolicy: { daily: keepDaily, weekly: keepWeekly, monthly: keepMonthly },
  };

  const receiptJson = `${JSON.stringify(receipt, null, 2)}\n`;
  await options.client.putObject("db/latest-cloud-dr-receipt.json", Buffer.from(receiptJson, "utf8"), "application/json");
  if (options.localReceiptPath) {
    const localResolved = resolve(options.localReceiptPath);
    mkdirSync(dirname(localResolved), { recursive: true });
    const tmp = `${localResolved}.tmp-${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, receiptJson, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, localResolved);
  }
  return receipt;
}

export async function restoreEncryptedDatabaseBackupFromCloud(options: {
  client: S3CompatibleClient;
  key: Buffer;
  outputPath: string;
  remoteKey?: string;
}): Promise<{ receipt: CloudDrDatabaseReceipt | null; restoredPath: string; plaintextSha256: string; quickCheck: string }> {
  let receipt: CloudDrDatabaseReceipt | null = null;
  let targetRemoteKey = options.remoteKey;
  if (!targetRemoteKey) {
    const raw = await options.client.getObjectBuffer("db/latest-cloud-dr-receipt.json");
    if (!raw) throw new Error("db/latest-cloud-dr-receipt.json not found in cloud DR bucket");
    receipt = JSON.parse(raw.toString("utf8")) as CloudDrDatabaseReceipt;
    if (receipt.encryptionKeyFingerprint !== fingerprintObjectBackupKey(options.key)) {
      throw new Error("cloud DR key fingerprint mismatch against latest receipt");
    }
    targetRemoteKey = receipt.remoteKey;
  }

  const dec = await downloadAndDecryptCloudArtifact({
    client: options.client,
    remoteKey: targetRemoteKey,
    key: options.key,
    outputPath: options.outputPath,
    decompressGzip: true,
    ...(receipt ? { expectedCiphertextSha256: receipt.ciphertextSha256, expectedPlaintextSha256: receipt.plaintextSha256 } : {}),
  });

  const db = openSqliteDatabaseReadOnly(options.outputPath);
  let quickCheck = "failed";
  try {
    quickCheck = String(db.pragma("quick_check", { simple: true }));
    if (quickCheck !== "ok") throw new Error(`restored SQLite quick_check failed: ${quickCheck}`);
  } finally {
    db.close();
  }
  return { receipt, restoredPath: resolve(options.outputPath), plaintextSha256: dec.plaintextSha256, quickCheck };
}

function serializeManifest(entries: Map<string, CloudDrObjectManifestEntry>): { buffer: Buffer; sha256: string } {
  const ordered = Array.from(entries.values()).sort((a, b) => (a.objectKey < b.objectKey ? -1 : a.objectKey > b.objectKey ? 1 : 0));
  const lines = ordered.map((e) => JSON.stringify(e)).join("\n");
  const buffer = Buffer.from(lines ? `${lines}\n` : "", "utf8");
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  return { buffer, sha256 };
}

async function readCloudDrManifest(
  client: S3CompatibleClient,
  receipt: Partial<CloudDrObjectReceipt> | null,
): Promise<Buffer | null> {
  const remoteKey = receipt?.manifestRemoteKey || "objects/manifest.jsonl";
  const manifest = await client.getObjectBuffer(remoteKey);
  if (manifest) return manifest;
  // Lifecycle can expire a generation during prolonged downtime. The recovery
  // copy is committed in the same atomic object PUT as its pointer and hash.
  if (receipt?.manifestRecoveryGzipBase64) {
    return gunzipSync(Buffer.from(receipt.manifestRecoveryGzipBase64, "base64"));
  }
  if (receipt?.manifestSha256) throw new Error(`cloud DR committed manifest not found: ${remoteKey}`);
  return null;
}

function backupBlobKey(identity: string): string {
  const hash = createHash("sha256").update(identity,"utf8").digest("hex");
  return `objects/blobs/${hash.slice(0, 2)}/${hash}.enc`;
}

function coversOriginal(entry: CloudDrObjectManifestEntry | undefined, object: AuthoritativeObjectSpec) {
  return entry !== undefined && entry.plaintextBytes === object.sizeBytes &&
    (object.checksumAlgorithm === "md5" ? entry.plaintextMd5Base64 : entry.plaintextSha256) === object.checksum;
}

export async function syncObjectsToCloudDr(options: {
  client: S3CompatibleClient;
  sqliteBackupPath: string;
  key: Buffer;
  targetLabel: string;
  reader: ObjectByteReader;
  partSizeBytes?: number;
  checkpointEvery?: number;
  allowManifestRebuild?: boolean;
  onProgress?: (progress: { done: number; total: number; copied: number; skipped: number; missing: number }) => void;
}): Promise<CloudDrObjectReceipt> {
  assertKey(options.key);
  const keyFingerprint = fingerprintObjectBackupKey(options.key);
  const { schemaVersion, activeObjects } = readDbMeta(resolve(options.sqliteBackupPath), true);

  // Load existing cloud manifest + receipt (if present) and verify key fingerprint + manifestSha256!
  const receiptRemoteKey = "objects/latest-object-dr-receipt.json";
  const manifestByObjectKey = new Map<string, CloudDrObjectManifestEntry>();
  const existingReceiptBuf = await options.client.getObjectBuffer(receiptRemoteKey);
  let prevReceipt: Partial<CloudDrObjectReceipt> | null = null;
  if (existingReceiptBuf) {
    try {
      prevReceipt = JSON.parse(existingReceiptBuf.toString("utf8")) as Partial<CloudDrObjectReceipt>;
    } catch {
      throw new Error("cloud DR existing objects/latest-object-dr-receipt.json is corrupted");
    }
    if (
      typeof prevReceipt.encryptionKeyFingerprint === "string" &&
      prevReceipt.encryptionKeyFingerprint !== keyFingerprint
    ) {
      throw new Error(
        `cloud DR encryption key mismatch: receipt uses ${prevReceipt.encryptionKeyFingerprint}, provided key is ${keyFingerprint}`,
      );
    }
  }

  const existingManifestBuf = await readCloudDrManifest(options.client, prevReceipt);
  const currentManifestSha256 = existingManifestBuf ? createHash("sha256").update(existingManifestBuf).digest("hex") : "";
  if (
    !options.allowManifestRebuild &&
    prevReceipt?.manifestSha256 &&
    existingManifestBuf &&
    currentManifestSha256 !== prevReceipt.manifestSha256
  ) {
    throw new Error(
      `cloud DR manifest integrity mismatch: receipt expects ${prevReceipt.manifestSha256}, remote manifest is ${currentManifestSha256}`,
    );
  }
  if (existingManifestBuf) {
    for (const line of existingManifestBuf.toString("utf8").split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const entry = JSON.parse(trimmed) as CloudDrObjectManifestEntry;
      if (entry.encryptionKeyFingerprint !== keyFingerprint) {
        throw new Error(
          `cloud DR encryption key mismatch: manifest uses ${entry.encryptionKeyFingerprint}, provided key is ${keyFingerprint}`,
        );
      }
      manifestByObjectKey.set(entry.objectKey, entry);
    }
  }

  let copiedCount = 0;
  let skippedCount = 0;
  let missingCount = 0;
  let copiedBytes = 0;
  let done = 0;
  let unflushedCount = 0;
  const checkpointEvery = Math.max(1, options.checkpointEvery ?? 10);

  const persistManifestAndReceipt = async (partial: boolean): Promise<CloudDrObjectReceipt> => {
    const serialized = serializeManifest(manifestByObjectKey);
    const manifestRemoteKey = `objects/manifests/${serialized.sha256}.jsonl`;
    // Content-addressed generations are never overwritten. A failed pointer PUT
    // leaves the previously committed generation readable by concurrent verifiers.
    // Apply the generated manifests/ lifecycle rule before deploying this producer:
    // no-delete credentials cannot prune unreferenced current-object generations.
    if (!(await options.client.headObject(manifestRemoteKey)).exists) {
      try {
        await options.client.putObject(manifestRemoteKey, serialized.buffer, "application/x-ndjson", { ifNoneMatchStar: true });
      } catch (error) {
        // Another writer may have published the identical content after our HEAD.
        const concurrentManifest = await options.client.getObjectBuffer(manifestRemoteKey);
        if (!concurrentManifest?.equals(serialized.buffer)) throw error;
      }
    }
    const receipt: CloudDrObjectReceipt = {
      schemaVersion: 1,
      targetLabel: options.targetLabel,
      completedAt: new Date().toISOString(),
      databaseSchemaVersion: schemaVersion,
      encryptionKeyFingerprint: keyFingerprint,
      activeObjectCount: activeObjects.length,
      copiedCount,
      skippedCount,
      missingCount,
      copiedBytes,
      manifestRemoteKey,
      manifestSha256: serialized.sha256,
      manifestRecoveryGzipBase64: gzipSync(serialized.buffer).toString("base64"),
      activeObjectKeys: activeObjects.map((obj) => obj.objectKey),
      ...(partial ? { partial: true } : {}),
    };
    await options.client.putObject(receiptRemoteKey, Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, "utf8"), "application/json");
    unflushedCount = 0;
    return receipt;
  };

  for (const obj of activeObjects) {
    const prev = manifestByObjectKey.get(obj.objectKey);
    // New content must not replace the bytes referenced by a committed manifest.
    const remoteKey = backupBlobKey(JSON.stringify([obj.objectKey, obj.checksumAlgorithm, obj.checksum]));
    if (prev && coversOriginal(prev, obj) &&
        (prev.remoteKey === remoteKey || prev.remoteKey === backupBlobKey(obj.objectKey))) {
      const head = await options.client.headObject(prev.remoteKey);
      if (head.exists && (head.contentLength === null || head.contentLength === prev.ciphertextBytes)) {
        skippedCount += 1;
        done += 1;
        options.onProgress?.({ done, total: activeObjects.length, copied: copiedCount, skipped: skippedCount, missing: missingCount });
        continue;
      }
    }

    const srcStream = await options.reader(obj.objectKey);
    if (!srcStream) {
      missingCount += 1;
      done += 1;
      options.onProgress?.({ done, total: activeObjects.length, copied: copiedCount, skipped: skippedCount, missing: missingCount });
      continue;
    }

    const uploaded = await encryptAndUploadStream({
      client: options.client,
      remoteKey,
      source: srcStream,
      expected: obj,
      key: options.key,
      compressGzip: false,
      ...(options.partSizeBytes ? { partSizeBytes: options.partSizeBytes } : {}),
    });

    const entry: CloudDrObjectManifestEntry = {
      objectKey: obj.objectKey,
      remoteKey,
      plaintextBytes: uploaded.plaintextBytes,
      plaintextSha256: uploaded.plaintextSha256,
      plaintextMd5Base64: uploaded.plaintextMd5Base64,
      ciphertextBytes: uploaded.ciphertextBytes,
      ciphertextSha256: uploaded.ciphertextSha256,
      encryptionKeyFingerprint: keyFingerprint,
      backedUpAt: new Date().toISOString(),
    };
    manifestByObjectKey.set(obj.objectKey, entry);
    copiedCount += 1;
    unflushedCount += 1;
    copiedBytes += uploaded.plaintextBytes;
    done += 1;
    options.onProgress?.({ done, total: activeObjects.length, copied: copiedCount, skipped: skippedCount, missing: missingCount });

    if (unflushedCount >= checkpointEvery && done < activeObjects.length) {
      await persistManifestAndReceipt(true);
    }
  }

  if (missingCount > 0) {
    await persistManifestAndReceipt(true);
    throw new Error(`cloud DR sync incomplete: ${missingCount} active source object(s) missing; checkpoint retained for retry`);
  }
  return persistManifestAndReceipt(false);
}

export interface CloudDrVerificationReceipt {
  readonly schemaVersion: 1;
  readonly verifiedAt: string;
  readonly encryptionKeyFingerprint: string;
  readonly manifestSha256: string;
  readonly totalManifestEntries: number;
  readonly sampledCount: number;
  readonly verifiedCount: number;
  readonly orphanBlobCount: number;
  readonly dbRestoreQuickCheck: string | null;
  /** Present only when the restored database was reconciled with this manifest. */
  readonly databaseSha256?: string;
  readonly databaseObjectCount?: number;
}

export function checkedSampleSize(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("--sample must be a positive safe integer");
  return value;
}

/**
 * Cryptographic sampling / full integrity drill:
 * - Verifies manifest SHA-256 against latest receipt.
 * - Audits remote `objects/blobs/` inventory: fails closed if any manifest-tracked blob is missing,
 *   and reports orphan remote blobs not referenced by the manifest.
 * - Uses cryptographically unbiased Fisher-Yates sampling (`randomInt`) when `!verifyAll`.
 * - Optionally restores SQLite and checks every recoverable file against this manifest,
 *   including recycle-bin originals, even when only sampling object bytes.
 * - Persists `objects/latest-verification-receipt.json` to S3 unless readOnly is set.
 */
export async function verifyCloudDrSample(options: {
  client: S3CompatibleClient;
  key: Buffer;
  sampleSize?: number;
  verifyAll?: boolean;
  verifyDatabaseRestore?: boolean;
  readOnly?: boolean;
  tempDir?: string;
}): Promise<CloudDrVerificationReceipt & { receiptPublished?: false }> {
  if (options.readOnly !== undefined && typeof options.readOnly !== "boolean") throw new Error("Invalid readOnly option");
  const sampleSize = options.sampleSize === undefined ? 5 : checkedSampleSize(options.sampleSize);
  assertKey(options.key);
  const keyFingerprint = fingerprintObjectBackupKey(options.key);
  const receiptBuf = await options.client.getObjectBuffer("objects/latest-object-dr-receipt.json");
  if (!receiptBuf) throw new Error("objects/latest-object-dr-receipt.json not found in cloud DR bucket");
  const receipt = JSON.parse(receiptBuf.toString("utf8")) as CloudDrObjectReceipt;
  if (receipt.encryptionKeyFingerprint !== keyFingerprint) {
    throw new Error("cloud DR key fingerprint mismatch against object DR receipt");
  }
  const counts = [receipt.activeObjectCount, receipt.copiedCount, receipt.skippedCount, receipt.missingCount];
  if (
    receipt.partial ||
    counts.some((count) => !Number.isSafeInteger(count) || count < 0) ||
    receipt.missingCount !== 0 ||
    receipt.copiedCount + receipt.skippedCount !== receipt.activeObjectCount
  ) {
    throw new Error("cloud DR verification refused: incomplete active-object coverage in sync receipt");
  }

  const manifestBuf = await readCloudDrManifest(options.client, receipt);
  if (!manifestBuf) throw new Error("objects/manifest.jsonl not found in cloud DR bucket");
  const actualManifestSha = createHash("sha256").update(manifestBuf).digest("hex");
  if (receipt.manifestSha256 && actualManifestSha !== receipt.manifestSha256) {
    throw new Error(`cloud DR manifest SHA-256 mismatch: expected ${receipt.manifestSha256}, got ${actualManifestSha}`);
  }

  const entries: CloudDrObjectManifestEntry[] = [];
  for (const line of manifestBuf.toString("utf8").split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    entries.push(JSON.parse(trimmed) as CloudDrObjectManifestEntry);
  }
  const byKey = new Map(entries.map((entry) => [entry.objectKey,entry]));
  if (
    byKey.size !== entries.length ||
    byKey.size < receipt.activeObjectCount ||
    (receipt.activeObjectKeys !== undefined && (
      !Array.isArray(receipt.activeObjectKeys) ||
      receipt.activeObjectKeys.length !== receipt.activeObjectCount ||
      new Set(receipt.activeObjectKeys).size !== receipt.activeObjectCount ||
      receipt.activeObjectKeys.some((objectKey) => !byKey.has(objectKey))
    ))
  ) {
    throw new Error("cloud DR verification refused: manifest does not cover the active-object snapshot");
  }

  // Audit remote blob inventory: detect both missing manifest blobs (fail closed!) and orphan remote blobs
  const remoteBlobs = await options.client.listObjects("objects/blobs/");
  const remoteKeySet = new Set(remoteBlobs.map((o) => options.client.relativeKeyFromFull(o.key)));
  const manifestKeySet = new Set(entries.map((e) => e.remoteKey));
  const missingBlobs = entries.filter((e) => !remoteKeySet.has(e.remoteKey));
  if (missingBlobs.length > 0) {
    throw new Error(`cloud DR inventory integrity failure: ${missingBlobs.length} manifest blob(s) missing in remote bucket`);
  }
  let orphanBlobCount = 0;
  for (const rk of remoteKeySet) {
    if (!manifestKeySet.has(rk)) orphanBlobCount += 1;
  }

  // Cryptographically unbiased Fisher-Yates random sample when !verifyAll
  const pool = [...entries];
  if (!options.verifyAll && pool.length > 1) {
    for (let i = pool.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      const tmp = pool[i]!;
      pool[i] = pool[j]!;
      pool[j] = tmp;
    }
  }
  const targetCount = options.verifyAll ? pool.length : Math.min(pool.length, sampleSize);
  const selected = pool.slice(0, targetCount);

  const scratchBase = options.tempDir ? resolve(options.tempDir) : tmpdir();
  mkdirSync(scratchBase, { recursive: true });

  let verifiedCount = 0;
  for (const entry of selected) {
    const probePath = join(scratchBase, `ac-cloud-dr-verify-${randomBytes(6).toString("hex")}.bin`);
    try {
      await downloadAndDecryptCloudArtifact({
        client: options.client,
        remoteKey: entry.remoteKey,
        key: options.key,
        outputPath: probePath,
        decompressGzip: false,
        expectedCiphertextSha256: entry.ciphertextSha256,
        expectedPlaintextSha256: entry.plaintextSha256,
      });
      verifiedCount += 1;
    } finally {
      rmSync(probePath, { force: true });
    }
  }

  let dbRestoreQuickCheck: string | null = null;
  let coverage: Pick<CloudDrVerificationReceipt, "databaseSha256" | "databaseObjectCount"> = {};
  if (options.verifyDatabaseRestore) {
    // Opening even a read-only WAL database can leave -wal and -shm beside it.
    const probeDir = mkdtempSync(join(scratchBase, "ac-cloud-dr-db-verify-"));
    const dbProbe = join(probeDir, "restore.sqlite");
    try {
      const restored = await restoreEncryptedDatabaseBackupFromCloud({
        client: options.client,
        key: options.key,
        outputPath: dbProbe,
      });
      // Database and object backups are committed independently. A healthy
      // SQLite file and a complete older object upload can still be unusable together.
      const database = openSqliteDatabaseReadOnly(restored.restoredPath);
      try {
        const required = recoverableObjects(database);
        const gaps = required.filter(object => !coversOriginal(byKey.get(object.objectKey), object));
        if (gaps.length) {
          // Report counts only. Object keys and file names must not enter operational logs.
          const active = new Set(database.prepare<[], { objectKey:string }>(
            "SELECT DISTINCT object_key AS objectKey FROM files WHERE state='active'",
          ).all().map(row => row.objectKey));
          const missing = gaps.filter(object => !byKey.has(object.objectKey)).length;
          const live = gaps.filter(object => active.has(object.objectKey)).length;
          throw new Error("cloud DR verification refused: manifest does not cover all originals in the restored database" +
            ` (required=${required.length}, absent=${missing}, mismatched=${gaps.length - missing},` +
            ` activeGaps=${live}, recycledGaps=${gaps.length - live}, gapBytes=${gaps.reduce((sum, o) => sum + o.sizeBytes, 0)})`);
        }
        coverage = { databaseSha256: restored.plaintextSha256, databaseObjectCount: required.length };
        dbRestoreQuickCheck = restored.quickCheck;
      } finally {
        database.close();
      }
    } finally {
      rmSync(probeDir, { recursive: true, force: true });
    }
  }

  const verificationReceipt: CloudDrVerificationReceipt = {
    schemaVersion: 1,
    verifiedAt: new Date().toISOString(),
    encryptionKeyFingerprint: keyFingerprint,
    manifestSha256: actualManifestSha,
    totalManifestEntries: entries.length,
    sampledCount: selected.length,
    verifiedCount,
    orphanBlobCount,
    dbRestoreQuickCheck,
    ...coverage,
  };
  if (options.readOnly) return { ...verificationReceipt, receiptPublished:false };
  await options.client.putObject(
    "objects/latest-verification-receipt.json",
    Buffer.from(`${JSON.stringify(verificationReceipt, null, 2)}\n`, "utf8"),
    "application/json",
  );
  return verificationReceipt;
}

export function parseCloudDrReceipt(filePath: string): CloudDrDatabaseReceipt | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<CloudDrDatabaseReceipt>;
    if (
      raw.schemaVersion !== 1 ||
      typeof raw.completedAt !== "string" ||
      typeof raw.remoteKey !== "string" ||
      typeof raw.plaintextSha256 !== "string" ||
      typeof raw.ciphertextSha256 !== "string" ||
      typeof raw.encryptionKeyFingerprint !== "string"
    ) {
      return null;
    }
    return raw as CloudDrDatabaseReceipt;
  } catch {
    return null;
  }
}
