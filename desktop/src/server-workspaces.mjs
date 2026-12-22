import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function exact(value, fields) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !fields.includes(key))) throw new Error("Invalid server configuration");
}
export function serverOrigin(value, allowLocal = true) {
  if (typeof value !== "string" || !/^https?:\/\/[^/?#@\s\\]+\/?$/iu.test(value.trim())) throw new Error("Invalid server address");
  const url = new URL(value.trim());
  if (url.protocol !== "https:" && !(allowLocal && url.protocol === "http:" &&
    ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) && url.port)) throw new Error("HTTPS required");
  return url.origin;
}
export function serverEntry(value) {
  exact(value, ["name", "origin"]);
  const origin = serverOrigin(value.origin);
  const name = value.name === undefined || value.name === "" ? new URL(origin).host : value.name;
  if (typeof name !== "string" || !name.trim() || name.length > 80 || /[\p{Cc}\p{Cf}]/u.test(name)) throw new Error("Invalid server name");
  return { name:name.trim(), origin };
}
export function distribution(value) {
  exact(value, ["server", "updateOrigin"]);
  return {
    server: value.server == null ? null : serverEntry(value.server),
    updateOrigin: value.updateOrigin == null ? null : serverOrigin(value.updateOrigin, false),
  };
}
function key(origin) {
  return createHash("sha256").update(serverOrigin(origin)).digest("hex");
}
function directory(path) {
  mkdirSync(path, { recursive:true, mode:0o700 });
  if (!lstatSync(path).isDirectory()) throw new Error("Invalid profile directory");
  return path;
}
export function serverProfile(root, origin, onCreate = () => {}) {
  const id = key(origin);
  // Only the exact pre-workspace production origin may reopen the original data in place.
  if (id === "a78a88a463c0f2e5e0b3cad1a23ea1fd232ee20d5c721ecd2dfcb434853d7b01") return root;
  const path = directory(join(directory(join(root, "ws")), id.slice(0,32)));
  const marker = join(path, "origin");
  if (!lstatSync(marker, { throwIfNoEntry:false })) {
    writeFileSync(marker, id, {flag:"wx", mode:0o600});
    onCreate();
  }
  if (!lstatSync(marker).isFile() || readFileSync(marker,"utf8") !== id) throw new Error("Profile origin mismatch");
  directory(join(path,"web"));
  return path;
}
function validate(state) {
  exact(state, ["active","servers"]);
  const servers = state.servers.map(serverEntry);
  const origins = new Set(servers.map(server => server.origin));
  if (servers.length !== origins.size || (state.active !== null && !origins.has(state.active))) throw new Error("Invalid workspace selection");
  return {active:state.active, servers};
}
export function workspaceStore(root, config) {
  const initial = distribution(config).server;
  const file = join(root, "workspaces-" + (initial ? key(initial.origin).slice(0,32) : "generic") + ".json");
  function save(next) {
    const value = validate(next);
    const temp = file + "." + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(value), {mode:0o600,flag:"wx",flush:true});
      renameSync(temp,file);
    } finally { rmSync(temp,{force:true}); }
    return value;
  }
  const stored = lstatSync(file, {throwIfNoEntry:false});
  if (stored && !stored.isFile()) throw new Error("Invalid workspace file");
  const current = stored ? validate(JSON.parse(readFileSync(file, "utf8"))) :
    save({active:initial?.origin ?? null, servers:initial ? [initial] : []});
  return { current, save };
}
export function selectWorkspace(state, input) {
  const entry = serverEntry(input);
  return {active:entry.origin,servers:[...state.servers.filter(row => row.origin !== entry.origin),entry]};
}
export function forgetCurrent(state) {
  return {active:null,servers:state.servers.filter(row => row.origin !== state.active)};
}
export async function testServer(value, request = fetch) {
  const origin = serverOrigin(value);
  const response = await request(origin + "/api/ready", { credentials:"omit", redirect:"error",
    cache:"no-store", signal:AbortSignal.timeout(8000), headers:{accept:"application/json"} });
  if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) {
    await response.body?.cancel();
    return false;
  }
  let body = "";
  for await (const chunk of response.body) {
    if (chunk.length > 4096 || body.length + chunk.length > 4096) return false;
    body += Buffer.from(chunk).toString("utf8");
  }
  const data = JSON.parse(body);
  return data.status === "ready" && data.service === "academiccloud-api";
}
