import { createHash } from "node:crypto";
import fs, {
  chmodSync,
  constants,
  createReadStream,
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, toNamespacedPath } from "node:path";

import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { openSqliteDatabaseReadOnly } from "../persistence/sqlite/database.js";
import { assertMigrationsCurrent, assertMigrationsKnownPrefix } from "../persistence/sqlite/migrations.js";

export interface BackupSchemaOptions { allowKnownHistoricalSchema?: boolean }

export class BackupSpaceError extends Error {
  constructor(readonly location: "destination" | "temporary") {
    super(location === "destination" ? "Insufficient backup space" : "Insufficient backup verification space");
  }
}

function backupFailure(error: unknown, location: BackupSpaceError["location"]) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOSPC" || code === "EDQUOT" || code === "SQLITE_FULL" ? new BackupSpaceError(location) : error;
}

// A new snapshot and its verification copy coexist. An existing snapshot
// needs only the verification copy. Do not count the old backup as reclaimable.
function checkBackupSpace(bytes: bigint, destination?: string) {
  const temporary = tmpdir();
  const free = (path: string) => {
    const { bavail, bsize } = fs.statfsSync(path, { bigint: true });
    return bavail * bsize;
  };
  if (destination) {
    const sameVolume = statSync(destination, { bigint: true }).dev === statSync(temporary, { bigint: true }).dev;
    if (free(destination) < (sameVolume ? 2n : 1n) * bytes) throw new BackupSpaceError("destination");
  }
  if (free(temporary) < bytes) throw new BackupSpaceError("temporary");
}

export interface DatabaseBackupSummary {
  bytes: number;
  sha256: string;
  schemaVersion: number;
  counts: {
    accounts: number;
    folders: number;
    files: number;
    sessions: number;
    invitations: number;
    announcements: number;
  };
}

export async function createDatabaseBackup(
  databasePath: string,
  migrationsDirectory: string,
  outputPath: string,
  options: BackupSchemaOptions & { replaceExisting?: boolean } = {},
): Promise<DatabaseBackupSummary> {
  const sourcePath = resolveDatabaseFile(databasePath, "database");
  const destinationPath = resolveDatabaseFile(outputPath, "backup output");

  if (samePath(sourcePath, destinationPath)) {
    throw new Error("backup output must differ from the source database");
  }

  if (!existsSync(sourcePath)) {
    throw new Error("source database does not exist");
  }
  const sourceStat = lstatSync(sourcePath);
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
    throw new Error("source database must be a regular non-symlink file");
  }

  if (!existsSync(dirname(destinationPath))) {
    throw new Error("backup output directory does not exist");
  }

  if (!options.replaceExisting && existsSync(destinationPath)) {
    throw new Error("backup output already exists");
  }

  const source = openSqliteDatabaseReadOnly(sourcePath);
  let stage: string | undefined;

  try {
    assertDatabaseHealthy(source, migrationsDirectory, options);
    // SQLite's logical page count includes committed WAL pages without
    // charging for repeated writes to the same page.
    const pages = source.pragma("page_count", { simple: true }) as number;
    const pageSize = source.pragma("page_size", { simple: true }) as number;
    checkBackupSpace(BigInt(pages) * BigInt(pageSize), dirname(destinationPath));
    // Stay on the destination volume for atomic publication.
    // Deriving this name from the output basename can exceed SQLite path limits.
    stage = mkdtempSync(toNamespacedPath(join(dirname(destinationPath), ".partial-")));
    chmodSync(stage, 0o700);
    const temporaryPath = join(stage, "db");
    await source.backup(temporaryPath);
    const summary = await verifyDatabaseBackup(temporaryPath, migrationsDirectory, options);
    chmodSync(temporaryPath, 0o600);
    if (options.replaceExisting) renameSync(temporaryPath, destinationPath);
    else linkSync(temporaryPath, destinationPath);
    return summary;
  } catch (error) {
    throw backupFailure(error, "destination");
  } finally {
    source.close();
    if (stage) rmSync(stage, { recursive: true, force: true });
  }
}

