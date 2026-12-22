import { openAlexVenueCoverage, openAlexVenueDescriptions } from "../directory/openalex-venue-coverage.js";
import type { DatabaseCapabilityMatrix, DatabaseRegion, GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError, type SourceRequestScope } from "./ports.js";
import { parseSourceJson } from "./source-json.js";

export const OPENALEX_ORIGIN = "https://api.openalex.org";
const MAX_VENUE_ROWS = 15;

type AuthorityField = "primary_location.source.host_organization" | "primary_location.source.id" | "locations.source.id";

interface VenueDefinition {
  readonly key: string;
  readonly name: string;
  readonly region: DatabaseRegion;
  readonly officialPortalUrl: string;
  readonly field: AuthorityField;
  readonly authority: string;
  readonly types?: readonly string[];
  readonly journal?: true;
  readonly doiPrefix?: string;
  readonly previousFilter?: string;
  readonly previousLabel?: string;
}

export interface OpenAlexVenueSpec extends VenueDefinition {
  readonly nativeName: string;
  readonly filter: string;
}

const definitions: readonly VenueDefinition[] = [
  {
    key: "openalex_cambridge_journals",
    name: "Cambridge Core Journals (OpenAlex Open Metadata)",
    region: "global",
    officialPortalUrl: "https://www.cambridge.org/core",
    field: "primary_location.source.host_organization",
    authority: "https://openalex.org/P4310311721",
    journal: true,
    types: ["article"],
    previousFilter: "primary_location.source.host_organization:https://openalex.org/P4310311721,type:article",
  },
  {
    key: "openalex_oxford_books",
    name: "Oxford Scholarship Online (OpenAlex Open Metadata)",
    region: "global",
    officialPortalUrl: "https://academic.oup.com",
    field: "primary_location.source.host_organization",
    authority: "https://openalex.org/P4310311648",
    types: ["book","book-chapter"],
    doiPrefix: "10.1093/acprof:oso/",
    previousFilter: "primary_location.source.host_organization:https://openalex.org/P4310311648,type:book|book-chapter",
  },
  {
    key: "openalex_springer_link",
    name: "SpringerLink (OpenAlex Open Metadata)",
    region: "global",
    officialPortalUrl: "https://link.springer.com",
    field: "primary_location.source.id",
    authority: "https://openalex.org/S66163274",
    previousFilter: "primary_location.source.host_organization:https://openalex.org/P4310319965",
  },
  {
    key: "openalex_wiley_online",
    name: "Wiley Online Library (OpenAlex Open Metadata)",
    region: "global",
    officialPortalUrl: "https://onlinelibrary.wiley.com",
    field: "primary_location.source.id",
    authority: "https://openalex.org/S165492527",
    previousFilter: "primary_location.source.host_organization:https://openalex.org/P4310320595",
  },
  {
    key: "openalex_taylor_francis_journals",
    name: "Taylor & Francis Online Journals (OpenAlex Open Metadata)",
    region: "global",
    officialPortalUrl: "https://www.tandfonline.com",
    field: "primary_location.source.id",
    authority: "https://openalex.org/S32191110",
    types: ["article"],
    previousFilter: "primary_location.source.host_organization:https://openalex.org/P4310320547,type:article",
  },
  {
    key: "openalex_taylor_francis_books",
    name: "Taylor & Francis eBooks (OpenAlex Open Metadata)",
    region: "global",
    officialPortalUrl: "https://www.taylorfrancis.com/",
    field: "primary_location.source.id",
    authority: "https://openalex.org/S4306463973",
    types: ["book","book-chapter"],
    previousFilter: "primary_location.source.host_organization:https://openalex.org/P4310320547,type:book|book-chapter",
  },
  {
    key: "openalex_brill_books",
    name: "Brill Academic Publications (OpenAlex Open Metadata)",
    region: "global",
    officialPortalUrl: "https://brill.com/browse?level=parent",
    field: "primary_location.source.host_organization",
    authority: "https://openalex.org/P4310320561",
    types: ["book","book-chapter"],
    previousFilter: "primary_location.source.host_organization:https://openalex.org/P4310320561",
  },
  {
    key: "openalex_oecd_ilibrary",
    name: "OECD iLibrary (OpenAlex Open Metadata)",
    region: "global",
    officialPortalUrl: "https://www.oecd.org/en/publications.html",
    field: "primary_location.source.host_organization",
    authority: "https://openalex.org/P4310320232",
    doiPrefix: "10.1787/",
    previousFilter: "primary_location.source.host_organization:https://openalex.org/P4310320232",
  },
  {
    key: "openalex_ssrn_papers",
    name: "SSRN Electronic Journal (OpenAlex Open Metadata)",
    region: "global",
    officialPortalUrl: "https://www.ssrn.com",
    field: "primary_location.source.id",
    authority: "https://openalex.org/S4210172589",
  },
  {
    key: "openalex_airiti_library",
    name: "Airiti Library (OpenAlex Open Metadata Subset)",
    region: "chinese",
    officialPortalUrl: "https://www.airitilibrary.com",
    field: "primary_location.source.id",
    authority: "https://openalex.org/S4210223473",
    previousFilter: "primary_location.source.host_organization:https://openalex.org/P4366111406",
  },
  {
    key: "openalex_science_press",
    name: "Science Press Publications (OpenAlex)",
    region: "chinese",
    officialPortalUrl: "https://www.sciencep.com",
    field: "primary_location.source.host_organization",
    authority: "https://openalex.org/P4310319982",
    previousLabel: "Science Press / ScienceReading (OpenAlex Open Metadata Subset)",
  },
  {
    key: "openalex_ssap_xianxiao",
    name: "Social Sciences Academic Press Publications (OpenAlex)",
    region: "chinese",
    officialPortalUrl: "https://www.ssap.com.cn",
    field: "primary_location.source.host_organization",
    authority: "https://openalex.org/P4404679127",
    previousLabel: "Social Sciences Academic Press / Xianxiao (OpenAlex Open Metadata Subset)",
  },
  {
    key: "openalex_ia_scholar",
    name: "Internet Archive Repository Locations (OpenAlex)",
    region: "global",
    officialPortalUrl: "https://archive.org",
    field: "locations.source.id",
    authority: "https://openalex.org/S4377196541",
    previousLabel: "Internet Archive Scholarly Repository (OpenAlex Open Metadata)",
  },
  {
    key: "openalex_highwire_press",
    name: "HighWire Press (OpenAlex Open Metadata Subset)",
    region: "global",
    officialPortalUrl: "https://www.highwirepress.com",
    field: "locations.source.id",
    authority: "https://openalex.org/S4406923041",
    previousFilter: "primary_location.source.host_organization:https://openalex.org/P4310315957",
  },
];

