import type { CatalogTableRow, CatalogTableCheck } from "../../backend/src/contracts/catalogue.ts";
import { WORKSTATION_PROTOCOL_HEADER, type RecycledAttachment } from "../../backend/src/contracts/errors.ts";
import type { SelectedHolding } from "../../backend/src/drive/document-source.ts";
import { createJsonWriter, jsonRequest } from "./api-request.ts";
import type { CatalogBatchHistoryPage, CatalogBatchHistoryRow, CatalogUndoResult } from "../../backend/src/catalog-batch/history.ts";
import {
  REQUEST_ID_HEADER,
  type ApiErrorEnvelope,
  type AuthorityRole,
  type AuthorityType,
  type ContributionState,
  type ContributorRole,
  type DependencyStatusLevel,
  type DomainStorageStats,
  type DerivedComputeErrorCode,
  type DerivedComputeJobState,
  type DerivedJobOrigin,
  type DerivedJobPriority,
  type DerivedJobSummary,
  type EditionType,
  type EvidenceOrigin,
  type FolderState,
  type LibraryHoldingSort,
  type LibraryRole,
  type MaterialClass,
  type MaterialType,
  type PageClass,
  type PublicMultipartUploadState,
  type QuotaPolicyEvaluation,
  type QuotaStatus,
  type StorageStateBucket,
  type StoredFileState,
  type SuggestionConfidence,
  type SuggestionFieldPath,
  type SuggestionSourceType,
  type SuggestionStatus,
  type SuggestionWindow,
  type SystemDependencyCheck,
  type SystemDependencyId,
  type SystemStatusReport,
  type SystemStorageStats,
  type TypeFieldName,
} from "../../backend/src/contracts/api.ts";

export type {
  DependencyStatusLevel,
  DomainStorageStats,
  QuotaPolicyEvaluation,
  QuotaStatus,
  StorageStateBucket,
  SystemDependencyCheck,
  SystemDependencyId,
  SystemStatusReport,
  SystemStorageStats,
};
import { ERROR_MESSAGES, safeRequestId } from "./i18n.ts";
import type { ReaderProgress, WorkspaceApi, WorkspacePage, WorkspaceResource } from "./workspace-api.ts";
import type { SavedLibraryViewsApi } from "./saved-library-views-api.ts";
import type { ResearchInboxApi } from "./research-inbox-api.ts";
import type { LibraryResourceRelationsApi } from "./library-resource-relations-api.ts";
import type { LocalOcrApi } from "./local-ocr-api.ts";
import type { AgentOperationsApi } from "./agent-operations-api.ts";
import type { AgentContextApi } from "./agent-context-api.ts";
import type { AgentSessionApi } from "./agent-session.ts";
import type { AiGatewayApi } from "./ai-gateway-api.ts";
import type { ResearchSourcesApi } from "./research-sources-api.ts";
import type { V1WorkstationApi } from "./v1-workstation-api.ts";
import type { ScholarlyV2Api } from "./scholarly-v2-api.ts";
import type { DocumentTextApi } from "./document-text-api.ts";
import type { DatabaseDirectoryApi } from "./database-directory-api.ts";
import type { ManuscriptsApi } from "./manuscript-api.ts";

export interface Account {
  id: string;
  loginName: string;
  role: "owner" | "member";
}

export interface DriveSearchResponse {
  folders: Array<FolderEntry & { ancestors: FolderEntry[] }>;
  files: FileEntry[];
  nextCursor: string | null;
}

export interface ManagedAccount extends Account {
  state: "active" | "disabled" | "archived";
  createdAt: string;
}

export interface Invitation {
  id: string;
  createdByAccountId: string;
  createdAt: string;
  expiresAt: string;
  consumedAt: string | null;
  consumedByAccountId: string | null;
  revokedAt: string | null;
  status: "available" | "expired" | "consumed" | "revoked";
}

export interface CredentialResetIssue {
  reset: {
    id: string;
    accountId: string;
    createdAt: string;
    expiresAt: string;
  };
  rawToken: string;
}

export interface Announcement {
  id: string;
  title: string;
  body: string;
  severity: "info" | "warning" | "critical";
  linkUrl: string | null;
  isActive: boolean;
  publishedAt: string | null;
  expiresAt: string | null;
  createdByAccountId: string;
  createdAt: string;
  updatedAt: string;
}

export interface AnnouncementInput {
  title: string;
  body: string;
  severity: Announcement["severity"];
  linkUrl: string | null;
  expiresAt: string | null;
}

export type AuditEventKind =
  | "auth.login" | "auth.logout" | "auth.password_change" | "auth.credential_reset"
  | "accounts.owner_bootstrap" | "accounts.register" | "accounts.invitation_create"
  | "accounts.invitation_revoke" | "accounts.member_state_change" | "accounts.credential_reset_issue"
  | "announcements.create" | "announcements.edit" | "announcements.publish" | "announcements.unpublish" | "announcements.delete"
  | "libraries.create" | "libraries.membership_add" | "libraries.membership_change" | "libraries.membership_remove"
  | "libraries.contribution_submit" | "libraries.contribution_approve" | "libraries.contribution_reject" | "libraries.contribution_withdraw"
  | "libraries.resource_admit" | "libraries.corpus_transition" | "libraries.metadata_update"
  | "libraries.authority_create" | "libraries.authority_update"
  | "drive.upload_activate" | "drive.folder_recycle" | "drive.folder_restore"
  | "drive.file_recycle" | "drive.file_restore" | "drive.file_purge_request" | "drive.file_purge_complete";
export type AuditOutcome = "succeeded" | "denied" | "failed" | "busy";
export type AuditActorKind = "account" | "system" | "anonymous";
export type AuditTargetType = "account" | "invitation" | "announcement" | "library" | "contribution" | "credential_reset" | "file" | "folder" | "scholarly_record" | "authority";
export type AuditReasonCode =
  | "invalid_credentials" | "invalid_current_password" | "password_change_conflict" | "password_unchanged"
  | "invalid_invitation" | "login_unavailable" | "authorization_denied" | "not_found" | "invalid_target"
  | "invalid_state" | "invalid_input" | "rate_limit_exceeded" | "kdf_overloaded" | "storage_unavailable"
  | "upload_incomplete" | "upload_metadata_mismatch" | "name_conflict" | "concurrent_change" | "invalid_credential_reset";
export interface AuditEvent {
  id: number;
  occurredAt: string;
  action: AuditEventKind;
  outcome: AuditOutcome;
  actorKind: AuditActorKind;
  actorAccountId: string | null;
  targetKind: AuditTargetType | null;
  targetId: string | null;
  reason: AuditReasonCode | null;
}
export interface AuditPage {
  events: AuditEvent[];
  nextBeforeId: number | null;
  retentionPolicy: "latest_20000_events";
}

export type { FolderState };
export type FileState = StoredFileState;

export interface FolderEntry {
  id: string;
  parentId: string | null;
  name: string;
  state: FolderState;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  version: string;
}

export interface FileEntry {
  id: string;
  folderId: string | null;
  displayName: string;
  mediaType: string;
  sizeBytes: number;
  checksumAlgorithm: "md5";
  checksum: string;
  state: FileState;
  createdAt: string;
  updatedAt: string;
  activatedAt: string | null;
  deletedAt: string | null;
  purgedAt: string | null;
  version: string;
  uploadKind?: "multipart" | "legacy";
  uploadVersion?: string;
}

export type BulkAction = "move" | "recycle" | "restore" | "favorite_add" | "favorite_remove";
export type BulkResourceKind = "folder" | "file";

export interface BulkItem {
  kind: BulkResourceKind;
  id: string;
  version: string;
}

export interface BulkOperationInput {
  action: BulkAction;
  items: BulkItem[];
  destinationFolderId?: string | null;
}

export interface BulkOperationResult {
  action: BulkAction;
  atomic: true;
  items: Array<BulkItem & { outcome: "succeeded" }>;
}

export type ScholarlyAttachmentState = "attached" | "detached";
export type ScholarlyAvailability = "available" | "unavailable" | "tombstoned";

export interface ScholarlyRecordSummary {
  id: string;
  label: string;
  createdAt: string;
  updatedAt: string;
  artifactCount: number;
}

export interface ScholarlyRecord extends ScholarlyRecordSummary {
  artifacts: ScholarlyArtifact[];
  nextBeforeArtifactId: string | null;
}

export interface ScholarlyRecordPage {
  records: ScholarlyRecordSummary[];
  nextBeforeId: string | null;
}

export interface ScholarlyArtifact {
  id: string;
  recordId: string;
  attachmentState: ScholarlyAttachmentState;
  createdAt: string;
  updatedAt: string;
  version: {
    id: string;
    createdAt: string;
    updatedAt: string;
    file: {
      id: string;
      displayName: string;
      state: FileState;
      availability: ScholarlyAvailability;
    } | null;
  } | null;
}

export type { LibraryRole };

export interface LibrarySummary {
  id: string;
  name: string;
  role: LibraryRole;
  isDefault: boolean;
  createdAt: string;
}

export interface LibraryMember {
  accountId: string;
  loginName: string | null;
  role: LibraryRole;
  state: "active" | "disabled" | "archived" | "missing";
  createdAt: string;
  updatedAt: string;
}

export interface LibraryHolding {
  sourceId?: string | null;
  recordId: string;
  recordLabel: string;
  canonicalTitle: string | null;
  authorLabels: string[];
  materialClass?: MaterialClass | null;
  materialType?: MaterialType | null;
  contributorLabels?: string[];
  secondaryContributorLabels?: string[];
  publisher?: string | null;
  date?: string | null;
  editionStatement?: string | null;
  catalogueDisplayTitle?: string;
  artifactId: string;
  versionId: string;
  version: string;
  file: {
    id: string;
    displayName: string;
    mediaType: string | null;
    sizeBytes: number;
    updatedAt: string;
  };
}

export interface LibrarySearchResult {
  /** Present on current servers; older open clients ignore this additive DTO. */
  holding?: LibraryHolding;
  mediaType?: string | null;
  sizeBytes?: number;
  fileId: string;
  canonicalTitle: string | null;
  authorLabels: string[];
  contributorLabels: string[];
  date: string | null;
  publisher: string | null;
  materialClass: MaterialClass | null;
  materialType: MaterialType | null;
  language: string | null;
  editionStatement: string | null;
  catalogueDisplayTitle: string;
  displayName: string;
}

