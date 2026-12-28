import { foldHistoricalVariants } from "@academiccloud/compute-contracts/han-fold";
import { TEXT_LIMITS } from "../../retrieval/document-text-model.js";
import {ACTIVE_CATALOGUE_HOLDINGS, CHRONOLOGICAL_HOLDINGS, RECYCLED_CATALOGUE_HOLDINGS} from "./library-holdings.js";
import type { CatalogueMatchRow, LibraryRepository } from "../../library/repositories.js";
import { exactSearchRank, normalizeForMatch, type HoldingCursor, type PreparedSearch, type SearchSortKey } from "../../library/search.js";
import { matchesCombinedSearch, searchTextOrder, searchTextFromOrder } from "../../library/search-projection.js";
import { SqliteSearchProjection } from "./search-projection.js";
import { librarySearchSql, librarySearchPageSql, librarySearchParameters } from "./library-search-query.js";
import { catalogueSortExpression } from "./library-catalogue-sort.js";
import { CATALOGUE_SORTS, catalogueSortKey, isCatalogueSort } from "../../library/catalogue-sort.js";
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
} from "../../library/library.js";
import { catalogueCompleteness } from "../../library/holding-view.js";
import { pinyinSortKey } from "../../library/pinyin.js";
import type { StoredFileState } from "../../drive/file.js";
import type { ScholarlyAttachmentState } from "../../research/record.js";
import type BetterSqlite3 from "better-sqlite3";
import type { SqliteDatabase } from "./database.js";
import { fromDatabaseTimestamp, toDatabaseTimestamp } from "./records.js";

interface LibraryRow {
  id: string;
  owner_domain_id: string;
  name: string;
  is_default: number;
  created_by_account_id: string;
  created_at: string;
  updated_at: string;
}

interface MembershipRow {
  library_id: string;
  account_id: string;
  role: LibraryRole;
  created_at: string;
  updated_at: string;
}

interface LibraryWithMembershipRow extends LibraryRow {
  membership_library_id: string;
  membership_account_id: string;
  membership_role: LibraryRole;
  membership_created_at: string;
  membership_updated_at: string;
}

interface HoldingRow {
  current_source_id: string | null;
  library_id: string;
  record_id: string;
  record_label: string;
  canonical_title: string | null;
  author_labels_json: string;
  artifact_id: string;
  artifact_created_at: string;
  version_id: string;
  version_created_at: string;
  file_id: string;
  uploaded_by_account_id: string;
  folder_id: string | null;
  display_name: string;
  media_type: string | null;
  size_bytes: number;
  file_state: "active";
  file_revision: number;
  file_created_at: string;
  file_updated_at: string;
  file_deleted_at: null;
  file_purged_at: null;
}

interface RecycledHoldingRow {
  library_id: string;
  record_id: string;
  record_label: string;
  canonical_title: string | null;
  artifact_id: string;
  version_id: string;
  file_id: string;
  display_name: string;
  media_type: string | null;
  size_bytes: number;
  file_state: "deleted" | "purging";
  file_revision: number;
  file_updated_at: string;
  file_deleted_at: string;
}

function toLibrary(row: LibraryRow): Library {
  return {
    id: row.id,
    ownerDomainId: row.owner_domain_id,
    name: row.name,
    isDefault: row.is_default === 1,
    createdByAccountId: row.created_by_account_id,
    createdAt: fromDatabaseTimestamp(row.created_at)!,
    updatedAt: fromDatabaseTimestamp(row.updated_at)!,
  };
}

function toMembership(row: MembershipRow): LibraryMembership {
  return {
    libraryId: row.library_id,
    accountId: row.account_id,
    role: row.role,
    createdAt: fromDatabaseTimestamp(row.created_at)!,
    updatedAt: fromDatabaseTimestamp(row.updated_at)!,
  };
}

function toHolding(row: HoldingRow): LibraryHolding {
  const authorLabels = JSON.parse(row.author_labels_json) as unknown;
  if (!Array.isArray(authorLabels) || authorLabels.some((label) => typeof label !== "string")) {
    throw new TypeError("invalid Library author-label projection");
  }
  return {
    libraryId: row.library_id,
    recordId: row.record_id,
    recordLabel: row.record_label,
    canonicalTitle: row.canonical_title,
    authorLabels,
    artifactId: row.artifact_id,
    ...(row.current_source_id && {sourceId:row.current_source_id}),
    artifactCreatedAt: fromDatabaseTimestamp(row.artifact_created_at)!,
    versionId: row.version_id,
    versionCreatedAt: fromDatabaseTimestamp(row.version_created_at)!,
    file: {
      id: row.file_id,
      uploadedByAccountId: row.uploaded_by_account_id,
      folderId: row.folder_id,
      displayName: row.display_name,
      mediaType: row.media_type,
      sizeBytes: row.size_bytes,
      state: row.file_state,
      revision: row.file_revision,
      createdAt: fromDatabaseTimestamp(row.file_created_at)!,
      updatedAt: fromDatabaseTimestamp(row.file_updated_at)!,
      deletedAt: null,
      purgedAt: null,
    },
  };
}

