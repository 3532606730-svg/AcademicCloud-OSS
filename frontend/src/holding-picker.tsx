import { useEffect, useState } from "react";
import type { AcademicCloudApi, LibraryHolding } from "./api.ts";
import { libraryHoldingDisplayTitle } from "./library-display-title.ts";

export function useDefaultLibraryId(api: AcademicCloudApi, known?: string | null) {
  const [found,setFound] = useState<string | null>();
  useEffect(() => {
    if (known || !api.listLibraries) return;
    const controller = new AbortController();
    void api.listLibraries(controller.signal).then(libraries => {
      if (!controller.signal.aborted) setFound((libraries.find(item => item.isDefault) ?? libraries[0])?.id ?? null);
    }, () => { if (!controller.signal.aborted) setFound(null); });
    return () => controller.abort();
  }, [api,known]);
  return known ?? found;
}

export type HoldingChoice = { fileId: string; title: string; byline?: string; holding?: LibraryHolding | undefined; mediaType?: string | null | undefined };
type Results = { items: HoldingChoice[]; nextCursor: string | null };

export function useHoldingSearch(api: AcademicCloudApi, libraryId: string, zh: boolean, query: string,
  cursor: string | null, available?: readonly LibraryHolding[]) {
  const [results,setResults] = useState<Results | null>(null);
  const [error,setError] = useState(false);
  const [retry,setRetry] = useState(0);
  const term = query.trim();
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    function choice(holding: LibraryHolding): HoldingChoice {
      const name = holding.canonicalTitle?.trim(), authors = (holding.authorLabels ?? []).map(label => label.trim()).filter(Boolean);
      // The title leads; a paper by thirty authors must not push it out of sight.
      return {fileId:holding.file.id, title:name ? [name,holding.editionStatement?.trim()].filter(Boolean).join(" ") : libraryHoldingDisplayTitle(holding,zh ? "zh-CN" : "en"),
        ...(name && {byline:[authors.slice(0,3).join("、") + (authors.length > 3 ? (zh ? " 等" : " et al.") : ""), holding.date].filter(Boolean).join(" · ")}),
        holding, mediaType:holding.file.mediaType};
    }
    async function load(): Promise<Results> {
      if (term) {
        const page = await api.searchLibraryHoldings(libraryId,term,signal,cursor ?? undefined,40);
        return {items:page.results.map(row => row.holding ? choice(row.holding) : {
          fileId:row.fileId, title:row.catalogueDisplayTitle || row.canonicalTitle || row.displayName, mediaType:row.mediaType
        }), nextCursor:page.nextCursor};
      }
      // The workspace supplies only the loaded rows, possibly in another sort order.
      if (api.listLibraryHoldingsSorted) {
        const page = await api.listLibraryHoldingsSorted(libraryId,"newest",cursor,signal);
        return {items:page.holdings.map(choice),nextCursor:page.nextCursor};
      }
      if (available?.length) {
        const start = Number(cursor), end = start + 50;
        return {items:available.slice(start,end).map(choice), nextCursor:end < available.length ? String(end) : null};
      }
      return {items:(await api.listLibraryHoldings(libraryId,signal)).map(choice),nextCursor:null};
    }
    setError(false);
    setResults(null);
    const timer = window.setTimeout(() => {
      void load().then(page => { if (!signal.aborted) setResults(page); },
        () => { if (!signal.aborted) setError(true); });
    }, term && !cursor ? 200 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [api,libraryId,available,term,cursor,zh,retry]);
  return {results, error, retry: () => setRetry(value => value + 1)};
}

export function HoldingPicker({api,libraryId,available,zh,linked,onPick}:{
  api: AcademicCloudApi; libraryId: string; available?: readonly LibraryHolding[]; zh: boolean;
  linked?: ReadonlySet<string>; onPick: (choice: HoldingChoice) => Promise<void>;
}) {
  const [query,setQuery] = useState("");
  const [cursor,setCursor] = useState<string | null>(null);
  const [picking,setPicking] = useState(false);
  const {results, error, retry} = useHoldingSearch(api, libraryId, zh, query, cursor, available);

  async function pick(item: HoldingChoice) {
    if (picking) return;
    setPicking(true);
    try { await onPick(item); }
    finally { setPicking(false); }
  }
  const items = results?.items.filter(item => linked || !item.mediaType || item.mediaType === "application/pdf");
  return <div className="holding-picker">
    <input type="search" value={query} aria-label={zh ? "检索资料库馆藏" : "Search Library holdings"}
      placeholder={zh ? "搜索题名、作者或年代" : "Search title, author, or year"}
      onChange={event => { setQuery(event.target.value); setCursor(null); }}/>
    {error ? <p role="alert">{zh ? "暂时无法读取馆藏。" : "Could not load the Library."}
      <button type="button" onClick={retry}>{zh ? "重试" : "Retry"}</button></p>
      : !items ? <p role="status">{zh ? "检索中…" : "Searching…"}</p>
      : items.length ? <ul>{items.map(item => {
        const added = linked?.has(item.fileId);
        const action = added ? (zh ? "已添加" : "Added") : linked ? (zh ? "添加" : "Add") : (zh ? "附上" : "Attach");
        return <li key={item.fileId}><button type="button" data-file-id={item.fileId} disabled={picking || added}
          onClick={() => void pick(item)}><span>{item.title}{item.byline && <small>{item.byline}</small>}</span><span>{action}</span></button></li>;
      })}</ul> : <p role="status">{zh ? "本页没有匹配的文献。" : "No matching documents on this page."}</p>}
    {results?.nextCursor && <button type="button" onClick={() => setCursor(results.nextCursor)}>{zh ? "下一页" : "Next page"}</button>}
    {cursor && <button type="button" onClick={() => setCursor(null)}>{zh ? "返回首页" : "First page"}</button>}
  </div>;
}
