import { isDeepStrictEqual } from "node:util";
import { isJapanSearchScope, japanSearchLinks, japanSearchScopes, type JapanSearchScope } from "../directory/japan-search-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceManifestV1, type SourceRecord } from "./manifest.js";
import { cabinetBook } from "./naj-cabinet.js";
import { ResearchSourceRequestError } from "./ports.js";

const baseUrl = "https://jpsearch.go.jp";
const eastAsia = "関西大学東アジアデジタルアーカイブ";
const wang = "王敬祥関係文書";
const collections = {
  jp_naj_cabinet_books: { name: "National Archives of Japan Cabinet Library Chinese Books", label: "日本国立公文书馆 · 内阁文库汉籍", portal: "https://www.digital.archives.go.jp/", keywords: ["内閣文庫", "漢書", "簿冊"] },
  jp_kobe_wang: { name: "Kobe University Wang Jingxiang Papers", label: "神户大学 · 王敬祥关系文书", portal: "https://lib.kobe-u.ac.jp/da/wang/", keywords: [wang] },
  jp_kobe_newspapers: { name: "Kobe University Newspaper Clippings", label: "神户大学 · 新闻记事文库", portal: "https://da.lib.kobe-u.ac.jp/da/np/", keywords: [] },
  jp_kansai_east_asia: { name: "Kansai University East Asia Digital Archive", label: "关西大学 · 东亚数字档案", portal: "https://www.iiif.ku-orcas.kansai-u.ac.jp/books/about", keywords: [eastAsia] },
  jp_kansai_archive: { name: "Kansai University Digital Archive", label: "关西大学 · KU-ORCAS 数字档案", portal: "https://www.iiif.ku-orcas.kansai-u.ac.jp/", keywords: [] },
} as const;

export const japanSearchEntries: GlobalDatabaseCatalogEntry[] = Object.entries(collections).map(([key, spec]) => {
  const scope = key as JapanSearchScope;
  const kobe = scope.startsWith("jp_kobe_");
  return {
    key, name: spec.name, nativeName: spec.label, officialPortalUrl: spec.portal, region: "classical_chinese",
    domain: "Search the holding institution's published catalogue metadata through Japan Search. Open the original library record for images and item-specific conditions.",
    provenanceTier: "academic_database", authModel: "free", defaultFederated: false, wireFormat: "json",
    authGuidance: scope === "jp_naj_cabinet_books" ? "National Archives of Japan. Catalogue metadata is CC0. Consult each edition at the archives for volumes, digital content conditions and third-party rights." : kobe ? "Catalogue supplied by Kobe University Library via Japan Search. Check the record-specific metadata and image terms. Items marked nocr_cont may require an application for image reuse."
      : "Kansai University provides CC0 catalogue data. Check each image's rights, credit the library and identify modifications.",
    capabilities: { bibliographicSearch: "supported", abstractRetrieval: "unsupported", fulltextSearch: "unsupported",
      fulltextRead: "unsupported", originalAccess: "partial", pageLocator: "unsupported", citationVerification: "partial" },
    manifest: validateSourceManifest({ version: 1, label: spec.name, baseUrl,
      search: { method: "GET", path: "/api/item/search/" + japanSearchScopes[scope] + "-default", params: { keyword: "{query}", size: "8" },
        pageSize: 8, maxPages: 1, pagination: { kind: "none" }, auth: { kind: "none" } },
      results: { items: "/list", total: "/hit", fields: { id: "/id", title: "/common/title" } }, licence: { cache: "none", fulltext: "link", aiProcessing: "allowed" } }),
  };
});

export function japanSearchManifest(manifest: SourceManifestV1): JapanSearchScope | null {
  if (manifest.baseUrl !== baseUrl) return null;
  const key = japanSearchEntries.find(entry => isDeepStrictEqual(entry.manifest, manifest))?.key;
  return key && isJapanSearchScope(key) ? key : null;
}
export function japanSearchPath(scope: JapanSearchScope, query: string, limit: number) {
  const params = new URLSearchParams();
  for (const keyword of collections[scope].keywords) params.append("keyword", keyword);
  params.append("keyword", query);
  params.set("size", String(Math.min(8, limit)));
  return "/api/item/search/" + japanSearchScopes[scope] + "-default?" + params.toString();
}