export const OPENALEX_VENUES: readonly OpenAlexVenueSpec[] = definitions.map(spec => ({
  ...spec,
  nativeName: openAlexVenueDescriptions[spec.key]![0],
  filter: [
    `${spec.field}:${spec.authority}`,
    ...(spec.types ? ["type:" + spec.types.join("|")] : []),
    ...(spec.journal ? ["primary_location.source.type:journal"] : []),
    ...(spec.doiPrefix ? ["doi_starts_with:" + spec.doiPrefix] : []),
  ].join(","),
}));

function invalid(): never {
  throw new ResearchSourceRequestError("invalid_response");
}

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function verifyScope(spec: OpenAlexVenueSpec, work: Record<string, unknown>, primarySource: Record<string, unknown> | null, doi: string | null) {
  if (spec.types && !spec.types.some(type => type === work.type)) invalid();
  if (spec.doiPrefix && !doi?.startsWith(spec.doiPrefix)) invalid();
  if (spec.journal && primarySource?.type !== "journal") invalid();
  if (spec.field === "locations.source.id") {
    if (!Array.isArray(work.locations) || !work.locations.some(location => object(object(location)?.source)?.id === spec.authority)) invalid();
  } else if (primarySource?.[spec.field === "primary_location.source.id" ? "id" : "host_organization"] !== spec.authority) {
    invalid();
  }
}

