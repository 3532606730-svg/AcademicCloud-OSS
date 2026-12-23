import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { ResearchCollection, WorkspaceApi } from "./workspace-api.ts";
import { FolderIcon } from "./icons.tsx";
import { readViewPreference, useHistoryDialog, writeViewPreference } from "./view-context.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import { describeError, type Language } from "./i18n.ts";
import { collectionTreeRows } from "./collection-hierarchy.ts";
import { CollectionEditor } from "./collection-editor.tsx";
import { WorkbenchContextMenu } from "./workbench-context-menu.tsx";

export function useCollectionSyncRevision(accountId?: string) {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const changed = (event: Event) => {
      if (accountId && (event as CustomEvent).detail === accountId) setRevision(value => value + 1);
    };
    window.addEventListener("ac-collections-synced", changed);
    return () => window.removeEventListener("ac-collections-synced", changed);
  }, [accountId]);
  return revision;
}

/** Account-private navigation loads independently of the shared catalogue. */
export function useWorkbenchCollections(api: WorkspaceApi | undefined, accountId: string, enabled: boolean, active: boolean) {
  const [revision, setRevision] = useState(0);
  const syncRevision = useCollectionSyncRevision(accountId);
  const scope = useRef({ api, accountId }); scope.current = { api, accountId };
  const [state, setState] = useState({ api, accountId, items: [] as ResearchCollection[], loading: false, error: null as unknown });
  const matches = state.api === api && state.accountId === accountId;
  useEffect(() => {
    if (!enabled || !active || !api) return;
    const controller = new AbortController();
    setState((current) => ({ api, accountId, items: current.api === api && current.accountId === accountId ? current.items : [], loading: true, error: null }));
    void api.collections(controller.signal).then((items) => {
      if (!controller.signal.aborted) setState({ api, accountId, items, loading: false, error: null });
    }, (error: unknown) => {
      if (!controller.signal.aborted) setState((current) => ({ ...current, loading: false, error }));
    });
    return () => controller.abort();
  }, [api, accountId, enabled, active, revision, syncRevision]);
  return {
    items: matches ? state.items : [],
    loading: enabled && (!matches || state.loading),
    error: matches ? state.error : null,
    reload: () => setRevision((value) => value + 1),
    update: (collection: ResearchCollection) => {
      if (scope.current.api !== api || scope.current.accountId !== accountId) return;
      setState((current) => current.api !== api || current.accountId !== accountId ? current : { ...current, items: current.items.map((item) => item.id === collection.id ? collection : item) });
    },
  };
}
export type WorkbenchCollectionsState = ReturnType<typeof useWorkbenchCollections>;

