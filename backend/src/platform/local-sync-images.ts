import type { FilelessBibliographyInput } from "../contracts/manuscripts.js";
import { collectionLinks, matchesCollectionImage, type CollectionImage } from "../directory/collection-image.js";
import { collectionImageEvidenceId } from "../manuscripts/projects-service.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { Row } from "./local-sync-http.js";

const unbound = (row: Row) => ["library_id", "file_id", "source_id", "comparison_id", "comparison_text_basis", "source_fingerprint"]
  .every(key => row[key] === null);

export const standaloneEvidence = (row: Row) => unbound(row) && row.project_source_id === null &&
  row.collection_image_json == null && !/^iiif_[a-f0-9]{64}$/u.test(String(row.id));

export function archivedImageBibliography(row: Row) {
  const image: CollectionImage = JSON.parse(String(row.collection_image_json));
  if (typeof image?.key !== "string" || typeof image.nativeId !== "string") throw new Error("sync_operation_invalid");
  const url = collectionLinks(image.key, image.nativeId)?.record;
  if (!url || !matchesCollectionImage(image, url)) throw new Error("sync_operation_invalid");
  return { title: "已归档馆藏影像", url };
}

// Always obtain the institution's record from this account's project, never from the incoming card.
export function imageBinding(db: SqliteDatabase, row: Row) {
  const { account_id: account, project_id: project, project_source_id: sourceId, collection_image_json: raw } = row;
  if (typeof account !== "string" || typeof project !== "string" || typeof sourceId !== "string" ||
    typeof raw !== "string" || !unbound(row) || row.evidence_kind !== "data_point" || row.physical_page !== null) return;
  const source = db.prepare<[string, string, string], Row>(`SELECT * FROM research_project_sources
    WHERE account_id=? AND project_id=? AND id=? AND kind='fileless_bibliography'
      AND library_id IS NULL AND file_id IS NULL AND source_id IS NULL`).get(account, project, sourceId);
  if (!source || typeof source.bibliography_json !== "string") return;
  try {
    const bibliography: FilelessBibliographyInput = JSON.parse(source.bibliography_json);
    const image: CollectionImage = JSON.parse(raw);
    if (typeof row.locator === "string" && matchesCollectionImage(image, bibliography?.url ?? null, row.locator) &&
      row.id === collectionImageEvidenceId(account, project, sourceId, image)) return { source, sourceId, bibliography, image };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}
