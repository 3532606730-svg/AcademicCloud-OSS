/**
 * OPS-DEPENDENCY01: Shared browser-safe Owner System Status & dependency
 * readiness contract. Never carries secrets, credentials, signed URLs,
 * object keys, filesystem paths, provider payloads, or private document data.
 */
export const DEPENDENCY_STATUS_LEVELS = [
  "healthy",
  "warning",
  "unavailable",
  "unverified",
] as const;
export type DependencyStatusLevel = (typeof DEPENDENCY_STATUS_LEVELS)[number];

export const SYSTEM_DEPENDENCY_IDS = [
  "api_process",
  "database",
  "storage",
  "multipart_control_plane",
  "backup_freshness",
  "host_resources",
  "tls_certificate",
] as const;
export type SystemDependencyId = (typeof SYSTEM_DEPENDENCY_IDS)[number];

export type SystemDependencySummaryValue = string | number | boolean | null;

export interface SystemDependencyCheck {
  readonly id: SystemDependencyId;
  readonly status: DependencyStatusLevel;
  readonly code: string;
  readonly checkedAt: string;
  readonly lastHealthyAt: string | null;
  readonly summary: Readonly<Record<string, SystemDependencySummaryValue>>;
}

export interface SystemStatusReport {
  readonly overallStatus: DependencyStatusLevel;
  readonly checkedAt: string;
  readonly lastAllHealthyAt: string | null;
  readonly checks: readonly SystemDependencyCheck[];
}
