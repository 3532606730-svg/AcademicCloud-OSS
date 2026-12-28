import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { LibraryError, type CatalogueDiscoveryPage, type LibraryService } from "./library-service.js";

// Preserve the page boundaries and continuation fingerprints of existing Agent sessions.
export const INVENTORY_PAGE_SIZE = 50;
export const INVENTORY_PAGES = 10;

function inventoryPage({entries, nextCursor}: CatalogueDiscoveryPage) {
  return {entries: entries.map(({holding, sourceId, retainedOcr, sharedIndex}) => ({
    holding: {file: {id: holding.file.id, displayName: holding.file.displayName}, canonicalTitle: holding.canonicalTitle,
      artifactId: holding.artifactId, versionId: holding.versionId},
    sourceId, retainedOcr, sharedIndex,
  })), nextCursor};
}
export type InventoryPage = ReturnType<typeof inventoryPage>;

export function inventoryDigest(pages: InventoryPage[]) {
  return createHash("sha256").update(JSON.stringify(pages)).digest("hex");
}

/** Recheck access and live data on every request. The digest covers every field
 * consumed by the Agent, including titles, source versions, processing and order. */
export async function readInventory(library: Pick<LibraryService, "discoverCatalogue">, accountId: string,
  libraryId: string, cursor: string | null, digestOnly: boolean, cancelled: () => boolean) {
  const pages: InventoryPage[] = [];
  do {
    if (pages.length) await setImmediate();
    if (cancelled()) throw new LibraryError("concurrent_change");
    const page = inventoryPage(library.discoverCatalogue(accountId, libraryId, "uncatalogued", cursor, INVENTORY_PAGE_SIZE));
    pages.push(page);
    cursor = page.nextCursor;
  } while (cursor && pages.length < INVENTORY_PAGES);
  return digestOnly ? {digest: inventoryDigest(pages)} : {pages};
}
