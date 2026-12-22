import { contentdmApi, contentdmCollections } from "../directory/contentdm-links.js";
import { dilaOrigin, isDilaPersonPath } from "../directory/dila-authority-links.js";
import { kokusho } from "../directory/naoj-rare-books-links.js";
import { emuseumOrigin, isEmuseumPath } from "../directory/emuseum-links.js";
import { keioHub,keioCollectionPath } from "../directory/keio-classics-links.js";
import { bavariaApi,bavariaSru,bavariaSruPath } from "../directory/bavarian-east-asia-links.js";
import { columbiaSite,isWomagListPath,linglongIndex,womagSite } from "../directory/womens-periodicals-links.js";
import { isJuyanPath,juyanOrigin } from "../directory/juyan-slips-links.js";
import { isMacauSearchPath,macauOrigin } from "../directory/macau-digital-links.js";
import { discoveryOrigin } from "../directory/discovery-archive-links.js";
import { cuhkArchiveOrigin, cuhkFindingListPath } from "../directory/cuhk-archive-links.js";
import { hkulCollections, hkulOrigin } from "../directory/hkul-links.js";
import { toyoKansekiOrigin } from "../directory/toyo-kanseki-links.js";
import { imperialClassicsOrigin, isImperialRequestPath } from "../directory/imperial-classics-links.js";
import { palaceObjectFromPath, palaceSearchPath, taipeiPalaceOrigin } from "../directory/taipei-palace-links.js";
import type { ResearchSourceSearchStatus, SourceCredentialScope } from "./model.js";

