/**
 * RF-INTEGRITY01: Shared browser-safe read-only storage/metadata integrity
 * report contract. Reports only safe opaque IDs, counts, and statuses —
 * never object keys, filenames, signed URLs, credentials, or private content.
 */
export const INTEGRITY_STATUS_LEVELS = [
  "healthy",
  "warning",
  "critical",
  "unknown",
] as const;
export type IntegrityStatusLevel = (typeof INTEGRITY_STATUS_LEVELS)[number];

export const INTEGRITY_CHECK_IDS = [
  "identity_chain",
  "ownership_lifecycle",
  "storage_objects",
  "stale_multipart",
  "incomplete_purges",
  "relations_provenance",
] as const;
export type IntegrityCheckId = (typeof INTEGRITY_CHECK_IDS)[number];

export interface IntegrityFinding {
  readonly code: string;
  readonly severity: IntegrityStatusLevel;
  readonly count: number;
  /** Opaque internal IDs (e.g. file/version/relation IDs) capped to a small sample; never object keys or filenames. */
  readonly sampleIds: readonly string[];
}

export interface IntegrityCheckResult {
  readonly id: IntegrityCheckId;
  readonly status: IntegrityStatusLevel;
  readonly checkedAt: string;
  readonly summary: Readonly<Record<string, string | number | boolean | null>>;
  readonly findings: readonly IntegrityFinding[];
}

export interface IntegrityReport {
  readonly mode: "read_only";
  readonly overallStatus: IntegrityStatusLevel;
  readonly checkedAt: string;
  readonly providerProbeAuthorized: boolean;
  readonly checks: readonly IntegrityCheckResult[];
}
