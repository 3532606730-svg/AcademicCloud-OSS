import { projectHoldingId } from "../manuscripts/project-holdings.js";
import { randomUUID } from "node:crypto";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { DEVICE_TRANSCRIPTION_SOURCES, READABLE_LIBRARY_SOURCES, readableBinding } from "./document-source-access.js";
import type { ChangeHistoryService } from "./change-history-service.js";

import { formatMappedPage, type PageNumberingStyle } from "../contracts/page-numbering.js";
export type { PageNumberingStyle } from "../contracts/page-numbering.js";
export type TranslationScopeKind = "selection" | "paragraph" | "page" | "document";
export type TranslationProvenanceKind = "human" | "ai_draft" | "ai_human_revised";

export const TRANSLATION_METADATA_LENGTH = 16_384;

/** The entire approved snapshot must survive both storage and sync. */
export function translationMetadata(notes: unknown = [], glossary: unknown = []) {
  if (!Array.isArray(notes) || notes.length > 50 || !notes.every(note => typeof note === "string") ||
      !Array.isArray(glossary) || glossary.length > 100 || !glossary.every(item =>
        item && typeof item === "object" && Object.keys(item).length === 2 &&
        typeof item.term === "string" && typeof item.rendering === "string")) throw new Error("invalid_input");
  const notesJson = JSON.stringify(notes), glossaryJson = JSON.stringify(glossary);
  if (notesJson.length > TRANSLATION_METADATA_LENGTH || glossaryJson.length > TRANSLATION_METADATA_LENGTH)
    throw new Error("invalid_input");
  return {notesJson, glossaryJson};
}

