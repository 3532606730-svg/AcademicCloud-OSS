import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { libraryAccess } from "../library/access.js";
import { workerObservation } from "../catalog-batch/phase-timing.js";
import type { SelectedHolding } from "../drive/document-source.js";
import type { CataloguingStatus } from "../catalog-batch/history.js";
import { catalogueCompleteness } from "../library/holding-view.js";
import { selectedLibraryEditions, selectionJson, selectionReceipt } from "../library/holding-selection.js";
import type { LibraryService } from "../library/library-service.js";
import type { Persistence } from "../persistence/contracts.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { METADATA_CATALOGUING_BATCH_MAX_ITEMS, SuggestionError } from "./cataloguing-states.js";
import type { SuggestionService } from "./suggestion-service.js";

export type CataloguingFilter = "uncatalogued" | "incomplete";
const counts = {scanned:0,queued:0,retried:0,active:0,succeeded:0,reviewAvailable:0,skipped:0};
export type CataloguingQueueResult = typeof counts & CataloguingStatus & {batchId:string;libraryId:string;filter:CataloguingFilter;state:"scanning"|"submitted"|"stopped";selectionDigest?:string;selectedCount?:number;
  workerObservation?: ReturnType<typeof workerObservation> };
export interface CataloguingQueuePort {
  latestOwnBatch?(account:string,libraryId:string,selected?:readonly SelectedHolding[]):string|undefined|Promise<string|undefined>;
  resume?(account:string,libraryId:string,batchId:string):Promise<CataloguingQueueResult>;
  start(account:string,libraryId:string,filter:CataloguingFilter,requestId:string,selectedHoldings?:readonly SelectedHolding[]):Promise<CataloguingQueueResult>;
  status(account:string,libraryId:string,batchId:string):CataloguingQueueResult|Promise<CataloguingQueueResult>;
}
export const cataloguingBatchId = (account:string,libraryId:string,requestId:string) =>
  createHash("sha256").update(JSON.stringify([account,libraryId,requestId])).digest("hex");
type Row = {filter:CataloguingFilter;cursor:string|null;submitted:number;counts_json:string;selection_json:string|null};

