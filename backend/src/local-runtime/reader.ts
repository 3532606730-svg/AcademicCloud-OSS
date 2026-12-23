import { deviceGraphTargets } from "../research/device-graph-bindings.js";
import { formatMappedPage, type PageNumberingStyle } from "../contracts/page-numbering.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { SqliteWorkspaceRepository } from "../persistence/sqlite/workspace-repository.js";
import type { EvidenceSourceVersion, ReadingState, WorkspaceResource } from "../workspace/model.js";
import type { DevicePageAuthority } from "./agent-pages.js";
import { parseDesktopOcrReport } from "../research-agent/desktop-ocr.js";
import type { DeviceEvidence } from "./agent-pages.js";
import type { SourceVersion } from "../research-agent/contracts.js";
import type { DeviceTranscriptionTarget } from "../research-agent/device-transcription-tools.js";
import { ResearchToolError } from "../research-agent/tool-registry.js";
import type { DeviceRequest } from "./workstation.js";
import { DEVICE_RECORD_KINDS, devicePrivateRecordMatches, devicePrivateRecordSearchTargets } from "../retrieval/global-hybrid-search.js";
import { collectFootnotesFromDocument } from "../manuscripts/bibliography.js";

export interface ReaderGrant {
  accountId: string; resource: WorkspaceResource; checksum: string; size: number; expiresAt: number;
}
type ProjectTarget = {resourceId:string;sourceId?:string;libraryId?:string;holdingOnly?:number};
export type HoldingProof = Pick<ReaderGrant,"accountId"|"resource"|"expiresAt"> & {holdingOnly:true};
const identifier = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
const manuscriptCitations = /^\/api\/manuscripts\/([A-Za-z0-9_-]{1,128})\/bibliography$/u;
const deliverableBundle = /^\/api\/research-projects\/([A-Za-z0-9_-]{1,128})\/deliverable-bundle$/u;
const integrityCheck = /^\/api\/research-projects\/([A-Za-z0-9_-]{1,128})\/integrity-check$/u;
const provider = "device-reader-reference";
const readerChanges = `FROM account_change_history h JOIN (
  SELECT 'translation' AS kind, id, file_id, source_id, account_id FROM document_translations
  UNION ALL SELECT 'page_mapping', id, file_id, source_id, account_id FROM document_page_mappings
) b ON b.account_id = h.account_id AND b.id = h.entity_id AND b.kind = h.entity_type`;

export class DeviceReaderRepository extends SqliteWorkspaceRepository {
  private readonly scope = new AsyncLocalStorage<ReaderGrant[]>();
  private readonly holdings = new AsyncLocalStorage<HoldingProof[]>();
  private readonly agentSources=new AsyncLocalStorage<Map<string,DevicePageAuthority & {title:string}>>();
  private readonly collectionHoldings = new AsyncLocalStorage<HoldingProof[]>();
  private readonly privateOcrAuth = new AsyncLocalStorage<readonly DevicePageAuthority[]>();
  private readonly activeCloudOcr = new Map<string, { grant: ReaderGrant; deadline: number }>();
  constructor(private readonly db: SqliteDatabase, private readonly accountId: string,
    private readonly readVersions: (ids: string[]) => Promise<unknown>) {
    super(db);
    const current = this.scope;
    db.exec(`CREATE INDEX IF NOT EXISTS device_transcription_file_project
      ON classical_transcriptions(account_id,file_id,project_id) WHERE archived_at IS NULL AND source_id IS NOT NULL`);
    db.table("device_transcription_sources", {
      columns:["account_id","library_id","file_id","source_id","title"],
      *rows() {
        for (const grant of current.getStore() ?? []) {
          if (grant.accountId === accountId && grant.expiresAt > Date.now())
            yield [accountId,grant.resource.libraryId,grant.resource.resourceId,grant.resource.sourceId,grant.resource.title ?? null];
        }
      },
    });
  }

  /** Private host channel only. Resolve the current account's labels for the exact authorized hits, never entire ranges or notes. */
  searchPageLabels(input: unknown) {
    if (!input || typeof input !== "object") return [];
    const {accountId, libraryId, hits} = input as {accountId?:unknown; libraryId?:unknown; hits?:unknown};
    if (accountId !== this.accountId || !identifier(libraryId) || !Array.isArray(hits) || !hits.length || hits.length > 160 ||
      !hits.every(hit => identifier(hit?.fileId) && identifier(hit.sourceId) && Number.isSafeInteger(hit.page) &&
        hit.page >= 1 && hit.page <= 1_000_000)) return [];
    // One indexed range lookup per hit, with a single IPC round trip and a single SQLite snapshot.
    return this.db.prepare<[string,string,string],{idx:number; style:PageNumberingStyle; first:number; delta:number; prefix:string}>(`
      SELECT hit.key AS idx, m.numbering_style AS style, m.printed_start_number AS first,
        json_extract(hit.value,'$.page') - m.physical_start AS delta, m.citation_prefix AS prefix
      FROM json_each(?) hit CROSS JOIN document_page_mappings m
      WHERE m.account_id=? AND m.library_id=? AND m.file_id=json_extract(hit.value,'$.fileId')
        AND m.source_id=json_extract(hit.value,'$.sourceId') AND m.archived_at IS NULL
        AND json_extract(hit.value,'$.page') BETWEEN m.physical_start AND m.physical_end ORDER BY hit.key`)
      .all(JSON.stringify(hits), accountId, libraryId)
      .map(row => ({index:row.idx, citation:formatMappedPage(row.style,row.first,row.delta,row.prefix).citation}));
  }

  transcriptionTargets(request: DeviceRequest, cached: unknown): string[] {
    // Only the host can request online candidates. No page text or grant is implied by a match.
    if (cached !== "online" && !Array.isArray(cached)) return [];
    const url = new URL(request.path, "https://workstation.invalid");
    const root = "/api/scholarly/transcriptions";
    if (request.method === "POST" && url.pathname === "/api/search/global") {
      const librarySources = cached === "online" ? cached : cached.filter(source => source && identifier(source.resourceId) && identifier(source.sourceId) && identifier(source.libraryId));
      return devicePrivateRecordSearchTargets(this.db, this.accountId, librarySources, request.body ?? {});
    }
    if (cached !== "online" && !cached.every(identifier)) return [];
    if (url.pathname === "/api/history/changes" && request.method === "GET") {
      const type = url.searchParams.get("entityType");
      const file = url.searchParams.get("fileId");
      if (file !== null && (type !== "translation" || !identifier(file) || (cached !== "online" && !cached.includes(file)))) return [];
      const files = file !== null ? JSON.stringify([file]) : cached === "online" ? null : JSON.stringify(cached);
      return this.db.prepare<[string, string|null, string|null, string|null, string|null], { file_id: string }>(`
        SELECT b.file_id ${readerChanges}
        WHERE h.account_id = ? AND b.file_id IS NOT NULL AND b.source_id IS NOT NULL AND (? IS NULL OR h.entity_type=?)
          AND (? IS NULL OR b.file_id IN (SELECT value FROM json_each(?)))
        GROUP BY b.file_id ORDER BY max(h.rowid) DESC`)
        .all(this.accountId, type, type, files, files).map(row => row.file_id);
    }
    if (cached === "online") return [];
    if (request.method === "POST" && url.pathname === root)
      return cached.filter(id => id === request.body?.fileId);
    const id = url.pathname.startsWith(root + "/") && url.pathname.slice(root.length + 1);
    if (id && identifier(id) && ["GET","PATCH","DELETE"].includes(request.method)) {
      const row = this.db.prepare<[string,string],{file_id:string|null}>("SELECT file_id FROM classical_transcriptions WHERE id=? AND account_id=? AND archived_at IS NULL").get(id,this.accountId);
      return cached.filter(file => file === row?.file_id);
    }
    const translationList = url.pathname === "/api/reader/translations" && request.method === "GET";
    const list = translationList || (url.pathname === root && request.method === "GET");
    if (!list && !(url.pathname === "/api/scholarly/corpus/search" && request.method === "POST")) return [];
    if (!list) {
      const project = request.body?.projectId ?? null;
      if (project !== null && !identifier(project)) return [];
      return [...new Set((["classical_transcriptions","document_translations","research_project_evidence"] as const)
        .flatMap(table => this.recordFiles(table,cached,null,project)))];
    }
    const project = url.searchParams.get("projectId");
    if (project !== null && !identifier(project)) return [];
    const fileId = url.searchParams.get("fileId");
    return this.recordFiles(translationList ? "document_translations" : "classical_transcriptions",cached,fileId,project);
  }

