import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { READABLE_LIBRARY_SOURCES } from "../workspace/document-source-access.js";
import { ReaderScholarlyService, TRANSLATION_METADATA_LENGTH, translationMetadata, type TranslationProvenanceKind, type TranslationScopeKind } from "../workspace/reader-scholarly-service.js";
import type { Row } from "./local-sync-http.js";

const fields = ["id","account_id","library_id","file_id","source_id","project_id","physical_page","scope_kind","source_language",
  "target_language","source_text","translated_text","uncertain_notes_json","glossary_snapshot_json","provenance_kind","model_label",
  "revision","created_at","updated_at","archived_at"];
const immutable = ["library_id","file_id","source_id","project_id","physical_page","scope_kind","source_language","target_language",
  "source_text","glossary_snapshot_json","model_label"];
const id = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_-]{1,128}$/u.test(v);
const text = (v: unknown, max: number): v is string => typeof v === "string" && !!v.trim() && v.length <= max;
const invalid = (): never => { throw new Error("sync_operation_invalid"); };

function parse(account: string, wireId: string, row: Row) {
  if (Object.keys(row).length !== fields.length || !fields.every(key => Object.hasOwn(row,key)) ||
      row.id !== wireId || row.account_id !== account || !(row.project_id === null || id(row.project_id)) ||
      !([row.library_id,row.file_id,row.source_id].every(key => key === null) || [row.library_id,row.file_id,row.source_id].every(id)) ||
      !(row.physical_page === null || Number.isSafeInteger(row.physical_page) && Number(row.physical_page) > 0 && Number(row.physical_page) <= 1_000_000) ||
      !["selection","paragraph","page","document"].includes(String(row.scope_kind)) ||
      !["human","ai_draft","ai_human_revised"].includes(String(row.provenance_kind)) ||
      !text(row.source_text,60_000) || !text(row.translated_text,60_000) || !text(row.source_language,32) || !text(row.target_language,32) ||
      !(row.model_label === null || text(row.model_label,120)) || !text(row.created_at,64) || !text(row.updated_at,64) ||
      !(row.archived_at === null || text(row.archived_at,64)) || !Number.isSafeInteger(row.revision) || Number(row.revision) < 1 ||
      !text(row.uncertain_notes_json,TRANSLATION_METADATA_LENGTH) || !text(row.glossary_snapshot_json,TRANSLATION_METADATA_LENGTH)) return invalid();
  let notes: unknown, glossary: unknown;
  try {
    notes = JSON.parse(row.uncertain_notes_json);
    glossary = JSON.parse(row.glossary_snapshot_json);
    translationMetadata(notes, glossary);
  } catch { return invalid(); }
  return { libraryId:row.library_id as string|null, fileId:row.file_id as string|null, sourceId:row.source_id as string|null,
    projectId:row.project_id as string|null, physicalPage:row.physical_page as number|null,
    sourceText:row.source_text, translatedText:row.translated_text, sourceLanguage:row.source_language, targetLanguage:row.target_language,
    scopeKind:row.scope_kind as TranslationScopeKind, provenanceKind:row.provenance_kind as TranslationProvenanceKind,
    modelLabel:row.model_label as string|null, uncertainNotes:notes as string[], glossarySnapshot:glossary as Array<{term:string;rendering:string}> };
}

export class TranslationSync {
  private readonly reader: ReaderScholarlyService;
  constructor(private readonly db: SqliteDatabase) {
    // An imported snapshot carries provenance but does not prove who originally authored the change.
    // Its own transport receipt is stored by the sync transaction.
    this.reader = new ReaderScholarlyService(db);
  }

  authority(account: string, row: Row): "readable" | "source" | "project" {
    if (!(row.library_id === null && row.file_id === null && row.source_id === null) &&
        !this.db.prepare(`SELECT 1 FROM (${READABLE_LIBRARY_SOURCES}) WHERE account_id=? AND library_id=? AND file_id=? AND source_id=?`)
          .get(account,row.library_id,row.file_id,row.source_id)) return "source";
    if (row.project_id !== null && !this.db.prepare("SELECT 1 FROM research_projects WHERE account_id=? AND id=? AND archived_at IS NULL AND status <> 'archived'")
      .get(account,row.project_id)) return "project";
    return "readable";
  }

  preparePush(account: string, wireId: string, current: Row | undefined, row: Row | null) {
    const input = row && parse(account,wireId,row);
    if ((current && this.authority(account,current)!=="readable") || (!current && row && this.authority(account,row)!=="readable"))
      throw new Error("sync_translation_source_unavailable");

    // The caller checks the frozen receipt and CAS inside the same transaction before applying this snapshot.
    return () => {
      if (current && row && immutable.some(key=>current[key]!==row[key])) return invalid();
      if (!current && input) this.reader.saveTranslation(account,input,wireId);
      if (current && input && row && ["translated_text","uncertain_notes_json","provenance_kind"].some(key=>current[key]!==row[key]))
        this.reader.updateTranslation(account,wireId,{translatedText:input.translatedText,provenanceKind:input.provenanceKind,
          uncertainNotes:input.uncertainNotes,revision:Number(current.revision)});
      if (!row || row.archived_at !== null) {
        const timestamp = new Date().toISOString();
        this.db.prepare(`UPDATE document_translations SET archived_at=?,updated_at=?,revision=revision+1
          WHERE id=? AND account_id=? AND archived_at IS NULL`).run(timestamp,timestamp,wireId,account);
      }
    };
  }
}