export function WorkbenchCollectionsNavigation({ api, state, accountId, language, canNavigate, onOpen, onManage, rail = false, activeId }: {
  api?: WorkspaceApi; state: WorkbenchCollectionsState; accountId: string; language: Language;
  canNavigate?: () => boolean;
  /** In the sidebar the tree hangs directly under its place, without a heading of its own. */
  rail?: boolean; activeId?: string | undefined;
  onOpen: (collection: ResearchCollection) => void; onManage?: () => void;
}) {
  const zh = language === "zh-CN";
  const [unfolded, setExpanded] = useState(() => readViewPreference<unknown>(accountId, "workbench-collections-expanded", true) !== false);
  const expanded = rail || unfolded;
  const [collapsed, setCollapsed] = useState(() => {
    const value = readViewPreference<unknown>(accountId, "collection-tree-collapsed", []);
    return new Set<string>(Array.isArray(value) ? value.slice(0, 200).filter((id): id is string => typeof id === "string") : []);
  });
  const [chosenId, setSelectedId] = useState<string | null>(null);
  const selectedId = rail ? activeId ?? null : chosenId;
  const [menu, setMenu] = useState<{ collection: ResearchCollection; trigger: HTMLElement; x: number; y: number } | null>(null);
  const [editor, setEditor] = useState<{ collection?: ResearchCollection; parentId: string | null; trigger: HTMLElement | null } | null>(null);
  useEffect(() => { setEditor(null); setMenu(null); }, [api, accountId]);
  const tree = useRef<HTMLUListElement>(null);
  const rows = collectionTreeRows(state.items, collapsed);
  const tabStopId = rows.some((row) => row.collection.id === selectedId) ? selectedId : rows[0]?.collection.id;
  const toggle = (id: string, collapse: boolean) => setCollapsed((previous) => {
    const next = new Set(previous); if (collapse) next.add(id); else next.delete(id);
    writeViewPreference(accountId, "collection-tree-collapsed", [...next]); return next;
  });
  const focus = (index: number) => tree.current?.querySelectorAll<HTMLButtonElement>('[role="treeitem"]')[index]?.focus();
  const keyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const row = rows[index]!;
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      if (!api) return;
      event.preventDefault(); const box = event.currentTarget.getBoundingClientRect();
      setMenu({ collection: row.collection, trigger: event.currentTarget, x: box.left, y: box.bottom }); return;
    }
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    if (event.key === "ArrowDown") focus(Math.min(rows.length - 1, index + 1));
    if (event.key === "ArrowUp") focus(Math.max(0, index - 1));
    if (event.key === "Home") focus(0);
    if (event.key === "End") focus(rows.length - 1);
    if (event.key === "ArrowRight" && row.hasChildren) { if (collapsed.has(row.collection.id)) toggle(row.collection.id, false); else focus(index + 1); }
    if (event.key === "ArrowLeft") {
      if (row.hasChildren && !collapsed.has(row.collection.id)) toggle(row.collection.id, true);
      else if (row.parentId) focus(rows.findIndex((item) => item.collection.id === row.parentId));
    }
  };
  const empty = !!api && state.error === null && !state.items.length;
  return <section className={rail ? "workbench-collections workbench-collections--rail" : "workbench-collections"} data-empty={empty || undefined} aria-busy={state.loading} aria-label={zh ? "我的收藏集" : "My collections"}>
    {empty && state.loading && <span role="status" className="visually-hidden">{zh ? "正在加载收藏集…" : "Loading collections…"}</span>}
    {!empty && !rail && <button className="workbench-collections-heading" type="button" aria-expanded={expanded} onClick={() => setExpanded((value) => { writeViewPreference(accountId, "workbench-collections-expanded", !value); return !value; })}>
      <span aria-hidden="true">{expanded ? "⌄" : "›"}</span><span>{zh ? "我的收藏集" : "My collections"}</span>
    </button>}
    {!empty && expanded && <>
      {state.loading && !(rail && rows.length) && <p role="status">{zh ? "正在加载…" : "Loading…"}</p>}
      {state.error !== null && <div role="alert"><span>{zh ? "收藏集暂未加载" : "Collections unavailable"}</span><button type="button" onClick={state.reload}>{zh ? "重试" : "Retry"}</button></div>}
      <ul ref={tree} role="tree" aria-label={zh ? "收藏集" : "Collections"}>{rows.map(({ collection, depth, hasChildren }, index) => <li role="none" key={collection.id} className="collection-tree-row">
        {hasChildren && <button type="button" className="collection-tree-toggle" style={{ insetInlineStart: `${depth * 14 + 6}px` }} aria-label={`${collapsed.has(collection.id) ? (zh ? "展开" : "Expand") : (zh ? "折叠" : "Collapse")}: ${collection.name}`} onClick={() => { focus(index); toggle(collection.id, !collapsed.has(collection.id)); }}>{collapsed.has(collection.id) ? "›" : "⌄"}</button>}
        <button type="button" role="treeitem" aria-level={depth + 1} aria-expanded={hasChildren ? !collapsed.has(collection.id) : undefined} aria-selected={selectedId === collection.id} tabIndex={tabStopId === collection.id ? 0 : -1} style={{ paddingInlineStart: `${depth * 14 + 26}px` }} onFocus={() => setSelectedId(collection.id)} onKeyDown={(event) => keyDown(event, index)} onClick={() => { setSelectedId(collection.id); onOpen(collection); }} onContextMenu={(event) => { if (api) { event.preventDefault(); setMenu({ collection, trigger: event.currentTarget, x: event.clientX, y: event.clientY }); } }} title={collection.name}>
          <FolderIcon size={16} /><bdi dir="auto" data-script={/\p{Script=Mongolian}/u.test(collection.name) ? "mongolian" : undefined}>{collection.name}</bdi><small>{collection.itemCount}</small>
        </button>
      </li>)}</ul>
      {!rail && !state.loading && state.error === null && !state.items.some((item) => !item.archivedAt) && <p>{zh ? "还没有收藏集" : "No collections yet"}</p>}
      {onManage && <button className="workbench-collections-manage" type="button" onClick={onManage}>{zh ? "管理收藏集…" : "Manage collections…"}</button>}
    </>}
    {api && (empty || expanded) && <button className={empty ? "collection-empty-action" : "workbench-collections-manage"} type="button"
      onClick={(event) => { if (canNavigate?.() !== false) setEditor({ parentId: null, trigger: event.currentTarget }); }}>
      {zh ? "新建收藏集…" : "New collection…"}
    </button>}
    {menu && api && <WorkbenchContextMenu {...menu} label={zh ? "收藏集操作" : "Collection actions"} disabled={state.loading} onClose={() => setMenu(null)} items={[
      { label: zh ? "打开收藏集" : "Open collection", onSelect: () => onOpen(menu.collection) },
      { label: zh ? "新建子收藏集…" : "New subcollection…", onSelect: () => { if (canNavigate?.() !== false) setEditor({ parentId: menu.collection.id, trigger: menu.trigger }); } },
      { label: zh ? "编辑或移动…" : "Edit or move…", onSelect: () => { if (canNavigate?.() !== false) setEditor({ collection: menu.collection, parentId: menu.collection.parentId ?? null, trigger: menu.trigger }); } },
    ]} />}
    {editor && api && <CollectionEditor api={api} items={state.items} collection={editor.collection} initialParentId={editor.parentId} language={language} returnFocus={editor.trigger} onClose={() => setEditor(null)} onSaved={(item) => { state.update(item); state.reload(); }} />}
  </section>;
}

