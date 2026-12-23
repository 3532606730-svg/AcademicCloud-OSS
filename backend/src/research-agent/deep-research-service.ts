import { RESEARCH_AGENT_LIMITS } from "./store.js";
import { renderReport } from "./deep-research-report.js";
import { databaseQueries, searchTerms } from "./search-terms.js";
import { createHash, randomUUID } from "node:crypto";
import { projectHoldingId, projectHoldings } from "../manuscripts/project-holdings.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { GlobalHybridSearchService, GlobalSearchEntityKind, SavedCorpusBinding } from "../retrieval/global-hybrid-search.js";
import type { ResearchSourcesService } from "../research-sources/service.js";
import { checkFederatedAccess } from "../research-sources/federated-authority.js";
import type { ResearchSourcesSnapshot } from "../research-sources/public-contracts.js";
import { publicLink } from "./external-search-records.js";
import type { WorkspaceRepository, EvidenceSourceVersion } from "../workspace/model.js";

export type DeviceBook = { resourceId: string; libraryId: string; sourceId: string; title: string; physicalPage?: number };
export type DeviceTaskHoldings = (account: string, queries: string[], project?: { projectId: string; resourceIds: string[] }, external?: boolean) => Promise<DeviceBook[]>;

export type DeepResearchStatus = "planned" | "running" | "paused" | "completed" | "failed" | "cancelled";
type LegacyRole = "planner" | "corpus_scout" | "database_scout" | "citation_verifier" | "counter_critic" | "synthesizer";
interface ResearchTaskInput {
  projectId?: string | null;
  topic: string;
  researchQuestion: string;
  localQueries?: readonly string[];
  useExternalDatabases?: boolean;
  sourceKeys?: readonly string[];
  budgetCapUsd?: number;
}

export interface DeepResearchStep {
  readonly index: number;
  readonly role: LegacyRole | "workspace_search" | "database_search";
  readonly title: string;
  readonly status: "pending" | "completed" | "partial" | "skipped" | "failed";
  readonly summary: string;
  readonly summaryEn?: string;
  readonly durationMs: number;
  readonly timestamp: string;
}

export interface DeepResearchFinding {
  readonly original?: { resourceId: string; sourceId: string };
  readonly provenanceTier: "personal_corpus" | "academic_database" | "public_web" | "model_knowledge";
  readonly sourceLabel: string;
  readonly title: string;
  readonly locator: string;
  readonly physicalPage?: number;
  readonly url: string | null;
  readonly readingDepth: "bibliographic" | "abstract" | "excerpt" | "full_text";
  readonly excerpt: string;
}

export type SavedSearchContext = Pick<DeepResearchRunRecord, "id" | "projectId" | "topic">;
export interface DeepResearchRunRecord {
  readonly id: string;
  readonly projectId: string | null;
  readonly topic: string;
  readonly researchQuestion: string;
  readonly status: DeepResearchStatus;
  readonly plan: { readonly subQueries: readonly string[]; readonly useExternalDatabases: boolean; readonly roles: readonly LegacyRole[];
    readonly sourceKeys?: readonly string[]; readonly approvedAuthRevision?: number; readonly pausedBeforeStart?: boolean;
    readonly pauseRequested?: boolean; readonly searchCompleted?: boolean; readonly reportVersion?: 2 | 3 | 4 | 5 };
  readonly steps: readonly DeepResearchStep[];
  readonly findings: readonly DeepResearchFinding[];
  readonly provenanceSummary: { readonly personalCorpus: number; readonly academicDatabase: number; readonly publicWeb: number; readonly modelKnowledge: number };
  readonly reportMarkdown: string;
  readonly sourcesWithheld?: boolean;
  readonly budgetCapUsd: number;
  readonly actualCostUsd: number;
  readonly reproducibilityHash: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
}

export type ResearchTaskSummary = Pick<DeepResearchRunRecord, "id" | "projectId" | "topic" | "status" | "updatedAt"> & {
  plan: Pick<DeepResearchRunRecord["plan"], "pauseRequested" | "pausedBeforeStart" | "searchCompleted" | "approvedAuthRevision">;
  hasReport: boolean;
  externalIncomplete: boolean;
};

export interface ResearchTaskPage {
  runs: ResearchTaskSummary[];
  nextCursor: string | null;
}

const databaseFailureLabels: Readonly<Record<string, readonly [string,string]>> = {
  auth_required: ["需要授权","authorization required"], auth_failed: ["授权失败","authorization failed"],
  timeout: ["超时","timed out"], rate_limited: ["请求受限","request limit reached"],
  cancelled: ["已取消","cancelled"], invalid_response: ["响应无效","invalid response"],
  unavailable: ["服务不可用","service unavailable"], egress_denied: ["连接请求被拒绝","connection denied"],
};

