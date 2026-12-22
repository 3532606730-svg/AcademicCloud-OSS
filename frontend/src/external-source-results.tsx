import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { SourceRecord } from "../../backend/src/research-sources/manifest.ts";
import type { ResearchSourceSearchResult } from "../../backend/src/research-sources/public-contracts.ts";
import type { ResearchSourceSearchStatus } from "../../backend/src/research-sources/model.ts";
import type { Language } from "./i18n.ts";
import type { FederatedSearchResponse, ResearchSourcesApi } from "./research-sources-api.ts";
import type { ManuscriptsApi, ResearchProjectSummary } from "./manuscript-api.ts";
import type { V1WorkstationApi } from "./v1-workstation-api.ts";
import { ProjectTarget } from "./bibliography-project-target.tsx";
import { BibliographySourceLink, sourcePageUrl } from "./bibliography-source-link.tsx";
import { CollectionCopy } from "./database-directory-bodleian.tsx";
import type { CollectionImage } from "../../backend/src/directory/collection-image.ts";
import "./external-source-results.css";
import { desktopHost } from "./desktop-host.ts";

export interface ExternalSourceResultsProps {
  api: ResearchSourcesApi;
  accountId: string;
  query: string;
  language: Language;
  revision?: number;
  databaseKeys?: readonly string[] | null;
  chooseDatabases?: () => void;
  projects?: ManuscriptsApi;
  save?: V1WorkstationApi["importBibliography"];
  openProject?: ((id: string, manuscriptId: undefined) => boolean) | undefined;
}

type ResultRecord = SourceRecord | FederatedSearchResponse["academicDatabaseResults"][number];
type SearchStatus = ResearchSourceSearchStatus | "auth_required";
const STATUS_LABELS: Record<SearchStatus, readonly [string, string]> = {
  ok: ["检索完成", "Results"],
  no_results: ["无结果", "no results"],
  auth_failed: ["需要密钥或登录", "key or sign-in needed"],
  auth_required: ["需授权", "access required"],
  rate_limited: ["请求过多，请稍后", "too many requests, try later"],
  unavailable: ["暂时不可用", "temporarily unavailable"],
  timeout: ["超时", "timed out"],
  invalid_response: ["返回格式不符", "unexpected response format"],
  egress_denied: ["地址未通过安全检查", "address failed the safety check"],
  circuit_open: ["暂停重试", "retries paused"],
  cancelled: ["已取消", "Cancelled"],
};

export function researchSourceStatusLabel(status: SearchStatus, language: Language): string {
  return STATUS_LABELS[status][language === "zh-CN" ? 0 : 1];
}

/** Preserve source characters while matching the Library's compact script presentation. */
export function SourceRecordText({ value }: { value: string }) {
  const script = /\p{Script=Mongolian}/u.test(value) ? "mongolian"
    : /\p{Script=Tibetan}/u.test(value) ? "tibetan"
    : /\p{Script=Arabic}/u.test(value) ? "arabic" : undefined;
  const lang = script === "mongolian" ? "mn-Mong" : script === "tibetan" ? "bo" : script === "arabic" ? "ar" : undefined;
  return <bdi className="source-record-text" dir="auto" lang={lang} data-script={script} title={value}>{value}</bdi>;
}

/** External sources are remote and rate-limited, so wait for a pause in typing and a two-character query. */
export const EXTERNAL_SEARCH_DELAY_MS = 700;
const searchable = (query: string) => [...query].length >= 2;
const SETTLED: ReadonlySet<SearchStatus> = new Set(["ok", "no_results"]);

type SearchScope = { query: string; revision: number; attempt: number };
type SearchView = {
  scope: SearchScope;
  phase: "loading" | "complete" | "error" | "cancelled";
  labels: ReadonlyMap<string, string>;
  results: ResearchSourceSearchResult[];
  federated?: FederatedSearchResponse;
};
type SearchRequest = { scope: SearchScope; controller: AbortController; timer: ReturnType<typeof setTimeout> | null; disposed: boolean };
let accountScopeSequence = 0;

