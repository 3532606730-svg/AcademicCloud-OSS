import { toyoKanseki } from "./toyo-kanseki.js";
import { XMLParser } from "fast-xml-parser";
import { arxivArticleId } from "./arxiv-identifier.js";
import { normalizedIsbn } from "../bibliography/bibliography.js";
import { validateSourceManifest, type SourceManifestV1, type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";
import { ctextManifest } from "./ctext.js";
import { berkeleyEntries } from "./berkeley.js";
import { jacarCatalog } from "./jacar-catalog.js";
import { isDiscoveryKey } from "../directory/discovery-archive-links.js";
import { hansardEntry,hansardRecords } from "./hansard.js";
import { discoveryEntries,discoveryRecords } from "./discovery-archives.js";
import { bnfPelliot } from "./bnf-pelliot.js";
import { tohoBooks } from "./kyoto-toho.js";
import { frusEntry } from "./frus.js";
import { contentdmEntries } from "./contentdm.js";
import { dilaEntry } from "./dila-authorities.js";
import { naojEntry } from "./naoj-rare-books.js";
import { emuseumEntry } from "./emuseum.js";
import { keioEntry } from "./keio-classics.js";
import { bavariaEntry } from "./bavarian-east-asia.js";
import { columbiaLinglong,heidelbergWomag } from "./womens-periodicals.js";
import { juyanEntry } from "./juyan-slips.js";
import { macauEntries } from "./macau-digital.js";
import { cuhkEntries } from "./cuhk-finding-aids.js";
import { hkulEntries } from "./hkul.js";
import { berlinSinica } from "./berlin-sinica.js";
import { nclRubbings } from "./ncl-rubbings.js";
import { imperialClassics } from "./imperial-classics.js";
import { taipeiPalace } from "./taipei-palace.js";
import { northChinaRailway } from "./north-china-railway.js";
import { ecpoPeriodicals } from "./heidelberg-ecpo.js";
import { japanSearchEntries } from "./japan-search.js";
import { bodleianChinese } from "./bodleian-chinese.js";
import { princetonBooks } from "./princeton-chinese-books.js";
import { harvardCatalogEntries } from "./harvard-yenching.js";
import { oaiPmhCatalogEntries } from "./oai-pmh.js";
import { sruCatalogEntries } from "./sru-catalog.js";
import { openAlexVenueEntries } from "./openalex-venues.js";
import { crossrefVenueEntries } from "./crossref-journals.js";
import { openScholarlyCatalogEntries } from "./open-scholarly-apis.js";
import { INSTITUTIONAL_DATABASE_CATALOG_ENTRIES } from "./templates.js";
import crossrefWorks from "./templates/crossref-works.json" with { type: "json" };
import openalexWorks from "./templates/openalex-works.json" with { type: "json" };
import europePmc from "./templates/europe-pmc-open-access.json" with { type: "json" };
import locIiif from "./templates/loc-iiif-archives.json" with { type: "json" };

export type CapabilityLevel = "supported" | "partial" | "auth_required" | "unsupported";
export type DatabaseRegion = "global" | "chinese" | "classical_chinese" | "public_web";
export type ProvenanceTier = "academic_database" | "personal_corpus" | "public_web" | "model_knowledge";
export type ReadingDepth = "bibliographic_metadata" | "abstract" | "snippet" | "fulltext" | "iiif_manifest" | "webpage_text";

export interface DatabaseCapabilityMatrix {
  readonly bibliographicSearch: CapabilityLevel;
  readonly abstractRetrieval: CapabilityLevel;
  readonly fulltextSearch: CapabilityLevel;
  readonly fulltextRead: CapabilityLevel;
  readonly originalAccess: CapabilityLevel;
  readonly pageLocator: CapabilityLevel;
  readonly citationVerification: CapabilityLevel;
}

export interface GlobalDatabaseCatalogEntry {
  readonly key: string;
  readonly name: string;
  readonly nativeName: string;
  readonly region: DatabaseRegion;
  readonly domain: string;
  readonly provenanceTier: "academic_database" | "public_web";
  readonly authModel: "free" | "optional_key" | "institutional_or_key";
  readonly authGuidance: string;
  readonly wireFormat: "json" | "feed_xml" | "webpage_html" | "local_snapshot";
  readonly usesGenericJsonMapping?: true;
  readonly defaultFederated: boolean;
  readonly cjkPriority?: boolean;
  readonly officialPortalUrl: string;
  readonly capabilities: DatabaseCapabilityMatrix;
  readonly manifest: SourceManifestV1;
}

const m = (raw: SourceManifestV1): SourceManifestV1 => validateSourceManifest(raw);
const cap = (
  bibliographicSearch: CapabilityLevel,
  abstractRetrieval: CapabilityLevel,
  fulltextSearch: CapabilityLevel,
  fulltextRead: CapabilityLevel,
  originalAccess: CapabilityLevel,
  pageLocator: CapabilityLevel,
  citationVerification: CapabilityLevel,
): DatabaseCapabilityMatrix => ({
  bibliographicSearch, abstractRetrieval, fulltextSearch, fulltextRead, originalAccess, pageLocator, citationVerification,
});

function ndlSruManifest(label: string) {
  return m({
      version: 1, label, baseUrl: "https://ndlsearch.ndl.go.jp",
      search: { method: "GET", path: "/api/sru", params: { operation: "searchRetrieve", version: "1.2",
        query: "{query}", recordSchema: "dcndl", recordPacking: "xml", maximumRecords: "{pageSize}" },
        pageSize: 8, pagination: { kind: "none" }, maxPages: 1, auth: { kind: "none" } },
      results: { items: "/searchRetrieveResponse/records/record", total: "/searchRetrieveResponse/numberOfRecords",
        fields: { id: "/recordData/rdf:RDF/dcndl:BibAdminResource/@_rdf:about", title: "/recordData/rdf:RDF/dcndl:BibResource/dcterms:title" } },
      licence: { fulltext: "link", aiProcessing: "allowed", cache: "none" },
  });
}

export const GLOBAL_ACADEMIC_DATABASE_CATALOG: readonly GlobalDatabaseCatalogEntry[] = Object.freeze([
  toyoKanseki,
  ...berkeleyEntries,
  jacarCatalog,
  ...hkulEntries,
  frusEntry,...contentdmEntries,
  emuseumEntry,dilaEntry,naojEntry,keioEntry,bavariaEntry,columbiaLinglong,heidelbergWomag,juyanEntry,
  ...macauEntries,
  ...cuhkEntries,
  hansardEntry,
  ...discoveryEntries,
  bnfPelliot, tohoBooks,
  berlinSinica,
  nclRubbings,
  imperialClassics,
  taipeiPalace,
  northChinaRailway,
  ecpoPeriodicals,
  ...japanSearchEntries,
  bodleianChinese,
  princetonBooks,
  ...harvardCatalogEntries,
  ...oaiPmhCatalogEntries,
  ...sruCatalogEntries,
  ...openAlexVenueEntries,
  ...crossrefVenueEntries,
  ...openScholarlyCatalogEntries,
  {
    key: "ctext_catalog", name: "Chinese Text Project", nativeName: "中国哲学书电子化计划（CTP）",
    region: "classical_chinese", domain: "Chinese historical texts and editions. Search titles, then use a returned CTP URN to retrieve an individual edition record.",
    provenanceTier: "academic_database", authModel: "free", defaultFederated: false, wireFormat: "json",
    officialPortalUrl: "https://ctext.org/zhs", manifest: ctextManifest,
    authGuidance: "Limited anonymous metadata requests. Use the getlink URL for human reading under CTP's terms. Automatic fetching of reader pages is prohibited.",
    capabilities: cap("supported", "unsupported", "unsupported", "unsupported", "partial", "unsupported", "partial"),
  },
  {
    key: "kyoto_chinese_rare_books", name: "Kyoto University Rare Materials Digital Archive — Chinese books",
    nativeName: "京都大学贵重资料数字档案馆 · 汉籍", region: "classical_chinese",
    domain: "Chinese rare books with a verified Kyoto archive record, identified by a four-part catalogue class or a pre-1912 dated Chinese-language edition. Checks the first eight NDL title candidates.",
    provenanceTier: "academic_database", authModel: "free",
    authGuidance: "Catalogue metadata: Kyoto University Library Network KULINE Rare Materials via NDL Search API (CC BY 4.0, https://creativecommons.org/licenses/by/4.0/). Image conditions and credit are specific to the holding library and edition.",
    wireFormat: "feed_xml", defaultFederated: false, officialPortalUrl: "https://rmda.kulib.kyoto-u.ac.jp/",
    capabilities: cap("supported", "unsupported", "unsupported", "unsupported", "partial", "unsupported", "partial"),
    manifest: ndlSruManifest("Kyoto University KULINE Rare Materials Chinese books"),
  },
  {
    key: "ndl_digital_open", name: "NDL Search API — Digital Collections open bibliographic metadata",
    nativeName: "NDL Search API · 日本国立国会图书馆数字馆开放书目", region: "global",
    domain: "Japanese and Chinese books, rare editions and other digitized holdings; title search",
    provenanceTier: "academic_database", authModel: "free",
    authGuidance: "Metadata from National Diet Library Digital Collections (ndl-dl-open), via NDL Search API, under CC BY 4.0-compatible terms (https://ndlsearch.ndl.go.jp/help/api/provider). Consult each item's rights and viewing conditions at the library.",
    wireFormat: "feed_xml", defaultFederated: false, officialPortalUrl: "https://ndlsearch.ndl.go.jp/help/api/provider",
    capabilities: cap("supported", "unsupported", "unsupported", "unsupported", "partial", "unsupported", "partial"),
    manifest: ndlSruManifest("NDL Digital Collections open bibliographic metadata"),
  },
  {
    key: "internet_archive_items", name: "Internet Archive", nativeName: "Internet Archive（互联网档案馆）", region: "global",
    usesGenericJsonMapping: true,
    domain: "Historical books, periodicals and digitized archival collections", provenanceTier: "academic_database", authModel: "free",
    authGuidance: "Public item metadata. Use the item page to check the edition, available formats and access conditions.",
    wireFormat: "json", defaultFederated: false, officialPortalUrl: "https://archive.org/advancedsearch.php",
    capabilities: cap("supported", "unsupported", "unsupported", "unsupported", "partial", "unsupported", "partial"),
    manifest: m({
      version: 1, label: "Internet Archive item metadata", baseUrl: "https://archive.org",
      search: { method: "GET", path: "/advancedsearch.php",
        params: { q: "{query}", fl: "identifier,title,creator,year,publisher", rows: "{pageSize}", output: "json" },
        pageSize: 8, pagination: { kind: "none" }, maxPages: 1, auth: { kind: "none" } },
      results: { items: "/response/docs", total: "/response/numFound",
        fields: { id: "/identifier", title: "/title", date: "/year", container: "/publisher" } },
      licence: { fulltext: "link", aiProcessing: "allowed", cache: "none" },
    }),
  },
  {
    key: "openalex_works", name: "OpenAlex", nativeName: "OpenAlex", region: "global", domain: "Multidisciplinary Scholarship",
    usesGenericJsonMapping: true,
    provenanceTier: "academic_database", authModel: "free", authGuidance: "Free open API (no key required).",
    wireFormat: "json", defaultFederated: true, officialPortalUrl: "https://openalex.org",
    capabilities: cap("supported", "supported", "partial", "partial", "partial", "partial", "supported"),
    manifest: m(openalexWorks as SourceManifestV1),
  },
  {
    key: "crossref_works", name: "Crossref", nativeName: "Crossref", region: "global", domain: "DOI & Journal Metadata",
    usesGenericJsonMapping: true,
    provenanceTier: "academic_database", authModel: "free", authGuidance: "Free open DOI metadata API.",
    wireFormat: "json", defaultFederated: true, officialPortalUrl: "https://www.crossref.org",
    capabilities: cap("supported", "partial", "unsupported", "unsupported", "partial", "partial", "supported"),
    manifest: m(crossrefWorks as SourceManifestV1),
  },
  {
    key: "semantic_scholar_papers", name: "Semantic Scholar", nativeName: "Semantic Scholar", region: "global", domain: "CS, Science & Humanities",
    usesGenericJsonMapping: true,
    provenanceTier: "academic_database", authModel: "optional_key", authGuidance: "Free public search; optional x-api-key raises rate limits.",
    wireFormat: "json", defaultFederated: true, officialPortalUrl: "https://www.semanticscholar.org",
    capabilities: cap("supported", "supported", "unsupported", "unsupported", "partial", "unsupported", "supported"),
    manifest: m({
      version: 1, label: "Semantic Scholar", baseUrl: "https://api.semanticscholar.org",
      search: {
        method: "GET", path: "/graph/v1/paper/search",
        params: { query: "{query}", limit: "{pageSize}", offset: "{offset}", fields: "paperId,title,authors,year,venue,externalIds,url,abstract" },
        pageSize: 15, pagination: { kind: "offset" }, maxPages: 1, auth: { kind: "none" },
      },
      results: {
        items: "/data", total: "/total",
        fields: { id: "/paperId", title: "/title", creators: { each: "/authors", join: ["/name"] }, date: "/year", container: "/venue", doi: "/externalIds/DOI", url: "/url", snippet: "/abstract" },
      },
      licence: { fulltext: "link", aiProcessing: "allowed", cache: "none" },
    }),
  },
  {
    key: "arxiv_preprints", name: "arXiv", nativeName: "arXiv", region: "global", domain: "Preprints & Research Papers",
    provenanceTier: "academic_database", authModel: "free", authGuidance: "Search the public arXiv catalogue or compare comma-separated arXiv IDs with their exact versions.",
    wireFormat: "feed_xml", defaultFederated: true, officialPortalUrl: "https://arxiv.org",
    capabilities: cap("supported", "supported", "unsupported", "partial", "supported", "unsupported", "supported"),
    manifest: m({
      version: 1, label: "arXiv", baseUrl: "https://export.arxiv.org",
      search: {
        method: "GET", path: "/api/query",
        params: { search_query: "{query}", start: "{offset}", max_results: "{pageSize}" },
        pageSize: 15, pagination: { kind: "offset" }, maxPages: 1, auth: { kind: "none" },
      },
      results: { items: "/feed/entry", fields: { id: "/id", title: "/title", snippet: "/summary", date: "/published", url: "/id" } },
      licence: { fulltext: "link", aiProcessing: "allowed", cache: "none" },
    }),
  },
  {
    key: "europe_pmc_open_access", name: "Europe PMC", nativeName: "Europe PMC Open Access", region: "global", domain: "Life Sciences & History of Medicine",
    usesGenericJsonMapping: true,
    provenanceTier: "academic_database", authModel: "free", authGuidance: "Free OA search + CC JATS XML fulltext.",
    wireFormat: "json", defaultFederated: true, officialPortalUrl: "https://europepmc.org",
    capabilities: cap("supported", "supported", "supported", "supported", "supported", "partial", "supported"),
    manifest: m(europePmc as SourceManifestV1),
  },
  {
    key: "google_books_volumes", name: "Google Books", nativeName: "Google Books", region: "global", domain: "Books & Monographs",
    usesGenericJsonMapping: true,
    provenanceTier: "academic_database", authModel: "optional_key", authGuidance: "Free public Volumes API; optional Google API key for higher quota.",
    wireFormat: "json", defaultFederated: true, officialPortalUrl: "https://books.google.com",
    capabilities: cap("supported", "supported", "supported", "unsupported", "partial", "partial", "supported"),
    manifest: m({
      version: 1, label: "Google Books", baseUrl: "https://www.googleapis.com",
      search: {
        method: "GET", path: "/books/v1/volumes",
        params: { q: "{query}", startIndex: "{offset}", maxResults: "{pageSize}" },
        pageSize: 15, pagination: { kind: "offset" }, maxPages: 1, auth: { kind: "none" },
      },
      results: {
        items: "/items", total: "/totalItems",
        fields: { id: "/id", title: "/volumeInfo/title", date: "/volumeInfo/publishedDate", container: "/volumeInfo/publisher", url: "/volumeInfo/infoLink", snippet: "/volumeInfo/description" },
      },
      licence: { fulltext: "link", aiProcessing: "allowed", cache: "none" },
    }),
  },
  {
    key: "loc_iiif_archives", name: "Library of Congress (IIIF 3.0)", nativeName: "Library of Congress", region: "global", domain: "Digitized Archives & Rare Books",
    usesGenericJsonMapping: true,
    provenanceTier: "academic_database", authModel: "free", authGuidance: "Free public JSON search + IIIF Presentation 3.0 manifests.",
    wireFormat: "json", defaultFederated: false, officialPortalUrl: "https://www.loc.gov",
    capabilities: cap("supported", "supported", "unsupported", "supported", "supported", "supported", "supported"),
    manifest: m(locIiif as SourceManifestV1),
  },
  {
    key: "zh_wikisource", name: "Chinese Wikisource", nativeName: "中文维基文库", region: "classical_chinese", domain: "Chinese historical texts and transcriptions",
    usesGenericJsonMapping: true,
    provenanceTier: "academic_database", authModel: "free", authGuidance: "Public text collection. Record links open community transcriptions; check the edition and revision before citing.",
    wireFormat: "json", defaultFederated: false, cjkPriority: true, officialPortalUrl: "https://zh.wikisource.org",
    capabilities: cap("supported", "unsupported", "partial", "unsupported", "partial", "unsupported", "unsupported"),
    manifest: m({
      version: 1, label: "中文维基文库", baseUrl: "https://zh.wikisource.org",
      search: { method: "GET", path: "/w/api.php", pageSize: 10, pagination: { kind: "none" }, maxPages: 1, auth: { kind: "none" },
        params: { action: "query", generator: "search", gsrsearch: "{query}", gsrnamespace: "0", gsrlimit: "{pageSize}",
          prop: "info", inprop: "url", format: "json", formatversion: "2" } },
      results: { items: "/query/pages", fields: { id: "/pageid", title: "/title", url: "/fullurl" } },
      licence: { fulltext: "link", aiProcessing: "allowed", cache: "none" },
    }),
  },
  {
    key: "cbeta_canon", name: "CBETA Online", nativeName: "CBETA 中華電子佛典", region: "classical_chinese", domain: "Buddhist & Medieval Chinese Texts",
    provenanceTier: "academic_database", authModel: "optional_key", authGuidance: "CBETA metadata and official reading links. Anonymous API access is transitional. If authorization is required, activate CBETA in Research Sources and store your own Bearer key there. Non-commercial use; conditions vary by collection (https://cbeta.org/copyright).",
    wireFormat: "json", defaultFederated: false, cjkPriority: true, officialPortalUrl: "https://cbetaonline.dila.edu.tw",
    capabilities: cap("supported", "unsupported", "supported", "unsupported", "partial", "unsupported", "partial"),
    manifest: m({
      version: 1, label: "CBETA Online", baseUrl: "https://cbdata.dila.edu.tw",
      search: {
        method: "GET", path: "/stable/search",
        params: { q: "{query}", start: "{offset}", rows: "{pageSize}" },
        pageSize: 15, pagination: { kind: "offset" }, maxPages: 1, auth: { kind: "none" },
      },
      results: {
        items: "/results", total: "/num_found",
        fields: { id: "/work", title: "/title", container: "/category" },
      },
      licence: { fulltext: "link", aiProcessing: "allowed", cache: "none" },
    }),
  },
  {
    key: "kanripo_classics", name: "Kanripo", nativeName: "漢籍リポジトリ (Kanripo)", region: "classical_chinese", domain: "Classical Chinese Digital Repository",
    provenanceTier: "academic_database", authModel: "free",
    authGuidance: "Requires a separate local index. Kanseki Repository · CC BY-SA 4.0. Search the project's 10,148 published catalogue entries offline. Catalogue witnesses and individually verified digital texts are distinguished.",
    wireFormat: "local_snapshot", defaultFederated: false, cjkPriority: true, officialPortalUrl: "https://www.kanripo.org",
    capabilities: cap("supported", "unsupported", "unsupported", "unsupported", "partial", "unsupported", "partial"),
    // Keep the original manifest identity so existing official saved connections can use the project catalogue.
    manifest: m({
      version: 1, label: "Kanripo", baseUrl: "https://api.github.com",
      search: {
        method: "GET", path: "/search/repositories",
        params: { q: "{query}", per_page: "{pageSize}", page: "{page}" },
        pageSize: 15, pagination: { kind: "page", first: 1 }, maxPages: 1, auth: { kind: "none" },
      },
      results: {
        items: "/items", total: "/total_count",
        fields: { id: "/full_name", title: "/name", url: "/html_url", snippet: "/description" },
      },
      licence: { fulltext: "link", aiProcessing: "allowed", cache: "none" },
    }),
  },
  {
    key: "doaj_articles", name: "DOAJ", nativeName: "Directory of Open Access Journals", region: "global", domain: "Open Access Journals",
    usesGenericJsonMapping: true,
    provenanceTier: "academic_database", authModel: "free", authGuidance: "Free public DOAJ API v4.",
    wireFormat: "json", defaultFederated: false, officialPortalUrl: "https://doaj.org",
    capabilities: cap("supported", "supported", "unsupported", "unsupported", "partial", "partial", "supported"),
    manifest: m({
      version: 1, label: "DOAJ", baseUrl: "https://doaj.org",
      search: {
        method: "GET", path: "/api/search/articles/{query}",
        params: { page: "{page}", pageSize: "{pageSize}" },
        pageSize: 15, pagination: { kind: "page", first: 1 }, maxPages: 1, auth: { kind: "none" },
      },
      results: {
        items: "/results", total: "/total",
        fields: { id: "/id", title: "/bibjson/title", creators: { each: "/bibjson/author", join: ["/name"] }, date: "/bibjson/year", container: "/bibjson/journal/title", url: "/bibjson/link/0/url", snippet: "/bibjson/abstract" },
      },
      licence: { fulltext: "link", aiProcessing: "allowed", cache: "none" },
    }),
  },
  {
    key: "wikidata_entities", name: "Wikidata", nativeName: "Wikidata Authorities", region: "global", domain: "Historical Persons, Places & Authorities",
    usesGenericJsonMapping: true,
    provenanceTier: "academic_database", authModel: "free", authGuidance: "Free public Wikibase search API.",
    wireFormat: "json", defaultFederated: false, officialPortalUrl: "https://www.wikidata.org",
    capabilities: cap("supported", "supported", "unsupported", "unsupported", "supported", "unsupported", "supported"),
    manifest: m({
      version: 1, label: "Wikidata", baseUrl: "https://www.wikidata.org",
      search: {
        method: "GET", path: "/w/api.php",
        params: { action: "wbsearchentities", search: "{query}", language: "zh", format: "json", limit: "{pageSize}" },
        pageSize: 10, pagination: { kind: "none" }, maxPages: 1, auth: { kind: "none" },
      },
      results: { items: "/search", fields: { id: "/id", title: "/label", url: "/concepturi", snippet: "/description" } },
      licence: { fulltext: "link", aiProcessing: "allowed", cache: "none" },
    }),
  },
  ...INSTITUTIONAL_DATABASE_CATALOG_ENTRIES,
]);

export function findGlobalAcademicDatabase(key: string): GlobalDatabaseCatalogEntry | null {
  return GLOBAL_ACADEMIC_DATABASE_CATALOG.find((entry) => entry.key === key) ?? null;
}

/** Entries that contain every word of the query, otherwise those that contain some of them, best match first. */
export function matchingWords<T>(entries: readonly T[], query: string | undefined, text: (entry: T) => string): T[] {
  const words = [...new Set((query ?? "").toLowerCase().split(/[\s,;、，；]+/u).filter(Boolean))];
  if (!words.length) return [...entries];
  const texts = entries.map(entry => ({ entry, text: text(entry).toLowerCase() }));
  const complete = texts.filter(row => words.every(word => row.text.includes(word)));
  if (complete.length) return complete.map(row => row.entry);
  // Words like "of" occur everywhere and say nothing about the subject.
  const telling = words.filter(word => word.length > 2 || /[^\x00-\x7f]/u.test(word));
  return texts.map(row => ({ ...row, found: telling.filter(word => row.text.includes(word)).length }))
    .filter(row => row.found > 0).sort((a, b) => b.found - a.found).map(row => row.entry);
}

export interface CatalogFilter { region?: DatabaseRegion; authModel?: string; query?: string }
export function filterCatalog(entries: readonly GlobalDatabaseCatalogEntry[], filter: CatalogFilter = {}): GlobalDatabaseCatalogEntry[] {
  return matchingWords(entries.filter(entry => (!filter.region || entry.region === filter.region) && (!filter.authModel || entry.authModel === filter.authModel)),
    filter.query, entry => `${entry.key} ${entry.name} ${entry.nativeName} ${entry.domain}`);
}
export function listGlobalAcademicDatabaseCatalog(filter: CatalogFilter = {}): GlobalDatabaseCatalogEntry[] {
  return filterCatalog(GLOBAL_ACADEMIC_DATABASE_CATALOG, filter);
}

/** Decodes OpenAlex's `abstract_inverted_index` object (`{ word: [pos...] }`) into bounded plain text. */
export function decodeOpenAlexAbstractInvertedIndex(index: unknown, maxChars = 1000): string | null {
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

export function enrichOpenAlexRecords(json: unknown, records: SourceRecord[]): SourceRecord[] {
  if (typeof json !== "object" || json === null || !Array.isArray((json as Record<string, unknown>).results)) return records;
  const byId = new Map<string, unknown>();
  for (const item of (json as { results: unknown[] }).results) {
    if (typeof item === "object" && item !== null && typeof (item as Record<string, unknown>).id === "string") {
      byId.set((item as { id: string }).id.trim(), (item as Record<string, unknown>).abstract_inverted_index);
    }
  }
  return records.map((record) => {
    if (record.snippet) return record;
    const decoded = decodeOpenAlexAbstractInvertedIndex(byId.get(record.nativeId));
    return decoded ? { ...record, snippet: decoded, excerptKind: "abstract" } : record;
  });
}

export function enrichInternetArchiveRecords(json: unknown, records: SourceRecord[]): SourceRecord[] {
  if (!json || typeof json !== "object" || !("response" in json) || !json.response || typeof json.response !== "object"
    || !("docs" in json.response) || !Array.isArray(json.response.docs)) throw new ResearchSourceRequestError("invalid_response");
  const authors = new Map<string, string[]>();
  for (const doc of json.response.docs) {
    if (typeof doc?.identifier !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/u.test(doc.identifier)
      || authors.has(doc.identifier)) continue;
    const values: unknown[] = Array.isArray(doc.creator) ? doc.creator : [doc.creator];
    const names = values.slice(0, 50).map(value => cleanText(value, 200)).filter(value => value !== null);
    authors.set(doc.identifier, names);
  }
  const usable = records.filter(record => authors.has(record.nativeId));
  if (!usable.length && json.response.docs.length) throw new ResearchSourceRequestError("invalid_response");
  return usable.map(record => ({
    ...record, creators: authors.get(record.nativeId)!, url: "https://archive.org/details/" + record.nativeId,
  }));
}

export function enrichGoogleBooksRecords(json: unknown, records: SourceRecord[]): SourceRecord[] {
  if (!json || typeof json !== "object" || !("items" in json) || !Array.isArray(json.items)) return records;
  const volumes = new Map<string, { isbns: string[]; authors: string[] }>();
  for (const item of json.items) {
    if (typeof item?.id !== "string" || !item.volumeInfo) continue;
    const info = item.volumeInfo;
    const isbns = new Set<string>();
    if (Array.isArray(info.industryIdentifiers)) {
      for (const identifier of info.industryIdentifiers.slice(0, 16)) {
        if (identifier?.type !== "ISBN_10" && identifier?.type !== "ISBN_13") continue;
        const isbn = normalizedIsbn(identifier.identifier);
        if (isbn && isbn.length === (identifier.type === "ISBN_13" ? 13 : 10)) isbns.add(isbn);
      }
    }
    const authors: string[] = [];
    if (Array.isArray(info.authors)) {
      for (const name of info.authors.slice(0, 50)) {
        const author = cleanText(name, 200);
        if (author) authors.push(author);
      }
    }
    if (!volumes.has(item.id)) volumes.set(item.id, { isbns: [...isbns], authors });
  }
  return records.map(record => {
    const volume = volumes.get(record.nativeId);
    return volume ? { ...record, isbns: volume.isbns, creators: volume.authors } : record;
  });
}

export function enrichCatalogRecords(key: string | undefined, json: unknown, records: SourceRecord[]): SourceRecord[] {
  if(key===hansardEntry.key) return hansardRecords(json,records);
  if(isDiscoveryKey(key)) return discoveryRecords(key,json,records);
  switch (key) {
    case "openalex_works": return enrichOpenAlexRecords(json, records);
    case "google_books_volumes": return enrichGoogleBooksRecords(json, records);
    case "internet_archive_items": return enrichInternetArchiveRecords(json, records);
    default: return records;
  }
}

const ARXIV_XML_PARSER = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  processEntities: false,
  allowBooleanAttributes: true,
  trimValues: true,
});