function toRecycledHolding(row: RecycledHoldingRow): LibraryRecycledHolding {
  return {
    libraryId: row.library_id,
    recordId: row.record_id,
    recordLabel: row.record_label,
    canonicalTitle: row.canonical_title,
    artifactId: row.artifact_id,
    versionId: row.version_id,
    file: {
      id: row.file_id,
      displayName: row.display_name,
      mediaType: row.media_type,
      sizeBytes: row.size_bytes,
      state: row.file_state,
      revision: row.file_revision,
      updatedAt: fromDatabaseTimestamp(row.file_updated_at)!,
      deletedAt: fromDatabaseTimestamp(row.file_deleted_at)!,
    },
  };
}

const libraryColumns = `
  libraries.id, libraries.owner_domain_id, libraries.name,
  libraries.is_default,
  libraries.created_by_account_id, libraries.created_at, libraries.updated_at
`;

const membershipColumns = `
  library_memberships.library_id, library_memberships.account_id,
  library_memberships.role, library_memberships.created_at, library_memberships.updated_at
`;

const membershipColumnsWithAliases = `
  library_memberships.library_id AS membership_library_id,
  library_memberships.account_id AS membership_account_id,
  library_memberships.role AS membership_role,
  library_memberships.created_at AS membership_created_at,
  library_memberships.updated_at AS membership_updated_at
`;

const holdingColumns = `
  (SELECT s.source_id FROM document_current_sources s WHERE s.file_id=files.id) AS current_source_id,
  libraries.id AS library_id,
  scholarly_records.id AS record_id,
  scholarly_records.label AS record_label,
  scholarly_record_metadata.canonical_title,
  (
    SELECT json_group_array(ordered_author.canonical_label)
    FROM (
      SELECT scholarly_authorities.canonical_label
      FROM scholarly_record_authority_links
      JOIN scholarly_authorities
        ON scholarly_authorities.id = scholarly_record_authority_links.authority_id
       AND scholarly_authorities.owner_domain_id = scholarly_record_authority_links.owner_domain_id
      WHERE scholarly_record_authority_links.record_id = scholarly_records.id
        AND scholarly_record_authority_links.owner_domain_id = scholarly_records.owner_domain_id
        AND scholarly_record_authority_links.role = 'author'
      ORDER BY scholarly_record_authority_links.position
    ) AS ordered_author
  ) AS author_labels_json,
  scholarly_artifacts.id AS artifact_id,
  scholarly_artifacts.created_at AS artifact_created_at,
  scholarly_artifact_versions.id AS version_id,
  scholarly_artifact_versions.created_at AS version_created_at,
  files.id AS file_id,
  files.uploaded_by_account_id,
  files.folder_id,
  files.display_name,
  files.media_type,
  files.size_bytes,
  files.state AS file_state,
  files.revision AS file_revision,
  files.created_at AS file_created_at,
  files.updated_at AS file_updated_at,
  files.deleted_at AS file_deleted_at,
  files.purged_at AS file_purged_at
`;

const recycledHoldingColumns = `
  libraries.id AS library_id,
  scholarly_records.id AS record_id,
  scholarly_records.label AS record_label,
  scholarly_record_metadata.canonical_title,
  scholarly_artifacts.id AS artifact_id,
  scholarly_artifact_versions.id AS version_id,
  files.id AS file_id,
  files.display_name,
  files.media_type,
  files.size_bytes,
  files.state AS file_state,
  files.revision AS file_revision,
  files.updated_at AS file_updated_at,
  files.deleted_at AS file_deleted_at
`;

/** Effective display title: canonical title when present, otherwise the acquisition filename. */
const effectiveTitle = "COALESCE(NULLIF(scholarly_record_metadata.canonical_title, ''), files.display_name)";

interface SortedAfterParameters {
  libraryId: string;
  afterPrimary: string | number | null;
  afterSecondary: string | null;
  afterFileId: string | null;
  limit: number;
}

type SortedStatement = BetterSqlite3.Statement<SortedAfterParameters, HoldingRow>;
interface SortedStatements {first: SortedStatement; after: SortedStatement}

const chronologicalProfiles = `${CHRONOLOGICAL_HOLDINGS}
      LEFT JOIN scholarly_bibliographic_profiles profile ON profile.record_id=scholarly_records.id
        AND profile.owner_domain_id=libraries.owner_domain_id`;
