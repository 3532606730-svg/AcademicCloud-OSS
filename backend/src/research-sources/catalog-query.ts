import { queryCapabilities } from "./query-capabilities.js";
import type { JournalIssn } from "../directory/crossref-journal-links.js";
import { journalTitlePath, parseJournalWorks } from "./crossref-journals.js";
import { buildSearchPath, exactWorkDoi, mapRecords, type SourceRecord } from "./manifest.js";
import { arxivIdListPath, arxivLookupIds } from "./arxiv-identifier.js";
import { ResearchSourceError } from "./model.js";
import { ResearchSourceRequestError, sourceRequestBudgets, type SourceEgressPort, type SourceHttpsClient, type SourceRequestScope } from "./ports.js";
import { isDiscoveryKey } from "../directory/discovery-archive-links.js";
import { enrichCatalogRecords, parseArxivAtomFeed, type GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { imperialClassics,parseImperialClassics } from "./imperial-classics.js";
import { imperialRequestPath } from "../directory/imperial-classics-links.js";
import { toyoKanseki, toyoPath, parseToyoKanseki } from "./toyo-kanseki.js";
import { snapshotCatalogue } from "./snapshot-catalogues.js";
import { parseTaipeiPalace, taipeiPalace } from "./taipei-palace.js";
import { palaceRequestPath } from "../directory/taipei-palace-links.js";
import { parseKyotoBooks } from "./kyoto-rare-books.js";
import { ndlSearchPath, parseNdlSearch } from "./ndl-digital-open.js";
import type { FederatedSourceStatus } from "./federated-search.js";
import { parseSourceJson } from "./runtime.js";
import { cbetaSearchPath, parseCbetaRecords, type CbetaSearchMode } from "./cbeta.js";
import { ctextSearchPath, parseCtextRecords } from "./ctext.js";
import { isJapanSearchScope } from "../directory/japan-search-links.js";
import { publicFindingList } from "./public-finding-lists.js";
import { berkeleyCollection, berkeleyPath, parseBerkeley } from "./berkeley.js";
import { northChinaRailway, railwayRequest, parseRailway } from "./north-china-railway.js";
import { ecpoPeriodicals, searchEcpoPublications } from "./heidelberg-ecpo.js";
import { japanSearchPath, parseJapanSearch } from "./japan-search.js";
import { bodleianChinese, bodleianRequest, parseBodleian } from "./bodleian-chinese.js";
import { parsePrincetonBooks, princetonBooks, princetonSearchPath } from "./princeton-chinese-books.js";
import { harvardCollection, harvardTitlePath, parseHarvardRecords } from "./harvard-yenching.js";
import { isUnmatchedIdentifierOpenSourceQuery, searchPubMedEutils } from "./open-scholarly-apis.js";

export async function queryCatalogEntry(
  egress: SourceEgressPort,
  client: SourceHttpsClient,
  clock: () => number,
  accountId: string,
  entry: GlobalDatabaseCatalogEntry,
  query: string,
  maxResults: number,
  signal: AbortSignal,
  cbetaMode: CbetaSearchMode = "fulltext",
  journalIssn?: JournalIssn,
  dynamicFindingList?: ReturnType<typeof publicFindingList>,
): Promise<{ status: FederatedSourceStatus; records: SourceRecord[] }> {
  const started = clock();
  const capabilities = queryCapabilities(entry,cbetaMode,journalIssn);
  const arxivIds = entry.key === "arxiv_preprints" ? arxivLookupIds(query, maxResults) : null;
  const findingList = dynamicFindingList ?? publicFindingList(entry.key);
  const berkeley = berkeleyCollection(entry.key);
  const railway = entry.key === northChinaRailway.key ? railwayRequest(query) : null;
  const ecpo = entry.key === ecpoPeriodicals.key;
  const japan = isJapanSearchScope(entry.key) ? entry.key : null;
  const bodleian = entry.key === bodleianChinese.key ? bodleianRequest(query) : null;
  const transport=findingList?.transport?.(query);
  const baseUrl = transport?.baseUrl ?? bodleian?.baseUrl ?? entry.manifest.baseUrl;
  const origin = new URL(baseUrl).origin;
  const imperial = entry.key === imperialClassics.key;
  const toyo = entry.key === toyoKanseki.key;
  const palace = entry.key === taipeiPalace.key;
  const kyoto = entry.key === "kyoto_chinese_rare_books";
  const princeton = entry.key === princetonBooks.key;
  const harvard = harvardCollection(entry.key);
  if (entry.authModel === "institutional_or_key") {
    return {
      status: {
        key: entry.key, label: entry.nativeName, origin, provenanceTier: entry.provenanceTier,
        status: "auth_required", recordCount: 0, total: null, durationMs: 0,
        authGuidance: entry.authGuidance, capabilities,
      },
      records: [],
    };
  }
  try {
    const snapshotSearch = snapshotCatalogue(entry.key,query);
    if (snapshotSearch) {
      signal.throwIfAborted();
      const { records, total } = await snapshotSearch(query, maxResults, `catalog_${entry.key}`);
      signal.throwIfAborted();
      return { records, status:{key:entry.key, label:entry.nativeName, origin, provenanceTier:entry.provenanceTier,
        status:records.length ? "ok" : "no_results", total, recordCount:records.length, durationMs:Math.max(0,Math.round(clock()-started)),
        authGuidance:entry.authGuidance, capabilities} };
    }
    if (isUnmatchedIdentifierOpenSourceQuery(entry.key, query)) {
      return {
        records: [],
        status: {
          key: entry.key, label: entry.nativeName, origin, provenanceTier: entry.provenanceTier,
          status: "no_results", total: 0, recordCount: 0, durationMs: Math.max(0, Math.round(clock() - started)),
          authGuidance: entry.authGuidance, capabilities,
        },
      };
    }
    if (entry.key === "pubmed_eutils") {
      const pubmed = await searchPubMedEutils(egress, client, clock, accountId, query, maxResults, signal, `catalog_${entry.key}`);
      return {
        records: pubmed.records,
        status: {
          key: entry.key, label: entry.nativeName, origin, provenanceTier: entry.provenanceTier,
          status: pubmed.records.length ? "ok" : "no_results", total: pubmed.total, recordCount: pubmed.records.length,
          durationMs: Math.max(0, Math.round(clock() - started)), authGuidance: entry.authGuidance, capabilities,
        },
      };
    }
    const doi = journalIssn ? null : exactWorkDoi(entry.key, query);
    const searchPath = buildSearchPath(entry.manifest, query, 0, doi);
    const path = journalIssn ? journalTitlePath(journalIssn, query, maxResults) : findingList ? findingList.path(query) : imperial ? imperialRequestPath(query) : toyo ? toyoPath(query,maxResults) : palace ? palaceRequestPath(query) : kyoto ? ndlSearchPath(searchPath, "u-kyoto") : railway ? railway.path : berkeley ? berkeleyPath(berkeley, query, maxResults) : japan ? japanSearchPath(japan, query, maxResults) : bodleian ? bodleian.path : princeton ? princetonSearchPath(query, maxResults) : harvard ? harvardTitlePath(harvard, query, maxResults) : entry.key === "ndl_digital_open" ? ndlSearchPath(searchPath)
      : arxivIds ? arxivIdListPath(arxivIds)
      : entry.key === "ctext_catalog" ? ctextSearchPath(query)
      : entry.key === "cbeta_canon" ? cbetaSearchPath(cbetaMode, query, Math.min(entry.manifest.search.pageSize, maxResults)) : searchPath;
    const request: Omit<SourceRequestScope, "deadlineAt"> = {
      accountId,
      sourceAccountId: `catalog_${entry.key}`,
      sourceAccountRevision: 1,
      definitionId: `catalog_${entry.key}`,
      definitionRevision: 1,
      credentialRevision: 0,
      origin,
      baseUrl,
      path,
      authHeader: null,
      responseFormat: transport?.responseFormat ?? (findingList || imperial || palace ? "catalog_html" : railway?.responseFormat ?? (entry.wireFormat === "feed_xml" ? "feed_xml" : "json")),
    };
    const deadlineAt = clock() + sourceRequestBudgets(request).total;
    const target = await egress.approve({ ...request, deadlineAt }, signal);
    const body = await client.get(target, null, signal);
    let mapped: { records: SourceRecord[]; total: number | null };
    if (journalIssn) {
      mapped = parseJournalWorks(entry.manifest, parseSourceJson(body), journalIssn, `catalog_${entry.key}`);
    } else if (findingList) {
      mapped = findingList.search(body,query,maxResults,`catalog_${entry.key}`);
    } else if (imperial) {
      mapped = parseImperialClassics(body,query,maxResults,`catalog_${entry.key}`);
    } else if (toyo) {
      mapped = parseToyoKanseki(parseSourceJson(body),path,`catalog_${entry.key}`);
    } else if (palace) {
      mapped = parseTaipeiPalace(body,query,maxResults,`catalog_${entry.key}`);
    } else if (kyoto) {
      mapped = parseKyotoBooks(body, `catalog_${entry.key}`);
    } else if (railway) {
      mapped = parseRailway(body,query,maxResults,`catalog_${entry.key}`);
    } else if (ecpo) {
      mapped = searchEcpoPublications(body,query,maxResults,`catalog_${entry.key}`);
    } else if (berkeley) {
      mapped = parseBerkeley(body, berkeley, maxResults, `catalog_${entry.key}`);
    } else if (japan) {
      mapped = parseJapanSearch(parseSourceJson(body), japan, `catalog_${entry.key}`);
    } else if (bodleian) {
      mapped = parseBodleian(parseSourceJson(body), query, `catalog_${entry.key}`);
    } else if (princeton) {
      mapped = parsePrincetonBooks(parseSourceJson(body), path, `catalog_${entry.key}`);
    } else if (harvard) {
      mapped = parseHarvardRecords(body, harvard, `catalog_${entry.key}`);
    } else if (entry.key === "ndl_digital_open") {
      mapped = parseNdlSearch(body, `catalog_${entry.key}`);
    } else if (entry.key === "ctext_catalog") {
      mapped = parseCtextRecords(parseSourceJson(body), `catalog_${entry.key}`, path);
    } else if (entry.key === "cbeta_canon") {
      mapped = parseCbetaRecords(parseSourceJson(body), `catalog_${entry.key}`, path);
    } else if (entry.wireFormat === "feed_xml") {
      mapped = parseArxivAtomFeed(body, `catalog_${entry.key}`, arxivIds);
    } else {
      const json = parseSourceJson(body);
      const page = mapRecords(entry.manifest, json, `catalog_${entry.key}`, doi);
      mapped = { ...page, records: enrichCatalogRecords(entry.key, json, page.records) };
    }
    const sliced = mapped.records.slice(0, maxResults);
    return {
      status: {
        key: entry.key, label: entry.nativeName, origin, provenanceTier: entry.provenanceTier,
        status: sliced.length ? "ok" : "no_results",
        recordCount: sliced.length, total: mapped.total, durationMs: Math.max(0, Math.round(clock() - started)),
        ...(entry.key === "uk_hansard_historic" || isDiscoveryKey(entry.key) || findingList || imperial || toyo || palace || kyoto || railway || ecpo || berkeley || japan || bodleian || princeton || harvard || entry.key === "ndl_digital_open" || entry.key === "cbeta_canon" || entry.key === "ctext_catalog" ? { authGuidance: entry.authGuidance } : {}),
        ...(entry.key === "cbeta_canon" ? { cbetaSearchMode: cbetaMode } : {}),
        capabilities,
      },
      records: sliced,
    };
  } catch (error) {
    const code = error instanceof ResearchSourceRequestError ? error.code
      : error instanceof ResearchSourceError && error.path === "/results/items" ? "invalid_response" : "unavailable";
    return {
      status: {
        key: entry.key, label: entry.nativeName, origin, provenanceTier: entry.provenanceTier,
        status: (entry.key === "cbeta_canon" || entry.key === "ctext_catalog") && code === "auth_failed" ? "auth_required" : code,
        ...(entry.key === "ctext_catalog" ? { authGuidance: entry.authGuidance } : {}),
        ...(entry.key === "cbeta_canon" ? { authGuidance: entry.authGuidance, cbetaSearchMode: cbetaMode } : {}),
        recordCount: 0, total: null, durationMs: Math.max(0, Math.round(clock() - started)),
        capabilities,
      },
      records: [],
    };
  }
}
