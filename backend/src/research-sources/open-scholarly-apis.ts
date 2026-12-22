import { dataverseCollections, dataverseCoverage, dataverseSearchParams, type DataverseKey } from "../directory/dataverse-collections.js";
import type { DatabaseCapabilityMatrix, DatabaseRegion, GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceManifestV1, type SourceRecord } from "./manifest.js";
import {
  extractFirstHanChar,
  parseCiniiResponse,
  parseDataCiteResponse,
  parseDataverseSearch,
  parseDblpResponse,
  parseEastViewVeridianHtml,
  parseGutendexResponse,
  parseHalResponse,
  parseHathiTrustBib,
  parseHathiTrustIdentifier,
  parseHkpolyuBlacklight,
  parseInternetArchiveScoped,
  parseItkcXml,
  parseJichengTcmHtml,
  parseJstageAtomXml,
  parseMediaWikiSearch,
  parseOpenLibraryResponse,
  parsePubMedEsearchIds,
  parsePubMedEsummary,
  parseShugeWordPress,
  parseZiToolsResponse,
} from "./open-scholarly-parsers.js";
import {
  ResearchSourceRequestError,
  sourceRequestBudgets,
  type SourceEgressPort,
  type SourceHttpsClient,
  type SourceRequestScope,
} from "./ports.js";
import { parseSourceJson } from "./source-json.js";

export * from "./open-scholarly-parsers.js";

const cap = (
  bibliographicSearch: DatabaseCapabilityMatrix["bibliographicSearch"],
  abstractRetrieval: DatabaseCapabilityMatrix["abstractRetrieval"],
  fulltextSearch: DatabaseCapabilityMatrix["fulltextSearch"],
  fulltextRead: DatabaseCapabilityMatrix["fulltextRead"],
  originalAccess: DatabaseCapabilityMatrix["originalAccess"],
  pageLocator: DatabaseCapabilityMatrix["pageLocator"],
  citationVerification: DatabaseCapabilityMatrix["citationVerification"],
): DatabaseCapabilityMatrix => ({
  bibliographicSearch,
  abstractRetrieval,
  fulltextSearch,
  fulltextRead,
  originalAccess,
  pageLocator,
  citationVerification,
});

function manifestOf(
  label: string,
  baseUrl: string,
  path: string,
  params: Record<string, string>,
  items = "/items",
  id = "/id",
  title = "/title",
): SourceManifestV1 {
  return validateSourceManifest({
    version: 1,
    label: label.slice(0, 80),
    baseUrl,
    search: { method: "GET", path, params, pageSize: 10, pagination: { kind: "none" }, maxPages: 1, auth: { kind: "none" } },
    results: { items, fields: { id, title } },
    licence: { fulltext: "link", aiProcessing: "allowed", cache: "none" },
  });
}

function entryOf(spec: {
  key: string;
  name: string;
  nativeName: string;
  region: DatabaseRegion;
  domain: string;
  officialPortalUrl: string;
  authGuidance: string;
  wireFormat: "json" | "feed_xml";
  cjkPriority?: boolean;
  capabilities: DatabaseCapabilityMatrix;
  manifest: SourceManifestV1;
}): GlobalDatabaseCatalogEntry {
  return {
    key: spec.key,
    name: spec.name,
    nativeName: spec.nativeName,
    region: spec.region,
    domain: spec.domain,
    provenanceTier: "academic_database",
    authModel: "free",
    authGuidance: spec.authGuidance,
    wireFormat: spec.wireFormat,
    defaultFederated: false,
    ...(spec.cjkPriority ? { cjkPriority: true } : {}),
    officialPortalUrl: spec.officialPortalUrl,
    capabilities: spec.capabilities,
    manifest: spec.manifest,
  };
}

