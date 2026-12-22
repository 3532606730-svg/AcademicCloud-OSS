import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { DatabaseDirectory, DatabaseDirectoryApi, DirectoryEntry, DirectoryPlace } from "./database-directory-api.ts";
import { ApiError } from "./api.ts";
import type { Language } from "./i18n.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import { AssistantButton } from "./assistant-button.tsx";
import { useAssistantBroker, usePublishAssistantContext } from "./assistant-context.tsx";
import { handbookSearchTarget } from "../../backend/src/directory/handbook-search-targets.ts";
import { DirectoryCatalogSearch, type AnyDirectorySearchTarget, type DirectorySearch } from "./database-directory-search.tsx";
import { DirectoryEntryCapabilities } from "./database-directory-capabilities.tsx";
import "./database-directory.css";

const SUPPORTED_DYNAMIC_PROTOCOLS = new Set(["https_json_v1", "oai_pmh_v1", "sru_v1", "openalex_venue_v1", "crossref_journal_v1"]);

interface Props { api: DatabaseDirectoryApi; catalogSearch?: DirectorySearch|undefined; language: Language; onClose: () => void; returnFocus?: HTMLElement | null }
type Load = { phase: "loading" } | { phase: "error"; unavailableOnDevice: boolean } | { phase: "ready"; directory: DatabaseDirectory };

const fold = (text: string) => text.normalize("NFKC").toLocaleLowerCase("und");
function host(url: string): string {
  try { return new URL(url).host.replace(/^www\./u, ""); } catch { return url; }
}
const haystack = (entry: DirectoryEntry) => fold([entry.name, ...entry.urls, ...entry.places.flatMap((place) => [place.chapter, place.section, place.sub ?? ""])].join(" "));

