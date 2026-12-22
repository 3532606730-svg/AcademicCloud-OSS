import { mkdirSync } from "node:fs";
import { dirname, resolve, toNamespacedPath } from "node:path";

import Database from "better-sqlite3";
import type BetterSqlite3 from "better-sqlite3";

export type SqliteDatabase = BetterSqlite3.Database;

const prepares = new WeakMap<SqliteDatabase, SqliteDatabase["prepare"]>();

/** For fixed SQL in repository methods. Use the returned statements with get/all/run/iterate. */
export function cachedPrepare(database: SqliteDatabase): SqliteDatabase["prepare"] {
  const existing = prepares.get(database);
  if (existing) return existing;
  const statements = new Map<string, BetterSqlite3.Statement>();
  const prepare = ((source: string) => {
    const compiled = statements.get(source);
    if (compiled) return compiled.busy ? database.prepare(source) : compiled;
    const statement = database.prepare(source);
    statements.set(source, statement);
    return statement;
  }) as SqliteDatabase["prepare"];
  prepares.set(database, prepare);
  return prepare;
}

export function openSqliteDatabase(filename: string): SqliteDatabase {
  const resolvedFilename = filename === ":memory:" ? filename : resolve(filename);

  if (resolvedFilename !== ":memory:") {
    mkdirSync(dirname(resolvedFilename), { recursive: true });
  }

  // SQLite opens journal, WAL and shared-memory files through native Windows APIs.
  // Their paths can exceed MAX_PATH even when the main file is shorter.
  const database = new Database(resolvedFilename === ":memory:" ? resolvedFilename : toNamespacedPath(resolvedFilename), { timeout: 5_000 });

  database.pragma("foreign_keys = ON");
  database.pragma("busy_timeout = 5000");
  database.pragma("journal_mode = WAL");
  database.pragma("synchronous = FULL");
  database.pragma("trusted_schema = OFF");

  return database;
}

export function openSqliteDatabaseReadOnly(filename: string): SqliteDatabase {
  const resolvedFilename = resolve(filename);
  const database = new Database(toNamespacedPath(resolvedFilename), {
    fileMustExist: true,
    readonly: true,
    timeout: 5_000,
  });

  database.pragma("foreign_keys = ON");
  database.pragma("busy_timeout = 5000");
  database.pragma("query_only = ON");
  database.pragma("trusted_schema = OFF");

  return database;
}
