import { randomUUID } from "node:crypto";
import { foldHistoricalVariants } from "@academiccloud/compute-contracts/han-fold";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { boundSourceTitle, DEVICE_PROJECT_EVIDENCE, DEVICE_TRANSCRIPTION_SOURCES, READABLE_PROJECT_EVIDENCE, READABLE_TRANSCRIPTION_SOURCES, readableBinding } from "../workspace/document-source-access.js";

import { parseTeiP5Xml } from "./tei-edition.js";
export { parseTeiP5Xml };

export interface CollationNote {
  readonly from?: string;
  readonly to?: string;
  readonly startLine?: { label: string; edition?: string };
  readonly offset?: number;
  readonly lemma: string;
  readonly witness: string;
  readonly reading: string;
  readonly note?: string;
}

export interface ClassicalTranscriptionRecord {
  readonly id: string;
  readonly projectId: string | null;
  readonly libraryId: string | null;
  readonly fileId: string | null;
  readonly sourceId: string | null;
  readonly sourceTitle?: string;
  readonly physicalPage: number | null;
  readonly title: string;
  readonly baseText: string;
  readonly punctuatedText: string;
  readonly collationNotes: readonly CollationNote[];
  readonly teiXml: string;
  readonly layoutDirection: "vertical" | "horizontal";
  readonly status: "draft" | "proofread" | "verified";
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface TranscriptionDraft {
  projectId?: string | null; libraryId?: string | null; fileId?: string | null; sourceId?: string | null;
  physicalPage?: number | null; title: string; baseText?: string; punctuatedText?: string;
  collationNotes?: CollationNote[]; layoutDirection?: "vertical" | "horizontal";
  status?: "draft" | "proofread" | "verified";
}

export interface CorpusMatch {
  readonly kind: "transcription" | "translation" | "evidence_card";
  readonly id: string;
  readonly title: string;
  readonly snippet: string;
  readonly parallelText: string | null;
  readonly physicalPage: number | null;
  readonly updatedAt: string;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function safeJson<T>(raw: string, fallback: T): T {
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

export function generateTeiP5Xml(input: {
  title: string;
  baseText: string;
  punctuatedText: string;
  collationNotes: readonly CollationNote[];
  layoutDirection: "vertical" | "horizontal";
  physicalPage?: number | null;
  fileId?: string | null;
}): string {
  const bodySource = (input.punctuatedText || input.baseText).trim();
  const lines = bodySource ? bodySource.split(/\r?\n/) : [];
  const bodyLines = lines.map((line, i) => `      <lb n="${i + 1}"/>${escapeXml(line)}`).join("\n");
  const appEntries = input.collationNotes.map((c, idx) =>
    `      <app xml:id="app-${idx + 1}"><lem>${escapeXml(c.lemma)}</lem><rdg wit="#${escapeXml(c.witness.replace(/\s+/g, "_"))}">${escapeXml(c.reading)}</rdg>${c.note ? `<note>${escapeXml(c.note)}</note>` : ""}</app>`,
  ).join("\n");

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<TEI xmlns="http://www.tei-c.org/ns/1.0">`,
    `  <teiHeader>`,
    `    <fileDesc>`,
    `      <titleStmt><title>${escapeXml(input.title)}</title></titleStmt>`,
    `      <publicationStmt><p>AcademicCloud Digital Edition (TEI P5)</p></publicationStmt>`,
    `      <sourceDesc><p>${input.fileId ? `Library File ${escapeXml(input.fileId)}` : "Primary Manuscript / Print Witness"}${input.physicalPage ? `, p.${input.physicalPage}` : ""}</p></sourceDesc>`,
    `    </fileDesc>`,
    `  </teiHeader>`,
    `  <text rend="${input.layoutDirection}">`,
    `    <body>`,
    ...(input.baseText && input.punctuatedText && input.baseText !== input.punctuatedText
      ? [`      <div type="transcription" subtype="diplomatic"><p>${input.baseText.split(/\r?\n/).map(escapeXml).join("<lb/>")}</p></div>`] : []),
    `      <div type="transcription">`,
    `        <p>`,
    bodyLines,
    `        </p>`,
    `      </div>`,
    ...(appEntries ? [`      <div type="apparatus">`, appEntries, `      </div>`] : []),
    `    </body>`,
    `  </text>`,
    `</TEI>`,
  ].join("\n");
}

// Folding can change UTF-16 length, e.g. a compatibility ligature before the match.
// Translate the folded offset back before taking the quotation from the untouched original.
function corpusMatchOffset(text: string, query: string, needle: string, exact: boolean): number {
  const literal = text.indexOf(query);
  if (literal >= 0 || exact || !text) return literal;
  const index = foldHistoricalVariants(text).indexOf(needle);
  if (index <= 0) return index;
  let low = 0, high = text.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (foldHistoricalVariants(text.slice(0, mid)).length < index) low = mid + 1;
    else high = mid;
  }
  return low;
}

function corpusExcerpt(text: string, match: number): string {
  if (text.length <= 280) return text;
  let start = Math.min(Math.max(0, match - 48), text.length - 280);
  if (start && /[\uDC00-\uDFFF]/u.test(text[start]!)) start--;
  let end = Math.min(start + 280, text.length);
  if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--;
  return (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
}

export class ClassicalTeiService {
  private readonly transcriptionSources: string;
  private readonly transcriptionBinding: string;
  private readonly translationBinding: string;
  private readonly evidenceBinding: string;
  constructor(private readonly database: SqliteDatabase, private readonly deviceOnly = false) {
    this.translationBinding = readableBinding("t","t.account_id",deviceOnly ? "device_transcription" : "document");
    this.transcriptionSources = deviceOnly ? DEVICE_TRANSCRIPTION_SOURCES : READABLE_TRANSCRIPTION_SOURCES;
    this.transcriptionBinding = readableBinding("t","t.account_id",deviceOnly ? "device_transcription" : "transcription");
    this.evidenceBinding = deviceOnly ? DEVICE_PROJECT_EVIDENCE : READABLE_PROJECT_EVIDENCE;
  }

  private assertProject(accountId: string, projectId: string | null | undefined): string | null {
    if (!projectId) return null;
    const row = this.database.prepare<[string, string], { id: string }>(
      "SELECT id FROM research_projects WHERE id = ? AND account_id = ? AND archived_at IS NULL AND status <> 'archived'",
    ).get(projectId, accountId);
    if (!row) throw new Error("not_found");
    return row.id;
  }

  private mapRow(r: Record<string, unknown>): ClassicalTranscriptionRecord {
    const teiXml = String(r.tei_xml);
    let collationNotes = safeJson<CollationNote[]>(String(r.collation_notes_json), []);
    // Old imports saved the apparatus and XML before line locators were recorded.
    if (collationNotes.some(n => n.from) && !collationNotes.some(n => n.startLine)) {
      try {
        const parsed = parseTeiP5Xml(teiXml).collationNotes;
        collationNotes = collationNotes.map((note, i) => {
          const original = parsed[i];
          if (original?.startLine && original.from === note.from && original.to === note.to &&
              original.lemma === note.lemma && original.reading === note.reading && original.witness === note.witness) {
            return { ...note, startLine: original.startLine };
          }
          return note;
        });
      } catch { /* Earlier accepted editions can contain XML outside the current import format. */ }
    }
    return {
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      libraryId: r.library_id ? String(r.library_id) : null,
      fileId: r.file_id ? String(r.file_id) : null,
      sourceId: r.source_id ? String(r.source_id) : null,
      ...(typeof r.source_title === "string" && r.source_title.trim() && {sourceTitle: r.source_title}),
      physicalPage: r.physical_page !== null ? Number(r.physical_page) : null,
      title: String(r.title),
      baseText: String(r.base_text),
      punctuatedText: String(r.punctuated_text),
      collationNotes,
      teiXml,
      layoutDirection: (String(r.layout_direction) === "horizontal" ? "horizontal" : "vertical"),
      status: String(r.status) as ClassicalTranscriptionRecord["status"],
      revision: Number(r.revision),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listTranscriptions(accountId: string, options: { projectId?: string; fileId?: string; standaloneEdition?:string; includeSourceTitle?: boolean; limit?: number } = {}): ClassicalTranscriptionRecord[] {
    if (options.projectId) this.assertProject(accountId, options.projectId);
    const limit = Math.max(1, Math.min(200, options.limit ?? 100));
    const clauses = ["t.account_id = ?", "t.archived_at IS NULL", this.transcriptionBinding];
    const params: unknown[] = [accountId];
    if (options.projectId) { clauses.push("project_id = ?"); params.push(options.projectId); }
    if (options.fileId) { clauses.push("file_id = ?"); params.push(options.fileId); }
    if (options.standaloneEdition) { clauses.push("t.project_id IS NULL AND t.source_id = ?"); params.push(options.standaloneEdition); }
    params.push(limit);
    const rows = this.database.prepare<unknown[], Record<string, unknown>>(
      `SELECT t.*${options.includeSourceTitle ? ", " + boundSourceTitle(this.deviceOnly) : ""} FROM classical_transcriptions t WHERE ${clauses.join(" AND ")} ORDER BY t.updated_at DESC, t.id LIMIT ?`,
    ).all(...params);
    return rows.map((r) => this.mapRow(r));
  }

  getTranscription(accountId: string, id: string, options: { includeSourceTitle?: boolean } = {}): ClassicalTranscriptionRecord {
    const row = this.database.prepare<[string, string], Record<string, unknown>>(
      `SELECT t.*${options.includeSourceTitle ? ", " + boundSourceTitle(this.deviceOnly) : ""} FROM classical_transcriptions t WHERE t.id = ? AND t.account_id = ? AND t.archived_at IS NULL
         AND ${this.transcriptionBinding}`,
    ).get(id, accountId);
    if (!row) throw new Error("not_found");
    return this.mapRow(row);
  }

  createTranscription(accountId: string, input: TranscriptionDraft): ClassicalTranscriptionRecord {
    return this.database.transaction(() => this.insertTranscription(accountId, input)).immediate();
  }

  resolveTranscriptionSource(accountId: string, input: Pick<TranscriptionDraft, "fileId" | "libraryId" | "sourceId">, scopedProject?: string) {
    const fileId = input.fileId ?? null;
    let libraryId: string | null = null, sourceId: string | null = null;
    if (fileId !== null) {
      const bindings = this.database.prepare<[string, string], { library_id: string | null; source_id: string }>(
        `SELECT DISTINCT library_id, source_id FROM (${this.transcriptionSources}) WHERE account_id = ? AND file_id = ? LIMIT 2`,
      ).all(accountId, fileId);
      const binding = bindings[0];
      if (bindings.length !== 1 || !binding
        || (input.libraryId !== undefined && input.libraryId !== binding.library_id)
        || (input.sourceId !== undefined && input.sourceId !== binding.source_id)) throw new Error("not_found");
      libraryId = binding.library_id;
      sourceId = binding.source_id;
      if (scopedProject && !this.database.prepare(`
        SELECT 1 FROM research_project_sources WHERE project_id = ? AND account_id = ? AND file_id = ?
          AND library_id IS ? AND source_id = ? AND archived_at IS NULL`).get(scopedProject, accountId, fileId, libraryId, sourceId)) {
        throw new Error("not_found");
      }
    } else if (input.sourceId != null || input.libraryId != null) {
      throw new Error("invalid_input");
    }
    return { libraryId, fileId, sourceId };
  }

  private insertTranscription(accountId: string, input: TranscriptionDraft, originalXml?: string): ClassicalTranscriptionRecord {
    const projectId = this.assertProject(accountId, input.projectId);
    const { libraryId, fileId, sourceId } = this.resolveTranscriptionSource(accountId, input);
    if (input.physicalPage != null && (!Number.isSafeInteger(input.physicalPage) || input.physicalPage < 1 || input.physicalPage > 1000000)) throw new Error("invalid_input");
    const title = input.title?.trim();
    if (!title || title.length > 300) throw new Error("invalid_input");
    const layoutDirection = input.layoutDirection === "horizontal" ? "horizontal" : "vertical";
    const status = input.status === "proofread" || input.status === "verified" ? input.status : "draft";
    const baseText = input.baseText ?? "";
    const punctuatedText = input.punctuatedText ?? "";
    const collationNotes = input.collationNotes ?? [];
    if (!originalXml && collationNotes.some(note => note.startLine !== undefined)) throw new Error("invalid_input");
    if (baseText.length > 262144 || punctuatedText.length > 262144 || collationNotes.length > 500) throw new Error("invalid_input");
    const teiXml = originalXml ?? generateTeiP5Xml({
      title, baseText, punctuatedText, collationNotes, layoutDirection,
      physicalPage: input.physicalPage ?? null, fileId: input.fileId ?? null,
    });
    if (teiXml.length > 524288) throw new Error("invalid_input");
    const id = `ct_${randomUUID().replaceAll("-", "")}`;
    const now = new Date().toISOString();
    this.database.prepare(`
      INSERT INTO classical_transcriptions
        (id, account_id, project_id, library_id, file_id, source_id, physical_page, title, base_text, punctuated_text, collation_notes_json, tei_xml, layout_direction, status, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(
      id, accountId, projectId, libraryId, fileId, sourceId,
      input.physicalPage ?? null, title, baseText, punctuatedText, JSON.stringify(collationNotes), teiXml,
      layoutDirection, status, now, now,
    );
    return this.getTranscription(accountId, id);
  }

  updateTranscription(accountId: string, id: string, input: {
    title?: string; baseText?: string; punctuatedText?: string; collationNotes?: CollationNote[];
    layoutDirection?: "vertical" | "horizontal"; status?: "draft" | "proofread" | "verified"; revision: number;
  }): ClassicalTranscriptionRecord {
    const cur = this.getTranscription(accountId, id);
    if (cur.revision !== input.revision) throw new Error("concurrent_change");
    const title = input.title !== undefined ? input.title.trim() : cur.title;
    if (!title || title.length > 300) throw new Error("invalid_input");
    const baseText = input.baseText ?? cur.baseText;
    const punctuatedText = input.punctuatedText ?? cur.punctuatedText;
    const collationNotes = input.collationNotes ?? cur.collationNotes;
    if (input.collationNotes?.some(note => note.startLine !== undefined)
      && JSON.stringify(input.collationNotes) !== JSON.stringify(cur.collationNotes)) throw new Error("invalid_input");
    if (baseText.length > 262144 || punctuatedText.length > 262144 || collationNotes.length > 500) throw new Error("invalid_input");
    const layoutDirection = input.layoutDirection ?? cur.layoutDirection;
    const status = input.status ?? cur.status;
    const changed = title !== cur.title || baseText !== cur.baseText || punctuatedText !== cur.punctuatedText ||
      layoutDirection !== cur.layoutDirection || JSON.stringify(collationNotes) !== JSON.stringify(cur.collationNotes);
    let teiXml = cur.teiXml;
    if (changed) {
      // Old native editions serialized only the edited reading. A supplied TEI may contain
      // manuscript descriptions, witness lists and coordinates outside the editor's model.
      if (teiXml !== generateTeiP5Xml(cur) && teiXml !== generateTeiP5Xml({ ...cur, baseText: cur.punctuatedText || cur.baseText })) {
        throw new Error("tei_source_requires_copy");
      }
      teiXml = generateTeiP5Xml({ ...cur, title, baseText, punctuatedText, collationNotes, layoutDirection });
      if (teiXml.length > 524288) throw new Error("invalid_input");
    }
    const now = new Date().toISOString();
    const result = this.database.prepare(`
      UPDATE classical_transcriptions SET title = ?, base_text = ?, punctuated_text = ?, collation_notes_json = ?,
        tei_xml = ?, layout_direction = ?, status = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND account_id = ? AND revision = ?
    `).run(title, baseText, punctuatedText, JSON.stringify(collationNotes), teiXml, layoutDirection, status, now, id, accountId, input.revision);
    if (result.changes !== 1) throw new Error("concurrent_change");
    return this.getTranscription(accountId, id);
  }

  importTeiXml(accountId: string, input: { projectId?: string | null; teiXml: string }): ClassicalTranscriptionRecord {
    const projectId = this.assertProject(accountId, input.projectId);
    const parsed = parseTeiP5Xml(input.teiXml);
    return this.database.transaction(() => this.insertTranscription(accountId, { ...parsed, projectId, status: "draft" }, input.teiXml)).immediate();
  }

  archiveTranscription(accountId: string, id: string): void {
    const now = new Date().toISOString();
    const res = this.database.prepare(
      `UPDATE classical_transcriptions AS t SET archived_at = ?, updated_at = ? WHERE id = ? AND account_id = ? AND archived_at IS NULL
       AND ${this.transcriptionBinding}`,
    ).run(now, now, id, accountId);
    if (res.changes === 0) throw new Error("not_found");
  }

  // Academic & Multilingual Parallel Corpus Search (classical transcriptions + bilingual translations + evidence)
  searchAcademicCorpus(accountId: string, query: string, options: { projectId?: string; exact?: boolean; limit?: number } = {}): CorpusMatch[] {
    if (options.projectId) this.assertProject(accountId, options.projectId);
    const q = query?.trim();
    if (!q) throw new Error("invalid_query");
    const exact = options.exact === true;
    const needle = exact ? q : foldHistoricalVariants(q);
    const filter = options.projectId ? " AND project_id = ?" : "";
    const params = options.projectId ? [accountId, options.projectId] : [accountId];
    const limit = Math.max(1, Math.min(100, options.limit ?? 30));
    const queries: Array<[CorpusMatch["kind"], string]> = [
      ["transcription", `SELECT id, title, punctuated_text AS primary_text, base_text AS parallel_text, physical_page, updated_at
        FROM classical_transcriptions t WHERE ${this.transcriptionBinding}`],
      ["translation", `SELECT id, NULL AS title, source_text AS primary_text, translated_text AS parallel_text, physical_page, updated_at
        FROM document_translations t WHERE ${this.translationBinding}`],
      ["evidence_card", `SELECT id, locator AS title, original_text AS primary_text, translation_text AS parallel_text, physical_page, updated_at
        FROM research_project_evidence e WHERE ${this.evidenceBinding}`],
    ];
    const matches: CorpusMatch[] = [];
    for (const [kind, sql] of queries) {
      type Row = { id: string; title: string | null; primary_text: string; parallel_text: string; physical_page: number | null; updated_at: string };
      const rows = this.database.prepare<string[], Row>(sql + " AND account_id = ? AND archived_at IS NULL" + filter + " ORDER BY updated_at DESC, id").iterate(...params);
      let found = 0;
      for (const row of rows) {
        const text = row.primary_text || (kind === "transcription" ? row.parallel_text : "");
        const parallel = row.parallel_text && row.parallel_text !== text ? row.parallel_text : "";
        const mainHit = corpusMatchOffset(text, q, needle, exact);
        const parallelHit = corpusMatchOffset(parallel, q, needle, exact);
        if (mainHit < 0 && parallelHit < 0 && corpusMatchOffset(row.title || "", q, needle, exact) < 0) continue;
        const label = kind === "translation" ? "平行译文" : "史料证据";
        matches.push({
          kind, id: row.id, title: row.title || (row.physical_page ? label + " (p." + row.physical_page + ")" : label),
          snippet: corpusExcerpt(text, mainHit), parallelText: parallel ? corpusExcerpt(parallel, parallelHit) : null,
          physicalPage: row.physical_page, updatedAt: row.updated_at,
        });
        if (++found >= limit) break;
      }
    }
    return matches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id, "en")).slice(0, limit);
  }
}
