import "./window-frame.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { desktopHost, desktopLocalPdf, type DesktopHighlightSync, type DesktopNoteSync, type DesktopOfflineList, type DesktopOriginal, type OfflineOriginal } from "./desktop-host.ts";
import { OfflineNoteSync, OfflinePageNotes } from "./desktop-offline-notes.tsx";
import { OfflineEvidence, OfflineEvidenceSync, type EvidenceSelection } from "./desktop-offline-evidence.tsx";
import { DesktopOfflineManuscripts } from "./desktop-offline-manuscripts.tsx";
import { DesktopWorkstationControl } from "./desktop-workstation-panel.tsx";
import { DesktopLocalResearchControl } from "./desktop-local-research.tsx";
import { CitationFormDialog } from "./citation.tsx";
import { LanguageProvider, useLanguage } from "./i18n-react.tsx";
import { PdfReader, type PdfHighlight, type PdfReaderProps } from "./pdf-reader.tsx";
import { ThemeProvider } from "./theme.tsx";
import "./styles.css";
import "./theme.css";
import "./desktop-offline.css";

const host = desktopHost();
const offline = host?.offline;
const cache = host?.originals;

function OfflinePdfReader({ handle, ...props }: PdfReaderProps & { handle: string }) {
  const zh = useLanguage().language === "zh-CN";
  const [marks, setMarks] = useState<{ items: PdfHighlight[]; more: boolean } | null>(null);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    void offline?.highlights?.(handle).then(result => {
      if (active.current) setMarks(result);
    }).catch(() => {});
    return () => { active.current = false; };
  }, [handle]);
  async function commit(saved: Promise<boolean> | undefined) {
    if (!(await saved)) throw new Error("Offline highlight write failed");
    const result = await offline?.highlights?.(handle);
    if (active.current && result) setMarks(result);
  }
  return <>
    {marks?.more && <small className="muted" role="status">{zh ? "已显示最近 50 条高亮。" : "Showing the 50 most recent highlights."}</small>}
    <PdfReader {...props} {...(marks && offline?.addHighlight && offline.removeHighlight ? {
      highlights: marks.items,
      onCreateHighlight: draft => commit(offline.addHighlight?.(handle, draft)),
      onDeleteHighlight: mark => commit(offline.removeHighlight?.(handle, mark.id)),
    } : {})} />
  </>;
}

function OfflineCitation({ entry, handle }: { entry: OfflineOriginal; handle: string }) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setExpired(true), entry.expiresAt - Date.now());
    return () => window.clearTimeout(timer);
  }, [entry.expiresAt]);
  const citation = offline?.citation;
  if (!citation || expired || entry.expiresAt <= Date.now()) return null;
  return <>
    <button className="button button--small" type="button" onClick={() => setOpen(true)}>{t("citation.action")}</button>
    {open && <CitationFormDialog title={entry.title} contextKey={handle}
      generate={request => citation(handle, request)} onClose={() => setOpen(false)} />}
  </>;
}

