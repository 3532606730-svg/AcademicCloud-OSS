import type { CatalogueSort } from "../../library/catalogue-sort.js";

/** Each source is constrained by the already-authorized record ownership domain. */
export function catalogueSortExpression(sort: CatalogueSort, record: "scholarly_records" | "ranked" = "scholarly_records"): string {
  const metadata = record === "ranked" ? "ranked" : "scholarly_record_metadata";
  const contributor = `COALESCE(
    (SELECT catalogue_label(c.label) FROM scholarly_bibliographic_contributors c
      WHERE c.record_id = ${record}.id AND c.owner_domain_id = ${record}.owner_domain_id
        AND catalogue_label(c.label) IS NOT NULL ORDER BY c.position LIMIT 1),
    (SELECT catalogue_label(a.canonical_label) FROM scholarly_record_authority_links l
      JOIN scholarly_authorities a ON a.id = l.authority_id AND a.owner_domain_id = l.owner_domain_id
      WHERE l.record_id = ${record}.id AND l.owner_domain_id = ${record}.owner_domain_id
        AND l.role = 'author' AND catalogue_label(a.canonical_label) IS NOT NULL ORDER BY l.position LIMIT 1))`;
  const publicationDate = `(SELECT p.publication_date FROM scholarly_bibliographic_profiles p
    WHERE p.record_id = ${record}.id AND p.owner_domain_id = ${record}.owner_domain_id)`;
  const materialClass = `(SELECT p.material_class FROM scholarly_bibliographic_profiles p
    WHERE p.record_id = ${record}.id AND p.owner_domain_id = ${record}.owner_domain_id)`;
  // Do not read unrelated metadata for a requested sort.
  return `search_text_order(catalogue_sort_key('${sort}', ${sort.startsWith("author_") ? contributor : "NULL"},
    ${sort.startsWith("year_") ? `COALESCE(${publicationDate}, ${metadata}.date_statement)` : "NULL"},
    ${sort.startsWith("material_class_") ? materialClass : "NULL"}))`;
}
