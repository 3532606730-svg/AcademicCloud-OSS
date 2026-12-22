import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import { validateSourceManifest } from "../../backend/src/research-sources/manifest.ts";
import type { GlobalDatabaseCatalogEntry, ResearchSourcesApi, ResearchSourcesSnapshot, ResearchSourceAccountView, ResearchSourceDefinitionView, ResearchSourceSearchResponse, SourceManifestV1 } from "./research-sources-api.ts";
import { useLanguage } from "./i18n-react.tsx";
import { useHistoryDialog } from "./view-context.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import { researchSourceStatusLabel, SourceRecordText } from "./external-source-results.tsx";
import "./research-sources.css";

interface Props { api: ResearchSourcesApi; accountId: string; onClose: () => void; returnFocus?: HTMLElement | null }
type Draft = { manifest: SourceManifestV1; params: Array<{ name: string; value: string }>; accountLabel: string };
type Feedback = { text: string; reload: boolean };
type AuthHeader = Exclude<SourceManifestV1["search"]["auth"], { kind: "none" }>["header"];
const AUTH_HEADERS: readonly AuthHeader[] = ["authorization-bearer", "x-api-key", "api-key", "x-apikey"];
const POINTERS = { id: ["编号指针", "ID pointer"], title: ["题名指针", "Title pointer"], date: ["日期指针", "Date pointer"], container: ["刊物指针", "Container pointer"],
  doi: ["DOI 指针", "DOI pointer"], url: ["链接指针", "URL pointer"], snippet: ["摘要片段指针", "Snippet pointer"] } as const;
const TEMPLATE_HINTS: Record<string, readonly [string, string]> = { crossref_works: ["期刊文章、图书和章节的 DOI 元数据", "DOI metadata for articles, books and chapters"],
  openalex_works: ["开放学术图谱中的论文元数据", "Works in the open scholarly graph"] };
const blank = (): SourceManifestV1 => ({ version: 1, label: "", baseUrl: "", search: { method: "GET", path: "/search", params: { q: "{query}" }, pageSize: 20, pagination: { kind: "none" }, maxPages: 1, auth: { kind: "none" } }, results: { items: "/items", fields: { id: "/id", title: "/title" } }, licence: { fulltext: "link", aiProcessing: "forbidden", cache: "none" } });
const draftOf = (manifest: SourceManifestV1, label = manifest.label): Draft => ({ manifest: structuredClone(manifest), params: Object.entries(manifest.search.params).map(([name, value]) => ({ name, value })), accountLabel: label });
const encoded = (draft: Draft) => {
  if (!draft.manifest.label.trim() || !draft.accountLabel.trim()) throw new Error("label_required");
  if (new Set(draft.params.map((p) => p.name)).size !== draft.params.length) throw Object.assign(new Error("invalid_input"), { path: "/search/params" });
  return validateSourceManifest({ ...draft.manifest, search: { ...draft.manifest.search, params: Object.fromEntries(draft.params.map((p) => [p.name, p.value])) } });
};
/** The validator reports a JSON Pointer; name the visible field instead of listing every possible cause. */
function fieldOf(path: string | undefined): readonly [string, string] | null {
  if (!path) return null;
  const pointer = /^\/results\/fields\/(id|title|date|container|doi|url|snippet)(?:\/|$)/u.exec(path)?.[1] as keyof typeof POINTERS | undefined;
  return pointer ? POINTERS[pointer]
    : path === "/baseUrl" ? ["基础地址", "Base address"] : path === "/search/path" ? ["路径", "Path"]
    : path.startsWith("/search/params") ? ["查询参数", "Query parameters"] : path.startsWith("/search/pagination") ? ["分页方式", "Pagination"]
    : path === "/search/pageSize" ? ["每页条数", "Page size"] : path === "/search/maxPages" ? ["最多页数", "Maximum pages"]
    : path.startsWith("/search/auth") ? ["认证方式", "Authentication"] : path === "/results/items" ? ["结果数组指针", "Items pointer"]
    : path === "/results/total" ? ["总数指针", "Total pointer"] : path.startsWith("/results/fields/creators") ? ["作者数组指针", "Creators pointer"]
    : path.startsWith("/licence") ? ["全文权限和 AI 处理许可", "Full-text and AI processing permissions"] : null;
}

/** Changing API/account destroys drafts, credentials and requests together. */
export function ResearchSourcesDialog(props: Props) {
  const scope = useMemo(() => crypto.randomUUID(), [props.api, props.accountId]);
  return <SourcesSession key={scope} {...props} />;
}

