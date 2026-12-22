/** arXiv's two publication identifier schemes, including an optional exact revision. */
const IDENTIFIER = /^(?:\d{4}\.\d{4,5}|[a-z][a-z-]*(?:\.[A-Z]{2})?\/\d{7})(?:v[1-9]\d*)?$/u;

export function arxivArticleId(value: string): string | null {
  const id = value.replace(/^(?:https?:\/\/arxiv\.org\/abs\/|arxiv:)/iu, "");
  return IDENTIFIER.test(id) ? id : null;
}

export function arxivIdListPath(ids: readonly string[]): string {
  return "/api/query?" + new URLSearchParams({ id_list: ids.join(","), max_results: String(ids.length) });
}

export function arxivLookupIds(query: string, limit: number): string[] | null {
  const entries = query.split(",").map(part => arxivArticleId(part.trim()));
  return entries.every((id): id is string => id !== null) ? [...new Set(entries)].slice(0, limit) : null;
}
