import { useEffect, useRef, useState, type FormEvent } from "react";
import type { AcademicCloudApi } from "./api.ts";
import { formatDate, type Language } from "./i18n.ts";
import type { ProjectDetailResponse, ResearchProjectSummary } from "./manuscript-api.ts";
import type { OpenSourcePageTarget } from "./manuscript-sidebar.tsx";
import "./research-project-directory.css";

export type ProjectSection = "overview" | "sources" | "evidence" | "manuscripts";
type WritingTarget = { projectId: string; manuscriptId: string };
interface Activity { id: string; title: string; context: string; updatedAt: string; open?: (() => void) | undefined }

function RecentActivity({ entries, language }: { entries: Activity[]; language: Language }) {
  if (!entries.length) return null;
  return <section className="project-activity"><h2>{language === "zh-CN" ? "最近活动" : "Recent activity"}</h2>
    <ul>{entries.slice().sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).slice(0, 6).map(item =>
      <li key={item.id}><div>{item.open ? <button type="button" onClick={item.open}>{item.title}</button> : <strong>{item.title}</strong>}
        <small>{item.context}</small></div><time dateTime={item.updatedAt}>{formatDate(item.updatedAt, language)}</time></li>)}</ul>
  </section>;
}

export function ResearchProjectOverview({ detail, language, onTab, onDraft }: {
  detail: ProjectDetailResponse; language: Language; onTab: (section: ProjectSection) => void; onDraft: (id: string) => void;
}) {
  const zh = language === "zh-CN";
  const entries: Activity[] = [
    ...detail.sources.map(source => ({ id: "source-" + source.id, title: source.displayTitle, context: zh ? "文献" : "Source", updatedAt: source.updatedAt, open: () => onTab("sources") })),
    ...detail.evidence.map(note => ({ id: "note-" + note.id, title: note.analysisNote || note.originalText || note.translationText || note.sourceTitle || (zh ? "研究笔记" : "Research note"), context: zh ? "笔记" : "Note", updatedAt: note.updatedAt, open: () => onTab("evidence") })),
    ...detail.manuscripts.map(draft => ({ id: "draft-" + draft.id, title: draft.title, context: zh ? "文稿" : "Manuscript", updatedAt: draft.updatedAt, open: () => onDraft(draft.id) })),
  ];
  return <section className="ms-section-body project-overview">
    {detail.project.description && <p>{detail.project.description}</p>}
    <p className="ms-muted-note">{zh ? "最近修改" : "Last updated"} <time dateTime={detail.project.updatedAt}>{formatDate(detail.project.updatedAt, language)}</time></p>
    {entries.length ? <RecentActivity entries={entries} language={language} /> :
      <button type="button" className="button" onClick={() => onTab("sources")}>{zh ? "添加课题资料" : "Add project sources"}</button>}
  </section>;
}

