import {createHash} from "node:crypto";
import type {SelectedHolding} from "../drive/document-source.js";
import {CURRENT_SELECTED_HOLDINGS, selectedLibraryEditions, selectionJson, selectionReceipt} from "../library/holding-selection.js";
import type {SqliteDatabase} from "../persistence/sqlite/database.js";
import {ACTIVE_CATALOGUE_HOLDINGS} from "../persistence/sqlite/library-holdings.js";
import {LIBRARY_PDF_SOURCES, RETRY_NATIVE_TEXT} from "../persistence/sqlite/document-text-repository.js";
import {LibraryError, type LibraryService} from "../library/library-service.js";
import {LIBRARY_TEXT_STATE_LIMITS, OCR_EXTRACTOR, TEXT_EXTRACTOR, TEXT_LIMITS, TRANSIENT_TEXT_ERRORS} from "./document-text-model.js";

const states = ["queued","running","ready","no_text","failed","unavailable"] as const;
type State = typeof states[number];
export interface LibraryTextBatch {
  batchId:string;libraryId:string;execution:"local_pull";createdAt:string;total:number;counts:Record<State,number>;
  /** A subset of queued editions, including retries that are due but not yet claimed. */
  automaticRetry?: {count:number; earliestAt:string};
  items:{resourceId:string;sourceId:string;title?:string;state:State;retryAfter?:string|null;textJobId:string|null;ocrJobId:string|null;errorCode:string|null;
    physicalPages:number|null;processedPages:number;ocrPagesProcessed:number}[];
  nextCursor:string|null;selectionDigest?:string;selectedCount?:number;
}
export interface LibraryTextProcessingPort {
  start(account:string,library:string,requestId:string,selectedHoldings?:readonly SelectedHolding[]):LibraryTextBatch|null|Promise<LibraryTextBatch|null>;
  status(account:string,library:string,input:{batchId?:string;cursor?:string;limit?:number}):LibraryTextBatch|null|Promise<LibraryTextBatch|null>;
}
export const libraryTextBatchId = (account:string,libraryId:string,requestId:string) =>
  createHash("sha256").update(JSON.stringify([account,libraryId,requestId])).digest("hex");
const id = /^[A-Za-z0-9_-]{1,128}$/u;
function requireId(value:string) {
  if (typeof value !== "string" || !id.test(value)) throw new LibraryError("invalid_input");
}
const transient = [...TRANSIENT_TEXT_ERRORS].map(code => "'" + code + "'").join(",");
const selectedSources = `SELECT resourceId file_id, sourceId source_id FROM (${CURRENT_SELECTED_HOLDINGS}) WHERE mediaType='application/pdf'`;
const stateRows = (selection:string|null) => `WITH sources AS MATERIALIZED (${selection===null ? LIBRARY_PDF_SOURCES : selectedSources}), tasks AS (
  SELECT i.resource_id resourceId,i.source_id sourceId,n.id textJobId,o.id ocrJobId,
    COALESCE(o.retry_after,n.retry_after) retryAfter, COALESCE(o.error_code,n.error_code) errorCode,n.page_count physicalPages,COALESCE(n.pages_indexed,0) processedPages,COALESCE(o.pages_indexed,0) ocrPagesProcessed,
    CASE WHEN s.source_id IS NULL THEN 'unavailable'
      WHEN n.state='failed' AND (n.attempts>=${TEXT_LIMITS.maxAttempts} OR n.error_code NOT IN (${transient})) THEN 'failed'
      WHEN o.state='failed' AND (o.attempts>=${TEXT_LIMITS.maxAttempts} OR o.error_code NOT IN (${transient})) THEN 'failed'
      WHEN n.state='running' OR o.state='running' THEN 'running'
      WHEN n.state='succeeded' AND o.state='succeeded'
        THEN CASE WHEN n.pages_with_text>0 OR o.pages_with_text>0 THEN 'ready' ELSE 'no_text' END
      ELSE 'queued' END state
  FROM library_text_processing_items i
  LEFT JOIN sources s ON s.file_id=i.resource_id AND s.source_id=i.source_id
  LEFT JOIN document_text_extractions n ON n.file_id=s.file_id AND n.source_id=s.source_id AND n.extractor='${TEXT_EXTRACTOR}'
  LEFT JOIN document_text_extractions o ON o.file_id=s.file_id AND o.source_id=s.source_id AND o.extractor='${OCR_EXTRACTOR}'
  WHERE i.batch_id=@batchId)`;

/** A batch records current source identities only. The existing Local Pull pipeline reads native
 * text first, reuses completed stages and applies shared OCR only to unusable pages. */
