import type { CatalogBatchChange, CatalogBatchHistoryItem, CatalogBatchHistoryPage, CatalogBatchHistoryRepository, CataloguingStatus, CataloguingProgress, CataloguingOutcomes } from "../../catalog-batch/history.js";
import type { SqliteDatabase } from "./database.js";
import { readPhaseTiming } from "../../catalog-batch/phase-timing.js";

const timed = "j.state='succeeded' AND j.finished_at > j.started_at";
const startMs = "round(unixepoch(j.started_at, 'subsec') * 1000)";
const finishMs = "round(unixepoch(j.finished_at, 'subsec') * 1000)";

// Bind to the exact job result, never the latest suggestion for that file.
const evidence = `LEFT JOIN scholarly_metadata_suggestion_runs rj ON j.state='succeeded' AND rj.id=j.result_ref
    AND rj.library_id=j.scope_id AND rj.file_id=j.resource_id
  LEFT JOIN scholarly_bibliographic_ai_runs ai ON ai.suggestion_run_id=rj.id
    AND ai.owner_domain_id=rj.owner_domain_id AND ai.file_id=rj.file_id AND ai.record_id=rj.record_id`;
const outcomeTotals = `count(*) FILTER (WHERE ai.auto_applied=1) AS autoApplied,
        count(*) FILTER (WHERE ai.auto_applied=0 AND ai.status IN ('auto_apply','ambiguous')) AS suggestions,
        count(*) FILTER (WHERE ai.status='no_bibliography') AS noBibliography`;
function outcomes({ suggestions, autoApplied, noBibliography }: Omit<CataloguingOutcomes, "unverified">, total: number): CataloguingOutcomes {
  return { suggestions, autoApplied, noBibliography, unverified: total - suggestions - autoApplied - noBibliography };
}

export class SqliteCatalogBatchHistory implements CatalogBatchHistoryRepository {
  constructor(private readonly database: SqliteDatabase) {}