export interface DocumentPageMapping {
  readonly id: string;
  readonly changeId?: string;
  readonly accountId: string;
  readonly libraryId: string;
  readonly fileId: string;
  readonly sourceId: string;
  readonly physicalStart: number;
  readonly physicalEnd: number;
  readonly printedStartNumber: number;
  readonly numberingStyle: PageNumberingStyle;
  readonly citationPrefix: string;
  readonly note: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DocumentTranslation {
  readonly id: string;
  readonly accountId: string;
  readonly libraryId: string | null;
  readonly fileId: string | null;
  readonly sourceId: string | null;
  readonly projectId: string | null;
  readonly physicalPage: number | null;
  readonly scopeKind: TranslationScopeKind;
  readonly sourceLanguage: string;
  readonly targetLanguage: string;
  readonly sourceText: string;
  readonly translatedText: string;
  readonly uncertainNotes: readonly string[];
  readonly glossarySnapshot: ReadonlyArray<{ term: string; rendering: string }>;
  readonly provenanceKind: TranslationProvenanceKind;
  readonly modelLabel: string | null;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ResolvedPageLocator {
  readonly physicalPage: number;
  readonly printedLabel: string;
  readonly citationLabel: string;
  readonly mapped: boolean;
  readonly mappingId: string | null;
}

function parseJson<T>(raw: string, fallback: T): T {
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

export class ReaderScholarlyService {
  private readonly documentSources: string;
  private readonly translationBinding: string;
  constructor(
    private readonly database: SqliteDatabase,
    private readonly changeHistory?: ChangeHistoryService,
    private readonly now: () => Date = () => new Date(),
    deviceOnly = false,
  ) {
    this.documentSources = deviceOnly ? DEVICE_TRANSCRIPTION_SOURCES : READABLE_LIBRARY_SOURCES;
    this.translationBinding = readableBinding("t","t.account_id",deviceOnly ? "device_transcription" : "document");
  }

  assertDocumentSource(accountId: string, libraryId: string, fileId: string, sourceId: string): void {
    const row = this.database.prepare(`
      SELECT 1 FROM (${this.documentSources}) WHERE account_id = ? AND library_id = ? AND file_id = ? AND source_id = ?
    `).get(accountId, libraryId, fileId, sourceId);
    if (!row) throw new Error("not_found");
  }

  assertTranslationTarget(accountId: string, input: {
    libraryId?: string | null; fileId?: string | null; sourceId?: string | null; projectId?: string | null; physicalPage?: number | null;
  }, scopedProject?: string): void {
    if (scopedProject && input.projectId !== scopedProject) throw new Error("not_found");
    if (input.projectId && !this.database.prepare("SELECT 1 FROM research_projects WHERE id = ? AND account_id = ? AND archived_at IS NULL AND status <> 'archived'").get(input.projectId, accountId)) throw new Error("not_found");
    if (input.libraryId || input.fileId || input.sourceId) {
      if (!input.libraryId || !input.fileId || !input.sourceId) throw new Error("invalid_input");
      this.assertDocumentSource(accountId, input.libraryId, input.fileId, input.sourceId);
      if (scopedProject && !projectHoldingId(this.database,accountId,scopedProject,{
        libraryId:input.libraryId,resourceId:input.fileId,sourceId:input.sourceId,
      })) throw new Error("not_found");
    }
    if (input.physicalPage !== undefined && input.physicalPage !== null && (!Number.isSafeInteger(input.physicalPage) || input.physicalPage < 1 || input.physicalPage > 1_000_000)) throw new Error("invalid_input");
  }

  listPageMappings(accountId: string, libraryId: string, fileId: string, sourceId?: string): DocumentPageMapping[] {
    const current = sourceId ?? (this.database.prepare(`SELECT source_id FROM (${this.documentSources}) WHERE account_id=? AND library_id=? AND file_id=?`)
      .get(accountId,libraryId,fileId) as {source_id:string}|undefined)?.source_id;
    if (!current) throw new Error("not_found");
    this.assertDocumentSource(accountId, libraryId, fileId, current);
    const rows = this.database.prepare(`SELECT m.*, h.id AS change_id FROM document_page_mappings m
      LEFT JOIN account_change_history h ON h.account_id = m.account_id AND h.entity_type = 'page_mapping'
        AND h.entity_id = m.id AND h.action_kind = 'create' AND h.undone_at IS NULL AND h.reversible = 1
      WHERE m.account_id = ? AND m.library_id = ? AND m.file_id = ? AND m.source_id = ? AND m.archived_at IS NULL
      ORDER BY m.physical_start ASC`).all(accountId, libraryId, fileId, current) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id), accountId: String(r.account_id), libraryId: String(r.library_id), fileId: String(r.file_id), sourceId: String(r.source_id),
      ...(r.change_id ? { changeId: String(r.change_id) } : {}),
      physicalStart: Number(r.physical_start), physicalEnd: Number(r.physical_end), printedStartNumber: Number(r.printed_start_number),
      numberingStyle: r.numbering_style as PageNumberingStyle, citationPrefix: String(r.citation_prefix), note: String(r.note),
      revision: Number(r.revision), createdAt: String(r.created_at), updatedAt: String(r.updated_at),
    }));
  }

  createPageMapping(accountId: string, input: {
    libraryId: string; fileId: string; sourceId: string; physicalStart: number; physicalEnd: number;
    printedStartNumber?: number; numberingStyle?: PageNumberingStyle; citationPrefix?: string; note?: string; actorKind?: "human" | "agent";
  }): { mapping: DocumentPageMapping; changeId: string | null } {
    return this.database.transaction(() => {
      this.assertDocumentSource(accountId, input.libraryId, input.fileId, input.sourceId);
      const style = input.numberingStyle ?? "arabic";
      if (!["arabic", "roman_lower", "roman_upper", "chinese_folio", "custom"].includes(style)) throw new Error("invalid_input");
      if (!Number.isSafeInteger(input.physicalStart) || !Number.isSafeInteger(input.physicalEnd) || input.physicalStart < 1 || input.physicalEnd < input.physicalStart || input.physicalEnd > 1_000_000 || !Number.isSafeInteger(input.printedStartNumber ?? 1) || (input.printedStartNumber ?? 1) < -1000 || (input.printedStartNumber ?? 1) > 1_000_000) {
        throw new Error("invalid_input");
      }
      const overlap = this.database.prepare("SELECT 1 FROM document_page_mappings WHERE account_id = ? AND library_id = ? AND file_id = ? AND source_id = ? AND archived_at IS NULL AND physical_start <= ? AND physical_end >= ?").get(accountId, input.libraryId, input.fileId, input.sourceId, input.physicalEnd, input.physicalStart);
      if (overlap) throw new Error("concurrent_change");
      const id = `pmap_${randomUUID().replace(/-/gu, "")}`;
      const ts = this.now().toISOString();
      this.database.prepare(`
        INSERT INTO document_page_mappings
          (id, account_id, library_id, file_id, source_id, physical_start, physical_end, printed_start_number, numbering_style, citation_prefix, note, revision, created_at, updated_at, archived_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)
      `).run(id, accountId, input.libraryId, input.fileId, input.sourceId, input.physicalStart, input.physicalEnd,
        input.printedStartNumber ?? 1, style, (input.citationPrefix ?? "").trim().slice(0, 80), (input.note ?? "").trim().slice(0, 1000), ts, ts);
      const mapping = this.listPageMappings(accountId, input.libraryId, input.fileId, input.sourceId).find((m) => m.id === id)!;
      const chg = this.changeHistory?.record({
        accountId, entityType: "page_mapping", entityId: id, actionKind: "create",
        summary: `PDF ${mapping.physicalStart}–${mapping.physicalEnd} · ${formatMappedPage(style, mapping.printedStartNumber, 0, mapping.citationPrefix).citation}`, actorKind: input.actorKind ?? "human", after: mapping,
      });
      return { mapping: chg ? { ...mapping, changeId: chg.id } : mapping, changeId: chg?.id ?? null };
    }).immediate();
  }

  resolvePhysicalPage(accountId: string, libraryId: string, fileId: string, sourceId: string, physicalPage: number): ResolvedPageLocator {
    if (!Number.isSafeInteger(physicalPage) || physicalPage < 1 || physicalPage > 1_000_000) throw new Error("invalid_input");
    const mappings = this.listPageMappings(accountId, libraryId, fileId, sourceId);
    const matched = mappings.find((m) => physicalPage >= m.physicalStart && physicalPage <= m.physicalEnd);
    if (!matched) {
      return { physicalPage, printedLabel: String(physicalPage), citationLabel: `p. ${physicalPage}`, mapped: false, mappingId: null };
    }
    const { printed, citation } = formatMappedPage(matched.numberingStyle, matched.printedStartNumber, physicalPage - matched.physicalStart, matched.citationPrefix);
    return { physicalPage, printedLabel: printed, citationLabel: citation, mapped: true, mappingId: matched.id };
  }

  listTranslations(accountId: string, filter: { fileId?: string; projectId?: string; physicalPage?: number; limit?: number } = {}): DocumentTranslation[] {
    this.assertTranslationTarget(accountId, { projectId: filter.projectId ?? null });
    const clauses = ["t.account_id = ?", "t.archived_at IS NULL", this.translationBinding];
    const params: unknown[] = [accountId];
    if (filter.fileId) { clauses.push("file_id = ?"); params.push(filter.fileId); }
    if (filter.projectId) { clauses.push("project_id = ?"); params.push(filter.projectId); }
    if (filter.physicalPage !== undefined) { clauses.push("physical_page = ?"); params.push(filter.physicalPage); }
    const limit = Math.max(1, Math.min(200, filter.limit ?? 100));
    const rows = this.database
      .prepare(`SELECT t.* FROM document_translations t WHERE ${clauses.join(" AND ")} ORDER BY t.updated_at DESC, t.rowid DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => this.translationFromRow(row));
  }

  private translationFromRow(r: Record<string, unknown>): DocumentTranslation {
    return {
      id: String(r.id), accountId: String(r.account_id),
      libraryId: r.library_id ? String(r.library_id) : null, fileId: r.file_id ? String(r.file_id) : null,
      sourceId: r.source_id ? String(r.source_id) : null, projectId: r.project_id ? String(r.project_id) : null,
      physicalPage: r.physical_page !== null ? Number(r.physical_page) : null,
      scopeKind: r.scope_kind as TranslationScopeKind, sourceLanguage: String(r.source_language), targetLanguage: String(r.target_language),
      sourceText: String(r.source_text), translatedText: String(r.translated_text),
      uncertainNotes: parseJson<string[]>(String(r.uncertain_notes_json), []),
      glossarySnapshot: parseJson<Array<{ term: string; rendering: string }>>(String(r.glossary_snapshot_json), []),
      provenanceKind: r.provenance_kind as TranslationProvenanceKind,
      modelLabel: r.model_label ? String(r.model_label) : null,
      revision: Number(r.revision), createdAt: String(r.created_at), updatedAt: String(r.updated_at),
    };
  }

  getTranslation(accountId: string, translationId: string): DocumentTranslation {
    const row = this.database.prepare("SELECT * FROM document_translations WHERE id = ? AND account_id = ? AND archived_at IS NULL").get(translationId, accountId) as Record<string, unknown> | undefined;
    if (!row) throw new Error("not_found");
    const result = this.translationFromRow(row);
    this.assertTranslationTarget(accountId, result);
    return result;
  }

  saveTranslation(accountId: string, input: {
    libraryId?: string | null; fileId?: string | null; sourceId?: string | null; projectId?: string | null; physicalPage?: number | null;
    scopeKind?: TranslationScopeKind; sourceLanguage?: string; targetLanguage?: string;
    sourceText: string; translatedText: string; uncertainNotes?: readonly string[];
    glossarySnapshot?: ReadonlyArray<{ term: string; rendering: string }>;
    provenanceKind?: TranslationProvenanceKind; modelLabel?: string | null; actorKind?: "human" | "agent";
  }, id = `trn_${randomUUID().replace(/-/gu, "")}`): { translation: DocumentTranslation; changeId: string | null } {
    return this.database.transaction(() => {
      this.assertTranslationTarget(accountId, input);
      const src = input.sourceText?.trim();
      const tgt = input.translatedText?.trim();
      if (!src || !tgt || src.length > 60_000 || tgt.length > 60_000) throw new Error("invalid_input");
      const ts = this.now().toISOString();
      const scope = input.scopeKind ?? "selection";
      const prov = input.provenanceKind ?? (input.actorKind === "agent" ? "ai_draft" : "human");
      if (!["selection", "paragraph", "page", "document"].includes(scope) || !["human", "ai_draft", "ai_human_revised"].includes(prov)) throw new Error("invalid_input");
      const {notesJson, glossaryJson} = translationMetadata(input.uncertainNotes, input.glossarySnapshot);
      const language = (value: unknown) => {
        if (value == null || value === "auto") return "und";
        if (typeof value !== "string" || !value.trim() || value.trim().length > 32) throw new Error("invalid_input");
        return value.trim();
      };
      this.database.prepare(`
        INSERT INTO document_translations
          (id, account_id, library_id, file_id, source_id, project_id, physical_page, scope_kind, source_language, target_language,
           source_text, translated_text, uncertain_notes_json, glossary_snapshot_json, provenance_kind, model_label, revision, created_at, updated_at, archived_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)
      `).run(
        id, accountId, input.libraryId ?? null, input.fileId ?? null, input.sourceId ?? null, input.projectId ?? null, input.physicalPage ?? null,
        scope, language(input.sourceLanguage), language(input.targetLanguage),
        src, tgt, notesJson, glossaryJson,
        prov, input.modelLabel ? input.modelLabel.slice(0, 120) : null, ts, ts,
      );
      const translation = this.getTranslation(accountId, id);
      const chg = this.changeHistory?.record({
        accountId, entityType: "translation", entityId: id, actionKind: "create",
        summary: `保存译文 (${translation.sourceLanguage}→${translation.targetLanguage})`, actorKind: input.actorKind ?? "human", after: translation,
      });
      return { translation, changeId: chg?.id ?? null };
    }).immediate();
  }

  updateTranslation(accountId: string, translationId: string, input: {
    translatedText: string; uncertainNotes?: readonly string[]; provenanceKind?: TranslationProvenanceKind; revision: number; actorKind?: "human" | "agent";
  }): DocumentTranslation {
    return this.database.transaction(() => {
      const before = this.getTranslation(accountId, translationId);
      if (before.revision !== input.revision) throw new Error("concurrent_change");
      const nextText = input.translatedText.trim();
      if (!nextText || nextText.length > 60_000) throw new Error("invalid_input");
      const nextProv = input.actorKind === "agent" ? "ai_draft"
        : input.provenanceKind ?? (before.provenanceKind === "human" ? "human" : "ai_human_revised");
      if (!["human", "ai_draft", "ai_human_revised"].includes(nextProv)) throw new Error("invalid_input");
      const {notesJson} = translationMetadata(input.uncertainNotes === undefined ? before.uncertainNotes : input.uncertainNotes);
      const ts = this.now().toISOString();
      const result = this.database.prepare(`
        UPDATE document_translations
        SET translated_text = ?, uncertain_notes_json = ?, provenance_kind = ?, revision = revision + 1, updated_at = ?
        WHERE id = ? AND account_id = ? AND revision = ?
      `).run(nextText, notesJson, nextProv, ts, translationId, accountId, input.revision);
      if (result.changes !== 1) throw new Error("concurrent_change");
      this.changeHistory?.record({
        accountId, entityType: "translation", entityId: translationId, actionKind: "update",
        summary: "校订学术译文", actorKind: input.actorKind ?? "human",
        before: { translatedText: before.translatedText, provenanceKind: before.provenanceKind, uncertainNotes: before.uncertainNotes },
        after: { translatedText: nextText, provenanceKind: nextProv, uncertainNotes: JSON.parse(notesJson) },
      });
      return this.getTranslation(accountId, translationId);
    }).immediate();
  }
}
