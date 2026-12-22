import { useEffect, useEffectEvent, useLayoutEffect, useState } from "react";
import type { ManuscriptDetailView, ManuscriptsApi, ProjectDetailResponse } from "./manuscript-api.ts";
import { readViewPreference, writeViewPreference } from "./view-context.ts";

interface Tab { id: string; projectId: string; title?: string }

function restore(accountId?: string): Tab[] {
  const saved = readViewPreference<unknown>(accountId, "manuscript-tabs", []);
  if (!Array.isArray(saved)) return [];
  const ids = new Set<string>();
  return saved.flatMap(row => {
    if (!row || typeof row.id !== "string" || typeof row.projectId !== "string" || ids.has(row.id) ||
      ![row.id, row.projectId].every(id => /^[A-Za-z0-9_-]{1,128}$/u.test(id))) return [];
    ids.add(row.id);
    return [{ id: row.id, projectId: row.projectId }];
  });
}

/** The signed-in workbench owns the list. Only identifiers enter its account-scoped session preference. */
export function useManuscriptTabs(accountId: string | undefined, api: ManuscriptsApi | undefined,
  detail: ProjectDetailResponse | null, active: ManuscriptDetailView | null, writing: boolean) {
  const [tabs, setTabs] = useState(() => restore(accountId));
  const projectId = detail?.project.id;
  const hiddenOtherTabs = useEffectEvent(() => tabs.filter(tab => !tab.title && tab.projectId !== projectId));
  useLayoutEffect(() => {
    if (!writing || !active || active.archivedAt) return;
    const { id, title, projectId } = active;
    setTabs(current => {
      const found = current.find(tab => tab.id === id);
      const entry = { id, title, projectId };
      return found ? (found.title === title && found.projectId === projectId ? current : current.map(tab => tab.id === id ? entry : tab)) : [...current, entry];
    });
  }, [writing, active?.id, active?.title, active?.projectId, active?.archivedAt]);
  useEffect(() => {
    if (!writing || !detail) return;
    const rows = new Map(detail.manuscripts.filter(row => !row.archivedAt).map(row => [row.id, row.title]));
    setTabs(current => current.flatMap(tab => {
      if (tab.projectId !== detail.project.id || tab.id === active?.id) return [tab];
      const title = rows.get(tab.id);
      return title ? [{ ...tab, title }] : [];
    }));
  }, [writing, detail, active?.id]);
  useEffect(() => {
    if (!writing || !api || !projectId) return;
    const elsewhere = hiddenOtherTabs();
    if (!elsewhere.length) return;
    const controller = new AbortController();
    const projectIds = new Set(elsewhere.map(tab => tab.projectId));
    for (const id of projectIds) {
      const requested = new Set(elsewhere.filter(tab => tab.projectId === id).map(tab => tab.id));
      void api.listManuscripts(id, controller.signal).then(rows => {
        if (controller.signal.aborted) return;
        const names = new Map(rows.filter(row => row.projectId === id && !row.archivedAt).map(row => [row.id, row.title]));
        setTabs(current => current.flatMap(tab => {
          if (tab.title || !requested.has(tab.id)) return [tab];
          const title = names.get(tab.id);
          return title ? [{ ...tab, title }] : [];
        }));
      }).catch(() => { /* The tab stays hidden until its project can be read. */ });
    }
    return () => controller.abort();
  }, [api, projectId, writing]);
  useEffect(() => { if (writing) writeViewPreference(accountId, "manuscript-tabs", tabs.map(({ id, projectId }) => ({ id, projectId }))); }, [accountId, tabs, writing]);
  return { items: tabs.filter((tab): tab is Required<Tab> => typeof tab.title === "string"),
    remove: (id: string) => setTabs(current => current.filter(tab => tab.id !== id)) };
}

export function ManuscriptTabStrip({ tabs, activeId, zh, open, close, directory, collaboration }: {
  tabs: Required<Tab>[]; activeId?: string; zh: boolean; open: (tab: Required<Tab>) => void;
  close: (id: string) => void; directory: () => void; collaboration?: React.ReactNode;
}) {
  if (!tabs.length && !collaboration) return null;
  return <div className="ms-document-tabs no-print">
    <button type="button" onClick={directory} className="ms-directory-tab" aria-current={activeId ? undefined : "page"}>{zh ? "课题文稿" : "Project drafts"}</button>
    {collaboration}
    <div role="tablist" aria-label={zh ? "打开的文稿" : "Open manuscripts"} onKeyDown={event => {
      const target = event.target as HTMLElement;
      if (target.getAttribute("role") !== "tab") return;
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')], index = buttons.indexOf(target as HTMLButtonElement);
      const next = event.key === "ArrowRight" ? (index + 1) % buttons.length : event.key === "ArrowLeft" ? (index + buttons.length - 1) % buttons.length :
        event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : -1;
      if (next < 0) return;
      event.preventDefault(); buttons[next]?.focus();
    }}>
      {tabs.map((tab, i) => <div key={tab.id} className="ms-document-tab" data-active={activeId === tab.id}>
        <button type="button" role="tab" aria-selected={activeId === tab.id} title={tab.title}
          tabIndex={activeId === tab.id || (!activeId && i === 0) ? 0 : -1} onClick={() => open(tab)}>{tab.title}</button>
        <button type="button" aria-label={zh ? `关闭标签：${tab.title}` : `Close tab: ${tab.title}`} onClick={() => close(tab.id)}>×</button>
      </div>)}
    </div>
  </div>;
}
