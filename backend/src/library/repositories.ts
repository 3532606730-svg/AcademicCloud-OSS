import type {
  CatalogueDiscoveryFilter,
  Library,
  LibraryHolding,
  LibraryHoldingSort,
  LibraryMembership,
  LibraryRecycledHolding,
  LibraryRole,
  NewLibrary,
  NewLibraryMembership,
} from "./library.js";
import type { HoldingCursor, PreparedSearch, SearchSortKey } from "./search.js";
import type { StoredFileState } from "../drive/file.js";
import type { ScholarlyAttachmentState } from "../research/record.js";

export interface CatalogueMatchRow {
  id: string; displayName: string; sizeBytes: number; mediaType: string;
  artifactId: string; versionId: string; sourceId: string | null; createdAt: string;
  canonicalTitle: string | null; materialClass: string | null;
}

export interface LibraryRepository {
  create(library: NewLibrary): Library;
  findById(id: string): Library | null;
  findDefault(): Library | null;
  listForAccount(accountId: string): Array<{ library: Library; membership: LibraryMembership }>;
  createMembership(membership: NewLibraryMembership): LibraryMembership;
  findMembership(libraryId: string, accountId: string): LibraryMembership | null;
  listMemberships(libraryId: string): LibraryMembership[];
  updateMembershipRole(libraryId: string, accountId: string, expectedRole: LibraryRole, role: LibraryRole, updatedAt: Date): LibraryMembership | null;
  deleteMembership(libraryId: string, accountId: string): boolean;
  listHoldings(libraryId: string, limit: number): LibraryHolding[];
  /** Keyset-paginated holdings after `after` (null = first page), newest first. */
  listHoldingsPage(libraryId: string, after: HoldingCursor | null, limit: number): LibraryHolding[];
  /** Authorization precedes refresh; only this domain's changed records are rebuilt. */
  refreshSearchProjection(ownerDomainId: string, mode: PreparedSearch["mode"]): number;
  /** SQL selects, ranks, sorts and pages before any candidate metadata hydration. */
  searchHoldingsPage(libraryId: string, search: PreparedSearch, accountId?: string): Array<{ holding: LibraryHolding; key: SearchSortKey }>;
  /**
   * Keyset-paginated holdings under a deterministic server-side sort. `after`
   * carries the sort's own comparison fields: primary (ISO timestamp for
   * newest/oldest, pinyin sort key for titles, size for size sorts), secondary
   * tie-break, and the stable file identity for title/size sorts.
   */
  listHoldingsSorted(
    libraryId: string,
    sort: LibraryHoldingSort,
    after: { primary: string; secondary: string; fileId: string } | null,
    limit: number,
  ): LibraryHolding[];
  listCataloguePage(
    libraryId: string,
    filter: CatalogueDiscoveryFilter,
    after: { primary: string; secondary: string; fileId: string } | null,
    limit: number,
  ): LibraryHolding[];
  catalogueMatchRows(libraryId: string, after: { primary: string; secondary: string; fileId: string } | null, limit: number): CatalogueMatchRow[];
  catalogueProcessing(libraryId: string, accountId: string, fileIds: readonly string[]): Array<{
    fileId: string; sourceId: string | null; sharedOcr: number; ownOcr: number; sharedIndex: number;
  }>;
  findHoldingByFile(libraryId: string, fileId: string): LibraryHolding | null;
  activeHoldingFileIds(libraryId: string, fileIds: string[]): string[];
  /** True when an available (pending/active) root file in the library domain already carries this name. */
  hasAvailableNameConflict(libraryId: string, displayName: string): boolean;
  listRecycledHoldings(libraryId: string): LibraryRecycledHolding[];
  findRecycledHoldingByFile(libraryId: string, fileId: string): LibraryRecycledHolding | null;
  verifyRecycledHoldingExclusive(
    libraryId: string,
    groupId: string,
    recordId: string,
    artifactId: string,
    versionId: string,
    fileId: string,
    fileState: Extract<StoredFileState, "deleted" | "purging">,
    attachmentState: ScholarlyAttachmentState,
  ): boolean;
}