export interface LibrarySearchPage {
  results: LibrarySearchResult[];
  nextCursor: string | null;
}

export type { MaterialType, MaterialClass, ContributorRole, EditionType };
export interface LibrarySearchFilters {
  materialClass?: MaterialClass;
  contributor?: string;
  language?: string;
  publisher?: string;
  year?: string;
  editionType?: EditionType;
  dynasty?: string;
  reignTitle?: string;
  editorialRole?: ContributorRole;
  series?: string;
  volume?: string;
  favoriteOnly?: boolean;
  personalTagId?: string;
  readingStatus?: "queued" | "reading" | "finished";
}
export type LibrarySearchSort = "relevance" | LibraryHoldingSort;
export type { AuthorityType, AuthorityRole };
export type MetadataTypeFields = Partial<Record<TypeFieldName, string>>;
export interface MetadataIdentifier { scheme: string; value: string; }
export interface LibraryAuthority {
  id: string;
  type: AuthorityType;
  canonicalLabel: string;
  aliases: string[];
  version: string;
}
export interface LibraryMetadataAuthorityLink extends LibraryAuthority { role: AuthorityRole; }
export interface LibraryMetadata {
  contractVersion: 1;
  materialType: MaterialType;
  canonicalTitle: string;
  subtitle: string | null;
  alternativeTitles: string[];
  dateStatement: string | null;
  identifiers: MetadataIdentifier[];
  typeFields: MetadataTypeFields;
  authorityLinks: LibraryMetadataAuthorityLink[];
}
export interface BibliographicContributor {
  id: string;
  label: string;
  role: ContributorRole;
  roleLabel?: string;
  authorityId?: string;
}
export interface BibliographicPublication {
  publisher?: string;
  place?: string;
  publicationDate?: string;
  editionNumber?: string;
  printing?: string;
}
export interface BibliographicCarrierEdition {
  editionType?: EditionType;
  editionStatement?: string;
  facsimileStatement?: string;
}
export interface BibliographicSourceEdition {
  dynasty?: string;
  reignTitle?: string;
  reignYear?: string;
  absoluteYear?: number;
  printer?: string;
  imprint?: string;
  bookshop?: string;
  institution?: string;
  printingPlace?: string;
  editionType?: EditionType;
  editionStatement?: string;
  holdingInformation?: string;
}
export interface LibraryBibliographicProfile {
  contractVersion: 1;
  materialClass: MaterialClass;
  contributors: BibliographicContributor[];
  publication: BibliographicPublication;
  series?: string;
  volume?: string;
  language?: string;
  carrierEdition: BibliographicCarrierEdition;
  sourceEdition: BibliographicSourceEdition;
}
export type BibliographicFieldName = import("../../backend/src/bibliography/bibliography.ts").BibliographicFieldName;
export interface BibliographicFieldAuthority {
  fieldName: BibliographicFieldName;
  scopeKey: string;
  source: "human" | "ai";
  sourceRunId?: string;
  establishedAt: string;
}
export interface LibraryHoldingDetails {
  holding?: LibraryHolding;
  displayTitle: string;
  originalFilename: string;
  metadataVersion: string;
  metadata: LibraryMetadata | null;
  bibliographyVersion: string;
  bibliography: LibraryBibliographicProfile | null;
  fieldAuthorities: BibliographicFieldAuthority[];
  canEditMetadata: boolean;
  file: Pick<LibraryHolding["file"], "id" | "mediaType" | "sizeBytes" | "updatedAt">;
}
export interface LibraryMetadataInput {
  metadataVersion: string;
  materialType: MaterialType;
  canonicalTitle: string;
  subtitle: string | null;
  alternativeTitles: string[];
  dateStatement: string | null;
  identifiers: MetadataIdentifier[];
  typeFields: MetadataTypeFields;
  authorityLinks: Array<{ authorityId: string; role: AuthorityRole }>;
}
export type LibraryBibliographyInput = Omit<LibraryBibliographicProfile, "contractVersion" | "contributors"> & {
  bibliographyVersion: string;
  contributors: Array<Omit<BibliographicContributor, "id"> & { id?: string }>;
};

export type CitationStyleId = "chicago-notes-bibliography" | "lishi-yanjiu" | "wenshizhe" | "gb-t-7714-2025";
export type CitationLocatorType =
  | "page" | "page_range" | "volume" | "fascicle" | "chapter" | "juan"
  | "folio" | "line" | "item" | "document_number" | "archive_call_number" | "custom";
export interface CitationLocator {
  type: CitationLocatorType;
  value: string;
  side?: "recto" | "verso";
  label?: string;
}
export interface CitationResult {
  offlineSavedAt?: number;
  style: {
    id: CitationStyleId;
    label: string;
    processor: "citeproc-js";
    processorVersion: string;
    revision: string;
    source: string;
    sourceRevision: string;
    sha256: string;
    verifiedAt: string;
    compliance: "official" | "production_subset";
    supportsShortNote: boolean;
  };
  completeness: "structured" | "partial";
  materialClass: MaterialClass | null;
  locators: CitationLocator[];
  cslItem: Record<string, unknown> & { id: string; type: string; title: string; "title-short": string };
  outputs: {
    citation: string;
    fullNote: string | null;
    shortNote: string | null;
    bibliography: string;
  };
}

export type { LibraryHoldingSort };

export interface LibraryHoldingsPage {
  holdings: LibraryHolding[];
  nextCursor: string | null;
}
export type { CataloguingQueueResult } from "../../backend/src/suggestions/suggestion-service.ts";
import type { CataloguingQueueResult } from "../../backend/src/suggestions/suggestion-service.ts";
import type { LibraryTextBatch } from "../../backend/src/retrieval/library-text-processing.ts";
export type CatalogueMatchHolding = Pick<LibraryHolding, "artifactId" | "versionId" | "sourceId"> & {
  file: Pick<LibraryHolding["file"], "id" | "displayName" | "mediaType" | "sizeBytes">;
};
export interface CatalogueMatchPage {
  entries: Array<{ holding: CatalogueMatchHolding; sourceId: string | null }>;
  nextCursor: string | null;
}
export interface CatalogueDiscoveryPage {
  canQueue?: boolean;
  entries: Array<{ holding: LibraryHolding; sourceId: string | null;
    catalogue: "uncatalogued" | "incomplete" | "recorded";
    retainedOcr: "shared" | "personal" | "none" | "no_current_source";
    sharedIndex: "indexed" | "unindexed" | "no_current_source" }>;
  nextCursor: string | null;
}

export interface BatchNamingPreviewItem {
  fileId: string;
  displayName: string;
  canonicalTitle: string | null;
  metadataVersion: string;
  sourceVersion: string;
  materialType: MaterialType | null;
  mediaType: string | null;
  proposedTitle: string | null;
  proposedConfidence: "medium" | "low" | null;
  proposedSource: "filename" | null;
  status: "available" | "unavailable";
}

export interface BatchNamingPreview {
  items: BatchNamingPreviewItem[];
}

export interface BatchNamingItemInput {
  fileId: string;
  metadataVersion: string;
  sourceVersion: string;
  canonicalTitle: string;
  materialType: MaterialType;
}

export type BatchNamingResultStatus =
  | "applied"
  | "stale"
  | "conflict"
  | "invalid_input"
  | "not_found";

export interface BatchNamingResultItem {
  fileId: string;
  status: BatchNamingResultStatus;
}

export interface CatalogExportRequest {
  schemaVersion: "academiccloud.catalog-export-request.v1";
  manifest: { batchId: string; resources: Array<{ resourceId: string; currentFilename: string }> };
  sourceManifestSha256: string;
  sourceAccess: { coreBaseUrl: string; capabilityToken: string; expiresAt: string };
}

export type {
  CatalogApplyResult, CatalogApplySelection, CatalogPreview, CatalogPreviewCategory, CatalogPreviewItem,
} from "../../backend/src/contracts/catalogue.ts";
export type { CatalogFieldDiff } from "../../backend/src/contracts/catalogue.ts";
import type { CatalogApplyResult, CatalogApplySelection, CatalogPreview } from "../../backend/src/contracts/catalogue.ts";

/**
 * Bounded, deterministic bibliographic suggestion evidence.  These values
 * intentionally mirror the server contract but do not expose object keys,
 * raw PDF bytes, or private research state to the browser.
 */