export class LibraryTextProcessing implements LibraryTextProcessingPort {
  constructor(private readonly db:SqliteDatabase,private readonly libraries:Pick<LibraryService,"withMember">) {}
  start(account:string,libraryId:string,requestId:string,selectedHoldings?:readonly SelectedHolding[]):LibraryTextBatch {
    requireId(requestId);
    const batchId = libraryTextBatchId(account,libraryId,requestId);
    return this.libraries.withMember(account,libraryId,() => {
      // The shared worker is authorized to fetch originals only from the canonical Library.
      if (!this.db.prepare("SELECT 1 FROM libraries WHERE id=? AND is_default=1").get(libraryId)) throw new LibraryError("invalid_state");
      const now = new Date().toISOString();
      const selection=selectionJson(selectedHoldings);
      const created = this.db.prepare("INSERT INTO library_text_processing_batches(id,account_id,library_id,created_at,selection_json) VALUES (?,?,?,?,?) ON CONFLICT(id) DO NOTHING")
        .run(batchId,account,libraryId,now,selection);
      if (created.changes) {
        if (selection===null) {
          this.db.prepare(`INSERT INTO library_text_processing_items (batch_id,resource_id,source_id)
            SELECT @batchId,file_id,source_id FROM (${LIBRARY_PDF_SOURCES})`).run({batchId,libraryId});
        } else {
          const add=this.db.prepare("INSERT INTO library_text_processing_items(batch_id,resource_id,source_id) VALUES(?,?,?)");
          for (const row of selectedLibraryEditions(this.db,libraryId,selection)) {
            if (row.sourceId && row.mediaType==="application/pdf") add.run(batchId,row.resourceId,row.sourceId);
          }
        }
        this.db.prepare(`INSERT INTO document_text_extractions (id,file_id,source_id,extractor,state,attempts,created_at,updated_at)
          SELECT lower(hex(randomblob(16))),resource_id,source_id,'${TEXT_EXTRACTOR}','queued',0,@now,@now
          FROM library_text_processing_items WHERE batch_id=@batchId
          ON CONFLICT(file_id,source_id,extractor) DO NOTHING`).run({batchId,now});
      } else if (!this.db.prepare("SELECT 1 FROM library_text_processing_batches WHERE id=? AND selection_json IS ?").get(batchId,selection)) throw new LibraryError("conflict");
      return this.report(account,libraryId,{batchId});
    });
  }
  retry(account:string,libraryId:string,input:{fileId:string;sourceId:string;stage:"text_failed"}) {
    requireId(input.fileId);
    requireId(input.sourceId);
    if(input.stage !== "text_failed") throw new LibraryError("invalid_input");
    return this.libraries.withMember(account,libraryId,() => {
      // The worker increments attempts on claim. Leave exactly one try, retaining the job and saved pages.
      const result = this.db.prepare(`UPDATE document_text_extractions AS n
        SET attempts=${TEXT_LIMITS.maxAttempts-1},updated_at=@now
        WHERE n.file_id=@fileId AND n.source_id=@sourceId AND ${RETRY_NATIVE_TEXT}
        AND EXISTS (SELECT 1 FROM libraries WHERE id=@libraryId AND is_default=1)
        AND EXISTS (SELECT 1 FROM (${LIBRARY_PDF_SOURCES}) src WHERE src.file_id=@fileId AND src.source_id=@sourceId)`)
        .run({libraryId,fileId:input.fileId,sourceId:input.sourceId,now:new Date().toISOString()});
      if (result.changes!==1) throw new LibraryError("conflict");
      return {queued:true as const};
    });
  }
  status(account:string,libraryId:string,input:{batchId?:string;cursor?:string;limit?:number}) {
    if (input.batchId !== undefined) requireId(input.batchId);
    if (input.cursor !== undefined) requireId(input.cursor);
    if (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100)) throw new LibraryError("invalid_input");
    return this.libraries.withMember(account,libraryId,() => this.report(account,libraryId,input));
  }
  private report(account:string,libraryId:string,input:{batchId?:string;cursor?:string;limit?:number}):LibraryTextBatch {
    const batch = this.db.prepare<[string,string,string|null],{id:string;created_at:string;selection_json:string|null}>(`SELECT id,created_at,selection_json FROM library_text_processing_batches
      WHERE account_id=? AND library_id=? AND id=COALESCE(?,id) ORDER BY created_at DESC,id DESC LIMIT 1`).get(account,libraryId,input.batchId ?? null);
    if (!batch) throw new LibraryError("not_found");
    const params = {libraryId,batchId:batch.id,...(batch.selection_json!==null && {selection:batch.selection_json})}, limit = input.limit ?? 40;
    const rowsSql=stateRows(batch.selection_json);
    const counts:Record<State,number> = {queued:0,running:0,ready:0,no_text:0,failed:0,unavailable:0};
    let automaticRetry: LibraryTextBatch["automaticRetry"];
    const totals = this.db.prepare<[typeof params],{state:State; n:number; retries:number; earliest:string|null}>(rowsSql+
      " SELECT state,count(*) n,count(retryAfter) retries,min(retryAfter) earliest FROM tasks GROUP BY state").all(params);
    for (const row of totals) {
      counts[row.state]=row.n;
      if (row.state === "queued" && row.earliest) automaticRetry = {count:row.retries, earliestAt:row.earliest};
    }
    const paging = {...params,cursor:input.cursor ?? "",limit:limit+1};
    const rows = this.db.prepare<[typeof paging],LibraryTextBatch["items"][number]>(rowsSql+
      ` SELECT tasks.*, (SELECT substr(COALESCE(NULLIF(scholarly_record_metadata.canonical_title, ''), files.display_name),1,${LIBRARY_TEXT_STATE_LIMITS.titleChars})
        ${ACTIVE_CATALOGUE_HOLDINGS}
        WHERE libraries.id=@libraryId AND files.id=tasks.resourceId ORDER BY scholarly_artifact_versions.id LIMIT 1) AS title
        FROM tasks WHERE state!='unavailable' AND resourceId>@cursor ORDER BY resourceId LIMIT @limit`).all(paging);
    // Failed attempts retain their backoff timestamp even after the retry budget is exhausted.
    const items = rows.slice(0,limit).map(row => row.state === "queued" ? row : {...row,retryAfter:null});
    return {batchId:batch.id,libraryId,execution:"local_pull",createdAt:batch.created_at,total:Object.values(counts).reduce((sum,n)=>sum+n,0),
      ...selectionReceipt(batch.selection_json),counts,...(automaticRetry && {automaticRetry}),items,nextCursor:rows.length>limit ? items[limit-1]!.resourceId : null};
  }
}
