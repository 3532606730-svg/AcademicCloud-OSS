import { permitsDeviceRoute, type DeviceMethod } from "../contracts/workstation-routing.js";
import { DeviceAgentPages, type DeviceEvidence } from "./agent-pages.js";
import { DeviceSharedReview } from "../research-agent/device-shared-review.js";
import { DeviceCatalogueAuthority } from "../research-agent/device-catalogue.js";
import type { DeviceBook, DeviceTaskHoldings } from "../research-agent/deep-research-service.js";
import { cataloguingBatchId, type CataloguingQueueResult } from "../suggestions/cataloguing-queue.js";
import type { SelectedHolding } from "../drive/document-source.js";
import { createHash, randomBytes } from "node:crypto";
import { linkSync, lstatSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { BackupSpaceError, createDatabaseBackup, verifyDatabaseBackup, type DatabaseBackupSummary } from "../operations/database-backup.js";
import { assertMigrationsKnownPrefix } from "../persistence/sqlite/migrations.js";
import { join } from "node:path";
import { digestSessionSecret } from "../auth/auth-service.js";
import { validateDirectory, type MemberDirectory } from "../directory/directory-provider.js";
import { validateDirectoryMatrix } from "../directory/matrix-model.js";
import { SharedSourceManifestService } from "../research-sources/shared-manifests.js";
import { SqliteAccountRepository } from "../persistence/sqlite/account-repository.js";
import { openSqliteDatabase, openSqliteDatabaseReadOnly } from "../persistence/sqlite/database.js";
import { SqliteSessionRepository } from "../persistence/sqlite/session-repository.js";
import { createApplication } from "../platform/application.js";
import { InMemoryStorageAdapter } from "../storage/in-memory-storage-adapter.js";
import { deviceModelListRequest } from "./model-discovery.js";
import { deviceContextReader } from "./loopback-model.js";
import type { ModelRegistrySnapshot } from "../model-providers/contracts.js";
import { deviceModelGateway, type DeviceModelPolicy } from "./model-budget.js";
import { SqliteModelProviderRepository } from "../model-providers/repository.js";
import { DeviceReaderRepository, type HoldingProof, type ReaderGrant } from "./reader.js";
import type { AiAgentTransport } from "../ai-gateway/https-transport.js";
import type { AiAgentEgressPort } from "../ai-gateway/agent-ports.js";
import type { CatalogueDiscoveryPage } from "../library/library-service.js";
import type { LibrarySearchPage } from "../library/search.js";
import { LIBRARY_TEXT_STATES, LIBRARY_TEXT_STATE_LIMITS, type LibraryTextStates } from "../retrieval/document-text-model.js";
import { ResearchToolError } from "../research-agent/tool-registry.js";

const deviceOrigin = "https://workstation.invalid";
export interface DeviceRequest { method: DeviceMethod; path: string; body?: Record<string, unknown> }

const manuscriptDocumentPath = /^\/api\/(?:projects\/[A-Za-z0-9_-]{1,128}\/manuscripts|manuscripts\/[A-Za-z0-9_-]{1,128})$/u;
const manuscriptImportPath = /^\/api\/projects\/[A-Za-z0-9_-]{1,128}\/manuscripts\/import-docx$/u;
const localCloudOcrRequestPath = "/api/reader/local-ocr/requests";
// Sanitized, secret-free upstream error codes surfaced to the Desktop UI for 502/503/504 responses.
const safeUpstream5xxErrors = new Set([
  "provider_auth_failed", "provider_rate_limited", "provider_unavailable", "provider_response_invalid",
  "provider_redirect_refused", "discovery_unavailable", "connection_failed", "connection_timeout",
  "egress_denied", "vault_unavailable", "device_offline", "directory_unavailable",
  "mcp_server_unreachable", "mcp_protocol_error", "mcp_timeout", "mcp_tool_failed",
]);

export function validDeviceRequest(value: unknown,nativeOcr = false): value is DeviceRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.keys(value).some(key => !["method", "path", "body"].includes(key))) return false;
  const { method, path, body } = value as Partial<DeviceRequest>;
  if (typeof method !== "string" || typeof path !== "string" || path.length > 4096
    || /[\u0000-\u0020\u007f#\\]/u.test(path)) return false;
  if (nativeOcr) return method==="POST" && /^\/api\/research-agent\/proposals\/[A-Za-z0-9_-]{1,128}\/desktop-ocr(?:-result)?$/u.test(path) &&
    body!==null && typeof body==="object" && !Array.isArray(body) && Buffer.byteLength(JSON.stringify(body))<=2048;
  if (!permitsDeviceRoute(method,path.split("?")[0]!)) return false;
  if (body === undefined) return true;
  if (method === "GET" || body === null || typeof body !== "object" || Array.isArray(body)) return false;
  const route = path.split("?")[0]!;
  if (method === "POST" && route === localCloudOcrRequestPath
    && (typeof body.deviceId !== "string" || !body.deviceId.startsWith("cloud-ds-"))) return false;
  const turn = method === "POST" && /^\/api\/research-agent\/conversations\/[A-Za-z0-9_-]{1,128}\/turns$/u.test(route) && !!body.attachment;
  const limit = turn ? 17 : manuscriptImportPath.test(route) ? 24 : manuscriptDocumentPath.test(route) ? 9 : route === localCloudOcrRequestPath ? 4
    : route === "/api/research/bibliography/import" ? 8 : 1;
  return Buffer.byteLength(JSON.stringify(body)) <= limit * 1024 * 1024;
}

function regularFile(path: string) {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (file && !file.isFile()) throw new Error("Upgrade files must be regular files");
  return file;
}

function checkStandalone(path: string) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (regularFile(path + suffix)) throw new Error("Upgrade backup has SQLite companion files");
  }
  return regularFile(path);
}

