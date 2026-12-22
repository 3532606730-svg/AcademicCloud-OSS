/**
 * CONTRACT-CORE01: Shared API contract barrel across the 5 priority domains:
 *   1. Stable error envelopes & codes (./errors.ts)
 *   2. Upload & multipart transfer states (./transfer.ts)
 *   3. Library holdings, search & contributions
 *   4. Canonical metadata & suggestion contracts
 *   5. JOB-CORE01 durable job/activity contracts (provider-neutral boundary preserved)
 *
 * Type-only re-exports guarantee zero server-only runtime code enters the browser bundle.
 */
export {
  REQUEST_ID_HEADER,
  STABLE_ERROR_CODES,
  type ApiErrorEnvelope,
  type StableErrorCode,
} from "./errors.js";

export {
  FOLDER_STATES,
  MULTIPART_UPLOAD_STATES,
  PUBLIC_MULTIPART_UPLOAD_STATES,
  STORED_FILE_STATES,
  type FolderState,
  type MultipartUploadState,
  type PublicMultipartUploadState,
  type StoredFileState,
} from "./transfer.js";

export {
  DEPENDENCY_STATUS_LEVELS,
  SYSTEM_DEPENDENCY_IDS,
  type DependencyStatusLevel,
  type SystemDependencyCheck,
  type SystemDependencyId,
  type SystemDependencySummaryValue,
  type SystemStatusReport,
} from "./system-status.js";

export {
  QUOTA_STATUSES,
  type DomainStorageStats,
  type QuotaPolicyEvaluation,
  type QuotaStatus,
  type StorageStateBucket,
  type SystemStorageStats,
} from "./storage-stats.js";

export {
  INTEGRITY_CHECK_IDS,
  INTEGRITY_STATUS_LEVELS,
  type IntegrityCheckId,
  type IntegrityCheckResult,
  type IntegrityFinding,
  type IntegrityReport,
  type IntegrityStatusLevel,
} from "./integrity.js";

export type { LibraryHoldingSort, LibraryRole } from "../library/library.js";
export type { CatalogueSort } from "../library/catalogue-sort.js";
export type { ContributionState } from "../library/contribution.js";

export type {
  AuthorityRole,
  AuthorityType,
  MaterialType,
  TypeFieldName,
} from "../metadata/metadata.js";

export type {
  ContributorRole,
  EditionType,
  MaterialClass,
} from "../bibliography/bibliography.js";

export type {
  EvidenceOrigin,
  PageClass,
  SuggestionConfidence,
  SuggestionFieldPath,
  SuggestionSourceType,
  SuggestionStatus,
  SuggestionWindow,
} from "../suggestions/suggestion.js";

export type {
  DerivedComputeErrorCode,
  DerivedComputeJobKind,
  DerivedComputeJobState,
  DerivedJobOrigin,
  DerivedJobPriority,
  DerivedJobSummary,
} from "../jobs/job.js";
