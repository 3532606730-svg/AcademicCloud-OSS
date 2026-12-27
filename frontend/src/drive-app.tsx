import { runDirectoryDownloads } from "./drive-download.ts";
import { checkDriveBatch, type DriveCheckProgress, type DriveUploadFile } from "./drive-upload-check.ts";
import { RecycledAttachmentNotice } from "./recycled-attachment.tsx";
import type { RecycledAttachment } from "../../backend/src/contracts/errors.ts";
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ApiError, type AcademicCloudApi, type Account, type DomainStorageStats, type EntriesResponse, type FavoritesResponse, type FileEntry, type FolderEntry, type LibrarySummary } from "./api.ts";
import { AuthShell } from "./auth-shell.tsx";
import { uploadDirectly, uploadPartDirectly } from "./direct-upload.ts";
import { isDrivePreviewable } from "./drive-preview-capabilities.ts";
import { describeError, describePurgeError, formatDate } from "./i18n.ts";
import { LanguageProvider, LanguageSwitch, useLanguage } from "./i18n-react.tsx";
import { CloudIcon, CloseIcon, DownloadIcon, FileIcon, FolderIcon, MoreIcon, PlusIcon, RecycleIcon, SearchIcon, StarIcon, UploadIcon } from "./icons.tsx";
import { calculateFileMd5 } from "./md5.ts";
import { ThemeProvider, useTheme } from "./theme.tsx";
import { useModalDialog } from "./use-modal-dialog.ts";
import { PendingUploadSource, RetryUpload } from "./pending-upload-source.tsx";
import { intakeNames, readLiteratureDrop, selectedLiteratureFiles, type LiteratureSelection } from "./literature-files.ts";
import { useUploadPage } from "./upload-page.tsx";
import { uploadName } from "./upload-job.ts";
import { useUploadManager } from "./upload-manager.ts";
import { formatBytes } from "./upload-metrics.ts";
import { publishedWorkstationDownload, workstationDownloadHref, workstationDownloadText } from "./workstation-download.ts";

import { DrivePreviewDialog as Preview, startPdfPreview } from "./drive-preview.tsx";
const OwnerAdministration = lazy(() => import("./owner-administration.tsx").then(module => ({ default: module.OwnerAdministrationDialog })));
const views = ["files", "recent", "favorites", "recycle"] as const;
type View = typeof views[number];
type FileRow = { id: string; displayName: string; mediaType: string | null; sizeBytes: number; updatedAt: string; version: string; library?: LibrarySummary; purging?: boolean; recent?: boolean };
type FileFailure = { key: string; message: string; link?: RecycledAttachment };
type DriveRow = { kind: "file"; item: FileRow } | { kind: "folder"; item: FolderEntry; ancestors?: FolderEntry[] };
type FileAction = { type: "folder" } | { type: "rename" | "move" | "purge"; row: DriveRow }
  | { type: "recycle"; row: DriveRow; pendingUploads?: boolean };
type Page = { rows: DriveRow[]; library: LibrarySummary | null; nextCursor: string | null; driveCursor: string | null; entries?: EntriesResponse };
const emptyPage: Page = { rows: [], library: null, nextCursor: null, driveCursor: null };
const fileRow = (item: FileRow): DriveRow => ({ kind: "file", item });
const accountRows = (entries: Pick<EntriesResponse, "folders" | "files">): DriveRow[] => [
  ...entries.folders.map(item => ({ kind: "folder" as const, item })),
  ...entries.files.map(fileRow),
];
const rowName = (row: DriveRow) => row.kind === "folder" ? row.item.name : row.item.displayName;
const rowKey = (row: DriveRow) => `${row.kind}:${row.item.id}`;
type SelectedFile = Extract<DriveRow, { kind: "file" }>;
const selectionKey = ({ item }: SelectedFile) => JSON.stringify([item.library?.id, item.id, item.version]);
const mayRemove = (file: FileRow, account: Account) => !file.recent && (!file.library || (account.role === "owner" && file.library.role === "manager"));
const driveView = (): View => views.find(view => view === new URLSearchParams(location.search).get("view")) ?? "files";

interface RecentAccess { id: string; at: string }
function readRecent(key: string): RecentAccess[] {
  try {
    const values: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(values) ? values.filter((entry): entry is RecentAccess =>
      typeof entry?.id === "string" && typeof entry?.at === "string").slice(0, 20) : [];
  } catch { return []; }
}

function downloadAddress(url: string) {
  const target = new URL(url, window.location.origin);
  if (target.protocol !== "https:" && target.origin !== window.location.origin) throw new Error("Invalid download address");
  return target.href;
}

