import {ACTIVE_CATALOGUE_HOLDINGS, ACTIVE_LIBRARY_HOLDINGS} from "./library-holdings.js";
import { normalizeForMatch, type LibrarySearchSort, type PreparedSearch } from "../../library/search.js";
import { searchTextOrder } from "../../library/search-projection.js";
import { isCatalogueSort } from "../../library/catalogue-sort.js";
import { catalogueSortExpression } from "./library-catalogue-sort.js";

const filters = ["contributor", "language", "publisher", "year", "dynasty", "reignTitle", "series", "volume"] as const;

function sortExpressions(sort: LibrarySearchSort): string[] {
  if (isCatalogueSort(sort)) return ["catalogue_order", "file_order"];
  if (sort === "relevance") return ["match_rank", "file_order"];
  if (sort === "newest" || sort === "oldest") return ["created_sort", "artifact_order", "file_order"];
  if (sort === "title_asc" || sort === "title_desc") return ["pinyin_order", "title_order", "file_order"];
  return ["size_sort", "file_order"];
}

export function librarySearchSql(sort: LibrarySearchSort, selected: boolean): string {
  const descending = sort === "newest" || sort.endsWith("_desc");
  const direction = descending ? "DESC" : "ASC";
  const comparator = descending ? "<" : ">";
  const terms = sortExpressions(sort);
  const after = terms.map((term, index) => `(${[
    ...terms.slice(0, index).map((prior, position) => `${prior} = @after${position}`),
    `${term} ${comparator} @after${index}`,
  ].join(" AND ")})`).join(" OR ");
  const titleSort = sort === "title_asc" || sort === "title_desc";
  return `
    WITH ranked AS MATERIALIZED (
      SELECT files.id AS candidate_file_id,
        ${isCatalogueSort(sort) ? "scholarly_records.id, scholarly_records.owner_domain_id," : ""}
        ${sort.startsWith("year_") ? "scholarly_record_metadata.date_statement," : ""}
        ${sort === "newest" || sort === "oldest" ? "scholarly_artifacts.created_at, scholarly_artifacts.id AS artifact_id," : ""}
        ${sort === "size_asc" || sort === "size_desc" ? "files.size_bytes," : ""}
        ${titleSort ? "p.canonical_title, p.pinyin_order AS pinyin, p.title_order AS title, files.display_name," : ""}
        CASE
          WHEN @queryCompact = '' THEN 0
          WHEN @exact = 1 THEN search_exact_rank(@query, p.canonical_title, files.display_name,
            CASE WHEN instr(p.filters_json, @escapedLiteral) > 0 THEN p.filters_json END)
          WHEN p.title_compact <> '' AND p.title_compact = @queryCompact THEN 0
          WHEN instr(p.title_compact, @queryCompact) > 0
            OR (@foldedQuery <> '' AND instr(search_han_fold(p.title_compact), @foldedQuery) > 0) THEN 1
          WHEN instr(p.people_text, ' ' || @queryCompact || ' ') > 0 THEN 2
          WHEN instr(p.people_text, @queryCompact) > 0
            OR (@combinedQuery = 1 AND search_combined(p.people_json, p.title_compact, @query) = 1) THEN 3
          WHEN instr(p.identifiers_text, ' ' || @queryCompact || ' ') > 0 THEN 4
          WHEN instr(p.other_text, @queryCompact) > 0 THEN 5
          WHEN instr(search_normalize(files.display_name), @queryCompact) > 0
            OR (@foldedQuery <> '' AND instr(search_han_fold(search_normalize(files.display_name)), @foldedQuery) > 0) THEN 6
          ELSE -1
        END AS match_rank
      ${sort.startsWith("year_") ? ACTIVE_CATALOGUE_HOLDINGS : ACTIVE_LIBRARY_HOLDINGS}
      JOIN scholarly_search_projection p
        ON p.record_id = scholarly_records.id AND p.owner_domain_id = libraries.owner_domain_id
      WHERE libraries.id = @libraryId
        ${selected ? "AND files.id IN (SELECT value FROM json_each(@resourceIds))" : ""}
        AND (@materialClass IS NULL OR json_extract(p.filters_json, '$.materialClass') = @materialClass)
        AND (@editionType IS NULL OR EXISTS(SELECT 1 FROM json_each(p.filters_json, '$.editionType') WHERE value = @editionType))
        ${filters.map((field) => `AND (@${field} IS NULL OR EXISTS(SELECT 1 FROM json_each(p.filters_json, '$.${field}') WHERE instr(value, @${field}) > 0))`).join("\n")}
        AND (@editorialRole IS NULL
          OR EXISTS(SELECT 1 FROM json_each(p.filters_json, '$.editorialRoleExact') WHERE value = @editorialRole)
          OR EXISTS(SELECT 1 FROM json_each(p.filters_json, '$.editorialRoleLabel') WHERE instr(value, @editorialRole) > 0))
        AND (@favoriteOnly = 0 OR EXISTS (
          SELECT 1 FROM favorite_files favorite
          WHERE favorite.account_id = @privateAccountId AND favorite.file_id = files.id))
        AND (@personalTagId IS NULL OR EXISTS (
          SELECT 1 FROM personal_resource_tags link
          JOIN personal_tags tag ON tag.id = link.tag_id AND tag.account_id = link.account_id
          WHERE link.account_id = @privateAccountId AND link.file_id = files.id
            AND link.tag_id = @personalTagId AND tag.archived_at IS NULL))
        AND (@readingStatus IS NULL OR EXISTS (
          SELECT 1 FROM personal_reading_states reading
          WHERE reading.account_id = @privateAccountId AND reading.file_id = files.id AND reading.status = @readingStatus))
    ), ordered AS (
      SELECT candidate_file_id, match_rank,
        ${isCatalogueSort(sort) ? `${catalogueSortExpression(sort, "ranked")} AS catalogue_order,` : ""}
        ${sort === "newest" || sort === "oldest"
          ? "search_epoch(created_at) AS created_sort, search_text_order(artifact_id) AS artifact_order," : ""}
        ${sort === "size_asc" || sort === "size_desc" ? "size_bytes AS size_sort," : ""}
        ${titleSort ? `
          CASE WHEN canonical_title IS NULL THEN search_text_order(pinyin_key(display_name)) ELSE pinyin END AS pinyin_order,
          CASE WHEN canonical_title IS NULL THEN search_text_order(display_name) ELSE title END AS title_order,
        ` : ""}
        search_text_order(candidate_file_id) AS file_order
      FROM ranked WHERE match_rank >= 0
    )
    SELECT candidate_file_id AS id, match_rank AS rank FROM ordered
    WHERE @hasAfter = 0 OR ${after}
    ORDER BY ${terms.map((term) => `${term} ${direction}`).join(", ")}
    LIMIT @limit
  `;
}