function safeJson<T>(raw: string, fallback: T): T {
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

export const localQueryLimit = 16;
/** Leads per local query and per database, and what is kept of each text. All leads of a run share one stored list. */
const HITS_PER_QUERY = 30, RECORDS_PER_DATABASE = 20, EXCERPT_CHARS = 1200, FINDINGS_CHARS = 500_000;
const corpusLabels: Record<GlobalSearchEntityKind, string> = { library_holding: "资料库", library_page: "正文命中", page_note: "页注", evidence_card: "证据卡",
  project: "课题", project_memory: "课题笔记", translation: "译文", transcription: "录文", manuscript: "文稿" };
const named = (terms: readonly string[]) => terms.map(term => term.length > 60 ? term.slice(0, 60).toWellFormed() + "…" : term).join("、");
function fitFindings(findings: SavedFinding[]): string {
  let encoded = JSON.stringify(findings);
  for (let kept = EXCERPT_CHARS; encoded.length > FINDINGS_CHARS && kept >= 1; kept = Math.floor(kept / 2)) {
    findings.forEach((finding, index) => { if (finding.excerpt.length > kept) findings[index] = { ...finding, excerpt: finding.excerpt.slice(0, kept).toWellFormed() }; });
    encoded = JSON.stringify(findings);
  }
  return encoded;
}

function localSearchPlan(topic: string, question: string, queries: readonly string[] | undefined): string[] {
  if (queries === undefined) return searchTerms(topic, question);
  if (!Array.isArray(queries) || !queries.length || queries.length > localQueryLimit ||
      queries.some(query => typeof query !== "string" || !query.trim() || query.length > 300)) throw new Error("invalid_input");
  return [...new Set(queries.map(query => query.trim()))];
}

const VIEW_COLUMNS = `r.id, r.project_id, r.topic, r.research_question, r.status, json_remove(r.plan_json,'$.leaseOwner','$.leaseUntil') AS plan_json, r.steps_json, r.findings_json,
  r.budget_cap_usd, r.actual_cost_usd, r.created_at, r.updated_at, r.completed_at`;
const OPEN_TASK = "(r.status IN ('planned','running','paused'))";
const VISIBLE_TASKS = `r.account_id = ? AND (? IS NULL OR r.project_id = ?) AND (r.project_id IS NULL OR EXISTS
  (SELECT 1 FROM research_projects p WHERE p.id = r.project_id AND p.account_id = r.account_id AND p.archived_at IS NULL AND p.status <> 'archived'))`;

type SavedFinding = DeepResearchFinding & { readonly corpusBinding?: SavedCorpusBinding; readonly accessRevisions?: readonly string[];
  readonly deviceBook?: Omit<DeviceBook, "title" | "physicalPage"> & { projectSourceId?: string } };

function isSavedFinding(value: unknown): value is SavedFinding {
  if (!value || typeof value !== "object") return false;
  const f = value as Partial<SavedFinding>;
  return (f.provenanceTier === "personal_corpus" || f.provenanceTier === "academic_database" ||
    f.provenanceTier === "public_web" || f.provenanceTier === "model_knowledge") &&
    typeof f.title === "string" && typeof f.sourceLabel === "string" && typeof f.locator === "string" &&
    typeof f.excerpt === "string" && (f.url === null || typeof f.url === "string") &&
    (f.readingDepth === "bibliographic" || f.readingDepth === "abstract" || f.readingDepth === "excerpt" || f.readingDepth === "full_text") &&
    (f.physicalPage === undefined || (Number.isSafeInteger(f.physicalPage) && f.physicalPage > 0));
}

function reportHash(topic: string, question: string, projectId: string | null, subQueries: readonly string[], findingsCount: number,
  provenanceSummary: DeepResearchRunRecord["provenanceSummary"], reportMarkdown: string) {
  return createHash("sha256").update(JSON.stringify({ topic, question, projectId, subQueries, findingsCount, provenanceSummary, reportMarkdown })).digest("hex");
}

export class DeepResearchService {
  private draining = false;
  private closed = false;
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private readonly active = new Map<string, { controller: AbortController; owner: string }>();
  constructor(
    private readonly database: SqliteDatabase,
    private readonly deps: {
      readonly globalSearch: GlobalHybridSearchService;
      readonly deviceHoldings?: DeviceTaskHoldings;
      readonly sourceVersions?: WorkspaceRepository["evidenceSourceVersions"];
      readonly researchSources?: Pick<ResearchSourcesService, "federatedSearch"> & Partial<Pick<ResearchSourcesService, "settings">>;
    },
  ) {
    if (this.database.prepare("SELECT 1 FROM deep_research_runs WHERE status = 'planned' LIMIT 1").get()) this.schedule();
  }

  /** The desktop owns its database exclusively. A combined process must wait for live workers. */
  recoverInterrupted(exclusive: boolean): void {
    const now = new Date().toISOString();
    if (this.closed) return;
    clearTimeout(this.recoveryTimer);
    let next = Infinity;
    try {
      next = this.recoverSearches(exclusive, now);
    } catch (error) {
      if (exclusive || !(error instanceof Error) || !("code" in error) || error.code !== "SQLITE_BUSY") throw error;
      // Another combined worker is committing. Retry the scan, never the external request.
      this.retryRecovery(500);
      return;
    }
    if (Number.isFinite(next)) this.retryRecovery(Math.max(1, Math.min(RESEARCH_AGENT_LIMITS.leaseMs, next - Date.now())));
    this.schedule();
  }

  private retryRecovery(delay: number): void {
    this.recoveryTimer = setTimeout(() => {
      if (this.database.open) this.recoverInterrupted(false);
    }, delay).unref();
  }

  private recoverSearches(exclusive: boolean, now: string): number {
    return this.database.transaction(() => {
      let next = Infinity;
      const interrupted = this.database.prepare<[], { id: string; plan_json: string; steps_json: string }>(
        "SELECT id, plan_json, steps_json FROM deep_research_runs WHERE status='running'").all();
      for (const row of interrupted) {
        const plan = JSON.parse(row.plan_json);
        if (!exclusive && Number.isSafeInteger(plan.leaseUntil) && plan.leaseUntil > Date.now()) {
          next = Math.min(next, plan.leaseUntil);
          continue;
        }
        delete plan.leaseOwner;
        delete plan.leaseUntil;
        const steps: DeepResearchStep[] = JSON.parse(row.steps_json);
        if (plan.externalPending) {
          steps.push({ index: steps.length + 1, role: "database_search", title: "全球学术数据库联合检索",
            status: "failed", summaryEn: "The search was interrupted. Local results were kept and external requests were not repeated.",
            summary: "进程中断，无法确认外部检索结果。已保留本机检索记录，未重复请求。", durationMs: 0, timestamp: now });
          delete plan.externalPending;
          plan.searchCompleted = true;
        }
        const resumable = Number.isSafeInteger(plan.approvedAuthRevision) &&
          (plan.searchCompleted || plan.useExternalDatabases === false || plan.localPending === true);
        const status = !resumable ? "failed" : plan.pauseRequested ? "paused" : "planned";
        if (status === "paused" && !plan.searchCompleted) plan.pausedBeforeStart = true;
        delete plan.pauseRequested;
        this.database.prepare(`UPDATE deep_research_runs SET status=?, plan_json=?, steps_json=?, updated_at=?, completed_at=?
          WHERE id=? AND status='running'`).run(status, JSON.stringify(plan), JSON.stringify(steps), now, resumable ? null : now, row.id);
      }
      return next;
    }).immediate();
  }

  close(): void {
    clearTimeout(this.recoveryTimer);
    this.closed = true;
    for (const [id, {controller, owner}] of this.active) {
      controller.abort();
      if (this.database.open) this.database.prepare(`UPDATE deep_research_runs SET plan_json=json_set(plan_json,'$.leaseUntil',0)
        WHERE id=? AND status='running' AND json_extract(plan_json,'$.leaseOwner')=?`).run(id,owner);
    }
  }

  private async currentBooks(account: string, stored: unknown[]) {
    const ids = new Set(stored.filter(isSavedFinding).flatMap(f => typeof f.deviceBook?.resourceId === "string" ? [f.deviceBook.resourceId] : []));
    if (!ids.size || !this.deps.sourceVersions) return [];
    return this.deps.sourceVersions(account, [...ids]).catch(() => []);
  }

  private readableFindings(accountId: string, projectId: string | null, stored: unknown[], books: EvidenceSourceVersion[] = []) {
    let settings: ResearchSourcesSnapshot | undefined;
    const service = this.deps.researchSources;
    const snapshot = service?.settings ? () => settings ??= service.settings!(accountId) : undefined;
    return stored.filter(isSavedFinding).filter(f => {
      if (f.deviceBook) {
        const book = f.deviceBook;
        if (f.provenanceTier !== "personal_corpus" || f.corpusBinding || f.readingDepth !== "bibliographic" || f.excerpt || f.url) return false;
        if (f.locator !== (f.physicalPage ? `p.${f.physicalPage}` : "题录")) return false;
        if (!books.some(current => current.resourceId === book.resourceId && current.libraryId === book.libraryId && current.sourceId === book.sourceId)) return false;
        return projectId ? !!book.projectSourceId && projectHoldingId(this.database, accountId, projectId, book) === book.projectSourceId : !book.projectSourceId;
      }
      if ((f.provenanceTier === "personal_corpus" || f.corpusBinding) && !this.deps.globalSearch.canReadSavedCorpus(accountId, projectId, f.corpusBinding)) return false;
      if (f.provenanceTier !== "academic_database") return true;
      if (!Array.isArray(f.accessRevisions) || !f.accessRevisions.every(rev => typeof rev === "string")) return false;
      try { checkFederatedAccess(accountId, f.accessRevisions, snapshot); return true; }
      catch { return false; }
    });
  }

  private mapRow(accountId: string, r: Record<string, unknown>, books: EvidenceSourceVersion[] = [], verifiedPages?: DeviceBook[]): DeepResearchRunRecord {
    const projectId = r.project_id ? String(r.project_id) : null;
    const raw = safeJson<unknown>(String(r.findings_json), null);
    const stored: unknown[] = Array.isArray(raw) ? raw : [];
    const findings: DeepResearchFinding[] = [];
    for (const f of this.readableFindings(accountId, projectId, stored, books)) {
      if (verifiedPages && f.deviceBook && f.physicalPage && !verifiedPages.some(hit =>
        hit.resourceId === f.deviceBook!.resourceId && hit.sourceId === f.deviceBook!.sourceId &&
        hit.libraryId === f.deviceBook!.libraryId && hit.physicalPage === f.physicalPage)) continue;
      const {provenanceTier, sourceLabel, title, locator, physicalPage, url, readingDepth, excerpt} = f;
      const binding = f.corpusBinding;
      const original = f.deviceBook ?? (binding?.kind === "library_holding" || binding?.kind === "library_page" ? {
        resourceId: binding.locator.fileId, sourceId: binding.locator.sourceId,
      } : undefined);
      findings.push({provenanceTier, sourceLabel, title, locator, ...(physicalPage && {physicalPage}), url: publicLink(url), readingDepth, excerpt,
        ...(original?.resourceId && original.sourceId && { original: { resourceId: original.resourceId, sourceId: original.sourceId } })});
    }
    const rawSteps = safeJson<DeepResearchStep[]>(String(r.steps_json), []);
    const record: DeepResearchRunRecord = {
      id: String(r.id),
      projectId,
      topic: String(r.topic),
      researchQuestion: String(r.research_question),
      status: String(r.status) as DeepResearchStatus,
      plan: safeJson(String(r.plan_json), { subQueries: [], useExternalDatabases: false, roles: [] }),
      steps: Array.isArray(rawSteps) ? rawSteps : [],
      findings,
      provenanceSummary: {personalCorpus:0, academicDatabase:0, publicWeb:0, modelKnowledge:0},
      reportMarkdown: "",
      budgetCapUsd: Number(r.budget_cap_usd),
      actualCostUsd: Number(r.actual_cost_usd),
      reproducibilityHash: "",
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      completedAt: r.completed_at ? String(r.completed_at) : null,
    };
    const personalCount = findings.filter(f => f.provenanceTier === "personal_corpus").length;
    const withheld = !Array.isArray(raw) || findings.length !== stored.length;
    const databaseCount = findings.filter(f => f.provenanceTier === "academic_database").length;
    const steps = withheld ? record.steps.map(step => {
      if (step.role === "workspace_search" || step.role === "corpus_scout") return { ...step, summaryEn: `Available library and research matches: ${personalCount}.`, summary: `当前可复核的馆藏与私人研究线索共 ${personalCount} 条。` };
      if (step.role === "database_search" || step.role === "database_scout") return { ...step, summaryEn: `Available database records: ${databaseCount}.`, summary: `当前可复核的学术数据库记录共 ${databaseCount} 条。` };
      return step;
    }) : record.steps;
    if (record.status !== "completed") return { ...record, steps,
      provenanceSummary: { ...record.provenanceSummary, personalCorpus: personalCount,
        academicDatabase: databaseCount } };
    // Stored Markdown is an immutable historical artifact. Even a missing or corrupt
    // findings list must never cause its old text to be returned as a fallback.
    const {reportMarkdown, provenanceSummary} = renderReport(record.topic, record.researchQuestion, findings, steps, record.plan.reportVersion, withheld);
    return {...record, steps, reportMarkdown, sourcesWithheld: withheld, provenanceSummary, reproducibilityHash:reportHash(record.topic, record.researchQuestion,
      projectId, record.plan.subQueries, findings.length, provenanceSummary, reportMarkdown)};
  }

  async listRuns(accountId: string, projectId?: string, limit = 30, includeDevice = true): Promise<DeepResearchRunRecord[]> {
    if (projectId) this.assertActiveProject(accountId, projectId);
    if (!Number.isSafeInteger(limit)) throw new Error("invalid_input");
    const cap = Math.max(1, Math.min(100, limit));
    const rows = this.database.prepare<[string, string | null, string | null, number], Record<string, unknown>>(
      `SELECT ${VIEW_COLUMNS} FROM deep_research_runs r WHERE ${VISIBLE_TASKS} ORDER BY r.updated_at DESC, r.id DESC LIMIT ?`,
    ).all(accountId, projectId || null, projectId || null, cap);
    const books = includeDevice ? await this.currentBooks(accountId, rows.flatMap(row => safeJson<unknown[]>(String(row.findings_json), []))) : [];
    return rows.map(row => {
      if (row.project_id) this.assertActiveProject(accountId, String(row.project_id));
      return this.mapRow(accountId, row, books);
    });
  }

  // Keep report text and source reauthorization on the individual report read.
  taskHistory(accountId: string, projectId?: string, cursor?: string): ResearchTaskPage {
    if (projectId) this.assertActiveProject(accountId, projectId);
    const size = 6;
    let boundary: [number, string, string] = [2, "", ""];
    if (cursor !== undefined) {
      if (typeof cursor !== "string" || !/^[01]\|\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\|[a-zA-Z0-9_-]{1,128}$/u.test(cursor)) throw new Error("invalid_query");
      const [open, time, id] = cursor.split("|");
      boundary = [Number(open), time!, id!];
    }
    type Row = Pick<ResearchTaskSummary, "id" | "projectId" | "topic" | "status" | "updatedAt"> & {
      open: number; plan: string; hasReport: number; externalIncomplete: number;
    };
    const rows = this.database.prepare<[string, string | null, string | null, number, string, string, number], Row>(`
      SELECT r.id, r.project_id AS projectId, r.topic, r.status, r.updated_at AS updatedAt, ${OPEN_TASK} AS open,
        r.plan_json AS plan, (r.status = 'completed' OR json_array_length(r.steps_json) > 0 OR json_array_length(r.findings_json) > 0) AS hasReport,
        EXISTS (SELECT 1 FROM json_each(r.steps_json) s WHERE s.type = 'object' AND json_extract(s.value,'$.role') IN ('database_scout','database_search')
          AND json_extract(s.value,'$.status') <> 'completed') AS externalIncomplete
      FROM deep_research_runs r WHERE ${VISIBLE_TASKS} AND (${OPEN_TASK}, r.updated_at, r.id) < (?, ?, ?)
      ORDER BY open DESC, r.updated_at DESC, r.id DESC LIMIT ?
    `).all(accountId, projectId || null, projectId || null, ...boundary, size + 1);
    const last = rows[size - 1];
    const nextCursor = rows.length > size && last ? `${last.open}|${last.updatedAt}|${last.id}` : null;
    const runs = rows.slice(0, size).map(({ id, projectId, topic, status, updatedAt, plan, hasReport, externalIncomplete }) => {
      const { approvedAuthRevision, pauseRequested, pausedBeforeStart, searchCompleted } = JSON.parse(plan);
      return { id, projectId, topic, status, updatedAt, plan: { approvedAuthRevision, pauseRequested, pausedBeforeStart, searchCompleted },
        hasReport: !!hasReport, externalIncomplete: !!externalIncomplete };
    });
    return { runs, nextCursor };
  }

  private runRow(accountId: string, id: string) {
    const row = this.database.prepare<[string, string], Record<string, unknown>>(
      `SELECT ${VIEW_COLUMNS} FROM deep_research_runs r WHERE r.id = ? AND r.account_id = ?`,
    ).get(id, accountId);
    if (!row) throw new Error("not_found");
    if (row.project_id) this.assertActiveProject(accountId, String(row.project_id));
    return row;
  }

  savedSearchContext(accountId: string, id: string, projectId: string | null): SavedSearchContext | null {
    const row = this.database.prepare<[string,string,string|null],{topic:string}>(
      "SELECT topic FROM deep_research_runs WHERE account_id=? AND id=? AND project_id IS ? AND status='completed'")
      .get(accountId, id, projectId);
    if (!row || (projectId !== null && !this.activeProject(accountId, projectId))) return null;
    return {id, projectId, topic:row.topic};
  }

  canResumeSearch(accountId: string, id: string, projectId: string | null): boolean {
    return !!this.savedSearchContext(accountId, id, projectId);
  }

  private snapshot(accountId: string, id: string) {
    return this.mapRow(accountId, this.runRow(accountId, id));
  }

  async getRun(accountId: string, id: string, projectId?: string, includeDevice: boolean | "selected_external" = true) {
    const row = this.runRow(accountId, id);
    if (projectId !== undefined && row.project_id !== projectId) throw new Error("not_found");
    const saved = safeJson<unknown>(String(row.findings_json), null);
    const books = includeDevice ? await this.currentBooks(accountId, Array.isArray(saved) ? saved : []) : [];
    // Older reports lack match provenance. Re-run their local queries against shareable text only.
    let verifiedPages: DeviceBook[] | undefined;
    if (includeDevice === "selected_external") {
      if (!this.canResumeSearch(accountId, id, projectId ?? null)) throw new Error("not_found");
      verifiedPages = [];
      if (books.length && this.deps.deviceHoldings && Array.isArray(saved) && saved.some(f => isSavedFinding(f) && f.deviceBook && f.physicalPage)) {
        const {subQueries} = safeJson<{subQueries?: string[]}>(String(row.plan_json), {});
        const project = this.deviceProject(accountId, projectId);
        if (subQueries?.length) verifiedPages = await this.deps.deviceHoldings(accountId, localSearchPlan(String(row.topic), "", subQueries), project, true);
      }
    }
    return this.mapRow(accountId, this.runRow(accountId, id), books, verifiedPages);
  }

  private deviceProject(accountId: string, projectId?: string | null) {
    return projectId ? { projectId, resourceIds: [...new Set(projectHoldings(this.database, accountId, projectId).map(row => row.resourceId))] } : undefined;
  }

  private activeProject(accountId: string, projectId: string): boolean {
    return !!this.database.prepare("SELECT id FROM research_projects WHERE id = ? AND account_id = ? AND archived_at IS NULL AND status <> 'archived'")
      .get(projectId, accountId);
  }

  private assertActiveProject(accountId: string, projectId: string): void {
    if (!this.activeProject(accountId, projectId)) throw new Error("not_found");
  }

  controlRun(accountId: string, id: string, action: "pause" | "resume" | "cancel"): DeepResearchRunRecord {
    const cur = this.snapshot(accountId, id);
    if (action === "pause" && cur.status === "paused") return cur;
    const now = new Date().toISOString();
    if (action === "cancel") {
      this.database.prepare("UPDATE deep_research_runs SET status='cancelled',plan_json=json_remove(plan_json,'$.leaseOwner','$.leaseUntil'),updated_at=?,completed_at=? WHERE id=? AND account_id=? AND status IN ('planned','running','paused')")
        .run(now, now, id, accountId);
      this.active.get(id)?.controller.abort();
    } else if (action === "pause" && cur.status === "planned" && cur.plan.approvedAuthRevision !== undefined) {
      this.database.prepare("UPDATE deep_research_runs SET status='paused',plan_json=json_set(plan_json,'$.pausedBeforeStart',json('true')),updated_at=? WHERE id=? AND account_id=? AND status='planned'")
        .run(now, id, accountId);
    } else if (action === "pause" && cur.status === "running" && cur.plan.approvedAuthRevision !== undefined) {
      this.database.prepare("UPDATE deep_research_runs SET plan_json=json_set(plan_json,'$.pauseRequested',json('true')),updated_at=? WHERE id=? AND account_id=? AND status='running'")
        .run(now, id, accountId);
    } else if (action === "resume" && cur.status === "paused" && (cur.plan.pausedBeforeStart || cur.plan.searchCompleted)) {
      this.verifyApproval(accountId, cur);
      this.database.prepare("UPDATE deep_research_runs SET status='planned',plan_json=json_remove(plan_json,'$.pausedBeforeStart'),updated_at=? WHERE id=? AND account_id=? AND status='paused'")
        .run(now, id, accountId);
      this.schedule();
    } else {
      throw new Error("concurrent_change");
    }
    return this.snapshot(accountId, id);
  }

  private prepare(accountId: string, input: ResearchTaskInput, approvedAuthRevision?: number): DeepResearchRunRecord {
    const topic = input.topic?.trim();
    const question = input.researchQuestion?.trim();
    if (!topic || topic.length > 300 || !question || question.length > 4000) throw new Error("invalid_input");
    const projectId = input.projectId ?? null;
    if (projectId) this.assertActiveProject(accountId, projectId);
    const id = `dr_${randomUUID().replaceAll("-", "")}`;
    const now = new Date().toISOString();
    if (input.useExternalDatabases && !this.deps.researchSources) throw new Error("capability_unavailable");
    const useExternal = input.useExternalDatabases === true;
    const subQueries = localSearchPlan(topic, question, input.localQueries);
    const plan = { subQueries, ...(useExternal && { localPending: true }), useExternalDatabases: useExternal, roles: [], sourceKeys: input.sourceKeys ?? [], approvedAuthRevision, reportVersion: 5 };
    const budgetCap = Math.max(0, Number(input.budgetCapUsd ?? 0));

    this.database.prepare(`
      INSERT INTO deep_research_runs
        (id, account_id, project_id, topic, research_question, status, plan_json, steps_json, findings_json, provenance_summary_json, report_markdown, budget_cap_usd, actual_cost_usd, reproducibility_hash, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'planned', ?, '[]', '[]', '{}', '', ?, 0.0, '', ?, ?)
    `).run(id, accountId, projectId, topic, question, JSON.stringify(plan), budgetCap, now, now);

    return this.snapshot(accountId, id);
  }

  enqueueApproved(accountId: string, authRevision: number, input: ResearchTaskInput): DeepResearchRunRecord {
    const record = this.prepare(accountId, input, authRevision);
    this.schedule();
    return record;
  }

  // The approval receipt and planned task commit together. Only committed, unstarted
  // tasks are eligible after restart; an interrupted external call is never repeated.
  private schedule(): void {
    if (this.closed || this.draining) return;
    this.draining = true;
    setImmediate(async () => {
      try {
        while (!this.closed && this.database.open) {
          const row = this.database.prepare<[], { id: string; account_id: string }>(
            "SELECT id, account_id FROM deep_research_runs WHERE status = 'planned' AND json_type(plan_json,'$.approvedAuthRevision') = 'integer' ORDER BY created_at,id LIMIT 1",
          ).get();
          if (!row) break;
          try { await this.runPrepared(row.account_id, row.id); } catch { /* failure is recorded for the account */ }
        }
      } finally { this.draining = false; }
    });
  }

  async runDeepResearch(accountId: string, input: ResearchTaskInput, signal?: AbortSignal): Promise<DeepResearchRunRecord> {
    signal?.throwIfAborted();
    return this.runPrepared(accountId, this.prepare(accountId, input).id, signal);
  }

  private async runPrepared(accountId: string, id: string, signal?: AbortSignal): Promise<DeepResearchRunRecord> {
    const owner = randomUUID(), {leaseMs} = RESEARCH_AGENT_LIMITS;
    const claimed = this.database.prepare(`UPDATE deep_research_runs SET status = 'running',
      plan_json=json_set(plan_json,'$.leaseOwner',?,'$.leaseUntil',?)
      WHERE id = ? AND account_id = ? AND status = 'planned'`).run(owner, Date.now()+leaseMs, id, accountId);
    if (!claimed.changes) return this.getRun(accountId, id);
    const controller = new AbortController();
    this.active.set(id, {controller, owner});
    const renewal = setInterval(() => {
      try {
        const now = Date.now();
        if (!this.closed && this.database.open && this.database.prepare(`UPDATE deep_research_runs
          SET plan_json=json_set(plan_json,'$.leaseUntil',?)
          WHERE id=? AND status='running' AND json_extract(plan_json,'$.leaseOwner')=?
            AND json_extract(plan_json,'$.leaseUntil')>?`).run(now+leaseMs,id,owner,now).changes) return;
      } catch { /* No further dispatch after losing the lease. */ }
      clearInterval(renewal);
      controller.abort();
    }, leaseMs / 3).unref();
    const taskSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try {
      const run = this.snapshot(accountId, id);
      this.verifyApproval(accountId, run);
      const work = run.plan.searchCompleted ? await this.savedSearch(accountId, run) : await this.searchMaterials(accountId, run, taskSignal, owner);
      taskSignal.throwIfAborted();
      this.database.transaction(() => {
        this.assertLease(id, owner);
        this.finishSearch(accountId, id, work.steps, work.findings);
      }).immediate();
      return this.getRun(accountId, id);
    } catch (error) {
      const stoppedAt = new Date().toISOString();
      if (this.closed || !this.database.open) throw error;
      const settled = this.database.prepare(`UPDATE deep_research_runs SET status = ?, updated_at = ?, completed_at = ?,
        plan_json=json_remove(plan_json,'$.leaseOwner','$.leaseUntil')
        WHERE id=? AND account_id=? AND status='running' AND json_extract(plan_json,'$.leaseOwner')=?
          AND json_extract(plan_json,'$.leaseUntil')>?`)
        .run(taskSignal.aborted ? "cancelled" : "failed", stoppedAt, stoppedAt, id, accountId,owner,Date.now());
      if (!settled.changes) this.recoverInterrupted(false);
      throw error;
    } finally {
      clearInterval(renewal);
      if (this.active.get(id)?.owner === owner) this.active.delete(id);
    }
  }

  private assertLease(id:string, owner:string) {
    if (!this.database.prepare(`SELECT 1 FROM deep_research_runs WHERE id=? AND status='running'
      AND json_extract(plan_json,'$.leaseOwner')=? AND json_extract(plan_json,'$.leaseUntil')>?`).get(id,owner,Date.now()))
      throw new Error("concurrent_change");
  }

  private verifyApproval(accountId: string, run: DeepResearchRunRecord): void {
    if (run.plan.approvedAuthRevision !== undefined && !this.database.prepare(
      "SELECT 1 FROM accounts WHERE id = ? AND auth_revision = ? AND state = 'active' AND archived_at IS NULL",
    ).get(accountId, run.plan.approvedAuthRevision)) throw new Error("not_found");
  }

  private async savedSearch(accountId: string, run: DeepResearchRunRecord) {
    const row = this.database.prepare<[string, string], { findings_json: string }>(
      "SELECT findings_json FROM deep_research_runs WHERE id=? AND account_id=?",
    ).get(run.id, accountId);
    const stored = safeJson<unknown>(row?.findings_json ?? "", null);
    if (!Array.isArray(stored)) throw new Error("invalid_state");
    // Keep source bindings private so future report reads can reauthorize each returned excerpt.
    const findings = this.readableFindings(accountId, run.projectId, stored, await this.currentBooks(accountId, stored));
    return { steps: [...run.steps], findings };
  }

  private async searchMaterials(accountId: string, run: DeepResearchRunRecord, signal: AbortSignal, owner: string) {
    const { topic, projectId } = run;
    const { useExternalDatabases: useExternal, subQueries, sourceKeys } = run.plan;
    const steps: DeepResearchStep[] = [];
    const findings: SavedFinding[] = [];
    const t1 = Date.now();
    const queries = [...subQueries];
    if (this.deps.deviceHoldings) {
      const project = this.deviceProject(accountId, projectId);
      const matches = await this.deps.deviceHoldings(accountId, queries, project);
      signal.throwIfAborted();
      for (const { title, physicalPage, ...book } of matches) {
        const projectSourceId = projectId && projectHoldingId(this.database, accountId, projectId, book);
        if (projectId && !projectSourceId) continue;
        findings.push({ deviceBook: { ...book, ...(projectSourceId && { projectSourceId }) }, title, provenanceTier: "personal_corpus",
          ...(physicalPage && { physicalPage }), sourceLabel: physicalPage ? "正文命中" : "资料库",
          locator: physicalPage ? `p.${physicalPage}` : "题录", readingDepth: "bibliographic", excerpt: "", url: null });
      }
    }
    // What answers to several of the words comes first.
    const records = new Map<string, { finding: SavedFinding; matched: number }>();
    for (const sq of queries) {
      const counted = new Set<string>();
      const res = this.deps.globalSearch.search(accountId, { query: sq, mode: "hybrid", ...(projectId ? { projectId } : {}), limit: HITS_PER_QUERY }, !this.deps.deviceHoldings);
      for (const hit of res.hits) {
        const key = `${hit.kind}:${hit.id}:${hit.locator.physicalPage ?? ""}`;
        if (counted.has(key)) continue;
        counted.add(key);
        const known = records.get(key);
        if (known) { known.matched++; continue; }
        // A vector-only chunk has no byte-generation or page receipt. It cannot authorize a stored source excerpt.
        if (hit.matchKind === "semantic_vector" && hit.locator.fileId) continue;
        const corpusBinding = this.deps.globalSearch.savedCorpusBinding(accountId, projectId, hit.kind, hit.locator);
        if (!corpusBinding) continue;
        records.set(key, { matched: 1, finding: {
          corpusBinding,
          provenanceTier: "personal_corpus",
          sourceLabel: corpusLabels[hit.kind],
          title: hit.title,
          locator: hit.locator.physicalPage ? `p.${hit.locator.physicalPage}` : hit.id,
          ...(hit.locator.physicalPage && { physicalPage: hit.locator.physicalPage }),
          url: null,
          readingDepth: hit.kind === "library_page" || hit.kind === "evidence_card" ? "excerpt" : "bibliographic",
          excerpt: hit.snippet.slice(0, EXCERPT_CHARS).toWellFormed(),
        } });
      }
    }
    findings.push(...[...records.values()].sort((a, b) => b.matched - a.matched).map(({ finding }) => finding));
    steps.push({
      index: steps.length + 1, role: "workspace_search", title: "查资料库和个人研究", status: "completed",
      summaryEn: `Searched ${projectId ? "project materials" : "your library and research"} for: ${named(queries)}. Unique matches: ${findings.length}.`,
      summary: `在${projectId ? "课题资料" : "资料库和个人研究"}里逐个查了 ${queries.length} 个词（${named(queries)}），找到 ${findings.length} 条。`,
      durationMs: Math.max(1, Date.now() - t1), timestamp: new Date().toISOString(),
    });

    let dbCount = 0;
    if (useExternal && this.deps.researchSources) {
      // Commit the local evidence and mark the uncertainty boundary before any external dispatch.
      this.database.transaction(() => {
        this.assertLease(run.id, owner);
        const current = this.snapshot(accountId, run.id);
        this.verifyApproval(accountId, current);
        if (current.status !== "running") throw new Error("concurrent_change");
        this.database.prepare(`UPDATE deep_research_runs SET steps_json=?, findings_json=?, updated_at=?,
          plan_json=json_set(json_remove(plan_json,'$.localPending'),'$.externalPending',json('true'))
          WHERE id=? AND account_id=? AND status='running'`).run(JSON.stringify(steps), fitFindings(findings), new Date().toISOString(), run.id, accountId);
      }).immediate();
      const t2 = Date.now();
      try {
        const [asked, simpler] = databaseQueries(topic);
        const ask = (query: string) => this.deps.researchSources!.federatedSearch(accountId, {
          query,
          ...(sourceKeys?.length ? { databaseKeys: [...sourceKeys] } : {}),
          maxResultsPerSource: RECORDS_PER_DATABASE,
          includePublicWeb: false,
        }, AbortSignal.any([signal, AbortSignal.timeout(60_000)]));
        let query = asked!, fed = await ask(query);
        signal?.throwIfAborted();
        if (simpler && !fed.academicDatabaseResults.length && fed.provenanceSummary.sourcesSucceeded) {
          const again = await ask(simpler).catch(() => null);
          signal?.throwIfAborted();
          if (again?.academicDatabaseResults.length) { fed = again; query = simpler; }
        }
        for (const rec of fed.academicDatabaseResults) {
          dbCount += 1;
          const excerptSource = rec.excerptSource;
          const primarySource = rec.matchedSources.find(source => source.key === excerptSource?.key && source.nativeId === excerptSource.nativeId) ?? rec.matchedSources[0];
          const accessRevisions = fed.sourceStatuses.flatMap(status => status.accessRevision && rec.matchedSources.some(source => source.key === status.key) ? [status.accessRevision] : []);
          findings.push({
            provenanceTier: "academic_database",
            accessRevisions,
            sourceLabel: primarySource?.label || primarySource?.key || "academic_database",
            title: rec.title,
            locator: rec.doi || rec.date || primarySource?.key || rec.dedupKey,
            url: publicLink(primarySource?.url ?? rec.url),
            readingDepth: rec.abstractOrSnippet ? (rec.excerptSource?.kind === "abstract" ? "abstract" : "excerpt") : "bibliographic",
            excerpt: (rec.abstractOrSnippet || `${rec.creators.join(", ")} (${rec.date ?? "n.d."})`).slice(0, EXCERPT_CHARS).toWellFormed(),
          });
        }
        const { sourcesQueried, sourcesSucceeded } = fed.provenanceSummary;
        const incomplete = fed.sourceStatuses.filter(source => source.status !== "ok" && source.status !== "no_results");
        const status = sourcesSucceeded === 0 ? "failed" : sourcesSucceeded < sourcesQueried ? "partial" : "completed";
        let summaryEn = sourcesQueried
          ? `Databases searched successfully: ${sourcesSucceeded}/${sourcesQueried} for “${query}”. Unique records: ${dbCount}.`
          : "No databases were available to search.";
        let databaseSummary = sourcesQueried ? `用「${query}」问了 ${sourcesQueried} 个公开学术库，${sourcesSucceeded} 个有回应，${dbCount ? `找到 ${dbCount} 条` : "没有查到"}。` : "没有可以查的公开学术库。";
        for (const source of incomplete) {
          const [detail, en] = databaseFailureLabels[source.status] ?? ["未能取得检索结果","no results received"];
          summaryEn += ` ${source.label} — ${en}.`;
          databaseSummary += ` ${source.label}：${detail}。`;
        }
        steps.push({
          index: steps.length + 1, role: "database_search", title: "全球学术数据库联合检索", status,
          summary: databaseSummary, summaryEn,
          durationMs: Math.max(1, Date.now() - t2), timestamp: new Date().toISOString(),
        });
      } catch {
        signal?.throwIfAborted();
        steps.push({
          index: steps.length + 1, role: "database_search", title: "全球学术数据库联合检索", status: "failed",
          summary: "外部数据库检索失败，仅取得本机检索结果。",
          summaryEn: "The database search failed. Only local results are available.",
          durationMs: Math.max(1, Date.now() - t2), timestamp: new Date().toISOString(),
        });
      }
    } else if (useExternal) {
      steps.push({
        index: steps.length + 1, role: "database_search", title: "全球学术数据库联合检索", status: "failed",
        summary: "当前没有可用的外部数据库检索服务，仅取得本机检索结果。",
        summaryEn: "Database search is unavailable. Only local results are available.", durationMs: 0, timestamp: new Date().toISOString(),
      });
    }

    return { steps, findings };
  }

  private finishSearch(accountId: string, id: string, steps: DeepResearchStep[], findings: SavedFinding[]): void {
    const current = this.snapshot(accountId, id);
    this.verifyApproval(accountId, current);
    if (current.status !== "running") return;
    if (current.plan.pauseRequested) {
      // Settle an in-flight search before pausing. Resume can then consume these rows without repeating the request.
      this.database.prepare(`UPDATE deep_research_runs SET status='paused',steps_json=?,findings_json=?,updated_at=?,
        plan_json=json_set(json_remove(plan_json,'$.pauseRequested','$.externalPending','$.localPending','$.leaseOwner','$.leaseUntil'),'$.searchCompleted',json('true'))
        WHERE id=? AND account_id=? AND status='running'`).run(JSON.stringify(steps), fitFindings(findings), new Date().toISOString(), id, accountId);
      return;
    }
    // The report and its hash are derived from the stored leads.
    const encodedFindings = fitFindings(findings);
    const { topic, researchQuestion: question, projectId, plan: { subQueries } } = current;
    const {reportMarkdown, provenanceSummary} = renderReport(topic, question, findings, steps, current.plan.reportVersion);
    const completedAt = new Date().toISOString();
    const reproducibilityHash = reportHash(topic, question, projectId, subQueries, findings.length, provenanceSummary, reportMarkdown);

    this.database.prepare(`
      UPDATE deep_research_runs SET status = 'completed', steps_json = ?, plan_json=json_remove(plan_json,'$.externalPending','$.localPending','$.leaseOwner','$.leaseUntil'),
        findings_json = CASE WHEN json_extract(plan_json,'$.searchCompleted')=1 THEN findings_json ELSE ? END, provenance_summary_json = ?,
        report_markdown = ?, reproducibility_hash = ?, updated_at = ?, completed_at = ?
      WHERE id = ? AND account_id = ? AND status = 'running'
    `).run(JSON.stringify(steps), encodedFindings, JSON.stringify(provenanceSummary), reportMarkdown, reproducibilityHash, completedAt, completedAt, id, accountId);

  }
}
