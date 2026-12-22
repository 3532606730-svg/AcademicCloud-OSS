import { workDoi } from "../bibliography/import-identity.js";
import { normalizeAiProfile } from "../ai-gateway/profile-policy.js";
import { ResearchSourceError } from "./model.js";

export { ResearchSourceError } from "./model.js";

export type Pointer = string;
export interface SourceManifestV1 {
  version: 1;
  label: string;
  baseUrl: string;
  search: {
    method: "GET";
    path: string;
    params: Record<string, string>;
    pageSize: number;
    pagination: { kind: "page"; first: 0 | 1 } | { kind: "offset" } | { kind: "none" };
    maxPages: number;
    auth: { kind: "none" } | { kind: "header"; header: "authorization-bearer" | "x-api-key" | "api-key" | "x-apikey" };
  };
  results: {
    items: Pointer;
    total?: Pointer;
    fields: {
      id: Pointer;
      title: Pointer;
      creators?: { each: Pointer; join: Pointer[] };
      date?: Pointer;
      container?: Pointer;
      doi?: Pointer;
      url?: Pointer;
      snippet?: Pointer;
    };
  };
  licence: { fulltext: "none" | "link" | "licensed"; aiProcessing: "allowed" | "forbidden"; cache: "none" };
}

export interface SourceRecord {
  excerptKind?: "abstract" | "snippet";
  isbns?: readonly string[];
  sourceAccountId: string;
  nativeId: string;
  title: string;
  creators: string[];
  date: string | null;
  /** Date of this submitted revision when the provider distinguishes it from first publication. */
  revisionDate?: string;
  container: string | null;
  doi: string | null;
  url: string | null;
  snippet: string | null;
  /** The provider's stated conditions for the specific copy described by this record. */
  originalConditions?: { viewing: string[]; rights: string[]; files?: { label:string; url:string }[]; fileCount?:number; iiifManifestUrl?: string; iiifPage?: { number:number; count:number; label:string; imageUrl:string|null } };
  /** Short-lived account-bound authority to read a supported official document; a URL grants none. */
  document?: { handle: string; provider: "europe_pmc" | "loc_iiif_v3" | "uk_hansard"; expiresAt: string };
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
const SECRET = /(sk-[A-Za-z0-9]|AKIA[0-9A-Z]{8}|Bearer\s|-----BEGIN|api[_-]?key=|token=|password)/i;
const PARAMETER_NAME = /^[A-Za-z0-9_.-]{1,64}$/u;
const TOKENS = ["{query}", "{page}", "{offset}", "{pageSize}"] as const;
const HEADERS = ["authorization-bearer", "x-api-key", "api-key", "x-apikey"] as const;
const child = (path: string, key: string): string => `${path}/${key.replace(/~/gu, "~0").replace(/\//gu, "~1")}`;
const invalidManifest = (path: string): never => { throw new ResearchSourceError("invalid_manifest", path); };

function object(input: unknown, path: string): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) return invalidManifest(path);
  return input as Record<string, unknown>;
}
function exact(input: unknown, path: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  const value = object(input, path), allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) if (!allowed.has(key)) return invalidManifest(child(path, key));
  for (const key of required) if (!Object.hasOwn(value, key)) return invalidManifest(child(path, key));
  return value;
}
function string(input: unknown, path: string): string {
  if (typeof input !== "string" || SECRET.test(input)) return invalidManifest(path);
  return input;
}
function choice<const T extends string>(input: unknown, options: readonly T[], path: string): T {
  const value = string(input, path);
  if (!options.includes(value as T)) return invalidManifest(path);
  return value as T;
}
function integer(input: unknown, minimum: number, maximum: number, path: string): number {
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input < minimum || input > maximum) return invalidManifest(path);
  return input;
}
function pointer(input: unknown, path: string): Pointer {
  const value = string(input, path);
  if (!value.startsWith("/") || value.length > 256 || value.split("/").length - 1 > 16
    || /~(?![01])/u.test(value) || CONTROL.test(value)) return invalidManifest(path);
  return value;
}
function searchPath(input: unknown): string {
  const path = "/search/path", value = string(input, path);
  if (!value.startsWith("/") || value.startsWith("//") || value.length > 512 || CONTROL.test(value)
    || /[\\?#]/u.test(value) || /%(?![0-9a-f]{2})/iu.test(value)) return invalidManifest(path);
  for (const segment of value.split("/")) {
    if ((/[{}]/u.test(segment) && segment !== "{query}") || /^\.{1,2}$/u.test(segment.replace(/%2e/giu, "."))) return invalidManifest(path);
  }
  return value;
}

/** Validates and copies secret-free configuration. Actual DNS approval belongs to the egress port. */
export function validateSourceManifest(input: unknown): SourceManifestV1 {
  const root = exact(input, "", ["version", "label", "baseUrl", "search", "results", "licence"]);
  if (root.version !== 1) return invalidManifest("/version");
  const label = string(root.label, "/label").normalize("NFC").trim();
  if (!label || label.length > 80 || CONTROL.test(label)) return invalidManifest("/label");
  const address = string(root.baseUrl, "/baseUrl");
  if (CONTROL.test(address) || /[\\?#]/u.test(address) || /^https:\/\/[^/]*@/iu.test(address)) return invalidManifest("/baseUrl");
  let baseUrl: string;
  try {
    baseUrl = normalizeAiProfile({ label: "Research source", protocol: "openai_compatible", execution: "cloud", baseUrl: address, modelId: "research-source" }).baseUrl;
  } catch { return invalidManifest("/baseUrl"); }

  const search = exact(root.search, "/search", ["method", "path", "params", "pageSize", "pagination", "maxPages", "auth"]);
  choice(search.method, ["GET"], "/search/method");
  const path = searchPath(search.path), parameters = object(search.params, "/search/params");
  if (Object.keys(parameters).length > 12) return invalidManifest("/search/params");
  const params = Object.fromEntries(Object.entries(parameters).map(([key, inputValue]) => {
    const errorPath = child("/search/params", key);
    if (!PARAMETER_NAME.test(key) || SECRET.test(key)) return invalidManifest(errorPath);
    const value = string(inputValue, errorPath);
    if (CONTROL.test(value) || (!(TOKENS as readonly string[]).includes(value) && (value.length > 200 || value.includes("{")))) return invalidManifest(errorPath);
    return [key, value];
  }));
  const pageSize = integer(search.pageSize, 1, 25, "/search/pageSize");
  const page = object(search.pagination, "/search/pagination");
  const kind = choice(page.kind, ["page", "offset", "none"], "/search/pagination/kind");
  exact(page, "/search/pagination", kind === "page" ? ["kind", "first"] : ["kind"]);
  const pagination: SourceManifestV1["search"]["pagination"] = kind === "page"
    ? { kind, first: integer(page.first, 0, 1, "/search/pagination/first") as 0 | 1 } : { kind };
  const maxPages = integer(search.maxPages, 1, kind === "none" ? 1 : 4, "/search/maxPages");
  const authValue = object(search.auth, "/search/auth");
  const authKind = choice(authValue.kind, ["none", "header"], "/search/auth/kind");
  exact(authValue, "/search/auth", authKind === "header" ? ["kind", "header"] : ["kind"]);
  const auth: SourceManifestV1["search"]["auth"] = authKind === "header"
    ? { kind: authKind, header: choice(authValue.header, HEADERS, "/search/auth/header") } : { kind: authKind };

  const results = exact(root.results, "/results", ["items", "fields"], ["total"]);
  const rawFields = exact(results.fields, "/results/fields", ["id", "title"], ["creators", "date", "container", "doi", "url", "snippet"]);
  const fields: SourceManifestV1["results"]["fields"] = {
    id: pointer(rawFields.id, "/results/fields/id"), title: pointer(rawFields.title, "/results/fields/title"),
  };
  if (Object.hasOwn(rawFields, "creators")) {
    const creators = exact(rawFields.creators, "/results/fields/creators", ["each", "join"]);
    if (!Array.isArray(creators.join) || creators.join.length < 1 || creators.join.length > 3) return invalidManifest("/results/fields/creators/join");
    fields.creators = { each: pointer(creators.each, "/results/fields/creators/each"),
      join: creators.join.map((value, index) => pointer(value, `/results/fields/creators/join/${index}`)) };
  }
  for (const key of ["date", "container", "doi", "url", "snippet"] as const) {
    if (Object.hasOwn(rawFields, key)) fields[key] = pointer(rawFields[key], `/results/fields/${key}`);
  }
  const mappedResults: SourceManifestV1["results"] = { items: pointer(results.items, "/results/items"), fields };
  if (Object.hasOwn(results, "total")) mappedResults.total = pointer(results.total, "/results/total");
  const licence = exact(root.licence, "/licence", ["fulltext", "aiProcessing", "cache"]);
  return { version: 1, label, baseUrl, search: { method: "GET", path, params, pageSize, pagination, maxPages, auth }, results: mappedResults,
    licence: { fulltext: choice(licence.fulltext, ["none", "link", "licensed"], "/licence/fulltext"),
      aiProcessing: choice(licence.aiProcessing, ["allowed", "forbidden"], "/licence/aiProcessing"), cache: choice(licence.cache, ["none"], "/licence/cache") } };
}

/** RFC 6901 traversal reads only own object members and canonical array indices. */
export function resolvePointer(json: unknown, pointerValue: Pointer): unknown {
  if (pointerValue === "") return json;
  if (typeof pointerValue !== "string" || !pointerValue.startsWith("/") || /~(?![01])/u.test(pointerValue)) throw new ResearchSourceError("invalid_input", "/pointer");
  let value: unknown = json;
  for (const encoded of pointerValue.slice(1).split("/")) {
    const key = encoded.replace(/~[01]/gu, (escape) => escape === "~1" ? "/" : "~");
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)
      || (Array.isArray(value) && !/^(?:0|[1-9]\d*)$/u.test(key))) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

// Both works APIs interpret free text as a relevance query. Only switch official
// work searches, never an arbitrary configured endpoint or a journal search.
export function exactWorkDoi(key: string | undefined, query: string): string | null {
  if (key !== "crossref_works" && key !== "openalex_works") return null;
  const doi = workDoi(query);
  return doi && doi.length <= 256 ? doi : null;
}

/** Produces only a destination-bound path and query, retaining any configured base-path prefix. */
export function buildSearchPath(manifest: SourceManifestV1, query: string, pageIndex: number, exactDoi: string | null = null): string {
  if (typeof query !== "string") throw new ResearchSourceError("invalid_input", "/query");
  const normalized = query.normalize("NFC").trim();
  if (!normalized || normalized.length > 300 || CONTROL.test(normalized)
    || !Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex >= manifest.search.maxPages) throw new ResearchSourceError("invalid_input");
  if (manifest.search.path.split("/").includes("{query}") && /^\.{1,2}$/u.test(normalized)) throw new ResearchSourceError("invalid_input", "/query");
  let encodedQuery: string;
  try { encodedQuery = encodeURIComponent(normalized); } catch { throw new ResearchSourceError("invalid_input", "/query"); }
  const base = new URL(manifest.baseUrl), prefix = base.pathname.replace(/\/+$/u, "");
  const path = `${prefix}${manifest.search.path.replaceAll("{query}", encodedQuery)}`;
  const target = new URL(`${base.origin}${path}`);
  if (target.origin !== base.origin || !target.pathname.startsWith(`${prefix}/`) || target.search || target.hash) throw new ResearchSourceError("invalid_input", "/search/path");
  const values: Record<string, string> = { "{query}": normalized,
    "{page}": String(pageIndex + (manifest.search.pagination.kind === "page" ? manifest.search.pagination.first : 0)),
    "{offset}": String(pageIndex * manifest.search.pageSize), "{pageSize}": String(manifest.search.pageSize) };
  const params = Object.entries(manifest.search.params).map(([key, value]) => {
    // Filter operators in a DOI must stay literal. Verify the returned identifier in either case.
    if (exactDoi && !/[,|]/u.test(exactDoi) && value === "{query}") return "filter=" + encodeURIComponent("doi:" + exactDoi);
    return `${encodeURIComponent(key)}=${encodeURIComponent(Object.hasOwn(values, value) ? values[value]! : value)}`;
  });
  return `${target.pathname}${params.length ? `?${params.join("&")}` : ""}`;
}

function clean(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.toWellFormed().replace(/\s+/gu, " ").replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").trim().normalize("NFC");
  return normalized || null;
}
function bounded(value: unknown, maximum: number): string | null {
  const normalized = clean(value);
  if (normalized === null) return null;
  const end = normalized.length > maximum && /[\ud800-\udbff]/u.test(normalized[maximum - 1]!) ? maximum - 1 : maximum;
  return normalized.slice(0, end).trimEnd() || null;
}
function date(value: unknown): string | null {
  let parts: number[];
  if (Array.isArray(value)) {
    if (value.length < 1 || value.length > 3 || value.some((part) => typeof part !== "number" || !Number.isInteger(part))) return null;
    parts = value as number[];
  } else if (typeof value === "number" && Number.isInteger(value)) parts = [value];
  else {
    const normalized = clean(value);
    if (normalized === null || !/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/u.test(normalized)) return null;
    parts = normalized.split("-").map(Number);
  }
  const [year, month, day] = parts;
  if (year === undefined || year < 1 || year > 9999 || (month !== undefined && (month < 1 || month > 12))) return null;
  if (day !== undefined) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month! - 1]!;
    if (day < 1 || day > days) return null;
  }
  return parts.map((part, index) => String(part).padStart(index === 0 ? 4 : 2, "0")).join("-");
}
function sourceUrl(value: unknown): string | null {
  const normalized = clean(value);
  if (!normalized || normalized.length > 2048) return null;
  try {
    const url = new URL(normalized);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? normalized : null;
  } catch { return null; }
}

/** Source identifiers are never guessed; malformed rows are dropped without failing other records. */
export function mapRecords(manifest: SourceManifestV1, json: unknown, sourceAccountId: string, exactDoi: string | null = null): { records: SourceRecord[]; total: number | null } {
  let items = resolvePointer(json, manifest.results.items);
  // MediaWiki search generators omit "query" on a completed empty result and supply an explicit
  // relevance index on hits. Hooks here also apply to a user-activated copy of this manifest.
  if (manifest.baseUrl === "https://zh.wikisource.org" && manifest.search.path === "/w/api.php"
    && manifest.search.params.generator === "search" && manifest.results.items === "/query/pages") {
    if (json && typeof json === "object" && "error" in json) throw new ResearchSourceError("invalid_input", "/results/items");
    if (Array.isArray(items)) {
      const rank = (page: unknown) => {
        const index = resolvePointer(page, "/index");
        return typeof index === "number" && Number.isSafeInteger(index) && index > 0 ? index : Number.MAX_SAFE_INTEGER;
      };
      items = [...items].sort((left, right) => rank(left) - rank(right));
    } else if (json && typeof json === "object" && Object.keys(json).length === 1
      && "batchcomplete" in json && json.batchcomplete === true) {
      return { records: [], total: 0 };
    }
  }
  if (!Array.isArray(items)) throw new ResearchSourceError("invalid_input", "/results/items");
  const rawTotal = manifest.results.total ? resolvePointer(json, manifest.results.total) : undefined;
  const total = typeof rawTotal === "number" && Number.isSafeInteger(rawTotal) && rawTotal >= 0 ? rawTotal : null;
  const fields = manifest.results.fields, records: SourceRecord[] = [], seen = new Set<string>();
  for (const item of items) {
    const rawId = resolvePointer(item, fields.id), rawTitle = resolvePointer(item, fields.title);
    const nativeId = clean(typeof rawId === "number" && Number.isFinite(rawId) ? String(rawId) : rawId);
    const title = bounded(Array.isArray(rawTitle) ? rawTitle[0] : rawTitle, 1000);
    if (!nativeId || nativeId.length > 512 || !title || seen.has(nativeId)) continue;
    const creators: string[] = [];
    if (fields.creators) {
      const names = resolvePointer(item, fields.creators.each);
      if (Array.isArray(names)) for (const name of names) {
        const joined = bounded(fields.creators.join.map((part) => clean(resolvePointer(name, part))).filter((part) => part !== null).join(" "), 200);
        if (joined) creators.push(joined);
        if (creators.length === 50) break;
      }
    }
    const optional = (key: "date" | "container" | "doi" | "url" | "snippet"): unknown => fields[key] ? resolvePointer(item, fields[key]) : undefined;
    const rawDoi = clean(optional("doi"));
    const normalizedDoi = clean(rawDoi?.replace(/^(?:https:\/\/doi\.org\/|doi:\s*)/iu, "").toLowerCase());
    const doi = normalizedDoi && normalizedDoi.length <= 256 ? normalizedDoi : null;
    if (exactDoi && workDoi(doi) !== exactDoi) continue;
    seen.add(nativeId);
    const snippet = bounded(optional("snippet"), 1000);
    records.push({ sourceAccountId, nativeId, title, creators, date: date(optional("date")), container: bounded(optional("container"), 500),
      doi, url: sourceUrl(optional("url")), snippet,
      ...(snippet && ["/abstract", "/abstractText", "/bibjson/abstract"].includes(fields.snippet ?? "") ? { excerptKind: "abstract" as const } : {}) });
  }
  return { records, total: exactDoi ? records.length : total };
}
