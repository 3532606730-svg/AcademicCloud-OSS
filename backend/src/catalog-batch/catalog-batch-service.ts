import { linkTableJournal } from "./table-journal.js";
import { catalogSnapshot, catalogSnapshotVersion, recordCatalogChange } from "./change-record.js";
import { libraryAccess } from "../library/access.js";
import type { CatalogTableRow, CatalogTablePreview } from "../contracts/catalogue.js";
import type { CatalogFieldDiff, CatalogPreviewCategory, CatalogCollisionStatus, CatalogRenameStatus, CatalogPreviewItem, CatalogPreview, CatalogApplySelection, CatalogApplyResult } from "../contracts/catalogue.js";
export type { CatalogPreviewCategory, CatalogCollisionStatus, CatalogRenameStatus, CatalogPreviewWarning, CatalogPreviewItem, CatalogPreview, CatalogApplySelection, CatalogApplyResult } from "../contracts/catalogue.js";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import {
  CATALOG_BATCH_SCHEMA_VERSION,
  CATALOG_EXPORT_REQUEST_SCHEMA_VERSION,
  CATALOG_FILENAME_POLICY_VERSION,
  canonicalCatalogJson,
  type CatalogBatchManifest,
  type CatalogExportRequest,
  type CatalogSourceIdentity,
} from "@academiccloud/compute-contracts";

import type { AuthenticatedAccount } from "../auth/auth-service.js";
import {
  changedBibliographicFields,
  type BibliographicFieldName,
  type BibliographicProfile,
  type BibliographicProfileInput,
  type BibliographicFieldAuthority,
} from "../bibliography/bibliography.js";
import type { StoredFile } from "../drive/file.js";
import { isSelectedHoldings, MAX_SELECTED_HOLDINGS, sourceMatchesFile, type SelectedHolding } from "../drive/document-source.js";
import { objectMatchesFile, readSuggestionBibliography, sourceMatches } from "../suggestions/suggestion-evidence.js";
import { catalogSourceIdentity, sameCatalogSourceIdentity, sameStoredContent } from "../drive/source-identity.js";
import type { Library, LibraryHolding } from "../library/library.js";
import { MATERIAL_TYPES, type MaterialType, type CanonicalMetadata, type CanonicalMetadataInput } from "../metadata/metadata.js";
import type { Persistence, RepositorySet } from "../persistence/contracts.js";
import type { StorageAdapter, StorageObjectMetadata } from "../storage/storage-adapter.js";
import { recordAuditEvent } from "../audit/audit-service.js";
import {
  CATALOG_PATCH_FIELDS, catalogFieldValue, patchBibliography,
  CatalogContractError,
  MAX_CATALOG_BATCH_RESOURCES,
  MAX_CATALOG_RESULTS_BYTES,
  parseCatalogResultsDocument,
  type CatalogResultsDocument,
  type ImportedCatalogResult,
} from "./contracts.js";
import { catalogBibliographyInput as bibliographyInput, catalogMetadataInput as metadataInput, compileCatalogBibliography, type CatalogMetadataDraft } from "./catalog-plan.js";
import type { CatalogBatchHistoryPage, CatalogBatchHistoryRow, CatalogUndoResult } from "./history.js";
import {
  CATALOG_INTERNAL_SOURCE_EXCLUSIONS,
  findCatalogInternalSourceExclusion,
  type CatalogInternalSourceExclusion,
} from "./internal-resource-exclusions.js";

const PDF_MEDIA_TYPE = "application/pdf";
// Concurrent object metadata reads, not a limit on the number of approvals.
const SOURCE_CHECK_WINDOW = 16;
const EXPORT_CAPABILITY_BYTES = 32;
const EXPORT_CAPABILITY_MILLISECONDS = 24 * 60 * 60 * 1_000;
const MAX_ACTIVE_EXPORT_CAPABILITIES = 8;
const SOURCE_AUTHORIZATION_SECONDS = 15 * 60;
export const CATALOG_PLAN_TTL_MILLISECONDS = 30 * 60 * 1_000;
export const MAX_ACTIVE_CATALOG_PLANS = 4;
export const MAX_CATALOG_PLAN_MEMORY_BYTES = 32 * 1024 * 1024;

export type CatalogBatchErrorCode = "invalid_input" | "not_found" | "stale" | "conflict" | "storage_unavailable" | "plan_expired" | "plan_too_large";

export class CatalogBatchError extends Error {
  constructor(readonly code: CatalogBatchErrorCode, options?: ErrorOptions) {
    super(code, options);
    this.name = "CatalogBatchError";
  }
}

interface ExportCapability {
  batchId: string;
  libraryId: string;
  actorAccountId: string;
  tokenDigest: string;
  expiresAt: Date;
  resources: ReadonlyMap<string, CatalogSourceIdentity>;
}

interface PlannedItem {
  public: CatalogPreviewItem;
  library: Library | null;
  holding: LibraryHolding | null;
  file: StoredFile | null;
  currentMetadata: CanonicalMetadata | null;
  currentBibliography: BibliographicProfile | null;
  nextMetadata: CatalogMetadataDraft | null;
  nextBibliography: BibliographicProfileInput | null;
  snapshotVersion?: string;
  tableSourceId?: string;
  tableJournal?: string;
  suggestion?: { runId: string; sourceId: string; status: "ready" | "ambiguous" };
}

interface StoredCatalogPlan {
  table: boolean;
  actorId: string;
  libraryId: string;
  expiresAt: Date;
  memoryBytes: number;
  items: ReadonlyMap<string, PlannedItem>;
  completed: Map<string, { result: CatalogApplyResult; materialType: MaterialType | undefined }>;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function safeEqualDigest(expected: string, token: string): boolean {
  const actual = sha256(token);
  return expected.length === actual.length && timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}

function storageMatches(file: StoredFile, metadata: StorageObjectMetadata | null): boolean {
  if (!metadata || file.sizeBytes === null || metadata.sizeBytes !== file.sizeBytes) return false;
  if (metadata.mediaType && file.mediaType && metadata.mediaType.toLowerCase() !== file.mediaType.toLowerCase()) return false;
  return metadata.checksum === null || file.checksum === null || metadata.checksumAlgorithm !== file.checksumAlgorithm
    || metadata.checksum === file.checksum;
}

function changedLegacyFields(left: CanonicalMetadataInput | null, right: CatalogMetadataDraft): BibliographicFieldName[] {
  const fields: Array<[BibliographicFieldName, unknown, unknown]> = [
    ["canonicalTitle", left?.canonicalTitle, right.canonicalTitle],
    ["subtitle", left?.subtitle, right.subtitle],
    ["alternativeTitles", left?.alternativeTitles ?? [], right.alternativeTitles],
    ["dateStatement", left?.dateStatement, right.dateStatement],
    ["identifiers", left?.identifiers ?? [], right.identifiers],
  ];
  return fields.filter(([, before, after]) => canonicalCatalogJson(before) !== canonicalCatalogJson(after)).map(([name]) => name);
}

function changedMetadataLabels(left: CanonicalMetadataInput | null, right: CatalogMetadataDraft): string[] {
  const names: string[] = [...changedLegacyFields(left, right)];
  if (left?.materialType !== right.materialType) names.unshift("materialType");
  if (canonicalCatalogJson(left?.typeFields ?? {}) !== canonicalCatalogJson(right.typeFields)) names.push("typeFields");
  return names;
}

function changedBibliographyLabels(left: BibliographicProfile | null, right: BibliographicProfileInput): string[] {
  const before = bibliographyInput(left);
  const labels: string[] = [];
  for (const key of ["materialClass", "contributors", "publication", "series", "volume", "language", "carrierEdition", "sourceEdition"] as const) {
    if (canonicalCatalogJson(before?.[key]) !== canonicalCatalogJson(right[key])) labels.push(key);
  }
  return labels;
}

function hasRequiredAcknowledgements(item: CatalogPreviewItem, selection: CatalogApplySelection): boolean {
  const required = item.requiresAcknowledgement;
  return (!required.humanConflict || selection.acknowledgeHumanConflict === true)
    && (!required.clear || selection.acknowledgeClear === true)
    && (!required.evidence || selection.acknowledgeEvidence === true);
}

function hasExpectedTypeChoice(planned: PlannedItem, selection: CatalogApplySelection): boolean {
  const needsType = Boolean(planned.suggestion && planned.nextMetadata?.materialType === null);
  return needsType === (selection.materialType !== undefined);
}

function publicCounts(items: CatalogPreviewItem[]): CatalogPreview["counts"] {
  const counts = { AUTO: 0, REVIEW: 0, UNKNOWN: 0, EXCLUDED: 0, STALE: 0, COLLISION: 0, UNCHANGED: 0 };
  for (const item of items) counts[item.category.toUpperCase() as keyof typeof counts] += 1;
  return counts;
}

function currentSuggestion(repositories: RepositorySet, holding: LibraryHolding, file: StoredFile, domain: string) {
  const run = repositories.suggestions.findLatestRun(domain, holding.libraryId, file.id);
  const job = repositories.derivedJobs.findLatest("metadata_suggestion", holding.libraryId, file.id);
  if (!run || run.recordId !== holding.recordId || !sourceMatches(run, file)
    || run.status !== "ready" && run.status !== "ambiguous"
    || job && (job.state !== "succeeded" || job.resultRef !== run.id || job.inputVersion !== run.sourceFingerprint.value)) {
    throw new CatalogBatchError("stale");
  }
  return { ...run, status: run.status };
}

export class CatalogBatchService {
  readonly #persistence: Persistence;
  readonly #storage: StorageAdapter;
  readonly #coreBaseUrl: string;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #createToken: () => string;
  readonly #excludedCatalogSources: readonly CatalogInternalSourceExclusion[];
  readonly #capabilities = new Map<string, ExportCapability>();
  readonly #plans = new Map<string, StoredCatalogPlan>();