/** A session/client boundary also resets the opt-in; it cannot inherit another account's search. */
export function ExternalSourceResults(props: ExternalSourceResultsProps) {
  const key = useMemo(() => ++accountScopeSequence, [props.api, props.accountId, props.databaseKeys !== undefined]);
  return <ExternalResultsScope key={key} {...props} />;
}

function citation(record: ResultRecord): string {
  const authorDate = [record.creators.join(", "), record.date ? `(${record.date.slice(0, 4)})` : ""].filter(Boolean).join(" ");
  const sentences = [authorDate, record.title, record.container].filter((part): part is string => Boolean(part))
    .map((part) => part.endsWith(".") ? part : `${part}.`);
  return [...sentences, ...(record.doi ? [`https://doi.org/${record.doi}`] : [])].join(" ");
}

/** Reuse the project's transactional CSL-JSON import without resolving the query or DOI again. */
function SaveReference({ record, sources, retrievedAt, project, save, saving, setSaving, openProject, zh, image }: {
  image?: CollectionImage;
  record: ResultRecord;
  sources: readonly { label: string; nativeId: string; url: string | null }[];
  retrievedAt: string | undefined;
  project: string;
  save: V1WorkstationApi["importBibliography"];
  saving: boolean;
  setSaving: (value: boolean) => void;
  openProject: ExternalSourceResultsProps["openProject"];
  zh: boolean;
}) {
  const [status, setStatus] = useState<"pending" | "saved" | "duplicate" | "error">();
  async function add() {
    if (!project || saving) return;
    setSaving(true); setStatus("pending");
    const links = sources.map(source => sourcePageUrl(source.url)).filter((url): url is string => !!url && url.length <= 600);
    const url = links.find(link => link.startsWith("https:")) ?? links[0];
    const note = [...sources.map(source => {
      const id = /^https?:/iu.test(source.nativeId) ? sourcePageUrl(source.nativeId) : source.nativeId;
      return id ? `${source.label} · ${id}` : source.label;
    }), retrievedAt].filter(Boolean).join("\n");
    const rawText = JSON.stringify({
      title: record.title, author: record.creators.map(literal => ({ literal })), date: record.date,
      "container-title": record.container, DOI: record.doi, ISBN: record.isbns,
      URL: url, note,
    });
    try {
      const result = await save({ projectId: project, rawText, offset: 0, ...(image && { collectionImage: image }) });
      if (result.parsedCount !== 1 || result.skippedCount !== 0 || result.nextOffset !== null) setStatus("error");
      else if (image) setStatus(result.evidenceId?.startsWith("iiif_") ? "saved" : "error");
      else if (result.importedCount === 1 && result.importedSourceIds.length === 1 && result.duplicateCount === 0) setStatus("saved");
      else if (result.importedCount === 0 && result.duplicateCount === 1) setStatus("duplicate");
      else setStatus("error");
    } catch { setStatus("error"); }
    finally { setSaving(false); }
  }
  return status === "saved" || status === "duplicate" ? <>
    <span role="status">{image ? (zh ? `第 ${image.number} 幅已保存到课题` : `Image ${image.number} saved to project`)
      : status === "saved" ? (zh ? "书目已加入课题" : "Reference added") : (zh ? "课题已有此书目" : "Already in project")}</span>
    {openProject && <button type="button" onClick={() => openProject(project, undefined)}>{zh ? "打开课题" : "Open project"}</button>}
  </> : <>
    <button type="button" disabled={!project || saving} onClick={() => void add()}>
      {status === "pending" ? (zh ? "正在保存…" : "Saving…") : image ? (zh ? `保存第 ${image.number} 幅到课题` : `Save image ${image.number} to project`)
        : (zh ? "加入课题书目" : "Add reference to project")}
    </button>
    {status === "error" && <span role="alert">{zh ? "未确认保存，可重试。" : "Save unconfirmed. Try again."}</span>}
  </>;
}

function resultCount(result: ResearchSourceSearchResult, zh: boolean): string {
  const shown = result.records.length;
  if (result.total !== null && result.total > shown) return zh ? `显示 ${shown} / ${result.total.toLocaleString("zh-CN")} 条` : `${shown} of ${result.total.toLocaleString("en")} results`;
  if (result.truncated) return zh ? `${shown} 条，还有更多` : `${shown} results, more available`;
  return zh ? `${shown} 条` : `${shown} ${shown === 1 ? "result" : "results"}`;
}