const GLOBAL_OPEN_SCHOLARLY_ENTRIES: readonly GlobalDatabaseCatalogEntry[] = Object.freeze([
  entryOf({
    key: "cinii_research",
    name: "CiNii Research (NII Japan)",
    nativeName: "CiNii Research（日本国立情报学研究所）",
    region: "global",
    domain: "Japanese and East Asian academic articles, books, dissertations and research data via CiNii OpenSearch JSON",
    officialPortalUrl: "https://cir.nii.ac.jp",
    authGuidance: "Free public NII CiNii Research OpenSearch JSON API. Links resolve to official CRID notices and partner institutional repositories.",
    wireFormat: "json",
    cjkPriority: true,
    capabilities: cap("supported", "partial", "unsupported", "unsupported", "partial", "partial", "supported"),
    manifest: manifestOf("CiNii Research", "https://cir.nii.ac.jp", "/opensearch/all", { q: "{query}", count: "{pageSize}", format: "json" }, "/items", "/@id", "/title"),
  }),
  entryOf({
    key: "jstage_articles",
    name: "J-STAGE (JST Japan)",
    nativeName: "J-STAGE（日本科学技术振兴机构期刊平台）",
    region: "global",
    domain: "Japanese peer-reviewed scholarly journals across humanities, history and sciences via J-STAGE WebAPI Atom XML",
    officialPortalUrl: "https://www.jstage.jst.go.jp/browse/-char/en",
    authGuidance: "Free public J-STAGE Search WebAPI (service=3). Many articles provide open-access full text via the official landing page.",
    wireFormat: "feed_xml",
    cjkPriority: true,
    capabilities: cap("supported", "unsupported", "partial", "unsupported", "partial", "partial", "supported"),
    manifest: manifestOf("J-STAGE Articles", "https://api.jstage.jst.go.jp", "/searchapi/do", { service: "3", text: "{query}", count: "{pageSize}" }, "/feed/entry", "/id", "/article_title"),
  }),
  entryOf({
    key: "itkc_classics",
    name: "ITKC Korean Classics Database",
    nativeName: "韩国古典综合数据库（ITKC OpenAPI）",
    region: "classical_chinese",
    domain: "Classical Chinese and Korean historical texts, literary collections and translations published by ITKC via OpenAPI XML",
    officialPortalUrl: "https://db.itkc.or.kr/",
    authGuidance: "Free public ITKC OpenAPI search (secId=BT_AA). Returns verified classical document IDs, snippets, and official ITKC reader links.",
    wireFormat: "feed_xml",
    cjkPriority: true,
    capabilities: cap("supported", "unsupported", "supported", "unsupported", "partial", "partial", "partial"),
    manifest: manifestOf("ITKC Korean Classics", "https://db.itkc.or.kr", "/openapi/search", { secId: "BT_AA", keyword: "{query}", start: "0", rows: "{pageSize}" }, "/response/result/doc", "/id", "/title"),
  }),
  entryOf({
    key: "hal_open_archive",
    name: "HAL Open Archive (CCSD / CNRS)",
    nativeName: "法国 HAL 开放学术档案库",
    region: "global",
    domain: "French and international open-access humanities, Sinology, social sciences and STEM papers via HAL Solr JSON API",
    officialPortalUrl: "https://hal.science",
    authGuidance: "Free public CCSD/CNRS HAL Search API. Abstracts and DOIs are open; consult record landing pages for OA PDF licences.",
    wireFormat: "json",
    capabilities: cap("supported", "supported", "partial", "partial", "partial", "unsupported", "supported"),
    manifest: manifestOf("HAL Open Archive", "https://api.archives-ouvertes.fr", "/search/", { q: "{query}", rows: "{pageSize}", wt: "json" }, "/response/docs", "/docid", "/title_s/0"),
  }),
  entryOf({
    key: "pubmed_eutils",
    name: "PubMed / NCBI E-utilities",
    nativeName: "PubMed（NCBI 开放医学与医史文献库）",
    region: "global",
    domain: "Biomedical, history of medicine and East Asian medical humanities citations via official NCBI ESearch + ESummary APIs",
    officialPortalUrl: "https://pubmed.ncbi.nlm.nih.gov",
    authGuidance: "Free public NCBI E-utilities JSON API (ESearch + ESummary). Accepts keyword queries or numeric PMIDs.",
    wireFormat: "json",
    capabilities: cap("supported", "partial", "unsupported", "unsupported", "partial", "partial", "supported"),
    manifest: manifestOf("PubMed NCBI E-utilities", "https://eutils.ncbi.nlm.nih.gov", "/entrez/eutils/esearch.fcgi", { db: "pubmed", term: "{query}", retmax: "{pageSize}", retmode: "json" }, "/result/uids", "/uid", "/title"),
  }),
  entryOf({
    key: "hathitrust_bib",
    name: "HathiTrust Bibliographic API (Identifier Lookup)",
    nativeName: "HathiTrust 书目标识查询（OCLC/ISBN/LCCN/HTID）",
    region: "global",
    domain: "Exact edition & volume availability lookup in HathiTrust Digital Library by OCLC, ISBN, LCCN, HTID or record number",
    officialPortalUrl: "https://www.hathitrust.org",
    authGuidance: "Free public HathiTrust Bibliographic API for identifier lookup (e.g. oclc:424023, isbn:..., lccn:..., htid:...). Keyword catalog search is WAF-gated and not automated.",
    wireFormat: "json",
    capabilities: cap("partial", "unsupported", "unsupported", "unsupported", "partial", "unsupported", "supported"),
    manifest: manifestOf("HathiTrust Bibliographic API", "https://catalog.hathitrust.org", "/api/volumes/brief/oclc/{query}", {}, "/records", "/id", "/titles/0"),
  }),
  entryOf({
    key: "gutendex_books",
    name: "Project Gutenberg (Gutendex Open API)",
    nativeName: "古登堡计划电子书（Project Gutenberg）",
    region: "global",
    domain: "Public-domain digitized books and historical works from Project Gutenberg via Gutendex JSON API",
    officialPortalUrl: "https://www.gutenberg.org",
    authGuidance: "Free public Gutendex metadata API indexing Project Gutenberg public-domain editions with direct reading links.",
    wireFormat: "json",
    capabilities: cap("supported", "partial", "unsupported", "unsupported", "supported", "unsupported", "partial"),
    manifest: manifestOf("Project Gutenberg Gutendex", "https://gutendex.com", "/books/", { search: "{query}" }, "/results", "/id", "/title"),
  }),
  entryOf({
    key: "openlibrary_books",
    name: "Open Library (Internet Archive)",
    nativeName: "Open Library 开放图书目录",
    region: "global",
    domain: "Open bibliographic book catalogue with ISBN, OCLC, edition years and Internet Archive links",
    officialPortalUrl: "https://openlibrary.org",
    authGuidance: "Free public Open Library Search API (CC0 metadata). Full-text borrowing follows Internet Archive terms.",
    wireFormat: "json",
    capabilities: cap("supported", "unsupported", "unsupported", "unsupported", "partial", "unsupported", "supported"),
    manifest: manifestOf("Open Library Search", "https://openlibrary.org", "/search.json", { q: "{query}", limit: "{pageSize}" }, "/docs", "/key", "/title"),
  }),
  entryOf({
    key: "datacite_dois",
    name: "DataCite Open Research DOIs",
    nativeName: "DataCite 开放科研数据与 DOI 目录",
    region: "global",
    domain: "Research datasets, archival digital objects, Zenodo deposits and scholarly DOIs via DataCite REST API",
    officialPortalUrl: "https://commons.datacite.org",
    authGuidance: "Free public DataCite REST API (CC0 DOI metadata).",
    wireFormat: "json",
    capabilities: cap("supported", "supported", "unsupported", "unsupported", "partial", "unsupported", "supported"),
    manifest: manifestOf("DataCite Open DOIs", "https://api.datacite.org", "/dois", { query: "{query}" }, "/data", "/id", "/attributes/titles/0/title"),
  }),
  entryOf({
    key: "en_wikisource",
    name: "English Wikisource",
    nativeName: "英文维基文库（Wikisource）",
    region: "global",
    domain: "Public-domain primary historical texts, treaties and translations transcribed on English Wikisource",
    officialPortalUrl: "https://en.wikisource.org",
    authGuidance: "Free MediaWiki search API. Community transcriptions should be checked against original editions before scholarly citation.",
    wireFormat: "json",
    capabilities: cap("supported", "unsupported", "partial", "partial", "partial", "unsupported", "unsupported"),
    manifest: manifestOf("English Wikisource", "https://en.wikisource.org", "/w/api.php", { action: "query", list: "search", srsearch: "{query}", srlimit: "{pageSize}", format: "json", utf8: "1" }, "/query/search", "/pageid", "/title"),
  }),
]);

