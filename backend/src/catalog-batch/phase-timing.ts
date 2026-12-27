import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { parseCatalogueEngineReport, type CatalogueEngineReport } from "@academiccloud/compute-contracts";

// Volatile telemetry only. The durable completion and its billing/approval identity never depend on these samples.
type Sample = { download:number; parse:number; inference:number; submit:number };
type Reading = Sample & { engine: CatalogueEngineReport | undefined };
const batches = new WeakMap<SqliteDatabase, Map<number,Map<string,Reading>>>();
export function recordPhaseTiming(database:SqliteDatabase, job:string, attempt:string, raw:unknown, submit:number, engine?:unknown) {
  if (!Number.isFinite(submit) || submit < 0 || submit > 99_999_999) return;
  if (typeof raw !== "string" || !/^\d{1,8},\d{1,8},\d{1,8}$/u.test(raw)) return;
  const [download,parse,inference] = raw.split(",").map(Number) as [number,number,number];
  const row=database.prepare<[string,string],{seq:number}>(`SELECT catalog_batch_sequence AS seq FROM derived_compute_jobs
    WHERE id=? AND active_attempt_id=? AND provider='local_pull' AND kind='metadata_suggestion'
      AND state='succeeded' AND catalog_batch_sequence IS NOT NULL`).get(job,attempt);
  if (!row) return;
  const db=batches.get(database) ?? new Map<number,Map<string,Reading>>();
  batches.set(database,db);
  const series=db.get(row.seq) ?? new Map<string,Reading>();
  if (series.has(attempt)) return;
  series.set(attempt,{download,parse,inference,submit:Math.round(submit),engine:parseCatalogueEngineReport(engine)});
  if (series.size>100) series.delete(series.keys().next().value!);
  db.set(row.seq,series);
  if (db.size>128) db.delete(db.keys().next().value!);
}
export function readPhaseTiming(database:SqliteDatabase, batchSequence:number):Record<string,number>|undefined {
  const series=batches.get(database)?.get(batchSequence);
  if (!series?.size) return;
  const totals:Sample={download:0,parse:0,inference:0,submit:0};
  for (const sample of series.values()) for (const key of Object.keys(totals) as (keyof Sample)[]) totals[key]+=sample[key];
  for (const key of Object.keys(totals) as (keyof Sample)[]) totals[key]=Math.round(totals[key]/series.size);
  return totals;
}
export function workerObservation(database:SqliteDatabase, sequence:number) {
  const series = batches.get(database)?.get(sequence);
  let nuExtract3 = 0, paddleConfigured = 0, paddleInvoked = 0;
  for (const {engine} of series?.values() ?? []) {
    if (!engine) continue;
    nuExtract3++;
    if (engine !== "nuextract3+other") paddleConfigured++;
    if (engine === "nuextract3+paddleocr") paddleInvoked++;
  }
  return { samples: series?.size ?? 0, nuExtract3, paddleConfigured, paddleInvoked };
}
export type RecordCatalogueTiming = (job:string,attempt:string,raw:unknown,submit:number,engine?:unknown)=>void;
