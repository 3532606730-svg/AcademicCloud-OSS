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
import { lastWritingProject } from "./bibliography-project-target.tsx";

export type ScholarlyStudioTab = "deep_research" | "glossary" | "graph" | "tei" | "integrity" | "index";

interface StudioProps {
  api: AcademicCloudApi;
  open: boolean;
  onClose: () => void;
  initialTab?: ScholarlyStudioTab;
  initialProjectId?: string | null;
  onOpenManuscript?: ((projectId: string, manuscriptId: string) => void) | undefined;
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

function OpenStudio({ api, onClose, initialTab = "deep_research", initialProjectId, onOpenManuscript, zh = true }: StudioProps) {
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
      if (!current) return;
      const open = list.filter(p => p.status !== "archived");
      setProjects(open);
      // The check is about one project: begin with the one being written.
      const recent = initialTab === "integrity" && !initialProjectId ? lastWritingProject() : null;
      if (recent && open.some(p => p.id === recent)) setSelectedId(recent);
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
          <div className="studio-title">
            <select aria-label={t("研究工具", "Research tools")} value={tab} onChange={e => setTab(e.target.value as ScholarlyStudioTab)}>
              {navItems.map(([id, cn, en]) => <option key={id} value={id}>{t(cn, en)}</option>)}
            </select>
            <p>{t(...purposes[tab])}</p>
          </div>
          <AssistantButton zh={zh} className="button button--quiet studio-ask"/>
          <button type="button" className="button button--quiet" onClick={onClose}>{t("关闭", "Close")}</button>
          {!!projects?.length && <label className="studio-scope"><span>{t("课题", "Active Project")}</span>
            <select value={missingProject ? selectedId : projectId} onChange={e => setSelectedId(e.target.value)}>
              {missingProject && <option value={selectedId} disabled>{t("请选择课题", "Select a project")}</option>}
              <option value="">{t("不限课题", "Entire workspace")}</option>
              {projects.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
            </select>
          </label>}
        </header>
        {missingProject ? <p className="studio-empty" role="status">{t("原课题现已不可用。请重新选择课题。", "The previous project is unavailable. Choose a project to continue.")}</p>
          : projects ? <StudioTabContent key={scope} v2={api.scholarlyV2!} tab={tab} projectId={projectId} projects={projects} onProject={setSelectedId} zh={zh} scope={scope} drafts={drafts.current} onClose={onClose}
              openManuscript={onOpenManuscript && projectId ? id => { onClose(); onOpenManuscript(projectId, id); } : undefined} />
          : directoryFailed ? <div className="studio-body" role="alert"><p>{t("无法加载课题列表。", "Could not load projects.")} <button type="button" className="button button--small" onClick={() => setRetry(n => n + 1)}>{t("重试", "Retry")}</button></p></div>
          : <p className="studio-empty" role="status">{t("正在加载课题…", "Loading projects…")}</p>}
      </section>
      </div>
  </dialog>;
}

const navItems: Array<[ScholarlyStudioTab, string, string]> = [
  ["deep_research", "专题检索", "Topic searches"],
  ["glossary", "术语与语料", "Glossary and corpus"],
  ["graph", "材料关联与引用", "Connections and citations"],
  ["tei", "古籍录文与校订", "Transcriptions"],
  ["integrity", "论证与引文自查", "Arguments and integrity"],
  ["index", "搜索索引与浏览器采集", "Search index and clipper"],
];
const purposes: Record<ScholarlyStudioTab, [string, string]> = {
  deep_research: ["写下一个主题，在后台查你的资料库，也可以加上公开学术库，最后得到一份带出处的检索报告。", "Write down a topic. It is searched in the background in your Library and, if you like, in public databases, and ends in a report with sources."],
  glossary: ["统一术语的写法和译名，也可以在录文、译文和证据卡里查一个词。", "Keep terms and their translations consistent, or look a word up in transcriptions, translations and evidence cards."],
  graph: ["看材料之间的关联，以及课题里被引用最多的文献。", "See how your material is connected and which works a project cites most."],
  tei: ["把古籍的一页录成文字，原文和句读稿分开保存，两份录文可以逐字对勘。", "Transcribe a page, keep the source text and the punctuated text apart, and compare two transcriptions."],
  integrity: ["检查课题里的脚注、引文和论点有没有缺口。", "Look for gaps in the notes, quotations and claims of a project."],
  index: ["维护本机的搜索索引，或从浏览器收集文献。", "Maintain the local search index or collect literature from the browser."],
};
const entityNames: Record<string, [string, string]> = {
  holding: ["文献", "Document"], page_note: ["页注", "Page note"], evidence_card: ["证据卡", "Evidence card"], manuscript: ["文稿", "Draft"],
  glossary_term: ["术语", "Term"], project_memory: ["课题笔记", "Project note"], transcription: ["录文", "Transcription"],
  history_entity: ["人物地名", "Person or place"], argument_claim: ["论点", "Claim"],
};
const claimStates: Record<string, [string, string]> = {
  draft: ["待论证", "Draft"], supported: ["有证据支持", "Supported"], contested: ["有争议", "Contested"], revised: ["已修正", "Revised"],
};
const findingGroups: Array<["error" | "warning" | "info", string, string]> = [
  ["error", "要处理", "To be resolved"], ["warning", "建议看一下", "Worth a look"], ["info", "供参考", "For information"],
];

function StudioTabContent({ v2, tab, projectId, projects, onProject, openManuscript, zh, scope, drafts, onClose }: {
  v2: NonNullable<AcademicCloudApi["scholarlyV2"]>; tab: ScholarlyStudioTab; projectId: string; zh: boolean;
  projects: Array<{ id: string; title: string }>; onProject: (id: string) => void; openManuscript: ((id: string) => void) | undefined;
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
  const [loaded, setLoaded] = useState(false);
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
      if (current()) setLoaded(true);
    } catch {
      if (current()) setError(t("暂时读不到这些记录，请重试。", "Could not load scholarly data."));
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
      setNotice(t(`已导出：${out.filename}`, `Exported bundle ${out.filename}`));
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

  const ask = broker?.available ? (message: string) => broker.ask({ message, scope: projectId ? "auto" : "general", send: false }) : undefined;
  const chooseProject = (why: string) => <div className="studio-empty">
    <p>{why}</p>
    {projects.length ? <div className="studio-choices">{projects.slice(0, 12).map(p => <button key={p.id} type="button" className="button button--small" onClick={() => onProject(p.id)}>{p.title}</button>)}</div>
      : <p>{t("还没有课题，可以先在「我的研究」里新建一个。", "There is no project yet. Create one under My research.")}</p>}
  </div>;

  return (
    <div className="studio-body">
      {notice && <p className="studio-notice" role="status">{notice}</p>}
      {error && <p className="studio-error" role="alert">{error}</p>}

      {tab === "deep_research" && <>
        <section className="studio-section">
          <ResearchTaskList v2={v2} projectId={projectId || undefined} zh={zh} draft={research} onClose={onClose}
            onDraft={next => next === emptyResearchDraft ? clearSubmittedFields("research") : updateDraft({ research: next })}/>
        </section>
        {!!skills.length && <section className="studio-section">
          <h3>{t("现成的研究方法", "Ready-made methods")}</h3>
          <p className="studio-hint">{t("选一种方法，助手会按它的步骤来做。问题可以先改再发送。", "Choose a method and the assistant follows its steps. You can edit the question before sending it.")}</p>
          <div className="studio-list">
            {skills.map(s => <div key={s.id} className="studio-row">
              <div><div className="studio-row-title">{s.title}</div><div className="studio-row-body">{s.description}</div></div>
              {ask && <button type="button" className="button button--small" onClick={() => ask(t(`请用「${s.title}」的研究方法，处理下面这个问题：\n`, `Use the research method "${s.title}" for this question:\n`))}>{t("用它提问", "Use it")}</button>}
            </div>)}
          </div>
        </section>}
        <details className="studio-section studio-advanced" open={!!(mcpName || mcpTarget || mcpTools) || undefined}>
          <summary>{t("高级：让助手使用外部工具服务（MCP）", "Advanced: let the assistant use an external tool service (MCP)")}{mcpServers.length > 0 && ` · ${mcpServers.length}`}</summary>
          <p className="studio-hint">{!desktopHost()?.localCore ? t("请在桌面应用中连接工具服务。", "Open the desktop app to connect a tool service.")
            : t("一般用不到。填好服务地址，再写明允许助手调用哪些工具；每次调用前都会先问你。", "Most people do not need this. Enter the address and the tools the assistant may call. You are asked before every call.")}</p>
          {desktopHost()?.localCore && <form className="studio-form" onSubmit={async (e) => {
            e.preventDefault();
            if (!mcpName.trim() || !mcpTarget.trim()) return;
            await perform(() => v2.upsertMcpServer({ name: mcpName.trim(), transport: "http", endpointOrCommand: mcpTarget.trim(), allowedTools:mcpTools.split(",").map(tool=>tool.trim()).filter(Boolean), enabled: true, approvalPolicy: "always_ask" }), () => {
              clearSubmittedFields("mcpName", "mcpTarget", "mcpTools"); setNotice(t("已保存连接。查询或调用前会先问你。", "Connection saved. The desktop app will ask before each request."));
            }, t("无法保存，请核对服务地址和工具名。", "Could not save. Check the endpoint and tool names."));
          }}>
            <input placeholder={t("服务名称", "Server name")} value={mcpName} onChange={(e) => updateDraft({ mcpName: e.target.value })} />
            <input className="studio-wide" aria-label={t("服务地址", "Endpoint")} placeholder="https://…/mcp · http://127.0.0.1:…/mcp" value={mcpTarget} onChange={e=>updateDraft({mcpTarget:e.target.value})}/>
            <input className="studio-wide" aria-label={t("允许调用的工具", "Allowed tools")} placeholder={t("允许调用的工具名，用逗号分隔；留空只能查看", "Tool names separated by commas; empty allows discovery only")} value={mcpTools} onChange={e=>updateDraft({mcpTools:e.target.value})}/>
            <button type="submit" disabled={busy || !mcpName.trim() || !mcpTarget.trim()} className="button">{t("保存并启用", "Save and enable")}</button>
          </form>}
          <div className="studio-list">
            {mcpServers.map((s) => (
              <McpServerActions key={s.id + s.updatedAt} server={s} v2={v2} zh={zh} desktop={!!desktopHost()?.localCore} busy={busy}
                toggle={() => void perform(() => v2.upsertMcpServer({name:s.name, transport:"http", endpointOrCommand:s.endpointOrCommand,
                  allowedTools:[...s.allowedTools], enabled:!s.enabled, approvalPolicy:"always_ask"}), () => {}, t("无法更新连接。","Could not update the connection."))}
                remove={() => void perform(() => v2.deleteMcpServer(s.id), () => {}, t("移除服务失败。", "Could not remove server."))}/>
            ))}
          </div>
        </details>
      </>}

      {tab === "glossary" && <>
        <section className="studio-section">
          <h3>{t("术语表", "Glossary")}</h3>
          <form className="studio-form" onSubmit={async (e) => {
            e.preventDefault();
            if (!newTerm.trim()) return;
            await perform(() => v2.createGlossaryTerm({ ...(projectId ? { projectId } : {}), term: newTerm.trim(), variants: newTermVariants.split(/[,，、]/).map((s) => s.trim()).filter(Boolean), definition: newTermDef.trim() }), () => {
              clearSubmittedFields("newTerm", "newTermVariants", "newTermDef"); setNotice(t("术语已保存。", "Term saved."));
            }, t("术语保存失败。", "Could not save term."));
          }}>
            <input placeholder={t("术语，如「漕運」", "Term")} value={newTerm} onChange={(e) => updateDraft({ newTerm: e.target.value })} />
            <input placeholder={t("其他写法或译名，用逗号隔开", "Variants (comma-separated)")} value={newTermVariants} onChange={(e) => updateDraft({ newTermVariants: e.target.value })} />
            <input className="studio-wide" placeholder={t("释义和用法（可不填）", "Definition & usage")} value={newTermDef} onChange={(e) => updateDraft({ newTermDef: e.target.value })} />
            <button type="submit" className="button button--primary" disabled={busy}>{t("添加", "Add Term")}</button>
          </form>
          {(terms.length > 0 || !!appliedQuery.current || !!termQuery) && <form className="studio-form" onSubmit={e => { e.preventDefault(); appliedQuery.current = termQuery.trim(); void loadTab(); }}>
            <input type="search" className="studio-wide" placeholder={t("在术语表里查找…", "Filter glossary…")} value={termQuery} onChange={(e) => updateDraft({ termQuery: e.target.value })} />
            <button type="submit" className="button">{t("查找", "Filter")}</button>
          </form>}
          <div className="studio-list">
            {terms.map((item) => (
              <div key={item.id} className="studio-row">
                <div><div className="studio-row-title">{item.term}{item.variants.length > 0 && <span className="studio-row-variants">{item.variants.join(" / ")}</span>}</div>{item.definition && <div className="studio-row-body">{item.definition}</div>}</div>
                <button type="button" className="button button--quiet button--small" disabled={busy} onClick={() => void perform(() => v2.archiveGlossaryTerm(item.id), () => {}, t("术语归档失败。", "Could not archive term."))}>{t("归档", "Archive")}</button>
              </div>
            ))}
            {loaded && !terms.length && <p className="studio-empty">{appliedQuery.current ? t("没有找到这个术语。", "No such term.")
              : t("还没有术语。添加后，助手翻译和校订时可以查到你定的写法。", "No terms yet. Once added, the assistant can look up your wording when it translates.")}</p>}
          </div>
        </section>
        <section className="studio-section">
          <h3>{t("在录文、译文和证据卡里查词", "Look a word up in your texts")}</h3>
          <form className="studio-form" onSubmit={e => { e.preventDefault(); void searchCorpus(); }}>
            <input type="search" className="studio-wide" placeholder={t("输入一个词，如「無長短」", "Search transcriptions, translations & primary evidence…")} value={corpusQuery} onChange={(e) => {
              searchNumber.current++; setCorpusMatches([]); setCorpusState("idle"); setError(""); updateDraft({ corpusQuery: e.target.value });
            }} />
            <button type="submit" className="button">{t("查找", "Search Corpus")}</button>
          </form>
          <div className="studio-list">
            {corpusState === "searching" && <p className="studio-empty" role="status">{t("正在查找…", "Searching the corpus…")}</p>}
            {corpusState === "complete" && !corpusMatches.length && <p className="studio-empty" role="status">{t("录文、译文和证据卡里都没有这个词。", "No matching transcriptions, translations or evidence cards in this scope.")}</p>}
            {corpusMatches.map((m) => (
              <div key={`${m.kind}:${m.id}`} className="studio-row">
                <div>
                  <div className="studio-row-title">{m.title} <span className="studio-pill">{m.kind === "transcription" ? t("录文", "Transcription") : m.kind === "translation" ? t("译文", "Translation") : t("证据卡", "Evidence card")}</span></div>
                  <div className="studio-row-body">{m.snippet}</div>
                  {m.parallelText && <div className="studio-row-meta">{t("对应文字：", "Parallel: ")}{m.parallelText}</div>}
                </div>
              </div>
            ))}
          </div>
        </section>
      </>}

      {tab === "graph" && <>
        <section className="studio-section">
          <h3>{t("彼此关联的材料", "Connected material")}{!!graphNodes.length && <small>{t(`${graphNodes.length} 项 · ${graphEdges.length} 处关联`, `${graphNodes.length} items · ${graphEdges.length} links`)}</small>}</h3>
          <div className="studio-list">
            {graphNodes.slice(0, 30).map((n) => (
              <div key={n.key} className="studio-row">
                <div className="studio-row-title">{n.label} <span className="studio-pill">{t(...(entityNames[n.kind] ?? [n.kind, n.kind]))}</span></div>
                <span className="studio-row-meta">{t(`${n.degree} 处关联`, `${n.degree} ${n.degree === 1 ? "link" : "links"}`)}</span>
              </div>
            ))}
            {graphNodes.length > 30 && <p className="studio-hint">{t("这里列出关联最多的 30 项。", "The 30 items with the most links are shown.")}</p>}
            {loaded && !graphNodes.length && <div className="studio-empty">
              <p>{t("还没有关联。可以请助手把文献、证据卡、术语和文稿按内容连起来，建立前会先让你确认。", "No links yet. The assistant can connect sources, evidence, terms and drafts. You confirm each change.")}</p>
              {ask && <button type="button" className="button button--small" onClick={() => ask(t("请看一遍我的文献、证据卡、术语和文稿，按内容把相关的连起来。先列出打算建立的关联，再让我确认。", "Go through my sources, evidence cards, terms and drafts and connect what belongs together. List the links first and let me confirm them."))}>{t("请助手来连", "Ask the assistant")}</button>}
            </div>}
          </div>
        </section>
        {!projectId ? <section className="studio-section">
          <h3>{t("引用最多的文献和相近的馆藏", "Most cited works and related holdings")}</h3>
          {chooseProject(t("这部分按课题统计，先选一个课题。", "This is counted per project. Choose a project first."))}
        </section> : <>
          <section className="studio-section">
            <h3>{t("引用最多的文献", "Most cited works")}</h3>
            <div className="studio-list">
              {citeTop.map((c) => <div key={c.key} className="studio-row"><span className="studio-row-title">{c.title}</span><span className="studio-row-meta">{t(`引用 ${c.citations} 次`, `${c.citations} cites`)}</span></div>)}
              {loaded && !citeTop.length && <p className="studio-empty">{t("这个课题的文稿里还没有关联到文献的引用。", "The drafts of this project have no linked citations yet.")}</p>}
            </div>
          </section>
          <section className="studio-section">
            <h3>{t("馆藏里可能相关的文献", "Holdings with related terms")}</h3>
            <div className="studio-list">
              {recs.map((r) => (
                <div key={r.fileId} className="studio-row"><div><div className="studio-row-title">{r.title}</div>{r.reasons[0] && <div className="studio-row-body">{r.reasons[0]}</div>}</div></div>
              ))}
              {loaded && !recs.length && <p className="studio-empty">{t("暂时没有用词相近的馆藏。", "No matching holdings.")}</p>}
            </div>
          </section>
        </>}
      </>}

      {tab === "tei" && <section className="studio-section">
        <div className="studio-form">
          <button type="button" className={writingEdition ? "button" : "button button--primary"} aria-expanded={writingEdition} aria-controls="studio-new-edition" onClick={() => setWritingEdition(open => !open)}>{writingEdition ? t("收起", "New transcription") : t("新建录文", "New transcription")}</button>
          <button type="button" className="button" disabled={busy} onClick={() => editionInput.current?.click()}>{t("导入录文文件（TEI）", "Import TEI XML")}</button>
          <input ref={editionInput} type="file" hidden aria-label={t("导入录文文件（TEI）", "Import TEI XML")} accept=".xml,.tei,application/tei+xml,application/xml,text/xml" disabled={busy} onChange={e => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = "";
            if (file) importEdition(file);
          }} />
        </div>
        {writingEdition && <form id="studio-new-edition" className="studio-form" onSubmit={async (e) => {
          e.preventDefault();
          if (!trTitle.trim()) return;
          await perform(() => v2.createTranscription({ ...(projectId ? { projectId } : {}), ...attachedPage?.page, title: trTitle.trim(), baseText: trBase, punctuatedText: trPunct, layoutDirection: trLayout, status: "draft" }), () => {
            setAttachedPage(null);
            clearSubmittedFields("trTitle", "trBase", "trPunct"); setNotice(t("录文已保存。", "Transcription saved."));
          }, attachedPage ? t("无法保存。请确认当前版本的原件仍有阅读权限，离线时需先下载原件。", "Could not save. Check access to this version and cache the original before working offline.") : t("录文保存失败。", "Could not save transcription."));
        }}>
          <input className="studio-wide" placeholder={t("题名，如《元史·食货志》海运条", "Transcription title")} value={trTitle} onChange={(e) => updateDraft({ trTitle: e.target.value })} />
          <select aria-label={t("排版方向", "Layout")} value={trLayout} onChange={(e) => updateDraft({ trLayout: e.target.value as "vertical" | "horizontal" })}><option value="vertical">{t("竖排", "Vertical")}</option><option value="horizontal">{t("横排", "Horizontal")}</option></select>
          {referencePage && <label className="studio-check"><input type="checkbox" checked={!!attachedPage} onChange={e => setAttachedPage(e.target.checked && readerPage ? {page:readerPage,title:referenceTitle} : null)} />
            {t(`关联正在读的这一页：${referenceTitle}，第 ${referencePage.physicalPage} 页`, `Link reader page · ${referenceTitle} · p. ${referencePage.physicalPage}`)}</label>}
          {attachedPage && desktopHost()?.originals && <small className="studio-hint">{t("保存时会核对原件，必要时下载到本机。", "Saving checks the original and downloads it to this device if needed.")}</small>}
          <textarea placeholder={t("原文，照录底本，不加标点", "Base diplomatic transcription…")} value={trBase} onChange={(e) => updateDraft({ trBase: e.target.value })} />
          <textarea placeholder={t("句读稿，加标点后的文字", "Punctuated scholarly edition…")} value={trPunct} onChange={(e) => updateDraft({ trPunct: e.target.value })} />
          <button type="submit" className="button button--primary" disabled={busy || !trTitle.trim()}>{t("保存录文", "Save transcription")}</button>
        </form>}
        {runtime && transcriptions.length > 1 && <div className="studio-compare">
          <h3>{t("对勘两份录文", "Compare two transcriptions")}</h3>
          <div className="studio-form">
            {pair.map((_, index) => <select key={index} disabled={busy}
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
          <small className="studio-hint">{tooLong ? t("录文过长，请选较短的篇目。", "Select shorter transcriptions.")
            : t("比较原文；没有原文时用句读稿。标点不计，繁简和异体字的差别会列出。", "Uses diplomatic text or, if absent, punctuated text. Ignores punctuation and preserves Han variants.")}</small>
          {comparison?.ok && reader?.openSource && <div className="studio-form">
            {selected.map((row, index) => row?.fileId && row.sourceId && !!row.physicalPage &&
              <button key={row.id} type="button" className="button button--small" disabled={busy} onClick={() => openEdition(row)}>
                {index ? t("校本", "Witness") : t("底本", "Base")}{t(`原件 · 第 ${row.physicalPage} 页`, ` original · p. ${row.physicalPage}`)}{originalName(row) && ` · ${originalName(row)}`}
              </button>)}
          </div>}
          {comparison && <ResearchResult answer={comparison} zh={zh} />}
        </div>}
        <div className="studio-list">
          {transcriptions.map((tr) => (
            <article key={tr.id} className="studio-row studio-row--stacked">
              <div className="studio-row-title">{editionLabel(tr)} <span className="studio-pill">{tr.status === "draft" ? t("草稿", "Draft") : tr.status === "verified" ? t("已核定", "Verified") : t("已校对", "Proofread")}</span></div>
              {(tr.punctuatedText || tr.baseText) && <div role="region" aria-label={t("录文正文", "Transcription text")} tabIndex={0} className={tr.layoutDirection === "vertical" ? "studio-vertical-preview" : "studio-text-preview"}>{tr.punctuatedText || tr.baseText}</div>}
              {!!tr.collationNotes.length && <details><summary>{t(`异读 ${tr.collationNotes.length} 处`, `Variant readings (${tr.collationNotes.length})`)}</summary>
                <ul>{tr.collationNotes.map((entry, i) => <li key={i}><b>{entry.lemma || t("空", "∅")}</b> → {entry.reading || t("无此字", "omitted")} {entry.witness}
                  {entry.startLine && <small className="studio-line-reference"> {t("起行", "Line")} {[entry.startLine.edition, entry.startLine.label].filter(Boolean).join(" ")}</small>} {entry.note}</li>)}</ul>
              </details>}
              <div className="studio-row-actions">
                {reader?.openSource && tr.fileId && tr.sourceId && !!tr.physicalPage && <button type="button" className="button button--small" disabled={busy}
                  onClick={() => openEdition(tr)}>{t(`打开原件第 ${tr.physicalPage} 页`, `Open original at p. ${tr.physicalPage}`)}</button>}
                <button type="button" className="button button--quiet button--small" disabled={busy} onClick={() => exportEdition(tr.id)}>{t("导出 TEI", "Export TEI XML")}</button>
                <button type="button" className="button button--quiet button--small" disabled={busy} aria-expanded={inspectedXml?.id === tr.id} onClick={() => {
                  if (inspectedXml?.id === tr.id) { setInspectedXml(null); return; }
                  void perform(() => readEdition(tr.id), edition => setInspectedXml({ id: edition.id, xml: edition.teiXml }),
                    t("无法读取这份录文的当前版本。", "Could not read the current edition."), false);
                }}>{t("查看 TEI 代码", "Inspect TEI P5 XML")}</button>
              </div>
              {inspectedXml?.id === tr.id && <pre className="studio-code">{inspectedXml.xml}</pre>}
            </article>
          ))}
          {loaded && !transcriptions.length && !writingEdition && <p className="studio-empty">{t("还没有录文。先在阅读器里打开那一页，再点「新建录文」，就能把录文和原页连在一起。", "No transcriptions yet. Open the page in the reader first, then create a transcription to keep the two together.")}</p>}
        </div>
      </section>}

      {tab === "integrity" && (!projectId ? chooseProject(t("自查按课题进行，先选一个课题。", "The check covers one project. Choose a project first.")) : <>
        <section className="studio-section">
          <h3>{t("脚注和引文", "Notes and quotations")}{integrity && <small>{t(`脚注 ${integrity.summary.totalFootnotes} 条，${integrity.summary.verifiedFootnotes} 条已核到原件`, `${integrity.summary.verifiedFootnotes} of ${integrity.summary.totalFootnotes} notes verified against an original`)}</small>}</h3>
          <div className="studio-form">
            <button type="button" className="button" disabled={busy} onClick={() => void perform(loadTab, () => {}, "", false)}>{t("重新检查", "Re-run Integrity Check")}</button>
            <button type="button" className="button button--quiet" disabled={busy} onClick={() => void downloadBundle()}>{t("把课题成果打包导出（ZIP）", "Export Research Bundle (.zip)")}</button>
          </div>
          {!loaded && !error && <p className="studio-empty" role="status">{t("正在检查…", "Checking…")}</p>}
          {integrity && !integrity.findings.length && <p className="studio-empty" role="status">{t("没有发现缺口。", "No gaps found.")}</p>}
          {integrity && findingGroups.map(([severity, cn, en]) => {
            const found = integrity.findings.filter(f => f.severity === severity);
            return found.length > 0 && <div key={severity} className="studio-findings" data-severity={severity}>
              <h4>{t(cn, en)} · {found.length}</h4>
              <div className="studio-list">{found.map((f, i) => {
                const draftId = f.area === "footnote" || f.area === "quotation" ? f.targetId?.split(":")[0] : undefined;
                return <div key={i} className="studio-row">
                  <div><div className="studio-row-title">{f.message}</div><div className="studio-row-body">{f.suggestion}</div></div>
                  {draftId && openManuscript && <button type="button" className="button button--small" onClick={() => openManuscript(draftId)}>{t("打开文稿", "Open draft")}</button>}
                </div>;
              })}</div>
            </div>;
          })}
          {integrity && <p className="studio-hint">{integrity.disclosure}</p>}
        </section>
        <section className="studio-section">
          <h3>{t("论点和反证", "Claims and counter-evidence")}{!!claims.length && <small>{claims.length}</small>}</h3>
          <form className="studio-form" onSubmit={async (e) => {
            e.preventDefault();
            if (!projectId || !claimText.trim()) return;
            await perform(() => v2.createArgument(projectId, { claimText: claimText.trim(), claimKind: "sub_claim", status: "draft" }), () => {
              clearSubmittedFields("claimText"); setNotice(t("论点已记下。", "Claim recorded."));
            }, t("论点没有保存成功。", "Could not record claim."));
          }}>
            <input className="studio-wide" placeholder={t("写下一个论点或假说…", "Record a thesis or sub-claim…")} value={claimText} onChange={(e) => updateDraft({ claimText: e.target.value })} />
            <button type="submit" disabled={busy} className="button">{t("添加", "Add Claim")}</button>
          </form>
          <div className="studio-list">
            {claims.map((c) => (
              <div key={c.id} className="studio-row">
                <div>
                  <div className="studio-row-title">{c.claimText} <span className={`studio-pill ${c.counterEvidenceIds.length > 0 ? "studio-pill--warn" : ""}`}>{t(...(claimStates[c.status] ?? [c.status, c.status]))}</span></div>
                  <div className="studio-row-meta">{t(`支持的证据 ${c.supportingEvidenceIds.length} 条，反证 ${c.counterEvidenceIds.length} 条`, `Support ${c.supportingEvidenceIds.length} · Counter ${c.counterEvidenceIds.length}`)}</div>
                </div>
              </div>
            ))}
            {loaded && !claims.length && <p className="studio-empty">{t("把要论证的话写下来，再请助手找支持它的证据和反证。", "Write down what you want to argue, then ask the assistant for supporting and counter-evidence.")}</p>}
          </div>
        </section>
      </>)}

      {tab === "index" && <>
        <section className="studio-section">
          <h3>{t("搜索索引", "Search index")}</h3>
          {semStats && <div className="studio-row">
            <div>
              <div className="studio-row-title">{t(`已收录 ${semStats.indexedCount} 条`, `${semStats.indexedCount} indexed records`)}</div>
              <div className="studio-row-meta">{t(`馆藏 ${semStats.countsByType.library_holding} · 笔记 ${semStats.countsByType.page_note} · 证据卡 ${semStats.countsByType.evidence_card} · 课题笔记 ${semStats.countsByType.project_memory} · 文稿 ${semStats.countsByType.manuscript} · 译文 ${semStats.countsByType.translation}`,
                `Holdings ${semStats.countsByType.library_holding} · Notes ${semStats.countsByType.page_note} · Evidence ${semStats.countsByType.evidence_card} · Project notes ${semStats.countsByType.project_memory} · Drafts ${semStats.countsByType.manuscript} · Translations ${semStats.countsByType.translation}`)}</div>
            </div>
            <button type="button" className="button" disabled={busy} onClick={async () => {
              await perform(() => v2.rebuildSemanticIndex(), stats => {
                setSemStats(stats); setNotice(t("索引已重新整理。", "Local search index updated."));
              }, t("索引没有整理成功。", "Could not rebuild index."), false);
            }}>{t("重新整理", "Rebuild Index")}</button>
          </div>}
        </section>
        <section className="studio-section">
          <h3>{t("从浏览器收集文献", "Collect literature from the browser")}</h3>
          <p className="studio-hint">{t("在 Edge 或 Chrome 里用采集扩展保存书目文件，再打开课题的「书目导入」，选择文件并确认。网页上选中的摘录会随书目存为来源笔记。", "Save a reference file with the Edge or Chrome extension, open the project's bibliography import and confirm the file. A selected passage is kept as a source note.")}</p>
        </section>
      </>}
    </div>
  );
}
