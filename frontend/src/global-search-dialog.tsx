import { createPortal } from "react-dom";
import { desktopHost } from "./desktop-host.ts";
import { AssistantButton } from "./assistant-button.tsx";
import { useAssistantBroker, usePublishAssistantContext } from "./assistant-context.tsx";
import { isImeKey } from "./ime-key.ts";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { deviceIndexNotice, marked, ocrSourceLabel, searchMatchLabel } from "./search-match.tsx";
import { useModalDialog } from "./use-modal-dialog.ts";
import { formatDate } from "./i18n.ts";
import type { GlobalHybridSearchInput, GlobalHybridSearchResponse, GlobalSearchEntityKind, V1WorkstationApi } from "./v1-workstation-api.ts";
import "./global-search-dialog.css";

export type GlobalSearchDestinations = {
  devicePage?(key: string, page: number): void;
  source?(fileId: string, sourceId: string | undefined, page: number | undefined): boolean;
  project?(projectId: string, manuscriptId: string | undefined): boolean;
};
type Hit = GlobalHybridSearchResponse["hits"][number];
export type SearchMode = "hybrid" | "exact";
export const researchKinds = ["page_note", "evidence_card", "project", "project_memory", "transcription", "translation", "manuscript"] as const;
const privatePageKinds: readonly GlobalSearchEntityKind[] = ["page_note", "evidence_card", "transcription", "translation"];
export const kindNames: Record<GlobalSearchEntityKind, readonly [string, string]> = {
  library_holding: ["馆藏", "Library item"], library_page: ["原文", "Source text"],
  page_note: ["页注", "Page note"], evidence_card: ["摘录与笔记", "Excerpts and notes"],
  project: ["课题", "Project"], project_memory: ["课题记录", "Project record"],
  transcription: ["录文", "Transcription"], translation: ["译文", "Translation"], manuscript: ["文稿", "Manuscript"],
};
type SearchProps = {
  api: V1WorkstationApi; open: boolean; submittedQuery?: string | null; onClose(): void;
  returnFocus?: HTMLElement | null; destinations?: GlobalSearchDestinations; zh?: boolean;
};

function actionForHit({ locator }: Hit, destinations: GlobalSearchDestinations | undefined, zh: boolean) {
  const { deviceKey, fileId, sourceId, physicalPage, projectId, manuscriptId } = locator;
  const validPage = physicalPage === undefined || (Number.isSafeInteger(physicalPage) && physicalPage >= 1);
  if (deviceKey && destinations?.devicePage && validPage) {
    const open = destinations.devicePage;
    return { label: physicalPage ? (zh ? "打开本机原页" : "Open device page") : (zh ? "打开本机原件" : "Open device original"),
      open() { open(deviceKey, physicalPage ?? 1); return true; } };
  }
  if (fileId && destinations?.source && validPage && (physicalPage === undefined || sourceId)) return {
    label: physicalPage ? (zh ? "打开原页" : "Open source page") : (zh ? "打开文献" : "Open source"),
    open: () => destinations.source!(fileId, sourceId, physicalPage),
  };
  if (projectId && destinations?.project) return {
    label: manuscriptId ? (zh ? "打开文稿" : "Open manuscript") : (zh ? "打开所属课题" : "Open project"),
    open: () => destinations.project!(projectId, manuscriptId),
  };
  return undefined;
}

function hitLabel(hit: Hit, zh: boolean) {
  if (hit.kind === "library_page") {
    if (hit.correctionRevision) return `${ocrSourceLabel("private", zh)} · v${hit.correctionRevision}`;
    if (hit.sharedCorrection) return ocrSourceLabel("shared", zh);
    if (hit.machineOcr) return ocrSourceLabel("machine", zh);
    return zh ? "文献正文" : "Document text";
  }
  return kindNames[hit.kind][zh ? 0 : 1];
}

function snippetMatch(hit: Hit, query: string) {
  const range = hit.matchRange;
  if (range && Number.isInteger(range[0]) && Number.isInteger(range[1]) && range[0] >= 0 && range[1] > range[0] && range[1] <= hit.snippet.length) return [range];
  const at = hit.snippet.indexOf(query);
  return at < 0 || !query ? [] : [[at, at + query.length] as const];
}

