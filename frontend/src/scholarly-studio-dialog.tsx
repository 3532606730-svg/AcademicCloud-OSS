import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { McpServerActions } from "./scholarly-mcp-server.tsx";
import { desktopHost } from "./desktop-host.ts";
import { ResearchResult } from "./local-research-result.tsx";
import { LOCAL_RESEARCH_LIMITS, type LocalResearchOutcome } from "@academiccloud/compute-contracts/local-research";
import { useModalDialog } from "./use-modal-dialog.ts";
import { ApiError, type AcademicCloudApi } from "./api.ts";
import type {
  AcademicIntegrityReport, ArgumentClaimRecord, ClassicalTranscriptionRecord, CorpusMatch,
  GlossaryTermRecord, KnowledgeGraphNode, LiteratureRecommendation,
  McpServerConfigRecord, ResearchSkillRecord, ScholarlyLinkRecord, SemanticIndexStats,
} from "./scholarly-v2-api.ts";
import "./scholarly-studio.css";
import { emptyResearchDraft, ResearchTaskList } from "./research-task-list.tsx";
import { AssistantButton } from "./assistant-button.tsx";
import { useAssistantBroker, usePublishAssistantContext } from "./assistant-context.tsx";
import { createPortal } from "react-dom";

export type ScholarlyStudioTab = "deep_research" | "glossary" | "graph" | "tei" | "integrity" | "index";

interface StudioProps {
  api: AcademicCloudApi;
  open: boolean;
  onClose: () => void;
  initialTab?: ScholarlyStudioTab;
  initialProjectId?: string | null;
  zh?: boolean;
}

const emptyDraft = {
  research: emptyResearchDraft, mcpName: "", mcpTarget: "", mcpTools: "",
  termQuery: "", newTerm: "", newTermVariants: "", newTermDef: "", corpusQuery: "",
  trTitle: "", trBase: "", trPunct: "", trLayout: "vertical" as "vertical" | "horizontal", claimText: "",
};
type StudioDraft = typeof emptyDraft;

export function ScholarlyStudioDialog(props: StudioProps) {
  if (!props.open || !props.api.scholarlyV2) return null;
  return createPortal(<OpenStudio key={JSON.stringify([props.initialProjectId, props.initialTab])} {...props} />, document.body);
}

