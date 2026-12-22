import type { AuthenticatedAccount } from "../auth/auth-service.js";
import type { MaterialClass } from "../bibliography/bibliography.js";
import type { LibraryService } from "../library/library-service.js";
import { MetadataError, type CanonicalMetadataService } from "../metadata/metadata-service.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { NormalizedCslItem } from "./citation.js";
import { metadataDetailToCsl } from "./csl-mapping.js";

export const SCHOLARLY_EXPORT_FORMATS = ["academiccloud_json_v1", "csl_json_v1"] as const;
export type ScholarlyExportFormat = (typeof SCHOLARLY_EXPORT_FORMATS)[number];
export const MAX_SCHOLARLY_EXPORT_ITEMS = 100;

export interface ScholarlyExportInput {
  readonly format: ScholarlyExportFormat;
  readonly fileIds: readonly string[];
  readonly includePersonalOverlay?: boolean;
}

export interface ExportedPersonalOverlay {
  readonly readingState: string | null;
  readonly collections: ReadonlyArray<{ id: string; name: string }>;
  readonly tags: ReadonlyArray<{ id: string; name: string }>;
  readonly notes: ReadonlyArray<{ id: string; physicalPage: number; locator: string | null; body: string }>;
  readonly highlightCount: number;
}

export type ScholarlyExportItem =
  | {
      readonly fileId: string;
      readonly status: "unavailable";
    }
  | {
      readonly fileId: string;
      readonly status: "available";
      readonly recordId: string;
      readonly metadataVersion: string;
      readonly completeness: "partial" | "structured";
      readonly materialClass: MaterialClass | null;
      readonly metadata: unknown;
      readonly bibliography: unknown;
      readonly cslItem: NormalizedCslItem;
      readonly personalOverlay?: ExportedPersonalOverlay;
    };

export interface AcademicCloudScholarlyExportV1 {
  readonly schemaVersion: 1;
  readonly format: "academiccloud_json_v1";
  readonly exportedAt: string;
  readonly libraryId: string;
  readonly includePersonalOverlay: boolean;
  readonly itemCount: number;
  readonly availableCount: number;
  readonly unavailableCount: number;
  readonly items: readonly ScholarlyExportItem[];
}

export interface CslJsonScholarlyExportV1 {
  readonly schemaVersion: 1;
  readonly format: "csl_json_v1";
  readonly exportedAt: string;
  readonly libraryId: string;
  readonly items: readonly NormalizedCslItem[];
  readonly unavailableFileIds: readonly string[];
}

export type ScholarlyExportResult = AcademicCloudScholarlyExportV1 | CslJsonScholarlyExportV1;

/**
 * RF-EXPORT01: Versioned, machine-readable scholarly export and CSL-JSON
 * projection over the requester's authorized holdings and (optionally) their
 * own ADR-014 personal research overlay. Never includes credentials, object
 * keys, signed URLs, audit data, or another account's overlay.
 */
export class ScholarlyExportService {
  readonly #database: SqliteDatabase;
  readonly #libraries: Pick<LibraryService, "listLibraries">;
  readonly #metadata: Pick<CanonicalMetadataService, "getDetails">;
  readonly #now: () => Date;

  constructor(options: {
    database: SqliteDatabase;
    libraries: Pick<LibraryService, "listLibraries">;
    metadata: Pick<CanonicalMetadataService, "getDetails">;
    now?: () => Date;
  }) {
    this.#database = options.database;
    this.#libraries = options.libraries;
    this.#metadata = options.metadata;
    this.#now = options.now ?? (() => new Date());
  }

