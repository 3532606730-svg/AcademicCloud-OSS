import { useEffect, useState } from "react";
import type { ExternalSearchBatch, SearchReadingDepth } from "../../backend/src/research-agent/external-search-records.ts";
import type { AgentSessionApi } from "./agent-session.ts";
import { useLanguage } from "./i18n-react.tsx";

const depthLabels: Record<SearchReadingDepth, [string,string]> = {
  bibliographic_metadata:["书目","Catalogue record"], abstract:["摘要节选","Abstract excerpt"], snippet:["片段","Snippet"],
  iiif_manifest:["影像清单","Image manifest"], fulltext:["原文","Full text"], webpage_text:["网页正文","Webpage text"],
};

/** Open only on demand. Collapsing and reopening rechecks the source grants in Core. */
export function AgentSearchSources({ runId, load }: { runId:string; load:NonNullable<AgentSessionApi["externalSearch"]> }) {
  const { language } = useLanguage();
  const text = (zh:string, en:string) => language === "zh-CN" ? zh : en;
  const [offset, setOffset] = useState<number|null>(null);
  const [reply, setReply] = useState<{ offset:number; value:ExternalSearchBatch|null }|null>(null);
  useEffect(() => {
    if (offset === null) return;
    const stop = new AbortController();
    void load(runId, offset, stop.signal).then(value => {
      if (!stop.signal.aborted) setReply({ offset, value:value.offset === offset ? value : null });
    }, () => { if (!stop.signal.aborted) setReply({ offset, value:null }); });
    return () => stop.abort();
  }, [runId, offset, load]);
  const select = (next:number|null) => { setReply(null); setOffset(next); };
  const current = reply?.offset === offset ? reply : null;
  const batch = current?.value;
  const search = batch?.search;
  return <div className="agent-search-sources">
    <button type="button" className="agent-source-toggle" aria-expanded={offset !== null} onClick={() => select(offset === null ? 0 : null)}>
      {text("检索过的来源","Sources from this search")}
    </button>
    {offset !== null && <div>
      {!current && <p role="status">{text("正在核对来源…","Checking sources…")}</p>}
      {current && !batch && <p role="alert">{text("暂时无法读取检索记录。","Could not open the search record.")} <button onClick={() => select(null)}>{text("关闭","Close")}</button></p>}
      {batch && !search && <p>{text("来源权限或配置已变更，请重新检索。","Source access or settings have changed. Run the search again.")}</p>}
      {search && <>
        {search.records.length > 0 && <><strong>{text("学术数据库","Academic databases")}</strong>
          <ul>{search.records.map((record, i) => <li key={i}>{record.title}
            <ul>{record.sources.map((source, j) => <li key={j}>{source.url
              ? <a href={source.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer"><bdi>{source.versionLocator ?? source.label}</bdi></a>
              : source.versionLocator ?? source.label}
              {source.revisionDate && <> · <time dateTime={source.revisionDate} title={text("版本日期","Revision date")}>{source.revisionDate}</time></>} · {text(...depthLabels[source.depth])}</li>)}</ul>
          </li>)}</ul></>}
        {search.web.length > 0 && <><strong>{text("公开网页检索片段","Public web search snippets")}</strong>
          <ul>{search.web.map((source, i) => <li key={i}>{source.url
            ? <a href={source.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{source.title}</a>
            : source.title} · {source.label}</li>)}</ul></>}
        {search.statuses.some(source => source.status !== "ok" && source.status !== "no_results") && <p>
          {text("未能完成查询的来源","Sources that could not complete the search")} · {search.statuses.filter(source =>
            source.status !== "ok" && source.status !== "no_results").map(source => source.label).join("、")}
        </p>}
        {!search.records.length && !search.web.length && <p>{text("本次检索没有取得可展示的记录。","This search returned no records to display.")}</p>}
      </>}
      {batch && batch.total > 1 && <nav aria-label={text("切换检索批次","Search batches")}>
        <button disabled={offset === 0} onClick={() => select(offset - 1)}>{text("上一次","Previous")}</button>
        <span>{offset + 1} / {batch.total}</span>
        <button disabled={offset + 1 >= batch.total} onClick={() => select(offset + 1)}>{text("下一次","Next")}</button>
      </nav>}
    </div>}
  </div>;
}
