import { randomUUID } from "node:crypto";
import type { Persistence } from "../persistence/contracts.js";
import { AiConnectionError } from "../ai-gateway/connection-ports.js";
import { AiOperationAdmission } from "../ai-gateway/operation-admission.js";
import { buildSearchPath, exactWorkDoi, mapRecords, resolvePointer, validateSourceManifest, type SourceManifestV1, type SourceRecord } from "./manifest.js";
import { RESEARCH_SOURCE_ACCOUNT_LIMIT, ResearchSourceError, type ResearchSourceAccountRecord, type ResearchSourceDefinitionRecord,
  type ResearchSourceRepository, type ResearchSourceSearchStatus, type SourceCredentialScope, type SourceCredentialVault } from "./model.js";
import { reviewedHansardId } from "./hansard.js";
import { isDiscoveryKey } from "../directory/discovery-archive-links.js";
import { DISCOVERY_SEARCH_TOTAL_MS, TOYO_KANSEKI_TOTAL_MS, PALACE_CATALOG_TOTAL_MS, RAILWAY_CATALOG_TOTAL_MS, ECPO_CATALOG_TOTAL_MS, BERKELEY_CATALOG_TOTAL_MS, JAPAN_SEARCH_TOTAL_MS, CBETA_SEARCH_TOTAL_MS, CTEXT_CATALOG_TOTAL_MS, HARVARD_CATALOG_TOTAL_MS, BODLEIAN_CATALOG_TOTAL_MS, PRINCETON_CATALOG_TOTAL_MS, NDL_SEARCH_TOTAL_MS, ResearchSourceRequestError, type ApprovedSourceTarget, type SourceAuthHeader, type SourceEgressPort, type SourceHttpsClient,
  type SourceRequestScope } from "./ports.js";
import type { ResearchSourceSearchInput, ResearchSourceSearchResponse, ResearchSourceSearchResult, ResearchSourceTestInput } from "./public-contracts.js";
import type { ResearchSourceDocumentAuthority, ResearchSourceDocumentInput, ResearchSourceDocumentResponse } from "./public-contracts.js";
import {
  DOCUMENT_HANDLE_TTL_MS,
  DOCUMENT_WINDOW,
  MAX_DOCUMENT_WINDOW,
  locItemId,
  officialDocumentPath,
  officialDocumentProvider,
  officialDocumentResponseFormat,
  parseOfficialDocument,
  pmcid,
  supportsOfficialDocuments,
} from "./official-documents.js";
import { enrichCatalogRecords, GLOBAL_ACADEMIC_DATABASE_CATALOG, parseArxivAtomFeed } from "./global-catalog.js";
import { arxivIdListPath, arxivLookupIds } from "./arxiv-identifier.js";
import { matchesCatalogDefinition } from "./catalog-identity.js";

import { isImperialManifest,parseImperialClassics } from "./imperial-classics.js";
import { imperialRequestPath } from "../directory/imperial-classics-links.js";
import { isToyoManifest, toyoPath, parseToyoKanseki } from "./toyo-kanseki.js";
import { snapshotCatalogue } from "./snapshot-catalogues.js";
import { isTaipeiPalaceManifest, parseTaipeiPalace } from "./taipei-palace.js";
import { palaceRequestPath } from "../directory/taipei-palace-links.js";
import { isKyotoBooksManifest, parseKyotoBooks } from "./kyoto-rare-books.js";
import { isNdlOpenManifest, ndlSearchPath, parseNdlSearch } from "./ndl-digital-open.js";
import { ctextSearchPath, isCtextManifest, isCtextUrn, parseCtextRecords } from "./ctext.js";
import { berkeleyManifest, berkeleyPath, parseBerkeley } from "./berkeley.js";
import { isNorthChinaManifest, railwayRequest, parseRailway } from "./north-china-railway.js";
import { publicFindingList } from "./public-finding-lists.js";
import { isEcpoManifest, searchEcpoPublications } from "./heidelberg-ecpo.js";
import { japanSearchManifest, japanSearchPath, parseJapanSearch } from "./japan-search.js";
import { bodleianRequest, isBodleianManifest, parseBodleian } from "./bodleian-chinese.js";
import { isPrincetonManifest, parsePrincetonBooks, princetonSearchPath } from "./princeton-chinese-books.js";
import { harvardManifestCollection, harvardTitlePath, parseHarvardRecords } from "./harvard-yenching.js";
import { cbetaSearchPath, isCbetaManifest, parseCbetaRecords, type CbetaSearchMode } from "./cbeta.js";
import { isUnmatchedIdentifierOpenSourceQuery, searchPubMedEutils } from "./open-scholarly-apis.js";
import { parseSourceJson } from "./source-json.js";
export { parseSourceJson };