function SourcesSession({ api, onClose, returnFocus }: Props) {
  const { language } = useLanguage(), zh = language === "zh-CN";
  const text = (cn: string, en: string) => zh ? cn : en;
  const [snapshot, setSnapshot] = useState<ResearchSourcesSnapshot | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Without a selected account the dialog offers choices first; composing shows the form for a new source.
  const [composing, setComposing] = useState(false), [advancedOpen, setAdvancedOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>(() => draftOf(blank(), ""));
  const [baseline, setBaseline] = useState(() => JSON.stringify(draft));
  const [templateKey, setTemplateKey] = useState<"crossref_works" | "openalex_works" | "">("");
  const [partialDefinition, setPartialDefinition] = useState<ResearchSourceDefinitionView | null>(null);
  const [secret, setSecret] = useState("");
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [testing, setTesting] = useState(false);
  const [query, setQuery] = useState(""), [result, setResult] = useState<ResearchSourceSearchResponse | null>(null);
  const [error, setError] = useState<Feedback | null>(null), [notice, setNotice] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [catalog, setCatalog] = useState<GlobalDatabaseCatalogEntry[]>([]);
  const [catalogRequest, setCatalogRequest] = useState<"loading" | "ready" | "error">("loading");
  const catalogRead=useRef<AbortController|null>(null);
  const [catalogRegion, setCatalogRegion] = useState<string>("all");
  const [pending, setPending] = useState<{ action: (() => void) | null } | null>(null);
  const alive = useRef(true), busyRef = useRef(false), readVersion = useRef(0), testVersion = useRef(0);
  const readController = useRef<AbortController | null>(null), testController = useRef<AbortController | null>(null);
  const fileVersion = useRef(0), fileInput = useRef<HTMLInputElement>(null), titleId = useId(), startId = useId();
  const needsAccountRefresh = useRef(false);
  const selected = snapshot?.accounts.find((a) => a.id === selectedId) ?? null;
  const definition = snapshot?.definitions.find((d) => d.id === selected?.definitionId) ?? null;
  const editing = !!selected || composing;
  const isArchived = (a: ResearchSourceAccountView, definitions = snapshot?.definitions) => !!(a.archivedAt || definitions?.find((d) => d.id === a.definitionId)?.archivedAt);
  const visible = snapshot?.accounts.filter((a) => showArchived || !isArchived(a)) ?? [];
  const unlinked = snapshot?.definitions.filter((d) => !snapshot.accounts.some((a) => a.definitionId === d.id)) ?? [];
  const hasArchived = !!snapshot?.accounts.some(a => isArchived(a));
  const navNeeded = visible.length > 0 || unlinked.length > 0 || hasArchived;
  const configDirty = JSON.stringify(draft) !== baseline;
  const dirty = configDirty || secret.length > 0;
  const dirtyRef = useRef(dirty); dirtyRef.current = dirty;
  const archived = !!(selected?.archivedAt || definition?.archivedAt);
  const locked = loading || busy;
  function controlledError(caught: unknown) {
    const e = caught && typeof caught === "object" ? caught as { code?: string; status?: number; message?: string; path?: string } : {};
    const invalid = e.code === "invalid_manifest" || e.code === "invalid_input" || e.message === "invalid_input", field = invalid ? fieldOf(e.path) : null;
    if (field) setAdvancedOpen(true);
    const fail = (value: string, reload = false) => setError({ text: value, reload });
    if (e.message === "label_required") fail(text("请填写来源名称和账户名称。", "Enter a source name and an account name."));
    else if (e.code === "invalid_manifest" && e.path === "/label") fail(text("请检查「来源名称」。", "Check “Source name”."));
    else if (field) fail(text(`请检查「${field[0]}」。`, `Check “${field[1]}”.`));
    else if (e.code === "concurrent_change") fail(text("配置已在其他位置修改。草稿已保留，请重新载入。", "Settings changed elsewhere. Your draft is kept; reload settings."), true);
    else if (e.code === "source_limit") fail(text("已达到来源或账户数量上限。", "The source or account limit has been reached."));
    else if (e.code === "vault_unavailable") fail(text("密钥保管暂不可用。", "Key storage is unavailable."));
    else if (e.status === 401) fail(text("登录已失效，请重新登录。", "Your session expired. Sign in again."));
    else if (e.status === 404) fail(text("来源已不可用，请重新载入。", "The source is unavailable. Reload settings."), true);
    else if (invalid) fail(text("请检查接口地址、参数和字段指针；配置不能包含密钥。", "Check the API address, parameters and field pointers. Configuration cannot contain a key."));
    else fail(text("操作未完成，请重试或重新载入。", "The operation did not complete. Retry or reload settings."), true);
  }
  function cancelTest() { ++testVersion.current; testController.current?.abort(); testController.current = null; setTesting(false); setResult(null); }
  function choose(account: ResearchSourceAccountView | null, next = snapshot) {
    cancelTest(); ++fileVersion.current;
    const def = next?.definitions.find((d) => d.id === account?.definitionId);
    const value = draftOf(def?.manifest ?? blank(), account?.label ?? "");
    setSelectedId(account?.id ?? null); setDraft(value); setBaseline(JSON.stringify(value)); setSecret("");
    setPartialDefinition(null); setTemplateKey(""); setPending(null); setError(null); setNotice(""); setQuery("");
    setComposing(false); setAdvancedOpen(!def?.templateKey);
    needsAccountRefresh.current = false;
  }
  /** A new account for an already saved definition keeps that definition's settings folded away. */
  function addAccountFor(def: ResearchSourceDefinitionView, label: string) {
    choose(null); setPartialDefinition(def); const value = draftOf(def.manifest, label); setDraft(value); setBaseline(JSON.stringify(value));
    setComposing(true); setAdvancedOpen(false);
  }
  function accept(next: ResearchSourcesSnapshot, preferred = selectedId) {
    setSnapshot(next); choose(next.accounts.find((a) => a.id === preferred) ?? next.accounts.find((a) => !a.archivedAt && !next.definitions.find((d) => d.id === a.definitionId)?.archivedAt) ?? null, next);
  }
  async function refreshCatalog() {
    if (!api.catalog) return;
    catalogRead.current?.abort();
    const controller = new AbortController();
    catalogRead.current = controller;
    setCatalogRequest("loading");
    try {
      const next = await api.catalog(undefined, controller.signal);
      if (!controller.signal.aborted && alive.current) {
        setCatalog(next.catalog);
        setCatalogRequest("ready");
      }
    } catch {
      if (!controller.signal.aborted && alive.current) setCatalogRequest("error");
    }
  }
  async function load() {
    ++fileVersion.current;
    cancelTest(); readController.current?.abort(); const controller = new AbortController(); readController.current = controller;
    const version = ++readVersion.current; setLoading(true); setSecret(""); setError(null);
    try {
      const next = await api.settings(controller.signal);
      if (alive.current && !controller.signal.aborted && version === readVersion.current) {
        accept(next);
        void refreshCatalog();
      }
    }
    catch (e) { if (alive.current && !controller.signal.aborted && version === readVersion.current) controlledError(e); }
    finally { if (alive.current && !controller.signal.aborted && version === readVersion.current) setLoading(false); }
  }
  useEffect(() => { alive.current = true; void load(); return () => { alive.current = false; ++fileVersion.current; readController.current?.abort(); catalogRead.current?.abort(); testController.current?.abort(); }; }, []);
  useEffect(() => { if (!dirty && !busy) return; const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; }; window.addEventListener("beforeunload", warn); return () => window.removeEventListener("beforeunload", warn); }, [dirty, busy]);
  function canLeave() { if (busyRef.current) return false; if (dirty) { setPending({ action: null }); return false; } return true; }
  const close = useHistoryDialog(onClose, { canClose: canLeave });
  const dialog = useModalDialog(close, false, returnFocus);
  function guarded(action: () => void) { if (busyRef.current) return; if (dirtyRef.current) setPending({ action }); else action(); }
  function discard() { if (!pending || busyRef.current) return; const action = pending.action; setDraft(JSON.parse(baseline) as Draft); setSecret(""); setPending(null); if (action) action(); else close.replaceWith(() => { setSecret(""); }); }
  async function mutate(work: () => Promise<void>) {
    if (busyRef.current) return; busyRef.current = true; setBusy(true); cancelTest(); setError(null); setNotice(""); setSecret("");
    try { await work(); } catch (e) { if (alive.current) controlledError(e); }
    finally { busyRef.current = false; if (alive.current) setBusy(false); }
  }
  function putAccount(account: ResearchSourceAccountView) {
    if (!alive.current) return;
    setSnapshot((s) => s ? { ...s, accounts: [...s.accounts.filter((a) => a.id !== account.id), account] } : s);
  }
  function change(value: Draft) { cancelTest(); setSecret(""); setDraft(value); setError(null); setNotice(""); }
  function editManifest(value: SourceManifestV1) { change({ ...draft, manifest: value }); }
  function addTemplate(key: string) {
    choose(null); const template = snapshot?.templates.find((t) => t.key === key);
    // A chosen template is ready to save as it is, so it is not an unsaved edit until the user changes it.
    const value = draftOf(template?.manifest ?? blank(), template?.label ?? "");
    setTemplateKey(template?.key ?? ""); setDraft(value); if (template) setBaseline(JSON.stringify(value));
    setComposing(true); setAdvancedOpen(!template);
  }
  async function save() {
    await mutate(async () => {
      const manifest = encoded(draft);
      let def = definition ?? partialDefinition;
      if (!def) {
        def = await api.createDefinition({ manifest, ...(templateKey ? { templateKey } : {}) });
        if (!alive.current) return;
        setPartialDefinition(def); setSnapshot((s) => s ? { ...s, definitions: [...s.definitions.filter((d) => d.id !== def!.id), def!] } : s);
      } else if (JSON.stringify(def.manifest) !== JSON.stringify(manifest)) {
        const originChanges = new URL(def.manifest.baseUrl).origin !== new URL(manifest.baseUrl).origin;
        def = await api.updateDefinition(def.id, { manifest, revision: def.revision });
        if (!alive.current) return;
        if (originChanges) needsAccountRefresh.current = true;
        setPartialDefinition(def); setSnapshot((s) => s ? { ...s, definitions: [...s.definitions.filter((d) => d.id !== def!.id), def!] } : s);
      }
      let currentAccount = selected;
      if (needsAccountRefresh.current) {
        // An origin edit deliberately revokes all linked credentials and bumps their CAS revisions.
        // Retain this pending refresh across a read failure so retry cannot reuse our own stale revision.
        const next = await api.settings(); if (!alive.current) return;
        setSnapshot(next);
        currentAccount = next.accounts.find((a) => a.id === selectedId) ?? null;
        if (selectedId && !currentAccount) throw new Error("invalid_input");
        needsAccountRefresh.current = false;
      }
      const account = currentAccount ? (currentAccount.label === draft.accountLabel.trim() ? currentAccount : await api.updateAccount(currentAccount.id, { label: draft.accountLabel.trim(), enabled: currentAccount.enabled, revision: currentAccount.revision }))
        : await api.createAccount({ definitionId: def.id, label: draft.accountLabel.trim() });
      if (!alive.current) return;
      setSelectedId(account.id); setComposing(false); putAccount(account);
      // Origin edits may revoke every linked account; refresh authoritative revisions before key or test actions.
      const next = await api.settings(); if (!alive.current) return;
      accept({ ...next, accounts: [...next.accounts.filter((a) => a.id !== account.id), next.accounts.find((a) => a.id === account.id) ?? account] }, account.id);
      setNotice(text("已保存", "Saved"));
    });
  }
  async function runTest() {
    if (!selected || archived || !selected.enabled || dirty || locked || !query.trim() || testing) return;
    cancelTest(); const version = ++testVersion.current, controller = new AbortController(); testController.current = controller;
    setTesting(true); setError(null);
    try { const value = await api.test(selected.id, { query: query.trim() }, controller.signal); if (alive.current && !controller.signal.aborted && version === testVersion.current) setResult(value); }
    catch (e) { if (alive.current && !controller.signal.aborted && version === testVersion.current) controlledError(e); }
    finally { if (alive.current && !controller.signal.aborted && version === testVersion.current) setTesting(false); }
  }
  async function importFile(file: File | undefined) {
    if (!file) return; const version = ++fileVersion.current;
    try {
      if (file.size > 32768) throw new Error("invalid_input");
      const manifest = validateSourceManifest(JSON.parse(await file.text()) as unknown);
      if (!alive.current || version !== fileVersion.current || busyRef.current) return;
      guarded(() => {
        choose(null); setDraft(draftOf(manifest)); setComposing(true); setAdvancedOpen(true);
        setNotice(text(`已导入「${manifest.label}」，检查后保存。`, `Imported “${manifest.label}”. Review it, then save.`));
      });
    } catch (e) { if (alive.current && version === fileVersion.current) controlledError(e); }
  }
  function exportFile() { if (!definition || dirty) return; void mutate(async () => {
    const manifest = await api.exportDefinition(definition.id); if (!alive.current) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(manifest, null, 2)], { type: "application/json" }));
    const link = document.createElement("a"); link.href = url; link.download = "research-source.json"; link.click(); setTimeout(() => URL.revokeObjectURL(url), 0);
  }); }
  const m = draft.manifest, f = m.results.fields;
  const input = (label: string, value: string, onChange: (value: string) => void, maxLength = 256) => <label>{label}<input value={value} maxLength={maxLength} onChange={(e) => onChange(e.target.value)} /></label>;
  const pointer = (key: "id" | "title" | "date" | "container" | "doi" | "url" | "snippet", label: string) => input(label, f[key] ?? "", (value) => {
    const fields = { ...f }; if (!value && key !== "id" && key !== "title") delete fields[key]; else fields[key] = value;
    editManifest({ ...m, results: { ...m.results, fields } });
  });
  const status = (account: ResearchSourceAccountView, definitions = snapshot?.definitions) => isArchived(account,definitions) ? text("已归档", "Archived") : !account.enabled ? text("已停用", "Disabled")
    : account.credentialStatus === "revoked" ? text("密钥已撤销", "Key revoked") : account.credentialStatus === "credential_required" ? text("需要密钥", "Key needed") : text("已启用", "Enabled");
  return <dialog ref={dialog} className="research-sources" aria-modal="true" aria-labelledby={titleId}>
    <header><h2 id={titleId}>{text("研究资源库", "Research sources")}</h2><button className="button" type="button" onClick={close}>{text("关闭", "Close")}</button></header>
    {/* Feedback stays outside the scrolling body, so a save at the bottom of a long form is still acknowledged. */}
    {(pending || error || notice || loading) && <div className="rs-feedback-bar">
      {pending && <div className="rs-feedback" role="alert"><p>{text("有未保存的修改。是否放弃？", "Discard unsaved changes?")}</p><button type="button" className="button" onClick={discard}>{text("放弃修改", "Discard changes")}</button><button type="button" className="button" onClick={() => setPending(null)}>{text("继续编辑", "Keep editing")}</button></div>}
      {error && <div role="alert" className="rs-feedback rs-feedback--error"><p>{error.text}</p>{error.reload && <button type="button" className="button" disabled={locked} onClick={() => guarded(() => { void load(); })}>{text("重新载入", "Reload")}</button>}</div>}
      {notice && <p role="status" className="rs-notice">{notice}</p>}
      {loading && <p role="status">{text("正在载入…", "Loading…")}</p>}
    </div>}
    <div className="rs-body">
      <input ref={fileInput} className="rs-file" type="file" accept=".json,application/json" aria-label={text("导入 JSON", "Import JSON")} aria-hidden="true" tabIndex={-1} disabled={locked} onChange={(e) => { void importFile(e.target.files?.[0]); e.target.value = ""; }} />
      <div className={navNeeded ? "rs-layout" : "rs-layout rs-layout--single"}>{navNeeded && <nav aria-label={text("来源账户", "Source accounts")}>
        {visible.length > 0 && <ul>{visible.map((a) => <li key={a.id}><button type="button" disabled={locked} aria-pressed={selectedId === a.id} onClick={() => guarded(() => choose(a))}>{a.label}<small>{status(a)}</small></button></li>)}</ul>}
        <button type="button" className="rs-add" disabled={locked} aria-pressed={!editing} onClick={() => guarded(() => choose(null))}><span aria-hidden="true">＋ </span>{text("添加来源", "Add source")}</button>
        {unlinked.length > 0 && <details className="rs-unlinked"><summary>{text("尚未添加账户的来源", "Sources without an account")}</summary>{unlinked.map((d) => <div key={d.id}><span>{d.label}</span><button type="button" disabled={locked} onClick={() => guarded(() => addAccountFor(d, d.manifest.label))}>{text("添加账户", "Add account")}</button>{d.archivedAt && <button type="button" disabled={locked} onClick={() => guarded(() => { void mutate(async () => { const next = await api.restoreDefinition(d.id, { revision: d.revision }); if (alive.current) accept(next); }); })}>{text("恢复来源", "Restore source")}</button>}</div>)}</details>}
        {hasArchived && <label className="rs-check"><input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />{text("显示已归档", "Show archived")}</label>}
      </nav>}<main>
        {!editing && snapshot && <section className="rs-start" aria-labelledby={startId}><h3 id={startId}>{text("添加来源", "Add a source")}</h3>
          <p>{text("从目录添加数据库，也可以自定义来源。在资料库搜索时勾选「同时搜索外部来源」。", "Add a database from the catalog or set up a custom source. In the Library, select “Also search external sources” to include it.")}</p>
          <div className="rs-start-choices">{snapshot.templates.map((t) => <button key={t.key} type="button" disabled={locked} onClick={() => guarded(() => addTemplate(t.key))}><strong>{t.label}</strong>{TEMPLATE_HINTS[t.key] && <small>{text(...TEMPLATE_HINTS[t.key]!)}</small>}</button>)}
            <button type="button" disabled={locked} onClick={() => guarded(() => addTemplate("custom"))}><strong>{text("自定义 JSON 接口", "Custom JSON API")}</strong><small>{text("填写地址、参数和字段指针", "Enter the address, parameters and field pointers")}</small></button>
            <button type="button" disabled={locked} onClick={() => fileInput.current?.click()}><strong>{text("导入 JSON 文件", "Import a JSON file")}</strong><small>{text("使用导出的来源定义", "Use an exported source definition")}</small></button></div>
          {api.catalog && <details className="rs-help" style={{ marginTop: 12 }}>
            <summary>{text(`全球学术数据库目录（${catalog.length} 个国际 / 中文 / 古籍库）`, `Global Academic Database Catalog (${catalog.length} databases)`)}</summary>
            <button type="button" className="button" disabled={catalogRequest==="loading"} onClick={()=>void refreshCatalog()}>
              {catalogRequest==="loading" ? text("正在载入目录…","Loading catalog…") : text("刷新目录","Refresh catalog")}
            </button>
            {catalogRequest==="error" && <p role="alert">{text("未能取得最新目录。请重试。","Could not load the latest catalog. Try again.")}</p>}
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", margin: "8px 0" }}>
              {([["all", "全部", "All"], ["global", "国际学术库", "Global"], ["classical_chinese", "中文古籍库", "Classical Chinese"], ["chinese", "中文学术库", "Chinese Academic"]] as const).map(([r, zhL, enL]) => (
                <button key={r} type="button" className="button" aria-pressed={catalogRegion === r} onClick={() => setCatalogRegion(r)}>{text(zhL, enL)}</button>
              ))}
            </div>
            <div style={{ display: "grid", gap: 8 }}>
              {catalog.filter((e) => catalogRegion === "all" || e.region === catalogRegion).map((entry) => (
                <div key={entry.key} style={{ border: "1px solid var(--border-subtle, #ddd)", borderRadius: 6, padding: "8px 10px", display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center" }}>
                  <div>
                    <strong>{entry.nativeName}</strong> <small>({entry.domain})</small>
                    <div style={{ fontSize: 12, opacity: 0.8 }}>{entry.authGuidance}</div>
                    <div style={{ fontSize: 11, opacity: 0.7 }}>
                      {text("能力：", "Capabilities: ")}
                      {entry.capabilities.bibliographicSearch === "supported" ? text("题录✓ ", "Bib✓ ") : ""}
                      {entry.capabilities.abstractRetrieval === "supported" ? text("摘要✓ ", "Abstract✓ ") : ""}
                      {entry.capabilities.fulltextSearch === "supported" ? text("全文检索✓ ", "Fulltext Search✓ ") : ""}
                      {entry.capabilities.fulltextRead === "supported" ? text("全文/清单读取✓ ", "Read✓ ") : ""}
                      {entry.authModel === "institutional_or_key" ? text("书目检索需机构接口授权；正文请到原站核对访问权限", "Catalogue search requires API authorization. Check full-text access at the original site.")
                        : entry.authModel === "optional_key" ? text("支持个人 API 密钥", "Personal API key supported") : text("开放免费", "Free Open API")}
                    </div>
                  </div>
                  {api.activateCatalogEntry && <button type="button" className="button" disabled={locked} onClick={() => void mutate(async () => {
                    const activated = await api.activateCatalogEntry!(entry.key);
                    const next = await api.settings();
                    if (!alive.current) return;
                    const current = next.accounts.find(account => account.id === activated.account.id);
                    accept(next, current?.id);
                    setNotice(current ? text(`「${entry.nativeName}」· ${status(current,next.definitions)}`, `${entry.name} · ${status(current,next.definitions)}`)
                      : text("该来源已移除。", "This source was removed."));
                  })}>{text("添加到我的来源", "Add to my sources")}</button>}
                </div>
              ))}
            </div>
          </details>}
        </section>}
        {editing && <form onSubmit={(e) => { e.preventDefault(); void save(); }}><fieldset disabled={locked || archived}><legend>{selected ? text("来源配置", "Source configuration") : text("新来源", "New source")}</legend>
          <div className="rs-fields">{input(text("来源名称", "Source name"), m.label, (label) => editManifest({ ...m, label }), 80)}{input(text("账户名称", "Account name"), draft.accountLabel, (accountLabel) => change({ ...draft, accountLabel }), 80)}</div>
          <details className="rs-advanced" open={advancedOpen} onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}><summary>{text("接口设置", "API settings")}</summary>
          <div className="rs-fields">{input(text("基础地址", "Base address"), m.baseUrl, (baseUrl) => editManifest({ ...m, baseUrl }), 2048)}{input(text("路径", "Path"), m.search.path, (path) => editManifest({ ...m, search: { ...m.search, path } }), 512)}
          </div><p className="rs-hint">{text("基础地址须为 HTTPS。参数值可用 {query}、{page}、{offset}、{pageSize}。", "The base address must use HTTPS. Parameter values can use {query}, {page}, {offset}, {pageSize}.")}</p>
          <fieldset><legend>{text("查询参数", "Query parameters")}</legend>{draft.params.map((p, i) => <div className="rs-param" key={i}>{input(`${text("参数名称", "Parameter name")} ${i + 1}`, p.name, (name) => change({ ...draft, params: draft.params.map((row, index) => index === i ? { ...row, name } : row) }), 64)}{input(`${text("参数值", "Parameter value")} ${i + 1}`, p.value, (value) => change({ ...draft, params: draft.params.map((row, index) => index === i ? { ...row, value } : row) }), 200)}<button type="button" aria-label={`${text("删除参数", "Remove parameter")} ${i + 1}`} onClick={() => change({ ...draft, params: draft.params.filter((_, index) => index !== i) })}>×</button></div>)}<button type="button" disabled={draft.params.length >= 12} onClick={() => change({ ...draft, params: [...draft.params, { name: "", value: "" }] })}>{text("添加参数", "Add parameter")}</button></fieldset>
          <div className="rs-fields"><label>{text("分页方式", "Pagination")}<select value={m.search.pagination.kind} onChange={(e) => { const kind = e.target.value as "page" | "offset" | "none"; editManifest({ ...m, search: { ...m.search, pagination: kind === "page" ? { kind, first: 1 } : { kind }, ...(kind === "none" ? { maxPages: 1 } : {}) } }); }}><option value="none">{text("不分页", "None")}</option><option value="page">{text("页码", "Page")}</option><option value="offset">{text("偏移量", "Offset")}</option></select></label>
            {m.search.pagination.kind === "page" && <label>{text("起始页", "First page")}<select value={m.search.pagination.first} onChange={(e) => editManifest({ ...m, search: { ...m.search, pagination: { kind: "page", first: Number(e.target.value) as 0 | 1 } } })}><option value="0">0</option><option value="1">1</option></select></label>}
            <label>{text("每页条数", "Page size")}<input type="number" min="1" max="25" value={m.search.pageSize} onChange={(e) => editManifest({ ...m, search: { ...m.search, pageSize: Number(e.target.value) } })} /></label><label>{text("最多页数", "Maximum pages")}<input type="number" min="1" max="4" disabled={m.search.pagination.kind === "none"} value={m.search.maxPages} onChange={(e) => editManifest({ ...m, search: { ...m.search, maxPages: Number(e.target.value) } })} /></label>
            {input(text("结果数组指针", "Items pointer"), m.results.items, (items) => editManifest({ ...m, results: { ...m.results, items } }))}
            {input(text("总数指针", "Total pointer"), m.results.total ?? "", (total) => { const results = { ...m.results }; if (total) results.total = total; else delete results.total; editManifest({ ...m, results }); })}
            {(Object.keys(POINTERS) as Array<keyof typeof POINTERS>).map((key) => <Fragment key={key}>{pointer(key, text(POINTERS[key][0], POINTERS[key][1]))}</Fragment>)}
            {input(text("作者数组指针", "Creators pointer"), f.creators?.each ?? "", (each) => { const fields = { ...f }; if (each) fields.creators = { each, join: f.creators?.join ?? ["/name"] }; else delete fields.creators; editManifest({ ...m, results: { ...m.results, fields } }); })}
            {f.creators && input(text("作者姓名指针（逗号分隔）", "Creator name pointers (comma-separated)"), f.creators.join.join(","), (value) => editManifest({ ...m, results: { ...m.results, fields: { ...f, creators: { each: f.creators!.each, join: value.split(",").map((v) => v.trim()) } } } }))}
            <label>{text("认证方式", "Authentication")}<select value={m.search.auth.kind === "none" ? "none" : m.search.auth.header} onChange={(e) => { const header = e.target.value as Exclude<SourceManifestV1["search"]["auth"], { kind: "none" }>["header"] | "none"; editManifest({ ...m, search: { ...m.search, auth: header === "none" ? { kind: "none" } : { kind: "header", header } } }); }}><option value="none">{text("无需密钥", "No key")}</option>{AUTH_HEADERS.map((h) => <option key={h} value={h}>{h === "authorization-bearer" ? text("Bearer 令牌（Authorization 请求头）", "Bearer token (Authorization header)") : text(`${h} 请求头`, `${h} header`)}</option>)}</select></label>
            <label>{text("全文权限", "Full-text permission")}<select value={m.licence.fulltext} onChange={(e) => editManifest({ ...m, licence: { ...m.licence, fulltext: e.target.value as SourceManifestV1["licence"]["fulltext"] } })}><option value="none">{text("无", "None")}</option><option value="link">{text("仅来源链接", "Source link only")}</option><option value="licensed">{text("已获许可", "Licensed")}</option></select></label>
            <label>{text("AI 处理许可", "AI processing permission")}<select value={m.licence.aiProcessing} onChange={(e) => editManifest({ ...m, licence: { ...m.licence, aiProcessing: e.target.value as "allowed" | "forbidden" } })}><option value="forbidden">{text("不允许", "Forbidden")}</option><option value="allowed">{text("允许", "Allowed")}</option></select></label>
          </div></details><div className="rs-actions"><button type="submit" className="button" disabled={locked || archived}>{text("保存", "Save")}</button>
            {composing && <button type="button" className="button" disabled={locked} onClick={() => guarded(() => choose(null))}>{text("取消", "Cancel")}</button>}</div>
        </fieldset></form>}
        {selected && definition && <><section className="rs-section" aria-label={text("账户管理", "Account management")}><h3>{text("账户管理", "Account management")}</h3><p>{status(selected)}</p>
          <div className="rs-actions"><button type="button" disabled={locked || dirty || archived} onClick={() => void mutate(async () => { const a = await api.updateAccount(selected.id, { label: selected.label, enabled: !selected.enabled, revision: selected.revision }); putAccount(a); })}>{selected.enabled ? text("停用", "Disable") : text("启用", "Enable")}</button>
          <button type="button" disabled={locked || dirty} onClick={() => void mutate(async () => { const next = selected.archivedAt ? await api.restoreAccount(selected.id, { revision: selected.revision }) : await api.archiveAccount(selected.id, { revision: selected.revision }); if (alive.current) accept(next, selected.id); })}>{selected.archivedAt ? text("恢复账户", "Restore account") : text("归档账户", "Archive account")}</button>
          <button type="button" disabled={locked || dirty} onClick={() => void mutate(async () => { const next = definition.archivedAt ? await api.restoreDefinition(definition.id, { revision: definition.revision }) : await api.archiveDefinition(definition.id, { revision: definition.revision }); if (alive.current) accept(next, selected.id); })}>{definition.archivedAt ? text("恢复来源", "Restore source") : text("归档来源", "Archive source")}</button>
          <button type="button" disabled={locked || dirty} onClick={exportFile}>{text("导出 JSON", "Export JSON")}</button>
          <button type="button" disabled={locked || archived} onClick={() => guarded(() => addAccountFor(definition, ""))}>{text("添加账户", "Add account")}</button></div>
        </section>{m.search.auth.kind === "header" && <section className="rs-section"><h3>{text("密钥", "API key")}</h3><p>{selected.credentialStatus === "configured" ? text("密钥已保存。", "Key saved.") : selected.credentialStatus === "revoked" ? text("密钥已撤销。", "Key revoked.") : text("需要密钥。", "Key needed.")}</p>
          <label>{text("新 API 密钥", "New API key")}<input type="password" autoComplete="new-password" value={secret} disabled={locked || configDirty || archived || !snapshot?.vaultAvailable} maxLength={8192} onChange={(e) => { cancelTest(); setSecret(e.target.value); }} /></label>
          <div className="rs-actions"><button type="button" disabled={locked || configDirty || archived || !secret || !snapshot?.vaultAvailable} onClick={() => { const value = secret.trim(); void mutate(async () => { const a = await api.replaceCredential(selected.id, { secret: value, revision: selected.revision, credentialRevision: selected.credentialRevision }); putAccount(a); }); }}>{text("保存密钥", "Save key")}</button><button type="button" disabled={locked || configDirty || archived || selected.credentialStatus !== "configured"} onClick={() => void mutate(async () => { const a = await api.revokeCredential(selected.id, { revision: selected.revision, credentialRevision: selected.credentialRevision }); putAccount(a); })}>{text("撤销密钥", "Revoke key")}</button></div></section>}
          <section className="rs-section" aria-label={text("测试来源", "Test source")}><h3>{text("测试来源", "Test source")}</h3><label>{text("测试检索词", "Test query")}<input value={query} maxLength={300} onChange={(e) => { cancelTest(); setQuery(e.target.value); }} /></label><div className="rs-actions"><button type="button" disabled={locked || dirty || archived || !selected.enabled || !query.trim() || testing} onClick={() => void runTest()}>{text("测试", "Test")}</button>{testing && <button type="button" onClick={cancelTest}>{text("取消测试", "Cancel test")}</button>}</div>
          {testing && <p role="status">{text("正在测试…", "Testing…")}</p>}{result?.results.map((r) => <div key={r.accountId}><p role="status">{researchSourceStatusLabel(r.status, language)} · {text("条数", "Count")}: {r.records.length} · {r.durationMs} ms</p><ol>{r.records.slice(0, 3).map((record) => <li key={record.nativeId}><SourceRecordText value={record.title} /> · {record.creators.join(", ")} · {record.date}</li>)}</ol></div>)}
        </section></>}
        <details className="rs-help"><summary>{text("如何连接来源？", "How do I connect a source?")}</summary><ol><li>{text("选择模板，或从数据库的 API 文档填写基础地址、路径和参数。", "Choose a template, or copy the base address, path and parameters from the database API documentation.")}</li><li>{text("字段指针指向 JSON 字段，例如 /items、/title。保存后如需密钥，在密钥栏单独填写。", "Pointers locate JSON fields, such as /items and /title. Save first, then enter a key separately if required.")}</li><li>{text("输入检索词并点击测试；成功后在资料库勾选「同时搜索外部来源」。", "Enter a query and click Test. Then turn on “Also search external sources” in the Library.")}</li></ol></details>
      </main></div>
    </div>
  </dialog>;
}
