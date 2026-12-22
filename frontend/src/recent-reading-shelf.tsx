import { useEffect, useRef, useState } from "react";
import type { AcademicCloudApi } from "./api.ts";
import { useLanguage } from "./i18n-react.tsx";
import { mediaTypeLabel, researchCatalogueSummary } from "./research-resource-list.tsx";
import type { ReaderProgress, WorkspaceApi, WorkspacePage, WorkspaceResource } from "./workspace-api.ts";
import "./recent-reading-shelf.css";

interface Book { resource: WorkspaceResource; page: number }
type Covers = Map<string, { canvas: HTMLCanvasElement; pageCount: number }>;

function edition(resource: WorkspaceResource) {
  return JSON.stringify([resource.libraryId, resource.resourceId, resource.sourceId, resource.mediaType]);
}

function releaseCovers(covers: Covers, keep?: Set<string>) {
  for (const [id, { canvas }] of covers) {
    if (keep?.has(id)) continue;
    canvas.remove();
    canvas.width = canvas.height = 0;
    covers.delete(id);
  }
}

interface Props {
  workspace: WorkspaceApi | undefined;
  api: AcademicCloudApi;
  accountId: string;
  onOpen: (resource: WorkspaceResource, page: number, trigger: HTMLButtonElement) => void;
}

function recentBooks(page: WorkspacePage<ReaderProgress>) {
  const resources = new Map(page.resources.map(resource => [resource.resourceId, resource]));
  const books: Book[] = [];
  for (const progress of page.items) {
    const resource = resources.get(progress.resourceId);
    if (!resource || !resource.sourceId || resource.sourceId !== progress.sourceId ||
      !Number.isSafeInteger(progress.physicalPage) || progress.physicalPage < 1) continue;
    books.push({ resource, page: progress.physicalPage });
    resources.delete(progress.resourceId);
  }
  return books;
}

export function RecentReadingShelf({ workspace, accountId, ...props }: Props) {
  return workspace ? <AccountShelf key={accountId} workspace={workspace} {...props}/> : null;
}

function AccountShelf({ workspace, api, onOpen }: Omit<Props, "accountId" | "workspace"> & { workspace: WorkspaceApi }) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const [page, setPage] = useState<{ books: Book[]; next: string | null; deviceOnly: boolean; signal: AbortSignal } | null>(null);
  // Only completed rasters for this account and the last authorized page survive a focus check.
  const [covers] = useState<Covers>(() => new Map());
  useEffect(() => () => releaseCovers(covers), [covers]);
  const [expanded, setExpanded] = useState(false);
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const books = page?.books;
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const shelf = useRef<HTMLElement>(null);
  const [pendingHeight,setPendingHeight] = useState(0);
  useEffect(() => {
    let request: AbortController | undefined;
    function reload() {
      request?.abort();
      // Recheck access with the books removed, keeping only the shelf's footprint.
      setPendingHeight(shelf.current?.getBoundingClientRect().height ?? 0);
      setPage(null);
      setFailed(false);
      if (document.hidden) return;
      const current = request = new AbortController();
      void workspace.recent(cursor, current.signal).then(result => {
        if (current.signal.aborted) return;
        const books = recentBooks(result);
        releaseCovers(covers, new Set(books.map(book => edition(book.resource))));
        setPage({ books, next: result.nextBeforeId, deviceOnly: result.coverage === "authorized_device_sources", signal: current.signal });
      }).catch(() => {
        if (current.signal.aborted) return;
        releaseCovers(covers);
        setFailed(true);
      });
    }
    reload();
    window.addEventListener("focus", reload);
    window.addEventListener("online", reload);
    window.addEventListener("offline", reload);
    document.addEventListener("visibilitychange", reload);
    return () => {
      request?.abort();
      window.removeEventListener("focus", reload);
      window.removeEventListener("online", reload);
      window.removeEventListener("offline", reload);
      document.removeEventListener("visibilitychange", reload);
    };
  }, [workspace, retry, cursor, covers]);

  if (!expanded && !failed && (page ? !page.books.length && !page.next : !pendingHeight)) return null;
  return <section ref={shelf} className="recent-reading-shelf" data-expanded={expanded} aria-labelledby="recent-reading-title"
    style={!page && !failed && pendingHeight ? { minHeight: pendingHeight } : undefined}>
    <header><h2 id="recent-reading-title"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/></svg>{page?.deviceOnly ? (zh ? "本机最近阅读" : "Recently read on this device") : (zh ? "最近阅读" : "Recently read")}</h2>
      {(expanded || (page && (page.next || page.books.length > 6))) &&
        <button type="button" aria-expanded={expanded} onClick={() => { setCursors([]); setExpanded(!expanded); }}>
          {expanded ? (zh ? "收起" : "Show fewer") : (zh ? "查看全部" : "View all")}
        </button>}
    </header>
    {failed ? <p role="status">{zh ? "暂时无法读取阅读记录。" : "Reading history is unavailable."} <button type="button" onClick={() => setRetry(n => n + 1)}>{zh ? "重试" : "Retry"}</button></p>
      : !books ? <p role="status" aria-busy="true">{zh ? "正在读取阅读记录…" : "Loading reading history…"}</p>
      : books.length ? <ShelfBooks key={cursor ?? ""} api={api} books={books} expanded={expanded} onOpen={onOpen} covers={covers} authority={page.signal}/>
      : <p>{zh ? "本页没有可继续阅读的资料。" : "No available reading positions on this page."}</p>}
    {expanded && (cursors.length > 0 || page?.next) && <nav className="shelf-pages" aria-label={zh ? "阅读历史分页" : "Reading history pages"}>
      {cursors.length > 0 && <button type="button" onClick={() => setCursors(value => value.slice(0, -1))}>{zh ? "上一页" : "Previous page"}</button>}
      {page?.next && !cursors.includes(page.next) && <button type="button" onClick={() => setCursors(value => [...value, page.next!])}>{zh ? "下一页" : "Next page"}</button>}
    </nav>}
  </section>;
}

