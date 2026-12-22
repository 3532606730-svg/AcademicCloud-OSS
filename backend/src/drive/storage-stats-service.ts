import type { AuthenticatedAccount } from "../auth/auth-service.js";
import { requireOwner } from "../auth/authorization.js";
import type {
  DomainStorageStats,
  QuotaPolicyEvaluation,
  QuotaStatus,
  StorageStateBucket,
  SystemStorageStats,
} from "../contracts/storage-stats.js";
import type { StoredFileState } from "../contracts/transfer.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

export interface QuotaPolicyConfig {
  readonly status: QuotaStatus;
  readonly limitBytes: number | null;
}

export interface QuotaPolicyProvider {
  resolve(domainKind: "account" | "library" | "system", domainId: string | null): QuotaPolicyConfig;
}

export class UnconfiguredQuotaPolicyProvider implements QuotaPolicyProvider {
  resolve(): QuotaPolicyConfig {
    return { status: "unconfigured", limitBytes: null };
  }
}

interface RawBucketRow {
  state: StoredFileState;
  file_count: bigint;
  known_bytes: bigint;
  unknown_size_count: bigint;
}

interface InternalBucket {
  fileCount: number;
  knownBytesBig: bigint;
  unknownSizeCount: number;
}

function emptyInternal(): InternalBucket {
  return { fileCount: 0, knownBytesBig: 0n, unknownSizeCount: 0 };
}

function toSafeBucket(raw: InternalBucket): StorageStateBucket {
  const overflow = raw.knownBytesBig > MAX_SAFE || raw.knownBytesBig < 0n;
  const knownBytes = overflow
    ? (raw.knownBytesBig < 0n ? 0 : Number.MAX_SAFE_INTEGER)
    : Number(raw.knownBytesBig);
  return {
    fileCount: raw.fileCount,
    knownBytes,
    unknownSizeCount: raw.unknownSizeCount,
    bytesOverflow: overflow,
  };
}

function evaluateQuota(
  domainKind: "account" | "library" | "system",
  policy: QuotaPolicyConfig,
  active: StorageStateBucket,
): QuotaPolicyEvaluation {
  if (policy.status === "configured" && typeof policy.limitBytes === "number" && Number.isSafeInteger(policy.limitBytes) && policy.limitBytes >= 0) {
    const remainingBytes = active.bytesOverflow
      ? 0
      : Math.max(0, policy.limitBytes - active.knownBytes);
    return {
      domainKind,
      status: "configured",
      enforced: false,
      limitBytes: policy.limitBytes,
      usedKnownBytes: active.knownBytes,
      unknownSizeCount: active.unknownSizeCount,
      remainingBytes,
    };
  }
  const status: QuotaStatus = policy.status === "unknown" ? "unknown" : "unconfigured";
  return {
    domainKind,
    status,
    enforced: false,
    limitBytes: null,
    usedKnownBytes: active.knownBytes,
    unknownSizeCount: active.unknownSizeCount,
    remainingBytes: null,
  };
}

function buildDomainStats(
  rows: readonly RawBucketRow[],
  snapshotAt: string,
  domainKind: "account" | "library" | "system",
  policy: QuotaPolicyConfig,
): DomainStorageStats {
  const map: Record<StoredFileState, InternalBucket> = {
    active: emptyInternal(),
    pending_upload: emptyInternal(),
    deleted: emptyInternal(),
    purging: emptyInternal(),
    purged: emptyInternal(),
  };

  for (const row of rows) {
    const target = map[row.state];
    if (!target) continue;
    target.fileCount += Number(row.file_count);
    target.knownBytesBig += row.known_bytes;
    target.unknownSizeCount += Number(row.unknown_size_count);
  }

  const active = toSafeBucket(map.active);
  const pendingUpload = toSafeBucket(map.pending_upload);
  const deleted = toSafeBucket(map.deleted);
  const purging = toSafeBucket(map.purging);
  const purged = toSafeBucket(map.purged);

  // Disjoint states prevent double counting across recycle/purge transitions.
  const logicalFileCount =
    active.fileCount + pendingUpload.fileCount + deleted.fileCount + purging.fileCount;
  const totalUnknown =
    active.unknownSizeCount + pendingUpload.unknownSizeCount + deleted.unknownSizeCount + purging.unknownSizeCount;
  const anyOverflow =
    active.bytesOverflow || pendingUpload.bytesOverflow || deleted.bytesOverflow || purging.bytesOverflow;

  return {
    basis: "database_metadata_only",
    snapshotAt,
    states: { active, pendingUpload, deleted, purging, purged },
    totals: {
      logicalFileCount,
      activeKnownBytes: active.knownBytes,
      unknownSizeCount: totalUnknown,
      bytesOverflow: anyOverflow,
    },
    quota: evaluateQuota(domainKind, policy, active),
  };
}