const DEADLINE_MS = 10_000;
const BREAKER_MS = 60_000;
const failureStatuses: readonly ResearchSourceSearchStatus[] = ["unavailable", "timeout", "invalid_response"];
interface SearchSource {
  account: ResearchSourceAccountRecord;
  definition: ResearchSourceDefinitionRecord;
  manifest: SourceManifestV1;
  scope: SourceCredentialScope;
  authHeader: SourceAuthHeader;
  handle: string | null;
  needsCredential: boolean;
}
interface SearchOutcome { startedAt: string; result: ResearchSourceSearchResult; documentIds: Set<string> }
interface DocumentGrant { source: SearchSource; authority: ResearchSourceDocumentAuthority; expires: number }

function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(value)) throw new ResearchSourceError("invalid_input");
  return value;
}
function exact(input: unknown, required: readonly string[], optional: readonly string[] = []): asserts input is Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(input)) || required.some((key) => !Object.hasOwn(input, key))
    || Object.keys(input).some((key) => !required.includes(key) && !optional.includes(key))) throw new ResearchSourceError("invalid_input");
}
function query(value: unknown): string {
  if (typeof value !== "string") throw new ResearchSourceError("invalid_input");
  const trimmed = value.trim();
  const normalized = isCtextUrn(trimmed) ? trimmed : trimmed.normalize("NFC");
  if (!normalized || normalized.length > 300 || /[\u0000-\u001f\u007f-\u009f]/u.test(normalized)) throw new ResearchSourceError("invalid_input");
  try { encodeURIComponent(normalized); } catch { throw new ResearchSourceError("invalid_input"); }
  return normalized;
}
function check(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason instanceof ResearchSourceRequestError ? signal.reason : new ResearchSourceRequestError("cancelled");
}
/** A port that ignores cancellation cannot hold admission or the caller past its deadline. */
function bounded<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", abort);
    const abort = () => { cleanup(); try { check(signal); } catch (error) { reject(error); } };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    try { work().then((value) => { cleanup(); resolve(value); }, (error: unknown) => { cleanup(); reject(error); }); }
    catch (error) { cleanup(); reject(error); }
  });
}

export class ResearchSourcesRuntime {
  private readonly breakers = new Map<string, { failures: number; until: number }>();
  private readonly documentGrants = new Map<string, DocumentGrant>();
  constructor(private readonly persistence: Persistence, private readonly repository: ResearchSourceRepository, private readonly vault: SourceCredentialVault,
    private readonly egress: SourceEgressPort, private readonly client: SourceHttpsClient, private readonly admission: AiOperationAdmission = new AiOperationAdmission(),
    private readonly now: () => Date = () => new Date(), private readonly clock: () => number = Date.now) {}

