import { useCallback, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AcademicCloudApi } from "./api.ts";
import type { DeepResearchRunRecord, ResearchTaskSummary } from "./scholarly-v2-api.ts";
import { renderReport, stepSummary } from "../../backend/src/research-agent/deep-research-report.ts";
import { AnswerMarkdown } from "./answer-markdown.tsx";
import { useLiveSharedRead } from "./use-live-shared-read.ts";
import { useAssistantBroker } from "./assistant-context.tsx";
import { useModalDialog } from "./use-modal-dialog.ts";
import "./scholarly-studio.css";

export interface ResearchTaskHistoryRequest {
  projectId: string | undefined;
  returnFocus: HTMLElement | null;
}

export function ResearchTaskHistoryDialog({ v2, scope, zh, onClose }: {
  v2: NonNullable<AcademicCloudApi["scholarlyV2"]>; scope: ResearchTaskHistoryRequest;
  zh: boolean; onClose: () => void;
}) {
  const dialog = useModalDialog(onClose, false, scope.returnFocus);
  return createPortal(<dialog ref={dialog} className="studio-shell research-task-history" aria-labelledby="research-task-history-title">
    <section className="studio-main">
      <header className="studio-header"><h2 id="research-task-history-title">
        {scope.projectId ? (zh ? "本课题的专题检索" : "Saved searches in this project") : (zh ? "专题检索" : "Saved searches")}
      </h2><button type="button" className="button button--quiet" onClick={onClose}>{zh ? "关闭" : "Close"}</button></header>
      <div className="studio-body"><ResearchTaskList key={scope.projectId} v2={v2} projectId={scope.projectId} zh={zh} onClose={onClose}/></div>
    </section>
  </dialog>, document.body);
}

function researchRunLabel(run: DeepResearchRunRecord | ResearchTaskSummary, zh: boolean) {
  if (run.status === "running" && run.plan?.pauseRequested) return zh ? "当前检索结束后暂停" : "Pausing after the current search";
  if (run.status === "completed" && ("externalIncomplete" in run ? run.externalIncomplete : run.steps.some(step => (step.role === "database_search" || step.role === "database_scout") && step.status !== "completed"))) {
    return zh ? "外部检索未全部完成" : "External search incomplete";
  }
  const labels = { planned: ["等待执行", "Queued"], running: ["执行中", "Running"], paused: ["已暂停", "Paused"],
    completed: ["检索完成", "Search complete"], failed: ["执行失败", "Failed"], cancelled: ["已取消", "Cancelled"] } as const;
  return labels[run.status][zh ? 0 : 1];
}

function researchRunActions(run: ResearchTaskSummary): Array<"pause" | "resume" | "cancel"> {
  if (run.status === "paused") return run.plan?.pausedBeforeStart || run.plan?.searchCompleted ? ["resume", "cancel"] : ["cancel"];
  if (run.status !== "running" && run.status !== "planned") return [];
  return run.plan?.approvedAuthRevision !== undefined && !run.plan.pauseRequested ? ["pause", "cancel"] : ["cancel"];
}

type ResearchApi = NonNullable<AcademicCloudApi["scholarlyV2"]>;