function stopRequest(request: SearchRequest | null) {
  if (!request) return;
  request.disposed = true;
  if (request.timer !== null) clearTimeout(request.timer);
  request.controller.abort();
}

function ExternalResultsScope({ api, query, language, revision = 0, databaseKeys, chooseDatabases, projects, save, openProject }: ExternalSourceResultsProps) {
  const zh = language === "zh-CN";
  const titleId = useId();
  const [configured, setEnabled] = useState(false);
  const enabled = databaseKeys === undefined ? configured : !!databaseKeys?.length;
  const [selectedProject, setProject] = useState<ResearchProjectSummary>();
  const project = selectedProject?.id ?? "";
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const normalizedQuery = query.normalize("NFC").trim();
  const scope = useMemo<SearchScope>(() => ({ query: normalizedQuery, revision, attempt }), [normalizedQuery, revision, attempt, databaseKeys]);
  const [view, setView] = useState<SearchView | null>(null);
  const [copied, setCopied] = useState<{ scope: SearchScope; key: string; status: "ok" | "error" } | null>(null);
  const currentScope = useRef<SearchScope | null>(null);
  const request = useRef<SearchRequest | null>(null);
  const copySequence = useRef(0);
  const alive = useRef(false);
  const ready = databaseKeys ? !!normalizedQuery : searchable(normalizedQuery);
  // Gate both rendering and promise callbacks on the current render, before effect cleanup.
  currentScope.current = enabled && ready ? scope : null;
  const current = enabled && ready && view?.scope === scope ? view : null;
  const searching = enabled && ready && (!current || current.phase === "loading");
  const failed = current?.phase === "error" || current?.phase === "cancelled"
    || (current?.phase === "complete" && (current.federated?.sourceStatuses ?? current.results).some(result => !SETTLED.has(result.status)));

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    if (!enabled || !ready) { setView(null); setCopied(null); return; }
    const pending: SearchRequest = { scope, controller: new AbortController(), timer: null, disposed: false };
    request.current = pending;
    const live = () => !pending.disposed && !pending.controller.signal.aborted
      && request.current === pending && currentScope.current === scope;
    setView({ scope, phase: "loading", labels: new Map(), results: [] });
    setCopied(null);
    pending.timer = setTimeout(() => {
      pending.timer = null;
      if (!live()) return;
      if (databaseKeys) {
        void api.federatedSearch!({ query: scope.query, databaseKeys, includeConfiguredSources: true, includePublicWeb: false },
          pending.controller.signal).then(federated => {
          if (live()) setView({ scope, phase: "complete", labels: new Map(), results: [], federated });
        }, () => {
          if (live()) setView({ scope, phase: "error", results: [], labels: new Map() });
        });
        return;
      }
      void api.search({ query: scope.query }, pending.controller.signal).then((response) => {
        if (!live()) return;
        setView({ scope, phase: "complete", results: response.results, labels: new Map() });
        // Current successful records carry their actual source. Only failures and older responses may need labels.
        if (response.results.some(result => !result.provenance?.sourceLabel)) {
          void api.settings(pending.controller.signal).then(snapshot => {
            if (!live()) return;
            const labels = new Map(snapshot.accounts.map(account => [account.id, account.label]));
            setView(previous => previous?.scope === scope ? { ...previous, labels } : previous);
          }, () => {});
        }
      }, () => {
        if (!live()) return;
        setView({ scope, phase: "error", results: [], labels: new Map() });
      });
    }, databaseKeys ? 0 : EXTERNAL_SEARCH_DELAY_MS);
    return () => {
      stopRequest(pending);
      if (request.current === pending) request.current = null;
    };
  }, [api, enabled, scope, ready, databaseKeys]);

  const cancel = () => {
    stopRequest(request.current);
    request.current = null;
    setView({ scope, phase: "cancelled", labels: new Map(), results: [] });
  };
  const retry = () => {
    stopRequest(request.current);
    request.current = null;
    setAttempt((previous) => previous + 1);
  };
  const toggle = (next: boolean) => {
    if (!next) {
      currentScope.current = null;
      stopRequest(request.current);
      request.current = null;
      setView(null); setCopied(null);
    }
    setEnabled(next);
  };
  const copy = async (record: ResultRecord, key: string) => {
    const sequence = ++copySequence.current;
    let status: "ok" | "error" = "ok";
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard_unavailable");
      await navigator.clipboard.writeText(citation(record));
    } catch { status = "error"; }
    if (alive.current && sequence === copySequence.current && currentScope.current === scope) setCopied({ scope, key, status });
  };

  const federated = current?.federated;
  const hasRecords = !!federated?.academicDatabaseResults.length || current?.results.some(result => result.records.length);
  const table = (records: readonly ResultRecord[], sourceLabel: string, retrievedAt: string | undefined, sourceKey: string) =>
    <div className="external-source-table-wrap" tabIndex={0} role="group" aria-label={zh ? "来源检索结果" : "Source search results"}>
      <table className="external-source-table" aria-label={sourceLabel}>
        <caption className="external-source-provenance">
          {zh ? "书目元数据 · 未读取全文" : "Bibliographic metadata · Full text unread"}
          {retrievedAt && <span>{zh ? "检索于 " : "Retrieved "}<time dateTime={retrievedAt}>{retrievedAt.slice(0, 10)}</time></span>}
        </caption>
        <thead><tr><th scope="col">{zh ? "题名" : "Title"}</th><th scope="col">{zh ? "作者 / 责任者" : "Creators"}</th>
          <th scope="col">{zh ? "日期" : "Date"}</th><th scope="col">{zh ? "刊物 / 出版物" : "Container"}</th><th scope="col">DOI</th>
          <th scope="col">{zh ? "操作" : "Actions"}</th></tr></thead>
        <tbody>{records.map(record => {
          const key = sourceKey + "\u0000" + ("dedupKey" in record ? record.dedupKey : record.nativeId);
          const snippet = "matchedSources" in record ? record.abstractOrSnippet : record.snippet;
          const sources = "matchedSources" in record ? record.matchedSources : [{ label: sourceLabel, nativeId: record.nativeId, url: record.url }];
          const feedback = copied?.scope === scope && copied.key === key ? copied.status : null;
          return <tr key={key}>
            <td className="external-source-title" data-label={zh ? "题名" : "Title"}><SourceRecordText value={record.title} />
              {snippet && <p className="external-source-snippet">{snippet}</p>}
              {"matchedSources" in record && api.federatedSearch && record.matchedSources.map(source =>
                source.originalConditions?.iiifManifestUrl && databaseKeys?.includes(source.key)
                  ? <CollectionCopy key={source.key + "/" + source.nativeId} source={source} search={api.federatedSearch!} zh={zh}
                      saveImage={save && projects ? image => <SaveReference key={project + "/" + image.number} sources={[source]} image={image}
                        {...{ record, retrievedAt, project, save, saving, setSaving, openProject, zh }} /> : undefined} />
                  : null)}
            </td>
            <td data-label={zh ? "作者 / 责任者" : "Creators"}><SourceRecordText value={record.creators.join(", ") || "—"} /></td>
            <td data-label={zh ? "日期" : "Date"}><span>{record.date ?? "—"}</span></td>
            <td data-label={zh ? "刊物 / 出版物" : "Container"}><span>{record.container ?? "—"}</span></td>
            <td data-label="DOI"><span>{record.doi ?? "—"}</span></td>
            <td data-label={zh ? "操作" : "Actions"}><div className="external-source-actions">
              {sources.map((source, i) => <BibliographySourceLink key={i} url={source.url} zh={zh} label={databaseKeys ? source.label : undefined} />)}
              {save && projects && <SaveReference key={project} {...{ record, sources, retrievedAt, project, save, saving, setSaving, openProject, zh }} />}
              <button type="button" onClick={() => { void copy(record, key); }}>{zh ? "复制引用" : "Copy citation"}</button>
              {feedback && <span className="external-source-copy-status" role="status">{feedback === "ok" ? (zh ? "已复制" : "Copied") : (zh ? "无法复制引用" : "Citation could not be copied")}</span>}
            </div></td>
          </tr>;
        })}</tbody>
      </table>
    </div>;
  return <div className="external-sources" hidden={databaseKeys === null}>
    {chooseDatabases && <button type="button" onClick={chooseDatabases}>{zh ? "在学术数据库中查找…" : "Search academic databases…"}</button>}
    {databaseKeys === undefined && <label className="external-sources-switch"><input type="checkbox" role="switch" checked={enabled}
      onChange={(event) => toggle(event.currentTarget.checked)} />
      <span>{chooseDatabases ? (zh ? "同时搜索已启用的来源" : "Also search my enabled sources") : (zh ? "同时搜索外部来源" : "Also search external sources")}</span>
    </label>}
    {(enabled || !!project) && <section className="external-sources-results" aria-labelledby={titleId} hidden={!enabled}>
      <div className="external-sources-heading"><h2 id={titleId}>{zh ? "外部来源" : "External sources"}</h2>
        {searching ? <button type="button" onClick={cancel}>{zh ? "取消" : "Cancel"}</button>
          : failed && <button type="button" onClick={retry}>{zh ? "重试" : "Retry"}</button>}
      </div>
      {!ready && <p className="external-sources-message">{zh ? "输入至少 2 个字的检索词" : "Enter at least 2 characters"}</p>}
      {searching && <p className="external-sources-message" role="status">{zh ? "正在搜索外部来源…" : "Searching external sources…"}</p>}
      {current?.phase === "cancelled" && <p className="external-sources-message" role="status">{zh ? "已取消" : "Cancelled"}</p>}
      {current?.phase === "error" && <p className="external-sources-message" role="alert">{zh ? "外部来源检索失败，请重试" : "External search failed. Retry."}</p>}
      {current?.phase === "complete" && !federated && current.results.length === 0
        && <p className="external-sources-message" role="status">{desktopHost()?.workstation?.kind === "workspace"
          ? (zh ? "还没有启用的外部来源。可在「研究 → 研究资源库」中添加。" : "No external source is enabled yet. Add one under Research → Research sources.")
          : (zh ? "还没有启用的外部来源。可在账户菜单的「研究资源库」中添加。" : "No external source is enabled yet. Add one under Research sources in the account menu.")}</p>}
      {federated && <div className="external-source-heading">
        <span role="status">{!federated.sourceStatuses.some(source => SETTLED.has(source.status))
          ? (zh ? "各数据库均未完成查询。" : "No database completed the search.")
          : (zh ? `去重后显示 ${federated.academicDatabaseResults.length} 条` : `Showing ${federated.academicDatabaseResults.length} distinct records`)}</span>
        {federated.sourceStatuses.map((source, i) => <span key={i} className="external-source-status" data-status={source.status}>
          {source.label} · {source.status === "ok" ? source.recordCount : researchSourceStatusLabel(source.status, language)}
        </span>)}
      </div>}
      {(hasRecords || !!project) && projects && save && <div hidden={!hasRecords}>
        <ProjectTarget api={projects} selected={selectedProject} select={setProject} busy={saving} zh={zh} />
      </div>}
      {!!federated?.academicDatabaseResults.length && table(federated.academicDatabaseResults, zh ? "学术数据库" : "Academic databases", federated.retrievedAt, "academic")}
      {current?.phase === "complete" && current.results.map((result, index) => {
        const sourceLabel = result.provenance?.sourceLabel ?? current.labels.get(result.accountId) ?? (zh ? `来源 ${index + 1}` : `Source ${index + 1}`);
        return <section className="external-source-group" key={result.accountId} aria-label={sourceLabel}>
          <div className="external-source-heading">
            <h3>{sourceLabel}</h3>
            {result.status !== "ok" && <span className="external-source-status" data-status={result.status}>{researchSourceStatusLabel(result.status, language)}</span>}
            {result.records.length > 0 && <span className="external-source-count">{resultCount(result, zh)}</span>}
          </div>
          {result.records.length > 0 && table(result.records, sourceLabel, result.provenance?.retrievedAt, result.accountId)}
        </section>;
      })}
    </section>}
  </div>;
}