export type SourceAuthHeader = "authorization-bearer" | "x-api-key" | "api-key" | "x-apikey" | "x-subscription-token" | null;
export interface SourceRequestScope extends SourceCredentialScope {
  baseUrl: string;
  /** The complete encoded path and query built from the saved manifest. Never a URL. */
  path: string;
  authHeader: SourceAuthHeader;
  /** One deadline shared by DNS and every page for this source account. */
  deadlineAt: number;
  /** Server-selected wire format, never taken from an Agent argument. */
  responseFormat?: "json" | "jats_xml" | "iiif_manifest_v3" | "feed_xml" | "webpage_html" | "catalog_html";
}
/** The public NDL bibliography often needs over ten seconds to return its first result. */
export const NDL_SEARCH_TOTAL_MS = 25_000;
export const PUBLIC_WEBPAGE_TOTAL_MS = 20_000;
export const DISCOVERY_SEARCH_TOTAL_MS = 25_000;
export const TOYO_KANSEKI_TOTAL_MS = 22_000;
export const CBETA_SEARCH_TOTAL_MS = 22_000;
export const CTEXT_CATALOG_TOTAL_MS = 20_000;
export const RAILWAY_CATALOG_TOTAL_MS = 22_000;
export const ECPO_CATALOG_TOTAL_MS = 27_000;
export const BERKELEY_CATALOG_TOTAL_MS = 30_000;
export const JAPAN_SEARCH_TOTAL_MS = 25_000;
export const BODLEIAN_CATALOG_TOTAL_MS = 25_000;
export const PRINCETON_CATALOG_TOTAL_MS = 25_000;
export const HARVARD_CATALOG_TOTAL_MS = 25_000;
export function isCbetaApiRequest(scope: Omit<SourceRequestScope, "deadlineAt">) {
  return scope.baseUrl === "https://cbdata.dila.edu.tw" && scope.origin === scope.baseUrl
    && (scope.authHeader === null || scope.authHeader === "authorization-bearer")
    && /^\/stable\/(?:search(?:\/toc)?|works)\?/u.test(scope.path);
}
export function isBodleianDataRequest(scope: Omit<SourceRequestScope,"deadlineAt">) {
  return (scope.responseFormat === undefined || scope.responseFormat === "json") && scope.origin === scope.baseUrl && scope.authHeader === null
    && ((scope.origin === "https://digital.bodleian.ox.ac.uk" && scope.path.startsWith("/search/?")
      && new URLSearchParams(scope.path.slice(9)).get("fq") === 'collections:"Chinese Maps, Manuscripts and Printed Books"')
      || (scope.origin === "https://iiif.bodleian.ox.ac.uk" && /^\/iiif\/manifest\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/u.test(scope.path)));
}
export function isRailwayCatalogueRequest(scope: Omit<SourceRequestScope, "deadlineAt">) {
  const prefix = "/north-china-railway/search/metadata?";
  if (scope.baseUrl !== "https://codh.rois.ac.jp" || scope.origin !== scope.baseUrl ||
      scope.authHeader !== null || !scope.path.startsWith(prefix)) return false;
  const text = new URLSearchParams(scope.path.slice(prefix.length)).get("text");
  return text !== null && text.trim().length > 0 && text.length <= 300 && !/[\p{Cc}]/u.test(text)
    && scope.path === prefix + new URLSearchParams({ text });
}
export const PALACE_CATALOG_TOTAL_MS = 25_000;
export function isHkulCatalogueRequest(scope:Omit<SourceRequestScope,"deadlineAt">) {
  return scope.baseUrl===hkulOrigin && scope.origin===hkulOrigin && scope.authHeader===null &&
    Object.values(hkulCollections).some(collection=>collection.path===scope.path);
}
export function isPublicFindingListRequest(scope:Omit<SourceRequestScope,"deadlineAt">) {
  if (scope.baseUrl===emuseumOrigin && scope.origin===emuseumOrigin && scope.authHeader===null) return isEmuseumPath(scope.path);
  if(scope.origin===dilaOrigin && scope.baseUrl===dilaOrigin && scope.authHeader===null) return isDilaPersonPath(scope.path);
  if(scope.origin===scope.baseUrl && scope.authHeader===null && scope.origin===columbiaSite) return scope.path===linglongIndex;
  if(scope.origin===scope.baseUrl && scope.authHeader===null && scope.origin===womagSite) return isWomagListPath(scope.path);
  if(scope.baseUrl===juyanOrigin && scope.origin===juyanOrigin && scope.authHeader===null) return isJuyanPath(scope.path);
  if(scope.baseUrl===macauOrigin && scope.origin===macauOrigin && scope.authHeader===null) return isMacauSearchPath(scope.path);
  return isHkulCatalogueRequest(scope) || (scope.baseUrl===cuhkArchiveOrigin && scope.origin===cuhkArchiveOrigin && scope.authHeader===null &&
    (scope.path===cuhkFindingListPath("cuhk_land_deeds") || scope.path===cuhkFindingListPath("cuhk_cuba_letters")));
}
export function isImperialCatalogueRequest(scope: Omit<SourceRequestScope,"deadlineAt">) {
  return scope.baseUrl===imperialClassicsOrigin && scope.origin===imperialClassicsOrigin && scope.authHeader===null && isImperialRequestPath(scope.path);
}
export function isPalaceCatalogueRequest(scope: Omit<SourceRequestScope, "deadlineAt">) {
  if (scope.baseUrl !== taipeiPalaceOrigin || scope.origin !== taipeiPalaceOrigin || scope.authHeader !== null) return false;
  if (palaceObjectFromPath(scope.path)) return true;
  const prefix = palaceSearchPath+"?";
  if (!scope.path.startsWith(prefix)) return false;
  const term = new URLSearchParams(scope.path.slice(prefix.length)).get("SearchContent");
  return !!term?.trim() && term.length<=300 && !/[\p{Cc}]/u.test(term) && scope.path===prefix+new URLSearchParams({SearchContent:term});
}
import { handbookJournals } from "../directory/crossref-journal-links.js";

