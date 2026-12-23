import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { describeError, type Language } from "./i18n.ts";
import type { ResourceTag, ResourceWorkspace, WorkspaceApi } from "./workspace-api.ts";
import "./private-tags.css";
import { useNetworkStatus } from "./use-network-status.ts";

export interface PrivateResourceTagsProps {
  api: WorkspaceApi;
  accountId: string;
  language: Language;
  /** Omit for private tag navigation/management without an active resource. */
  resourceId?: string;
  resourceState?: ResourceWorkspace;
  /** Already-authored IDs permit removal when a formerly accessible source is unavailable. */
  initialTagIds?: readonly string[];
  selectedTagId?: string | null;
  onFilterTag?: (tag: ResourceTag | null) => void;
  onChanged?: (resourceId: string, tagIds: string[]) => void;
  onTagsChanged?: (tag: ResourceTag) => void;
  onTagsLoaded?: (tags: ResourceTag[]) => void;
  presentation?: "all" | "manage" | "assign" | "browse";
  active?: boolean;
  disabled?: boolean;
  refreshKey?: number;
  registerGuard?: (guard: (() => boolean) | null) => void;
  onActivityChange?: (state: { dirty: boolean; busy: boolean }) => void;
}

/** Actual account-private APIs; the host owns the paged, tag-filtered resource list. */
export function PrivateResourceTags(props: PrivateResourceTagsProps) {
  return <ScopedPrivateResourceTags key={JSON.stringify([props.accountId, props.resourceId ?? null])} {...props} />;
}