  private recordFiles(table: "document_translations" | "classical_transcriptions" | "research_project_evidence",
    cached: string[], fileId: string | null, project: string | null) {
    return this.db.prepare<[string,string|null,string|null,string,string|null,string|null],{file_id:string}>(`
      SELECT c.value AS file_id FROM json_each(?) c WHERE (? IS NULL OR c.value=?) AND EXISTS (
        SELECT 1 FROM ${table} t
        WHERE t.account_id=? AND t.file_id=c.value AND t.archived_at IS NULL AND t.source_id IS NOT NULL
        AND (? IS NULL OR t.project_id=?) AND (t.project_id IS NULL OR EXISTS (
          SELECT 1 FROM research_projects p WHERE p.id=t.project_id AND p.account_id=t.account_id
          AND p.archived_at IS NULL AND p.status<>'archived')))`)
      .all(JSON.stringify([...new Set(cached)]),fileId,fileId,this.accountId,project,project).map(row=>row.file_id);
  }

  async runScholarlyReader<T>(request: DeviceRequest, proofs: ReaderGrant | (ReaderGrant | HoldingProof)[], execute: () => Promise<T>): Promise<T|null> {
    if (!Array.isArray(proofs)) return this.run(request,proofs,execute);
    // The host verifies cached originals in batches. Only these read-only queries
    // combine batches so SQLite can order and limit bound and unbound records together.
    const route = request.path.split("?")[0];
    const combinedRead = (request.method === "GET" && (route === "/api/scholarly/transcriptions" ||
      route === "/api/reader/translations")) || (request.method === "POST" && route === "/api/scholarly/corpus/search");
    if (proofs.length > 128 && !combinedRead) return null;
    const grants = proofs.filter((p): p is ReaderGrant => !("holdingOnly" in p));
    // Global search already matched candidate IDs inside Core; SQL rechecks the exact granted
    // version and search filters. Other operations can address one specific record.
    const ids = grants.map(g => g.resource?.resourceId);
    const allowed = new Set(request.method === "POST" && request.path === "/api/search/global" ? ids : this.transcriptionTargets(request, ids));
    if (grants.length !== proofs.length || new Set(ids).size !== ids.length ||
      grants.some(g => !allowed.has(g.resource?.resourceId) || !this.validGrant({resourceId:g.resource.resourceId},g))) return null;
    if (request.method === "POST" && request.path.split("?")[0] === "/api/scholarly/transcriptions")
      for (const grant of grants) this.recordReference(grant);
    try {
      const value = await this.scope.run(grants,execute);
      return grants.some(g => g.expiresAt <= Date.now()) ? null : value;
    } finally { grants.length=0; }
  }

  private transcriptionProposals(target: Exclude<DeviceTranscriptionTarget,{kind:"records"|"mapping"}>) {
    const args: string[]=[this.accountId];
    const action = "json_extract(p.body_json,'$.input.workstationWriteAction')";
    const filters=["p.account_id=?",`${action} IN ('save_document_page_mapping','save_classical_transcription','save_document_translation','revise_document_translation')`];
    if (target.runId) { filters.push("p.run_id=?"); args.push(target.runId); }
    if (target.kind==="draft" || target.kind==="revision") { filters.push("p.tool_call_id=?"); args.push(target.callId); }
    if (target.kind==="proposal") { filters.push("p.id=?"); args.push(target.proposalId); }
    if (target.kind==="decisions") filters.push("EXISTS (SELECT 1 FROM research_agent_human_approvals a WHERE a.proposal_id=p.id AND a.account_id=p.account_id AND a.state IN ('pending','approved'))");
    const bindings=this.db.prepare<string[],{fileId:string|null;sourceId:string|null;libraryId:string|null;action:string;page:number|null}>(`
      WITH bound(action,source) AS (SELECT ${action},CASE ${action}
        WHEN 'revise_document_translation' THEN json_extract(body_json,'$.proposal.before')
        ELSE json_extract(body_json,'$.proposal.after.input') END
        FROM research_agent_proposals p WHERE ${filters.join(" AND ")} ORDER BY p.created_at,p.id LIMIT 64)
      SELECT json_extract(source,'$.fileId') fileId,json_extract(source,'$.sourceId') sourceId,
        json_extract(source,'$.libraryId') libraryId,action,json_extract(source,'$.physicalPage') page FROM bound`).all(...args);
    const resolve=(target.kind==="proposal" || target.kind==="decisions") && target.proposalSource;
    if (!resolve) return bindings;
    return bindings.filter(({action,fileId,sourceId,libraryId,page})=>{
      const source=fileId && resolve(action,fileId,page);
      return source && source.resourceId===fileId && source.sourceId===sourceId && source.libraryId===libraryId;
    });
  }