export type MetadataSuggestionStatus = SuggestionStatus;
export type MetadataSuggestionSourceType = SuggestionSourceType;
export type MetadataSuggestionPageClass = PageClass;
export type MetadataSuggestionFieldPath = SuggestionFieldPath;
export type MetadataSuggestionConfidence = SuggestionConfidence;
export type MetadataSuggestionEvidenceOrigin = EvidenceOrigin;
export interface MetadataSuggestionCandidate {
  id: string;
  position: number;
  fieldPath: MetadataSuggestionFieldPath;
  typeFieldName: keyof MetadataTypeFields | null;
  authorityType: AuthorityType | null;
  authorityRole: AuthorityRole | null;
  identifierScheme: string | null;
  value: string;
  sourceType: MetadataSuggestionSourceType;
  sourcePageIndex: number | null;
  pageClass: MetadataSuggestionPageClass | null;
  confidence: MetadataSuggestionConfidence;
  precedenceRank: number;
  evidenceExcerpt: string | null;
  evidenceOrigin: MetadataSuggestionEvidenceOrigin;
  ocrEngine: string | null;
  ocrConfidence: number | null;
  rulesetVersion: string;
}
export type MetadataSuggestionWindow = SuggestionWindow;
export interface AiSuggestedBibliographicCanonical {
  materialClass: MaterialClass;
  canonicalTitle: string;
  subtitle: string | null;
  alternativeTitles: string[];
  dateStatement: string | null;
  identifiers: MetadataIdentifier[];
  contributors: Array<{ label: string; role: ContributorRole; roleLabel: string | null }>;
  publication: {
    publisher: string | null;
    place: string | null;
    publicationDate: string | null;
    editionNumber: string | null;
    printing: string | null;
  };
  series: string | null;
  volume: string | null;
  language: string | null;
  carrierEdition: {
    editionType: EditionType | null;
    editionStatement: string | null;
    facsimileStatement: string | null;
  };
  sourceEdition: {
    dynasty: string | null;
    reignTitle: string | null;
    reignYear: string | null;
    absoluteYear: number | null;
    printer: string | null;
    imprint: string | null;
    bookshop: string | null;
    institution: string | null;
    printingPlace: string | null;
    editionType: EditionType | null;
    editionStatement: string | null;
    holdingInformation: string | null;
  };
}
export interface AiSuggestedBibliographicFieldEvidence {
  fieldName: BibliographicFieldName;
  scopeKey: string;
  confidence: number;
  sourceType: Exclude<MetadataSuggestionSourceType, "filename"> | "class_support";
  sourcePageIndex: number | null;
  pageClass: MetadataSuggestionPageClass | null;
  evidenceOrigin: Exclude<MetadataSuggestionEvidenceOrigin, "filename">;
  evidenceSha256: string;
}
export interface AiSuggestedBibliography {
  id: string;
  contractVersion: 1;
  rulesetVersion: "l1-intelligent-library01-v1" | "l1-intelligent-library01-v2" | "l1-intelligent-library01-v3" | "l1-intelligent-library01-v4" | "l1-intelligent-library01-v5" | "l1-intelligent-library01-v6" | "l1-intelligent-library01-v7" | "l1-intelligent-library01-v8" | "l1-intelligent-library01-v9" | "l1-intelligent-library01-v10" | "l1-intelligent-library01-v11";
  status: "auto_apply" | "ambiguous" | "no_bibliography";
  overallConfidence: number;
  displayTitle: string | null;
  editionStatement: string | null;
  canonical: AiSuggestedBibliographicCanonical | null;
  fields: AiSuggestedBibliographicFieldEvidence[];
  warnings: string[];
  provenance: {
    ocr: { used: boolean; family: "PaddleOCR"; packageVersion: string; runtimeFamily: string; runtimeVersion: string; legacyFallback: boolean; detectionModel: { name: string; revision: string; sha256: string }; recognitionModel: { name: string; revision: string; sha256: string } };
    reasoning: { family: "Qwen3"; name: string; revision: string; sha256: string; quantization: string; runtimeFamily: string; runtimeVersion: string; runtimeRevision: string; runtimeSha256: string };
    selectedPages: number[];
    promptVersion: "l1-intelligent-library01-prompt-v1" | "l1-intelligent-library01-prompt-v2" | "l1-intelligent-library01-prompt-v3" | "l1-intelligent-library01-prompt-v4" | "l1-intelligent-library01-prompt-v5" | "l1-intelligent-library01-prompt-v6" | "l1-intelligent-library01-prompt-v7";
  };
  autoApplied: boolean;
  appliedFields: Array<{ fieldName: BibliographicFieldName; scopeKey: string }>;
  createdAt: string;
}
export interface MetadataSuggestionRun {
  id: string;
  libraryId: string;
  fileId: string;
  status: MetadataSuggestionStatus;
  rulesetVersion: string;
  sourceVersion: string;
  window: MetadataSuggestionWindow;
  candidates: MetadataSuggestionCandidate[];
  createdAt: string;
  aiBibliography?: AiSuggestedBibliography;
}
export interface MetadataSuggestionResponse {
  run: MetadataSuggestionRun | null;
}
export type DerivedMetadataJobState = DerivedComputeJobState | "stopped";
export type DerivedMetadataJobErrorCode = DerivedComputeErrorCode;
export interface DerivedMetadataJob extends Omit<DerivedJobSummary, "kind" | "queuePriority" | "origin"> {
  kind: "metadata_suggestion";
  queuePriority?: DerivedJobPriority;
  origin?: DerivedJobOrigin;
}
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
  job: DerivedMetadataJob | null;
}
export type MetadataRecoverySkipStatus =
  | "active"
  | "succeeded"
  | "review_available"
  | "source_changed"
  | "not_retryable"
  | "unsupported"
  | "requester_changed"
  | "excluded";
export interface MetadataRecoveryItem {
  fileId: string;
  sourceVersion: string;
  job: DerivedMetadataJob | null;
  status: "missing" | "retryable" | MetadataRecoverySkipStatus;
}
export interface MetadataRecoveryInput {
  fileId: string;
  sourceVersion: string;
  expectedJobId: string | null;
  expectedAttempts: number | null;
}
export interface MetadataRecoveryResult {
  fileId: string;
  status: "queued" | "retried" | "stale" | MetadataRecoverySkipStatus;
  job: DerivedMetadataJob | null;
}
export type LibraryMetadataWithoutVersion = Omit<LibraryMetadataInput, "metadataVersion">;
export interface MetadataSuggestionAcceptInput {
  acceptedCandidateIds: string[];
  metadataVersion: string;
  /**
   * Optional explicit edit.  If present, the server validates and writes it
   * through the RF-META01 CAS contract; omission means accept the selected
   * candidates as proposed by the server.
   */
  metadata?: LibraryMetadataWithoutVersion;
}
export interface MetadataSuggestionAcceptResponse {
  detail?: LibraryHoldingDetails;
  run?: MetadataSuggestionRun;
}

export interface LibraryRecycleFile {
  state?: "deleted" | "purging";
  version: string;
  canonicalTitle: string | null;
  file: {
    id: string;
    displayName: string;
    mediaType: string | null;
    sizeBytes: number;
    deletedAt: string;
  };
}

export type ContributionEvidence = ReturnType<import("../../backend/src/library/resource-relations.ts").LibraryResourceRelationService["contributionEvidence"]>;

export interface LibraryContribution {
  id: string;
  libraryId: string;
  artifactId: string;
  state: ContributionState;
  revision: number;
  recordId: string;
  recordLabel: string;
  submitterLoginName: string | null;
  file: {
    id: string;
    displayName: string;
    mediaType: string | null;
    sizeBytes: number;
    state: FileState;
  };
  submittedAt: string;
  reviewedAt: string | null;
}

export interface UploadAuthorization {
  method: "POST";
  url: string;
  fields: Readonly<Record<string, string>>;
  expiresAt: string;
}

export interface MultipartPartAuthorization {
  method: "PUT";
  url: string;
  headers: Readonly<Record<string, string>>;
  expiresAt: string;
}

export interface MultipartTransfer {
  kind: "multipart";
  file: FileEntry;
  state: PublicMultipartUploadState;
  version: string;
  partSizeBytes: number;
  totalParts: number;
  completedParts: Array<{ partNumber: number; sizeBytes: number; etag: string }>;
  completedBytes: number;
  expiresAt: string;
}

export type UploadTransfer = MultipartTransfer
  | { kind: "legacy"; file: FileEntry }
  | { kind: "complete"; file: FileEntry };

export interface DownloadAuthorization {
  checksum?: { algorithm: "md5"; value: string };
  /** Added by the source-generation contract; older releases omit it. */
  source?: { resourceId: string; sourceId: string };
  method: "GET";
  url: string;
  expiresAt: string;
  sizeBytes?: number;
  etag?: string;
  acceptRanges?: "bytes";
}

export interface EntriesResponse {
  folder: FolderEntry | null;
  folders: FolderEntry[];
  files: FileEntry[];
}

export interface RecycleResponse {
  folders: FolderEntry[];
  files: FileEntry[];
}

export interface FavoriteFolderEntry extends FolderEntry {
  /** Root-first ancestor chain used to open the real folder in the Library. */
  ancestors: FolderEntry[];
}

export interface FavoriteLibraryHolding {
  library: LibrarySummary;
  holding: LibraryHolding;
}

export interface FavoritesResponse {
  files: FileEntry[];
  folders: FavoriteFolderEntry[];
  /** Optional only for compatibility with older test/API fakes. */
  libraryHoldings?: FavoriteLibraryHolding[];
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** Server-minted correlation ID (`x-request-id`), when the response had one. */
  readonly requestId: string | undefined;

  constructor(status: number, code: string, requestId?: string, readonly recycledAttachment?: RecycledAttachment,
    readonly automaticMembership = false, /** What an outside service itself answered. */ readonly detail?: string) {
    // English fallback message; the UI renders localized text by code via
    // describeError in i18n.ts. Backend error codes remain stable.
    const catalog: Readonly<Record<string, string>> = ERROR_MESSAGES.en;
    super((Object.hasOwn(catalog, code) ? catalog[code] : undefined) ?? `Request failed (${status}).`);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.requestId = safeRequestId(requestId);
  }
}

export const isDeviceCoreBusy = (error: unknown) => error instanceof ApiError && error.code === "device_core_busy";

/** Only for read-only initialization. A full device queue rejected the read before dispatch. */
export async function retryBusyDeviceRead<T>(load: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  try { return await load(); }
  catch (error) {
    if (!isDeviceCoreBusy(error) || signal.aborted) throw error;
    await new Promise(resolve => window.setTimeout(resolve, 500));
    signal.throwIfAborted();
    return load();
  }
}

type Fetcher = typeof fetch;

