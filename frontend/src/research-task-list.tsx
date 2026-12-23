import { useCallback, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AcademicCloudApi } from "./api.ts";
import type { DeepResearchRunRecord, ResearchTaskSummary } from "./scholarly-v2-api.ts";
import { renderReport, sourceName, stepSummary } from "../../backend/src/research-agent/deep-research-report.ts";
import { searchTerms } from "../../backend/src/research-agent/search-terms.ts";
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
    return zh ? "已完成，有学术库没有回应" : "External search incomplete";
  }
  const labels = { planned: ["等待开始", "Queued"], running: ["正在检索", "Running"], paused: ["已暂停", "Paused"],
    completed: ["已完成", "Search complete"], failed: ["没有完成", "Failed"], cancelled: ["已取消", "Cancelled"] } as const;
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
  // One line per document with the pages that were found in it.
  const originals = new Map<string, { resourceId: string; sourceId: string; title: string; pages: number[] }>();
  for (const { original, title, physicalPage } of report.findings) {
    if (!original) continue;
    const key = JSON.stringify([original.resourceId, original.sourceId]);
    const found = originals.get(key) ?? { ...original, title, pages: [] };
    if (physicalPage && !found.pages.includes(physicalPage)) found.pages.push(physicalPage);
    originals.set(key, found);
  }
  const own = report.findings.filter(f => f.provenanceTier === "personal_corpus" && !f.original);
  const plain = report.plan?.reportVersion === 5;
  const openSource = assistant?.context.openSource;
  const open = (resourceId: string, sourceId: string, page: number) => {
    onClose();
    if (assistant?.presentation === "expanded") assistant.setPresentation("dock");
    openSource?.(resourceId, sourceId, page);
  };
  const external = report.steps.find(step => step.role === "database_search");
  const link = (f: (typeof records)[number]) => f.url
    ? <a href={f.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{f.title}</a> : f.title;
  return <>
    {!plain && <p className="studio-row-meta">{zh ? "馆藏与个人研究" : "Library and research"} {report.provenanceSummary.personalCorpus}
      {" · "}{zh ? "学术库" : "Academic databases"} {report.provenanceSummary.academicDatabase}</p>}
    {report.status === "completed" && assistant?.available && <button type="button" className="button button--primary" onClick={() => {
      onClose();
      assistant.ask({ savedSearch: { id: report.id, projectId: report.projectId, topic: report.topic }, send: false });
    }}>{zh ? "基于此检索继续研究" : "Continue from this search"}</button>}
    {!!originals.size && openSource && <section className="studio-hits">
      <h4>{zh ? "资料库里的文献" : "In your library"} <small>{originals.size}</small></h4>
      <ul>{[...originals.values()].map(({ title, resourceId, sourceId, pages }) => <li key={resourceId + sourceId}>
        {pages.length ? <span>{title}</span> : <button type="button" aria-label={`${zh ? "打开原件" : "Open original"} · ${title}`}
          onClick={() => open(resourceId, sourceId, 1)}>{title}</button>}
        {[...pages].sort((a, b) => a - b).map(page => <button key={page} type="button" className="studio-hit-page"
          aria-label={`${zh ? "打开原件" : "Open original"} · ${title} · ${zh ? `第 ${page} 页` : `p. ${page}`}`}
          onClick={() => open(resourceId, sourceId, page)}>{zh ? `第 ${page} 页` : `p. ${page}`}</button>)}
      </li>)}</ul>
    </section>}
    {plain && own.length > 0 && <section className="studio-hits">
      <h4>{zh ? "笔记、文稿和其他记录" : "Notes, drafts and other records"} <small>{own.length}</small></h4>
      <ul>{own.map((f, n) => <li key={n}><span>{f.title}</span> <small>{zh ? f.sourceLabel : sourceName(f.sourceLabel)}</small>
        {f.excerpt && <p>{f.excerpt}</p>}</li>)}</ul>
    </section>}
    {plain && (records.length > 0 || external) && <section className="studio-hits">
      <h4>{zh ? "公开学术库" : "Academic databases"} <small>{records.length}</small></h4>
      {records.length > 0 && <ol>{records.map((f, n) => <li key={n}>{link(f)} <small>{f.sourceLabel} · {f.locator}</small>
        {f.excerpt && <p>{f.excerpt}</p>}</li>)}</ol>}
      {external && <p className="studio-row-meta">{stepSummary(external, zh)}</p>}
    </section>}
    {plain && report.findings.length === 0 && <p className="studio-empty">{zh ? "没有查到。换几个检索词再试，例如书名、人名或原文里的词。" : "Nothing was found. Try other search words, such as titles, names or words from the source."}</p>}
    {markdown && !plain && <AnswerMarkdown text={markdown} approvedExternalUrls={report.findings.flatMap(f => f.url ? [f.url] : [])} />}
    {markdown && plain && <details><summary>{zh ? "可以存档的检索记录" : "Record of this search"}</summary>
      <AnswerMarkdown text={markdown} approvedExternalUrls={report.findings.flatMap(f => f.url ? [f.url] : [])} />
      {report.reproducibilityHash && <small>SHA-256 · {report.reproducibilityHash}</small>}</details>}
    {!plain && records.length > 0 && <details>
      <summary>{zh ? "全部数据库题录" : "All database records"} ({records.length})</summary>
      <ol>{records.map((f, n) => <li key={n}>
        {link(f)}
        {" · "}{f.sourceLabel}{" · "}{f.locator}</li>)}</ol>
    </details>}
    {!(plain && markdown) && <details open={!report.reportMarkdown}>
      <summary>{zh ? "检索记录" : "Search log"}</summary>
      <ol>{report.steps.map(step => <li key={step.index}>{stepSummary(step, zh)}</li>)}</ol>
      {report.reproducibilityHash && <small>SHA-256 · {report.reproducibilityHash}</small>}
    </details>}
  </>;
}