export class StorageStatsService {
  readonly #database: SqliteDatabase;
  readonly #quotaPolicy: QuotaPolicyProvider;
  readonly #now: () => Date;

  constructor(options: {
    database: SqliteDatabase;
    quotaPolicy?: QuotaPolicyProvider;
    now?: () => Date;
  }) {
    this.#database = options.database;
    this.#quotaPolicy = options.quotaPolicy ?? new UnconfiguredQuotaPolicyProvider();
    this.#now = options.now ?? (() => new Date());
  }

  /** Account-scoped logical Drive statistics for the authenticated account only. */
  getAccountStats(actor: AuthenticatedAccount): DomainStorageStats {
    const snapshotAt = this.#now().toISOString();
    const stmt = this.#database.prepare<[string], RawBucketRow>(
      `SELECT
         f.state AS state,
         COUNT(*) AS file_count,
         COALESCE(SUM(CASE WHEN f.size_bytes IS NOT NULL AND f.size_bytes >= 0 THEN f.size_bytes ELSE 0 END), 0) AS known_bytes,
         SUM(CASE WHEN f.size_bytes IS NULL OR f.size_bytes < 0 THEN 1 ELSE 0 END) AS unknown_size_count
       FROM files f
       JOIN ownership_domains d ON d.id = f.owner_domain_id
       WHERE d.kind = 'account' AND d.account_id = ?
       GROUP BY f.state`,
    );
    stmt.safeIntegers(true);
    const rows = this.#database.transaction(() => stmt.all(actor.id))();
    const policy = this.#quotaPolicy.resolve("account", actor.id);
    return buildDomainStats(rows, snapshotAt, "account", policy);
  }

  /**
   * Owner-only system capacity governance aggregates. Strictly never exposes
   * filenames, per-account breakdowns, private overlays, or research interests.
   */
  getSystemStats(actor: AuthenticatedAccount): SystemStorageStats {
    requireOwner(actor);
    const snapshotAt = this.#now().toISOString();
    const byKindStmt = this.#database.prepare<[string], RawBucketRow>(
      `SELECT
         f.state AS state,
         COUNT(*) AS file_count,
         COALESCE(SUM(CASE WHEN f.size_bytes IS NOT NULL AND f.size_bytes >= 0 THEN f.size_bytes ELSE 0 END), 0) AS known_bytes,
         SUM(CASE WHEN f.size_bytes IS NULL OR f.size_bytes < 0 THEN 1 ELSE 0 END) AS unknown_size_count
       FROM files f
       JOIN ownership_domains d ON d.id = f.owner_domain_id
       WHERE d.kind = ?
       GROUP BY f.state`,
    );
    byKindStmt.safeIntegers(true);

    // Single SQLite read transaction guarantees coherent snapshot across library + account domains.
    const { libraryRows, accountRows } = this.#database.transaction(() => ({
      libraryRows: byKindStmt.all("library"),
      accountRows: byKindStmt.all("account"),
    }))();

    const libraryDomains = buildDomainStats(
      libraryRows,
      snapshotAt,
      "library",
      this.#quotaPolicy.resolve("library", null),
    );
    const accountDomains = buildDomainStats(
      accountRows,
      snapshotAt,
      "account",
      this.#quotaPolicy.resolve("account", null),
    );
    const combined = buildDomainStats(
      [...libraryRows, ...accountRows],
      snapshotAt,
      "system",
      this.#quotaPolicy.resolve("system", null),
    );

    return {
      basis: "database_metadata_only",
      snapshotAt,
      libraryDomains,
      accountDomains,
      combined,
    };
  }
}