  exportLibraryRecords(
    actor: AuthenticatedAccount,
    libraryId: string,
    input: ScholarlyExportInput,
  ): ScholarlyExportResult {
    // Non-disclosing effective membership check before touching any resource.
    const visible = this.#libraries.listLibraries(actor.id).some((lib) => lib.id === libraryId);
    if (!visible) throw new MetadataError("not_found");

    const uniqueIds = Array.from(new Set(input.fileIds));
    if (uniqueIds.length === 0 || uniqueIds.length > MAX_SCHOLARLY_EXPORT_ITEMS) {
      throw new MetadataError("invalid_input");
    }

    const exportedAt = this.#now().toISOString();
    const includeOverlay = input.includePersonalOverlay === true;

    const exportedItems = this.#database.transaction(() =>
      uniqueIds.map((fileId): ScholarlyExportItem => {
        try {
          const detail = this.#metadata.getDetails(actor, libraryId, fileId);
          const normalized = metadataDetailToCsl(detail);
          const base = {
            fileId,
            status: "available" as const,
            recordId: detail.holding.recordId,
            metadataVersion: detail.metadataVersion,
            completeness: normalized.completeness,
            materialClass: normalized.materialClass,
            metadata: detail.metadata,
            bibliography: detail.bibliography,
            cslItem: normalized.item,
          };
          if (!includeOverlay) return base;
          return {
            ...base,
            personalOverlay: this.#readOwnOverlay(actor.id, fileId),
          };
        } catch {
          // Missing or inaccessible file IDs share the same non-disclosing marker.
          return { fileId, status: "unavailable" as const };
        }
      }),
    )();

    if (input.format === "csl_json_v1") {
      const cslItems: NormalizedCslItem[] = [];
      const unavailableFileIds: string[] = [];
      for (const item of exportedItems) {
        if (item.status === "available") cslItems.push(item.cslItem);
        else unavailableFileIds.push(item.fileId);
      }
      return {
        schemaVersion: 1,
        format: "csl_json_v1",
        exportedAt,
        libraryId,
        items: cslItems,
        unavailableFileIds,
      };
    }

    const availableCount = exportedItems.filter((item) => item.status === "available").length;
    return {
      schemaVersion: 1,
      format: "academiccloud_json_v1",
      exportedAt,
      libraryId,
      includePersonalOverlay: includeOverlay,
      itemCount: exportedItems.length,
      availableCount,
      unavailableCount: exportedItems.length - availableCount,
      items: exportedItems,
    };
  }

  #readOwnOverlay(accountId: string, fileId: string): ExportedPersonalOverlay {
    const readingRow = this.#database.prepare<[string, string], { status: string }>(
      "SELECT status FROM personal_reading_states WHERE account_id = ? AND file_id = ?",
    ).get(accountId, fileId);
    const collections = this.#database.prepare<[string, string], { id: string; name: string }>(
      `SELECT c.id, c.name
       FROM personal_collections c
       JOIN personal_collection_items i ON i.collection_id = c.id
       WHERE c.account_id = ? AND i.file_id = ?
       ORDER BY c.name, c.id`,
    ).all(accountId, fileId);
    const tags = this.#database.prepare<[string, string], { id: string; name: string }>(
      `SELECT t.id, t.name
       FROM personal_tags t
       JOIN personal_resource_tags r ON r.tag_id = t.id
       WHERE t.account_id = ? AND r.file_id = ?
       ORDER BY t.name, t.id`,
    ).all(accountId, fileId);
    const notes = this.#database.prepare<[string, string], { id: string; physicalPage: number; locator: string | null; body: string }>(
      `SELECT id, physical_page AS physicalPage, locator, body
       FROM personal_page_notes
       WHERE account_id = ? AND file_id = ? AND deleted_at IS NULL
       ORDER BY physical_page, id`,
    ).all(accountId, fileId);
    const highlightCount = this.#database.prepare<[string, string], { c: number }>(
      "SELECT COUNT(*) AS c FROM personal_text_highlights WHERE account_id = ? AND file_id = ?",
    ).get(accountId, fileId)?.c ?? 0;

    return {
      readingState: readingRow?.status ?? null,
      collections,
      tags,
      notes,
      highlightCount,
    };
  }
}