export async function verifyDatabaseBackup(
  databasePath: string,
  migrationsDirectory: string,
  options: BackupSchemaOptions = {},
): Promise<DatabaseBackupSummary> {
  const resolvedPath = resolveDatabaseFile(databasePath, "backup database");
  if (!existsSync(resolvedPath)) throw new Error("backup database does not exist");
  const backupStat = lstatSync(resolvedPath);
  if (!backupStat.isFile() || backupStat.isSymbolicLink()) {
    throw new Error("backup database must be a regular non-symlink file");
  }

  // SQLite may create `-wal`/`-shm` companions even for a read-only handle
  // when the database header records WAL mode. Verify an exclusive 0600 copy
  // inside a random task-owned 0700 OS-temporary directory. The backup store
  // itself therefore needs no write permission and cannot retain a sensitive
  // verifier copy after interruption.
  checkBackupSpace(BigInt(backupStat.size));
  let verificationStage: string | undefined;
  let database: SqliteDatabase | null = null;

  try {
    verificationStage = mkdtempSync(toNamespacedPath(join(tmpdir(), "academiccloud-backup-verify-")));
    const verificationPath = join(verificationStage, "verify.sqlite");
    chmodSync(verificationStage, 0o700);
    assertVerificationStage(verificationStage);
    fs.copyFileSync(resolvedPath, verificationPath, constants.COPYFILE_EXCL);
    chmodSync(verificationPath, 0o600);
    database = openSqliteDatabaseReadOnly(verificationPath);
    const schemaVersion = assertDatabaseHealthy(database, migrationsDirectory, options);
    return {
      bytes: statSync(resolvedPath).size,
      sha256: await sha256File(resolvedPath),
      schemaVersion,
      counts: {
        accounts: countRows(database, "accounts"),
        folders: countRows(database, "folders"),
        files: countRows(database, "files"),
        sessions: countRows(database, "sessions"),
        invitations: countRows(database, "invitations"),
        announcements: countRows(database, "announcements"),
      },
    };
  } catch (error) {
    throw backupFailure(error, "temporary");
  } finally {
    database?.close();
    if (verificationStage && existsSync(verificationStage)) {
      assertVerificationStage(verificationStage);
      rmSync(verificationStage, { recursive: true, force: false });
      if (existsSync(verificationStage)) throw new Error("backup verification cleanup failed");
    }
  }
}

function assertVerificationStage(path: string): void {
  const resolved = realpathSync.native(path);
  const parent = realpathSync.native(dirname(resolved));
  const expectedParent = realpathSync.native(tmpdir());
  const stat = lstatSync(resolved);
  if (
    !samePath(parent, expectedParent)
    || !/^academiccloud-backup-verify-[A-Za-z0-9_-]{6,}$/.test(basename(resolved))
    || !stat.isDirectory()
    || stat.isSymbolicLink()
  ) {
    throw new Error("backup verification stage ownership check failed");
  }
}

function assertDatabaseHealthy(database: SqliteDatabase, migrationsDirectory: string, options: BackupSchemaOptions): number {
  const migration = options.allowKnownHistoricalSchema
    ? assertMigrationsKnownPrefix(database, migrationsDirectory)
    : assertMigrationsCurrent(database, migrationsDirectory);
  const integrity = database.prepare<[], { integrity_check: string }>("PRAGMA integrity_check").get();
  const foreignKeyFailures = database.prepare("PRAGMA foreign_key_check").all();

  if (integrity?.integrity_check !== "ok") {
    throw new Error("database integrity check failed");
  }

  if (foreignKeyFailures.length > 0) {
    throw new Error("database foreign-key check failed");
  }

  return migration.currentVersion;
}

function countRows(database: SqliteDatabase, table: "accounts" | "folders" | "files" | "sessions" | "invitations" | "announcements"): number {
  return database.prepare<[], { count: number }>(`SELECT count(*) AS count FROM ${table}`).get()!.count;
}

function resolveDatabaseFile(path: string, label: string): string {
  if (!path.trim() || path.includes("\0") || path === ":memory:") {
    throw new Error(`${label} must be a filesystem path`);
  }

  const resolvedPath = resolve(path);

  if (resolvedPath.endsWith("-wal") || resolvedPath.endsWith("-shm")) {
    throw new Error(`${label} must not target a SQLite companion file`);
  }

  return resolvedPath;
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");

  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }

  return hash.digest("hex");
}
