import { useEffect, useRef, useState } from "react";
import type { ResearchCollection, WorkspaceApi } from "./workspace-api.ts";
import type { Language } from "./i18n.ts";
import { describeError } from "./i18n.ts";
import { useHistoryDialog } from "./view-context.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import { collectionParentOptions } from "./collection-hierarchy.ts";

export function CollectionEditor({ api, items, collection, initialParentId, language, returnFocus, onClose, onSaved }: {
  api: WorkspaceApi; items: ResearchCollection[]; collection?: ResearchCollection | undefined; initialParentId: string | null;
  language: Language; returnFocus: HTMLElement | null; onClose: () => void; onSaved: (item: ResearchCollection) => void;
}) {
  const zh = language === "zh-CN";
  const [name, setName] = useState(collection?.name ?? "");
  const [parentId, setParentId] = useState(initialParentId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [discard, setDiscard] = useState(false);
  const busyRef = useRef(false), alive = useRef(true);
  const scope = useRef(api); scope.current = api;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const dirty = name !== (collection?.name ?? "") || parentId !== initialParentId;
  useEffect(() => {
    if (!dirty && !busy) return;
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [dirty, busy]);
  const close = useHistoryDialog(onClose, { canClose: () => {
    if (busyRef.current) return false;
    if (dirty) { setDiscard(true); return false; }
    return true;
  } });
  const dialog = useModalDialog(close, busy, returnFocus);
  const parents = collectionParentOptions(items, collection?.id);
  const hiddenParent = parentId !== null && !parents.some((item) => item.id === parentId) ? items.find((item) => item.id === parentId) : undefined;
  const submit = async () => {
    if (busyRef.current || !name.trim()) return;
    busyRef.current = true; setBusy(true); setError(null);
    try {
      const saved = collection
        ? await api.updateCollection(collection, name, !!collection.archivedAt, parentId === initialParentId ? undefined : parentId)
        : await api.createCollection(name, parentId);
      if (alive.current && scope.current === api) { onSaved(saved); close.replaceWith(onClose); }
    } catch (caught) { if (alive.current && scope.current === api) setError(caught); }
    finally { busyRef.current = false; if (alive.current && scope.current === api) setBusy(false); }
  };
  return <dialog ref={dialog} className="workbench-collection-picker" aria-label={collection ? (zh ? "编辑收藏集" : "Edit collection") : (zh ? "新建收藏集" : "New collection")}>
    <h2>{collection ? (zh ? "编辑收藏集" : "Edit collection") : (zh ? "新建收藏集" : "New collection")}</h2>
    <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <label>{zh ? "名称" : "Name"}<input autoFocus value={name} maxLength={120} disabled={busy} onChange={(event) => { setName(event.target.value); setDiscard(false); }} /></label>
      <label>{zh ? "上级收藏集" : "Parent collection"}<select value={parentId ?? ""} disabled={busy} onChange={(event) => { setParentId(event.target.value || null); setDiscard(false); }}>
        <option value="">{zh ? "无（根目录）" : "None (root)"}</option>
        {hiddenParent && <option value={hiddenParent.id}>{hiddenParent.name} {zh ? "（已归档）" : "(archived)"}</option>}
        {parents.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      {error !== null && <p role="alert">{describeError(error, language)}</p>}
      {discard ? <div role="alert"><p>{zh ? "放弃未保存的修改？" : "Discard unsaved changes?"}</p><div className="workbench-picker-actions">
        <button type="button" className="button" onClick={() => close.replaceWith(onClose)}>{zh ? "放弃修改" : "Discard changes"}</button>
        <button type="button" className="button" onClick={() => setDiscard(false)}>{zh ? "继续编辑" : "Keep editing"}</button>
      </div></div> : <div className="workbench-picker-actions">
        <button type="submit" className="button button--primary" disabled={busy || !name.trim()}>{busy ? (zh ? "正在保存…" : "Saving…") : (zh ? "保存" : "Save")}</button>
        <button type="button" className="button button--quiet" disabled={busy} onClick={() => close()}>{zh ? "取消" : "Cancel"}</button>
      </div>}
    </form>
  </dialog>;
}