function Results({ result, destinations, zh, onOpened }: {
  result: GlobalHybridSearchResponse; destinations?: GlobalSearchDestinations | undefined; zh: boolean; onOpened?: (() => void) | undefined;
}) {
  return <>
    {result.deviceIndex && <p className="global-search-count" role="status">{deviceIndexNotice(result.deviceIndex,zh)}</p>}
    {!result.devicePages && (!result.deviceIndex || result.totalHits > 0) && <p className="global-search-count" role="status">
      {result.moreDevicePages ? (zh ? `显示 ${result.hits.length} 条相关结果，本机原文还有更多命中。` : `Showing ${result.hits.length} results. More pages match on this device.`) :
       result.totalHits === 0 ? (zh ? "未找到匹配记录。" : "No matching records.") :
        (zh ? `找到 ${result.totalHits} 条结果` : `${result.totalHits} ${result.totalHits === 1 ? "result" : "results"}`)}
      {!result.moreDevicePages && result.totalHits > result.hits.length && (zh ? ` · 显示前 ${result.hits.length} 条` : ` · Showing first ${result.hits.length}`)}
    </p>}
    {result.limitedSources && <p role="status">{zh ? "页注、摘录、录文和译文仅核对了最相关的 128 份原件。请缩小检索范围查看更多结果。"
      : "Notes, excerpts, transcriptions and translations were checked against the 128 closest matching sources. Narrow your search to find more results."}</p>}
    {!!result.hits.length && <ul className="global-search-results" aria-label={zh ? "检索结果" : "Search results"}>
      {result.hits.map(hit => {
        const action = actionForHit(hit, destinations, zh);
        const content = <>
          <strong dir="auto">{hit.title}</strong>
          <span className="global-search-meta">{hitLabel(hit, zh)} · {searchMatchLabel(hit.matchKind, zh)}
            {hit.locator.physicalPage && (zh ? ` · 第 ${hit.locator.physicalPage} 页` : ` · p. ${hit.locator.physicalPage}`)}</span>
          {hit.snippet && <span className="global-search-snippet" dir="auto">{marked(hit.snippet, snippetMatch(hit, result.query))}</span>}
        </>;
        const version = hit.locator.sourceId;
        return <li key={hit.id}>{action ? <button type="button" className="global-search-row global-search-action"
          onClick={() => { if (action.open()) onOpened?.(); }}>{content}<span className="global-search-target">{action.label}</span></button>
          : <div className="global-search-row">{content}</div>}
          {(version || hit.updatedAt) && <details className="global-search-detail"><summary>{zh ? "命中详情" : "Match details"}</summary>
            {version && <p>{zh ? "对应原件版本" : "Source version"} <code>{version}</code></p>}
            {hit.updatedAt && <p>{zh ? "最近修改" : "Updated"} <time dateTime={hit.updatedAt}>{formatDate(hit.updatedAt, zh ? "zh-CN" : "en")}</time></p>}
          </details>}
        </li>;
      })}
    </ul>}
    {result.coverage && <small className="global-search-coverage">{result.hits.some(hit => hit.locator.deviceKey)
      ? (zh ? "范围包括本机已索引的授权原文和部分工作区记录。" : "Includes authorized texts indexed on this device and a selection of workspace records.")
      : (zh ? "范围限于可检索的部分工作区记录。" : "Search covers a selection of workspace records.")}</small>}
  </>;
}

type Response = { input: GlobalHybridSearchInput; api: V1WorkstationApi; result: GlobalHybridSearchResponse | null; failed: boolean };

type SearchContext = {libraryId?:string | undefined; kind?:GlobalSearchEntityKind | undefined; priority:number};

// Publish the search criteria only. A result snippet is neither evidence nor
// a grant to read the original. A new tool call must check live access.
export function useSearchContext(zh:boolean, view:SearchContext | undefined, query?:string, mode:SearchMode="hybrid") {
  const kind=view?.kind;
  const label=kind ? kindNames[kind][zh ? 0 : 1] : zh ? "全局检索" : "Search workspace";
  usePublishAssistantContext({module:"search",libraryId:view?.libraryId ?? null,
    ...(query && {title:[label,mode==="exact" && (zh ? "精确匹配" : "Exact wording"),query].filter(Boolean).join(" · "),
      search:{query:query.trim(),filters:{mode:[mode],...(kind && {kinds:[kind]})}}})},view?.priority ?? 1,!!view);
}

