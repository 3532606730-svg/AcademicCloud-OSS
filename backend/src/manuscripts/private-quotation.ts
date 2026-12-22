import type { SqliteDatabase } from "../persistence/sqlite/database.js";

export type PrivateQuotation = {cardId:string;cardRevision:number;projectId:string;projectSourceId:string;
  libraryId:string;fileId:string;sourceId:string;physicalPage:number;quotation:string};

// The calling service must also establish the actor's current access to these exact PDF bytes.
export function selectedPrivateQuotation(db:SqliteDatabase,actor:string,project:string,card:string) {
  return db.prepare<[string,string,string],PrivateQuotation>(`SELECT e.id cardId,e.revision cardRevision,e.project_id projectId,
    e.project_source_id projectSourceId,e.library_id libraryId,e.file_id fileId,e.source_id sourceId,e.physical_page physicalPage,e.original_text quotation
    FROM research_project_evidence e JOIN research_projects p ON p.id=e.project_id AND p.account_id=e.account_id
    JOIN research_project_sources s ON s.id=e.project_source_id AND s.project_id=e.project_id AND s.account_id=e.account_id
      AND s.kind='library_holding' AND s.file_id=e.file_id AND s.library_id=e.library_id AND s.archived_at IS NULL
    WHERE e.account_id=? AND e.project_id=? AND e.id=? AND e.archived_at IS NULL AND p.archived_at IS NULL AND p.status!='archived'
      AND e.evidence_kind='primary_quote' AND e.physical_page IS NOT NULL AND e.source_id IS NOT NULL AND length(e.original_text) BETWEEN 1 AND 4000`)
    .get(actor,project,card);
}