  async withAgentTranscriptions<T>(accountId:string,target:DeviceTranscriptionTarget,host:DeviceEvidence|undefined,work:()=>T|Promise<T>): Promise<T> {
    if (accountId!==this.accountId) throw new ResearchToolError("not_found_or_forbidden");
    let bindings:{fileId:string|null;sourceId:string|null;libraryId:string|null}[]=target.kind==="records" || target.kind==="mapping" ? [] : this.transcriptionProposals(target);
    let files:string[];
    if (target.kind==="records") {
      const cached=target.fileId ? [target.fileId] : await host?.(accountId,"transcription_files",null);
      if (!Array.isArray(cached) || !cached.every(identifier)) throw new ResearchToolError("capability_unavailable");
      const filter=new URLSearchParams();
      if (target.projectId) filter.set("projectId",target.projectId);
      if (target.fileId) filter.set("fileId",target.fileId);
      const path = target.translations ? "/api/reader/translations" : "/api/scholarly/transcriptions";
      files=target.corpus ? this.transcriptionTargets({method:"POST",path:"/api/scholarly/corpus/search",
        body:target.projectId ? {projectId:target.projectId} : {}},cached)
        : this.transcriptionTargets({method:"GET",path:path+"?"+filter},cached);
    } else if (target.kind==="mapping") {
      files=[target.fileId];
    } else {
      if (target.kind==="revision" && !bindings.length) {
        bindings=this.db.prepare<[string,string,string|null,string|null],{fileId:string;sourceId:string;libraryId:string}>(`
          SELECT file_id fileId,source_id sourceId,library_id libraryId FROM document_translations
          WHERE account_id=? AND id=? AND archived_at IS NULL AND file_id IS NOT NULL AND source_id IS NOT NULL
          AND (? IS NULL OR project_id=?) AND (project_id IS NULL OR EXISTS (
            SELECT 1 FROM research_projects p WHERE p.id=document_translations.project_id AND p.account_id=document_translations.account_id
              AND p.archived_at IS NULL AND p.status<>'archived'))`).all(accountId,target.translationId,target.projectScope??null,target.projectScope??null);
      }
      files=target.kind==="draft" && !bindings.length ? [target.fileId] : [...new Set(bindings.map(p=>p.fileId).filter(identifier))];
      if (target.kind==="draft" && target.projectScope && !this.db.prepare(`SELECT 1 FROM research_project_sources s
        JOIN research_projects p ON p.id=s.project_id AND p.account_id=s.account_id
        WHERE s.account_id=? AND s.project_id=? AND s.file_id=? AND s.archived_at IS NULL
        AND p.archived_at IS NULL AND p.status<>'archived' LIMIT 1`).get(accountId,target.projectScope,target.fileId)) files=[];
    }
    const selected = target.selectedSource;
    if (selected) {
      const matches = bindings.some(p => p.fileId === selected.resourceId && p.sourceId === selected.sourceId && p.libraryId === selected.libraryId);
      files = files.filter(file => file === selected.resourceId && (!bindings.length || matches));
    }
    // A file can have records for multiple generations. The Reader identifies the current one.
    const editions = new Map<string, {resourceId:string; sourceId:string; libraryId:string}>();
    if (target.kind==="mapping" && selected && target.fileId===selected.resourceId &&
        target.libraryId===selected.libraryId && target.sourceId===selected.sourceId)
      editions.set(target.fileId,{resourceId:target.fileId,sourceId:target.sourceId,libraryId:target.libraryId});
    if (target.kind==="draft" && !bindings.length && selected && files.includes(selected.resourceId))
      editions.set(selected.resourceId, {resourceId:selected.resourceId,sourceId:selected.sourceId,libraryId:selected.libraryId});
    for (const {fileId,sourceId,libraryId} of bindings) {
      if (!identifier(fileId) || !identifier(sourceId) || !identifier(libraryId) || !files.includes(fileId)) continue;
      if (selected && (selected.sourceId!==sourceId || selected.libraryId!==libraryId)) continue;
      const prior = editions.get(fileId);
      if (prior && (prior.sourceId!==sourceId || prior.libraryId!==libraryId)) throw new ResearchToolError("source_changed");
      editions.set(fileId,{resourceId:fileId,sourceId,libraryId});
    }
    let requested = [...editions.values()];
    let cached = files.filter(file=>!editions.has(file));
    if (target.kind==="records" && !target.corpus && target.fileId && files.includes(target.fileId)) {
      // Never fall back to cached permissions on refusal. Unfiltered lists and corpus discovery remain cache-only.
      cached=[];
      requested=this.db.prepare<[string,string,string|null,string|null],{resourceId:string;sourceId:string;libraryId:string}>(`
        SELECT DISTINCT file_id resourceId,source_id sourceId,library_id libraryId
        FROM ${target.translations ? "document_translations" : "classical_transcriptions"} AS records
        WHERE account_id=? AND file_id=? AND archived_at IS NULL AND source_id IS NOT NULL AND library_id IS NOT NULL
        AND (? IS NULL OR project_id=?) AND (project_id IS NULL OR EXISTS (
          SELECT 1 FROM research_projects p WHERE p.id=records.project_id AND p.account_id=records.account_id
            AND p.archived_at IS NULL AND p.status<>'archived'))`).all(accountId,target.fileId,target.projectId??null,target.projectId??null)
        .filter(row=>identifier(row.libraryId) && identifier(row.sourceId) &&
          (!selected || (selected.libraryId===row.libraryId && selected.sourceId===row.sourceId)));
    }
    const originals: ReaderGrant[] = [];
    for (let offset=0;offset<requested.length;offset+=150) {
      const batch=requested.slice(offset,offset+150);
      const reply=await host?.(accountId,"project_grants",batch);
      if (!Array.isArray(reply)) throw new ResearchToolError("capability_unavailable");
      for (const grant of reply) {
        const resource=grant?.resource;
        if (!resource || !batch.some(p=>p.resourceId===resource.resourceId && p.libraryId===resource.libraryId &&
            p.sourceId===resource.sourceId)) throw new ResearchToolError("source_changed");
        originals.push(grant);
      }
    }
    for (let offset=0; offset<cached.length; offset+=128) {
      const batch = cached.slice(offset,offset+128);
      const reply = await host?.(accountId,"transcription_grants",batch);
      if (!Array.isArray(reply) || reply.length>batch.length) throw new ResearchToolError("capability_unavailable");
      for (const grant of reply) {
        if (!batch.includes(grant?.resource?.resourceId)) throw new ResearchToolError("source_changed");
        originals.push(grant);
      }
    }
    if (originals.length>files.length) throw new ResearchToolError("capability_unavailable");
    const grants:ReaderGrant[]=[];
    for (const grant of originals) {
      if (!grant || "holdingOnly" in grant || !files.includes(grant.resource?.resourceId) ||
        !this.validGrant({resourceId:grant.resource.resourceId},grant) || grants.some(g=>g.resource.resourceId===grant.resource.resourceId))
        throw new ResearchToolError("source_changed");
      if (target.kind==="mapping" && (grant.resource.libraryId!==target.libraryId ||
          (target.sourceId!==undefined && grant.resource.sourceId!==target.sourceId))) continue;
      if (selected && (grant.resource.sourceId !== selected.sourceId || grant.resource.libraryId !== selected.libraryId)) continue;
      if (!bindings.length || bindings.some(p=>p.fileId===grant.resource.resourceId && p.sourceId===grant.resource.sourceId && p.libraryId===grant.resource.libraryId))
        grants.push(grant);
    }
    if (target.kind==="draft" && !bindings.length) for (const grant of grants) this.recordReference(grant);
    try {
      const value=await this.scope.run(grants,work);
      if (grants.some(g=>g.expiresAt<=Date.now())) throw new ResearchToolError("source_changed");
      return value;
    } finally { grants.length=0; }
  }

  /** Run an assistant's workspace search with the originals that matching page notes, evidence cards and translations quote.
   * A match only names candidates. The host proves every exact edition for this one call. Saved transcriptions keep their own tools. */
  async withAgentSearch<T>(accountId: string, input: Record<string, unknown>, host: DeviceEvidence | undefined, work: () => T): Promise<{value: T; unchecked: number}> {
    if (accountId !== this.accountId || !host) throw new ResearchToolError("not_found_or_forbidden");
    const matches = devicePrivateRecordMatches(this.db, accountId, "online", input, DEVICE_RECORD_KINDS.filter(kind => kind !== "transcription"));
    const files = [...new Set(matches.map(match => match.resourceId))], wanted = files.slice(0, 128);
    const grants = new Map<string, ReaderGrant>();
    const prove = async (kind: "transcription_grants" | "project_grants", request: unknown) => {
      const reply = await host(accountId, kind, request).catch(() => null);
      if (!Array.isArray(reply)) return false;
      for (const grant of reply as ReaderGrant[]) {
        const {resourceId, sourceId} = grant?.resource ?? {};
        if (!("holdingOnly" in grant) && matches.some(match => match.resourceId === resourceId && match.sourceId === sourceId) &&
          !grants.has(resourceId!) && this.validGrant({resourceId: resourceId!, sourceId: sourceId!}, grant)) grants.set(resourceId!, grant);
      }
      return true;
    };
    // Originals kept on this device are checked together. Only the others need a request each.
    let complete = !wanted.length || await prove("transcription_grants", wanted);
    const others = matches.filter(match => wanted.includes(match.resourceId) && !grants.has(match.resourceId));
    for (let offset = 0; offset < others.length; offset += 150)
      complete = await prove("project_grants", others.slice(offset, offset + 150)) && complete;
    const proven = [...grants.values()];
    const value = this.scope.run(proven, work);
    if (proven.some(grant => grant.expiresAt <= Date.now())) throw new ResearchToolError("source_changed");
    return {value, unchecked: files.length - wanted.length + (complete ? 0 : wanted.length - grants.size)};
  }

