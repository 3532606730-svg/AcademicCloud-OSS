import { contributionReviewer, activeLibraryMembership, libraryAccess } from "./access.js";
import { createHash, randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";

import type { AuthenticatedAccount } from "../auth/auth-service.js";
import { AuthorizationDeniedError, requireOwner } from "../auth/authorization.js";
import { DriveError, type DriveService, type UploadStatus, type CreateUploadInput, type MultipartUploadStatus } from "../drive/drive-service.js";
import { driveEntryVersion } from "../drive/bulk.js";
import { sourceMatchesFile, type DocumentSourceDescriptor } from "../drive/document-source.js";
import type { StoredFile } from "../drive/file.js";
import type { DomainRecycleGroup } from "../drive/recycle-repository.js";
import type { Persistence, RepositorySet } from "../persistence/contracts.js";
import { recordAuditEvent, tryRecordAuditAttempt } from "../audit/audit-service.js";
import type { AuditEventKind, AuditReasonCode } from "../audit/audit-event.js";
import type {
  CatalogueDiscoveryFilter,
  Library,
  LibraryHolding,
  LibraryHoldingSort,
  LibraryRecycledHolding,
  LibraryRole,
} from "./library.js";
import { catalogueCompleteness, type LibraryHoldingView } from "./holding-view.js";
import { projectLibraryHoldings } from "./holding-projection.js";
import { composeCatalogueDisplay, composeCatalogueFilename } from "./catalogue-display.js";
import {
  prepareSearch,
  encodeSearchCursor,
  toSearchResult,
  type LibrarySearchFilters,
  type LibrarySearchPage,
} from "./search.js";
import type { ContributionCandidate, ContributionState, LibraryContribution } from "./contribution.js";
import {
  decodeHoldingSortCursor,
  encodeHoldingSortCursor,
  HoldingSortError,
  isLibraryHoldingSort,
  type HoldingSortCursor,
} from "./holding-sort.js";
import { pinyinSortKey } from "./pinyin.js";
import { catalogueSortKey, isCatalogueSort } from "./catalogue-sort.js";

export type { CatalogueDiscoveryFilter } from "./library.js";
export interface CatalogueDiscoveryPage {
  canQueue?: boolean;
  entries: Array<{ holding: LibraryHoldingView; sourceId: string | null;
    catalogue: "uncatalogued" | "incomplete" | "recorded";
    retainedOcr: "shared" | "personal" | "none" | "no_current_source";
    sharedIndex: "indexed" | "unindexed" | "no_current_source" }>;
  nextCursor: string | null;
}

/** Effective display title, mirroring the SQL COALESCE(NULLIF(canonical_title, ''), display_name). */
function holdingEffectiveTitle(holding: LibraryHolding): string {
  return holding.canonicalTitle !== null && holding.canonicalTitle !== ""
    ? holding.canonicalTitle
    : holding.file.displayName;
}

function holdingSortCursorFor(sort: LibraryHoldingSort, holding: LibraryHolding, view: LibraryHoldingView, next: LibraryHolding): HoldingSortCursor {
  if (isCatalogueSort(sort)) return { sort, primary: catalogueSortKey(sort, view), secondary: holding.file.id, fileId: "" };
  switch (sort) {
    case "newest":
    case "oldest":
      // Preserve existing continuations (including signed Agent page fingerprints)
      // unless this page actually ends between two files of the same artifact.
      return { sort, primary: holding.artifactCreatedAt.toISOString(), secondary: holding.artifactId,
        fileId: next.artifactId === holding.artifactId ? holding.file.id : "" };
    case "title_asc":
    case "title_desc": {
      const title = holdingEffectiveTitle(holding);
      return { sort, primary: pinyinSortKey(title), secondary: title, fileId: holding.file.id };
    }
    case "size_asc":
    case "size_desc":
      return { sort, primary: String(holding.file.sizeBytes), secondary: holding.file.id, fileId: "" };
  }
}

export type LibraryErrorCode =
  | "not_found"
  | "authorization_denied"
  | "invalid_input"
  | "invalid_state"
  | "conflict"
  | "concurrent_change";

export class LibraryError extends Error {
  constructor(readonly code: LibraryErrorCode, options?: ErrorOptions) {
    super(code, options);
    this.name = "LibraryError";
  }
}

export interface LibrarySummary {
  id: string;
  name: string;
  role: LibraryRole;
  isDefault: boolean;
  createdAt: string;
}

export interface LibraryMemberView {
  accountId: string;
  loginName: string | null;
  role: LibraryRole;
  state: "active" | "disabled" | "archived" | "missing";
  createdAt: string;
  updatedAt: string;
}

export interface LibraryRecycleFileView {
  state: "deleted" | "purging";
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

export interface ContributionView {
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
    state: "active" | "deleted" | "purging" | "purged" | "pending_upload";
  };
  submittedAt: string;
  reviewedAt: string | null;
}

function normalizeName(value: string): string {
  const normalized = value.normalize("NFC").trim();
  if (!normalized || normalized.length > 255 || /[\x00-\x1f\x7f]/.test(normalized)) {
    throw new LibraryError("invalid_input");
  }
  return normalized;
}

function mapRecycleFile(holding: LibraryRecycledHolding, file: StoredFile): LibraryRecycleFileView {
  return {
    state: holding.file.state,
    version: driveEntryVersion(file),
    canonicalTitle: holding.canonicalTitle,
    file: {
      id: holding.file.id,
      displayName: holding.file.displayName,
      mediaType: holding.file.mediaType,
      sizeBytes: holding.file.sizeBytes,
      deletedAt: holding.file.deletedAt.toISOString(),
    },
  };
}

function assertOpaqueVersion(value: string): void {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new LibraryError("invalid_input");
}

function reasonFor(error: unknown): AuditReasonCode {
  if (error instanceof AuthorizationDeniedError) return "authorization_denied";
  if (error instanceof DriveError) {
    switch (error.code) {
      case "not_found": return "not_found";
      case "name_conflict": return "name_conflict";
      case "concurrent_change": return "concurrent_change";
      case "invalid_state": return "invalid_state";
      case "upload_incomplete": return "upload_incomplete";
      case "upload_metadata_mismatch": return "upload_metadata_mismatch";
      case "storage_unavailable": return "storage_unavailable";
      default: return "invalid_input";
    }
  }
  if (error instanceof LibraryError) {
    switch (error.code) {
      case "not_found": return "not_found";
      case "authorization_denied": return "authorization_denied";
      case "invalid_input": return "invalid_input";
      case "invalid_state": return "invalid_state";
      case "conflict": return "concurrent_change";
      case "concurrent_change": return "concurrent_change";
    }
  }
  if (error instanceof TypeError || error instanceof RangeError) return "invalid_input";
  return "storage_unavailable";
}

interface UploadStaging {
  reserve(actor: AuthenticatedAccount, libraryId: string, file: StoredFile): void;
  activate(actor: AuthenticatedAccount, libraryId: string, file: StoredFile, now: Date): boolean;
}

export class LibraryService {
  readonly #persistence: Persistence;
  readonly #drive: DriveService;
  readonly #now: () => Date;
  readonly #createId: () => string;
  #onHoldingAvailable: ((actor: AuthenticatedAccount, libraryId: string, fileId: string) => Promise<void>) | undefined;
  #recordHoldingAdmission: ((repositories: RepositorySet, actor: AuthenticatedAccount, libraryId: string, fileId: string, now: Date) => void) | undefined;
  #uploadStaging?: UploadStaging;

  constructor(
    persistence: Persistence,
    drive: DriveService,
    now: () => Date = () => new Date(),
    createId: () => string = randomUUID,
  ) {
    this.#persistence = persistence;
    this.#drive = drive;
    this.#now = now;
    this.#createId = createId;
  }

  setHoldingAvailableListener(listener: (actor: AuthenticatedAccount, libraryId: string, fileId: string) => Promise<void>): void {
    this.#onHoldingAvailable = listener;
  }

  /** Persist optional work in the caller's admission transaction; never perform I/O here. */
  setHoldingAdmissionRecorder(recorder: (repositories: RepositorySet, actor: AuthenticatedAccount, libraryId: string, fileId: string, now: Date) => void): void {
    this.#recordHoldingAdmission = recorder;
  }

  setUploadStaging(staging: UploadStaging): void {
    this.#uploadStaging = staging;
  }

  recordAuditAttempt(
    actor: AuthenticatedAccount,
    action: Extract<AuditEventKind, "libraries.membership_add" | "libraries.membership_change" | "libraries.membership_remove">,
    error: unknown,
  ): boolean {
    const reason = reasonFor(error);
    return tryRecordAuditAttempt(this.#persistence, {
      action,
      actorKind: "account",
      actorAccountId: actor.id,
      targetId: null,
      outcome: reason === "storage_unavailable" ? "failed" : "denied",
      reason,
      occurredAt: this.#now(),
    });
  }

  recordContributionAuditAttempt(
    actor: AuthenticatedAccount,
    action: Extract<AuditEventKind, "libraries.contribution_submit" | "libraries.contribution_approve" | "libraries.contribution_reject" | "libraries.contribution_withdraw">,
    error: unknown,
  ): boolean {
    const reason = reasonFor(error);
    return tryRecordAuditAttempt(this.#persistence, {
      action,
      actorKind: "account",
      actorAccountId: actor.id,
      targetId: null,
      outcome: reason === "storage_unavailable" ? "failed" : "denied",
      reason,
      occurredAt: this.#now(),
    });
  }

  recordHoldingRecycleAuditAttempt(actor: AuthenticatedAccount, error: unknown): boolean {
    const reason = reasonFor(error);
    return tryRecordAuditAttempt(this.#persistence, {
      action: "drive.file_recycle",
      actorKind: "account",
      actorAccountId: actor.id,
      targetId: null,
      outcome: reason === "storage_unavailable" ? "failed" : "denied",
      reason,
      occurredAt: this.#now(),
    });
  }

  recordHoldingRestoreAuditAttempt(actor: AuthenticatedAccount, error: unknown): boolean {
    const reason = reasonFor(error);
    return tryRecordAuditAttempt(this.#persistence, {
      action: "drive.file_restore",
      actorKind: "account",
      actorAccountId: actor.id,
      targetId: null,
      outcome: reason === "storage_unavailable" ? "failed" : "denied",
      reason,
      occurredAt: this.#now(),
    });
  }

  recordHoldingPurgeAuditAttempt(actor: AuthenticatedAccount, error: unknown): boolean {
    const reason = reasonFor(error);
    return tryRecordAuditAttempt(this.#persistence, {
      action: "drive.file_purge_request",
      actorKind: "account",
      actorAccountId: actor.id,
      targetId: null,
      outcome: reason === "storage_unavailable" ? "failed" : "denied",
      reason,
      occurredAt: this.#now(),
    });
  }

  createLibrary(actor: AuthenticatedAccount, nameValue: string): LibrarySummary {
    const name = normalizeName(nameValue);
    return this.#persistence.runInTransaction((repositories) => {
      this.#requireActiveActor(actor, repositories);
      const now = this.#now();
      const id = this.#createId();
      const library = repositories.libraries.create({
        id,
        ownerDomainId: `library:${id}`,
        name,
        isDefault: false,
        createdByAccountId: actor.id,
        createdAt: now,
        updatedAt: now,
      });
      const membership = repositories.libraries.createMembership({
        libraryId: library.id,
        accountId: actor.id,
        role: "manager",
        createdAt: now,
        updatedAt: now,
      });
      recordAuditEvent(repositories, {
        action: "libraries.create",
        actorKind: "account",
        actorAccountId: actor.id,
        targetId: library.id,
        outcome: "succeeded",
        reason: null,
        occurredAt: now,
      });
      return this.#summary(library, membership.role);
    });
  }

  listLibraries(accountId: string): LibrarySummary[] {
    const repositories = this.#persistence.repositories;
    const account = repositories.accounts.findById(accountId);
    if (!account || account.state !== "active") return [];
    return repositories.libraries.listForAccount(accountId)
      .filter(({ library }) => library.isDefault)
      .map(({ library, membership }) => this.#summary(library, membership.role));
  }

  async completeDefaultUpload(actor: AuthenticatedAccount, fileId: string): Promise<StoredFile> {
    const repositories = this.#persistence.repositories;
    const canonical = repositories.libraries.findDefault();
    const current = repositories.accounts.findById(actor.id);
    if (!canonical || !current || current.state !== "active" || current.role !== actor.role) {
      throw new DriveError("not_found");
    }

    // Approval moves the file out of the contributor's account domain. Keep
    // upload completion idempotent without turning a guessed shared file ID
    // into an enumeration oracle.
    const existingHolding = repositories.libraries.findHoldingByFile(canonical.id, fileId);
    if (existingHolding?.file.uploadedByAccountId === actor.id) {
      const shared = repositories.files.findByDomainId(canonical.ownerDomainId, fileId);
      if (shared?.state === "active") {
        this.#notifyHoldingAvailable(actor, canonical.id, shared);
        return shared;
      }
    }

    try {
      const completed = await this.#drive.completeUpload(actor.id, fileId, "account", (transaction, activated, now) => {
        this.#routeActivatedUpload(transaction, actor, canonical.id, activated, now);
      });
      this.#notifyHoldingAvailable(actor, canonical.id, completed);
      return completed;
    } catch (error: unknown) {
      this.#mapDefaultUploadError(error);
    }
  }

  async getDefaultUploadStatus(actor: AuthenticatedAccount, fileId: string): Promise<UploadStatus> {
    const canonical = this.#requireDefaultUploadActor(actor);
    const existing = this.#completedDefaultUpload(actor, canonical, fileId);
    if (existing) {
      this.#notifyHoldingAvailable(actor, canonical.id, existing);
      return { kind: "complete", file: existing };
    }
    try {
      const status = await this.#drive.getUploadStatus(actor.id, fileId, "account", (transaction, activated, now) => {
        this.#routeActivatedUpload(transaction, actor, canonical.id, activated, now);
      });
      if (status.kind === "complete") this.#notifyHoldingAvailable(actor, canonical.id, status.file);
      return status;
    } catch (error: unknown) {
      this.#mapDefaultUploadError(error);
    }
  }

  async createDefaultMultipartUpload(
    actor: AuthenticatedAccount,
    input: CreateUploadInput & { destination?: "research_inbox" },
  ): Promise<{ file: StoredFile; transfer: MultipartUploadStatus }> {
    const canonical = this.#requireDefaultUploadActor(actor);
    // Owner uploads are admitted directly into the canonical library: reject a
    // name that would collide with an available canonical holding BEFORE any
    // bytes are uploaded or provider uploads are initiated.
    if (!input.destination && actor.role === "owner"
      && this.#persistence.repositories.libraries.hasAvailableNameConflict(canonical.id, input.displayName)) {
      throw new DriveError("name_conflict");
    }
    const staging = input.destination ? this.#uploadStaging : undefined;
    if (input.destination && (!staging || input.folderId !== null || input.mediaType.toLowerCase() !== "application/pdf")) {
      throw new DriveError("invalid_state");
    }
    try {
      return await this.#drive.createMultipartUpload(actor.id, input, staging ? (repositories, file) => {
        this.#requireActiveActor(actor, repositories);
        this.#requireMember(actor.id, canonical.id, repositories);
        staging.reserve(actor, canonical.id, file);
      } : undefined);
    } catch (error: unknown) {
      this.#mapDefaultUploadError(error);
    }
  }

  async completeDefaultMultipartUpload(
    actor: AuthenticatedAccount,
    fileId: string,
    version: string,
  ): Promise<StoredFile> {
    const canonical = this.#requireDefaultUploadActor(actor);
    const existing = this.#completedDefaultUpload(actor, canonical, fileId);
    if (existing) {
      this.#notifyHoldingAvailable(actor, canonical.id, existing);
      return existing;
    }
    try {
      const completed = await this.#drive.completeMultipartUpload(
        actor.id,
        fileId,
        version,
        "account",
        (transaction, activated, now) => {
          this.#routeActivatedUpload(transaction, actor, canonical.id, activated, now);
        },
      );
      this.#notifyHoldingAvailable(actor, canonical.id, completed);
      return completed;
    } catch (error: unknown) {
      this.#mapDefaultUploadError(error);
    }
  }

  publishStagedUpload(actor: AuthenticatedAccount, libraryId: string, fileId: string, sourceId: string): void {
    const file = this.#persistence.runInTransaction(repositories => {
      this.#requireActiveActor(actor, repositories);
      const current = repositories.files.findById(actor.id, fileId);
      const source = repositories.files.findCurrentDocumentSource(fileId);
      if (!current || current.state !== "active" || source?.sourceId !== sourceId || !sourceMatchesFile(source, current)) {
        throw new LibraryError("not_found");
      }
      if (actor.role === "owner" && repositories.libraries.hasAvailableNameConflict(libraryId, current.displayName)) {
        throw new DriveError("name_conflict");
      }
      this.#intakeActivatedFile(repositories, actor, libraryId, current, this.#now());
      return current;
    });
    this.#notifyHoldingAvailable(actor, libraryId, file);
  }

  #routeActivatedUpload(repositories: RepositorySet, actor: AuthenticatedAccount, libraryId: string, file: StoredFile, now: Date): void {
    this.#requireActiveActor(actor, repositories);
    this.#requireMember(actor.id, libraryId, repositories);
    if (!this.#uploadStaging?.activate(actor, libraryId, file, now)) {
      this.#intakeActivatedFile(repositories, actor, libraryId, file, now);
    }
  }

  #requireDefaultUploadActor(actor: AuthenticatedAccount): Library {
    const repositories = this.#persistence.repositories;
    const canonical = repositories.libraries.findDefault();
    const current = repositories.accounts.findById(actor.id);
    if (!canonical || !current || current.state !== "active" || current.role !== actor.role) {
      throw new DriveError("not_found");
    }
    return canonical;
  }

  #completedDefaultUpload(actor: AuthenticatedAccount, canonical: Library, fileId: string): StoredFile | null {
    const repositories = this.#persistence.repositories;
    const existingHolding = repositories.libraries.findHoldingByFile(canonical.id, fileId);
    if (existingHolding?.file.uploadedByAccountId !== actor.id) return null;
    const shared = repositories.files.findByDomainId(canonical.ownerDomainId, fileId);
    return shared?.state === "active" ? shared : null;
  }

  listMembers(actor: AuthenticatedAccount, libraryId: string): LibraryMemberView[] {
    const repositories = this.#persistence.repositories;
    this.#requireManager(actor.id, libraryId, repositories);
    return repositories.libraries.listMemberships(libraryId).map((membership) => {
      const account = repositories.accounts.findById(membership.accountId);
      return {
        accountId: membership.accountId,
        loginName: account?.loginName ?? null,
        role: membership.role,
        state: account?.state ?? "missing",
        createdAt: membership.createdAt.toISOString(),
        updatedAt: membership.updatedAt.toISOString(),
      };
    });
  }

  addMember(actor: AuthenticatedAccount, libraryId: string, accountId: string, role: LibraryRole): LibraryMemberView {
    return this.#persistence.runInTransaction((repositories) => {
      this.#requireManager(actor.id, libraryId, repositories);
      const account = repositories.accounts.findById(accountId);
      if (!account) throw new LibraryError("not_found");
      if (account.state !== "active") throw new LibraryError("invalid_state");
      if (repositories.libraries.findMembership(libraryId, accountId)) throw new LibraryError("conflict");
      const now = this.#now();
      try {
        repositories.libraries.createMembership({ libraryId, accountId, role, createdAt: now, updatedAt: now });
      } catch (error: unknown) {
        if (this.#isConstraint(error)) throw new LibraryError("conflict", { cause: error });
        throw error;
      }
      recordAuditEvent(repositories, {
        action: "libraries.membership_add",
        actorKind: "account",
        actorAccountId: actor.id,
        targetId: libraryId,
        outcome: "succeeded",
        reason: null,
        occurredAt: now,
      });
      return this.#memberView(repositories, libraryId, accountId)!;
    });
  }

  changeMemberRole(actor: AuthenticatedAccount, libraryId: string, accountId: string, role: LibraryRole): LibraryMemberView {
    return this.#persistence.runInTransaction((repositories) => {
      this.#requireManager(actor.id, libraryId, repositories);
      const current = repositories.libraries.findMembership(libraryId, accountId);
      if (!current) throw new LibraryError("not_found");
      if (current.role === role) return this.#memberView(repositories, libraryId, accountId)!;
      const now = this.#now();
      try {
        if (!repositories.libraries.updateMembershipRole(libraryId, accountId, current.role, role, now)) {
          throw new LibraryError("conflict");
        }
      } catch (error: unknown) {
        if (error instanceof LibraryError) throw error;
        if (this.#isConstraint(error)) throw new LibraryError("invalid_state", { cause: error });
        throw error;
      }
      recordAuditEvent(repositories, {
        action: "libraries.membership_change",
        actorKind: "account",
        actorAccountId: actor.id,
        targetId: libraryId,
        outcome: "succeeded",
        reason: null,
        occurredAt: now,
      });
      return this.#memberView(repositories, libraryId, accountId)!;
    });
  }

  removeMember(actor: AuthenticatedAccount, libraryId: string, accountId: string): void {
    this.#persistence.runInTransaction((repositories) => {
      this.#requireManager(actor.id, libraryId, repositories);
      const current = repositories.libraries.findMembership(libraryId, accountId);
      if (!current) throw new LibraryError("not_found");
      try {
        if (!repositories.libraries.deleteMembership(libraryId, accountId)) throw new LibraryError("conflict");
      } catch (error: unknown) {
        if (error instanceof LibraryError) throw error;
        if (this.#isConstraint(error)) throw new LibraryError("invalid_state", { cause: error });
        throw error;
      }
      recordAuditEvent(repositories, {
        action: "libraries.membership_remove",
        actorKind: "account",
        actorAccountId: actor.id,
        targetId: libraryId,
        outcome: "succeeded",
        reason: null,
        occurredAt: this.#now(),
      });
    });
  }

  listHoldings(accountId: string, libraryId: string, limit = 100): LibraryHoldingView[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new LibraryError("invalid_input");
    const repositories = this.#persistence.repositories;
    const library = this.#requireMember(accountId, libraryId, repositories);
    const holdings = repositories.libraries.listHoldings(libraryId, limit);
    return projectLibraryHoldings(library.ownerDomainId, holdings, repositories).map((item) => item.holding);
  }

  getHolding(accountId: string, libraryId: string, fileId: string): LibraryHoldingView {
    const repositories = this.#persistence.repositories;
    const { library, holding } = this.#requireReadableHolding(accountId, libraryId, fileId, repositories);
    return projectLibraryHoldings(library.ownerDomainId, [holding], repositories)[0]!.holding;
  }

  listHoldingsSorted(
    accountId: string,
    libraryId: string,
    sort: unknown,
    cursor: string | null,
    limit = 50,
  ): { holdings: LibraryHoldingView[]; nextCursor: string | null; canQueue: boolean } {
    return this.#holdingPage(accountId, libraryId, sort, cursor, limit);
  }

  #holdingPage(
    accountId: string,
    libraryId: string,
    sort: unknown,
    cursor: string | null,
    limit: number,
    filter?: CatalogueDiscoveryFilter,
  ) {
    if (!isLibraryHoldingSort(sort)) throw new HoldingSortError("invalid_sort");
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new LibraryError("invalid_input");
    let after: HoldingSortCursor | null = null;
    if (cursor !== null && cursor !== "") {
      after = decodeHoldingSortCursor(cursor, sort);
      if (!after) throw new HoldingSortError("invalid_cursor");
    }
    return this.#persistence.runInTransaction((repositories) => {
      const {library, canCatalogue} = this.#requireAccess(accountId,libraryId,repositories);
      const page = filter === undefined
        ? repositories.libraries.listHoldingsSorted(library.id, sort, after, limit + 1)
        : repositories.libraries.listCataloguePage(library.id, filter, after, limit + 1);
      const hasMore = page.length > limit;
      const visible = page.slice(0, limit);
      const projected = projectLibraryHoldings(library.ownerDomainId, visible, repositories).map((item) => item.holding);
      let nextCursor: string | null = null;
      if (hasMore && visible.length > 0) {
        const last = visible[visible.length - 1]!;
        nextCursor = encodeHoldingSortCursor(holdingSortCursorFor(sort, last, projected[projected.length - 1]!, page[limit]!));
      }
      return {
        holdings: projected,
        canQueue:canCatalogue,
        nextCursor,
      };
    });
  }

  catalogueMatchPage(accountId: string, libraryId: string, cursor: string | null) {
    const after = cursor === null ? null : decodeHoldingSortCursor(cursor, "newest");
    if (cursor !== null && !after) throw new HoldingSortError("invalid_cursor");
    return this.#persistence.runInTransaction(repositories => {
      if (!this.#requireAccess(accountId, libraryId, repositories).canCatalogue) throw new LibraryError("not_found");
      // This is a page size, not a ceiling on the number of files in a Library.
      const limit = 4096;
      const rows = repositories.libraries.catalogueMatchRows(libraryId, after, limit + 1);
      const last = rows[limit - 1];
      const nextCursor = rows.length > limit && last ? encodeHoldingSortCursor({
        sort:"newest", primary:last.createdAt, secondary:last.artifactId,
        fileId:rows[limit]!.artifactId === last.artifactId ? last.id : "",
      }) : null;
      const entries = rows.slice(0, limit).filter(row => catalogueCompleteness(row) === "uncatalogued")
        .map(({id, displayName, sizeBytes, mediaType, artifactId, versionId, sourceId}) => ({
          holding:{file:{id, displayName, sizeBytes, mediaType}, artifactId, versionId}, sourceId,
        }));
      return {entries, nextCursor};
    });
  }

  /** Batch cataloguing and the Agent page through matching PDFs only. */
  discoverCatalogue(accountId: string, libraryId: string, filter: CatalogueDiscoveryFilter, cursor: string | null, limit: number): CatalogueDiscoveryPage {
    if (filter !== "all" && filter !== "uncatalogued" && filter !== "incomplete") throw new LibraryError("invalid_input");
    return this.#persistence.runInTransaction((repositories) => {
      const page = this.#holdingPage(accountId, libraryId, "newest", cursor, limit, filter);
      const candidates = page.holdings.map(holding => ({holding, catalogue: catalogueCompleteness(holding)}));
      const processing = new Map(repositories.libraries.catalogueProcessing(libraryId, accountId, candidates.map(row => row.holding.file.id))
        .map(row => [row.fileId, row]));
      const entries: CatalogueDiscoveryPage["entries"] = candidates.map(row => {
        const status = processing.get(row.holding.file.id);
        if (!status) throw new LibraryError("concurrent_change");
        return { ...row, sourceId: status.sourceId,
          retainedOcr: status.sourceId === null ? "no_current_source" : status.sharedOcr ? "shared" : status.ownOcr ? "personal" : "none",
          sharedIndex: status.sourceId === null ? "no_current_source" : status.sharedIndex ? "indexed" : "unindexed" };
      });
      return { entries, nextCursor: page.nextCursor, canQueue:page.canQueue };
    });
  }

  /** Keep titles and paging traffic on the server. Each page rechecks access in
   * a short transaction, including pages with no matching PDFs. */
  async summarizeUncatalogued(accountId: string, libraryId: string, cancelled?: () => boolean) {
    const digest = createHash("sha256");
    const files = new Set<string>();
    const cursors = new Set<string>();
    let canQueue: boolean | undefined;
    let noRetainedOcrCount = 0, noSharedIndexCount = 0, noCurrentSourceCount = 0;
    let cursor: string | null = null;
    do {
      if (cursor !== null) await setImmediate();
      if (cancelled?.()) throw new LibraryError("concurrent_change");
      const page = this.discoverCatalogue(accountId, libraryId, "uncatalogued", cursor, 100);
      if (cursor !== null && page.canQueue !== canQueue) throw new LibraryError("concurrent_change");
      canQueue = page.canQueue;
      for (const { holding, sourceId, retainedOcr, sharedIndex } of page.entries) {
        const fileId = holding.file.id;
        if (files.has(fileId)) throw new LibraryError("concurrent_change");
        files.add(fileId);
        if (retainedOcr === "none") noRetainedOcrCount++;
        if (sharedIndex === "unindexed") noSharedIndexCount++;
        if (sourceId === null) noCurrentSourceCount++;
        digest.update(JSON.stringify([fileId, sourceId, retainedOcr, sharedIndex]));
      }
      cursor = page.nextCursor;
      if (cursor !== null) {
        if (!decodeHoldingSortCursor(cursor, "newest") || cursors.has(cursor)) throw new LibraryError("concurrent_change");
        cursors.add(cursor);
      }
    } while (cursor !== null);
    return { uncataloguedPdfCount: files.size, noRetainedOcrCount, noSharedIndexCount, noCurrentSourceCount,
      identityDigest: digest.digest("hex") };
  }

  searchHoldings(
    accountId: string,
    libraryId: string,
    rawQuery: string,
    limit: number,
    cursor: string | null,
    filters: LibrarySearchFilters = {},
    sort = "relevance",
    mode: import("./search.js").LibrarySearchMode = "hybrid",
    resourceIds?: readonly string[],
  ): LibrarySearchPage {
    // Effective-authority filtering is the first step: a non-member, a
    // disabled account, or a guessed library id throws not_found before any
    // matching, counting, ranking, or pagination can observe the corpus.
    return this.#persistence.runInTransaction((repositories) => {
      const library = this.#requireMember(accountId, libraryId, repositories);
      const search = prepareSearch(rawQuery, limit, cursor, filters, sort, { accountId, libraryId, ...(resourceIds && { resourceIds }) }, mode);
      repositories.libraries.refreshSearchProjection(library.ownerDomainId, mode);
      const candidates = repositories.libraries.searchHoldingsPage(library.id, search, accountId);
      const visible = candidates.slice(0, limit);
      const projected = projectLibraryHoldings(library.ownerDomainId, visible.map((item) => item.holding), repositories);
      return {
        results: projected.map(({ holding, searchable }) => ({ ...toSearchResult(searchable), holding })),
        nextCursor: candidates.length > limit && visible.length > 0
          ? encodeSearchCursor(search.identity, visible[visible.length - 1]!.key) : null,
      };
    });
  }

  recycleHolding(actor: AuthenticatedAccount, libraryId: string, fileId: string, expectedVersion: string): void {
    this.#persistence.runInTransaction((repositories) => {
      const library = this.#requireRecycleAuthority(actor, libraryId, repositories);
      const holding = repositories.libraries.findHoldingByFile(library.id, fileId);
      if (!holding) throw new LibraryError("not_found");
      const file = repositories.files.findByDomainId(library.ownerDomainId, holding.file.id);
      if (!file || file.state !== "active") throw new LibraryError("not_found");
      assertOpaqueVersion(expectedVersion);
      if (driveEntryVersion(file) !== expectedVersion) throw new LibraryError("concurrent_change");

      const now = this.#now();
      const groupId = this.#createId();
      if (!repositories.recycle.createGroupForDomain({
        id: groupId,
        ownerDomainId: library.ownerDomainId,
        createdByAccountId: actor.id,
        rootKind: "file",
        rootId: file.id,
        folderCount: 0,
        fileCount: 1,
        createdAt: now,
      })) {
        throw new LibraryError("invalid_state");
      }
      if (!repositories.recycle.recycleFileForDomain(
        library.ownerDomainId,
        file.id,
        groupId,
        file.revision,
        now,
      )) {
        throw new LibraryError("concurrent_change");
      }
      recordAuditEvent(repositories, {
        action: "drive.file_recycle",
        actorKind: "account",
        actorAccountId: actor.id,
        targetId: file.id,
        outcome: "succeeded",
        reason: null,
        occurredAt: now,
      });
    });
  }

  listRecycle(actor: AuthenticatedAccount, libraryId: string): LibraryRecycleFileView[] {
    const repositories = this.#persistence.repositories;
    const library = this.#requireManager(actor.id, libraryId, repositories);
    return repositories.libraries.listRecycledHoldings(library.id).map((holding) => {
      const file = repositories.files.findByDomainId(library.ownerDomainId, holding.file.id);
      if (!file || file.state !== holding.file.state) throw new LibraryError("invalid_state");
      return mapRecycleFile(holding, file);
    });
  }

  async restoreHolding(
    actor: AuthenticatedAccount,
    libraryId: string,
    fileId: string,
    expectedVersion: string,
  ): Promise<void> {
    const repositories = this.#persistence.repositories;
    const library = this.#requireRecycleAuthority(actor, libraryId, repositories);
    const holding = repositories.libraries.findRecycledHoldingByFile(library.id, fileId);
    if (!holding) throw new LibraryError("not_found");
    const file = repositories.files.findByDomainId(library.ownerDomainId, holding.file.id);
    if (!file || file.state !== "deleted") throw new LibraryError("not_found");
    assertOpaqueVersion(expectedVersion);
    if (driveEntryVersion(file) !== expectedVersion) throw new LibraryError("concurrent_change");
    const group = this.#requireSingleFileRecycleGroup(repositories, library.ownerDomainId, file.id);

    await this.#drive.verifyAuthorizedFileForRestore(file);

    this.#persistence.runInTransaction((transaction) => {
      const currentLibrary = this.#requireRecycleAuthority(actor, libraryId, transaction);
      const currentHolding = transaction.libraries.findRecycledHoldingByFile(currentLibrary.id, fileId);
      if (!currentHolding) throw new LibraryError("not_found");
      const current = transaction.files.findByDomainId(currentLibrary.ownerDomainId, currentHolding.file.id);
      if (!current || current.state !== "deleted") throw new LibraryError("not_found");
      if (driveEntryVersion(current) !== expectedVersion) throw new LibraryError("concurrent_change");
      const currentGroup = this.#requireSingleFileRecycleGroup(
        transaction,
        currentLibrary.ownerDomainId,
        current.id,
      );
      if (currentGroup.id !== group.id) throw new LibraryError("concurrent_change");

      const now = this.#now();
      if (!transaction.recycle.restoreFileForDomain(
        currentLibrary.ownerDomainId,
        current.id,
        currentGroup.id,
        current.revision,
        now,
      )) {
        throw new LibraryError("concurrent_change");
      }
      if (!transaction.recycle.deleteGroupForDomain(currentLibrary.ownerDomainId, currentGroup.id)) {
        throw new LibraryError("invalid_state");
      }
      recordAuditEvent(transaction, {
        action: "drive.file_restore",
        actorKind: "account",
        actorAccountId: actor.id,
        targetId: current.id,
        outcome: "succeeded",
        reason: null,
        occurredAt: now,
      });
    });
  }

  async permanentlyDeleteHolding(
    actor: AuthenticatedAccount,
    libraryId: string,
    fileId: string,
    expectedVersion: string,
  ): Promise<void> {
    const owner = requireOwner(actor);
    assertOpaqueVersion(expectedVersion);
    const repositories = this.#persistence.repositories;
    const library = this.#requireRecycleAuthority(owner, libraryId, repositories);

    const holding = repositories.libraries.findRecycledHoldingByFile(library.id, fileId);
    const file = repositories.files.findByDomainId(library.ownerDomainId, fileId);
    if (!holding || !file || file.state !== holding.file.state) throw new LibraryError("not_found");
    if (driveEntryVersion(file) !== expectedVersion) throw new LibraryError("concurrent_change");
    const group = this.#requireSingleFileRecycleGroup(repositories, library.ownerDomainId, file.id);
    const research = repositories.research;
    if (!research || !repositories.libraries.verifyRecycledHoldingExclusive(
      library.id,
      group.id,
      holding.recordId,
      holding.artifactId,
      holding.versionId,
      file.id,
      file.state,
      file.state === "deleted" ? "attached" : "detached",
    )) {
      throw new LibraryError("conflict");
    }

    try {
      await this.#drive.permanentlyDeleteFileForDomain(
        library.ownerDomainId,
        file.id,
        expectedVersion,
        owner.id,
        (transaction, current, now) => {
          const currentLibrary = this.#requireRecycleAuthority(owner, libraryId, transaction);
          const currentGroup = this.#requireSingleFileRecycleGroup(
            transaction,
            currentLibrary.ownerDomainId,
            file.id,
          );
          if (currentGroup.id !== group.id) throw new LibraryError("concurrent_change");

          if (current.state === "deleted") {
            if (
              driveEntryVersion(current) !== expectedVersion
              || !transaction.libraries.verifyRecycledHoldingExclusive(
                currentLibrary.id,
                currentGroup.id,
                holding.recordId,
                holding.artifactId,
                holding.versionId,
                current.id,
                "deleted",
                "attached",
              )
            ) {
              throw new LibraryError("concurrent_change");
            }
            const artifact = transaction.research?.findArtifactByStoredFileForDomain(
              currentLibrary.ownerDomainId,
              current.id,
            );
            const version = transaction.research?.findVersionForDomain(
              currentLibrary.ownerDomainId,
              holding.artifactId,
            );
            if (
              !artifact
              || artifact.id !== holding.artifactId
              || artifact.recordId !== holding.recordId
              || artifact.attachmentState !== "attached"
              || !version
              || version.id !== holding.versionId
              || version.storedFileId !== current.id
              || !transaction.research?.updateArtifactStateForDomain(
                currentLibrary.ownerDomainId,
                holding.recordId,
                holding.artifactId,
                "attached",
                "detached",
                now,
              )
            ) {
              throw new LibraryError("concurrent_change");
            }
          } else if (
            current.state !== "purging"
            || !transaction.libraries.verifyRecycledHoldingExclusive(
              currentLibrary.id,
              currentGroup.id,
              holding.recordId,
              holding.artifactId,
              holding.versionId,
              current.id,
              "purging",
              "detached",
            )
          ) {
            throw new LibraryError("concurrent_change");
          }
        },
      );
    } catch (error: unknown) {
      if (error instanceof DriveError) {
        throw error;
      }
      if (error instanceof LibraryError) {
        throw error;
      }
      throw new LibraryError("invalid_state", { cause: error });
    }
  }

  /** Effective Library holding authority only; private account files stay in Drive. */
  canRead(accountId: string, resourceId: string, sourceId: string): boolean {
    const repositories = this.#persistence.repositories;
    if (repositories.accounts.findById(accountId)?.state !== "active") return false;
    for (const { library } of repositories.libraries.listForAccount(accountId)) {
      try {
        const { file } = this.#requireReadableHolding(accountId, library.id, resourceId, repositories);
        if (this.#drive.canReadAuthorizedFile(file, sourceId)) return true;
      } catch (error: unknown) {
        if (!(error instanceof LibraryError) || error.code !== "not_found") throw error;
      }
    }
    return false;
  }

  /** Check exactly the requested domain. A different grant cannot substitute for a lost membership. */
  checkReaderCopies(accountId: string, sources: (DocumentSourceDescriptor & { libraryId?: string })[]) {
    const repositories = this.#persistence.repositories;
    return sources.map(({ resourceId, sourceId, libraryId }) => {
      const identity = { resourceId, sourceId, ...(libraryId && { libraryId }) };
      const denied = { ...identity, status: "denied" as const };
      try {
        const selected = libraryId
          ? this.#requireReadableHolding(accountId, libraryId, resourceId, repositories)
          : { file: repositories.files.findById(accountId, resourceId), holding: null };
        if (!selected.file || selected.file.state !== "active") return denied;
        const check = this.#drive.checkInlineCopy(selected.file, sourceId);
        const holding = selected.holding;
        return { ...identity, ...check, ...(holding && check.status === "current" && {
          artifactId: holding.artifactId, artifactVersionId: holding.versionId,
        }) };
      } catch (error: unknown) {
        if (error instanceof LibraryError && error.code === "not_found") return denied;
        // Operational failures (including an unavailable preview provider) are not revocations.
        throw error;
      }
    });
  }

  async createDownload(
    accountId: string,
    libraryId: string,
    fileId: string,
    disposition: "attachment" | "inline" = "attachment",
  ) {
    const repositories = this.#persistence.repositories;
    const { library, holding, file } = this.#requireReadableHolding(accountId, libraryId, fileId, repositories);
    try {
      const bibliography = repositories.bibliography.findProfile(library.ownerDomainId, holding.recordId);
      const display = composeCatalogueDisplay({
        canonicalTitle: holding.canonicalTitle,
        fallbackDisplayName: file.displayName,
        legacyAuthorLabels: holding.authorLabels,
        bibliography,
      });
      const download = await this.#drive.createDownloadForAuthorizedFile(file, disposition, composeCatalogueFilename(display.title, file.displayName));
      const current = this.#requireReadableHolding(accountId, libraryId, fileId, repositories).holding;
      if (current.artifactId !== holding.artifactId || current.versionId !== holding.versionId) throw new LibraryError("concurrent_change");
      return { ...download, artifactId: current.artifactId, artifactVersionId: current.versionId };
    } catch (error: unknown) {
      throw error;
    }
  }

  submitContribution(actor: AuthenticatedAccount, libraryId: string, artifactId: string): ContributionView {
    return this.#persistence.runInTransaction((repositories) => {
      this.#requireMember(actor.id, libraryId, repositories);
      const candidate = repositories.contributions.findCandidateForSubmission(artifactId, actor.id);
      if (!candidate || candidate.artifactState !== "attached" || candidate.file.state !== "active") {
        throw new LibraryError("not_found");
      }
      const research = repositories.research;
      if (!research || research.countArtifacts(actor.id, candidate.recordId) !== 1) {
        // A Record promotion is terminal. Promoting a subset would either
        // break the Record/Artifact composite FK or disclose unsubmitted
        // siblings, so the accelerated minimum accepts single-Artifact
        // Records only.
        throw new LibraryError("invalid_state");
      }
      if (repositories.contributions.findSubmittedByArtifact(libraryId, artifactId)) {
        throw new LibraryError("conflict");
      }
      const now = this.#now();
      let contribution: LibraryContribution;
      try {
        contribution = repositories.contributions.create({
          id: this.#createId(),
          libraryId,
          artifactId,
          contributorAccountId: actor.id,
          state: "submitted",
          revision: 0,
          submittedAt: now,
          reviewedAt: null,
          reviewedByAccountId: null,
          createdAt: now,
          updatedAt: now,
        });
      } catch (error: unknown) {
        if (this.#isConstraint(error)) throw new LibraryError("conflict", { cause: error });
        throw error;
      }
      recordAuditEvent(repositories, {
        action: "libraries.contribution_submit",
        actorKind: "account",
        actorAccountId: actor.id,
        targetId: contribution.id,
        outcome: "succeeded",
        reason: null,
        occurredAt: now,
      });
      return this.#contributionView(repositories.contributions.findCandidate(libraryId, contribution.id)!);
    });
  }

  listContributions(actor: AuthenticatedAccount, libraryId: string, limit = 100): ContributionView[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new LibraryError("invalid_input");
    this.#requireManager(actor.id, libraryId, this.#persistence.repositories);
    return this.#persistence.repositories.contributions.listSubmitted(libraryId, limit).map((candidate) => this.#contributionView(candidate));
  }

  listMyContributions(actor: AuthenticatedAccount, libraryId: string, limit = 100): ContributionView[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new LibraryError("invalid_input");
    this.#requireMember(actor.id, libraryId, this.#persistence.repositories);
    return this.#persistence.repositories.contributions.listForContributor(libraryId, actor.id, limit).map((candidate) => this.#contributionView(candidate));
  }

  reviewContribution(
    actor: AuthenticatedAccount,
    libraryId: string,
    contributionId: string,
    decision: "approve" | "reject",
  ): ContributionView {
    const reviewed = this.#persistence.runInTransaction((repositories) => {
      if (!contributionReviewer(repositories,libraryId,actor)) throw new LibraryError("not_found");
      const candidate = repositories.contributions.findCandidate(libraryId, contributionId);
      if (!candidate || candidate.contribution.state !== "submitted") throw new LibraryError("not_found");
      const now = this.#now();
      try {
        let updated: LibraryContribution | null;
        if (decision === "approve") {
          const contributor = repositories.accounts.findById(candidate.contribution.contributorAccountId);
          if (
            !contributor
            || contributor.state !== "active"
            || !activeLibraryMembership(repositories, libraryId, contributor.id)
            || candidate.artifactState !== "attached"
            || candidate.file.state !== "active"
            || candidate.file.ownerDomainId !== `account:${contributor.id}`
          ) {
            throw new LibraryError("invalid_state");
          }
          updated = repositories.contributions.promote(
            libraryId,
            contributionId,
            candidate.contribution.revision,
            contributor.id,
            candidate.recordId,
            candidate.contribution.artifactId,
            candidate.versionId,
            candidate.file.id,
            actor.id,
            now,
          );
        } else {
          updated = repositories.contributions.updateState(
            libraryId,
            contributionId,
            candidate.contribution.revision,
            "rejected",
            actor.id,
            now,
          );
        }
        if (!updated) throw new LibraryError("conflict");
        if (decision === "approve" && candidate.file.mediaType?.toLowerCase() === "application/pdf"
          && libraryAccess(repositories, libraryId, actor)?.canCatalogue) {
          this.#recordHoldingAdmission?.(repositories, actor, libraryId, candidate.file.id, now);
        }
        recordAuditEvent(repositories, {
          action: decision === "approve" ? "libraries.contribution_approve" : "libraries.contribution_reject",
          actorKind: "account",
          actorAccountId: actor.id,
          targetId: contributionId,
          outcome: "succeeded",
          reason: null,
          occurredAt: now,
        });
        return this.#contributionView(repositories.contributions.findCandidate(libraryId, contributionId)!);
      } catch (error: unknown) {
        if (error instanceof LibraryError) throw error;
        if (this.#isConstraint(error) || error instanceof Error && /promotion .* changed|state changed/i.test(error.message)) {
          throw new LibraryError("conflict", { cause: error });
        }
        throw error;
      }
    });
    if (decision === "approve") this.#notifyHoldingAvailable(actor, libraryId, reviewed.file);
    return reviewed;
  }

  #notifyHoldingAvailable(actor: AuthenticatedAccount, libraryId: string, file: Pick<StoredFile, "id" | "mediaType">): void {
    const repositories = this.#persistence.repositories;
    if (file.mediaType?.toLowerCase() !== "application/pdf" || !this.#onHoldingAvailable
      || !repositories.libraries.findHoldingByFile(libraryId, file.id)
      || !libraryAccess(repositories, libraryId, actor)?.canCatalogue) return;
    const listener = this.#onHoldingAvailable;
    queueMicrotask(() => {
      void listener(actor, libraryId, file.id).catch(() => {
        // The job is already durable in the admission transaction. This is
        // only a wake-up; the startup/periodic reconciler survives its loss.
      });
    });
  }

  withdrawContribution(actor: AuthenticatedAccount, libraryId: string, contributionId: string): ContributionView {
    return this.#persistence.runInTransaction((repositories) => {
      this.#requireActiveActor(actor, repositories);
      const candidate = repositories.contributions.findCandidate(libraryId, contributionId);
      if (!candidate || candidate.contribution.contributorAccountId !== actor.id || candidate.contribution.state !== "submitted") {
        throw new LibraryError("not_found");
      }
      const now = this.#now();
      const updated = repositories.contributions.updateState(
        libraryId,
        contributionId,
        candidate.contribution.revision,
        "withdrawn",
        actor.id,
        now,
      );
      if (!updated) throw new LibraryError("conflict");
      recordAuditEvent(repositories, {
        action: "libraries.contribution_withdraw",
        actorKind: "account",
        actorAccountId: actor.id,
        targetId: contributionId,
        outcome: "succeeded",
        reason: null,
        occurredAt: now,
      });
      return this.#contributionView(repositories.contributions.findCandidate(libraryId, contributionId)!);
    });
  }

  async createContributionDownload(
    actor: AuthenticatedAccount,
    libraryId: string,
    contributionId: string,
    disposition: "attachment" | "inline" = "attachment",
  ) {
    const repositories = this.#persistence.repositories;
    const candidate = repositories.contributions.findCandidate(libraryId, contributionId);
    if (!candidate) throw new LibraryError("not_found");
    const isContributor = candidate.contribution.contributorAccountId === actor.id
      && repositories.accounts.findById(actor.id)?.state === "active";
    const membership = activeLibraryMembership(repositories, libraryId, actor);
    const canReview = (membership?.role === "manager" && candidate.contribution.state === "submitted")
      || (membership !== null && candidate.contribution.state === "approved");
    const canContributorRead = candidate.contribution.state !== "approved" && isContributor;
    if (!canContributorRead && !canReview) throw new LibraryError("not_found");
    const file = repositories.files.findByDomainId(candidate.file.ownerDomainId, candidate.file.id);
    if (!file) throw new LibraryError("not_found");
    return this.#drive.createDownloadForAuthorizedFile(file, disposition);
  }

  #summary(library: Library, role: LibraryRole): LibrarySummary {
    return {
      id: library.id,
      name: library.name,
      role,
      isDefault: library.isDefault,
      createdAt: library.createdAt.toISOString(),
    };
  }

  #intakeActivatedFile(
    repositories: RepositorySet,
    actor: AuthenticatedAccount,
    canonicalLibraryId: string,
    file: StoredFile,
    now: Date,
  ): void {
    this.#requireActiveActor(actor, repositories);
    const library = this.#requireMember(actor.id, canonicalLibraryId, repositories);
    if (!library.isDefault || file.state !== "active") throw new LibraryError("invalid_state");

    const research = repositories.research;
    if (!research) throw new LibraryError("invalid_state");
    let artifact = research.findArtifactByStoredFile(actor.id, file.id);
    if (!artifact) {
      const record = research.createRecord({
        id: this.#createId(),
        ownerId: actor.id,
        label: file.displayName,
        createdAt: now,
        updatedAt: now,
      });
      artifact = research.createArtifact({
        id: this.#createId(),
        ownerId: actor.id,
        recordId: record.id,
        attachmentState: "detached",
        createdAt: now,
        updatedAt: now,
      });
      research.createVersion({
        id: this.#createId(),
        ownerId: actor.id,
        artifactId: artifact.id,
        storedFileId: file.id,
        createdAt: now,
        updatedAt: now,
      });
      artifact = research.updateArtifactState(
        actor.id,
        record.id,
        artifact.id,
        "detached",
        "attached",
        now,
      );
      if (!artifact) throw new LibraryError("conflict");
    }

    if (artifact.attachmentState !== "attached" || research.countArtifacts(actor.id, artifact.recordId) !== 1) {
      throw new LibraryError("invalid_state");
    }
    if (repositories.contributions.findLatestByArtifact(canonicalLibraryId, artifact.id)) return;

    const contribution = repositories.contributions.create({
      id: this.#createId(),
      libraryId: canonicalLibraryId,
      artifactId: artifact.id,
      contributorAccountId: actor.id,
      state: "submitted",
      revision: 0,
      submittedAt: now,
      reviewedAt: null,
      reviewedByAccountId: null,
      createdAt: now,
      updatedAt: now,
    });

    if (actor.role === "member") {
      recordAuditEvent(repositories, {
        action: "libraries.contribution_submit",
        actorKind: "account",
        actorAccountId: actor.id,
        targetId: contribution.id,
        outcome: "succeeded",
        reason: null,
        occurredAt: now,
      });
      return;
    }

    const candidate = repositories.contributions.findCandidate(canonicalLibraryId, contribution.id);
    if (!candidate) throw new LibraryError("invalid_state");
    const promoted = repositories.contributions.promote(
      canonicalLibraryId,
      contribution.id,
      contribution.revision,
      actor.id,
      candidate.recordId,
      candidate.contribution.artifactId,
      candidate.versionId,
      candidate.file.id,
      actor.id,
      now,
    );
    if (!promoted) throw new LibraryError("conflict");
    if (file.mediaType?.toLowerCase() === "application/pdf") {
      this.#recordHoldingAdmission?.(repositories, actor, canonicalLibraryId, file.id, now);
    }
    recordAuditEvent(repositories, {
      action: "libraries.resource_admit",
      actorKind: "account",
      actorAccountId: actor.id,
      targetId: contribution.id,
      outcome: "succeeded",
      reason: null,
      occurredAt: now,
    });
  }

  #contributionView(candidate: ContributionCandidate): ContributionView {
    return {
      id: candidate.contribution.id,
      libraryId: candidate.contribution.libraryId,
      artifactId: candidate.contribution.artifactId,
      state: candidate.contribution.state,
      revision: candidate.contribution.revision,
      recordId: candidate.recordId,
      recordLabel: candidate.recordLabel,
      submitterLoginName: candidate.submitterLoginName,
      file: {
        id: candidate.file.id,
        displayName: candidate.file.displayName,
        mediaType: candidate.file.mediaType,
        sizeBytes: candidate.file.sizeBytes,
        state: candidate.file.state,
      },
      submittedAt: candidate.contribution.submittedAt.toISOString(),
      reviewedAt: candidate.contribution.reviewedAt?.toISOString() ?? null,
    };
  }

  #requireActiveActor(actor: AuthenticatedAccount, repositories: RepositorySet): void {
    const current = repositories.accounts.findById(actor.id);
    if (!current || current.state !== "active" || current.role !== actor.role) {
      throw new LibraryError("authorization_denied");
    }
  }

  /** Runs read-only work for a current member in the same transaction as the membership check (ADR-059 §7). */
  withMember<T>(accountId: string, libraryId: string, work: (library: { id: string; ownerDomainId: string }) => T): T {
    return this.#persistence.runInTransaction((repositories) => {
      const library = this.#requireMember(accountId, libraryId, repositories);
      return work({ id: library.id, ownerDomainId: library.ownerDomainId });
    });
  }

  #requireMember(accountId: string, libraryId: string, repositories: RepositorySet): Library {
    return this.#requireAccess(accountId,libraryId,repositories).library;
  }

  #requireAccess(accountId: string, libraryId: string, repositories: RepositorySet) {
    const access = libraryAccess(repositories, libraryId, accountId);
    if (!access) throw new LibraryError("not_found");
    return access;
  }

  #requireReadableHolding(accountId: string, libraryId: string, fileId: string, repositories: RepositorySet) {
    const library = this.#requireMember(accountId, libraryId, repositories);
    const holding = repositories.libraries.findHoldingByFile(library.id, fileId);
    if (!holding) throw new LibraryError("not_found");
    const file = repositories.files.findByDomainId(library.ownerDomainId, fileId);
    if (!file) throw new LibraryError("not_found");
    return { library, holding, file };
  }

  #requireManager(accountId: string, libraryId: string, repositories: RepositorySet): Library {
    const access = libraryAccess(repositories, libraryId, accountId);
    if (access?.membership.role !== "manager") throw new LibraryError("not_found");
    return access.library;
  }

  #requireRecycleAuthority(actor: AuthenticatedAccount, libraryId: string, repositories: RepositorySet): Library {
    const access = libraryAccess(repositories, libraryId, actor);
    if (access?.membership.role !== "manager") throw new LibraryError("not_found");
    requireOwner(actor);
    return access.library;
  }

  #requireSingleFileRecycleGroup(
    repositories: RepositorySet,
    ownerDomainId: string,
    fileId: string,
  ): DomainRecycleGroup {
    const group = repositories.recycle.findGroupByRootForDomain(ownerDomainId, "file", fileId);
    if (
      !group ||
      group.folderCount !== 0 ||
      group.fileCount !== 1 ||
      repositories.recycle.listFolderIdsForDomain(ownerDomainId, group.id).length !== 0
    ) {
      throw new LibraryError("invalid_state");
    }
    const fileIds = repositories.recycle.listFileIdsForDomain(ownerDomainId, group.id);
    if (fileIds.length !== 1 || fileIds[0] !== fileId) throw new LibraryError("invalid_state");
    return group;
  }

  #memberView(repositories: RepositorySet, libraryId: string, accountId: string): LibraryMemberView | null {
    const membership = repositories.libraries.findMembership(libraryId, accountId);
    if (!membership) return null;
    const account = repositories.accounts.findById(accountId);
    return {
      accountId,
      loginName: account?.loginName ?? null,
      role: membership.role,
      state: account?.state ?? "missing",
      createdAt: membership.createdAt.toISOString(),
      updatedAt: membership.updatedAt.toISOString(),
    };
  }

  #mapDefaultUploadError(error: unknown): never {
    if (error instanceof DriveError) throw error;
    if (error instanceof LibraryError) {
      throw new DriveError(
        error.code === "not_found" || error.code === "authorization_denied" ? "not_found" : "invalid_state",
        { cause: error },
      );
    }
    if (this.#isNameConflict(error)) throw new DriveError("name_conflict", { cause: error });
    if (this.#isConstraint(error)) throw new DriveError("invalid_state", { cause: error });
    throw error;
  }

  #isNameConflict(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    const candidate = error as { code?: unknown };
    return (candidate.code === "SQLITE_CONSTRAINT_UNIQUE" || candidate.code === "SQLITE_CONSTRAINT")
      && /owner_domain_id/i.test(error.message)
      && /display_name/i.test(error.message);
  }

  #isConstraint(error: unknown): boolean {
    return error instanceof Error && (
      /(constraint failed|library requires|membership requires)/i.test(error.message) ||
      error.message === "canonical Library role follows account authority" ||
      error.message === "canonical Library membership is automatic"
    );
  }
}