export function isOpenScholarlyHtmlRequest(scope: Omit<SourceRequestScope, "deadlineAt">): boolean {
  if (scope.authHeader !== null || scope.origin !== scope.baseUrl) return false;
  return (scope.origin === "https://gpa.eastview.com" && scope.path.startsWith("/crl/lqrcn/?"))
    || (scope.origin === "https://jicheng.tw" && scope.path === "/tcm/book/index.html");
}
export function isGeneralizedOpenSourceRequest(scope: Omit<SourceRequestScope, "deadlineAt">): boolean {
  if (scope.authHeader !== null || scope.origin !== scope.baseUrl) return false;
  if (scope.responseFormat === "catalog_html") return isOpenScholarlyHtmlRequest(scope);
  if (scope.responseFormat === "feed_xml") {
    return (scope.origin === "https://oai.openedition.org" && scope.path.startsWith("/?verb="))
      || (scope.origin === "https://catalogue.bnf.fr" && scope.path.startsWith("/api/SRU?"))
      || (scope.origin === "https://sru.k10plus.de" && scope.path.startsWith("/opac-de-627?"))
      || (scope.origin === "https://services.dnb.de" && scope.path.startsWith("/sru/dnb?"))
      || (scope.origin === "https://gallica.bnf.fr" && scope.path.startsWith("/SRU?"))
      || (scope.origin === "https://api.jstage.jst.go.jp" && scope.path.startsWith("/searchapi/do?"))
      || (scope.origin === "https://db.itkc.or.kr" && scope.path.startsWith("/openapi/search?"));
  }
  if (scope.responseFormat !== undefined && scope.responseFormat !== "json") return false;
  return (scope.origin === "https://api.openalex.org" && scope.path.startsWith("/works?"))
    || (scope.origin === "https://api.crossref.org" && /^\/(?:prefixes|members|journals)\//u.test(scope.path))
    || (scope.origin === "https://cir.nii.ac.jp" && scope.path.startsWith("/opensearch/all?"))
    || (scope.origin === "https://api.archives-ouvertes.fr" && scope.path.startsWith("/search/?"))
    || (scope.origin === "https://eutils.ncbi.nlm.nih.gov" && /^\/entrez\/eutils\/e(?:search|summary)\.fcgi\?/u.test(scope.path))
    || (scope.origin === "https://catalog.hathitrust.org" && scope.path.startsWith("/api/volumes/brief/"))
    || (scope.origin === "https://gutendex.com" && scope.path.startsWith("/books/?"))
    || (scope.origin === "https://openlibrary.org" && scope.path.startsWith("/search.json?"))
    || (scope.origin === "https://api.datacite.org" && scope.path.startsWith("/dois?"))
    || (scope.origin === "https://en.wikisource.org" && scope.path.startsWith("/w/api.php?"))
    || (scope.origin === "https://zh.daoinfo.org" && scope.path.startsWith("/api.php?"))
    || (scope.origin === "https://www.shuge.org" && scope.path.startsWith("/wp-json/wp/v2/portfolio?"))
    || (scope.origin === "https://dataspace.hkust.edu.hk" && scope.path.startsWith("/api/search?"))
    || (scope.origin === "https://dataverse.harvard.edu" && scope.path.startsWith("/api/search?"))
    || (scope.origin === "https://dc.lib.polyu.edu.hk" && scope.path.startsWith("/catalog.json?"))
    || (scope.origin === "https://zi.tools" && scope.path.startsWith("/api/zi/"))
    || (scope.origin === "https://archive.org" && scope.path.startsWith("/advancedsearch.php?"))
    || (scope.origin === "https://dblp.org" && scope.path.startsWith("/search/publ/api?"))
    || (scope.origin === "https://doaj.org" && scope.path.startsWith("/api/search/articles/"));
}
export function isCrossrefJournalRequest(scope: Omit<SourceRequestScope, "deadlineAt">) {
  return scope.baseUrl === "https://api.crossref.org" && scope.origin === scope.baseUrl && scope.authHeader === null && scope.responseFormat === "json" &&
    Object.values(handbookJournals).some(issn => scope.path.startsWith("/journals/" + issn + "/works?"));
}
export function sourceRequestBudgets(scope: Omit<SourceRequestScope, "deadlineAt">) {
  if (scope.definitionId === "public_web" && scope.responseFormat === "webpage_html" && scope.authHeader === null) {
    return { total: PUBLIC_WEBPAGE_TOTAL_MS, idle: 12_000 };
  }
  if (isCrossrefJournalRequest(scope)) return {total:22_000,idle:17_000};
  if (isGeneralizedOpenSourceRequest(scope)) return {total:25_000,idle:18_000};
  if (scope.origin === scope.baseUrl && scope.authHeader === null && scope.responseFormat === "json" &&
    Object.values(contentdmCollections).some(c => c.origin === scope.origin && (
      scope.path.startsWith(contentdmApi+"?q=dmQuery%2F"+c.alias+"%2F") || scope.path.startsWith("/iiif/2/"+c.alias+":")
    ))) return {total:25_000,idle:23_000};
  if(scope.baseUrl===kokusho && scope.origin===kokusho && scope.authHeader===null && scope.responseFormat==="json" && /^\/biblio\/\d{9}\/manifest$/u.test(scope.path)) return {total:25_000,idle:18_000};
  if(scope.baseUrl===keioHub && scope.origin===keioHub && scope.authHeader===null && scope.responseFormat==="json" && scope.path===keioCollectionPath) return {total:25_000,idle:18_000};
  if(scope.baseUrl===scope.origin && scope.authHeader===null &&
    ((scope.origin===bavariaApi && scope.responseFormat==="json" && /^\/iiif\/presentation\/v2\/bsb\d{8}\/manifest$/u.test(scope.path)) ||
     (scope.origin===bavariaSru && scope.responseFormat==="feed_xml" && scope.path.startsWith(bavariaSruPath+"?")))) return {total:25_000,idle:18_000};
  if (scope.baseUrl===discoveryOrigin && scope.origin===discoveryOrigin && scope.authHeader===null &&
      (scope.responseFormat===undefined || scope.responseFormat==="json") && scope.path.startsWith("/API/search/v1/records?")) {
    return {total:DISCOVERY_SEARCH_TOTAL_MS,idle:15_000};
  }
  if (scope.baseUrl === toyoKansekiOrigin && scope.origin === toyoKansekiOrigin && scope.authHeader === null
    && (scope.responseFormat === undefined || scope.responseFormat === "json")
    && /^\/api\/(?:item\/[0-9]{9}|search\?q=[^&#]{1,3600}&page=1&size=[1-8])$/u.test(scope.path)) {
    return { total: TOYO_KANSEKI_TOTAL_MS, idle: 15_000 };
  }
  if (scope.responseFormat === "catalog_html" && isPublicFindingListRequest(scope)) return {total:25_000,idle:15_000};
  if (scope.responseFormat === "catalog_html" && isPalaceCatalogueRequest(scope)) return {total:PALACE_CATALOG_TOTAL_MS,idle:18_000};
  if ((scope.responseFormat === "catalog_html" && isRailwayCatalogueRequest(scope)) ||
    (scope.responseFormat === "json" && scope.authHeader === null && scope.origin === scope.baseUrl && scope.origin === "https://codh.rois.ac.jp"
      && /^\/north-china-railway\/manifest\/\d{4}-\d{6}-\d{1,6}\.json$/u.test(scope.path))) return {total:RAILWAY_CATALOG_TOTAL_MS,idle:15_000};
  if (scope.responseFormat === "feed_xml" && scope.authHeader === null && scope.baseUrl === "https://ecpo.cats.uni-heidelberg.de" && scope.origin === scope.baseUrl
    && scope.path === "/ecpo/api/mods/mods_api.php?mag_id=0") return {total:ECPO_CATALOG_TOTAL_MS,idle:15_000};
  if (scope.responseFormat === "feed_xml" && scope.authHeader === null && scope.origin === scope.baseUrl && scope.baseUrl === "https://digicoll.lib.berkeley.edu" && scope.path.startsWith("/search?")) {
    const params = new URLSearchParams(scope.path.slice(8));
    if (["EAL Chinese Rare Books","Chinese Rubbings Collection"].includes(params.get("cc") ?? "") && params.get("of")==="xm") return {total:BERKELEY_CATALOG_TOTAL_MS,idle:22_000};
  }
  if (scope.baseUrl === "https://jpsearch.go.jp" && scope.origin === scope.baseUrl && scope.authHeader === null
    && /^\/api\/item\/search\/(?:ukansai|ukobe|ukobe_s|najda)-default\?/u.test(scope.path)) return { total: JAPAN_SEARCH_TOTAL_MS, idle: 19_000 };
  if (isBodleianDataRequest(scope)) return { total:BODLEIAN_CATALOG_TOTAL_MS, idle:18_000 };
  if (scope.baseUrl === "https://dpul.princeton.edu" && scope.origin === scope.baseUrl && scope.authHeader === null
    && /^\/eastasian\/catalog(?:\.json\?|\/[A-Za-z0-9_-]{5,80}\.json$)/u.test(scope.path)) {
    return { total: PRINCETON_CATALOG_TOTAL_MS, idle: 18_000 };
  }
  if (scope.responseFormat === "feed_xml" && scope.authHeader === null && scope.baseUrl === "https://hvd.alma.exlibrisgroup.com"
    && scope.origin === scope.baseUrl && scope.path.startsWith("/view/sru/01HVD_INST?")
    && new URLSearchParams(scope.path.split("?")[1]).get("query")?.startsWith('alma.series == "Harvard')) {
    return { total: HARVARD_CATALOG_TOTAL_MS, idle: 20_000 };
  }
  if (isCbetaApiRequest(scope)) return { total: CBETA_SEARCH_TOTAL_MS, idle: 16_000 };
  if (scope.baseUrl === "https://api.ctext.org" && scope.origin === scope.baseUrl
    && scope.authHeader === null && /^\/(?:searchtexts\?title|gettextinfo\?urn)=[^&]+$/u.test(scope.path)) {
    return { total: CTEXT_CATALOG_TOTAL_MS, idle: 15_000 };
  }
  if (scope.responseFormat === "feed_xml" && scope.authHeader === null
    && scope.baseUrl === "https://ndlsearch.ndl.go.jp" && scope.origin === scope.baseUrl
    && scope.path.startsWith("/api/sru?")
    && /^dpid = "(?:ndl-dl-open|u-kyoto)" AND title = "/u.test(new URLSearchParams(scope.path.slice("/api/sru?".length)).get("query") ?? "")) {
    return { total: NDL_SEARCH_TOTAL_MS, idle: 20_000 };
  }
  return { total: 10_000, idle: 5_000 };
}

declare const approvedSourceTarget: unique symbol;
/** Only the egress WeakMap grants socket authority; a copied object grants none. */
export interface ApprovedSourceTarget extends Readonly<SourceCredentialScope> {
  readonly authHeader: SourceAuthHeader;
  readonly [approvedSourceTarget]: true;
}
export interface SourceEgressPort {
  approve(scope: SourceRequestScope, signal: AbortSignal): Promise<ApprovedSourceTarget>;
}
export interface SourceHttpsClient {
  get(target: ApprovedSourceTarget, secret: string | null, signal: AbortSignal): Promise<Buffer>;
  postJson?(target: ApprovedSourceTarget, secret: string | null, jsonBody: string, signal: AbortSignal): Promise<Buffer>;
}
export type ResearchSourceRequestErrorCode = Exclude<ResearchSourceSearchStatus, "ok" | "no_results" | "circuit_open">;
export class ResearchSourceRequestError extends Error {
  constructor(readonly code: ResearchSourceRequestErrorCode) { super(code); this.name = "ResearchSourceRequestError"; }
}
