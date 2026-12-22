import { createHash } from "node:crypto";
import { canonicalCatalogJson } from "@academiccloud/compute-contracts";
import type { BibliographicFieldAuthority, BibliographicProfile } from "../bibliography/bibliography.js";
import type { StoredFile } from "../drive/file.js";
import type { LibraryHolding } from "../library/library.js";
import type { CanonicalMetadata } from "../metadata/metadata.js";
import type { RepositorySet } from "../persistence/contracts.js";
import { catalogBibliographyInput, catalogMetadataInput } from "./catalog-plan.js";
import { CATALOG_PATCH_FIELDS, catalogFieldValue } from "./contracts.js";
import type { CatalogBeforeImage, CatalogFieldChange } from "./history.js";

export function catalogSnapshotVersion(holding: LibraryHolding, file: StoredFile, metadata: CanonicalMetadata | null,
  bibliography: BibliographicProfile | null, authorities: BibliographicFieldAuthority[]): string {
  // Keep the exact digest used by historical undo receipts, including Date serialization and field authority.
  const snapshot: unknown = JSON.parse(JSON.stringify({ holding: [holding.libraryId, holding.recordId, holding.artifactId, holding.versionId],
    file, metadata, bibliography, authorities }));
  return createHash("sha256").update(canonicalCatalogJson(snapshot)).digest("base64url");
}

export function catalogSnapshot(holding: LibraryHolding, file: StoredFile, metadata: CanonicalMetadata | null,
  profile: BibliographicProfile | null, authorities: BibliographicFieldAuthority[]) {
  const before: CatalogBeforeImage = { filename: file.displayName, metadata: catalogMetadataInput(metadata),
    bibliography: catalogBibliographyInput(profile), authorities: authorities.map(({recordId,ownerDomainId,establishedAt,...entry}) =>
      ({ ...entry, establishedAt: establishedAt.toISOString() })) };
  return { before, version: catalogSnapshotVersion(holding,file,metadata,profile,authorities) };
}
export function currentCatalogSnapshot(repositories: RepositorySet, domain: string, holding: LibraryHolding, file: StoredFile) {
  return catalogSnapshot(holding,file,repositories.metadata.findMetadata(domain,holding.recordId),repositories.bibliography.findProfile(domain,holding.recordId),
    repositories.bibliography.listFieldAuthorities(domain,holding.recordId));
}
export function recordCatalogChange(repositories: RepositorySet, actorId: string, batchId: string, domain: string,
  holding: LibraryHolding, file: StoredFile, before: ReturnType<typeof catalogSnapshot>, at: Date, reviewed?: CatalogFieldChange[]) {
  const after = currentCatalogSnapshot(repositories,domain,holding,file);
  if (after.version === before.version) return;
  const values = (image: CatalogBeforeImage) => ({ ...image.metadata, ...image.bibliography });
  const old = values(before.before), next = values(after.before);
  const fields = reviewed ?? [...CATALOG_PATCH_FIELDS,"authorityLinks","typeFields"].flatMap(field => {
    const previous = catalogFieldValue(old,field) ?? null, current = catalogFieldValue(next,field) ?? null;
    return canonicalCatalogJson(previous) === canonicalCatalogJson(current) ? [] : [{field,before:previous,after:current}];
  });
  // Capture labels at approval time without changing the IDs used for undo or its digest.
  const links = fields.find(change => change.field === "authorityLinks");
  if (links && !reviewed) {
    const previous = before.before.metadata?.authorityLinks ?? [], current = after.before.metadata?.authorityLinks ?? [];
    const ids = [...new Set([...previous, ...current].map(link => link.authorityId))];
    const labels = new Map(repositories.metadata.findAuthorities(domain, ids).map(work => [work.id, work.canonicalLabel]));
    const describe = (entries: typeof previous) => entries.map(link => ({ ...link, canonicalLabel: labels.get(link.authorityId) }));
    if (links.before != null) links.before = describe(previous);
    if (links.after != null) links.after = describe(current);
  }
  repositories.catalogBatchHistory.record({actorId,batchId,libraryId:holding.libraryId,domainId:domain,resourceId:file.id,recordId:holding.recordId,
    beforeVersion:before.version,before:before.before,afterVersion:after.version,afterName:file.displayName,fields,appliedAt:at.toISOString()});
}
