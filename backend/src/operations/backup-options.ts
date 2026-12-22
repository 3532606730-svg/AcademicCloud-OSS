export type BackupCommand =
  | { operation: "create"; path: string; allowKnownHistoricalSchema?: true }
  | { operation: "verify"; path: string; allowKnownHistoricalSchema?: true };

export function parseBackupArguments(arguments_: readonly string[]): BackupCommand {
  const [operation, pathArgument, ...extra] = arguments_;

  if ((extra.length > 0 && !(extra.length === 1 && extra[0] === "--allow-known-historical-schema")) || (operation !== "create" && operation !== "verify")) {
    throw new Error("usage: backup create --output=<path> | backup verify --input=<path>");
  }

  const prefix = operation === "create" ? "--output=" : "--input=";

  if (!pathArgument?.startsWith(prefix) || pathArgument.length === prefix.length) {
    throw new Error("usage: backup create --output=<path> | backup verify --input=<path>");
  }

  return { operation, path: pathArgument.slice(prefix.length), ...(extra.length ? { allowKnownHistoricalSchema: true as const } : {}) };
}