  constructor(options: {
    persistence: Persistence;
    storage: StorageAdapter;
    coreBaseUrl: string;
    now?: () => Date;
    createId?: () => string;
    createToken?: () => string;
    excludedCatalogSources?: readonly CatalogInternalSourceExclusion[];
  }) {
    this.#persistence = options.persistence;
    this.#storage = options.storage;
    this.#coreBaseUrl = options.coreBaseUrl.replace(/\/$/u, "");
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? randomUUID;
    this.#createToken = options.createToken ?? (() => randomBytes(EXPORT_CAPABILITY_BYTES).toString("base64url"));
    this.#excludedCatalogSources = options.excludedCatalogSources ?? CATALOG_INTERNAL_SOURCE_EXCLUSIONS;
  }

  async prepareExport(actor: AuthenticatedAccount, libraryId: string, fileIds: unknown): Promise<CatalogExportRequest> {
    const ids = this.#parseIds(fileIds);
    const snapshot = this.#persistence.runInTransaction((repositories) => {
      const library = this.#requireOwnerManager(actor, libraryId, repositories);
      return ids.map((resourceId) => {
        const holding = repositories.libraries.findHoldingByFile(library.id, resourceId);
        const file = holding ? repositories.files.findByDomainId(library.ownerDomainId, resourceId) : null;
        if (!holding || !file || file.state !== "active" || file.mediaType?.toLowerCase() !== PDF_MEDIA_TYPE || file.sizeBytes === null) {
          throw new CatalogBatchError("not_found");
        }
        return { holding, file, identity: catalogSourceIdentity(file) };
      });
    });
    const eligibleSnapshot = snapshot.filter((item) => !findCatalogInternalSourceExclusion(
      item.file.id,
      item.identity,
      this.#excludedCatalogSources,
    ));
    if (eligibleSnapshot.length < 1) throw new CatalogBatchError("invalid_input");
    for (const item of eligibleSnapshot) {
      let metadata: StorageObjectMetadata | null;
      try {
        metadata = await this.#storage.statObject(item.file.objectKey);
      } catch (error: unknown) {
        throw new CatalogBatchError("storage_unavailable", { cause: error });
      }
      if (!storageMatches(item.file, metadata)) throw new CatalogBatchError("stale");
    }
    const createdAt = this.#now();
    const batchId = this.#createId();
    const resources = eligibleSnapshot
      .map(({ file, identity }) => ({
        resourceId: file.id,
        sourceIdentity: identity,
        currentFilename: file.displayName,
        mediaType: PDF_MEDIA_TYPE as "application/pdf",
        sizeBytes: file.sizeBytes!,
        pageCount: null,
        evidenceFile: `resources/${file.id}.json`,
      }))
      .sort((left, right) => left.resourceId.localeCompare(right.resourceId, "en"));
    const manifest: CatalogBatchManifest = {
      schemaVersion: CATALOG_BATCH_SCHEMA_VERSION,
      batchId,
      createdAt: createdAt.toISOString(),
      namingPolicyVersion: CATALOG_FILENAME_POLICY_VERSION,
      evidencePolicy: {
        firstPages: 15,
        lastPages: 5,
        maxPages: 20,
        maxCharactersPerPage: 16_384,
        maxCharactersPerResource: 262_144,
        selectiveOcr: true,
        includesSourceBytes: false,
      },
      resources,
    };
    const token = this.#createToken();
    const expiresAt = new Date(createdAt.getTime() + EXPORT_CAPABILITY_MILLISECONDS);
    this.#pruneCapabilities(createdAt);
    if (this.#capabilities.size >= MAX_ACTIVE_EXPORT_CAPABILITIES) {
      const oldest = [...this.#capabilities.values()].sort((left, right) => left.expiresAt.getTime() - right.expiresAt.getTime())[0];
      if (oldest) this.#capabilities.delete(oldest.batchId);
    }
    this.#capabilities.set(batchId, {
      batchId,
      libraryId,
      actorAccountId: actor.id,
      tokenDigest: sha256(token),
      expiresAt,
      resources: new Map(resources.map((entry) => [entry.resourceId, entry.sourceIdentity])),
    });
    return {
      schemaVersion: CATALOG_EXPORT_REQUEST_SCHEMA_VERSION,
      manifest,
      sourceManifestSha256: sha256(canonicalCatalogJson(manifest)),
      sourceAccess: { coreBaseUrl: this.#coreBaseUrl, capabilityToken: token, expiresAt: expiresAt.toISOString() },
    };
  }

  async authorizeExportSource(batchId: string, resourceId: string, token: string) {
    const now = this.#now();
    this.#pruneCapabilities(now);
    const capability = this.#capabilities.get(batchId);
    const expected = capability?.resources.get(resourceId);
    if (!capability || !expected || capability.expiresAt <= now || !safeEqualDigest(capability.tokenDigest, token)) {
      throw new CatalogBatchError("not_found");
    }
    const file = this.#persistence.runInTransaction((repositories) => {
      const access = libraryAccess(repositories, capability.libraryId, { id: capability.actorAccountId, role: "owner" });
      const holding = repositories.libraries.findHoldingByFile(capability.libraryId, resourceId);
      const current = access && holding ? repositories.files.findByDomainId(access.library.ownerDomainId, resourceId) : null;
      if (!access?.canCatalogue
        || !current || current.state !== "active" || !sameCatalogSourceIdentity(expected, catalogSourceIdentity(current))) {
        throw new CatalogBatchError("stale");
      }
      return current;
    });
    let metadata: StorageObjectMetadata | null;
    try {
      metadata = await this.#storage.statObject(file.objectKey);
    } catch (error: unknown) {
      throw new CatalogBatchError("storage_unavailable", { cause: error });
    }
    if (!storageMatches(file, metadata)) throw new CatalogBatchError("stale");
    try {
      const source = await this.#storage.createDownloadAuthorization({
        objectKey: file.objectKey,
        downloadFilename: "academiccloud-catalog-source.pdf",
        disposition: "inline",
        expiresInSeconds: SOURCE_AUTHORIZATION_SECONDS,
      });
      return {
        method: "GET" as const,
        url: source.url,
        expiresAt: source.expiresAt.toISOString(),
        sizeBytes: file.sizeBytes,
        mediaType: PDF_MEDIA_TYPE as "application/pdf",
      };
    } catch (error: unknown) {
      throw new CatalogBatchError("storage_unavailable", { cause: error });
    }
  }

  preview(actor: AuthenticatedAccount, libraryId: string, value: unknown): CatalogPreview {
    this.#requireOwnerManager(actor, libraryId, this.#persistence.repositories);
    const document = this.#parseDocument(value);
    const plans = this.#persistence.runInTransaction((repositories) => this.#previewInRepositories(actor, libraryId, document, repositories));
    return this.#storePlan(actor, libraryId, document.batchId, sha256(canonicalCatalogJson(document)), plans);
  }

  /** Direct review uses the exact stored proposal. No source capability or externally supplied bibliography is needed. */
  previewSuggestions(actor: AuthenticatedAccount, libraryId: string, selected: SelectedHolding[]): CatalogPreview {
    this.#requireOwnerManager(actor, libraryId, this.#persistence.repositories);
    if (!Array.isArray(selected) || !selected.length || selected.length > MAX_CATALOG_BATCH_RESOURCES)
      throw new CatalogBatchError("invalid_input");
    for (let i = 0; i < selected.length; i += MAX_SELECTED_HOLDINGS) {
      if (!isSelectedHoldings(selected.slice(i, i + MAX_SELECTED_HOLDINGS))) throw new CatalogBatchError("invalid_input");
    }
    this.#parseIds(selected.map(item => item.resourceId));
    const batchId = this.#createId();
    const plans = this.#persistence.runInTransaction(repositories => {
      const library = this.#requireOwnerManager(actor, libraryId, repositories);
      const review = ({resourceId, artifactId, artifactVersionId, sourceId}: SelectedHolding) => {
        const holding = repositories.libraries.findHoldingByFile(libraryId, resourceId);
        const file = holding && repositories.files.findByDomainId(library.ownerDomainId, resourceId);
        if (!holding || file?.state !== "active" || file.mediaType?.toLowerCase() !== PDF_MEDIA_TYPE) throw new CatalogBatchError("not_found");
        const source = repositories.files.findCurrentDocumentSource(resourceId);
        if (holding.artifactId !== artifactId || holding.versionId !== artifactVersionId || !sourceId ||
          source?.sourceId !== sourceId || !sourceMatchesFile(source, file)) throw new CatalogBatchError("stale");
        const run = currentSuggestion(repositories, holding, file, library.ownerDomainId);
        const proposal = readSuggestionBibliography(run, repositories);
        if (!proposal?.canonical) throw new CatalogBatchError("stale");
        const canonical = { ...proposal.canonical };
        const set: Record<string, unknown> = {};
        for (const field of CATALOG_PATCH_FIELDS) {
          const value = catalogFieldValue(canonical, field);
          if (value == null || Array.isArray(value) && !value.length || field === "materialClass" && value === "unknown") continue;
          set[field] = value;
        }
        const sourceIdentity = catalogSourceIdentity(file);
        const pages = [...new Set(proposal.fields.flatMap(field => field.sourcePageIndex === null ? [] : [field.sourcePageIndex - 1]))].sort((a,b) => a - b);
        if (pages.some(page => run.window.pageCount === null || page >= run.window.pageCount || !run.window.pageIndices.includes(page + 1)))
          throw new CatalogBatchError("stale");
        const result: ImportedCatalogResult = {
          resourceId, sourceIdentity, disposition: "review", confidence: proposal.overallConfidence, notes: null,
          bibliographic: patchBibliography({ set, clear: [], filenameStyle: "preserve_original" }),
          evidence: { origin: "library", executionState: "ready", state: "unverified", pages, notes: null, warnings: proposal.warnings },
        };
        const plan = this.#planItem(library, { batchId }, result, repositories,
          { sourceIdentity, currentFilename: file.displayName, pageCount: run.window.pageCount }, { holding, file });
        plan.suggestion = { runId: run.id, sourceId, status: run.status };
        for (const field of plan.public.fields) {
          const key = field.field === "materialType" ? "materialClass" : field.field;
          const citations = proposal.fields.filter(entry => entry.fieldName === key || key === "contributors" && entry.fieldName.startsWith("contributor."));
          if (citations.length) field.sourcePages = [...new Set(citations.flatMap(entry => entry.sourcePageIndex === null ? [] : [entry.sourcePageIndex]))];
        }
        return plan;
      };
      return selected.map((entry, index): PlannedItem => {
        try { return review(entry); }
        catch (error) {
          // The client accounts for every selected ID. Keep a non-writable
          // placeholder without disclosing any facts about inaccessible files.
          const stale = error instanceof CatalogBatchError && error.code === "stale";
          const unavailable = error instanceof CatalogBatchError && error.code === "not_found";
          if (selected.length === 1 || !(stale || unavailable || error instanceof CatalogContractError)) throw error;
          const { resourceId } = entry;
          const notes = stale ? "文献版本或编目建议已变化，请刷新后重新核对这一项。"
            : unavailable ? "目前无法读取这份 PDF，请检查资料范围和访问权限。"
            : "这条建议的字段格式不完整，请核对后单独处理。";
          return {
            public: {
              resourceId, currentFilename: "#" + (index + 1), proposedFilename: null, canonicalTitle: null,
              responsibility: null, year: null, materialClass: null, disposition: "unknown", confidence: 0,
              notes, identityMatch: false, collisionStatus: "none", renameStatus: "no_rename",
              metadataChanges: [], warnings: [], category: stale ? "stale" : "unknown",
              previewVersion: createHash("sha256").update(canonicalCatalogJson([batchId, resourceId, "unavailable"])).digest("base64url"),
              fields: [], evidence: { origin: "library", executionState: "unknown", state: "insufficient", pages: [], notes: null },
              requiresAcknowledgement: { humanConflict: false, clear: false, evidence: true },
            },
            library, holding: null, file: null, currentMetadata: null, currentBibliography: null, nextMetadata: null, nextBibliography: null,
          };
        }
      });
    });
    return this.#storePlan(actor, libraryId, batchId, sha256(canonicalCatalogJson(plans.map(item => item.public.previewVersion))), plans);
  }

  previewTable(actor: AuthenticatedAccount, libraryId: string, rows: CatalogTableRow[]): CatalogTablePreview {
    this.#requireOwnerManager(actor, libraryId, this.#persistence.repositories);
    if (!Array.isArray(rows) || !rows.length || rows.length > MAX_CATALOG_BATCH_RESOURCES ||
      rows.some(item => !Number.isSafeInteger(item?.row) || item.row < 1)) throw new CatalogBatchError("invalid_input");
    const skipped: CatalogTablePreview["skipped"] = [];
    const batchId = this.#createId();
    const plans: PlannedItem[] = [];
    const seen = new Set<string>();
    this.#persistence.runInTransaction(repositories => {
      const library = this.#requireOwnerManager(actor, libraryId, repositories);
      const domain = library.ownerDomainId;
      for (const entry of rows) {
        const { row, resourceId, filename, sourceId, title, author, publisher, year, materialType } = entry;
        if (Object.keys(entry).some(key => !["row","resourceId","filename","sourceId","title","author","publisher","year","kind","materialType",
          "translator","collator","journal","volume","issue","pages","originalIssue","doi","reviewNote","expectedBytes","sha256"].includes(key))
          || typeof resourceId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(resourceId) || seen.has(resourceId)
          || typeof filename !== "string" || !filename || typeof title !== "string" || !title.trim()
          || (sourceId !== null && typeof sourceId !== "string") || !MATERIAL_TYPES.includes(materialType)
          || [author, publisher, year, entry.kind, entry.translator, entry.collator, entry.journal, entry.volume,
            entry.issue, entry.pages, entry.originalIssue, entry.doi, entry.reviewNote].some(value => value !== undefined &&
              (typeof value !== "string" || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)))
          || (entry.journal?.length ?? 0) > 255 || (entry.issue?.length ?? 0) > 64 || (entry.pages?.length ?? 0) > 128
          || (entry.sha256 !== undefined && (typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/iu.test(entry.sha256)))
          || (entry.expectedBytes !== undefined && !Number.isSafeInteger(entry.expectedBytes))) {
          skipped.push({ row, reason: "invalid" });
          continue;
        }
        const holding = repositories.libraries.findHoldingByFile(libraryId, resourceId);
        const file = holding && repositories.files.findByDomainId(domain, resourceId);
        const source = file && repositories.files.findCurrentDocumentSource(resourceId);
        if (!holding || file?.state !== "active" || file.displayName !== filename || !sourceId ||
          source?.sourceId !== sourceId || !sourceMatchesFile(source, file)
          || (entry.expectedBytes !== undefined && entry.expectedBytes !== file.sizeBytes)
          || (entry.sha256 && file.checksum && file.checksumAlgorithm?.toLowerCase().replace("-", "") === "sha256"
            && (file.checksum.length === 64 ? file.checksum.toLowerCase() : Buffer.from(file.checksum, "base64").toString("hex")) !== entry.sha256.toLowerCase())) {
          skipped.push({ row, reason: "stale" });
          continue;
        }
        const authorities = repositories.bibliography.listFieldAuthorities(domain, holding.recordId);
        if (repositories.metadata.findMetadata(domain, holding.recordId) ||
          repositories.bibliography.findProfile(domain, holding.recordId) ||
          authorities.some(field => field.source === "human")) {
          skipped.push({ row, reason: "recorded" });
          continue;
        }
        const contributors = (["author", "translator", "collator"] as const).flatMap(role =>
          (entry[role] ?? "").split(/[、;；]/u).map(label => label.trim()).filter(Boolean).map(label => ({ label, role })));
        const set = { canonicalTitle: title.trim(), materialType,
          ...(entry.journal?.trim() && materialType === "article" ? { materialClass: "journal_article" } : {}),
          ...(entry.volume?.trim() ? { volume: entry.volume.trim() } : {}),
          ...(entry.doi?.trim() ? { identifiers: [{ scheme: "doi", value: entry.doi.trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, "") }] } : {}),
          ...(contributors.length ? { contributors } : {}),
          ...(publisher?.trim() ? { "publication.publisher": publisher.trim() } : {}),
          ...(year?.trim() ? { dateStatement: year.trim(), "publication.publicationDate": year.trim() } : {}) };
        let bibliographic;
        try { bibliographic = patchBibliography({ set, clear: [], filenameStyle: "preserve_original" }); }
        catch (error) {
          if (!(error instanceof CatalogContractError)) throw error;
          skipped.push({ row, reason: "invalid" });
          continue;
        }
        const sourceIdentity = catalogSourceIdentity(file);
        const plan = this.#planItem(library, { batchId }, {
          resourceId, sourceIdentity, disposition: "review", confidence: 0,
          notes: [entry.originalIssue, entry.reviewNote].filter(Boolean).join(" · ") || null, bibliographic,
        }, repositories, { sourceIdentity, currentFilename: filename, pageCount: null },
          { holding, file, unrecorded: { row: entry, authorities } });
        if (plan.public.category !== "review") {
          skipped.push({ row, reason: "invalid" });
          continue;
        }
        plan.tableSourceId = sourceId;
        seen.add(resourceId);
        plans.push(plan);
      }
    });
    return { skipped, preview: plans.length ? this.#storePlan(actor, libraryId, batchId,
      sha256(canonicalCatalogJson(plans.map(item => item.public.previewVersion))), plans) : null };
  }

  #storePlan(actor: AuthenticatedAccount, libraryId: string, batchId: string, documentDigest: string, plans: PlannedItem[]): CatalogPreview {
    const now = this.#now();
    this.#prunePlans(now);
    // Account conservatively for strings and object overhead as well as the
    // serialized values; both count and aggregate memory have hard bounds.
    const memoryBytes = Buffer.byteLength(JSON.stringify(plans), "utf8") * 4;
    if (memoryBytes > MAX_CATALOG_PLAN_MEMORY_BYTES) throw new CatalogBatchError("plan_too_large");
    const usedBytes = () => [...this.#plans.values()].reduce((sum, plan) => sum + plan.memoryBytes, 0);
    while (this.#plans.size >= MAX_ACTIVE_CATALOG_PLANS || usedBytes() + memoryBytes > MAX_CATALOG_PLAN_MEMORY_BYTES) {
      const oldest = this.#plans.keys().next().value;
      if (!oldest) break;
      this.#plans.delete(oldest);
    }
    const planId = randomBytes(32).toString("base64url");
    const expiresAt = new Date(now.getTime() + CATALOG_PLAN_TTL_MILLISECONDS);
    this.#plans.set(planId, {
      table: plans.length > 0 && plans.every(item => !!item.tableSourceId),
      actorId: actor.id, libraryId, expiresAt, memoryBytes,
      items: new Map(plans.map((entry) => [entry.public.resourceId, entry])), completed: new Map(),
    });
    // Do not hand callers mutable references to the authoritative cached plan.
    const items = structuredClone(plans.map((entry) => entry.public));
    return { batchId, documentDigest, planId,
      expiresAt: expiresAt.toISOString(), counts: publicCounts(items), items };
  }

  async apply(
    actor: AuthenticatedAccount,
    libraryId: string,
    planId: unknown,
    selections: unknown,
  ): Promise<CatalogApplyResult[]> {
    if (typeof planId !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(planId)) throw new CatalogBatchError("invalid_input");
    const selected = this.#parseSelections(selections);
    this.#prunePlans(this.#now());
    const plan = this.#plans.get(planId);
    this.#requireOwnerManager(actor, libraryId, this.#persistence.repositories);
    if (!plan) throw new CatalogBatchError("plan_expired");
    if (plan.actorId !== actor.id || plan.libraryId !== libraryId) throw new CatalogBatchError("not_found");
    const write = (selection: CatalogApplySelection, verified?: StorageObjectMetadata): CatalogApplyResult => this.#persistence.runInTransaction(repositories => {
      const library = this.#requireOwnerManager(actor, libraryId, repositories);
      const planned = plan.items.get(selection.resourceId);
      const item = planned?.public;
      if (!planned || !item || item.previewVersion !== selection.previewVersion) throw new CatalogBatchError("stale");
      // Undo can arrive from another client while source verification is in flight.
      if (repositories.catalogBatchHistory.batch(actor.id, libraryId, planId)?.stoppedAt) throw new CatalogBatchError("stale");
      const completed = plan.completed.get(selection.resourceId);
      if (completed) {
        if (completed.materialType !== selection.materialType) throw new CatalogBatchError("conflict");
        return { ...completed.result, replayed: true as const };
      }
      if (item.category === "stale") throw new CatalogBatchError("stale");
      if (item.category === "collision") return { resourceId: item.resourceId, status: "collision" as const, displayName: item.currentFilename };
      if (item.category === "unknown" || item.category === "excluded") throw new CatalogBatchError("invalid_input");
      if (!hasExpectedTypeChoice(planned, selection)) throw new CatalogBatchError("invalid_input");
      const holding = repositories.libraries.findHoldingByFile(libraryId, item.resourceId);
      const file = holding ? repositories.files.findByDomainId(library.ownerDomainId, item.resourceId) : null;
      if (!holding || !file || file.state !== "active") throw new CatalogBatchError("stale");
      const metadata = repositories.metadata.findMetadata(library.ownerDomainId, holding.recordId);
      const bibliography = repositories.bibliography.findProfile(library.ownerDomainId, holding.recordId);
      const authorities = repositories.bibliography.listFieldAuthorities(library.ownerDomainId, holding.recordId);
      const before = catalogSnapshot(holding,file,metadata,bibliography,authorities);
      if (planned.snapshotVersion !== before.version) {
        throw new CatalogBatchError("stale");
      }
      if (item.category === "unchanged") return { resourceId: item.resourceId, status: "unchanged" as const, displayName: item.currentFilename };
      if (!hasRequiredAcknowledgements(item, selection)) {
        return { resourceId: item.resourceId, status: "acknowledgement_required" as const, displayName: item.currentFilename };
      }
      if (item.renameStatus === "proposed" && item.proposedFilename) {
        const collision = repositories.files.findAvailableByDomainName(library.ownerDomainId, file.folderId, item.proposedFilename);
        if (collision && collision.id !== file.id) return { resourceId: item.resourceId, status: "collision" as const, displayName: file.displayName };
      }
      if (!planned.file || !planned.holding || !planned.library || !planned.nextMetadata || !planned.nextBibliography) {
        throw new CatalogBatchError("stale");
      }
      if (planned.tableSourceId) {
        const source = repositories.files.findCurrentDocumentSource(item.resourceId);
        if (source?.sourceId !== planned.tableSourceId || !sourceMatchesFile(source, file)
          || file.displayName !== item.currentFilename) throw new CatalogBatchError("stale");
      }
      const suggestion = planned.suggestion;
      if (suggestion) {
        // A different client can change the plan, source or record during a HEAD request.
        if (this.#plans.get(planId) !== plan || plan.expiresAt <= this.#now() ||
          !verified || verified.objectKey !== file.objectKey || !objectMatchesFile(verified, file)) {
          throw new CatalogBatchError("stale");
        }
        const source = repositories.files.findCurrentDocumentSource(item.resourceId);
        const latest = currentSuggestion(repositories, holding, file, library.ownerDomainId);
        if (source?.sourceId !== suggestion.sourceId || !sourceMatchesFile(source, file) ||
          latest.id !== suggestion.runId || latest.status !== suggestion.status) throw new CatalogBatchError("stale");
      }
      this.#applyPlan(actor, planned, repositories, selection.materialType);
      const appliedFile = repositories.files.findByDomainId(library.ownerDomainId, file.id)!;
      const changes = item.fields.filter(field => field.proposedAuthority === "human" || ["set","clear","conflict"].includes(field.operation))
        .map(field => ({field:field.field,before:field.currentValue ?? null,after:field.proposedValue ?? null}));
      if (selection.materialType) changes.push({ field: "materialType", before: null, after: selection.materialType });
      recordCatalogChange(repositories,actor.id,planId,library.ownerDomainId,holding,appliedFile,before,this.#now(),changes);
      if (planned.tableSourceId) {
        repositories.derivedJobs.stopQueuedCatalogue(actor.id, libraryId, file.id,
          catalogSourceIdentity(file).sourceFingerprint, this.#now());
      }
      if (suggestion) {
        if (!repositories.suggestions.updateStatus(library.ownerDomainId, suggestion.runId, suggestion.status, "accepted")) {
          throw new CatalogBatchError("conflict");
        }
        repositories.catalogBatchHistory.recordAcceptance(actor.id, libraryId, planId, item.resourceId, suggestion.runId, suggestion.status);
      }
      return {
        resourceId: item.resourceId,
        status: "applied" as const,
        displayName: item.renameStatus === "proposed" ? item.proposedFilename : item.currentFilename,
      };
    });
    const failure = (selection: CatalogApplySelection, error: unknown): CatalogApplyResult => {
      const code = error instanceof CatalogBatchError ? error.code : "conflict";
      return { resourceId: selection.resourceId, displayName: null,
        status: code === "stale" || code === "not_found" || code === "invalid_input" ? code : "conflict" };
    };
    const publish = (selection: CatalogApplySelection, result: CatalogApplyResult) => {
      if (!result.replayed && (result.status === "applied" || result.status === "unchanged")) {
        plan.completed.set(selection.resourceId, { result: { ...result }, materialType: selection.materialType });
      }
    };
    if (plan.table) {
      const results = this.#commitGroups(selected, write, failure);
      results.forEach((result, index) => publish(selected[index]!, result));
      return results;
    }
    const results: CatalogApplyResult[] = [];
    // Preserve input order and keep all storage waits outside SQLite transactions.
    // Manual imports have no object checks and keep their per-row commit behaviour.
    const needsCheck = (selection: CatalogApplySelection) => {
      const target = plan.items.get(selection.resourceId);
      if (!target?.suggestion || !target.file || plan.completed.has(selection.resourceId)
        || target.public.category !== "review" || target.public.previewVersion !== selection.previewVersion
        || !hasRequiredAcknowledgements(target.public, selection) || !hasExpectedTypeChoice(target, selection)) return null;
      return target.file.objectKey;
    };
    for (let start = 0; start < selected.length; start += SOURCE_CHECK_WINDOW) {
      const group = selected.slice(start, start + SOURCE_CHECK_WINDOW);
      const keys = group.map(needsCheck);
      if (!keys.some(Boolean)) {
        for (const selection of group) {
          try {
            const result = write(selection);
            publish(selection, result);
            results.push(result);
          } catch (error) { results.push(failure(selection, error)); }
        }
        continue;
      }
      try {
        const repositories = this.#persistence.repositories;
        this.#requireOwnerManager(actor, libraryId, repositories);
        if (this.#plans.get(planId) !== plan || plan.expiresAt <= this.#now() ||
          repositories.catalogBatchHistory.batch(actor.id, libraryId, planId)?.stoppedAt) throw new CatalogBatchError("stale");
      } catch (error) {
        results.push(...selected.slice(start).map(selection => failure(selection, error)));
        break;
      }
      const checks = await Promise.allSettled(keys.map(async key => key ? this.#storage.statObject(key) : null));
      const checked = group.map((selection, index) => ({ selection, check: checks[index]! }));
      const committed = this.#commitGroups(checked,
        ({selection, check}) => check.status === "rejected" ? failure(selection, check.reason) : write(selection, check.value ?? undefined),
        ({selection}, error) => failure(selection, error));
      committed.forEach((result, index) => publish(group[index]!, result));
      results.push(...committed);
    }
    return results;
  }

  // Each write already opens a transaction, which becomes a savepoint inside
  // the group. Never continue inside a failed group: SQLite RAISE(ROLLBACK)
  // can destroy the outer transaction as well as the failing savepoint.
  #commitGroups<T, R>(items: T[], write: (item: T) => R, failure: (item: T, error: unknown) => R): R[] {
    const size = 25;
    const results: R[] = [];
    for (let i = 0; i < items.length; i += size) {
      const group = items.slice(i, i + size);
      try {
        results.push(...this.#persistence.runInTransaction(() => group.map(write)));
      } catch {
        // No result escapes before COMMIT. Retry independently so a rejected
        // row or deferred constraint cannot discard its valid neighbours.
        for (const item of group) {
          try { results.push(write(item)); }
          catch (error) { results.push(failure(item, error)); }
        }
      }
    }
    return results;
  }

  history(actor: AuthenticatedAccount, libraryId: string, cursor: number | null = null): CatalogBatchHistoryPage {
    const repositories = this.#persistence.repositories;
    this.#requireManager(actor, libraryId, repositories);
    if (cursor !== null && (!Number.isSafeInteger(cursor) || cursor < 1)) throw new CatalogBatchError("invalid_input");
    return repositories.catalogBatchHistory.history(actor.id, libraryId, cursor);
  }

  historyRows(actor: AuthenticatedAccount, libraryId: string, batchId: string): CatalogBatchHistoryRow[] {
    return this.#persistence.runInTransaction(repositories => {
      this.#requireManager(actor, libraryId, repositories);
      const ids = repositories.catalogBatchHistory.resources(actor.id, libraryId, batchId);
      if (!ids.length && !repositories.catalogBatchHistory.batch(actor.id,libraryId,batchId)) throw new CatalogBatchError("not_found");
      return ids.flatMap(resourceId => {
        const change = repositories.catalogBatchHistory.get(actor.id, libraryId, batchId, resourceId)!;
        const holding = repositories.libraries.findHoldingByFile(libraryId, resourceId);
        if (holding?.recordId !== change.recordId || repositories.files.findByDomainId(change.domainId, resourceId)?.state !== "active") return [];
        return [{ resourceId, beforeName: change.before.filename, afterName: change.afterName, fields: change.fields, undone: change.undone }];
      });
    });
  }

  undo(actor: AuthenticatedAccount, libraryId: string, batchId: string): CatalogUndoResult[] {
    const repositories = this.#persistence.repositories;
    this.#requireManager(actor, libraryId, repositories);
    if (!/^(?:[A-Za-z0-9_-]{43}|[a-f0-9]{64})$/u.test(batchId)) throw new CatalogBatchError("invalid_input");
    const stopped = this.#persistence.runInTransaction(tx => {
      this.#requireManager(actor,libraryId,tx);
      if (!tx.catalogBatchHistory.batch(actor.id,libraryId,batchId)) throw new CatalogBatchError("not_found");
      const now = this.#now();
      return tx.catalogBatchHistory.stop(actor.id,libraryId,batchId,now.toISOString()).map(job => {
        if (!tx.derivedJobs.fail(job.jobId,job.attemptId,"compute_authorization_changed",now)) throw new CatalogBatchError("conflict");
        return {resourceId:job.resourceId,displayName:null,status:"stopped" as const};
      });
    });
    const ids = repositories.catalogBatchHistory.resources(actor.id, libraryId, batchId);
    const restore = (resourceId: string) => this.#persistence.runInTransaction(transaction =>
      this.#undoItem(actor, libraryId, batchId, resourceId, transaction));
    const conflict = (resourceId: string): CatalogUndoResult => ({ resourceId, displayName: null, status: "conflict" });
    // Undo uses durable history, not an expiring preview. Keep grouped commits
    // after restart or eviction, with the same per-row checks and fallback.
    return [...stopped, ...this.#commitGroups(ids, restore, conflict)];
  }

  #undoItem(actor: AuthenticatedAccount, libraryId: string, batchId: string, resourceId: string, repositories: RepositorySet): CatalogUndoResult {
    const library = this.#requireManager(actor, libraryId, repositories);
    const { catalogBatchHistory: history, bibliography: profiles } = repositories;
    const change = history.get(actor.id, libraryId, batchId, resourceId);
    const domain = library.ownerDomainId;
    const holding = repositories.libraries.findHoldingByFile(libraryId, resourceId);
    const file = holding ? repositories.files.findByDomainId(domain, resourceId) : null;
    if (!change || change.domainId !== domain || holding?.recordId !== change.recordId || file?.state !== "active") {
      return { resourceId, displayName: null, status: "unavailable" };
    }
    const { displayName } = file;
    if (change.undone) return { resourceId, displayName, status: "already_undone" };
    const recordId = holding.recordId;
    const metadata = repositories.metadata.findMetadata(domain, recordId);
    const profile = profiles.findProfile(domain, recordId);
    const authorities = profiles.listFieldAuthorities(domain, recordId);
    if (catalogSnapshotVersion(holding, file, metadata, profile, authorities) !== change.afterVersion) {
      return { resourceId, displayName, status: "changed" };
    }
    const before = change.before;
    if (before.filename !== displayName) {
      const collision = repositories.files.findAvailableByDomainName(domain, file.folderId, before.filename);
      if (collision && collision.id !== resourceId) return { resourceId, displayName, status: "collision" };
    }
    const now = this.#now();
    history.startUndo(change);
    if (metadata && canonicalCatalogJson(before.metadata) !== canonicalCatalogJson(metadataInput(metadata))) {
      repositories.metadata.restoreForBatchUndo(metadata, before.metadata, actor.id, now);
    }
    if (profile && canonicalCatalogJson(before.bibliography) !== canonicalCatalogJson(bibliographyInput(profile))) {
      profiles.restoreForBatchUndo(profile, before.bibliography, actor.id, now);
    }
    profiles.clearFieldAuthorities(domain, recordId, authorities);
    for (const field of before.authorities) {
      profiles.setFieldAuthority({ recordId, ownerDomainId: domain, fieldName: field.fieldName, scopeKey: field.scopeKey, source: field.source,
        ...(field.sourceRunId && { sourceRunId: field.sourceRunId }), ...(field.actorAccountId && { actorAccountId: field.actorAccountId }),
        now: new Date(field.establishedAt) });
    }
    if (before.filename !== displayName && !repositories.files.updateForDomain({ ...file, displayName: before.filename, updatedAt: now }, "active", file.revision)) {
      throw new CatalogBatchError("conflict");
    }
    history.finishUndo(change, now.toISOString());
    recordAuditEvent(repositories, { action: "libraries.metadata_update", actorKind: "account", actorAccountId: actor.id,
      targetId: recordId, outcome: "succeeded", reason: null, occurredAt: now });
    return { resourceId, displayName: before.filename, status: "undone" };
  }

  #parseDocument(value: unknown): CatalogResultsDocument {
    try {
      if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_CATALOG_RESULTS_BYTES) throw new CatalogBatchError("invalid_input");
    } catch (error: unknown) {
      throw new CatalogBatchError("invalid_input", { cause: error });
    }
    let document: CatalogResultsDocument;
    try {
      document = parseCatalogResultsDocument(value);
    } catch (error: unknown) {
      if (error instanceof CatalogContractError) throw new CatalogBatchError("invalid_input", { cause: error });
      throw error;
    }
    if (sha256(canonicalCatalogJson(document.sourceManifest)) !== document.sourceManifestSha256) {
      throw new CatalogBatchError("invalid_input");
    }
    const manifests = new Map(document.sourceManifest.resources.map((entry) => [entry.resourceId, entry]));
    for (const result of document.results) {
      const manifest = manifests.get(result.resourceId)!;
      if (!sameCatalogSourceIdentity(manifest.sourceIdentity, result.sourceIdentity)) throw new CatalogBatchError("invalid_input");
    }
    return document;
  }

  #previewInRepositories(actor: AuthenticatedAccount, libraryId: string, document: CatalogResultsDocument, repositories: RepositorySet): PlannedItem[] {
    const library = this.#requireOwnerManager(actor, libraryId, repositories);
    const manifests = new Map(document.sourceManifest.resources.map((entry) => [entry.resourceId, entry]));
    const plans = document.results.map((result) => this.#planItem(library, document, result, repositories, manifests.get(result.resourceId)!));
    const targets = new Map<string, PlannedItem[]>();
    for (const plan of plans) {
      const filename = plan.public.proposedFilename;
      if (!filename || !plan.file || !plan.public.identityMatch) continue;
      // SQLite NOCASE folds ASCII only; the namespace is per folder, not the
      // entire Library. Match the actual storage-name uniqueness contract.
      const key = canonicalCatalogJson([plan.file.folderId, filename.replace(/[A-Z]/gu, (letter) => letter.toLowerCase())]);
      targets.set(key, [...targets.get(key) ?? [], plan]);
    }
    for (const group of targets.values()) {
      if (group.length < 2) continue;
      const first = group[0]!.file!;
      const collision: CatalogCollisionStatus = group.every((entry) => sameStoredContent(first, entry.file!))
        ? "exact_duplicate" : "name_collision";
      for (const plan of group) {
        plan.public.collisionStatus = collision;
        plan.public.renameStatus = collision;
        plan.public.category = "collision";
        plan.public.previewVersion = createHash("sha256")
          .update(canonicalCatalogJson([plan.public.previewVersion, "batch-target-collision", collision]))
          .digest("base64url");
      }
    }
    return plans;
  }

  // The caller authorizes the library and reads any supplied facts in the
  // same transaction. Apply always checks a fresh snapshot before writing.
  #planItem(
    library: Library,
    document: Pick<CatalogResultsDocument, "batchId">,
    result: ImportedCatalogResult,
    repositories: RepositorySet,
    manifestResource: Pick<CatalogBatchManifest["resources"][number], "currentFilename" | "sourceIdentity" | "pageCount">,
    checked?: { holding: LibraryHolding; file: StoredFile; unrecorded?: { row: CatalogTableRow; authorities: BibliographicFieldAuthority[] } },
  ): PlannedItem {
    const table = checked?.unrecorded?.row;
    const evidence = result.evidence ?? { executionState: "unknown" as const, state: "unverified" as const, pages: [], notes: result.notes };
    if (manifestResource.pageCount === null) {
      evidence.state = evidence.executionState === "failed" ? "failed" : "insufficient";
    }
    const reviewDetails = {
      fields: [] as CatalogFieldDiff[], evidence,
      requiresAcknowledgement: { humanConflict: false, clear: false, evidence: true },
    };
    const holding = checked?.holding ?? repositories.libraries.findHoldingByFile(library.id, result.resourceId);
    const file = checked?.file ?? (holding ? repositories.files.findByDomainId(library.ownerDomainId, result.resourceId) : null);
    const identity = file && catalogSourceIdentity(file);
    const identityMatch = Boolean(identity && file?.state === "active"
      && sameCatalogSourceIdentity(manifestResource.sourceIdentity, identity)
      && sameCatalogSourceIdentity(result.sourceIdentity, identity));
    const currentFilename = file?.displayName ?? manifestResource.currentFilename;
    if (!identityMatch || !identity || !file || !holding) {
      const previewVersion = createHash("sha256").update(canonicalCatalogJson([document.batchId, result.resourceId, "stale"])).digest("base64url");
      return {
        public: {
          ...reviewDetails,
          resourceId: result.resourceId, currentFilename, proposedFilename: null,
          canonicalTitle: result.bibliographic?.canonicalTitle ?? null, responsibility: null, year: null,
          materialClass: result.bibliographic?.profile.materialClass ?? null, disposition: result.disposition,
          confidence: result.confidence, notes: result.notes, identityMatch: false, collisionStatus: "none",
          renameStatus: "no_rename", metadataChanges: [], warnings: [], category: "stale", previewVersion,
        },
        library, holding, file, currentMetadata: null, currentBibliography: null, nextMetadata: null, nextBibliography: null,
      };
    }
    const currentMetadata = table ? null : repositories.metadata.findMetadata(library.ownerDomainId, holding.recordId);
    const currentBibliography = table ? null : repositories.bibliography.findProfile(library.ownerDomainId, holding.recordId);
    const authorities = checked?.unrecorded?.authorities ?? repositories.bibliography.listFieldAuthorities(library.ownerDomainId, holding.recordId);
    const snapshotVersion = catalogSnapshotVersion(holding, file, currentMetadata, currentBibliography, authorities);
    const internalExclusion = findCatalogInternalSourceExclusion(
      result.resourceId,
      identity,
      this.#excludedCatalogSources,
    );
    if (internalExclusion) {
      const previewVersion = createHash("sha256").update(canonicalCatalogJson([
        document.batchId,
        result.resourceId,
        internalExclusion.reason,
        identity,
      ])).digest("base64url");
      return {
        public: {
          ...reviewDetails,
          resourceId: result.resourceId, currentFilename, proposedFilename: null, canonicalTitle: null,
          responsibility: null, year: null, materialClass: null, disposition: result.disposition,
          confidence: result.confidence, notes: result.notes, identityMatch: true, collisionStatus: "none",
          renameStatus: "no_rename", metadataChanges: [], warnings: ["internal_test_resource_excluded"],
          category: "excluded", previewVersion,
        },
        library, holding, file, currentMetadata, currentBibliography, nextMetadata: null, nextBibliography: null,
      };
    }
    if (result.disposition === "unknown" || !result.bibliographic) {
      const previewVersion = this.#previewVersion(document, result, file, currentMetadata, currentBibliography, null, "none");
      return {
        public: {
          ...reviewDetails,
          resourceId: result.resourceId, currentFilename, proposedFilename: null, canonicalTitle: null,
          responsibility: null, year: null, materialClass: null, disposition: result.disposition,
          confidence: result.confidence, notes: result.notes, identityMatch: true, collisionStatus: "none",
          renameStatus: "no_rename", metadataChanges: [], warnings: [], category: "unknown", previewVersion,
        },
        library, holding, file, currentMetadata, currentBibliography, nextMetadata: null, nextBibliography: null,
      };
    }
    const imported = result.bibliographic;
    const compiled = compileCatalogBibliography({ imported, metadata: currentMetadata, bibliography: currentBibliography,
      authorities, currentFilename, evidence, notes: result.notes, createId: this.#createId });
    if (!compiled) return {
      public: { ...reviewDetails, resourceId: result.resourceId, currentFilename, proposedFilename: null, canonicalTitle: null,
        responsibility: null, year: null, materialClass: null, disposition: result.disposition, confidence: result.confidence,
        notes: result.notes, identityMatch: true, collisionStatus: "none", renameStatus: "no_rename", metadataChanges: [],
        warnings: [imported.patch?.clear.includes("canonicalTitle") || !(imported.patch?.set.canonicalTitle ?? currentMetadata?.canonicalTitle)
          ? "missing_required_title" : "missing_required_material_type"], category: "unknown", previewVersion: snapshotVersion },
      library, holding, file, currentMetadata, currentBibliography, nextMetadata: null, nextBibliography: null, snapshotVersion,
    };
    const { metadata: nextMetadata, bibliography: nextBibliography, filename, fields } = compiled;
    const tableJournal = table?.journal?.trim().normalize("NFC");
    if (table && !currentMetadata) {
      const propose = (key: string, proposedValue: unknown) => {
        const field = fields.find(item => item.field === key)!;
        field.proposedValue = proposedValue;
        field.proposedAuthority = "human";
        field.operation = "set";
      };
      if (table.materialType === "article" || table.materialType === "book") {
        const details = nextMetadata.typeFields;
        if (table.volume?.trim()) details.volumeStatement = table.volume.trim();
        if (table.materialType === "article") {
          if (table.issue?.trim()) details.issueStatement = table.issue.trim();
          if (table.pages?.trim()) details.locator = table.pages.trim();
        }
        if (Object.keys(details).length) propose("typeFields", details);
      }
      if (tableJournal) propose("authorityLinks", [{ role: "container_work", canonicalLabel: tableJournal }]);
    }
    let collisionStatus: CatalogCollisionStatus = "none";
    let renameStatus: CatalogRenameStatus = filename.status === "proposed" ? "proposed" : "no_rename";
    const proposedFilename = filename.status === "proposed" ? filename.filename : null;
    if (proposedFilename === currentFilename) renameStatus = "unchanged";
    if (proposedFilename && proposedFilename !== currentFilename) {
      const conflict = repositories.files.findAvailableByDomainName(library.ownerDomainId, file.folderId, proposedFilename);
      if (conflict && conflict.id !== file.id) {
        collisionStatus = sameStoredContent(file, conflict) ? "exact_duplicate" : "name_collision";
        renameStatus = collisionStatus;
      }
    }
    const metadataChanges = [
      ...changedMetadataLabels(metadataInput(currentMetadata), nextMetadata)
        .filter((entry) => fields.some((field) => field.field === entry && field.proposedAuthority === "human")),
      ...changedBibliographyLabels(currentBibliography, nextBibliography)
        .filter((entry) => fields.some((field) => (field.field === entry || field.field.startsWith(`${entry}.`))
          && field.proposedAuthority === "human"))
        .map((entry) => `bibliography.${entry}`),
    ];
    if (fields.some((field) => field.field === "contributors" && field.proposedAuthority === "human")
      && !metadataChanges.includes("bibliography.contributors")) metadataChanges.push("bibliography.contributors");
    if (tableJournal) metadataChanges.push("authorityLinks");
    if (renameStatus === "proposed") metadataChanges.push("displayName");
    let category: CatalogPreviewCategory;
    if (collisionStatus !== "none") category = "collision";
    else if (metadataChanges.length === 0) category = "unchanged";
    else category = "review";
    const previewVersion = createHash("sha256").update(canonicalCatalogJson([
      "academiccloud.catalog-preview.v2", document.batchId, result, snapshotVersion, fields, proposedFilename, collisionStatus,
    ])).digest("base64url");
    return {
      public: {
        ...reviewDetails,
        fields,
        requiresAcknowledgement: {
          humanConflict: fields.some((field) => field.operation === "conflict"),
          clear: Boolean(imported.patch?.clear.some((name) => fields.some((field) => field.field === name && field.proposedAuthority === "human"))),
          evidence: true,
        },
        resourceId: result.resourceId,
        currentFilename,
        proposedFilename,
        canonicalTitle: nextMetadata.canonicalTitle,
        responsibility: filename.status === "proposed" ? filename.responsibility : null,
        year: filename.status === "proposed" ? filename.year : null,
        materialClass: nextBibliography.materialClass,
        disposition: result.disposition,
        confidence: result.confidence,
        notes: result.notes,
        identityMatch: true,
        collisionStatus,
        renameStatus,
        metadataChanges,
        warnings: [...imported.importWarnings.map((entry) => entry.code), "unverified_evidence",
          ...(nextMetadata.materialType === null ? ["missing_required_material_type" as const] : []),
          ...(result.legacy ? ["legacy_preserve_semantics" as const] : [])],
        category,
        previewVersion,
      },
      library, holding, file, currentMetadata, currentBibliography, nextMetadata, nextBibliography, snapshotVersion, ...(tableJournal && { tableJournal }),
    };
  }

  #applyPlan(actor: AuthenticatedAccount, plan: PlannedItem, repositories: RepositorySet, chosenType?: MaterialType): void {
    const { library, holding, file, currentMetadata, currentBibliography, nextMetadata: draft, nextBibliography } = plan;
    if (!library || !holding || !file || !draft || !nextBibliography) throw new CatalogBatchError("stale");
    const materialType = draft.materialType ?? chosenType;
    if (!materialType) throw new CatalogBatchError("invalid_input");
    const nextMetadata = { ...draft, materialType };
    const now = this.#now();
    if (plan.tableJournal && plan.tableSourceId && !currentMetadata) {
      nextMetadata.authorityLinks = [linkTableJournal(repositories, library.ownerDomainId, actor.id, plan.tableJournal, now, this.#createId)];
    }
    const acceptedFields = new Set(plan.public.fields.filter((field) => field.proposedAuthority === "human").map((field) => field.field));
    const legacyFields = changedLegacyFields(metadataInput(currentMetadata), nextMetadata);
    if (legacyFields.length > 0 || canonicalCatalogJson(metadataInput(currentMetadata)) !== canonicalCatalogJson(nextMetadata)) {
      const saved = repositories.metadata.saveMetadata({
        ...nextMetadata,
        recordId: holding.recordId,
        ownerDomainId: library.ownerDomainId,
        actorAccountId: actor.id,
        expectedRevision: currentMetadata?.revision ?? null,
        now,
      });
      if (!saved) throw new CatalogBatchError("conflict");
      for (const fieldName of legacyFields.filter((field) => acceptedFields.has(field))) repositories.bibliography.setFieldAuthority({
        recordId: holding.recordId, ownerDomainId: library.ownerDomainId, fieldName, scopeKey: "",
        source: "human", actorAccountId: actor.id, now,
      });
    }
    if (changedBibliographyLabels(currentBibliography, nextBibliography).length > 0) {
      const saved = repositories.bibliography.saveProfile({
        ...nextBibliography,
        recordId: holding.recordId,
        ownerDomainId: library.ownerDomainId,
        actorAccountId: actor.id,
        expectedRevision: currentBibliography?.revision ?? null,
        now,
      });
      if (!saved) throw new CatalogBatchError("conflict");
      for (const field of changedBibliographicFields(currentBibliography, saved).filter((field) => acceptedFields.has(field.fieldName)
        || field.fieldName.startsWith("contributor.") && acceptedFields.has("contributors"))) repositories.bibliography.setFieldAuthority({
        recordId: holding.recordId, ownerDomainId: library.ownerDomainId,
        fieldName: field.fieldName, scopeKey: field.scopeKey, source: "human", actorAccountId: actor.id, now,
      });
    }
    if (plan.public.renameStatus === "proposed" && plan.public.proposedFilename) {
      const updated = repositories.files.updateForDomain(
        { ...file, displayName: plan.public.proposedFilename, updatedAt: now },
        "active",
        file.revision,
      );
      if (!updated || updated.objectKey !== file.objectKey) throw new CatalogBatchError("conflict");
    }
    if (plan.public.fields.some((field) => field.field === "contributors" && field.proposedAuthority === "human")) {
      repositories.bibliography.setFieldAuthority({
        recordId: holding.recordId, ownerDomainId: library.ownerDomainId, fieldName: "contributors", scopeKey: "",
        source: "human", actorAccountId: actor.id, now,
      });
    }
    recordAuditEvent(repositories, {
      action: "libraries.metadata_update",
      actorKind: "account",
      actorAccountId: actor.id,
      targetId: holding.recordId,
      outcome: "succeeded",
      reason: null,
      occurredAt: now,
    });
  }

  #previewVersion(
    document: Pick<CatalogResultsDocument, "batchId">,
    result: ImportedCatalogResult,
    file: StoredFile,
    metadata: CanonicalMetadata | null,
    bibliography: BibliographicProfile | null,
    proposedFilename: string | null,
    collision: CatalogCollisionStatus,
  ): string {
    return createHash("sha256").update(canonicalCatalogJson([
      "academiccloud.catalog-preview.v1",
      document.batchId,
      result,
      catalogSourceIdentity(file),
      file.displayName,
      metadata ? [metadata.revision, metadata.updatedAt.toISOString()] : null,
      bibliography ? [bibliography.revision, bibliography.updatedAt.toISOString()] : null,
      proposedFilename,
      collision,
    ])).digest("base64url");
  }

  #parseIds(value: unknown): string[] {
    if (!Array.isArray(value) || value.length < 1 || value.length > MAX_CATALOG_BATCH_RESOURCES) throw new CatalogBatchError("invalid_input");
    const ids = value.map((entry) => {
      if (typeof entry !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(entry)) throw new CatalogBatchError("invalid_input");
      return entry;
    });
    if (new Set(ids).size !== ids.length) throw new CatalogBatchError("invalid_input");
    return ids;
  }

  #parseSelections(value: unknown): CatalogApplySelection[] {
    if (!Array.isArray(value) || value.length < 1 || value.length > MAX_CATALOG_BATCH_RESOURCES) throw new CatalogBatchError("invalid_input");
    const selections = value.map((entry) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new CatalogBatchError("invalid_input");
      const item = entry as Record<string, unknown>;
      const acknowledgementKeys = ["acknowledgeHumanConflict", "acknowledgeClear", "acknowledgeEvidence"] as const;
      if (Object.keys(item).some((key) => !["resourceId", "previewVersion", "materialType", ...acknowledgementKeys].includes(key))
        || item.materialType !== undefined && !MATERIAL_TYPES.includes(item.materialType as MaterialType)
        || acknowledgementKeys.some((key) => item[key] !== undefined && item[key] !== true)
        || typeof item.resourceId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(item.resourceId)
        || typeof item.previewVersion !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(item.previewVersion)) throw new CatalogBatchError("invalid_input");
      return { resourceId: item.resourceId, previewVersion: item.previewVersion,
        ...(item.materialType === undefined ? {} : { materialType: item.materialType as MaterialType }),
        ...(item.acknowledgeHumanConflict === true ? { acknowledgeHumanConflict: true as const } : {}),
        ...(item.acknowledgeClear === true ? { acknowledgeClear: true as const } : {}),
        ...(item.acknowledgeEvidence === true ? { acknowledgeEvidence: true as const } : {}),
      };
    });
    if (new Set(selections.map((entry) => entry.resourceId)).size !== selections.length) throw new CatalogBatchError("invalid_input");
    return selections;
  }

  #requireOwnerManager(actor: AuthenticatedAccount, libraryId: string, repositories: RepositorySet): Library {
    if (actor.role !== "owner") throw new CatalogBatchError("not_found");
    return this.#requireManager(actor,libraryId,repositories);
  }

  #requireManager(actor: AuthenticatedAccount, libraryId: string, repositories: RepositorySet): Library {
    const access = libraryAccess(repositories, libraryId, actor);
    if (!access?.canCatalogue) throw new CatalogBatchError("not_found");
    return access.library;
  }

  #pruneCapabilities(now: Date): void {
    for (const [batchId, capability] of this.#capabilities) if (capability.expiresAt <= now) this.#capabilities.delete(batchId);
  }

  #prunePlans(now: Date): void {
    for (const [id, plan] of this.#plans) if (plan.expiresAt <= now) this.#plans.delete(id);
  }

}
