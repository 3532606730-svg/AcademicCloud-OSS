import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { DatabaseCapabilityMatrix, DatabaseRegion, GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceRecord } from "./manifest.js";
import { display, list, values as marcValues, vernacular, type MarcRecord } from "./marcxml.js";
import { ResearchSourceRequestError, type SourceRequestScope } from "./ports.js";
import { normalizedIsbn } from "../bibliography/bibliography.js";

const SRW_NS = "http://www.loc.gov/zing/srw/";
const MAX_XML_BYTES = 1024 * 1024;
const MAX_SRU_RECORDS = 15;

export type SruVersion = "1.1" | "1.2" | "2.0";
export type SruRecordSchema = "marcxml" | "dc" | "oai_dc" | "dublincore";

export interface SruCatalogConfig {
  readonly key: string;
  readonly name: string;
  readonly nativeName: string;
  readonly region: DatabaseRegion;
  readonly domain: string;
  readonly officialPortalUrl: string;
  readonly endpointUrl: string;
  readonly version: SruVersion;
  readonly recordSchema: SruRecordSchema;
  readonly cqlTemplate: string;
  readonly recordUrlBuilder?: (nativeId: string) => string | null;
  readonly defaultRights?: readonly string[];
  readonly authGuidance: string;
  readonly capabilities?: DatabaseCapabilityMatrix;
}

const SRU_XML_PARSER = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  processEntities: false,
  parseTagValue: false,
  allowBooleanAttributes: true,
  trimValues: true,
  maxNestedTags: 48,
});

function invalid(): never {
  throw new ResearchSourceRequestError("invalid_response");
}

function asObj(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function cleanText(value: unknown, max = 1000): string | null {
  const raw = typeof value === "string" ? value : asObj(value)["#text"];
  if (typeof raw !== "string") return null;
  const normalized = raw
    .replace(/&amp;/gu, "&")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&#39;|&apos;/gu, "'")
    .replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu, " ")
    .trim()
    .normalize("NFC");
  return normalized ? normalized.slice(0, max).trimEnd() : null;
}

function findLocal(node: Record<string, unknown>, localName: string): unknown {
  if (Object.hasOwn(node, localName)) return node[localName];
  const suffix = `:${localName}`;
  for (const [key, value] of Object.entries(node)) {
    if (!key.startsWith("@_") && key.endsWith(suffix)) return value;
  }
  return undefined;
}

function collectLocal(node: Record<string, unknown>, localName: string): unknown[] {
  const suffix = `:${localName}`;
  const out: unknown[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === localName || (!key.startsWith("@_") && key.endsWith(suffix))) {
      out.push(...list(value));
    }
  }
  return out;
}

