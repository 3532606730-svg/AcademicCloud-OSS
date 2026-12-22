import type { AuthenticatedAccount } from "../auth/auth-service.js";
import { requireOwner } from "../auth/authorization.js";
import type {
  IntegrityCheckResult,
  IntegrityFinding,
  IntegrityReport,
  IntegrityStatusLevel,
} from "../contracts/integrity.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { StorageAdapter } from "../storage/storage-adapter.js";

const MAX_SAMPLE_IDS = 10;
const DEFAULT_PROBE_TIMEOUT_MS = 4_000;
const MAX_CLI_PROBE_OBJECTS = 200;
const PURGING_CRITICAL_AGE_MS = 60 * 60 * 1_000; // 1 hour

export interface IntegrityAuditOptions {
  /** Must be explicitly true to call storage.statObject. Defaults to false (zero network). */
  readonly probeStorage?: boolean;
  /** Bounded object count ceiling when probeStorage is true. */
  readonly maxObjects?: number;
  readonly probeTimeoutMs?: number;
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

/**
 * Fail-closed severity rollup: definite corruption (`critical`) outranks
 * unavailable evidence (`unknown`), which outranks `warning`, which outranks
 * `healthy`. Unknown evidence can NEVER roll up to `healthy`.
 */
export function rollupIntegrityStatus(levels: readonly IntegrityStatusLevel[]): IntegrityStatusLevel {
  if (levels.includes("critical")) return "critical";
  if (levels.includes("unknown")) return "unknown";
  if (levels.includes("warning")) return "warning";
  if (levels.length === 0) return "unknown";
  return "healthy";
}

function sample(ids: readonly string[]): readonly string[] {
  return ids.slice(0, MAX_SAMPLE_IDS);
}

export class IntegrityMonitorService {
  readonly #database: SqliteDatabase;
  readonly #storage: StorageAdapter;
  readonly #now: () => Date;

  constructor(options: {
    database: SqliteDatabase;
    storage: StorageAdapter;
    now?: () => Date;
  }) {
    this.#database = options.database;
    this.#storage = options.storage;
    this.#now = options.now ?? (() => new Date());
  }

  /** Owner-authenticated HTTP entry point (always read-only). */
  async inspect(actor: AuthenticatedAccount, options: IntegrityAuditOptions = {}): Promise<IntegrityReport> {
    requireOwner(actor);
    return this.runReadOnlyAudit(options);
  }

  /** Read-only integrity audit; zero mutations to database or storage. */
  async runReadOnlyAudit(options: IntegrityAuditOptions = {}): Promise<IntegrityReport> {
    const now = this.#now();
    const checkedAt = now.toISOString();
    const probeStorage = options.probeStorage === true;
    const maxObjects = Math.max(0, Math.min(options.maxObjects ?? 0, MAX_CLI_PROBE_OBJECTS));
    const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

    const identityCheck = this.#checkIdentityChain(checkedAt);
    const ownershipCheck = this.#checkOwnershipLifecycle(checkedAt);
    const storageCheck = await this.#checkStorageObjects(checkedAt, probeStorage, maxObjects, probeTimeoutMs);
    const multipartCheck = this.#checkStaleMultipart(checkedAt, now);
    const purgingCheck = this.#checkIncompletePurges(checkedAt, now);
    const relationsCheck = this.#checkRelationsProvenance(checkedAt);

    const checks: readonly IntegrityCheckResult[] = [
      identityCheck,
      ownershipCheck,
      storageCheck,
      multipartCheck,
      purgingCheck,
      relationsCheck,
    ];

    return {
      mode: "read_only",
      overallStatus: rollupIntegrityStatus(checks.map((c) => c.status)),
      checkedAt,
      providerProbeAuthorized: probeStorage && maxObjects > 0,
      checks,
    };
  }

