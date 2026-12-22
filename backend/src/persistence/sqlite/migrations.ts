import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { SqliteDatabase } from "./database.js";

const MIGRATION_FILENAME = /^(\d{3,})_([a-z0-9][a-z0-9_-]*)\.sql$/;
// ADR-069: repository-owned declarations only. SQL comments or filename
// prefixes never opt an arbitrary migration into disabled FK enforcement.
const PRESERVING_REBUILDS: ReadonlyMap<number, string> = new Map([
  [58, "058_model_provider_registry.sql"],
  // Rebuilds ai_gateway_profiles (referenced by approvals, runs, probes and model steps) to widen one CHECK.
  [61, "061_anthropic_thinking_control.sql"],
  // The same referenced parent is rebuilt again; keep existing probe/approval/run children intact.
  [63, "063_thinking_enabled_shapes.sql"],
  // Raises research-agent row ceilings (conversations, runs, events, model steps and their outputs) for native-strength runs.
  [67, "067_research_agent_native_limits.sql"],
  [83, "083_device_keyless_model_steps.sql"],
  [101, "101_optional_shared_project_material.sql"],
  [110, "110_direct_manuscript_collaboration.sql"],
  [114, "114_flash_chat_effort.sql"],
]);

// Only these exact reviewed migration assets can take the fast path. All other
// versions, schemas, and larger-than-tested upgrades keep the historical chain.
const CONSOLIDATED_HISTORY_SHA256 =
  "243603361a59f85495e9061aa77803cb7ea73e95c4239a811fde61b09f1f250f";
const SCHEMA_41_SHA256 =
  "6b13e6ddcb697048559c16123ca33e70f989458184ace8991d0da6b9bef6d732";
const CONSOLIDATED_FILES = {
  0: {
    name: "000_to_066.sql",
    sha256: "942826494f387ed99dfe44841260b87b38dd7ff4838f5a0f3dae9f8d712d19a5",
  },
  41: {
    name: "041_to_066.sql",
    sha256: "3a9f323f2466f09630f4eb8c089ac553cb0668f8b3d4e0579cd3fe4989def5d1",
  },
} as const;
const hash = (text: string): string =>
  createHash("sha256").update(text).digest("hex");

interface Migration {
  version: number;
  name: string;
  checksum: string;
  sql: string;
}

interface AppliedMigration {
  version: number;
  name: string;
  checksum: string;
}

export interface MigrationResult {
  appliedVersions: number[];
  currentVersion: number;
}

function readMigrations(directory: string): Migration[] {
  const migrations = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => {
      const match = MIGRATION_FILENAME.exec(entry.name);

      if (!match) {
        throw new Error(`Invalid migration filename: ${entry.name}`);
      }

      const version = Number(match[1]);
      const sql = readFileSync(join(directory, entry.name), "utf8");

      if (!Number.isSafeInteger(version) || version < 1) {
        throw new Error(`Invalid migration version in ${entry.name}`);
      }

      if (!sql.trim()) {
        throw new Error(`Migration is empty: ${entry.name}`);
      }

      return {
        version,
        name: entry.name,
        checksum: createHash("sha256").update(sql).digest("hex"),
        sql,
      };
    })
    .sort((left, right) => left.version - right.version);

  for (let index = 1; index < migrations.length; index += 1) {
    if (migrations[index]?.version === migrations[index - 1]?.version) {
      throw new Error(
        `Duplicate migration version: ${migrations[index]?.version}`,
      );
    }
  }

  return migrations;
}

