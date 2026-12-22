import { hash } from "node:crypto";
import { cachedPrepare, type SqliteDatabase } from "../persistence/sqlite/database.js";
import { manuscriptCellText, type ManuscriptDocumentV1 } from "@academiccloud/compute-contracts/manuscript-types";
import { blockFootnotes } from "../manuscripts/bibliography.js";
import {ACTIVE_CATALOGUE_HOLDINGS} from "../persistence/sqlite/library-holdings.js";
import { CURRENT_PROJECT_HOLDINGS, READABLE_LIBRARY_SOURCES, READABLE_PROJECT_EVIDENCE, READABLE_TRANSCRIPTION_SOURCES, readableBinding } from "../workspace/document-source-access.js";
import type { SemanticEntityType } from "./semantic-vector-index.js";

// Rebuilding, counting and reading index entries all use the same current source projection.
export const indexSources = {
  page_note: {
    sql: `SELECT n.id, n.updated_at, n.file_id, n.source_id, COALESCE(NULLIF(n.locator, ''), 'Page ' || n.physical_page || ' Note') AS title, n.body
      FROM personal_page_notes n WHERE n.account_id = @account AND n.deleted_at IS NULL AND EXISTS (
        SELECT 1 FROM (${READABLE_TRANSCRIPTION_SOURCES}) s WHERE s.account_id = n.account_id AND s.file_id = n.file_id
          AND n.source_id IN (s.source_id, s.legacy_version_id))`,
  },
  evidence_card: {
    sql: `SELECT e.id, e.updated_at, e.project_id, e.file_id, e.library_id, COALESCE(NULLIF(e.locator, ''), 'Evidence (p.' || e.physical_page || ')', 'Evidence') AS title,
        e.original_text || char(10) || e.translation_text || char(10) || e.analysis_note AS body
      FROM research_project_evidence e WHERE e.account_id = @account AND e.archived_at IS NULL AND ${READABLE_PROJECT_EVIDENCE}`,
  },
  project_memory: {
    sql: `SELECT m.id, m.updated_at, m.project_id, '[' || m.entry_kind || '] ' || m.title AS title, m.content AS body
      FROM research_project_memory m JOIN research_projects p ON p.id = m.project_id AND p.account_id = m.account_id
      WHERE m.account_id = @account AND m.archived_at IS NULL AND p.archived_at IS NULL AND p.status <> 'archived'`,
  },
  translation: {
    sql: `SELECT t.id, t.updated_at, t.project_id, t.file_id, t.library_id, COALESCE('Translation (p.' || t.physical_page || ')', 'Translation') AS title,
        t.source_text || char(10) || t.translated_text AS body
      FROM document_translations t WHERE t.account_id = @account AND t.archived_at IS NULL AND ${readableBinding("t", "t.account_id", "document")}`,
  },
  manuscript: {
    sql: `SELECT ms.id, ms.updated_at, ms.project_id, ms.title, ms.content_json AS body FROM research_manuscripts ms
      JOIN research_projects p ON p.id = ms.project_id AND p.account_id = ms.account_id
      WHERE ms.account_id = @account AND ms.archived_at IS NULL AND p.archived_at IS NULL AND p.status <> 'archived'`,
  },
  library_holding: {
    sql: `SELECT id, library_id, updated_at, title, title || char(10) || display_name || char(10) || subtitle || char(10) || date_statement AS body
      FROM (SELECT files.id, libraries.id AS library_id, files.display_name,
        MAX(files.updated_at, COALESCE(scholarly_record_metadata.updated_at, files.updated_at)) AS updated_at,
        COALESCE(NULLIF(scholarly_record_metadata.canonical_title, ''), files.display_name) AS title,
        COALESCE(scholarly_record_metadata.subtitle, '') AS subtitle, COALESCE(scholarly_record_metadata.date_statement, '') AS date_statement
        ${ACTIVE_CATALOGUE_HOLDINGS}
        JOIN library_memberships member ON member.library_id = libraries.id AND member.account_id = @account)`,
  },
} satisfies Record<SemanticEntityType, {sql: string}>;

export interface SemanticSearchScope { projectId?: string; libraryId?: string }

