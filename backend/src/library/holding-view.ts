import { driveEntryVersion } from "../drive/bulk.js";
import type { BibliographicProfile, MaterialClass } from "../bibliography/bibliography.js";
import { catalogueAuthors, composeCatalogueDisplay } from "./catalogue-display.js";
import type { LibraryHolding } from "./library.js";
import type { MaterialType } from "../metadata/metadata.js";

export interface LibraryHoldingView {
  sourceId?: string;
  recordId: string;
  recordLabel: string;
  canonicalTitle: string | null;
  authorLabels: string[];
  materialClass: MaterialClass | null;
  materialType: MaterialType | null;
  contributorLabels: string[];
  secondaryContributorLabels: string[];
  publisher: string | null;
  date: string | null;
  editionStatement: string | null;
  catalogueDisplayTitle: string;
  artifactId: string;
  versionId: string;
  version: string;
  file: {
    id: string;
    displayName: string;
    mediaType: string | null;
    sizeBytes: number;
    updatedAt: string;
  };
}

/** Shared active-holding DTO for Library and private Favorites catalogue views. */
export function libraryHoldingView(
  holding: LibraryHolding,
  bibliography: BibliographicProfile | null = null,
  metadata: { publisher: string | null; date: string | null; materialType: MaterialType | null } = { publisher: null, date: null, materialType: null },
): LibraryHoldingView {
  const display = composeCatalogueDisplay({
    canonicalTitle: holding.canonicalTitle,
    fallbackDisplayName: holding.file.displayName,
    legacyAuthorLabels: holding.authorLabels,
    bibliography,
  });
  return {
    recordId: holding.recordId,
    recordLabel: holding.recordLabel,
    canonicalTitle: holding.canonicalTitle,
    authorLabels: catalogueAuthors(bibliography?.contributors, holding.authorLabels),
    materialClass: bibliography?.materialClass ?? null,
    materialType: metadata.materialType,
    contributorLabels: display.contributorLabels,
    secondaryContributorLabels: display.secondaryContributorLabels,
    publisher: bibliography?.publication.publisher || metadata.publisher,
    date: bibliography?.publication.publicationDate ?? metadata.date,
    editionStatement: display.editionStatement,
    catalogueDisplayTitle: display.title,
    ...(holding.sourceId && {sourceId:holding.sourceId}),
    artifactId: holding.artifactId,
    versionId: holding.versionId,
    version: driveEntryVersion(holding.file),
    file: {
      id: holding.file.id,
      displayName: holding.file.displayName,
      mediaType: holding.file.mediaType,
      sizeBytes: holding.file.sizeBytes,
      updatedAt: holding.file.updatedAt.toISOString(),
    },
  };
}
export function catalogueCompleteness(holding: {canonicalTitle: string | null; materialClass: string | null}): "uncatalogued" | "incomplete" | "recorded" {
  if (holding.canonicalTitle === null && holding.materialClass === null) return "uncatalogued";
  if (holding.canonicalTitle === null || holding.materialClass === null || holding.materialClass === "unknown") return "incomplete";
  return "recorded";
}
