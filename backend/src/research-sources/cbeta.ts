import type { SourceManifestV1, SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

export type CbetaSearchMode = "catalog" | "fulltext";
export const cbetaOrigin = "https://cbdata.dila.edu.tw";
const workId = /^([A-Z]{1,3})([0-9]{3,5}[A-Za-z]?)$/u;

export function isCbetaManifest(manifest: SourceManifestV1) {
  const search = manifest.search;
  return manifest.baseUrl === cbetaOrigin && search.path === "/stable/search" && search.method === "GET"
    && Object.keys(search.params).length === 3 && search.params.q === "{query}"
    && search.params.rows === "{pageSize}" && search.params.start === "{offset}"
    && (search.auth.kind === "none" || search.auth.header === "authorization-bearer")
    && manifest.results.items === "/results" && manifest.results.fields.id === "/work" && manifest.results.fields.title === "/title";
}

export function cbetaSearchPath(mode: CbetaSearchMode, query: string, pageSize: number, offset = 0) {
  if (mode === "catalog") {
    const id = /^([A-Za-z]{1,3})([0-9]{3,5}[A-Za-z]?)$/u.exec(query);
    if (id) return "/stable/works?" + new URLSearchParams({ work: id[1]!.toUpperCase() + id[2]! });
  }
  const params = new URLSearchParams({ q: query, start: String(offset), rows: String(pageSize) });
  if (mode === "catalog") params.set("type", "work");
  return (mode === "catalog" ? "/stable/search/toc?" : "/stable/search?") + params;
}

function text(value: unknown, limit = 220): string | null {
  if (typeof value !== "string") return null;
  return value.replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu, " ").trim().slice(0, limit) || null;
}

export function parseCbetaRecords(payload: unknown, sourceAccountId: string, path: string) {
  const invalid = () => new ResearchSourceRequestError("invalid_response");
  if (!payload || typeof payload !== "object") throw invalid();
  const response = payload as { results?: unknown; num_found?: unknown };
  if (!Array.isArray(response.results) || !Number.isSafeInteger(response.num_found) || (response.num_found as number) < 0) throw invalid();
  const exact = path.startsWith("/stable/works?") ? new URLSearchParams(path.split("?")[1]).get("work") : null;
  const titles = path.startsWith("/stable/search/toc?");
  const records = new Map<string, SourceRecord>();
  for (const row of response.results) {
    if (!row || typeof row !== "object") throw invalid();
    const id = text(row.work), title = text(row.title, 1000);
    if (!id || !workId.test(id) || !title || (exact && exact !== id) || (titles && row.type !== "work")) throw invalid();
    if (records.has(id)) continue;
    const attribution = text(row.byline) ?? text(row.creators);
    const volume = text(row.vol), category = text(row.category);
    const fascicles = Number.isSafeInteger(row.juan) && row.juan > 0 ? row.juan + " 卷" : null;
    // In the text-search response juan names the matched fascicle, not the work's extent.
    const container = [volume, category, (exact || titles) && fascicles].filter(Boolean).join(" · ");
    records.set(id, { sourceAccountId, nativeId: id, title, creators: attribution ? [attribution] : [], container: container || null,
      date: null, doi: null, snippet: null, url: "https://cbetaonline.dila.edu.tw/zh/" + id });
  }
  if ((exact && (response.num_found as number) > 1) || (response.num_found === 0 && records.size > 0)
    || ((response.num_found as number) > 0 && records.size === 0)) throw invalid();
  return { records: [...records.values()], total: response.num_found as number };
}
