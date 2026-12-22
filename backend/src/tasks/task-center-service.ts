import { randomUUID } from "node:crypto";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { READABLE_TRANSCRIPTION_SOURCES } from "../workspace/document-source-access.js";

type TaskAction = "pause" | "resume" | "cancel";

export type UnifiedTaskKind = "agent_run" | "ocr_book" | "subscription_check" | "batch_import" | "translation_batch";
export type UnifiedTaskStatus =
  | "queued"
  | "running"
  | "paused"
  | "awaiting_confirmation"
  | "completed"
  | "failed"
  | "cancelled";

export interface UnifiedTaskItem {
  readonly id: string;
  readonly kind: UnifiedTaskKind;
  readonly externalRefId: string | null;
  readonly conversationId?: string;
  readonly actions?: readonly TaskAction[];
  readonly title: string;
  readonly status: UnifiedTaskStatus;
  readonly progressCurrent: number;
  readonly progressTotal: number;
  readonly summary: string;
  readonly errorMessage: string | null;
  readonly estimatedCostUsd: number | null;
  readonly actualCostUsd: number | null;
  readonly budgetCapUsd: number | null;
  readonly resumable: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly finishedAt: string | null;
}

export interface TaskCenterSnapshot {
  readonly generatedAt: string;
  readonly counts: {
    readonly active: number;
    readonly awaitingConfirmation: number;
    readonly pausedOrRecoverable: number;
    readonly completed: number;
    readonly failed: number;
  };
  readonly totalActualCostUsd: number;
  readonly costCoverage: "recorded_checkpoints_only";
  readonly tasks: readonly UnifiedTaskItem[];
}

function mapAgentStatus(raw: string): UnifiedTaskStatus {
  if (raw === "waiting_approval" || raw === "waiting_input" || raw === "waiting_client") return "awaiting_confirmation";
  if (raw === "queued" || raw === "running" || raw === "paused" || raw === "completed" || raw === "failed" || raw === "cancelled") return raw;
  return "failed";
}

function checkpointActions(status: UnifiedTaskStatus): readonly TaskAction[] {
  if (status === "running" || status === "queued") return ["pause", "cancel"];
  if (status === "paused" || status === "failed" || status === "awaiting_confirmation") return ["resume", "cancel"];
  return [];
}

const checkpointColumns = `id, task_kind AS kind, external_ref_id AS externalRefId, title, status,
  progress_current AS progressCurrent, progress_total AS progressTotal, summary, error_message AS errorMessage,
  estimated_cost_usd AS estimatedCostUsd, actual_cost_usd AS actualCostUsd, budget_cap_usd AS budgetCapUsd,
  created_at AS createdAt, updated_at AS updatedAt, finished_at AS finishedAt`;

type CheckpointRow = Omit<UnifiedTaskItem, "resumable" | "actions" | "conversationId">;

function projectCheckpoint(row: CheckpointRow): UnifiedTaskItem {
  const actions = checkpointActions(row.status);
  return { ...row, actions, resumable: actions.includes("resume") };
}

function agentSummary(status: string): string {
  switch (status) {
    case "waiting_approval": return "请在对话中确认操作";
    case "waiting_input": return "请在对话中补充信息";
    case "waiting_client": return "等待工作站响应";
    case "partial": return "仅完成了部分工作";
    case "expired": return "任务已超时";
    case "failed": return "研究助手未能完成这次任务";
    default: return "";
  }
}

function mapOcrStatus(raw: string): UnifiedTaskStatus {
  if (raw === "succeeded") return "completed";
  if (raw === "queued" || raw === "running" || raw === "paused" || raw === "failed" || raw === "cancelled") return raw;
  return "failed";
}

