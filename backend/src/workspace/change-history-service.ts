import { createHash, randomUUID } from "node:crypto";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { boundSourceTitle, readableBinding } from "./document-source-access.js";
import { ReaderScholarlyService } from "./reader-scholarly-service.js";
import { matchesCollectionImage } from "../directory/collection-image.js";

export type ChangeEntityType =
  | "project_memory"
  | "evidence_card"
  | "manuscript"
  | "manuscript_comment"
  | "page_mapping"
  | "translation"
  | "history_entity"
  | "history_relation"
  | "timeline_event"
  | "subscription"
  | "catalogue_metadata";

export type ChangeActorKind = "human" | "agent";

export interface ChangeHistoryEntry {
  readonly id: string;
  readonly accountId: string;
  readonly entityType: ChangeEntityType;
  readonly entityId: string;
  readonly translationSource?: { title: string; page: number | null };
  readonly mappingSource?: { title: string };
  readonly actionKind: string;
  readonly summary: string;
  readonly actorKind: ChangeActorKind;
  readonly before: unknown;
  readonly after: unknown;
  readonly reversible: boolean;
  readonly undoneAt: string | null;
  readonly undoOfId: string | null;
  readonly createdAt: string;
}

export interface RecordChangeInput {
  readonly accountId: string;
  readonly entityType: ChangeEntityType;
  readonly entityId: string;
  readonly actionKind: "create" | "update" | "archive" | "restore" | "undo" | "batch";
  readonly summary: string;
  readonly actorKind?: ChangeActorKind;
  readonly before?: unknown;
  readonly after?: unknown;
  readonly reversible?: boolean;
  readonly undoOfId?: string | null;
}

export class ChangeHistoryError extends Error {
  constructor(readonly code: "not_found" | "not_reversible" | "already_undone" | "invalid_input" | "concurrent_change") {
    super(code);
    this.name = "ChangeHistoryError";
  }
}

interface ChangeRow {
  id: string;
  account_id: string;
  entity_type: ChangeEntityType;
  entity_id: string;
  action_kind: string;
  summary: string;
  actor_kind: ChangeActorKind;
  before_json: string | null;
  after_json: string | null;
  reversible: number;
  undone_at: string | null;
  undo_of_id: string | null;
  created_at: string;
}

interface SnapshotEnvelope { changeSnapshotVersion: 1; value: unknown; stateHash: string | null }

const TABLES: Partial<Record<ChangeEntityType, string>> = {
  project_memory: "research_project_memory", evidence_card: "research_project_evidence",
  manuscript_comment: "manuscript_comments", page_mapping: "document_page_mappings",
  translation: "document_translations", history_entity: "research_project_entities",
  history_relation: "research_project_entity_relations", timeline_event: "research_project_timeline_events",
  subscription: "academic_subscriptions",
};

const UPDATE_FIELDS: Partial<Record<ChangeEntityType, Readonly<Record<string, string>>>> = {
  project_memory: { entryKind: "entry_kind", title: "title", content: "content", epistemicStatus: "epistemic_status", tags: "tags_json", evidenceIds: "evidence_ids_json" },
  translation: { translatedText: "translated_text", provenanceKind: "provenance_kind", uncertainNotes: "uncertain_notes_json" },
  subscription: { title: "title", active: "active" },
  evidence_card: { originalText: "original_text", translationText: "translation_text", analysisNote: "analysis_note", stance: "stance", claimRef: "claim_ref", conflictGroupId: "conflict_group_id" },
};