  async withAgentPrivateOcr<T>(accountId: string, source: SourceVersion, libraryId: string,
    host: DeviceEvidence | undefined, work: () => T | Promise<T>): Promise<T> {
    if (accountId !== this.accountId || !host) throw new ResearchToolError("not_found_or_forbidden");
    if (!identifier(libraryId) || ![source.resourceId, source.sourceId, source.artifactId, source.artifactVersionId].every(identifier)) {
      throw new ResearchToolError("invalid_input");
    }
    const [rawAuth, rawGrants] = await Promise.all([
      host(accountId, "source", { resourceId: source.resourceId, sourceId: source.sourceId }),
      host(accountId, "transcription_grants", [source.resourceId]),
    ]);
    const pageAuth = rawAuth as DevicePageAuthority | null;
    if (!pageAuth || !pageAuth.source || !Number.isSafeInteger(pageAuth.expiresAt) || pageAuth.expiresAt <= Date.now()) {
      throw new ResearchToolError("not_found_or_forbidden");
    }
    if (pageAuth.libraryId !== libraryId || pageAuth.source.resourceId !== source.resourceId
      || pageAuth.source.sourceId !== source.sourceId || pageAuth.source.artifactId !== source.artifactId
      || pageAuth.source.artifactVersionId !== source.artifactVersionId) {
      throw new ResearchToolError("source_changed");
    }
    if (!Array.isArray(rawGrants)) throw new ResearchToolError("not_found_or_forbidden");
    const grant = (rawGrants as ReaderGrant[]).find(g => g && !("holdingOnly" in g)
      && this.validGrant({ resourceId: source.resourceId, sourceId: source.sourceId }, g)
      && g.resource.libraryId === libraryId);
    if (!grant) throw new ResearchToolError("not_found_or_forbidden");
    const grants: ReaderGrant[] = [...(this.scope.getStore() ?? []),grant];
    try {
      const value = await this.scope.run(grants, () => this.privateOcrAuth.run([...(this.privateOcrAuth.getStore() ?? []),pageAuth],work));
      if (grant.expiresAt <= Date.now() || pageAuth.expiresAt <= Date.now()) throw new ResearchToolError("source_changed");
      return value;
    } finally { grants.length = 0; }
  }

  activePrivateOcr(accountId: string, libraryId: string, source: SourceVersion): boolean {
    const current = this.agentPrivateOcrSource(accountId,source.resourceId,source.sourceId);
    return current?.libraryId === libraryId && current.source.artifactId === source.artifactId
      && current.source.artifactVersionId === source.artifactVersionId;
  }

  agentPrivateOcrSource(accountId: string, resourceId: string, sourceId: string) {
    if (accountId !== this.accountId) return null;
    const auth = this.privateOcrAuth.getStore()?.findLast(grant => grant.expiresAt > Date.now()
      && grant.source.resourceId === resourceId && grant.source.sourceId === sourceId);
    return auth ? { source:auth.source, libraryId:auth.libraryId } : null;
  }

  override async evidenceSourceVersions(accountId: string, ids: string[]): Promise<EvidenceSourceVersion[]> {
    if (accountId !== this.accountId) return [];
    const found: EvidenceSourceVersion[] = [];
    let validUntil = Infinity;
    for (let start = 0; start < ids.length; start += 16) {
      const batch = ids.slice(start, start + 16);
      const rows = await this.readVersions(batch);
      if (!Array.isArray(rows) || rows.length > batch.length) throw new Error("source_verification_unavailable");
      const expected = new Set(batch);
      for (const row of rows) {
        if (!row || !expected.delete(row.resourceId) || !identifier(row.sourceId) || !Number.isSafeInteger(row.expiresAt)
          || (row.libraryId !== null && !identifier(row.libraryId))) throw new Error("source_verification_unavailable");
        validUntil = Math.min(validUntil, row.expiresAt);
        found.push({resourceId: row.resourceId, libraryId: row.libraryId, sourceId: row.sourceId, legacyVersionId: null});
      }
    }
    if (Date.now() >= validUntil) throw new Error("source_verification_unavailable");
    return found;
  }

  target(request: DeviceRequest): {resourceId: string; sourceId?: string} | null {
    const url = new URL(request.path, "https://workstation.invalid");
    const [, , , collection, id, child] = url.pathname.split("/");
    let resourceId: unknown, sourceId: unknown;
    if (collection === "changes" && child === "undo" && request.method === "POST" && id) {
      return this.db.prepare<[string, string], { resourceId: string; sourceId: string }>(`
        SELECT b.file_id AS resourceId, b.source_id AS sourceId ${readerChanges}
        WHERE h.account_id = ? AND h.id = ? AND b.file_id IS NOT NULL AND b.source_id IS NOT NULL`)
        .get(this.accountId, id) ?? null;
    }
    if (collection === "local-ocr") {
      if (id === "requests" && request.method === "POST" && !child) {
        resourceId = request.body?.resourceId;
        sourceId = request.body?.sourceId;
      } else if (id === "requests" && child && (request.method === "GET" || request.method === "POST")) {
        this.pruneCloudOcr();
        const tracked = this.activeCloudOcr.get(child);
        if (tracked && tracked.grant.expiresAt > Date.now()) {
          return { resourceId: tracked.grant.resource.resourceId, sourceId: tracked.grant.resource.sourceId };
        }
        return this.db.prepare<[string,string],{resourceId:string;sourceId:string}>(
          "SELECT file_id AS resourceId, source_id AS sourceId FROM personal_local_ocr_request_events WHERE account_id=? AND job_id=? ORDER BY sequence DESC LIMIT 1",
        ).get(this.accountId,child) ?? null;
      } else if ((id === "results" || id === "book-progress") && request.method === "GET" && !child) {
        if (url.searchParams.getAll("resourceId").length !== 1 || url.searchParams.getAll("sourceId").length !== 1) return null;
        resourceId = url.searchParams.get("resourceId");
        sourceId = url.searchParams.get("sourceId");
      } else if (id === "results" && child && (request.method === "GET" || request.method === "PATCH")) {
        return this.db.prepare<[string,string],{resourceId:string;sourceId:string}>(
          "SELECT file_id AS resourceId, source_id AS sourceId FROM personal_local_ocr_results WHERE id=? AND account_id=?",
        ).get(child, this.accountId) ?? null;
      }
    } else if (collection === "translations" || collection === "page-mappings") {
      if (collection === "translations" && id && request.method === "PATCH") {
        return this.db.prepare<[string,string],{resourceId:string;sourceId:string}>(`SELECT file_id AS resourceId,source_id AS sourceId
          FROM document_translations WHERE id=? AND account_id=? AND archived_at IS NULL AND file_id IS NOT NULL AND source_id IS NOT NULL`)
          .get(id,this.accountId) ?? null;
      }
      if (request.method === "GET") {
        if (url.searchParams.getAll("fileId").length !== 1 || url.searchParams.getAll("sourceId").length > 1) return null;
        resourceId = url.searchParams.get("fileId");
        sourceId = url.searchParams.get("sourceId") ?? undefined;
      } else {
        resourceId = request.body?.fileId;
        sourceId = request.body?.sourceId;
      }
    } else if (collection === "resources") {
      resourceId = id;
      if (child === "progress" && request.method === "PUT") sourceId = request.body?.sourceId;
    } else if (collection === "notes" || collection === "highlights") {
      if (id) {
        const table = collection === "notes" ? "personal_page_notes" : "personal_text_highlights";
        return this.db.prepare<[string,string],{resourceId:string;sourceId:string}>(`SELECT file_id AS resourceId,source_id AS sourceId FROM ${table} WHERE account_id=? AND id=?`).get(this.accountId,id) ?? null;
      }
      if (request.method === "GET") {
        if (url.searchParams.getAll("resourceId").length !== 1 || url.searchParams.getAll("sourceId").length > 1) return null;
        resourceId = url.searchParams.get("resourceId");
        if (collection === "highlights") sourceId = url.searchParams.get("sourceId");
      } else {
        resourceId = request.body?.resourceId;
        sourceId = request.body?.sourceId;
      }
    }
    if (!identifier(resourceId) || (sourceId !== undefined && !identifier(sourceId))) return null;
    return { resourceId, ...(typeof sourceId === "string" && { sourceId }) };
  }

