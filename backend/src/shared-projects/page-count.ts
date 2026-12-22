import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { TEXT_EXTRACTOR } from "../retrieval/document-text-model.js";

export function knownPhysicalPageCount(db:SqliteDatabase,access:{file:string;source:string}):number|null {
  // Only a completed native read of these exact PDF bytes establishes the document extent.
  const row=db.prepare<[string,string,string],{page_count:number}>(`SELECT page_count FROM document_text_extractions
    WHERE file_id=? AND source_id=? AND extractor=? AND state='succeeded'`).get(access.file,access.source,TEXT_EXTRACTOR);
  return row?.page_count ?? null;
}