function downloadFile(url: string) {
  const anchor = document.createElement("a");
  anchor.href = downloadAddress(url);
  anchor.rel = "noreferrer";
  anchor.download = "";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

// One user gesture grants a directory. Stream each object separately without buffering the collection.
async function downloadDirectory() {
  const host = window as Window & { showDirectoryPicker?: (options: { mode: "readwrite" }) => Promise<FileSystemDirectoryHandle> };
  if (!host.showDirectoryPicker) return null;
  const parent = await host.showDirectoryPicker({ mode: "readwrite" });
  return parent.getDirectoryHandle("AcademicCloud-" + crypto.randomUUID().slice(0, 8), { create: true });
}

async function saveDownload(directory: FileSystemDirectoryHandle, name: string, url: string, signal: AbortSignal) {
  // Never reuse a pre-existing target, including an empty local file.
  try {
    await directory.getFileHandle(name);
    throw new Error("File already exists");
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
  }
  const response = await fetch(downloadAddress(url), { credentials: "omit", referrerPolicy: "no-referrer", signal });
  if (response.status !== 200 || !response.body) throw new Error("Download unavailable");
  signal.throwIfAborted();
  const file = await directory.getFileHandle(name, { create: true });
  try {
    const writer = await file.createWritable();
    await response.body.pipeTo(writer, { signal });
  } catch (cause) {
    if ((await file.getFile()).size === 0) await directory.removeEntry(name);
    throw cause;
  }
}

function Dialog({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) {
  const { language } = useLanguage();
  const dialog = useModalDialog(onClose, false, null);
  return <dialog ref={dialog} className="drive-dialog" aria-label={title}>
    <header><h2>{title}</h2><button type="button" onClick={onClose} aria-label={language === "zh-CN" ? "关闭" : "Close"}><CloseIcon /></button></header>
    {children}
  </dialog>;
}

function PropertiesSheet({ children, label, onClose, trigger }: {
  children: ReactNode; label: string; onClose: () => void; trigger: HTMLElement | null;
}) {
  const dialog = useModalDialog(onClose, false, trigger);
  return <dialog ref={dialog} className="drive-properties" aria-label={label}>{children}</dialog>;
}

function Properties({ row, onClose, trigger }: { row: DriveRow; onClose: () => void; trigger: HTMLElement | null }) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const label = zh ? "文件属性" : "File properties";
  const [compact, setCompact] = useState(() => window.matchMedia?.("(max-width: 820px)").matches ?? false);
  useEffect(() => {
    const query = window.matchMedia?.("(max-width: 820px)");
    if (!query) return;
    const resize = () => setCompact(query.matches);
    query.addEventListener("change", resize);
    return () => query.removeEventListener("change", resize);
  }, []);
  const content = <>
    <header><h2>{compact ? rowName(row) : (zh ? "属性" : "Properties")}</h2>
      <button type="button" aria-label={zh ? "关闭属性" : "Close properties"} onClick={onClose}><CloseIcon /></button>
    </header>
    <dl>
      {!compact && <><dt>{zh ? "名称" : "Name"}</dt><dd>{rowName(row)}</dd></>}
      <dt>{zh ? "修改时间" : "Modified"}</dt><dd>{formatDate(row.item.updatedAt, language)}</dd>
      {row.kind === "file" && !row.item.recent && <>
        <dt>{zh ? "大小" : "Size"}</dt><dd>{formatBytes(row.item.sizeBytes)}</dd>
        <dt>{zh ? "类型" : "Type"}</dt><dd>{row.item.mediaType ?? "—"}</dd>
      </>}
    </dl>
  </>;
  return compact ? <PropertiesSheet label={label} onClose={onClose} trigger={trigger}>{content}</PropertiesSheet>
    : <aside className="drive-properties" aria-label={label}>{content}</aside>;
}

function FolderDestination({ api, selected, onSelect, excluded }: { api: AcademicCloudApi; selected: string | null; onSelect: (folderId: string | null) => void; excluded?: string }) {
  const { language } = useLanguage();
  const [path, setPath] = useState<FolderEntry[]>([]);
  const [folders, setFolders] = useState<FolderEntry[]>([]);
  const [error, setError] = useState<unknown>(null);
  const parentId = path.at(-1)?.id ?? null;
  useEffect(() => {
    const controller = new AbortController();
    setFolders([]);
    setError(null);
    api.listEntries(parentId, controller.signal).then(entries => {
      if (!controller.signal.aborted) setFolders(entries.folders);
    }, caught => { if (!controller.signal.aborted) setError(caught); });
    return () => controller.abort();
  }, [api, parentId]);
  return <div className="drive-destination">
    <button type="button" onClick={() => { setPath([]); onSelect(null); }}>{language === "zh-CN" ? "云盘根目录" : "Drive root"}</button>
    {path.map((folder, index) => <button key={folder.id} type="button" onClick={() => { setPath(path.slice(0, index + 1)); onSelect(folder.id); }}>{folder.name}</button>)}
    {error != null && <p role="alert">{describeError(error, language)}</p>}
    <ul>{folders.filter(folder => folder.id !== excluded).map(folder => <li key={folder.id}>
      <button type="button" onClick={() => { setPath([...path, folder]); onSelect(folder.id); }}><FolderIcon />{folder.name}</button>
    </li>)}</ul>
    <p>{language === "zh-CN" ? "目标文件夹" : "Destination"} · {selected ? path.at(-1)?.name : (language === "zh-CN" ? "云盘根目录" : "Drive root")}</p>
  </div>;
}

export function DriveApp({ api }: { api?: AcademicCloudApi }) {
  return <LanguageProvider><ThemeProvider><AuthShell api={api} productName="AcademicCloud Drive" loginFooter={<WorkstationDownload signedOut />}>
    {({ account, api, onSignedOut }) => <Drive key={account.id} account={account} api={api} onSignedOut={onSignedOut} />}
  </AuthShell></ThemeProvider></LanguageProvider>;
}

function Drive({ account, api, onSignedOut }: { account: Account; api: AcademicCloudApi; onSignedOut: (message?: ApiError) => void }) {
  const { language, t } = useLanguage();
  const expire = useEffectEvent(() => onSignedOut(new ApiError(401, "authentication_required")));
  useEffect(() => {
    // Session lookup checks the fixed expiry without extending it. Leave the
    // current view intact if the service is temporarily unreachable.
    const lifetime = new AbortController();
    let checking = false;
    async function checkSession() {
      if (document.hidden || checking) return;
      checking = true;
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]);
      try {
        const current = await api.getSession(signal);
        if (!signal.aborted && (current.id !== account.id || current.role !== account.role)) expire();
      } catch (error) {
        if (!signal.aborted && error instanceof ApiError && error.status === 401) expire();
      } finally {
        checking = false;
      }
    }
    const timer = window.setInterval(checkSession, 30_000);
    document.addEventListener("visibilitychange", checkSession);
    window.addEventListener("online", checkSession);
    return () => {
      lifetime.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", checkSession);
      window.removeEventListener("online", checkSession);
    };
  }, [account.id, account.role, api]);
  const zh = language === "zh-CN";
  const { mode, setMode } = useTheme();
  const [view, setView] = useState<View>(driveView);
  const [path, setPath] = useState<FolderEntry[]>([]);
  const [draftQuery, setDraftQuery] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<Page>(emptyPage);
  const [favorites, setFavorites] = useState<ReadonlySet<string>>(new Set());
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const pageEnd = useRef<HTMLDivElement>(null);
  const uploadRefreshPending = useRef(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [purgeError, setPurgeError] = useState<{ cause: unknown; personal: boolean } | null>(null);
  const actionLock = useRef(false);
  const pageRequest = useRef<AbortController | null>(null);
  const folderId = path.at(-1)?.id ?? null;
  const batchScope = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const scope = new AbortController();
    batchScope.current = scope;
    return () => scope.abort();
  }, [api, folderId, query, view]);
  const moreRequest = useRef<AbortSignal | null>(null);
  const actionTrigger = useRef<HTMLButtonElement | null>(null);
  const [details, setDetails] = useState<DriveRow | null>(null);
  const [preview, setPreview] = useState<{ file: FileRow; trigger: HTMLElement | null; initialPdf: ReturnType<typeof startPdfPreview> } | null>(null);
  const [action, setAction] = useState<FileAction | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [batch, setBatch] = useState<"recycle" | "purge" | null>(null);
  const [failedFiles, setFailedFiles] = useState<FileFailure[]>([]);
  const [browserDownloads, setBrowserDownloads] = useState<FileRow[]>([]);
  const selectable = page.rows.filter((row): row is SelectedFile => row.kind === "file" && (view !== "recycle" || mayRemove(row.item, account)));
  const chosen = selectable.filter(row => selected.has(selectionKey(row)));
  const removeTitle = view === "recycle" ? (zh ? "永久删除所选文件" : "Permanently delete selected")
    : (zh ? "移入回收站" : "Move selected to trash");
  const [name, setName] = useState("");
  const [destination, setDestination] = useState<string | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [panel, setPanel] = useState<"help" | "workstation" | "account" | "storage" | null>(() => location.hash === "#workstation" ? "workstation" : null);
  const [statistics, setStatistics] = useState<DomainStorageStats | null>(null);
  const [admin, setAdmin] = useState(false);
  const [transfers, setTransfers] = useState(false);
  const [pending, setPending] = useState<FileEntry[]>([]);
  const recentKey = `academiccloud.drive.recent.v1:${account.id}`;
  const labels: Record<View, string> = zh ? { files: "文件", recent: "最近使用", favorites: "收藏", recycle: "回收站" }
    : { files: "Files", recent: "Recent", favorites: "Favorites", recycle: "Recycle bin" };
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  useLayoutEffect(() => {
    setPage(emptyPage); setSelected(new Set()); setBatch(null); setFailedFiles([]); setBrowserDownloads([]);
  }, [folderId, query, view]);
  useEffect(() => {
    if (view !== "recycle") {
      setAction(current => current?.type === "purge" ? null : current);
      setPurgeError(null);
    }
  }, [view]);
  // Upload completions refresh page one. Defer that refresh while reading
  // farther down so an active transfer cannot collapse the list mid-scroll.
  const refreshAfterUpload = useCallback(() => {
    if (window.scrollY > 0) uploadRefreshPending.current = true;
    else refresh();
  }, [refresh]);
  useEffect(() => {
    const flush = () => {
      if (uploadRefreshPending.current && window.scrollY <= 0) {
        uploadRefreshPending.current = false;
        refresh();
      }
    };
    window.addEventListener("scroll", flush, { passive: true });
    return () => window.removeEventListener("scroll", flush);
  }, [refresh]);
  const upload = useUploadManager({ api, currentFolderId: folderId, checksumFile: calculateFileMd5, directUpload: uploadDirectly,
    directPartUpload: uploadPartDirectly, setError, setNotice, refresh: refreshAfterUpload, successDismissMs: 8_000 });

  useEffect(() => {
    const back = () => { setView(driveView()); setPath([]); setQuery(""); setDraftQuery(""); setDetails(null); setMenu(null); };
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, []);

  function navigate(next: View) {
    const url = new URL(location.href);
    if (next === "files") url.searchParams.delete("view");
    else url.searchParams.set("view", next);
    if (url.href !== location.href) history.pushState(null, "", url);
    setView(next); setPath([]); setQuery(""); setDraftQuery(""); setDetails(null); setMenu(null);
  }

  useEffect(() => {
    const controller = new AbortController();
    api.listFavorites(controller.signal).then(response => {
      if (!controller.signal.aborted) setFavorites(new Set([
        ...response.folders.map(folder => `folder:${folder.id}`),
        ...response.files.map(file => `file:${file.id}`),
        ...(response.libraryHoldings ?? []).map(({ holding }) => `file:${holding.file.id}`),
      ]));
    }, () => { /* The Favorites view presents its own loading error. */ });
    return () => controller.abort();
  }, [api, revision]);

  // Same-view refreshes keep the list visible. Navigation clears it in the selection effect.
  useLayoutEffect(() => {
    const request = new AbortController();
    pageRequest.current = request;
    const signal = request.signal;
    uploadRefreshPending.current = false;
    setLoading(true); setMore(false); setMoreFailed(false); setError(null);
    async function load(): Promise<Page> {
      if (view === "favorites") {
        const response: FavoritesResponse = await api.listFavorites(signal);
        return { ...emptyPage, rows: [
          ...response.folders.map(item => ({ kind: "folder" as const, item, ancestors: item.ancestors })),
          ...response.files.map(fileRow),
          ...(response.libraryHoldings ?? []).map(({ holding, library }) => fileRow({ ...holding.file, version: holding.version, library })),
        ] };
      }
      if (view === "recycle") {
        const [personal, libraries] = await Promise.all([api.listRecycle(signal), api.listLibraries(signal)]);
        const library = libraries.find(item => item.isDefault && item.role === "manager");
        const shared = library ? await api.listLibraryRecycle(library.id, signal) : [];
        return { ...emptyPage, rows: [...accountRows(personal), ...shared.map(item => fileRow({ ...item.file,
          version: item.version, purging: item.state === "purging", updatedAt: item.file.deletedAt, ...(library ? { library } : {}),
        }))] };
      }
      if (view === "recent") {
        const [latest, libraries] = await Promise.all([api.listRecentFiles?.(signal), api.listLibraries(signal)]);
        const libraryById = new Map(libraries.map(library => [library.id, library]));
        const available = new Map((latest?.resources ?? []).map(resource => [resource.resourceId, resource]));
        const times = new Map((latest?.items ?? []).map(item => [item.resourceId, item.updatedAt]));
        for (const item of readRecent(recentKey)) if ((times.get(item.id) ?? "") < item.at) times.set(item.id, item.at);
        const visits = [...times.entries()].sort((left, right) => right[1].localeCompare(left[1])).slice(0, 20);
        const rows = await Promise.all(visits.map(async ([id, updatedAt]) => {
          try {
            const resource = available.get(id) ?? await api.resolveRecentFile?.(id, signal);
            if (!resource) return null;
            const library = resource.libraryId ? libraryById.get(resource.libraryId) : undefined;
            if (resource.libraryId && !library) return null;
            return fileRow({ id, displayName: resource.title, mediaType: resource.mediaType, updatedAt,
              sizeBytes: 0, version: "", recent: true, ...(library ? { library } : {}) });
          } catch (caught) {
            if (caught instanceof ApiError && (caught.status === 404 || caught.status === 403)) return null;
            throw caught;
          }
        }));
        return { ...emptyPage, rows: rows.filter((row): row is DriveRow => row !== null) };
      }
      if (query && api.searchDriveEntries) {
        const [searchRes, libraries] = await Promise.all([
          api.searchDriveEntries(query, signal),
          api.listLibraries(signal),
        ]);
        const library = libraries.find(item => item.isDefault) ?? libraries[0] ?? null;
        signal.throwIfAborted();
        const own: DriveRow[] = [
          ...searchRes.folders.map(item => ({ kind: "folder" as const, item, ...(item.ancestors ? { ancestors: item.ancestors } : {}) })),
          ...searchRes.files.map(fileRow),
        ];
        if (!library) return { ...emptyPage, rows: own, driveCursor: searchRes.nextCursor };
        const shared = await readShared(library, query, null, signal);
        return { library, nextCursor: shared.nextCursor, driveCursor: searchRes.nextCursor, rows: [...own, ...shared.rows] };
      }
      const [entries, libraries] = await Promise.all([
        api.listEntries(folderId, signal), folderId ? Promise.resolve([]) : api.listLibraries(signal),
      ]);
      const library = libraries.find(item => item.isDefault) ?? libraries[0] ?? null;
      const normalQuery = query.toLocaleLowerCase();
      const own = accountRows(entries).filter(row => !normalQuery || rowName(row).toLocaleLowerCase().includes(normalQuery));
      if (!library) return { ...emptyPage, entries, rows: own };
      const shared = await readShared(library, query, null, signal);
      return { ...emptyPage, library, nextCursor: shared.nextCursor, entries, rows: [...own, ...shared.rows] };
    }
    void load().then(next => { if (!signal.aborted) setPage(next); }, caught => {
      if (!signal.aborted) {
        setPage(emptyPage); setError(caught);
        if (folderId && caught instanceof ApiError && caught.status === 404) setPath([]);
      }
    }).finally(() => { if (!signal.aborted) setLoading(false); });
    return () => request.abort();
  }, [api, folderId, query, recentKey, revision, view]);

  async function readShared(library: LibrarySummary, search: string, cursor: string | null, signal: AbortSignal) {
    if (search) {
      const result = await api.searchLibraryHoldings(library.id, search, signal, cursor ?? undefined, 50);
      return { rows: result.results.flatMap(result => result.holding ? [fileRow({ ...result.holding.file, version: result.holding.version, library })] : []), nextCursor: result.nextCursor };
    }
    const result = api.listLibraryHoldingsSorted ? await api.listLibraryHoldingsSorted(library.id, "newest", cursor, signal)
      : { holdings: await api.listLibraryHoldings(library.id, signal), nextCursor: null };
    return { rows: result.holdings.map(holding => fileRow({ ...holding.file, version: holding.version, library })), nextCursor: result.nextCursor };
  }

  async function loadMore() {
    const signal = pageRequest.current?.signal;
    if (!signal || signal.aborted || (!page.driveCursor && !page.nextCursor) || moreRequest.current === signal) return;
    moreRequest.current = signal;
    setMore(true); setMoreFailed(false); setError(null);
    try {
      const [personal, shared] = await Promise.all([
        page.driveCursor && api.searchDriveEntries ? api.searchDriveEntries(query, signal, page.driveCursor) : null,
        page.library && page.nextCursor ? readShared(page.library, query, page.nextCursor, signal) : null,
      ]);
      if ((personal?.nextCursor && personal.nextCursor === page.driveCursor) ||
          (shared?.nextCursor && shared.nextCursor === page.nextCursor)) throw new Error("Repeated page cursor");
      const rows: DriveRow[] = [
        ...(personal?.folders ?? []).map(item => ({ kind: "folder" as const, item, ancestors: item.ancestors })),
        ...(personal?.files ?? []).map(fileRow),
        ...(shared?.rows ?? []),
      ];
      if (!signal.aborted) setPage(current => {
        const ids = new Set(current.rows.map(rowKey));
        return { ...current, driveCursor: personal?.nextCursor ?? null, nextCursor: shared?.nextCursor ?? null,
          rows: [...current.rows, ...rows.filter(row => { const key = rowKey(row); if (ids.has(key)) return false; ids.add(key); return true; })] };
      });
    } catch (caught) { if (!signal.aborted) { setMoreFailed(true); setError(caught); } }
    finally { if (moreRequest.current === signal) moreRequest.current = null; if (!signal.aborted) setMore(false); }
  }

  const continueList = useEffectEvent(() => {
    if (!loading && !more && !moreFailed) void loadMore();
  });
  useEffect(() => {
    const end = pageEnd.current;
    if (!end || loading || more || moreFailed || (!page.driveCursor && !page.nextCursor)) return;
    let active = true;
    if (typeof IntersectionObserver === "function") {
      const observer = new IntersectionObserver(entries => {
        if (active && entries.some(entry => entry.isIntersecting)) continueList();
      }, { rootMargin: "0px 0px 720px 0px" });
      observer.observe(end);
      return () => { active = false; observer.disconnect(); };
    }
    const check = () => {
      if (active && end.getBoundingClientRect().top <= window.innerHeight + 720) continueList();
    };
    window.addEventListener("scroll", check, { passive: true });
    window.addEventListener("resize", check);
    if (end.getClientRects().length) check();
    return () => {
      active = false;
      window.removeEventListener("scroll", check);
      window.removeEventListener("resize", check);
    };
  }, [loading, more, moreFailed, page.driveCursor, page.nextCursor]);

  useEffect(() => {
    if (!transfers) return;
    const controller = new AbortController();
    void api.listPending(folderId, controller.signal).then(items => { if (!controller.signal.aborted) setPending(items); }, caught => {
      if (!controller.signal.aborted) setError(caught);
    });
    return () => controller.abort();
  }, [api, folderId, transfers, revision]);

  useEffect(() => {
    if (panel !== "storage") return;
    const controller = new AbortController();
    setStatistics(null);
    void api.getDriveStats?.(controller.signal).then(value => {
      if (!controller.signal.aborted) setStatistics(value);
    }, caught => { if (!controller.signal.aborted) setError(caught); });
    return () => controller.abort();
  }, [api, panel]);

  async function run(work: () => Promise<unknown>, success?: string) {
    if (actionLock.current) return;
    actionLock.current = true;
    setBusy(true); setError(null); setPurgeError(null); setNotice(""); setMenu(null);
    try { await work(); if (success) { setNotice(success); refresh(); } }
    catch (caught) { setError(caught); }
    finally { actionLock.current = false; setBusy(false); }
  }

  function remember(file: FileRow) {
    try {
      const entry = { id: file.id, at: new Date().toISOString() };
      localStorage.setItem(recentKey, JSON.stringify([entry, ...readRecent(recentKey).filter(item => item.id !== file.id)].slice(0, 20)));
    } catch { /* A disabled browser store does not affect file access. */ }
  }

  function authorize(file: FileRow, disposition: "attachment" | "inline") {
    return file.library ? api.createLibraryDownload(file.library.id, file.id, disposition) : api.createDownload(file.id, disposition);
  }

  function download(file: FileRow) {
    void run(async () => { downloadFile((await authorize(file, "attachment")).url); remember(file); });
  }

  function removeFile(file: FileRow, purge: boolean) {
    if (!mayRemove(file, account)) throw new ApiError(403, "forbidden");
    if (file.library) return purge ? api.permanentlyDeleteLibraryHolding(file.library.id, file.id, file.version)
      : api.recycleLibraryHolding(file.library.id, file.id, file.version);
    return purge ? api.permanentlyDeleteFile(file.id, file.version) : api.deleteFile(file.id);
  }

  function detach(link: RecycledAttachment) {
    if (view !== "recycle" || !link.canDetach) return;
    void run(async () => {
      await api.detachRecycledFile(link.fileId, link.version);
      setFailedFiles(current => current.filter(failure => failure.link?.fileId !== link.fileId));
    }, t("recycle.linkRemoved"));
  }

  function runSelected(operation: "download" | "recycle" | "purge") {
    const signal = batchScope.current?.signal;
    if (!signal || signal.aborted || !chosen.length || (operation === "purge") !== (view === "recycle")) return;
    if (operation !== "download" && chosen.some(row => !mayRemove(row.item, account))) return;
    void run(async () => {
      const failures = new Set<string>(), messages: FileFailure[] = [], requested: FileRow[] = [], retry: FileRow[] = [];
      setFailedFiles([]); setBrowserDownloads([]);
      let directory: FileSystemDirectoryHandle | null = null;
      if (operation === "download" && chosen.length > 1) {
        try { directory = await downloadDirectory(); }
        catch (cause) {
          if (cause instanceof DOMException && cause.name === "AbortError") return;
          throw cause;
        }
      }
      let expired = false;
      type Grant = Awaited<ReturnType<typeof authorize>>;
      const processFile = async (index: number, row: SelectedFile, prepared?: PromiseSettledResult<Grant>) => {
        const file = row.item;
        try {
          if (operation === "download") {
            if (prepared?.status === "rejected") throw prepared.reason;
            const grant = prepared?.value ?? await authorize(file, "attachment");
            if (signal.aborted || expired) return;
            if (directory) await saveDownload(directory, `${index + 1}-${file.displayName}`, grant.url, signal);
            else { downloadFile(grant.url); requested.push(file); }
            remember(file);
          } else await removeFile(file, operation === "purge");
        } catch (cause) {
          if (signal.aborted) return;
          if (expired) return;
          if (cause instanceof ApiError && cause.status === 401) { expired = true; batchScope.current?.abort(); onSignedOut(cause); return; }
          if (operation === "download") retry.push(file);
          failures.add(selectionKey(row));
          const reason = operation === "purge" ? describePurgeError(cause, language, !!file.library) : describeError(cause, language);
          const link = operation === "purge" && !file.library && cause instanceof ApiError
            && cause.recycledAttachment?.fileId === file.id ? cause.recycledAttachment : undefined;
          messages.push({ key: selectionKey(row), message: `${file.displayName} · ${reason}`, ...(link && { link }) });
        }
      };
      // Directory targets are uniquely numbered. Browser requests and mutations stay ordered.
      if (directory) await runDirectoryDownloads(chosen, signal, processFile);
      else if (operation === "download") {
        // Fetch a bounded wave of grants, then keep anchor clicks in selection order.
        for (let start = 0; start < chosen.length && !signal.aborted; start += 6) {
          const rows = chosen.slice(start, start + 6);
          const grants = await Promise.allSettled(rows.map(async row => {
            try { return await authorize(row.item, "attachment"); }
            catch (cause) {
              if (!signal.aborted && cause instanceof ApiError && cause.status === 401) {
                expired = true;
                batchScope.current?.abort();
                onSignedOut(cause);
              }
              throw cause;
            }
          }));
          for (const [i, row] of rows.entries()) {
            if (signal.aborted || expired) return;
            await processFile(start + i, row, grants[i]);
          }
        }
      }
      else for (const [index, row] of chosen.entries()) {
        if (signal.aborted || expired) return;
        await processFile(index, row);
      }
      if (signal.aborted || expired) return;
      const done = chosen.length - failures.size;
      setBatch(null); setSelected(failures); setFailedFiles(messages);
      setBrowserDownloads(requested.length > 1 ? [...requested, ...retry] : retry);
      if (done) {
        if (requested.length) setNotice(zh ? `已请求下载 ${done} 个文件` : `Requested ${done} downloads`);
        else if (directory) setNotice(zh ? `已保存 ${done} 个文件至 ${directory.name}` : `Saved ${done} files to ${directory.name}`);
        else {
          setNotice(zh ? `已处理 ${done} 个文件` : `Processed ${done} files`);
          setDetails(null); refresh();
        }
      }
    });
  }

  function openFile(file: FileRow, trigger: HTMLElement) {
    if (!isDrivePreviewable(file)) { download(file); return; }
    const initialPdf = startPdfPreview(file, async disposition => {
      const result = await authorize(file, disposition);
      if (mounted.current) remember(file);
      return result;
    });
    setPreview({ file, trigger, initialPdf });
  }

  function openFolder(row: Extract<DriveRow, { kind: "folder" }>) {
    if (view === "favorites") { navigate("files"); setPath([...(row.ancestors ?? []), row.item]); }
    else { setPath([...(row.ancestors ?? path), row.item]); setQuery(""); setDraftQuery(""); setDetails(null); }
  }

  function prepareAction(next: FileAction) {
    if (next.type === "purge") { setError(null); setPurgeError(null); }
    setAction(next); setMenu(null); setName(next.type === "rename" ? rowName(next.row) : ""); setDestination(null);
  }

  function submitAction(event: FormEvent) {
    event.preventDefault();
    if (!action || (action.type === "recycle" && action.pendingUploads)) return;
    const active = action;
    if (active.type === "purge") {
      if (view !== "recycle" || (active.row.kind === "file" && active.row.item.library && account.role !== "owner")) return;
      const row = active.row;
      void run(async () => {
        try {
          if (row.kind === "folder") await api.permanentlyDeleteFolder(row.item.id, row.item.version);
          else await removeFile(row.item, true);
          setNotice(t(row.kind === "folder" ? "folder.permanentDeleted" : "file.permanentDeleted"));
        } catch (caught) {
          setPurgeError({ cause: caught, personal: row.kind === "folder" || !row.item.library });
        } finally {
          setAction(null);
          refresh();
        }
      });
      return;
    }
    void run(async () => {
      if (active.type === "folder") await api.createFolder(name.trim(), folderId);
      else {
        const row = active.row;
        if (active.type === "rename") {
          if (row.kind === "folder") await api.updateFolder(row.item.id, { name: name.trim() });
          else await api.updateFile(row.item.id, { displayName: name.trim() });
        } else if (active.type === "move") {
          const result = await api.bulkOperation({ action: "move", items: [{ id: row.item.id, kind: row.kind, version: row.item.version }], destinationFolderId: destination });
          if (result.items[0]?.outcome !== "succeeded") throw new ApiError(409, "concurrent_change");
        } else if (row.kind === "folder") {
          try { await api.deleteFolder(row.item.id); }
          catch (caught) {
            if (!(caught instanceof ApiError && caught.code === "invalid_state")) throw caught;
            const uploads = await api.listPending(row.item.id).catch(() => []);
            if (!uploads.some(file => file.folderId === row.item.id && file.state === "pending_upload")) throw caught;
            setAction(current => current === active ? { type: "recycle", row, pendingUploads: true } : current);
            return;
          }
        } else await removeFile(row.item, false);
      }
      setAction(null); setDetails(null);
      setNotice(zh ? "更改已保存" : "Saved"); refresh();
    });
  }

  function restore(row: DriveRow) {
    void run(() => row.kind === "folder" ? api.restoreFolder(row.item.id)
      : row.item.library ? api.restoreLibraryHolding(row.item.library.id, row.item.id, row.item.version)
        : api.restoreFile(row.item.id), zh ? "已恢复" : "Restored");
  }

  function toggleFavorite(row: DriveRow) {
    const key = rowKey(row);
    const flag = !favorites.has(key);
    void run(async () => {
      if (row.kind === "folder") await api.setFolderFavorite(row.item.id, flag);
      else await api.setFileFavorite(row.item.id, flag);
      setFavorites(current => { const next = new Set(current); if (flag) next.add(key); else next.delete(key); return next; });
      if (view === "favorites") refresh();
    });
  }

  const tracking = new Set(upload.jobs.map(job => job.fileId));
  const pendingTransfers = pending.filter(file => file.folderId === folderId && !tracking.has(file.id));
  const transferPage = useUploadPage(upload.jobs.length + pendingTransfers.length);
  const directoryInput = useRef<HTMLInputElement>(null);
  const [preparing, setPreparing] = useState(0);
  const [batchSummary, setBatchSummary] = useState("");
  const [checks, setChecks] = useState<Map<AbortController, DriveCheckProgress>>(() => new Map());
  const [incomplete, setIncomplete] = useState<{ count: number; retry: () => void }[]>([]);
  const checkControllers = useRef(new Set<AbortController>());
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const protect = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      if (event.type === "drop") { depth.current = 0; setDragging(false); }
    };
    document.addEventListener("dragover", protect);
    document.addEventListener("drop", protect);
    return () => {
      mounted.current = false;
      for (const controller of checkControllers.current) controller.abort();
      checkControllers.current.clear();
      document.removeEventListener("dragover", protect);
      document.removeEventListener("drop", protect);
    };
  }, []);
  const canDrop = view === "files" && !preview && !action && !batch && !panel && !admin;
  const destinationName = path.at(-1)?.name ?? labels.files;
  const uploadScope = account.role === "owner"
    ? (zh ? "上传后进入公共馆藏，获授权成员可见。" : "Uploads enter the shared library and are visible to authorized members.")
    : (zh ? "上传后提交馆藏审核。" : "Uploads are submitted for library review.");
  function acceptDrop(transfer: DataTransfer) {
    // Chromium grants a FileList immediately. Do not wait on thousands of optional
    // filesystem handles before showing or starting a flat batch.
    const files = Array.from(transfer.files ?? []);
    const items = Array.from(transfer.items ?? []).filter(item => item.kind === "file");
    if (files.length > 1 && (!items.length || items.length === files.length) &&
        files.every(file => file.size > 0)) {
      void acceptSelection(selectedLiteratureFiles(files));
    } else {
      void acceptSelection(readLiteratureDrop(transfer));
    }
  }

  async function prepareBatch(files: DriveUploadFile[]) {
    if (!mounted.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    checkControllers.current.add(controller);
    function progress(value: DriveCheckProgress) {
      if (!signal.aborted) setChecks(current => new Map(current).set(controller, value));
    }
    function offerRetry(remaining: DriveUploadFile[]) {
      const issue = { count: remaining.length, retry: () => {
        setIncomplete(current => current.filter(entry => entry !== issue));
        setError(null);
        setBatchSummary("");
        void prepareBatch(remaining);
      } };
      setIncomplete(current => [...current, issue]);
    }
    progress({ total: files.length, queued: 0, duplicates: 0, failed: 0, pages: 0 });
    try {
      const { failed, state } = await checkDriveBatch(files, {
        api, owner: account.role === "owner", folderId, library: page.library, signal, progress,
        enqueue: entries => upload.enqueueFiles(entries, folderId),
      });
      if (signal.aborted) return;
      if (failed.length) offerRetry(failed);
      setBatchSummary(zh
        ? `已加入 ${state.queued} 份，跳过 ${state.duplicates} 份已有文件`
        : `Queued ${state.queued}, skipped ${state.duplicates} existing files`);
    } catch (cause) {
      if (!signal.aborted) { offerRetry(files); setError(cause); }
    } finally {
      checkControllers.current.delete(controller);
      if (mounted.current) setChecks(current => {
        const next = new Map(current);
        next.delete(controller);
        return next;
      });
    }
  }

  function chooseUploads() {
    setTransfers(true);
    void upload.chooseFreshFiles(entries => acceptSelection({
      sources: entries.map(item => ({ ...item, path: item.file.name })), unreadable: [],
    }));
  }

  async function acceptSelection(selection: LiteratureSelection | Promise<LiteratureSelection>) {
    setTransfers(true);
    setPreparing(n => n + 1);
    setBatchSummary("");
    try {
      const { sources, unreadable } = await selection;
      if (!mounted.current) return;
      const files = sources.filter(item => item.file.size > 0);
      const skipped = unreadable.length + sources.length - files.length;
      if (files.some(item => item.path.includes("/")) && !window.confirm(zh
        ? `将 ${files.length} 份文件直接上传至「${destinationName}」，不保留子目录。${uploadScope}继续吗？`
        : `Upload ${files.length} files into ${destinationName} without subfolders? ${uploadScope}`)) return;
      if (files.length) {
        const names = intakeNames(files, []);
        const entries = files.map(item => {
          const displayName = names.get(item);
          return displayName ? { ...item, displayName } : item;
        });
        if (sources.length > 1 || files[0]?.path.includes("/")) void prepareBatch(entries);
        else upload.enqueueFiles(entries, folderId);
      }
      if (skipped || !files.length) setNotice(skipped
        ? (zh ? `已跳过 ${skipped} 个空文件或无法读取的项目。` : `Skipped ${skipped} empty or unreadable items.`)
        : t("drop.notUploaded"));
    } catch (cause) { if (mounted.current) setError(cause); }
    finally { if (mounted.current) setPreparing(n => n - 1); }
  }
  const blockedFolder = action?.type === "recycle" && action.pendingUploads && action.row.kind === "folder" ? action.row : null;
  const title = query ? (zh ? `搜索结果 · ${query}` : `Search results · ${query}`) : path.at(-1)?.name ?? labels[view];
  const confirmTitle = action?.type === "folder" ? (zh ? "新建文件夹" : "New folder") : action?.type === "move" ? (zh ? "移动" : "Move")
    : action?.type === "rename" ? (zh ? "重命名" : "Rename") : action?.type === "purge" ? t("recycle.deleteForever") : (zh ? "移入回收站" : "Move to recycle bin");

  return <div className="drive-shell">
    <header className="drive-header">
      <a className="drive-brand" href="/" onClick={event => { event.preventDefault(); navigate("files"); }}><CloudIcon size={22}/><strong>AcademicCloud <b>Drive</b></strong></a>
      <form className="drive-search" role="search" onSubmit={event => {
        event.preventDefault();
        const submitted = draftQuery.trim();
        if (view !== "files") { navigate("files"); setDraftQuery(submitted); }
        else if (submitted === query) refresh();
        setQuery(submitted); setDetails(null); setMenu(null);
      }}>
        <SearchIcon /><input aria-label={zh ? "搜索文件" : "Search files"} maxLength={160} placeholder={zh ? "搜索文件" : "Search files"}
          value={draftQuery} onChange={event => { setDraftQuery(event.target.value); if (!event.target.value) setQuery(""); }} />
      </form>
      <div className="drive-header-actions">
        <button type="button" onClick={() => setPanel("help")}>{zh ? "帮助" : "Help"}</button>
        <button type="button" className="drive-account" title={account.loginName} onClick={() => setPanel("account")} aria-label={zh ? "账户" : "Account"}>{account.loginName.slice(0, 1).toLocaleUpperCase()}</button>
      </div>
    </header>
    <div className="drive-layout">
      <aside className="drive-sidebar">
        <nav aria-label={zh ? "云盘导航" : "Drive navigation"}>
          {views.map((item, index) => {
            const Icon = [FolderIcon, FileIcon, StarIcon, RecycleIcon][index]!;
            return <button type="button" key={item} aria-current={view === item ? "page" : undefined} onClick={() => navigate(item)}><Icon />{labels[item]}</button>;
          })}
        </nav>
        <div className="drive-secondary">
          <button type="button" onClick={() => setPanel("storage")}><CloudIcon />{zh ? "存储空间" : "Storage"}</button>
          <button type="button" onClick={() => setPanel("workstation")}><DownloadIcon />{zh ? "下载工作站" : "Get Workstation"}</button>
        </div>
      </aside>
      <main className="drive-content" aria-busy={loading}
        onDragEnter={event => {
          if (!canDrop || !event.dataTransfer.types.includes("Files")) return;
          event.preventDefault(); depth.current++; setDragging(true);
        }}
        onDragOver={event => {
          if (!canDrop || !event.dataTransfer.types.includes("Files")) return;
          event.preventDefault(); setDragging(true); event.dataTransfer.dropEffect = "copy";
        }}
        onDragLeave={() => {
          depth.current = Math.max(0, depth.current - 1);
          if (!depth.current) setDragging(false);
        }}
        onDrop={event => {
          if (!canDrop || (!event.dataTransfer.types.includes("Files") && !event.dataTransfer.files?.length)) return;
          event.preventDefault(); depth.current = 0; setDragging(false); acceptDrop(event.dataTransfer);
        }}>
        {dragging && canDrop && <div className="drive-drop" role="status">
          <UploadIcon />{zh ? `松开以上传至「${destinationName}」` : `Drop to upload to ${destinationName}`}<small>{uploadScope}</small>
        </div>}
        {path.length > 0 && <nav className="drive-breadcrumb" aria-label={zh ? "文件夹路径" : "Folder path"}>
          <button type="button" onClick={() => navigate("files")}>{labels.files}</button>
          {path.map((folder, index) => <button key={folder.id} type="button" onClick={() => { setPath(path.slice(0, index + 1)); setQuery(""); setDraftQuery(""); }}>{folder.name}</button>)}
        </nav>}
        <div className="drive-toolbar"><h1 className={query || path.length ? undefined : "drive-view-heading"}>{title}</h1><div>
          {view === "files" && <><button type="button" onClick={() => prepareAction({ type: "folder" })}><PlusIcon />{zh ? "新建文件夹" : "New folder"}</button>
            <button type="button" onClick={() => directoryInput.current?.click()}>{zh ? "上传文件夹" : "Upload folder"}</button>
            <button type="button" className="drive-primary" title={zh ? "选择文件，或拖到文件列表上传" : "Choose files or drop them on the list"} onClick={chooseUploads}><UploadIcon />{folderId
              ? (zh ? "上传至资料库" : "Upload to library") : (zh ? "上传" : "Upload")}</button></>}
          <button type="button" onClick={() => setTransfers(current => !current)} aria-expanded={transfers}>{zh ? "传输" : "Transfers"}{upload.jobs.length ? ` (${upload.jobs.length})` : ""}</button>
        </div></div>
        {view === "files" && <small className="drive-download-note">{uploadScope}</small>}
        <input type="file" multiple hidden ref={upload.uploadInputRef} onChange={event => {
          void acceptSelection(selectedLiteratureFiles(Array.from(event.currentTarget.files ?? [])));
          event.currentTarget.value = "";
        }} />
        <input type="file" multiple hidden ref={directoryInput} {...{ webkitdirectory: "" }} onChange={event => {
          void acceptSelection(selectedLiteratureFiles(Array.from(event.currentTarget.files ?? [])));
          event.currentTarget.value = "";
        }} />
        {error != null && <p className="drive-message drive-error" role="alert">{describeError(error, language)}</p>}
        {view === "recycle" && purgeError != null && <p className="drive-message drive-error" role="alert">
          {purgeError.personal && purgeError.cause instanceof ApiError && purgeError.cause.recycledAttachment
            ? <RecycledAttachmentNotice link={purgeError.cause.recycledAttachment} busy={busy} onDetach={detach} />
            : describePurgeError(purgeError.cause, language, !purgeError.personal)}
        </p>}
        {notice && <p className="drive-message" role="status">{notice}</p>}
        {transfers && <section className="drive-transfers" aria-label={zh ? "文件传输" : "File transfers"}>
          {upload.uploadPickerFallbackAvailable && <button type="button" onClick={() => upload.uploadInputRef.current?.click()}>{zh ? "用文件选择器上传" : "Choose files another way"}</button>}
          {preparing > 0 && <p role="status">{zh ? "正在读取文件并核对已有内容…" : "Reading files and checking existing content…"}</p>}
          {Array.from(checks, ([controller, state], index) => {
            const checked = state.queued + state.duplicates;
            return <div key={index}>
              <span role="status">{checked ? (zh
                ? `已核对 ${checked}/${state.total}，已加入 ${state.queued} 份，跳过 ${state.duplicates} 份已有文件`
                : `Checked ${checked}/${state.total}, queued ${state.queued}, skipped ${state.duplicates}`) : (zh
                ? `正在核对 ${state.total} 份文件，已读取 ${state.pages} 页清单`
                : `Checking ${state.total} files, read ${state.pages} pages`)}</span>
              <button type="button" onClick={() => controller.abort()}>{zh ? "停止核对，保留已入队文件" : "Stop checking and keep queued files"}</button>
            </div>;
          })}
          {incomplete.map((issue, index) => <div key={index} role="alert">
            <span>{zh ? `${issue.count} 份未核对，尚未上传` : `${issue.count} unchecked ${issue.count === 1 ? "file" : "files"}, not uploaded`}</span>
            <button type="button" onClick={issue.retry}>{zh ? "重试核对" : "Retry checks"}</button>
            <button type="button" onClick={() => setIncomplete(current => current.filter(item => item !== issue))}>{zh ? "忽略" : "Dismiss"}</button>
          </div>)}
          {batchSummary && <p role="status">{batchSummary}</p>}
          {!preparing && !checks.size && !incomplete.length && !batchSummary && upload.jobs.length === 0 && pendingTransfers.length === 0 && <p>{zh ? "没有传输任务" : "No transfers"}</p>}
          {transferPage.controls}
          {upload.jobs.slice(transferPage.start, transferPage.end).map(job => <div key={job.id}>
            <span>{uploadName(job)}</span>
            {!(job.existing && upload.sourceRecoveryFallbacks[job.existing.id]) &&
              <progress max={1} value={job.progress} aria-label={uploadName(job)} />}
            {job.error && <span role="alert">{job.error}</span>}
            {(job.phase === "paused" || job.phase === "error" || job.phase === "resumable") && <RetryUpload upload={upload} job={job} compact />}
            {job.phase === "uploading" && <button type="button" onClick={() => upload.pauseJob(job.id)}>{zh ? "暂停" : "Pause"}</button>}
            {["paused", "error", "resumable", "queued"].includes(job.phase) &&
              <button type="button" aria-label={t("upload.abandonAria", { name: uploadName(job) })}
                onClick={() => void upload.cancelSelection(job)}>{t("upload.abandon")}</button>}
          </div>)}
          {pendingTransfers.slice(Math.max(0, transferPage.start - upload.jobs.length), Math.max(0, transferPage.end - upload.jobs.length)).map(file => <div key={file.id}>
            <span>{file.displayName}</span>
            {upload.sourceRecoveryFallbacks[file.id] && <span role="alert">{upload.sourceRecoveryFallbacks[file.id]}</span>}
            <PendingUploadSource upload={upload} file={file} resumeLabel={zh ? "继续上传" : "Resume upload"} />
            <button type="button" disabled={busy || upload.recoveringSourceId === file.id}
              aria-label={t("upload.abandonAria", { name: file.displayName })} onClick={() => {
                if (!window.confirm(t("upload.abandonConfirm", { name: file.displayName }))) return;
                void run(async () => {
                  await upload.abandonPending(file);
                  setPending(items => items.filter(item => item.id !== file.id));
                }, t("upload.abandoned"));
              }}>{t("upload.abandon")}</button>
          </div>)}
        </section>}
        {failedFiles.length > 0 && <div role="alert" className="drive-message drive-error">
          {zh ? `${failedFiles.length} 个文件未完成，请核对后重试。` : `${failedFiles.length} files not processed. Check before retrying.`}
          <ul>{failedFiles.map(({ key, message, link }) => <li key={key}>{link && view === "recycle"
            ? <RecycledAttachmentNotice link={link} busy={busy || !selected.has(key)} onDetach={detach} />
            : message}</li>)}</ul>
        </div>}
        {browserDownloads.length > 0 && <details className="drive-message" open={failedFiles.length > 0}>
          <summary>{zh ? "下载未完成？可逐个下载" : "Downloads missing? Download individually"}</summary>
          {browserDownloads.map(file => <button key={file.id} type="button" disabled={busy} onClick={() => download(file)}>
            {zh ? `下载 ${file.displayName}` : `Download ${file.displayName}`}
          </button>)}
        </details>}
        {selectable.length > 0 && <div className="drive-selection">
          <label><input type="checkbox" disabled={busy} checked={chosen.length === selectable.length}
            ref={input => { if (input) input.indeterminate = chosen.length > 0 && chosen.length < selectable.length; }}
            onChange={event => {
              setSelected(new Set(event.currentTarget.checked ? selectable.map(selectionKey) : [])); setMenu(null);
            }} />
            {zh ? "全选已加载文件" : "Select all loaded files"}
          </label>
          {chosen.length > 0 && <>
          <span>{zh ? `已选 ${chosen.length} 个文件` : `${chosen.length} selected`}</span>
          {view !== "recycle" && <button type="button" disabled={busy} onClick={() => runSelected("download")}>
            {zh ? "下载所选文件" : "Download selected"}
          </button>}
          {chosen.every(row => mayRemove(row.item, account)) && <button type="button" disabled={busy}
            className={view === "recycle" ? "drive-error" : undefined} onClick={() => setBatch(view === "recycle" ? "purge" : "recycle")}>{removeTitle}</button>}
          <button type="button" disabled={busy} onClick={() => setSelected(new Set())}>{zh ? "取消选择" : "Clear selection"}</button>
          </>}
        </div>}
        <div className="drive-table-wrap"><table className="drive-table"><thead><tr>
          <th scope="col">{zh ? "名称" : "Name"}</th><th scope="col">{zh ? "修改时间" : "Modified"}</th><th scope="col">{zh ? "大小" : "Size"}</th><th scope="col" style={view === "recycle" ? { width: zh ? "10rem" : "14rem" } : undefined}><span className="drive-sr">{zh ? "操作" : "Actions"}</span></th>
        </tr></thead><tbody>{page.rows.map(row => {
          const key = rowKey(row);
          const available = view !== "recycle";
          const size = row.kind === "file" && !row.item.recent ? formatBytes(row.item.sizeBytes) : null;
          const personal = row.kind === "folder" || (!row.item.library && !row.item.recent);
          const mayRecycle = row.kind === "folder" || mayRemove(row.item, account);
          return <tr key={key}>
            <td><div className="drive-file-label">
              {row.kind === "file" && (available || mayRecycle) && <input type="checkbox" disabled={busy}
                aria-label={zh ? `选择 ${rowName(row)}` : `Select ${rowName(row)}`} checked={selected.has(selectionKey(row))}
                onChange={event => {
                  const next = new Set(selected);
                  if (event.currentTarget.checked) next.add(selectionKey(row)); else next.delete(selectionKey(row));
                  setSelected(next); setMenu(null);
                }} />}
              <button type="button" className="drive-row-name" disabled={!available} onClick={event => row.kind === "folder" ? openFolder(row) : openFile(row.item, event.currentTarget)}>
              {row.kind === "folder" ? <FolderIcon /> : <FileIcon />}<span>{rowName(row)}</span>
              {size && <small aria-hidden="true">{size}</small>}
            </button></div>
              {!available && row.kind === "file" && row.item.library &&
                <span className="drive-recycle-source">{t("recycle.sharedSource", { library: row.item.library.name })}
                  {row.item.purging && <> · {t("recycle.purging")}</>}</span>}
            </td><td>{formatDate(row.item.updatedAt, language)}</td><td>{size ?? "—"}</td>
            <td className="drive-actions-cell">{!available ? <>
              {mayRecycle && <button type="button" disabled={busy || (row.kind === "file" && row.item.purging)} onClick={() => restore(row)}>{zh ? "恢复" : "Restore"}</button>}
              {mayRecycle && <button type="button" className="drive-error" disabled={busy}
                aria-label={t("recycle.deleteForeverAria", { name: rowName(row) })}
                onClick={() => prepareAction({ type: "purge", row })}>{t("recycle.deleteForever")}</button>}
            </>
              : <><button type="button" aria-expanded={menu === key} aria-label={`${zh ? "操作" : "Actions"} · ${rowName(row)}`} onClick={event => { actionTrigger.current = event.currentTarget; setMenu(menu === key ? null : key); }}><MoreIcon /></button>
                {menu === key && <div className="drive-action-menu" aria-label={zh ? "文件操作" : "File actions"}>
                  {row.kind === "file" && <button type="button" onClick={() => download(row.item)}>{zh ? "下载" : "Download"}</button>}
                  <button type="button" onClick={() => toggleFavorite(row)}>{favorites.has(key) ? (zh ? "取消收藏" : "Remove favorite") : (zh ? "收藏" : "Add favorite")}</button>
                  <button type="button" onClick={() => { setDetails(row); setMenu(null); }}>{zh ? "属性" : "Properties"}</button>
                  {personal && <><button type="button" onClick={() => prepareAction({ type: "rename", row })}>{zh ? "重命名" : "Rename"}</button><button type="button" onClick={() => prepareAction({ type: "move", row })}>{zh ? "移动" : "Move"}</button></>}
                  {mayRecycle && <button type="button" onClick={() => prepareAction({ type: "recycle", row })}>{zh ? "移入回收站" : "Move to recycle bin"}</button>}
                </div>}</>}
            </td>
          </tr>;
        })}</tbody></table></div>
        {loading && <p className="drive-empty" role="status">{zh ? "正在加载文件…" : "Loading files…"}</p>}
        {!loading && error == null && page.rows.length === 0 && <p className="drive-empty">{query ? (zh ? "没有匹配的文件" : "No matching files") : (zh ? "这里还没有文件" : "No files here yet")}</p>}
        {(page.driveCursor || page.nextCursor) && <div ref={pageEnd} className="drive-page-end" role="status">
          {more ? (zh ? "正在加载…" : "Loading…") : moreFailed &&
            <button type="button" onClick={() => void loadMore()}>{zh ? "加载失败，重试" : "Retry loading files"}</button>}
        </div>}
      </main>
      {details && <Properties row={details} trigger={actionTrigger.current} onClose={() => setDetails(null)} />}
    </div>
    {batch && chosen.length > 0 && <Dialog title={removeTitle} onClose={() => { if (!busy) setBatch(null); }}>
      <form className="drive-dialog-form" onSubmit={event => { event.preventDefault(); runSelected(batch); }}>
        <p>{batch === "purge" ? (zh ? "永久删除后无法恢复。" : "This cannot be undone.")
          : (zh ? "移入回收站后可恢复。" : "You can restore these files from the recycle bin.")}</p>
        <ul className="drive-confirm-files">{chosen.map(row => <li key={selectionKey(row)}>{rowName(row)}
          {row.item.library && <> · {t("recycle.sharedSource", { library: row.item.library.name })}</>}</li>)}</ul>
        {chosen.some(row => row.item.library) && <p className="drive-error">{zh ? "此操作将影响共享馆藏的所有成员。" : "This affects all members of the shared library."}</p>}
        <footer><button type="button" disabled={busy} onClick={() => setBatch(null)}>{zh ? "取消" : "Cancel"}</button>
          <button type="submit" className="drive-primary" disabled={busy}>{removeTitle}</button></footer>
      </form>
    </Dialog>}
    {action && <Dialog title={confirmTitle} onClose={() => { if (!busy) setAction(null); }}><form className="drive-dialog-form" onSubmit={submitAction}>
      {(action.type === "folder" || action.type === "rename") && <label>{zh ? "名称" : "Name"}<input required value={name} maxLength={255} onChange={event => setName(event.target.value)} /></label>}
      {action.type === "move" && <FolderDestination api={api} selected={destination} onSelect={setDestination} {...(action.row.kind === "folder" ? { excluded: action.row.item.id } : {})} />}
      {blockedFolder ? <p role="alert">{zh
        ? `“${rowName(blockedFolder)}”中还有未完成的上传。请在该文件夹的「传输」中完成或放弃上传，再移入回收站。`
        : `“${rowName(blockedFolder)}” has unfinished uploads. Finish or abandon them in this folder’s Transfers before moving it to the recycle bin.`}</p>
        : action.type === "recycle" && <p>{action.row.kind === "file" && action.row.item.library
        ? t("library.recycleConfirm", { library: action.row.item.library.name, name: rowName(action.row) })
        : <>{rowName(action.row)} · {zh ? "可在回收站恢复" : "You can restore this from the recycle bin."}</>}</p>}
      {action.type === "purge" && <p style={{ overflowWrap: "anywhere" }}>
        {action.row.kind === "file" && action.row.item.library
          ? t("library.permanentConfirm", { library: action.row.item.library.name, name: rowName(action.row) })
          : t(action.row.kind === "folder" ? "folder.permanentConfirm" : "file.permanentConfirm", { name: rowName(action.row) })}
      </p>}
      {error != null && <p role="alert">{describeError(error, language)}</p>}
      <footer><button type="button" disabled={busy} onClick={() => setAction(null)}>{zh ? "取消" : "Cancel"}</button>
        {blockedFolder ? <button className="drive-primary" type="button" disabled={busy} onClick={() => {
          setAction(null); setError(null); openFolder(blockedFolder); setTransfers(true);
        }}>{zh ? "打开此文件夹的传输" : "Open folder transfers"}</button>
          : <button className="drive-primary" type="submit" disabled={busy || ((action.type === "folder" || action.type === "rename") && !name.trim())}>{confirmTitle}</button>}
      </footer>
    </form></Dialog>}
    {panel === "help" && <Dialog title={zh ? "帮助" : "Help"} onClose={() => setPanel(null)}><h3>{zh ? "上传须知" : "About uploads"}</h3>
      <p>{zh ? "请上传有权保存或共享的文件。入库后可在「文件」首页找到。上传中断后，可从「传输」选择原文件继续。" : "Upload files you have permission to store or share. Approved files appear on the Files home page. To resume an interrupted upload, select the same original in Transfers."}</p>
    </Dialog>}
    {panel === "workstation" && <Dialog title="AcademicCloud Workstation" onClose={() => setPanel(null)}>
      <p>{zh ? "桌面工作站用于专业阅读、研究和写作。" : "Use the desktop workstation for in-depth reading, research and writing."}</p>
      <WorkstationDownload />
    </Dialog>}
    {panel === "storage" && <Dialog title={zh ? "存储空间" : "Storage"} onClose={() => setPanel(null)}>{statistics ? <dl>
      <dt>{zh ? "已用空间" : "Used space"}</dt><dd>{formatBytes(statistics.totals.activeKnownBytes)}</dd>
      <dt>{zh ? "在用文件" : "Active files"}</dt><dd>{statistics.states.active.fileCount}</dd>
      <dt>{zh ? "回收站" : "Recycle bin"}</dt><dd>{formatBytes(statistics.states.deleted.knownBytes)}</dd>
      {statistics.quota.limitBytes !== null && <><dt>{zh ? "配额" : "Quota"}</dt><dd>{formatBytes(statistics.quota.limitBytes)}</dd></>}
    </dl> : error != null ? <p role="alert">{describeError(error, language)}</p> : <p role="status">{zh ? "正在读取…" : "Loading…"}</p>}</Dialog>}
    {panel === "account" && <Dialog title={zh ? "账户" : "Account"} onClose={() => setPanel(null)}>
      <p>{account.loginName}</p><LanguageSwitch labelled />
      <label className="drive-theme">{zh ? "主题" : "Theme"}<select value={mode} onChange={event => {
        const value = event.target.value; if (value === "light" || value === "dark" || value === "system") setMode(value);
      }}><option value="system">{zh ? "跟随系统" : "System"}</option><option value="light">{zh ? "浅色" : "Light"}</option><option value="dark">{zh ? "深色" : "Dark"}</option></select></label>
      {account.role === "owner" && <button type="button" onClick={() => { setPanel(null); setAdmin(true); }}>{zh ? "系统管理" : "Administration"}</button>}
      <button type="button" disabled={busy} onClick={() => { void run(async () => { await api.logout(); upload.abortUploads(); onSignedOut(); }); }}>{t("nav.signOut")}</button>
      {error != null && <p role="alert">{describeError(error, language)}</p>}
    </Dialog>}
    {admin && <Suspense fallback={null}><OwnerAdministration api={api} ownerId={account.id} onClose={() => setAdmin(false)} returnFocus={null}
      onAnnouncementChanged={refresh} onLibraryChanged={refresh} /></Suspense>}
    {preview &&
      <Preview file={preview.file} initialPdf={preview.initialPdf} authorize={async disposition => { const result = await authorize(preview.file, disposition); remember(preview.file); return result; }}
        onClose={() => setPreview(null)} onDownload={() => download(preview.file)} returnFocus={preview.trigger} />}
  </div>;
}

function WorkstationDownload({ signedOut = false }: { signedOut?: boolean }) {
  const zh = useLanguage().language === "zh-CN";
  const [version, setVersion] = useState<string | null>();
  useEffect(() => {
    let active = true;
    void publishedWorkstationDownload().then(release => { if (active) setVersion(release); });
    return () => { active = false; };
  }, []);
  const text = workstationDownloadText(zh, version);
  if (version === null) return <p>{text}</p>;
  if (signedOut) return <p className="drive-download-note">{zh
    ? "登录网盘后，选择「下载工作站」获取 Windows 安装包。"
    : "Sign in to Drive and choose Get Workstation to download the Windows installer."}</p>;
  return <>
    <a className="drive-primary drive-download" href={workstationDownloadHref(version)} download>{text}</a>
    <p className="drive-download-note">{zh ? "安装包还没有数字签名。Windows 提示「已保护你的电脑」时，点「更多信息」，再点「仍要运行」。升级前先退出 AcademicCloud，再运行新安装包，资料和设置都会保留。"
      : "The installer is not signed yet. If Windows says it protected your PC, choose More info, then Run anyway. To upgrade, quit AcademicCloud first and run the new installer. Your material and settings are kept."}</p>
  </>;
}