const REGIONAL_OPEN_SCHOLARLY_ENTRIES: readonly GlobalDatabaseCatalogEntry[] = Object.freeze([
  entryOf({
    key: "daoinfo_wiki",
    name: "Daoist Culture Centre Database (DaoInfo)",
    nativeName: "道教文化中心资料库（DaoInfo）",
    region: "classical_chinese",
    domain: "Daoist scriptures, historical figures, temples and classical annotations via public MediaWiki API",
    officialPortalUrl: "https://zh.daoinfo.org",
    authGuidance: "Free public MediaWiki search API (zh.daoinfo.org).",
    wireFormat: "json",
    cjkPriority: true,
    capabilities: cap("supported", "unsupported", "supported", "unsupported", "partial", "unsupported", "partial"),
    manifest: manifestOf("DaoInfo Daoist Database", "https://zh.daoinfo.org", "/api.php", { action: "query", list: "search", srsearch: "{query}", format: "json", srlimit: "{pageSize}" }, "/query/search", "/pageid", "/title"),
  }),
  entryOf({
    key: "shuge_portfolio",
    name: "Shuge Digital Ancient Books",
    nativeName: "书格（公开古籍数字藏品库）",
    region: "classical_chinese",
    domain: "Curated public-domain Chinese rare books, maps and historical editions via Shuge WordPress Portfolio REST API",
    officialPortalUrl: "https://www.shuge.org/",
    authGuidance: "Free public WordPress REST API (shuge.org/wp-json/wp/v2/portfolio). Verify source library attribution on each item page.",
    wireFormat: "json",
    cjkPriority: true,
    capabilities: cap("supported", "partial", "unsupported", "unsupported", "supported", "unsupported", "partial"),
    manifest: manifestOf("Shuge Digital Ancient Books", "https://www.shuge.org", "/wp-json/wp/v2/portfolio", { search: "{query}", per_page: "{pageSize}" }, "/items", "/id", "/title/rendered"),
  }),
  entryOf({
    key: "hkust_cgedq_dataverse",
    name: "HKUST DataSpace · CGED-Q Historical Officials",
    nativeName: "香港科大 DataSpace（中国历史官员量化数据库 CGED-Q）",
    region: "chinese",
    domain: "Dataset metadata for the CGED-Q Jinshenlu public release · DOI 10.14711/dataset/E9GKRS",
    officialPortalUrl: "https://dataspace.hkust.edu.hk/dataset.xhtml?persistentId=doi:10.14711/dataset/E9GKRS",
    authGuidance: dataverseCoverage("hkust_cgedq_dataverse"),
    wireFormat: "json",
    capabilities: cap("supported", "partial", "unsupported", "unsupported", "partial", "unsupported", "supported"),
    manifest: manifestOf("HKUST DataSpace Dataverse", "https://dataspace.hkust.edu.hk", "/api/search", dataverseSearchParams("hkust_cgedq_dataverse","{query}","{pageSize}"), "/data/items", "/global_id", "/name"),
  }),
  entryOf({
    key: "harvard_dataverse_chgis",
    name: "Harvard Dataverse · CHGIS Historical GIS",
    nativeName: "哈佛 Dataverse 历史地理数据集（CHGIS）",
    region: "global",
    domain: "Harvard–Fudan China Historical GIS version 6 dataset metadata, including the 1820 and 1911 time slices",
    officialPortalUrl: "https://dataverse.harvard.edu/dataverse/chgis_v6",
    authGuidance: dataverseCoverage("harvard_dataverse_chgis"),
    wireFormat: "json",
    capabilities: cap("supported", "partial", "unsupported", "unsupported", "partial", "unsupported", "supported"),
    manifest: manifestOf("Harvard Dataverse CHGIS", "https://dataverse.harvard.edu", "/api/search", dataverseSearchParams("harvard_dataverse_chgis","{query}","{pageSize}"), "/data/items", "/global_id", "/name"),
  }),
  entryOf({
    key: "hkpolyu_rare_china",
    name: "HKPolyU Rare Materials on Modern China",
    nativeName: "香港理工大学近代中国珍稀文献全文影像库",
    region: "chinese",
    domain: "Digitized late-Qing and Republican rare books and archival works in HKPolyU Collection 6969z0774 via Blacklight JSON",
    officialPortalUrl: "https://dc.lib.polyu.edu.hk/collections/6969z0774?locale=en",
    authGuidance: "Free public HKPolyU Digital Collections JSON API strictly scoped to collection 6969z0774.",
    wireFormat: "json",
    capabilities: cap("supported", "partial", "unsupported", "unsupported", "supported", "unsupported", "partial"),
    manifest: manifestOf("HKPolyU Rare Modern China", "https://dc.lib.polyu.edu.hk", "/catalog.json", { q: "{query}", per_page: "{pageSize}" }, "/response/docs", "/id", "/title_tesim/0"),
  }),
  entryOf({
    key: "eastview_crl_lqrcn",
    name: "CRL Late Qing & Republican Chinese Newspapers",
    nativeName: "晚清和民国时期中文报纸集（CRL / East View Open Access）",
    region: "chinese",
    domain: "Open-access historical Chinese newspapers from late Qing and Republican eras hosted on CRL Global Press Archive",
    officialPortalUrl: "https://gpa.eastview.com/crl/lqrcn/",
    authGuidance: "Free open-access Center for Research Libraries (CRL) Veridian newspaper search via Global Press Archive.",
    wireFormat: "json",
    cjkPriority: true,
    capabilities: cap("supported", "unsupported", "supported", "unsupported", "supported", "partial", "partial"),
    manifest: manifestOf("CRL Late Qing Republican Newspapers", "https://gpa.eastview.com", "/crl/lqrcn/", { a: "q", hs: "1", r: "1", results: "1", txq: "{query}" }, "/items", "/id", "/title"),
  }),
  entryOf({
    key: "jicheng_tcm_classics",
    name: "Jicheng TCM Classical Medical Texts",
    nativeName: "中医笈成网（公开中医典籍目录）",
    region: "classical_chinese",
    domain: "Open-access classical Chinese medical canons and treatises indexed from Jicheng TCM public catalog",
    officialPortalUrl: "https://jicheng.tw/tcm/index.html",
    authGuidance: "Free public catalog index (jicheng.tw/tcm/book/index.html) filtered locally on device.",
    wireFormat: "json",
    cjkPriority: true,
    capabilities: cap("supported", "unsupported", "unsupported", "unsupported", "supported", "unsupported", "partial"),
    manifest: manifestOf("Jicheng TCM Classics", "https://jicheng.tw", "/tcm/book/index.html", {}, "/items", "/id", "/title"),
  }),
  entryOf({
    key: "zi_tools_glyphs",
    name: "Zi.tools Character Etymology & Glyph DB",
    nativeName: "字统网（汉字构形与训诂查询）",
    region: "classical_chinese",
    domain: "Single-character Chinese paleography, Shuowen etymology, phonology and glyph evolution lookup via Zi.tools JSON API",
    officialPortalUrl: "https://zi.tools/",
    authGuidance: "Free public single-character JSON API (zi.tools/api/zi/<char>). Supply a Chinese character to inspect glyph and etymology metadata.",
    wireFormat: "json",
    capabilities: cap("supported", "partial", "unsupported", "unsupported", "partial", "unsupported", "partial"),
    manifest: manifestOf("Zi.tools Character API", "https://zi.tools", "/api/zi/{query}", {}, "/items", "/id", "/title"),
  }),
  entryOf({
    key: "internet_archive_sinology",
    name: "Internet Archive · Chinese & Sinology Texts",
    nativeName: "Internet Archive 中文与汉学古籍文献专集",
    region: "chinese",
    domain: "Scoped Internet Archive open collection filtering digitized texts with Chinese language or China subject metadata",
    officialPortalUrl: "https://archive.org/details/texts",
    authGuidance: "Free public Internet Archive Advanced Search JSON API scoped to Chinese & Sinology digitized texts.",
    wireFormat: "json",
    capabilities: cap("supported", "unsupported", "partial", "partial", "partial", "unsupported", "partial"),
    manifest: manifestOf("Internet Archive Sinology Texts", "https://archive.org", "/advancedsearch.php", { q: "{query}", mediatype: "texts", output: "json", rows: "{pageSize}" }, "/response/docs", "/identifier", "/title"),
  }),
  entryOf({
    key: "dblp_publications",
    name: "DBLP Computer Science & Digital Humanities",
    nativeName: "DBLP 计算机与数字人文书目",
    region: "global",
    domain: "Computer science, NLP, OCR and digital humanities proceedings and journal metadata via DBLP JSON API",
    officialPortalUrl: "https://dblp.org",
    authGuidance: "Public DBLP Search API (CC0). Note: DBLP may serve an anti-bot PoW challenge (HTTP 202) to automated clients; AcademicCloud never bypasses PoW and reports invalid_response honestly.",
    wireFormat: "json",
    capabilities: cap("supported", "unsupported", "unsupported", "unsupported", "partial", "unsupported", "supported"),
    manifest: manifestOf("DBLP Publication Search", "https://dblp.org", "/search/publ/api", { q: "{query}", h: "{pageSize}", format: "json" }, "/result/hits/hit", "/@id", "/info/title"),
  }),
]);