function textList(values: unknown[], max = 500): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values.slice(0, 64)) {
    const cleaned = cleanText(item, max);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

/** Escapes quotes, backslashes and CQL wildcard tokens so user queries cannot break collection constraints. */
export function escapeCqlTerm(term: string): string {
  const trimmed = term.normalize("NFC").trim();
  if (!trimmed || trimmed.length > 300 || /[\u0000-\u001f\u007f-\u009f]/u.test(trimmed)) invalid();
  return trimmed.replace(/["\\*?^]/gu, "\\$&");
}

/** Builds a destination-bound SRU searchRetrieve path relative to endpoint origin. */
export function buildSruSearchPath(config: Pick<SruCatalogConfig, "endpointUrl" | "version" | "recordSchema" | "cqlTemplate">, query: string, maxRecords: number): string {
  const endpoint = new URL(config.endpointUrl);
  const literal = escapeCqlTerm(query);
  const cql = config.cqlTemplate.replace("{term}", literal);
  const clamped = Math.max(1, Math.min(MAX_SRU_RECORDS, Math.trunc(maxRecords)));
  const params = new URLSearchParams({
    version: config.version,
    operation: "searchRetrieve",
    query: cql,
    maximumRecords: String(clamped),
    recordSchema: config.recordSchema,
  });
  return `${endpoint.pathname || "/"}?${params.toString()}`;
}

function extractDoi(values: readonly string[]): string | null {
  for (const raw of values) {
    const match = /\b(10\.\d{4,9}\/[^\s"<>]+)\b/iu.exec(raw);
    if (match?.[1]) {
      const doi = match[1].replace(/[.,;)]+$/u, "").toLowerCase();
      if (doi.length <= 256) return doi;
    }
  }
  return null;
}

function extractIsbns(values: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const raw of values) {
    const isbn = normalizedIsbn(raw);
    if (isbn && (isbn.length === 10 || isbn.length === 13)) seen.add(isbn);
  }
  return [...seen].slice(0, 8);
}

function extractUrl(values: readonly string[]): string | null {
  for (const raw of values) {
    if (!/^https?:\/\//iu.test(raw) || raw.length > 2048) continue;
    try {
      const parsed = new URL(raw);
      if (!parsed.username && !parsed.password) return parsed.toString();
    } catch {
      continue;
    }
  }
  return null;
}

function extractDate(values: readonly string[]): string | null {
  for (const raw of values) {
    const iso = /^(\d{4}(?:-\d{2}(?:-\d{2})?)?)/u.exec(raw);
    if (iso?.[1]) return iso[1];
    const year = /\b(1[0-9]{3}|20[0-9]{2})\b/u.exec(raw);
    if (year?.[1]) return year[1];
  }
  return null;
}

function parseMarcSruRow(
  recordData: Record<string, unknown>,
  fallbackId: string | null,
  config: SruCatalogConfig,
  sourceAccountId: string,
): SourceRecord | null {
  const marc = findLocal(recordData, "record") as MarcRecord | undefined;
  if (!marc || typeof marc !== "object") return null;
  const control001 = list(marc.controlfield).find((f) => f?.["@_tag"] === "001")?.["#text"];
  const nativeId = cleanText(control001 ?? fallbackId, 256);
  if (!nativeId) return null;
  const fields = list(marc.datafield);
  const main = vernacular(fields, "245")[0];
  const title = ["a", "b", "n", "p"].flatMap((code) => marcValues(main, code)).map(display).filter(Boolean).join(" ").slice(0, 1000);
  if (!title) return null;
  const creators = [
    ...vernacular(fields, "100").flatMap((f) => marcValues(f, "a")),
    ...vernacular(fields, "110").flatMap((f) => marcValues(f, "a")),
    ...vernacular(fields, "700").flatMap((f) => marcValues(f, "a")),
  ].map((v) => display(v) ?? v).slice(0, 50);
  const imprint = vernacular(fields, "264")[0] ?? vernacular(fields, "260")[0];
  const dateRaw = display(marcValues(imprint, "c")[0]);
  const container = ["a", "b"].flatMap((c) => marcValues(imprint, c)).map(display).filter(Boolean).join(" · ").slice(0, 500) || null;
  const isbnRaw = fields.filter((f) => f["@_tag"] === "020").flatMap((f) => marcValues(f, "a"));
  const isbns = extractIsbns(isbnRaw);
  const linkUrls = fields.filter((f) => f["@_tag"] === "856").flatMap((f) => marcValues(f, "u"));
  const doi = extractDoi([...linkUrls, ...fields.filter((f) => f["@_tag"] === "024").flatMap((f) => marcValues(f, "a"))]);
  const url = extractUrl(linkUrls) ?? config.recordUrlBuilder?.(nativeId) ?? (doi ? `https://doi.org/${doi}` : null);
  const rights = [
    ...fields.filter((f) => f["@_tag"] === "540").flatMap((f) => marcValues(f, "a")),
    ...(config.defaultRights ?? []),
  ];
  const summary = fields.filter((f) => f["@_tag"] === "520").flatMap((f) => marcValues(f, "a"))[0]?.slice(0, 1000) ?? null;
  return {
    sourceAccountId,
    nativeId,
    title,
    creators: [...new Set(creators)],
    date: dateRaw ? extractDate([dateRaw]) : null,
    container,
    doi,
    url,
    snippet: summary,
    ...(isbns.length ? { isbns } : {}),
    ...(summary ? { excerptKind: "abstract" as const } : {}),
    ...(rights.length ? { originalConditions: { viewing: [], rights: [...new Set(rights)].slice(0, 6) } } : {}),
  };
}

function parseDublinCoreSruRow(
  recordData: Record<string, unknown>,
  fallbackId: string | null,
  config: SruCatalogConfig,
  sourceAccountId: string,
): SourceRecord | null {
  const dcNode = asObj(findLocal(recordData, "dc") ?? recordData);
  const titles = textList(collectLocal(dcNode, "title"), 1000);
  if (!titles.length) return null;
  const identifiers = textList(collectLocal(dcNode, "identifier"), 512);
  const nativeId = cleanText(fallbackId ?? identifiers[0] ?? titles[0], 256);
  if (!nativeId) return null;
  const creators = textList(collectLocal(dcNode, "creator"), 200).slice(0, 50);
  const dates = textList(collectLocal(dcNode, "date"), 64);
  const publishers = textList(collectLocal(dcNode, "publisher"), 200);
  const descriptions = textList(collectLocal(dcNode, "description"), 1000);
  const rights = [...new Set([...textList(collectLocal(dcNode, "rights"), 300), ...(config.defaultRights ?? [])])];
  const isbns = extractIsbns(identifiers);
  const doi = extractDoi(identifiers);
  const url = extractUrl(identifiers) ?? config.recordUrlBuilder?.(nativeId) ?? (doi ? `https://doi.org/${doi}` : null);
  const snippet = descriptions[0] ?? null;
  return {
    sourceAccountId,
    nativeId,
    title: titles.slice(0, 2).join(" · ").slice(0, 1000),
    creators,
    date: extractDate(dates),
    container: publishers.slice(0, 2).join(" · ").slice(0, 500) || null,
    doi,
    url,
    snippet,
    ...(isbns.length ? { isbns } : {}),
    ...(snippet ? { excerptKind: "snippet" as const } : {}),
    ...(rights.length ? { originalConditions: { viewing: [], rights: rights.slice(0, 6) } } : {}),
  };
}

/** Parses standard SRU 1.1/1.2/2.0 XML responses (MARCXML or Dublin Core) safely with XXE disabled. */
export function parseSruResponse(
  body: Buffer,
  config: SruCatalogConfig,
  sourceAccountId: string,
): { records: SourceRecord[]; total: number } {
  if (!Buffer.isBuffer(body) || body.byteLength > MAX_XML_BYTES) invalid();
  let parsed: Record<string, unknown>;
  try {
    const xml = new TextDecoder("utf-8", { fatal: true }).decode(body);
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(xml) || XMLValidator.validate(xml) !== true) invalid();
    parsed = asObj(SRU_XML_PARSER.parse(xml));
  } catch {
    invalid();
  }

  const response = asObj(findLocal(parsed, "searchRetrieveResponse"));
  if (!Object.keys(response).length) invalid();
  const nsValues = Object.entries(response)
    .filter(([k]) => k === "@_xmlns" || k.startsWith("@_xmlns:"))
    .map(([, v]) => String(v));
  if (nsValues.length && !nsValues.some((v) => v === SRW_NS || v.startsWith("http://docs.oasis-open.org/ns/search-ws/sruResponse"))) {
    invalid();
  }

  const diagnostics = findLocal(response, "diagnostics");
  const rawTotal = cleanText(findLocal(response, "numberOfRecords"), 20);
  if (diagnostics && (!rawTotal || rawTotal === "0")) {
    const diagList = list(findLocal(asObj(diagnostics), "diagnostic"));
    const emptyDiag = diagList.every((d) => /does not exist|no records/iu.test(cleanText(findLocal(asObj(d), "message"), 200) ?? ""));
    if (emptyDiag) return { records: [], total: 0 };
    invalid();
  }
  if (!rawTotal || !/^\d{1,12}$/u.test(rawTotal)) invalid();
  const total = Number(rawTotal);

  const recordsWrapper = asObj(findLocal(response, "records"));
  const rows = list(findLocal(recordsWrapper, "record"));
  if (rows.length > MAX_SRU_RECORDS + 5 || (total > 0 && rows.length === 0)) invalid();

  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  for (const rawRow of rows) {
    const row = asObj(rawRow);
    const fallbackId = cleanText(findLocal(row, "recordIdentifier"), 256);
    const recordData = asObj(findLocal(row, "recordData"));
    const mapped = config.recordSchema === "marcxml"
      ? parseMarcSruRow(recordData, fallbackId, config, sourceAccountId)
      : parseDublinCoreSruRow(recordData, fallbackId, config, sourceAccountId);
    if (mapped && !seen.has(mapped.nativeId)) {
      seen.add(mapped.nativeId);
      records.push(mapped);
    }
  }
  return { records, total };
}

const DEFAULT_SRU_CAPABILITIES: DatabaseCapabilityMatrix = {
  bibliographicSearch: "supported",
  abstractRetrieval: "unsupported",
  fulltextSearch: "unsupported",
  fulltextRead: "unsupported",
  originalAccess: "partial",
  pageLocator: "unsupported",
  citationVerification: "supported",
};

export function createSruCatalogEntry(config: SruCatalogConfig): GlobalDatabaseCatalogEntry {
  const endpoint = new URL(config.endpointUrl);
  return {
    key: config.key,
    name: config.name,
    nativeName: config.nativeName,
    region: config.region,
    domain: config.domain,
    provenanceTier: "academic_database",
    authModel: "free",
    authGuidance: config.authGuidance,
    wireFormat: "feed_xml",
    defaultFederated: false,
    officialPortalUrl: config.officialPortalUrl,
    capabilities: config.capabilities ?? DEFAULT_SRU_CAPABILITIES,
    manifest: validateSourceManifest({
      version: 1,
      label: config.name.slice(0, 80),
      baseUrl: endpoint.origin,
      search: {
        method: "GET",
        path: endpoint.pathname || "/",
        params: {
          version: config.version,
          operation: "searchRetrieve",
          query: "{query}",
          maximumRecords: "{pageSize}",
          recordSchema: config.recordSchema,
        },
        pageSize: 10,
        pagination: { kind: "none" },
        maxPages: 1,
        auth: { kind: "none" },
      },
      results: { items: "/searchRetrieveResponse/records/record", total: "/searchRetrieveResponse/numberOfRecords", fields: { id: "/recordIdentifier", title: "/recordData" } },
      licence: { fulltext: "link", aiProcessing: "allowed", cache: "none" },
    }),
  };
}

export function createSruFindingList(config: SruCatalogConfig) {
  const origin = new URL(config.endpointUrl).origin;
  return {
    namespace: `sru:${config.key}`,
    useStandardDedup: true as const,
    transport: () => ({ baseUrl: origin, responseFormat: "feed_xml" as const }),
    path: (query: string) => buildSruSearchPath(config, query, 10),
    search: (body: Buffer, _query: string, limit: number, account: string) => {
      const parsed = parseSruResponse(body, config, account);
      return { records: parsed.records.slice(0, limit), total: parsed.total };
    },
  };
}

export const SRU_CATALOG_SOURCES: readonly SruCatalogConfig[] = Object.freeze([
  {
    key: "bnf_catalogue_sru",
    name: "BnF Catalogue Général (SRU)",
    nativeName: "法国国家图书馆总目录（BnF SRU）",
    region: "global",
    domain: "Bibliothèque nationale de France general bibliographic catalogue (books, serials, Sinology & manuscripts) via SRU 1.2 Dublin Core",
    officialPortalUrl: "https://catalogue.bnf.fr/",
    endpointUrl: "https://catalogue.bnf.fr/api/SRU",
    version: "1.2",
    recordSchema: "dublincore",
    cqlTemplate: '(bib.title all "{term}")',
    defaultRights: ["BnF Open Data bibliographic metadata (Licence Ouverte). Consult linked BnF ARK notices for digitized copies."],
    authGuidance: "Free public BnF Catalogue Général SRU 1.2 API. Returns verified BnF ARK catalogue records.",
  },
  {
    key: "k10plus_union_sru",
    name: "K10plus German Union Catalogue (SRU)",
    nativeName: "德国 K10plus 联合图书馆目录（SRU）",
    region: "global",
    domain: "Union bibliographic catalogue of major German research libraries (GBV + SWB) via SRU 1.1 MARCXML",
    officialPortalUrl: "https://opac.k10plus.de/",
    endpointUrl: "https://sru.k10plus.de/opac-de-627",
    version: "1.1",
    recordSchema: "marcxml",
    cqlTemplate: 'pica.tit="{term}"',
    recordUrlBuilder: (id) => `https://opac.k10plus.de/DB=2.299/PPNSET?PPN=${encodeURIComponent(id)}`,
    defaultRights: ["K10plus open bibliographic catalogue metadata (CC0)."],
    authGuidance: "Free public K10plus SRU 1.1 MARCXML catalogue covering German research library holdings including East Asian collections.",
  },
  {
    key: "dnb_catalogue_sru",
    name: "German National Library · DNB (SRU)",
    nativeName: "德国国家图书馆目录（DNB SRU）",
    region: "global",
    domain: "Deutsche Nationalbibliothek national bibliography via SRU 1.1 OAI-DC",
    officialPortalUrl: "https://portal.dnb.de/",
    endpointUrl: "https://services.dnb.de/sru/dnb",
    version: "1.1",
    recordSchema: "oai_dc",
    cqlTemplate: 'tit="{term}"',
    defaultRights: ["Deutsche Nationalbibliothek catalogue metadata (CC0 1.0)."],
    authGuidance: "Free public DNB SRU 1.1 bibliographic API (CC0 metadata, ISBN/DOI/URN identifiers).",
  },
  {
    key: "bnf_gallica_sru",
    name: "BnF Gallica Digital Library (SRU)",
    nativeName: "法国国家图书馆 Gallica 数字图书馆（SRU）",
    region: "global",
    domain: "BnF Gallica digitized books, periodicals, maps and manuscripts via SRU 1.2 Dublin Core",
    officialPortalUrl: "https://gallica.bnf.fr/",
    endpointUrl: "https://gallica.bnf.fr/SRU",
    version: "1.2",
    recordSchema: "dc",
    cqlTemplate: '(dc.title all "{term}")',
    defaultRights: ["BnF Gallica public-domain and institutional digitized holdings. Check each ARK notice for reuse terms."],
    authGuidance: "Standard BnF Gallica SRU 1.2 endpoint. Automated queries may encounter Gallica WAF HTTP 403 depending on network policy; use BnF Catalogue SRU when Gallica WAF restricts automated access.",
  },
]);

export const sruCatalogEntries: readonly GlobalDatabaseCatalogEntry[] = SRU_CATALOG_SOURCES.map(createSruCatalogEntry);

export const sruFindingLists = new Map(SRU_CATALOG_SOURCES.map((cfg) => [cfg.key, createSruFindingList(cfg)]));

export function isSruCatalogRequest(scope: Omit<SourceRequestScope, "deadlineAt">): boolean {
  if (scope.authHeader !== null || scope.responseFormat !== "feed_xml" || scope.origin !== scope.baseUrl) return false;
  return SRU_CATALOG_SOURCES.some((cfg) => {
    const endpoint = new URL(cfg.endpointUrl);
    return scope.origin === endpoint.origin && scope.path.startsWith(`${endpoint.pathname || "/"}?`);
  });
}
