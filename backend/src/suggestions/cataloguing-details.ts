import type { FastifyInstance } from "fastify";
import type { SelectedHolding } from "../drive/document-source.js";
import { libraryAccess } from "../library/access.js";
import { LibraryError } from "../library/library-service.js";
import { selectedLibraryEditions, selectionJson, selectedHoldingsSchema, SELECTION_BODY_BYTES } from "../library/holding-selection.js";
import type { Persistence } from "../persistence/contracts.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { ACTIVE_LIBRARY_HOLDINGS } from "../persistence/sqlite/library-holdings.js";
import { requireJson } from "../platform/http-request.js";
import { readSuggestionBibliography, sourceFingerprint, sourceMatches } from "./suggestion-evidence.js";

export const pageSize = 20;
export const detailProperties = {
  batchId: {type:"string", pattern:"^[a-f0-9]{64}$"},
  cursor: {type:"string", pattern:"^[A-Za-z0-9_-]{1,128}$"},
  filter: {enum:["failed","suggestions","all"]},
};
export type DetailsInput = { batchId?: string; cursor?: string; filter?: "failed"|"suggestions"|"all"; selectedHoldings?: readonly SelectedHolding[] };
type Detail = {resourceId:string; name:string; state:string; errorCode?:string; title?:string; contributors?:string[]; date?:string; publisher?:string};
export type DetailsPage = {libraryId:string; batchId?:string; items:Detail[]; nextCursor?:string};
export type DetailsReader = (actor:string, libraryId:string, input:DetailsInput) => DetailsPage | Promise<DetailsPage>;

export function catalogueDetails(db:SqliteDatabase, persistence:Persistence):DetailsReader {
  return (actor,libraryId,input) => persistence.runInTransaction(repos => {
    const access = libraryAccess(repos, libraryId, actor);
    if (!access?.canCatalogue || repos.accounts.findById(actor)?.role !== "owner") throw new LibraryError("not_found");
    const selection = selectionJson(input.selectedHoldings);
    if (selection) selectedLibraryEditions(db,libraryId,selection);
    const batch = db.prepare<[string,string,string|null,string|null],{sequence:number;batchId:string}>(`
      SELECT b.sequence,b.batch_id AS batchId FROM catalog_history_batches b
      JOIN library_cataloguing_requests r ON r.id=b.batch_id AND r.account_id=b.actor_id AND r.library_id=b.library_id
      WHERE b.actor_id=? AND b.library_id=? AND (? IS NULL OR b.batch_id=?) ORDER BY b.sequence DESC LIMIT 1
    `).get(actor,libraryId,input.batchId ?? null,input.batchId ?? null);
    if (!batch && input.batchId) throw new LibraryError("not_found");
    if (!batch) return {libraryId,items:[]};
    // A followed job is visible only while this exact account's batch remains linked to the attempt.
    const rows = db.prepare<[Record<string,string|number|null>],{id:string; resourceId:string}>(`
      SELECT DISTINCT j.id,j.resource_id AS resourceId ${ACTIVE_LIBRARY_HOLDINGS}
      JOIN derived_compute_jobs j ON j.scope_id=libraries.id AND j.resource_id=files.id
      WHERE libraries.id=@libraryId AND j.kind='metadata_suggestion' AND j.created_by_account_id=@actor
        AND (j.catalog_batch_sequence=@sequence OR EXISTS (
          SELECT 1 FROM catalog_existing_jobs e WHERE e.batch_sequence=@sequence AND e.job_id=j.id AND e.detached=0))
        AND (@selection IS NULL OR j.resource_id IN (SELECT json_extract(value,'$.resourceId') FROM json_each(@selection)))
        AND j.resource_id>@cursor AND (@filter='all' OR (@filter='failed' AND j.state='failed') OR
          (@filter='suggestions' AND j.state='succeeded' AND EXISTS (
            SELECT 1 FROM scholarly_bibliographic_ai_runs ai WHERE ai.suggestion_run_id=j.result_ref AND ai.file_id=j.resource_id
              AND ai.owner_domain_id=libraries.owner_domain_id AND ai.status IN ('ambiguous','auto_apply') AND ai.auto_applied=0)))
      ORDER BY j.resource_id LIMIT @limit
    `).all({actor,libraryId,sequence:batch.sequence,selection,cursor:input.cursor ?? "",filter:input.filter ?? "all",limit:pageSize+1});
    const items:Detail[] = [];
    let bytes=0;
    const domain = access.library.ownerDomainId;
    for (const {id,resourceId} of rows.slice(0,pageSize)) {
      const job = repos.derivedJobs.findById(id);
      const file = repos.files.findByDomainId(domain,resourceId);
      const holding = repos.libraries.findHoldingByFile(libraryId,resourceId);
      if (!job || !file || !holding || job.inputVersion!==sourceFingerprint(file).value) continue;
      const item:Detail = {resourceId,name:file.displayName,state:job.state};
      if (job.state==="failed" && job.errorCode) item.errorCode=job.errorCode;
      if (job.state==="succeeded" && job.resultRef) {
        const run = repos.suggestions.findRun(domain,job.resultRef);
        if (!run || run.libraryId!==libraryId || run.fileId!==resourceId || run.recordId!==holding.recordId ||
            !sourceMatches(run,file) || run.status==="stale") continue;
        const ai = readSuggestionBibliography(run,repos);
        item.state = run.status==="accepted" ? "accepted" : ai?.autoApplied ? "auto_applied" :
          ai?.canonical ? "suggestion" : ai?.status==="no_bibliography" ? "no_bibliography" : "no_ai_result";
        if (ai?.canonical) {
          item.title=ai.canonical.canonicalTitle;
          item.contributors=ai.canonical.contributors.map(c=>c.label);
          const date=ai.canonical.dateStatement ?? ai.canonical.publication.publicationDate;
          if (date) item.date=date;
          if (ai.canonical.publication.publisher) item.publisher=ai.canonical.publication.publisher;
        }
      }
      if (input.filter==="suggestions" && item.state!=="suggestion") continue;
      // Keep complete records together, including all contributors, inside the bridge payload.
      bytes+=Buffer.byteLength(JSON.stringify(item))+1;
      if (items.length && bytes>240*1024) return {libraryId,batchId:batch.batchId,items,nextCursor:items.at(-1)!.resourceId};
      items.push(item);
    }
    return {libraryId,batchId:batch.batchId,items,...(rows.length>pageSize && {nextCursor:rows[pageSize-1]!.resourceId})};
  });
}

export function registerCataloguingDetails(app:FastifyInstance, read:DetailsReader) {
  app.post<{Params:{libraryId:string}; Body:DetailsInput}>("/api/libraries/:libraryId/metadata/cataloguing-details",{
    preHandler:app.authenticate, preValidation:requireJson, bodyLimit:SELECTION_BODY_BYTES,
    schema:{params:{type:"object",required:["libraryId"],properties:{libraryId:{type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"}}},
      querystring:{type:"object",maxProperties:0},
      body:{type:"object",additionalProperties:false,properties:{...detailProperties,selectedHoldings:selectedHoldingsSchema}}},
  }, async(request,reply)=>{
    if (!request.authAccount) return reply.code(404).send({error:"not_found"});
    try { return await read(request.authAccount.id,request.params.libraryId,request.body); }
    catch(error) {
      if (!(error instanceof LibraryError)) throw error;
      return reply.code(error.code==="invalid_input" ? 400 : 404).send({error:error.code});
    }
  });
}