/** One page of discovery, Local Pull routing, and its checkpoint commit together. */
export class LibraryCataloguingQueue implements CataloguingQueuePort {
  constructor(private readonly db:SqliteDatabase, private readonly persistence:Persistence, private readonly libraries: Pick<LibraryService,"discoverCatalogue">,
    private readonly suggestions:Pick<SuggestionService,"queueLocalPage">) {}
  private manager(account:string,libraryId:string) {
    const repos=this.persistence.repositories;
    if (!libraryAccess(repos,libraryId,account)?.canCatalogue) throw new SuggestionError("not_found");
    const actor=repos.accounts.findById(account)!;
    return {id:actor.id,loginName:actor.loginName,role:actor.role};
  }
  latestOwnBatch(account:string,libraryId:string,selected?:readonly SelectedHolding[]) {
    return this.persistence.runInTransaction(() => {
      this.manager(account,libraryId);
      const selection = selectionJson(selected);
      if (selection) selectedLibraryEditions(this.db,libraryId,selection);
      // The status counters cover the whole batch. Never substitute a broader
      // batch for a selection even when it contains every checked edition.
      return this.db.prepare<[string,string,string|null,string|null],{id:string}>(`
        SELECT b.batch_id AS id FROM catalog_history_batches b
        JOIN library_cataloguing_requests r ON r.id=b.batch_id AND r.account_id=b.actor_id AND r.library_id=b.library_id
        WHERE b.actor_id=? AND b.library_id=? AND (? IS NULL OR r.selection_json=?)
        ORDER BY b.sequence DESC LIMIT 1
      `).get(account,libraryId,selection,selection)?.id;
    });
  }
  private row(account:string,libraryId:string,batchId:string) {
    const row=this.db.prepare<[string,string,string],Row>("SELECT filter,cursor,submitted,counts_json,selection_json FROM library_cataloguing_requests WHERE id=? AND account_id=? AND library_id=?")
      .get(batchId,account,libraryId);
    if (!row) throw new SuggestionError("not_found");
    return row;
  }
  status(account:string,libraryId:string,batchId:string):CataloguingQueueResult {
    return this.persistence.runInTransaction(() => {
      const actor = this.manager(account,libraryId);
      const row=this.row(account,libraryId,batchId);
      const history = this.persistence.repositories.catalogBatchHistory;
      const batch = history.batch(account,libraryId,batchId);
      const stopped = batch?.stoppedAt;
      const progress = history.progress(account,libraryId,[batchId]).get(batchId);
      return {batchId,libraryId,filter:row.filter,state:stopped ? "stopped" : row.submitted ? "submitted":"scanning",
        ...(actor.role === "owner" && batch && progress?.progress && {workerObservation:workerObservation(this.db,batch.sequence)}),
        ...selectionReceipt(row.selection_json),...JSON.parse(row.counts_json) as typeof counts, ...progress};
    });
  }
  private page(account:string,libraryId:string,filter:CataloguingFilter,cursor:string|null,selection:string|null) {
    if (selection === null) {
      const {entries,nextCursor}=this.libraries.discoverCatalogue(account,libraryId,filter,cursor,METADATA_CATALOGUING_BATCH_MAX_ITEMS);
      return {scanned:entries.length, ids:entries.filter(e=>e.sourceId!==null).map(e=>e.holding.file.id), nextCursor};
    }
    const editions=selectedLibraryEditions(this.db,libraryId,selection);
    const ids=editions.filter(e=>e.sourceId!==null && e.mediaType?.toLowerCase()==="application/pdf" && catalogueCompleteness(e)===filter).map(e=>e.resourceId);
    return {scanned:editions.length,ids,nextCursor:null};
  }
  async start(account:string,libraryId:string,filter:CataloguingFilter,requestId:string,selectedHoldings?:readonly SelectedHolding[]):Promise<CataloguingQueueResult> {
    if ((filter !== "uncatalogued" && filter !== "incomplete") || !/^[A-Za-z0-9_-]{1,128}$/u.test(requestId)) throw new SuggestionError("invalid_input");
    const batchId=cataloguingBatchId(account,libraryId,requestId);
    return this.scan(account,libraryId,batchId,filter,selectionJson(selectedHoldings));
  }
  async resume(account:string,libraryId:string,batchId:string):Promise<CataloguingQueueResult> {
    // Only a committed checkpoint can authorize continuation. Never accept a new scope from the caller.
    const row=this.persistence.runInTransaction(()=>{
      this.manager(account,libraryId);
      const request=this.row(account,libraryId,batchId);
      if (!this.persistence.repositories.catalogBatchHistory.batch(account,libraryId,batchId)) throw new SuggestionError("not_found");
      return request;
    });
    return this.scan(account,libraryId,batchId,row.filter,row.selection_json,false);
  }
  private async scan(account:string,libraryId:string,batchId:string,filter:CataloguingFilter,selection:string|null,create=true):Promise<CataloguingQueueResult> {
    for (;;) {
      const submitted=this.db.transaction(() => {
        const actor=this.manager(account,libraryId);
        if (create) this.db.prepare("INSERT INTO library_cataloguing_requests(id,account_id,library_id,filter,submitted,counts_json,selection_json) VALUES(?,?,?,?,0,?,?) ON CONFLICT(id) DO NOTHING")
          .run(batchId,account,libraryId,filter,JSON.stringify(counts),selection);
        const row=this.row(account,libraryId,batchId);
        if (row.filter !== filter || row.selection_json !== selection) throw new SuggestionError("conflict");
        const history=this.persistence.repositories.catalogBatchHistory;
        const batch=history.batch(account,libraryId,batchId);
        if (row.submitted || batch?.stoppedAt) return true;
        if (!batch) history.open(account,libraryId,batchId,new Date().toISOString());
        const {scanned,ids,nextCursor}=this.page(account,libraryId,filter,row.cursor,selection);
        const summary=JSON.parse(row.counts_json) as typeof counts & Pick<CataloguingStatus, 'previousOutcomes'>;
        summary.scanned+=scanned;
        summary.skipped+=scanned-ids.length;
        const page = ids.length ? this.suggestions.queueLocalPage(actor,libraryId,ids,batchId) : [];
        history.followJobs(account,libraryId,batchId,page.flatMap(item=>item.status === "active" && item.job ? [item.job.id] : []));
        const completed = page.flatMap(item => item.status === "succeeded" && item.job ? [item.job.id] : []);
        if (completed.length) {
          const prior = summary.previousOutcomes;
          const next = history.completedOutcomes(libraryId, completed);
          summary.previousOutcomes = {
            suggestions: (prior?.suggestions ?? 0) + next.suggestions,
            autoApplied: (prior?.autoApplied ?? 0) + next.autoApplied,
            noBibliography: (prior?.noBibliography ?? 0) + next.noBibliography,
            unverified: (prior?.unverified ?? summary.succeeded) + next.unverified,
          };
        }
        for (const item of page) {
          if (item.status === "queued" || item.status === "retried" || item.status === "active" || item.status === "succeeded") summary[item.status]++;
          else if (item.status === "review_available") summary.reviewAvailable++;
          else summary.skipped++;
        }
        const done=nextCursor === null;
        this.db.prepare("UPDATE library_cataloguing_requests SET cursor=?,submitted=?,counts_json=? WHERE id=?")
          .run(nextCursor,Number(done),JSON.stringify(summary),batchId);
        return done;
      }).immediate();
      if (submitted) return this.status(account,libraryId,batchId);
      create=false;
      await setImmediate();
    }
  }
}