export interface AcademicCloudApi {
  listRecentFiles?(signal?: AbortSignal): Promise<WorkspacePage<ReaderProgress>>;
  resolveRecentFile?(fileId: string, signal?: AbortSignal): Promise<WorkspaceResource>;
  workspace?: WorkspaceApi;
  savedLibraryViews?: SavedLibraryViewsApi;
  researchInbox?: ResearchInboxApi;
  resourceRelations?: LibraryResourceRelationsApi;
  localOcr?: LocalOcrApi;
  agentOperations?: AgentOperationsApi;
  agentContext?: AgentContextApi;
  /** AR1c/AR4: Core's conversation/run client. Absent means this build has no agent session, and the dock keeps the legacy routes. */
  agentSession?: AgentSessionApi;
  aiGateway?: AiGatewayApi;
  researchSources?: ResearchSourcesApi;
  v1Workstation?: V1WorkstationApi;
  scholarlyV2?: ScholarlyV2Api;
  documentText?: DocumentTextApi;
  databaseDirectory?: DatabaseDirectoryApi;
  manuscripts?: ManuscriptsApi;
  getSession(signal?: AbortSignal): Promise<Account>;
  login(loginName: string, password: string): Promise<Account>;
  registerMember(inviteToken: string, loginName: string, password: string): Promise<ManagedAccount>;
  redeemCredentialReset(token: string, newPassword: string): Promise<void>;
  logout(): Promise<void | { deviceSignedOut: true; cloudSession: "unconfirmed" }>;
  createInvitation(): Promise<{ invitation: Invitation; rawToken: string }>;
  listInvitations(): Promise<Invitation[]>;
  revokeInvitation(invitationId: string): Promise<Invitation>;
  listAccounts(includeArchived?: boolean): Promise<ManagedAccount[]>;
  setAccountState(accountId: string, state: "active" | "disabled" | "archived"): Promise<ManagedAccount>;
  issueCredentialReset(accountId: string): Promise<CredentialResetIssue>;
  listAnnouncements(signal?: AbortSignal): Promise<Announcement[]>;
  listAllAnnouncements(): Promise<Announcement[]>;
  createAnnouncement(input: AnnouncementInput): Promise<Announcement>;
  updateAnnouncement(announcementId: string, input: AnnouncementInput): Promise<Announcement>;
  publishAnnouncement(announcementId: string): Promise<Announcement>;
  unpublishAnnouncement(announcementId: string): Promise<Announcement>;
  deleteAnnouncement(announcementId: string): Promise<void>;
  listAuditEvents(beforeId?: number, limit?: number, signal?: AbortSignal): Promise<AuditPage>;
  getSystemStatus?(signal?: AbortSignal): Promise<SystemStatusReport>;
  getDriveStats?(signal?: AbortSignal): Promise<DomainStorageStats>;
  getAdminStorageStats?(signal?: AbortSignal): Promise<SystemStorageStats>;
  listEntries(folderId: string | null, signal?: AbortSignal): Promise<EntriesResponse>;
  searchDriveEntries?(query: string, signal?: AbortSignal, cursor?: string): Promise<DriveSearchResponse>;
  listPending(folderId: string | null, signal?: AbortSignal): Promise<FileEntry[]>;
  listRecycle(signal?: AbortSignal): Promise<RecycleResponse>;
  listFavorites(signal?: AbortSignal): Promise<FavoritesResponse>;
  bulkOperation(input: BulkOperationInput): Promise<BulkOperationResult>;
  listScholarlyRecords(signal?: AbortSignal, beforeId?: string, limit?: number): Promise<ScholarlyRecordPage>;
  getScholarlyRecord(recordId: string, signal?: AbortSignal, beforeArtifactId?: string, limit?: number): Promise<ScholarlyRecord>;
  createScholarlyRecord(label: string): Promise<ScholarlyRecord>;
  attachFileToScholarlyRecord(recordId: string, fileId: string): Promise<ScholarlyRecord>;
  detachScholarlyArtifact(recordId: string, artifactId: string): Promise<ScholarlyRecord>;
  checkDriveIntake?(sizes: number[], checksums: string[] | undefined, signal: AbortSignal): Promise<boolean[]>;
  hasLibraryUpload?(libraryId: string, checksum: string, sizeBytes: number, signal?: AbortSignal): Promise<boolean>;
  listLibraries(signal?: AbortSignal): Promise<LibrarySummary[]>;
  listLibraryMembers(libraryId: string): Promise<LibraryMember[]>;
  addLibraryMember(libraryId: string, accountId: string, role: LibraryRole): Promise<LibraryMember>;
  changeLibraryMemberRole(libraryId: string, accountId: string, role: LibraryRole): Promise<LibraryMember>;
  removeLibraryMember(libraryId: string, accountId: string): Promise<void>;
  listLibraryHoldings(libraryId: string, signal?: AbortSignal): Promise<LibraryHolding[]>;
  listLibraryHoldingsSorted?(libraryId: string, sort: LibraryHoldingSort, cursor: string | null, signal?: AbortSignal): Promise<LibraryHoldingsPage>;
  catalogueMatchPage?(libraryId: string, cursor: string | null, signal?: AbortSignal): Promise<CatalogueMatchPage>;
  discoverLibraryCatalogue?(libraryId: string, filter: "all" | "uncatalogued" | "incomplete", cursor: string | null, signal?: AbortSignal, limit?: number): Promise<CatalogueDiscoveryPage>;
  previewLibraryBatchNaming?(libraryId: string, fileIds: string[], signal?: AbortSignal): Promise<BatchNamingPreview>;
  applyLibraryBatchNaming?(libraryId: string, items: BatchNamingItemInput[]): Promise<{ results: BatchNamingResultItem[] }>;
  createCatalogBatchExportRequest?(libraryId: string, fileIds: string[]): Promise<CatalogExportRequest>;
  catalogBatchHistory?(libraryId: string, cursor?: number, signal?: AbortSignal): Promise<CatalogBatchHistoryPage>;
  catalogBatchHistoryRows?(libraryId: string, batchId: string, signal?: AbortSignal): Promise<{ items: CatalogBatchHistoryRow[] }>;
  undoCatalogBatch?(libraryId: string, batchId: string): Promise<{ results: CatalogUndoResult[] }>;
  previewCatalogueTable?(libraryId: string, rows: CatalogTableRow[], signal?: AbortSignal): Promise<CatalogTableCheck>;
  previewCatalogSuggestions?(libraryId: string, selectedHoldings: SelectedHolding[], signal?: AbortSignal): Promise<CatalogPreview>;
  previewCatalogBatchResults?(libraryId: string, document: unknown): Promise<CatalogPreview>;
  applyCatalogBatchResults?(
    libraryId: string,
    planId: string,
    selections: CatalogApplySelection[],
  ): Promise<{ results: CatalogApplyResult[] }>;
  searchLibraryHoldings(libraryId: string, query: string, signal?: AbortSignal, cursor?: string, limit?: number, filters?: LibrarySearchFilters, sort?: LibrarySearchSort, mode?: "exact"): Promise<LibrarySearchPage>;
  getLibraryHoldingDetails(libraryId: string, fileId: string, signal?: AbortSignal): Promise<LibraryHoldingDetails>;
  updateLibraryHoldingMetadata(libraryId: string, fileId: string, input: LibraryMetadataInput): Promise<LibraryHoldingDetails>;
  updateLibraryHoldingBibliography?(libraryId: string, fileId: string, input: LibraryBibliographyInput): Promise<LibraryHoldingDetails>;
  restoreLibraryHoldingBibliographyAi?(
    libraryId: string,
    fileId: string,
    input: { bibliographyVersion: string; metadataVersion?: string; fields: Array<{ fieldName: BibliographicFieldName; scopeKey: string }> },
  ): Promise<LibraryHoldingDetails>;
  generateLibraryCitation?(
    libraryId: string,
    fileId: string,
    input: { style: CitationStyleId; locators: CitationLocator[]; sourceId?: string; artifactVersionId?: string },
  ): Promise<CitationResult>;
  /** Metadata suggestions are optional for compatibility with older API fakes. */
  generateLibraryMetadataSuggestions?(libraryId: string, fileId: string): Promise<DerivedMetadataJob>;
  resumeLibraryCataloguing?(libraryId: string, batchId: string): Promise<CataloguingQueueResult>;
  queueLibraryCataloguing?(libraryId: string, filter: CataloguingQueueResult["filter"], requestId: string, selectedHoldings?: SelectedHolding[]): Promise<CataloguingQueueResult>;
  requestLibraryTextProcessing?(libraryId: string, requestId: string, selectedHoldings: SelectedHolding[]): Promise<LibraryTextBatch>;
  libraryOcrStatus?(libraryId: string, batchId: string, signal?: AbortSignal): Promise<LibraryTextBatch>;
  libraryCataloguingStatus?(libraryId: string, batchId: string, signal?: AbortSignal): Promise<CataloguingQueueResult>;
  getLibraryMetadataRecovery?(
    libraryId: string,
    fileIds: string[],
    signal?: AbortSignal,
  ): Promise<MetadataRecoveryItem[]>;
  recoverLibraryMetadata?(
    libraryId: string,
    items: MetadataRecoveryInput[],
  ): Promise<MetadataRecoveryResult[]>;
  getLatestLibraryMetadataSuggestionJob?(
    libraryId: string,
    fileId: string,
    signal?: AbortSignal,
  ): Promise<DerivedMetadataJob | null>;
  getLatestLibraryMetadataSuggestionStates?(
    libraryId: string,
    fileIds: string[],
    signal?: AbortSignal,
    view?: "activity",
  ): Promise<MetadataCataloguingSummary[]>;
  getLibraryMetadataSuggestionJob?(
    libraryId: string,
    fileId: string,
    jobId: string,
    signal?: AbortSignal,
  ): Promise<DerivedMetadataJob>;
  getLibraryMetadataSuggestions?(libraryId: string, fileId: string, signal?: AbortSignal): Promise<MetadataSuggestionRun | null>;
  acceptLibraryMetadataSuggestions?(
    libraryId: string,
    fileId: string,
    runId: string,
    input: MetadataSuggestionAcceptInput,
  ): Promise<MetadataSuggestionAcceptResponse>;
  listLibraryAuthorities(libraryId: string, type: AuthorityType, signal?: AbortSignal): Promise<LibraryAuthority[]>;
  createLibraryAuthority(libraryId: string, input: { type: AuthorityType; canonicalLabel: string; aliases: string[] }): Promise<LibraryAuthority>;
  createLibraryDownload(libraryId: string, fileId: string, disposition?: "attachment" | "inline"): Promise<DownloadAuthorization>;
  recycleLibraryHolding(libraryId: string, fileId: string, version: string): Promise<void>;
  listLibraryRecycle(libraryId: string, signal?: AbortSignal): Promise<LibraryRecycleFile[]>;
  restoreLibraryHolding(libraryId: string, fileId: string, version: string): Promise<void>;
  submitLibraryContribution(libraryId: string, artifactId: string): Promise<LibraryContribution>;
  contributionEvidence?(libraryId:string, contributionId:string): Promise<ContributionEvidence>;
  listLibraryContributions(libraryId: string): Promise<LibraryContribution[]>;
  listMyLibraryContributions(libraryId: string): Promise<LibraryContribution[]>;
  reviewLibraryContribution(libraryId: string, contributionId: string, decision: "approve" | "reject"): Promise<LibraryContribution>;
  withdrawLibraryContribution(libraryId: string, contributionId: string): Promise<LibraryContribution>;
  createContributionDownload(libraryId: string, contributionId: string, disposition?: "attachment" | "inline"): Promise<DownloadAuthorization>;
  setFileFavorite(fileId: string, favorite: boolean): Promise<void>;
  setFolderFavorite(folderId: string, favorite: boolean): Promise<void>;
  createFolder(name: string, parentId: string | null): Promise<FolderEntry>;
  updateFolder(folderId: string, update: { name?: string; parentId?: string | null }): Promise<FolderEntry>;
  deleteFolder(folderId: string): Promise<void>;
  permanentlyDeleteFolder(folderId: string, version: string): Promise<void>;
  restoreFolder(folderId: string): Promise<FolderEntry>;
  createUpload(input: {
    folderId: string | null;
    displayName: string;
    mediaType: string;
    sizeBytes: number;
    checksum: { algorithm: "md5"; value: string };
    destination?: "research_inbox";
  }): Promise<{ file: FileEntry; transfer: MultipartTransfer } | { file: FileEntry; upload: UploadAuthorization }>;
  renewUpload(fileId: string): Promise<UploadAuthorization>;
  completeUpload(fileId: string): Promise<FileEntry>;
  getUploadStatus?(fileId: string): Promise<UploadTransfer>;
  authorizeUploadPart?(
    fileId: string,
    partNumber: number,
    input: { version: string; sizeBytes: number; contentMd5: string },
  ): Promise<MultipartPartAuthorization>;
  pauseUpload?(fileId: string, version: string): Promise<MultipartTransfer>;
  resumeUpload?(fileId: string, version: string): Promise<MultipartTransfer>;
  completeMultipartUpload?(fileId: string, version: string): Promise<FileEntry>;
  abandonMultipartUpload?(fileId: string, version: string): Promise<void>;
  abandonLegacyUpload?(fileId: string): Promise<void>;
  createDownload(fileId: string, disposition?: "attachment" | "inline"): Promise<DownloadAuthorization>;
  updateFile(fileId: string, update: { displayName?: string; folderId?: string | null }): Promise<FileEntry>;
  deleteFile(fileId: string): Promise<void>;
  restoreFile(fileId: string): Promise<FileEntry>;
  detachRecycledFile(fileId: string, version: string): Promise<void>;
  permanentlyDeleteFile(fileId: string, version: string): Promise<void>;
  permanentlyDeleteLibraryHolding(libraryId: string, fileId: string, version: string): Promise<void>;
}