// Re-read the current holding, source and bibliographic facts for this page only.
// The window carries neither file contents nor displayed metadata.
export function librarySearchPageSql(holdingColumns: string, sort: LibrarySearchSort): string {
  return `
    SELECT ${holdingColumns}, json_extract(page.value, '$.rank') AS match_rank
      ${isCatalogueSort(sort) ? `, ${catalogueSortExpression(sort)} AS catalogue_order` : ""}
    FROM json_each(@page) page
    CROSS JOIN files ON files.id = json_extract(page.value, '$.id') AND files.state = 'active'
    CROSS JOIN libraries ON libraries.id = @libraryId AND libraries.owner_domain_id = files.owner_domain_id
    CROSS JOIN scholarly_artifact_versions ON scholarly_artifact_versions.stored_file_id = files.id
      AND scholarly_artifact_versions.owner_domain_id = files.owner_domain_id
    CROSS JOIN scholarly_artifacts ON scholarly_artifacts.id = scholarly_artifact_versions.artifact_id
      AND scholarly_artifacts.owner_domain_id = files.owner_domain_id AND scholarly_artifacts.attachment_state = 'attached'
    CROSS JOIN scholarly_records ON scholarly_records.id = scholarly_artifacts.record_id
      AND scholarly_records.owner_domain_id = files.owner_domain_id
    LEFT JOIN scholarly_record_metadata ON scholarly_record_metadata.record_id = scholarly_records.id
      AND scholarly_record_metadata.owner_domain_id = files.owner_domain_id
    ORDER BY page.key
  `;
}

export function librarySearchParameters(libraryId: string, search: PreparedSearch): Record<string, string | number | null> {
  const parameters: Record<string, string | number | null> = {
    libraryId, query: search.query, queryCompact: search.queryCompact, foldedQuery: search.foldedQuery, limit: search.limit + 1,
    exact: search.mode === "exact" ? 1 : 0,
    // NFC fields use JSON.stringify. Skip decoding rows that cannot contain the
    // literal, but let exactSearchRank validate field boundaries on every hit.
    escapedLiteral: search.mode === "exact" ? JSON.stringify(search.query).slice(1, -1) : null,
    combinedQuery: search.query.split(/\s+/u).filter(Boolean).length >= 2 ? 1 : 0,
    resourceIds: search.resourceIds ? JSON.stringify(search.resourceIds) : null,
    hasAfter: search.after ? 1 : 0,
    materialClass: search.filters.materialClass ?? null, editionType: search.filters.editionType ?? null,
    editorialRole: search.filters.editorialRole === undefined ? null : normalizeForMatch(search.filters.editorialRole),
    privateAccountId: search.privateAccountId, favoriteOnly: search.filters.favoriteOnly ? 1 : 0,
    personalTagId: search.filters.personalTagId ?? null, readingStatus: search.filters.readingStatus ?? null,
  };
  for (const field of filters) parameters[field] = search.filters[field] === undefined ? null : normalizeForMatch(search.filters[field]);
  for (let index = 0; index < sortExpressions(search.sort).length; index += 1) {
    const value = search.after?.key[index];
    parameters[`after${index}`] = value === undefined ? null : typeof value === "string" ? searchTextOrder(value) : value;
  }
  return parameters;
}
