import type { CapabilityLevel } from "../research-sources/global-catalog.js";
import type { DatabaseDirectory } from "./directory-model.js";

export type HandbookCapabilityStatus = "live_verified" | "auth_required" | "navigation_only" | "unavailable";

export interface HandbookCapabilityFields {
  readonly bibliographicSearch: CapabilityLevel;
  readonly abstractRetrieval: CapabilityLevel;
  readonly fulltextSearch: CapabilityLevel;
  readonly fulltextRead: CapabilityLevel;
  readonly originalAccess: CapabilityLevel;
  readonly citationVerification: CapabilityLevel;
}

export interface HandbookCapabilityEntry {
  readonly handbookId: string;
  readonly name: string;
  readonly chapter: string;
  readonly section: string;
  readonly urls: readonly string[];
  readonly status: HandbookCapabilityStatus;
  readonly catalogKey: string | null;
  readonly relation: string;
  readonly verification: string | null;
  readonly evidence: string | null;
  readonly capabilities: HandbookCapabilityFields;
  readonly reason: string;
}

export interface HandbookCapabilityMatrixDocument {
  readonly schemaVersion: 1;
  readonly source: "backend/src/directory/handbook-directory.json";
  readonly generatedAt: string;
  readonly totalEntries: number;
  readonly summary: Readonly<Record<HandbookCapabilityStatus, number>>;
  readonly entries: readonly HandbookCapabilityEntry[];
}

const VALID_STATUSES: readonly HandbookCapabilityStatus[] = ["live_verified", "auth_required", "navigation_only", "unavailable"];
const VALID_LEVELS: readonly CapabilityLevel[] = ["supported", "partial", "auth_required", "unsupported"];
const CAP_KEYS: readonly (keyof HandbookCapabilityFields)[] = [
  "bibliographicSearch",
  "abstractRetrieval",
  "fulltextSearch",
  "fulltextRead",
  "originalAccess",
  "citationVerification",
];

/** A matrix must cover each entry in this copy of the handbook exactly once. */
export function validateDirectoryMatrix(value: unknown, directory: DatabaseDirectory): HandbookCapabilityMatrixDocument {
  const doc = value as HandbookCapabilityMatrixDocument;
  const fail = (reason: string): never => { throw new Error(`handbook capability matrix: ${reason}`); };
  if (!doc || doc.schemaVersion !== 1 || !Array.isArray(doc.entries) || !doc.entries.length) fail("invalid document envelope");
  const expectedIds = new Set(directory.entries.map((e) => e.id));
  if (doc.entries.length !== expectedIds.size || doc.totalEntries !== expectedIds.size) {
    fail(`expected ${expectedIds.size} entries, got ${doc.entries.length}`);
  }
  const seen = new Set<string>();
  const tally: Record<HandbookCapabilityStatus, number> = {
    live_verified: 0,
    auth_required: 0,
    navigation_only: 0,
    unavailable: 0,
  };
  for (const entry of doc.entries) {
    if (!entry || typeof entry.handbookId !== "string" || !expectedIds.has(entry.handbookId) || seen.has(entry.handbookId)) {
      fail(`unknown or duplicate handbookId ${String(entry?.handbookId)}`);
    }
    seen.add(entry.handbookId);
    if (typeof entry.name !== "string" || typeof entry.chapter !== "string" || typeof entry.section !== "string" ||
      !Array.isArray(entry.urls) || !entry.urls.every((url: unknown) => typeof url === "string")) fail("invalid entry details");
    if (!VALID_STATUSES.includes(entry.status)) fail(`invalid status ${String(entry.status)} for ${entry.handbookId}`);
    if (typeof entry.reason !== "string" || !entry.reason.trim()) fail(`missing reason for ${entry.handbookId}`);
    if (!entry.capabilities || typeof entry.capabilities !== "object") fail(`missing capabilities for ${entry.handbookId}`);
    for (const key of CAP_KEYS) {
      if (!VALID_LEVELS.includes(entry.capabilities[key])) {
        fail(`invalid capability ${key}=${String(entry.capabilities[key])} for ${entry.handbookId}`);
      }
    }
    tally[entry.status]++;
  }
  for (const status of VALID_STATUSES) {
    if (doc.summary?.[status] !== tally[status]) fail(`summary mismatch for ${status}`);
  }
  return doc;
}

export interface HandbookFilter {
  status?: HandbookCapabilityStatus;
  chapter?: string;
  catalogKey?: string;
  query?: string;
}

export function filterCapabilities(matrix: HandbookCapabilityMatrixDocument, filter: HandbookFilter): HandbookCapabilityEntry[] {
  const q = filter.query?.trim().toLowerCase() ?? "";
  return matrix.entries.filter((entry) => {
    if (filter.status && entry.status !== filter.status) return false;
    if (filter.chapter && entry.chapter !== filter.chapter) return false;
    if (filter.catalogKey && entry.catalogKey !== filter.catalogKey) return false;
    if (q && !`${entry.handbookId} ${entry.name} ${entry.chapter} ${entry.section} ${entry.reason} ${entry.urls.join(" ")}`.toLowerCase().includes(q)) {
      return false;
    }
    return true;
  });
}
