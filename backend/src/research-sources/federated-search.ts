import { queryCapabilities } from "./query-capabilities.js";
import { matchesCatalogDefinition } from "./catalog-identity.js";
import { arxivArticleId, arxivLookupIds } from "./arxiv-identifier.js";
import type { SourceRecord } from "./manifest.js";
import { ResearchSourceError } from "./model.js";
import { checkFederatedAccess, federatedAccessRevision } from "./federated-authority.js";
import type { SourceEgressPort, SourceHttpsClient } from "./ports.js";
import { imperialClassics } from "./imperial-classics.js";
import { toyoKanseki } from "./toyo-kanseki.js";
import { jacarCatalog } from "./jacar-catalog.js";
import { berlinSinica } from "./berlin-sinica.js";
import { nclRubbings } from "./ncl-rubbings.js";
import { taipeiPalace } from "./taipei-palace.js";
import { isCtextUrn } from "./ctext.js";
import { isJapanSearchScope } from "../directory/japan-search-links.js";
import { isDiscoveryKey } from "../directory/discovery-archive-links.js";
import { bnfPelliotKey } from "../directory/bnf-pelliot-links.js";
import { tohoBooksKey, tohoIdentity } from "../directory/kyoto-toho-links.js";
import { publicFindingList } from "./public-finding-lists.js";
import { berkeleyCollection } from "./berkeley.js";
import { northChinaRailway } from "./north-china-railway.js";
import { ecpoPeriodicals } from "./heidelberg-ecpo.js";
import { bodleianChinese } from "./bodleian-chinese.js";
import { princetonBooks } from "./princeton-chinese-books.js";
import { harvardCollection } from "./harvard-yenching.js";
import { type CbetaSearchMode } from "./cbeta.js";
import { queryCatalogEntry } from "./catalog-query.js";
import type { ResearchSourcesService } from "./service.js";
import {
  findGlobalAcademicDatabase,
  GLOBAL_ACADEMIC_DATABASE_CATALOG,
  type DatabaseCapabilityMatrix,
  type GlobalDatabaseCatalogEntry,
  type ReadingDepth,
} from "./global-catalog.js";
import { PublicWebService, type PublicWebSearchResultItem } from "./public-web.js";
import type { SharedSourceManifestService } from "./shared-manifests.js";

import { handbookJournals, type JournalIssn } from "../directory/crossref-journal-links.js";
import { federatedDefaults, isCjkQuery, MAX_FEDERATED_DATABASES } from "./federated-defaults.js";

export interface FederatedSearchInput {
  readonly query: string;
  readonly journalIssn?: JournalIssn;
  readonly cbetaSearchMode?: CbetaSearchMode;
  readonly databaseKeys?: readonly string[];
  readonly includeConfiguredSources?: boolean;
  readonly includePublicWeb?: boolean;
  readonly maxResultsPerSource?: number;
}

export interface FederatedMatchedSource {
  readonly key: string;
  readonly label: string;
  readonly nativeId: string;
  readonly url: string | null;
  readonly readingDepth: ReadingDepth;
  readonly revisionDate?: string;
  readonly documentHandle?: string;
  readonly originalConditions?: SourceRecord["originalConditions"];
}

export interface FederatedAcademicRecord {
  readonly isbns?: readonly string[];
  readonly dedupKey: string;
  readonly provenanceTier: "academic_database";
  readonly title: string;
  readonly creators: readonly string[];
  readonly date: string | null;
  readonly container: string | null;
  readonly doi: string | null;
  readonly url: string | null;
  readonly abstractOrSnippet: string | null;
  readonly excerptSource?: { key: string; nativeId: string; kind: "abstract" | "snippet" };
  readonly readingDepth: ReadingDepth;
  readonly relevanceScore: number;
  readonly matchedSources: readonly FederatedMatchedSource[];
}

export interface FederatedSourceStatus {
  readonly accessRevision?: string;
  readonly cbetaSearchMode?: CbetaSearchMode;
  readonly key: string;
  readonly label: string;
  readonly origin: string;
  readonly provenanceTier: "academic_database" | "public_web";
  readonly status: "ok" | "no_results" | "auth_required" | "auth_failed" | "rate_limited" | "unavailable" | "timeout" | "invalid_response" | "egress_denied" | "circuit_open" | "cancelled";
  readonly recordCount: number;
  readonly total: number | null;
  readonly durationMs: number;
  readonly authGuidance?: string;
  readonly capabilities?: DatabaseCapabilityMatrix;
}