function ResearchReport({ v2, task, zh, onClose }: { v2: ResearchApi; task: ResearchTaskSummary; zh: boolean; onClose: () => void }) {
  const assistant = useAssistantBroker();
  const read = useCallback(async (signal: AbortSignal) => {
    const report = await v2.getDeepResearch(task.id, signal);
    if (report.id !== task.id || report.projectId !== task.projectId) throw new Error("task_changed");
    return report;
  }, [v2, task.id, task.projectId]);
  const { value: report, failed, refresh } = useLiveSharedRead(read, "local-core");
  if (failed) return <p className="studio-error" role="alert">{zh ? "无法读取检索报告。" : "Could not read the search report."}
    <button type="button" className="button button--quiet" onClick={refresh}>{zh ? "重试" : "Retry"}</button></p>;
  if (!report) return <p role="status">{zh ? "正在读取报告…" : "Loading report…"}</p>;
  // Older servers don't identify withheld sources. Never infer their absence from a zero count.
  const markdown = !zh && report.reportMarkdown && typeof report.sourcesWithheld === "boolean"
    ? renderReport(report.topic, report.researchQuestion, report.findings, report.steps,
        report.plan.reportVersion, report.sourcesWithheld, zh).reportMarkdown
    : report.reportMarkdown;
  const records = report.findings.filter(f => f.provenanceTier === "academic_database");
  const originals = report.findings.flatMap(f => f.original ? [{ ...f.original, title: f.title, page: f.physicalPage }] : []);
  return <>
    <p className="studio-row-meta">{zh ? "馆藏与个人研究" : "Library and research"} {report.provenanceSummary.personalCorpus}
      {" · "}{zh ? "学术库" : "Academic databases"} {report.provenanceSummary.academicDatabase}</p>
    {report.status === "completed" && assistant?.available && <button type="button" className="button button--primary" onClick={() => {
      onClose();
      assistant.ask({ savedSearch: { id: report.id, projectId: report.projectId, topic: report.topic }, send: false });
    }}>{zh ? "基于此检索继续研究" : "Continue from this search"}</button>}
    {!!originals.length && assistant?.context.openSource && <ul>{originals.map(({ title, resourceId, sourceId, page }, i) =>
      <li key={i}><button type="button" className="button button--quiet" onClick={() => {
        onClose();
        if (assistant.presentation === "expanded") assistant.setPresentation("dock");
        assistant.context.openSource?.(resourceId, sourceId, page ?? 1);
      }}>{zh ? "打开原件" : "Open original"} · {title}{page && (zh ? ` · 第 ${page} 页` : ` · p. ${page}`)}</button></li>)}</ul>}
    {markdown && <AnswerMarkdown text={markdown} approvedExternalUrls={report.findings.flatMap(f => f.url ? [f.url] : [])} />}
    {records.length > 0 && <details>
      <summary>{zh ? "全部数据库题录" : "All database records"} ({records.length})</summary>
      <ol>{records.map((f, n) => <li key={n}>
        {f.url ? <a href={f.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{f.title}</a> : f.title}
        {" · "}{f.sourceLabel}{" · "}{f.locator}</li>)}</ol>
    </details>}
    <details open={!report.reportMarkdown}>
      <summary>{zh ? "检索记录" : "Search log"}</summary>
      <ol>{report.steps.map(step => <li key={step.index}>{stepSummary(step, zh)}</li>)}</ol>
      {report.reproducibilityHash && <small>SHA-256 · {report.reproducibilityHash}</small>}
    </details>
  </>;
}

export const emptyResearchDraft = { topic: "", question: "", external: false };
type ResearchDraft = typeof emptyResearchDraft;

export function ResearchTaskList({ v2, projectId, zh, draft, onDraft, onClose }: {
  v2: ResearchApi; projectId: string | undefined; zh: boolean; onClose: () => void;
  draft?: ResearchDraft; onDraft?: (next: ResearchDraft) => void;
}) {
  const t = (cn: string, en: string) => zh ? cn : en;
  const [localDraft, setLocalDraft] = useState(emptyResearchDraft);
  const [creating, setCreating] = useState(!!draft);
  const fields = draft ?? localDraft;
  const update = onDraft ?? setLocalDraft;
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const read = useCallback((signal: AbortSignal) => v2.listDeepResearch(projectId, signal, cursor), [v2, projectId, cursor]);
  const { value: page, failed, refresh } = useLiveSharedRead(read, "local-core");
  const [expanded, setExpanded] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);
  const saving = useRef(false);

  function navigate(next: string[]) {
    setExpanded([]);
    setActionFailed(false);
    setCursors(next);
  }

  async function changeTask(change: () => Promise<DeepResearchRunRecord>) {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setActionFailed(false);
    try {
      await change();
      if (cursors.length) navigate([]);
      else refresh();
    } catch {
      setActionFailed(true);
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  const next = page?.nextCursor;
  return <>
    {!draft && <button type="button" className="button button--quiet" aria-expanded={creating}
      onClick={() => setCreating(open => !open)}>{creating ? t("收起", "Collapse") : t("新建专题检索", "New saved search")}</button>}
    {creating && <form className="studio-form" onSubmit={event => {
      event.preventDefault();
      const topic = fields.topic.trim();
      if (!topic) return;
      void changeTask(async () => {
        const result = await v2.startDeepResearch({ ...(projectId && { projectId }), topic,
          researchQuestion: fields.question.trim() || topic, useExternalDatabases: fields.external, background: true });
        update(emptyResearchDraft);
        if (!draft) setCreating(false);
        return result;
      });
    }}>
      <input type="text" required maxLength={300} disabled={busy} style={{ flex: 1, minWidth: 200 }}
        aria-label={t("研究主题", "Research topic")} placeholder={t("研究主题（如：元代海运与大都供给）", "Research topic")}
        value={fields.topic} onChange={event => update({ ...fields, topic: event.target.value })} />
      <label><input type="checkbox" checked={fields.external} disabled={busy}
        onChange={event => update({ ...fields, external: event.target.checked })} />{t("联合外部学术库", "Include external databases")}</label>
      <textarea maxLength={4000} disabled={busy} rows={2} aria-label={t("核验重点（选填）", "Research question (optional)")}
        placeholder={t("具体研究问题与核验重点（选填）", "Research question (optional)…")} value={fields.question}
        onChange={event => update({ ...fields, question: event.target.value })} />
      <button type="submit" className="button button--primary" disabled={busy || !fields.topic.trim()}>{t("开始检索", "Start search")}</button>
    </form>}
    {failed ? <p className="studio-error" role="alert">{t("无法读取专题检索。", "Could not load saved searches.")}
      <button type="button" className="button button--quiet" onClick={refresh}>{t("重试", "Retry")}</button></p>
      : !page ? <p role="status">{t("正在读取专题检索…", "Loading saved searches…")}</p>
      : !page.runs.length && <p>{t("暂无专题检索。", "No saved searches yet.")}</p>}
    {actionFailed && <p className="studio-error" role="alert">{t("请核对任务状态后重试。", "Check the task status before retrying.")}</p>}
    <div className="studio-list">
      {page?.runs.map(r => (
        <div key={r.id} className="studio-row">
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="studio-row-title">{r.topic} <span className="studio-pill">{researchRunLabel(r, zh)}</span></div>
            <time className="studio-row-meta" dateTime={r.updatedAt}>{new Date(r.updatedAt).toLocaleString(zh ? "zh-CN" : "en", {
              dateStyle: "medium", timeStyle: "short",
            })}</time>
            {(r.status === "planned" || r.status === "running" || r.status === "paused") && <div className="studio-actions">
              {researchRunActions(r).map(action =>
                <button type="button" key={action} className="button button--quiet" disabled={busy}
                  onClick={() => void changeTask(() => v2.controlDeepResearch(r.id, action))}>
                  {action === "pause" ? t("暂停", "Pause") : action === "resume" ? t("继续", "Resume") : t("取消任务", "Cancel task")}
                </button>)}
            </div>}
            {(r.hasReport || "steps" in r) && <div>
              <button type="button" className="button button--quiet" aria-expanded={expanded.includes(r.id)}
                onClick={() => setExpanded(ids => ids.includes(r.id) ? ids.filter(id => id !== r.id) : [...ids, r.id])}>
                {t("检索步骤与报告", "Search steps and report")}
              </button>
              {expanded.includes(r.id) && <ResearchReport v2={v2} task={r} zh={zh} onClose={onClose} />}
            </div>}
          </div>
        </div>
      ))}
    </div>
    {(cursor || next) && <div className="studio-actions">
      {cursor && <button type="button" className="button button--quiet" disabled={busy} onClick={() => navigate(cursors.slice(0, -1))}>{t("上一页", "Previous")}</button>}
      {next && <button type="button" className="button button--quiet" disabled={busy} onClick={() => navigate([...cursors, next])}>{t("下一页", "Next")}</button>}
    </div>}
  </>;
}