  #checkIdentityChain(checkedAt: string): IntegrityCheckResult {
    try {
      const findings: IntegrityFinding[] = [];

      const orphanVersions = this.#database.prepare<[], { id: string }>(
        `SELECT v.id FROM scholarly_artifact_versions v
         LEFT JOIN scholarly_artifacts a ON a.id = v.artifact_id
         LEFT JOIN files f ON f.id = v.stored_file_id
         WHERE a.id IS NULL OR f.id IS NULL OR f.owner_domain_id != v.owner_domain_id`,
      ).all().map((r) => r.id);
      if (orphanVersions.length > 0) {
        findings.push({ code: "broken_version_identity", severity: "critical", count: orphanVersions.length, sampleIds: sample(orphanVersions) });
      }

      const brokenArtifacts = this.#database.prepare<[], { id: string }>(
        `SELECT a.id FROM scholarly_artifacts a
         LEFT JOIN scholarly_records r ON r.id = a.record_id
         WHERE a.attachment_state = 'attached' AND (r.id IS NULL OR r.owner_domain_id != a.owner_domain_id)`,
      ).all().map((r) => r.id);
      if (brokenArtifacts.length > 0) {
        findings.push({ code: "broken_artifact_record_link", severity: "critical", count: brokenArtifacts.length, sampleIds: sample(brokenArtifacts) });
      }

