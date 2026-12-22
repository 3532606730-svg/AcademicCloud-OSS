/** ISSNs of the exact editions named in the handbook. The earlier LLC is a separate journal. */
export const handbookJournals = {
  crossref_dsh: "2055-7671",
  crossref_dhq: "1938-4122",
  crossref_dscn: "1918-3666",
} as const;

export type JournalIssn = (typeof handbookJournals)[keyof typeof handbookJournals];

export function journalIssn(scope: string): JournalIssn | undefined {
  return Object.hasOwn(handbookJournals, scope) ? handbookJournals[scope as keyof typeof handbookJournals] : undefined;
}

export function journalDoiUrl(id: string) {
  if (!/^10\.\d{4,9}\/[\w./():;-]{1,200}$/iu.test(id) || id.split("/").some(part => !part || part === "." || part === "..")) return null;
  return "https://doi.org/" + id;
}
