import type { FederatedSearchResponse } from "../research-sources/federated-search.js";
import { checkFederatedAccess } from "../research-sources/federated-authority.js";
import { arxivArticleId } from "../research-sources/arxiv-identifier.js";
import type { ResearchSourcesSnapshot } from "../research-sources/public-contracts.js";

export const FEDERATED_TOOL_VERSION = "federated_academic_search_v2";
export type SearchReadingDepth = FederatedSearchResponse["academicDatabaseResults"][number]["readingDepth"];
export interface ExternalSearchBatch {
  offset: number;
  total: number;
  search: null | {
    retrievedAt: string;
    records: { title: string; sources: { label: string; url: string | null; depth: SearchReadingDepth; versionLocator?: string; revisionDate?: string }[] }[];
    web: { title: string; url: string | null; label: string }[];
    statuses: { label: string; status: string }[];
  };
}

export function recheckExternalSearch(accountId: string, result: Pick<FederatedSearchResponse, "sourceStatuses">, settings?: () => ResearchSourcesSnapshot) {
  checkFederatedAccess(accountId, result.sourceStatuses.flatMap(source => source.accessRevision ? [source.accessRevision] : []), settings);
}

export function publicLink(value: string | null) {
  if (!value || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

/** Project Core's completed search, independently of model prose. No text, handles or credentials leave this view. */
export function externalSearchRecords(result: FederatedSearchResponse): NonNullable<ExternalSearchBatch["search"]> {
  return {
    retrievedAt: result.retrievedAt,
    records: result.academicDatabaseResults.map(work => ({ title: work.title,
      sources: work.matchedSources.map(source => {
        const id = source.key === "arxiv_preprints" && arxivArticleId(source.nativeId);
        return { label: source.label, url: publicLink(source.url), depth: source.readingDepth,
          ...(id ? { versionLocator: "arXiv:" + id } : {}),
          ...(id && source.revisionDate ? { revisionDate: source.revisionDate } : {}) };
      }) })),
    web: result.publicWebResults.map(record => ({ title: record.title, url: publicLink(record.url), label: record.sourceLabel })),
    statuses: result.sourceStatuses.map(source => ({ label: source.label, status: source.status })),
  };
}