function invalid(): never { throw new ResearchSourceRequestError("invalid_response"); }
function object(value: unknown): Record<string,unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string,unknown>;
}
function strings(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [value];
  return values.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map(s => s.trim().slice(0, 1500));
}

function mapItem(scope: JapanSearchScope, source: unknown, account: string): SourceRecord | null {
  const item = object(source), common = object(item.common), database = japanSearchScopes[scope];
  const provider = database === "najda" ? "naj" : database === "ukansai" ? "libukansai" : "libukobe";
  if (common.database !== database || common.provider !== provider || common.access !== "PUBLIC" || common.apiType !== "ok") return invalid();
  if (typeof item.id !== "string" || item.id !== common.id || !item.id.startsWith(database + "-") || typeof common.title !== "string" || !common.title.trim()) return invalid();
  if (scope === "jp_naj_cabinet_books") return cabinetBook(item, common, account);
  const bib = object(object(item[database + "-rdf:RDF"])["dcndl:BibResource"]);
  const seeAlso = strings(bib["rdfs:seeAlso_rdf:resource-u"]);
  const descriptions = strings(bib["dcterms:description-s"]);
  if (scope === "jp_kobe_wang") {
    const subjects = bib["dcterms:subject"];
    const terms = (Array.isArray(subjects) ? subjects : [subjects]).flatMap(s => s?.["rdf:Description"]?.["rdf:value-s"] ?? []);
    if (!terms.includes(wang) || !strings(bib["dcterms:relation_rdf:resource-u"]).includes(collections.jp_kobe_wang.portal)) return null;
  }
  if (scope === "jp_kansai_east_asia" && !descriptions.includes("コレクション : " + eastAsia)) return null;
  const links = japanSearchLinks(scope, item.id, common.linkUrl, common.iiifUrl);
  if (scope === "jp_kansai_east_asia" && !links) return null;
  const url = links && seeAlso.includes(links.url) ? links.url : null;
  const iiif = url && common.contentsAccess === "internet" && common.contentsType === "image" && links?.manifest && seeAlso.includes(links.manifest) ? links.manifest : null;
  const container = database === "ukobe" ? [...strings(bib["dcndl:publicationName-s"]),
    ...strings(bib["dcndl:publicationVolume-s"]), ...strings(bib["dcndl:pageRange-s"]).map(s => "切抜帳 p. " + s)] :
    [...descriptions, ...strings(bib["dcterms:extent-s"])];
  return { sourceAccountId: account, nativeId: item.id, title: common.title.trim(), creators: strings(bib["dc:creator-s"]),
    date: strings(bib["dcterms:issued_rdf:datatype_http://purl_org/dc/terms/W3CDTF-s"])[0] ?? strings(bib["dcterms:date-s"])[0] ?? null,
    doi: null, url, snippet: null, container: container.join(" · ").slice(0, 2200) || null,
    originalConditions: { viewing: strings(common.contentsAccess), rights: [...new Set([...strings(bib["dcterms:rights-s"]), ...strings(common.contentsRightsType)])],
      ...(iiif ? { iiifManifestUrl: iiif } : {}) } };
}

export function parseJapanSearch(payload: unknown, scope: JapanSearchScope, account: string) {
  const data = object(payload), total = data.hit;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0 || data.from !== 0 || !Array.isArray(data.list)
      || data.list.length > Math.min(8, total) || (total > 0 && !data.list.length)) return invalid();
  const records = data.list.map(item => mapItem(scope, item, account)).filter((r): r is SourceRecord => r !== null);
  // An upstream keyword can occur outside a named project. Only count verified project members.
  if (collections[scope].keywords.length && total > data.list.length) {
    if (!records.length) return invalid();
    return { records, total: null };
  }
  return { records, total: collections[scope].keywords.length ? records.length : total };
}