export class DriveClient implements AcademicCloudApi {
  protected readonly fetcher: Fetcher;
  readonly #onUnauthorized: () => void;

  constructor(options: { fetcher?: Fetcher; onUnauthorized?: () => void } = {}) {
    this.fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
    this.#onUnauthorized = options.onUnauthorized ?? (() => undefined);
  }

  listRecentFiles(signal?: AbortSignal): Promise<WorkspacePage<ReaderProgress>> {
    return this.request("/api/workspace/recent?limit=20", signal ? { signal } : {});
  }

  async resolveRecentFile(fileId: string, signal?: AbortSignal): Promise<WorkspaceResource> {
    const result = await this.request<{ resource: WorkspaceResource }>(`/api/workspace/resources/${encodeURIComponent(fileId)}`, signal ? { signal } : {});
    return result.resource;
  }

  protected readonly request = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const headers = new Headers(init.headers);
    headers.set("Accept", "application/json");
    let response: Response;
    try {
      response = await this.fetcher(path, {
        ...init,
        credentials: "same-origin",
        headers,
      });
    } catch (error) {
      // Cancellation stays a cancellation; any other transport rejection
      // (`TypeError: Failed to fetch`, offline, DNS, TLS) is one stable code.
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      if (init.signal?.aborted) throw error;
      throw new ApiError(0, "service_unreachable");
    }
    await this.#throwUnlessOk(response, path);

    if (response.status === 204) {
      return undefined as T;
    }