function cleanText(value: unknown, max = 1000): string | null {
  if (typeof value !== "string") return null;
  const s = value.replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu, " ").trim().normalize("NFC");
  return s ? s.slice(0, max).trimEnd() : null;
}

function decodeAbstractIndex(index: unknown, maxChars = 1000): string | null {
  if (typeof index !== "object" || index === null || Array.isArray(index)) return null;
  const slots: Array<{ pos: number; word: string }> = [];
  for (const [word, positions] of Object.entries(index as Record<string, unknown>)) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) {
      if (typeof pos === "number" && Number.isSafeInteger(pos) && pos >= 0 && pos < 50_000) {
        slots.push({ pos, word });
        if (slots.length >= 2000) break;
      }
    }
    if (slots.length >= 2000) break;
  }
  if (!slots.length) return null;
  slots.sort((a, b) => a.pos - b.pos);
  const text = slots.map((s) => s.word).join(" ").replace(/\s+/gu, " ").trim().normalize("NFC");
  return text ? text.slice(0, maxChars).trimEnd() : null;
}

export function buildOpenAlexVenuePath(spec: Pick<OpenAlexVenueSpec, "filter">, query: string, limit: number): string {
  const trimmed = query.normalize("NFC").trim();
  if (!trimmed || trimmed.length > 300 || /[\u0000-\u001f\u007f-\u009f]/u.test(trimmed)) invalid();
  const perPage = Math.max(1, Math.min(MAX_VENUE_ROWS, Math.trunc(limit)));
  const params = new URLSearchParams({
    filter: spec.filter,
    search: trimmed,
    "per-page": String(perPage),
    select: "id,doi,display_name,publication_year,authorships,type,primary_location,locations,open_access,abstract_inverted_index,cited_by_count",
  });
  return `/works?${params.toString()}`;
}

export function parseOpenAlexVenueWorks(payload: unknown, spec: OpenAlexVenueSpec, sourceAccountId: string): { records: SourceRecord[]; total: number } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) invalid();
  const root = payload as Record<string, unknown>;
  const meta = root.meta && typeof root.meta === "object" && !Array.isArray(root.meta) ? (root.meta as Record<string, unknown>) : null;
  const results = root.results;
  if (!meta || !Array.isArray(results) || typeof meta.count !== "number" || !Number.isSafeInteger(meta.count) || meta.count < results.length) {
    invalid();
  }
  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  for (const raw of results) {
    const item = object(raw);
    if (!item || typeof item.id !== "string" || !/^https:\/\/openalex\.org\/W[1-9]\d{0,16}$/u.test(item.id)) invalid();
    const nativeId = item.id;
    const title = cleanText(item.display_name, 1000);

    const authorships = Array.isArray(item.authorships) ? item.authorships : [];
    const creators: string[] = [];
    for (const auth of authorships.slice(0, 50)) {
      const name = cleanText((auth as { author?: { display_name?: unknown } })?.author?.display_name, 200);
      if (name && !creators.includes(name)) creators.push(name);
    }

    const year = typeof item.publication_year === "number" && Number.isSafeInteger(item.publication_year)
      ? String(item.publication_year)
      : null;

    const rawDoi = cleanText(item.doi, 256);
    const candidate = rawDoi?.replace(/^(?:https?:\/\/doi\.org\/|doi:\s*)/iu, "").toLowerCase();
    const doi = candidate && /^10\.\d{4,9}\/[^\s<>]+$/u.test(candidate) ? candidate : null;

    const primaryLoc = object(item.primary_location);
    const primarySource = object(primaryLoc?.source);
    verifyScope(spec, item, primarySource, doi);
    if (!title || seen.has(nativeId)) continue;
    seen.add(nativeId);
    const container = cleanText(primarySource?.display_name, 400);
    const url = doi ? "https://doi.org/" + doi : nativeId;
    const oaObj = object(item.open_access);
    // The works endpoint supplies an inverted index. A repository OA flag alone
    // does not establish reuse rights in the primary published abstract.
    const licence = cleanText(primaryLoc?.license, 80);
    const licensedAbstract = primaryLoc?.version === "publishedVersion" && (licence === "cc0" || licence === "cc-by");
    const snippet = licensedAbstract ? decodeAbstractIndex(item.abstract_inverted_index) : null;
    const viewing = [`OpenAlex metadata · ${spec.nativeName}`, `Matched ${spec.field} · ${spec.authority}`];
    if (typeof item.cited_by_count === "number" && Number.isSafeInteger(item.cited_by_count)) {
      viewing.push(`Cited by · ${item.cited_by_count}`);
    }
    if (oaObj?.is_oa === true) viewing.push(`OpenAlex reports an open location (${cleanText(oaObj.oa_status, 40) ?? "open"}). Document access has not been checked.`);

    records.push({
      sourceAccountId,
      nativeId,
      title,
      creators,
      date: year,
      container,
      doi,
      url,
      snippet,
      ...(snippet ? { excerptKind: "abstract" as const } : {}),
      originalConditions: {
        viewing,
        rights: ["OpenAlex bibliographic metadata (CC0). Check the publisher or repository for document access.",
          ...(snippet ? [`Abstract from the primary published version · ${licence}`] : [])],
      },
    });
  }
  return { records, total: meta.count };
}