export const openScholarlyCatalogEntries: readonly GlobalDatabaseCatalogEntry[] = Object.freeze([
  ...GLOBAL_OPEN_SCHOLARLY_ENTRIES,
  ...REGIONAL_OPEN_SCHOLARLY_ENTRIES,
]);

export type OpenScholarlyFindingList = {
  readonly namespace: string;
  readonly useStandardDedup?: true;
  readonly transport: () => { baseUrl: string; responseFormat: "json" | "feed_xml" | "catalog_html" };
  readonly path: (query: string) => string;
  readonly search: (body: Buffer, query: string, limit: number, account: string) => { records: SourceRecord[]; total: number | null };
};

function enc(q: string): string {
  const trimmed = q.normalize("NFC").trim();
  if (!trimmed || trimmed.length > 300 || /[\u0000-\u001f\u007f-\u009f]/u.test(trimmed)) {
    throw new ResearchSourceRequestError("invalid_response");
  }
  return trimmed;
}

function dataverseFindingList(key: DataverseKey): OpenScholarlyFindingList {
  const c=dataverseCollections[key];
  return {namespace:key, useStandardDedup:true, transport:()=>({baseUrl:c.origin,responseFormat:"json"}),
    path:query=>"/api/search?"+new URLSearchParams(dataverseSearchParams(key,enc(query),"10")),
    search:(body,_query,limit,account)=>{
      const {records,total}=parseDataverseSearch(parseSourceJson(body),account,key);
      return {records:records.slice(0,limit),total};
    }};
}
export const openScholarlyFindingLists = new Map<string, OpenScholarlyFindingList>([
  ["cinii_research", {
    namespace: "cinii", useStandardDedup: true,
    transport: () => ({ baseUrl: "https://cir.nii.ac.jp", responseFormat: "json" }),
    path: (q) => `/opensearch/all?${new URLSearchParams({ q: enc(q), count: "10", format: "json" })}`,
    search: (body, _q, limit, account) => {
      const parsed = parseCiniiResponse(parseSourceJson(body), account);
      return { records: parsed.records.slice(0, limit), total: parsed.total };
    },
  }],
  ["jstage_articles", {
    namespace: "jstage", useStandardDedup: true,
    transport: () => ({ baseUrl: "https://api.jstage.jst.go.jp", responseFormat: "feed_xml" }),
    path: (q) => `/searchapi/do?${new URLSearchParams({ service: "3", text: enc(q), count: "10" })}`,
    search: (body, _q, limit, account) => {
      const parsed = parseJstageAtomXml(body, account);
      return { records: parsed.records.slice(0, limit), total: parsed.total };
    },
  }],
  ["itkc_classics", {
    namespace: "itkc",
    transport: () => ({ baseUrl: "https://db.itkc.or.kr", responseFormat: "feed_xml" }),
    path: (q) => `/openapi/search?${new URLSearchParams({ secId: "BT_AA", keyword: enc(q), start: "0", rows: "10" })}`,
    search: (body, _q, limit, account) => {
      const parsed = parseItkcXml(body, account);
      return { records: parsed.records.slice(0, limit), total: parsed.total };
    },
  }],
  ["hal_open_archive", {
    namespace: "hal", useStandardDedup: true,
    transport: () => ({ baseUrl: "https://api.archives-ouvertes.fr", responseFormat: "json" }),
    path: (q) => `/search/?${new URLSearchParams({ q: enc(q), rows: "10", wt: "json", fl: "docid,title_s,authFullName_s,producedDateY_i,journalTitle_s,doiId_s,uri_s,abstract_s" })}`,
    search: (body, _q, limit, account) => {
      const parsed = parseHalResponse(parseSourceJson(body), account);
      return { records: parsed.records.slice(0, limit), total: parsed.total };
    },
  }],
  ["hathitrust_bib", {
    namespace: "hathitrust", useStandardDedup: true,
    transport: () => ({ baseUrl: "https://catalog.hathitrust.org", responseFormat: "json" }),
    path: (q) => {
      const parsed = parseHathiTrustIdentifier(enc(q));
      if (!parsed) throw new ResearchSourceRequestError("invalid_response");
      return `/api/volumes/brief/${parsed.idType}/${encodeURIComponent(parsed.idValue)}.json`;
    },
    search: (body, _q, limit, account) => {
      const parsed = parseHathiTrustBib(parseSourceJson(body), account);
      return { records: parsed.records.slice(0, limit), total: parsed.total };
    },
  }],
  ["gutendex_books", {
    namespace: "gutendex", useStandardDedup: true,
    transport: () => ({ baseUrl: "https://gutendex.com", responseFormat: "json" }),
    path: (q) => `/books/?${new URLSearchParams({ search: enc(q) })}`,
    search: (body, _q, limit, account) => {
      const parsed = parseGutendexResponse(parseSourceJson(body), account);
      return { records: parsed.records.slice(0, limit), total: parsed.total };
    },
  }],
  ["openlibrary_books", {
    namespace: "openlibrary", useStandardDedup: true,
    transport: () => ({ baseUrl: "https://openlibrary.org", responseFormat: "json" }),
    path: (q) => `/search.json?${new URLSearchParams({ q: enc(q), limit: "10", fields: "key,title,author_name,first_publish_year,publisher,isbn,oclc,lccn,ia" })}`,
    search: (body, _q, limit, account) => {
      const parsed = parseOpenLibraryResponse(parseSourceJson(body), account);
      return { records: parsed.records.slice(0, limit), total: parsed.total };
    },
  }],
  ["datacite_dois", {
    namespace: "datacite", useStandardDedup: true,
    transport: () => ({ baseUrl: "https://api.datacite.org", responseFormat: "json" }),
    path: (q) => `/dois?${new URLSearchParams({ query: enc(q), "page[size]": "10" })}`,
    search: (body, _q, limit, account) => {
      const parsed = parseDataCiteResponse(parseSourceJson(body), account);
      return { records: parsed.records.slice(0, limit), total: parsed.total };
    },
  }],
  ["en_wikisource", {
    namespace: "en-wikisource",
    transport: () => ({ baseUrl: "https://en.wikisource.org", responseFormat: "json" }),
    path: (q) => `/w/api.php?${new URLSearchParams({ action: "query", list: "search", srsearch: enc(q), srlimit: "10", format: "json", utf8: "1" })}`,
    search: (body, _q, limit, account) => {
      const parsed = parseMediaWikiSearch(parseSourceJson(body), account, "https://en.wikisource.org", "/wiki/", "English Wikisource");
      return { records: parsed.records.slice(0, limit), total: parsed.total };
    },
  }],
  ["daoinfo_wiki", {
    namespace: "daoinfo",
    transport: () => ({ baseUrl: "https://zh.daoinfo.org", responseFormat: "json" }),
    path: (q) => `/api.php?${new URLSearchParams({ action: "query", list: "search", srsearch: enc(q), format: "json", srlimit: "10" })}`,
    search: (body, _q, limit, account) => {
      const parsed = parseMediaWikiSearch(parseSourceJson(body), account, "https://zh.daoinfo.org", "/w/", "道教文化中心资料库 (DaoInfo)");
      return { records: parsed.records.slice(0, limit), total: parsed.total };
    },
  }],
  ["shuge_portfolio", {
    namespace: "shuge",
    transport: () => ({ baseUrl: "https://www.shuge.org", responseFormat: "json" }),
    path: (q) => `/wp-json/wp/v2/portfolio?${new URLSearchParams({ search: enc(q), per_page: "10", _fields: "id,date,link,title,excerpt" })}`,
    search: (body, _q, limit, account) => {
      const parsed = parseShugeWordPress(parseSourceJson(body), account);
      return { records: parsed.records.slice(0, limit), total: parsed.total };
    },
  }],
  ["hkust_cgedq_dataverse", dataverseFindingList("hkust_cgedq_dataverse")],
  ["harvard_dataverse_chgis", dataverseFindingList("harvard_dataverse_chgis")],
  ["hkpolyu_rare_china", {
    namespace: "hkpolyu-rare",
    transport: () => ({ baseUrl: "https://dc.lib.polyu.edu.hk", responseFormat: "json" }),
    path: (q) => `/catalog.json?${new URLSearchParams({ "f[member_of_collection_ids_ssim][]": "6969z0774", q: enc(q), per_page: "10" })}`,
    search: (body, _q, limit, account) => {
      const parsed = parseHkpolyuBlacklight(parseSourceJson(body), account);
      return { records: parsed.records.slice(0, limit), total: parsed.total };
    },
  }],
  ["eastview_crl_lqrcn", {
    namespace: "crl-lqrcn",
    transport: () => ({ baseUrl: "https://gpa.eastview.com", responseFormat: "catalog_html" }),
    path: (q) => `/crl/lqrcn/?${new URLSearchParams({ a: "q", hs: "1", r: "1", results: "1", txq: enc(q) })}`,
    search: (body, _q, limit, account) => {
      const parsed = parseEastViewVeridianHtml(body, account);
      return { records: parsed.records.slice(0, limit), total: parsed.total };
    },
  }],
  ["jicheng_tcm_classics", {
    namespace: "jicheng-tcm",
    transport: () => ({ baseUrl: "https://jicheng.tw", responseFormat: "catalog_html" }),
    path: () => "/tcm/book/index.html",
    search: (body, q, limit, account) => parseJichengTcmHtml(body, q, limit, account),
  }],
  ["zi_tools_glyphs", {
    namespace: "zitools",
    transport: () => ({ baseUrl: "https://zi.tools", responseFormat: "json" }),
    path: (q) => {
      const ch = extractFirstHanChar(enc(q));
      if (!ch) throw new ResearchSourceRequestError("invalid_response");
      return `/api/zi/${encodeURIComponent(ch)}`;
    },
    search: (body, q, limit, account) => {
      const ch = extractFirstHanChar(q) ?? q.trim().slice(0, 1);
      const parsed = parseZiToolsResponse(parseSourceJson(body), ch, account);
      return { records: parsed.records.slice(0, limit), total: parsed.total };
    },
  }],
  ["internet_archive_sinology", {
    namespace: "ia-sinology", useStandardDedup: true,
    transport: () => ({ baseUrl: "https://archive.org", responseFormat: "json" }),
    path: (q) => {
      const safePhrase = enc(q).replace(/["\\]/gu, "\\$&");
      const lucene = `mediatype:texts AND (language:chi OR subject:"China") AND "${safePhrase}"`;
      return `/advancedsearch.php?${new URLSearchParams({ q: lucene, fl: "identifier,title,creator,year,publisher", rows: "10", output: "json" })}`;
    },
    search: (body, _q, limit, account) => {
      const parsed = parseInternetArchiveScoped(parseSourceJson(body), account, "Internet Archive · Chinese & Sinology Texts");
      return { records: parsed.records.slice(0, limit), total: parsed.total };
    },
  }],
  ["dblp_publications", {
    namespace: "dblp", useStandardDedup: true,
    transport: () => ({ baseUrl: "https://dblp.org", responseFormat: "json" }),
    path: (q) => `/search/publ/api?${new URLSearchParams({ q: enc(q), h: "10", format: "json" })}`,
    search: (body, _q, limit, account) => {
      const parsed = parseDblpResponse(parseSourceJson(body), account);
      return { records: parsed.records.slice(0, limit), total: parsed.total };
    },
  }],
]);

export function isUnmatchedIdentifierOpenSourceQuery(key: string, query: string): boolean {
  if (key === "hathitrust_bib") return parseHathiTrustIdentifier(query) === null;
  if (key === "zi_tools_glyphs") return extractFirstHanChar(query) === null;
  return false;
}

/** Two-step official NCBI PubMed search (ESearch -> ESummary), or direct ESummary for PMID queries. */
export async function searchPubMedEutils(
  egress: SourceEgressPort,
  client: SourceHttpsClient,
  clock: () => number,
  accountId: string,
  query: string,
  limit: number,
  signal: AbortSignal,
  sourceAccountId = "catalog_pubmed_eutils",
): Promise<{ records: SourceRecord[]; total: number }> {
  const trimmed = enc(query);
  const clamped = Math.max(1, Math.min(15, Math.trunc(limit)));
  const origin = "https://eutils.ncbi.nlm.nih.gov";
  const baseScope: Omit<SourceRequestScope, "path" | "deadlineAt"> = {
    accountId,
    sourceAccountId,
    sourceAccountRevision: 1,
    definitionId: sourceAccountId,
    definitionRevision: 1,
    credentialRevision: 0,
    origin,
    baseUrl: origin,
    authHeader: null,
    responseFormat: "json",
  };
  const directPmids = trimmed
    .split(/[\s,;]+/u)
    .map((tok) => tok.replace(/^pmid\s*[:=]\s*/iu, ""))
    .filter(Boolean);
  let ids: string[];
  let total: number;
  if (directPmids.length && directPmids.every((id) => /^\d{4,12}$/u.test(id))) {
    ids = directPmids.slice(0, clamped);
    total = ids.length;
  } else {
    const esearchPath = `/entrez/eutils/esearch.fcgi?${new URLSearchParams({ db: "pubmed", term: trimmed, retmax: String(clamped), retmode: "json" })}`;
    const esearchReq = { ...baseScope, path: esearchPath };
    const target = await egress.approve({ ...esearchReq, deadlineAt: clock() + sourceRequestBudgets(esearchReq).total }, signal);
    const body = await client.get(target, null, signal);
    const parsedIds = parsePubMedEsearchIds(parseSourceJson(body));
    ids = parsedIds.ids.slice(0, clamped);
    total = parsedIds.total;
  }
  if (!ids.length) return { records: [], total };
  const esummaryPath = `/entrez/eutils/esummary.fcgi?${new URLSearchParams({ db: "pubmed", id: ids.join(","), retmode: "json" })}`;
  const esummaryReq = { ...baseScope, path: esummaryPath };
  const sumTarget = await egress.approve({ ...esummaryReq, deadlineAt: clock() + sourceRequestBudgets(esummaryReq).total }, signal);
  const sumBody = await client.get(sumTarget, null, signal);
  const summary = parsePubMedEsummary(parseSourceJson(sumBody), sourceAccountId, total);
  return { records: summary.records.slice(0, clamped), total: summary.total };
}
