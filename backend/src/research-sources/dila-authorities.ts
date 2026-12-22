import { dilaApi, dilaKey, dilaLicence, dilaOrigin, dilaPersonPath, dilaQuery, dilaRecord } from "../directory/dila-authority-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

export const dilaEntry: GlobalDatabaseCatalogEntry = {
  key: dilaKey,
  name: "Dharma Drum Institute of Liberal Arts · Buddhist person and place authorities",
  nativeName: "法鼓文理学院 · 佛学人名与地名规范",
  region: "classical_chinese",
  domain: "Buddhist personal names, alternative names and historical places",
  officialPortalUrl: dilaOrigin + "/",
  provenanceTier: "academic_database",
  defaultFederated: false,
  authModel: "free",
  authGuidance: "Place search requires a separate local index. Search a personal name or authority ID. Prefix place names with place: to search the institute’s open place records. Dates are the institute’s calendrical estimates. Authority metadata, adapted from DILA, CC BY-SA 3.0.",
  wireFormat: "webpage_html",
  capabilities: { bibliographicSearch: "supported", abstractRetrieval: "unsupported", fulltextSearch: "unsupported", fulltextRead: "unsupported", originalAccess: "unsupported", pageLocator: "unsupported", citationVerification: "partial" },
  manifest: validateSourceManifest({
    version: 1, label: "DILA Buddhist Studies Authority Databases", baseUrl: dilaOrigin,
    search: { method: "GET", path: dilaApi, params: { type: "person", id: "{query}" }, auth: { kind: "none" }, pageSize: 10, maxPages: 1, pagination: { kind: "none" } },
    results: { items: "/data", fields: { id: "/authorityID", title: "/name" } },
    licence: { cache: "none", aiProcessing: "allowed", fulltext: "link" }
  })
};
export const dilaRights = "Dharma Drum Institute of Liberal Arts, Buddhist Studies Authority Databases. Selected and reformatted metadata · " + dilaLicence;
const invalid = (): never => { throw new ResearchSourceRequestError("invalid_response"); };

function dateRange(begin: unknown, end: unknown) {
  const isDate = (value: unknown): value is string => typeof value === "string" && /^[+-]\d{4}-\d{2}-\d{2}$/u.test(value);
  if (!isDate(begin) || !isDate(end)) return null;
  return begin === end ? begin : begin + " – " + end;
}

function parsePersons(body: Buffer, query: string, limit: number, account: string) {
  const { kind, name } = dilaQuery(query);
  if (kind !== "person") return invalid();
  // The documented PHP API serves plain JSON with text/html when no callback is supplied.
  let data: unknown;
  try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); }
  catch { return invalid(); }
  if (data === null) return { records: [], total: 0 };
  if (typeof data !== "object" || Array.isArray(data) || Object.keys(data).length === 0) return invalid();
  const exactId = /^A\d{6}$/u.test(name);
  const records: SourceRecord[] = [];
  const ids = new Set<string>();
  for (const [key, row] of Object.entries(data)) {
    if (!/^data[1-9]\d*$/u.test(key) || !row || typeof row !== "object") return invalid();
    const id = row.authorityID;
    if (typeof id !== "string" || !/^A\d{6}$/u.test(id) || ids.has(id) || (exactId && id !== name)) return invalid();
    ids.add(id);
    if (row.mergeTo && !row.name) continue;
    if (typeof row.name !== "string" || !row.name.trim() || row.name.length > 250) return invalid();
    const birth = dateRange(row.bornDateBegin, row.bornDateEnd);
    const death = dateRange(row.diedDateBegin, row.diedDateEnd);
    const viewing: string[] = [];
    if (birth) viewing.push("生 / Birth · " + birth);
    if (death) viewing.push("卒 / Death · " + death);
    if (typeof row.names === "string" && row.names.trim()) {
      const aliases = row.names.trim().replace(/\s+/gu, " ");
      viewing.push("异名 / Alternative names · " + (aliases.length > 360 ? aliases.slice(0, 359) + "…" : aliases));
    }
    records.push({
      sourceAccountId: account, nativeId: id, title: row.name, creators: [],
      date: typeof row.dynasty === "string" && row.dynasty.trim() ? row.dynasty.trim() : null,
      container: "人名规范 / Person authority", doi: null, snippet: null, url: dilaRecord(id),
      originalConditions: { viewing, rights: [dilaRights] }
    });
  }
  return { records: records.slice(0, limit), total: records.length };
}

const normalizeName = (term: string) => term.normalize("NFKC").trim().toLowerCase();

export async function searchDilaPlaces(query: string, limit: number, account: string) {
  const { kind, name } = dilaQuery(query);
  if (kind !== "place" || !name) return invalid();
  const { default: catalogue }: {default:{rows:({id:string;names:string[];category:string;district:string;citation:string})[]}} = await import("./data/dila-open-places-20261201.json", { with: { type: "json" } });
  if (!catalogue.rows.length) throw new ResearchSourceRequestError("unavailable");
  const needle = normalizeName(name);
  const records: SourceRecord[] = [];
  let total = 0;
  for (const row of catalogue.rows) {
    if (row.id !== name && !row.names.some(alias => normalizeName(alias) === needle)) continue;
    total++;
    if (records.length >= limit) continue;
    const viewing: string[] = [];
    if (row.names.length > 1) viewing.push("异名、异文 / Other names and spellings · " + row.names.slice(1, 12).join(" · "));
    if (row.district) viewing.push("今属 / Modern district · " + row.district);
    if (row.citation) viewing.push("规范档所引 / Source cited by DILA · " + row.citation);
    records.push({
      sourceAccountId: account, nativeId: row.id, title: row.names[0]!, creators: [], date: null,
      container: row.category, doi: null, snippet: null, url: dilaRecord(row.id),
      originalConditions: { viewing, rights: [dilaRights] }
    });
  }
  return { records, total };
}

export const dilaPeople = {
  namespace: "dila-authority",
  path(query: string) {
    const { kind, name } = dilaQuery(query);
    return kind === "person" && name && name.length <= 300 && !/[\p{Cc}]/u.test(name) ? dilaPersonPath(name) : invalid();
  },
  search: parsePersons
};
