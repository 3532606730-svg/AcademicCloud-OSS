import { OPENALEX_VENUES } from "./openalex-venues.js";
import { isDataverseKey } from "../directory/dataverse-collections.js";
import { isDeepStrictEqual } from "node:util";
import { isCbetaManifest } from "./cbeta.js";
import { isCtextManifest } from "./ctext.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import type { SourceManifestV1 } from "./manifest.js";

/** A saved connection may supply official records only under the same query, field mapping and licence. */
export function matchesCatalogDefinition(entry: GlobalDatabaseCatalogEntry, saved: SourceManifestV1): boolean {
  const official = entry.manifest;
  if (official.baseUrl !== saved.baseUrl) return false;
  if (isDeepStrictEqual(official, saved)) return true;
  if (entry.key.startsWith("openalex_")) {
    const spec = OPENALEX_VENUES.find(venue => venue.key === entry.key);
    if (!spec || (!spec.previousFilter && !spec.previousLabel)) return false;
    // Only the original official saved manifest is upgraded to the corrected scope.
    return isDeepStrictEqual(saved, { ...official, label: spec.previousLabel ?? official.label,
      search: { ...official.search, params: { ...official.search.params, filter: spec.previousFilter ?? spec.filter } } });
  }
  if (isDataverseKey(entry.key)) {
    // Before collection filters were recorded in the manifest these exact saved definitions
    // used the repository-wide parameter pair. Execute them through the bounded connector.
    return isDeepStrictEqual(saved,{...official,search:{...official.search,params:{q:"{query}",per_page:"{pageSize}"}}});
  }
  if (entry.wireFormat !== "json") return false;
  if (!isDeepStrictEqual(official.results, saved.results) || !isDeepStrictEqual(official.licence, saved.licence)) return false;
  if (entry.key === "cbeta_canon") return isCbetaManifest(saved);
  if (entry.key === "ctext_catalog") return isCtextManifest(saved);
  // Adding an official source must not pick a saved definition with weaker authentication.
  if (official.search.auth.kind === "header" && !isDeepStrictEqual(official.search.auth,saved.search.auth)) return false;
  // Generic JSON mappings also allow the user's own connection label and paging limits.
  return entry.usesGenericJsonMapping === true && official.search.method === saved.search.method && official.search.path === saved.search.path
    && isDeepStrictEqual(official.search.params,saved.search.params)
    && isDeepStrictEqual(official.search.pagination,saved.search.pagination);
}
