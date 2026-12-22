import { useEffect, useId, useRef, useState } from "react";
import { CloseIcon } from "./icons.tsx";
import { describeError, type Language } from "./i18n.ts";
import type { SavedLibraryView, SavedLibraryViewDefinition, SavedLibraryViewsApi } from "./saved-library-views-api.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import { useNetworkStatus } from "./use-network-status.ts";

export function SavedLibraryViewsDialog({ api, libraryId, language, definition, returnFocus, onOpen, onArchive, onClose }: {
  api: SavedLibraryViewsApi;
  libraryId: string;
  language: Language;
  definition: SavedLibraryViewDefinition | null;
  returnFocus: HTMLElement | null;
  onOpen: (view: SavedLibraryView) => void;
  onArchive: (view: SavedLibraryView) => void;
  onClose: () => void;
}) {
  const zh = language === "zh-CN";
  const online = useNetworkStatus();
  const title = useId();
  const [views, setViews] = useState<SavedLibraryView[] | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const composing = useRef(false);
  const operation = useRef(false);
  const retryId = useRef<{ name: string; id: string } | null>(null);
  const dialog = useModalDialog(onClose, false, returnFocus);

  useEffect(() => {
    if (!online) {
      setViews(null);
      return;
    }
    const controller = new AbortController();
    setError(null);
    void api.list(controller.signal).then(({ views }) => {
      if (!controller.signal.aborted) setViews(views.filter(view => view.libraryId === libraryId));
    }, caught => { if (!controller.signal.aborted) setError(caught); });
    return () => controller.abort();
  }, [api, libraryId, online]);

  async function write(work: () => Promise<{ view: SavedLibraryView }>, applied: (view: SavedLibraryView) => void) {
    if (!online || operation.current) return;
    operation.current = true;
    setSaving(true);
    setError(null);
    try {
      const { view } = await work();
      if (!dialog.current) return;
      setViews(current => [...(current ?? []).filter(item => item.id !== view.id), view]
        .sort((left, right) => left.position - right.position || left.id.localeCompare(right.id)));
      applied(view);
    } catch (caught) {
      if (dialog.current) setError(caught);
    } finally {
      operation.current = false;
      if (dialog.current) setSaving(false);
    }
  }

  function saveCurrent() {
    const trimmed = name.trim();
    if (!definition || !trimmed || !views) return;
    if (retryId.current?.name !== trimmed) retryId.current = { name: trimmed, id: crypto.randomUUID() };
    const { id } = retryId.current;
    const position = Math.min(1_000_000, Math.max(0, ...views.map(view => view.position)) + 1);
    void write(() => api.save(id, { name: trimmed, libraryId, definition, position, revision: 0 }), () => {
      retryId.current = null;
      setName("");
    });
  }

  return <dialog ref={dialog} className="library-search-filter-dialog" aria-modal="true" aria-labelledby={title}>
    <form onSubmit={event => { event.preventDefault(); if (!composing.current) saveCurrent(); }}>
      <header className="library-search-filter-header">
        <h2 id={title}>{zh ? "私人检索视图" : "Private search views"}</h2>
        <button type="button" className="library-search-filter-close" aria-label={zh ? "关闭" : "Close"} onClick={onClose}><CloseIcon size={18} /></button>
      </header>
      {!online ? <p role="status">{zh ? "私人检索视图保存在云端，不同步到本机。请联网后查看或保存。" : "Saved views are stored in the cloud only. Reconnect to view and save private searches."}</p> :
      <div className="library-saved-views">
        {error !== null && <p className="alert alert--error" role="alert">{describeError(error, language)}</p>}
        {views === null && error === null && <p role="status">{zh ? "正在加载视图…" : "Loading views…"}</p>}
        {views?.length === 0 && <p className="muted">{zh ? "暂无已保存的视图。" : "No saved views yet."}</p>}
        {views && views.length > 0 && <ul>
          {views.map(view => <li key={view.id}>
            {view.archivedAt ? <span>{view.name}</span> : <button disabled={saving} type="button" className="button button--quiet" onClick={() => onOpen(view)}>{view.name}</button>}
            <button disabled={saving} type="button" className="button button--quiet"
              aria-label={(view.archivedAt ? (zh ? "恢复 " : "Restore ") : (zh ? "归档 " : "Archive ")) + view.name}
              onClick={() => void write(() => api.archive(view, !view.archivedAt), updated => { if (updated.archivedAt) onArchive(updated); })}>
              {view.archivedAt ? (zh ? "恢复" : "Restore") : (zh ? "归档" : "Archive")}
            </button>
          </li>)}
        </ul>}
        {definition && views !== null && <div className="library-saved-views__save">
          <label>{zh ? "视图名称" : "View name"}<input value={name} maxLength={120} disabled={saving} onChange={event => setName(event.target.value)}
            onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} /></label>
          <button type="submit" className="button button--primary" disabled={saving || !name.trim()}>{zh ? "保存当前检索" : "Save current search"}</button>
        </div>}
      </div>}
    </form>
  </dialog>;
}