/** Uses existing collection CAS, sequentially carrying each returned revision. */
export function WorkbenchCollectionPicker({ api, state, resourceIds, language, returnFocus, onClose, onSaved }: {
  api: WorkspaceApi; state: WorkbenchCollectionsState; resourceIds: string[]; language: Language;
  returnFocus: HTMLElement | null; onClose: () => void; onSaved: (count: number) => void;
}) {
  const zh = language === "zh-CN";
  const available = state.items.filter((item) => !item.archivedAt);
  const [collectionId, setCollectionId] = useState("");
  const selected = available.find((item) => item.id === collectionId);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [completed, setCompleted] = useState<Set<string>>(new Set());
  const [error, setError] = useState<unknown>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (!busy) return;
    const prevent = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", prevent);
    return () => window.removeEventListener("beforeunload", prevent);
  }, [busy]);
  const close = useHistoryDialog(onClose, { canClose: () => !busyRef.current });
  const dialog = useModalDialog(close, false, returnFocus);
  const ids = [...new Set(resourceIds)];
  const submit = async () => {
    if (busyRef.current || !selected || state.loading || state.error !== null || !ids.length) return;
    busyRef.current = true;
    setBusy(true); setError(null);
    let latest = selected;
    const done = new Set(completed);
    try {
      for (const id of ids) {
        if (done.has(id)) continue;
        if (!alive.current) return;
        latest = await api.setCollectionItem(latest, id, true);
        if (!alive.current) return;
        state.update(latest);
        done.add(id); setCompleted(new Set(done));
      }
      busyRef.current = false; setBusy(false); onSaved(done.size); close();
    } catch (caught) { if (alive.current) setError(caught); }
    finally { busyRef.current = false; if (alive.current) setBusy(false); }
  };
  return <dialog ref={dialog} className="workbench-collection-picker" aria-label={zh ? "加入收藏集" : "Add to collection"}>
    <h2>{zh ? "加入收藏集" : "Add to collection"}</h2>
    <p>{zh ? `已选 ${ids.length} 项资料` : `${ids.length} selected resources`}</p>
    <label>{zh ? "收藏集" : "Collection"}<select value={collectionId} disabled={busy || completed.size > 0 || state.loading} onChange={(event) => setCollectionId(event.target.value)}>
      <option value="">{zh ? "选择收藏集" : "Choose a collection"}</option>{available.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
    </select></label>
    {(state.loading || busy || completed.size > 0) && <p role="status">{busy || completed.size > 0 ? (zh ? `已加入 ${completed.size} / ${ids.length} 项` : `Added ${completed.size} / ${ids.length}`) : (zh ? "正在加载…" : "Loading…")}</p>}
    {(error !== null || state.error !== null) && <div role="alert"><p>{describeError(error ?? state.error, language)}</p><button type="button" disabled={busy} onClick={() => { setError(null); state.reload(); }}>{zh ? "重新加载收藏集" : "Reload collections"}</button></div>}
    {!state.loading && state.error === null && available.length === 0 && <p>{zh ? "请先在左侧管理入口新建收藏集。" : "Create a collection from the sidebar first."}</p>}
    <div className="workbench-picker-actions"><button className="button button--primary" type="button" disabled={busy || !selected || state.loading || state.error !== null || !ids.length} onClick={() => void submit()}>{zh ? (completed.size ? "继续加入" : "加入") : (completed.size ? "Continue" : "Add")}</button><button className="button button--quiet" type="button" disabled={busy} onClick={() => close()}>{zh ? "关闭" : "Close"}</button></div>
  </dialog>;
}