export function HybridSearchMatches({ api, input, delay = 0, zh, destinations, onOpened, revalidate = true, currentSearch }: {
  currentSearch?:SearchContext;
  api: V1WorkstationApi; input: GlobalHybridSearchInput | null; delay?: number; zh: boolean;
  destinations?: GlobalSearchDestinations | undefined; onOpened?: (() => void) | undefined; revalidate?: boolean;
}) {
  const [response, setResponse] = useState<Response | null>(null);
  const [revision, setRevision] = useState(0);
  const [browse, setBrowse] = useState<{ input: GlobalHybridSearchInput; api: V1WorkstationApi; offset: number } | null>(null);
  const offset = browse?.api === api && browse.input === input ? browse.offset : undefined;
  const size = Math.max(1, Math.min(80, input?.limit ?? 40));
  const request = useMemo<GlobalHybridSearchInput | null>(() => input && offset !== undefined
    ? { ...input, kinds: ["library_page"], limit: size, devicePageOffset: offset } : input, [input, offset, size]);
  const current = request && response?.api === api && response.input === request ? response : null;
  useEffect(() => { setBrowse(null); }, [api, input]);
  const ready=input && current?.result && current.result.query?.trim().normalize("NFC")===input.query.trim().normalize("NFC");
  useSearchContext(zh,offset !== undefined && currentSearch ? {...currentSearch,kind:"library_page"} : currentSearch,
    ready ? input.query : undefined,input?.mode);
  const retry = useCallback(() => { setResponse(null); setRevision(value => value + 1); }, []);
  const [hidden, setHidden] = useState(() => document.hidden);
  useEffect(() => {
    const visibility = () => {
      setHidden(document.hidden);
      if (document.hidden) setResponse(null);
    };
    document.addEventListener("visibilitychange", visibility);
    if (revalidate) {
      window.addEventListener("focus", retry);
      window.addEventListener("online", retry);
      window.addEventListener("offline", retry);
    }
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("focus", retry);
      window.removeEventListener("online", retry);
      window.removeEventListener("offline", retry);
    };
  }, [retry, revalidate]);
  useEffect(() => {
    if (!request || hidden) return;
    const controller = new AbortController();
    const {signal} = controller;
    let timer: number, deadline: number;
    const fail = () => {
      if (signal.aborted) return;
      window.clearTimeout(deadline);
      setResponse({ api, input: request, result: null, failed: true });
    };
    const schedule = (result: GlobalHybridSearchResponse) => {
      window.clearTimeout(deadline);
      const devices = result.hits.filter(hit => hit.locator.deviceKey);
      const privatePages = result.hits.some(hit => privatePageKinds.includes(hit.kind) && hit.locator.fileId);
      if (!devices.length && !privatePages) return;
      // Refresh early, but never extend the previous 30 s disclosure window on a stalled check.
      deadline = window.setTimeout(() => { fail(); controller.abort(); }, 30_000);
      timer = window.setTimeout(async () => {
        try {
          // Private page records also depend on current project and record visibility.
          if (privatePages || !api.checkSearchEditions) return void search();
          const valid = await api.checkSearchEditions(devices.map(hit => hit.locator), signal);
          if (signal.aborted) return;
          if (valid) schedule(result);
          else retry();
        } catch { fail(); }
      }, 25_000);
    };
    const search = async () => {
      try {
        const result = await api.globalSearch(request, signal);
        if (offset !== undefined && result.devicePages?.offset !== offset) throw new Error("search_changed");
        if (signal.aborted) return;
        setResponse({ api, input: request, result, failed: false });
        schedule(result);
      } catch { fail(); }
    };
    const unsubscribe = !request.kinds?.length || request.kinds.includes("library_page")
      ? desktopHost()?.compute?.onTextReady?.(retry) : undefined;
    if (delay && offset === undefined) timer = window.setTimeout(() => void search(), delay);
    else void search();
    return () => {
      unsubscribe?.();
      window.clearTimeout(timer);
      window.clearTimeout(deadline);
      controller.abort();
    };
  }, [api, request, offset, revision, delay, hidden, retry]);
  if (!input) return null;
  if (!current) return <p className="global-search-count" role="status">{zh ? "检索中…" : "Searching…"}</p>;
  const back = <button type="button" className="button button--quiet" onClick={() => setBrowse(null)}>
    {zh ? "返回检索结果" : "Back to results"}
  </button>;
  if (current.failed || !current.result) return <p role="alert">{zh ? "检索失败。" : "Search failed."} <button type="button" className="button button--quiet" onClick={retry}>{zh ? "重试" : "Retry"}</button>{offset !== undefined && back}</p>;
  const result = current.result;
  const go = (next: number) => setBrowse({ api, input, offset: next });
  return <>
    {result.moreDevicePages && <button type="button" className="button button--quiet global-search-browse" onClick={() => go(0)}>
      {zh ? "按文献浏览本机命中页" : "Browse matching pages on this device"}
    </button>}
    {offset !== undefined && <nav className="global-search-paging" aria-label={zh ? "本机原文" : "Device texts"}>
      {back}
      <button type="button" className="button button--quiet" disabled={!offset} onClick={() => go(Math.max(0,offset-size))}>{zh ? "上一页" : "Previous"}</button>
      <span role="status">{zh ? "第 "+(offset/size+1)+" 页" : "Page "+(offset/size+1)}</span>
      <button type="button" className="button button--quiet" disabled={!result.devicePages?.more} onClick={() => go(offset+size)}>{zh ? "下一页" : "Next"}</button>
    </nav>}
    {!result.deviceIndex && result.devicePages && !result.hits.length && <p role="status">{zh ? "本页没有可访问的原文。" : "No accessible source pages here."}</p>}
    <Results result={result} destinations={destinations} zh={zh} onOpened={onOpened} />
  </>;
}