  async run<T>(request: DeviceRequest, grant: ReaderGrant, execute: () => Promise<T>): Promise<T|null> {
    const target = this.target(request);
    if (!target || !this.validGrant(target, grant)) return null;
    if (request.method !== "GET") this.recordReference(grant);
    const pendingKey = request.method === "POST" && request.path.split("?")[0] === "/api/reader/local-ocr/requests"
      ? `pending:${grant.resource.resourceId}:${grant.resource.sourceId}` : null;
    if (pendingKey) this.activeCloudOcr.set(pendingKey, { grant, deadline: Math.min(grant.expiresAt, Date.now() + 180_000) });
    const grants = [grant];
    try {
      const response = await this.scope.run(grants, execute);
      return grant.expiresAt > Date.now() ? response : null;
    } finally {
      grants.length = 0;
      if (pendingKey) this.activeCloudOcr.delete(pendingKey);
    }
  }
  projectTargets(request: DeviceRequest): ProjectTarget[] | null {
    const path = request.path.split("?")[0]!;
    if (request.method === "GET" && (path === "/api/scholarly/knowledge-graph" || path === "/api/scholarly/backlinks")) {
      const query = new URL(request.path,"https://device.invalid").searchParams;
      if (path === "/api/scholarly/backlinks") {
        const entityKind=query.get("kind"), entityId=query.get("id");
        if (!entityKind || !entityId) return [];
        return deviceGraphTargets(this.db,this.accountId,null,{entityKind,entityId});
      }
      const project=query.get("projectId") || null;
      return project && !identifier(project) ? [] : deviceGraphTargets(this.db,this.accountId,project,{});
    }
    if (request.method === "POST" && path === "/api/scholarly/links") {
      const fields=request.body;
      if (!fields || typeof fields.fromKind !== "string" || (fields.projectId != null && !identifier(fields.projectId))) return [];
      return deviceGraphTargets(this.db,this.accountId,fields.projectId ?? null,fields);
    }
    const manuscript = request.method === "POST" && manuscriptCitations.exec(path)?.[1];
    if (manuscript) {
      const targets = this.db.prepare<[string,string],ProjectTarget>(`SELECT DISTINCT s.file_id resourceId,s.source_id sourceId,s.library_id libraryId,1 holdingOnly
        FROM research_manuscripts m JOIN research_project_sources s ON s.project_id=m.project_id AND s.account_id=m.account_id
        WHERE m.id=? AND m.account_id=? AND s.archived_at IS NULL AND s.kind='library_holding' AND s.source_id IS NOT NULL`).all(manuscript,this.accountId);
      // Earlier manuscripts can cite a Library edition directly, without a project-source row.
      const draft = this.db.prepare<[string,string], {content_json:string}>(`SELECT content_json FROM research_manuscripts
        WHERE id=? AND account_id=? AND footnote_count>0`).get(manuscript,this.accountId);
      if (!draft) return targets;
      const known = new Set(targets.map(item => JSON.stringify([item.libraryId,item.resourceId,item.sourceId])));
      for (const {sourceLink: link} of collectFootnotesFromDocument(JSON.parse(draft.content_json))) {
        if (!link || link.projectSourceId || !identifier(link.fileId) || !identifier(link.sourceId) || !identifier(link.libraryId)) continue;
        const key = JSON.stringify([link.libraryId,link.fileId,link.sourceId]);
        if (known.has(key)) continue;
        known.add(key);
        targets.push({resourceId:link.fileId, sourceId:link.sourceId, libraryId:link.libraryId, holdingOnly:1});
      }
      return targets;
    }
    const selection=request.method==="GET" && /^\/api\/projects\/([A-Za-z0-9_-]{1,128})\/evidence\/([A-Za-z0-9_-]{1,128})\/quotation$/u.exec(path);
    if(selection) {
      return this.db.prepare<[string,string,string],ProjectTarget>(`SELECT file_id resourceId,source_id sourceId,library_id libraryId FROM research_project_evidence
        WHERE account_id=? AND project_id=? AND id=? AND file_id IS NOT NULL AND source_id IS NOT NULL AND archived_at IS NULL`)
        .all(this.accountId,selection[1]!,selection[2]!);
    }
    const project = /^\/api\/projects\/([A-Za-z0-9_-]{1,128})(?:\/(?:evidence|sources))?$/u.exec(path)?.[1];
    const checked = request.method === "GET" && integrityCheck.exec(path)?.[1];
    if (checked) return this.citedHoldings(checked, new URLSearchParams(request.path.split("?")[1]).get("manuscriptId"));
    const bundle = request.method === "POST" && deliverableBundle.exec(path)?.[1];
    const readProject = request.method === "GET" ? project : bundle;
    if (readProject && readProject !== "evidence-destinations") {
      const targets = this.db.prepare<[string,string,string,string],ProjectTarget>(
        `SELECT resourceId, sourceId, libraryId, MIN(holdingOnly) holdingOnly FROM (
           SELECT file_id resourceId,source_id sourceId,library_id libraryId,1 holdingOnly FROM research_project_sources WHERE project_id=? AND account_id=? AND archived_at IS NULL AND file_id IS NOT NULL AND source_id IS NOT NULL
           UNION ALL SELECT file_id,source_id,library_id,0 FROM research_project_evidence WHERE project_id=? AND account_id=? AND archived_at IS NULL AND file_id IS NOT NULL AND source_id IS NOT NULL
         ) GROUP BY resourceId,sourceId,libraryId`
      ).all(readProject,this.accountId,readProject,this.accountId);
      return bundle ? [...targets, ...this.citedHoldings(bundle, identifier(request.body?.manuscriptId) ? request.body.manuscriptId : null)] : targets;
    }
    if (request.method === "POST" && project && path.endsWith("/sources") && request.body?.kind === "library_holding") {
      const {fileId,libraryId} = request.body;
      return identifier(fileId) && identifier(libraryId) ? [{resourceId:fileId,libraryId,holdingOnly:1}] : [];
    }
    if (request.method === "POST" && project && path.endsWith("/evidence") && request.body?.readerCapture) {
      const {fileId,sourceId} = request.body;
      return identifier(fileId) && identifier(sourceId) ? [{resourceId:fileId,sourceId}] : [];
    }
    if (request.method === "POST" && project && path.endsWith("/evidence") && identifier(request.body?.projectSourceId)) {
      // The manual evidence form names an existing association. Its identifier grants no authority to quote the PDF.
      return this.db.prepare<[string,string,string],ProjectTarget>(`SELECT file_id resourceId,source_id sourceId,library_id libraryId
        FROM research_project_sources WHERE account_id=? AND project_id=? AND id=? AND archived_at IS NULL
        AND kind='library_holding' AND file_id IS NOT NULL AND source_id IS NOT NULL`).all(this.accountId,project,request.body.projectSourceId);
    }
    const evidence = /^\/api\/evidence\/([A-Za-z0-9_-]{1,128})$/u.exec(path)?.[1];
    if (request.method === "PATCH" && evidence) {
      return this.db.prepare<[string,string],{resourceId:string;sourceId:string}>(
        "SELECT file_id resourceId,source_id sourceId FROM research_project_evidence WHERE id=? AND account_id=? AND file_id IS NOT NULL AND source_id IS NOT NULL"
      ).all(evidence,this.accountId);
    }
    return null;
  }

  /** The Library documents that the notes of a project's drafts refer to, directly or through a source or an evidence card. */
  private citedHoldings(projectId: string, manuscriptId: string | null): ProjectTarget[] {
    type Reference = {library_id:string | null;file_id:string | null;project_source_id?:string | null};
    const find = (table: "research_project_sources" | "research_project_evidence", more = "") => new Map(this.db.prepare<[string,string],Reference & {id:string}>(
      `SELECT id,library_id,file_id${more} FROM ${table} WHERE project_id=? AND account_id=? AND archived_at IS NULL`).all(projectId,this.accountId).map(row => [row.id,row]));
    const sources = find("research_project_sources"), cards = find("research_project_evidence",",project_source_id");
    const targets = new Map<string,ProjectTarget>();
    for (const {content_json} of this.db.prepare<[string,string,string | null,string | null],{content_json:string}>(`SELECT content_json FROM research_manuscripts
      WHERE project_id=? AND account_id=? AND archived_at IS NULL AND footnote_count>0 AND (? IS NULL OR id=?)`).all(projectId,this.accountId,manuscriptId,manuscriptId)) {
      for (const {sourceLink: link} of collectFootnotesFromDocument(JSON.parse(content_json))) {
        if (!link) continue;
        const card = cards.get(link.evidenceCardId ?? ""), source = sources.get(link.projectSourceId ?? card?.project_source_id ?? "");
        const libraryId = link.libraryId ?? card?.library_id ?? source?.library_id, resourceId = link.fileId ?? card?.file_id ?? source?.file_id;
        // The edition is left open, so that a replaced file is reported as replaced and not as missing.
        if (identifier(libraryId) && identifier(resourceId)) targets.set(libraryId + " " + resourceId,{resourceId,libraryId,holdingOnly:1});
      }
    }
    return [...targets.values()];
  }

