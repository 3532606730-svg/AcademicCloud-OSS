import { createHash } from "node:crypto";
import { isSelectedHoldings, MAX_SELECTED_HOLDINGS, SELECTED_HOLDING_KEYS, type SelectedHolding } from "../drive/document-source.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { ACTIVE_CATALOGUE_HOLDINGS } from "../persistence/sqlite/library-holdings.js";
import { LibraryError } from "./library-service.js";

const id = /^[A-Za-z0-9_-]{1,128}$/u;
const idSchema = { type: "string", pattern: id.source, minLength: 1, maxLength: 128 };
// 100 editions can carry four 128-byte ASCII identifiers each, plus JSON keys.
export const SELECTION_BODY_BYTES = 64 * 1024;
export const selectedHoldingsSchema = {
  type: "array", minItems: 1, maxItems: MAX_SELECTED_HOLDINGS,
  items: { type: "object", required: SELECTED_HOLDING_KEYS, additionalProperties: false, properties: {
    resourceId: idSchema, artifactId: idSchema, artifactVersionId: idSchema, sourceId: { anyOf: [idSchema, {type:"null"}] },
  } },
};

export function selectionJson(selection?: readonly SelectedHolding[]): string | null {
  if (selection === undefined) return null;
  if (!isSelectedHoldings(selection)) throw new LibraryError("invalid_input");
  const sorted = selection.map(({resourceId,artifactId,artifactVersionId,sourceId})=>({resourceId,artifactId,artifactVersionId,sourceId}))
    .sort((a,b) => a.resourceId < b.resourceId ? -1 : a.resourceId > b.resourceId ? 1 : 0);
  return JSON.stringify(sorted);
}

export function selectionReceipt(selection: string | null) {
  return selection === null ? {} : {selectionDigest: createHash("sha256").update(selection).digest("hex"), selectedCount: (JSON.parse(selection) as SelectedHolding[]).length};
}

export const CURRENT_SELECTED_HOLDINGS = `SELECT files.id resourceId, current.source_id sourceId, files.media_type mediaType,
      scholarly_record_metadata.canonical_title canonicalTitle, profile.material_class materialClass
    ${ACTIVE_CATALOGUE_HOLDINGS}
    JOIN json_each(@selection) choice ON files.id=json_extract(choice.value,'$.resourceId')
      AND scholarly_artifacts.id=json_extract(choice.value,'$.artifactId')
      AND scholarly_artifact_versions.id=json_extract(choice.value,'$.artifactVersionId')
    LEFT JOIN document_current_sources current ON current.file_id=files.id
    LEFT JOIN scholarly_bibliographic_profiles profile ON profile.record_id=scholarly_records.id AND profile.owner_domain_id=libraries.owner_domain_id
    LEFT JOIN document_sources src ON src.file_id=current.file_id AND src.id=current.source_id
      AND src.storage_provider=files.storage_provider AND src.object_key=files.object_key AND src.size_bytes=files.size_bytes
      AND src.checksum_algorithm=files.checksum_algorithm AND src.checksum=files.checksum
    WHERE libraries.id=@libraryId AND current.source_id IS json_extract(choice.value,'$.sourceId')
      AND (current.source_id IS NULL OR src.id IS NOT NULL)`;

/** Call inside the authorized library transaction. Any stale or foreign holding rejects the entire submission. */
export function selectedLibraryEditions(db:SqliteDatabase, libraryId:string, selection:string) {
  const rows = db.prepare<[{libraryId:string;selection:string}],{
    resourceId:string; sourceId:string|null; mediaType:string|null; canonicalTitle:string|null; materialClass:string|null;
  }>(CURRENT_SELECTED_HOLDINGS).all({libraryId,selection});
  if (rows.length !== (JSON.parse(selection) as SelectedHolding[]).length) throw new LibraryError("not_found");
  return rows;
}
