import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";

export const MAX_FEDERATED_DATABASES = 8;

/** An omitted selection and an intentionally empty legacy selection use different sets. */
export function subscriptionSettings(sourceKeys?: readonly string[], minutes = 1440) {
  const selected = (sourceKeys ?? ["openalex_works", "crossref_works"]).slice(0, MAX_FEDERATED_DATABASES);
  return {
    selected,
    databases: selected.length ? selected : ["openalex_works", "crossref_works", "arxiv_preprints"],
    interval: Math.max(30, Math.min(43_200, minutes)),
  };
}

/** The public shortlist needs no search text. The client and Core choose the same ordered subset. */
export function federatedDefaults(catalog: readonly GlobalDatabaseCatalogEntry[], cjk?: boolean) {
  const candidates = catalog.filter(entry => entry.defaultFederated ||
    (cjk !== false && entry.cjkPriority && (entry.authModel === "free" || entry.key === "cbeta_canon")));
  return cjk === undefined ? candidates : candidates.slice(0, MAX_FEDERATED_DATABASES);
}

export const isCjkQuery = (query: string) => /[\u4e00-\u9fff]/u.test(query);
