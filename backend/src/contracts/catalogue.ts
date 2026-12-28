import type { MaterialClass } from "../bibliography/bibliography.js";
import type { MaterialType } from "../metadata/metadata.js";
import type { CatalogEvidenceSummary, ImportedCatalogResult } from "../catalog-batch/contracts.js";

export interface CatalogTableRow {
  resourceId: string;
  filename: string;
  title: string;
  author?: string;
  year?: string;
  publisher?: string;
  kind?: string;
  translator?: string;
  collator?: string;
  journal?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  originalIssue?: string;
  doi?: string;
  reviewNote?: string;
  expectedBytes?: number;
  sha256?: string;
  row: number;
  sourceId: string | null;
  materialType: MaterialType;
}

export interface CatalogTablePreview {
  preview: CatalogPreview | null;
  skipped: Array<{ row: number; reason: "stale" | "recorded" | "invalid" }>;
}

/** Only the facts needed to authorize an unchanged table proposal on the client. */
export interface CatalogTableCheck {
  preview: { planId: string; items: Pick<CatalogPreviewItem, "resourceId" | "currentFilename" |
    "proposedFilename" | "category" | "identityMatch" | "canonicalTitle" | "requiresAcknowledgement" | "previewVersion">[] } | null;
  skipped: CatalogTablePreview["skipped"];
}

export interface CatalogFieldDiff {
  field: string;
  currentValue: unknown;
  proposedValue: unknown;
  operation: "unchanged" | "set" | "clear" | "preserve" | "conflict" | "unsupported";
  currentAuthority: "human" | "ai" | "unattributed" | "none";
  proposedAuthority: "human" | "unchanged";
  evidenceState: CatalogEvidenceSummary["state"];
  /** Physical PDF pages, 1-based, from the stored field citations. */
  sourcePages?: number[];
  notes: string | null;
}

export type CatalogPreviewCategory = "auto" | "review" | "unknown" | "excluded" | "stale" | "collision" | "unchanged";
export type CatalogCollisionStatus = "none" | "exact_duplicate" | "name_collision";
export type CatalogRenameStatus = "proposed" | "no_rename" | "unchanged" | "exact_duplicate" | "name_collision";
export type CatalogPreviewWarning = "internal_test_resource_excluded" | "invalid_isbn_removed" | "legacy_preserve_semantics" | "unverified_evidence" | "missing_required_title" | "missing_required_material_type";

export interface CatalogPreviewItem {
  resourceId: string;
  currentFilename: string;
  proposedFilename: string | null;
  canonicalTitle: string | null;
  responsibility: string | null;
  year: string | null;
  materialClass: MaterialClass | null;
  disposition: ImportedCatalogResult["disposition"];
  confidence: number;
  notes: string | null;
  identityMatch: boolean;
  collisionStatus: CatalogCollisionStatus;
  renameStatus: CatalogRenameStatus;
  metadataChanges: string[];
  warnings: CatalogPreviewWarning[];
  category: CatalogPreviewCategory;
  previewVersion: string;
  fields: CatalogFieldDiff[];
  evidence: CatalogEvidenceSummary;
  requiresAcknowledgement: { humanConflict: boolean; clear: boolean; evidence: boolean };
}

export interface CatalogPreview {
  batchId: string;
  documentDigest: string;
  planId: string;
  expiresAt: string;
  counts: Record<"AUTO" | "REVIEW" | "UNKNOWN" | "EXCLUDED" | "STALE" | "COLLISION" | "UNCHANGED", number>;
  items: CatalogPreviewItem[];
}

export interface CatalogApplySelection {
  materialType?: MaterialType;
  resourceId: string;
  previewVersion: string;
  acknowledgeHumanConflict?: true;
  acknowledgeClear?: true;
  acknowledgeEvidence?: true;
}

export interface CatalogApplyResult {
  resourceId: string;
  status: "applied" | "unchanged" | "stale" | "collision" | "not_found" | "invalid_input" | "conflict" | "acknowledgement_required";
  displayName: string | null;
  replayed?: true;
}
