import crossrefWorks from "./templates/crossref-works.json" with { type: "json" };
import openalexWorks from "./templates/openalex-works.json" with { type: "json" };
import type { CapabilityLevel, DatabaseCapabilityMatrix, DatabaseRegion, GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceManifestV1 } from "./manifest.js";

export const RESEARCH_SOURCE_TEMPLATES = {
  crossref_works: validateSourceManifest(crossrefWorks),
  openalex_works: validateSourceManifest(openalexWorks),
} as const;

// The licensed search templates map catalogue records, optional abstracts and links.
function institutionalCapabilities(abstractRetrieval: CapabilityLevel, originalAccess: CapabilityLevel): DatabaseCapabilityMatrix {
  return {
    bibliographicSearch: "auth_required", abstractRetrieval, fulltextSearch: "unsupported",
    fulltextRead: "unsupported", originalAccess, pageLocator: "unsupported", citationVerification: "auth_required",
  };
}

export function createInstitutionalAuthManifest(
  label: string,
  baseUrl: string,
  path: string,
  queryParam = "q",
  header: "authorization-bearer" | "x-api-key" | "api-key" | "x-apikey" = "authorization-bearer",
): SourceManifestV1 {
  return validateSourceManifest({
    version: 1,
    label: label.slice(0, 80),
    baseUrl,
    search: {
      method: "GET",
      path,
      params: { [queryParam]: "{query}", page: "{page}", pageSize: "{pageSize}" },
      pageSize: 20,
      pagination: { kind: "page", first: 1 },
      maxPages: 1,
      auth: { kind: "header", header },
    },
    results: {
      items: "/items",
      total: "/total",
      fields: {
        id: "/id",
        title: "/title",
        creators: { each: "/authors", join: ["/name"] },
        date: "/date",
        container: "/container",
        doi: "/doi",
        url: "/url",
        snippet: "/abstract",
      },
    },
    licence: { fulltext: "link", aiProcessing: "allowed", cache: "none" },
  });
}

function institutionalEntry(spec: {
  key: string;
  name: string;
  nativeName: string;
  region: DatabaseRegion;
  domain: string;
  officialPortalUrl: string;
  authGuidance: string;
  cjkPriority?: boolean;
  capabilities: DatabaseCapabilityMatrix;
  manifestLabel: string;
  baseUrl: string;
  path: string;
  queryParam?: string;
  header?: "authorization-bearer" | "x-api-key" | "api-key" | "x-apikey";
}): GlobalDatabaseCatalogEntry {
  return {
    key: spec.key,
    name: spec.name,
    nativeName: spec.nativeName,
    region: spec.region,
    domain: spec.domain,
    usesGenericJsonMapping: true,
    provenanceTier: "academic_database",
    authModel: "institutional_or_key",
    authGuidance: spec.authGuidance,
    wireFormat: "json",
    defaultFederated: false,
    ...(spec.cjkPriority ? { cjkPriority: true } : {}),
    officialPortalUrl: spec.officialPortalUrl,
    capabilities: spec.capabilities,
    manifest: createInstitutionalAuthManifest(spec.manifestLabel, spec.baseUrl, spec.path, spec.queryParam ?? "q", spec.header ?? "authorization-bearer"),
  };
}

const WITH_ABSTRACTS = institutionalCapabilities("auth_required", "auth_required");
const CATALOGUE_ONLY = institutionalCapabilities("unsupported", "auth_required");