export interface FederatedSearchResponse {
  readonly query: string;
  readonly retrievedAt: string;
  readonly provenanceSummary: {
    readonly academicDatabaseHits: number;
    readonly deduplicatedAcademicWorks: number;
    readonly publicWebHits: number;
    readonly sourcesQueried: number;
    readonly sourcesSucceeded: number;
  };
  readonly academicDatabaseResults: readonly FederatedAcademicRecord[];
  readonly publicWebResults: readonly PublicWebSearchResultItem[];
  readonly sourceStatuses: readonly FederatedSourceStatus[];
}

const DEPTH_RANK: Record<ReadingDepth, number> = {
  fulltext: 5,
  iiif_manifest: 4,
  abstract: 3,
  snippet: 2,
  webpage_text: 2,
  bibliographic_metadata: 1,
};

function inferReadingDepth(record: SourceRecord): ReadingDepth {
  if (record.originalConditions?.iiifPage) return "iiif_manifest";
  // A full-text or IIIF handle grants a subsequent read; it does not attest to one.
  if (record.snippet) return record.excerptKind ?? "snippet";
  return "bibliographic_metadata";
}

function normalizeTitleKey(title: string): string {
  return title.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, "").slice(0, 120);
}

function dedupKeyFor(record: SourceRecord, retainPreprintVersion: boolean): string {
  const arxiv = /^https?:\/\/arxiv\.org\/abs\//iu.test(record.nativeId) && arxivArticleId(record.nativeId);
  if (retainPreprintVersion && arxiv) return `arxiv:${arxiv}`;
  if (record.doi) return `doi:${record.doi.toLowerCase()}`;
  if (record.isbns?.length) return `isbn:${record.isbns.find(isbn => isbn.length === 13) ?? record.isbns[0]}`;
  if (arxiv) return `arxiv:${arxiv}`;
  const year = record.date?.slice(0, 4) ?? "";
  return `title:${normalizeTitleKey(record.title)}:${year}`;
}

function scoreRecord(query: string, title: string, snippet: string | null, sourceCount: number, hasDoi: boolean): number {
  const terms = query.toLowerCase().normalize("NFKC").split(/[\s,;:，；：]+/u).filter((t) => t.length >= 2).slice(0, 12);
  const hayTitle = title.toLowerCase().normalize("NFKC");
  const haySnippet = (snippet ?? "").toLowerCase().normalize("NFKC");
  let score = sourceCount * 15 + (hasDoi ? 6 : 0) + (snippet ? 5 : 0);
  if (hayTitle.includes(query.toLowerCase().normalize("NFKC"))) score += 30;
  for (const term of terms) {
    if (hayTitle.includes(term)) score += 12;
    else if (haySnippet.includes(term)) score += 4;
  }
  return score;
}

export class FederatedAcademicSearchService {
  readonly publicWeb: PublicWebService;

  constructor(
    private readonly researchSources: Pick<ResearchSourcesService, "settings" | "search">,
    private readonly egress: SourceEgressPort,
    private readonly client: SourceHttpsClient,
    private readonly now: () => Date = () => new Date(),
    private readonly clock: () => number = Date.now,
    private readonly sharedManifests?: SharedSourceManifestService,
  ) {
    this.publicWeb = new PublicWebService(egress, client, now, clock);
  }