export class UpgradeBackupError extends Error {}

const historicalBackup = { allowKnownHistoricalSchema: true };

async function retainUnidentifiedBackup(databasePath: string, migrations: string, backup: string, prior: DatabaseBackupSummary) {
  // Short enough for deeply nested Windows profiles. Never replace a conflicting archive.
  const archive = databasePath + ".v" + prior.schemaVersion + "-" + prior.sha256.slice(0, 16);
  if (!checkStandalone(archive)) linkSync(backup, archive);
  const saved = await verifyDatabaseBackup(archive, migrations, historicalBackup);
  if (saved.sha256 !== prior.sha256) throw new Error("Upgrade backup archive mismatch");
}

async function preserveDatabaseBeforeUpgrade(databasePath: string, migrationsDirectory: string, onUpgrade?: () => void) {
  const source = regularFile(databasePath);
  if (!source) return;
  const db = openSqliteDatabaseReadOnly(databasePath);
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_migrations'").get()) return;
    const version = db.prepare("SELECT max(version) FROM schema_migrations").pluck().get() as number | null;
    const target = Math.max(...readdirSync(migrationsDirectory).filter(name => /^\d+_.+\.sql$/u.test(name))
      .map(name => Number.parseInt(name, 10)));
    if (!version || version >= target) return;
    onUpgrade?.();

    try {
      const backup = databasePath + ".before-upgrade.sqlite";
      const receipt = databasePath + ".upgrade";
      const existing = checkStandalone(backup);
      const marker = regularFile(receipt);
      const fingerprint = (snapshot: DatabaseBackupSummary, destination: number) => {
        const history = db.prepare("SELECT version,name,checksum,applied_at FROM schema_migrations WHERE version<=? ORDER BY version")
          .all(snapshot.schemaVersion);
        return createHash("sha256").update(JSON.stringify([
          String(source.dev), String(source.ino), destination, history, snapshot.sha256,
        ])).digest("hex");
      };
      // Each migration commits independently. Reuse the initial rollback point only after
      // progress on this database, with the same target, history and verified snapshot.
      if (existing) {
        const prior = await verifyDatabaseBackup(backup, migrationsDirectory, historicalBackup);
        const record = marker && marker.size <= 81n
          ? /^(\d{1,16}) ([0-9a-f]{64})$/u.exec(readFileSync(receipt, "utf8")) : null;
        const destination = Number(record?.[1]);
        const matches = record && destination > prior.schemaVersion && record[2] === fingerprint(prior, destination);
        if (matches && destination === target && prior.schemaVersion < version) {
          assertMigrationsKnownPrefix(db, migrationsDirectory);
          return;
        }
        // A completed upgrade or a retry with no committed migrations needs a fresh
        // snapshot. Preserve uncertain rollback points before replacing the main file.
        if (!matches || (destination > version && prior.schemaVersion !== version)) {
          await retainUnidentifiedBackup(databasePath, migrationsDirectory, backup, prior);
        }
      }
      const snapshot = await createDatabaseBackup(databasePath, migrationsDirectory, backup,
        { ...historicalBackup, replaceExisting: true });
      const stage = databasePath + "." + randomBytes(8).toString("hex");
      writeFileSync(stage, target + " " + fingerprint(snapshot, target), { flag: "wx", mode: 0o600, flush: true });
      try { renameSync(stage, receipt); }
      catch (error) { unlinkSync(stage); throw error; }
    } catch (error) {
      if (error instanceof BackupSpaceError) throw error;
      throw new UpgradeBackupError("Unable to prepare upgrade backup", {cause:error});
    }
  } finally { db.close(); }
}

