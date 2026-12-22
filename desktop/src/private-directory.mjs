import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { SealedJsonStore } from "./sealed-store.mjs";

import { requestAccountJson } from "./cloud-account.mjs";

const maxBytes = 2 * 1024 * 1024;
const plausible = value => value && typeof value.source?.title === "string" && Array.isArray(value.outline)
  && value.outline.length > 0 && Array.isArray(value.entries) && value.entries.length > 0;

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function validSharedSources(feed) {
  if (!feed || typeof feed !== "object" || feed.schemaVersion !== 1 || !Number.isSafeInteger(feed.registryVersion)
    || feed.registryVersion < 1 || typeof feed.updatedAt !== "string" || typeof feed.sha256 !== "string"
    || !Array.isArray(feed.entries) || feed.entries.length > 500) return false;
  const ordered = [...feed.entries].sort((a, b) => String(a?.sourceKey ?? "").localeCompare(String(b?.sourceKey ?? "")));
  const digest = createHash("sha256").update(canonicalJson(ordered)).digest("hex");
  return digest === feed.sha256;
}

// Directory-only v1 copies remain readable. A matrix read refreshes those copies while online.
function hasMatrix(directory) {
  const matrix = directory?.capabilityMatrix;
  return matrix?.schemaVersion === 1 && matrix.totalEntries === directory.entries.length
    && Array.isArray(matrix.entries) && matrix.entries.length === matrix.totalEntries;
}

function selectDirectory(directory, includeMatrix) {
  if (!directory) return null;
  if (includeMatrix) return hasMatrix(directory) ? directory : null;
  const { capabilityMatrix, ...handbook } = directory;
  return handbook;
}

// Only invoked by the application's authenticated directory route or its registered Agent tool.
export async function readPrivateDirectory({ authority, databasePath, origin, storage, now, current, cookieHeader, fetchImpl, revoke, signal, includeMatrix = false, refresh = false }) {
  if (!await current()) return null;
  const store = new SealedJsonStore(join(dirname(databasePath), "handbook-directory.v1"), storage, maxBytes * 2,
    () => ({ saved: null }), value => !!value && Object.hasOwn(value, "saved") &&
      (value.saved === null || (value.saved.origin === origin && value.saved.accountId === authority.accountId &&
        Number.isSafeInteger(value.saved.savedAt) && plausible(value.saved.directory))));
  const cached = (await store.read().catch(() => null))?.saved;
  const useCached = async () => cached && await current() ? selectDirectory(cached.directory, includeMatrix) : null;
  const fresh = cached && now() >= cached.savedAt && now() - cached.savedAt < 3_600_000;
  if (authority.state !== "online" || (!refresh && fresh && (!includeMatrix || hasMatrix(cached.directory)))) return useCached();
  const result=await requestAccountJson({path:"/api/database-directory?include=capability-matrix",method:"GET",authority,origin,
    fetchImpl,cookieHeader,current,maxResponseBytes:maxBytes,signal});
  if (result.statusCode===401 || result.statusCode===403) {
    if (await current()) await revoke(authority.binding.key);
    return null;
  }
  if (result.statusCode!==200) return result.body?.error==="service_unreachable" ? useCached() : null;
  const directory=result.body;
  if (!plausible(directory) || ((includeMatrix || Object.hasOwn(directory,"capabilityMatrix")) && !hasMatrix(directory))
    || (Object.hasOwn(directory,"sharedSources") && !validSharedSources(directory.sharedSources))) return null;
  try {
    await store.update(async state => {
      if (!await current()) return false;
      state.saved = { accountId: authority.accountId, origin, savedAt: now(), directory };
      return true;
    });
    return await current() ? selectDirectory(directory, includeMatrix) : null;
  } catch { return useCached(); }
}
