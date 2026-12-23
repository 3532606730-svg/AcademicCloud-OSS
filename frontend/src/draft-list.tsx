import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from "react";
import { FileIcon, MoreIcon } from "./icons.tsx";
import { formatDate, type Language } from "./i18n.ts";
import { WorkbenchContextMenu, type WorkbenchMenuItem } from "./workbench-context-menu.tsx";
import type { ManuscriptSummaryView, ResearchProjectSummary } from "./manuscript-api.ts";
import "./draft-list.css";

export interface DraftActions {
  open: (draft: ManuscriptSummaryView) => void;
  rename: (draft: ManuscriptSummaryView, title: string) => Promise<boolean>;
  archive: (draft: ManuscriptSummaryView, archived: boolean) => Promise<boolean>;
  share?: ((draft: ManuscriptSummaryView, trigger: HTMLElement) => void) | undefined;
}

function DraftRow({ draft, showProject, language, actions }: {
  draft: ManuscriptSummaryView; showProject: boolean; language: Language; actions: DraftActions;
}) {
  const zh = language === "zh-CN";
  const [name, setName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState<{ trigger: HTMLElement; x: number; y: number } | null>(null);
  async function rename(event?: FormEvent) {
    event?.preventDefault();
    if (name === null || busy) return;
    const title = name.trim();
    if (!title || title === draft.title) { setName(null); return; }
    setBusy(true);
    try { if (await actions.rename(draft, title)) setName(null); } finally { setBusy(false); }
  }
  const items: WorkbenchMenuItem[] = draft.archivedAt
    ? [{ label: zh ? "恢复到文稿列表" : "Restore", onSelect: () => { void actions.archive(draft, false); } }]
    : [
      { label: zh ? "打开" : "Open", onSelect: () => actions.open(draft) },
      { label: zh ? "重命名" : "Rename", onSelect: () => setName(draft.title) },
      ...(actions.share ? [{ label: zh ? "共享…" : "Share…", onSelect: (trigger: HTMLElement) => actions.share!(draft, trigger) }] : []),
      { label: zh ? "归档" : "Archive", onSelect: () => { void actions.archive(draft, true); } },
    ];
  const more = zh ? `文稿操作：${draft.title}` : `Draft actions: ${draft.title}`;
  return <li className="draft-row" onContextMenu={event => {
    event.preventDefault();
    const trigger = event.currentTarget.querySelector<HTMLElement>(".draft-more") ?? event.currentTarget;
    setMenu({ trigger, x: event.clientX, y: event.clientY });
  }}>
    <FileIcon size={17}/>
    {name === null
      ? <button type="button" className="draft-open" disabled={!!draft.archivedAt} title={draft.title} onClick={() => actions.open(draft)}>{draft.title}</button>
      : <form onSubmit={event => void rename(event)}><input autoFocus aria-label={zh ? "文稿名称" : "Draft name"} value={name} maxLength={240} disabled={busy}
          onFocus={event => event.target.select()} onChange={event => setName(event.target.value)} onBlur={() => void rename()}
          onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setName(null); } }}/></form>}
    {showProject && <span className="draft-project" title={draft.projectTitle}>{draft.projectTitle}</span>}
    <span className="draft-size">{zh ? `${draft.wordCount.toLocaleString()} 字${draft.footnoteCount ? ` · ${draft.footnoteCount} 条注释` : ""}`
      : `${draft.wordCount.toLocaleString()} words${draft.footnoteCount ? ` · ${draft.footnoteCount} notes` : ""}`}</span>
    <time dateTime={draft.updatedAt}>{formatDate(draft.updatedAt, language)}</time>
    <button type="button" className="draft-more" aria-haspopup="menu" title={more} aria-label={more} onClick={event => {
      const box = event.currentTarget.getBoundingClientRect();
      setMenu({ trigger: event.currentTarget, x: box.right - 160, y: box.bottom + 4 });
    }}><MoreIcon size={17}/></button>
    {menu && <WorkbenchContextMenu {...menu} label={more} items={items} disabled={busy} onClose={() => setMenu(null)}/>}
  </li>;
}

