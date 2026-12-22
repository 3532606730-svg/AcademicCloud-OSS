import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError } from "./api.ts";
import { COPY } from "./research-copy.ts";
import { useLanguage } from "./i18n-react.tsx";
import type { PageNote, WorkspaceApi, WorkspaceResource } from "./workspace-api.ts";
/** `initialBody` prefills a new note (for example from an AI reply); `draft` distinguishes successive prefilled drafts. */
export type Editor = { note: PageNote | null; resource: WorkspaceResource; initialPhysicalPage?: number; lockPage?: boolean; initialBody?: string; draft?: number };

export function NoteEditor({ editor, api, busy, run, onDirty, onCancel, onSaved }: {
  editor: Editor; api: WorkspaceApi; busy: boolean; run: (work: () => Promise<void>) => Promise<void>;
  onDirty: (dirty: boolean) => void; onCancel: () => void; onSaved: () => void;
}) {
  const { language } = useLanguage(); const c = COPY[language];
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [body, setBody] = useState(editor.note?.body ?? editor.initialBody ?? "");
  const [baseline, setBaseline] = useState(editor.note);
  const [latest, setLatest] = useState<PageNote | null>(null);
  const [locator, setLocator] = useState(editor.note?.locator ?? "");
  const initialPage = editor.note?.physicalPage ?? editor.initialPhysicalPage ?? 1;
  const [physicalPage, setPhysicalPage] = useState(String(initialPage));
  const dirty = body !== (editor.note?.body ?? "") || locator !== (editor.note?.locator ?? "") || physicalPage !== String(initialPage);
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  const save = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      const content = { body: body.trim(), locator: locator.trim() || null };
      if (baseline) {
        try { await api.updateNote(baseline, { ...content, deleted: !!baseline.deletedAt }); }
        catch (caught) {
          if (mounted.current && caught instanceof ApiError && caught.code === "concurrent_change") {
            const current = await api.note(baseline.id);
            if (mounted.current) setLatest(current.note);
          }
          throw caught;
        }
      } else await api.createNote({ ...content, resourceId: editor.resource.resourceId, sourceId: editor.resource.sourceId, physicalPage: Number(physicalPage) });
      if (mounted.current) onSaved();
    });
  };
  return <form className="research-note-editor" onSubmit={save} aria-label={editor.note ? c.edit : c.newNote}>
    <div className="research-note-location"><label>{c.page}<input type="number" min={1} max={1_000_000} step={1} required disabled={busy || !!editor.note || editor.lockPage} value={physicalPage} onChange={(e) => setPhysicalPage(e.target.value)} /></label><label>{c.locator}<input maxLength={200} disabled={busy} value={locator} onChange={(e) => setLocator(e.target.value)} /></label></div>
    {!editor.note && <p className="research-muted">{editor.lockPage ? (language === "zh-CN" ? "已关联创建笔记时正在阅读的页面。" : "Linked to the page you were reading when this note was started.") : c.physicalHelp}</p>}
    <label>{c.body}<textarea autoFocus required rows={7} maxLength={20_000} disabled={busy} value={body} onChange={(e) => setBody(e.target.value)} /></label>
    {latest && <div className="research-conflict"><h4>{c.latest}</h4>{latest.locator && <p>{latest.locator}</p>}<p className="research-note-body">{latest.body}</p><button className="button" type="button" disabled={busy} onClick={() => { setBaseline(latest); setLatest(null); }}>{c.useDraft}</button></div>}
    <div className="research-row-actions"><button className="button button--primary" type="submit" disabled={busy || !body.trim() || latest !== null}>{c.save}</button><button className="button button--quiet" type="button" disabled={busy} onClick={onCancel}>{dirty ? c.discard : c.cancel}</button></div>
  </form>;
}
