import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

import { IntegrityMonitorService } from "../maintenance/integrity-monitor.js";
import { openSqliteDatabase, openSqliteDatabaseReadOnly } from "../persistence/sqlite/database.js";
import { initializeDatabase } from "../persistence/sqlite/initialize.js";
import { InMemoryStorageAdapter } from "../storage/in-memory-storage-adapter.js";

export const METADATA_SNAPSHOT_SCHEMA_VERSION = 1 as const;

export interface LogicalSnapshotCounts {
  readonly ownershipDomains: number;
  readonly libraries: number;
  readonly libraryMemberships: number;
  readonly scholarlyRecords: number;
  readonly scholarlyArtifacts: number;
  readonly scholarlyArtifactVersions: number;
  readonly canonicalMetadata: number;
  readonly bibliographicProfiles: number;
  readonly authorities: number;
  readonly resourceRelations: number;
  readonly logicalFiles: number;
  readonly requesterCollections: number;
  readonly requesterNotes: number;
  readonly requesterHighlights: number;
}

export interface LogicalMetadataSnapshot {
  readonly schemaVersion: typeof METADATA_SNAPSHOT_SCHEMA_VERSION;
  readonly createdAt: string;
  readonly databaseSchemaVersion: number;
  readonly includesRequesterOverlay: boolean;
  readonly counts: LogicalSnapshotCounts;
  readonly planes: {
    readonly ownershipDomains: ReadonlyArray<{ id: string; kind: string; createdAt: string }>;
    readonly libraries: ReadonlyArray<{ id: string; ownerDomainId: string; name: string; isDefault: boolean; createdAt: string }>;
    readonly libraryMemberships: ReadonlyArray<{ libraryId: string; accountId: string; role: string; createdAt: string }>;
    readonly scholarlyRecords: ReadonlyArray<{ id: string; ownerDomainId: string; label: string; createdAt: string; updatedAt: string }>;
    readonly scholarlyArtifacts: ReadonlyArray<{ id: string; ownerDomainId: string; recordId: string | null; attachmentState: string }>;
    readonly scholarlyArtifactVersions: ReadonlyArray<{ id: string; ownerDomainId: string; artifactId: string; storedFileId: string }>;
    readonly canonicalMetadata: ReadonlyArray<{ recordId: string; materialType: string; canonicalTitle: string; dateStatement: string | null }>;
    readonly bibliographicProfiles: ReadonlyArray<{ recordId: string; materialClass: string; updatedAt: string }>;
    readonly authorities: ReadonlyArray<{ id: string; ownerDomainId: string; type: string; canonicalLabel: string }>;
    readonly resourceRelations: ReadonlyArray<{ id: string; libraryId: string; parentFileId: string; childFileId: string; kind: string }>;
    readonly logicalFiles: ReadonlyArray<{
      id: string;
      ownerDomainId: string;
      mediaType: string | null;
      sizeBytes: number | null;
      checksumAlgorithm: string | null;
      checksum: string | null;
      state: string;
    }>;
    readonly requesterOverlay: null | {
      readonly accountId: string;
      readonly collections: ReadonlyArray<{ id: string; name: string; createdAt: string }>;
      readonly notes: ReadonlyArray<{ id: string; fileId: string; sourceId: string; physicalPage: number; body: string }>;
      readonly highlights: ReadonlyArray<{ id: string; fileId: string; sourceId: string; physicalPage: number }>;
    };
  };
}

export interface LogicalMetadataManifest {
  readonly schemaVersion: typeof METADATA_SNAPSHOT_SCHEMA_VERSION;
  readonly createdAt: string;
  readonly databaseSchemaVersion: number;
  readonly snapshotBasename: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly includesRequesterOverlay: boolean;
  readonly counts: LogicalSnapshotCounts;
  readonly containsObjectBytes: false;
  readonly containsSecrets: false;
}