/** Filter the current source rows before any vectors compete for a place in the result. */
export function scopedIndexSource(type:SemanticEntityType, scope:SemanticSearchScope) {
  const filters:string[]=[];
  if (scope.projectId) {
    if (type==="library_holding" || type==="page_note") {
      const document=type==="library_holding" ? "ps.file_id=live.id AND ps.library_id=live.library_id"
        : "ps.file_id=live.file_id AND live.source_id IN (ps.source_id,ps.legacy_version_id)";
      filters.push(`EXISTS (SELECT 1 FROM (${CURRENT_PROJECT_HOLDINGS}) ps
        WHERE ps.account_id=@account AND ps.project_id=@project AND ${document})`);
    } else filters.push("live.project_id=@project");
  }
  if (scope.libraryId) {
    if (type==="library_holding") filters.push("live.library_id=@library");
    if (type==="translation" || type==="evidence_card") filters.push("(live.file_id IS NULL OR live.library_id=@library)");
    if (type==="page_note") filters.push(`EXISTS (SELECT 1 FROM (${READABLE_LIBRARY_SOURCES}) s WHERE
      s.account_id=@account AND s.library_id=@library AND s.file_id=live.file_id AND live.source_id IN (s.source_id,s.legacy_version_id))`);
  }
  const sql=indexSources[type].sql;
  return filters.length ? `SELECT live.* FROM (${sql}) live WHERE ${filters.join(" AND ")}` : sql;
}

export interface IndexSourceRow { id: string; title: string; body: string }

// Only the reading text belongs in snippets and embeddings. Formatting runs
// can split a word, while separate cells, items and notes must stay distinct.
export function manuscriptSearchText(json: string) {
  try {
    const {blocks} = JSON.parse(json) as ManuscriptDocumentV1;
    const parts: string[] = [];
    for (const block of blocks) {
      if ("children" in block) parts.push(manuscriptCellText(block.children));
      else if (block.type === "list") {
        for (const item of block.items) parts.push(manuscriptCellText(item));
      } else if (block.type === "table") {
        if (block.caption) parts.push(block.caption);
        for (const row of block.rows) parts.push(row.map(manuscriptCellText).join("\t"));
      } else if (block.type === "figure") parts.push(block.alt, block.caption);
      for (const note of blockFootnotes(block)) parts.push(note.text);
    }
    return parts.filter(Boolean).join("\n");
  } catch {
    return "";
  }
}


// Keep only derived reading text. Callers still select authorized IDs on every
// read. Pin the snapshot before checking both local writes and other connections.
type ReadingCache = {account:string; texts:Map<string,{stamp:string; digest:string; text:string}>; size:number};
const readingCaches = new WeakMap<SqliteDatabase, ReadingCache>();

function readingCache(db:SqliteDatabase, account:string) {
  let cache = readingCaches.get(db);
  if (!cache || cache.account !== account) {
    cache = {account,texts:new Map(),size:0};
    readingCaches.set(db,cache);
  }
  return cache;
}

function readBody(cache:ReadingCache,id:string,body:string,stamp:string) {
  const hit = cache.texts.get(id);
  const digest = hash("sha256",body);
  if (hit?.digest === digest) {
    hit.stamp = stamp;
    return hit.text;
  }
  if (hit) {
    cache.texts.delete(id);
    cache.size -= hit.text.length;
  }
  const text = manuscriptSearchText(body);
  if (cache.texts.size < 512 && cache.size + text.length <= 16 * 1024 * 1024) {
    cache.texts.set(id,{stamp,digest,text});
    cache.size += text.length;
  }
  return text;
}

// A staged row has no reusable transaction stamp. A later query must verify
// the source digest within its own authorized snapshot before reusing text.
export function stagedManuscriptText(db:SqliteDatabase, account:string, row:IndexSourceRow) {
  return readBody(readingCache(db,account),row.id,row.body,"");
}

export function withManuscriptText<T>(db:SqliteDatabase, account:string, read:(text:(id:string)=>string)=>T):T {
  const prepare = cachedPrepare(db);
  const run = (stamp:string, cache?:ReadingCache) => {
    const find = prepare<[string,string], {body:string}>(
      "SELECT content_json AS body FROM research_manuscripts WHERE account_id=? AND id=?");
    return read(id => {
      const hit = cache?.texts.get(id);
      if (hit?.stamp === stamp) return hit.text;
      const row = find.get(account,id);
      if (!row) return "";
      if (!cache) return manuscriptSearchText(row.body);
      return readBody(cache,id,row.body,stamp);
    });
  };
  // Caller-owned transactions may be rolled back, even after a successful read.
  if (db.inTransaction) return run("");
  return db.transaction(() => {
    const {stamp} = prepare<[],{stamp:string}>(
      "SELECT total_changes() || '/' || (SELECT data_version FROM pragma_data_version) AS stamp FROM main.sqlite_schema LIMIT 1"
    ).get()!;
    return run(stamp,readingCache(db,account));
  })();
}

export function sourceChunk(type: SemanticEntityType, row: IndexSourceRow, readText?:(id:string)=>string) {
  const title = row.title.trim().slice(0, 400);
  const body = type === "manuscript" ? (readText ? readText(row.id) : manuscriptSearchText(row.body)).slice(0, 14_000) : row.body;
  return { title, text: (title + "\n" + body).trim().slice(0, 16_000) };
}