  async readAgentCitations<T>(account: string, projectId: string, manuscriptId: string | null, host: DeviceEvidence | undefined, read: () => T): Promise<T> {
    if (account !== this.accountId || !host || !identifier(projectId) || (manuscriptId !== null && !identifier(manuscriptId)))
      throw new ResearchToolError("not_found_or_forbidden");
    return this.withProjectGrants({method:"GET",path:`/api/research-projects/${projectId}/integrity-check`}, this.citedHoldings(projectId,manuscriptId), host, read);
  }

  async readAgentProject<T>(account: string, projectId: string, manuscriptId: string | null,
    host: DeviceEvidence | undefined, read: () => T, graph?: Record<string, unknown>): Promise<T> {
    if (account !== this.accountId || !host || !identifier(projectId) || (manuscriptId !== null && !identifier(manuscriptId)))
      throw new ResearchToolError("not_found_or_forbidden");
    const request: DeviceRequest = {method:"GET",path:"/api/projects/"+projectId};
    const targets = graph ? deviceGraphTargets(this.db,this.accountId,projectId,graph) : this.projectTargets(request)!;
    if (manuscriptId) {
      const citations = this.projectTargets({method:"POST",path:"/api/manuscripts/"+manuscriptId+"/bibliography"})!;
      const known = new Set(targets.map(t=>JSON.stringify([t.libraryId,t.resourceId,t.sourceId])));
      for (const citation of citations) {
        if (!known.has(JSON.stringify([citation.libraryId,citation.resourceId,citation.sourceId]))) targets.push(citation);
      }
    }
    return this.withProjectGrants(request,targets,host,read);
  }

  private async withProjectGrants<T>(request: DeviceRequest, targets: ProjectTarget[], host: DeviceEvidence, read: () => T): Promise<T> {
    const grants: (ReaderGrant | HoldingProof)[] = [];
    for (let offset=0; offset<targets.length; offset+=150) {
      const batch = await host(this.accountId,"project_grants",targets.slice(offset,offset+150));
      if (!Array.isArray(batch)) throw new ResearchToolError("not_found_or_forbidden");
      grants.push(...batch);
    }
    const result = await this.runProject(request,targets,grants,read);
    if (result === null || grants.some(g=>g.expiresAt <= Date.now())) throw new ResearchToolError("source_changed");
    return result;
  }

  runProject<T>(request: DeviceRequest, targets: ProjectTarget[], grants: (ReaderGrant | HoldingProof)[], execute: () => T): T | null {
    const accepted: ReaderGrant[] = [], holdings: HoldingProof[] = [];
    for (const grant of grants) {
      if ("holdingOnly" in grant) {
        if (grant.accountId === this.accountId && grant.expiresAt > Date.now() && identifier(grant.resource?.sourceId) &&
          targets.some(t => t.holdingOnly && grant.resource.libraryId === t.libraryId && grant.resource.resourceId === t.resourceId &&
            (!t.sourceId || grant.resource.sourceId === t.sourceId))) holdings.push(grant);
      } else if (targets.some(target => (!target.libraryId || target.libraryId === grant.resource?.libraryId) && this.validGrant(target,grant))) accepted.push(grant);
    }
    const path = request.path.split("?")[0]!;
    const mutatesResearch = request.method !== "GET" && !manuscriptCitations.test(path) && !deliverableBundle.test(path);
    if (mutatesResearch && (targets.length !== accepted.length + holdings.length ||
      (request.body?.readerCapture && !accepted.length))) return null;
    if (mutatesResearch) for (const grant of accepted) this.recordReference(grant);
    return this.holdings.run(holdings,() => this.scope.run(accepted,execute));
  }

  scopedHolding(accountId: string, libraryId: string, fileId: string, metadataOnly = false) {
    const grants = [...(this.scope.getStore() ?? []), ...(metadataOnly ? this.holdings.getStore() ?? [] : []),
      ...(metadataOnly ? this.collectionHoldings.getStore() ?? [] : [])];
    return grants.find(grant => grant.accountId === accountId && grant.expiresAt > Date.now() &&
      grant.resource.libraryId === libraryId && grant.resource.resourceId === fileId)?.resource;
  }

  registerReference(target: {resourceId:string;sourceId:string}, grant: ReaderGrant) {
    if (!target || !identifier(target.resourceId) || !identifier(target.sourceId) || !this.validGrant(target,grant)) return false;
    this.recordReference(grant);
    return true;
  }
  private validGrant(target: {resourceId:string;sourceId?:string}, grant: ReaderGrant) {
    const resource = grant?.resource;
    return !!resource && grant.accountId === this.accountId && resource.resourceId === target.resourceId &&
      identifier(resource.sourceId) && (target.sourceId === undefined || target.sourceId === resource.sourceId) &&
      resource.mediaType === "application/pdf" && Number.isSafeInteger(grant.size) && grant.size > 0 &&
      typeof grant.checksum === "string" && /^[A-Za-z0-9+/]{22}==$/u.test(grant.checksum) &&
      Number.isSafeInteger(grant.expiresAt) && grant.expiresAt > Date.now() && this.matchesRecordedBytes(grant);
  }

  private pruneCloudOcr() {
    const now = Date.now();
    for (const [jobId, entry] of this.activeCloudOcr) {
      if (entry.deadline <= now || entry.grant.expiresAt <= now) this.activeCloudOcr.delete(jobId);
    }
  }

  trackCloudOcrJob(jobId: string, grant: ReaderGrant) {
    if (!identifier(jobId) || !this.validGrant({ resourceId: grant.resource.resourceId, sourceId: grant.resource.sourceId }, grant)) return;
    this.pruneCloudOcr();
    if (this.activeCloudOcr.size >= 16) this.activeCloudOcr.delete(this.activeCloudOcr.keys().next().value!);
    this.activeCloudOcr.set(jobId, { grant, deadline: Math.min(grant.expiresAt, Date.now() + 180_000) });
  }

  releaseCloudOcrJob(jobId: string) {
    this.activeCloudOcr.delete(jobId);
  }