/** Browsing the handbook is local. A submitted search on a reviewed entry uses its existing catalog adapter. */
export function DatabaseDirectoryDialog({ api, catalogSearch, language, onClose, returnFocus }: Props) {
  const zh = language === "zh-CN", t = (cn: string, en: string) => zh ? cn : en, titleId = useId();
  const dialog = useModalDialog(onClose, false, returnFocus);
  const assistant = useAssistantBroker();
  // The directory is a separate surface. Its filter is local and grants no access
  // to the underlying manuscript, PDF selection or institutional sources.
  usePublishAssistantContext({module:"search"}, 75, !!assistant?.available);
  const search = useRef<HTMLInputElement>(null);
  const [load, setLoad] = useState<Load>({ phase: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [chapter, setChapter] = useState("");
  const [section, setSection] = useState("");
  const [selected,setSelected] = useState<{entry:DirectoryEntry;target:AnyDirectorySearchTarget}|null>(null);
  const [capabilityEntry, setCapabilityEntry] = useState<DirectoryEntry | null>(null);
  const lastEntry = useRef<string|null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setLoad({ phase: "loading" });
    api.load(controller.signal, attempt > 0).then((directory) => { if (!controller.signal.aborted) setLoad({ phase: "ready", directory }); },
      (error: unknown) => { if (!controller.signal.aborted) setLoad({ phase: "error", unavailableOnDevice: error instanceof ApiError && error.code === "directory_unavailable" }); });
    return () => controller.abort();
  }, [api, attempt]);
  const directory = load.phase === "ready" ? load.directory : null;
  useEffect(() => {
    if (directory && !selected && !capabilityEntry) (document.getElementById(lastEntry.current ?? "") ?? search.current)?.focus();
  }, [directory, selected, capabilityEntry]);

  const groups = useMemo(() => {
    if (!directory) return [];
    const terms = fold(query).split(/\s+/u).filter(Boolean);
    const placeOf = (entry: DirectoryEntry): DirectoryPlace | undefined =>
      entry.places.find((place) => (!chapter || place.chapter === chapter) && (!section || place.section === section));
    const matched = directory.entries.flatMap((entry) => {
      const place = placeOf(entry), text = haystack(entry);
      return place && terms.every((term) => text.includes(term)) ? [{ entry, place }] : [];
    });
    // The book's own order: chapters and sections as in its table of contents, entries by page.
    return directory.outline.flatMap((outlineChapter) => outlineChapter.sections.map((outlineSection) => ({
      chapter: outlineChapter.name, section: outlineSection.name,
      items: matched.filter(({ place }) => place.chapter === outlineChapter.name && place.section === outlineSection.name).sort((left, right) => left.place.page - right.place.page),
    }))).filter((group) => group.items.length);
  }, [directory, query, chapter, section]);
  const shown = groups.reduce((total, group) => total + group.items.length, 0);
  const filtered = !!(query.trim() || chapter);
  const sections = directory?.outline.find((entry) => entry.name === chapter)?.sections ?? [];
  const dynamicByHandbook = useMemo(() => {
    const map = new Map<string, NonNullable<DatabaseDirectory["sharedSources"]>["entries"][number]>();
    for (const item of directory?.sharedSources?.entries ?? []) {
      if (item.handbookEntryId) map.set(item.handbookEntryId, item);
    }
    return map;
  }, [directory]);

  return <dialog ref={dialog} className="database-directory assistant-dialog" data-assistant={assistant?.presentation}
    aria-modal="true" aria-labelledby={titleId}>
    <div className="assistant-dialog-body dbd-content">
    <header className="dbd-header">
      <h2 id={titleId}>{t("数据库导航", "Database directory")}</h2>
      <AssistantButton zh={zh} className="button button--quiet"/>
      {directory && !selected && !capabilityEntry && <button className="button" type="button" onClick={() => setAttempt(value => value + 1)}>{t("刷新目录", "Refresh directory")}</button>}
      <button className="button" type="button" onClick={onClose}>{t("关闭", "Close")}</button>
    </header>
    {load.phase === "loading" && <p className="dbd-message" role="status">{t("正在载入…", "Loading…")}</p>}
    {load.phase === "error" && <p className="dbd-message" role="alert">{load.unavailableOnDevice ? t("本设备尚未取得数据库目录。请连接 AcademicCloud 后重试。", "This device has no available directory. Reconnect to AcademicCloud and try again.") : t("数据库导航载入失败。", "The directory could not be loaded.")}{" "}
      <button className="button" type="button" onClick={() => setAttempt((value) => value + 1)}>{t("重试", "Retry")}</button></p>}
    {directory && selected && catalogSearch && <DirectoryCatalogSearch entry={selected.entry} target={selected.target} search={catalogSearch} zh={zh} back={()=>setSelected(null)}/>}
    {directory && capabilityEntry && api.capability && <DirectoryEntryCapabilities entry={capabilityEntry} load={api.capability} zh={zh} back={() => setCapabilityEntry(null)} />}
    {directory && !selected && !capabilityEntry && <>
      <div className="dbd-toolbar">
        <label className="dbd-search">{t("搜索", "Search")}
          <input ref={search} type="search" value={query} maxLength={100} placeholder={t("名称、网址或类别，如 方志、敦煌、cnki", "Name, address or category")}
            onChange={(event) => setQuery(event.target.value)} />
        </label>
        <label>{t("类别", "Category")}
          <select value={chapter} onChange={(event) => { setChapter(event.target.value); setSection(""); }}>
            <option value="">{t("全部类别", "All categories")}</option>
            {directory.outline.map((entry) => <option key={entry.name} value={entry.name}>{entry.name}</option>)}
          </select>
        </label>
        <label>{t("细类", "Subcategory")}
          <select value={section} disabled={!chapter} onChange={(event) => setSection(event.target.value)}>
            <option value="">{t("全部细类", "All")}</option>
            {sections.map((entry) => <option key={entry.name} value={entry.name}>{entry.name}</option>)}
          </select>
        </label>
        <p className="dbd-count" role="status">{filtered ? t(`找到 ${shown} 个`, `${shown} found`) : t(`共 ${shown} 个数据库`, `${shown} databases`)}</p>
      </div>
      <div className="dbd-body">
        {!shown && <p className="dbd-message">{t("没有找到。换个关键词试试。", "Nothing found. Try other words.")}</p>}
        {groups.map((group) => <section key={`${group.chapter}/${group.section}`} className="dbd-group" aria-label={`${group.chapter} · ${group.section}`}>
          <h3>{group.chapter}<span> · {group.section}</span></h3>
          <ul>{group.items.map(({ entry, place }) => {
            const dyn = dynamicByHandbook.get(entry.id);
            const dynSupported = dyn ? SUPPORTED_DYNAMIC_PROTOCOLS.has(dyn.protocol) : false;
            const staticTarget = catalogSearch ? handbookSearchTarget(entry) : null;
            const target: AnyDirectorySearchTarget | null = staticTarget ?? (catalogSearch && dyn && dynSupported
              ? { sourceKey: dyn.sourceKey, scope: "dynamic_shared_source", address: dyn.handbookAddress ?? entry.urls[0]!, description: dyn.description, authModel: dyn.authModel }
              : null);
            return <li key={entry.id}>
            <a className="dbd-name" href={entry.urls[0]} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
              {entry.name}<span className="dbd-hidden">{t("（在新标签页打开）", " (opens in a new tab)")}</span></a>
            <span className="dbd-meta">
              <span className="dbd-host">{host(entry.urls[0]!)}</span>
              {entry.urls.slice(1).map((url, index) => <a key={url} href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
                {t(`网址 ${index + 2}`, `Address ${index + 2}`)}<span className="dbd-hidden">{t(`：${host(url)}`, `: ${host(url)}`)}</span></a>)}
              {place.sub && <span>{place.sub}</span>}
              <span>{t(`手册第 ${place.page} 页`, `Handbook p. ${place.page}`)}</span>
              {api.capability && <button type="button" id={`dbd-capability-${entry.id}`} className="dbd-search-entry" onClick={() => {
                lastEntry.current = `dbd-capability-${entry.id}`; setCapabilityEntry(entry);
              }}>{t("查看数据库能力", "View database capabilities")}</button>}
              {target && <button type="button" id={`dbd-search-${entry.id}`} className="dbd-search-entry" onClick={()=>{lastEntry.current=`dbd-search-${entry.id}`;setSelected({entry,target});}}>{target.scope === "nccu_luo_papers" ? t("检索罗家伦文稿","Search the Luo Jialun papers") : target.scope === "ndl_open_metadata" ? t("检索数字馆开放书目","Search Digital Collections open metadata") : target.scope === "harvard_collectanea" ? t("检索善本丛书子集","Search the Collectanea subset") : target.scope === "princeton_chinese_books" ? t("检索中文古籍项目","Search the Chinese Rare Books Project") : t("在此库检索","Search this database")}</button>}
              {!target && dyn && !dynSupported && <span className="dbd-warning">{t("请更新工作站客户端以直接检索此库", "Update Workstation to search directly")}</span>}
              {entry.unreachable?.length && directory.checkedAt
                ? <span className="dbd-warning">{t(`${directory.checkedAt} 检查时网址已失效`, `Gone when checked on ${directory.checkedAt}`)}</span> : null}
            </span>
          </li>;})}</ul>
        </section>)}
      </div>
      <p className="dbd-source">{t(`据张世慧整理《中国史研究数据库手册》。各库简介与使用说明见原书标注的页码；网址可能已变更${directory.checkedAt ? "；「已失效」表示检查时域名已不存在或页面已删除" : ""}。部分数据库需要校园网或机构账号。`,
        `From 张世慧's handbook of databases for Chinese history. Descriptions are on the noted handbook pages; addresses may have changed.`)}</p>
    </>}
    </div>
    {assistant?.available && <div ref={assistant.setDialogHost}/>}
  </dialog>;
}