export function GlobalHybridSearchDialog({open, ...props}: SearchProps) {
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<SearchMode>("hybrid");
  return open ? <SearchPanel {...props} query={query} setQuery={setQuery} mode={mode} setMode={setMode} /> : null;
}

function SearchPanel({api, onClose, returnFocus, destinations, zh = true, query, setQuery, mode, setMode, submittedQuery}:
  Omit<SearchProps, "open"> & {query: string; setQuery(value: string): void; mode: SearchMode; setMode(mode: SearchMode): void}) {
  const [submitted, setSubmitted] = useState<string | null>(submittedQuery ?? null);
  const [kind, setKind] = useState<GlobalSearchEntityKind | "">("");
  const input = useRef<HTMLInputElement>(null);
  const request = useMemo<GlobalHybridSearchInput | null>(() => submitted ? { query: submitted, mode, ...(kind && { kinds: [kind] }), limit: 40 } : null, [submitted, mode, kind]);
  const dialog = useModalDialog(onClose, false, returnFocus);
  const assistant=useAssistantBroker();
  useEffect(() => {
    input.current?.focus();
    if (submittedQuery) setQuery(submittedQuery);
    const clear = () => {
      if (dialog.current?.querySelector(".global-search-results")?.contains(document.activeElement)) input.current?.focus();
      setSubmitted(null);
    };
    window.addEventListener("online", clear); window.addEventListener("offline", clear); window.addEventListener("focus", clear);
    return () => { window.removeEventListener("online", clear); window.removeEventListener("offline", clear); window.removeEventListener("focus", clear); };
  }, [setQuery, submittedQuery, dialog]);
  function navigate(event: KeyboardEvent<HTMLDialogElement>) {
    if (isImeKey(event.nativeEvent) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
    const actions = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".global-search-action")];
    const current = actions.indexOf(event.target as HTMLButtonElement);
    if (!actions.length || (event.target !== input.current && current < 0)) return;
    event.preventDefault();
    actions[(current + (event.key === "ArrowDown" ? 1 : current < 0 ? 0 : -1) + actions.length) % actions.length]?.focus();
  }
  return createPortal(<dialog ref={dialog} className="assistant-dialog global-search-modal" data-assistant={assistant?.presentation}
    aria-labelledby="global-search-title" onKeyDown={navigate}>
    <div className="assistant-dialog-body cmdp-dialog global-search-dialog">
    <header><h2 id="global-search-title">{zh ? "全局检索" : "Search workspace"}</h2><AssistantButton zh={zh} className="button button--quiet"/><button className="button button--quiet" type="button" onClick={onClose}>{zh ? "关闭" : "Close"}</button></header>
    <form onSubmit={event => { event.preventDefault(); setSubmitted(query.trim() || null); }}>
      <input ref={input} type="text" autoComplete="off" maxLength={300} aria-label={zh ? "检索词" : "Search terms"}
        placeholder={zh ? "输入关键词、异体字、人名地名或引文片段…" : "Search titles, names or quoted text…"}
        value={query} onChange={event => {setSubmitted(null); setQuery(event.target.value);}} />
      <button className="button button--primary" type="submit" disabled={!query.trim()}>{zh ? "检索" : "Search"}</button>
    </form>
    <details className="global-search-advanced"><summary>{zh ? "高级检索" : "Advanced search"}</summary>
      <label>{zh ? "检索模式" : "Search mode"} <select value={mode} onChange={event => setMode(event.target.value as SearchMode)}>
        <option value="hybrid">{zh ? "含繁简与异体字" : "Include variant spellings"}</option><option value="exact">{zh ? "精确匹配" : "Exact wording"}</option></select></label>
      <label>{zh ? "来源类型" : "Result type"} <select value={kind} onChange={event => setKind(event.target.value as GlobalSearchEntityKind | "")}>
        <option value="">{zh ? "所有来源" : "All sources"}</option>{Object.entries(kindNames).map(([key, names]) => <option key={key} value={key}>{names[zh ? 0 : 1]}</option>)}</select></label>
    </details>
    <HybridSearchMatches api={api} input={request} currentSearch={{priority:65,kind:kind || undefined}} zh={zh} destinations={destinations} onOpened={onClose} revalidate={false}/>
    </div>
    {assistant?.available && <div ref={assistant.setDialogHost}/>}
  </dialog>,document.body);
}