      const activeMissingSource = this.#database.prepare<[], { id: string }>(
        `SELECT f.id FROM files f
         JOIN ownership_domains d ON d.id = f.owner_domain_id
         LEFT JOIN document_sources ds ON ds.file_id = f.id
         WHERE d.kind = 'library' AND f.state = 'active' AND ds.id IS NULL`,
      ).all().map((r) => r.id);
      if (activeMissingSource.length > 0) {
        findings.push({ code: "active_library_file_missing_source", severity: "warning", count: activeMissingSource.length, sampleIds: sample(activeMissingSource) });
      }

      const totalVersions = this.#database.prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM scholarly_artifact_versions").get()?.c ?? 0;
      const status = findings.length === 0 ? "healthy" : rollupIntegrityStatus(findings.map((f) => f.severity));
      return {
        id: "identity_chain",
        status,
        checkedAt,
        summary: { checkedVersions: totalVersions, findingCount: findings.length },
        findings,
      };
    } catch {
      return {
        id: "identity_chain",
        status: "unknown",
        checkedAt,
        summary: { checkedVersions: null, findingCount: 1 },
        findings: [{ code: "identity_query_failed", severity: "unknown", count: 1, sampleIds: [] }],
      };
    }
  }

  #checkOwnershipLifecycle(checkedAt: string): IntegrityCheckResult {
    try {
      const findings: IntegrityFinding[] = [];
      const quickCheck = this.#database.pragma("quick_check(1)", { simple: true });
      if (quickCheck !== "ok") {
        findings.push({ code: "sqlite_quick_check_failed", severity: "critical", count: 1, sampleIds: [] });
      }
      const fkViolations = this.#database.prepare("PRAGMA foreign_key_check").all();
      if (fkViolations.length > 0) {
        findings.push({ code: "foreign_key_violation", severity: "critical", count: fkViolations.length, sampleIds: [] });
      }
      const orphanDomainFiles = this.#database.prepare<[], { id: string }>(
        `SELECT f.id FROM files f
         LEFT JOIN ownership_domains d ON d.id = f.owner_domain_id
         WHERE d.id IS NULL`,
      ).all().map((r) => r.id);
      if (orphanDomainFiles.length > 0) {
        findings.push({ code: "file_missing_ownership_domain", severity: "critical", count: orphanDomainFiles.length, sampleIds: sample(orphanDomainFiles) });
      }

      const status = findings.length === 0 ? "healthy" : rollupIntegrityStatus(findings.map((f) => f.severity));
      return {
        id: "ownership_lifecycle",
        status,
        checkedAt,
        summary: { quickCheckOk: quickCheck === "ok", foreignKeyViolations: fkViolations.length },
        findings,
      };
    } catch {
      return {
        id: "ownership_lifecycle",
        status: "unknown",
        checkedAt,
        summary: { quickCheckOk: false, foreignKeyViolations: null },
        findings: [{ code: "ownership_query_failed", severity: "unknown", count: 1, sampleIds: [] }],
      };
    }
  }

  async #checkStorageObjects(
    checkedAt: string,
    probeStorage: boolean,
    maxObjects: number,
    probeTimeoutMs: number,
  ): Promise<IntegrityCheckResult> {
    if (!probeStorage || maxObjects <= 0) {
      return {
        id: "storage_objects",
        status: "unknown",
        checkedAt,
        summary: { probedObjects: 0, verifiedObjects: 0, providerProbeAuthorized: false },
        findings: [{ code: "storage_probe_not_authorized", severity: "unknown", count: 1, sampleIds: [] }],
      };
    }

    try {
      const candidates = this.#database.prepare<[number], {
        id: string;
        storage_provider: string;
        object_key: string;
        size_bytes: number | null;
        checksum_algorithm: string | null;
        checksum: string | null;
      }>(
        `SELECT id, storage_provider, object_key, size_bytes, checksum_algorithm, checksum
         FROM files
         WHERE state = 'active'
         ORDER BY id
         LIMIT ?`,
      ).all(maxObjects);

      const missingIds: string[] = [];
      const providerMismatchIds: string[] = [];
      const metadataMismatchIds: string[] = [];
      const probeErrorIds: string[] = [];
      let verified = 0;

      for (const file of candidates) {
        if (file.storage_provider !== this.#storage.provider) {
          providerMismatchIds.push(file.id);
        }
        try {
          const stat = await withTimeout(this.#storage.statObject(file.object_key), probeTimeoutMs);
          if (!stat) {
            missingIds.push(file.id);
            continue;
          }
          const sizeBad = file.size_bytes !== null && stat.sizeBytes !== file.size_bytes;
          const checksumBad =
            file.checksum_algorithm !== null
            && file.checksum !== null
            && stat.checksumAlgorithm === file.checksum_algorithm
            && stat.checksum !== null
            && stat.checksum !== file.checksum;
          if (sizeBad || checksumBad) {
            metadataMismatchIds.push(file.id);
            continue;
          }
          verified++;
        } catch {
          probeErrorIds.push(file.id);
        }
      }

      const findings: IntegrityFinding[] = [];
      if (missingIds.length > 0) findings.push({ code: "missing_object", severity: "critical", count: missingIds.length, sampleIds: sample(missingIds) });
      if (providerMismatchIds.length > 0) findings.push({ code: "provider_mismatch", severity: "critical", count: providerMismatchIds.length, sampleIds: sample(providerMismatchIds) });
      if (metadataMismatchIds.length > 0) findings.push({ code: "metadata_mismatch", severity: "critical", count: metadataMismatchIds.length, sampleIds: sample(metadataMismatchIds) });
      if (probeErrorIds.length > 0) findings.push({ code: "storage_probe_failed", severity: "unknown", count: probeErrorIds.length, sampleIds: sample(probeErrorIds) });

      const status = findings.length === 0 ? "healthy" : rollupIntegrityStatus(findings.map((f) => f.severity));
      return {
        id: "storage_objects",
        status,
        checkedAt,
        summary: { probedObjects: candidates.length, verifiedObjects: verified, providerProbeAuthorized: true },
        findings,
      };
    } catch {
      return {
        id: "storage_objects",
        status: "unknown",
        checkedAt,
        summary: { probedObjects: 0, verifiedObjects: 0, providerProbeAuthorized: true },
        findings: [{ code: "storage_audit_query_failed", severity: "unknown", count: 1, sampleIds: [] }],
      };
    }
  }

  #checkStaleMultipart(checkedAt: string, now: Date): IntegrityCheckResult {
    try {
      const stale = this.#database.prepare<[string], { id: string }>(
        `SELECT file_id AS id FROM multipart_uploads
         WHERE state IN ('uploading', 'paused', 'completing', 'abandoning')
           AND expires_at <= ?
         ORDER BY expires_at`,
      ).all(now.toISOString()).map((r) => r.id);
      const findings: IntegrityFinding[] = stale.length > 0
        ? [{ code: "stale_multipart_session", severity: "warning", count: stale.length, sampleIds: sample(stale) }]
        : [];
      return {
        id: "stale_multipart",
        status: stale.length > 0 ? "warning" : "healthy",
        checkedAt,
        summary: { staleSessionCount: stale.length },
        findings,
      };
    } catch {
      return {
        id: "stale_multipart",
        status: "unknown",
        checkedAt,
        summary: { staleSessionCount: null },
        findings: [{ code: "multipart_query_failed", severity: "unknown", count: 1, sampleIds: [] }],
      };
    }
  }

  #checkIncompletePurges(checkedAt: string, now: Date): IntegrityCheckResult {
    try {
      const rows = this.#database.prepare<[], { id: string; updated_at: string }>(
        "SELECT id, updated_at FROM files WHERE state = 'purging' ORDER BY updated_at",
      ).all();
      const staleIds: string[] = [];
      const recentIds: string[] = [];
      for (const row of rows) {
        const updatedMs = Date.parse(row.updated_at);
        if (Number.isFinite(updatedMs) && now.getTime() - updatedMs >= PURGING_CRITICAL_AGE_MS) {
          staleIds.push(row.id);
        } else {
          recentIds.push(row.id);
        }
      }
      const findings: IntegrityFinding[] = [];
      if (staleIds.length > 0) findings.push({ code: "stalled_purge", severity: "critical", count: staleIds.length, sampleIds: sample(staleIds) });
      if (recentIds.length > 0) findings.push({ code: "in_flight_purge", severity: "warning", count: recentIds.length, sampleIds: sample(recentIds) });
      const status = findings.length === 0 ? "healthy" : rollupIntegrityStatus(findings.map((f) => f.severity));
      return {
        id: "incomplete_purges",
        status,
        checkedAt,
        summary: { purgingCount: rows.length, stalledPurgeCount: staleIds.length },
        findings,
      };
    } catch {
      return {
        id: "incomplete_purges",
        status: "unknown",
        checkedAt,
        summary: { purgingCount: null, stalledPurgeCount: null },
        findings: [{ code: "purge_query_failed", severity: "unknown", count: 1, sampleIds: [] }],
      };
    }
  }

  #checkRelationsProvenance(checkedAt: string): IntegrityCheckResult {
    try {
      const dangling = this.#database.prepare<[], { id: string }>(
        `SELECT r.id FROM library_resource_relations r
         LEFT JOIN files pf ON pf.id = r.parent_file_id
         LEFT JOIN files cf ON cf.id = r.child_file_id
         WHERE r.detached_at IS NULL
           AND (pf.id IS NULL OR cf.id IS NULL OR pf.state = 'purged' OR cf.state = 'purged')`,
      ).all().map((r) => r.id);
      const totalActive = this.#database.prepare<[], { c: number }>(
        "SELECT COUNT(*) AS c FROM library_resource_relations WHERE detached_at IS NULL",
      ).get()?.c ?? 0;
      const findings: IntegrityFinding[] = dangling.length > 0
        ? [{ code: "dangling_resource_relation", severity: "critical", count: dangling.length, sampleIds: sample(dangling) }]
        : [];
      return {
        id: "relations_provenance",
        status: dangling.length > 0 ? "critical" : "healthy",
        checkedAt,
        summary: { activeRelations: totalActive, danglingRelations: dangling.length },
        findings,
      };
    } catch {
      return {
        id: "relations_provenance",
        status: "unknown",
        checkedAt,
        summary: { activeRelations: null, danglingRelations: null },
        findings: [{ code: "relations_query_failed", severity: "unknown", count: 1, sampleIds: [] }],
      };
    }
  }
}
