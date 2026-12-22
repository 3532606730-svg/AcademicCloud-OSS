import { queryCatalogEntry } from "../../backend/src/research-sources/catalog-query.js";
import { PublicSourceEgress } from "../../backend/src/research-sources/egress.js";
import { findGlobalAcademicDatabase } from "../../backend/src/research-sources/global-catalog.js";
import { NodeSourceHttpsClient } from "../../backend/src/research-sources/https-client.js";

// This desktop operation has no file, vault, cloud-session or write ports.
export async function searchPublicCatalog(input: unknown, signal: AbortSignal) {
  if (!input || typeof input !== "object" || Array.isArray(input)
    || Object.keys(input).length !== 2 || !("query" in input) || !("source" in input)
    || typeof input.query !== "string" || typeof input.source !== "string") return { ok: false, code: "invalid_input" };
  const query = input.query.trim().normalize("NFC");
  const source = findGlobalAcademicDatabase(input.source);
  if (!query || query.length > 300 || !query.isWellFormed() || /[\u0000-\u001f\u007f-\u009f]/u.test(query)
    || !source || source.authModel === "institutional_or_key" || source.manifest.search.auth.kind !== "none") {
    return { ok: false, code: "invalid_input" };
  }
  const { status, records } = await queryCatalogEntry(new PublicSourceEgress(), new NodeSourceHttpsClient(), Date.now,
    "public_catalog", source, query, 10, signal);
  if (status.status !== "ok" && status.status !== "no_results") return { ok: false, code: status.status };
  return { ok: true, value: { source: source.nativeName, records: records.map(({ title, creators, date, doi, url, originalConditions }) =>
    ({ title, creators, date, doi, url, ...(originalConditions ? { originalConditions } : {}) })) } };
}
