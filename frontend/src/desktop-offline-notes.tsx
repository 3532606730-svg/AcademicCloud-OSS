import { useEffect, useState } from "react";
import { desktopHost, type DesktopNoteDraft, type DesktopNoteSync, type DesktopOfflineNote } from "./desktop-host.ts";
import { useLanguage } from "./i18n-react.tsx";

const host = desktopHost()?.offline;

export function OfflinePageNotes({ handle, page, draftPage, onEditing, onOpened }: {
  handle: string; page: number; draftPage: number | null;
  onEditing: (editing: boolean) => boolean; onOpened: () => void;
}) {
  const zh = useLanguage().language === "zh-CN";
  const [notes, setNotes] = useState<{ items: DesktopOfflineNote[]; more: boolean } | null>(null);
  const [draft, setDraft] = useState<DesktopNoteDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [failure, setFailure] = useState(false);

  useEffect(() => {
    let active = true;
    void host?.notes?.(handle).then(result => { if (active) setNotes(result); }).catch(() => {});
    return () => { active = false; };
  }, [handle]);

  useEffect(() => {
    if (draftPage === null) return;
    if (!draft && notes && onEditing(true)) {
      setDraft({ physicalPage: draftPage, body: "", locator: null });
      setNotice("");
    }
    onOpened();
  }, [draft, draftPage, notes, onEditing, onOpened]);

  async function save() {
    if (!draft || saving || !host?.saveNote) return;
    setSaving(true); setNotice(""); setFailure(false);
    try {
      if (!await host.saveNote(handle, draft)) throw new Error("save failed");
      setNotes(await host.notes?.(handle).catch(() => null) ?? null);
      setDraft(null); onEditing(false);
      setNotice(zh ? "已保存到本机。" : "Saved on this device.");
    } catch {
      setFailure(true);
      setNotice(zh ? "本机保存失败，编辑内容已保留。" : "Couldn't save on this device. Your text is still here.");
    } finally { setSaving(false); }
  }

  return <section className="desktop-page-notes" aria-label={zh ? "离线页注" : "Offline page notes"}>
    <h2>{zh ? "页注" : "Page notes"}</h2>
    {notice && <p role={failure ? "alert" : "status"}>{notice}</p>}
    {draft ? <form className="research-note-editor" onSubmit={event => { event.preventDefault(); void save(); }}>
      <p>{zh ? `第 ${draft.physicalPage} 页` : `Page ${draft.physicalPage}`}</p>
      <div className="field">
        <label htmlFor="offline-note-locator">{zh ? "引文定位" : "Citation locator"}</label>
        <input id="offline-note-locator" value={draft.locator ?? ""} maxLength={200} disabled={saving}
          onChange={event => setDraft({ ...draft, locator: event.target.value || null })} />
      </div>
      <div className="field">
        <label htmlFor="offline-note-body">{zh ? "笔记正文" : "Note text"}</label>
        <textarea id="offline-note-body" autoFocus rows={5} maxLength={20_000} required value={draft.body} disabled={saving}
          onChange={event => setDraft({ ...draft, body: event.target.value })} />
      </div>
      <div className="research-row-actions">
        <button className="button button--primary" type="submit" disabled={saving || !draft.body.trim()}>{zh ? "保存到本机" : "Save on device"}</button>
        <button className="button button--quiet" type="button" disabled={saving} onClick={() => {
          setDraft(null); onEditing(false);
        }}>{zh ? "取消" : "Cancel"}</button>
      </div>
    </form> : <button className="button button--quiet" type="button" disabled={!notes} onClick={() => {
      if (onEditing(true)) { setDraft({ physicalPage: page, body: "", locator: null }); setNotice(""); }
    }}>{zh ? "新建当前页笔记" : "New note on this page"}</button>}
    {notes?.items.filter(note => note.physicalPage === page).map(note => <article className="research-note" key={note.id}>
      {note.pending && <small className="muted">{zh ? "待导入工作站" : "Waiting to import"}</small>}
      <p className="research-note-body">{note.body}</p>
      <button type="button" className="button button--quiet" disabled={!!draft || note.locked}
        onClick={() => { if (onEditing(true)) { setDraft({ id: note.id, physicalPage: note.physicalPage, locator: note.locator, body: note.body }); setNotice(""); } }}>
        {zh ? "编辑页注" : "Edit note"}</button>
    </article>)}
    {notes?.more && <p className="muted">{zh ? "此处显示最近保存的 50 条笔记。" : "Showing the 50 most recent saved notes."}</p>}
  </section>;
}

export function OfflineNoteSync({ result, busy, onSync }: { result: DesktopNoteSync; busy: boolean; onSync: (keepBothId?: string) => void }) {
  const zh = useLanguage().language === "zh-CN";
  const remaining = result.pendingCount ?? result.pending.length;
  if (!result.ok && !remaining) return <p role="status">{zh ? "暂时无法导入，草稿仍在本机。" : "Import is unavailable. Your drafts are still on this device."}</p>;
  return <section className="desktop-page-notes" aria-label={zh ? "离线页注导入" : "Import offline page notes"}>
    {remaining > 0 ? <>
      <h2>{zh ? `${remaining} 条页注待导入工作站` : `${remaining} notes to import`}</h2>
      <button className="button button--small" type="button" disabled={busy} onClick={() => onSync()}>{zh ? "重试导入" : "Retry import"}</button>
    </> : <p role="status">{zh ? "离线时写的页注都已并入工作台。" : "Notes written offline are in the workstation."}</p>}
    {result.pending.filter(item => !result.conflicts.some(conflict => conflict.local.id === item.id)).map(item => <article className="research-note" key={item.id}>
      <h3>{item.title}</h3><p className="research-note-body">{item.body}</p>
      {item.issue === "blocked" && <p className="muted">{zh ? "原件已变更或不可访问。本机笔记仍可复制。" : "The original changed or is unavailable. You can copy the saved text."}</p>}
    </article>)}
    {result.conflicts.map(({ local, latest }) => <article className="research-note offline-note-conflict" key={local.id}>
      <h3>{latest ? (zh ? "这条页注有两个版本" : "Two versions of this note") : (zh ? "这条草稿已有不同的保存记录" : "This draft has a different saved version")}</h3>
      <h4>{zh ? "本机版本" : "On this device"}</h4><p className="research-note-body">{local.body}</p>
      {latest && <><h4>{zh ? (latest.deleted ? "工作站版本已移除" : "工作站版本") : (latest.deleted ? "Removed in the workstation" : "Workstation version")}</h4>
      <p className="research-note-body">{latest.body}</p></>}
      <button type="button" className="button" disabled={busy} onClick={() => onSync(local.id)}>{zh ? "将本机版本另存为新笔记" : "Save the device version as a new note"}</button>
    </article>)}
  </section>;
}
