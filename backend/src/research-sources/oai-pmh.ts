import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { DatabaseCapabilityMatrix, DatabaseRegion, GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceRecord } from "./manifest.js";
import { display, list, values as marcValues, vernacular, type MarcRecord } from "./marcxml.js";
import { ResearchSourceRequestError, type SourceRequestScope } from "./ports.js";

const OAI_NS = "http://www.openarchives.org/OAI/2.0/";
const MAX_XML_BYTES = 1024 * 1024;

export type OaiPmhMetadataPrefix = "oai_dc" | "marcxml";

export interface OaiPmhSourceConfig {
  readonly key: string;
  readonly name: string;
  readonly nativeName: string;
  readonly region: DatabaseRegion;
  readonly domain: string;
  readonly officialPortalUrl: string;
  readonly endpointUrl: string;
  readonly metadataPrefix: OaiPmhMetadataPrefix;
  readonly setSpec?: string;
  readonly recordUrlPrefix?: string;
  readonly defaultRights?: readonly string[];
  readonly authGuidance: string;
  readonly capabilities?: DatabaseCapabilityMatrix;
}

export interface OaiPmhRequestOptions {
  readonly verb?: "Identify" | "ListSets" | "ListRecords" | "GetRecord";
  readonly identifier?: string;
  readonly from?: string;
  readonly until?: string;
  readonly resumptionToken?: string;
  readonly setSpec?: string;
}

export interface OaiPmhParsedPage {
  readonly responseDate: string | null;
  readonly errorCode: string | null;
  readonly resumptionToken: string | null;
  readonly completeListSize: number | null;
  readonly cursor: number | null;
  readonly deletedCount: number;
  readonly records: SourceRecord[];
}