const timeOrder = ["scholarly_artifacts.created_at", "scholarly_artifacts.id", "files.id"];
function sortedAfterClause(direction: "asc" | "desc", terms: string[]): string {
  const compare = direction === "asc" ? ">" : "<";
  const params = ["@afterPrimary", "@afterSecondary", "@afterFileId"].slice(0, terms.length);
  // SQLite can seek to the tuple. A nullable "OR" here would scan earlier pages again.
  return `AND (${terms.join(", ")}) ${compare} (${params.join(", ")})`;
}

// A bound on speculative look-ahead, never on how many matches can be paged.
const SEARCH_WINDOW = 2048;
interface SearchHit { id: string; rank: number }
interface SearchWindow {
  libraryId: string;
  identity: string;
  accountId: string;
  revision: string;
  start: string;
  after: string;
  offset: number;
  hits: SearchHit[];
  more: boolean;
}

export class SqliteLibraryRepository implements LibraryRepository {
  #catalogueProcessing?: BetterSqlite3.Statement<{ libraryId: string; accountId: string; ids: string },
    { fileId: string; sourceId: string | null; sharedOcr: number; ownOcr: number; sharedIndex: number }>;
  readonly #createDomain;
  readonly #create;
  readonly #findById;
  readonly #findDefault;
  readonly #listForAccount;
  readonly #createMembership;
  readonly #findMembership;
  readonly #listMemberships;
  readonly #updateMembershipRole;
  readonly #deleteMembership;
  readonly #findHoldingByFile;
  readonly #hasAvailableNameConflict;
  readonly #listRecycledHoldings;
  readonly #findRecycledHoldingByFile;
  readonly #verifyRecycledHoldingExclusive;
  readonly #listSorted: ReadonlyMap<LibraryHoldingSort, SortedStatements>;
  #titles?: {libraryId: string; keys: Map<string, string>; characters: number} | undefined;
  readonly #searchProjection: SqliteSearchProjection;
  readonly #searchStatements = new Map<string, BetterSqlite3.Statement<Record<string, string | number | null>, SearchHit>>();
  readonly #pageStatements = new Map<string, BetterSqlite3.Statement<{libraryId: string; page: string}, HoldingRow & {match_rank: number; catalogue_order?: string}>>();
  #window?: SearchWindow;
  readonly #revision;

  constructor(private readonly database: SqliteDatabase, private readonly afterCommit?: (publish: () => void) => void) {
    // total_changes covers this connection, data_version covers every other writer.
    this.#revision = database.prepare<[], {revision: string}>(
      "SELECT total_changes() || ':' || data_version AS revision FROM pragma_data_version");