function parseStored(raw: string | null): unknown {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function envelope(value: unknown): value is SnapshotEnvelope {
  return !!value && typeof value === "object" && (value as SnapshotEnvelope).changeSnapshotVersion === 1;
}

function safeParse(raw: string | null): unknown {
  const parsed = parseStored(raw);
  return envelope(parsed) ? parsed.value : parsed;
}

function hashState(row: unknown): string {
  return createHash("sha256").update(JSON.stringify(row)).digest("hex");
}

function toEntry(row: ChangeRow): ChangeHistoryEntry {
  return {
    id: row.id,
    accountId: row.account_id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    actionKind: row.action_kind,
    summary: row.summary,
    actorKind: row.actor_kind,
    before: safeParse(row.before_json),
    after: safeParse(row.after_json),
    reversible: row.reversible === 1 && envelope(parseStored(row.after_json)) && !!(parseStored(row.after_json) as SnapshotEnvelope).stateHash,
    undoneAt: row.undone_at,
    undoOfId: row.undo_of_id,
    createdAt: row.created_at,
  };
}

// Both the surviving entity (including archived entities) and each recorded binding must still be readable.
function readableHistory(deviceOnly: boolean): string {
  const cloudBinding = readableBinding("b", "h.account_id", "history");
  const binding = deviceOnly ? `CASE WHEN h.entity_type IN ('translation','page_mapping')
    THEN (${readableBinding("b","h.account_id","device_transcription")}) ELSE (${cloudBinding}) END` : cloudBinding;
  return `h.entity_type NOT IN ('translation', 'page_mapping', 'evidence_card') OR EXISTS (
  WITH target(library_id, file_id, source_id, project_id) AS (
    SELECT library_id, file_id, source_id, project_id FROM document_translations
      WHERE h.entity_type = 'translation' AND id = h.entity_id AND account_id = h.account_id
    UNION ALL SELECT library_id, file_id, source_id, NULL FROM document_page_mappings
      WHERE h.entity_type = 'page_mapping' AND id = h.entity_id AND account_id = h.account_id
    UNION ALL SELECT library_id, file_id, source_id, project_id FROM research_project_evidence
      WHERE h.entity_type = 'evidence_card' AND id = h.entity_id AND account_id = h.account_id
  ), snapshots(value) AS (VALUES(h.before_json), (h.after_json)),
  payloads(body) AS (
    SELECT CASE WHEN json_extract(value, '$.changeSnapshotVersion') = 1 THEN value -> '$.value' ELSE value END FROM snapshots
  ), bindings(library_id, file_id, source_id, project_id) AS (
    SELECT * FROM target
    UNION ALL SELECT
      coalesce(json_extract(body, '$.libraryId'), json_extract(body, '$.library_id')),
      coalesce(json_extract(body, '$.fileId'), json_extract(body, '$.file_id')),
      coalesce(json_extract(body, '$.sourceId'), json_extract(body, '$.source_id')),
      coalesce(json_extract(body, '$.projectId'), json_extract(body, '$.project_id'))
    FROM payloads WHERE json_type(body) = 'object'
  )
  SELECT 1 FROM target WHERE NOT EXISTS (
    SELECT 1 FROM bindings b WHERE NOT (${binding})
  )
)`;
}

export class ChangeHistoryService {
  private readonly historyBinding: string;
  constructor(
    private readonly database: SqliteDatabase,
    private readonly now: () => Date = () => new Date(),
    private readonly deviceOnly = false,
  ) {
    this.historyBinding = readableHistory(deviceOnly);
  }

  withTransaction<T>(work: () => T): T {
    return this.database.transaction(work).immediate();
  }


  record(input: RecordChangeInput): ChangeHistoryEntry {
    const id = `chg_${randomUUID().replace(/-/gu, "")}`;
    const ts = this.now().toISOString();
    const table = TABLES[input.entityType];
    const current = table ? this.database.prepare(`SELECT * FROM ${table} WHERE id = ? AND account_id = ?`).get(input.entityId, input.accountId) : undefined;
    const beforeObject = input.before && typeof input.before === "object" ? input.before as Record<string, unknown> : null;
    const fields = UPDATE_FIELDS[input.entityType];
    const canUpdate = !!fields && !!beforeObject && Object.keys(beforeObject).some((key) => key in fields);
    let reversible = input.reversible !== false && !!current && (input.actionKind === "create" || input.actionKind === "archive" || (input.actionKind === "update" && canUpdate));
    const serialize = (value: unknown, stateHash: string | null): string | null => {
      if (value === undefined && stateHash === null) return null;
      const json = JSON.stringify({ changeSnapshotVersion: 1, value: value ?? null, stateHash } satisfies SnapshotEnvelope);
      if (json.length <= 262_144) return json;
      reversible = false;
      return JSON.stringify({ changeSnapshotVersion: 1, value: { snapshotOmitted: "snapshot_too_large" }, stateHash: null } satisfies SnapshotEnvelope);
    };
    const beforeJson = serialize(input.before, null);
    const afterJson = serialize(input.after, current ? hashState(current) : null);
    this.database.prepare(`
      INSERT INTO account_change_history
        (id, account_id, entity_type, entity_id, action_kind, summary, actor_kind, before_json, after_json, reversible, undone_at, undo_of_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
    `).run(
      id,
      input.accountId,
      input.entityType,
      input.entityId,
      input.actionKind,
      input.summary.trim().slice(0, 500) || input.actionKind,
      input.actorKind ?? "human",
      beforeJson,
      afterJson,
      reversible ? 1 : 0,
      input.undoOfId ?? null,
      ts,
    );
    return this.get(input.accountId, id);
  }

  get(accountId: string, changeId: string): ChangeHistoryEntry {
    const row = this.database
      .prepare(`SELECT h.* FROM account_change_history h WHERE h.id = ? AND h.account_id = ? AND (${this.historyBinding})`)
      .get(changeId, accountId) as ChangeRow | undefined;
    if (!row) throw new ChangeHistoryError("not_found");
    return toEntry(row);
  }

  list(accountId: string, options: { entityType?: ChangeEntityType; limit?: number; page?: {fileId:string; sourceId:string; physicalPage:number} } = {}): ChangeHistoryEntry[] {
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    const clauses = ["h.account_id = ?", `(${this.historyBinding})`];
    const params: unknown[] = [accountId];
    if (options.entityType) {
      clauses.push("entity_type = ?");
      params.push(options.entityType);
    }
    if (options.page) {
      const {fileId,sourceId,physicalPage} = options.page;
      if (options.entityType !== "translation" || ![fileId,sourceId].every(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(id))
        || !Number.isSafeInteger(physicalPage) || physicalPage < 1 || physicalPage > 1_000_000) throw new Error("invalid_input");
      clauses.push("t.file_id=? AND t.source_id=? AND t.physical_page=?");
      params.push(fileId,sourceId,physicalPage);
    }
    // Resolve labels under the same live authority as the history entries, including older snapshots.
    const rows = this.database.prepare(`SELECT h.*, t.physical_page, ${boundSourceTitle(this.deviceOnly)}, ${boundSourceTitle(this.deviceOnly,"m")}
      FROM account_change_history h LEFT JOIN document_translations t
        ON h.entity_type='translation' AND t.id=h.entity_id AND t.account_id=h.account_id
      LEFT JOIN document_page_mappings m
        ON h.entity_type='page_mapping' AND m.id=h.entity_id AND m.account_id=h.account_id
      WHERE ${clauses.join(" AND ")} ORDER BY h.created_at DESC, h.rowid DESC LIMIT ?`)
      .all(...params, limit) as (ChangeRow & {source_title:string|null; mapping_title:string|null; physical_page:number|null})[];
    return rows.map(row => {
      const entry = toEntry(row);
      if (row.mapping_title) return {...entry, mappingSource:{title:row.mapping_title}};
      if (row.source_title) return {...entry, translationSource:{title:row.source_title, page:row.physical_page}};
      return entry;
    });
  }

  /** Executes a server-authorized reversible undo on supported private research entities and records an audit entry. */
  undo(accountId: string, changeId: string, actorKind: ChangeActorKind = "human"): { undone: ChangeHistoryEntry; undoRecord: ChangeHistoryEntry } {
    return this.database.transaction(() => {
      const entry = this.get(accountId, changeId);
      if (!entry.reversible) throw new ChangeHistoryError("not_reversible");
      if (entry.undoneAt !== null) throw new ChangeHistoryError("already_undone");

      const ts = this.now().toISOString();
      const table = TABLES[entry.entityType];
      const stored = this.database.prepare("SELECT after_json FROM account_change_history WHERE id = ? AND account_id = ?").get(changeId, accountId) as { after_json: string | null };
      const snapshot = parseStored(stored.after_json);
      // Historical entries without an exact state guard remain readable, but cannot overwrite newer work.
      if (!table || !envelope(snapshot) || !snapshot.stateHash) throw new ChangeHistoryError("not_reversible");
      const current = this.database.prepare(`SELECT * FROM ${table} WHERE id = ? AND account_id = ?`).get(entry.entityId, accountId) as Record<string, unknown> | undefined;
      if (!current) throw new ChangeHistoryError("not_found");
      if (hashState(current) !== snapshot.stateHash) {
        // Migration 111 appended a nullable column to the SELECT * used by earlier snapshots.
        const { collection_image_json, ...priorColumns } = current;
        if (entry.entityType !== "evidence_card" || collection_image_json !== null || hashState(priorColumns) !== snapshot.stateHash) {
          throw new ChangeHistoryError("concurrent_change");
        }
      }
      if (entry.entityType === "evidence_card" && current.collection_image_json && entry.actionKind !== "create") {
        const source = this.database.prepare(`SELECT json_extract(bibliography_json, '$.url') AS url FROM research_project_sources
          WHERE id = ? AND project_id = ? AND account_id = ? AND kind = 'fileless_bibliography' AND archived_at IS NULL`)
          .get(current.project_source_id, current.project_id, accountId) as { url: string | null } | undefined;
        if (!source || !matchesCollectionImage(JSON.parse(String(current.collection_image_json)), source.url, current.locator as string | null)) {
          throw new ChangeHistoryError("concurrent_change");
        }
      }
      if (entry.entityType === "translation" || entry.entityType === "page_mapping") {
        new ReaderScholarlyService(this.database, undefined, this.now, this.deviceOnly).assertTranslationTarget(accountId, {
          libraryId: current.library_id as string | null, fileId: current.file_id as string | null,
          sourceId: current.source_id as string | null, projectId: (current.project_id ?? null) as string | null,
        });
      }
      if (current.project_id) {
        const project = this.database.prepare("SELECT id FROM research_projects WHERE id = ? AND account_id = ? AND archived_at IS NULL AND status <> 'archived'").get(current.project_id, accountId);
        if (!project) throw new ChangeHistoryError("not_found");
      }
      if (current.manuscript_id) {
        const manuscript = this.database.prepare("SELECT id FROM research_manuscripts WHERE id = ? AND account_id = ? AND archived_at IS NULL AND EXISTS (SELECT 1 FROM research_projects p WHERE p.id = research_manuscripts.project_id AND p.account_id = research_manuscripts.account_id AND p.archived_at IS NULL AND p.status <> 'archived')").get(current.manuscript_id, accountId);
        if (!manuscript) throw new ChangeHistoryError("not_found");
      }
      const revision = "revision" in current ? ", revision = revision + 1" : "";
      if (table) {
        if (entry.actionKind === "create") {
          if (current.archived_at !== null) throw new ChangeHistoryError("concurrent_change");
          if (entry.entityType === "history_entity") {
            const referenced = this.database.prepare("SELECT 1 FROM research_project_entity_relations WHERE account_id = ? AND archived_at IS NULL AND (source_entity_id = ? OR target_entity_id = ?)").get(accountId, entry.entityId, entry.entityId);
            const inTimeline = this.database.prepare("SELECT 1 FROM research_project_timeline_events t, json_each(t.entity_ids_json) e WHERE t.account_id = ? AND t.archived_at IS NULL AND e.value = ?").get(accountId, entry.entityId);
            if (referenced || inTimeline) throw new ChangeHistoryError("concurrent_change");
          }
          this.database.prepare(`UPDATE ${table} SET archived_at = ?, updated_at = ?${revision} WHERE id = ? AND account_id = ?`)
            .run(ts, ts, entry.entityId, accountId);
        } else if (entry.actionKind === "archive") {
          if (current.archived_at === null) throw new ChangeHistoryError("concurrent_change");
          this.database.prepare(`UPDATE ${table} SET archived_at = NULL, updated_at = ?${revision} WHERE id = ? AND account_id = ?`)
            .run(ts, entry.entityId, accountId);
        } else if (entry.actionKind === "update" && entry.before && typeof entry.before === "object") {
          const prev = entry.before as Record<string, unknown>;
          const fields = UPDATE_FIELDS[entry.entityType];
          const keys = fields ? Object.keys(fields).filter((key) => Object.hasOwn(prev, key)) : [];
          if (!keys.length || !fields) throw new ChangeHistoryError("not_reversible");
          const values = keys.map((key) => fields[key]!.endsWith("_json") ? JSON.stringify(prev[key]) : typeof prev[key] === "boolean" ? Number(prev[key]) : prev[key]);
          this.database.prepare(`UPDATE ${table} SET ${keys.map((key) => `${fields[key]} = ?`).join(", ")}, updated_at = ?${revision} WHERE id = ? AND account_id = ?`)
            .run(...values, ts, entry.entityId, accountId);
        } else {
          throw new ChangeHistoryError("not_reversible");
        }
      } else {
        throw new ChangeHistoryError("not_reversible");
      }

      this.database.prepare("UPDATE account_change_history SET undone_at = ? WHERE id = ? AND account_id = ?").run(ts, changeId, accountId);
      const undoRecord = this.record({
        accountId,
        entityType: entry.entityType,
        entityId: entry.entityId,
        actionKind: "undo",
        summary: `撤销：${entry.summary}`,
        actorKind,
        before: entry.after,
        after: entry.before,
        reversible: false,
        undoOfId: entry.id,
      });
      return { undone: this.get(accountId, changeId), undoRecord };
    }).immediate();
  }
}
