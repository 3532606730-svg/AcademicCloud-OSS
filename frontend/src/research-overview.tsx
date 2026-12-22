import { isImeKey } from "./ime-key.ts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Ref } from "react";
import { ApiError } from "./api.ts";
import { COPY } from "./research-copy.ts";
import { useLanguage } from "./i18n-react.tsx";
import { describeError, formatDate } from "./i18n.ts";
import { NoteEditor, type Editor } from "./research-note-editor.tsx";
import { ResearchResourceList, mediaTypeLabel, researchCatalogueSummary, type ResearchListRow } from "./research-resource-list.tsx";
import { ResearchTitle } from "./research-title.tsx";
import { PrivateResourceTags } from "./private-resource-tags.tsx";
import { WorkbenchCollectionsNavigation, useCollectionSyncRevision } from "./workbench-collections.tsx";
import { readViewPreference, writeViewPreference } from "./view-context.ts";
import type { ResearchRouteContext, ResearchSection } from "./workspace.tsx";
import type { CollectionItem, TagItem, ResourceTag, PageNote, ReaderProgress, ReadingState, ResearchCollection, ResourceWorkspace, WorkspaceApi, WorkspacePage, WorkspaceResource } from "./workspace-api.ts";

type ListEntry = ReadingState | CollectionItem | TagItem | PageNote;
type Preferences = Record<string, { selectedId: string | null; listScroll: number; detailScroll: number; pagesLoaded?: number }>;
type Detail = { key: string; workspace: ResourceWorkspace; notes: WorkspacePage<PageNote>; progress: ReaderProgress | null; notesError: unknown; progressError: unknown };
const activeReading = (entry: ListEntry) => !("status" in entry) || Boolean(entry.status || entry.important || entry.toCite);

