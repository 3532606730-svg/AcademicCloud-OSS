import { useEffect, useRef, useState } from "react";
import { isImeKey } from "./ime-key.ts";
import type { ManuscriptsApi, ResearchProjectSummary } from "./manuscript-api.ts";

const LAST_PROJECT = "academiccloud.writing.lastProjectId";
/** The project a researcher worked in last stays the first choice after a restart, too. */
export function lastWritingProject(): string | undefined {
  try { return window.sessionStorage.getItem(LAST_PROJECT) ?? window.localStorage.getItem(LAST_PROJECT) ?? undefined; }
  catch { return undefined; }
}
export function rememberWritingProject(id: string): void {
  try { window.sessionStorage.setItem(LAST_PROJECT, id); window.localStorage.setItem(LAST_PROJECT, id); }
  catch { /* Storage may be disabled. */ }
}

export function ProjectTarget({ api, selected, select, busy, zh, writing = false }: {
  api: ManuscriptsApi;
  selected: ResearchProjectSummary | undefined;
  select: (project: ResearchProjectSummary | undefined) => void;
  busy: boolean;
  zh: boolean;
  writing?: boolean;
}) {
  const [projects, setProjects] = useState<ResearchProjectSummary[]>();
  const [error, setError] = useState<"list" | "create">();
  const [retry, setRetry] = useState(0);
  const [draft, setDraft] = useState<string>();
  const [creating, setCreating] = useState(false);
  const previous = useRef<ResearchProjectSummary | undefined>(undefined);
  const session = useRef<AbortController | null>(null);
  const t = (cn: string, en: string) => zh ? cn : en;

  useEffect(() => {
    const controller = new AbortController();
    session.current = controller;
    setProjects(undefined);
    setError(undefined);
    setDraft(undefined);
    setCreating(false);
    previous.current = undefined;
    const preferred = selected?.id;
    select(undefined);
    void api.listProjects(false, controller.signal).then(items => {
      if (controller.signal.aborted) return;
      const available = items.filter(project => !project.archivedAt && project.status !== "archived");
      setProjects(available);
      let last = preferred;
      if (writing && !last) {
        last = lastWritingProject();
      }
      select(available.find(p => p.id === last) ?? (writing || available.length === 1 ? available[0] : undefined));
      if (!available.length) setDraft("");
    }).catch(() => { if (!controller.signal.aborted) setError("list"); });
    return () => controller.abort();
  }, [api, retry, select, writing]); // Read the preferred selection only when loading the list.

  async function create() {
    const title = draft?.trim();
    const controller = session.current;
    if (!title || busy || creating || !controller || controller.signal.aborted) return;
    setCreating(true);
    setError(undefined);
    try {
      const project = await api.createProject({ title });
      if (controller.signal.aborted) return;
      setProjects(items => [project, ...(items ?? [])]);
      select(project);
      setDraft(undefined);
    } catch {
      if (!controller.signal.aborted) setError("create");
    } finally {
      if (!controller.signal.aborted) setCreating(false);
    }
  }

  if (error === "list") return <button type="button" onClick={() => setRetry(n => n + 1)}>{t("重新读取课题", "Reload projects")}</button>;
  if (!projects) return <span role="status">{t("正在读取课题…", "Loading projects…")}</span>;
  return <div className="intake-project-target">
    {draft === undefined ? <>
      <label className={writing ? "ms-picker-field" : undefined}>
        <span>{writing ? t("目标课题", "Target research project") : t("书目保存到课题", "Save references to project")}</span>
        <select disabled={busy} value={selected?.id ?? ""} onChange={event => select(projects.find(p => p.id === event.target.value))}>
          {!writing && <option value="">{t("选择我的课题", "Choose my project")}</option>}
          {projects.map(p => <option key={p.id} value={p.id}>{p.title}{writing && (zh
            ? ` (${p.sourceCount} 文献 · ${p.manuscriptCount} 文稿)` : ` (${p.sourceCount} sources · ${p.manuscriptCount} drafts)`)}</option>)}
        </select>
      </label>
      <button type="button" className="button button--quiet" disabled={busy} onClick={() => {
        previous.current = selected;
        select(undefined);
        setDraft("");
      }}>{t("新建课题", "New project")}</button>
    </> : <div className="ms-picker-quick-create">
      <input type="text" autoFocus={!!projects.length} aria-label={t("新课题名称", "New project title")}
        placeholder={t("新课题名称", "New project title")} maxLength={240} disabled={busy || creating}
        value={draft} onChange={event => setDraft(event.target.value)} onKeyDown={event => {
          if (event.key !== "Enter" || isImeKey(event.nativeEvent)) return;
          event.preventDefault();
          if (!event.repeat) void create();
        }} />
      <button type="button" className="button" disabled={!draft.trim() || busy || creating} onClick={() => void create()}>
        {creating ? t("正在创建…", "Creating…") : t("创建课题", "Create project")}
      </button>
      {!!projects.length && <button type="button" className="button button--quiet" disabled={busy || creating} onClick={() => {
        select(previous.current);
        setError(undefined);
        setDraft(undefined);
      }}>{t("取消", "Cancel")}</button>}
    </div>}
    {error === "create" && <span role="alert">{t("未能确认课题已创建，请检查课题列表。", "Could not confirm creation. Check your projects.")}</span>}
  </div>;
}