function ensureMigrationTable(database: SqliteDatabase): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `);
}

function readAppliedMigrations(database: SqliteDatabase): AppliedMigration[] {
  return database
    .prepare<[], AppliedMigration>(
      "SELECT version, name, checksum FROM schema_migrations ORDER BY version",
    )
    .all();
}

function validateAppliedMigrations(
  migrations: Migration[],
  applied: AppliedMigration[],
  directory: string,
): void {
  const migrationsByVersion = new Map(
    migrations.map((migration) => [migration.version, migration]),
  );

  for (const record of applied) {
    const migration = migrationsByVersion.get(record.version);

    if (!migration) {
      throw new Error(
        `Applied migration ${record.version} is missing from ${directory}`,
      );
    }

    if (
      migration.name !== record.name ||
      migration.checksum !== record.checksum
    ) {
      throw new Error(
        `Applied migration ${record.version} does not match its recorded checksum`,
      );
    }
  }
}

function pragmaFlag(database: SqliteDatabase, name: string): number {
  const value: unknown = database.pragma(name, { simple: true });
  if (value !== 0 && value !== 1)
    throw new Error(`Cannot verify migration PRAGMA ${name}`);
  return value;
}

function assertForeignKeys(database: SqliteDatabase): void {
  // Do not materialize/log arbitrary rows from a damaged database.
  if (database.prepare("PRAGMA foreign_key_check").get() !== undefined) {
    throw new Error("Preserving rebuild foreign key validation failed");
  }
}

function assertIntegrity(database: SqliteDatabase): void {
  const result = database
    .prepare<[], { integrity_check: string }>("PRAGMA integrity_check")
    .get();
  if (result?.integrity_check !== "ok")
    throw new Error("Preserving rebuild integrity validation failed");
}

/** Dedicated non-serving migration connection only. PRAGMA foreign_keys is a
 * no-op inside a transaction; the scoped settings surround one atomic schema,
 * data and migration-history transaction. Serving uses assertMigrationsCurrent.
 */
function preservingRebuild(database: SqliteDatabase, work: () => void): void {
  if (database.inTransaction)
    throw new Error("Preserving rebuild requires no active transaction");
  const original = {
    foreign_keys: pragmaFlag(database, "foreign_keys"),
    legacy_alter_table: pragmaFlag(database, "legacy_alter_table"),
    defer_foreign_keys: pragmaFlag(database, "defer_foreign_keys"),
  };
  if (original.foreign_keys !== 1)
    throw new Error("Migrations require foreign_keys=ON");
  assertForeignKeys(database);
  assertIntegrity(database);
  let failure: unknown;
  try {
    database.pragma("foreign_keys=OFF");
    database.pragma("legacy_alter_table=ON");
    if (
      pragmaFlag(database, "foreign_keys") !== 0 ||
      pragmaFlag(database, "legacy_alter_table") !== 1
    ) {
      throw new Error("Cannot establish preserving rebuild PRAGMAs");
    }
    database
      .transaction(() => {
        work();
        assertForeignKeys(database);
        assertIntegrity(database);
      })
      .immediate();
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const errors: unknown[] = [];
    if (database.inTransaction)
      errors.push(new Error("Preserving rebuild left an active transaction"));
    for (const name of [
      "legacy_alter_table",
      "foreign_keys",
      "defer_foreign_keys",
    ] as const) {
      try {
        database.pragma(`${name}=${original[name]}`);
        if (pragmaFlag(database, name) !== original[name])
          throw new Error(`Cannot restore migration PRAGMA ${name}`);
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      assertForeignKeys(database);
    } catch (error) {
      errors.push(error);
    }
    if (errors.length) {
      // A connection whose safety settings cannot be restored is never reused.
      try {
        database.close();
      } catch (error) {
        errors.push(error);
      }
      throw new AggregateError(
        failure === undefined ? errors : [failure, ...errors],
        "Preserving rebuild connection restoration failed",
      );
    }
  }
}

/** Use only the bounded, explicitly pinned 0→66/41→66 paths. The 41 guard
 * keeps dirty rows and book snapshots within the measured synthetic envelope;
 * larger or noncanonical databases retain the original per-migration chain. */
function consolidatedPath(
  database: SqliteDatabase,
  directory: string,
  migrations: Migration[],
  applied: AppliedMigration[],
): { sql: string; through: Migration[] } | null {
  if (applied.length !== 0 && applied.length !== 41) return null;
  const from = applied.length as 0 | 41;
  if (applied.some((row, i) => row.version !== i + 1)) return null;
  const through = migrations.slice(0, 66);
  if (through.length !== 66 || through.some((m, i) => m.version !== i + 1))
    return null;
  if (
    hash(
      through.map((m) => `${m.version}:${m.name}:${m.checksum}`).join("\n"),
    ) !== CONSOLIDATED_HISTORY_SHA256
  )
    return null;
  const asset = CONSOLIDATED_FILES[from],
    path = join(directory, "consolidated", asset.name);
  if (!existsSync(path)) return null; // Historical fixture/release remains compatible.
  const sql = readFileSync(path, "utf8");
  if (hash(sql) !== asset.sha256)
    throw new Error(`Consolidated migration checksum mismatch: ${asset.name}`);
  const schema = database
    .prepare(
      "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name != 'schema_migrations' ORDER BY type,name",
    )
    .all();
  if (from === 0) {
    // A previously dropped AUTOINCREMENT table can leave state in sqlite_sequence.
    // Only a genuinely fresh database may use the fresh-install baseline.
    if (
      schema.length !== 0 ||
      database
        .prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'")
        .get()
    )
      return null;
  } else {
    if (hash(JSON.stringify(schema)) !== SCHEMA_41_SHA256) return null;
    const pageCount = Number(database.pragma("page_count", { simple: true }));
    const pageSize = Number(database.pragma("page_size", { simple: true }));
    if (
      !Number.isSafeInteger(pageCount) ||
      !Number.isSafeInteger(pageSize) ||
      pageCount * pageSize > 128 * 1024 * 1024
    )
      return null;
    const corrected = database
      .prepare<[], { n: number }>(
        "SELECT count(*) AS n FROM (SELECT 1 FROM personal_local_ocr_results WHERE corrected_text IS NOT NULL LIMIT 3001)",
      )
      .get()!.n;
    const jobs = database
      .prepare<[], { n: number }>(
        "SELECT count(*) AS n FROM (SELECT 1 FROM personal_local_ocr_book_jobs LIMIT 501)",
      )
      .get()!.n;
    if (corrected > 3000 || jobs > 500) return null;
  }
  return { sql, through: through.slice(from) };
}

function applyMigrations(
  database: SqliteDatabase,
  directory: string,
  migrations: Migration[],
): MigrationResult {
  ensureMigrationTable(database);
  const applied = readAppliedMigrations(database);
  validateAppliedMigrations(migrations, applied, directory);

  const latestAppliedVersion = applied.at(-1)?.version ?? 0;
  const pending = migrations.filter(
    (migration) =>
      !applied.some((record) => record.version === migration.version),
  );

  if (pending.some((migration) => migration.version < latestAppliedVersion)) {
    throw new Error(
      "Pending migrations cannot be inserted below the current schema version",
    );
  }

  const insertMigration = database.prepare<[number, string, string]>(`
    INSERT INTO schema_migrations (version, name, checksum, applied_at)
    VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  `);

  // Check eligibility while holding the write lock, so a concurrent writer cannot
  // invalidate the schema or resource bounds between inspection and execution.
  const consolidatedApplied =
    applied.length === 0 || applied.length === 41
      ? database
          .transaction(() => {
            const current = readAppliedMigrations(database);
            if (JSON.stringify(current) !== JSON.stringify(applied)) {
              throw new Error(
                "Migration history changed during initialization; retry",
              );
            }
            const consolidated = consolidatedPath(
              database,
              directory,
              migrations,
              current,
            );
            if (!consolidated) return false;
            database.pragma("defer_foreign_keys=ON");
            database.exec(consolidated.sql);
            for (const migration of consolidated.through)
              insertMigration.run(
                migration.version,
                migration.name,
                migration.checksum,
              );
            assertForeignKeys(database);
            assertIntegrity(database);
            return true;
          })
          .immediate()
      : false;
  for (const migration of pending.filter(
    (m) => !consolidatedApplied || m.version > 66,
  )) {
    const apply = () => {
      database.exec(migration.sql);
      insertMigration.run(
        migration.version,
        migration.name,
        migration.checksum,
      );
    };
    if (PRESERVING_REBUILDS.get(migration.version) === migration.name)
      preservingRebuild(database, apply);
    else database.transaction(apply).immediate();
  }

  return {
    appliedVersions: pending.map((migration) => migration.version),
    currentVersion: migrations.at(-1)?.version ?? 0,
  };
}

export function runMigrations(
  database: SqliteDatabase,
  directory: string,
): MigrationResult {
  if (database.inTransaction)
    throw new Error("Migrations require no active transaction");
  if (pragmaFlag(database, "foreign_keys") !== 1)
    throw new Error("Migrations require foreign_keys=ON");
  const migrations = readMigrations(directory);
  // SQLite also clears defer_foreign_keys when an implicit read/DDL transaction
  // ends. Capture before even reading/creating schema_migrations, and restore
  // after the entire declared rebuild invocation, including following migrations.
  const originalDefer = migrations.some(
    (migration) =>
      PRESERVING_REBUILDS.get(migration.version) === migration.name,
  )
    ? pragmaFlag(database, "defer_foreign_keys")
    : null;
  let failure: unknown;
  try {
    return applyMigrations(database, directory, migrations);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (originalDefer !== null && database.open) {
      try {
        if (database.inTransaction)
          throw new Error("Migration left an active transaction");
        database.pragma(`defer_foreign_keys=${originalDefer}`);
        if (pragmaFlag(database, "defer_foreign_keys") !== originalDefer)
          throw new Error("Cannot restore migration PRAGMA defer_foreign_keys");
      } catch (error) {
        const errors = failure === undefined ? [error] : [failure, error];
        try {
          database.close();
        } catch (closeError) {
          errors.push(closeError);
        }
        throw new AggregateError(
          errors,
          "Preserving rebuild connection restoration failed",
        );
      }
    }
  }
}

/** Backup-only validation: accept an exact nonempty prefix of this release's checksummed migrations.
 * Never use to start a service or to authorize application writes. */
export function assertMigrationsKnownPrefix(
  database: SqliteDatabase,
  directory: string,
): MigrationResult {
  const migrations = readMigrations(directory);
  const table = database
    .prepare<[string], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get("schema_migrations");
  if (!table) throw new Error("Database schema is not initialized");
  const applied = readAppliedMigrations(database);
  validateAppliedMigrations(migrations, applied, directory);
  if (
    applied.length === 0 ||
    applied.length > migrations.length ||
    applied.some((row, index) => row.version !== migrations[index]?.version)
  ) {
    throw new Error("Database migration history is not an exact known prefix");
  }
  return { appliedVersions: [], currentVersion: applied.at(-1)!.version };
}

export function assertMigrationsCurrent(
  database: SqliteDatabase,
  directory: string,
): MigrationResult {
  const migrations = readMigrations(directory);
  const migrationTable = database
    .prepare<[string], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get("schema_migrations");

  if (!migrationTable) {
    throw new Error(
      "Database schema is not initialized; run the explicit migration command before starting the application",
    );
  }

  const applied = readAppliedMigrations(database);
  validateAppliedMigrations(migrations, applied, directory);
  const pending = migrations.filter(
    (migration) =>
      !applied.some((record) => record.version === migration.version),
  );

  if (pending.length > 0) {
    throw new Error(
      "Database schema is not current; run the explicit migration command before starting the application",
    );
  }

  return {
    appliedVersions: [],
    currentVersion: migrations.at(-1)?.version ?? 0,
  };
}