    // Deterministic Han→pinyin sort keys for the title sorts. Registered before
    // any statement that references pinyin_key(...) is prepared.
    database.function("pinyin_key", { deterministic: true }, (value: unknown) => (
      typeof value === "string" ? pinyinSortKey(value) : ""
    ));
    // Cache only the pure transliteration for a single library scroll. Every page
    // still gets its authorized rows and the exact current titles from SQLite.
    database.function("catalogue_pinyin", { deterministic: true }, (title: string) => {
      const cache = this.#titles;
      const known = cache?.keys.get(title);
      if (known !== undefined) return known;
      const key = pinyinSortKey(title);
      // Bound memory, never the number of records returned.
      if (cache && cache.characters < 2_000_000 && cache.keys.size < 20_000) {
        cache.keys.set(title, key);
        cache.characters += title.length + key.length;
      }
      return key;
    });
    database.function("search_han_fold", { deterministic: true }, foldHistoricalVariants);
    // Test both spellings in one pass over the live name, including after renames.
    database.function("search_filename_matches", { deterministic: true }, (name: string, query: string, folded: string) => {
      const compact = normalizeForMatch(name);
      return compact.includes(query) || (folded && foldHistoricalVariants(compact).includes(folded)) ? 1 : 0;
    });
    database.function("search_text_order", { deterministic: true }, (value: string) => searchTextOrder(value));
    database.function("search_epoch", { deterministic: true }, (value: string) => new Date(value).getTime());
    database.function("search_combined", { deterministic: true }, matchesCombinedSearch);
    database.function("search_exact_rank", { deterministic: true },
      (query: string, title: string | null, filename: string, filters: string | null) =>
        exactSearchRank(query, title, filename, filters ? JSON.parse(filters).exact : null));
    database.function("catalogue_completeness", { deterministic: true },
      (canonicalTitle: string | null, materialClass: string | null) => catalogueCompleteness({canonicalTitle, materialClass}));
    database.function("catalogue_label", { deterministic: true }, (value: string) => value.normalize("NFC").trim() || null);
    database.function("catalogue_sort_key", { deterministic: true }, (sort: string, author: string | null, date: string | null, materialClass: string | null) => {
      if (!isCatalogueSort(sort)) throw new TypeError("invalid catalogue sort");
      return catalogueSortKey(sort, { authorLabels: author === null ? [] : [author], date, materialClass });
    });
    this.#searchProjection = new SqliteSearchProjection(database);
    this.#createDomain = database.prepare<{ domainId: string; createdAt: string }>(`
      INSERT INTO ownership_domains (id, kind, account_id, created_at)
      VALUES (@domainId, 'library', NULL, @createdAt)
    `);
    this.#create = database.prepare<{
      id: string;
      domainId: string;
      name: string;
      isDefault: number;
      createdByAccountId: string;
      createdAt: string;
      updatedAt: string;
    }>(`
      INSERT INTO libraries (id, owner_domain_id, name, created_by_account_id, created_at, updated_at, is_default)
      VALUES (@id, @domainId, @name, @createdByAccountId, @createdAt, @updatedAt, @isDefault)
    `);
    this.#findById = database.prepare<[string], LibraryRow>(`
      SELECT ${libraryColumns} FROM libraries WHERE libraries.id = ?
    `);
    this.#findDefault = database.prepare<[], LibraryRow>(`
      SELECT ${libraryColumns} FROM libraries WHERE libraries.is_default = 1
    `);
    this.#listForAccount = database.prepare<[string], LibraryWithMembershipRow>(`
      SELECT ${libraryColumns}, ${membershipColumnsWithAliases}
      FROM libraries
      JOIN library_memberships ON library_memberships.library_id = libraries.id
      WHERE library_memberships.account_id = ?
      ORDER BY libraries.created_at ASC, libraries.id ASC
    `);
    this.#createMembership = database.prepare<{
      libraryId: string;
      accountId: string;
      role: LibraryRole;
      createdAt: string;
      updatedAt: string;
    }>(`
      INSERT INTO library_memberships (library_id, account_id, role, created_at, updated_at)
      VALUES (@libraryId, @accountId, @role, @createdAt, @updatedAt)
    `);
    this.#findMembership = database.prepare<[string, string], MembershipRow>(`
      SELECT ${membershipColumns}
      FROM library_memberships
      WHERE library_id = ? AND account_id = ?
    `);
    this.#listMemberships = database.prepare<[string], MembershipRow>(`
      SELECT ${membershipColumns}
      FROM library_memberships
      WHERE library_id = ?
      ORDER BY created_at ASC, account_id ASC
    `);
    this.#updateMembershipRole = database.prepare<{
      libraryId: string;
      accountId: string;
      expectedRole: LibraryRole;
      role: LibraryRole;
      updatedAt: string;
    }>(`
      UPDATE library_memberships
      SET role = @role, updated_at = @updatedAt
      WHERE library_id = @libraryId AND account_id = @accountId AND role = @expectedRole
    `);
    this.#deleteMembership = database.prepare<[string, string]>(`
      DELETE FROM library_memberships WHERE library_id = ? AND account_id = ?
    `);
    const sorted = new Map<LibraryHoldingSort, SortedStatements>();
    const sortedSpecs: ReadonlyArray<{
      sort: LibraryHoldingSort;
      direction: "asc" | "desc";
      /** ORDER BY expressions, first = cursor primary, second = cursor secondary, optional third = file identity. */
      terms: string[];
    }> = [
      { sort: "newest", direction: "desc", terms: timeOrder },
      { sort: "oldest", direction: "asc", terms: timeOrder },
      { sort: "title_asc", direction: "asc", terms: [`catalogue_pinyin(${effectiveTitle})`, effectiveTitle, "files.id"] },
      { sort: "title_desc", direction: "desc", terms: [`catalogue_pinyin(${effectiveTitle})`, effectiveTitle, "files.id"] },
      { sort: "size_asc", direction: "asc", terms: ["files.size_bytes", "files.id"] },
      { sort: "size_desc", direction: "desc", terms: ["files.size_bytes", "files.id"] },
      ...CATALOGUE_SORTS.map((sort) => ({
        sort, direction: sort.endsWith("_desc") ? "desc" as const : "asc" as const,
        terms: [catalogueSortExpression(sort), "search_text_order(files.id)"],
      })),
    ];
    for (const spec of sortedSpecs) {
      const order = spec.direction.toUpperCase();
      const orderTail = spec.terms.map((term) => `${term} ${order}`).join(", ");
      const from = spec.terms === timeOrder ? CHRONOLOGICAL_HOLDINGS : ACTIVE_CATALOGUE_HOLDINGS;
      const prepare = (after: string) => database.prepare<SortedAfterParameters, HoldingRow>(`
        SELECT ${holdingColumns}
        ${from}
        WHERE libraries.id = @libraryId ${after}
        ORDER BY ${orderTail}
        LIMIT @limit
      `);
      sorted.set(spec.sort, {first: prepare(""), after: prepare(sortedAfterClause(spec.direction, spec.terms))});
    }
    this.#listSorted = sorted;
    this.#findHoldingByFile = database.prepare<[string, string], HoldingRow>(`
      SELECT ${holdingColumns}
      ${ACTIVE_CATALOGUE_HOLDINGS}
      WHERE libraries.id = ? AND files.id = ?
    `);
    this.#hasAvailableNameConflict = database.prepare<[string, string], { conflict: number }>(`
      SELECT 1 AS conflict
      FROM libraries
      JOIN files
        ON files.owner_domain_id = libraries.owner_domain_id
       AND files.folder_id IS NULL
       AND files.state IN ('pending_upload', 'active')
       AND files.display_name = ? COLLATE NOCASE
      WHERE libraries.id = ?
      LIMIT 1
    `);
    this.#listRecycledHoldings = database.prepare<[string], RecycledHoldingRow>(`
      SELECT ${recycledHoldingColumns}
      ${RECYCLED_CATALOGUE_HOLDINGS}
      WHERE libraries.id = ?
      ORDER BY files.deleted_at DESC, files.id
    `);
    this.#findRecycledHoldingByFile = database.prepare<[string, string], RecycledHoldingRow>(`
      SELECT ${recycledHoldingColumns}
      ${RECYCLED_CATALOGUE_HOLDINGS}
      WHERE libraries.id = ? AND files.id = ?
    `);
    this.#verifyRecycledHoldingExclusive = database.prepare<{
      libraryId: string;
      groupId: string;
      recordId: string;
      artifactId: string;
      versionId: string;
      fileId: string;
      fileState: Extract<StoredFileState, "deleted" | "purging">;
      attachmentState: ScholarlyAttachmentState;
    }, { exclusive: number }>(`
      SELECT CASE WHEN
        EXISTS (
          SELECT 1
          FROM libraries
          JOIN files
            ON files.owner_domain_id = libraries.owner_domain_id
           AND files.id = @fileId
           AND files.state = @fileState
          JOIN recycle_groups
            ON recycle_groups.id = files.recycle_group_id
           AND recycle_groups.owner_domain_id = files.owner_domain_id
           AND recycle_groups.root_kind = 'file'
           AND recycle_groups.root_id = files.id
          WHERE libraries.id = @libraryId
            AND recycle_groups.id = @groupId
            AND recycle_groups.folder_count = 0
            AND recycle_groups.file_count = 1
        )
        AND (
          SELECT COUNT(*) FROM scholarly_records
          WHERE id = @recordId
            AND owner_domain_id = (SELECT owner_domain_id FROM libraries WHERE id = @libraryId)
        ) = 1
        AND (
          SELECT COUNT(*) FROM scholarly_artifacts
          WHERE id = @artifactId
            AND record_id = @recordId
            AND owner_domain_id = (SELECT owner_domain_id FROM libraries WHERE id = @libraryId)
            AND attachment_state = @attachmentState
        ) = 1
        AND (
          SELECT COUNT(*) FROM scholarly_artifacts
          WHERE record_id = @recordId
            AND owner_domain_id = (SELECT owner_domain_id FROM libraries WHERE id = @libraryId)
        ) = 1
        AND (
          SELECT COUNT(*) FROM scholarly_artifact_versions
          WHERE id = @versionId
            AND artifact_id = @artifactId
            AND stored_file_id = @fileId
            AND owner_domain_id = (SELECT owner_domain_id FROM libraries WHERE id = @libraryId)
        ) = 1
        AND (
          SELECT COUNT(*) FROM scholarly_artifact_versions
          WHERE artifact_id = @artifactId
            AND owner_domain_id = (SELECT owner_domain_id FROM libraries WHERE id = @libraryId)
        ) = 1
        AND (
          SELECT COUNT(*) FROM scholarly_artifact_versions
          WHERE stored_file_id = @fileId
        ) = 1
        AND (
          SELECT COUNT(*) FROM files AS same_object
          WHERE same_object.storage_provider = (SELECT storage_provider FROM files WHERE id = @fileId)
            AND same_object.object_key = (SELECT object_key FROM files WHERE id = @fileId)
        ) = 1
        AND NOT EXISTS (
          SELECT 1
          FROM library_ownership_promotions
          WHERE (record_id = @recordId OR artifact_id = @artifactId OR version_id = @versionId OR file_id = @fileId)
        )
        AND NOT EXISTS (
          SELECT 1
          FROM library_contributions
          WHERE artifact_id = @artifactId
            AND (
              state = 'submitted'
              OR (state = 'approved' AND library_id <> @libraryId)
            )
        )
        AND (
          SELECT COUNT(*)
          FROM library_contributions
          WHERE artifact_id = @artifactId
            AND library_id = @libraryId
            AND state = 'approved'
        ) <= 1
        AND (
          (
            SELECT COUNT(*)
            FROM canonical_library_record_transitions
            JOIN libraries ON libraries.id = canonical_library_record_transitions.library_id
            WHERE canonical_library_record_transitions.record_id = @recordId
              AND canonical_library_record_transitions.library_id = @libraryId
              AND libraries.owner_domain_id = (SELECT owner_domain_id FROM libraries WHERE id = @libraryId)
          ) = 1
          OR (
            SELECT COUNT(*)
            FROM library_contributions
            WHERE library_contributions.library_id = @libraryId
              AND library_contributions.artifact_id = @artifactId
              AND library_contributions.state = 'approved'
          ) = 1
        )
        AND NOT EXISTS (
          SELECT 1
          FROM canonical_library_record_transitions AS other_transition
          WHERE other_transition.record_id = @recordId
            AND other_transition.library_id <> @libraryId
        )
      THEN 1 ELSE 0 END AS exclusive
    `);
  }

  create(library: NewLibrary): Library {
    this.#createDomain.run({ domainId: library.ownerDomainId, createdAt: toDatabaseTimestamp(library.createdAt)! });
    this.#create.run({
      id: library.id,
      domainId: library.ownerDomainId,
      name: library.name,
      isDefault: library.isDefault ? 1 : 0,
      createdByAccountId: library.createdByAccountId,
      createdAt: toDatabaseTimestamp(library.createdAt)!,
      updatedAt: toDatabaseTimestamp(library.updatedAt)!,
    });
    return this.findById(library.id)!;
  }

  findById(id: string): Library | null {
    const row = this.#findById.get(id);
    return row ? toLibrary(row) : null;
  }

  findDefault(): Library | null {
    const row = this.#findDefault.get();
    return row ? toLibrary(row) : null;
  }

  listForAccount(accountId: string): Array<{ library: Library; membership: LibraryMembership }> {
    return this.#listForAccount.all(accountId).map((row) => ({
      library: toLibrary(row),
      membership: {
        libraryId: row.membership_library_id,
        accountId: row.membership_account_id,
        role: row.membership_role,
        createdAt: fromDatabaseTimestamp(row.membership_created_at)!,
        updatedAt: fromDatabaseTimestamp(row.membership_updated_at)!,
      },
    }));
  }

  createMembership(membership: NewLibraryMembership): LibraryMembership {
    this.#createMembership.run({
      libraryId: membership.libraryId,
      accountId: membership.accountId,
      role: membership.role,
      createdAt: toDatabaseTimestamp(membership.createdAt)!,
      updatedAt: toDatabaseTimestamp(membership.updatedAt)!,
    });
    return this.findMembership(membership.libraryId, membership.accountId)!;
  }

  findMembership(libraryId: string, accountId: string): LibraryMembership | null {
    const row = this.#findMembership.get(libraryId, accountId);
    return row ? toMembership(row) : null;
  }

  listMemberships(libraryId: string): LibraryMembership[] {
    return this.#listMemberships.all(libraryId).map(toMembership);
  }

  updateMembershipRole(libraryId: string, accountId: string, expectedRole: LibraryRole, role: LibraryRole, updatedAt: Date): LibraryMembership | null {
    if (this.#updateMembershipRole.run({
      libraryId,
      accountId,
      expectedRole,
      role,
      updatedAt: toDatabaseTimestamp(updatedAt)!,
    }).changes !== 1) return null;
    return this.findMembership(libraryId, accountId);
  }

  deleteMembership(libraryId: string, accountId: string): boolean {
    return this.#deleteMembership.run(libraryId, accountId).changes === 1;
  }

  listHoldings(libraryId: string, limit: number): LibraryHolding[] {
    return this.listHoldingsSorted(libraryId, "newest", null, limit);
  }

  listHoldingsPage(libraryId: string, after: HoldingCursor | null, limit: number): LibraryHolding[] {
    const cursor = after ? { primary: after.artifactCreatedAt.toISOString(), secondary: after.artifactId, fileId: "" } : null;
    return this.listHoldingsSorted(libraryId, "newest", cursor, limit);
  }

  // Import only compares catalogue identity. Avoid hydrating authors, notes and OCR/index state.
  listCataloguePage(
    libraryId: string,
    filter: CatalogueDiscoveryFilter,
    after: { primary: string; secondary: string; fileId: string } | null,
    limit: number,
  ): LibraryHolding[] {
    // Apply the shared status rule before LIMIT. Otherwise a sparse list can
    // cost dozens of empty network reads before the first matching file.
    return this.database.prepare<SortedAfterParameters & {filter: CatalogueDiscoveryFilter}, HoldingRow>(`
      SELECT ${holdingColumns}
      ${chronologicalProfiles}
      WHERE libraries.id = @libraryId AND files.media_type = 'application/pdf' COLLATE NOCASE
        AND (@filter = 'all' OR catalogue_completeness(scholarly_record_metadata.canonical_title, profile.material_class) = @filter)
        ${after ? sortedAfterClause("desc", timeOrder) : ""}
      ORDER BY scholarly_artifacts.created_at DESC, scholarly_artifacts.id DESC, files.id DESC LIMIT @limit
    `).all({libraryId, filter, afterPrimary: after?.primary ?? null, afterSecondary: after?.secondary ?? null,
      afterFileId: after?.fileId || null, limit}).map(toHolding);
  }

  catalogueMatchRows(libraryId: string, after: { primary: string; secondary: string; fileId: string } | null, limit: number) {
    return this.database.prepare<SortedAfterParameters, CatalogueMatchRow>(`
      SELECT files.id, files.display_name AS displayName, files.size_bytes AS sizeBytes, files.media_type AS mediaType,
        scholarly_artifacts.id AS artifactId, scholarly_artifacts.created_at AS createdAt,
        scholarly_artifact_versions.id AS versionId, current.source_id AS sourceId,
        scholarly_record_metadata.canonical_title AS canonicalTitle, profile.material_class AS materialClass
      ${chronologicalProfiles}
      LEFT JOIN document_current_sources current ON current.file_id=files.id
      WHERE libraries.id=@libraryId AND files.media_type='application/pdf' COLLATE NOCASE
        ${after ? sortedAfterClause("desc",timeOrder) : ""}
      ORDER BY scholarly_artifacts.created_at DESC, scholarly_artifacts.id DESC, files.id DESC LIMIT @limit
    `).all({libraryId, afterPrimary:after?.primary ?? null, afterSecondary:after?.secondary ?? null, afterFileId:after?.fileId || null, limit});
  }

  catalogueProcessing(libraryId: string, accountId: string, fileIds: readonly string[]) {
    if (!fileIds.length) return [];
    this.#catalogueProcessing ??= this.database.prepare(`SELECT files.id AS fileId, current.source_id AS sourceId,
      EXISTS (SELECT 1 FROM derived_page_text page WHERE page.file_id=files.id AND page.source_id=current.source_id
        AND page.derivation='ocr_machine') AS sharedOcr,
      EXISTS (SELECT 1 FROM personal_local_ocr_results page WHERE page.account_id=@accountId
        AND page.file_id=files.id AND page.source_id=current.source_id) AS ownOcr,
      EXISTS (SELECT 1 FROM derived_page_text page JOIN derived_page_text_fts ft ON ft.rowid=page.rowid
        WHERE page.file_id=files.id AND page.source_id=current.source_id AND page.physical_page<=${TEXT_LIMITS.maxPages}
        AND page.derivation IN ('native_text','ocr_machine')
        AND NOT EXISTS (SELECT 1 FROM derived_page_text_dirty dirty WHERE dirty.page_rowid=page.rowid)) AS sharedIndex
      FROM json_each(@ids) ids CROSS JOIN files ON files.id=ids.value AND files.state='active'
      CROSS JOIN libraries ON libraries.id=@libraryId AND libraries.owner_domain_id=files.owner_domain_id
      LEFT JOIN document_current_sources current ON current.file_id=files.id`);
    return this.#catalogueProcessing.all({ libraryId, accountId, ids: JSON.stringify(fileIds) });
  }

  refreshSearchProjection(ownerDomainId: string, mode: PreparedSearch["mode"]): number {
    return this.#searchProjection.refresh(ownerDomainId, mode);
  }

  searchHoldingsPage(libraryId: string, search: PreparedSearch, accountId?: string): Array<{ holding: LibraryHolding; key: SearchSortKey }> {
    const revision = this.#revision.get()!.revision;
    const previous = this.#window;
    const cursor = JSON.stringify(search.after?.key ?? null);
    const same = accountId && previous && previous.libraryId === libraryId && previous.accountId === accountId
      && previous.revision === revision && previous.identity === search.identity;
    const position = same && previous.start === cursor ? 0 : same && previous.after === cursor ? previous.offset : -1;
    let hits: SearchHit[], more: boolean, start = cursor, offset = 0;
    if (previous && position >= 0 && (!previous.more || previous.hits.length > position + search.limit)) {
      ({hits, more, start} = previous);
      offset = position;
    } else {
      const statementKey = search.resourceIds ? search.sort + ":selected" : search.sort;
      let statement = this.#searchStatements.get(statementKey);
      if (!statement) {
        statement = this.database.prepare(librarySearchSql(search.sort, !!search.resourceIds));
        this.#searchStatements.set(statementKey, statement);
      }
      const limit = accountId && this.afterCommit ? SEARCH_WINDOW : search.limit + 1;
      hits = statement.all({...librarySearchParameters(libraryId, search), limit});
      more = hits.length === limit;
    }

    let page = this.#pageStatements.get(search.sort);
    if (!page) {
      page = this.database.prepare(librarySearchPageSql(holdingColumns, search.sort));
      this.#pageStatements.set(search.sort, page);
    }
    const rows = page.all({libraryId, page: JSON.stringify(hits.slice(offset, offset + search.limit + 1))});
    const result = rows.map((row) => {
      const holding = toHolding(row);
      let key: SearchSortKey;
      if (search.sort === "relevance") key = [row.match_rank, holding.file.id];
      else if (isCatalogueSort(search.sort)) key = [searchTextFromOrder(row.catalogue_order!), holding.file.id];
      else if (search.sort === "newest" || search.sort === "oldest") key = [holding.artifactCreatedAt.getTime(), holding.artifactId, holding.file.id];
      else if (search.sort === "title_asc" || search.sort === "title_desc") {
        const title = holding.canonicalTitle?.trim() || holding.file.displayName;
        key = [pinyinSortKey(title), title, holding.file.id];
      } else key = [holding.file.sizeBytes, holding.file.id];
      return { holding, key };
    });
    if (accountId) {
      const next = {accountId, libraryId, identity: search.identity, revision, more, start, hits,
        after: result.length > search.limit ? JSON.stringify(result[search.limit - 1]!.key) : "",
        offset: offset + search.limit};
      this.afterCommit?.(() => { this.#window = next; });
    }
    return result;
  }

  listHoldingsSorted(
    libraryId: string,
    sort: LibraryHoldingSort,
    after: { primary: string; secondary: string; fileId: string } | null,
    limit: number,
  ): LibraryHolding[] {
    const statement = this.#listSorted.get(sort)![after ? "after" : "first"];
    if (this.#titles?.libraryId !== libraryId || !after) this.#titles = undefined;
    if (sort === "title_asc" || sort === "title_desc") {
      this.#titles ??= {libraryId, keys:new Map(), characters:0};
    }
    const primary: string | number | null = sort === "size_asc" || sort === "size_desc"
      ? after ? Number(after.primary) : null
      : after ? isCatalogueSort(sort) ? searchTextOrder(after.primary) : after.primary : null;
    const page = statement.all({
      libraryId,
      afterPrimary: primary,
      afterSecondary: after ? isCatalogueSort(sort) ? searchTextOrder(after.secondary) : after.secondary : null,
      afterFileId: after?.fileId || null,
      limit,
    });
    if (page.length < limit) this.#titles = undefined;
    return page.map(toHolding);
  }

  findHoldingByFile(libraryId: string, fileId: string): LibraryHolding | null {
    const row = this.#findHoldingByFile.get(libraryId, fileId);
    return row ? toHolding(row) : null;
  }

  activeHoldingFileIds(libraryId: string, fileIds: string[]): string[] {
    if (fileIds.length === 0) return [];
    return this.database.prepare<[string, string], { id: string }>(`
      SELECT DISTINCT files.id AS id
      ${ACTIVE_CATALOGUE_HOLDINGS}
      WHERE libraries.id = ?
        AND files.id IN (SELECT value FROM json_each(?))
    `).all(libraryId, JSON.stringify(fileIds)).map(row => row.id);
  }

  hasAvailableNameConflict(libraryId: string, displayName: string): boolean {
    return this.#hasAvailableNameConflict.get(displayName, libraryId) !== undefined;
  }

  listRecycledHoldings(libraryId: string): LibraryRecycledHolding[] {
    return this.#listRecycledHoldings.all(libraryId).map(toRecycledHolding);
  }

  findRecycledHoldingByFile(libraryId: string, fileId: string): LibraryRecycledHolding | null {
    const row = this.#findRecycledHoldingByFile.get(libraryId, fileId);
    return row ? toRecycledHolding(row) : null;
  }

  verifyRecycledHoldingExclusive(
    libraryId: string,
    groupId: string,
    recordId: string,
    artifactId: string,
    versionId: string,
    fileId: string,
    fileState: Extract<StoredFileState, "deleted" | "purging">,
    attachmentState: ScholarlyAttachmentState,
  ): boolean {
    return this.#verifyRecycledHoldingExclusive.get({
      libraryId,
      groupId,
      recordId,
      artifactId,
      versionId,
      fileId,
      fileState,
      attachmentState,
    })?.exclusive === 1;
  }
}
