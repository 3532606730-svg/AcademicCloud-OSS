import type { StoredFile } from "./file.js";

/** Safe identity only. Possession does not grant read or write authority. */
export interface DocumentSourceDescriptor {
  resourceId: string;
  sourceId: string;
}

/** A scholarly holding and the exact generation of its document bytes. */
export interface SourceVersion extends DocumentSourceDescriptor {
  artifactId: string;
  artifactVersionId: string;
}

export type SelectedHolding = Omit<SourceVersion, "sourceId"> & { sourceId: string | null };

const holdingId = /^[A-Za-z0-9_-]{1,128}$/u;
export const SELECTED_HOLDING_KEYS = ["resourceId", "artifactId", "artifactVersionId", "sourceId"] as const;
export const MAX_SELECTED_HOLDINGS = 100;
/** Files and folders one selection can move, delete, restore or collect. */
export const MAX_BULK_ITEMS: number = 1_000;
export function isSelectedHoldings(value:unknown): value is SelectedHolding[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_SELECTED_HOLDINGS) return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Object.keys(item).length !== SELECTED_HOLDING_KEYS.length) return false;
    for (const key of SELECTED_HOLDING_KEYS) {
      if (!Object.hasOwn(item,key)) return false;
      if (key === "sourceId" && item[key] === null) continue;
      if (typeof item[key] !== "string" || !holdingId.test(item[key])) return false;
    }
    if (seen.has(item.resourceId)) return false;
    seen.add(item.resourceId);
  }
  return true;
}

/** Internal recorded storage facts. Never serialize this object to a client. */
export interface DocumentSource extends DocumentSourceDescriptor {
  storageProvider: string;
  objectKey: string;
  sizeBytes: number;
  checksumAlgorithm: string;
  checksum: string;
  recordedAt: string;
}

export interface DocumentLocation extends DocumentSourceDescriptor {
  /** One-based physical page, distinct from a printed citation locator. */
  physicalPage: number;
}

export function sourceMatchesFile(source: DocumentSource, file: StoredFile): boolean {
  return source.resourceId === file.id && source.storageProvider === file.storageProvider
    && source.objectKey === file.objectKey && source.sizeBytes === file.sizeBytes
    && source.checksumAlgorithm === file.checksumAlgorithm && source.checksum === file.checksum;
}
