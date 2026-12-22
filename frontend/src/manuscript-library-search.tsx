import { useState } from "react";
import type { AcademicCloudApi } from "./api.ts";
import type { TextSearchPage } from "./document-text-api.ts";
import { useHoldingSearch } from "./holding-picker.tsx";
import { TextSearchNavigation, useLibraryTextSearch } from "./library-text-results.tsx";
import type { ProjectSourceView } from "./manuscript-api.ts";
import type { LibraryCitationRequest } from "./manuscript-project-citation.ts";
import type { OpenSourcePageTarget } from "./writing-source-navigation.ts";

interface Props {
  api: AcademicCloudApi;
  libraryId: string;
  zh: boolean;
  sources: ProjectSourceView[];
  busy: boolean;
  onCite: (request: LibraryCitationRequest) => void;
  onOpenSourcePage?: ((target: OpenSourcePageTarget) => void) | undefined;
}

function Passage({ hit, fileId, sourceId, libraryId, zh, busy, onCite, onOpenSourcePage }:
  Omit<Props, "api" | "sources"> & { hit: TextSearchPage; fileId: string; sourceId: string }) {
  const [requestId] = useState(() => crypto.randomUUID());
  const { page, snippet, quoteRange, correctionRevision, machineOcr } = hit;
  const [start, end] = quoteRange ?? [-1, -1];
  const quotation = Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start < end && end <= snippet.length
    ? snippet.slice(start, end).replace(/\r\n?/gu, "\n") : "";
  const origin = correctionRevision ? (zh ? `私人 OCR 校订，修订 ${correctionRevision}` : `Private OCR correction, revision ${correctionRevision}`)
    : hit.contributor ? (zh ? "公共校订 · " : "Shared correction · ") + hit.contributor
    : machineOcr ? (zh ? "机器 OCR" : "Machine OCR") : "";
  const source = { libraryId, fileId, sourceId, page };
  return <div className="ms-lib-hit-page">
    <div className="ms-mini-card-head">
      <span>{zh ? `第 ${page} 页` : `p. ${page}`}</span>
      {origin && <span className="ms-badge">{correctionRevision ? origin : zh ? "机器识别" : "OCR"}</span>}
    </div>
    <p className="ms-mini-quote">{snippet}</p>
    <div className="ms-mini-actions">
      {quotation.trim() && <button type="button" className="button button--quiet ms-mini-btn" disabled={busy}
        onClick={() => onCite({ ...source, action: "quote", quotation, origin, requestId })}>
        {zh ? "摘录并引用" : "Save and quote"}</button>}
      <button type="button" className="button button--quiet ms-mini-btn" disabled={busy}
        onClick={() => onCite({ ...source, action: "cite" })}>{zh ? "插入脚注" : "Cite page"}</button>
      {onOpenSourcePage && <button type="button" className="button button--quiet ms-mini-btn"
        onClick={() => onOpenSourcePage({ resourceId: fileId, sourceId, physicalPage: page })}>{zh ? "查看原页" : "Open page"}</button>}
    </div>
  </div>;
}

export function ManuscriptLibrarySearch({ api, libraryId, zh, sources, busy, onCite, onOpenSourcePage }: Props) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState<string | null>(null);
  const [showAllTitles, setShowAllTitles] = useState(false);
  const { results, error, retry } = useHoldingSearch(api, libraryId, zh, query, cursor);
  const { current, retry: retryText, pagination, devicePending } = useLibraryTextSearch(api.documentText, libraryId, query, { delay: 200, minimum: 1 });
  const textError = current?.phase === "error";
  const passages = current?.phase === "loading" ? null : current?.result?.documents.filter(doc => doc.current !== false && doc.pages.length) ?? [];
  const localPage = current?.result && "scope" in current.result && current.result.devicePages;
  const linked = new Set(sources.filter(source => source.libraryId === libraryId && source.sourceStatus === "current").map(source => source.fileId));
  const titles = results?.items ?? [];
  const foldTitles = !cursor && !!passages?.length && titles.length > 3 && !showAllTitles;
  return <div className="ms-card-list">
    <div className="ms-lib-search-form">
      <input type="search" value={query} aria-label={zh ? "检索资料库文献或正文" : "Search Library holdings or full text"}
        placeholder={zh ? "搜索题名、作者或正文" : "Title, author or passage"}
        onChange={event => { setQuery(event.target.value); setCursor(null); setShowAllTitles(false); }} />
    </div>
    {(error || textError) && <p role="alert">{error && (zh ? "书目检索失败。" : "Catalogue unavailable. ")}
      {textError && (zh ? "正文检索失败。" : "Passages unavailable. ")}
      <button type="button" onClick={() => { if (error) retry(); if (textError) retryText(); }}>{zh ? "重试" : "Retry"}</button></p>}
    {(!results && !error || !passages) && <p role="status">{zh ? "检索中…" : "Searching…"}</p>}
    {!devicePending && !textError && !(localPage && (pagination.advance || pagination.offset)) && !results?.items.length && results && passages?.length === 0 && <p role="status">{zh ? "未找到文献或原文。" : "No matches found."}</p>}
    {(foldTitles ? titles.slice(0, 3) : titles).map(({ fileId, holding, title }) => {
      const source = { libraryId, fileId, sourceId: holding?.sourceId ?? null };
      const authors = holding?.contributorLabels?.length ? holding.contributorLabels : holding?.authorLabels;
      return <article key={fileId} className="ms-mini-card">
        <strong>{title}</strong>
        <p className="ms-mini-meta">{[authors?.join("、"), holding?.date, holding?.editionStatement].filter(Boolean).join(" · ")}</p>
        <div className="ms-mini-actions">
          <button type="button" className="button button--quiet ms-mini-btn" disabled={busy}
            onClick={() => onCite({ ...source, action: "cite" })}>{zh ? "插入脚注" : "Cite as footnote"}</button>
          {!linked.has(fileId) && <button type="button" className="button button--quiet ms-mini-btn" disabled={busy}
            onClick={() => onCite({ ...source, action: "link" })}>{zh ? "加入课题" : "Add to project"}</button>}
          {onOpenSourcePage && holding?.versionId && <button type="button" className="button button--quiet ms-mini-btn"
            onClick={() => onOpenSourcePage({ resourceId: fileId, sourceId: holding.sourceId || holding.versionId })}>{zh ? "打开原件" : "Open original"}</button>}
        </div>
      </article>;
    })}
    {foldTitles ? <button type="button" onClick={() => setShowAllTitles(true)}>
      {zh ? `展开其余 ${titles.length - 3} 条书目` : `Show ${titles.length - 3} more titles`}</button>
      : results?.nextCursor && <button type="button" onClick={() => setCursor(results.nextCursor)}>{zh ? "下一页书目" : "More titles"}</button>}
    {cursor && <button type="button" onClick={() => setCursor(null)}>{zh ? "返回首页" : "First page"}</button>}
    {current && <TextSearchNavigation result={current.result} pagination={pagination} zh={zh}/>}
    {passages?.map(doc => <article key={doc.fileId + doc.sourceId} className="ms-mini-card">
      <div className="ms-mini-card-head"><strong>{doc.title}</strong><span>{zh ? `${doc.hitPages} 页命中` : `${doc.hitPages} pages`}</span></div>
      {doc.pages.map(hit => <Passage key={hit.page} {...{ hit, libraryId, zh, busy, onCite, onOpenSourcePage }} fileId={doc.fileId} sourceId={doc.sourceId} />)}
    </article>)}
  </div>;
}
