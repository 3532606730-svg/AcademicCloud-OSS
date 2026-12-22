import {collectionKind,CollectionSync} from "./local-sync-collections.js";
import { TranslationSync } from "./local-sync-translations.js";
import { imageBinding, standaloneEvidence } from "./local-sync-images.js";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { AuthenticatedAccount } from "../auth/auth-service.js";
import { CanonicalMetadataService } from "../metadata/metadata-service.js";
import { resolveHoldingInfo } from "../manuscripts/bibliography.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { SqlitePersistence } from "../persistence/sqlite/persistence.js";
import type { WorkspaceRepository } from "../workspace/model.js";

export const SYNC_PROTOCOL = "academiccloud-workstation-sync-v2";
export const TABLES = { collection:"personal_collections",collection_item:"personal_collection_items",project: "research_projects", project_source:"research_project_sources", memory: "research_project_memory", evidence: "research_project_evidence", manuscript: "research_manuscripts", page_note: "personal_page_notes", highlight:"personal_text_highlights", reader_progress:"personal_reader_progress", translation:"document_translations" } as const;
export type Kind = keyof typeof TABLES;
export type Row = Record<string, string | number | null>;
const readerKind = (kind:Kind) => kind==="page_note" || kind==="highlight" || kind==="reader_progress";
const progressId=(account:string,source:string)=>createHash("sha256").update(JSON.stringify([account,source])).digest("hex");
interface Head { kind: Kind; entity_id: string; project_id: string; version: number }
const validId = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(s);
export const activeProject = (r: Row | undefined) => !!r && r.archived_at === null && r.status !== "archived";

