import { useEffect, useId, useRef, useState, type MouseEvent } from "react";
import { ApiError } from "./api.ts";
import type { DocumentTextApi, TextSearchDocument, TextSearchResult } from "./document-text-api.ts";
import type { Language } from "./i18n.ts";
import { AssistantButton } from "./assistant-button.tsx";
import { useSearchContext } from "./global-search-dialog.tsx";
import { desktopHost } from "./desktop-host.ts";
import { queryUnits } from "@academiccloud/compute-contracts/text-index";
import { deviceIndexNotice, marked, ocrSourceLabel, searchMatchLabel } from "./search-match.tsx";
import "./library-text-results.css";

export const TEXT_SEARCH_DELAY_MS = 400;
export interface TextPageTarget { fileId: string; sourceId: string; page: number }

interface Props {
  api: DocumentTextApi;
  libraryId: string;
  query: string;
  language: Language;
  revision?: number;
  exact?: boolean;
  currentSearch?:boolean;
  onOpenPage: (target: TextPageTarget, trigger: HTMLElement) => void;
}
type View = { api:DocumentTextApi; key: string; phase: "loading" | "done" | "error" | "unsearchable"; result: TextSearchResult | null };

export function canSearchLibraryText(query: string, minimum = 2) {
  const length = [...query].length;
  return length >= minimum || (length === 1 && queryUnits(query).length > 0);
}

