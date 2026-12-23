import { useEffect, useState } from "react";
import type { AcademicCloudApi } from "./api.ts";
import type { ManuscriptSummaryView, ResearchProjectSummary } from "./manuscript-api.ts";

const SHOWN = 6;
type Named = { id: string; title: string };

export interface WorkbenchResearch {
  projects: ResearchProjectSummary[];
  drafts: ManuscriptSummaryView[];
}
const NOTHING: WorkbenchResearch = { projects: [], drafts: [] };

/** Projects and drafts for the sidebar, newest first. `revision` changes when the workbench saved one of them. */
export function useWorkbenchResearch(api: AcademicCloudApi, enabled: boolean, revision: string): WorkbenchResearch {
  const manuscripts = api.manuscripts;
  const [state, setState] = useState<WorkbenchResearch>(NOTHING);
  useEffect(() => { setState(NOTHING); }, [manuscripts]);
  useEffect(() => {
    if (!enabled || !manuscripts?.listProjects || !manuscripts.listManuscripts) return;
    const controller = new AbortController();
    const newest = <T extends { updatedAt: string; archivedAt?: string | null }>(rows: T[]) =>
      rows.filter(row => !row.archivedAt).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const load = () => {
      if (document.hidden) return;
      void Promise.allSettled([manuscripts.listProjects(false, controller.signal), manuscripts.listManuscripts(undefined, controller.signal)])
        .then(([projects, drafts]) => {
          if (controller.signal.aborted) return;
          setState(previous => ({
            projects: projects.status === "fulfilled" ? newest(projects.value ?? []) : previous.projects,
            drafts: drafts.status === "fulfilled" ? newest(drafts.value ?? []) : previous.drafts,
          }));
        });
    };
    const timer = window.setTimeout(load, 150);
    window.addEventListener("focus", load);
    return () => { window.clearTimeout(timer); controller.abort(); window.removeEventListener("focus", load); };
  }, [manuscripts, enabled, revision]);
  return state;
}

/** A short list under its place in the sidebar. The rest is one click away on the page itself. */
export function RailList<T extends Named>({ label, items, activeId, more, onOpen, onMore }: {
  label: string; items: T[]; activeId?: string | null | undefined; more: string;
  onOpen: (item: T, trigger: HTMLElement) => void; onMore: (trigger: HTMLElement) => void;
}) {
  if (!items.length) return null;
  const head = items.slice(0, SHOWN);
  const active = items.find(item => item.id === activeId);
  const shown = active && !head.includes(active) ? [...head.slice(0, SHOWN - 1), active] : head;
  return <ul className="rail-list" aria-label={label}>
    {shown.map(item => <li key={item.id}><button type="button" title={item.title} aria-current={item.id === activeId ? "true" : undefined}
      onClick={event => onOpen(item, event.currentTarget)}><span>{item.title}</span></button></li>)}
    {items.length > SHOWN && <li><button type="button" className="rail-list-more" onClick={event => onMore(event.currentTarget)}><span>{more}</span></button></li>}
  </ul>;
}