export function registerLocalSyncHttp(app: FastifyInstance, db: SqliteDatabase, persistence: SqlitePersistence, workspace: WorkspaceRepository) {
  const collections=new CollectionSync(db,persistence,workspace);
  const translations=new TranslationSync(db);
  const secret = (db.prepare("SELECT secret FROM workstation_sync_identity WHERE id=1").get() as { secret: Buffer }).secret;
  const token = (id: string, seq: number, include: string | undefined) => seq + "." + createHmac("sha256",secret)
    .update(JSON.stringify(include ? [SYNC_PROTOCOL,id,seq,include] : [SYNC_PROTOCOL,id,seq])).digest("base64url");
  const bindProgress = (account:string,source:string) => {
    const wire=progressId(account,source);
    db.prepare("INSERT OR IGNORE INTO workstation_progress_keys(account_id,source_id,wire_id) VALUES(?,?,?)").run(account,source,wire);
    return wire;
  };
  const head = (account: string, kind: Kind, id: string) => db.prepare(
    "SELECT kind,entity_id,project_id,version FROM workstation_sync_versions WHERE account_id=? AND kind=? AND entity_id="+
      (kind==="reader_progress" ? "(SELECT source_id FROM workstation_progress_keys WHERE account_id=? AND wire_id=?)" : "?")
  ).get(account,kind,...(kind==="reader_progress" ? [account,id] : [id])) as Head | undefined;
  const record = (account: string, kind: Kind, id: string) =>
    db.prepare(`SELECT * FROM ${TABLES[kind]} WHERE account_id=? AND ${kind==="reader_progress"?"source_id":"id"}=?`).get(account,id) as Row | undefined;
  const projectFor = (account: string, id: string) => ({ kind: "project", id, projectId: id,
    version: head(account,"project",id)?.version ?? 0, record: record(account,"project",id) ?? null });
  const readableReaderSource = (account: string, row: Row | undefined) => {
    if (!row || !validId(row.file_id) || !validId(row.source_id)) return false;
    const source = workspace.resolveResources(account,[row.file_id])[0];
    return source?.mediaType === "application/pdf" && source.sourceId === row.source_id;
  };
  const metadata = new CanonicalMetadataService(persistence);
  function projectSourceRecord(actor: AuthenticatedAccount, row: Row, exact = false): Row | undefined {
    if (row.kind === "fileless_bibliography") return row.file_id === null && row.library_id === null && row.source_id === null &&
      typeof row.bibliography_json === "string" ? {...row,legacy_source_id:null} : undefined;
    if (row.kind !== "library_holding" || row.bibliography_json !== null || !validId(row.library_id) || !validId(row.file_id) || !validId(row.source_id)) return;
    const holding = resolveHoldingInfo(metadata,actor,row.library_id,row.file_id,row.source_id);
    if (holding.status !== "current" || !holding.currentSourceId || (exact && holding.currentSourceId !== row.source_id)) return;
    return {...row,source_id:holding.currentSourceId,legacy_source_id:holding.legacyVersionId};
  }
  const projectEntry = (actor: AuthenticatedAccount, h: Head, images = false, authoredReview = false) => {
    const account = actor.id;
    if(collectionKind(h.kind))return collections.change(account,h.kind,h);
    if (h.kind === "translation") {
      const stored = record(account,h.kind,h.entity_id);
      const authority = stored && stored.archived_at===null ? translations.authority(account,stored) : null;
      const row = authority === "readable" ? stored! : null;
      return {entry:{kind:h.kind,id:h.entity_id,projectId:h.entity_id,version:h.version,record:row,
        ...(authority==="source" || authority==="project" ? {revokedTranslation:true} : {}),
        ...(authority==="source" ? {revokedTranslationSource:true} : {})},
        parent:typeof row?.project_id==="string" ? projectFor(account,row.project_id) : null};
    }
    if (readerKind(h.kind)) {
      const row = record(account,h.kind,h.entity_id);
      const id=h.kind==="reader_progress" ? bindProgress(account,h.entity_id) : h.entity_id;
      return {entry:{kind:h.kind,id,projectId:id,version:h.version,
        record:readableReaderSource(account,row) ? row! : null},parent:null};
    }
    const parent = projectFor(account,h.project_id);
    if (h.kind === "project") return { entry: parent, parent: null };
    const stored = record(account,h.kind,h.entity_id);
    const row = h.kind === "project_source" && stored ? projectSourceRecord(actor,stored) : stored;
    const revokedHolding = !row && stored?.kind === "library_holding";
    const binding = images && h.kind === "evidence" && row ? imageBinding(db,row) : undefined;
    const sourceHead = binding && head(account,"project_source",binding.sourceId);
    const visible = row && activeProject(parent.record ?? undefined) && row.project_id === h.project_id &&
      !row.archived_at && (h.kind !== "evidence" || standaloneEvidence(row) || sourceHead?.project_id === h.project_id);
    // The newest source head may follow its card, even on a later page. An archived source
    // supplies just the foreign-key identity so its owner's independent notes remain readable.
    const source = visible && binding && sourceHead ? { kind:"project_source", id:binding.sourceId, projectId:h.project_id,
      version:sourceHead.version, record:binding.source.archived_at ? {...binding.source,bibliography_json:"{}",note:"",legacy_source_id:null} : binding.source } : null;
    if (!authoredReview && h.kind === "manuscript" && row) delete row.authored_review_json;
    if (!images && h.kind === "evidence" && row) delete row.collection_image_json;
    return { entry: { kind:h.kind, id:h.entity_id, projectId:h.project_id, version:h.version, record:visible ? row : null,
      ...(revokedHolding ? {revokedHolding:true} : {}), ...(h.kind==="project_source" && stored?.archived_at ? {archivedSource:true} : {}) }, parent,
      ...(source ? {source} : {}) };
  };

  app.get("/api/sync/pull", { preHandler: app.authenticate }, async (req,reply) => {
    reply.header("cache-control","no-store");
    const account = req.authAccount!.id;
    const query = req.query as { cursor?: string; protocol?: string; include?: string };
    // Older v2 devices require the exact pre-migration column set. Bind this projection to the signed cursor.
    const authoredReview=typeof query.include==="string" && query.include.endsWith(",authored_review");
    const scopeList=authoredReview ? query.include!.slice(0,-",authored_review".length) : query.include;
    const images=typeof scopeList==="string" && scopeList.endsWith(",collection_images");
    const included=images ? scopeList!.slice(0,-",collection_images".length) : scopeList;
    const translationScope=typeof included==="string" && included.endsWith(",translations");
    const remaining=translationScope ? included!.slice(0,-",translations".length) : included;
    const collectionScope=remaining==="manuscripts,project_sources,collections" || remaining==="manuscripts,page_notes,highlights,progress,project_sources,collections";
    const selected=collectionScope?remaining!.slice(0,-",collections".length):remaining;
    const sources = selected === "manuscripts,project_sources" || selected === "manuscripts,page_notes,highlights,progress,project_sources";
    const completeReader = selected === "manuscripts,page_notes,highlights,progress" || selected === "manuscripts,page_notes,highlights,progress,project_sources";
    const reader = selected === "manuscripts,page_notes" || completeReader;
    const manuscripts = scopeList === "manuscripts" || reader || sources;
    if (query.protocol !== SYNC_PROTOCOL || query.include !== undefined && !manuscripts || ((translationScope || images) && !sources) || Object.keys(query).some(k => !["cursor","protocol","include"].includes(k))) return reply.code(400).send({error:"sync_protocol_invalid"});
    let since = 0;
    if (query.cursor !== undefined) {
      if (typeof query.cursor !== "string" || !/^[0-9]{1,16}\.[a-zA-Z0-9_-]{43}$/u.test(query.cursor)) return reply.code(400).send({error:"sync_cursor_invalid"});
      since = Number(query.cursor.split(".")[0]);
      const expected = Buffer.from(token(account,since,query.include)), actual = Buffer.from(query.cursor);
      if (!Number.isSafeInteger(since) || actual.length !== expected.length || !timingSafeEqual(actual,expected)) return reply.code(409).send({error:"sync_cursor_invalid"});
    }
    const page = db.transaction(() => {
      const scope = (translationScope?"":" AND kind <> 'translation'") + (collectionScope?"":" AND kind NOT IN ('collection','collection_item')") + (sources ? "" : " AND kind <> 'project_source'") + (completeReader ? "" : reader ? " AND kind NOT IN ('highlight','reader_progress')" :
        manuscripts ? " AND kind NOT IN ('page_note','highlight','reader_progress')" : " AND kind NOT IN ('manuscript','page_note','highlight','reader_progress')");
      const high = (db.prepare("SELECT COALESCE(MAX(version),0) top FROM workstation_sync_versions WHERE account_id=?"+scope).get(account) as {top:number}).top;
      if (since > high) return null;
      const heads = db.prepare("SELECT * FROM workstation_sync_versions WHERE account_id=? AND version>?"+scope+" ORDER BY version LIMIT 65").all(account,since) as Head[];
      const changes = [];
      let bytes = 0, last = since;
      for (const h of heads.slice(0,64)) {
        const change = projectEntry(req.authAccount!,h,images,authoredReview);
        const size = Buffer.byteLength(JSON.stringify(change));
        if (changes.length && bytes + size > 600_000) break;
        changes.push(change); bytes += size; last = h.version;
      }
      return {protocol:SYNC_PROTOCOL,accountId:account,changes,cursor:token(account,last,query.include),complete:last===high};
    })();
    return page ?? reply.code(409).send({error:"sync_cursor_ahead"});
  });

  app.get("/api/sync/entry", {preHandler:app.authenticate}, async (req,reply)=>{
    const q=req.query as {kind?:string;id?:string;include?:string};
    const images=q.kind==="evidence" && q.include==="collection_images";
    const authoredReview=q.kind==="manuscript" && q.include==="authored_review";
    if (!validId(q.id) || !q.kind || !Object.hasOwn(TABLES,q.kind) || Object.keys(q).length!==(images || authoredReview ? 3 : 2)) return reply.code(400).send({error:"sync_operation_invalid"});
    const account=req.authAccount!.id;
    // Fastify replies are thenable. Finish the synchronous SQLite read before sending.
    const entry = db.transaction(()=>{
      const kind=q.kind as Kind;
      const h=collectionKind(kind)?collections.head(account,kind,q.id!):head(account,kind,q.id!);
      return h ? projectEntry(req.authAccount!,h,images,authoredReview).entry : null;
    })();
    return reply.header("cache-control","no-store").send({protocol:SYNC_PROTOCOL,accountId:account,entry});
  });

  let domain: ReturnType<typeof import("./local-sync-domain.js").createSyncDomain> | undefined;
  async function push(req: FastifyRequest, reply: FastifyReply, manuscript: boolean) {
    reply.header("cache-control","no-store");
    const actor = req.authAccount!, b = req.body as Record<string,unknown> | null;
    if (!b || b.protocol !== SYNC_PROTOCOL || b.accountId !== actor.id || typeof b.kind !== "string" || !Object.hasOwn(TABLES,b.kind) || (b.kind === "manuscript") !== manuscript
      || !validId(b.id) || !validId(b.projectId) || !validId(b.operationId) || !Number.isSafeInteger(b.base) || Number(b.base)<0
      || ((b.kind === "project") && b.projectId !== b.id) || (b.record !== null && (!b.record || typeof b.record !== "object" || Array.isArray(b.record)))) {
      return reply.code(400).send({error:"sync_operation_invalid"});
    }
    const kind = b.kind as Kind, id = b.id, projectId = b.projectId, op = b.operationId, incoming = b.record as Row | null;
    const hash = createHash("sha256").update(JSON.stringify(b)).digest("hex");
    domain ??= (await import("./local-sync-domain.js")).createSyncDomain(db,persistence,workspace);
    try {
      const result = db.transaction(() => {
        if(collectionKind(kind))return collections.push(actor.id,kind,id,projectId,Number(b.base),incoming,op,hash);
        if (kind==="translation" && projectId!==id) throw new Error("sync_operation_invalid");
        const oldTranslation = kind==="translation" ? record(actor.id,kind,id) : undefined;
        const applyTranslation = kind==="translation" ? translations.preparePush(actor.id,id,oldTranslation,incoming) : null;
        if (readerKind(kind) && (projectId!==id || !readableReaderSource(actor.id,incoming ?? undefined))) return null;
        if (kind==="reader_progress") {
          if (typeof incoming?.source_id!=="string" || progressId(actor.id,incoming.source_id)!==id) return null;
          bindProgress(actor.id,incoming.source_id);
        }
        const receipt = db.prepare("SELECT payload_hash,version FROM workstation_sync_receipts WHERE account_id=? AND operation_id=?").get(actor.id,op) as {payload_hash:string;version:number}|undefined;
        if (receipt) {
          if (receipt.payload_hash !== hash) throw new Error("sync_operation_reused");
          return {version:receipt.version};
        }
        const h = head(actor.id,kind,id);
        if (Number(b.base) !== (h?.version ?? 0) || (h && kind!=="reader_progress" && h.project_id !== projectId)) return null;
        const current = kind==="translation" ? oldTranslation : record(actor.id,kind,kind==="reader_progress" ? String(incoming!.source_id) : id);
        if (!current && kind!=="reader_progress" && db.prepare(`SELECT 1 FROM ${TABLES[kind]} WHERE id=?`).get(id)) return null;
        if (readerKind(kind) && current && (current.file_id!==incoming?.file_id || current.source_id!==incoming?.source_id ||
          (kind!=="reader_progress" && current.physical_page!==incoming?.physical_page) ||
          (kind==="highlight" && (current.selected_text!==incoming?.selected_text || current.rectangles!==incoming?.rectangles)))) return null;
        const projectChild = kind !== "project" && kind !== "translation" && !readerKind(kind);
        if (projectChild && !activeProject(record(actor.id,"project",projectId))) return null;
        if (kind === "project_source" && ((current && incoming && !projectSourceRecord(actor,current)) || (incoming && !projectSourceRecord(actor,incoming,true)))) return null;
        if (incoming && ((kind!=="reader_progress" && incoming.id !== id) || incoming.account_id !== actor.id || (projectChild && incoming.project_id !== projectId))) throw new Error("sync_operation_invalid");
        if (kind === "evidence" && current) {
          if (!standaloneEvidence(current) && !imageBinding(db,current)) return null;
          if (incoming && (current.project_source_id !== incoming.project_source_id ||
            current.collection_image_json !== (incoming.collection_image_json ?? null))) return null;
        }
        if (current?.archived_at && kind !== "project" && incoming && !incoming.archived_at) return null;
        if (kind==="translation" && current?.archived_at && incoming) return null;
        if (!current && h) return null; // Never resurrect a hard-deleted identity.
        if (!current && !incoming) return null;
        let missingArchivedSourceId: string | undefined;
        if (b.archivedImageSource === true) {
          if (kind !== "evidence" || current || !incoming || !validId(incoming.project_source_id)) throw new Error("sync_operation_invalid");
          const sourceId = incoming.project_source_id;
          const source = record(actor.id,"project_source",sourceId);
          if (source && (!source.archived_at || source.project_id !== projectId)) return null;
          if (!source) {
            if (head(actor.id,"project_source",sourceId) || db.prepare("SELECT 1 FROM research_project_sources WHERE id=?").get(sourceId)) return null;
            missingArchivedSourceId = sourceId;
          }
        }
        if (applyTranslation) applyTranslation();
        else domain!.apply(actor,kind,id,projectId,current,incoming,missingArchivedSourceId);
        const version = head(actor.id,kind,id)!.version;
        db.prepare("INSERT INTO workstation_sync_receipts VALUES (?,?,?,?)").run(actor.id,op,hash,version);
        return {version};
      }).immediate();
      if (!result) return reply.code(409).send({error:"sync_conflict"});
      return {protocol:SYNC_PROTOCOL,accountId:actor.id,operationId:op,...result};
    } catch (error) {
      if (error instanceof Error && error.message==="sync_translation_source_unavailable")return reply.code(422).send({error:"sync_translation_source_unavailable"});
      if(error instanceof Error && error.message==="sync_collection_resource_unavailable")return reply.code(422).send({error:"sync_collection_resource_unavailable"});
      if (error instanceof Error && error.message === "sync_citation_unavailable") return reply.code(422).send({error:"sync_citation_unavailable"});
      if (error instanceof Error && "code" in error && error.code === "payload_too_large") return reply.code(413).send({error:"sync_operation_too_large"});
      if (error instanceof Error && ("code" in error && ["not_found","conflict","concurrent_change"].includes(String(error.code)))) return reply.code(409).send({error:"sync_conflict"});
      if (error instanceof TypeError || error instanceof SyntaxError || error instanceof Error && (["sync_operation_invalid","sync_operation_reused","invalid_input"].includes(error.message)
        || "code" in error && (String(error.code)==="invalid_input" || String(error.code).startsWith("SQLITE_CONSTRAINT")))) return reply.code(400).send({error:"sync_operation_invalid"});
      throw error;
    }
  }
  app.post("/api/sync/push", {preHandler:app.authenticate,bodyLimit:800_000}, (req,reply)=>push(req,reply,false));
  // The validated manuscript document is at most 8 MiB. JSON transport escapes its serialized content once.
  app.post("/api/sync/push/manuscript", {preHandler:app.authenticate,bodyLimit:18*1024*1024}, (req,reply)=>push(req,reply,true));
}
