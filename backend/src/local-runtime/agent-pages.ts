import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { DeviceRequest } from "./workstation.js";
import type { SourceVersion } from "../research-agent/contracts.js";
import type { ResearchIndexedPage } from "../persistence/sqlite/document-text-repository.js";
import { sameResearchSource } from "../research-agent/project-scope.js";
import { tokenize } from "../retrieval/document-retrieval.js";
import { queryHighlights } from "../retrieval/text-index.js";
import { listedDocuments, passageRange, RESEARCH_SEARCH_WINDOW, type DevicePassageRequest, type DevicePassageWindow, type SharedPassageWindow } from "../retrieval/indexed-passage-window.js";
import { ResearchIndexedReadError, type ResearchPageRequest } from "../research-agent/indexed-reader.js";
import { ResearchToolError } from "../research-agent/tool-registry.js";
import { ownReading, TEXT_LIMITS } from "../retrieval/document-text-model.js";
import { isSelectedHoldings } from "../drive/document-source.js";

const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(v);
function validIndexedPage(row: ResearchIndexedPage | null | undefined, source: SourceVersion, page: number): row is ResearchIndexedPage {
  return !!row && row.resourceId === source.resourceId && row.sourceId === source.sourceId && row.physicalPage === page
    && id(row.pageTextId) && typeof row.text === "string" && !!row.text.trim() && row.text.length <= TEXT_LIMITS.maxPageChars
    && row.text.isWellFormed() && createHash("sha256").update(row.text).digest("hex") === row.textDigest
    && (["native_text","ocr_machine"].includes(row.derivation) || (row.derivation==="donated_transcription" && row.producerRevision===row.pageTextId && !!row.contributor)) && typeof row.producerRevision === "string" && typeof row.truncated === "boolean";
}
type Locator = { resourceId: string; sourceId: string };
type PageReply = { source:SourceVersion; libraryId:string; page:ResearchIndexedPage|null; expiresAt:number; title?:string } | null | undefined;
const pageKey = (source:SourceVersion, page:number, textId?:string) => JSON.stringify([source.resourceId,source.sourceId,page,textId ?? null]);
/** Pages asked for at the same time. */
const PAGE_LANES = 8;
export type DevicePageAuthority = { source: SourceVersion; libraryId: string; expiresAt: number; correctionRevision?:number; physicalPage?:number; cachedPdfTitle?:string };
export type DeviceEvidence = (accountId: string, kind: import("../research-agent/device-catalogue.js").DeviceCatalogueKind | "word_fonts" | "mcp_approval" | "source" | "source_locator" | "reader_page" | "indexed_passages" | "search" | "library_scope" | "catalogue_page" | "catalogue_summary" | "holdings_search" | "ocr_progress" | "document_coverage" | "library_text_states" | "library_text_start" | "library_text_status" | "library_cataloguing_start" | "library_cataloguing_status" | "library_cataloguing_details" | "library_cataloguing_history" | "project_link" | "project_grants" | "collection_sources" | "discussion" | import("../research-agent/device-shared-review.js").ReviewRequest | "named_task" | "evidence_versions" | "transcription_files" | "transcription_grants", input: unknown) => Promise<unknown>;
export class DeviceAgentPages {
  /** The researcher may correct or recognise a page again while an answer is being written. What was read stays readable for that answer. */
  private readonly readings = new Map<string, ResearchIndexedPage>();
  private readonly ahead = new AsyncLocalStorage<ReadonlyMap<string,Promise<PageReply>>>();
  private readonly scope = new AsyncLocalStorage<DevicePageAuthority>();
  private readonly library = new AsyncLocalStorage<string>();
  private readonly indexed = new AsyncLocalStorage<readonly { grant: DevicePageAuthority; page: ResearchIndexedPage }[]>();
  currentLibrary = (account: string) => account === this.accountId ? this.library.getStore() ?? null : null;
  constructor(private readonly db: SqliteDatabase, private readonly accountId: string, readonly host?: DeviceEvidence) {
    // New evidence has one ledger. Include earlier installs' receipts without copying or modifying them.
    const historic = ["device_ocr_agent_reads", "device_private_ocr_agent_reads", "device_shared_page_reads"]
      .filter(table => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table));
    db.exec(`CREATE TABLE IF NOT EXISTS device_source_reads (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, run_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, read_index INTEGER NOT NULL,
      payload_digest TEXT NOT NULL, resource_id TEXT NOT NULL, artifact_id TEXT NOT NULL, artifact_version_id TEXT NOT NULL,
      source_id TEXT NOT NULL, visibility TEXT NOT NULL, origin_json TEXT NOT NULL,
      location_json TEXT NOT NULL, content_sha256 TEXT NOT NULL, content_bytes INTEGER NOT NULL, issued_at TEXT NOT NULL,
      verified_library_id TEXT NOT NULL,
      CHECK((visibility='account_private' AND json_extract(origin_json,'$.kind') IN ('desktop_transient_ocr','private_ocr'))
        OR (visibility='source_inherited' AND json_extract(origin_json,'$.kind') IN ('native_text','shared_ocr','canonical_metadata'))),
      FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id),
      FOREIGN KEY(run_id,tool_call_id) REFERENCES research_agent_read_calls(run_id,tool_call_id),
      UNIQUE(run_id,tool_call_id,read_index)) STRICT;
      CREATE TEMP VIEW device_agent_source_reads AS
        ${["research_agent_source_reads", ...historic].map(table => `SELECT rowid AS rowid,*,NULL AS verified_library_id FROM ${table}`).join(" UNION ALL ")}
        UNION ALL SELECT rowid AS rowid,* FROM device_source_reads;`);
  }

  current = (account: string, resourceId: string, sourceId: string) => {
    if (account !== this.accountId) return null;
    const matches = (g: DevicePageAuthority) => g.expiresAt > Date.now() && g.source.resourceId === resourceId && g.source.sourceId === sourceId;
    const locator = this.scope.getStore();
    const grant = locator && matches(locator) ? locator : this.indexed.getStore()?.findLast(entry => matches(entry.grant))?.grant;
    return grant ? { source:grant.source, libraryId:grant.libraryId } : null;
  };

  attestsCorrection = (accountId:string,sourceId:string,page:number,revision:number) => {
    const grant=this.scope.getStore();
    return accountId===this.accountId && !!grant && grant.expiresAt>Date.now() && grant.source.sourceId===sourceId &&
      grant.physicalPage===page && grant.correctionRevision===revision;
  };

  private runSource(runId: string) {
    return this.db.prepare<[string,string],SourceVersion & {page:number;digest:string;truncated:number;revision:number|null}>(`SELECT
      json_extract(envelope_json,'$.workspace.reader.source.resourceId') resourceId,
      json_extract(envelope_json,'$.workspace.reader.source.sourceId') sourceId,
      json_extract(envelope_json,'$.workspace.reader.source.artifactId') artifactId,
      json_extract(envelope_json,'$.workspace.reader.source.artifactVersionId') artifactVersionId,
      json_extract(envelope_json,'$.workspace.reader.physicalPage') page,json_extract(envelope_json,'$.devicePageOcr.digest') digest,
      json_extract(envelope_json,'$.devicePageOcr.truncated') truncated,json_extract(envelope_json,'$.devicePageOcr.correctionRevision') revision
      FROM research_agent_runs WHERE account_id=? AND id=? AND json_type(envelope_json,'$.workspace.reader')='object'`).get(this.accountId,runId);
  }
  async verify(target: Locator, page?: number, digest?: string, truncated?: boolean, correctionRevision?:number, locator = false): Promise<DevicePageAuthority | null> {
    if (!id(target.resourceId) || !id(target.sourceId)) return null;
    const value = await this.host?.(this.accountId,locator ? "source_locator" : "source",{ resourceId:target.resourceId,sourceId:target.sourceId,
      ...(page !== undefined && { physicalPage:page, digest, truncated, ...(correctionRevision !== undefined && {correctionRevision}) }) }) as DevicePageAuthority | null;
    if (!value || value.source?.resourceId !== target.resourceId || value.source.sourceId !== target.sourceId ||
      !id(value.source.artifactId) || !id(value.source.artifactVersionId) || !id(value.libraryId) || !(value.expiresAt > Date.now())) return null;
    return value;
  }
  currentIndexed = (account:string,library:string,source:SourceVersion,page:number,textId?:string) => {
    if (account !== this.accountId) return null;
    return this.indexed.getStore()?.findLast(entry => entry.grant.expiresAt > Date.now() && entry.grant.libraryId === library
      && sameResearchSource(entry.grant.source,source) && entry.page.physicalPage === page && (!textId || entry.page.pageTextId === textId))?.page ?? null;
  };
  currentTitle = (account:string,library:string,source:SourceVersion,page:number) => {
    if (account !== this.accountId) return undefined;
    return this.indexed.getStore()?.findLast(entry => entry.grant.expiresAt > Date.now()
      && entry.grant.libraryId === library && sameResearchSource(entry.grant.source,source)
      && entry.page.physicalPage === page)?.grant.cachedPdfTitle;
  };
  async withCachedSource<T>(account:string,library:string,source:SourceVersion,work:()=>T|Promise<T>):Promise<T> {
    const grant=account===this.accountId ? await this.verify(source) : null;
    if (!grant || grant.libraryId!==library) throw new ResearchToolError("not_found_or_forbidden");
    if (!sameResearchSource(grant.source,source)) throw new ResearchToolError("source_changed");
    return this.scope.run(grant,work);
  }
  cachedPdfTitle(account:string,library:string,source:SourceVersion) {
    const grant=this.scope.getStore();
    return account===this.accountId && grant && grant.expiresAt>Date.now() && grant.libraryId===library &&
      sameResearchSource(grant.source,source) ? grant.cachedPdfTitle ?? null : null;
  }
  private ask(source:SourceVersion,page:number,textId?:string):Promise<PageReply> {
    return Promise.resolve(this.host?.(this.accountId,"reader_page",{resourceId:source.resourceId,sourceId:source.sourceId,page,...(textId && {textId})}) as Promise<PageReply>);
  }
  /** Fetch several pages side by side. `work` still opens and checks each of them with withIndexed, but no longer waits for one after the other. */
  withPages<T>(account:string,pages:readonly ResearchPageRequest[],work:()=>Promise<T>):Promise<T> {
    if (account !== this.accountId || pages.length < 2) return work();
    const replies = new Map(this.ahead.getStore());
    const waiting:(()=>void)[] = [];
    let free = PAGE_LANES;
    const fetch = async ({source,physicalPage,pageTextId}:ResearchPageRequest) => {
      if (free) free--; else await new Promise<void>(resolve=>waiting.push(resolve));
      try { return await this.ask(source,physicalPage,pageTextId); }
      finally { const next=waiting.shift(); if (next) next(); else free++; }
    };
    for (const page of pages) {
      const key = pageKey(page.source,page.physicalPage,page.pageTextId);
      if (replies.has(key)) continue;
      const reply = fetch(page);
      reply.catch(()=>{ /* withIndexed reports it */ });
      replies.set(key,reply);
    }
    return this.ahead.run(replies,work);
  }
  async withIndexed<T>(account:string,source:SourceVersion,library:string,page:number,work:()=>T,onEmpty?:()=>T,textId?:string):Promise<T|null> {
    if (account !== this.accountId || !id(library) || !Number.isSafeInteger(page) || page < 1 || page > TEXT_LIMITS.maxPages) return null;
    const result = await (this.ahead.getStore()?.get(pageKey(source,page,textId)) ?? this.ask(source,page,textId));
    const earlier = textId && result?.page?.pageTextId !== textId ? this.readings.get(textId) : undefined;
    const row = earlier?.resourceId === source.resourceId && earlier.sourceId === source.sourceId && earlier.physicalPage === page ? earlier : result?.page;
    if (!result?.source || !Number.isSafeInteger(result.expiresAt) || result.expiresAt <= Date.now()
      || result.libraryId !== library || !sameResearchSource(result.source,source)) return null;
    if (!row) return onEmpty ? onEmpty() : null;
    if (!validIndexedPage(row,source,page)) return null;
    const fromDevice = ownReading(row.pageTextId) || row.producerRevision.startsWith("device-");
    if (fromDevice && !this.readings.has(row.pageTextId)) {
      if (this.readings.size >= 500) this.readings.delete(this.readings.keys().next().value!);
      this.readings.set(row.pageTextId,row);
    }
    // The caller uses this verified page only inside this operation. The ledger stores identifiers and digests.
    const grant = {source,libraryId:library,expiresAt:result.expiresAt,
      ...(typeof result.title === "string" && result.title.length <= 500 && {cachedPdfTitle:result.title})};
    return this.indexed.run([...(this.indexed.getStore() ?? []),{grant,page:row}],work);
  }
  async withSearch<T>(account:string,request:DevicePassageRequest,work:(window:DevicePassageWindow)=>Promise<T>):Promise<T> {
    if (account!==this.accountId) throw new ResearchIndexedReadError("not_found_or_forbidden");
    if (!Number.isSafeInteger(request.limit) || request.limit<1 || request.limit>RESEARCH_SEARCH_WINDOW.max) throw new ResearchIndexedReadError("context_unavailable");
    const reply=await this.host?.(account,"indexed_passages",request) as {window?:SharedPassageWindow;expiresAt:number;statusCode?:number;partial?:boolean;error?:string}|null;
    if (reply?.error==="server_upgrade_required") throw new ResearchIndexedReadError("server_upgrade_required");
    if (reply?.statusCode===401 || reply?.statusCode===403 || reply?.statusCode===404) throw new ResearchIndexedReadError("not_found_or_forbidden");
    if (reply && "nativeHits" in reply) {
      const {nativeHits,expiresAt,partial} = reply;
      if (!Array.isArray(nativeHits) || (partial && !nativeHits.length) || !(expiresAt>Date.now())) throw new ResearchIndexedReadError("context_unavailable");
      const allowed=request.resourceIds && new Set(request.resourceIds);
      const docs=new Map<string,{source:SourceVersion;libraryId:string;pages:number[]}>();
      const seen=new Set<string>();
      for (const hit of nativeHits) {
        const source=hit?.source, key=source?.resourceId+":"+hit?.physicalPage;
        if (!source || ![source.resourceId,source.sourceId,source.artifactId,source.artifactVersionId,hit.libraryId].every(id) ||
          (request.libraryId && request.libraryId!==hit.libraryId) || (request.documentId && request.documentId!==source.resourceId) ||
          (request.source && !sameResearchSource(request.source,source)) || (allowed && !allowed.has(source.resourceId)) ||
          !Number.isSafeInteger(hit.physicalPage) || hit.physicalPage<1 || hit.physicalPage>TEXT_LIMITS.maxPages ||
          seen.has(key) || !/^[a-f0-9]{64}$/u.test(hit.digest)) throw new ResearchIndexedReadError("source_changed");
        seen.add(key);
        const doc=docs.get(source.resourceId) ?? {source,libraryId:hit.libraryId,pages:[] as number[]};
        if (!sameResearchSource(doc.source,source) || doc.libraryId!==hit.libraryId) throw new ResearchIndexedReadError("source_changed");
        doc.pages.push(hit.physicalPage);
        docs.set(source.resourceId,doc);
      }
      const {libraryId,offset,query}=request, total=nativeHits.length;
      const literals=queryHighlights(query), tokens=new Set(tokenize(query));
      const entries:DevicePassageWindow["entries"]=[];
      const bind=async ():Promise<T>=>{
        if (expiresAt<=Date.now()) throw new ResearchIndexedReadError("not_found_or_forbidden");
        const position=offset+entries.length;
        if (position>=total || entries.length>=request.limit) {
          return work({libraryId,cached:true,...(partial && {partial:true}),total,offset,nextOffset:position<total?position:null,documents:listedDocuments([...docs.values()]),entries});
        }
        const hit=nativeHits[position];
        const result=await this.withIndexed(account,hit.source,hit.libraryId,hit.physicalPage,async ()=>{
          const page=this.currentIndexed(account,hit.libraryId,hit.source,hit.physicalPage);
          if (!page || page.textDigest!==hit.digest) throw new ResearchIndexedReadError("source_changed");
          entries.push({libraryId:hit.libraryId,source:hit.source,page,range:passageRange(page.text,0,page.text.length,literals,tokens)});
          return bind();
        });
        if (result===null) throw new ResearchIndexedReadError("source_changed");
        return result;
      };
      const wanted=nativeHits.slice(offset,offset+request.limit).map(hit=>({source:hit.source,physicalPage:hit.physicalPage}));
      return this.withPages(account,wanted,bind);
    }
    if (!request.libraryId || request.resourceIds || request.cacheOnly) throw new ResearchIndexedReadError("context_unavailable");
    const window=reply?.window;
    if (!reply || !(reply.expiresAt>Date.now()) || !window || window.libraryId!==request.libraryId || window.offset!==request.offset ||
      !Number.isSafeInteger(window.total) || window.total<0 || !Array.isArray(window.entries) || window.entries.length>request.limit ||
      window.entries.length>Math.max(0,window.total-window.offset) || !Array.isArray(window.documents) ||
      (window.matchingDocuments!==undefined && (!Number.isSafeInteger(window.matchingDocuments) ||
        window.matchingDocuments<window.documents.length || window.matchingDocuments>window.total)) ||
      window.nextOffset!==(window.offset+window.entries.length<window.total ? window.offset+window.entries.length : null) ||
      (window.nextOffset!==null && window.nextOffset<=window.offset)) throw new ResearchIndexedReadError("context_unavailable");
    const target=(s:SourceVersion)=>s && [s.resourceId,s.sourceId,s.artifactId,s.artifactVersionId].every(id) &&
      (!request.documentId || s.resourceId===request.documentId) && (!request.source || sameResearchSource(request.source,s));
    if (!window.documents.every(d=>d.libraryId===request.libraryId && target(d.source) && d.documentId===d.source.resourceId &&
      Number.isSafeInteger(d.matchingPages) && d.matchingPages>0 && typeof d.pages==="string")) throw new ResearchIndexedReadError("source_changed");
    if (window.matchingDocuments!==undefined && window.entries.some(entry=>
      !window.documents.some(d=>entry.source && sameResearchSource(d.source,entry.source)))) throw new ResearchIndexedReadError("source_changed");
    const libraryId=request.libraryId;
    const grants=window.entries.map(({source,page,range})=>{
      if (!target(source) || !Number.isSafeInteger(page?.physicalPage) || page.physicalPage<1 ||
        !validIndexedPage(page,source,page.physicalPage) || !Number.isSafeInteger(range?.start) || !Number.isSafeInteger(range.end) ||
        range.start<0 || range.end<=range.start || range.end>page.text.length) throw new ResearchIndexedReadError("source_changed");
      return {grant:{source,libraryId,expiresAt:reply.expiresAt},page};
    });
    return this.indexed.run([...(this.indexed.getStore() ?? []),...grants],()=>work(window));
  }
  async authorizeModel(runId: string) {
    const target = this.runSource(runId);
    let readerLibrary: string | null = null;
    if (target) {
      const grant = target.revision ? await this.verify(target,target.page,target.digest,!!target.truncated,target.revision)
        : await this.verify(target,undefined,undefined,undefined,undefined,!target.digest);
      if (!grant || !sameResearchSource(grant.source,target)) return false;
      readerLibrary = grant.libraryId;
    }
    const proofs = this.db.prepare<[string,string],SourceVersion & {library:string|null;page:number;pageId:string;digest:string}>(`SELECT DISTINCT
      resource_id resourceId,source_id sourceId,artifact_id artifactId,artifact_version_id artifactVersionId,verified_library_id library,
      json_extract(location_json,'$.physicalPage') page,json_extract(origin_json,'$.pageTextId') pageId,json_extract(origin_json,'$.textDigest') digest
      FROM device_agent_source_reads WHERE account_id=? AND run_id=? AND json_extract(origin_json,'$.kind') IN ('native_text','shared_ocr')`).all(this.accountId,runId);
    return this.withPages(this.accountId,proofs.map(proof=>({source:proof,physicalPage:proof.page,pageTextId:proof.pageId})),async () => {
      for (const proof of proofs) {
        const library = proof.library ?? (target && sameResearchSource(target,proof) ? readerLibrary : null);
        if (!library || !await this.withIndexed(this.accountId,proof,library,proof.page,() => {
          const row = this.currentIndexed(this.accountId,library,proof,proof.page,proof.pageId);
          return row?.pageTextId === proof.pageId && row.textDigest === proof.digest;
        },undefined,proof.pageId)) return false;
      }
      return true;
    });
  }
  async withRequest<T>(request: DeviceRequest, inject: () => Promise<T>): Promise<T|null> {
    const url = new URL(request.path,"https://workstation.invalid");
    let target: Locator | undefined, page: number|undefined, digest: string|undefined, truncated:boolean|undefined, revision:number|undefined;
    let optional = false, locator = false, indexedPage: number | undefined;
    if (request.method === "GET" && url.pathname === "/api/research-agent/context/source") {
      target = {resourceId:url.searchParams.get("resourceId") ?? "",sourceId:url.searchParams.get("sourceId") ?? ""};
      locator = true;
    } else if (request.method === "POST" && /^\/api\/research-agent\/conversations\/[^/]+\/turns$/u.test(url.pathname)) {
      const scope = request.body?.scope as { kind?: string; libraryId?: string } | undefined;
      const workspace = request.body?.workspace as {navigation?: {libraryId?: string | null; researchProjectId?: string; module?: string; selectedHoldings?: unknown}} | undefined;
      if (scope?.kind === "auto" || scope?.kind === "library" || (scope?.kind === "project" && !workspace?.navigation?.researchProjectId)) {
        const requested = scope.kind === "library" ? scope.libraryId : workspace?.navigation?.libraryId ?? null;
        if (requested === null || id(requested)) {
          const rows = workspace?.navigation?.selectedHoldings;
          const selection = scope.kind === "auto" && requested && workspace?.navigation?.module === "library" && isSelectedHoldings(rows);
          const verified = await this.host?.(this.accountId, "library_scope", { libraryId: requested, ...(selection && {selectedHoldings: rows}) });
          if (id(verified) && (requested === null || requested === verified)) {
            const injectRequest = inject;
            inject = () => this.library.run(verified, injectRequest);
          }
        }
      }
      const reader = (request.body?.workspace as { reader?:{source?:Locator;physicalPage?:number} }|undefined)?.reader;
      if (request.body?.devicePageOcr) {
        const attachment = request.body.devicePageOcr as {physicalPage?:number;text?:string;truncated?:boolean;correctionRevision?:number};
        if (!reader?.source || typeof attachment.truncated !== "boolean" || typeof attachment.text !== "string" || !Number.isSafeInteger(attachment.physicalPage) || !attachment.physicalPage) return null;
        target = reader.source; page = attachment.physicalPage; truncated = attachment.truncated; revision=attachment.correctionRevision;
        digest = createHash("sha256").update(attachment.text).digest("hex");
      } else if ((scope?.kind === "auto" || scope?.kind === "reader_page" || scope?.kind === "reader_selection")
          && reader?.source && id(reader.source.resourceId) && id(reader.source.sourceId)) {
        target = reader.source;
        optional = true; locator = true;
        if ((request.body?.automatic as {selectionText?:string} | undefined)?.selectionText) indexedPage = reader.physicalPage;
      }
    } else {
      const runId = request.method === "GET" && /^\/api\/research-agent\/runs\/([A-Za-z0-9_-]{1,128})(?:\/citation)?$/u.exec(url.pathname)?.[1];
      if (runId) {
        const saved=this.runSource(runId);
        target=saved;
        locator = !!saved && !saved.digest;
        if (locator && saved && this.db.prepare("SELECT 1 FROM device_agent_source_reads WHERE account_id=? AND run_id=? AND json_extract(origin_json,'$.kind') IN ('shared_ocr','native_text') LIMIT 1").get(this.accountId,runId)) indexedPage = saved.page;
        if (saved?.digest && (saved.revision || url.searchParams.get("temporary") === "true" || url.pathname.endsWith("/citation"))) {
          page=saved.page; digest=saved.digest; truncated=!!saved.truncated; revision=saved.revision ?? undefined;
        }
      }
    }
    if (!target) return inject();
    const grant = await this.verify(target,page,digest,truncated,revision,locator);
    if (!grant) return optional ? inject() : null;
    const invoke = () => this.scope.run(grant,inject);
    const indexed = indexedPage === undefined ? null : await this.withIndexed(this.accountId,grant.source,grant.libraryId,indexedPage,async () => ({value:await invoke()}));
    const result = indexed ? indexed.value : await invoke();
    if (request.method === "GET" && (url.searchParams.get("temporary") === "true" || url.pathname.endsWith("/citation"))) {
      const current = await this.verify(target,page,digest,truncated,revision,locator);
      if (!current || current.source.artifactId !== grant.source.artifactId || current.source.artifactVersionId !== grant.source.artifactVersionId) return null;
    }
    return result;
  }
}
