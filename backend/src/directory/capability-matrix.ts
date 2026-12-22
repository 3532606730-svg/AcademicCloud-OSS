import { DATABASE_DIRECTORY } from "./database-directory.js";
import rawMatrix from "./handbook-capability-matrix.json" with { type: "json" };
import { filterCapabilities, validateDirectoryMatrix, type HandbookCapabilityMatrixDocument, type HandbookCapabilityEntry, type HandbookCapabilityStatus, type HandbookFilter } from "./matrix-model.js";

export type * from "./matrix-model.js";

export function validateCapabilityMatrix(value: unknown): HandbookCapabilityMatrixDocument {
  return validateDirectoryMatrix(value, DATABASE_DIRECTORY);
}

export const HANDBOOK_CAPABILITY_MATRIX: HandbookCapabilityMatrixDocument = validateCapabilityMatrix(rawMatrix);

const byId = new Map<string, HandbookCapabilityEntry>(
  HANDBOOK_CAPABILITY_MATRIX.entries.map((entry) => [entry.handbookId, entry]),
);

export function getHandbookCapability(handbookId: string): HandbookCapabilityEntry | null {
  return byId.get(handbookId) ?? null;
}

export function listHandbookCapabilities(filter: HandbookFilter = {}): HandbookCapabilityEntry[] {
  return filterCapabilities(HANDBOOK_CAPABILITY_MATRIX, filter);
}

export function summarizeHandbookCapabilities(): Readonly<Record<HandbookCapabilityStatus, number> & { total: number }> {
  return {
    ...HANDBOOK_CAPABILITY_MATRIX.summary,
    total: HANDBOOK_CAPABILITY_MATRIX.totalEntries,
  };
}
