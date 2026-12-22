import type { JournalIssn } from "../directory/crossref-journal-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";

/** Capabilities of the selected query, including narrower handbook modes of general sources. */
export function queryCapabilities(entry: GlobalDatabaseCatalogEntry, cbetaMode?: "catalog"|"fulltext", issn?: JournalIssn) {
  if (entry.key === "crossref_works" && issn) return {...entry.capabilities, abstractRetrieval:"unsupported" as const};
  if (entry.key === "cbeta_canon" && cbetaMode === "catalog") return {...entry.capabilities, fulltextSearch:"unsupported" as const};
  return entry.capabilities;
}
