/**
 * RF-STATS01: Shared browser-safe logical storage statistics & quota-policy
 * foundation contract. Always derived from authoritative database metadata
 * (never provider billing or physical disk). Quota enforcement is out of scope.
 */
export const QUOTA_STATUSES = ["configured", "unconfigured", "unknown"] as const;
export type QuotaStatus = (typeof QUOTA_STATUSES)[number];

export interface StorageStateBucket {
  readonly fileCount: number;
  readonly knownBytes: number;
  readonly unknownSizeCount: number;
  readonly bytesOverflow: boolean;
}

export interface QuotaPolicyEvaluation {
  readonly domainKind: "account" | "library" | "system";
  readonly status: QuotaStatus;
  readonly enforced: false;
  readonly limitBytes: number | null;
  readonly usedKnownBytes: number;
  readonly unknownSizeCount: number;
  readonly remainingBytes: number | null;
}

export interface DomainStorageStats {
  readonly basis: "database_metadata_only";
  readonly snapshotAt: string;
  readonly states: {
    readonly active: StorageStateBucket;
    readonly pendingUpload: StorageStateBucket;
    readonly deleted: StorageStateBucket;
    readonly purging: StorageStateBucket;
    readonly purged: StorageStateBucket;
  };
  readonly totals: {
    /** Active + pending_upload + deleted + purging (excludes purged). */
    readonly logicalFileCount: number;
    readonly activeKnownBytes: number;
    readonly unknownSizeCount: number;
    readonly bytesOverflow: boolean;
  };
  readonly quota: QuotaPolicyEvaluation;
}

export interface SystemStorageStats {
  readonly basis: "database_metadata_only";
  readonly snapshotAt: string;
  readonly libraryDomains: DomainStorageStats;
  readonly accountDomains: DomainStorageStats;
  readonly combined: DomainStorageStats;
}
