import { journalIssn } from "./crossref-journal-links.js";
import { characterPrefix,juyanCharacterScope } from "./juyan-slips-links.js";

/** Site-specific bindings are optional. No private directory IDs ship in this source tree. */
export type HandbookSearchTarget = Readonly<{sourceKey:string;scope:string;address:string}>;
export const handbookSearchTargets: Readonly<Record<string,HandbookSearchTarget>> = {};

export function handbookSearchTarget(entry:{id:string;urls:readonly string[]}): HandbookSearchTarget|null {
  const target = Object.hasOwn(handbookSearchTargets,entry.id) ? handbookSearchTargets[entry.id as keyof typeof handbookSearchTargets] : null;
  return target && entry.urls.includes(target.address) ? target : null;
}

export function handbookCatalogQuery(target:HandbookSearchTarget, terms:string) {
  if (target.scope === juyanCharacterScope) return characterPrefix+terms.trim();
  if (target.scope === "kyoto_toho_union_subset") return "holding:kyoto-kanseki "+terms.trim();
  if (target.scope === "jacar_diplomatic_archives") return "holding:mofa "+terms.trim();
  if (target.scope === "ctext_title") return terms.trim();
  const query = terms.trim().normalize("NFC");
  // This handbook entry is the specific Books collection. Quote the input as a Lucene phrase
  // so typed search syntax cannot broaden the collection filter.
  return target.scope === "archive_books" ? `collection:books AND "${query.replace(/["\\]/gu,"\\$&")}"` : query;
}

/** The directory button and Agent use the same collection filter and connection policy. */
export function handbookSearchInput(target:HandbookSearchTarget, terms:string, limit:number) {
  const catalogue = target.scope === "cbeta_catalog";
  const issn = journalIssn(target.scope);
  return { query:handbookCatalogQuery(target, terms), databaseKeys:[target.sourceKey],
    includeConfiguredSources:catalogue || target.scope==="uk_hansard_historic", includePublicWeb:false, maxResultsPerSource:limit,
    ...(issn ? { journalIssn:issn } : {}),
    ...(catalogue ? { cbetaSearchMode:"catalog" as const } : {}) };
}