function RecentResearch({ api, language, onWriting, onSource }: {
  api: AcademicCloudApi; language: Language; onWriting?: ((target: WritingTarget) => void) | undefined;
  onSource?: ((target: OpenSourcePageTarget) => void) | undefined;
}) {
  const [entries, setEntries] = useState<Activity[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [revision, setRevision] = useState(0);
  const zh = language === "zh-CN";
  const actions = useRef({ onWriting, onSource });
  actions.current = { onWriting, onSource };
  useEffect(() => {
    const controller = new AbortController();
    setEntries([]); setUnavailable(false);
    const drafts = api.manuscripts?.listManuscripts?.(undefined, controller.signal) ?? Promise.resolve([]);
    const reading = api.workspace?.recent(undefined, controller.signal) ?? Promise.resolve(null);
    void Promise.allSettled([drafts, reading]).then(([manuscripts, recent]) => {
      if (controller.signal.aborted) return;
      const result: Activity[] = [];
      if (manuscripts.status === "fulfilled") for (const draft of manuscripts.value) {
        if (!draft.archivedAt) result.push({ id: "draft-" + draft.id, title: draft.title, context: draft.projectTitle, updatedAt: draft.updatedAt,
          open: actions.current.onWriting && (() => actions.current.onWriting?.({ projectId: draft.projectId, manuscriptId: draft.id })) });
      }
      if (recent.status === "fulfilled" && recent.value) {
        const resources = new Map(recent.value.resources.map(resource => [resource.resourceId, resource]));
        for (const item of recent.value.items) {
          const source = resources.get(item.resourceId);
          if (source?.sourceId === item.sourceId) result.push({ id: "reading-" + source.resourceId, title: source.title, context: zh ? `读至 PDF 第 ${item.physicalPage} 页` : `Read to PDF page ${item.physicalPage}`, updatedAt: item.updatedAt,
            open: actions.current.onSource && (() => actions.current.onSource?.({ resourceId: source.resourceId, sourceId: source.sourceId, physicalPage: item.physicalPage })) });
        }
      }
      setEntries(result);
      setUnavailable(recent.status === "rejected" || manuscripts.status === "rejected");
    });
    return () => controller.abort();
  }, [api.manuscripts, api.workspace, zh, revision]);
  return <><RecentActivity entries={entries} language={language} />{unavailable && <p className="project-activity-error" role="status">
    {zh ? "部分最近活动暂时无法读取。" : "Some recent activity is unavailable."} <button type="button" className="button button--quiet" onClick={() => setRevision(n => n + 1)}>{zh ? "重试" : "Retry"}</button></p>}</>;
}

export function ResearchProjectDirectory({ api, projects, language, loading, title, question, setTitle, setQuestion, onSelect, onCreate, onReading, onWriting, onSource, newProjectRequest = 0, onNewProjectOpened }: {
  api: AcademicCloudApi; projects: ResearchProjectSummary[]; language: Language; loading: boolean;
  newProjectRequest?: number;
  onNewProjectOpened?: (() => void) | undefined;
  title: string; question: string; setTitle: (value: string) => void; setQuestion: (value: string) => void;
  onSelect: (id: string) => void; onCreate: (title: string, question: string) => Promise<boolean>;
  onReading?: (() => void) | undefined; onWriting?: ((target: WritingTarget) => void) | undefined; onSource?: ((target: OpenSourcePageTarget) => void) | undefined;
}) {
  const zh = language === "zh-CN";
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const titleInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!newProjectRequest) return;
    setCreating(true);
    titleInput.current?.focus();
    onNewProjectOpened?.();
  }, [newProjectRequest, onNewProjectOpened]);
  async function create(event: FormEvent) {
    event.preventDefault();
    if (busy || !title.trim()) return;
    setBusy(true);
    try { if (await onCreate(title.trim(), question.trim())) { setTitle(""); setQuestion(""); setCreating(false); } }
    finally { setBusy(false); }
  }
  return <section className="project-directory" aria-label={zh ? "研究课题" : "Research projects"}>
    <header className="project-directory-heading"><h1>{zh ? "我的研究" : "My research"}</h1>
      {onReading && <button type="button" className="button button--quiet" onClick={onReading}>{zh ? "阅读记录" : "Reading history"}</button>}
      <button type="button" className="button button--primary" aria-expanded={creating} onClick={() => setCreating(value => !value)}>{zh ? "新建课题" : "New project"}</button></header>
    {creating && <form className="ms-inline-form" onSubmit={create}><label>{zh ? "课题名称" : "Project title"}
      <input ref={titleInput} autoFocus value={title} maxLength={240} onChange={event => setTitle(event.target.value)} required /></label>
      <label>{zh ? "研究问题（选填）" : "Research question (optional)"}
        <input value={question} onChange={event => setQuestion(event.target.value)} /></label>
      <button type="submit" className="button" disabled={busy || !title.trim()}>{zh ? "创建" : "Create"}</button></form>}
    {loading ? <p role="status">{zh ? "正在读取课题…" : "Loading projects…"}</p> : projects.length ?
      <ul className="ms-project-list">{[...projects].sort((a,b) => b.updatedAt.localeCompare(a.updatedAt)).map(project => <li key={project.id}>
        <button type="button" className="ms-project-item" onClick={() => onSelect(project.id)}>
          <strong>{project.title}</strong><small>{zh ? `${project.sourceCount} 篇文献 · ${project.evidenceCount} 则笔记 · ${project.manuscriptCount} 份文稿`
            : `${project.sourceCount} sources · ${project.evidenceCount} notes · ${project.manuscriptCount} drafts`}</small>
          <time dateTime={project.updatedAt}>{formatDate(project.updatedAt, language)}</time></button></li>)}</ul>
      : !creating && <p className="project-empty"><strong>{zh ? "还没有研究课题。" : "No research projects yet."}</strong>
        {zh ? "一个课题放着同一项研究的文献、笔记和文稿，助手也会按课题查资料。" : "A project keeps the sources, notes and drafts of one study together, and the assistant works from it."}</p>}
      <RecentResearch api={api} language={language} onSource={onSource} onWriting={onWriting} />
  </section>;
}