export interface LogicalRecoveryRehearsalResult {
  readonly status: "ok";
  readonly databaseSchemaVersion: number;
  readonly freshSchemaVersion: number;
  readonly snapshotSha256: string;
  readonly counts: LogicalSnapshotCounts;
  readonly sourceIntegrityStatus: string;
  readonly sourceUnchanged: true;
  readonly liveDatabaseUntouched: true;
  readonly cleanupCompleted: true;
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function assertWithinApprovedRoot(approvedRoot: string, targetPath: string, label: string): string {
  const root = resolve(approvedRoot);
  const resolved = resolve(targetPath);
  const rel = relative(root, resolved);
  if (!rel || rel.startsWith("..") || rel.includes("\0")) {
    throw new Error(`${label} must reside inside the approved output root`);
  }
  return resolved;
}

function requireRegularNonSymlink(path: string, label: string): string {
  if (!path.trim() || path.includes("\0")) throw new Error(`${label} path is invalid`);
  const resolved = resolve(path);
  const stat = lstatSync(resolved);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular non-symlink file`);
  }
  return resolved;
}

function writeNoClobberSecretSafe(path: string, content: string): void {
  if (existsSync(path)) throw new Error(`refusing to overwrite existing file: ${basename(path)}`);
  if (!existsSync(dirname(path))) throw new Error(`output directory does not exist for ${basename(path)}`);
  writeFileSync(path, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* Windows NTFS ignores POSIX mode */ }
}

/**
 * RF-RECOVERY01: Exports a verified, secret-free, non-destructive logical
 * metadata snapshot under an approved output root with no-clobber semantics.
 * Never exports object bytes, object keys, passwords, sessions, or vault secrets.
 */
export function createLogicalMetadataSnapshot(options: {
  readonly databasePath: string;
  readonly approvedOutputRoot: string;
  readonly snapshotPath: string;
  readonly manifestPath: string;
  /** Optional single-account private overlay scope (ADR-014: never dumps other accounts). */
  readonly requesterAccountId?: string | null;
  readonly now?: () => Date;
}): { snapshot: LogicalMetadataSnapshot; manifest: LogicalMetadataManifest } {
  const sourcePath = requireRegularNonSymlink(options.databasePath, "source database");
  const resolvedSnapshot = assertWithinApprovedRoot(options.approvedOutputRoot, options.snapshotPath, "snapshot output");
  const resolvedManifest = assertWithinApprovedRoot(options.approvedOutputRoot, options.manifestPath, "manifest output");
  if (samePath(resolvedSnapshot, resolvedManifest)) {
    throw new Error("manifest path must differ from snapshot path");
  }

  const createdAt = (options.now ?? (() => new Date()))().toISOString();
  const db = openSqliteDatabaseReadOnly(sourcePath);
  try {
    const schemaRow = db.prepare<[], { version: number | null }>(
      "SELECT MAX(version) AS version FROM schema_migrations",
    ).get();
    const databaseSchemaVersion = schemaRow?.version ?? 0;
    if (!Number.isSafeInteger(databaseSchemaVersion) || databaseSchemaVersion <= 0) {
      throw new Error("source database has no valid schema_migrations version");
    }

    const ownershipDomains = db.prepare<[], { id: string; kind: string; createdAt: string }>(
      "SELECT id, kind, created_at AS createdAt FROM ownership_domains ORDER BY id",
    ).all();
    const libraries = db.prepare<[], { id: string; ownerDomainId: string; name: string; isDefault: number; createdAt: string }>(
      "SELECT id, owner_domain_id AS ownerDomainId, name, is_default AS isDefault, created_at AS createdAt FROM libraries ORDER BY id",
    ).all().map((row) => ({ ...row, isDefault: Boolean(row.isDefault) }));
    const libraryMemberships = db.prepare<[], { libraryId: string; accountId: string; role: string; createdAt: string }>(
      "SELECT library_id AS libraryId, account_id AS accountId, role, created_at AS createdAt FROM library_memberships ORDER BY library_id, account_id",
    ).all();
    const scholarlyRecords = db.prepare<[], { id: string; ownerDomainId: string; label: string; createdAt: string; updatedAt: string }>(
      "SELECT id, owner_domain_id AS ownerDomainId, label, created_at AS createdAt, updated_at AS updatedAt FROM scholarly_records ORDER BY id",
    ).all();
    const scholarlyArtifacts = db.prepare<[], { id: string; ownerDomainId: string; recordId: string | null; attachmentState: string }>(
      "SELECT id, owner_domain_id AS ownerDomainId, record_id AS recordId, attachment_state AS attachmentState FROM scholarly_artifacts ORDER BY id",
    ).all();
    const scholarlyArtifactVersions = db.prepare<[], { id: string; ownerDomainId: string; artifactId: string; storedFileId: string }>(
      "SELECT id, owner_domain_id AS ownerDomainId, artifact_id AS artifactId, stored_file_id AS storedFileId FROM scholarly_artifact_versions ORDER BY id",
    ).all();
    const canonicalMetadata = db.prepare<[], { recordId: string; materialType: string; canonicalTitle: string; dateStatement: string | null }>(
      "SELECT record_id AS recordId, material_type AS materialType, canonical_title AS canonicalTitle, date_statement AS dateStatement FROM scholarly_record_metadata ORDER BY record_id",
    ).all();
    const bibliographicProfiles = db.prepare<[], { recordId: string; materialClass: string; updatedAt: string }>(
      "SELECT record_id AS recordId, material_class AS materialClass, updated_at AS updatedAt FROM scholarly_bibliographic_profiles ORDER BY record_id",
    ).all();
    const authorities = db.prepare<[], { id: string; ownerDomainId: string; type: string; canonicalLabel: string }>(
      "SELECT id, owner_domain_id AS ownerDomainId, authority_type AS type, canonical_label AS canonicalLabel FROM scholarly_authorities ORDER BY id",
    ).all();
    const resourceRelations = db.prepare<[], { id: string; libraryId: string; parentFileId: string; childFileId: string; kind: string }>(
      "SELECT id, library_id AS libraryId, parent_file_id AS parentFileId, child_file_id AS childFileId, kind FROM library_resource_relations WHERE detached_at IS NULL ORDER BY id",
    ).all();
    // Deliberately omits object_key, display_name (for private account files), credentials, and bytes.
    const logicalFiles = db.prepare<[], {
      id: string;
      ownerDomainId: string;
      mediaType: string | null;
      sizeBytes: number | null;
      checksumAlgorithm: string | null;
      checksum: string | null;
      state: string;
    }>(
      `SELECT id, owner_domain_id AS ownerDomainId, media_type AS mediaType, size_bytes AS sizeBytes,
              checksum_algorithm AS checksumAlgorithm, checksum, state
       FROM files ORDER BY id`,
    ).all();

    let requesterOverlay: LogicalMetadataSnapshot["planes"]["requesterOverlay"] = null;
    if (options.requesterAccountId) {
      const accountId = options.requesterAccountId;
      const collections = db.prepare<[string], { id: string; name: string; createdAt: string }>(
        "SELECT id, name, created_at AS createdAt FROM personal_collections WHERE account_id = ? ORDER BY id",
      ).all(accountId);
      const notes = db.prepare<[string], { id: string; fileId: string; sourceId: string; physicalPage: number; body: string }>(
        "SELECT id, file_id AS fileId, source_id AS sourceId, physical_page AS physicalPage, body FROM personal_page_notes WHERE account_id = ? AND deleted_at IS NULL ORDER BY id",
      ).all(accountId);
      const highlights = db.prepare<[string], { id: string; fileId: string; sourceId: string; physicalPage: number }>(
        "SELECT id, file_id AS fileId, source_id AS sourceId, physical_page AS physicalPage FROM personal_text_highlights WHERE account_id = ? ORDER BY id",
      ).all(accountId);
      requesterOverlay = { accountId, collections, notes, highlights };
    }

    const counts: LogicalSnapshotCounts = {
      ownershipDomains: ownershipDomains.length,
      libraries: libraries.length,
      libraryMemberships: libraryMemberships.length,
      scholarlyRecords: scholarlyRecords.length,
      scholarlyArtifacts: scholarlyArtifacts.length,
      scholarlyArtifactVersions: scholarlyArtifactVersions.length,
      canonicalMetadata: canonicalMetadata.length,
      bibliographicProfiles: bibliographicProfiles.length,
      authorities: authorities.length,
      resourceRelations: resourceRelations.length,
      logicalFiles: logicalFiles.length,
      requesterCollections: requesterOverlay?.collections.length ?? 0,
      requesterNotes: requesterOverlay?.notes.length ?? 0,
      requesterHighlights: requesterOverlay?.highlights.length ?? 0,
    };

    const snapshot: LogicalMetadataSnapshot = {
      schemaVersion: METADATA_SNAPSHOT_SCHEMA_VERSION,
      createdAt,
      databaseSchemaVersion,
      includesRequesterOverlay: requesterOverlay !== null,
      counts,
      planes: {
        ownershipDomains,
        libraries,
        libraryMemberships,
        scholarlyRecords,
        scholarlyArtifacts,
        scholarlyArtifactVersions,
        canonicalMetadata,
        bibliographicProfiles,
        authorities,
        resourceRelations,
        logicalFiles,
        requesterOverlay,
      },
    };

    const snapshotText = `${JSON.stringify(snapshot, null, 2)}\n`;
    const snapshotBytes = Buffer.byteLength(snapshotText, "utf8");
    const sha256 = createHash("sha256").update(snapshotText, "utf8").digest("hex");

    const manifest: LogicalMetadataManifest = {
      schemaVersion: METADATA_SNAPSHOT_SCHEMA_VERSION,
      createdAt,
      databaseSchemaVersion,
      snapshotBasename: basename(resolvedSnapshot),
      bytes: snapshotBytes,
      sha256,
      includesRequesterOverlay: requesterOverlay !== null,
      counts,
      containsObjectBytes: false,
      containsSecrets: false,
    };

    writeNoClobberSecretSafe(resolvedSnapshot, snapshotText);
    writeNoClobberSecretSafe(resolvedManifest, `${JSON.stringify(manifest, null, 2)}\n`);
    return { snapshot, manifest };
  } finally {
    db.close();
  }
}

/** Verifies a logical metadata snapshot against its manifest and secret-safety invariants. */
export function verifyLogicalMetadataSnapshot(options: {
  readonly snapshotPath: string;
  readonly manifestPath: string;
}): { snapshot: LogicalMetadataSnapshot; manifest: LogicalMetadataManifest } {
  const resolvedSnapshot = requireRegularNonSymlink(options.snapshotPath, "snapshot");
  const resolvedManifest = requireRegularNonSymlink(options.manifestPath, "manifest");
  const manifest = JSON.parse(readFileSync(resolvedManifest, "utf8")) as LogicalMetadataManifest;
  if (manifest.schemaVersion !== METADATA_SNAPSHOT_SCHEMA_VERSION) {
    throw new Error("unsupported metadata snapshot schema version");
  }
  if (manifest.snapshotBasename !== basename(resolvedSnapshot)) {
    throw new Error("manifest snapshot basename mismatch");
  }

  const rawText = readFileSync(resolvedSnapshot, "utf8");
  const actualBytes = Buffer.byteLength(rawText, "utf8");
  const actualSha = createHash("sha256").update(rawText, "utf8").digest("hex");
  if (actualBytes !== manifest.bytes || actualSha !== manifest.sha256) {
    throw new Error("metadata snapshot digest or size mismatch");
  }

  for (const forbidden of ["password_hash", "token_digest", "ac_session=", "\"object_key\"", "ciphertext"]) {
    if (rawText.includes(forbidden)) {
      throw new Error(`metadata snapshot violated secret boundary: ${forbidden}`);
    }
  }

  const snapshot = JSON.parse(rawText) as LogicalMetadataSnapshot;
  const computed: LogicalSnapshotCounts = {
    ownershipDomains: snapshot.planes.ownershipDomains.length,
    libraries: snapshot.planes.libraries.length,
    libraryMemberships: snapshot.planes.libraryMemberships.length,
    scholarlyRecords: snapshot.planes.scholarlyRecords.length,
    scholarlyArtifacts: snapshot.planes.scholarlyArtifacts.length,
    scholarlyArtifactVersions: snapshot.planes.scholarlyArtifactVersions.length,
    canonicalMetadata: snapshot.planes.canonicalMetadata.length,
    bibliographicProfiles: snapshot.planes.bibliographicProfiles.length,
    authorities: snapshot.planes.authorities.length,
    resourceRelations: snapshot.planes.resourceRelations.length,
    logicalFiles: snapshot.planes.logicalFiles.length,
    requesterCollections: snapshot.planes.requesterOverlay?.collections.length ?? 0,
    requesterNotes: snapshot.planes.requesterOverlay?.notes.length ?? 0,
    requesterHighlights: snapshot.planes.requesterOverlay?.highlights.length ?? 0,
  };
  for (const key of Object.keys(computed) as Array<keyof LogicalSnapshotCounts>) {
    if (computed[key] !== manifest.counts[key] || computed[key] !== snapshot.counts[key]) {
      throw new Error(`metadata snapshot count mismatch for ${key}`);
    }
  }
  return { snapshot, manifest };
}

/**
 * RF-RECOVERY01: Isolated non-destructive logical metadata recovery rehearsal.
 * Never targets the configured live database; validates integrity, schema head,
 * snapshot/manifest verification, and source byte-identity, then cleans up its stage.
 */
export async function runIsolatedLogicalRecoveryRehearsal(options: {
  readonly sourceDatabasePath: string;
  readonly liveDatabasePath: string;
  readonly migrationsDirectory: string;
  readonly rulesetAdmissionsDirectory: string;
  readonly requesterAccountId?: string | null;
  readonly now?: () => Date;
}): Promise<LogicalRecoveryRehearsalResult> {
  const sourcePath = requireRegularNonSymlink(options.sourceDatabasePath, "source database");
  const livePath = resolve(options.liveDatabasePath);
  if (samePath(sourcePath, livePath)) {
    throw new Error("logical recovery rehearsal must never target the configured live database");
  }

  const sourceShaBefore = createHash("sha256").update(readFileSync(sourcePath)).digest("hex");
  const stage = mkdtempSync(join(tmpdir(), "academiccloud-logical-recovery-"));

  try {
    const snapshotPath = join(stage, "logical-metadata-snapshot.json");
    const manifestPath = join(stage, "logical-metadata-manifest.json");
    const { manifest } = createLogicalMetadataSnapshot({
      databasePath: sourcePath,
      approvedOutputRoot: stage,
      snapshotPath,
      manifestPath,
      requesterAccountId: options.requesterAccountId ?? null,
      ...(options.now ? { now: options.now } : {}),
    });

    const verified = verifyLogicalMetadataSnapshot({ snapshotPath, manifestPath });

    // Initialize an isolated temporary target DB to prove schema compatibility & migration head.
    const freshDbPath = join(stage, "fresh-target.sqlite");
    const freshDb = openSqliteDatabase(freshDbPath);
    let freshSchemaVersion = 0;
    try {
      initializeDatabase(freshDb, {
        databasePath: freshDbPath,
        migrationsDirectory: options.migrationsDirectory,
        rulesetAdmissionsDirectory: options.rulesetAdmissionsDirectory,
      });
      freshSchemaVersion = freshDb.prepare<[], { version: number }>(
        "SELECT MAX(version) AS version FROM schema_migrations",
      ).get()!.version;
      if (verified.manifest.databaseSchemaVersion > freshSchemaVersion) {
        throw new Error("snapshot schema version exceeds repository migration head");
      }
    } finally {
      freshDb.close();
    }

    // Run read-only integrity monitor on source DB (zero provider calls).
    const sourceDb = openSqliteDatabaseReadOnly(sourcePath);
    let sourceIntegrityStatus = "unknown";
    try {
      const monitor = new IntegrityMonitorService({
        database: sourceDb,
        storage: new InMemoryStorageAdapter(),
        ...(options.now ? { now: options.now } : {}),
      });
      const report = await monitor.runReadOnlyAudit({ probeStorage: false });
      const ownership = report.checks.find((c) => c.id === "ownership_lifecycle");
      if (ownership?.status !== "healthy") {
        throw new Error(`source DB ownership/lifecycle check failed: ${ownership?.status ?? "missing"}`);
      }
      sourceIntegrityStatus = report.overallStatus;
    } finally {
      sourceDb.close();
    }

    const sourceShaAfter = createHash("sha256").update(readFileSync(sourcePath)).digest("hex");
    if (sourceShaAfter !== sourceShaBefore) {
      throw new Error("source database bytes changed during logical recovery rehearsal");
    }

    return {
      status: "ok",
      databaseSchemaVersion: manifest.databaseSchemaVersion,
      freshSchemaVersion,
      snapshotSha256: manifest.sha256,
      counts: manifest.counts,
      sourceIntegrityStatus,
      sourceUnchanged: true,
      liveDatabaseUntouched: true,
      cleanupCompleted: true,
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
