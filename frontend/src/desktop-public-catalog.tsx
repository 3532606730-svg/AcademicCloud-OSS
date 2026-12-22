import { useEffect, useRef, useState, type FormEvent } from "react";
import { desktopHost } from "./desktop-host.ts";

type Catalog = NonNullable<NonNullable<ReturnType<typeof desktopHost>>["publicCatalog"]>;
type Result = Awaited<ReturnType<Catalog["search"]>>;
const sources = [["crossref_works", "Crossref"], ["europe_pmc_open_access", "Europe PMC"], ["arxiv_preprints", "arXiv"],
  ["internet_archive_items", "Internet Archive"], ["ndl_digital_open", "NDL Search API · 日本国立国会图书馆数字馆开放书目"]] as const;

export function PublicCatalogSearch({ catalog, zh }: { catalog: Catalog; zh: boolean }) {
  const [source, setSource] = useState<string>(sources[0][0]);
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const active = useRef<string | null>(null);
  const label = (chinese: string, english: string) => zh ? chinese : english;
  useEffect(() => () => {
    const id = active.current;
    active.current = null;
    if (id) void catalog.cancel(id).catch(() => {});
  }, [catalog]);

  async function search(event: FormEvent) {
    event.preventDefault();
    if (active.current || !query.trim()) return;
    const id = crypto.randomUUID();
    active.current = id;
    setResult(null);
    setBusy(true);
    try {
      const response = await catalog.search(id, { source, query: query.trim() });
      if (active.current === id) setResult(response);
    } catch {
      if (active.current === id) setResult({ ok: false, code: "unavailable" });
    } finally {
      if (active.current === id) { active.current = null; setBusy(false); }
    }
  }
  const errors: Record<string, string> = {
    cancelled: label("已取消检索。", "Search cancelled."),
    aborted: label("已取消检索。", "Search cancelled."),
    timeout: label("数据库连接超时，请稍后重试。", "The database timed out. Try again."),
    rate_limited: label("数据库暂时限制了请求，请稍后重试。", "The database is limiting requests. Try again later."),
    not_authorized: label("当前会话已失效，请重新登录。", "Your session expired. Sign in again."),
    invalid_input: label("请检查数据库和检索词。", "Check the database and search terms."),
    egress_denied: label("无法安全连接到这个数据库。", "A secure connection to this database was unavailable."),
  };
  return <section aria-label={label("公开数据库检索", "Public database search")}>
    <form onSubmit={event => void search(event)}>
      <fieldset disabled={busy}>
        <label>{label("数据库", "Database")}<select value={source} onChange={e => { setSource(e.target.value); setResult(null); }}>
          {sources.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </select></label>
        <label>{label("检索词", "Search terms")}<input required maxLength={300} value={query}
          onChange={e => { setQuery(e.target.value); setResult(null); }} /></label>
      </fieldset>
      <small>{label("仅将检索词发给所选数据库。", "Only the search terms are sent to the selected database.")}</small>
      {source === "ndl_digital_open" && <small>{label("书目来自日本国立国会图书馆 NDL Search API 的数字馆开放数据。", "Bibliographic metadata from the National Diet Library Digital Collections via NDL Search API.")}
        {" "}<a href="https://ndlsearch.ndl.go.jp/help/api/provider" target="_blank" rel="noopener noreferrer">{label("书目使用条件（兼容 CC BY 4.0）", "Metadata terms (CC BY 4.0-compatible)")}</a></small>}
      <div className="desktop-local-research-actions">
        <button className="button button--primary" disabled={busy || !query.trim()}>{busy ? label("检索中…", "Searching…") : label("检索", "Search")}</button>
        {busy && <button type="button" className="button" onClick={() => { if (active.current) void catalog.cancel(active.current).catch(() => {}); }}>{label("取消", "Cancel")}</button>}
      </div>
    </form>
    {result && (!result.ok ? <p role="status">{errors[result.code] ?? label("暂时无法取得检索结果，请重试。", "Results are unavailable. Try again.")}</p> :
      result.value.records.length === 0 ? <p role="status">{label("这个数据库没有匹配记录。", "No matching records in this database.")}</p> :
      <ol aria-label={label("检索结果", "Search results")}>{result.value.records.map((item, index) => <li key={index}>
        <strong dir="auto">{item.url?.startsWith("https://")
          ? <a href={item.url} target="_blank" rel="noopener noreferrer">{item.title}</a> : item.title}</strong>
        <div dir="auto">{[item.creators.join(", "), item.date, result.value.source, item.doi].filter(Boolean).join(" · ")}</div>
        {item.originalConditions && <div dir="auto">{label("原件阅览条件", "Original access")} · {[
          ...item.originalConditions.viewing, ...item.originalConditions.rights,
        ].join(" · ") || label("请在馆方书目页核对", "Check the library record")}</div>}
      </li>)}</ol>)}
  </section>;
}