const venueCapabilities: DatabaseCapabilityMatrix = {
  bibliographicSearch: "supported",
  abstractRetrieval: "partial",
  fulltextSearch: "unsupported",
  fulltextRead: "unsupported",
  originalAccess: "partial",
  pageLocator: "unsupported",
  citationVerification: "supported",
};

export const openAlexVenueEntries: readonly GlobalDatabaseCatalogEntry[] = OPENALEX_VENUES.map((spec) => ({
  key: spec.key,
  name: spec.name,
  nativeName: spec.nativeName,
  region: spec.region,
  domain: openAlexVenueCoverage(spec.key)![1],
  provenanceTier: "academic_database",
  authModel: "free",
  authGuidance: "Public OpenAlex metadata. An institutional subscription or an OA flag does not grant this connector document access.",
  wireFormat: "json",
  defaultFederated: false,
  officialPortalUrl: spec.officialPortalUrl,
  capabilities: venueCapabilities,
  manifest: validateSourceManifest({
    version: 1,
    label: spec.name.slice(0, 80),
    baseUrl: OPENALEX_ORIGIN,
    search: {
      method: "GET",
      path: "/works",
      params: { filter: spec.filter, search: "{query}", "per-page": "{pageSize}" },
      pageSize: 10,
      pagination: { kind: "none" },
      maxPages: 1,
      auth: { kind: "none" },
    },
    results: { items: "/results", total: "/meta/count", fields: { id: "/id", title: "/display_name" } },
    licence: { fulltext: "link", aiProcessing: "allowed", cache: "none" },
  }),
}));

export const openAlexVenueFindingLists = new Map(
  OPENALEX_VENUES.map((spec) => [
    spec.key,
    {
      namespace: `openalex-venue:${spec.key}`,
      useStandardDedup: true as const,
      transport: () => ({ baseUrl: OPENALEX_ORIGIN, responseFormat: "json" as const }),
      path: (query: string) => buildOpenAlexVenuePath(spec, query, 10),
      search: (body: Buffer, _query: string, limit: number, account: string) => {
        const parsed = parseOpenAlexVenueWorks(parseSourceJson(body), spec, account);
        return { records: parsed.records.slice(0, limit), total: parsed.total };
      },
    },
  ]),
);

export function isOpenAlexVenueRequest(scope: Omit<SourceRequestScope, "deadlineAt">): boolean {
  if (scope.origin !== OPENALEX_ORIGIN || scope.baseUrl !== OPENALEX_ORIGIN || scope.authHeader !== null) return false;
  if (!scope.path.startsWith("/works?")) return false;
  const filter = new URLSearchParams(scope.path.slice("/works?".length)).get("filter");
  return filter !== null && OPENALEX_VENUES.some((v) => v.filter === filter);
}