const OAI_XML_PARSER = new XMLParser({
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

function textList(value: unknown, max = 500): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list(value).slice(0, 64)) {
    const cleaned = cleanText(item, max);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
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

function extractUrl(values: readonly string[], preferredPrefix?: string): string | null {
  const candidates: string[] = [];
  for (const raw of values) {
    if (!/^https?:\/\//iu.test(raw) || raw.length > 2048) continue;
    try {
      const parsed = new URL(raw);
      if (!parsed.username && !parsed.password) candidates.push(parsed.toString());
    } catch { continue; }
  }
  if (!candidates.length) return null;
  if (preferredPrefix) {
    const preferred = candidates.find((u) => u.startsWith(preferredPrefix));
    if (preferred) return preferred;
  }
  return candidates.find((u) => !u.includes("doi.org/")) ?? candidates[0] ?? null;
}

function normalizeDate(values: readonly string[]): string | null {
  for (const raw of values) {
    const iso = /^(\d{4}(?:-\d{2}(?:-\d{2})?)?)/u.exec(raw);
    if (iso?.[1]) return iso[1];
    const year = /\b(1[0-9]{3}|20[0-9]{2})\b/u.exec(raw);
    if (year?.[1]) return year[1];
  }
  return null;
}

export function buildOaiPmhPath(
  config: Pick<OaiPmhSourceConfig, "endpointUrl" | "metadataPrefix" | "setSpec">,
  options: OaiPmhRequestOptions = {},
): string {
  const base = new URL(config.endpointUrl);
  const verb = options.verb ?? "ListRecords";
  const params = new URLSearchParams({ verb });
  if (verb === "ListRecords") {
    if (options.resumptionToken) {
      if (options.resumptionToken.length > 4096 || /[\u0000-\u001f\u007f-\u009f]/u.test(options.resumptionToken)) invalid();
      params.set("resumptionToken", options.resumptionToken);
    } else {
      params.set("metadataPrefix", config.metadataPrefix);
      const set = options.setSpec ?? config.setSpec;
      if (set) params.set("set", set);
      if (options.from) params.set("from", options.from);
      if (options.until) params.set("until", options.until);
    }
  } else if (verb === "GetRecord") {
    if (!options.identifier || options.identifier.length > 512 || /[\u0000-\u001f\u007f-\u009f]/u.test(options.identifier)) invalid();
    params.set("identifier", options.identifier);
    params.set("metadataPrefix", config.metadataPrefix);
  }
  return `${base.pathname || "/"}?${params.toString()}`;
}

function parseDublinCoreMetadata(
  dcNode: Record<string, unknown>,
  nativeId: string,
  datestamp: string | null,
  sourceAccountId: string,
  config: Pick<OaiPmhSourceConfig, "recordUrlPrefix" | "defaultRights">,
): SourceRecord | null {
  const titles = textList(collectLocal(dcNode, "title"), 1000);
  if (!titles.length) return null;
  const creators = textList(collectLocal(dcNode, "creator"), 200).slice(0, 50);
  const dates = textList(collectLocal(dcNode, "date"), 64);
  const publishers = textList(collectLocal(dcNode, "publisher"), 200);
  const sources = textList(collectLocal(dcNode, "source"), 250);
  const descriptions = textList(collectLocal(dcNode, "description"), 1000);
  const identifiers = textList(collectLocal(dcNode, "identifier"), 512);
  const rights = [...new Set([...textList(collectLocal(dcNode, "rights"), 300), ...(config.defaultRights ?? [])])];
  const types = textList(collectLocal(dcNode, "type"), 120);
  const doi = extractDoi(identifiers);
  const url = extractUrl(identifiers, config.recordUrlPrefix) ?? (doi ? `https://doi.org/${doi}` : null);
  const container = [...sources.slice(0, 1), ...publishers.slice(0, 2)].filter(Boolean).join(" · ").slice(0, 500) || null;
  const snippet = descriptions[0] ?? null;
  return {
    sourceAccountId, nativeId, title: titles.slice(0, 2).join(" · ").slice(0, 1000), creators,
    date: normalizeDate(dates) ?? (datestamp ? normalizeDate([datestamp]) : null),
    container, doi, url, snippet,
    ...(snippet ? { excerptKind: "abstract" as const } : {}),
    ...(rights.length || types.length ? { originalConditions: { viewing: types.slice(0, 4), rights: rights.slice(0, 6) } } : {}),
  };
}

function parseMarcMetadata(
  marc: MarcRecord,
  nativeId: string,
  datestamp: string | null,
  sourceAccountId: string,
  config: Pick<OaiPmhSourceConfig, "recordUrlPrefix" | "defaultRights">,
): SourceRecord | null {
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
  const dateStr = display(marcValues(imprint, "c")[0]);
  const container = ["a", "b"].flatMap((c) => marcValues(imprint, c)).map(display).filter(Boolean).join(" · ").slice(0, 500) || null;
  const urls = fields.filter((f) => f["@_tag"] === "856").flatMap((f) => marcValues(f, "u"));
  const rights = [...fields.filter((f) => f["@_tag"] === "540").flatMap((f) => marcValues(f, "a")), ...(config.defaultRights ?? [])];
  const notes = fields.filter((f) => f["@_tag"] === "520").flatMap((f) => marcValues(f, "a"));
  const doi = extractDoi(urls);
  const url = extractUrl(urls, config.recordUrlPrefix);
  const snippet = notes[0]?.slice(0, 1000) ?? null;
  return {
    sourceAccountId, nativeId, title, creators: [...new Set(creators)],
    date: dateStr ? normalizeDate([dateStr]) : (datestamp ? normalizeDate([datestamp]) : null),
    container, doi, url, snippet,
    ...(snippet ? { excerptKind: "abstract" as const } : {}),
    ...(rights.length ? { originalConditions: { viewing: [], rights: [...new Set(rights)].slice(0, 6) } } : {}),
  };
}

export function parseOaiPmhXml(
  body: Buffer,
  sourceAccountId: string,
  config: Pick<OaiPmhSourceConfig, "metadataPrefix" | "recordUrlPrefix" | "defaultRights">,
): OaiPmhParsedPage {
  if (!Buffer.isBuffer(body) || body.byteLength > MAX_XML_BYTES) invalid();
  let rootObj: Record<string, unknown>;
  try {
    const xml = new TextDecoder("utf-8", { fatal: true }).decode(body);
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(xml) || XMLValidator.validate(xml) !== true) invalid();
    rootObj = asObj(OAI_XML_PARSER.parse(xml));
  } catch { invalid(); }
  const oai = asObj(findLocal(rootObj, "OAI-PMH"));
  if (!Object.keys(oai).length) invalid();
  const xmlns = oai["@_xmlns"];
  if (typeof xmlns === "string" && xmlns !== OAI_NS) invalid();

  const responseDate = cleanText(findLocal(oai, "responseDate"), 64);
  const errorNode = findLocal(oai, "error");
  if (errorNode !== undefined) {
    const errorCode = cleanText(asObj(errorNode)["@_code"], 64) ?? "unknown";
    if (errorCode === "noRecordsMatch") {
      return { responseDate, errorCode, resumptionToken: null, completeListSize: 0, cursor: 0, deletedCount: 0, records: [] };
    }
    invalid();
  }

  const listNode = asObj(findLocal(oai, "ListRecords") ?? findLocal(oai, "GetRecord"));
  if (!Object.keys(listNode).length) invalid();

  const tokenNode = findLocal(listNode, "resumptionToken");
  const tokenObj = asObj(tokenNode);
  const resumptionToken = cleanText(tokenNode, 4096);
  const rawSize = cleanText(tokenObj["@_completeListSize"], 20);
  const rawCursor = cleanText(tokenObj["@_cursor"], 20);
  const completeListSize = rawSize && /^\d+$/u.test(rawSize) ? Number(rawSize) : null;
  const cursor = rawCursor && /^\d+$/u.test(rawCursor) ? Number(rawCursor) : null;

  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  let deletedCount = 0;

  for (const rawRec of list(findLocal(listNode, "record"))) {
    const rec = asObj(rawRec);
    const header = asObj(findLocal(rec, "header"));
    if (header["@_status"] === "deleted") { deletedCount++; continue; }
    const identifier = cleanText(findLocal(header, "identifier"), 512);
    const datestamp = cleanText(findLocal(header, "datestamp"), 64);
    if (!identifier || seen.has(identifier)) continue;

    const metadata = asObj(findLocal(rec, "metadata"));
    let mapped: SourceRecord | null = null;
    if (config.metadataPrefix === "marcxml") {
      const marcNode = findLocal(metadata, "record") as MarcRecord | undefined;
      if (marcNode) mapped = parseMarcMetadata(marcNode, identifier, datestamp, sourceAccountId, config);
    } else {
      const dcNode = asObj(findLocal(metadata, "dc"));
      if (Object.keys(dcNode).length) mapped = parseDublinCoreMetadata(dcNode, identifier, datestamp, sourceAccountId, config);
    }
    if (mapped) { seen.add(identifier); records.push(mapped); }
  }

  return { responseDate, errorCode: null, resumptionToken, completeListSize, cursor, deletedCount, records };
}

const fold = (value: string): string =>
  value.normalize("NFKC").toLowerCase().normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1");

export function filterOaiPmhRecords(records: readonly SourceRecord[], query: string, limit: number): { records: SourceRecord[]; total: number } {
  const terms = fold(query.trim()).split(/[\s,;:，；：]+/u).filter(Boolean);
  if (!terms.length) return { records: [], total: 0 };
  const matched: SourceRecord[] = [];
  for (const record of records) {
    const haystack = fold([record.nativeId, record.title, ...record.creators, record.container ?? "", record.snippet ?? "", record.date ?? ""].join(" "));
    if (terms.every((t) => haystack.includes(t))) matched.push(record);
  }
  return { records: matched.slice(0, limit), total: matched.length };
}

const DEFAULT_OAI_CAPABILITIES: DatabaseCapabilityMatrix = {
  bibliographicSearch: "supported", abstractRetrieval: "partial", fulltextSearch: "unsupported",
  fulltextRead: "unsupported", originalAccess: "partial", pageLocator: "unsupported", citationVerification: "partial",
};

export function createOaiPmhCatalogEntry(config: OaiPmhSourceConfig): GlobalDatabaseCatalogEntry {
  const endpoint = new URL(config.endpointUrl);
  const params: Record<string, string> = { verb: "ListRecords", metadataPrefix: config.metadataPrefix };
  if (config.setSpec) params.set = config.setSpec;
  return {
    key: config.key, name: config.name, nativeName: config.nativeName, region: config.region, domain: config.domain,
    provenanceTier: "academic_database", authModel: "free", authGuidance: config.authGuidance,
    wireFormat: "feed_xml", defaultFederated: false, officialPortalUrl: config.officialPortalUrl,
    capabilities: config.capabilities ?? DEFAULT_OAI_CAPABILITIES,
    manifest: validateSourceManifest({
      version: 1, label: config.name.slice(0, 80), baseUrl: endpoint.origin,
      search: { method: "GET", path: endpoint.pathname || "/", params, pageSize: 10, pagination: { kind: "none" }, maxPages: 1, auth: { kind: "none" } },
      results: { items: "/OAI-PMH/ListRecords/record", fields: { id: "/header/identifier", title: "/metadata/dc/title" } },
      licence: { fulltext: "link", aiProcessing: "allowed", cache: "none" },
    }),
  };
}

export function createOaiPmhFindingList(config: OaiPmhSourceConfig) {
  const origin = new URL(config.endpointUrl).origin;
  return {
    namespace: `oai:${config.key}`,
    useStandardDedup: true as const,
    transport: () => ({ baseUrl: origin, responseFormat: "feed_xml" as const }),
    path: (query: string) => {
      const trimmed = query.trim();
      if (/^oai:[^\s]+$/u.test(trimmed)) return buildOaiPmhPath(config, { verb: "GetRecord", identifier: trimmed });
      return buildOaiPmhPath(config, { verb: "ListRecords" });
    },
    search: (body: Buffer, query: string, limit: number, account: string) => {
      const page = parseOaiPmhXml(body, account, config);
      const trimmed = query.trim();
      if (/^oai:[^\s]+$/u.test(trimmed)) return { records: page.records.slice(0, limit), total: page.records.length };
      return filterOaiPmhRecords(page.records, trimmed, limit);
    },
  };
}

export const OAI_PMH_SOURCES: readonly OaiPmhSourceConfig[] = Object.freeze([
  {
    key: "openedition_chinaperspectives_oai",
    name: "OpenEdition Journals · China Perspectives (OAI-PMH)",
    nativeName: "OpenEdition 期刊 · 当代中国研究（China Perspectives）",
    region: "global",
    domain: "Open-access China studies journal metadata harvested via standard OAI-PMH 2.0 (oai_dc)",
    officialPortalUrl: "https://journals.openedition.org/chinaperspectives/",
    endpointUrl: "https://oai.openedition.org/",
    metadataPrefix: "oai_dc",
    setSpec: "journals:chinaperspectives",
    recordUrlPrefix: "https://journals.openedition.org/",
    defaultRights: ["OpenEdition Journals OAI-PMH 2.0 metadata. Consult each article page for open-access licence terms."],
    authGuidance: "Free public OAI-PMH 2.0 metadata endpoint (OpenEdition). Filters the published set listing or looks up an exact oai: identifier.",
  },
]);

export const oaiPmhCatalogEntries: readonly GlobalDatabaseCatalogEntry[] = OAI_PMH_SOURCES.map(createOaiPmhCatalogEntry);
export const oaiPmhFindingLists = new Map(OAI_PMH_SOURCES.map((cfg) => [cfg.key, createOaiPmhFindingList(cfg)]));

export function isOaiPmhRequest(scope: Omit<SourceRequestScope, "deadlineAt">): boolean {
  if (scope.authHeader !== null || scope.responseFormat !== "feed_xml" || scope.origin !== scope.baseUrl) return false;
  return OAI_PMH_SOURCES.some((cfg) => {
    const endpoint = new URL(cfg.endpointUrl);
    return scope.origin === endpoint.origin && scope.path.startsWith(`${endpoint.pathname || "/"}?verb=`);
  });
}