  override resolveResources(accountId: string, ids: string[]) {
    const collection = this.collectionHoldings.getStore();
    if (collection) return collection.filter(proof => proof.accountId === accountId && proof.expiresAt > Date.now()
      && ids.includes(proof.resource.resourceId)).map(proof => proof.resource);
    const grants = this.scope.getStore();
    const scoped = grants
      ? grants.filter(grant => grant.accountId === accountId && grant.expiresAt > Date.now() && ids.includes(grant.resource.resourceId)).map(grant => grant.resource)
      : super.resolveResources(accountId, ids);
    if (scoped.length || this.activeCloudOcr.size === 0) return scoped;
    this.pruneCloudOcr();
    const out: WorkspaceResource[] = [];
    for (const { grant } of this.activeCloudOcr.values()) {
      if (grant.accountId === accountId && grant.expiresAt > Date.now() && ids.includes(grant.resource.resourceId)
        && !out.some(item => item.resourceId === grant.resource.resourceId)) out.push(grant.resource);
    }
    return out;
  }
  override listProgress(accountId: string, beforeId: string | null, limit: number, currentOnly = true) {
    const grants = this.scope.getStore();
    if (!grants) return super.listProgress(accountId, beforeId, limit, currentOnly);
    const sources = grants.filter(g => g.accountId === accountId && g.expiresAt > Date.now())
      .map((g): [string,string] => [g.resource.resourceId,g.resource.sourceId]);
    return super.listProgress(accountId, beforeId, limit, false, sources);
  }
  override listNotes(accountId: string, filter: Parameters<SqliteWorkspaceRepository["listNotes"]>[1]) {
    const grants = this.scope.getStore();
    if (!grants) return super.listNotes(accountId, filter);
    const sources = grants.filter(g => g.accountId === accountId && g.expiresAt > Date.now() &&
      (!filter.resourceId || g.resource.resourceId === filter.resourceId)).map((g): [string,string] => [g.resource.resourceId,g.resource.sourceId]);
    return super.listNotes(accountId, { ...filter, sources });
  }
  private validHolding(proof: HoldingProof, resourceId: string) {
    return proof?.holdingOnly === true && proof.accountId === this.accountId && Number.isSafeInteger(proof.expiresAt)
      && proof.expiresAt > Date.now() && identifier(resourceId) && proof.resource?.resourceId === resourceId
      && identifier(proof.resource.sourceId);
  }
  registerCollectionReference(resourceId: string, proof: HoldingProof) {
    if (!this.validHolding(proof, resourceId)) return false;
    this.recordFileReference(resourceId);
    return true;
  }
  async verifiedHoldings(account: string, input: { resourceIds?: string[]; queries?: string[] }, host: DeviceEvidence | undefined) {
    if(account!==this.accountId || !host) throw new Error("device_collection_unavailable");
    const raw = input.resourceIds?.length === 0 ? [] : await host(account, "collection_sources", input);
    if (!Array.isArray(raw) || (input.queries && raw.length > 12)) throw new Error("device_collection_unavailable");
    return this.checkedHoldings(account, input.resourceIds, raw);
  }
  private checkedHoldings(account: string, ids: string[] | undefined, raw: (DevicePageAuthority & { accountId: string; title: string })[]) {
    const candidates = ids && new Set(ids);
    const sources = new Map<string, DevicePageAuthority & { title: string }>();
    for(const entry of raw){
      const s=entry?.source;
      if(entry?.accountId!==account || !s || (candidates && !candidates.has(s.resourceId)) || sources.has(s.resourceId) || ![s.resourceId,s.sourceId,s.artifactId,s.artifactVersionId,entry.libraryId].every(identifier) ||
        typeof entry.title!=="string" || !Number.isSafeInteger(entry.expiresAt) || entry.expiresAt<=Date.now()) throw new Error("device_collection_authority_changed");
      sources.set(s.resourceId,entry);
    }
    return sources;
  }
  async readAgentCollections<T>(account:string, ids:string[], host:DeviceEvidence|undefined, read:()=>T) {
    const sources = await this.verifiedHoldings(account, { resourceIds: ids }, host);
    return this.withAgentHoldings(account, sources, this.collectionHoldings, read);
  }
  async readAgentOcrProgress(account:string, instanceId:string, resourceIds:string[], host:DeviceEvidence|undefined) {
    if (account!==this.accountId || !resourceIds.length || resourceIds.length>20 || new Set(resourceIds).size!==resourceIds.length)
      throw new ResearchToolError("not_found_or_forbidden");
    const raw=await host?.(account,"ocr_progress",{instanceId,resourceIds});
    if (!raw) return [];
    const report=parseDesktopOcrReport(raw);
    if (report.instanceId!==instanceId || report.books.some(book=>!resourceIds.includes(book.resourceId) || !book.libraryId))
      throw new ResearchToolError("source_changed");
    return report.books;
  }
  async readAgentCoverage(account: string, ids: string[], host: DeviceEvidence | undefined, replay: boolean, signal: AbortSignal): ReturnType<import("../research-agent/coverage-and-ocr-tools.js").DeviceCoverageRead> {
    if (account !== this.accountId || !host || !ids.length || ids.length > 50 || !ids.every(identifier) || new Set(ids).size !== ids.length)
      throw new ResearchToolError("not_found_or_forbidden");
    const entries = [];
    for (let start=0; start<ids.length; start+=4) {
      signal.throwIfAborted();
      entries.push(...await Promise.all(ids.slice(start,start+4).map(async resourceId => {
        // A timestamped observation needs a fresh edition grant on replay, not another full index scan.
        const response = await host(account,replay ? "project_link" : "document_coverage",{resourceId});
        if (!replay && response && typeof response==="object" && "error" in response && response.error==="server_upgrade_required")
          throw new ResearchToolError("server_upgrade_required");
        const grant = replay ? Array.isArray(response) && response.length === 1 && response[0] : response;
        if (grant?.source?.resourceId !== resourceId) throw new ResearchToolError("not_found_or_forbidden");
        return grant;
      })));
    }
    signal.throwIfAborted();
    try { this.checkedHoldings(account,ids,entries); }
    catch { throw new ResearchToolError("not_found_or_forbidden"); }
    return entries.map(entry => {
      const {resourceId,sourceId,artifactId,artifactVersionId}=entry.source;
      const {libraryId,title,expiresAt}=entry;
      const source={resourceId,sourceId,artifactId,artifactVersionId};
      const counts = replay ? null : entry.coverage, local = entry.device;
      const readable = !replay && Number.isSafeInteger(local?.pageCount) && Number.isSafeInteger(local.readable) && local.readable>=0 && local.readable<=local.pageCount
        ? {device:{pageCount:local.pageCount as number,readable:local.readable as number}} : {};
      if (counts === null) return {source,libraryId,title,expiresAt,offline:entry.offline===true,coverage:null,...readable};
      const {pageCount,nativeTextPages,sharedOcrPages,coveredPages}=counts ?? {};
      if (entry.offline !== false || ![nativeTextPages,sharedOcrPages,coveredPages].every(n=>Number.isSafeInteger(n) && n>=0) ||
        (pageCount !== null && (!Number.isSafeInteger(pageCount) || pageCount < coveredPages)) ||
        coveredPages < Math.max(nativeTextPages,sharedOcrPages) || coveredPages > nativeTextPages+sharedOcrPages)
        throw new ResearchToolError("context_unavailable");
      return {source,libraryId,title,expiresAt,offline:false,coverage:{pageCount,nativeTextPages,sharedOcrPages,coveredPages},...readable};
    });
  }
  async readAgentProjectLink<T>(account: string, ids: string[], host: DeviceEvidence | undefined, read: () => T) {
    if (account !== this.accountId || !host || !ids.length || ids.length > 4 || !ids.every(identifier) || new Set(ids).size !== ids.length)
      throw new ResearchToolError("not_found_or_forbidden");
    const entries = await Promise.all(ids.map(async resourceId => {
      const raw = await host(account, "project_link", {resourceId});
      if (!Array.isArray(raw) || raw.length !== 1) throw new ResearchToolError("not_found_or_forbidden");
      if (raw[0]?.source?.resourceId !== resourceId) throw new Error("device_collection_authority_changed");
      return raw[0];
    }));
    const sources = this.checkedHoldings(account, ids, entries);
    // Only resolveHolding(..., metadataOnly=true) may see this proof. No Reader grant or collection visibility.
    return this.withAgentHoldings(account, sources, this.holdings, read);
  }
  private withAgentHoldings<T>(account: string, sources: Map<string, DevicePageAuthority & { title: string }>,
    storage: AsyncLocalStorage<HoldingProof[]>, read: () => T) {
    const proofs: HoldingProof[] = [];
    for (const entry of sources.values()) {
      const s = entry.source;
      proofs.push({holdingOnly:true,accountId:account,expiresAt:entry.expiresAt,resource:{resourceId:s.resourceId,sourceId:s.sourceId,libraryId:entry.libraryId,
        title:entry.title,mediaType:"application/pdf",authorLabels:null,contributorLabels:null,date:null,materialClass:null}});
    }
    return this.agentSources.run(sources,()=>storage.run(proofs,read));
  }
  agentCollectionSource(account:string,resourceId:string,sourceId:string) {
    const grant=this.agentSources.getStore()?.get(resourceId);
    return account===this.accountId && grant && grant.expiresAt>Date.now() && grant.source.sourceId===sourceId ? {source:grant.source,libraryId:grant.libraryId} : null;
  }
  override listCollections(account:string) {
    const items=super.listCollections(account), grants=this.agentSources.getStore();
    if(!grants)return items;
    const live=[...grants.values()].filter(g=>g.expiresAt>Date.now()).map(g=>g.source.resourceId);
    const counts=this.db.prepare<[string,string],{id:string;n:number}>(`SELECT collection_id id,count(*) n FROM personal_collection_items
      WHERE account_id=? AND file_id IN (SELECT value FROM json_each(?)) GROUP BY collection_id`).all(account,JSON.stringify(live));
    const byCollection=new Map(counts.map(row=>[row.id,row.n]));
    return items.map(item=>({...item,itemCount:byCollection.get(item.id)??0}));
  }
  /** Reading status and collections belong to the researcher and stay on this device. */
  personalRecords(resourceId: string, proof: HoldingProof) {
    return this.validHolding(proof, resourceId)
      ? { reading: this.getReading(this.accountId, resourceId), collectionIds: this.listResourceCollections(this.accountId, resourceId) } : null;
  }
  runCollection<T>(request: DeviceRequest, proofs: HoldingProof[], execute: () => T): T | null {
    const path = request.path.split("?")[0]!;
    const membership = /^\/api\/workspace\/(?:collections\/[^/]+\/items\/([^/]+)|resources\/([^/]+)\/reading)$/u.exec(path);
    if (membership) {
      const proof = proofs[0];
      if (request.method !== "PUT" || proofs.length !== 1 || !proof || !this.registerCollectionReference((membership[1] ?? membership[2])!, proof)) return null;
    } else if (proofs.some(proof => !this.validHolding(proof, proof?.resource?.resourceId))) return null;
    return this.collectionHoldings.run(proofs, execute);
  }
  override listCollectionItems(accountId: string, collectionId: string, beforeId: string | null, limit: number) {
    const holdings = this.collectionHoldings.getStore();
    if (!holdings) return super.listCollectionItems(accountId, collectionId, beforeId, limit);
    const visible = holdings.filter(proof => this.validHolding(proof, proof.resource.resourceId)).map(proof => proof.resource.resourceId);
    return this.db.prepare<[string,string,string,string|null,string|null,number], import("../workspace/model.js").CollectionItem>(
      `SELECT collection_id AS collectionId,file_id AS resourceId,created_at AS createdAt FROM personal_collection_items
        WHERE account_id=? AND collection_id=? AND file_id IN (SELECT value FROM json_each(?))
        AND (? IS NULL OR file_id < ?) ORDER BY file_id DESC LIMIT ?`
    ).all(accountId, collectionId, JSON.stringify(visible), beforeId, beforeId, limit);
  }
  override listReading(accountId: string, beforeId: string | null, limit: number, activeOnly = false): ReadingState[] {
    const holdings = this.collectionHoldings.getStore();
    if (!holdings) return super.listReading(accountId, beforeId, limit, activeOnly);
    return super.listReading(accountId, beforeId, limit, activeOnly,
      holdings.filter(proof => this.validHolding(proof, proof.resource.resourceId)).map(proof => proof.resource.resourceId));
  }
  collectionPageTargets(request: DeviceRequest, after?: string) {
    const url = new URL(request.path, "https://workstation.invalid");
    const reading = url.pathname === "/api/workspace/reading";
    const collection = /^\/api\/workspace\/collections\/([^/]+)\/items$/u.exec(url.pathname)?.[1];
    const query = url.searchParams, limit = Number(query.get("limit") ?? 50), beforeId = query.get("beforeId");
    if (request.method !== "GET" || (!collection && !reading) || (after !== undefined && !identifier(after))
      || [...query.keys()].some(k => !["limit","beforeId"].includes(k) || query.getAll(k).length !== 1)
      || !Number.isInteger(limit) || limit < 1 || limit > 100 || (beforeId !== null && !identifier(beforeId))) return null;
    const rows = collection ? super.listCollectionItems(this.accountId, collection, after ?? beforeId, 65)
      : super.listReading(this.accountId, after ?? beforeId, 65, true);
    const items = rows.slice(0,64).map(row => ({resourceId:row.resourceId}));
    return { items, after: rows.length > 64 ? items.at(-1)!.resourceId : null, limit };
  }
  pageQuery(request: DeviceRequest) {
    const url = new URL(request.path, "https://workstation.invalid");
    const recent = url.pathname === "/api/workspace/recent";
    if (request.method !== "GET" || (!recent && url.pathname !== "/api/workspace/notes") || url.searchParams.has("resourceId")) return null;
    const query = url.searchParams, beforeId = query.get("beforeId"), flag = query.get("deleted"), limit = Number(query.get("limit") ?? 50);
    if ([...query.keys()].some(k => !["deleted","beforeId","limit"].includes(k) || query.getAll(k).length !== 1) ||
      (beforeId !== null && !identifier(beforeId)) || (flag !== null && (recent || !["true","false"].includes(flag))) ||
      !Number.isInteger(limit) || limit < 1 || limit > 100) return null;
    return { recent, beforeId, limit, ...(flag !== null && { deleted: flag === "true" }) };
  }
  pageTargets(request: DeviceRequest, after?: string) {
    const query = this.pageQuery(request);
    if (!query || (after !== undefined && !identifier(after))) return null;
    if (query.recent) {
      const rows = super.listProgress(this.accountId, after ?? query.beforeId, 65, false);
      const items = rows.slice(0,64).map(({resourceId,sourceId}) => ({resourceId,sourceId}));
      return {items, after: rows.length > 64 ? items.at(-1)!.sourceId : null, limit:query.limit};
    }
    const rows = super.listNotes(this.accountId, { ...query, beforeId: after ?? query.beforeId, limit: 65 });
    const items = rows.slice(0,64).map(({id,resourceId,sourceId}) => ({id,resourceId,sourceId}));
    return { items, after: rows.length > 64 ? items.at(-1)!.id : null, limit: query.limit };
  }
  runList<T>(request: DeviceRequest, grants: ReaderGrant[], execute: () => T) {
    if (!this.pageQuery(request) || !Array.isArray(grants) || grants.some(g => g?.accountId !== this.accountId ||
      g.resource?.mediaType !== "application/pdf" || g.expiresAt <= Date.now() || !identifier(g.resource?.sourceId))) return null;
    return this.scope.run(grants.filter(g => this.matchesRecordedBytes(g)), execute);
  }