function OpenStudio({ api, onClose, initialTab = "deep_research", initialProjectId, zh = true }: StudioProps) {
  const t = (cn: string, en: string) => (zh ? cn : en);
  const dialogRef = useModalDialog(onClose);
  const [tab, setTab] = useState<ScholarlyStudioTab>(initialTab);
  const [projects, setProjects] = useState<Array<{ id: string; title: string }> | null>(api.manuscripts ? null : []);
  const [selectedId, setSelectedId] = useState(initialProjectId ?? "");
  const [directoryFailed, setDirectoryFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const drafts = useRef(new Map<string, StudioDraft>());
  useEffect(() => {
    if (!api.manuscripts) return;
    let current = true;
    setDirectoryFailed(false);
    void api.manuscripts.listProjects().then(list => {
      if (current) setProjects(list.filter(p => p.status !== "archived"));
    }).catch(() => { if (current) setDirectoryFailed(true); });
    return () => { current = false; };
  }, [api.manuscripts, retry]);
  const assistant=useAssistantBroker();
  const project=projects?.find(p=>p.id===selectedId);
  const projectId=project?.id ?? "";
  // A modal covers the manuscript below it. Never send that manuscript or
  // unsaved terms, transcriptions and arguments as the current project.
  usePublishAssistantContext({module:"research",...(project && {projectId,projectTitle:project.title})},70,!!assistant?.available);
  const missingProject = Boolean(projects && selectedId && !projectId);
  const scope = JSON.stringify([tab, projectId]);
  return <dialog ref={dialogRef} className="studio-shell" aria-label={t("研究工具", "Research tools")} onClick={e => {
    if (e.target !== e.currentTarget) return;
    const box = e.currentTarget.getBoundingClientRect();
    if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) onClose();
  }}>
      <div className="studio-layout" ref={assistant?.available ? assistant.setDialogHost : undefined} data-assistant={assistant?.presentation}>
      <section className="studio-main" inert={assistant?.presentation==="expanded"}>
        <header className="studio-header">
          <label>{t("研究工具", "Research tools")}
            <select value={tab} onChange={e => setTab(e.target.value as ScholarlyStudioTab)}>
              {navItems.map(([id, cn, en]) => <option key={id} value={id}>{t(cn, en)}</option>)}
            </select>
          </label>
          {!!projects?.length && <label>{t("当前研究课题", "Active Project")}
            <select value={missingProject ? selectedId : projectId} onChange={e => setSelectedId(e.target.value)}>
              {missingProject && <option value={selectedId} disabled>{t("请选择课题", "Select a project")}</option>}
              <option value="">{t("整个工作区", "Entire workspace")}</option>
              {projects.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
            </select>
          </label>}
          <AssistantButton zh={zh} className="button button--quiet studio-ask"/>
          <button type="button" className="button button--quiet" onClick={onClose}>{t("关闭", "Close")}</button>
        </header>
        {missingProject ? <p role="status">{t("原课题现已不可用。请重新选择课题。", "The previous project is unavailable. Choose a project to continue.")}</p>
          : projects ? <StudioTabContent key={scope} v2={api.scholarlyV2!} tab={tab} projectId={projectId} zh={zh} scope={scope} drafts={drafts.current} onClose={onClose} />
          : directoryFailed ? <div role="alert">{t("无法加载课题列表。", "Could not load projects.")} <button onClick={() => setRetry(n => n + 1)}>{t("重试", "Retry")}</button></div>
          : <p role="status">{t("正在加载课题…", "Loading projects…")}</p>}
      </section>
      </div>
  </dialog>;
}

const navItems: Array<[ScholarlyStudioTab, string, string]> = [
  ["deep_research", "专题检索与技能", "Saved searches and skills"],
  ["glossary", "术语库与语料库", "Glossary & Corpus"],
  ["graph", "知识图谱与引文网络", "Graph & Citations"],
  ["tei", "古籍录文与 TEI XML", "Classical TEI"],
  ["integrity", "论证、诚信与成果包", "Arguments & Bundles"],
  ["index", "检索索引与采集插件", "Search Index & Clipper"],
];

function StudioTabContent({ v2, tab, projectId, zh, scope, drafts, onClose }: {
  v2: NonNullable<AcademicCloudApi["scholarlyV2"]>; tab: ScholarlyStudioTab; projectId: string; zh: boolean;
  scope: string; drafts: Map<string, StudioDraft>; onClose: () => void;
}) {
  const t = (cn: string, en: string) => (zh ? cn : en);
  const active = useRef(false), loadNumber = useRef(0), searchNumber = useRef(0);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; loadNumber.current++; searchNumber.current++; };
  }, []);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState(() => drafts.get(scope) ?? emptyDraft);
  const { research, mcpName, mcpTarget, mcpTools, termQuery, newTerm, newTermVariants,
    newTermDef, corpusQuery, trTitle, trBase, trPunct, trLayout, claimText } = draft;
  const [writingEdition, setWritingEdition] = useState(() => !!(trTitle || trBase || trPunct));
  const editionInput = useRef<HTMLInputElement>(null);

  function updateDraft(fields: Partial<StudioDraft>) {
    const next = { ...(drafts.get(scope) ?? emptyDraft), ...fields };
    drafts.set(scope, next);
    setDraft(next);
  }

  function clearSubmittedFields(...fields: (keyof StudioDraft)[]) {
    const latest = drafts.get(scope) ?? emptyDraft;
    if (fields.every(field => latest[field] === draft[field])) {
      updateDraft(Object.fromEntries(fields.map(field => [field, emptyDraft[field]])));
    }
  }

  // State per tab
  const [skills, setSkills] = useState<ResearchSkillRecord[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerConfigRecord[]>([]);

  const [terms, setTerms] = useState<GlossaryTermRecord[]>([]);
  const [corpusMatches, setCorpusMatches] = useState<CorpusMatch[]>([]);
  const [corpusState, setCorpusState] = useState<"idle" | "searching" | "complete">("idle");

  const [graphNodes, setGraphNodes] = useState<KnowledgeGraphNode[]>([]);
  const [graphEdges, setGraphEdges] = useState<ScholarlyLinkRecord[]>([]);
  const [citeTop, setCiteTop] = useState<Array<{ key: string; title: string; citations: number }>>([]);
  const [recs, setRecs] = useState<LiteratureRecommendation[]>([]);

  const [transcriptions, setTranscriptions] = useState<ClassicalTranscriptionRecord[]>([]);
  const runtime = desktopHost()?.localResearch;
  const [pair, setPair] = useState(["", ""]);
  const [comparison, setComparison] = useState<LocalResearchOutcome | null>(null);
  const running = useRef<string | null>(null);
  useLayoutEffect(() => () => {
    if (running.current) void runtime?.cancel(running.current).catch(() => undefined);
    running.current = null;
  }, [runtime]);
  const [inspectedXml, setInspectedXml] = useState<{ id: string; xml: string } | null>(null);
  const broker=useAssistantBroker();
  const reader=broker?.context;
  const page=broker?.readerPage;
  const readerPage = page?.pageReady && page.resourceId && page.sourceId && page.page
    ? {fileId:page.resourceId,sourceId:page.sourceId,physicalPage:page.page} : null;
  const [attachedPage, setAttachedPage] = useState<{page: NonNullable<typeof readerPage>; title: string} | null>(null);
  const referencePage = attachedPage?.page ?? readerPage;
  const referenceTitle = attachedPage?.title ?? page?.title ?? "";

  const [claims, setClaims] = useState<ArgumentClaimRecord[]>([]);
  const [integrity, setIntegrity] = useState<AcademicIntegrityReport | null>(null);
  const [semStats, setSemStats] = useState<SemanticIndexStats | null>(null);
  const appliedQuery = useRef("");
  const saving = useRef(false);

  async function loadTab() {
    if (!active.current) return;
    const request = ++loadNumber.current;
    const current = () => active.current && request === loadNumber.current;
    setError("");
    try {
      if (tab === "deep_research") {
        const [s, m] = await Promise.all([v2.listSkills(), v2.listMcpServers()]);
        if (!current()) return;
        setSkills(s); setMcpServers(m);
      } else if (tab === "glossary") {
        const query = appliedQuery.current;
        const rows = await v2.listGlossary({ ...(projectId ? { projectId } : {}), ...(query ? { query } : {}) });
        if (current()) setTerms(rows);
      } else if (tab === "graph") {
        const [g, cn, rec] = await Promise.all([v2.getKnowledgeGraph(projectId || undefined),
          projectId ? v2.getCitationNetwork(projectId) : null, projectId ? v2.getRecommendations(projectId) : null]);
        if (!current()) return;
        setGraphNodes(g.nodes); setGraphEdges(g.edges);
        setCiteTop(cn?.historiography.topCited ?? []); setRecs(rec?.recommendations ?? []);
      } else if (tab === "tei") {
        const rows = await v2.listTranscriptions(projectId || undefined);
        if (current()) { setTranscriptions(rows); setComparison(null); }
      } else if (tab === "integrity" && projectId) {
        const [argRes, rep] = await Promise.all([v2.listArguments(projectId), v2.runIntegrityCheck(projectId)]);
        if (!current()) return;
        setClaims(argRes.claims); setIntegrity(rep);
      } else if (tab === "index") {
        const stats = await v2.semanticStats();
        if (current()) setSemStats(stats);
      }
    } catch {
      if (current()) setError(t("加载研究数据失败，请重试。", "Could not load scholarly data."));
    }
  }

  useEffect(() => { void loadTab(); }, [v2]);

  async function perform<T>(operation: () => Promise<T>, onSuccess: (result: T) => void, failure: string, refresh = true) {
    if (!active.current || saving.current) return;
    saving.current = true;
    setBusy(true); setError(""); setNotice("");
    try {
      const result = await operation();
      if (!active.current) return;
      onSuccess(result);
      if (refresh) await loadTab();
    } catch { if (active.current) setError(failure); }
    finally {
      saving.current = false;
      if (active.current) setBusy(false);
    }
  }

  function importEdition(file: File) {
    void perform(async () => {
      if (file.size > 2 * 1024 * 1024) throw new Error("invalid_input");
      const xml = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
      if (!active.current || xml.length > 524288) throw new Error("invalid_input");
      return v2.importTeiXml(xml, projectId || null);
    }, edition => setNotice(t(`已导入《${edition.title}》。`, `Imported ${edition.title}.`)),
    t("无法导入。请选择 UTF-8 编码的 TEI P5 文档，并检查文件大小和当前课题。", "Import failed. Check the UTF-8 TEI P5 file, its size and the active project."));
  }

  async function readEdition(id: string) {
    try {
      return await v2.getTranscription(id);
    } catch (error) {
      if (active.current && error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        setTranscriptions(rows => rows.filter(row => row.id !== id));
        setComparison(null);
        setInspectedXml(null);
      }
      throw error;
    }
  }

  async function checkedEdition(row: ClassicalTranscriptionRecord) {
    const current = await readEdition(row.id);
    if (!active.current || current.id !== row.id || current.projectId !== row.projectId || current.revision !== row.revision
      || current.fileId !== row.fileId || current.sourceId !== row.sourceId || current.physicalPage !== row.physicalPage
      || current.sourceTitle !== row.sourceTitle) {
      if (active.current) { setComparison(null); void loadTab(); }
      throw new Error("edition_changed");
    }
    return current;
  }

  const selected = pair.map(id => transcriptions.find(row => row.id === id));
  const editionText = (row: ClassicalTranscriptionRecord) => row.baseText.trim() ? row.baseText : row.punctuatedText;
  const originalName = (row: ClassicalTranscriptionRecord) => row.sourceTitle?.trim() || "";
  const editionLabel = (row: ClassicalTranscriptionRecord) => {
    const name = originalName(row);
    return name && name.replace(/\.pdf$/iu, "") !== row.title.trim() ? `${row.title} · ${name}` : row.title;
  };
  const tooLong = selected.some(row => row && editionText(row).length > LOCAL_RESEARCH_LIMITS.witnessTextChars);
  function compareEditions() {
    const [base, witness] = selected;
    if (!runtime || !base || !witness || base.id === witness.id || tooLong) return;
    setComparison(null);
    void perform(async () => {
      const verify = () => Promise.all([checkedEdition(base), checkedEdition(witness)]);
      const [a, b] = await verify();
      const id = crypto.randomUUID();
      running.current = id;
      try {
        const result = await runtime.execute(id, { operation: "collation", input: {
          base: { label: a.id, text: editionText(a) }, witnesses: [{ label: b.id, text: editionText(b) }],
          ignorePunctuation: true, foldVariants: false,
        } });
        if (running.current !== id || !active.current) throw new Error("cancelled");
        await verify();
        return result;
      } finally { running.current = null; }
    }, setComparison, t("对勘失败，请核对录文版本和读取权限。", "Comparison failed. Check revisions and access."), false);
  }

  function openEdition(row: ClassicalTranscriptionRecord) {
    if ([...drafts.values()].some(d => d.trTitle || d.trBase || d.trPunct)) {
      setError(t("请先保存或清空未提交的录文，再打开原页。", "Save or clear pending transcriptions before opening the page."));
      return;
    }
    void perform(() => checkedEdition(row), ({ fileId, sourceId, physicalPage }) => {
      if (fileId && sourceId && physicalPage && reader?.openSource) {
        reader.openSource(fileId, sourceId, physicalPage);
        onClose();
      }
    }, t("原页不可用，请核对录文版本和读取权限。", "Source page unavailable. Check revision and access."), false);
  }

  function exportEdition(id: string) {
    void perform(() => readEdition(id), edition => {
      const url = URL.createObjectURL(new Blob([edition.teiXml], { type: "application/tei+xml;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = (edition.title.replace(/[<>:"/\\|?*]/gu, "_").trim().slice(0, 100) || "edition") + ".tei.xml";
      try { link.click(); } finally { window.setTimeout(() => URL.revokeObjectURL(url), 1000); }
    }, t("无法读取这份录文的当前版本。", "Could not read the current edition."), false);
  }

  function downloadBundle() {
    if (!projectId) return;
    void perform(() => v2.buildDeliverableBundle(projectId), out => {
      const bytes = Uint8Array.from(atob(out.zipBase64), (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/zip" }));
      const a = document.createElement("a");
      try { a.href = url; a.download = out.filename; a.click(); }
      finally { URL.revokeObjectURL(url); }
      setNotice(t(`已导出研究成果包：${out.filename}（SHA-256: ${out.sha256.slice(0, 12)}…）`, `Exported bundle ${out.filename}`));
    }, t("成果包导出失败。", "Bundle export failed."), false);
  }

  async function searchCorpus() {
    const request = ++searchNumber.current, query = corpusQuery.trim();
    setError(""); setCorpusMatches([]);
    setCorpusState(query ? "searching" : "idle");
    if (!query) return;
    const current = () => active.current && request === searchNumber.current;
    try {
      const matches = await v2.searchCorpus(query, projectId ? { projectId } : {});
      if (current()) { setCorpusMatches(matches); setCorpusState("complete"); }
    } catch {
      if (current()) { setCorpusState("idle"); setError(t("语料检索失败。", "Corpus search failed.")); }
    }
  }

  return (
          <div className="studio-body">
            {notice && <p className="studio-notice" role="status">{notice}</p>}
            {error && <p className="studio-error" role="alert">{error}</p>}

            {tab === "deep_research" && (
              <>
                <div className="studio-section">
                  <h3>{t("研究资料检索与核查", "Search and review research materials")}</h3>
                  <ResearchTaskList v2={v2} projectId={projectId || undefined} zh={zh} draft={research} onClose={onClose}
                    onDraft={next => next === emptyResearchDraft ? clearSubmittedFields("research") : updateDraft({ research: next })}/>
                </div>

                <div className="studio-section">
                  <h3>{t("可复用研究技能（Research Skills）", "Reusable Research Skills")} ({skills.length})</h3>
                  <div className="studio-list">
                    {skills.map((s) => (
                      <div key={s.id} className="studio-row">
                        <div>
                          <div className="studio-row-title">{s.title} <span className="studio-pill">/{s.slug}</span></div>
                          <div className="studio-row-body">{s.description}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="studio-section">
                  <h3>{t("MCP 工具服务接入", "MCP Server Integrations")} ({mcpServers.length})</h3>
                  {!desktopHost()?.localCore && <p>{t("请在桌面应用中连接工具服务。", "Open the desktop app to connect a tool service.")}</p>}
                  {desktopHost()?.localCore && <form className="studio-form" onSubmit={async (e) => {
                    e.preventDefault();
                    if (!mcpName.trim() || !mcpTarget.trim()) return;
                    await perform(() => v2.upsertMcpServer({ name: mcpName.trim(), transport: "http", endpointOrCommand: mcpTarget.trim(), allowedTools:mcpTools.split(",").map(tool=>tool.trim()).filter(Boolean), enabled: true, approvalPolicy: "always_ask" }), () => {
                      clearSubmittedFields("mcpName", "mcpTarget", "mcpTools"); setNotice(t("已保存连接。查询或调用前会请求确认。", "Connection saved. The desktop app will ask before each request."));
                    }, t("无法保存，请核对 HTTP 服务地址和工具名。", "Could not save. Check the endpoint and tool names."));
                  }}>
                    <input placeholder={t("服务名称", "Server name")} value={mcpName} onChange={(e) => updateDraft({ mcpName: e.target.value })} />
                    <input aria-label={t("服务地址", "Endpoint")} placeholder="https://…/mcp · http://127.0.0.1:…/mcp" style={{flex:1,minWidth:200}} value={mcpTarget} onChange={e=>updateDraft({mcpTarget:e.target.value})}/>
                    <input aria-label={t("允许调用的工具", "Allowed tools")} placeholder={t("工具名用逗号分隔；留空仅可查询", "Tool names separated by commas; empty allows discovery only")} value={mcpTools} onChange={e=>updateDraft({mcpTools:e.target.value})}/>
                    <button type="submit" disabled={busy} className="button">{t("保存并启用连接", "Save and enable")}</button>
                  </form>}
                  <div className="studio-list">
                    {mcpServers.map((s) => (
                      <McpServerActions key={s.id + s.updatedAt} server={s} v2={v2} zh={zh} desktop={!!desktopHost()?.localCore} busy={busy}
                        toggle={() => void perform(() => v2.upsertMcpServer({name:s.name, transport:"http", endpointOrCommand:s.endpointOrCommand,
                          allowedTools:[...s.allowedTools], enabled:!s.enabled, approvalPolicy:"always_ask"}), () => {}, t("无法更新连接。","Could not update the connection."))}
                        remove={() => void perform(() => v2.deleteMcpServer(s.id), () => {}, t("移除服务失败。", "Could not remove server."))}/>
                    ))}
                  </div>
                </div>
              </>
            )}

            {tab === "glossary" && (
              <>
                <div className="studio-section">
                  <h3>{t("个人学术术语库（支持简繁异体折叠）", "Personal Scholarly Glossary")}</h3>
                  <form className="studio-form" onSubmit={async (e) => {
                    e.preventDefault();
                    if (!newTerm.trim()) return;
                    await perform(() => v2.createGlossaryTerm({ ...(projectId ? { projectId } : {}), term: newTerm.trim(), variants: newTermVariants.split(/[,，]/).map((s) => s.trim()).filter(Boolean), definition: newTermDef.trim() }), () => {
                      clearSubmittedFields("newTerm", "newTermVariants", "newTermDef"); setNotice(t("术语已入库。", "Term saved."));
                    }, t("术语保存失败。", "Could not save term."));
                  }}>
                    <input placeholder={t("术语词头（如：漕運）", "Term")} value={newTerm} onChange={(e) => updateDraft({ newTerm: e.target.value })} />
                    <input placeholder={t("异写/译名（逗号分隔）", "Variants (comma-separated)")} value={newTermVariants} onChange={(e) => updateDraft({ newTermVariants: e.target.value })} />
                    <input style={{ flex: 1, minWidth: 180 }} placeholder={t("学术释义与用法", "Definition & usage")} value={newTermDef} onChange={(e) => updateDraft({ newTermDef: e.target.value })} />
                    <button type="submit" className="button button--primary" disabled={busy}>{t("添加术语", "Add Term")}</button>
                  </form>
                  <div className="studio-form">
                    <input style={{ flex: 1 }} placeholder={t("按词头、异体或释义筛选…", "Filter glossary…")} value={termQuery} onChange={(e) => updateDraft({ termQuery: e.target.value })} />
                    <button type="button" className="button" onClick={() => { appliedQuery.current = termQuery.trim(); void loadTab(); }}>{t("筛选", "Filter")}</button>
                  </div>
                  <div className="studio-list">
                    {terms.map((item) => (
                      <div key={item.id} className="studio-row">
                        <div><div className="studio-row-title">{item.term} {item.variants.length > 0 && <span className="studio-pill">{item.variants.join(" / ")}</span>}</div><div className="studio-row-body">{item.definition}</div></div>
                        <button type="button" className="button button--quiet" disabled={busy} onClick={() => void perform(() => v2.archiveGlossaryTerm(item.id), () => {}, t("术语归档失败。", "Could not archive term."))}>{t("归档", "Archive")}</button>
                      </div>
                    ))}
                  </div>
                </div>
                <div className="studio-section">
                  <h3>{t("多语种与古籍平行语料库检索", "Multilingual & Classical Corpus Search")}</h3>
                  <form className="studio-form" onSubmit={e => { e.preventDefault(); void searchCorpus(); }}>
                    <input type="search" style={{ flex: 1 }} placeholder={t("输入关键词检索录文、双语译文与证据卡…", "Search transcriptions, translations & primary evidence…")} value={corpusQuery} onChange={(e) => {
                      searchNumber.current++; setCorpusMatches([]); setCorpusState("idle"); setError(""); updateDraft({ corpusQuery: e.target.value });
                    }} />
                    <button type="submit" className="button">{t("检索语料", "Search Corpus")}</button>
                  </form>
                  <div className="studio-list">
                    {corpusState === "searching" && <p role="status">{t("正在检索语料…", "Searching the corpus…")}</p>}
                    {corpusState === "complete" && !corpusMatches.length && <p role="status">{t("当前范围内没有匹配的录文、译文或证据卡。", "No matching transcriptions, translations or evidence cards in this scope.")}</p>}
                    {corpusMatches.map((m) => (
                      <div key={`${m.kind}:${m.id}`} className="studio-row">
                        <div>
                          <div className="studio-row-title">{m.title} <span className="studio-pill">{m.kind === "transcription" ? t("录文", "Transcription") : m.kind === "translation" ? t("译文", "Translation") : t("证据卡", "Evidence card")}</span></div>
                          <div className="studio-row-body">{m.snippet}</div>
                          {m.parallelText && <div className="studio-row-meta" style={{ marginTop: 4 }}>{t("平行文本：", "Parallel: ")}{m.parallelText}</div>}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )}

            {tab === "graph" && (
              <>
                <div className="studio-section">
                  <h3>{t("双向链接与学术知识图谱", "Bi-Directional Links & Knowledge Graph")} ({graphNodes.length} {t("节点", "nodes")} · {graphEdges.length} {t("关联", "links")})</h3>
                  <div className="studio-list">
                    {graphNodes.slice(0, 15).map((n) => (
                      <div key={n.key} className="studio-row">
                        <div><span className="studio-row-title">{n.label}</span> <span className="studio-pill">{n.kind}</span></div>
                        <span className="studio-row-meta">{t(`关联度 ${n.degree}`, `Degree ${n.degree}`)}</span>
                      </div>
                    ))}
                    {graphNodes.length === 0 && <p className="studio-row-meta">{t("暂无链接。可请 AI 助手关联文献、证据卡、术语和文稿。", "No links yet. Ask the AI assistant to connect sources, evidence, glossary terms, and manuscripts.")}</p>}
                  </div>
                </div>
                <div className="studio-section">
                  <h3>{t("引用关系网络与高引核心文献", "Citation Network & Core Historiography")}</h3>
                  <div className="studio-list">
                    {citeTop.map((c) => <div key={c.key} className="studio-row"><span className="studio-row-title">{c.title}</span><span className="studio-pill">{c.citations} {t("次引用", "cites")}</span></div>)}
                  </div>
                </div>
                <div className="studio-section">
                  <h3>{t("与课题用词相近的馆藏", "Holdings with related terms")}</h3>
                  <div className="studio-list">
                    {recs.map((r) => (
                      <div key={r.fileId} className="studio-row">
                        <div><div className="studio-row-title">{r.title} <span className="studio-pill studio-pill--ok">{(r.score * 100).toFixed(0)}%</span></div><div className="studio-row-body">{r.reasons[0]}</div></div>
                      </div>
                    ))}
                    {recs.length === 0 && <p className="studio-row-meta">{t("暂无匹配馆藏。可在「检索索引与采集插件」中更新索引。", "No matching holdings. You can update the index in Search Index & Clipper.")}</p>}
                  </div>
                </div>
              </>
            )}

            {tab === "tei" && (
              <div className="studio-section">
                <div className="studio-form">
                  <button type="button" className="button" disabled={busy} onClick={() => editionInput.current?.click()}>{t("导入 TEI XML", "Import TEI XML")}</button>
                  <input ref={editionInput} type="file" hidden aria-label={t("导入 TEI XML", "Import TEI XML")} accept=".xml,.tei,application/tei+xml,application/xml,text/xml" disabled={busy} onChange={e => {
                    const file = e.currentTarget.files?.[0];
                    e.currentTarget.value = "";
                    if (file) importEdition(file);
                  }} />
                  <button type="button" className="button button--quiet" aria-expanded={writingEdition} aria-controls="studio-new-edition" onClick={() => setWritingEdition(open => !open)}>{t("新建录文", "New transcription")}</button>
                </div>
                {writingEdition && <form id="studio-new-edition" className="studio-form" onSubmit={async (e) => {
                  e.preventDefault();
                  if (!trTitle.trim()) return;
                  await perform(() => v2.createTranscription({ ...(projectId ? { projectId } : {}), ...attachedPage?.page, title: trTitle.trim(), baseText: trBase, punctuatedText: trPunct, layoutDirection: trLayout, status: "draft" }), () => {
                    setAttachedPage(null);
                    clearSubmittedFields("trTitle", "trBase", "trPunct"); setNotice(t("录文已保存。", "Transcription saved."));
                  }, attachedPage ? t("无法保存。请确认当前版本的原件仍有阅读权限，离线时需先缓存原件。", "Could not save. Check access to this version and cache the original before working offline.") : t("录文保存失败。", "Could not save transcription."));
                }}>
                  <input style={{ flex: 1 }} placeholder={t("篇目题名（如：《元史·食货志》海运条）", "Transcription title")} value={trTitle} onChange={(e) => updateDraft({ trTitle: e.target.value })} />
                  {referencePage && <label><input type="checkbox" checked={!!attachedPage} onChange={e => setAttachedPage(e.target.checked && readerPage ? {page:readerPage,title:referenceTitle} : null)} />
                    {t(`关联阅读页 · ${referenceTitle} · 第 ${referencePage.physicalPage} 页`, `Link reader page · ${referenceTitle} · p. ${referencePage.physicalPage}`)}</label>}
                  {attachedPage && desktopHost()?.originals && <small>{t("保存时会核对原件，必要时下载到本机。", "Saving checks the original and downloads it to this device if needed.")}</small>}
                  <select value={trLayout} onChange={(e) => updateDraft({ trLayout: e.target.value as "vertical" | "horizontal" })}><option value="vertical">{t("直排古籍版式", "Vertical")}</option><option value="horizontal">{t("横排现代版式", "Horizontal")}</option></select>
                  <textarea placeholder={t("原始底本录文（无标点）…", "Base diplomatic transcription…")} value={trBase} onChange={(e) => updateDraft({ trBase: e.target.value })} />
                  <textarea placeholder={t("句读标点校订稿…", "Punctuated scholarly edition…")} value={trPunct} onChange={(e) => updateDraft({ trPunct: e.target.value })} />
                  <button type="submit" className="button button--primary" disabled={busy || !trTitle.trim()}>{t("保存录文", "Save transcription")}</button>
                </form>}
                {runtime && transcriptions.length > 1 && <div className="studio-section" style={{ overflowWrap: "anywhere" }}>
                  <div className="studio-form">
                    {pair.map((_, index) => <select key={index} disabled={busy} style={{ maxWidth: "100%" }}
                      aria-label={index ? t("校本", "Witness") : t("底本", "Base")} value={selected[index]?.id ?? ""}
                      onChange={event => {
                        setPair(pair.map((old, i) => i === index ? event.target.value : old));
                        setComparison(null);
                      }}>
                      <option value="">{index ? t("选择校本", "Choose witness") : t("选择底本", "Choose base")}</option>
                      {transcriptions.map((row, n) => <option key={row.id} value={row.id} disabled={row.id === pair[1 - index] || !editionText(row).trim()}>
                        {n + 1}. {editionLabel(row)}{row.physicalPage ? t(` · 第 ${row.physicalPage} 页`, ` · p. ${row.physicalPage}`) : ""}
                      </option>)}
                    </select>)}
                    <button type="button" className="button" disabled={busy || tooLong || !selected.every(Boolean)} onClick={compareEditions}>{t("对勘录文", "Compare transcriptions")}</button>
                  </div>
                  <small>{tooLong ? t("录文过长，请选较短的篇目。", "Select shorter transcriptions.")
                    : t("优先比较底本录文，缺失时使用句读稿。忽略标点，保留繁简异体差异。", "Uses diplomatic text or, if absent, punctuated text. Ignores punctuation and preserves Han variants.")}</small>
                  {comparison?.ok && reader?.openSource && <div className="studio-form">
                    {selected.map((row, index) => row?.fileId && row.sourceId && !!row.physicalPage &&
                      <button key={row.id} type="button" className="button button--quiet" disabled={busy} onClick={() => openEdition(row)}>
                        {index ? t("校本", "Witness") : t("底本", "Base")}{t(`原件 · 第 ${row.physicalPage} 页`, ` original · p. ${row.physicalPage}`)}{originalName(row) && ` · ${originalName(row)}`}
                      </button>)}
                  </div>}
                  {comparison && <ResearchResult answer={comparison} zh={zh} />}
                </div>}
                <div className="studio-list">
                  {transcriptions.map((tr) => (
                    <div key={tr.id} className="studio-row" style={{ flexDirection: "column" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", width: "100%" }}>
                        <span className="studio-row-title">{editionLabel(tr)} <span className="studio-pill">{tr.status === "draft" ? t("草稿", "Draft") : tr.status === "verified" ? t("已核定", "Verified") : t("已校对", "Proofread")}</span></span>
                        <span className="studio-row-meta">{tr.layoutDirection === "vertical" ? t("直排", "Vertical") : t("横排", "Horizontal")}</span>
                      </div>
                      {(tr.punctuatedText || tr.baseText) && <div role="region" aria-label={t("录文正文", "Transcription text")} tabIndex={0} className={tr.layoutDirection === "vertical" ? "studio-vertical-preview" : "studio-text-preview"}>{tr.punctuatedText || tr.baseText}</div>}
                      {!!tr.collationNotes.length && <details><summary>{t(`异读（${tr.collationNotes.length}）`, `Variant readings (${tr.collationNotes.length})`)}</summary>
                        <ul>{tr.collationNotes.map((entry, i) => <li key={i}><b>{entry.lemma || t("空", "∅")}</b> → {entry.reading || t("无此字", "omitted")} {entry.witness}
                          {entry.startLine && <small className="studio-line-reference"> {t("起行", "Line")} {[entry.startLine.edition, entry.startLine.label].filter(Boolean).join(" ")}</small>} {entry.note}</li>)}</ul>
                      </details>}
                      {reader?.openSource && tr.fileId && tr.sourceId && !!tr.physicalPage && <button type="button" className="button button--quiet" disabled={busy}
                        onClick={() => openEdition(tr)}>{t(`打开原件第 ${tr.physicalPage} 页`, `Open original at p. ${tr.physicalPage}`)}</button>}
                      <button type="button" className="button button--quiet" disabled={busy} onClick={() => exportEdition(tr.id)}>{t("导出 TEI XML", "Export TEI XML")}</button>
                      <button type="button" className="button button--quiet" disabled={busy} aria-expanded={inspectedXml?.id === tr.id} onClick={() => {
                        if (inspectedXml?.id === tr.id) { setInspectedXml(null); return; }
                        void perform(() => readEdition(tr.id), edition => setInspectedXml({ id: edition.id, xml: edition.teiXml }),
                          t("无法读取这份录文的当前版本。", "Could not read the current edition."), false);
                      }}>{t("查看标准 TEI P5 XML", "Inspect TEI P5 XML")}</button>
                      {inspectedXml?.id === tr.id && <pre className="studio-code">{inspectedXml.xml}</pre>}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {tab === "integrity" && (
              <>
                <div className="studio-section">
                  <h3>{t("学术诚信核查与数字出版成果包", "Academic Integrity Audit & Deliverable Bundle")}</h3>
                  <div className="studio-form">
                    <button type="button" className="button button--primary" disabled={busy || !projectId} onClick={() => void loadTab()}>{t("重新核查诚信", "Re-run Integrity Check")}</button>
                    <button type="button" className="button" disabled={busy || !projectId} onClick={() => void downloadBundle()}>{t("导出完整研究成果包 (.zip)", "Export Research Bundle (.zip)")}</button>
                  </div>
                  {integrity && (
                    <div className="studio-row" style={{ flexDirection: "column" }}>
                      <div className="studio-row-title">{t(`学术规范评分：${integrity.score}/100`, `Integrity Score: ${integrity.score}/100`)} <span className={`studio-pill ${integrity.summary.errors > 0 ? "studio-pill--err" : "studio-pill--ok"}`}>{t(`错误 ${integrity.summary.errors} · 警告 ${integrity.summary.warnings} · 已核脚注 ${integrity.summary.verifiedFootnotes}/${integrity.summary.totalFootnotes}`, `Errors ${integrity.summary.errors} · Warnings ${integrity.summary.warnings}`)}</span></div>
                      <div className="studio-row-meta">{integrity.disclosure}</div>
                      {integrity.findings.map((f, i) => (
                        <div key={i} className="studio-row-body">• [{f.severity}] {f.message} — {f.suggestion}</div>
                      ))}
                    </div>
                  )}
                </div>
                <div className="studio-section">
                  <h3>{t("论证与反证矩阵", "Argument & Counter-Evidence Matrix")} ({claims.length})</h3>
                  <form className="studio-form" onSubmit={async (e) => {
                    e.preventDefault();
                    if (!projectId || !claimText.trim()) return;
                    await perform(() => v2.createArgument(projectId, { claimText: claimText.trim(), claimKind: "sub_claim", status: "draft" }), () => {
                      clearSubmittedFields("claimText"); setNotice(t("论点已登记。", "Claim recorded."));
                    }, t("论点登记失败。", "Could not record claim."));
                  }}>
                    <input style={{ flex: 1 }} placeholder={t("登记核心论点或假说…", "Record a thesis or sub-claim…")} value={claimText} onChange={(e) => updateDraft({ claimText: e.target.value })} />
                    <button type="submit" disabled={busy} className="button">{t("登记论点", "Add Claim")}</button>
                  </form>
                  <div className="studio-list">
                    {claims.map((c) => (
                      <div key={c.id} className="studio-row">
                        <div>
                          <div className="studio-row-title">{c.claimText} <span className={`studio-pill ${c.counterEvidenceIds.length > 0 ? "studio-pill--warn" : ""}`}>{c.status}</span></div>
                          <div className="studio-row-meta">{t(`支撑证据 ${c.supportingEvidenceIds.length} · 反证 ${c.counterEvidenceIds.length}`, `Support ${c.supportingEvidenceIds.length} · Counter ${c.counterEvidenceIds.length}`)}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )}

            {tab === "index" && (
              <>
                <div className="studio-section">
                  <h3>{t("本地词形检索索引", "Local term similarity index")}</h3>
                  {semStats && (
                    <div className="studio-row">
                      <div>
                        <div className="studio-row-title">{t(`已索引 ${semStats.indexedCount} 条研究记录`, `${semStats.indexedCount} Indexed Scholarly Entities`)}</div>
                        <div className="studio-row-meta">{t(`馆藏 ${semStats.countsByType.library_holding} · 笔记 ${semStats.countsByType.page_note} · 证据 ${semStats.countsByType.evidence_card} · 记忆 ${semStats.countsByType.project_memory} · 文稿 ${semStats.countsByType.manuscript} · 译文 ${semStats.countsByType.translation}`, `Holdings ${semStats.countsByType.library_holding} · Notes ${semStats.countsByType.page_note} · Evidence ${semStats.countsByType.evidence_card} · Memories ${semStats.countsByType.project_memory} · Manuscripts ${semStats.countsByType.manuscript} · Translations ${semStats.countsByType.translation}`)}</div>
                      </div>
                      <button type="button" className="button button--primary" disabled={busy} onClick={async () => {
                        await perform(() => v2.rebuildSemanticIndex(), stats => {
                          setSemStats(stats); setNotice(t("本地检索索引已更新。", "Local search index updated."));
                        }, t("检索索引更新失败。", "Could not rebuild index."), false);
                      }}>{t("重建检索索引", "Rebuild Index")}</button>
                    </div>
                  )}
                </div>
                <div className="studio-section">
                  <h3>{t("浏览器文献采集扩展（Edge / Chrome Manifest V3）", "Browser Literature Clipper Extension")}</h3>
                  <div className="studio-row" style={{ flexDirection: "column" }}>
                    <div className="studio-row-body">{t("在浏览器中用采集扩展保存书目文件，再打开目标课题的「书目导入」，选择文件并确认导入。选区摘录随书目保存为来源笔记。", "Save a reference file with the browser clipper, then choose it in your project’s Bibliography Import and confirm. The selected excerpt is saved in the source note.")}</div>
                  </div>
                </div>
              </>
            )}
          </div>
  );
}