/** Drafts as plain rows, newest first. Archived ones wait behind a line of their own. */
export function DraftList({ drafts, showProject = false, language, actions }: {
  drafts: readonly ManuscriptSummaryView[]; showProject?: boolean; language: Language; actions: DraftActions;
}) {
  const zh = language === "zh-CN";
  const newest = [...drafts].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const current = newest.filter(draft => !draft.archivedAt), archived = newest.filter(draft => draft.archivedAt);
  const rows = (items: ManuscriptSummaryView[]) => <ul className="draft-list" data-projects={showProject || undefined}>{items.map(draft =>
    <DraftRow key={draft.id} draft={draft} showProject={showProject} language={language} actions={actions}/>)}</ul>;
  return <>
    {current.length > 0 && rows(current)}
    {archived.length > 0 && <details className="draft-archive"><summary>{zh ? `已归档的文稿（${archived.length}）` : `Archived drafts (${archived.length})`}</summary>{rows(archived)}</details>}
  </>;
}

/** Create or import a draft. Several projects ask once where it belongs; one or none needs no question. */
export function NewDraftButtons({ projects, projectId, language, busy, importing, request = 0, onRequestHandled, onCreate, onImport }: {
  projects: readonly ResearchProjectSummary[]; projectId: string | null; language: Language; busy: boolean; importing: boolean;
  /** Raised by the sidebar and the native menu to start a draft from anywhere. */
  request?: number;
  onRequestHandled?: (() => void) | undefined;
  onCreate: (projectId: string | null) => void; onImport: (file: File, projectId: string | null) => void;
}) {
  const zh = language === "zh-CN";
  const create = useRef<HTMLButtonElement>(null), file = useRef<HTMLInputElement>(null);
  const target = useRef<string | null>(null);
  const [menu, setMenu] = useState<{ trigger: HTMLElement; x: number; y: number; run: (projectId: string | null) => void } | null>(null);
  function choose(trigger: HTMLElement, run: (projectId: string | null) => void) {
    if (projectId || projects.length < 2) { run(projectId ?? projects[0]?.id ?? null); return; }
    const box = trigger.getBoundingClientRect();
    setMenu({ trigger, x: box.left, y: box.bottom + 4, run });
  }
  const start = useEffectEvent(() => { onRequestHandled?.(); if (create.current) choose(create.current, onCreate); });
  useEffect(() => { if (request) start(); }, [request]);
  return <div className="draft-create">
    <button type="button" className="button button--quiet" disabled={importing} aria-busy={importing}
      onClick={event => choose(event.currentTarget, id => { target.current = id; file.current?.click(); })}>
      {importing ? (zh ? "正在导入 Word…" : "Importing Word…") : (zh ? "导入 Word" : "Import Word")}</button>
    <input ref={file} type="file" hidden aria-label={zh ? "选择 Word 文件" : "Choose a Word file"} accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      onChange={event => { const chosen = event.target.files?.[0]; event.target.value = ""; if (chosen) onImport(chosen, target.current ?? projectId ?? projects[0]?.id ?? null); }}/>
    <button ref={create} type="button" className="button button--primary" disabled={busy} onClick={event => choose(event.currentTarget, onCreate)}>{zh ? "新建文稿" : "New draft"}</button>
    {menu && <WorkbenchContextMenu trigger={menu.trigger} x={menu.x} y={menu.y} disabled={false} onClose={() => setMenu(null)} label={zh ? "放在哪个课题" : "Choose a project"}
      items={projects.map((project, index) => ({ label: project.title, ...(index === 0 && { group: zh ? "放在哪个课题？" : "Which project?" }), onSelect: () => menu.run(project.id) }))}/>}
  </div>;
}
