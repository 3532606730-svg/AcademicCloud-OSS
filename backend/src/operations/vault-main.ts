/**
 * Credential vault key administration (ADR-071). Prints one JSON status line; never prints key material or stored secrets.
 *
 * Key-file commands. Production runs them as root on the root-only keyring file; they never open the database.
 *   vault generate --file <path> [--version <id>]   create a new keyring file readable only by its owner (never overwrites)
 *   vault rotate   --file <path> [--version <id>]   add a fresh current key; older keys stay so stored credentials still open
 *   vault retire   --file <path> --version <id>     remove a non-current key; run only for a version `vault status` lists as retirable
 *   vault restore  --file <path> --from <backup> --version <id>
 *                                                   copy one key from a backup keyring back in (not as current)
 *
 * Database commands. Production runs them as the service account (academiccloud_op) with the keyring handed over as the systemd
 * credential, so database files keep their owner; --file is needed only outside systemd.
 *   vault status   [--file <path>]                  key versions, stored credentials per version, retirable and unopenable counts
 *   vault reseal   [--file <path>]                  re-seal every stored credential with the current key (one transaction)
 *
 * Database commands read the database named by the usual SQLite configuration; it must already be migrated.
 */
import { existsSync } from "node:fs";

import { loadSqliteConfig } from "../persistence/sqlite/config.js";
import { openSqliteDatabase } from "../persistence/sqlite/database.js";
import { assertMigrationsCurrent } from "../persistence/sqlite/migrations.js";
import { resealCredentials, vaultKeyStatus } from "../security/vault-reseal.js";
import { newVaultKeyringText, readVaultKeyringFile, replaceVaultKeyringFile, restoreVaultKeyringText, retireVaultKeyringText,
  rotateVaultKeyringText, vaultKeyringPath, VaultKeyringError, writeNewVaultKeyringFile } from "../security/vault-keyring.js";

const FILE_COMMANDS = ["generate", "rotate", "retire", "restore"] as const;
const DATABASE_COMMANDS = ["status", "reseal"] as const;
type Command = (typeof FILE_COMMANDS)[number] | (typeof DATABASE_COMMANDS)[number];
const isFileCommand = (command: Command): command is (typeof FILE_COMMANDS)[number] => (FILE_COMMANDS as readonly string[]).includes(command);
export interface VaultArguments { command: Command; file: string | null; version: string | null; from: string | null }

export function parseVaultArguments(argv: readonly string[]): VaultArguments {
  const [name, ...rest] = argv;
  const command = [...FILE_COMMANDS, ...DATABASE_COMMANDS].find((known) => known === name);
  if (!command) throw new Error(`usage: vault <${[...FILE_COMMANDS, ...DATABASE_COMMANDS].join("|")}> [--file <path>] [--version <id>] [--from <backup>]`);
  const options = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const option = rest[index]!, value = rest[index + 1];
    if (!["--file", "--version", "--from"].includes(option) || value === undefined || options.has(option)) {
      throw new Error("vault options are --file <path>, --version <id> and --from <backup>");
    }
    options.set(option, value);
  }
  if (isFileCommand(command) && !options.has("--file")) throw new Error(`vault ${command} requires --file <path>`);
  if ((command === "retire" || command === "restore") && !options.has("--version")) throw new Error(`vault ${command} requires --version <id>`);
  if (command === "restore" && !options.has("--from")) throw new Error("vault restore requires --from <backup>");
  if (command !== "restore" && options.has("--from")) throw new Error(`vault ${command} takes no --from`);
  if ((command === "status" || command === "reseal") && options.has("--version")) throw new Error(`vault ${command} takes no --version`);
  return { command, file: options.get("--file") ?? null, version: options.get("--version") ?? null, from: options.get("--from") ?? null };
}

function withDatabase<T>(env: NodeJS.ProcessEnv, work: (database: ReturnType<typeof openSqliteDatabase>) => T): T {
  const sqlite = loadSqliteConfig(env);
  if (!existsSync(sqlite.databasePath)) throw new Error("database must be migrated before vault administration");
  const database = openSqliteDatabase(sqlite.databasePath);
  try { assertMigrationsCurrent(database, sqlite.migrationsDirectory); return work(database); }
  finally { database.close(); }
}

export function runVaultCommand({ command, file, version, from }: VaultArguments, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  if (command === "generate") {
    writeNewVaultKeyringFile(file!, version ? newVaultKeyringText(version) : newVaultKeyringText());
    const { keyring } = readVaultKeyringFile(file!);
    return { status: "ok", command, current: keyring.current.version, versions: [...keyring.keys.keys()] };
  }
  if (isFileCommand(command)) {
    const { text } = readVaultKeyringFile(file!);
    replaceVaultKeyringFile(file!, command === "retire" ? retireVaultKeyringText(text, version!)
      : command === "restore" ? restoreVaultKeyringText(text, readVaultKeyringFile(from!).text, version!)
        : version ? rotateVaultKeyringText(text, version) : rotateVaultKeyringText(text));
    const { keyring } = readVaultKeyringFile(file!);
    return { status: "ok", command, current: keyring.current.version, versions: [...keyring.keys.keys()],
      next: command === "rotate" ? "restart the service, confirm vault.status names the new current version, then run vault reseal"
        : "restart the service and confirm vault.status reports unopenable 0" };
  }
  const path = file ?? vaultKeyringPath(env);
  if (!path) throw new Error(`vault ${command} requires --file <path> or the systemd credential academiccloud-vault-keys`);
  const { keyring } = readVaultKeyringFile(path);
  return withDatabase(env, (database) => command === "reseal"
    ? { status: "ok", command, current: keyring.current.version, resealed: resealCredentials(database, keyring), ...vaultKeyStatus(database, keyring) }
    : { status: "ok", command, current: keyring.current.version, versions: [...keyring.keys.keys()], ...vaultKeyStatus(database, keyring) });
}

if (process.argv[1] && /vault-main\.[cm]?[jt]s$/u.test(process.argv[1])) {
  try { process.stdout.write(`${JSON.stringify(runVaultCommand(parseVaultArguments(process.argv.slice(2))))}\n`); }
  catch (error) {
    process.stderr.write(`${JSON.stringify({ status: "failed", code: error instanceof VaultKeyringError ? error.code : "invalid_usage",
      message: error instanceof VaultKeyringError ? undefined : String((error as Error).message) })}\n`);
    process.exitCode = 1;
  }
}
