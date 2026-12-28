import { libraryAccess } from "../library/access.js";
import type { AuthenticatedAccount } from "../auth/auth-service.js";
import type { Persistence } from "../persistence/contracts.js";
import { publicDerivedJob, type DerivedJobSummary, type DerivedJobRecord } from "../jobs/job.js";
import type { SuggestionRunStateEvidence } from "./repositories.js";

export type SuggestionErrorCode =
  | "not_found"
  | "authorization_denied"
  | "invalid_input"
  | "conflict"
  | "concurrent_change"
  | "stale"
  | "unsupported";

export class SuggestionError extends Error {
  constructor(readonly code: SuggestionErrorCode, options?: ErrorOptions) {
    super(code, options);
    this.name = "SuggestionError";
  }
}

export const METADATA_CATALOGUING_BATCH_MAX_ITEMS = 100;

export type MetadataCataloguingState =
  | "stopped"
  | "not_run"
  | "queued"
  | "running"
  | "failed"
  | "filename_inference_only"
  | "extraction_only"
  | "ai_succeeded_reviewable"
  | "applied";

export interface MetadataCataloguingSummary {
  fileId: string;
  state: MetadataCataloguingState;
  job: DerivedJobSummary | null;
}

export function deriveMetadataCataloguingState(
  job: Pick<DerivedJobRecord, "state" | "resultRef"> | null,
  run: Pick<SuggestionRunStateEvidence,
    "id" | "status" | "pageCount" | "pageIndices" | "windowComplete" | "candidateCount" | "nonFilenameCandidateCount" | "aiReviewable" | "applied"
  > | null,
): MetadataCataloguingState {
  if (job?.state === "stopped") return "stopped";
  if (job?.state === "queued") return "queued";
  if (job?.state === "running") return "running";
  // The newest generation is authoritative. A stale lightweight or accepted
  // run may remain useful history, but it must never hide a current failure.
  if (job?.state === "failed") return "failed";

  const currentResult = run !== null && (job === null || job.resultRef === run.id);
  if (currentResult && (run.status === "accepted" || run.applied)) return "applied";
  if (currentResult && run.aiReviewable) return "ai_succeeded_reviewable";

  if (job?.state === "succeeded") {
    // A terminal job without its exact result run is not a proven reviewable
    // AI result. Treat it as an incomplete extraction/result projection.
    if (!run || !currentResult) return "extraction_only";
    const extractionObserved = run.nonFilenameCandidateCount > 0
      || run.pageCount !== null || run.pageIndices.length > 0 || run.windowComplete;
    return extractionObserved ? "extraction_only" : "filename_inference_only";
  }

  if (!run) return "not_run";
  if (run.status === "accepted" || run.applied) return "applied";
  if (run.nonFilenameCandidateCount > 0
    || run.pageCount !== null || run.pageIndices.length > 0 || run.windowComplete) return "extraction_only";
  return "filename_inference_only";
}

/** Drive reads committed state. The combined Core also maintains job deadlines. */
export function readCataloguingStates(persistence: Persistence, actor: AuthenticatedAccount, libraryId: string,
  fileIds: string[], expireAt?: () => Date, view?: "activity"): MetadataCataloguingSummary[] {
  if (fileIds.length < 1 || fileIds.length > METADATA_CATALOGUING_BATCH_MAX_ITEMS
    || fileIds.some((fileId) => !/^[A-Za-z0-9_-]{1,128}$/u.test(fileId))
    || new Set(fileIds).size !== fileIds.length) throw new SuggestionError("invalid_input");
  return persistence.runInTransaction((repositories) => {
    const access = libraryAccess(repositories, libraryId, actor);
    if (!access) throw new SuggestionError("not_found");
    const active = new Set(repositories.libraries.activeHoldingFileIds(libraryId, fileIds));
    if (view !== "activity" && active.size !== fileIds.length) throw new SuggestionError("not_found");
    const visible = fileIds.filter(id => active.has(id));
    if (!visible.length) return [];
    if (expireAt) repositories.derivedJobs.expireDue(expireAt());
    const jobs = new Map(repositories.derivedJobs
      .findLatestMany("metadata_suggestion", libraryId, visible)
      .map((job) => [job.resourceId, job]));
    const runs = new Map(repositories.suggestions
      .findLatestStateEvidenceMany(access.library.ownerDomainId, libraryId, visible)
      .map((run) => [run.fileId, run]));
    return visible.map((fileId) => {
      const job = jobs.get(fileId) ?? null;
      const run = runs.get(fileId) ?? null;
      return {
        fileId,
        state: deriveMetadataCataloguingState(job, run),
        job: job ? publicDerivedJob(job) : null,
      };
    });
  });
}
