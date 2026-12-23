import { useEffect, useState } from "react";
import { DraftList, NewDraftButtons, type DraftActions } from "./draft-list.tsx";
import type { Language } from "./i18n.ts";
import type { ManuscriptsApi, ManuscriptSummaryView, ResearchProjectSummary } from "./manuscript-api.ts";

/** Every draft of the researcher in one place. A project only narrows the list. */
export function WritingHome({ api, projects, projectId, language, revision, busy, importing, request, onRequestHandled, actions, onFilter, onCreate, onImport, onShared }: {
  api: ManuscriptsApi; projects: ResearchProjectSummary[]; projectId: string | null; language: Language; revision: string;
  busy: boolean; importing: boolean; request: number; onRequestHandled?: (() => void) | undefined; actions: DraftActions;
  onFilter: (projectId: string | null) => void; onCreate: (projectId: string | null) => void; onImport: (file: File, projectId: string | null) => void;
  onShared?: ((trigger: HTMLElement) => void) | undefined;
}) {
  const zh = language === "zh-CN";
  const [drafts, setDrafts] = useState<ManuscriptSummaryView[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void api.listManuscripts(undefined, controller.signal, true).then(rows => {
      if (controller.signal.aborted) return;
      setDrafts(rows); setFailed(false);
    }, () => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [api, revision, retry]);
  useEffect(() => {
    const refresh = () => setRetry(value => value + 1);
    window.addEventListener("academiccloud:operation-committed", refresh);
    return () => window.removeEventListener("academiccloud:operation-committed", refresh);
  }, []);
  const shown = drafts?.filter(draft => !projectId || draft.projectId === projectId) ?? [];
  const project = projects.find(item => item.id === projectId);
  return <section className="writing-home" aria-labelledby="writing-home-title">
    <header>
      <h1 id="writing-home-title">{zh ? "写作" : "Writing"}</h1>
      <NewDraftButtons projects={projects} projectId={projectId} language={language} busy={busy} importing={importing} request={request} onRequestHandled={onRequestHandled} onCreate={onCreate} onImport={onImport}/>
    </header>
    <div className="writing-home-tools">
      {projects.length > 1 && <label>{zh ? "课题" : "Project"}
        <select value={projectId ?? ""} onChange={event => onFilter(event.target.value || null)}>
          <option value="">{zh ? "全部课题" : "All projects"}</option>
          {projects.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select></label>}
      {onShared && <button type="button" className="button button--quiet" onClick={event => onShared(event.currentTarget)}>{zh ? "协作稿" : "Shared manuscripts"}</button>}
    </div>
    {failed ? <p className="writing-home-empty" role="alert">{zh ? "暂时读不到文稿列表。" : "The list of drafts is unavailable right now."} <button type="button" className="button button--small" onClick={() => setRetry(value => value + 1)}>{zh ? "重试" : "Retry"}</button></p>
      : !drafts ? <p className="writing-home-empty" role="status">{zh ? "正在读取文稿…" : "Loading drafts…"}</p>
      : shown.length ? <DraftList drafts={shown} showProject={!project && projects.length > 1} language={language} actions={actions}/>
      : <div className="writing-home-empty"><strong>{project ? (zh ? `「${project.title}」还没有文稿` : `No drafts in “${project.title}” yet`) : (zh ? "还没有文稿" : "No drafts yet")}</strong>
          {zh ? "点「新建文稿」直接开始写，或导入一份已有的 Word 文稿。标题、引文格式和所属课题以后都能再改。" : "Start with “New draft”, or import a Word file you already have. The title and citation style can be changed later."}</div>}
  </section>;
}
