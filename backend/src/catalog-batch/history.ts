import type { BibliographicFieldAuthority, BibliographicProfileInput } from "../bibliography/bibliography.js";
import type { CanonicalMetadataInput } from "../metadata/metadata.js";

export interface CatalogBeforeImage {
  filename: string;
  metadata: CanonicalMetadataInput | null;
  bibliography: BibliographicProfileInput | null;
  authorities: Array<Omit<BibliographicFieldAuthority, "recordId" | "ownerDomainId" | "establishedAt"> & { establishedAt: string }>;
}
export interface CatalogBatchChange {
  batchId: string; actorId: string; libraryId: string; domainId: string; resourceId: string; recordId: string;
  before: CatalogBeforeImage; beforeVersion: string; afterVersion: string; afterName: string; appliedAt: string;
  fields: CatalogFieldChange[];
}
export interface CatalogFieldChange { field: string; before: unknown; after: unknown }
export interface CatalogBatchHistoryRow {
  resourceId: string; beforeName: string; afterName: string; fields: CatalogFieldChange[]; undone: boolean;
}
/** Immutable output at processing time. Acceptance and undo are separate history events. */
export type CataloguingOutcomes = { suggestions: number; autoApplied: number; noBibliography: number; unverified: number };
export type CataloguingProgress = {
  /** Successful attempts only. Throughput spans the first measured start to the last completion. */
  timing?: { perMinute?: number; averageMs?: number; remainingMs?: number; stagesMs?: Record<string, number> };
  outcomes?: CataloguingOutcomes;
  queued: number; running: number; succeeded: number; failed: number; stopped: number; detached: number;
};
export interface CataloguingStatus {
  previousOutcomes?: CataloguingOutcomes;
  progress?: CataloguingProgress;
  existing?: CataloguingProgress;
}
export interface CatalogBatchHistoryItem extends CataloguingStatus {
  batchId: string; appliedAt: string; count: number; undoneCount: number;
  state: "processing" | "stopped" | "completed"; pendingCount: number;
  scan?: {filter:"uncatalogued"|"incomplete";scanned:number};
}
export interface CatalogBatchHistoryPage { items: CatalogBatchHistoryItem[]; nextCursor: number | null }
export interface CatalogUndoResult {
  resourceId: string; displayName: string | null; status: "undone" | "already_undone" | "stopped" | "changed" | "collision" | "unavailable" | "conflict";
}
export interface CatalogBatchHistoryRepository {
  open(actorId: string, libraryId: string, batchId: string, at: string): void;
  batch(actorId: string, libraryId: string, batchId: string): { sequence: number; stoppedAt: string | null } | null;
  progress(actorId: string, libraryId: string, batchIds: string[]): Map<string, CataloguingStatus>;
  completedOutcomes(libraryId: string, jobIds: string[]): CataloguingOutcomes;
  followJobs(actorId: string, libraryId: string, batchId: string, jobIds: string[]): void;
  attachJob(actorId: string, libraryId: string, batchId: string, jobId: string, attemptId: string): void;
  jobBatch(jobId: string, attemptId: string): { batchId: string; stoppedAt: string | null } | null;
  stop(actorId: string, libraryId: string, batchId: string, at: string): { jobId: string; attemptId: string; resourceId: string }[];
  record(change: CatalogBatchChange): void;
  recordAcceptance(actorId:string,libraryId:string,batchId:string,resourceId:string,runId:string,previousStatus:"ready"|"ambiguous"):void;
  history(actorId: string, libraryId: string, cursor: number | null): CatalogBatchHistoryPage;
  resources(actorId: string, libraryId: string, batchId: string): string[];
  get(actorId: string, libraryId: string, batchId: string, resourceId: string): (CatalogBatchChange & { undone: boolean }) | null;
  startUndo(change: CatalogBatchChange): void;
  finishUndo(change: CatalogBatchChange, at: string): void;
}