/** `terms` stays null until the researcher changes the words taken from the topic. */
export const emptyResearchDraft = { topic: "", question: "", external: false, terms: null as string | null };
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
        const localQueries = fields.terms?.split(/[、,，;；\n]+/u).map(term => term.trim().slice(0, 300)).filter(Boolean).slice(0, 16);
        const result = await v2.startDeepResearch({ ...(projectId && { projectId }), topic, ...(localQueries?.length && { localQueries }),
          researchQuestion: fields.question.trim() || topic, useExternalDatabases: fields.external, background: true });
        update(emptyResearchDraft);
        if (!draft) setCreating(false);
        return result;
      });
    }}>
      <input type="text" className="studio-wide" required maxLength={300} disabled={busy}
        aria-label={t("研究主题", "Research topic")} placeholder={t("想查的主题，如「元代海运与大都供给」", "Research topic")}
        value={fields.topic} onChange={event => update({ ...fields, topic: event.target.value })} />
      <textarea maxLength={4000} disabled={busy} rows={2} aria-label={t("核验重点（选填）", "Research question (optional)")}
        placeholder={t("具体想弄清什么、要特别核对什么（可不填）", "Research question (optional)…")} value={fields.question}
        onChange={event => update({ ...fields, question: event.target.value })} />
      {fields.topic.trim() && <label className="studio-terms"><span>{t("检索词", "Search words")}</span>
        <input type="text" maxLength={2000} disabled={busy} value={fields.terms ?? searchTerms(fields.topic, fields.question).join(zh ? "、" : ", ")}
          title={t("在资料库和笔记里逐个去查，可以增删", "Each one is looked up in your library and notes. Add or remove words.")}
          onChange={event => update({ ...fields, terms: event.target.value })} /></label>}
      <label className="studio-check"><input type="checkbox" checked={fields.external} disabled={busy}
        onChange={event => update({ ...fields, external: event.target.checked })} />{t("同时查公开学术库", "Include external databases")}</label>
      <button type="submit" className="button button--primary" disabled={busy || !fields.topic.trim()}>{t("开始检索", "Start search")}</button>
    </form>}
    {failed ? <p className="studio-error" role="alert">{t("无法读取专题检索。", "Could not load saved searches.")}
      <button type="button" className="button button--quiet" onClick={refresh}>{t("重试", "Retry")}</button></p>
      : !page ? <p role="status">{t("正在读取专题检索…", "Loading saved searches…")}</p>
      : !page.runs.length && <p className="studio-empty">{t("还没有专题检索。", "No saved searches yet.")}</p>}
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