  private requireAccount(accountId: string): void {
    const account = this.persistence.repositories.accounts.findById(identifier(accountId));
    if (!account || account.state !== "active") throw new ResearchSourceError("not_found");
  }
  /** Synchronous authority/CAS checks are repeated before DNS, before key use and before publishing. */
  private source(accountId: string, id: string, original?: SearchSource): SearchSource {
    this.requireAccount(accountId);
    const account = this.repository.findAccount(accountId, identifier(id));
    if (!account) throw new ResearchSourceError("not_found");
    const definition = this.repository.findDefinition(accountId, account.definitionId);
    if (!definition) throw new ResearchSourceError("not_found");
    if (!account.enabled || account.archivedAt !== null || definition.archivedAt !== null) throw new ResearchSourceError("invalid_state");
    const manifest = validateSourceManifest(JSON.parse(definition.manifestJson));
    const authHeader = manifest.search.auth.kind === "header" ? manifest.search.auth.header : null;
    const credential = authHeader === null ? null : this.repository.findCredential(accountId, id);
    const validCredential = credential !== null && account.credentialStatus === "configured" && credential.accountId === accountId
      && credential.sourceAccountId === id && credential.credentialRevision === account.credentialRevision && credential.origin === definition.origin;
    const scope: SourceCredentialScope = { accountId, sourceAccountId: id, sourceAccountRevision: account.revision, definitionId: definition.id,
      definitionRevision: definition.revision, credentialRevision: account.credentialRevision, origin: definition.origin };
    const source = { account, definition, manifest, scope, authHeader, handle: validCredential ? credential.handle : null,
      needsCredential: authHeader !== null && (!validCredential || !this.vault.available) };
    if (new URL(manifest.baseUrl).origin !== definition.origin) throw new ResearchSourceError("invalid_state");
    if (original && (original.account.revision !== account.revision || original.account.credentialRevision !== account.credentialRevision
      || original.definition.revision !== definition.revision || original.definition.manifestJson !== definition.manifestJson
      || original.definition.origin !== definition.origin || original.authHeader !== authHeader || original.handle !== source.handle)) throw new ResearchSourceError("concurrent_change");
    return source;
  }
  private selection(accountId: string, accountIds?: unknown): SearchSource[] {
    this.requireAccount(accountId);
    if (accountIds !== undefined) {
      if (!Array.isArray(accountIds) || accountIds.length > 8) throw new ResearchSourceError("invalid_input");
      const ids = accountIds.map(identifier);
      if (new Set(ids).size !== ids.length) throw new ResearchSourceError("invalid_input");
      return ids.map((id) => this.source(accountId, id));
    }
    const accounts = this.repository.listAccounts(accountId);
    if (accounts.length > RESEARCH_SOURCE_ACCOUNT_LIMIT) throw new ResearchSourceError("source_limit");
    return accounts.filter((account) => account.enabled && account.archivedAt === null
      && this.repository.findDefinition(accountId, account.definitionId)?.archivedAt === null).slice(0, 8).map((account) => this.source(accountId, account.id));
  }
  private current(source: SearchSource): void {
    this.persistence.runInTransaction(() => this.source(source.scope.accountId, source.scope.sourceAccountId, source));
  }
  private targetMatches(target: ApprovedSourceTarget, scope: SourceRequestScope): boolean {
    return target.accountId === scope.accountId && target.sourceAccountId === scope.sourceAccountId && target.sourceAccountRevision === scope.sourceAccountRevision
      && target.definitionId === scope.definitionId && target.definitionRevision === scope.definitionRevision && target.credentialRevision === scope.credentialRevision
      && target.origin === scope.origin && target.authHeader === scope.authHeader;
  }
  private recordBreaker(key: string, status: ResearchSourceSearchStatus): void {
    if (status === "circuit_open") return;
    if (!failureStatuses.includes(status)) { this.breakers.delete(key); return; }
    const failures = (this.breakers.get(key)?.failures ?? 0) + 1;
    this.breakers.set(key, { failures, until: failures >= 3 ? this.clock() + BREAKER_MS : 0 });
  }
  private async runSource(source: SearchSource, searchQuery: string, signal: AbortSignal, cbetaMode: CbetaSearchMode = "fulltext"): Promise<SearchOutcome> {
    const catalog = GLOBAL_ACADEMIC_DATABASE_CATALOG.find(entry => matchesCatalogDefinition(entry, source.manifest));
    const doi = exactWorkDoi(catalog?.key, searchQuery);
    const arxiv = catalog?.key === "arxiv_preprints";
    const arxivIds = arxiv ? arxivLookupIds(searchQuery, source.manifest.search.pageSize) : null;
    const imperial = isImperialManifest(source.manifest);
    const toyo = isToyoManifest(source.manifest);
    const palace = isTaipeiPalaceManifest(source.manifest);
    const kyoto = isKyotoBooksManifest(source.manifest);
    const ndl = kyoto || isNdlOpenManifest(source.manifest);
    const cbeta = isCbetaManifest(source.manifest);
    const ctext = isCtextManifest(source.manifest);
    const harvard = harvardManifestCollection(source.manifest);
    const princeton = isPrincetonManifest(source.manifest);
    const berkeley = berkeleyManifest(source.manifest);
    const railway = isNorthChinaManifest(source.manifest) ? railwayRequest(searchQuery) : null;
    const findingList = catalog && publicFindingList(catalog.key);
    const transport=findingList?.transport?.(searchQuery);
    const ecpo = isEcpoManifest(source.manifest);
    const japan = japanSearchManifest(source.manifest);
    const bodleian = isBodleianManifest(source.manifest) ? bodleianRequest(searchQuery) : null;
    const budget = isDiscoveryKey(catalog?.key) ? DISCOVERY_SEARCH_TOTAL_MS : findingList || catalog?.key === "pubmed_eutils" ? 25_000 : toyo ? TOYO_KANSEKI_TOTAL_MS : palace ? PALACE_CATALOG_TOTAL_MS : railway ? RAILWAY_CATALOG_TOTAL_MS : ecpo ? ECPO_CATALOG_TOTAL_MS : berkeley ? BERKELEY_CATALOG_TOTAL_MS : japan ? JAPAN_SEARCH_TOTAL_MS : bodleian ? BODLEIAN_CATALOG_TOTAL_MS : princeton ? PRINCETON_CATALOG_TOTAL_MS : harvard ? HARVARD_CATALOG_TOTAL_MS : ndl ? NDL_SEARCH_TOTAL_MS : ctext ? CTEXT_CATALOG_TOTAL_MS : cbeta ? CBETA_SEARCH_TOTAL_MS : DEADLINE_MS;
    const started = this.clock(), startedAt = this.now().toISOString(), deadlineAt = started + budget;
    const controller = new AbortController(), breakerKey = `${source.scope.accountId}\0${source.scope.sourceAccountId}`;
    const cancel = () => controller.abort(new ResearchSourceRequestError("cancelled"));
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    const timer = setTimeout(() => controller.abort(new ResearchSourceRequestError("timeout")), budget);
    const current = () => {
      check(controller.signal);
      if (this.clock() >= deadlineAt) throw new ResearchSourceRequestError("timeout");
    };
    const snapshotSearch = catalog && snapshotCatalogue(catalog.key,searchQuery);
    let status: ResearchSourceSearchStatus = "no_results", total: number | null = null, truncated = false;
    const records: SourceRecord[] = [], seen = new Set<string>(), documentIds = new Set<string>();
    try {
      try {
        current(); this.current(source);
        const breaker = this.breakers.get(breakerKey);
        if (breaker?.until && breaker.until <= this.clock()) this.breakers.delete(breakerKey);
        if (breaker && breaker.until > this.clock()) status = "circuit_open";
        else if (source.needsCredential) status = "auth_failed";
        else if (snapshotSearch) {
          const mapped = await snapshotSearch(searchQuery,source.manifest.search.pageSize,source.scope.sourceAccountId);
          current(); this.current(source);
          records.push(...mapped.records);
          total = mapped.total;
          truncated = total > records.length;
          status = records.length ? "ok" : "no_results";
        } else if (catalog && isUnmatchedIdentifierOpenSourceQuery(catalog.key, searchQuery)) {
          total = 0;
          status = "no_results";
        } else if (catalog?.key === "pubmed_eutils") {
          const pubmed = await bounded(controller.signal, () => searchPubMedEutils(this.egress, this.client, this.clock, source.scope.accountId, searchQuery, source.manifest.search.pageSize, controller.signal, source.scope.sourceAccountId));
          current(); this.current(source);
          records.push(...pubmed.records);
          total = pubmed.total;
          truncated = total > records.length;
          status = records.length ? "ok" : "no_results";
        } else {
          let rawCount = 0;
          for (let page = 0; page < source.manifest.search.maxPages; page++) {
            current(); this.current(source);
            const path = buildSearchPath(source.manifest, searchQuery, page, doi);
            if(transport && source.authHeader!==null) throw new ResearchSourceRequestError("egress_denied");
            const scope: SourceRequestScope = { ...source.scope, baseUrl: source.manifest.baseUrl,
              ...(transport ? {baseUrl:transport.baseUrl,origin:transport.baseUrl} : {}),
              ...(bodleian ? { baseUrl:bodleian.baseUrl, origin:bodleian.baseUrl } : {}),
              path: findingList ? findingList.path(searchQuery) : arxivIds ? arxivIdListPath(arxivIds) : imperial ? imperialRequestPath(searchQuery) : toyo ? toyoPath(searchQuery,source.manifest.search.pageSize) : palace ? palaceRequestPath(searchQuery) : railway ? railway.path : berkeley ? berkeleyPath(berkeley, searchQuery, source.manifest.search.pageSize) : japan ? japanSearchPath(japan, searchQuery, source.manifest.search.pageSize) : bodleian ? bodleian.path : princeton ? princetonSearchPath(searchQuery,source.manifest.search.pageSize) : harvard ? harvardTitlePath(harvard,searchQuery,source.manifest.search.pageSize) : ndl ? ndlSearchPath(path, kyoto ? "u-kyoto" : "ndl-dl-open") : ctext ? ctextSearchPath(searchQuery) : cbeta ? cbetaSearchPath(cbetaMode, searchQuery, source.manifest.search.pageSize, page * source.manifest.search.pageSize) : path,
              authHeader: source.authHeader, deadlineAt,
              ...(transport ? {responseFormat:transport.responseFormat} : findingList || imperial || palace ? {responseFormat:"catalog_html" as const} : railway ? {responseFormat:railway.responseFormat} : arxiv || ecpo || berkeley || ndl || harvard ? { responseFormat: "feed_xml" } as const : {}) };
            const target = await bounded(controller.signal, () => this.egress.approve(scope, controller.signal));
            current();
            if (!this.targetMatches(target, scope)) throw new ResearchSourceRequestError("egress_denied");
            this.current(source); current();
            const body = source.authHeader === null
              ? await bounded(controller.signal, () => this.client.get(target, null, controller.signal))
              : await bounded(controller.signal, () => this.vault.withCredential(source.scope, source.handle!, async (secret) => {
                current(); this.current(source);
                return this.client.get(target, secret, controller.signal);
              }));
            current(); this.current(source);
            if (arxiv) {
              const parsed = parseArxivAtomFeed(body,source.scope.sourceAccountId,arxivIds);
              records.push(...parsed.records.slice(0,source.manifest.search.pageSize));
              total = parsed.total;
              truncated = total === null || total > records.length;
              break;
            }
            if (findingList || imperial || toyo || palace || railway || ecpo || berkeley || japan || ndl || ctext || harvard || princeton || bodleian) {
              const mapped = findingList ? findingList.search(body,searchQuery,source.manifest.search.pageSize,source.scope.sourceAccountId) : imperial ? parseImperialClassics(body,searchQuery,source.manifest.search.pageSize,source.scope.sourceAccountId) : toyo ? parseToyoKanseki(parseSourceJson(body),scope.path,source.scope.sourceAccountId) : palace ? parseTaipeiPalace(body,searchQuery,source.manifest.search.pageSize,source.scope.sourceAccountId) : railway ? parseRailway(body,searchQuery,source.manifest.search.pageSize,source.scope.sourceAccountId) : ecpo ? searchEcpoPublications(body,searchQuery,source.manifest.search.pageSize,source.scope.sourceAccountId) : berkeley ? parseBerkeley(body, berkeley, source.manifest.search.pageSize, source.scope.sourceAccountId) : japan ? parseJapanSearch(parseSourceJson(body), japan, source.scope.sourceAccountId) : bodleian ? parseBodleian(parseSourceJson(body),searchQuery,source.scope.sourceAccountId) : princeton ? parsePrincetonBooks(parseSourceJson(body),scope.path,source.scope.sourceAccountId) : harvard ? parseHarvardRecords(body,harvard,source.scope.sourceAccountId) : kyoto ? parseKyotoBooks(body,source.scope.sourceAccountId) : ndl ? parseNdlSearch(body, source.scope.sourceAccountId)
                : parseCtextRecords(parseSourceJson(body), source.scope.sourceAccountId, scope.path);
              records.push(...mapped.records);
              total = mapped.total;
              truncated = total === null || total > records.length;
              break;
            }
            const json = parseSourceJson(body), items = resolvePointer(json, source.manifest.results.items);
            if (!Array.isArray(items)) throw new ResearchSourceRequestError("invalid_response");
            const docProvider = officialDocumentProvider(source.manifest);
            if (docProvider === "europe_pmc") for (const item of items) {
              if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
              const entry = item as Record<string, unknown>, id = pmcid(entry.pmcid);
              if (id && entry.isOpenAccess === "Y" && entry.inEPMC === "Y") documentIds.add(id);
            } else if (docProvider === "loc_iiif_v3") for (const item of items) {
              if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
              const entry = item as Record<string, unknown>;
              if (typeof entry.id === "string" && locItemId(entry.id)) documentIds.add(entry.id.trim());
            }
            const mapped = cbeta ? parseCbetaRecords(json, source.scope.sourceAccountId, scope.path) : mapRecords(source.manifest, json, source.scope.sourceAccountId, doi);
            const enrichedRecords = enrichCatalogRecords(catalog?.key, json, mapped.records);
            if (docProvider==="uk_hansard") {
              for (const row of enrichedRecords) if (reviewedHansardId(row.nativeId)) documentIds.add(row.nativeId);
            }
            if (mapped.total !== null) total = mapped.total;
            rawCount += items.length;
            let extra = false;
            for (const record of enrichedRecords) {
              if (seen.has(record.nativeId)) continue;
              seen.add(record.nativeId);
              if (records.length < 100) records.push(record); else extra = true;
            }
            const exhausted = items.length < source.manifest.search.pageSize || (total !== null && rawCount >= total);
            if (extra || records.length >= 100 || exhausted || page + 1 === source.manifest.search.maxPages) {
              truncated = extra || (!exhausted && (records.length >= 100 || page + 1 === source.manifest.search.maxPages));
              break;
            }
          }
          current();
          status = records.length ? "ok" : "no_results";
        }
      } catch (error) {
        if (controller.signal.aborted) status = controller.signal.reason instanceof ResearchSourceRequestError ? controller.signal.reason.code : "cancelled";
        else if (error instanceof ResearchSourceRequestError) status = error.code;
        else if (error instanceof ResearchSourceError) status = error.code === "vault_unavailable" ? "auth_failed" : "cancelled";
        else status = "unavailable";
        records.length = 0; total = null; truncated = false;
      }
      const durationMs = Math.max(0, Math.min(60_000, Math.round(this.clock() - started)));
      return { startedAt, result: { accountId: source.scope.sourceAccountId, status, durationMs, total, truncated, records }, documentIds };
    } finally {
      clearTimeout(timer); signal.removeEventListener("abort", cancel);
      controller.abort(new ResearchSourceRequestError("cancelled"));
    }
  }
  async search(accountId: string, input: ResearchSourceSearchInput, signal: AbortSignal, cbetaMode: CbetaSearchMode = "fulltext"): Promise<ResearchSourceSearchResponse> {
    exact(input, ["query"], ["accountIds"]);
    const normalizedQuery = query(input.query);
    if (Object.hasOwn(input, "accountIds") && input.accountIds === undefined) throw new ResearchSourceError("invalid_input");
    const sources = this.persistence.runInTransaction(() => this.selection(accountId, input.accountIds));
    let release: () => void;
    try { release = this.admission.acquire(accountId); }
    catch (error) { if (error instanceof AiConnectionError && error.code === "connection_busy") throw new ResearchSourceError("connection_busy"); throw error; }
    try {
      // Drain every source before publication or admission release, including an unexpected port/persistence fault.
      const completed = await Promise.allSettled(sources.map((source) => this.runSource(source, normalizedQuery, signal, cbetaMode)));
      for (const outcome of completed) if (outcome.status === "rejected") throw outcome.reason;
      const outcomes = completed.map((outcome) => (outcome as PromiseFulfilledResult<SearchOutcome>).value);
      const published = this.persistence.runInTransaction(() => {
        const account = this.persistence.repositories.accounts.findById(identifier(accountId));
        if (!account) throw new ResearchSourceError("not_found");
        const active = account.state === "active";
        const results = outcomes.map((outcome, index) => {
          const source = sources[index]!, result = outcome.result;
          let stale = !active;
          if (active) {
            try { this.source(accountId, source.scope.sourceAccountId, source); }
            catch (error) { if (!(error instanceof ResearchSourceError)) throw error; stale = true; }
          }
          if (stale || (signal.aborted && result.status !== "timeout")) {
            result.status = "cancelled"; result.records.length = 0; result.total = null; result.truncated = false;
          }
          const searchId = randomUUID();
          this.repository.createSearch({ accountId, id: searchId, sourceAccountId: source.scope.sourceAccountId,
            definitionRevision: source.definition.revision, startedAt: outcome.startedAt, durationMs: result.durationMs,
            status: result.status, resultCount: result.records.length });
          if (result.status === "ok" || result.status === "no_results") {
            result.provenance = { searchId, definitionId: source.definition.id, definitionRevision: source.definition.revision,
              sourceLabel: source.account.label, retrievedAt: this.now().toISOString() };
            const docProvider = officialDocumentProvider(source.manifest);
            // Only a completed account-owned search can mint document authority. No result URL is followed.
            for (const record of result.records) if (docProvider && outcome.documentIds.has(record.nativeId)) {
              this.pruneDocumentGrants(accountId);
              const handle = randomUUID(), expires = this.clock() + DOCUMENT_HANDLE_TTL_MS;
              const authority: ResearchSourceDocumentAuthority = { documentHandle: handle, provider: docProvider, sourceAccountId: source.account.id,
                definitionId: source.definition.id, definitionRevision: source.definition.revision, sourceLabel: source.account.label,
                origin: source.definition.origin, searchId, nativeId: record.nativeId, expiresAt: new Date(expires).toISOString() };
              this.documentGrants.set(handle, { source, authority, expires });
              record.document = { handle, provider: docProvider, expiresAt: authority.expiresAt };
            }
          }
          return result;
        });
        return { active, results };
      });
      for (const result of published.results) this.recordBreaker(`${accountId}\0${result.accountId}`, result.status);
      // Receipt metadata describes the initially authorised operation; an inactive actor receives no result payload.
      if (!published.active) throw new ResearchSourceError("not_found");
      return { results: published.results };
    }
    finally { release(); }
  }
  private pruneDocumentGrants(accountId: string): void {
    for (const [handle, grant] of this.documentGrants) if (grant.expires <= this.clock()) this.documentGrants.delete(handle);
    const owned = [...this.documentGrants].filter(([, grant]) => grant.source.scope.accountId === accountId);
    // Insertion order is the eviction order. No full text, query, credential or response body is cached.
    while (owned.length >= 100) this.documentGrants.delete(owned.shift()![0]);
    while (this.documentGrants.size >= 1000) this.documentGrants.delete(this.documentGrants.keys().next().value!);
  }
  private documentGrant(accountId: string, handle: string): DocumentGrant {
    this.requireAccount(accountId);
    const grant = this.documentGrants.get(identifier(handle));
    if (!grant || grant.source.scope.accountId !== accountId || grant.expires <= this.clock()) throw new ResearchSourceError("not_found");
    this.current(grant.source);
    if (!supportsOfficialDocuments(grant.source.manifest)) throw new ResearchSourceError("invalid_state");
    return grant;
  }
  revalidateDocument(accountId: string, documentHandle: string): ResearchSourceDocumentAuthority {
    return this.persistence.runInTransaction(() => ({ ...this.documentGrant(accountId, documentHandle).authority }));
  }
  async readDocument(accountId: string, input: ResearchSourceDocumentInput, signal: AbortSignal): Promise<ResearchSourceDocumentResponse> {
    exact(input, ["documentHandle"], ["startCharacter", "maxCharacters", "expectedTextSha256"]);
    const start = input.startCharacter ?? 0, maximum = Math.min(input.maxCharacters ?? DOCUMENT_WINDOW, MAX_DOCUMENT_WINDOW);
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(maximum) || maximum < 1
      || Object.keys(input).some(key => input[key] === undefined)) throw new ResearchSourceError("invalid_input");
    if (input.expectedTextSha256 !== undefined
      && (typeof input.expectedTextSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(input.expectedTextSha256))) throw new ResearchSourceError("invalid_input");
    const grant = this.persistence.runInTransaction(() => this.documentGrant(accountId, input.documentHandle));
    let release: () => void;
    try { release = this.admission.acquire(accountId); }
    catch (error) { if (error instanceof AiConnectionError && error.code === "connection_busy") throw new ResearchSourceError("connection_busy"); throw error; }
    const controller = new AbortController(), deadlineAt = this.clock() + DEADLINE_MS;
    const cancel = () => controller.abort(new ResearchSourceRequestError("cancelled"));
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    const timer = setTimeout(() => controller.abort(new ResearchSourceRequestError("timeout")), DEADLINE_MS);
    const current = () => {
      check(controller.signal);
      if (this.clock() >= deadlineAt) throw new ResearchSourceRequestError("timeout");
      this.documentGrant(accountId, input.documentHandle);
    };
    const breakerKey = `${accountId}\0${grant.source.account.id}`;
    try {
      let status: ResearchSourceDocumentResponse["status"] = "ok", document: ResearchSourceDocumentResponse["document"] = null;
      try {
        current();
        const breaker = this.breakers.get(breakerKey);
        if (breaker && breaker.until > this.clock()) status = "circuit_open";
        else {
          const docProvider = grant.authority.provider;
          const scope: SourceRequestScope = { ...grant.source.scope, baseUrl: grant.source.manifest.baseUrl,
            path: officialDocumentPath(grant.authority.nativeId, docProvider), authHeader: null,
            responseFormat: officialDocumentResponseFormat(docProvider), deadlineAt };
          const target = await bounded(controller.signal, () => this.egress.approve(scope, controller.signal));
          current();
          if (!this.targetMatches(target, scope)) throw new ResearchSourceRequestError("egress_denied");
          const body = await bounded(controller.signal, () => this.client.get(target, null, controller.signal));
          current();
          const parsed = parseOfficialDocument(body, grant.authority.nativeId, docProvider);
          if (input.expectedTextSha256 !== undefined && input.expectedTextSha256 !== parsed.textSha256) throw new ResearchSourceError("concurrent_change");
          // A position past the end returns the last window. Its offsets show where it lies.
          const wanted = start < parsed.text.length ? start : Math.max(0, parsed.text.length - maximum);
          // UTF-16 offsets match JS string windows; never split an astral character.
          const from = wanted > 0 && /[\udc00-\udfff]/u.test(parsed.text[wanted]!) ? wanted - 1 : wanted;
          let end = Math.min(parsed.text.length, from + maximum);
          if (end < parsed.text.length && /[\ud800-\udbff]/u.test(parsed.text[end - 1]!)) end--;
          document = { readId: randomUUID(), retrievedAt: this.now().toISOString(), url: `${scope.origin}${scope.path}`,
            title: parsed.title, licence: parsed.licence, responseSha256: parsed.responseSha256, textSha256: parsed.textSha256,
            startCharacter: from, endCharacter: end, totalCharacters: parsed.text.length,
            nextStartCharacter: end < parsed.text.length ? end : null, text: parsed.text.slice(from, end) };
        }
      } catch (error) {
        if (error instanceof ResearchSourceError) throw error;
        status = controller.signal.aborted && controller.signal.reason instanceof ResearchSourceRequestError ? controller.signal.reason.code
          : error instanceof ResearchSourceRequestError ? error.code : "unavailable";
        document = null;
      }
      // A disabled account, expired handle or changed source cannot receive a late result.
      this.persistence.runInTransaction(() => this.documentGrant(accountId, input.documentHandle));
      if (signal.aborted) { status = "cancelled"; document = null; }
      this.recordBreaker(breakerKey, status);
      return { ...grant.authority, status, document };
    } finally { clearTimeout(timer); signal.removeEventListener("abort", cancel); controller.abort(); release(); }
  }
  async test(accountId: string, id: string, input: ResearchSourceTestInput, signal: AbortSignal): Promise<ResearchSourceSearchResponse> {
    exact(input, ["query"]);
    return this.search(accountId, { query: input.query, accountIds: [identifier(id)] }, signal);
  }
}