/** Private overview only: no PDF authorization, highlights, OCR or progress writes. */
export function ResearchOverview({ api, accountId, hidden, context, recent, onContextChange, onOpen, registerGuard, onCollections, headingRef }: {
  api: WorkspaceApi; accountId?: string | undefined; hidden: boolean; context: ResearchRouteContext;
  /** The collections this overview loaded, so the page around it can name the open one (the assistant dock shows it). */
  onCollections?: (collections: ResearchCollection[]) => void;
  recent?: WorkspacePage<ReaderProgress> | null;
  onContextChange: (context: ResearchRouteContext) => void;
  onOpen: (resource: WorkspaceResource, page?: number) => void;
  registerGuard: (guard: (() => boolean) | null) => void;
  headingRef?: Ref<HTMLHeadingElement>;
}) {
  const { language } = useLanguage(); const c = COPY[language]; const zh = language === "zh-CN";
  const [deleted, setDeleted] = useState(false);
  const [tagId, setTagId] = useState<string | null>(() => {
    const value = readViewPreference<unknown>(accountId, "research-tag-filter", null);
    return context.section === "reading" && !context.collectionId && typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value) ? value : null;
  });
  const [tags, setTags] = useState<ResourceTag[]>([]);
  const [tagRefresh, setTagRefresh] = useState(0);
  const tagGuards = useRef<{ navigation: (() => boolean) | null; detail: (() => boolean) | null }>({ navigation: null, detail: null });
  const [tagActivity, setTagActivity] = useState({ navigation: { dirty: false, busy: false }, detail: { dirty: false, busy: false } });
  const navTagGuard = useCallback((guard: (() => boolean) | null) => { tagGuards.current.navigation = guard; }, []);
  const detailTagGuard = useCallback((guard: (() => boolean) | null) => { tagGuards.current.detail = guard; }, []);
  const navTagActivity = useCallback((activity: { dirty: boolean; busy: boolean }) => setTagActivity((previous) => previous.navigation.dirty === activity.dirty && previous.navigation.busy === activity.busy ? previous : { ...previous, navigation: activity }), []);
  const detailTagActivity = useCallback((activity: { dirty: boolean; busy: boolean }) => setTagActivity((previous) => previous.detail.dirty === activity.dirty && previous.detail.busy === activity.busy ? previous : { ...previous, detail: activity }), []);
  const tagsLocked = tagActivity.navigation.dirty || tagActivity.navigation.busy || tagActivity.detail.dirty || tagActivity.detail.busy;
  const key = `${context.section}:${context.collectionId ?? ""}:${context.section === "notes" && deleted}${tagId ? `:tag:${tagId}` : ""}`;
  const [preferences] = useState(() => {
    const saved = readViewPreference<unknown>(accountId, "research-list", {});
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {} as Preferences;
    const safe: Preferences = {};
    for (const [id, value] of Object.entries(saved).slice(-60)) {
      if (!value || typeof value !== "object") continue;
      const entry = value as Preferences[string];
      if ((typeof entry.selectedId === "string" || entry.selectedId === null) && Number.isFinite(entry.listScroll) && Number.isFinite(entry.detailScroll)) safe[id] = { selectedId: entry.selectedId, listScroll: Math.max(0, entry.listScroll), detailScroll: Math.max(0, entry.detailScroll), pagesLoaded: Number.isSafeInteger(entry.pagesLoaded) ? Math.max(1, Math.min(100, entry.pagesLoaded!)) : 1 };
    }
    return safe;
  });
  const [selection, setSelection] = useState({ key, id: preferences[key]?.selectedId ?? null });
  const activeId = selection.key === key ? selection.id : preferences[key]?.selectedId ?? null;
  const viewKey = `${key}:${activeId ?? ""}:${deleted}`;
  const currentView = useRef(viewKey); currentView.current = viewKey;
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const [collections, setCollections] = useState<ResearchCollection[]>([]);
  const reportCollections = useRef(onCollections); reportCollections.current = onCollections;
  useEffect(() => { reportCollections.current?.(collections); }, [collections]);
  const [collectionError, setCollectionError] = useState<unknown>(null);
  const [collectionsLoading, setCollectionsLoading] = useState(true);
  const [list, setList] = useState<{ key: string; page: WorkspacePage<ListEntry> } | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const selected = detail?.key === viewKey ? detail : null;
  const selectedCatalogue = researchCatalogueSummary(selected?.workspace.resource, language);
  const [loading, setLoading] = useState(false); const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState<unknown>(null); const [detailError, setDetailError] = useState<unknown>(null);
  const [notice, setNotice] = useState(""); const [busy, setBusy] = useState(false); const busyRef = useRef(false);
  const [reload, setReload] = useState(0);
  const collectionRevision = useCollectionSyncRevision(accountId);
  const listRevision = context.section === "collections" ? collectionRevision : 0;
  const [editor, setEditor] = useState<Editor | null>(null); const [noteDirty, setNoteDirty] = useState(false);
  const [collectionName, setCollectionName] = useState(""); const [editingCollection, setEditingCollection] = useState<ResearchCollection | null>(null);
  const [mobileDetail, setMobileDetail] = useState(false); const [focusId, setFocusId] = useState<string | null>(null);
  const collectionDirty = Boolean(collectionName) || Boolean(editingCollection && editingCollection.name !== collections.find((item) => item.id === editingCollection.id)?.name);
  const canLeave = () => {
    if (tagGuards.current.navigation?.() === false || tagGuards.current.detail?.() === false) return false;
    if (busyRef.current || noteDirty || collectionDirty) { setNotice(collectionDirty ? c.unsavedCollection : c.unsaved); return false; }
    return true;
  };
  const guard = useRef(canLeave); guard.current = canLeave;
  useLayoutEffect(() => { registerGuard(() => guard.current()); return () => registerGuard(null); }, [registerGuard]);
  useEffect(() => {
    if (!noteDirty && !collectionDirty && !busy) return;
    const prevent = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", prevent); return () => window.removeEventListener("beforeunload", prevent);
  }, [noteDirty, collectionDirty, busy]);
  const listPanel = useRef<HTMLDivElement>(null); const detailPanel = useRef<HTMLElement>(null); const detailHeading = useRef<HTMLHeadingElement>(null);
  const remember = (change: Partial<Preferences[string]>) => {
    preferences[key] = { selectedId: activeId, listScroll: 0, detailScroll: 0, ...preferences[key], ...change };
    writeViewPreference(accountId, "research-list", preferences);
  };
  useLayoutEffect(() => {
    if (hidden) return;
    if (listPanel.current) listPanel.current.scrollTop = preferences[key]?.listScroll ?? 0;
    if (detailPanel.current) detailPanel.current.scrollTop = preferences[key]?.detailScroll ?? 0;
  }, [key, activeId, hidden, list, selected, preferences]);
  useLayoutEffect(() => { if (mobileDetail && !hidden && (detailPanel.current?.parentElement?.clientWidth || window.innerWidth) <= 700) detailHeading.current?.focus({ preventScroll: true }); }, [mobileDetail, hidden, activeId, selected]);
  const resetEditor = () => { setEditor(null); setNoteDirty(false); setNotice(""); };
  const chooseContext = (section: ResearchSection, collectionId?: string) => {
    if (!canLeave()) return;
    resetEditor(); setEditingCollection(null); setMobileDetail(false); setDeleted(false);
    setTagId(null); writeViewPreference(accountId, "research-tag-filter", null);
    onContextChange({ section, ...(collectionId ? { collectionId } : {}) });
  };
  const chooseRow = (row: ResearchListRow) => {
    if (row.resourceId === activeId) { setMobileDetail(true); return true; }
    if (!canLeave()) return false;
    resetEditor(); remember({ selectedId: row.resourceId, detailScroll: 0 });
    setSelection({ key, id: row.resourceId }); setMobileDetail(true); return true;
  };
  const open = (resource: WorkspaceResource, page?: number) => { if (canLeave()) { resetEditor(); onOpen(resource, page); } };
  const run = async (work: (valid: () => boolean) => Promise<void>) => {
    if (busyRef.current) return;
    const captured = viewKey;
    const valid = () => alive.current && currentView.current === captured;
    busyRef.current = true; setBusy(true); setError(null); setDetailError(null); setNotice("");
    try { await work(valid); }
    catch (caught) { if (valid()) setError(caught); }
    finally { if (alive.current) { busyRef.current = false; setBusy(false); } }
  };
  useEffect(() => {
    if (hidden) return;
    const controller = new AbortController(); setCollectionsLoading(true); setCollectionError(null);
    void api.collections(controller.signal).then((next) => { if (!controller.signal.aborted) setCollections(next); }, (caught) => { if (!controller.signal.aborted) setCollectionError(caught); }).finally(() => { if (!controller.signal.aborted) setCollectionsLoading(false); });
    return () => controller.abort();
  }, [api, hidden, reload, collectionRevision]);
  const loadPage = (beforeId?: string, signal?: AbortSignal): Promise<WorkspacePage<ListEntry>> => tagId && api.tagItems ? api.tagItems(tagId, beforeId, signal) : context.section === "reading" ? api.reading(beforeId, signal)
    : context.section === "notes" ? api.notes({ deleted, ...(beforeId ? { beforeId } : {}) }, signal)
      : context.collectionId ? api.collectionItems(context.collectionId, beforeId, signal) : Promise.resolve({ items: [], resources: [], nextBeforeId: null });
  useEffect(() => {
    if (hidden) return;
    const controller = new AbortController(); setLoading(true); setError(null);
    if (context.section === "collections") setList(null);
    const depth = preferences[key]?.pagesLoaded ?? 1;
    const load = async () => {
      let page = await loadPage(undefined, controller.signal);
      const seen = new Set<string>();
      for (let count = 1; count < depth && page.nextBeforeId && !controller.signal.aborted; count++) {
        const cursor = page.nextBeforeId;
        if (seen.has(cursor)) throw new Error("Research pagination did not advance");
        seen.add(cursor);
        const next = await loadPage(cursor, controller.signal);
        page = { ...next, items: [...page.items, ...next.items], resources: [...page.resources, ...next.resources] };
      }
      return page;
    };
    void load().then((page) => {
      if (controller.signal.aborted) return;
      setList({ key, page });
      // A first page cannot disprove membership of a saved selection on a later page.
      if (currentView.current === viewKey && !page.nextBeforeId && activeId && !page.items.some((entry) => entry.resourceId === activeId && (tagId || context.section !== "reading" || activeReading(entry)))) {
        remember({ selectedId: null, detailScroll: 0 }); setSelection({ key, id: null }); setMobileDetail(false); resetEditor();
      }
    }, (caught) => { if (!controller.signal.aborted) setError(caught); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
    // Selection does not reload the list or reset its cursor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, hidden, key, reload, listRevision]);
  useEffect(() => {
    if (hidden || !activeId) return;
    const controller = new AbortController(); setDetailLoading(true); setDetailError(null);
    const load = async () => {
      const [resourceResult, notesResult] = await Promise.allSettled([api.resource(activeId, controller.signal), api.notes({ resourceId: activeId, deleted }, controller.signal)]);
      if (controller.signal.aborted) return;
      if (resourceResult.status === "rejected") throw resourceResult.reason;
      const workspace = resourceResult.value;
      const notes = notesResult.status === "fulfilled" ? notesResult.value : { items: [], resources: [], nextBeforeId: null };
      // Core deliberately rejects PDF progress reads for non-PDF resources.
      let progress: ReaderProgress | null = null; let progressError: unknown = null;
      if (workspace.resource.mediaType === "application/pdf") { try { progress = await api.progress(activeId, controller.signal); } catch (caught) { progressError = caught; } }
      if (!controller.signal.aborted) setDetail({ key: viewKey, workspace, notes, notesError: notesResult.status === "rejected" ? notesResult.reason : null, progressError, progress: progress?.sourceId === workspace.resource.sourceId ? progress : null });
    };
    void load().catch((caught) => { if (!controller.signal.aborted) { setDetail(null); setDetailError(caught); } }).finally(() => { if (!controller.signal.aborted) setDetailLoading(false); });
    return () => controller.abort();
  }, [api, hidden, viewKey, deleted, reload, activeId, listRevision]);
  const page = list?.key === key ? list.page : null;
  const rows: ResearchListRow[] = [...new Set(page?.items.filter((entry) => tagId || context.section !== "reading" || activeReading(entry)).map((entry) => entry.resourceId))].map((resourceId) => ({
    resourceId, resource: selected?.workspace.resource.resourceId === resourceId ? selected.workspace.resource : page?.resources.find((entry) => entry.resourceId === resourceId),
    reading: selected?.workspace.resource.resourceId === resourceId ? selected.workspace.reading ?? undefined : page?.items.find((entry): entry is ReadingState => entry.resourceId === resourceId && "status" in entry),
    progress: selected?.workspace.resource.resourceId === resourceId ? selected.progress ?? undefined : recent?.items.find((entry) => entry.resourceId === resourceId && entry.sourceId === page?.resources.find((resource) => resource.resourceId === resourceId)?.sourceId),
  }));
  const locked = busy || tagsLocked || editor !== null || editingCollection !== null || Boolean(collectionName);
  const collection = collections.find((entry) => entry.id === context.collectionId);
  const latestCollection = editingCollection ? collections.find((entry) => entry.id === editingCollection.id) : null;
  const collectionConflict = latestCollection && latestCollection.revision !== editingCollection?.revision ? latestCollection : null;
  const refresh = () => setReload((value) => value + 1);
  const updateReading = (patch: Partial<Pick<ReadingState, "status" | "important" | "toCite">>) => {
    if (!selected) return;
    const current = selected.workspace;
    void run(async (valid) => {
      const next = await api.saveReading(current.resource.resourceId, { status: current.reading?.status ?? null, important: current.reading?.important ?? false, toCite: current.reading?.toCite ?? false, revision: current.reading?.revision ?? 0, ...patch });
      if (!valid()) return;
      setDetail((value) => value?.key === viewKey ? { ...value, workspace: { ...value.workspace, reading: next } } : value);
      setList((value) => value?.key === key ? { ...value, page: { ...value.page, items: value.page.items.map((entry) => entry.resourceId === next.resourceId && "status" in entry ? next : entry) } } : value); setNotice(c.saved);
      if (!tagId && context.section === "reading" && !activeReading(next)) { remember({ selectedId: null, detailScroll: 0 }); setSelection({ key, id: null }); setMobileDetail(false); setFocusId(rows.find((entry) => entry.resourceId !== next.resourceId)?.resourceId ?? null); }
    });
  };
  const membership = (target: ResearchCollection, included: boolean) => {
    if (!selected) return;
    const id = selected.workspace.resource.resourceId;
    void run(async (valid) => {
      const next = await api.setCollectionItem(target, id, included);
      if (!valid()) return;
      setCollections((values) => values.map((entry) => entry.id === next.id ? next : entry));
      setDetail((value) => value?.key === viewKey ? { ...value, workspace: { ...value.workspace, collectionIds: included ? [...new Set([...value.workspace.collectionIds, target.id])] : value.workspace.collectionIds.filter((entry) => entry !== target.id) } } : value);
      if (!included && context.section === "collections" && context.collectionId === target.id) {
        setList((value) => value?.key === key ? { ...value, page: { ...value.page, items: value.page.items.filter((entry) => entry.resourceId !== id), resources: value.page.resources.filter((entry) => entry.resourceId !== id) } } : value);
        remember({ selectedId: null, detailScroll: 0 }); setSelection({ key, id: null }); setMobileDetail(false); setFocusId(rows.find((entry) => entry.resourceId !== id)?.resourceId ?? null);
      }
      setNotice(included ? c.added : c.removed);
    });
  };
  const moreList = () => {
    if (!page?.nextBeforeId) return;
    const cursor = page.nextBeforeId;
    void run(async (valid) => {
      const next = await loadPage(cursor);
      if (!valid()) return;
      remember({ pagesLoaded: Math.min(100, (preferences[key]?.pagesLoaded ?? 1) + 1) });
      setList((value) => value?.key === key && value.page.nextBeforeId === cursor ? { key, page: { ...next, items: [...value.page.items, ...next.items], resources: [...value.page.resources, ...next.resources] } } : value);
    });
  };
  const backToList = () => { if (canLeave()) { resetEditor(); setMobileDetail(false); setFocusId(activeId); } };
  const toggleDeleted = () => {
    if (!canLeave()) return;
    resetEditor();
    if (context.section === "notes") {
      const nextKey = `${context.section}:${context.collectionId ?? ""}:${!deleted}`;
      setSelection({ key: nextKey, id: activeId });
    }
    setDeleted((value) => !value);
  };
  return <div className={`research-compact-overview${mobileDetail && activeId ? " has-detail" : ""}`} hidden={hidden} onKeyDown={(event) => {
    if (event.key === "Escape" && !event.defaultPrevented && !isImeKey(event.nativeEvent)) { event.preventDefault(); backToList(); }
  }}>
    <aside className="research-compact-nav" aria-label={zh ? "研究导航" : "Research navigation"}>
      <nav className="research-tabs" aria-label={zh ? "研究功能" : "Research sections"}>{(["reading", "collections", "notes"] as const).map((section) => <button type="button" key={section} aria-current={context.section === section ? "page" : undefined} onClick={() => chooseContext(section)}>{c[section]}</button>)}</nav>
      <WorkbenchCollectionsNavigation api={api} accountId={accountId ?? ""} language={language} canNavigate={canLeave} state={{ items: collections, loading: collectionsLoading, error: collectionError, reload: () => setReload((value) => value + 1), update: (saved) => setCollections((previous) => previous.map((item) => item.id === saved.id ? saved : item)) }} onOpen={(entry) => chooseContext("collections", entry.id)} onManage={() => chooseContext("collections")} />
      <PrivateResourceTags api={api} accountId={accountId ?? ""} language={language} presentation="manage" active={!hidden} disabled={busy || noteDirty || collectionDirty || tagActivity.detail.busy} refreshKey={tagRefresh} selectedTagId={tagId} registerGuard={navTagGuard} onActivityChange={navTagActivity} onTagsLoaded={setTags} onTagsChanged={() => setTagRefresh((value) => value + 1)} onFilterTag={(tag) => {
        if (!canLeave()) return;
        resetEditor(); setMobileDetail(false); setTagId(tag?.id ?? null); writeViewPreference(accountId, "research-tag-filter", tag?.id ?? null);
        onContextChange({ section: "reading" });
      }} />
      {context.section === "collections" && <>
        <form className="research-collection-form" onSubmit={(event) => { event.preventDefault(); void run(async (valid) => { const next = await api.createCollection(collectionName.trim()); if (!valid()) return; setCollections((values) => [...values, next]); setCollectionName(""); setNotice(c.saved); }); }}>
          <input aria-label={c.collectionName} value={collectionName} maxLength={120} disabled={busy || editor !== null || editingCollection !== null} placeholder={c.collectionName} onChange={(event) => setCollectionName(event.target.value)} />
          <button className="button" type="submit" disabled={busy || !collectionName.trim() || editor !== null || editingCollection !== null}>{c.createCollection}</button>{collectionName && <button className="button" type="button" disabled={busy} onClick={() => { setCollectionName(""); setNotice(""); }}>{c.discard}</button>}
        </form>
        {collection && <div className="research-row-actions"><button className="button" type="button" disabled={locked} onClick={() => setEditingCollection(collection)} aria-label={`${c.editCollection}: ${collection.name}`}>{c.rename}</button><button className="button" type="button" disabled={locked} onClick={() => void run(async (valid) => { const next = await api.updateCollection(collection, collection.name, !collection.archivedAt); if (valid()) { setCollections((values) => values.map((entry) => entry.id === next.id ? next : entry)); setNotice(c.saved); } })}>{collection.archivedAt ? c.restore : c.archive}</button></div>}
        {editingCollection && <form className="research-collection-form" onSubmit={(event) => { event.preventDefault(); void run(async (valid) => { try { const next = await api.updateCollection(editingCollection, editingCollection.name.trim(), !!editingCollection.archivedAt); if (!valid()) return; setCollections((values) => values.map((entry) => entry.id === next.id ? next : entry)); setEditingCollection(null); setNotice(c.saved); } catch (caught) { if (valid() && caught instanceof ApiError && caught.code === "concurrent_change") { const values = await api.collections(); if (valid()) setCollections(values); } throw caught; } }); }}>
          <input aria-label={c.rename} value={editingCollection.name} maxLength={120} disabled={busy} onChange={(event) => setEditingCollection({ ...editingCollection, name: event.target.value })} /><button className="button" type="submit" disabled={busy || !editingCollection.name.trim() || Boolean(collectionConflict)}>{c.save}</button><button className="button" type="button" disabled={busy} onClick={() => { setEditingCollection(null); setNotice(""); }}>{c.cancel}</button>
        </form>}{collectionConflict && <div className="research-conflict"><p>{collectionConflict.name}</p><button className="button" type="button" disabled={busy} onClick={() => setEditingCollection({ ...collectionConflict, name: editingCollection!.name })}>{c.useDraft}</button></div>}
      </>}
      <a className="research-inspector-export" href="/api/workspace/export" download="academiccloud-personal-workspace.ndjson">{c.export}</a>
    </aside>
    <main className="research-compact-center">
      <header className="research-compact-list-heading"><h1 ref={headingRef} tabIndex={-1}>{tagId ? (tags.find((tag) => tag.id === tagId)?.name ?? (zh ? "标签筛选" : "Tag filter")) : context.section === "collections" && collection ? collection.name : c[context.section]}</h1>{page && <span>{zh ? `已载入 ${rows.length} 份资料` : `${rows.length} loaded resources`}</span>}{context.section === "notes" && <button className="button" type="button" onClick={toggleDeleted}>{deleted ? c.active : c.deleted}</button>}</header>
      {(error !== null || collectionError !== null) && <div role="alert" className="research-error"><p>{error instanceof ApiError && error.code === "concurrent_change" ? c.conflict : describeError(error ?? collectionError, language)}</p><button className="button" type="button" disabled={busy} onClick={refresh}>{c.retry}</button></div>}
      {notice && <p role="status" className="research-notice">{notice}</p>}
      <div className="research-compact-list-scroll" ref={listPanel} onScroll={(event) => remember({ listScroll: event.currentTarget.scrollTop })}>
        {loading && <p role="status" className="research-muted">{c.loading}</p>}
        {page && <ResearchResourceList rows={rows} activeId={activeId} language={language} onSelect={chooseRow} onOpen={(row) => { if (row.resource) open(row.resource, row.progress?.physicalPage); }} focusId={focusId} onFocused={() => setFocusId(null)} />}
        {!loading && page && rows.length === 0 && <p className="research-empty">{context.section === "collections" && !context.collectionId ? (zh ? "选择或新建一个收藏集。" : "Select or create a collection.")
          : context.section === "collections" && page.coverage === "authorized_device_sources" ? (zh ? "此收藏集中暂无可在本机访问的资料。" : "No items in this collection are accessible on this device.") : c.empty}</p>}
        {page?.nextBeforeId && <button className="button" type="button" disabled={locked} onClick={moreList}>{c.more}</button>}
      </div>
    </main>
    {activeId && <aside className="research-compact-detail" ref={detailPanel} aria-label={zh ? "私人研究详情" : "Private research details"} onScroll={(event) => remember({ detailScroll: event.currentTarget.scrollTop })}>
      <button type="button" className="button research-detail-back" onClick={backToList}>{zh ? "返回研究列表" : "Back to research list"}</button>
      {detailLoading && <p role="status">{c.loading}</p>}
      {detailError !== null && <div role="alert" className="research-error"><p>{detailError instanceof ApiError && detailError.status === 404 ? c.unavailable : describeError(detailError, language)}</p><button className="button" type="button" disabled={busy} onClick={refresh}>{c.retry}</button></div>}
      {selected && <>
        <h2 ref={detailHeading} tabIndex={-1}><ResearchTitle value={selected.workspace.resource.title} workbench /></h2>
        <dl className="research-private-facts"><div><dt>{zh ? "作者 / 责任者" : "Authors / contributors"}</dt><dd>{selectedCatalogue.contributors ? <ResearchTitle value={selectedCatalogue.contributors} workbench /> : "—"}</dd></div><div><dt>{zh ? "日期" : "Date"}</dt><dd>{selectedCatalogue.date || "—"}</dd></div><div><dt>{zh ? "资料类型" : "Material type"}</dt><dd>{selectedCatalogue.materialType || "—"}</dd></div><div><dt>{zh ? "文件格式" : "File format"}</dt><dd>{mediaTypeLabel(selected.workspace.resource.mediaType) ?? (zh ? "未知" : "Unknown")}</dd></div><div><dt>{zh ? "已保存阅读位置" : "Saved reading position"}</dt><dd>{selected.progressError ? c.unavailable : selected.progress ? c.atPage.replace("{page}", String(selected.progress.physicalPage)) : c.none}</dd></div></dl>
        {selected.progressError !== null && <div className="research-error" role="alert"><p>{describeError(selected.progressError, language)}</p><button className="button" type="button" disabled={locked} onClick={refresh}>{c.retry}</button></div>}
        <button className="button button--primary" type="button" disabled={locked || detailLoading} onClick={() => open(selected.workspace.resource, selected.progress?.physicalPage)}>{c.open}</button>
        <section className="research-resource-settings" aria-label={c.status}>
          <div className="research-reading-controls"><label>{c.status}<select disabled={locked || detailLoading} value={selected.workspace.reading?.status ?? ""} onChange={(event) => updateReading({ status: (event.target.value || null) as ReadingState["status"] })}><option value="">{c.none}</option><option value="queued">{c.queued}</option><option value="reading">{c.inProgress}</option><option value="finished">{c.finished}</option></select></label>{(["important", "toCite"] as const).map((flag) => <label className="research-check" key={flag}><input type="checkbox" disabled={locked || detailLoading} checked={selected.workspace.reading?.[flag] ?? false} onChange={(event) => updateReading({ [flag]: event.target.checked })} />{c[flag]}</label>)}</div>
          <fieldset className="research-collection-picks" disabled={locked || detailLoading || collectionsLoading || collectionError !== null}><legend>{c.collections}</legend>{collections.filter((entry) => !entry.archivedAt || selected.workspace.collectionIds.includes(entry.id)).map((entry) => <label className="research-check" key={entry.id}><input type="checkbox" checked={selected.workspace.collectionIds.includes(entry.id)} disabled={Boolean(entry.archivedAt)} onChange={(event) => membership(entry, event.target.checked)} />{entry.name}{entry.archivedAt ? ` · ${c.archived}` : ""}</label>)}</fieldset>
          {context.section === "collections" && collection && selected.workspace.collectionIds.includes(collection.id) && <button className="button" type="button" disabled={locked || Boolean(collection.archivedAt) || detailLoading} onClick={() => membership(collection, false)}>{c.removeItem}</button>}
        </section>
        <PrivateResourceTags api={api} accountId={accountId ?? ""} language={language} resourceId={selected.workspace.resource.resourceId} resourceState={selected.workspace} initialTagIds={selected.workspace.tagIds ?? []} presentation="assign" active={!hidden} disabled={busy || noteDirty || collectionDirty || tagActivity.navigation.dirty || tagActivity.navigation.busy} refreshKey={tagRefresh} registerGuard={detailTagGuard} onActivityChange={detailTagActivity} onTagsChanged={() => setTagRefresh((value) => value + 1)} onChanged={(resourceId, tagIds) => {
          setDetail((value) => value?.key === viewKey && value.workspace.resource.resourceId === resourceId ? { ...value, workspace: { ...value.workspace, tagIds } } : value);
          if (tagId && !tagIds.includes(tagId)) refresh();
        }} />
        <div className="research-section-heading"><h3>{c.notes}</h3><button className="button" type="button" disabled={locked} onClick={toggleDeleted}>{deleted ? c.active : c.deleted}</button></div>
        {selected.notesError !== null && <div className="research-error" role="alert"><p>{describeError(selected.notesError, language)}</p><button className="button" type="button" disabled={locked} onClick={refresh}>{c.retry}</button></div>}
        {!deleted && <button className="button" type="button" disabled={locked || detailLoading || selected.workspace.resource.mediaType !== "application/pdf"} onClick={() => setEditor({ note: null, resource: selected.workspace.resource, ...(selected.progress ? { initialPhysicalPage: selected.progress.physicalPage } : {}) })}>{c.newNote}</button>}
        {selected.workspace.resource.mediaType !== "application/pdf" && <p className="research-muted">{c.noPdf}</p>}
        {editor && <NoteEditor key={`${editor.resource.resourceId}:${editor.resource.sourceId}:${editor.note?.id ?? "new"}`} editor={editor} api={api} busy={busy} run={(work) => run(async (valid) => { await work(); if (!valid()) return; })} onDirty={setNoteDirty} onCancel={resetEditor} onSaved={() => { resetEditor(); refresh(); setNotice(c.saved); }} />}
        <div className="research-notes">{selected.notes.items.map((note) => {
          const matches = note.sourceId === selected.workspace.resource.sourceId;
          return <article className="research-note" key={note.id}><div className="research-note-meta"><span>{c.atPage.replace("{page}", String(note.physicalPage))}{note.locator ? ` · ${note.locator}` : ""}</span><time dateTime={note.updatedAt}>{formatDate(note.updatedAt, language)}</time></div><p className="research-note-body">{note.body}</p>{!matches && <p className="research-muted">{c.oldSource}</p>}<div className="research-row-actions"><button className="button" type="button" disabled={locked || detailLoading} onClick={() => setEditor({ note, resource: selected.workspace.resource })}>{c.edit}</button><button className="button" type="button" disabled={locked || detailLoading} onClick={() => void run(async (valid) => { await api.updateNote(note, { body: note.body, locator: note.locator, deleted: !note.deletedAt }); if (valid()) refresh(); })}>{note.deletedAt ? c.restore : c.remove}</button>{matches && <button className="button" type="button" disabled={locked || detailLoading} aria-label={`${c.open}: ${c.atPage.replace("{page}", String(note.physicalPage))}`} onClick={() => open(selected.workspace.resource, note.physicalPage)}>{c.open}</button>}</div></article>;
        })}</div>
        {!selected.notes.items.length && !detailLoading && selected.notesError === null && <p className="research-muted">{c.empty}</p>}
        {selected.notes.nextBeforeId && <button className="button" type="button" disabled={locked} onClick={() => void run(async (valid) => { const cursor = selected.notes.nextBeforeId!; const next = await api.notes({ resourceId: selected.workspace.resource.resourceId, deleted, beforeId: cursor }); if (valid()) setDetail((value) => value?.key === viewKey && value.notes.nextBeforeId === cursor ? { ...value, notes: { ...next, items: [...value.notes.items, ...next.items], resources: [...value.notes.resources, ...next.resources] } } : value); })}>{zh ? "加载更多页码笔记" : "Load more page notes"}</button>}
      </>}
    </aside>}
  </div>;
}