  open(actorId: string, libraryId: string, batchId: string, at: string): void {
    this.database.prepare(`INSERT INTO catalog_history_batches(actor_id,library_id,batch_id,created_at) VALUES(?,?,?,?)
      ON CONFLICT(actor_id,library_id,batch_id) DO NOTHING`).run(actorId,libraryId,batchId,at);
  }
  batch(actorId: string, libraryId: string, batchId: string) {
    return this.database.prepare<[string,string,string],{sequence:number;stoppedAt:string|null}>(`SELECT sequence,stopped_at AS stoppedAt
      FROM catalog_history_batches WHERE actor_id=? AND library_id=? AND batch_id=?`).get(actorId,libraryId,batchId) ?? null;
  }
  completedOutcomes(libraryId: string, jobIds: string[]): CataloguingOutcomes {
    const totals = this.database.prepare<[string,string], Omit<CataloguingOutcomes, "unverified">>(`SELECT ${outcomeTotals}
      FROM derived_compute_jobs j ${evidence}
      WHERE j.scope_id=? AND j.id IN (SELECT value FROM json_each(?)) AND j.kind='metadata_suggestion' AND j.state='succeeded'`)
      .get(libraryId, JSON.stringify(jobIds))!;
    return outcomes(totals, jobIds.length);
  }
  followJobs(actorId: string, libraryId: string, batchId: string, jobIds: string[]) {
    if (!jobIds.length) return;
    const inserted = this.database.prepare(`INSERT INTO catalog_existing_jobs(batch_sequence,job_id)
      SELECT b.sequence,j.id FROM catalog_history_batches b JOIN derived_compute_jobs j ON j.scope_id=b.library_id
      WHERE b.actor_id=? AND b.library_id=? AND b.batch_id=? AND b.stopped_at IS NULL
        AND j.id IN (SELECT value FROM json_each(?)) AND j.state IN ('queued','running') AND j.catalogue_stopped_at IS NULL`)
      .run(actorId,libraryId,batchId,JSON.stringify(jobIds));
    if (inserted.changes !== jobIds.length) throw new Error("catalogue_job_changed");
  }
  // Historical receipts can be inspected while upgrading a pre-133 database.
  private hasJobStops() {
    return !!this.database.prepare("SELECT 1 FROM pragma_table_info('derived_compute_jobs') WHERE name='catalogue_stopped_at'").get();
  }
  progress(actorId: string, libraryId: string, batchIds: string[]) {
    const byBatch = new Map<string, CataloguingStatus>();
    if (!batchIds.length) return byBatch;
    const stop = this.hasJobStops() ? "j.catalogue_stopped_at" : "NULL";
    const totals = `count(*) FILTER (WHERE j.state='queued' AND ${stop} IS NULL) AS queued, count(*) FILTER (WHERE j.state='running') AS running,
        count(*) FILTER (WHERE j.state='succeeded') AS succeeded,
        count(*) FILTER (WHERE ${timed}) AS samples,
        min(${startMs}) FILTER (WHERE ${timed}) AS firstStart,
        max(${finishMs}) FILTER (WHERE ${timed}) AS lastFinish,
        avg(${finishMs} - ${startMs}) FILTER (WHERE ${timed}) AS averageMs,
        ${outcomeTotals},
        count(*) FILTER (WHERE j.state='failed' OR ${stop} IS NOT NULL) AS failed,
        count(*) FILTER (WHERE ${stop} IS NOT NULL OR j.state='failed' AND j.error_code='compute_authorization_changed' AND j.finished_at=owner.stopped_at) AS stopped`;
    type Counts = {id:string; queued:number; running:number; succeeded:number; failed:number; stopped:number;
      samples:number; firstStart:number|null; lastFinish:number|null; averageMs:number|null;
      autoApplied:number; suggestions:number; noBibliography:number};
    function summarize(row: Counts, dispatched: number, stagesMs?: Record<string, number>): CataloguingProgress {
      const { queued, running, succeeded, failed, stopped } = row;
      const detached = Math.max(0, dispatched - queued - running - succeeded - failed);
      const { samples, firstStart, lastFinish, averageMs } = row;
      const timing: NonNullable<CataloguingProgress["timing"]> = {};
      if (stagesMs && succeeded) timing.stagesMs = stagesMs;
      if (samples && firstStart !== null && lastFinish !== null && lastFinish > firstStart && averageMs !== null) {
        // Parallel attempts overlap: extrapolate from wall time, not summed task durations.
        const interval = (lastFinish - firstStart) / samples;
        timing.averageMs = averageMs;
        timing.perMinute = 60_000 / interval;
        if (queued + running) timing.remainingMs = Math.ceil((queued + running) * interval);
      }
      return { queued, running, succeeded, failed: failed - stopped, stopped, detached,
        ...(Object.keys(timing).length > 0 && { timing }),
        ...(succeeded > 0 && { outcomes: outcomes(row, succeeded) }) };
    }
    const rows = this.database.prepare<[string, string, string], Counts & {sequence:number; dispatched:number; active:number; previous:string|null}>(`SELECT b.batch_id AS id, b.sequence,
        coalesce(json_extract(r.counts_json,'$.queued') + json_extract(r.counts_json,'$.retried'),0) AS dispatched,
        json_extract(r.counts_json,'$.active') AS active, json_extract(r.counts_json,'$.previousOutcomes') AS previous, ${totals}
      FROM catalog_history_batches b
      LEFT JOIN library_cataloguing_requests r ON r.id=b.batch_id AND r.account_id=b.actor_id AND r.library_id=b.library_id
      LEFT JOIN derived_compute_jobs j ON j.catalog_batch_sequence=b.sequence
      LEFT JOIN catalog_history_batches owner ON owner.sequence=j.catalog_batch_sequence
      ${evidence}
      WHERE b.actor_id=? AND b.library_id=? AND b.batch_id IN (SELECT value FROM json_each(?))
      GROUP BY b.sequence`).all(actorId, libraryId, JSON.stringify(batchIds));
    for (const row of rows) {
      const {id, dispatched, queued, running, succeeded, failed} = row;
      const attached = queued + running + succeeded + failed;
      if (row.previous) byBatch.set(id, { previousOutcomes: JSON.parse(row.previous) as CataloguingOutcomes });
      if (!dispatched && !attached) continue;
      // A later retry belongs to its new batch. Never attribute its result to this request.
      byBatch.set(id, { ...byBatch.get(id), progress: summarize(row, dispatched,
        succeeded ? readPhaseTiming(this.database, row.sequence) : undefined) });
    }
    const followed = rows.filter(row => row.active > 0).map(row => row.id);
    if (followed.length) {
      const existing = this.database.prepare<[string,string,string], Counts & {followed:number}>(`SELECT b.batch_id AS id, count(*) AS followed, ${totals}
        FROM catalog_history_batches b JOIN catalog_existing_jobs e ON e.batch_sequence=b.sequence
        LEFT JOIN derived_compute_jobs j ON j.id=e.job_id AND j.scope_id=b.library_id AND e.detached=0
        LEFT JOIN catalog_history_batches owner ON owner.sequence=j.catalog_batch_sequence
        ${evidence}
        WHERE b.actor_id=? AND b.library_id=? AND b.batch_id IN (SELECT value FROM json_each(?)) GROUP BY b.sequence`)
        .all(actorId,libraryId,JSON.stringify(followed));
      for (const row of existing) {
        byBatch.set(row.id, { ...byBatch.get(row.id), existing: summarize(row, row.followed) });
      }
    }
    return byBatch;
  }
  attachJob(actorId: string, libraryId: string, batchId: string, jobId: string, attemptId: string): void {
    const batch = this.batch(actorId,libraryId,batchId);
    if (!batch || batch.stoppedAt || this.database.prepare(`UPDATE derived_compute_jobs SET catalog_batch_sequence=?
      WHERE id=? AND active_attempt_id=? AND created_by_account_id=? AND scope_id=? AND state='queued' AND catalogue_stopped_at IS NULL AND catalog_batch_sequence IS NULL`)
      .run(batch.sequence,jobId,attemptId,actorId,libraryId).changes !== 1) throw new Error("catalogue_job_changed");
  }
  jobBatch(jobId: string, attemptId: string) {
    return this.database.prepare<[string,string],{batchId:string;stoppedAt:string|null}>(`SELECT b.batch_id AS batchId,b.stopped_at AS stoppedAt
      FROM derived_compute_jobs j JOIN catalog_history_batches b ON b.sequence=j.catalog_batch_sequence
      WHERE j.id=? AND j.active_attempt_id=?`).get(jobId,attemptId) ?? null;
  }
  stop(actorId: string, libraryId: string, batchId: string, at: string) {
    const batch = this.batch(actorId,libraryId,batchId);
    if (!batch || batch.stoppedAt !== null) return [];
    const jobs = this.database.prepare<[number],{jobId:string;attemptId:string;resourceId:string}>(`SELECT id AS jobId,
      active_attempt_id AS attemptId,resource_id AS resourceId FROM derived_compute_jobs
      WHERE catalog_batch_sequence=? AND state IN ('queued','running') ${this.hasJobStops() ? "AND catalogue_stopped_at IS NULL" : ""} ORDER BY resource_id`).all(batch.sequence);
    // A review plan has no queue request. Close it to further selections even if every restore conflicts.
    this.database.prepare(`UPDATE catalog_history_batches SET stopped_at=? WHERE sequence=? AND
      (? OR NOT EXISTS(SELECT 1 FROM library_cataloguing_requests WHERE id=? AND account_id=? AND library_id=? AND submitted=1))`)
      .run(at,batch.sequence,jobs.length,batchId,actorId,libraryId);
    return jobs;
  }
  record({ before, fields, ...change }: CatalogBatchChange): void {
    this.open(change.actorId,change.libraryId,change.batchId,change.appliedAt);
    this.database.prepare(`INSERT INTO catalog_batch_changes
      (actor_id, library_id, batch_id, resource_id, domain_id, record_id, before_json, before_version, after_version, after_name, fields_json, applied_at)
      VALUES (@actorId,@libraryId,@batchId,@resourceId,@domainId,@recordId,@beforeJson,@beforeVersion,@afterVersion,@afterName,@fieldsJson,@appliedAt)`)
      .run({ ...change, beforeJson: JSON.stringify(before), fieldsJson: JSON.stringify(fields) });
  }
  history(actorId: string, libraryId: string, cursor: number | null): CatalogBatchHistoryPage {
    const rows = this.database.prepare<[string, string, number], Pick<CatalogBatchHistoryItem,"batchId"|"appliedAt"|"count"|"undoneCount"> & {
      sequence: number; stopped_at:string|null; submitted:number|null; filter:"uncatalogued"|"incomplete"; scanned:number;
    }>(`
      WITH recent AS (SELECT * FROM catalog_history_batches WHERE actor_id=? AND library_id=? AND sequence<?
        ORDER BY sequence DESC LIMIT 21)
      SELECT b.sequence,b.batch_id AS batchId,b.created_at AS appliedAt,b.stopped_at,
        COUNT(c.change_id) AS count, COUNT(c.undone_at) AS undoneCount,r.submitted,r.filter,json_extract(r.counts_json,'$.scanned') AS scanned
        FROM recent b LEFT JOIN catalog_batch_changes c USING(actor_id,library_id,batch_id)
        LEFT JOIN library_cataloguing_requests r ON r.id=b.batch_id AND r.account_id=b.actor_id AND r.library_id=b.library_id
        GROUP BY b.sequence ORDER BY b.sequence DESC`)
      .all(actorId, libraryId, cursor ?? Number.MAX_SAFE_INTEGER);
    const visible = rows.slice(0,20);
    const statuses = this.progress(actorId, libraryId, visible.map(row => row.batchId));
    const items = visible.map(({sequence, stopped_at, submitted, filter, scanned, ...item}): CatalogBatchHistoryItem => {
      const status = statuses.get(item.batchId);
      const progress = status?.progress;
      const pendingCount = progress ? progress.queued + progress.running : 0;
      return {...item, pendingCount, ...status,
        ...(!stopped_at && submitted === 0 && {scan:{filter,scanned}}),
        state: stopped_at ? "stopped" : submitted === 0 || pendingCount > 0 ? "processing" : "completed"};
    });
    return { items, nextCursor: rows.length > 20 ? rows[19]!.sequence : null };
  }
  recordAcceptance(actorId:string,libraryId:string,batchId:string,resourceId:string,runId:string,previousStatus:"ready"|"ambiguous"):void {
    if (this.database.prepare(`UPDATE catalog_batch_changes SET accepted_run_id=?,accepted_from_status=? WHERE actor_id=? AND
      library_id=? AND batch_id=? AND resource_id=? AND undo_state='applied' AND accepted_run_id IS NULL`)
      .run(runId,previousStatus,actorId,libraryId,batchId,resourceId).changes!==1) throw new Error("catalogue_change_conflict");
  }
  resources(actorId: string, libraryId: string, batchId: string): string[] {
    return this.database.prepare<[string,string,string],{ id: string }>(`SELECT resource_id AS id FROM catalog_batch_changes
      WHERE actor_id = ? AND library_id = ? AND batch_id = ? ORDER BY change_id DESC`).all(actorId,libraryId,batchId).map(row => row.id);
  }
  get(actorId: string, libraryId: string, batchId: string, resourceId: string) {
    const row = this.database.prepare<[string,string,string,string], Omit<CatalogBatchChange,"before" | "fields"> & { beforeJson: string; fieldsJson: string; state: string }>(`
      SELECT actor_id AS actorId, library_id AS libraryId, batch_id AS batchId, resource_id AS resourceId, domain_id AS domainId,
        record_id AS recordId, before_json AS beforeJson, before_version AS beforeVersion, after_version AS afterVersion,
        after_name AS afterName, fields_json AS fieldsJson, applied_at AS appliedAt, undo_state AS state
      FROM catalog_batch_changes WHERE actor_id = ? AND library_id = ? AND batch_id = ? AND resource_id = ?`).get(actorId,libraryId,batchId,resourceId);
    if (!row) return null;
    const { beforeJson, fieldsJson, state, ...change } = row;
    return { ...change, before: JSON.parse(beforeJson) as CatalogBatchChange["before"], fields: JSON.parse(fieldsJson) as CatalogBatchChange["fields"], undone: state === "undone" };
  }
  startUndo(change: CatalogBatchChange): void {
    const result = this.database.prepare(`UPDATE catalog_batch_changes SET undo_state = 'restoring'
      WHERE actor_id = ? AND library_id = ? AND batch_id = ? AND resource_id = ? AND undo_state = 'applied'`)
      .run(change.actorId, change.libraryId, change.batchId, change.resourceId);
    if (result.changes !== 1) throw new Error("catalogue_change_conflict");
  }
  finishUndo(change: CatalogBatchChange, at: string): void {
    const accepted=this.database.prepare<[string,string,string,string],{runId:string;previousStatus:string}>(`SELECT
      accepted_run_id AS runId,accepted_from_status AS previousStatus FROM catalog_batch_changes WHERE actor_id=? AND library_id=?
      AND batch_id=? AND resource_id=? AND undo_state='restoring' AND accepted_run_id IS NOT NULL`)
      .get(change.actorId,change.libraryId,change.batchId,change.resourceId);
    if (accepted && this.database.prepare(`UPDATE scholarly_metadata_suggestion_runs SET status=? WHERE id=? AND owner_domain_id=?
      AND record_id=? AND status='accepted'`).run(accepted.previousStatus,accepted.runId,change.domainId,change.recordId).changes!==1) {
      throw new Error("catalogue_change_conflict");
    }
    const result = this.database.prepare(`UPDATE catalog_batch_changes SET undo_state = 'undone', undone_at = ?
      WHERE actor_id = ? AND library_id = ? AND batch_id = ? AND resource_id = ? AND undo_state = 'restoring'`)
      .run(at, change.actorId, change.libraryId, change.batchId, change.resourceId);
    if (result.changes !== 1) throw new Error("catalogue_change_conflict");
  }
}