export const INSTITUTIONAL_DATABASE_CATALOG_ENTRIES: readonly GlobalDatabaseCatalogEntry[] = Object.freeze([
  institutionalEntry({
    key: "worldcat_oclc", name: "WorldCat (OCLC)", nativeName: "WorldCat OCLC", region: "global",
    domain: "Global Library Catalogues", officialPortalUrl: "https://www.worldcat.org",
    authGuidance: "Requires institutional OCLC WorldCat Metadata/Search API Bearer token.",
    capabilities: institutionalCapabilities("auth_required", "unsupported"),
    manifestLabel: "WorldCat (OCLC)", baseUrl: "https://americas.discovery.api.oclc.org", path: "/worldcat/search/v2/bibs",
  }),
  institutionalEntry({
    key: "jstor_authorized", name: "JSTOR", nativeName: "JSTOR", region: "global",
    domain: "Humanities & Social Sciences", officialPortalUrl: "https://www.jstor.org",
    authGuidance: "Requires authorized JSTOR institutional gateway/API credential.",
    capabilities: institutionalCapabilities("auth_required", "partial"),
    manifestLabel: "JSTOR (Authorized)", baseUrl: "https://www.jstor.org", path: "/api/search",
  }),
  institutionalEntry({
    key: "gale_authorized", name: "Gale Primary Sources & eBooks", nativeName: "Gale 原始档案与电子书（授权接口）", region: "global",
    domain: "Colonial, Modern China & Historical Newspaper Primary Source Archives (Gale)", officialPortalUrl: "https://www.gale.com",
    authGuidance: "Requires licensed Gale institutional API or campus library gateway URL & Bearer token. Open archival descriptions for CO 129 / CO 873 are available separately via UK TNA Discovery.",
    capabilities: WITH_ABSTRACTS,
    manifestLabel: "Gale Primary Sources (Authorized)", baseUrl: "https://www.gale.com", path: "/api/v1/search",
  }),
  institutionalEntry({
    key: "proquest_authorized", name: "ProQuest Historical Newspapers & Ebook Central", nativeName: "ProQuest 历史报刊、学位论文与电子书（授权接口）", region: "global",
    domain: "ProQuest Historical Newspapers, Chinese Newspapers Collection, EEBO, DNSA & Ebook Central", officialPortalUrl: "https://www.proquest.com",
    authGuidance: "Requires authorized ProQuest institutional API or library gateway credential.",
    capabilities: WITH_ABSTRACTS,
    manifestLabel: "ProQuest (Authorized)", baseUrl: "https://www.proquest.com", path: "/api/v1/search",
  }),
  institutionalEntry({
    key: "adam_matthew_authorized", name: "Adam Matthew Digital Archives", nativeName: "Adam Matthew 近代涉华与外交档案（授权接口）", region: "global",
    domain: "Foreign Office Files for China, China: Trade Politics & Culture, East India Company archives", officialPortalUrl: "https://www.amdigital.co.uk",
    authGuidance: "Requires licensed Adam Matthew Digital institutional gateway & Bearer credential. Open UK TNA Discovery descriptions for FO 228 are available separately.",
    capabilities: WITH_ABSTRACTS,
    manifestLabel: "Adam Matthew Digital (Authorized)", baseUrl: "https://www.amdigital.co.uk", path: "/api/v1/search",
  }),
  institutionalEntry({
    key: "oxford_authorized", name: "Oxford Academic / Scholarship Online (Authorized)", nativeName: "牛津学术在线 / Oxford Scholarship Online（授权书目检索）", region: "global",
    domain: "Oxford University Press full-text monographs and journals (open metadata is available via openalex_oxford_books / crossref_oup_monographs)", officialPortalUrl: "https://academic.oup.com",
    authGuidance: "Configure an authorized Oxford catalogue search gateway for bibliographic records. Read subscribed works on Oxford Academic. Free open bibliographic/abstract search is available via openalex_oxford_books.",
    capabilities: WITH_ABSTRACTS,
    manifestLabel: "Oxford Academic (Authorized)", baseUrl: "https://academic.oup.com", path: "/api/v1/search",
  }),
  institutionalEntry({
    key: "cambridge_authorized", name: "Cambridge Core (Authorized)", nativeName: "剑桥大学出版社 Cambridge Core（授权书目检索）", region: "global",
    domain: "Cambridge University Press full-text journals and books (open metadata is available via openalex_cambridge_journals / crossref_cup_journals)", officialPortalUrl: "https://www.cambridge.org/core",
    authGuidance: "Configure an authorized Cambridge catalogue search gateway for bibliographic records. Read subscribed works on Cambridge Core. Free open bibliographic/abstract search is available via openalex_cambridge_journals.",
    capabilities: WITH_ABSTRACTS,
    manifestLabel: "Cambridge Core (Authorized)", baseUrl: "https://www.cambridge.org", path: "/api/v1/core/search",
  }),
  institutionalEntry({
    key: "brill_authorized", name: "Brill Online & Primary Sources (Authorized)", nativeName: "Brill 汉学出版物与原始史料库（授权书目检索）", region: "global",
    domain: "Brill Sinology monographs, journals and North China Herald Online (open metadata is available via openalex_brill_books / crossref_brill_prefix)", officialPortalUrl: "https://brill.com/browse?level=parent",
    authGuidance: "Configure an authorized Brill catalogue search gateway for bibliographic records. Read subscribed works on the Brill platform. Free open bibliographic/abstract search is available via openalex_brill_books.",
    capabilities: WITH_ABSTRACTS,
    manifestLabel: "Brill Online (Authorized)", baseUrl: "https://brill.com", path: "/api/v1/search",
  }),
  institutionalEntry({
    key: "cnki_authorized", name: "CNKI", nativeName: "中国知网 (CNKI)", region: "chinese", cjkPriority: true,
    domain: "Chinese Journals, Dissertations, Newspapers & Yearbooks", officialPortalUrl: "https://www.cnki.net",
    authGuidance: "Requires legal institutional CNKI Open API or licensed library gateway URL & Bearer key.",
    capabilities: WITH_ABSTRACTS,
    manifestLabel: "中国知网 (CNKI 授权接口)", baseUrl: "https://openapi.cnki.net", path: "/api/v1/search",
  }),
  institutionalEntry({
    key: "wanfang_authorized", name: "Wanfang Data", nativeName: "万方数据", region: "chinese", cjkPriority: true,
    domain: "Chinese Journals, Theses & Local Gazetteers", officialPortalUrl: "https://www.wanfangdata.com.cn",
    authGuidance: "Requires legal Wanfang Open API or institutional gateway credential.",
    capabilities: WITH_ABSTRACTS,
    manifestLabel: "万方数据 (授权接口)", baseUrl: "https://open.wanfangdata.com.cn", path: "/api/v1/search",
  }),
  institutionalEntry({
    key: "duxiu_authorized", name: "Duxiu", nativeName: "读秀学术搜索", region: "chinese", cjkPriority: true,
    domain: "Chinese Monographs & Scanned Books", officialPortalUrl: "https://www.duxiu.com",
    authGuidance: "Requires institutional Duxiu / Chaoxing licensed gateway URL & credential.",
    capabilities: WITH_ABSTRACTS,
    manifestLabel: "读秀学术搜索 (授权接口)", baseUrl: "https://www.duxiu.com", path: "/api/v1/search",
  }),
  institutionalEntry({
    key: "chaoxing_authorized", name: "Chaoxing / Huiya eBooks", nativeName: "超星数字图书馆 · 汇雅电子书（授权接口）", region: "chinese", cjkPriority: true,
    domain: "Chaoxing / SSLibrary Chinese monographs, Republican books and historical collections", officialPortalUrl: "http://www.sslibrary.com",
    authGuidance: "Requires institutional Chaoxing / SSLibrary licensed API or campus gateway credential.",
    capabilities: WITH_ABSTRACTS,
    manifestLabel: "超星数字图书馆 (授权接口)", baseUrl: "https://www.sslibrary.com", path: "/api/v1/search",
  }),
  institutionalEntry({
    key: "erudition_authorized", name: "Erudition Ancient Books", nativeName: "爱如生古籍库", region: "classical_chinese", cjkPriority: true,
    domain: "Classical Chinese Full-Text Corpus (Basic Ancient Books, Gazetteers, Genealogies, Epigraphy, Republican Periodicals)", officialPortalUrl: "http://www.er07.com",
    authGuidance: "Requires institutional Erudition gateway URL & authorized token.",
    capabilities: CATALOGUE_ONLY,
    manifestLabel: "爱如生古籍库 (授权接口)", baseUrl: "https://gateway.erudition.example", path: "/api/v1/search",
  }),
  institutionalEntry({
    key: "zhonghua_guji_authorized", name: "Zhonghua Classic Ancient Books", nativeName: "中华经典古籍库", region: "classical_chinese", cjkPriority: true,
    domain: "Punctuated Classical Chinese Texts, Epigraphy & Republican Literature (AncientBooks / Zhonghua Book Co.)", officialPortalUrl: "https://publish.ancientbooks.cn",
    authGuidance: "Requires authorized Zhonghua Book Company institutional API or gateway credential.",
    capabilities: CATALOGUE_ONLY,
    manifestLabel: "中华经典古籍库 (授权接口)", baseUrl: "https://publish.ancientbooks.cn", path: "/api/v1/search",
  }),
  institutionalEntry({
    key: "hanchi_authorized", name: "Scripta Sinica (Academia Sinica Hanchi)", nativeName: "台湾“中央研究院”汉籍全文资料库（授权接口）", region: "classical_chinese", cjkPriority: true,
    domain: "Scripta Sinica full-text classical Chinese corpus, Ming/Qing/Joseon Veritable Records & IHP historical texts", officialPortalUrl: "https://hanchi.ihp.sinica.edu.tw/ihp/hanji.htm",
    authGuidance: "Requires authorized Academia Sinica Scripta Sinica institutional subscription / licensed API gateway credential.",
    capabilities: CATALOGUE_ONLY,
    manifestLabel: "汉籍全文资料库 (授权接口)", baseUrl: "https://hanchi.ihp.sinica.edu.tw", path: "/api/v1/search",
  }),
  institutionalEntry({
    key: "ncpssd_authorized", name: "NCPSSD (National Social Science Literature Center)", nativeName: "国家哲学社会科学文献中心（账号/授权接口）", region: "chinese", cjkPriority: true,
    domain: "Chinese philosophy, history and social science OA journals and ancient books (requires personal/institutional login)", officialPortalUrl: "https://www.ncpssd.org",
    authGuidance: "NCPSSD requires personal registration or institutional login for full-text access; supply an authorized institutional gateway URL & Bearer credential to query programmatically.",
    capabilities: WITH_ABSTRACTS,
    manifestLabel: "国家哲学社会科学文献中心 (授权接口)", baseUrl: "https://www.ncpssd.org", path: "/api/v1/search",
  }),
  institutionalEntry({
    key: "renda_fuyin_authorized", name: "Renmin University Copied Periodicals (RDFYBK)", nativeName: "中国人民大学复印报刊资料库（授权接口）", region: "chinese", cjkPriority: true,
    domain: "Curated Chinese humanities and social sciences journal reprints indexed by Renmin University", officialPortalUrl: "http://www.rdfybk.com",
    authGuidance: "Requires licensed institutional Renmin University Copied Periodicals gateway URL & Bearer credential.",
    capabilities: WITH_ABSTRACTS,
    manifestLabel: "人大复印报刊资料库 (授权接口)", baseUrl: "https://www.rdfybk.com", path: "/api/v1/search",
  }),
  institutionalEntry({
    key: "dacheng_authorized", name: "Dacheng Old Periodicals & Ancient Books", nativeName: "大成故纸堆 / 大成老旧刊与古籍库（授权接口）", region: "chinese", cjkPriority: true,
    domain: "Dacheng ancient books, local gazetteers, Republican books and late-Qing/Republican old periodicals", officialPortalUrl: "https://www.dachengdata.com",
    authGuidance: "Requires institutional Dacheng Data licensed gateway URL & Bearer credential.",
    capabilities: WITH_ABSTRACTS,
    manifestLabel: "大成故纸堆数据库 (授权接口)", baseUrl: "https://www.dachengdata.com", path: "/api/v1/search",
  }),
  institutionalEntry({
    key: "sibu_congkan_authorized", name: "Sibu Congkan / Unihan Full-Text Classics", nativeName: "四部丛刊 / 书同文古籍全文数据库（授权接口）", region: "classical_chinese", cjkPriority: true,
    domain: "Sibu Congkan, Unihan Classical Texts, Ming-Qing Historical Documents & Epigraphy Compilations", officialPortalUrl: "http://guji.unihan.com.cn/",
    authGuidance: "Requires institutional Sibu Congkan / Unihan licensed gateway URL & Bearer credential.",
    capabilities: CATALOGUE_ONLY,
    manifestLabel: "四部丛刊/书同文古籍库 (授权接口)", baseUrl: "https://guji.unihan.com.cn", path: "/api/v1/sibu-congkan/search",
  }),
]);

export const INSTITUTIONAL_SOURCE_TEMPLATES: Readonly<Record<string, SourceManifestV1>> = Object.freeze(
  Object.fromEntries(INSTITUTIONAL_DATABASE_CATALOG_ENTRIES.map((entry) => [entry.key, entry.manifest])),
);
