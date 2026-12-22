import { readFileSync } from "node:fs";
import { distribution } from "../src/server-workspaces.mjs";

export function buildDistribution(args, env) {
  function option(name, variable) {
    const matches = args.filter(item => item.startsWith("--" + name + "="));
    if (matches.length > 1 || args.includes("--" + name)) throw new Error("Use --" + name + "=value once");
    return matches.length ? matches[0].slice(name.length + 3) : env[variable];
  }
  const path = option("distribution", "AC_DESKTOP_DISTRIBUTION");
  const config = distribution(path ? JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/u,"")) : {});
  const server = option("server", "AC_DESKTOP_SERVER");
  const name = option("server-name", "AC_DESKTOP_SERVER_NAME");
  const updates = option("update-origin", "AC_DESKTOP_UPDATE_ORIGIN");
  if (server !== undefined) config.server = server ? {origin:server} : null;
  if (name && !config.server) throw new Error("Server address required for server name");
  if (name) config.server.name = name;
  if (updates !== undefined) config.updateOrigin = updates || null;
  return distribution(config);
}
