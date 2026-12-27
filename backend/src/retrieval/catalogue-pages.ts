import { CATALOGUE_PAGE_LIMITS as limits, cataloguePageIndices, type CataloguePageCache } from "@academiccloud/compute-contracts";
import type { StoredFile } from "../drive/file.js";
import { cachedPrepare, type SqliteDatabase } from "../persistence/sqlite/database.js";
import { DOCUMENT_SOURCE_IDENTITIES } from "../persistence/sqlite/document-source-identity.js";
import { OCR_PRODUCER_REVISION, TEXT_EXTRACTOR } from "./document-text-model.js";

interface Row {
  pageIndex: number;
  text: string;
  derivation: "native_text" | "ocr_machine";
  engine: string | null;
  confidence: number | null;
}

/** Called inside the authorized Local Pull claim transaction. Read only shared
 * worker output for the exact active bytes. Reader corrections, donations and
 * account-local OCR are intentionally outside the catalogue evidence policy. */
export function cataloguePages(database: SqliteDatabase, file: StoredFile): CataloguePageCache | undefined {
  if (!file.checksum || !file.checksumAlgorithm) return;
  const sql = cachedPrepare(database);
  const current = sql<[string, string, string, string, number], { sourceId: string; pageCount: number }>(`
    SELECT n.source_id sourceId, n.page_count pageCount
    FROM (${DOCUMENT_SOURCE_IDENTITIES}) s
    JOIN document_text_extractions n USING(file_id, source_id)
    JOIN files f ON f.id=s.file_id
    WHERE s.file_id=? AND n.extractor=? AND f.object_key=? AND f.checksum=? AND f.revision=?
      AND n.page_count BETWEEN 1 AND 100000 LIMIT 1`)
    .get(file.id, TEXT_EXTRACTOR, file.objectKey, file.checksum, file.revision);
  if (!current) return;
  const { sourceId, pageCount } = current;
  const indices = cataloguePageIndices(pageCount);
  const rows = sql<[string, string, string, number, string, number], Row>(`
    SELECT physical_page pageIndex, text, derivation, engine_id engine, confidence
    FROM derived_page_text
    WHERE file_id=? AND source_id=? AND physical_page IN (SELECT value FROM json_each(?))
      AND truncated=0 AND length(text) BETWEEN 1 AND ?
      AND ((derivation='native_text' AND producer_revision='' AND physical_page<>1)
        OR (derivation='ocr_machine' AND producer_revision=? AND engine_id GLOB 'academiccloud-paddleocr-v1/*'
          AND confidence BETWEEN ? AND 1))
    ORDER BY physical_page, derivation DESC`)
    .all(file.id, sourceId, JSON.stringify(indices), limits.maxPageTextCharacters,
      OCR_PRODUCER_REVISION, limits.minimumOcrConfidence / 100);
  const pages: CataloguePageCache["pages"] = [];
  let total = 0, ocr = 0;
  for (const { pageIndex, text, derivation, engine, confidence } of rows) {
    if (pages.at(-1)?.pageIndex === pageIndex || !text.trim() || text.length > limits.maxPageTextCharacters
      || total + text.length > limits.maxTotalTextCharacters) continue;
    if (derivation === "ocr_machine") {
      if (!engine || confidence === null || ocr + text.length > limits.maxTotalOcrOutputCharacters) continue;
      pages.push({ pageIndex, text, evidenceOrigin: "ocr", ocrEngine: engine, ocrConfidence: Math.round(confidence * 100) });
      ocr += text.length;
    } else {
      pages.push({ pageIndex, text, evidenceOrigin: "native_text" });
    }
    total += text.length;
  }
  return pages.length ? { pageCount, pages } : undefined;
}