export function useLibraryTextSearch(api: DocumentTextApi | undefined, libraryId: string, query: string,
  { revision = 0, delay = TEXT_SEARCH_DELAY_MS, minimum = 2, exact = false } = {}) {
  const normalized = query.normalize("NFC").trim();
  const searchable = !!api && canSearchLibraryText(normalized, minimum);
  const [attempt, setAttempt] = useState(0);
  const retry = () => setAttempt(value => value + 1);
  useEffect(() => {
    if (searchable) return desktopHost()?.compute?.onTextReady?.(retry);
  }, [searchable]);
  const queryKey = `${exact}:${libraryId}\u0000${normalized}\u0000${revision}\u0000${attempt}`;
  const [position, setPosition] = useState<{queryKey:string; offsets:number[]; device:boolean}>();
  useEffect(() => { setPosition(current => current?.queryKey === queryKey ? current : undefined); }, [queryKey]);
  const offsets = position?.queryKey === queryKey ? position.offsets : [0];
  const offset = offsets.at(-1)!;
  const device = position?.queryKey === queryKey && position.device;
  const key = queryKey + (device ? ":device:" : ":") + offset;
  const [view, setView] = useState<View | null>(null);
  useEffect(() => {
    if (!searchable) { setView(null); return; }
    const controller = new AbortController();
    setView({ api, key, phase: "loading", result: null });
    const timer = setTimeout(() => {
      const response = device || offset ? api.search(libraryId, normalized, controller.signal, exact ? "exact" : undefined,
        device ? {devicePageOffset:offset} : offset)
        : exact ? api.search(libraryId, normalized, controller.signal, "exact")
        : api.search(libraryId, normalized, controller.signal);
      response.then(
        (result) => {
          if (controller.signal.aborted) return;
          const page = "scope" in result ? result.devicePages : undefined;
          if ((device && !page) || (page && (page.offset !== offset || (!device && offset !== 0) ||
              (page.nextOffset !== null && (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset))))) {
            setView({api,key,phase:"error",result:null});
          } else setView({ api, key, phase: "done", result });
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          // A query of only stopwords or single letters has nothing to search; that is not a failure.
          setView({ api, key, phase: !device && !offset && error instanceof ApiError && error.status === 400 ? "unsearchable" : "error", result: null });
        });
    }, offset ? 0 : delay);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [api, libraryId, normalized, searchable, key, delay, exact, offset, device]);
  const current = searchable && view?.api === api && view?.key === key ? view : null;
  const result = current?.result;
  const pages = result && "scope" in result ? result.devicePages : undefined;
  const next = result && "coverage" in result ? result.nextOffset : pages?.nextOffset;
  const previous = offset ? () => setPosition({queryKey, device, offsets:offsets.slice(0,-1)}) : undefined;
  const advance = next && next > offset ? () => setPosition({queryKey, device:!!pages, offsets:[...offsets,next]}) : undefined;
  const deviceIndex = result?.indexes?.device;
  return { current, retry, normalized, devicePending: deviceIndex === "indexing" || deviceIndex === "incomplete", pagination: { offset, pageNumber:offsets.length, previous, advance } };
}

export function TextSearchNavigation({result, pagination, zh}: {
  result: TextSearchResult | null; pagination: ReturnType<typeof useLibraryTextSearch>["pagination"]; zh:boolean;
}) {
  const {offset, pageNumber, previous, advance} = pagination;
  const shared = result && "coverage" in result ? result : null;
  const total = shared?.totalDocuments;
  const pages = result && "scope" in result ? result.devicePages : undefined;
  const notice = deviceIndexNotice(result?.indexes?.device,zh);
  if (!notice && !shared && !pages && !previous && result?.indexes?.device !== "available") return null;
  return <div className="library-text-message">
    {notice && <span role="status">{notice} </span>}
    {pages && (offset || advance) && <span role="status">{zh
      ? `本机正文 · 第 ${pageNumber} 页`
      : `Device text · Page ${pageNumber}`} </span>}
    {!notice && pages && !result?.documents.length && (offset || advance) && <span>{zh
      ? "本页没有可访问的原文。" : "No accessible source pages here."}</span>}
    {!pages && result?.indexes?.device === "available" && <span>{zh
      ? "本机索引最多核对前 100 条匹配，独立的本机结果在首页列出。"
      : "Up to 100 device matches are checked. Device-only results appear on the first page."} </span>}
    {total != null && offset > 0 && offset >= total && <span>{zh ? "命中范围已变化，请返回上一页。" : "The results have changed. Go back one page."}</span>}
    {total != null && total > offset && <span role="status">{zh
      ? `共享正文共命中 ${total} 份文献，当前第 ${offset + 1}–${shared?.nextOffset ?? total} 份。每份最多展示 3 页共享摘要。`
      : `Shared full text: ${offset + 1}–${shared?.nextOffset ?? total} of ${total} documents. Up to three shared page excerpts per document.`}</span>}
    {shared && total == null && <span>{zh ? "共享索引未提供命中总数，结果可能不完整。" : "The shared index did not report a total. Results may be incomplete."}</span>}
    {previous && <button type="button" onClick={previous}>{zh ? "上一页正文" : "Previous text results"}</button>}
    {advance && <button type="button" onClick={advance}>{zh ? "下一页正文" : "Next text results"}</button>}
  </div>;
}


function extractionReason(reason:string|null, zh:boolean) {
  switch (reason) {
    case "encrypted_pdf": return zh ? "PDF 已加密" : "Encrypted PDF";
    case "invalid_pdf": return zh ? "无法解析 PDF，请检查原件" : "Unable to parse PDF. Check the original.";
    case "limit_exceeded": return zh ? "超出处理限制" : "Processing limit exceeded";
    case "source_unavailable": return zh ? "原件暂不可用" : "Original unavailable";
    case "timeout": return zh ? "处理超时" : "Processing timed out";
    case "engine_unavailable": return zh ? "提取服务暂不可用" : "Extraction service unavailable";
    default: return zh ? "文字提取失败" : "Text extraction failed";
  }
}

function FailedExtractions({api, libraryId, zh, refresh}: Pick<Props,"api"|"libraryId"> & {zh:boolean; refresh:()=>void}) {
  const [pages,setPages] = useState<string[]>([]);
  const [list,setList] = useState<Awaited<ReturnType<NonNullable<DocumentTextApi["failedExtractions"]>>> | null>();
  const [sending,setSending] = useState(false);
  const [failed,setFailed] = useState(false);
  const write = useRef<AbortController | null>(null);
  const open = pages.length > 0;
  useEffect(() => {
    if (!open || !api.failedExtractions) return;
    const request = new AbortController();
    setList(undefined);
    setFailed(false);
    setSending(false);
    api.failedExtractions(libraryId,pages.at(-1) || undefined,request.signal).then(
      result => { if (!request.signal.aborted) setList(result); },
      () => { if (!request.signal.aborted) setList(null); }
    );
    return () => { request.abort(); write.current?.abort(); write.current = null; };
  },[api,libraryId,open,pages]);
  async function retry(fileId:string,sourceId:string) {
    if (!api.retryExtraction || write.current) return;
    const request = write.current = new AbortController();
    setSending(true);
    setFailed(false);
    try {
      const result = await api.retryExtraction(libraryId,fileId,sourceId,request.signal);
      if (!request.signal.aborted) {
        if (result.queued === true) refresh();
        else setFailed(true);
      }
    } catch {
      if (!request.signal.aborted) setFailed(true);
    } finally {
      if (!request.signal.aborted) { write.current = null; setSending(false); }
    }
  }
  return <div className="library-text-message">
    <button type="button" aria-expanded={open} onClick={() => setPages(open ? [] : [""])}>
      {open ? (zh ? "收起清单" : "Hide list") : (zh ? "查看提取失败的文献" : "View failed extractions")}
    </button>
    {open && (list === undefined ? <span role="status">{zh ? "正在读取…" : "Loading…"}</span> : !list ?
      <span role="alert">{zh ? "无法读取清单。" : "Unable to load the list."}
        <button type="button" onClick={() => setPages([...pages])}>{zh ? "重新加载" : "Reload"}</button></span> : <>
      {!list.items.length && <p role="status">{zh ? "本页已无提取失败的文献。" : "No failed extractions on this page."}</p>}
      <ul className="library-text-failures">{list.items.map(item =>
        <li key={item.fileId}><bdi>{item.title}</bdi> · {extractionReason(item.reason,zh)}{" "}
          {item.retryAvailable === true && api.retryExtraction && <button type="button" disabled={sending}
            aria-label={(zh ? "重试提取 " : "Retry extraction for ") + item.title}
            onClick={() => void retry(item.fileId,item.sourceId)}>{zh ? "重试提取" : "Retry extraction"}</button>}
        </li>)}</ul>
      {failed && <p role="alert">{zh ? "未能确认重试，请刷新正文结果。" : "Retry unconfirmed. Refresh text results."}</p>}
      {pages.length > 1 && <button type="button" disabled={sending} onClick={() => setPages(pages.slice(0,-1))}>{zh ? "上一页" : "Previous page"}</button>}
      {list.nextCursor && <button type="button" disabled={sending} onClick={() => setPages([...pages,list.nextCursor!])}>{zh ? "下一页" : "Next page"}</button>}
    </>)}
  </div>;
}

/** Page-level hits inside the Library's document text, beside the catalogue results (ADR-059 §9). */
export function LibraryTextResults({ api, libraryId, query, language, revision = 0, exact = false, currentSearch, onOpenPage }: Props) {
  const zh = language === "zh-CN", titleId = useId();
  const { current, normalized, retry, pagination, devicePending } = useLibraryTextSearch(api, libraryId, query, { revision, exact });
  useSearchContext(zh,currentSearch ? {libraryId,priority:1,kind:"library_page"} : undefined,
    current?.result ? normalized : undefined,exact ? "exact" : "hybrid");
  if (!current || current.phase === "unsearchable") return null;
  const result = current.result, coverage = result && "coverage" in result ? result.coverage : null;
  const device = result && "scope" in result && result.scope === "device_index";
  if (!devicePending && !pagination.previous && coverage?.pdfHoldings === 0 && !result?.documents.length && result?.indexes?.device !== "unavailable") return null;
  const incomplete = !!coverage && (coverage.indexed < coverage.pdfHoldings || coverage.pending > 0 || coverage.failed > 0);
  const partial = incomplete || result?.indexes?.cloud === "partial" || result?.indexes?.device === "unavailable";
  const pageLabel = (page: number, citation?: string) => citation ? `${citation} · PDF ${page}` : zh ? `第 ${page} 页` : `Page ${page}`;
  const open = (document: TextSearchDocument, page: number) => (event: MouseEvent<HTMLButtonElement>) =>
    onOpenPage({ fileId: document.fileId, sourceId: document.sourceId, page }, event.currentTarget);
  return <section className="library-text-results" aria-labelledby={titleId} aria-busy={current.phase === "loading"}>
    <div className="library-text-heading">
      <h2 id={titleId}>{device ? (zh ? "本机已索引正文" : "Full text indexed on this device") : (zh ? "正文" : "Full text")}</h2>
      {result && currentSearch && <AssistantButton zh={zh} className="button button--quiet"/>}
      {incomplete && <span className="library-text-coverage">{zh
        ? `共享 PDF 原生文字提取：已完成 ${coverage.indexed} / ${coverage.pdfHoldings} 份 PDF${coverage.failed ? `；${coverage.failed} 份提取失败` : ""}`
          + (coverage.machineOcr ? `；其中 ${coverage.machineOcr} 份含机器识别文字` : "")
        : `Shared native text extraction: ${coverage.indexed} of ${coverage.pdfHoldings} PDFs${coverage.failed ? `; ${coverage.failed} failed` : ""}`
          + (coverage.machineOcr ? `; ${coverage.machineOcr} include machine OCR` : "")}</span>}
    </div>
    {incomplete && <p className="library-text-message" role="status">
      {zh ? "共享索引尚未覆盖全部 PDF，检索结果可能不完整。" : "The shared index does not cover every PDF. Results may be incomplete."}
      {result?.indexes?.device === "available" && !result.documents.some(doc => doc.pages.some(page => page.fromDevice)) && (zh
        ? "如需在本机检索，可在阅读器中选择「原件与下载 → 缓存到本机」。"
        : " To search on this device, open the PDF and choose Source & download → Cache on this device.")}{" "}
      <button type="button" onClick={retry}>{zh ? "刷新正文结果" : "Refresh text results"}</button>
    </p>}
    {!!coverage?.failed && api.failedExtractions && <FailedExtractions key={current.key} api={api} libraryId={libraryId} zh={zh} refresh={retry}/> }
    {result?.indexes?.cloud === "partial" && <p className="library-text-message" role="status">{zh
      ? "云端仅能核对部分原文摘要，可能遗漏其他精确匹配。"
      : "Only a sample of cloud excerpts could be checked. Other exact matches may be missing."}</p>}
    {result?.indexes?.cloud === "offline" && <p className="library-text-message" role="status">{zh ? "当前离线，仅显示本机结果。" : "Offline. Showing device results."}</p>}
    {result?.indexes?.cloud === "unsearchable" && <p className="library-text-message" role="status">{zh ? "云端索引不支持此检索词，仅显示本机结果。" : "The cloud index does not support this query. Showing device results."}</p>}
    {(result?.indexes?.cloud === "unavailable" || result?.indexes?.device === "unavailable") &&
      <p className="library-text-message" role="status">{result.indexes.cloud === "unavailable"
        ? (zh ? "云端正文索引暂不可用。" : "The cloud text index is unavailable.")
        : (zh ? "本机正文索引暂不可用。" : "The device text index is unavailable.")}{" "}
        <button type="button" onClick={retry}>{zh ? "重试" : "Retry"}</button></p>}
    {current.phase === "loading" && <p className="library-text-message" role="status">{zh ? "正在检索正文…" : "Searching the full text…"}</p>}
    {current.phase === "error" && <p className="library-text-message" role="alert">{zh ? "正文检索失败。" : "Full-text search failed."}{" "}
      <button type="button" onClick={retry}>{zh ? "重试" : "Retry"}</button></p>}
    {!devicePending && result && result.documents.length === 0 && !(device && (pagination.advance || pagination.offset)) && <p className="library-text-message" role="status">{device
      ? (zh ? "本机已索引且可读取的页面中没有匹配项。" : "No matches in readable pages indexed on this device.")
      : partial ? (zh ? "当前可检索的正文中没有匹配项。" : "No matches in the text currently searchable.")
      : (zh ? "正文中没有找到。" : "No matches in the full text.")}</p>}
    <TextSearchNavigation result={result} pagination={pagination} zh={zh}/>
    {result && result.documents.length > 0 && <ol className="library-text-documents">{result.documents.map((document) =>
      <li key={`${document.fileId}:${document.sourceId}`}>
        <div className="library-text-document"><span className="library-text-title">{document.title}</span>
          <span className="library-text-count">{zh ? `${document.atLeast ? "至少" : ""}命中 ${document.hitPages} 页`
            : `${document.atLeast ? "At least " : ""}${document.hitPages} matching ${document.hitPages === 1 ? "page" : "pages"}`}</span></div>
        <ul className="library-text-pages">{document.pages.map((page) => <li key={page.page}>
          <button type="button" onClick={open(document, page.page)} aria-label={`${document.title} · ${pageLabel(page.page, page.citationLabel)}`}>{pageLabel(page.page, page.citationLabel)}</button>
          {!device && result.indexes && <span className="library-text-count">{page.fromDevice
            ? (zh ? "本机正文" : "Device text") : (zh ? "共享正文" : "Shared text")}</span>}
          {page.matchKind && <span className="library-text-count">{searchMatchLabel(page.matchKind, zh)}</span>}
          {page.correctionRevision && <span className="library-text-ocr">{ocrSourceLabel("private", zh)} · v{page.correctionRevision}</span>}
          {page.contributor && <span className="library-text-ocr">{ocrSourceLabel("shared", zh)} · <bdi>{page.contributor}</bdi></span>}
          {page.machineOcr && <span className="library-text-ocr" title={zh ? "这一页的文字由机器识别，可能有错字" : "Text of this page is machine OCR and may contain errors"}>
            {ocrSourceLabel("machine", zh)}</span>}
          <p className="library-text-snippet">{marked(page.snippet, page.highlights)}</p>
        </li>)}</ul>
      </li>)}</ol>}
  </section>;
}