    return (await response.json()) as T;
  };

  async #throwUnlessOk(response: Response, path: string): Promise<void> {
    if (!response.ok) {
      let code = "request_failed";
      let attachment: RecycledAttachment | undefined;
      let detail: string | undefined;
      try {
        const body = (await response.json()) as Partial<ApiErrorEnvelope>;
        if (typeof body.error === "string") {
          code = body.error;
          if (typeof body.detail === "string") detail = body.detail.slice(0, 500);
          const link = body.recycledAttachment;
          if (response.status === 409 && code === "invalid_state" && link &&
            typeof link.fileId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(link.fileId) &&
            typeof link.version === "string" && /^[A-Za-z0-9_-]{43}$/.test(link.version) &&
            typeof link.fileName === "string" && typeof link.recordLabel === "string" &&
            typeof link.canDetach === "boolean") attachment = link;
        }
      } catch {
        // A proxy or network edge may return a non-JSON error page.
        if (response.status === 502 || response.status === 503 || response.status === 504) code = "service_unavailable";
      }
      if (response.status === 401 && code === "authentication_required") {
        this.#onUnauthorized();
      }
      const requestId = response.headers?.get?.(REQUEST_ID_HEADER) ?? undefined;
      if (safeRequestId(requestId) && !response.headers.get(WORKSTATION_PROTOCOL_HEADER)) {
        const [route, query] = path.split("?");
        if ((response.status === 400 && code === "invalid_request" && route?.endsWith("/holdings/search") && new URLSearchParams(query).get("mode") === "exact") ||
            (response.status === 404 && code === "not_found" && (route?.endsWith("/metadata/cataloguing-queue/selected") || route?.endsWith("/catalog-batches/table"))))
          code = "server_upgrade_required";
      }
      const automaticMembership = response.status === 409 && code === "invalid_state" &&
        /^\/api\/libraries\/canonical-library\/members\/[^/?]+$/.test(path);
      throw new ApiError(response.status, code, requestId, attachment, automaticMembership, detail);
    }
  }

  readonly #jsonBody = createJsonWriter(this.request);

  // Bodyless action: sends NO Content-Type and NO body. Fastify routes for
  // these actions are bodyless by contract (POST/PUT/DELETE alike).
  #action<T>(path: string, method: "POST" | "PUT" | "DELETE"): Promise<T> {
    return this.request<T>(path, { method });
  }

  async getSession(signal?: AbortSignal): Promise<Account> {
    const response = await this.request<{ account: Account }>(
      "/api/auth/session",
      signal ? { signal } : {},
    );
    return response.account;
  }

  async login(loginName: string, password: string): Promise<Account> {
    const response = await this.#jsonBody<{ account: Account }>("/api/auth/login", "POST", { loginName, password });
    return response.account;
  }

  async registerMember(inviteToken: string, loginName: string, password: string): Promise<ManagedAccount> {
    const response = await this.#jsonBody<{ account: ManagedAccount }>("/api/auth/register", "POST", {
      inviteToken,
      loginName,
      password,
    });
    return response.account;
  }

  redeemCredentialReset(token: string, newPassword: string): Promise<void> {
    return this.#jsonBody<void>("/api/auth/credential-reset", "POST", { token, newPassword });
  }

  logout(): ReturnType<AcademicCloudApi["logout"]> {
    return this.#action("/api/auth/logout", "POST");
  }

  createInvitation(): Promise<{ invitation: Invitation; rawToken: string }> {
    return this.#action("/api/accounts/invitations", "POST");
  }

  async listInvitations(): Promise<Invitation[]> {
    return (await this.request<{ invitations: Invitation[] }>("/api/accounts/invitations")).invitations;
  }

  async revokeInvitation(invitationId: string): Promise<Invitation> {
    return (await this.#action<{ invitation: Invitation }>(
      `/api/accounts/invitations/${encodeURIComponent(invitationId)}`,
      "DELETE",
    )).invitation;
  }

  async listAccounts(includeArchived = false): Promise<ManagedAccount[]> {
    const path = includeArchived ? "/api/accounts?includeArchived=true" : "/api/accounts";
    return (await this.request<{ accounts: ManagedAccount[] }>(path)).accounts;
  }

  async setAccountState(accountId: string, state: "active" | "disabled" | "archived"): Promise<ManagedAccount> {
    return (await this.#jsonBody<{ account: ManagedAccount }>(
      `/api/accounts/${encodeURIComponent(accountId)}/state`,
      "PATCH",
      { state },
    )).account;
  }

  issueCredentialReset(accountId: string): Promise<CredentialResetIssue> {
    return this.#action<CredentialResetIssue>(
      `/api/accounts/${encodeURIComponent(accountId)}/credential-reset`,
      "POST",
    );
  }

  async listAnnouncements(signal?: AbortSignal): Promise<Announcement[]> {
    return (await this.request<{ announcements: Announcement[] }>(
      "/api/announcements",
      signal ? { signal } : {},
    )).announcements;
  }

  async listAllAnnouncements(): Promise<Announcement[]> {
    return (await this.request<{ announcements: Announcement[] }>("/api/announcements/admin")).announcements;
  }

  async createAnnouncement(input: AnnouncementInput): Promise<Announcement> {
    return (await this.#jsonBody<{ announcement: Announcement }>(
      "/api/announcements",
      "POST",
      input,
    )).announcement;
  }

  async updateAnnouncement(announcementId: string, input: AnnouncementInput): Promise<Announcement> {
    return (await this.#jsonBody<{ announcement: Announcement }>(
      `/api/announcements/${encodeURIComponent(announcementId)}`,
      "PATCH",
      input,
    )).announcement;
  }

  publishAnnouncement(announcementId: string): Promise<Announcement> {
    return this.#action<{ announcement: Announcement }>(
      `/api/announcements/${encodeURIComponent(announcementId)}/publish`,
      "POST",
    ).then((response) => response.announcement);
  }

  unpublishAnnouncement(announcementId: string): Promise<Announcement> {
    return this.#action<{ announcement: Announcement }>(
      `/api/announcements/${encodeURIComponent(announcementId)}/unpublish`,
      "POST",
    ).then((response) => response.announcement);
  }

  deleteAnnouncement(announcementId: string): Promise<void> {
    return this.#action<void>(`/api/announcements/${encodeURIComponent(announcementId)}`, "DELETE");
  }

  async getSystemStatus(signal?: AbortSignal): Promise<SystemStatusReport> {
    const response = await this.request<{ status: SystemStatusReport }>(
      "/api/admin/system-status",
      signal ? { signal } : {},
    );
    return response.status;
  }

  async getDriveStats(signal?: AbortSignal): Promise<DomainStorageStats> {
    const response = await this.request<{ stats: DomainStorageStats }>(
      "/api/drive/stats",
      signal ? { signal } : {},
    );
    return response.stats;
  }

  async getAdminStorageStats(signal?: AbortSignal): Promise<SystemStorageStats> {
    const response = await this.request<{ stats: SystemStorageStats }>(
      "/api/admin/storage-stats",
      signal ? { signal } : {},
    );
    return response.stats;
  }

  listAuditEvents(beforeId?: number, limit?: number, signal?: AbortSignal): Promise<AuditPage> {
    const query = new URLSearchParams();
    if (beforeId !== undefined) query.set("beforeId", String(beforeId));
    if (limit !== undefined) query.set("limit", String(limit));
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return this.request<AuditPage>(`/api/audit/events${suffix}`, signal ? { signal } : {});
  }

  async listEntries(folderId: string | null, signal?: AbortSignal): Promise<EntriesResponse> {
    return this.request<EntriesResponse>(drivePath("entries", folderId), signal ? { signal } : {});
  }

  async searchDriveEntries(query: string, signal?: AbortSignal, cursor?: string): Promise<DriveSearchResponse> {
    const params = new URLSearchParams({ q: query.trim(), limit: "50" });
    if (cursor) params.set("cursor", cursor);
    return this.request<DriveSearchResponse>(
      `/api/drive/search?${params.toString()}`,
      signal ? { signal } : {},
    );
  }

  async listPending(folderId: string | null, signal?: AbortSignal): Promise<FileEntry[]> {
    const response = await this.request<{ files: FileEntry[] }>(
      drivePath("uploads", folderId),
      signal ? { signal } : {},
    );
    return response.files;
  }

  listRecycle(signal?: AbortSignal): Promise<RecycleResponse> {
    return this.request<RecycleResponse>("/api/drive/recycle", signal ? { signal } : {});
  }

  listFavorites(signal?: AbortSignal): Promise<FavoritesResponse> {
    return this.request<FavoritesResponse>("/api/favorites", signal ? { signal } : {});
  }

  bulkOperation(input: BulkOperationInput): Promise<BulkOperationResult> {
    return this.#jsonBody<BulkOperationResult>("/api/drive/bulk", "POST", input);
  }

  listScholarlyRecords(signal?: AbortSignal, beforeId?: string, limit?: number): Promise<ScholarlyRecordPage> {
    const query = new URLSearchParams();
    if (beforeId !== undefined) query.set("beforeId", beforeId);
    if (limit !== undefined) query.set("limit", String(limit));
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return this.request<ScholarlyRecordPage>(
      `/api/research/records${suffix}`,
      signal ? { signal } : {},
    );
  }

  async getScholarlyRecord(
    recordId: string,
    signal?: AbortSignal,
    beforeArtifactId?: string,
    limit?: number,
  ): Promise<ScholarlyRecord> {
    const query = new URLSearchParams();
    if (beforeArtifactId !== undefined) query.set("beforeArtifactId", beforeArtifactId);
    if (limit !== undefined) query.set("limit", String(limit));
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    const response = await this.request<{ record: ScholarlyRecord }>(
      `/api/research/records/${encodeURIComponent(recordId)}${suffix}`,
      signal ? { signal } : {},
    );
    return response.record;
  }

  async createScholarlyRecord(label: string): Promise<ScholarlyRecord> {
    const response = await this.#jsonBody<{ record: ScholarlyRecord }>(
      "/api/research/records",
      "POST",
      { label },
    );
    return response.record;
  }

  async attachFileToScholarlyRecord(recordId: string, fileId: string): Promise<ScholarlyRecord> {
    const response = await this.#jsonBody<{ record: ScholarlyRecord }>(
      `/api/research/records/${encodeURIComponent(recordId)}/artifacts`,
      "POST",
      { fileId },
    );
    return response.record;
  }

  async detachScholarlyArtifact(recordId: string, artifactId: string): Promise<ScholarlyRecord> {
    const response = await this.request<{ record: ScholarlyRecord }>(
      `/api/research/records/${encodeURIComponent(recordId)}/artifacts/${encodeURIComponent(artifactId)}`,
      { method: "DELETE" },
    );
    return response.record;
  }

  async checkDriveIntake(sizes: number[], checksums: string[] | undefined, signal: AbortSignal) {
    const result = await this.#jsonBody<{ matches: boolean[] }>(
      "/api/research/duplicates/intake", "POST", { sizes, checksums }, signal);
    if (!Array.isArray(result.matches) || result.matches.length !== sizes.length ||
        result.matches.some(match => typeof match !== "boolean")) throw new ApiError(502, "invalid_response");
    return result.matches;
  }

  async hasLibraryUpload(libraryId: string, checksum: string, sizeBytes: number, signal?: AbortSignal) {
    const result = await this.#jsonBody<{matches: {libraryId: string | null; sizeBytes: number}[]}>(
      "/api/research/duplicates/lookup", "POST", { scope: "library", libraryId, algorithm: "md5", checksum }, signal);
    return result.matches.some(match => match.libraryId === libraryId && match.sizeBytes === sizeBytes);
  }

  async listLibraries(signal?: AbortSignal): Promise<LibrarySummary[]> {
    return (await this.request<{ libraries: LibrarySummary[] }>("/api/libraries", signal ? { signal } : {})).libraries;
  }

  async listLibraryMembers(libraryId: string): Promise<LibraryMember[]> {
    return (await this.request<{ members: LibraryMember[] }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/members`,
    )).members;
  }

  async addLibraryMember(libraryId: string, accountId: string, role: LibraryRole): Promise<LibraryMember> {
    return (await this.#jsonBody<{ member: LibraryMember }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/members`,
      "POST",
      { accountId, role },
    )).member;
  }

  async changeLibraryMemberRole(libraryId: string, accountId: string, role: LibraryRole): Promise<LibraryMember> {
    return (await this.#jsonBody<{ member: LibraryMember }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/members/${encodeURIComponent(accountId)}`,
      "PATCH",
      { role },
    )).member;
  }

  removeLibraryMember(libraryId: string, accountId: string): Promise<void> {
    return this.request<void>(
      `/api/libraries/${encodeURIComponent(libraryId)}/members/${encodeURIComponent(accountId)}`,
      { method: "DELETE" },
    );
  }

  async listLibraryHoldings(libraryId: string, signal?: AbortSignal): Promise<LibraryHolding[]> {
    return (await this.request<{ holdings: LibraryHolding[] }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/holdings`,
      signal ? { signal } : {},
    )).holdings;
  }

  async listLibraryHoldingsSorted(
    libraryId: string,
    sort: LibraryHoldingSort,
    cursor: string | null,
    signal?: AbortSignal,
  ): Promise<{ holdings: LibraryHolding[]; nextCursor: string | null }> {
    const params = new URLSearchParams({ sort, limit: "100" });
    if (cursor) params.set("cursor", cursor);
    return this.request<{ holdings: LibraryHolding[]; nextCursor: string | null }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/holdings?${params.toString()}`,
      signal ? { signal } : {},
    );
  }

  async catalogueMatchPage(libraryId: string, cursor: string | null, signal?: AbortSignal): Promise<CatalogueMatchPage> {
    const params = new URLSearchParams({filter:"uncatalogued", table:"1"});
    if (cursor) params.set("cursor", cursor);
    try {
      return await this.request<CatalogueMatchPage>(`/api/libraries/${encodeURIComponent(libraryId)}/catalogue-discovery?${params}`, {
        ...(signal ? {signal} : {}), cache:"no-store",
      });
    } catch (error) {
      // Older servers may reject the projection flag. They use the same newest-first cursor.
      if (!(error instanceof ApiError) || error.status !== 400 || error.code === "invalid_cursor") throw error;
      return this.discoverLibraryCatalogue(libraryId,"uncatalogued",cursor,signal,100);
    }
  }

  discoverLibraryCatalogue(libraryId: string, filter: "all" | "uncatalogued" | "incomplete", cursor: string | null,
    signal?: AbortSignal, limit = 50): Promise<CatalogueDiscoveryPage> {
    const params = new URLSearchParams({ filter, limit: String(limit) });
    if (cursor) params.set("cursor", cursor);
    return this.request<CatalogueDiscoveryPage>(`/api/libraries/${encodeURIComponent(libraryId)}/catalogue-discovery?${params}`, {
      ...(signal ? { signal } : {}), cache: "no-store",
    });
  }

  async previewLibraryBatchNaming(
    libraryId: string,
    fileIds: string[],
    signal?: AbortSignal,
  ): Promise<BatchNamingPreview> {
    const params = new URLSearchParams({ fileIds: fileIds.join(",") });
    return this.request<BatchNamingPreview>(
      `/api/libraries/${encodeURIComponent(libraryId)}/holdings/batch-naming?${params.toString()}`,
      signal ? { signal } : {},
    );
  }

  applyLibraryBatchNaming(libraryId: string, items: BatchNamingItemInput[]): Promise<{ results: BatchNamingResultItem[] }> {
    return this.#jsonBody<{ results: BatchNamingResultItem[] }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/holdings/batch-naming`,
      "POST",
      { items },
    );
  }

  createCatalogBatchExportRequest(libraryId: string, fileIds: string[]): Promise<CatalogExportRequest> {
    return this.#jsonBody<CatalogExportRequest>(
      `/api/libraries/${encodeURIComponent(libraryId)}/catalog-batches/export-request`,
      "POST",
      { fileIds },
    );
  }

  catalogBatchHistory(libraryId: string, cursor?: number, signal?: AbortSignal): Promise<CatalogBatchHistoryPage> {
    return this.request(`/api/libraries/${encodeURIComponent(libraryId)}/catalog-batches/history${cursor ? "?cursor=" + cursor : ""}`, signal ? { signal } : {});
  }
  catalogBatchHistoryRows(libraryId: string, batchId: string, signal?: AbortSignal): Promise<{ items: CatalogBatchHistoryRow[] }> {
    return this.request(`/api/libraries/${encodeURIComponent(libraryId)}/catalog-batches/history/${encodeURIComponent(batchId)}`, signal ? { signal } : {});
  }
  undoCatalogBatch(libraryId: string, batchId: string): Promise<{ results: CatalogUndoResult[] }> {
    return this.#jsonBody(`/api/libraries/${encodeURIComponent(libraryId)}/catalog-batches/history/${encodeURIComponent(batchId)}/undo`, "POST", {});
  }

  previewCatalogueTable(libraryId: string, rows: CatalogTableRow[], signal?: AbortSignal) {
    const init = jsonRequest("POST",{rows},signal);
    const headers = new Headers(init.headers);
    headers.set("Prefer","return=minimal");
    return this.request<CatalogTableCheck>(
      `/api/libraries/${encodeURIComponent(libraryId)}/catalog-batches/table`, {...init, headers});
  }

  previewCatalogSuggestions(libraryId: string, selectedHoldings: SelectedHolding[], signal?: AbortSignal): Promise<CatalogPreview> {
    return this.#jsonBody(`/api/libraries/${encodeURIComponent(libraryId)}/catalog-batches/suggestions`, "POST", { selectedHoldings }, signal);
  }

  previewCatalogBatchResults(libraryId: string, document: unknown): Promise<CatalogPreview> {
    return this.#jsonBody<CatalogPreview>(
      `/api/libraries/${encodeURIComponent(libraryId)}/catalog-batches/preview`,
      "POST",
      document,
    );
  }

  applyCatalogBatchResults(
    libraryId: string,
    planId: string,
    selections: CatalogApplySelection[],
  ): Promise<{ results: CatalogApplyResult[] }> {
    return this.#jsonBody<{ results: CatalogApplyResult[] }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/catalog-batches/apply`,
      "POST",
      { planId, selections },
    );
  }

  async searchLibraryHoldings(
    libraryId: string,
    query: string,
    signal?: AbortSignal,
    cursor?: string,
    limit?: number,
    filters?: LibrarySearchFilters,
    sort?: LibrarySearchSort,
    mode?: "exact",
  ): Promise<LibrarySearchPage> {
    const params = new URLSearchParams({ q: query });
    if (mode) params.set("mode", mode);
    if (cursor) params.set("cursor", cursor);
    if (limit !== undefined) params.set("limit", String(limit));
    if (sort !== undefined) params.set("sort", sort);
    if (filters) {
      for (const [key, value] of Object.entries(filters)) {
        if (value !== undefined && value !== "") params.set(key, String(value));
      }
    }
    return this.request<LibrarySearchPage>(
      `/api/libraries/${encodeURIComponent(libraryId)}/holdings/search?${params.toString()}`,
      signal ? { signal } : {},
    );
  }

  getLibraryHoldingDetails(libraryId: string, fileId: string, signal?: AbortSignal): Promise<LibraryHoldingDetails> {
    return this.request<LibraryHoldingDetails>(
      `/api/libraries/${encodeURIComponent(libraryId)}/holdings/${encodeURIComponent(fileId)}/details`,
      signal ? { signal } : {},
    );
  }

  updateLibraryHoldingMetadata(libraryId: string, fileId: string, input: LibraryMetadataInput): Promise<LibraryHoldingDetails> {
    return this.#jsonBody<LibraryHoldingDetails>(
      `/api/libraries/${encodeURIComponent(libraryId)}/holdings/${encodeURIComponent(fileId)}/metadata`,
      "PUT",
      input,
    );
  }

  updateLibraryHoldingBibliography(libraryId: string, fileId: string, input: LibraryBibliographyInput): Promise<LibraryHoldingDetails> {
    return this.#jsonBody<LibraryHoldingDetails>(
      `/api/libraries/${encodeURIComponent(libraryId)}/holdings/${encodeURIComponent(fileId)}/bibliography`,
      "PUT",
      input,
    );
  }

  restoreLibraryHoldingBibliographyAi(
    libraryId: string,
    fileId: string,
    input: { bibliographyVersion: string; metadataVersion?: string; fields: Array<{ fieldName: BibliographicFieldName; scopeKey: string }> },
  ): Promise<LibraryHoldingDetails> {
    return this.#jsonBody<LibraryHoldingDetails>(
      `/api/libraries/${encodeURIComponent(libraryId)}/holdings/${encodeURIComponent(fileId)}/bibliography/restore-ai`,
      "POST",
      input,
    );
  }

  generateLibraryCitation(
    libraryId: string,
    fileId: string,
    input: { style: CitationStyleId; locators: CitationLocator[]; sourceId?: string; artifactVersionId?: string },
  ): Promise<CitationResult> {
    return this.#jsonBody<CitationResult>(
      `/api/libraries/${encodeURIComponent(libraryId)}/holdings/${encodeURIComponent(fileId)}/citation`,
      "POST",
      input,
    );
  }

  async generateLibraryMetadataSuggestions(libraryId: string, fileId: string): Promise<DerivedMetadataJob> {
    const response = await this.#action<{ job: DerivedMetadataJob }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/holdings/${encodeURIComponent(fileId)}/metadata/suggestions`,
      "POST",
    );
    return response.job;
  }

  resumeLibraryCataloguing(libraryId: string, batchId: string): Promise<CataloguingQueueResult> {
    return this.#jsonBody(`/api/libraries/${encodeURIComponent(libraryId)}/metadata/cataloguing-queue/${encodeURIComponent(batchId)}/resume`, "POST", {});
  }
  queueLibraryCataloguing(libraryId: string, filter: CataloguingQueueResult["filter"], requestId: string, selectedHoldings?: SelectedHolding[]): Promise<CataloguingQueueResult> {
    const root = `/api/libraries/${encodeURIComponent(libraryId)}/metadata/cataloguing-queue`;
    return this.#jsonBody(selectedHoldings ? root + "/selected" : root, "POST", {filter, requestId, selectedHoldings});
  }

  requestLibraryTextProcessing(libraryId: string, requestId: string, selectedHoldings: SelectedHolding[]): Promise<LibraryTextBatch> {
    return this.#jsonBody(`/api/libraries/${encodeURIComponent(libraryId)}/text-processing/selected`, "POST", { requestId, selectedHoldings });
  }

  libraryOcrStatus(libraryId: string, batchId: string, signal?: AbortSignal): Promise<LibraryTextBatch> {
    const query = new URLSearchParams({batchId, limit: "1"});
    return this.request(`/api/libraries/${encodeURIComponent(libraryId)}/text-processing?${query}`, signal ? {signal} : {});
  }

  libraryCataloguingStatus(libraryId: string, batchId: string, signal?: AbortSignal): Promise<CataloguingQueueResult> {
    return this.request(`/api/libraries/${encodeURIComponent(libraryId)}/metadata/cataloguing-queue/${encodeURIComponent(batchId)}`, signal ? {signal} : {});
  }

  async getLibraryMetadataRecovery(
    libraryId: string,
    fileIds: string[],
    signal?: AbortSignal,
  ): Promise<MetadataRecoveryItem[]> {
    if (fileIds.length === 0 || fileIds.length > 100 || new Set(fileIds).size !== fileIds.length) {
      throw new ApiError(400, "invalid_request");
    }
    const query = new URLSearchParams({ fileIds: fileIds.join(",") });
    return (await this.request<{ items: MetadataRecoveryItem[] }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/metadata/suggestion-recovery?${query.toString()}`,
      signal ? { signal } : {},
    )).items;
  }

  async recoverLibraryMetadata(
    libraryId: string,
    items: MetadataRecoveryInput[],
  ): Promise<MetadataRecoveryResult[]> {
    if (items.length === 0 || items.length > 100 || new Set(items.map((item) => item.fileId)).size !== items.length) {
      throw new ApiError(400, "invalid_request");
    }
    return (await this.#jsonBody<{ results: MetadataRecoveryResult[] }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/metadata/suggestion-recovery`,
      "POST",
      { items },
    )).results;
  }

  async getLatestLibraryMetadataSuggestionJob(
    libraryId: string,
    fileId: string,
    signal?: AbortSignal,
  ): Promise<DerivedMetadataJob | null> {
    return (await this.request<{ job: DerivedMetadataJob | null }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/holdings/${encodeURIComponent(fileId)}/metadata/suggestion-jobs/latest`,
      signal ? { signal } : {},
    )).job;
  }

  async getLatestLibraryMetadataSuggestionStates(
    libraryId: string,
    fileIds: string[],
    signal?: AbortSignal,
    view?: "activity",
  ): Promise<MetadataCataloguingSummary[]> {
    // Both catalogue discovery and active-job polling can exceed one page.
    // Match the server's 100-resource authorization bound without request fan-out.
    const ids = [...new Set(fileIds)];
    const states: MetadataCataloguingSummary[] = [];
    signal?.throwIfAborted();
    for (let offset = 0; offset < ids.length; offset += 100) {
      signal?.throwIfAborted();
      const query = new URLSearchParams({ fileIds: ids.slice(offset, offset + 100).join(",") });
      const read = () => this.request<{ states: MetadataCataloguingSummary[] }>(
        `/api/libraries/${encodeURIComponent(libraryId)}/metadata/suggestion-states?${query.toString()}`,
        signal ? { signal } : {},
      );
      // Keep normal reads compatible with older servers. Only an activity list can omit removed holdings.
      const page = await read().catch(error => {
        if (view !== "activity" || !(error instanceof ApiError) || error.status !== 404) throw error;
        signal?.throwIfAborted();
        query.set("view", "activity");
        return read();
      });
      signal?.throwIfAborted();
      states.push(...page.states);
    }
    return states;
  }

  async getLibraryMetadataSuggestionJob(
    libraryId: string,
    fileId: string,
    jobId: string,
    signal?: AbortSignal,
  ): Promise<DerivedMetadataJob> {
    return (await this.request<{ job: DerivedMetadataJob }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/holdings/${encodeURIComponent(fileId)}/metadata/suggestion-jobs/${encodeURIComponent(jobId)}`,
      signal ? { signal } : {},
    )).job;
  }

  async getLibraryMetadataSuggestions(
    libraryId: string,
    fileId: string,
    signal?: AbortSignal,
  ): Promise<MetadataSuggestionRun | null> {
    const response = await this.request<MetadataSuggestionResponse | MetadataSuggestionRun>(
      `/api/libraries/${encodeURIComponent(libraryId)}/holdings/${encodeURIComponent(fileId)}/metadata/suggestions`,
      signal ? { signal } : {},
    );
    return "run" in response ? response.run : response;
  }

  acceptLibraryMetadataSuggestions(
    libraryId: string,
    fileId: string,
    runId: string,
    input: MetadataSuggestionAcceptInput,
  ): Promise<MetadataSuggestionAcceptResponse> {
    return this.#jsonBody<MetadataSuggestionAcceptResponse>(
      `/api/libraries/${encodeURIComponent(libraryId)}/holdings/${encodeURIComponent(fileId)}/metadata/suggestions/${encodeURIComponent(runId)}/accept`,
      "POST",
      input,
    );
  }

  async listLibraryAuthorities(libraryId: string, type: AuthorityType, signal?: AbortSignal): Promise<LibraryAuthority[]> {
    return (await this.request<{ authorities: LibraryAuthority[] }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/authorities?type=${encodeURIComponent(type)}`,
      signal ? { signal } : {},
    )).authorities;
  }

  async createLibraryAuthority(
    libraryId: string,
    input: { type: AuthorityType; canonicalLabel: string; aliases: string[] },
  ): Promise<LibraryAuthority> {
    return (await this.#jsonBody<{ authority: LibraryAuthority }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/authorities`,
      "POST",
      input,
    )).authority;
  }

  async createLibraryDownload(
    libraryId: string,
    fileId: string,
    disposition: "attachment" | "inline" = "attachment",
  ): Promise<DownloadAuthorization> {
    const query = new URLSearchParams({ disposition });
    return (await this.request<{ download: DownloadAuthorization }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/holdings/${encodeURIComponent(fileId)}/download?${query.toString()}`,
    )).download;
  }

  recycleLibraryHolding(libraryId: string, fileId: string, version: string): Promise<void> {
    return this.request<void>(
      `/api/libraries/${encodeURIComponent(libraryId)}/holdings/${encodeURIComponent(fileId)}/recycle`,
      jsonRequest("POST", { version }),
    );
  }

  async listLibraryRecycle(libraryId: string, signal?: AbortSignal): Promise<LibraryRecycleFile[]> {
    return (await this.request<{ files: LibraryRecycleFile[] }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/recycle`,
      signal ? { signal } : {},
    )).files;
  }

  restoreLibraryHolding(libraryId: string, fileId: string, version: string): Promise<void> {
    return this.request<void>(
      `/api/libraries/${encodeURIComponent(libraryId)}/recycle/${encodeURIComponent(fileId)}/restore`,
      jsonRequest("POST", { version }),
    );
  }

  async submitLibraryContribution(libraryId: string, artifactId: string): Promise<LibraryContribution> {
    return (await this.#jsonBody<{ contribution: LibraryContribution }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/contributions`,
      "POST",
      { artifactId },
    )).contribution;
  }

  contributionEvidence(libraryId:string, contributionId:string):Promise<ContributionEvidence> {
    return this.request(`/api/libraries/${encodeURIComponent(libraryId)}/contributions/${encodeURIComponent(contributionId)}/evidence`);
  }

  async listLibraryContributions(libraryId: string): Promise<LibraryContribution[]> {
    return (await this.request<{ contributions: LibraryContribution[] }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/contributions`,
    )).contributions;
  }

  async listMyLibraryContributions(libraryId: string): Promise<LibraryContribution[]> {
    return (await this.request<{ contributions: LibraryContribution[] }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/contributions/mine`,
    )).contributions;
  }

  async reviewLibraryContribution(
    libraryId: string,
    contributionId: string,
    decision: "approve" | "reject",
  ): Promise<LibraryContribution> {
    return (await this.#action<{ contribution: LibraryContribution }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/contributions/${encodeURIComponent(contributionId)}/${decision}`,
      "POST",
    )).contribution;
  }

  async withdrawLibraryContribution(libraryId: string, contributionId: string): Promise<LibraryContribution> {
    return (await this.#action<{ contribution: LibraryContribution }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/contributions/${encodeURIComponent(contributionId)}/withdraw`,
      "POST",
    )).contribution;
  }

  async createContributionDownload(
    libraryId: string,
    contributionId: string,
    disposition: "attachment" | "inline" = "attachment",
  ): Promise<DownloadAuthorization> {
    const query = new URLSearchParams({ disposition });
    return (await this.request<{ download: DownloadAuthorization }>(
      `/api/libraries/${encodeURIComponent(libraryId)}/contributions/${encodeURIComponent(contributionId)}/download?${query.toString()}`,
    )).download;
  }

  setFileFavorite(fileId: string, favorite: boolean): Promise<void> {
    return this.#action<void>(
      `/api/favorites/files/${encodeURIComponent(fileId)}`,
      favorite ? "PUT" : "DELETE",
    );
  }

  setFolderFavorite(folderId: string, favorite: boolean): Promise<void> {
    return this.#action<void>(
      `/api/favorites/folders/${encodeURIComponent(folderId)}`,
      favorite ? "PUT" : "DELETE",
    );
  }

  async createFolder(name: string, parentId: string | null): Promise<FolderEntry> {
    const response = await this.#jsonBody<{ folder: FolderEntry }>("/api/drive/folders", "POST", { name, parentId });
    return response.folder;
  }

  async updateFolder(folderId: string, update: { name?: string; parentId?: string | null }): Promise<FolderEntry> {
    const response = await this.#jsonBody<{ folder: FolderEntry }>(
      `/api/drive/folders/${encodeURIComponent(folderId)}`,
      "PATCH",
      update,
    );
    return response.folder;
  }

  deleteFolder(folderId: string): Promise<void> {
    return this.request<void>(`/api/drive/folders/${encodeURIComponent(folderId)}`, { method: "DELETE" });
  }

  permanentlyDeleteFolder(folderId: string, version: string): Promise<void> {
    return this.request<void>(`/api/drive/folders/${encodeURIComponent(folderId)}/permanent`, jsonRequest("DELETE", { version }));
  }

  restoreFolder(folderId: string): Promise<FolderEntry> {
    return this.#action<{ folder: FolderEntry }>(
      `/api/drive/folders/${encodeURIComponent(folderId)}/restore`,
      "POST",
    ).then((response) => response.folder);
  }

  async createUpload(input: {
    folderId: string | null;
    displayName: string;
    mediaType: string;
    sizeBytes: number;
    checksum: { algorithm: "md5"; value: string };
    destination?: "research_inbox";
  }): Promise<{ file: FileEntry; transfer: MultipartTransfer }> {
    return this.#jsonBody("/api/drive/uploads", "POST", input);
  }

  renewUpload(fileId: string): Promise<UploadAuthorization> {
    return this.#action<{ upload: UploadAuthorization }>(
      `/api/drive/uploads/${encodeURIComponent(fileId)}/authorization`,
      "POST",
    ).then((response) => response.upload);
  }

  completeUpload(fileId: string): Promise<FileEntry> {
    return this.#action<{ file: FileEntry }>(
      `/api/drive/uploads/${encodeURIComponent(fileId)}/complete`,
      "POST",
    ).then((response) => response.file);
  }

  getUploadStatus(fileId: string): Promise<UploadTransfer> {
    return this.request<{ transfer: UploadTransfer }>(
      `/api/drive/uploads/${encodeURIComponent(fileId)}/status`,
    ).then((response) => response.transfer);
  }

  authorizeUploadPart(
    fileId: string,
    partNumber: number,
    input: { version: string; sizeBytes: number; contentMd5: string },
  ): Promise<MultipartPartAuthorization> {
    return this.#jsonBody<{ authorization: MultipartPartAuthorization }>(
      `/api/drive/uploads/${encodeURIComponent(fileId)}/parts/${partNumber}/authorization`,
      "POST",
      input,
    ).then((response) => response.authorization);
  }

  pauseUpload(fileId: string, version: string): Promise<MultipartTransfer> {
    return this.#jsonBody<{ transfer: MultipartTransfer }>(
      `/api/drive/uploads/${encodeURIComponent(fileId)}/pause`,
      "POST",
      { version },
    ).then((response) => response.transfer);
  }

  resumeUpload(fileId: string, version: string): Promise<MultipartTransfer> {
    return this.#jsonBody<{ transfer: MultipartTransfer }>(
      `/api/drive/uploads/${encodeURIComponent(fileId)}/resume`,
      "POST",
      { version },
    ).then((response) => response.transfer);
  }

  completeMultipartUpload(fileId: string, version: string): Promise<FileEntry> {
    return this.#jsonBody<{ file: FileEntry }>(
      `/api/drive/uploads/${encodeURIComponent(fileId)}/multipart/complete`,
      "POST",
      { version },
    ).then((response) => response.file);
  }

  abandonMultipartUpload(fileId: string, version: string): Promise<void> {
    return this.request<void>(`/api/drive/uploads/${encodeURIComponent(fileId)}/multipart`, jsonRequest("DELETE", { version }));
  }

  abandonLegacyUpload(fileId: string): Promise<void> {
    return this.request<void>(`/api/drive/uploads/${encodeURIComponent(fileId)}/legacy`, { method: "DELETE" });
  }

  async createDownload(fileId: string, disposition: "attachment" | "inline" = "attachment"): Promise<DownloadAuthorization> {
    const response = await this.request<{ download: DownloadAuthorization }>(
      `/api/drive/files/${encodeURIComponent(fileId)}/download?disposition=${disposition}`,
    );
    return response.download;
  }

  async updateFile(fileId: string, update: { displayName?: string; folderId?: string | null }): Promise<FileEntry> {
    const response = await this.#jsonBody<{ file: FileEntry }>(
      `/api/drive/files/${encodeURIComponent(fileId)}`,
      "PATCH",
      update,
    );
    return response.file;
  }

  deleteFile(fileId: string): Promise<void> {
    return this.request<void>(`/api/drive/files/${encodeURIComponent(fileId)}`, { method: "DELETE" });
  }

  restoreFile(fileId: string): Promise<FileEntry> {
    return this.#action<{ file: FileEntry }>(
      `/api/drive/files/${encodeURIComponent(fileId)}/restore`,
      "POST",
    ).then((response) => response.file);
  }

  detachRecycledFile(fileId: string, version: string): Promise<void> {
    return this.request<void>(`/api/drive/files/${encodeURIComponent(fileId)}/recycled-attachment`, jsonRequest("DELETE", { version }));
  }

  permanentlyDeleteFile(fileId: string, version: string): Promise<void> {
    return this.request<void>(`/api/drive/files/${encodeURIComponent(fileId)}/permanent`, jsonRequest("DELETE", { version }));
  }

  permanentlyDeleteLibraryHolding(libraryId: string, fileId: string, version: string): Promise<void> {
    return this.request<void>(
      `/api/libraries/${encodeURIComponent(libraryId)}/recycle/${encodeURIComponent(fileId)}/permanent`,
      jsonRequest("DELETE", { version }),
    );
  }
}

function drivePath(resource: "entries" | "uploads", folderId: string | null): string {
  return folderId === null
    ? `/api/drive/${resource}`
    : `/api/drive/${resource}?folderId=${encodeURIComponent(folderId)}`;
}
