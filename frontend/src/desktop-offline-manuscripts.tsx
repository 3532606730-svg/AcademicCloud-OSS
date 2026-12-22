import { noteListStyle } from "@academiccloud/compute-contracts/manuscript-page-layout";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ManuscriptDetailView } from "../../backend/src/contracts/manuscripts.ts";
import { desktopHost, type DesktopManuscriptComparison, type DesktopManuscriptDraft, type DesktopManuscriptEntry } from "./desktop-host.ts";
import { useLanguage } from "./i18n-react.tsx";
import { reviewPreview } from "./manuscript-word-format.ts";
import { tocDescription } from "./manuscript-toc.tsx";
import { ManuscriptEditor } from "./manuscript-editor.tsx";
import { MANUSCRIPT_STYLE_LABELS, allDocumentFootnotes, blockPlainText } from "./manuscript-editor-utils.ts";

const host = desktopHost()?.manuscripts;

export function DesktopOfflineManuscripts({ connected, onEditing }: { connected: boolean; onEditing: (value: boolean) => void }) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const [entries, setEntries] = useState<DesktopManuscriptEntry[] | null>(null);
  const [active, setActive] = useState<ManuscriptDetailView | null>(null);
  const [versions, setVersions] = useState<DesktopManuscriptComparison | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const mounted = useRef(false);
  const running = useRef(false);

  const refresh = useCallback(async () => {
    if (!host || running.current) return;
    running.current = true;
    setBusy(true);
    try {
      const result = connected ? await host.sync() : null;
      const saved = await host.list();
      if (!mounted.current) return;
      setEntries(saved);
      setNotice(result?.kind === "unavailable" ? (zh ? "暂未同步，请重试。" : "Sync is unavailable. Try again.") : "");
    } catch {
      if (mounted.current) setNotice(zh ? "暂时无法打开本机文稿。" : "Local manuscripts are unavailable.");
    } finally {
      running.current = false;
      if (mounted.current) setBusy(false);
    }
  }, [connected, zh]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => { mounted.current = false; };
  }, [refresh]);

  async function open(entry: DesktopManuscriptEntry, compare = false) {
    if (!host || running.current) return;
    running.current = true;
    setBusy(true);
    setNotice("");
    try {
      if (compare) {
        const result = await host.compare(entry.id);
        if (!mounted.current) return;
        if (result) { setVersions(result); return; }
      } else {
        const result = await host.open(entry.id);
        if (!mounted.current) return;
        if (result) { setVersions(null); onEditing(true); setActive(result); return; }
      }
      setNotice(zh ? "无法打开这份文稿，请刷新后重试。" : "Couldn't open this manuscript. Refresh and try again.");
    } catch {
      if (mounted.current) setNotice(zh ? "无法打开这份文稿。" : "Couldn't open this manuscript.");
    } finally {
      running.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  async function keepBoth() {
    if (!host || !versions || !connected || running.current) return;
    running.current = true;
    setBusy(true);
    let saved = false;
    try {
      const { id, title } = versions.local;
      const suffix = zh ? "（本机副本）" : " (device copy)";
      saved = await host.keepBoth(id, title.slice(0, 240 - suffix.length) + suffix);
    } catch {
      saved = false;
    } finally {
      running.current = false;
      if (mounted.current) setBusy(false);
    }
    if (!mounted.current) return;
    if (saved) {
      setVersions(null);
      await refresh();
      if (mounted.current) setNotice(zh ? "本机稿已另存为一份云端文稿。" : "The local copy was saved as a separate cloud manuscript.");
    } else {
      setNotice(zh ? "未确认云端副本，本机稿已保留，可重试。" : "Couldn't confirm the cloud copy. The local draft is kept. Try again.");
    }
  }

  const activeId = active?.id;
  const save = useCallback((revision: number, draft: DesktopManuscriptDraft) => activeId && host
    ? host.save(activeId, revision, draft) : Promise.resolve(null), [activeId]);

  if (active) return <div className="offline-manuscript-editor ms-workbench-embedded">
    <ManuscriptEditor language={language} manuscript={active} sources={[]} evidence={[]} compact saveOffline={save}
      onUpdated={setActive} onBack={() => { setActive(null); onEditing(false); void refresh(); }} />
  </div>;

  return <div className="offline-manuscripts-content" aria-busy={busy}>
    <div className="offline-manuscripts-heading">
      <h2>{zh ? "本机文稿" : "Local manuscripts"}</h2>
      {connected && <button type="button" className="button" disabled={busy} onClick={() => void refresh()}>
        {zh ? "同步文稿" : "Sync manuscripts"}
      </button>}
    </div>
    {notice && <p role="status">{notice}</p>}
    {entries?.length === 0 && <p>{zh ? "在写作工作台选择「保存离线副本」。" : "Choose “Keep an offline copy” in the writing workbench."}</p>}
    {entries && <ul className="offline-manuscripts-list">
      {entries.map(entry => <li key={entry.id}>
        <div><strong>{entry.title}</strong><small>{entry.projectTitle}</small></div>
        <span>{entry.issue === "conflict" ? (zh ? "保留两版" : "Both versions kept")
          : entry.issue === "review_pending" ? (zh ? "已保留在本机，等待云盘支持审阅" : "Saved locally until the cloud drive supports reviews")
          : entry.issue === "rejected" ? (zh ? "本机草稿需要修改" : "Local draft needs changes")
            : entry.pending ? (zh ? "待同步" : "Pending sync") : (zh ? "已保存到本机" : "On this device")}</span>
        <button type="button" className="button" disabled={busy} onClick={() => void open(entry)}>
          {zh ? "打开本机稿" : "Open local copy"}
        </button>
        {connected && entry.issue === "conflict" && <button type="button" className="button" disabled={busy}
          onClick={() => void open(entry, true)}>{zh ? "对比两版" : "Compare versions"}</button>}
      </li>)}
    </ul>}
    {versions && <section aria-label={zh ? "文稿版本对比" : "Manuscript comparison"}>
      <div className="offline-manuscripts-heading">
        <p>{zh ? `本机修改基于云端修订 #${versions.base.revision}。两版均已保留。`
          : `Local edits started from cloud revision #${versions.base.revision}. Both versions are kept.`}</p>
        <div className="desktop-offline-actions">
          {connected && <button type="button" className="button" disabled={busy} onClick={() => void keepBoth()}>
            {zh ? "另存本机稿到云端" : "Save local draft as a separate cloud copy"}
          </button>}
          <button type="button" className="button" disabled={busy} onClick={() => setVersions(null)}>
            {zh ? "关闭对比" : "Close comparison"}
          </button>
        </div>
      </div>
      <div className="offline-manuscript-comparison">
        {([["local", versions.local], ["cloud", versions.cloud]] as const).map(([key, version]) => <section key={key}>
          <h3>{key === "local" ? (zh ? "本机稿" : "Local copy") : (zh ? `云端稿 #${version.revision}` : `Cloud revision #${version.revision}`)}</h3>
          <p><strong>{version.title}</strong> · {MANUSCRIPT_STYLE_LABELS[version.citationStyle][zh ? "zh" : "en"]}</p>
          <div className="offline-manuscript-text">
            {reviewPreview(version.content,zh,version.authoredReview).map((line,i)=><p key={"review-"+i}>{line}</p>)}
            {version.content.blocks.map((block, index) => <p key={index}>{block.type === "toc" ? tocDescription(block, zh) : blockPlainText(block)}</p>)}
            <ol>{allDocumentFootnotes(version.content).map(note => <li key={note.id} value={note.number} style={{listStyleType:noteListStyle(note.placement,version.content.pageSettings)}}>{note.placement === "endnote" ? (zh ? "尾注 " : "Endnote ") : ""}{note.text}</li>)}</ol>
          </div>
        </section>)}
      </div>
    </section>}
  </div>;
}
