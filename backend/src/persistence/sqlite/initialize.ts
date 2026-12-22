import type { SqliteConfig } from "./config.js";
import type { SqliteDatabase } from "./database.js";
import { SqliteDocumentTextRepository } from "./document-text-repository.js";
import { assertMigrationsCurrent, runMigrations } from "./migrations.js";
import { initializeLibrarySearchProjection } from "./search-projection.js";
import {
  assertRulesetAdmissionsCurrent,
  assertRuntimeRulesetIdentity,
  readRulesetAdmissionManifest,
  runRulesetAdmissions,
} from "./ruleset-admissions.js";

/** Startup must never serve a partially rebuilt shared page index. Ordinary
 * index writes are transactional; if a prior initializer stopped between
 * batches, operators rerun db:initialize:prod before starting Core. */
export function assertDocumentTextIndexReady(database: SqliteDatabase): void {
  if (database.prepare("SELECT 1 FROM derived_page_text_dirty LIMIT 1").get() !== undefined) {
    throw new Error("Document text index is incomplete; rerun db:initialize:prod before serving");
  }
}
/** Explicit fresh-install/upgrade path. Production service startup remains read-only. */
export function initializeDatabase(database: SqliteDatabase, config: SqliteConfig) {
  const manifest = readRulesetAdmissionManifest(config.rulesetAdmissionsDirectory);
  assertRuntimeRulesetIdentity(manifest.current);
  const migrations = runMigrations(database, config.migrationsDirectory);
  const admissions = runRulesetAdmissions(database, config.rulesetAdmissionsDirectory);
  assertMigrationsCurrent(database, config.migrationsDirectory);
  assertRulesetAdmissionsCurrent(database, config.rulesetAdmissionsDirectory, manifest);
  const searchProjection = initializeLibrarySearchProjection(database);
  // Pages a migration marked dirty are re-indexed here, before serving (062: the tokenizer folds traditional and simplified Han
  // characters, ADR-059 amendment). Otherwise each search would refresh only one batch.
  const pages = new SqliteDocumentTextRepository(database);
  let reindexedPages = 0;
  for (let batch = pages.refreshIndex(); batch > 0; batch = pages.refreshIndex()) reindexedPages += batch;
  assertDocumentTextIndexReady(database);
  return { migrations, admissions, searchProjection, reindexedPages };
}