export async function openLocalWorkstation(options: { databasePath: string; databaseAssets: string; accountId: string;
  loginName?: string; accountOrigin?: string; vaultKey?: string; modelPolicies?: DeviceModelPolicy[] },
  host: { isCurrent: () => Promise<boolean>; onUpgrade?: () => void; deviceEvidence?: DeviceEvidence; readDirectory?: (accountId: string, includeMatrix?: boolean, refresh?:boolean) => Promise<unknown>;
    egress?: AiAgentEgressPort; transport?: AiAgentTransport } = { isCurrent: async () => false }) {
  const { accountId, loginName, databasePath, databaseAssets } = options;
  if (loginName !== undefined && (typeof loginName !== "string" || !loginName || loginName.length > 254 || loginName.trim() !== loginName))
    throw new Error("invalid_account");
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(accountId)) throw new Error("invalid_account");
  const bytes = options.vaultKey ? Buffer.from(options.vaultKey, "base64") : null;
  if (bytes && (bytes.length !== 32 || bytes.toString("base64") !== options.vaultKey)) throw new Error("invalid_device_key");
  let pages!: DeviceAgentPages;
  let models!: SqliteModelProviderRepository;
  const gateway = deviceModelGateway({ databasePath, accountId, accountOrigin: options.accountOrigin ?? "",
    policies: options.modelPolicies ?? [], lookupModel: id => models.resolveExecutionModel(accountId, id),
    listEnabledModels: () => models.listModels(accountId).filter(model => model.effectiveEnabled).map(model => model.id),
    ...host, authorizePage: runId => pages.authorizeModel(runId) });
  let reader!: DeviceReaderRepository;
  let deviceSharedManifests: SharedSourceManifestService | undefined;
  async function libraryQueue(id:string,kind:"library_cataloguing_start"|"library_cataloguing_status",input:{libraryId:string;batchId?:string;filter?:string;requestId?:string;selectedHoldings?:readonly SelectedHolding[]}) {
    if (id !== accountId) throw new ResearchToolError("not_found_or_forbidden");
    const result=await host.deviceEvidence?.(id,kind,input) as {statusCode:number;body?:CataloguingQueueResult & {error?:string}}|undefined;
    if (result?.body?.error==="server_upgrade_required") throw new ResearchToolError("server_upgrade_required");
    if (result?.statusCode===404 || result?.statusCode===403 || result?.statusCode===401) throw new ResearchToolError("not_found_or_forbidden");
    if (result?.statusCode===400) throw new ResearchToolError("invalid_input");
    if (result?.statusCode===409) throw new ResearchToolError("idempotency_conflict");
    if (!result?.body || ![200,202].includes(result.statusCode)) throw new ResearchToolError("capability_unavailable");
    const report=result.body;
    for (const [progress, expected] of [[report.progress, report.queued + report.retried], [report.existing, report.active]] as const) {
      if (progress === undefined) continue;
      if (!progress || typeof progress !== "object") throw new ResearchToolError("context_unavailable");
      const { queued, running, succeeded, failed, stopped, detached } = progress;
      const counts = [queued, running, succeeded, failed, stopped, detached];
      checkOutcomes(progress.outcomes, succeeded);
      if (!counts.every(n => Number.isSafeInteger(n) && n >= 0) ||
        counts.reduce((total, n) => total + n, 0) !== expected) {
        throw new ResearchToolError("context_unavailable");
      }
    }
    if (report.libraryId!==input.libraryId || (report.state!=="submitted" && report.state!=="scanning" && report.state!=="stopped") ||
      !["uncatalogued","incomplete"].includes(report.filter) || ![report.scanned,report.queued,report.retried,report.active,report.succeeded,report.reviewAvailable,report.skipped].every(n=>Number.isSafeInteger(n) && n>=0)
      || report.scanned!==report.queued+report.retried+report.active+report.succeeded+report.reviewAvailable+report.skipped) throw new ResearchToolError("context_unavailable");
    checkOutcomes(report.previousOutcomes, report.succeeded);
    return report;
  }
  function checkOutcomes(results: CataloguingQueueResult["previousOutcomes"], total: number) {
    if (results === undefined) return;
    if (!results || typeof results !== "object" || Array.isArray(results) || Object.keys(results).length !== 4 ||
      ![results.suggestions, results.autoApplied, results.noBibliography, results.unverified].every(n => Number.isSafeInteger(n) && n >= 0)
      || results.suggestions + results.autoApplied + results.noBibliography + results.unverified !== total)
      throw new ResearchToolError("context_unavailable");
  }
  async function searchHoldings(id: string, libraryId: string | null, query: string, limit: number, cursor: string | null,
    filters: Record<string, string>, sort: string, mode?: "hybrid" | "exact", resourceIds?: readonly string[]) {
    const page = id === accountId ? await host.deviceEvidence?.(id, "holdings_search", {
      libraryId, query, limit, cursor, filters, sort, ...(mode && { mode }), ...(resourceIds && { resourceIds }),
    }) as (LibrarySearchPage & {error?:string}) | null : null;
    if (page?.error==="server_upgrade_required") throw new ResearchToolError("server_upgrade_required");
    return page && Array.isArray(page.results) && page.results.length <= limit
      && (page.nextCursor === null || (typeof page.nextCursor === "string" && !!page.nextCursor && page.nextCursor.length <= 8000)) ? page : null;
  }
  const searchTaskSources: DeviceTaskHoldings = async (id, queries, project, external) => {
    const resourceIds = project?.resourceIds;
    const evidence = host.deviceEvidence;
    if (id !== accountId || !evidence || !queries.length || resourceIds?.length === 0) return [];
    const scope = await evidence(id, "library_scope", { libraryId: null }).catch(() => null);
    const libraryId = typeof scope === "string" ? scope : undefined;
    const allowed = resourceIds && new Set(resourceIds);
    const books = new Map<string, DeviceBook>();
    const pages = new Map<string, { hit: DeviceBook; matched: number }>();
    for (const query of queries) {
      const counted = new Set<string>();
      const [holdings, result] = await Promise.all([
        libraryId && query.length <= 100 ? searchHoldings(id, libraryId, query, 12, null, {}, "relevance", "hybrid", resourceIds).catch(() => null) : null,
        evidence(id, "search", { query, limit: 12, mode: "hybrid", ...project,
          ...(libraryId && (project ? { sharedLibraryId: libraryId } : { libraryId })) }).catch(() => null),
      ]);
      for (const row of holdings?.results ?? []) {
        if (libraryId && (!allowed || allowed.has(row.fileId)) && row.holding?.sourceId && row.catalogueDisplayTitle) {
          books.set(row.fileId, { resourceId: row.fileId, sourceId: row.holding.sourceId, libraryId, title: row.catalogueDisplayTitle });
        }
      }
      const hits = result && typeof result === "object" && "pages" in result ? result.pages : result;
      if (!Array.isArray(hits)) continue;
      for (const hit of hits) {
        if (!hit || !Number.isSafeInteger(hit.physicalPage) || hit.physicalPage < 1 || hit.physicalPage > 1_000_000 ||
          ![hit.resourceId, hit.sourceId, hit.libraryId, hit.title].every(value => typeof value === "string" && value.length) ||
          (libraryId && hit.libraryId !== libraryId) || (allowed && !allowed.has(hit.resourceId))) continue;
        const { resourceId, sourceId, physicalPage, title } = hit;
        const key = JSON.stringify([resourceId, sourceId, physicalPage]);
        if (counted.has(key)) continue;
        counted.add(key);
        const known = pages.get(key);
        if (known) known.matched++;
        else pages.set(key, { matched: 1, hit: { resourceId, sourceId, physicalPage, title, libraryId: hit.libraryId } });
      }
    }
    if (!books.size && !libraryId) {
      // The desktop bridge accepts three title queries per request, including on older clients.
      for (let offset = 0; offset < queries.length; offset += 3) {
        const cached = await reader.verifiedHoldings(id, { queries: queries.slice(offset, offset + 3), ...(resourceIds && { resourceIds }) }, evidence);
        for (const { source, libraryId, title } of cached.values()) {
          books.set(source.resourceId, { resourceId: source.resourceId, sourceId: source.sourceId, libraryId, title });
        }
      }
    }
    // Pages that answer to several of the words come first, and one long book leaves room for the others.
    const perBook = new Map<string, number>();
    const best = [...pages.values()].sort((a, b) => b.matched - a.matched).flatMap(({ hit }) => {
      const count = (perBook.get(hit.resourceId) ?? 0) + 1;
      perBook.set(hit.resourceId, count);
      return count > 8 ? [] : [hit];
    });
    // A page already gives the reader a direct route into that edition.
    for (const hit of best) if (books.get(hit.resourceId)?.sourceId === hit.sourceId) books.delete(hit.resourceId);
    return [...best.slice(0, 60), ...[...books.values()].slice(0, 40)];
  };
  await preserveDatabaseBeforeUpgrade(databasePath,join(databaseAssets,"migrations"),host.onUpgrade);
  const app = await createApplication(
    { environment: "development", appOrigin: deviceOrigin, host: "127.0.0.1", port: 1, logLevel: "silent",
      deviceHasLoginName: loginName !== undefined },
    { databasePath, migrationsDirectory: join(databaseAssets, "migrations"), rulesetAdmissionsDirectory: join(databaseAssets, "ruleset-admissions") },
    new InMemoryStorageAdapter(), undefined, bytes ? {version:"device-v1",bytes} : null, undefined, undefined,
    { egress: gateway.egress, transport: gateway.transport, stepOutputLimit: gateway.stepOutputLimit, deviceModel:gateway.deviceModel,
      deviceContext: deviceContextReader(),
      deviceBudgetApproved: (id, profileId) => id === accountId && gateway.hasGrant(profileId),
      deviceCatalogue: new DeviceCatalogueAuthority(async (id, kind, input) => id === accountId && host.deviceEvidence
        ? host.deviceEvidence(id, kind, input) : null),
      deviceMcp: {
        approve: async (id,action) => id === accountId && await host.deviceEvidence?.(id, "mcp_approval", action) === true,
        current: async id => id === accountId && await host.isCurrent(),
      },
      deviceReader: (id, resourceId, sourceId) => pages.current(id, resourceId, sourceId) ?? reader.agentPrivateOcrSource(id, resourceId, sourceId) ?? reader.agentCollectionSource(id,resourceId,sourceId),
      devicePrivateOcr: {
        run: (id, source, libraryId, work) => reader.withAgentPrivateOcr(id, source, libraryId, host.deviceEvidence, work),
        active: (id, libraryId, source) => reader.activePrivateOcr(id, libraryId, source),
      },
      deviceProjectRead:(id,project,manuscript,read,graph)=>reader.readAgentProject(id,project,manuscript,host.deviceEvidence,read,graph),
      deviceCitationRead:(id,project,manuscript,read)=>reader.readAgentCitations(id,project,manuscript,host.deviceEvidence,read),
      deviceCoverage:{
        report:(id,instanceId,ids)=>reader.readAgentOcrProgress(id,instanceId,ids,host.deviceEvidence),
        read:(id,ids,replay,signal)=>reader.readAgentCoverage(id,ids,host.deviceEvidence,replay,signal),
        cached:(id,ids)=>reader.verifiedHoldings(id,{resourceIds:ids},host.deviceEvidence),
      },
      deviceProjectLinks:(id, ids, read)=>reader.readAgentProjectLink(id,ids,host.deviceEvidence,read),
      deviceCollections:(id, ids, read)=>reader.readAgentCollections(id,ids,host.deviceEvidence,read),
      ...(host.deviceEvidence && { deviceTaskHoldings: searchTaskSources }),
      deviceLibraryScope: id => pages.currentLibrary(id),
      deviceLibraryTextStates: async (id,libraryId,state,cursor) => {
        if (id !== accountId) throw new ResearchToolError("not_found_or_forbidden");
        const result = await host.deviceEvidence?.(id,"library_text_states",{libraryId,state,...(cursor && {cursor})}) as (LibraryTextStates & {error?:string}) | null;
        if (result?.error === "not_found") throw new ResearchToolError("not_found_or_forbidden");
        if (result?.error === "server_upgrade_required") throw new ResearchToolError("server_upgrade_required");
        if (cursor && result?.error === "invalid_input") throw new ResearchToolError("invalid_input");
        if (!result || !LIBRARY_TEXT_STATES.every(key=>Number.isSafeInteger(result.counts?.[key]) && result.counts[key] >= 0)
          || !Number.isSafeInteger(result.counts.ready) || result.counts.ready < 0 || !Array.isArray(result.items)
          || result.cursor !== cursor || (result.nextCursor !== undefined &&
            (typeof result.nextCursor !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(result.nextCursor) ||
              result.nextCursor === cursor || result.nextCursor !== result.items.at(-1)?.fileId))
          || result.items.length > Math.min(LIBRARY_TEXT_STATE_LIMITS.items,result.counts[state]) ||
          !result.items.every(item=>typeof item?.fileId === "string" && typeof item.sourceId === "string" && typeof item.title === "string")) {
          throw new ResearchToolError("context_unavailable");
        }
        return result;
      },
      deviceCataloguingHistory:async(id,libraryId,cursor)=>{
        if (id!==accountId) throw new ResearchToolError("not_found_or_forbidden");
        const result=await host.deviceEvidence?.(id,"library_cataloguing_history",{libraryId,cursor}) as
          {statusCode:number;body?:import("../catalog-batch/history.js").CatalogBatchHistoryPage}|undefined;
        if (result && [401,403,404].includes(result.statusCode)) throw new ResearchToolError("not_found_or_forbidden");
        if (!result?.body || result.statusCode!==200) throw new ResearchToolError("context_unavailable");
        return result.body;
      },
      deviceCataloguingDetails:async(id,libraryId,input)=>{
        if (id!==accountId) throw new ResearchToolError("not_found_or_forbidden");
        const result=await host.deviceEvidence?.(id,"library_cataloguing_details",{libraryId,...input}) as
          {statusCode:number;body?:import("../suggestions/cataloguing-details.js").DetailsPage & {error?:string}}|undefined;
        if (result?.body?.error==="server_upgrade_required") throw new ResearchToolError("server_upgrade_required");
        if (result && [401,403,404].includes(result.statusCode)) throw new ResearchToolError("not_found_or_forbidden");
        if (!result?.body || result.statusCode!==200) throw new ResearchToolError("context_unavailable");
        return result.body;
      },
      deviceCataloguingQueue:{
        latestOwnBatch:async(id,libraryId,selectedHoldings)=>{
          if (id!==accountId) throw new ResearchToolError("not_found_or_forbidden");
          const result=await host.deviceEvidence?.(id,"library_cataloguing_status",{libraryId,latest:true,...(selectedHoldings && {selectedHoldings})}) as
            {statusCode:number;body?:{libraryId?:string;batchId?:string|null;error?:string}}|undefined;
          if (result?.body?.error==="server_upgrade_required") throw new ResearchToolError("server_upgrade_required");
          if (result && [401,403,404].includes(result.statusCode)) throw new ResearchToolError("not_found_or_forbidden");
          if (result?.statusCode!==200 || result.body?.libraryId!==libraryId) throw new ResearchToolError("context_unavailable");
          const batchId=result.body.batchId;
          if (batchId===null) return undefined;
          if (typeof batchId!=="string" || !/^[a-f0-9]{64}$/u.test(batchId)) throw new ResearchToolError("context_unavailable");
          return batchId;
        },
        start:async(id,libraryId,filter,requestId,selectedHoldings)=>{
          try {return await libraryQueue(id,"library_cataloguing_start",{libraryId,filter,requestId,...(selectedHoldings && {selectedHoldings})});}
          catch(error){
            if (!(error instanceof ResearchToolError) || error.code!=="capability_unavailable") throw error;
            return libraryQueue(id,"library_cataloguing_status",{libraryId,batchId:cataloguingBatchId(id,libraryId,requestId)});
          }
        },
        status:(id,libraryId,batchId)=>libraryQueue(id,"library_cataloguing_status",{libraryId,batchId}),
      },
      deviceLibraryTextProcessing:{
        start:async(id,libraryId,requestId,selectedHoldings) => {
          if (id!==accountId || !host.deviceEvidence) return null;
          const result=await host.deviceEvidence(id,"library_text_start",{libraryId,requestId,...(selectedHoldings && {selectedHoldings})}) as
            import("../retrieval/library-text-processing.js").LibraryTextBatch | {error:"idempotency_conflict"|"server_upgrade_required"} | null;
          if (result && "error" in result) throw new ResearchToolError(result.error);
          return result;
        },
        status:async(id,libraryId,input) => id === accountId && host.deviceEvidence
          ? await host.deviceEvidence(id,"library_text_status",{libraryId,...input}) as import("../retrieval/library-text-processing.js").LibraryTextBatch|null : null,
      },
      devicePage:{current:(id,library,source,page,textId)=>pages.currentIndexed(id,library,source,page,textId), currentTitle:(id,library,source,page)=>pages.currentTitle(id,library,source,page),
        cachedPdf:{run:(account,library,source,work)=>pages.withCachedSource(account,library,source,work),
          title:(account,library,source)=>pages.cachedPdfTitle(account,library,source)},
        ...(host.deviceEvidence && {search:(id,input,read)=>pages.withSearch(id,input,read),
          locate:async(id,resourceId,sourceId)=>id===accountId ? pages.verify({resourceId,sourceId},undefined,undefined,undefined,undefined,true) : null,
          member:async (id,library)=>id===accountId && await host.deviceEvidence?.(id,"library_scope",{libraryId:library})===library}),
        together:(id,wanted,work)=>pages.withPages(id,wanted,work),
        run:(id,source,library,page,read,onEmpty,textId)=>pages.withIndexed(id,source,library,page,read,onEmpty,textId)},
      deviceCatalogueSummary: async (id,libraryId) => {
        if (id !== accountId) throw new ResearchToolError("not_found_or_forbidden");
        const value = await host.deviceEvidence?.(id,"catalogue_summary",{libraryId});
        if (!value || typeof value !== "object") throw new ResearchToolError("context_unavailable");
        if ("error" in value) {
          if (value.error === "summary_unsupported") return undefined;
          throw new ResearchToolError(value.error === "not_found" ? "not_found_or_forbidden" : "context_unavailable");
        }
        return value as import("../research-agent/contracts.js").Json;
      },
      deviceInventory: async (id, libraryId, cursor, digestOnly) => {
        if (id !== accountId) throw new ResearchToolError("not_found_or_forbidden");
        const response = await host.deviceEvidence?.(id, "catalogue_page", {libraryId, cursor, inventory: digestOnly ? "digest" : "full"});
        if (!response || typeof response !== "object") throw new ResearchToolError("context_unavailable");
        if ("error" in response) {
          if (response.error === "inventory_unsupported") return undefined;
          throw new ResearchToolError(response.error === "not_found" ? "not_found_or_forbidden" : "context_unavailable");
        }
        if ("digest" in response && digestOnly && typeof response.digest === "string") return {digest: response.digest};
        if ("pages" in response && !digestOnly && Array.isArray(response.pages)) return {pages: response.pages};
        throw new ResearchToolError("context_unavailable");
      },
      deviceCataloguePage: async (id,libraryId,cursor,limit) => {
        const page = id === accountId ? await host.deviceEvidence?.(id,"catalogue_page",{libraryId,cursor,limit}) as CatalogueDiscoveryPage | null : null;
        if (!page || !Array.isArray(page.entries) || page.entries.length > limit || !(page.nextCursor === null || typeof page.nextCursor === "string")) {
          throw new ResearchToolError("context_unavailable");
        }
        return page;
      },
      deviceHoldingSearch: searchHoldings,
      deviceTranscriptions:(id,target,work)=>reader.withAgentTranscriptions(id,target,host.deviceEvidence,work),
      ...(host.deviceEvidence && {deviceRecordSearch:(id,input,search)=>reader.withAgentSearch(id,input,host.deviceEvidence,search)}),
      attestsOcrCorrection: (id,source,page,revision) => pages.attestsCorrection(id,source,page,revision),
      taskLookup:async(id,selection)=>id===accountId ? await host.deviceEvidence?.(id,"named_task",selection) as import("../contracts/shared-projects.js").TaskStatusView|null ?? null : null,
      deviceFontCheck: async (id,names,external) => id===accountId && host.deviceEvidence
        ? host.deviceEvidence(id,"word_fonts",{names,external}) : null,
      deviceReview:new DeviceSharedReview(async(id,kind,input)=>id===accountId && host.deviceEvidence ?
        host.deviceEvidence(id,kind,input) : null),
      discussionLookup: async (id,selection) => {
        if (id !== accountId) return null;
        return await host.deviceEvidence?.(id,"discussion",selection) as import("../contracts/shared-projects.js").SharedPageLocator|null ?? null;
      },
      deviceSearch: async (id, input) => {
        const result=id===accountId ? await host.deviceEvidence?.(id,"search",input) : null;
        if (input.projectId && !Array.isArray(result)) {
          if (input.sharedLibraryId && result && typeof result === "object" && "pages" in result && Array.isArray(result.pages)) return result;
          throw new Error("device_collection_unavailable");
        }
        return result??[];
      },
      databaseDirectory: async (id, includeMatrix, refresh) => {
        if (id !== accountId || !host.readDirectory) return null;
        try {
          const result = await host.readDirectory(id, includeMatrix, refresh);
          if (!result) return null;
          const { capabilityMatrix, sharedSources, ...directory } = validateDirectory(result) as MemberDirectory;
          const verifiedFeed = sharedSources !== undefined && deviceSharedManifests
            ? deviceSharedManifests.applyFeedSnapshot(sharedSources)
            : undefined;
          const matrix = includeMatrix ? validateDirectoryMatrix(capabilityMatrix, directory) : undefined;
          const overlaid = matrix && deviceSharedManifests ? deviceSharedManifests.overlayCapabilityMatrix(matrix) : matrix;
          return {
            ...directory,
            ...(overlaid ? { capabilityMatrix: overlaid } : {}),
            ...(verifiedFeed ? { sharedSources: verifiedFeed } : {}),
          };
        }
        catch { return null; }
      } },
    database => {
      models = new SqliteModelProviderRepository(database);
      deviceSharedManifests = new SharedSourceManifestService(database);
      pages = new DeviceAgentPages(database, accountId, host.deviceEvidence);
      return reader = new DeviceReaderRepository(database, accountId, ids => host.deviceEvidence?.(accountId,"evidence_versions",ids) ?? Promise.resolve(null));
    },
  );
  try {
    await app.ready();
    const identity = openSqliteDatabase(databasePath);
    const secret = randomBytes(32).toString("base64url");
    let schemaVersion: number;
    try {
      identity.transaction(() => {
        const accounts = new SqliteAccountRepository(identity);
        const now = new Date();
        if (accounts.count() === 0) accounts.create({ id: accountId, loginName: loginName ?? accountId, role: "member", state: "active",
          passwordHash: "!device-session-only", createdAt: now, updatedAt: now });
        const account = accounts.findById(accountId);
        if (accounts.count() !== 1 || account?.state !== "active" || account.role !== "member") throw new Error("partition_identity_mismatch");
        // Older partitions used the account ID as the login name. Refresh only the verified member's name.
        if (loginName !== undefined && account.loginName !== loginName) {
          identity.prepare("UPDATE accounts SET login_name=?, updated_at=? WHERE id=?").run(loginName, now.toISOString(), accountId);
        }
        // The IPC process is the only issuer and consumer. No remote cookie or password is persisted.
        identity.prepare("DELETE FROM sessions WHERE account_id=?").run(accountId);
        new SqliteSessionRepository(identity).create({ tokenDigest: digestSessionSecret(secret), accountId, createdAt: now,
          expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000), revokedAt: null });
      })();
      schemaVersion = (identity.prepare("SELECT max(version) AS version FROM schema_migrations").get() as {version: number}).version;
    } finally { identity.close(); }

    return {
      async status() {
        const research = await app.deviceResearchApplication!();
        const core = await research.researchAgentCore!();
        return { placement: "device_local", schemaVersion, registryVersion: core.tools.registry.version,
          toolCount: core.tools.registry.tools.length, modelExecution: gateway.executionStatus() };
      },
      /** Allowances given in the system window while the core runs. The gateway checks each one whenever it is used. */
      setModelPolicies(policies: unknown) {
        if (!Array.isArray(policies)) return false;
        gateway.setPolicies(policies as DeviceModelPolicy[]);
        return true;
      },
      ocrDecision: gateway.ocrDecision, ocrReview: gateway.ocrReview,
      /**
       * One page for a recognition service of the account. A service takes seconds to a minute, so this runs beside other requests.
       * The desktop has checked the right to the page and the researcher's consent. Without a page it reads the sample page.
       */
      async readWithService(input: { serviceId: string; image?: { bytes: string; width: number; height: number; language: string } }, signal: AbortSignal) {
        const { OcrServiceError } = await import("../ocr-services/contracts.js");
        try {
          const service = (await app.deviceResearchApplication!()).ocrServices!;
          if (!input.image) return { ok: true as const, ...await service.test(accountId, input.serviceId, signal) };
          const { bytes, ...size } = input.image;
          return { ok: true as const, ...await service.recognize(accountId, input.serviceId, { ...size, bytes: Buffer.from(bytes, "base64") }, signal) };
        } catch (error) {
          if (!(error instanceof OcrServiceError)) throw error;
          return { ok: false as const, code: error.code, ...(error.detail && { detail: error.detail }) };
        }
      },
      searchPageLabels: (input: unknown) => reader.searchPageLabels(input),
      readerTarget(request: unknown) {
        return validDeviceRequest(request) && (request.path.startsWith("/api/workspace/") || request.path.startsWith("/api/reader/") || request.path.startsWith("/api/history/changes/"))
          ? reader.target(request) : null;
      },
      readerPageTargets(request: unknown, after?: string) {
        if (!validDeviceRequest(request)) return null;
        return request.path.startsWith("/api/workspace/collections/") || request.path.split("?")[0] === "/api/workspace/reading"
          ? reader.collectionPageTargets(request, after) : reader.pageTargets(request, after);
      },
      registerCollectionReference: (resourceId: string, proof: HoldingProof) => reader.registerCollectionReference(resourceId, proof),
      personalRecords: (resourceId: string, proof: HoldingProof) => reader.personalRecords(resourceId, proof),
      projectTargets(request: unknown) {
        return validDeviceRequest(request) ? reader.projectTargets(request) : null;
      },
      transcriptionTargets(request: unknown, cached: unknown) {
        return validDeviceRequest(request) ? reader.transcriptionTargets(request,cached) : [];
      },
      registerReaderReference(target: {resourceId:string;sourceId:string}, grant: ReaderGrant) {
        return reader.registerReference(target,grant);
      },
      async request(request: unknown, grant?: ReaderGrant | (ReaderGrant | HoldingProof)[],nativeOcr = false) {
        if (!validDeviceRequest(request,nativeOcr)) return { statusCode: 403, body: { error: "device_operation_unavailable" } };
        if (request.method === "POST" && /\/api\/research-agent\/conversations\/[^/]+\/turns(?:\?|$)/u.test(request.path)
          && typeof request.body?.profileId === "string" && !gateway.hasGrant(request.body.profileId))
          return {statusCode:403, body:{error:"device_model_budget_required"}};
        const route = request.path.split("?")[0]!;
        const isDirectory = route === "/api/database-directory" || route === "/api/database-directory/capability-matrix";
        const router = request.path.startsWith("/api/workspace/") || isDirectory ? app : await app.deviceResearchApplication!();
        if (request.method === "POST" && request.path.startsWith("/api/ai-gateway/")) {
          const listing = await deviceModelListRequest(request, async () => {
            const reply = await router.inject({ method: "GET", url: "/api/ai-gateway/registry", headers: { cookie: "ac_session=" + secret } });
            return reply.statusCode === 200 ? reply.json<ModelRegistrySnapshot>() : null;
          });
          if (listing) return listing;
        }
        // Fastify's injection is thenable. Start it inside the per-request source authority scope.
        const inject = async () => await router.inject({ method: request.method, url: request.path,
          headers: { cookie: "ac_session=" + secret, origin: deviceOrigin, ...(request.body ? { "content-type": "application/json" } : {}) },
          ...(request.body ? { payload: request.body } : {}) });
        const targets = reader.projectTargets(request);
        const isReading = route === "/api/workspace/reading" || /^\/api\/workspace\/resources\/[^/]+\/reading$/u.test(route);
        const isCollection = isReading || route === "/api/workspace/collections" || route.startsWith("/api/workspace/collections/");
        const isTranscription = route === "/api/scholarly/corpus/search" || route === "/api/scholarly/transcriptions" || route.startsWith("/api/scholarly/transcriptions/");
        const decisions = request.method === "GET" && /^\/api\/research-agent\/runs\/([A-Za-z0-9_-]{1,128})\/proposals$/u.exec(route)?.[1];
        const confirm = request.method === "POST" && /^\/api\/research-agent\/proposals\/([A-Za-z0-9_-]{1,128})\/confirm$/u.exec(route)?.[1];
        const response = isTranscription || route.startsWith("/api/reader/") || route.startsWith("/api/history/changes") || route === "/api/search/global" ? await reader.runScholarlyReader(request,grant ?? [],inject)
          : decisions || confirm ? await reader.withAgentTranscriptions(accountId, decisions ? {kind:"decisions",runId:decisions} :
            {kind:"proposal",proposalId:confirm as string},host.deviceEvidence,inject)
          : isCollection ? await reader.runCollection(request, Array.isArray(grant) ? grant.filter(g => "holdingOnly" in g) : [], inject)
          : request.path.startsWith("/api/workspace/") ? grant && (Array.isArray(grant)
          ? grant.every((g): g is ReaderGrant => !("holdingOnly" in g)) && await reader.runList(request, grant, inject) : await reader.run(request, grant, inject)) : targets
          ? await reader.runProject(request, targets, grant ? (Array.isArray(grant) ? grant : [grant]) : [], inject)
          : request.path.startsWith("/api/research-agent/") ? await pages.withRequest(request,inject) : await inject();
        if (!response) return { statusCode: 404, body: { error: "not_found" } };
        const responseLimit = manuscriptDocumentPath.test(route) || manuscriptImportPath.test(route) ? 9 : 8;
        if (response.rawPayload.length > responseLimit * 1024 * 1024) return { statusCode: 413, body: { error: "device_response_too_large" } };
        if (response.statusCode === 503 && isDirectory) return { statusCode: 503, body: { error: "directory_unavailable" } };
        if (response.statusCode >= 500) {
          if (response.statusCode === 502 || response.statusCode === 503 || response.statusCode === 504) {
            try {
              const parsed = response.rawPayload.length ? response.json() as { error?: unknown } : null;
              if (parsed && typeof parsed.error === "string" && safeUpstream5xxErrors.has(parsed.error)) {
                return { statusCode: response.statusCode, body: { error: parsed.error } };
              }
            } catch { /* fall through to generic device_core_error */ }
          }
          return { statusCode: response.statusCode, body: { error: "device_core_error" } };
        }
        const body = response.rawPayload.length ? response.json() : null;
        if (route === localCloudOcrRequestPath && request.method === "POST" && response.statusCode === 200 && grant && !Array.isArray(grant) && !("holdingOnly" in grant) && typeof body?.job?.id === "string") {
          reader.trackCloudOcrJob(body.job.id, grant);
        }
        const ocrStatusJob = /^\/api\/reader\/local-ocr\/requests\/([A-Za-z0-9_-]{1,128})(?:\/cancel)?$/u.exec(route)?.[1];
        if (ocrStatusJob && body?.job && ["succeeded", "failed", "cancelled"].includes(body.job.state)) {
          reader.releaseCloudOcrJob(ocrStatusJob);
        }
        // Tree counts include private associations whose sources may have expired.
        // Only the open collection page resolves individual sources on this device.
        if (isCollection && body) {
          if (Array.isArray(body.collections)) for (const collection of body.collections) collection.itemCount = null;
          if (body.collection) body.collection.itemCount = null;
        }
        if (request.path.startsWith("/api/workspace/") && request.method === "GET" && Array.isArray(grant) && response.statusCode === 200 && body) body.coverage = "authorized_device_sources";
        return { statusCode: response.statusCode, body: body as unknown };
      },
      close: () => app.close(),
    };
  } catch (error) { await app.close(); throw error; }
}
