import { X509Certificate } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statfsSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { dirname } from "node:path";

import type { AuthenticatedAccount } from "../auth/auth-service.js";
import { requireOwner } from "../auth/authorization.js";
import type {
  DependencyStatusLevel,
  SystemDependencyCheck,
  SystemDependencyId,
  SystemDependencySummaryValue,
  SystemStatusReport,
} from "../contracts/system-status.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { AppConfig } from "../platform/config.js";
import type { StorageAdapter } from "../storage/storage-adapter.js";
import { evaluateBackupFreshness, parseBackupReceipt } from "./backup-receipt.js";
import { parseCloudDrReceipt } from "./cloud-dr.js";

const DEFAULT_STORAGE_PROBE_TIMEOUT_MS = 4_000;
// Conforms to assertValidObjectKey (`objects/<2-hex>/<62-hex>`) while never
// colliding with a random application-generated object key.
const PROBE_FALLBACK_KEY = `objects/00/${"0".repeat(62)}`;
const TINY_RANGE_BYTES = 16;
const BYTES_PER_MIB = 1024 * 1024;

export interface HostResourceSnapshot {
  readonly processRssMiB: number;
  readonly hostTotalMemoryMiB: number;
  readonly hostFreeMemoryMiB: number;
  readonly diskFreeMiB: number | null;
  readonly swapTotalMiB: number | null;
  readonly swapFreeMiB: number | null;
  readonly cgroupUsageMiB: number | null;
  readonly cgroupLimitMiB: number | null;
  readonly oomKills: number | null;
}

export interface SystemStatusServiceOptions {
  readonly database: SqliteDatabase;
  readonly databasePath: string;
  readonly migrationsDirectory: string;
  readonly storage: StorageAdapter;
  readonly environment: AppConfig["environment"];
  readonly appOrigin: string;
  readonly readinessCheck: () => boolean;
  readonly backupReceiptPath?: string | null;
  readonly cloudDrReceiptPath?: string | null;
  readonly tlsCertificatePath?: string | null;
  readonly storageProbeTimeoutMs?: number;
  readonly now?: () => Date;
  readonly hostResourceReader?: () => HostResourceSnapshot;
}

function sanitizeProviderLabel(provider: string): string {
  const cleaned = provider.trim().toLowerCase().replace(/[^a-z0-9_-]/gu, "");
  return cleaned.slice(0, 32) || "unknown";
}

function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("probe_timeout")), timeoutMs);
    timer.unref?.();
    operation.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

function readMigrationHead(migrationsDirectory: string): number | null {
  try {
    const entries = readdirSync(migrationsDirectory).filter((name) => name.endsWith(".sql"));
    let maxVersion = 0;
    for (const name of entries) {
      const match = /^(\d+)_/u.exec(name);
      if (match) {
        const version = Number(match[1]);
        if (Number.isSafeInteger(version) && version > maxVersion) maxVersion = version;
      }
    }
    return maxVersion > 0 ? maxVersion : null;
  } catch {
    return null;
  }
}

