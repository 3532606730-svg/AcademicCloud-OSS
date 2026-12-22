import { randomUUID } from "node:crypto";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";

export type ProjectMemoryKind =
  | "goal"
  | "method"
  | "concept"
  | "judgment"
  | "open_question"
  | "scope"
  | "glossary"
  | "style_rule";

export type EpistemicStatus = "user_confirmed" | "hypothesis" | "ai_inferred";

export const PROJECT_MEMORY_KINDS: readonly ProjectMemoryKind[] = [
  "goal",
  "method",
  "concept",
  "judgment",
  "open_question",
  "scope",
  "glossary",
  "style_rule",
];

export const EPISTEMIC_STATUSES: readonly EpistemicStatus[] = [
  "user_confirmed",
  "hypothesis",
  "ai_inferred",
];

export interface ProjectMemoryEntry {
  readonly id: string;
  readonly projectId: string;
  readonly accountId: string;
  readonly entryKind: ProjectMemoryKind;
  readonly title: string;
  readonly content: string;
  readonly epistemicStatus: EpistemicStatus;
  readonly tags: readonly string[];
  readonly evidenceIds: readonly string[];
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
}

export interface CreateProjectMemoryInput {
  readonly entryKind: ProjectMemoryKind;
  readonly title: string;
  readonly content: string;
  readonly epistemicStatus?: EpistemicStatus;
  readonly tags?: readonly string[];
  readonly evidenceIds?: readonly string[];
}

export interface UpdateProjectMemoryInput {
  readonly entryKind?: ProjectMemoryKind;
  readonly title?: string;
  readonly content?: string;
  readonly epistemicStatus?: EpistemicStatus;
  readonly tags?: readonly string[];
  readonly evidenceIds?: readonly string[];
  readonly revision: number;
}

export class ProjectMemoryError extends Error {
  constructor(readonly code: "not_found" | "invalid_input" | "concurrent_change") {
    super(code);
    this.name = "ProjectMemoryError";
  }
}