function cleanText(value: unknown, max = 1000): string | null {
  if (typeof value !== "string") return null;
  const s = value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").replace(/\s+/gu, " ").trim().normalize("NFC");
  return s ? s.slice(0, max).trimEnd() : null;
}

/** Parses arXiv Atom XML feeds safely (XXE/entity expansion disabled) into normalized SourceRecords. */
export function parseArxivAtomFeed(xmlBody: Buffer, sourceAccountId: string, requestedIds: readonly string[] | null = null): { records: SourceRecord[]; total: number | null } {
  const xml = new TextDecoder("utf-8", { fatal: true }).decode(xmlBody);
  const parsed = ARXIV_XML_PARSER.parse(xml) as { feed?: Record<string, unknown> };
  const feed = parsed?.feed;
  if (!feed || typeof feed !== "object" || feed["@_xmlns"] !== "http://www.w3.org/2005/Atom") {
    throw new ResearchSourceRequestError("invalid_response");
  }
  const rawTotal = feed["opensearch:totalResults"];
  const totalNum = typeof rawTotal === "number" ? rawTotal : typeof rawTotal === "object" && rawTotal !== null && "#text" in rawTotal ? Number((rawTotal as Record<string, unknown>)["#text"]) : Number(rawTotal);
  const total = Number.isSafeInteger(totalNum) && totalNum >= 0 ? totalNum : null;
  const rawEntries = feed.entry;
  const entries = Array.isArray(rawEntries) ? rawEntries : rawEntries ? [rawEntries] : [];
  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const nativeId = cleanText(e.id, 512);
    const title = cleanText(e.title, 1000);
    // arXiv also wraps provider errors in a single Atom entry. Only article locators are evidence.
    if (!nativeId || !/^https?:\/\/arxiv\.org\/abs\//iu.test(nativeId)) throw new ResearchSourceRequestError("invalid_response");
    const id = arxivArticleId(nativeId);
    if (!id || !title) throw new ResearchSourceRequestError("invalid_response");
    if (requestedIds && !requestedIds.includes(id) && !requestedIds.includes(id.replace(/v[1-9]\d*$/u, ""))) {
      throw new ResearchSourceRequestError("invalid_response");
    }
    if (seen.has(id)) continue;
    seen.add(id);
    const rawAuthors = Array.isArray(e.author) ? e.author : e.author ? [e.author] : [];
    const creators = rawAuthors
      .map((a) => cleanText(typeof a === "object" && a !== null ? (a as Record<string, unknown>).name : a, 200))
      .filter((name): name is string => name !== null)
      .slice(0, 50);
    const published = cleanText(e.published, 32);
    const dateMatch = published?.match(/^(\d{4}-\d{2}-\d{2})/u);
    const revisionDate = cleanText(e.updated, 32)?.match(/^(\d{4}-\d{2}-\d{2})T/u)?.[1];
    const doiRaw = cleanText(e["arxiv:doi"], 256);
    const doi = doiRaw ? doiRaw.replace(/^(?:https:\/\/doi\.org\/|doi:\s*)/iu, "").toLowerCase() : null;
    const snippet = cleanText(e.summary, 1000);
    const url = "https://arxiv.org/abs/" + id;
    records.push({ sourceAccountId, nativeId, title, creators, date: dateMatch ? dateMatch[1]! : null, container: "arXiv", doi, url, snippet,
      ...(revisionDate ? { revisionDate } : {}),
      ...(snippet ? { excerptKind: "abstract" as const } : {}) });
  }
  if (!records.length && total !== 0) throw new ResearchSourceRequestError("invalid_response");
  return { records, total };
}