  async search(accountId: string, input: FederatedSearchInput, signal: AbortSignal): Promise<FederatedSearchResponse> {
    const trimmed = typeof input.query === "string" ? input.query.trim() : "";
    const q = isCtextUrn(trimmed) ? trimmed : trimmed.normalize("NFC");
    if (!q || q.length > 300 || /[\u0000-\u001f\u007f-\u009f]/u.test(q)) {
      throw new ResearchSourceError("invalid_input", "/query");
    }
    const maxPerSource = input.maxResultsPerSource ?? 8;
    if (!Number.isSafeInteger(maxPerSource) || maxPerSource < 1 || maxPerSource > 20) {
      throw new ResearchSourceError("invalid_input", "/maxResultsPerSource");
    }
    if (input.journalIssn !== undefined && (!Object.values(handbookJournals).includes(input.journalIssn) ||
        input.databaseKeys?.length !== 1 || input.databaseKeys[0] !== "crossref_works" ||
        input.includeConfiguredSources !== false || input.includePublicWeb)) throw new ResearchSourceError("invalid_input", "/journalIssn");
    const isCjk = isCjkQuery(q);
    const cbetaMode = input.cbetaSearchMode ?? "fulltext";
    if (input.cbetaSearchMode !== undefined && (!["catalog", "fulltext"].includes(cbetaMode)
      || !input.databaseKeys?.includes("cbeta_canon") || cbetaMode === "catalog" && [...q].length > 40)) {
      throw new ResearchSourceError("invalid_input", "/cbetaSearchMode");
    }

    let selectedEntries: GlobalDatabaseCatalogEntry[];
    if (input.databaseKeys !== undefined) {
      const keys = input.databaseKeys;
      if (!Array.isArray(keys) || !keys.length || keys.length > MAX_FEDERATED_DATABASES || new Set(keys).size !== keys.length) {
        throw new ResearchSourceError("invalid_input", "/databaseKeys");
      }
      selectedEntries = keys.map((key) => {
        const entry = findGlobalAcademicDatabase(key) ?? this.sharedManifests?.findCatalogEntry(key);
        if (!entry) throw new ResearchSourceError("invalid_input", "/databaseKeys");
        return entry;
      });
    } else {
      selectedEntries = federatedDefaults(GLOBAL_ACADEMIC_DATABASE_CATALOG, isCjk);
    }

    const configuredKeys = new Set<string>();
    const configuredAccountIds: string[] = [];
    const configuredLabels = new Map<string, { label: string; origin: string; entry: GlobalDatabaseCatalogEntry | null; hasCredential:boolean; accessRevision: string }>();
    if (input.includeConfiguredSources !== false) {
      const snapshot = this.researchSources.settings(accountId);
      const defMap = new Map(snapshot.definitions.filter((d) => d.archivedAt === null).map((d) => [d.id, d]));
      for (const acc of snapshot.accounts) {
        const def = defMap.get(acc.definitionId);
        if (!acc.enabled || acc.archivedAt !== null || !def || def.manifest.licence.aiProcessing !== "allowed") continue;
        if (acc.credentialStatus !== "none" && acc.credentialStatus !== "configured") continue;
        const allEntries = this.sharedManifests ? [...GLOBAL_ACADEMIC_DATABASE_CATALOG, ...this.sharedManifests.listActiveCatalogEntries()] : GLOBAL_ACADEMIC_DATABASE_CATALOG;
        const entry = allEntries.find(candidate => matchesCatalogDefinition(candidate, def.manifest)) ?? null;
        if (input.databaseKeys && (!entry || !selectedEntries.some((s) => s.key === entry.key))) continue;
        configuredAccountIds.push(acc.id);
        if (entry) configuredKeys.add(entry.key);
        configuredLabels.set(acc.id, { label: acc.label, origin: def.origin, entry, hasCredential:acc.credentialStatus==="configured" && def.manifest.search.auth.kind==="header",
          accessRevision: federatedAccessRevision(accountId, acc, def) });
        if (configuredAccountIds.length === MAX_FEDERATED_DATABASES) break;
      }
    }

    const catalogToRun = selectedEntries.filter((entry) => !configuredKeys.has(entry.key));

    const configuredPromise = configuredAccountIds.length
      ? this.researchSources.search(accountId, { query: q, accountIds: configuredAccountIds }, signal, cbetaMode)
      : Promise.resolve({ results: [] });

    const catalogPromises = catalogToRun.map((entry) => queryCatalogEntry(
      this.egress, this.client, this.clock, accountId, entry, q, maxPerSource, signal, cbetaMode, input.journalIssn,
      this.sharedManifests?.findingListFor(entry.key) ?? undefined,
    ));
    const webPromise = input.includePublicWeb
      ? this.publicWeb.searchWeb(accountId, { query: q, maxResults: 6, language: isCjk ? "zh" : "en" }, signal)
      : Promise.resolve(null);

    const [configuredRes, catalogResults, webRes] = await Promise.all([configuredPromise, Promise.all(catalogPromises), webPromise]);

    const sourceStatuses: FederatedSourceStatus[] = [];
    const merged = new Map<string, {
      title: string; creators: string[]; date: string | null; container: string | null;
      doi: string | null; url: string | null; abstractOrSnippet: string | null;
      excerptSource?: NonNullable<FederatedAcademicRecord["excerptSource"]>;
      readingDepth: ReadingDepth; matchedSources: FederatedMatchedSource[]; isbns?: readonly string[];
    }>();
    let rawAcademicHits = 0;
    const pinnedPreprints = arxivLookupIds(q, maxPerSource)?.some(id => /v\d+$/u.test(id)) === true;

    const ingest = (key: string, label: string, entry: GlobalDatabaseCatalogEntry | null, records: readonly SourceRecord[]) => {
      const list = entry && publicFindingList(entry.key);
      for (const [index, rec] of records.slice(0, maxPerSource).entries()) {
        rawAcademicHits++;
        const dKey = entry?.key === "internet_archive_items" ? `internet_archive:${rec.nativeId}`
          : entry?.key === "ctext_catalog" ? (rec.nativeId ? `ctext:${rec.nativeId}` : `ctext:unlocated:${rec.sourceAccountId}:${index}`)
          : entry?.key === imperialClassics.key ? `imperial-classics:${rec.nativeId}`
          : entry?.key === toyoKanseki.key ? `toyo-kanseki:${rec.nativeId}`
          : entry?.key === jacarCatalog.key ? `jacar:${rec.nativeId}`
          : entry?.key === berlinSinica.key ? `berlin-sinica:${rec.nativeId}`
          : entry?.key === nclRubbings.key ? `ncl-rubbing:${rec.nativeId}`
          : entry?.key === taipeiPalace.key ? `taipei-palace:${rec.nativeId}`
          : entry?.key === "kyoto_chinese_rare_books" ? `kyoto-rmda:${rec.nativeId}`
          : entry?.key === "ndl_digital_open" ? `ndl:${rec.nativeId}`
          : entry?.key === "us_frus_documents" ? `us-frus:${rec.nativeId}`
          : entry?.key === "uk_hansard_historic" ? `uk-hansard:${rec.nativeId}`
          : isDiscoveryKey(entry?.key) ? `uk-tna:${rec.nativeId}`
          : entry?.key === "kanripo_classics" ? `kanripo:${rec.nativeId}`
          : entry?.key === bnfPelliotKey ? `bnf-pelliot:${rec.nativeId}`
          : entry?.key === tohoBooksKey ? `kyoto-toho:${tohoIdentity(rec.nativeId)?.book ?? rec.nativeId}`
          : list ? (list.useStandardDedup ? dedupKeyFor(rec, false) : `${list.namespace}:${rec.nativeId}`)
          : entry && berkeleyCollection(entry.key) ? `berkeley:${rec.nativeId}`
          : entry?.key === northChinaRailway.key ? `north-china-railway:${rec.nativeId}`
          : entry?.key === ecpoPeriodicals.key ? `ecpo:${rec.nativeId}`
          : entry && isJapanSearchScope(entry.key) ? `japan-search:${rec.nativeId}`
          : entry?.key === bodleianChinese.key ? rec.nativeId
          : entry?.key === princetonBooks.key ? `princeton:${rec.nativeId}`
          : entry && harvardCollection(entry.key) ? `harvard-alma:${rec.nativeId}`
          : entry?.key === "cbeta_canon" ? `cbeta:${rec.nativeId}` : dedupKeyFor(rec, pinnedPreprints && entry?.key === "arxiv_preprints");
        const depth = inferReadingDepth(rec);
        const kind = rec.excerptKind ?? "snippet";
        const excerptSource = { key, nativeId: rec.nativeId, kind };
        const matchInfo: FederatedMatchedSource = {
          key, label, nativeId: rec.nativeId, url: rec.url, readingDepth: depth,
          ...(rec.revisionDate ? { revisionDate: rec.revisionDate } : {}),
          ...(rec.document ? { documentHandle: rec.document.handle } : {}),
          ...(rec.originalConditions ? { originalConditions: rec.originalConditions } : {}),
        };
        const existing = merged.get(dKey);
        if (!existing) {
          merged.set(dKey, {
            title: rec.title, creators: [...rec.creators], date: rec.date, container: rec.container,
            doi: rec.doi, url: rec.url, abstractOrSnippet: rec.snippet, readingDepth: depth, matchedSources: [matchInfo],
            ...(rec.snippet ? { excerptSource } : {}),
            ...(rec.isbns?.length ? { isbns: rec.isbns } : {}),
          });
        } else {
          if (!existing.matchedSources.some((m) => m.key === key && m.nativeId === rec.nativeId)) existing.matchedSources.push(matchInfo);
          if (!existing.doi && rec.doi) existing.doi = rec.doi;
          if (!existing.url && rec.url) existing.url = rec.url;
          if (!existing.date && rec.date) existing.date = rec.date;
          if (!existing.container && rec.container) existing.container = rec.container;
          if (rec.creators.length > existing.creators.length) existing.creators = [...rec.creators];
          if (rec.snippet && (!existing.excerptSource ||
            DEPTH_RANK[kind] > DEPTH_RANK[existing.excerptSource.kind] ||
            (kind === existing.excerptSource.kind && rec.snippet.length > (existing.abstractOrSnippet?.length ?? 0)))) {
            existing.abstractOrSnippet = rec.snippet;
            existing.excerptSource = excerptSource;
          }
          if (DEPTH_RANK[depth] > DEPTH_RANK[existing.readingDepth]) existing.readingDepth = depth;
        }
      }
    };

    for (const item of configuredRes.results) {
      const meta = configuredLabels.get(item.accountId);
      if (!meta) throw new ResearchSourceError("concurrent_change");
      const label = meta.label;
      const origin = meta.origin;
      const catalogMatch = meta?.entry ?? null;
      sourceStatuses.push({
        key: catalogMatch?.key ?? item.accountId, label, origin, provenanceTier: "academic_database", accessRevision: meta.accessRevision,
        status: (catalogMatch?.key === "cbeta_canon" || catalogMatch?.key === "ctext_catalog") && item.status === "auth_failed" && !meta?.hasCredential ? "auth_required" : item.status,
        recordCount: item.records.length, total: item.total, durationMs: item.durationMs,
        ...(catalogMatch ? { capabilities: queryCapabilities(catalogMatch,cbetaMode,input.journalIssn) } : {}),
        ...(catalogMatch && (catalogMatch.key === "kanripo_classics" || catalogMatch.key === "us_frus_documents" || catalogMatch.key === "uk_hansard_historic" || isDiscoveryKey(catalogMatch.key) || catalogMatch.key === bnfPelliotKey || catalogMatch.key === tohoBooksKey || publicFindingList(catalogMatch.key) || catalogMatch.key === "pubmed_eutils" || catalogMatch.key === imperialClassics.key || catalogMatch.key === jacarCatalog.key || catalogMatch.key === berlinSinica.key || catalogMatch.key === nclRubbings.key || catalogMatch.key === taipeiPalace.key || catalogMatch.key === northChinaRailway.key || catalogMatch.key === ecpoPeriodicals.key || berkeleyCollection(catalogMatch.key) || isJapanSearchScope(catalogMatch.key) || catalogMatch.key === bodleianChinese.key || catalogMatch.key === princetonBooks.key || harvardCollection(catalogMatch.key) || [toyoKanseki.key,"kyoto_chinese_rare_books","ndl_digital_open","cbeta_canon","ctext_catalog"].includes(catalogMatch.key)) ? { authGuidance: catalogMatch.authGuidance } : {}),
        ...(catalogMatch?.key === "cbeta_canon" ? { cbetaSearchMode: cbetaMode } : {}),
      });
      if (item.status === "ok") ingest(catalogMatch?.key ?? item.accountId, label, catalogMatch, item.records);
    }

    for (const cat of catalogResults) {
      sourceStatuses.push(cat.status);
      const entry = findGlobalAcademicDatabase(cat.status.key);
      if (cat.status.status === "ok") ingest(cat.status.key, cat.status.label, entry, cat.records);
    }

    const publicWebResults: PublicWebSearchResultItem[] = [];
    if (webRes) {
      sourceStatuses.push({
        key: "public_web_search", label: `Public Web (${webRes.provider})`, origin: "public_web",
        provenanceTier: "public_web", status: webRes.status, recordCount: webRes.results.length, total: webRes.results.length, durationMs: 0,
      });
      publicWebResults.push(...webRes.results);
    }

    const academicDatabaseResults: FederatedAcademicRecord[] = [...merged.entries()]
      .map(([dedupKey, item]) => ({
        dedupKey,
        provenanceTier: "academic_database" as const,
        title: item.title,
        ...(item.isbns ? { isbns: item.isbns } : {}),
        creators: item.creators,
        date: item.date,
        container: item.container,
        doi: item.doi,
        url: item.url,
        abstractOrSnippet: item.abstractOrSnippet,
        ...(item.excerptSource ? { excerptSource: item.excerptSource } : {}),
        readingDepth: item.readingDepth,
        relevanceScore: scoreRecord(q, item.title, item.abstractOrSnippet, item.matchedSources.length, item.doi !== null),
        matchedSources: item.matchedSources,
      }))
      .sort((a, b) => b.relevanceScore - a.relevanceScore)
      .slice(0, 40);

    checkFederatedAccess(accountId, [...configuredLabels.values()].map(source => source.accessRevision), () => this.researchSources.settings(accountId));
    return {
      query: q,
      retrievedAt: this.now().toISOString(),
      provenanceSummary: {
        academicDatabaseHits: rawAcademicHits,
        deduplicatedAcademicWorks: academicDatabaseResults.length,
        publicWebHits: publicWebResults.length,
        sourcesQueried: sourceStatuses.length,
        sourcesSucceeded: sourceStatuses.filter((s) => s.status === "ok" || s.status === "no_results").length,
      },
      academicDatabaseResults,
      publicWebResults,
      sourceStatuses,
    };
  }
}