interface MemoryRow {
  id: string;
  project_id: string;
  account_id: string;
  entry_kind: ProjectMemoryKind;
  title: string;
  content: string;
  epistemic_status: EpistemicStatus;
  tags_json: string;
  evidence_ids_json: string;
  revision: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function toEntry(row: MemoryRow): ProjectMemoryEntry {
  return {
    id: row.id,
    projectId: row.project_id,
    accountId: row.account_id,
    entryKind: row.entry_kind,
    title: row.title,
    content: row.content,
    epistemicStatus: row.epistemic_status,
    tags: parseJsonStringArray(row.tags_json),
    evidenceIds: parseJsonStringArray(row.evidence_ids_json),
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
  };
}

function normalizeStringArray(values: readonly string[] | undefined, maxItems = 30, maxLen = 120): string[] {
  if (!values) return [];
  const out: string[] = [];
  for (const v of values) {
    if (typeof v !== "string") continue;
    const clean = v.trim().normalize("NFC").slice(0, maxLen);
    if (clean && !out.includes(clean)) out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

export class ProjectMemoryService {
  constructor(
    private readonly database: SqliteDatabase,
    private readonly now: () => Date = () => new Date(),
  ) {}

  findActiveProject(accountId: string, projectId: string): { id: string; title: string } | undefined {
    return this.database
      .prepare<[string, string], { id: string; title: string }>("SELECT id, title FROM research_projects WHERE id = ? AND account_id = ? AND archived_at IS NULL AND status <> 'archived'")
      .get(projectId, accountId);
  }

  findActiveManuscript(accountId: string, projectId: string, manuscriptId: string): { id: string } | undefined {
    return this.database.prepare<[string, string, string], { id: string }>(
      "SELECT id FROM research_manuscripts WHERE account_id = ? AND project_id = ? AND id = ? AND archived_at IS NULL",
    ).get(accountId, projectId, manuscriptId);
  }

  private requireOwnedProject(accountId: string, projectId: string): void {
    if (!this.findActiveProject(accountId, projectId)) throw new ProjectMemoryError("not_found");
  }

  private requireEvidence(accountId: string, projectId: string, evidenceIds: readonly string[]): void {
    for (const id of evidenceIds) if (!this.database.prepare("SELECT 1 FROM research_project_evidence WHERE id = ? AND project_id = ? AND account_id = ? AND archived_at IS NULL").get(id, projectId, accountId)) throw new ProjectMemoryError("not_found");
  }

  list(accountId: string, projectId: string, options: { kind?: ProjectMemoryKind; includeArchived?: boolean } = {}): ProjectMemoryEntry[] {
    this.requireOwnedProject(accountId, projectId);
    const clauses = ["project_id = ?", "account_id = ?"];
    const params: unknown[] = [projectId, accountId];
    if (!options.includeArchived) clauses.push("archived_at IS NULL");
    if (options.kind) {
      if (!PROJECT_MEMORY_KINDS.includes(options.kind)) throw new ProjectMemoryError("invalid_input");
      clauses.push("entry_kind = ?");
      params.push(options.kind);
    }
    const rows = this.database
      .prepare(`SELECT * FROM research_project_memory WHERE ${clauses.join(" AND ")} ORDER BY entry_kind ASC, updated_at DESC`)
      .all(...params) as MemoryRow[];
    return rows.map(toEntry);
  }

  get(accountId: string, projectId: string, memoryId: string): ProjectMemoryEntry {
    this.requireOwnedProject(accountId, projectId);
    const row = this.database
      .prepare("SELECT * FROM research_project_memory WHERE id = ? AND project_id = ? AND account_id = ?")
      .get(memoryId, projectId, accountId) as MemoryRow | undefined;
    if (!row) throw new ProjectMemoryError("not_found");
    return toEntry(row);
  }

  create(accountId: string, projectId: string, input: CreateProjectMemoryInput, id: string = `mem_${randomUUID().replace(/-/gu, "")}`): ProjectMemoryEntry {
    this.requireOwnedProject(accountId, projectId);
    if (!PROJECT_MEMORY_KINDS.includes(input.entryKind)) throw new ProjectMemoryError("invalid_input");
    const status = input.epistemicStatus ?? "user_confirmed";
    if (!EPISTEMIC_STATUSES.includes(status)) throw new ProjectMemoryError("invalid_input");
    const title = typeof input.title === "string" ? input.title.trim().normalize("NFC") : "";
    const content = typeof input.content === "string" ? input.content.trim().normalize("NFC") : "";
    if (!title || title.length > 240 || !content || content.length > 16000) throw new ProjectMemoryError("invalid_input");
    const tags = normalizeStringArray(input.tags);
    const evidenceIds = normalizeStringArray(input.evidenceIds, 50, 128);
    this.requireEvidence(accountId, projectId, evidenceIds);
    const ts = this.now().toISOString();
    this.database
      .prepare(`INSERT INTO research_project_memory
        (id, project_id, account_id, entry_kind, title, content, epistemic_status, tags_json, evidence_ids_json, revision, created_at, updated_at, archived_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL)`)
      .run(id, projectId, accountId, input.entryKind, title, content, status, JSON.stringify(tags), JSON.stringify(evidenceIds), ts, ts);
    return this.get(accountId, projectId, id);
  }

  update(accountId: string, projectId: string, memoryId: string, input: UpdateProjectMemoryInput): ProjectMemoryEntry {
    const existing = this.get(accountId, projectId, memoryId);
    if (existing.archivedAt !== null) throw new ProjectMemoryError("not_found");
    if (!Number.isSafeInteger(input.revision) || input.revision !== existing.revision) throw new ProjectMemoryError("concurrent_change");
    const entryKind = input.entryKind ?? existing.entryKind;
    const epistemicStatus = input.epistemicStatus ?? existing.epistemicStatus;
    if (!PROJECT_MEMORY_KINDS.includes(entryKind) || !EPISTEMIC_STATUSES.includes(epistemicStatus)) throw new ProjectMemoryError("invalid_input");
    const title = input.title !== undefined ? input.title.trim().normalize("NFC") : existing.title;
    const content = input.content !== undefined ? input.content.trim().normalize("NFC") : existing.content;
    if (!title || title.length > 240 || !content || content.length > 16000) throw new ProjectMemoryError("invalid_input");
    const tags = input.tags !== undefined ? normalizeStringArray(input.tags) : [...existing.tags];
    const evidenceIds = input.evidenceIds !== undefined ? normalizeStringArray(input.evidenceIds, 50, 128) : [...existing.evidenceIds];
    this.requireEvidence(accountId, projectId, evidenceIds);
    const ts = this.now().toISOString();
    const res = this.database
      .prepare(`UPDATE research_project_memory
        SET entry_kind = ?, title = ?, content = ?, epistemic_status = ?, tags_json = ?, evidence_ids_json = ?, revision = revision + 1, updated_at = ?
        WHERE id = ? AND project_id = ? AND account_id = ? AND revision = ? AND archived_at IS NULL`)
      .run(entryKind, title, content, epistemicStatus, JSON.stringify(tags), JSON.stringify(evidenceIds), ts, memoryId, projectId, accountId, existing.revision);
    if (res.changes !== 1) throw new ProjectMemoryError("concurrent_change");
    return this.get(accountId, projectId, memoryId);
  }

  archive(accountId: string, projectId: string, memoryId: string): void {
    this.requireOwnedProject(accountId, projectId);
    const ts = this.now().toISOString();
    const res = this.database
      .prepare("UPDATE research_project_memory SET archived_at = ?, updated_at = ? WHERE id = ? AND project_id = ? AND account_id = ? AND archived_at IS NULL")
      .run(ts, ts, memoryId, projectId, accountId);
    if (res.changes !== 1) throw new ProjectMemoryError("not_found");
  }

  /** Compact bounded summary for automatic injection into Research Agent context on project turns. */
  buildAgentContextSummary(accountId: string, projectId: string, maxChars = 4000): {
    projectId: string;
    projectTitle: string;
    totalEntries: number;
    entries: Array<{ id: string; entryKind: ProjectMemoryKind; title: string; content: string; epistemicStatus: EpistemicStatus }>;
  } | null {
    const project = this.findActiveProject(accountId, projectId);
    if (!project) return null;
    const filter = "FROM research_project_memory WHERE project_id = ? AND account_id = ? AND archived_at IS NULL";
    const total = this.database.prepare<[string, string], { count: number }>(`SELECT count(*) AS count ${filter}`).get(projectId, accountId)!;
    type SummaryRow = Pick<ProjectMemoryEntry, "id" | "entryKind" | "title" | "content" | "epistemicStatus">;
    const entries = this.database.prepare<[string, string], SummaryRow>(
      `SELECT id, entry_kind AS entryKind, title, substr(content, 1, 400) AS content, epistemic_status AS epistemicStatus
         ${filter} ORDER BY entry_kind ASC, updated_at DESC, id ASC`).iterate(projectId, accountId);
    const selected: Array<{ id: string; entryKind: ProjectMemoryKind; title: string; content: string; epistemicStatus: EpistemicStatus }> = [];
    let used = 0;
    for (const item of entries) {
      const compactContent = item.content.slice(0, 400);
      const cost = item.title.length + compactContent.length + 40;
      if (used + cost > maxChars && selected.length > 0) break;
      used += cost;
      selected.push({ id: item.id, entryKind: item.entryKind, title: item.title, content: compactContent, epistemicStatus: item.epistemicStatus });
    }
    return { projectId, projectTitle: project.title, totalEntries: total.count, entries: selected };
  }
}
