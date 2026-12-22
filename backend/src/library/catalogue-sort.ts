import { pinyinSortKey } from "./pinyin.js";

export const CATALOGUE_SORTS = [
  "author_asc", "author_desc", "year_asc", "year_desc", "material_class_asc", "material_class_desc",
] as const;
export type CatalogueSort = (typeof CATALOGUE_SORTS)[number];

export function isCatalogueSort(sort: string): sort is CatalogueSort {
  return (CATALOGUE_SORTS as readonly string[]).includes(sort);
}

interface CatalogueSortFacts {
  contributorLabels?: readonly string[];
  authorLabels: readonly string[];
  date: string | null;
  materialClass: string | null;
}

/** Only a leading explicit calendar year; do not infer a year from a reign or filename. */
export function catalogueYear(date: string | null): number | null {
  const match = date?.normalize("NFKC").trim().match(/^(\d{1,4})(?=$|[-/.年\s])/u);
  if (!match || Number(match[1]) === 0) return null;
  return Number(match[1]);
}

/**
 * The sentinel keeps missing values last in either direction; file identity
 * breaks ties. Author order follows the first displayed contributor, then its
 * exact label. SQLite uses search_text_order for the same UTF-16 comparison.
 */
export function catalogueSortKey(sort: CatalogueSort, facts: CatalogueSortFacts): string {
  let value: string | null;
  if (sort.startsWith("author_")) {
    const firstLabel = (labels: readonly string[]) => labels.map((label) => label.normalize("NFC").trim()).find(Boolean);
    const author = firstLabel(facts.contributorLabels ?? []) ?? firstLabel(facts.authorLabels);
    value = author ? `${pinyinSortKey(author)}\u0000${author}` : null;
  } else if (sort.startsWith("year_")) {
    const year = catalogueYear(facts.date);
    value = year === null ? null : String(year).padStart(4, "0");
  } else {
    value = facts.materialClass && facts.materialClass !== "unknown" ? facts.materialClass : null;
  }
  return value === null ? sort.endsWith("_desc") ? "0" : "2" : `1${value}`;
}