function ScopedPrivateResourceTags({ api, accountId, resourceId, resourceState, initialTagIds, selectedTagId, language, onFilterTag, onChanged, onTagsChanged, onTagsLoaded, presentation = "all", active = true, disabled = false, refreshKey, registerGuard, onActivityChange }: PrivateResourceTagsProps) {
  const zh = language === "zh-CN";
  const online = useNetworkStatus();
  const token = useMemo(() => ({ api, accountId, resourceId }), [api, accountId, resourceId]);
  const current = useRef(token); current.current = token;
  const priorToken = useRef(token);
  const alive = useRef(true);
  const busyRef = useRef(false);
  const [reload, setReload] = useState(0);
  const [state, setState] = useState({ token, tags: [] as ResourceTag[], tagIds: [] as string[], authorized: false, loading: true, error: null as unknown });
  const [busy, setBusy] = useState(false);
  const [newName, setNewName] = useState("");
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [managementOpen, setManagementOpen] = useState(presentation === "all");
  const [leavePrompt, setLeavePrompt] = useState(false);
  const matches = state.token === token;
  const tags = matches ? state.tags : [];
  const tagIds = matches ? state.tagIds : [];
  const loading = !matches || state.loading;
  const browse = presentation === "browse";
  const managerTrigger = useRef<HTMLButtonElement>(null);
  const createNameInput = useRef<HTMLInputElement>(null);
  const restoreManagerFocus = useRef(false);
  useLayoutEffect(() => {
    if (!restoreManagerFocus.current) return;
    restoreManagerFocus.current = false;
    (managementOpen ? createNameInput.current : managerTrigger.current)?.focus();
  }, [managementOpen]);
  const canManage = Boolean(api.createTag && api.updateTag);
  const supported = Boolean(api.tags && (browse || (canManage && api.setTagItem)));
  const blocked = !online || disabled || busy || loading || !matches || state.error !== null;
  const initialIds = useRef(initialTagIds); initialIds.current = initialTagIds;
  const suppliedResource = useRef(resourceState); suppliedResource.current = resourceState;
  const callbacks = useRef({ onTagsLoaded, onTagsChanged, onChanged }); callbacks.current = { onTagsLoaded, onTagsChanged, onChanged };
  const editTag = matches && editing ? tags.find((tag) => tag.id === editing.id) : undefined;
  const dirty = matches && (Boolean(newName) || Boolean(editing && editing.name !== editTag?.name));
  const guard = useRef<() => boolean>(() => true);
  guard.current = () => {
    if (busyRef.current || dirty) { setLeavePrompt(true); return false; }
    return true;
  };
  useLayoutEffect(() => { registerGuard?.(() => guard.current()); return () => registerGuard?.(null); }, [registerGuard]);
  useLayoutEffect(() => { onActivityChange?.({ dirty, busy }); }, [dirty, busy, onActivityChange]);
  useLayoutEffect(() => () => { onActivityChange?.({ dirty: false, busy: false }); }, [onActivityChange]);
  useEffect(() => {
    if (!dirty && !busy) return;
    const prevent = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", prevent); return () => window.removeEventListener("beforeunload", prevent);
  }, [dirty, busy]);

  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (!active) return;
    const recheck = () => { if (!busyRef.current) setReload(value => value + 1); };
    window.addEventListener("online", recheck);
    return () => {
      window.removeEventListener("online", recheck);
    };
  }, [active]);
  useEffect(() => {
    if (!active || !online || busyRef.current) return;
    const controller = new AbortController();
    if (priorToken.current !== token) { setNewName(""); setEditing(null); priorToken.current = token; }
    busyRef.current = false; setBusy(false);
    setState((previous) => ({ token, tags: previous.token === token ? previous.tags : [], tagIds: previous.token === token ? previous.tagIds : [], authorized: false, loading: true, error: null }));
    if (!api.tags) {
      setState({ token, tags: [], tagIds: [], authorized: false, loading: false, error: null });
      return () => controller.abort();
    }
    const knownResource = suppliedResource.current?.resource.resourceId === resourceId ? suppliedResource.current : undefined;
    void Promise.allSettled([api.tags(controller.signal), resourceId ? (knownResource ? Promise.resolve(knownResource) : api.resource(resourceId, controller.signal)) : Promise.resolve(null)]).then(([tagResult, resourceResult]) => {
      if (controller.signal.aborted || !alive.current || current.current !== token) return;
      const resource = resourceResult.status === "fulfilled" ? resourceResult.value : null;
      setState({ token, tags: tagResult.status === "fulfilled" ? tagResult.value : [],
        tagIds: resource ? resource.tagIds ?? [] : [...(initialIds.current ?? [])], authorized: resource !== null,
        loading: false, error: tagResult.status === "rejected" ? tagResult.reason : null });
      if (tagResult.status === "fulfilled") callbacks.current.onTagsLoaded?.(tagResult.value);
    });
    return () => controller.abort();
  }, [api, resourceId, token, reload, active, online, refreshKey, resourceState?.resource.sourceId]);

  const mutate = async (work: () => Promise<ResourceTag>, included?: boolean, creating = false) => {
    if (busyRef.current || blocked) return;
    busyRef.current = true; setBusy(true);
    try {
      const saved = await work();
      if (!alive.current || current.current !== token) return;
      const nextIds = included === undefined ? tagIds : included ? [...new Set([...tagIds, saved.id])] : tagIds.filter((id) => id !== saved.id);
      setState((previous) => previous.token !== token ? previous : { ...previous,
        tags: creating ? [saved, ...previous.tags] : previous.tags.map((tag) => tag.id === saved.id ? saved : tag), tagIds: nextIds, error: null });
      if (creating) setNewName("");
      setEditing(null);
      setLeavePrompt(false);
      callbacks.current.onTagsChanged?.(saved);
      if (resourceId && included !== undefined) callbacks.current.onChanged?.(resourceId, nextIds);
    } catch (error) {
      if (alive.current && current.current === token) setState((previous) => previous.token !== token ? previous : { ...previous, error });
    } finally {
      if (alive.current && current.current === token) { busyRef.current = false; setBusy(false); }
    }
  };

  if (!supported) return null;
  const submitCreate = (event: FormEvent) => { event.preventDefault(); if (newName.trim() && api.createTag) void mutate(() => api.createTag!(newName), undefined, true); };
  const managing = presentation !== "assign" && managementOpen;
  const compact = browse && !managing;
  const activeTags = tags.filter(tag => !tag.archivedAt);
  const available = compact ? activeTags.sort((a, b) => b.itemCount - a.itemCount)
    : tags.filter(tag => !tag.archivedAt || showArchived || tagIds.includes(tag.id));
  const shown = compact ? available.slice(0, 8) : available;
  const selected = available.find(tag => tag.id === selectedTagId);
  if (compact && selected && !shown.includes(selected)) shown[shown.length - 1] = selected;
  const toggleManager = () => {
    if (!managementOpen || guard.current()) {
      restoreManagerFocus.current = browse;
      setManagementOpen(value => !value);
    }
  };
  const filter = (tag: ResourceTag | null) => {
    if (!browse || (!blocked && guard.current())) onFilterTag?.(tag);
  };
  const discard = () => { if (busyRef.current) return; setNewName(""); setEditing(null); setLeavePrompt(false); };
  if (!online && active) return <>
    <p role="status">{zh ? "私人标签保存在云端，不同步到本机。请联网后查看或管理。" : "Private tags are stored in the cloud only. Reconnect to view and manage private tags."}</p>
    {dirty && !busy && <button type="button" onClick={discard}>{zh ? "舍弃标签修改" : "Discard tag changes"}</button>}
  </>;
  if (browse && (!active || (loading && !shown.length))) return null;
  // The first tag is made on a document. An empty rail in the library would only take a row.
  if (compact && !shown.length && !selectedTagId && state.error === null) return canManage && tags.length
    ? <button ref={managerTrigger} type="button" className="private-tags-empty-action" disabled={disabled} onClick={toggleManager}>
      {zh ? "管理私人标签" : "Manage private tags"}
    </button> : null;
  const assign = presentation === "assign" && !!resourceId;
  const createHere = (event: FormEvent) => {
    event.preventDefault();
    if (newName.trim() && api.createTag && api.setTagItem) void mutate(async () => api.setTagItem!(await api.createTag!(newName), resourceId!, true), true, true);
  };
  const heading = zh ? "私人标签" : "Private tags";
  return <section className={`private-resource-tags private-resource-tags--${presentation}`} data-compact={compact || undefined} aria-label={heading}>
    <header><h3>{heading}</h3>{onFilterTag && (!browse || selectedTagId) && <button type="button" disabled={browse ? blocked : busy} aria-pressed={!selectedTagId} onClick={() => filter(null)}>{browse ? (zh ? "清除筛选" : "Clear filter") : (zh ? "全部资料" : "All resources")}</button>}</header>
    {leavePrompt && <div className="private-tag-leave" role="alert"><p>{busy ? (zh ? "标签正在保存，请稍候。" : "Tag changes are still saving.") : (zh ? "离开前请保存或舍弃标签修改。" : "Save or discard tag changes before leaving.")}</p><button type="button" onClick={() => setLeavePrompt(false)}>{zh ? "继续编辑" : "Continue editing"}</button>{!busy && <button type="button" onClick={discard}>{zh ? "舍弃标签修改" : "Discard tag changes"}</button>}</div>}
    {loading && <p role="status">{zh ? "正在加载标签…" : "Loading tags…"}</p>}
    {matches && state.error !== null && <div role="alert"><p>{describeError(state.error, language)}</p><button type="button" disabled={busy} onClick={() => setReload((value) => value + 1)}>{zh ? "重新加载标签" : "Reload tags"}</button></div>}
    {resourceId && matches && !loading && !state.authorized && <p role="status">{zh ? "原件不可用；仍可移除已有标签。" : "Source unavailable; existing tags can still be removed."}</p>}
    <ul>{shown.map((tag) => {
      const included = tagIds.includes(tag.id);
      if (assign) return <li key={tag.id} data-tag-id={tag.id}><button type="button" aria-pressed={included}
        disabled={blocked || (!included && (tag.archivedAt !== null || !state.authorized))}
        aria-label={zh ? `${included ? "移除" : "添加"}标签：${tag.name}` : `${included ? "Remove" : "Add"} tag: ${tag.name}`}
        onClick={() => { if (api.setTagItem) void mutate(() => api.setTagItem!(tag, resourceId, !included), !included); }}><bdi dir="auto">{tag.name}</bdi></button></li>;
      return <li key={tag.id} data-tag-id={tag.id}>
        {onFilterTag ? <button type="button" disabled={browse ? blocked : busy} aria-label={zh ? `按标签筛选：${tag.name}（${tag.itemCount}）` : `Filter by tag: ${tag.name} (${tag.itemCount})`} aria-pressed={selectedTagId === tag.id} onClick={() => filter(tag)}><bdi dir="auto">{tag.name}</bdi><span> {tag.itemCount}</span></button>
          : <span><bdi dir="auto">{tag.name}</bdi><span> {tag.itemCount}</span></span>}
        {tag.archivedAt && <span>{zh ? "已归档" : "Archived"}</span>}
        {resourceId && <button type="button" disabled={blocked || (!included && (tag.archivedAt !== null || !state.authorized))}
          aria-label={zh ? `${included ? "移除" : "添加"}标签：${tag.name}` : `${included ? "Remove" : "Add"} tag: ${tag.name}`}
          onClick={() => { if (api.setTagItem) void mutate(() => api.setTagItem!(tag, resourceId, !included), !included); }}>{included ? (zh ? "移除" : "Remove") : (zh ? "添加" : "Add")}</button>}
        {managing && <><button type="button" disabled={blocked || Boolean(editing && editing.id !== tag.id) || Boolean(newName)} aria-label={zh ? `重命名标签：${tag.name}` : `Rename tag: ${tag.name}`} onClick={() => setEditing({ id: tag.id, name: tag.name })}>{zh ? "重命名" : "Rename"}</button>
        <button type="button" disabled={blocked || dirty} aria-label={zh ? `${tag.archivedAt ? "恢复" : "归档"}标签：${tag.name}` : `${tag.archivedAt ? "Restore" : "Archive"} tag: ${tag.name}`}
          onClick={() => { if (api.updateTag) void mutate(() => api.updateTag!(tag, tag.name, tag.archivedAt === null)); }}>{tag.archivedAt ? (zh ? "恢复" : "Restore") : (zh ? "归档" : "Archive")}</button>
        </>}
      </li>;
    })}</ul>
    {!loading && state.error === null && tags.length === 0 && !assign && <p>{zh ? "还没有私人标签" : "No private tags yet"}</p>}
    {assign && matches && state.authorized && api.createTag && <form className="private-tag-new" onSubmit={createHere}><input maxLength={120} value={newName} disabled={blocked || tags.length >= 2_000}
      aria-label={zh ? "新标签" : "New tag"} placeholder={zh ? "新标签，回车添加" : "New tag, press Enter"} onChange={(event) => setNewName(event.target.value)} /></form>}
    {presentation !== "assign" && !compact && <label className="private-tags-archived"><input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} />{zh ? "显示归档标签" : "Show archived tags"}</label>}
    {(presentation === "manage" || (browse && canManage)) && <button ref={managerTrigger} className="private-tags-manage" type="button" disabled={busy || disabled} aria-expanded={managementOpen} onClick={toggleManager}>{browse && managing ? (zh ? "收起管理" : "Close tag manager") : (zh ? "管理标签" : "Manage tags")}</button>}
    {managing && matches && editing && <form className="private-tag-rename" onSubmit={(event) => { event.preventDefault(); if (editTag && editing.name.trim() && api.updateTag) void mutate(() => api.updateTag!(editTag, editing.name, editTag.archivedAt !== null)); }}>
      <label>{zh ? "新标签名" : "New tag name"}<input autoFocus maxLength={120} value={editing.name} disabled={busy} onChange={(event) => setEditing({ ...editing, name: event.target.value })} onKeyDown={(event) => { if (event.key === "Escape" && !busy) { event.preventDefault(); setEditing(null); } }} /></label>
      <button type="submit" disabled={blocked || !editTag || !editing.name.trim()}>{zh ? "保存标签名" : "Save tag name"}</button><button type="button" disabled={busy} onClick={() => setEditing(null)}>{zh ? "取消" : "Cancel"}</button>
    </form>}
    {managing && !editing && <form className="private-tag-create" onSubmit={submitCreate}><label>{zh ? "标签名" : "Tag name"}<input ref={createNameInput} maxLength={120} value={matches ? newName : ""} disabled={blocked || tags.length >= 200} onChange={(event) => setNewName(event.target.value)} /></label>
      <button type="submit" disabled={blocked || tags.length >= 2_000 || !newName.trim()}>{zh ? "创建标签" : "Create tag"}</button></form>
    }
    {dirty && !leavePrompt && <button className="private-tags-discard" type="button" disabled={busy} onClick={discard}>{zh ? "舍弃标签修改" : "Discard tag changes"}</button>}
    {busy && <p role="status">{zh ? "正在保存标签…" : "Saving tags…"}</p>}
  </section>;
}