export function OfflineLibrary() {
  const { language, setLanguage } = useLanguage();
  const zh = language === "zh-CN";
  const [list, setList] = useState<DesktopOfflineList | null>(null);
  useEffect(() => {
    if (list?.language && list.language !== language) setLanguage(list.language);
  }, [list?.language, language, setLanguage]);
  const [opened, setOpened] = useState<{ entry: OfflineOriginal; original: DesktopOriginal } | null>(null);
  const [painted, setPainted] = useState<{ handle: string; page: number } | null>(null);
  const [page, setPage] = useState(1);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [draftPage, setDraftPage] = useState<number | null>(null);
  const [evidenceSelection, setEvidenceSelection] = useState<EvidenceSelection | null>(null);
  const [syncResult, setSyncResult] = useState<DesktopNoteSync | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [highlightSync, setHighlightSync] = useState<DesktopHighlightSync | null>(null);
  const [syncingHighlights, setSyncingHighlights] = useState(false);
  const [showManuscripts, setShowManuscripts] = useState(false);
  const wasOffline = useRef(false);
  const lastRead = useRef<{ key: string; page: number } | undefined>(undefined);
  const [writing, setWriting] = useState(false);
  const mounted = useRef(true);
  const openingNow = useRef(false);
  const checking = useRef(false);
  const editingNow = useRef(false);
  const syncingNow = useRef(false);
  const highlightsSyncingNow = useRef(false);
  const writingNow = useRef(false);
  const onWriting = useCallback((value: boolean) => { writingNow.current = value; setWriting(value); }, []);
  const source = useMemo(() => opened && cache ? desktopLocalPdf(opened.original, cache) : undefined, [opened]);
  const paintedPage = opened && painted?.handle === opened.original.handle ? painted.page : null;
  const onOpened = useCallback(() => setDraftPage(null), []);
  const onEditing = useCallback((value: boolean) => {
    if (value && openingNow.current) return false;
    editingNow.current = value;
    setEditing(value);
    return true;
  }, []);

  const syncHighlights = useCallback(async (keepRemoteId?: string) => {
    if (highlightsSyncingNow.current || !offline?.syncHighlights) return;
    highlightsSyncingNow.current = true;
    setSyncingHighlights(true);
    try {
      const result = await offline.syncHighlights(keepRemoteId);
      if (mounted.current) setHighlightSync(result);
    } catch {
      if (mounted.current) setHighlightSync({ ok: false, pending: [] });
    } finally {
      highlightsSyncingNow.current = false;
      if (mounted.current) setSyncingHighlights(false);
    }
  }, []);

  const syncNotes = useCallback(async (keepBothId?: string) => {
    if (syncingNow.current || !offline?.syncNotes) return;
    syncingNow.current = true;
    setSyncing(true);
    try {
      const result = await offline.syncNotes(keepBothId);
      if (mounted.current) setSyncResult(result);
    } catch {
      if (mounted.current) setSyncResult({ ok: false, pending: [], conflicts: [] });
    } finally {
      syncingNow.current = false;
      if (mounted.current) setSyncing(false);
    }
  }, []);

  const refresh = useCallback(async () => {
    if (!offline || checking.current || editingNow.current || openingNow.current || writingNow.current) return;
    checking.current = true;
    try {
      const next = await offline.list();
      if (mounted.current && !editingNow.current && !writingNow.current) {
        setList(next);
        if (next.state !== "online") wasOffline.current = next.state === "offline";
        if (next.state !== "online" && next.state !== "offline") setHighlightSync(null);
        if (next.state !== "online" && next.state !== "offline") setSyncResult(null);
      }
    } catch {
      if (mounted.current && !editingNow.current && !writingNow.current) {
        setList({ state: "unavailable", entries: [] }); setSyncResult(null); setHighlightSync(null);
      }
    } finally { checking.current = false; }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (editingNow.current) { event.preventDefault(); event.returnValue = ""; }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 15000);
    window.addEventListener("online", refresh);
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
      window.removeEventListener("online", refresh);
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, [refresh]);

  useEffect(() => {
    if (list?.state === "online" || list?.state === "offline") void syncNotes();
    if (list?.state === "online" || list?.state === "offline") void syncHighlights();
  }, [list?.state, syncNotes, syncHighlights]);

  useEffect(() => () => {
    if (opened && cache) void cache.release(opened.original.handle).catch(() => {});
  }, [opened]);

  useEffect(() => {
    if (opened && list && !list.entries.some(entry => entry.key === opened.entry.key)) setOpened(null);
  }, [list, opened]);

  async function read(entry: OfflineOriginal, targetPage = 1) {
    if (!offline || !cache || openingNow.current || editingNow.current) return;
    if (opened?.entry.key === entry.key) { setPage(targetPage); return; }
    openingNow.current = true;
    setOpening(true);
    setError("");
    try {
      const result = await offline.open(entry.key);
      if (result.kind === "ready") {
        if (!mounted.current) { await cache.release(result.handle); return; }
        setPage(targetPage);
        setOpened({ entry, original: result });
        return;
      }
      if (mounted.current) setError(zh ? "本机原件不可用。联网后可重新保存。" : "The cached original is unavailable. Save it again when online.");
    } catch {
      if (mounted.current) setError(zh ? "无法打开本机原件。" : "Couldn't open the cached original.");
    } finally {
      openingNow.current = false;
      if (mounted.current) setOpening(false);
    }
  }

  const online = list?.state === "online";
  const status = list === null ? (zh ? "正在检查连接…" : "Checking connection…")
    : online ? (wasOffline.current ? (zh ? "连接已恢复" : "Connection restored") : (zh ? "已经联网" : "Connected"))
      : list.state === "signed_out" ? (zh ? "需要先联网登录并保存原件。" : "Sign in online and cache an original first.")
        : list.state === "unavailable" ? (zh ? "暂时无法确认读取权限。" : "Unable to verify access right now.")
          : (zh ? "离线阅读" : "Offline reading");
  const highlightPanel = highlightSync && (!highlightSync.ok || highlightSync.pending.length > 0) &&
          <section className="desktop-page-notes" aria-label={zh ? "高亮同步" : "Highlight sync"}>
            <h2>{zh ? "高亮同步" : "Highlight sync"}</h2>
            {!highlightSync.ok && <p role="status">{zh ? "暂时无法同步高亮。" : "Highlight sync is temporarily unavailable."}</p>}
            {highlightSync.pending.map(item => <article className="research-note" key={item.id}>
              {item.title && item.physicalPage !== null && <h3><bdi>{item.title}</bdi> · {zh ? `第 ${item.physicalPage} 页` : `page ${item.physicalPage}`}</h3>}
              {item.issue !== "blocked" && <p className="research-note-body"><bdi>{item.text}</bdi></p>}
              {item.issue === "blocked" ? <p>{zh ? "原件已换版或不可访问，高亮仍保存在本机。" : "The original changed or is unavailable. The change remains on this device."}</p>
                : item.issue === "conflict" ? <><p>{zh ? "工作台中的高亮已修改。" : "The workstation highlight was edited."}</p>
                  <button className="button button--small" type="button" disabled={syncingHighlights}
                    onClick={() => void syncHighlights(item.id)}>{zh ? "保留工作台高亮" : "Keep workstation highlight"}</button></>
                  : <p>{zh ? "待同步" : "Waiting to sync"}</p>}
            </article>)}
            <button className="button button--small" type="button" disabled={syncingHighlights}
              onClick={() => void syncHighlights()}>{zh ? "重试高亮同步" : "Retry highlight sync"}</button>
          </section>;
  return <main className="desktop-offline">
    <header>
      <div><span>AcademicCloud</span><h1>{showManuscripts ? (zh ? "离线写作" : "Offline writing") :
        (zh ? "离线文献" : "Offline documents")}</h1></div>
      <div className="desktop-offline-actions">
        {list?.state === "offline" && <DesktopLocalResearchControl disabled={editing || writing} />}
        {host?.manuscripts && <button type="button" className="button" disabled={editing || writing || opening}
          onClick={() => { setOpened(null); setShowManuscripts(value => !value); }}>
          {showManuscripts ? (zh ? "离线文献" : "Offline documents") : (zh ? "本机文稿" : "Local manuscripts")}
        </button>}
        {!showManuscripts && list?.state === "offline" && host?.compute && <DesktopWorkstationControl disabled={editing || opening}
          onCacheChanged={() => void refresh()} onOpenCachedPage={({ key, page: targetPage }) => {
            const entry = list.entries.find(item => item.key === key);
            if (entry) void read(entry, targetPage);
          }} />}
        <button className={online ? "button button--primary" : "button"} type="button" disabled={editing || writing} onClick={() => {
          if (!editingNow.current && !writingNow.current) void offline?.retry(lastRead.current);
        }}>{online ? (zh ? "返回工作台" : "Return to workstation") : (zh ? "重试连接" : "Reconnect")}</button>
      </div>
    </header>
    {showManuscripts ? (list?.state === "online" || list?.state === "offline"
      ? <DesktopOfflineManuscripts connected={list.state === "online"} onEditing={onWriting} />
      : <p className="offline-manuscripts-content" role="status">{status}</p>)
    : online ? <section className="desktop-offline-sync" aria-label={zh ? "离线标注同步" : "Offline annotation sync"}>
      <h2 role="status">{status}</h2>
      <p className="muted">{lastRead.current
        ? (zh ? "点「返回工作台」会回到刚才读的那一页。离线时写下的页注、高亮和摘录会自动并入，需要你决定的会列在下面。" : "Return to the workstation to go on at the page you were reading. Notes, highlights and excerpts made offline are merged. Anything that needs your decision is listed below.")
        : (zh ? "可以返回工作台了。离线时写下的页注、高亮和摘录会自动并入，需要你决定的会列在下面。" : "You can return to the workstation. Notes, highlights and excerpts made offline are merged. Anything that needs your decision is listed below.")}</p>
      <div className="desktop-offline-sync-columns">
        {syncResult && <OfflineNoteSync result={syncResult} busy={syncing} onSync={keepBothId => void syncNotes(keepBothId)} />}
        <OfflineEvidenceSync />
        {highlightPanel}
      </div>
    </section> : <div className="desktop-offline-body">
      <aside className="desktop-offline-library" data-opening={opening} aria-busy={opening} aria-label={zh ? "本机文献" : "Device library"}>
        <p className="muted" role="status">{status}</p>
        {list?.state === "offline" && list.entries.length === 0 && <p>{zh ? "本机没有可离线打开的原件。离线授权限当前会话，最长 24 小时。已缓存的原件可联网核验后续期。"
          : "No originals are available offline. Access lasts up to 24 hours in this session. Reconnect to verify and renew access to cached originals."}</p>}
        {error && <p className="alert alert--error" role="alert">{error}</p>}
        <ul>
          {list?.entries.map(entry => <li key={entry.key}>
            <button className="button button--quiet" type="button" disabled={opening || editing} onClick={() => void read(entry)}
              aria-pressed={opened?.entry.key === entry.key}><bdi>{entry.title}</bdi></button>
            <small>{zh ? "离线可读至" : "Available until"} {new Date(entry.expiresAt).toLocaleString(language)}</small>
            {list.state === "offline" && entry.libraryHolding && opened?.entry.key === entry.key && !opening && !editing &&
              <OfflineCitation key={opened.original.handle + ":" + entry.expiresAt} entry={entry} handle={opened.original.handle} />}
          </li>)}
        </ul>
        {opened && paintedPage !== null && <OfflinePageNotes key={opened.original.handle} handle={opened.original.handle}
          page={paintedPage} draftPage={draftPage} onEditing={onEditing} onOpened={onOpened} />}
        {list?.state === "offline" && syncResult && (!syncResult.ok || (syncResult.pendingCount ?? syncResult.pending.length) > 0) &&
          <OfflineNoteSync result={syncResult} busy={syncing || editing} onSync={keepBothId => void syncNotes(keepBothId)} />}
        {list?.state === "offline" && <>{highlightPanel}<OfflineEvidenceSync /></>}
        {opened && offline?.evidence && <OfflineEvidence key={opened.original.handle + ":evidence"} handle={opened.original.handle}
          selection={evidenceSelection} onClose={() => { setEvidenceSelection(null); onEditing(false); }} />}
      </aside>
      <section className="desktop-offline-reader" aria-label={zh ? "阅读原件" : "Read original"}
        data-document-ready={paintedPage !== null}>
        {opened && source ? <OfflinePdfReader key={opened.original.handle} handle={opened.original.handle} url={opened.entry.key} title={opened.entry.title}
          localFile={source} deviceOcrHandle={opened.original.handle} page={page} onPageChange={setPage}
          onPageRendered={number => { lastRead.current = { key: opened.entry.key, page: number }; setPainted({ handle: opened.original.handle, page: number }); }}
          {...(paintedPage === page && !editing ? { onNewNote: () => setDraftPage(page) } : {})}
          evidenceFromSelection onSaveEvidence={offline?.saveEvidence ? selection => {
            if (paintedPage !== selection.physicalPage || editingNow.current || !onEditing(true)) return;
            setEvidenceSelection(selection);
          } : undefined} />
          : (list?.entries.length ?? 0) > 0 && <div className="desktop-offline-reader-empty" role="status">
            {opening ? (zh ? "正在打开原件…" : "Opening original…") : (zh ? "选择要阅读的文献" : "Choose a document to read")}
          </div>}
      </section>
    </div>}
  </main>;
}

const root = document.getElementById("root");
if (root) createRoot(root).render(<ThemeProvider><LanguageProvider><OfflineLibrary /></LanguageProvider></ThemeProvider>);
