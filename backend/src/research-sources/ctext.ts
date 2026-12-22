import { isDeepStrictEqual } from "node:util";
import { validateSourceManifest, type SourceManifestV1, type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

export const ctextManifest = validateSourceManifest({
  version: 1, label: "Chinese Text Project title catalogue", baseUrl: "https://api.ctext.org",
  search: {
    method: "GET", path: "/searchtexts", params: { title: "{query}" }, pageSize: 10,
    pagination: { kind: "none" }, maxPages: 1, auth: { kind: "none" },
  },
  results: { items: "/books", fields: { id: "/urn", title: "/title" } },
  licence: { fulltext: "link", aiProcessing: "allowed", cache: "none" },
});

export function isCtextManifest(manifest: SourceManifestV1) {
  return manifest.baseUrl === ctextManifest.baseUrl && isDeepStrictEqual(manifest.search, ctextManifest.search)
    && isDeepStrictEqual(manifest.results, ctextManifest.results) && isDeepStrictEqual(manifest.licence, ctextManifest.licence);
}

// The documented ctp: scheme identifies an opaque URN. Its contents must be
// passed back to the API verbatim, including any punctuation or Unicode.
export function isCtextUrn(value: string) {
  return value.startsWith("ctp:") && value.length > 4 && value.length <= 300 && !/[\s\u0000-\u001f\u007f-\u009f]/u.test(value);
}

export function ctextSearchPath(query: string) {
  return isCtextUrn(query) ? "/gettextinfo?" + new URLSearchParams({ urn: query })
    : "/searchtexts?" + new URLSearchParams({ title: query });
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ResearchSourceRequestError("invalid_response");
  return value as Record<string, unknown>;
}

function catalogText(value: unknown) {
  return typeof value === "string" && value.trim() && value.length <= 1200 && !/[\u0000-\u001f\u007f-\u009f]/u.test(value) ? value : null;
}

function record(row: Record<string, unknown>, sourceAccountId: string, nativeId: string): SourceRecord {
  const title = catalogText(row.title);
  if (!title || (nativeId && !isCtextUrn(nativeId))) throw new ResearchSourceRequestError("invalid_response");
  return {
    sourceAccountId, title, nativeId, creators: [], date: null, doi: null, container: null, snippet: null,
    // This is a human-navigation link. The search adapter never fetches its redirect or the text.
    url: nativeId ? "https://api.ctext.org/getlink?" + new URLSearchParams({ urn: nativeId, redirect: "1" }) : null,
  };
}

export function parseCtextRecords(payload: unknown, sourceAccountId: string, path: string): { records: SourceRecord[]; total: number } {
  const data = object(payload);
  const detailUrn = path.startsWith("/gettextinfo?") ? new URLSearchParams(path.split("?")[1]).get("urn") : null;
  if (Object.hasOwn(data, "error")) {
    const code = object(data.error).code;
    if (code === "ERR_REQUEST_LIMIT") throw new ResearchSourceRequestError("rate_limited");
    if (code === "ERR_REQUIRES_AUTHENTICATION" || code === "ERR_INVALID_APIKEY") throw new ResearchSourceRequestError("auth_failed");
    if (detailUrn && (code === "ERR_UNDEFINED_URN" || code === "ERR_INVALID_URN")) return { records: [], total: 0 };
    throw new ResearchSourceRequestError("unavailable");
  }
  if (detailUrn) {
    if (data.topurn !== detailUrn) throw new ResearchSourceRequestError("invalid_response");
    const result = record(data, sourceAccountId, detailUrn);
    const edition = data.edition == null ? null : object(data.edition);
    const author = catalogText(data.author);
    result.creators = author ? [author] : [];
    result.container = [catalogText(edition?.title), catalogText(edition?.description)].filter(Boolean).join(" · ") || null;
    return { records: [result], total: 1 };
  }
  if (!Array.isArray(data.books)) throw new ResearchSourceRequestError("invalid_response");
  const records = data.books.slice(0, ctextManifest.search.pageSize).map(item => {
    const row = object(item);
    if (row.urn != null && typeof row.urn !== "string") throw new ResearchSourceRequestError("invalid_response");
    return record(row, sourceAccountId, row.urn ?? "");
  });
  return { records, total: data.books.length };
}