  private matchesRecordedBytes({resource,size,checksum}: ReaderGrant) {
    const row = this.db.prepare<[string],{file_id:string; size_bytes:number; checksum:string; storage_provider:string}>(
      "SELECT file_id,size_bytes,checksum,storage_provider FROM document_sources WHERE id=?").get(resource.sourceId);
    return !row || (row.file_id === resource.resourceId && row.storage_provider === provider && row.size_bytes === size && row.checksum === checksum);
  }

  private recordFileReference(resourceId: string) {
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO files
      (id,owner_domain_id,uploaded_by_account_id,display_name,storage_provider,object_key,state,created_at,updated_at)
      SELECT ?,id,?,?,?,?,'pending_upload',?,? FROM ownership_domains
      WHERE kind='account' AND account_id=? ON CONFLICT(id) DO NOTHING`)
      .run(resourceId, this.accountId, "device-reader-" + createHash("sha256").update(resourceId).digest("hex"),
        provider, resourceId, now, now, this.accountId);
    const own = this.db.prepare("SELECT 1 FROM files WHERE id=? AND storage_provider=? AND state='pending_upload' AND uploaded_by_account_id=?")
      .get(resourceId, provider, this.accountId);
    if (!own) throw new Error("device_reader_identity_conflict");
  }
  private recordReference({ resource, size, checksum }: ReaderGrant) {
    this.db.transaction(() => {
      const now = new Date().toISOString();
      this.recordFileReference(resource.resourceId);
      this.db.prepare(`INSERT INTO document_sources (id,file_id,storage_provider,object_key,size_bytes,checksum_algorithm,checksum,recorded_at)
        VALUES(?,?,?,?,?,'md5',?,?) ON CONFLICT(id) DO NOTHING`)
        .run(resource.sourceId, resource.resourceId, provider, resource.sourceId, size, checksum, now);
      if (!this.db.prepare("SELECT 1 FROM document_sources WHERE id=? AND file_id=? AND storage_provider=? AND size_bytes=? AND checksum_algorithm='md5' AND checksum=?")
        .get(resource.sourceId, resource.resourceId, provider, size, checksum)) throw new Error("device_reader_generation_conflict");
    })();
  }
}