function ShelfBooks({ api, books, expanded, onOpen, covers, authority }: Pick<Props, "api" | "onOpen"> & {
  books: Book[]; expanded: boolean; covers: Covers; authority: AbortSignal;
}) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const slots = useRef(new Map<string, HTMLSpanElement>());
  const loadWithoutObserver = useRef<(() => void) | undefined>(undefined);
  const [counts, setCounts] = useState<Map<string, number>>(() => new Map());
  useEffect(() => {
    const control = new AbortController();
    const signal = AbortSignal.any([authority, control.signal]);
    const pending = new Set<Element>();
    const targets = new Map<Element, WorkspaceResource>();
    const completed = new Set<Element>();
    let working = false;
    let observer: IntersectionObserver | undefined;
    async function paintVisible() {
      if (working) return;
      working = true;
      try {
        while (pending.size && !signal.aborted) {
          const slot = pending.values().next().value!;
          pending.delete(slot);
          if (completed.has(slot)) continue;
          completed.add(slot);
          observer?.unobserve(slot);
          try {
            const { renderBookCover } = await import("./pdf-book-cover.ts");
            const id = edition(targets.get(slot)!);
            const { canvas, pageCount } = await renderBookCover(api, targets.get(slot)!, signal);
            if (signal.aborted) { canvas.width = canvas.height = 0; return; }
            slot.replaceChildren(canvas);
            covers.set(id, { canvas, pageCount });
            setCounts(state => new Map(state).set(id, pageCount));
          } catch { /* The confirmed title and reading position remain usable without a cover. */ }
        }
      } finally { working = false; }
    }
    if (typeof IntersectionObserver !== "undefined") observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) pending.add(entry.target);
        else pending.delete(entry.target);
      }
      void paintVisible();
    });
    for (const { resource } of books) {
      const slot = slots.current.get(resource.resourceId);
      if (!slot || resource.mediaType !== "application/pdf") continue;
      const cached = covers.get(edition(resource));
      if (cached) {
        slot.replaceChildren(cached.canvas);
        continue;
      }
      targets.set(slot, resource);
      observer?.observe(slot);
    }
    if (!observer) {
      loadWithoutObserver.current = () => {
        for (const slot of targets.keys()) if (!slot.closest("[hidden]") && !completed.has(slot)) pending.add(slot);
        void paintVisible();
      };
      loadWithoutObserver.current();
    }
    return () => {
      control.abort();
      observer?.disconnect();
      loadWithoutObserver.current = undefined;
      for (const { canvas } of covers.values()) canvas.remove();
    };
  }, [api, books, authority, covers]);
  useEffect(() => { loadWithoutObserver.current?.(); }, [expanded]);
  return <ul>{books.map(({ resource, page }, index) => {
    const identity = edition(resource);
    const count = counts.get(identity) ?? covers.get(identity)?.pageCount;
    const position = count && page <= count ? (zh ? `第 ${page} / ${count} 页` : `Page ${page} of ${count}`)
      : (zh ? `第 ${page} 页` : `Page ${page}`);
    const byline = researchCatalogueSummary(resource, language).contributors;
    return <li key={identity} hidden={!expanded && index >= 6}><button type="button" className="shelf-book" onClick={e => onOpen(resource, page, e.currentTarget)}>
      <span className="shelf-book-cover" aria-hidden="true"><span>{mediaTypeLabel(resource.mediaType) ?? (zh ? "文献" : "Document")}</span><span className="shelf-book-image" ref={slot => {
        if (slot) slots.current.set(resource.resourceId, slot); else slots.current.delete(resource.resourceId);
      }}/></span>
      <strong title={resource.title}>{resource.title}</strong>
      {byline && <span className="shelf-book-byline" title={byline}>{byline}</span>}
      <span className="shelf-book-position">{count && page <= count ? <><progress aria-hidden="true" value={page} max={count}/><span aria-hidden="true">{Math.round(100 * page / count)}%</span></> : null}<span className="shelf-page-label">{position}</span></span>
    </button></li>;
  })}</ul>;
}