function readOptionalInt(path: string): number | null {
  try {
    if (!existsSync(path)) return null;
    const raw = readFileSync(path, "utf8").trim();
    if (!raw || raw === "max") return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

function readCgroupOomKills(): number | null {
  try {
    const path = "/sys/fs/cgroup/memory.events";
    if (!existsSync(path)) return null;
    const content = readFileSync(path, "utf8");
    const match = /^oom_kill\s+(\d+)$/mu.exec(content);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function readLinuxSwapMiB(): { total: number | null; free: number | null } {
  try {
    const path = "/proc/meminfo";
    if (!existsSync(path)) return { total: null, free: null };
    const content = readFileSync(path, "utf8");
    const totalMatch = /^SwapTotal:\s+(\d+)\s+kB$/mu.exec(content);
    const freeMatch = /^SwapFree:\s+(\d+)\s+kB$/mu.exec(content);
    return {
      total: totalMatch ? Math.floor(Number(totalMatch[1]) / 1024) : null,
      free: freeMatch ? Math.floor(Number(freeMatch[1]) / 1024) : null,
    };
  } catch {
    return { total: null, free: null };
  }
}

function readDiskFreeMiB(databasePath: string): number | null {
  try {
    if (!databasePath || databasePath === ":memory:") return null;
    const targetDir = dirname(databasePath);
    if (!existsSync(targetDir)) return null;
    const stats = statfsSync(targetDir);
    return Math.floor((Number(stats.bavail) * Number(stats.bsize)) / BYTES_PER_MIB);
  } catch {
    return null;
  }
}

function defaultHostResources(databasePath: string): HostResourceSnapshot {
  const cgroupCurrent = readOptionalInt("/sys/fs/cgroup/memory.current");
  const cgroupMax = readOptionalInt("/sys/fs/cgroup/memory.max");
  const swap = readLinuxSwapMiB();
  return {
    processRssMiB: Math.round(process.memoryUsage().rss / BYTES_PER_MIB),
    hostTotalMemoryMiB: Math.floor(totalmem() / BYTES_PER_MIB),
    hostFreeMemoryMiB: Math.floor(freemem() / BYTES_PER_MIB),
    diskFreeMiB: readDiskFreeMiB(databasePath),
    swapTotalMiB: swap.total,
    swapFreeMiB: swap.free,
    cgroupUsageMiB: cgroupCurrent === null ? null : Math.round(cgroupCurrent / BYTES_PER_MIB),
    cgroupLimitMiB: cgroupMax === null ? null : Math.round(cgroupMax / BYTES_PER_MIB),
    oomKills: readCgroupOomKills(),
  };
}

function combineOverallStatus(checks: readonly SystemDependencyCheck[]): DependencyStatusLevel {
  if (checks.some((check) => check.status === "unavailable")) return "unavailable";
  if (checks.some((check) => check.status === "warning")) return "warning";
  if (checks.every((check) => check.status === "healthy")) return "healthy";
  if (checks.some((check) => check.status === "healthy")) return "healthy";
  return "unverified";
}

export class SystemStatusService {
  readonly #options: SystemStatusServiceOptions;
  readonly #lastHealthyById = new Map<SystemDependencyId, string>();
  #lastAllHealthyAt: string | null = null;

  constructor(options: SystemStatusServiceOptions) {
    this.#options = options;
  }

  async inspect(actor: AuthenticatedAccount): Promise<SystemStatusReport> {
    requireOwner(actor);
    const now = (this.#options.now ?? (() => new Date()))();
    const checkedAt = now.toISOString();

    const apiCheck = this.#record(checkedAt, "api_process", "healthy", "process_alive", {
      service: "academiccloud-api",
      environment: this.#options.environment,
      nodeVersion: process.version,
      uptimeSeconds: Math.max(0, Math.floor(process.uptime())),
    });

    const dbCheck = this.#checkDatabase(checkedAt);
    const storageResult = await this.#checkStorage(checkedAt);
    const multipartCheck = this.#checkMultipart(checkedAt, storageResult.status === "healthy");
    const backupCheck = this.#checkBackupFreshness(checkedAt, now);
    const resourcesCheck = this.#checkHostResources(checkedAt);
    const tlsCheck = this.#checkTls(checkedAt, now);

    const checks: readonly SystemDependencyCheck[] = [
      apiCheck,
      dbCheck,
      storageResult,
      multipartCheck,
      backupCheck,
      resourcesCheck,
      tlsCheck,
    ];

    const overallStatus = combineOverallStatus(checks);
    if (overallStatus === "healthy") {
      this.#lastAllHealthyAt = checkedAt;
    }

    return {
      overallStatus,
      checkedAt,
      lastAllHealthyAt: this.#lastAllHealthyAt,
      checks,
    };
  }

  #record(
    checkedAt: string,
    id: SystemDependencyId,
    status: DependencyStatusLevel,
    code: string,
    summary: Readonly<Record<string, SystemDependencySummaryValue>>,
  ): SystemDependencyCheck {
    if (status === "healthy") {
      this.#lastHealthyById.set(id, checkedAt);
    }
    return {
      id,
      status,
      code,
      checkedAt,
      lastHealthyAt: this.#lastHealthyById.get(id) ?? null,
      summary,
    };
  }

  #checkDatabase(checkedAt: string): SystemDependencyCheck {
    const migrationHead = readMigrationHead(this.#options.migrationsDirectory);
    try {
      const quickCheck = this.#options.database.pragma("quick_check(1)", { simple: true });
      const row = this.#options.database
        .prepare<[], { version: number | null }>("SELECT MAX(version) AS version FROM schema_migrations")
        .get();
      const schemaVersion = typeof row?.version === "number" ? row.version : null;
      const quickCheckOk = quickCheck === "ok";
      let admissionReady = false;
      try {
        admissionReady = this.#options.readinessCheck();
      } catch {
        admissionReady = false;
      }

      if (!quickCheckOk) {
        return this.#record(checkedAt, "database", "unavailable", "database_integrity_failed", {
          schemaVersion,
          migrationHead,
          quickCheckOk: false,
          admissionReady,
        });
      }
      if (!admissionReady) {
        return this.#record(checkedAt, "database", "unavailable", "runtime_admission_unavailable", {
          schemaVersion,
          migrationHead,
          quickCheckOk: true,
          admissionReady: false,
        });
      }
      if (schemaVersion === null || (migrationHead !== null && schemaVersion < migrationHead)) {
        return this.#record(checkedAt, "database", "warning", "schema_behind_migration_head", {
          schemaVersion,
          migrationHead,
          quickCheckOk: true,
          admissionReady: true,
        });
      }
      return this.#record(checkedAt, "database", "healthy", "database_ready", {
        schemaVersion,
        migrationHead,
        quickCheckOk: true,
        admissionReady: true,
      });
    } catch {
      return this.#record(checkedAt, "database", "unavailable", "database_unreachable", {
        schemaVersion: null,
        migrationHead,
        quickCheckOk: false,
        admissionReady: false,
      });
    }
  }

  async #checkStorage(checkedAt: string): Promise<SystemDependencyCheck> {
    const storage = this.#options.storage;
    const provider = sanitizeProviderLabel(storage.provider);
    const timeoutMs = this.#options.storageProbeTimeoutMs ?? DEFAULT_STORAGE_PROBE_TIMEOUT_MS;
    const rangeSupported = typeof storage.readObjectRange === "function";

    // Select one active object key internally for a bounded non-mutating
    // stat + tiny Range check; never expose object keys or bytes in output.
    let probeKey = PROBE_FALLBACK_KEY;
    let hasSampleObject = false;
    try {
      const sample = this.#options.database
        .prepare<[], { objectKey: string }>(
          "SELECT object_key AS objectKey FROM files WHERE state = 'active' AND size_bytes > 0 ORDER BY id LIMIT 1",
        )
        .get();
      if (sample?.objectKey) {
        probeKey = sample.objectKey;
        hasSampleObject = true;
      }
    } catch {
      // If DB is unavailable, still probe storage reachability with the canary key.
    }

    try {
      const metadata = await withTimeout(storage.statObject(probeKey), timeoutMs);
      let rangeVerified: boolean | null = null;
      if (hasSampleObject && metadata && metadata.sizeBytes > 0 && storage.readObjectRange) {
        const end = Math.min(TINY_RANGE_BYTES, metadata.sizeBytes);
        const range = await withTimeout(storage.readObjectRange(probeKey, 0, end, 64), timeoutMs);
        rangeVerified = Boolean(range && range.bytes.length > 0 && range.bytes.length <= end);
      }
      if (rangeVerified === false) {
        return this.#record(checkedAt, "storage", "warning", "storage_range_probe_empty", {
          provider,
          browserPreviewAvailable: storage.browserPreviewAvailable,
          statVerified: true,
          rangeSupported,
          rangeVerified: false,
        });
      }
      return this.#record(checkedAt, "storage", "healthy", "storage_reachable", {
        provider,
        browserPreviewAvailable: storage.browserPreviewAvailable,
        statVerified: true,
        rangeSupported,
        rangeVerified,
      });
    } catch {
      return this.#record(checkedAt, "storage", "unavailable", "storage_unavailable", {
        provider,
        browserPreviewAvailable: storage.browserPreviewAvailable,
        statVerified: false,
        rangeSupported,
        rangeVerified: false,
      });
    }
  }

  #checkMultipart(checkedAt: string, storageReachable: boolean): SystemDependencyCheck {
    const storage = this.#options.storage;
    const supported =
      typeof storage.initiateMultipartUpload === "function"
      && typeof storage.createMultipartPartAuthorization === "function"
      && typeof storage.listMultipartParts === "function"
      && typeof storage.completeMultipartUpload === "function"
      && typeof storage.abortMultipartUpload === "function";

    let activeSessions: number | null = null;
    try {
      const row = this.#options.database
        .prepare<[], { count: number }>(
          "SELECT COUNT(*) AS count FROM multipart_uploads WHERE state IN ('uploading', 'paused', 'completing')",
        )
        .get();
      activeSessions = typeof row?.count === "number" ? row.count : 0;
    } catch {
      activeSessions = null;
    }

    if (!storageReachable) {
      return this.#record(checkedAt, "multipart_control_plane", "unavailable", "storage_unavailable", {
        supported,
        activeSessions,
      });
    }
    if (!supported) {
      return this.#record(checkedAt, "multipart_control_plane", "warning", "legacy_upload_only", {
        supported: false,
        activeSessions,
      });
    }
    return this.#record(checkedAt, "multipart_control_plane", "healthy", "multipart_ready", {
      supported: true,
      activeSessions,
    });
  }

  #checkBackupFreshness(checkedAt: string, now: Date): SystemDependencyCheck {
    const receiptPath = this.#options.backupReceiptPath?.trim();
    if (!receiptPath || !existsSync(receiptPath)) {
      return this.#record(checkedAt, "backup_freshness", "unverified", "backup_receipt_not_configured", {
        ageHours: null,
        databaseSchemaVersion: null,
        offHostStatus: "unknown",
      });
    }
    try {
      const stat = lstatSync(receiptPath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return this.#record(checkedAt, "backup_freshness", "unavailable", "backup_receipt_invalid", {
          ageHours: null,
          databaseSchemaVersion: null,
          offHostStatus: "unknown",
        });
      }
      const receipt = parseBackupReceipt(readFileSync(receiptPath, "utf8"));
      const freshness = evaluateBackupFreshness(receipt.backupCreatedAt, now);
      const ageHours = freshness.ageMilliseconds === null
        ? null
        : Math.max(0, Math.round((freshness.ageMilliseconds / 3_600_000) * 10) / 10);
      const mappedStatus: DependencyStatusLevel = freshness.status === "healthy"
        ? "healthy"
        : freshness.status === "warning"
          ? "warning"
          : "unavailable";
      const code = mappedStatus === "healthy"
        ? "backup_fresh"
        : mappedStatus === "warning"
          ? "backup_aging"
          : "backup_stale_or_invalid";
      let offHostStatus: string = receipt.offHostStatus;
      let cloudDrAgeHours: number | null = null;
      let cloudDrTargetLabel: string | null = null;
      const cloudDrPath = this.#options.cloudDrReceiptPath?.trim();
      if (cloudDrPath && existsSync(cloudDrPath)) {
        const cloudReceipt = parseCloudDrReceipt(cloudDrPath);
        if (cloudReceipt) {
          const cloudFresh = evaluateBackupFreshness(cloudReceipt.completedAt, now);
          cloudDrAgeHours = cloudFresh.ageMilliseconds === null
            ? null
            : Math.max(0, Math.round((cloudFresh.ageMilliseconds / 3_600_000) * 10) / 10);
          cloudDrTargetLabel = cloudReceipt.targetLabel;
          // A recent DB upload cannot attest to a different snapshot or to an object restore.
          const sameSnapshot = cloudReceipt.plaintextSha256 === receipt.sha256
            && cloudReceipt.plaintextBytes === receipt.bytes
            && cloudReceipt.databaseSchemaVersion === receipt.databaseSchemaVersion;
          if (!sameSnapshot) offHostStatus = "cloud_db_snapshot_mismatch";
          else if (cloudFresh.status === "healthy") offHostStatus = "cloud_db_uploaded";
          else offHostStatus = cloudFresh.status === "warning" ? "cloud_db_aging" : "cloud_db_stale";
        } else {
          offHostStatus = "cloud_dr_invalid";
        }
      }
      return this.#record(checkedAt, "backup_freshness", mappedStatus, code, {
        ageHours,
        databaseSchemaVersion: receipt.databaseSchemaVersion,
        offHostStatus,
        ...(cloudDrAgeHours !== null ? { cloudDrAgeHours } : {}),
        ...(cloudDrTargetLabel !== null ? { cloudDrTargetLabel } : {}),
      });
    } catch {
      return this.#record(checkedAt, "backup_freshness", "unavailable", "backup_receipt_invalid", {
        ageHours: null,
        databaseSchemaVersion: null,
        offHostStatus: "unknown",
      });
    }
  }

  #checkHostResources(checkedAt: string): SystemDependencyCheck {
    const metrics = (this.#options.hostResourceReader ?? (() => defaultHostResources(this.#options.databasePath)))();
    const summary: Record<string, SystemDependencySummaryValue> = {
      processRssMiB: metrics.processRssMiB,
      hostFreeMemoryMiB: metrics.hostFreeMemoryMiB,
      diskFreeMiB: metrics.diskFreeMiB,
      swapTotalMiB: metrics.swapTotalMiB,
      cgroupUsageMiB: metrics.cgroupUsageMiB,
      cgroupLimitMiB: metrics.cgroupLimitMiB,
      oomKills: metrics.oomKills,
    };

    if (metrics.diskFreeMiB !== null && metrics.diskFreeMiB < 64) {
      return this.#record(checkedAt, "host_resources", "unavailable", "disk_exhausted", summary);
    }
    if (metrics.oomKills !== null && metrics.oomKills > 0) {
      return this.#record(checkedAt, "host_resources", "warning", "oom_kills_observed", summary);
    }
    if (metrics.diskFreeMiB !== null && metrics.diskFreeMiB < 256) {
      return this.#record(checkedAt, "host_resources", "warning", "low_disk_headroom", summary);
    }
    if (metrics.hostFreeMemoryMiB < 64) {
      return this.#record(checkedAt, "host_resources", "warning", "low_memory_headroom", summary);
    }
    if (
      metrics.cgroupUsageMiB !== null
      && metrics.cgroupLimitMiB !== null
      && metrics.cgroupLimitMiB > 0
      && metrics.cgroupUsageMiB / metrics.cgroupLimitMiB >= 0.9
    ) {
      return this.#record(checkedAt, "host_resources", "warning", "high_cgroup_memory", summary);
    }
    return this.#record(checkedAt, "host_resources", "healthy", "resources_within_bounds", summary);
  }

  #checkTls(checkedAt: string, now: Date): SystemDependencyCheck {
    let scheme = "unknown";
    try {
      scheme = new URL(this.#options.appOrigin).protocol.replace(/:$/u, "");
    } catch {
      scheme = "unknown";
    }
    if (scheme !== "https") {
      return this.#record(checkedAt, "tls_certificate", "unverified", "tls_not_applicable_local", {
        scheme,
        daysRemaining: null,
      });
    }
    const certPath = this.#options.tlsCertificatePath?.trim();
    if (!certPath || !existsSync(certPath)) {
      return this.#record(checkedAt, "tls_certificate", "unverified", "tls_managed_externally", {
        scheme,
        daysRemaining: null,
      });
    }
    try {
      const cert = new X509Certificate(readFileSync(certPath));
      const validToMs = Date.parse(cert.validTo);
      if (!Number.isFinite(validToMs)) {
        return this.#record(checkedAt, "tls_certificate", "unavailable", "tls_certificate_invalid", {
          scheme,
          daysRemaining: null,
        });
      }
      const daysRemaining = Math.floor((validToMs - now.getTime()) / 86_400_000);
      if (daysRemaining <= 7) {
        return this.#record(checkedAt, "tls_certificate", "unavailable", "tls_expiring_critical", {
          scheme,
          daysRemaining,
        });
      }
      if (daysRemaining <= 21) {
        return this.#record(checkedAt, "tls_certificate", "warning", "tls_expiring_soon", {
          scheme,
          daysRemaining,
        });
      }
      return this.#record(checkedAt, "tls_certificate", "healthy", "tls_valid", {
        scheme,
        daysRemaining,
      });
    } catch {
      return this.#record(checkedAt, "tls_certificate", "unavailable", "tls_certificate_unreadable", {
        scheme,
        daysRemaining: null,
      });
    }
  }
}