export class TaskCenterService {
  constructor(
    private readonly database: SqliteDatabase,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private checkpoint(accountId: string, taskId: string): UnifiedTaskItem {
    const row = this.database.prepare<[string, string], CheckpointRow>(
      `SELECT ${checkpointColumns} FROM unified_task_checkpoints WHERE id = ? AND account_id = ?`,
    ).get(taskId, accountId);
    if (!row) throw new Error("not_found");
    return projectCheckpoint(row);
  }

  snapshot(accountId: string, options: { limit?: number; onlyActive?: boolean; includeSourceTitles?: boolean } = {}): TaskCenterSnapshot {
    const limit = Math.max(1, Math.min(200, options.limit ?? 60));
    const tasks: UnifiedTaskItem[] = [];
    const includeSourceTitles = options.includeSourceTitles === false ? 0 : 1;

    // 1. Unified Research Agent runs
    const runs = this.database.prepare(`
      SELECT r.id, c.id AS conversation_id, r.status, r.created_at, r.updated_at,
        (SELECT substr(json_extract(m.value, '$.content'), 1, 80) FROM json_each(c.messages_json) m
         WHERE json_extract(m.value, '$.role') = 'user'
           AND json_extract(m.value, '$.turnId') = json_extract(r.envelope_json, '$.turnId') LIMIT 1) AS question
      FROM research_agent_runs r
      LEFT JOIN research_agent_conversations c ON ? AND c.id = r.conversation_id AND c.account_id = r.account_id
        AND json_array_length(c.messages_json) > 0
      WHERE r.account_id = ?
      ORDER BY r.updated_at DESC LIMIT 40
    `).all(includeSourceTitles, accountId) as Array<{
      id: string; conversation_id: string | null; status: string; question: string | null;
      created_at: string; updated_at: string;
    }>;
    for (const r of runs) {
      const status = mapAgentStatus(r.status);
      const isTerminal = status === "completed" || status === "failed" || status === "cancelled";
      tasks.push({
        id: `agent:${r.id}`,
        kind: "agent_run",
        externalRefId: r.id,
        ...(r.conversation_id && { conversationId: r.conversation_id }),
        title: r.question?.trim().replace(/\s+/gu, " ") || "研究助手任务",
        status,
        progressCurrent: 0,
        progressTotal: 0,
        summary: agentSummary(r.status),
        errorMessage: null,
        estimatedCostUsd: null,
        actualCostUsd: null,
        budgetCapUsd: null,
        resumable: false,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        finishedAt: isTerminal ? r.updated_at : null,
      });
    }

    // 2. Book jobs recorded by the local OCR service
    const ocrJobs = this.database.prepare(`
      SELECT j.id, j.page_count, j.state, j.failed_physical_page, j.created_at, j.updated_at,
             (SELECT f.display_name FROM files f WHERE ? AND f.id = j.file_id AND EXISTS (
               SELECT 1 FROM (${READABLE_TRANSCRIPTION_SOURCES}) s
               WHERE s.account_id = j.account_id AND s.file_id = j.file_id AND s.source_id = j.source_id
             )) AS filename,
             (SELECT COUNT(*) FROM personal_local_ocr_book_page_receipts p WHERE p.job_id = j.id) AS done_pages
      FROM personal_local_ocr_book_jobs j
      WHERE j.account_id = ?
      ORDER BY j.updated_at DESC LIMIT 40
    `).all(includeSourceTitles, accountId) as Array<{
      id: string; filename: string | null; page_count: number; state: string;
      failed_physical_page: number | null; created_at: string; updated_at: string; done_pages: number;
    }>;
    for (const j of ocrJobs) {
      const status = mapOcrStatus(j.state);
      tasks.push({
        id: `ocr:${j.id}`,
        kind: "ocr_book",
        externalRefId: j.id,
        title: j.filename ?? "整书文字识别",
        status,
        progressCurrent: j.done_pages,
        progressTotal: j.page_count,
        summary: "",
        errorMessage: status === "failed" ? (j.failed_physical_page ? `第 ${j.failed_physical_page} 页识别失败` : "未能完成整书识别") : null,
        estimatedCostUsd: null,
        actualCostUsd: null,
        budgetCapUsd: null,
        resumable: false,
        createdAt: j.created_at,
        updatedAt: j.updated_at,
        finishedAt: status === "completed" || status === "cancelled" || status === "failed" ? j.updated_at : null,
      });
    }

    // 3. Durable Unified Task Checkpoints (batch imports, translation batches, subscription checks)
    const checkpoints = this.database.prepare<[string], CheckpointRow>(`
      SELECT ${checkpointColumns} FROM unified_task_checkpoints
      WHERE account_id = ?
      ORDER BY updated_at DESC LIMIT 40
    `).all(accountId);
    tasks.push(...checkpoints.map(projectCheckpoint));

    tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const filtered = options.onlyActive
      ? tasks.filter((t) => t.status === "queued" || t.status === "running" || t.status === "paused" || t.status === "awaiting_confirmation")
      : tasks;

    const counts = {
      active: tasks.filter((t) => t.status === "queued" || t.status === "running").length,
      awaitingConfirmation: tasks.filter((t) => t.status === "awaiting_confirmation").length,
      pausedOrRecoverable: tasks.filter((t) => t.status === "paused").length,
      completed: tasks.filter((t) => t.status === "completed").length,
      failed: tasks.filter((t) => t.status === "failed").length,
    };
    const totalActualCostUsd = Number(tasks.reduce((sum, t) => sum + (t.actualCostUsd ?? 0), 0).toFixed(6));

    return { generatedAt: this.now().toISOString(), counts, costCoverage: "recorded_checkpoints_only", totalActualCostUsd, tasks: filtered.slice(0, limit) };
  }

  createCheckpoint(accountId: string, input: {
    taskKind: UnifiedTaskKind; title: string; progressTotal?: number; summary?: string;
    estimatedCostUsd?: number; budgetCapUsd?: number; externalRefId?: string | null; checkpoint?: unknown;
  }): UnifiedTaskItem {
    if (!["agent_run", "ocr_book", "subscription_check", "batch_import", "translation_batch"].includes(input.taskKind) || typeof input.title !== "string" || !input.title.trim()) throw new Error("invalid_input");
    if (!Number.isSafeInteger(input.progressTotal ?? 0) || (input.progressTotal ?? 0) < 0 || !Number.isFinite(input.estimatedCostUsd ?? 0) || !Number.isFinite(input.budgetCapUsd ?? 0) || (input.estimatedCostUsd ?? 0) < 0 || (input.budgetCapUsd ?? 0) < 0) throw new Error("invalid_input");
    const checkpointJson = JSON.stringify(input.checkpoint ?? {});
    if (checkpointJson.length > 131_072) throw new Error("invalid_input");
    const id = `tsk_${randomUUID().replace(/-/gu, "")}`;
    const ts = this.now().toISOString();
    this.database.prepare(`
      INSERT INTO unified_task_checkpoints
        (id, account_id, task_kind, external_ref_id, title, status, progress_current, progress_total, summary, error_message, estimated_cost_usd, actual_cost_usd, budget_cap_usd, checkpoint_json, created_at, updated_at, finished_at)
      VALUES (?, ?, ?, ?, ?, 'running', 0, ?, ?, NULL, ?, 0, ?, ?, ?, ?, NULL)
    `).run(
      id, accountId, input.taskKind, input.externalRefId ?? null, input.title.trim().slice(0, 240),
      Math.max(0, input.progressTotal ?? 0), (input.summary ?? "").slice(0, 2000),
      Math.max(0, input.estimatedCostUsd ?? 0), Math.max(0, input.budgetCapUsd ?? 0),
      checkpointJson, ts, ts,
    );
    return this.checkpoint(accountId, id);
  }

  controlCheckpoint(accountId: string, taskId: string, action: TaskAction): UnifiedTaskItem {
    if (!["pause", "resume", "cancel"].includes(action)) throw new Error("invalid_input");
    const row = this.database
      .prepare("SELECT id, status FROM unified_task_checkpoints WHERE id = ? AND account_id = ?")
      .get(taskId, accountId) as { id: string; status: UnifiedTaskStatus } | undefined;
    if (!row) throw new Error("not_found");
    if (!checkpointActions(row.status).includes(action)) throw new Error("concurrent_change");
    const nextStatus: UnifiedTaskStatus = action === "pause" ? "paused" : action === "resume" ? "running" : "cancelled";
    const ts = this.now().toISOString();
    const finishedAt = action === "cancel" ? ts : null;
    const updated = this.database.prepare<[string, string, string | null, string, string, string], CheckpointRow>(`
      UPDATE unified_task_checkpoints SET status = ?, updated_at = ?, finished_at = ?
      WHERE id = ? AND account_id = ? AND status = ? RETURNING ${checkpointColumns}
    `).get(nextStatus, ts, finishedAt, taskId, accountId, row.status);
    if (!updated) throw new Error("concurrent_change");
    return projectCheckpoint(updated);
  }
}
