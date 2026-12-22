import { findMappedPages, formatMappedPage, pageRangeLabel, type PageNumberingStyle } from "../../backend/src/contracts/page-numbering.ts";
import { BibliographyImportForm } from "./bibliography-import-form.tsx";
import { translationReviewText, translationScopeLabel } from "./v1-workstation-api.ts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ApiError } from "./api.ts";
import { useWorkstationDialog } from "./use-workstation-dialog.ts";
import type {
  DocumentPageMapping,
  DocumentTranslation,
  EpistemicStatus,
  EvidenceImpactReport,
  HistoricalEntity,
  HistoricalRelation,
  HistoricalTimelineEvent,
  ProjectMemoryEntry,
  ProjectMemoryKind,
  V1WorkstationApi,
} from "./v1-workstation-api.ts";

export function ProjectScholarlyDrawer({
  api,
  projectId,
  manuscripts = [],
  initialTab = "memory",
  onImported,
  open,
  onClose,
  zh = true,
}: {
  api: V1WorkstationApi;
  projectId: string;
  manuscripts?: readonly { id: string; title: string }[];
  initialTab?: "memory" | "import";
  onImported?: (projectId: string) => Promise<void>;
  open: boolean;
  onClose: () => void;
  zh?: boolean;
}) {
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [tab, setTab] = useState<"memory" | "import" | "history" | "impact">(initialTab);
  const [memories, setMemories] = useState<ProjectMemoryEntry[]>([]);
  const [memKind, setMemKind] = useState<ProjectMemoryKind>("judgment");
  const [memStatus, setMemStatus] = useState<EpistemicStatus>("user_confirmed");
  const [memTitle, setMemTitle] = useState("");
  const [memContent, setMemContent] = useState("");
  const [graph, setGraph] = useState<{ entities: HistoricalEntity[]; relations: HistoricalRelation[]; timeline: HistoricalTimelineEvent[] }>({ entities: [], relations: [], timeline: [] });
  const [entityName, setEntityName] = useState("");
  const [entityKind, setEntityKind] = useState<"person" | "place" | "office" | "event" | "work">("person");
  const [error, setError] = useState("");
  const dialogRef = useWorkstationDialog(open, onClose);
  const reportError = () => setError(t("操作失败，输入内容已保留，请重试。", "Operation failed. Your input is retained; retry."));

  async function refresh() {
    if (!projectId) return;
    setError("");
    if (tab === "memory") setMemories(await api.listProjectMemory(projectId));
    else if (tab === "history") setGraph(await api.getHistoryGraph(projectId));
  }

  useEffect(() => {
    if (open && projectId) { setError(""); void refresh().catch(reportError); }
  }, [open, projectId, tab]);

  if (!open) return null;

  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={t("项目记忆、书目导入与史学工具", "Project Memory, Import & History Tools")}
      style={{ position: "fixed", inset: 0, zIndex: 90, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "flex-start", justifyContent: "center", paddingTop: 48 }}>
      <div style={{ width: "min(840px, 95vw)", maxHeight: "84vh", overflow: "auto", background: "var(--surface-elevated, #fff)", color: "var(--text-primary, #111)", borderRadius: 10, padding: 18 }}>
        <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button type="button" className="button" aria-pressed={tab === "memory"} onClick={() => setTab("memory")}>{t("项目记忆", "Project Memory")}</button>
            <button type="button" className="button" aria-pressed={tab === "import"} onClick={() => setTab("import")}>{t("Zotero / DOI / BibTeX 导入", "Bibliography Import")}</button>
            <button type="button" className="button" aria-pressed={tab === "history"} onClick={() => setTab("history")}>{t("史学图谱与时间线", "History Graph & Timeline")}</button>
            <button type="button" className="button" aria-pressed={tab === "impact"} onClick={() => setTab("impact")}>{t("证据冲突与变更预警", "Evidence Impact")}</button>
          </div>
          <button type="button" className="button" onClick={onClose}>{t("关闭", "Close")}</button>
        </header>
        {error && <p role="alert">{error}</p>}

        {tab === "memory" && (
          <div>
            <form onSubmit={(e) => {
              e.preventDefault();
              if (!memTitle.trim() || !memContent.trim()) return;
              void api.createProjectMemory(projectId, { entryKind: memKind, title: memTitle.trim(), content: memContent.trim(), epistemicStatus: memStatus })
                .then(() => { setMemTitle(""); setMemContent(""); return refresh(); }).catch(reportError);
            }} style={{ display: "grid", gap: 8, marginBottom: 14 }}>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <select value={memKind} onChange={(e) => setMemKind(e.target.value as ProjectMemoryKind)}>
                  <option value="goal">{t("研究目标", "Goal")}</option>
                  <option value="method">{t("研究方法", "Method")}</option>
                  <option value="concept">{t("核心概念", "Concept")}</option>
                  <option value="judgment">{t("已有判断", "Judgment")}</option>
                  <option value="open_question">{t("待解决问题", "Open Question")}</option>
                  <option value="scope">{t("材料范围", "Scope")}</option>
                  <option value="glossary">{t("术语表", "Glossary")}</option>
                  <option value="style_rule">{t("写作规范", "Style Rule")}</option>
                </select>
                <select value={memStatus} onChange={(e) => setMemStatus(e.target.value as EpistemicStatus)}>
                  <option value="user_confirmed">{t("用户确认", "User Confirmed")}</option>
                  <option value="hypothesis">{t("研究假设", "Hypothesis")}</option>
                  <option value="ai_inferred">{t("AI 推断", "AI Inferred")}</option>
                </select>
                <input style={{ flex: 1 }} placeholder={t("记忆条目名称", "Title")} value={memTitle} onChange={(e) => setMemTitle(e.target.value)} />
              </div>
              <textarea rows={2} placeholder={t("详细内容（AI 跨会话自动读取此项目记忆）", "Details (automatically injected into Agent project context)")} value={memContent} onChange={(e) => setMemContent(e.target.value)} />
              <div><button type="submit" className="button">{t("保存项目记忆", "Save Memory")}</button></div>
            </form>
            <div style={{ display: "grid", gap: 8 }}>
              {memories.map((m) => (
                <div key={m.id} style={{ border: "1px solid var(--border-subtle, #ddd)", borderRadius: 6, padding: 8, display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <div>
                    <strong>[{m.entryKind}] {m.title}</strong> <small>({m.epistemicStatus})</small>
                    <p style={{ margin: "4px 0 0", fontSize: 13 }}>{m.content}</p>
                  </div>
                  <button type="button" className="button" onClick={() => void api.deleteProjectMemory(projectId, m.id).then(() => refresh())}>{t("归档", "Archive")}</button>
                </div>
              ))}
            </div>
          </div>
        )}

        <div hidden={tab !== "import"}><BibliographyImportForm api={api} zh={zh} projectId={projectId} onImported={onImported}/></div>

        {tab === "history" && (
          <div>
            <form onSubmit={(e) => {
              e.preventDefault();
              if (!entityName.trim()) return;
              void api.createHistoryEntity(projectId, { entityKind, canonicalName: entityName.trim(), certainty: "confirmed" })
                .then(() => { setEntityName(""); return refresh(); }).catch(reportError);
            }} style={{ display: "flex", gap: 6, marginBottom: 12 }}>
              <select value={entityKind} onChange={(e) => setEntityKind(e.target.value as "person" | "place" | "office" | "event" | "work")}>
                <option value="person">{t("人物", "Person")}</option>
                <option value="place">{t("地名", "Place")}</option>
                <option value="office">{t("官职", "Office")}</option>
                <option value="event">{t("事件", "Event")}</option>
                <option value="work">{t("典籍", "Work")}</option>
              </select>
              <input style={{ flex: 1 }} placeholder={t("历史实体规范名称", "Canonical entity name")} value={entityName} onChange={(e) => setEntityName(e.target.value)} />
              <button type="submit" className="button">{t("登记实体", "Add Entity")}</button>
            </form>
            <strong>{t("实体列表", "Entities")} ({graph.entities.length}) · {t("关系", "Relations")} ({graph.relations.length}) · {t("时间线", "Timeline")} ({graph.timeline.length})</strong>
            <div style={{ display: "grid", gap: 6, marginTop: 8 }}>
              {graph.entities.map((e) => <div key={e.id} style={{ border: "1px solid var(--border-subtle, #ddd)", borderRadius: 4, padding: 6 }}><strong>[{e.entityKind}] {e.canonicalName}</strong> <small>({e.certainty})</small> {e.description}</div>)}
              {graph.timeline.map((ev) => <div key={ev.id} style={{ border: "1px solid var(--border-subtle, #ddd)", borderRadius: 4, padding: 6 }}><strong>{ev.historicalDateLabel || ev.ceYearStart} · {ev.title}</strong> <small>({ev.certainty})</small></div>)}
            </div>
          </div>
        )}

        {tab === "impact" && <EvidenceImpactPanel key={projectId} api={api} projectId={projectId} manuscripts={manuscripts} zh={zh}/>}
      </div>
    </div>
  );
}

function EvidenceImpactPanel({api, projectId, manuscripts, zh}: {
  api: V1WorkstationApi;
  projectId: string;
  manuscripts: readonly {id: string; title: string}[];
  zh: boolean;
}) {
  const [attempt, setAttempt] = useState(0);
  const [report, setReport] = useState<EvidenceImpactReport | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setReport(null);
    setFailed(false);
    void api.detectEvidenceImpact(projectId).then(result => {
      if (active && result.projectId === projectId) setReport(result);
      else if (active) setFailed(true);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [api, projectId, attempt]);
  const titles = new Map(manuscripts.map(m => [m.id, m.title]));
  return <section>
    <button type="button" className="button" onClick={() => setAttempt(n => n + 1)}>{zh ? "重新核查" : "Check again"}</button>
    {failed ? <p role="alert">{zh ? "这次未能核查原件，请重试。" : "The source check failed. Please try again."}</p>
      : !report ? <p role="status">{zh ? "正在核查原件…" : "Checking originals…"}</p> : <>
        <p role="status">{zh
          ? `证据卡 ${report.totalEvidenceCards} · 冲突组 ${report.conflictGroups.length} · 需复核 ${report.impactedEvidence.length}`
          : `Evidence cards: ${report.totalEvidenceCards} · Conflict groups: ${report.conflictGroups.length} · To review: ${report.impactedEvidence.length}`}</p>
        {report.impactedEvidence.map(item => <section key={item.evidenceId}>
          <strong>{item.reason === "source_version_changed" ? (zh ? "原件版本已变化" : "Source version changed")
            : (zh ? "无法核验原件" : "Original could not be verified")}</strong>
          {typeof item.physicalPage === "number" && (zh ? ` · 原 PDF 第 ${item.physicalPage} 页` : ` · Original PDF page ${item.physicalPage}`)}
          {item.affectedManuscriptIds.length > 0 && <ul aria-label={zh ? "引用此来源的文稿" : "Manuscripts citing this source"}>
            {item.affectedManuscriptIds.map(id => <li key={id}>{titles.get(id) ?? (zh ? "未命名文稿" : "Untitled manuscript")}</li>)}
          </ul>}
        </section>)}
      </>}
  </section>;
}

interface ReaderScholarlyDrawerProps {
  onNavigate?: (page: number) => void;
  api: V1WorkstationApi;
  libraryId: string;
  fileId: string;
  sourceId: string;
  physicalPage: number;
  selectedText?: string;
  guardRef?: RefObject<(() => boolean) | null> | undefined;
  open: boolean;
  onClose: () => void;
  zh?: boolean;
}

export function ReaderScholarlyDrawer(props: ReaderScholarlyDrawerProps) {
  const key = JSON.stringify([props.libraryId, props.fileId, props.sourceId, props.physicalPage]);
  return <ReaderPagePanel key={key} {...props} />;
}

function ReaderPagePanel({onNavigate, api, libraryId, fileId, sourceId, physicalPage, selectedText, guardRef, open, onClose, zh = true}: ReaderScholarlyDrawerProps) {
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [tab, setTab] = useState<"translation" | "page_map">("translation");
  const [translations, setTranslations] = useState<DocumentTranslation[]>([]);
  const [loadingTranslations, setLoadingTranslations] = useState(true);
  const [creating, setCreating] = useState(false);
  const [mappings, setMappings] = useState<DocumentPageMapping[]>([]);
  const currentMappings = useCallback((rows: DocumentPageMapping[]) => rows.filter(row =>
    row.libraryId === libraryId && row.fileId === fileId && row.sourceId === sourceId), [libraryId, fileId, sourceId]);
  const [loadingMappings, setLoadingMappings] = useState(true);
  const seedText = useRef(selectedText ?? "").current;
  const [srcText, setSrcText] = useState(seedText);
  const [addTranslation, setAddTranslation] = useState(Boolean(seedText));
  const [tgtText, setTgtText] = useState("");
  const [uncertain, setUncertain] = useState("");
  const [pStart, setPStart] = useState(String(physicalPage));
  const [pEnd, setPEnd] = useState(String(physicalPage));
  const [printedStart, setPrintedStart] = useState("1");
  const [style, setStyle] = useState<PageNumberingStyle>("arabic");
  const [prefix, setPrefix] = useState("");
  const [mappingEdited, setMappingEdited] = useState(false);
  const [mappingBusy, setMappingBusy] = useState(false);
  const [records, setRecords] = useState<Record<string, "dirty" | "saving">>({});
  const recordEdit = useCallback((id: string, state: "dirty" | "saving" | null) => {
    setRecords(previous => {
      if (previous[id] === state || (!state && !previous[id])) return previous;
      const next = { ...previous };
      if (state) next[id] = state; else delete next[id];
      return next;
    });
  }, []);
  const pending = creating || mappingBusy || Object.values(records).includes("saving");
  const dirty = srcText !== seedText || !!tgtText || !!uncertain || mappingEdited || Object.keys(records).length > 0;
  const [discardPrompt, setDiscardPrompt] = useState(false);
  const [error, setError] = useState("");
  const reportError = () => setError(t("操作失败，请重试。", "The request failed. Please try again."));
  const pageRequest = useRef(0);
  const localEdits = useRef(0);

  const allowExit = useCallback(() => {
    if (!dirty && !pending) return true;
    setDiscardPrompt(true); return false;
  }, [dirty, pending]);
  useLayoutEffect(() => {
    if (!guardRef || !open) return;
    guardRef.current = allowExit;
    return () => { if (guardRef.current === allowExit) guardRef.current = null; };
  }, [allowExit, guardRef, open]);
  useEffect(() => {
    if (!dirty && !pending) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, pending]);
  useEffect(() => {
    const request = ++pageRequest.current;
    setTranslations([]);
    setMappings([]);
    setLoadingMappings(true);
    setCreating(false);
    setLoadingTranslations(true);
    setError("");
    if (!open || !fileId) return;
    let stale = false;
    let latestRead = 0;
    async function readTranslations() {
      const read = ++latestRead, edits = localEdits.current;
      try {
        const rows = await api.listTranslations({fileId,physicalPage});
        if (stale || read !== latestRead) return;
        if (edits !== localEdits.current) { void readTranslations(); return; }
        setTranslations(rows.filter(row => row.fileId === fileId && row.sourceId === sourceId && row.libraryId === libraryId && row.physicalPage === physicalPage));
      } catch (error) {
        if (stale || read !== latestRead) return;
        if (translationUnavailable(error)) setTranslations([]);
        reportError();
      } finally {
        if (!stale && read === latestRead) setLoadingTranslations(false);
      }
    }
    void readTranslations();
    window.addEventListener("ac-translations-synced",readTranslations);
    return () => { stale = true; window.removeEventListener("ac-translations-synced",readTranslations); if (pageRequest.current === request) ++pageRequest.current; };
  }, [open, api, libraryId, fileId, sourceId, physicalPage]);

  useEffect(() => {
    if (!open || tab !== "page_map" || !libraryId || !fileId || !sourceId) return;
    let stale = false;
    setLoadingMappings(true);
    void api.listPageMappings(libraryId, fileId, sourceId).then(rows => {
      if (stale) return;
      setMappings(currentMappings(rows));
      setLoadingMappings(false);
    }).catch(() => { if (!stale) reportError(); });
    return () => { stale = true; };
  }, [open, tab, api, libraryId, fileId, sourceId, currentMappings]);

  const start = Number(pStart), end = Number(pEnd), printed = Number(printedStart);
  const validRange = !!pStart && !!pEnd && !!printedStart && [start, end, printed].every(Number.isSafeInteger) &&
    start > 0 && end >= start && end <= 1_000_000 && printed >= -1000 && printed <= 1_000_000;
  const overlap = validRange && mappings.find(row => row.physicalStart <= end && row.physicalEnd >= start);
  const current = mappings.find(row => row.physicalStart <= physicalPage && row.physicalEnd >= physicalPage);
  const citation = current && formatMappedPage(current.numberingStyle, current.printedStartNumber,
    physicalPage - current.physicalStart, current.citationPrefix).citation;
  const draft = { physicalStart: start, physicalEnd: end, printedStartNumber: printed, numberingStyle: style, citationPrefix: prefix.trim() };

  if (!open) return null;

  return (
    <aside className="v1-reader-scholarly-panel" aria-label={t("阅读器学术对照面板", "Reader Scholarly Panel")} style={{ width: 320, maxWidth: "100%", flexShrink: 0, boxSizing: "border-box", borderLeft: "1px solid var(--border-subtle, #ddd)", background: "var(--surface-elevated, #fff)", padding: 12, overflowY: "auto", display: "flex", flexDirection: "column", gap: 10, fontSize: 12 }}>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div style={{ display: "flex", gap: 4 }}>
          <button type="button" className="button" aria-pressed={tab === "translation"} onClick={() => { if (tab === "translation" || allowExit()) setTab("translation"); }}>{t("对照译文", "Translation")}</button>
          <button type="button" className="button" aria-pressed={tab === "page_map"} onClick={() => { if (tab === "page_map" || allowExit()) setTab("page_map"); }}>{t("引用页码", "Page Map")}</button>
        </div>
        <button type="button" className="button" aria-label={t("关闭学术对照面板", "Close scholarly panel")} onClick={() => { if (allowExit()) onClose(); }}>×</button>
      </header>
      {discardPrompt && (dirty || pending) && <div role="status">{pending ? t("正在保存，请稍候。", "Saving changes…") : <>
        {t("请先保存或放弃本页草稿。", "Save or discard your changes to this page.")}
        <button type="button" className="button button--quiet" onClick={onClose}>{t("放弃并关闭", "Discard and close")}</button></>}</div>}
      {error && <p role="alert">{error}</p>}
      {citation && <div className="reader-page-map-current">{t(`PDF 第 ${physicalPage} 页 → ${citation}`, `PDF p.${physicalPage} → Citation ${citation}`)}</div>}

      {tab === "translation" && (
        <div className="reader-translation-fields">
          {(addTranslation || (!translations.length && !loadingTranslations)) ? <><textarea rows={3} disabled={creating} placeholder={t("原文摘录（独立保存，绝不覆盖原件/OCR）", "Source text (original/OCR preserved)")} value={srcText} onChange={(e) => setSrcText(e.target.value)} />
          <textarea rows={3} disabled={creating} placeholder={t("学术译文…", "Scholarly translation…")} value={tgtText} onChange={(e) => setTgtText(e.target.value)} />
          <input disabled={creating} placeholder={t("不确定专名/异文/残缺标记（可选）", "Uncertain terms / lacunae notes")} value={uncertain} onChange={(e) => setUncertain(e.target.value)} />
          <button type="button" className="button" disabled={loadingTranslations || creating || !srcText.trim() || !tgtText.trim()} onClick={() => {
            const request = pageRequest.current;
            setCreating(true);
            setError("");
            void api.saveTranslation({
              libraryId, fileId, sourceId, physicalPage, scopeKind: "selection",
              sourceText: srcText.trim(), translatedText: tgtText.trim(),
              ...(uncertain.trim() ? { uncertainNotes: [uncertain.trim()] } : {}),
            }).then(({ translation }) => {
              if (pageRequest.current !== request) return;
              localEdits.current++;
              setTranslations(rows => [translation, ...rows.filter(row => row.id !== translation.id)]);
              setSrcText(seedText); setTgtText(""); setUncertain(""); setAddTranslation(false);
            }).catch(error => {
              if (pageRequest.current !== request) return;
              if (error instanceof ApiError && error.code === "invalid_input")
                setError(t("未保存。请核对原文、译文和待核说明的长度，输入内容已保留。",
                  "Not saved. Check the length of the source text, translation and notes. Your input has been kept."));
              else reportError();
            })
              .finally(() => { if (pageRequest.current === request) setCreating(false); });
          }}>{t("保存独立对照译文", "Save Translation")}</button></> : <button type="button" className="button button--quiet"
            disabled={loadingTranslations} onClick={() => setAddTranslation(true)}>{t("添加译文", "Add translation")}</button>}
          {translations.map(tr => <SavedTranslation key={tr.id} translation={tr} api={api} zh={zh} recordEdit={recordEdit}
            onUpdated={updated => { localEdits.current++; setTranslations(rows => rows.map(row => row.id === updated.id && row.revision <= updated.revision ? updated : row)); }}
            onUnavailable={() => {
              localEdits.current++;
              setTranslations(rows => rows.filter(row => row.id !== tr.id));
              setError(t("这条译文已无法读取，请重新打开原页核对。", "This translation is no longer available. Reopen the source page to check access."));
            }} />)}
        </div>
      )}

      {tab === "page_map" && onNavigate && !loadingMappings && !mappingBusy && mappings.length > 0 && (
        <PageLookup mappings={mappings} physicalPage={physicalPage} onNavigate={onNavigate} zh={zh} />
      )}
      {tab === "page_map" && (
        <fieldset className="reader-page-map-fields" disabled={mappingBusy || loadingMappings} onChange={() => { setMappingEdited(true); setError(""); }}>
          <div className="reader-page-map-range">
            <label>{t("PDF 起页", "PDF Start")}<input type="number" min={1} max={1_000_000} value={pStart} onChange={e => setPStart(e.target.value)} /></label>
            <label>{t("PDF 止页", "PDF End")}<input type="number" min={start || 1} max={1_000_000} value={pEnd} onChange={e => setPEnd(e.target.value)} /></label>
            <label>{t(style === "chinese_folio" ? "起始叶码" : "书上起页", "Printed Start")}<input type="number" min={-1000} max={1_000_000} value={printedStart} onChange={e => setPrintedStart(e.target.value)} /></label>
          </div>
          <label>{t("页码格式", "Numbering")}<select value={style} onChange={e => setStyle(e.target.value as PageNumberingStyle)}>
            <option value="arabic">{t("数字 (1, 2, 3)", "Arabic (1, 2, 3)")}</option>
            <option value="roman_lower">{t("小写罗马数字 (i, ii, iii)", "Roman (i, ii, iii)")}</option>
            <option value="roman_upper">{t("大写罗马数字 (I, II, III)", "Roman (I, II, III)")}</option>
            <option value="chinese_folio">{t("古籍叶码 (1a, 1b, 2a)", "Chinese Folio (1a, 1b)")}</option>
          </select></label>
          <label>{t("卷次或前缀（可选）", "Citation prefix (optional)")}<input maxLength={80} placeholder={t("例如 卷一叶", "Citation prefix (e.g. 卷一)")} value={prefix} onChange={e => setPrefix(e.target.value)} /></label>
          {!validRange ? <span role="status">{t("请输入整数，止页不能早于起页。", "Enter whole numbers with the end page at or after the start.")}</span>
            : overlap ? mappingEdited && <span role="status">{t("与已有页码重叠，请调整 PDF 范围。", "This range overlaps saved pages. Adjust the PDF range.")}</span>
            : <output>{pageRangeLabel(draft)}</output>}
          <button type="button" className="button" disabled={!validRange || !!overlap} onClick={() => {
            const request = pageRequest.current;
            setMappingBusy(true); setError("");
            void api.createPageMapping({ libraryId, fileId, sourceId, ...draft }).then(({ mapping }) => {
              if (pageRequest.current !== request) return;
              setMappings(rows => currentMappings([...rows, mapping]).sort((a, b) => a.physicalStart - b.physicalStart));
              setMappingEdited(false);
              setPStart(String(physicalPage)); setPEnd(String(physicalPage)); setPrintedStart("1"); setPrefix(""); setStyle("arabic");
            }).catch(async error => {
              if (pageRequest.current !== request) return;
              if (!(error instanceof ApiError && error.status === 409)) return reportError();
              setError(t("这段页码已在别处设置，请核对。", "These pages were numbered elsewhere. Review the saved range."));
              const rows = await api.listPageMappings(libraryId, fileId, sourceId).catch(() => null);
              if (rows && pageRequest.current === request) setMappings(currentMappings(rows));
            }).finally(() => { if (pageRequest.current === request) setMappingBusy(false); });
          }}>{t("保存引用页码", "Add Page Mapping")}</button>
          {mappings.map(row => <div className="reader-page-map-saved" key={row.id}>
            <span>{pageRangeLabel(row)}</span>
            {row.changeId && <button type="button" className="button button--quiet" disabled={mappingEdited}
              onClick={() => {
                const request = pageRequest.current;
                setMappingBusy(true); setError("");
                void api.undoChange(row.changeId!).then(() => {
                  if (pageRequest.current !== request) return;
                  setMappings(rows => rows.filter(item => item.id !== row.id));
                  setPStart(String(row.physicalStart)); setPEnd(String(row.physicalEnd));
                  setPrintedStart(String(row.printedStartNumber)); setPrefix(row.citationPrefix); setStyle(row.numberingStyle);
                }).catch(() => { if (pageRequest.current === request) reportError(); })
                  .finally(() => { if (pageRequest.current === request) setMappingBusy(false); });
              }}>{t("撤销", "Undo")}</button>}
          </div>)}
        </fieldset>
      )}
    </aside>
  );
}

function PageLookup({ mappings, onNavigate, physicalPage, zh }: {
  mappings: DocumentPageMapping[];
  onNavigate: (page: number) => void;
  physicalPage: number;
  zh: boolean;
}) {
  const [query, setQuery] = useState("");
  const matches = findMappedPages(mappings, query);
  return <form className="reader-page-map-fields" onSubmit={event => {
    event.preventDefault();
    const [match] = matches;
    if (match && matches.length === 1 && match.physicalPage !== physicalPage) onNavigate(match.physicalPage);
  }}>
    <label>{zh ? "按印刷页码或叶码跳转" : "Go to printed page or folio"}
      <input value={query} maxLength={120} onChange={event => setQuery(event.target.value)}
        placeholder={zh ? "如 23、iv、叶二上、2b" : "e.g. 23, iv, 2r, 2v"} />
    </label>
    {query.trim() && matches.length !== 1 && <span role="status">{matches.length
      ? (zh ? "有多个匹配，请选择原页。" : "Multiple matches. Choose a PDF page.")
      : (zh ? "已保存的页码中没有匹配项。" : "No match in saved page mappings.")}</span>}
    {matches.map(match => <button key={match.physicalPage} type="button" className="button"
      disabled={match.physicalPage === physicalPage} onClick={() => onNavigate(match.physicalPage)}>
      {match.citation} · PDF {match.physicalPage}{match.physicalPage === physicalPage && (zh ? "（当前页）" : " (current)")}
    </button>)}
  </form>;
}

function translationUnavailable(error: unknown) {
  return error instanceof ApiError && ([401, 403, 404].includes(error.status) || error.code === "source_verification_unavailable");
}

function SavedTranslation({translation, api, zh, onUpdated, onUnavailable, recordEdit}: {
  recordEdit: (id: string, state: "saving" | "dirty" | null) => void;
  translation: DocumentTranslation;
  api: V1WorkstationApi;
  zh: boolean;
  onUpdated: (value: DocumentTranslation) => void;
  onUnavailable: () => void;
}) {
  const t = (cn: string, en: string) => zh ? cn : en;
  const [draft, setDraft] = useState<string | null>(null);
  const [baseRevision, setBaseRevision] = useState(translation.revision);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const conflict = draft !== null && baseRevision !== translation.revision;
  const edited = draft !== null && (draft !== translation.translatedText || conflict);
  useLayoutEffect(() => {
    recordEdit(translation.id, busy ? "saving" : edited ? "dirty" : null);
    return () => recordEdit(translation.id, null);
  }, [busy, edited, recordEdit, translation.id]);
  async function save() {
    if (draft === null || !draft.trim() || busy || conflict) return;
    setBusy(true);
    setMessage("");
    try {
      const updated = await api.updateTranslation(translation.id, { revision: baseRevision, translatedText: draft.trim() });
      if (mounted.current) { onUpdated(updated); setDraft(null); }
    } catch (error) {
      if (!mounted.current) return;
      if (translationUnavailable(error)) {
        onUnavailable();
      } else if (error instanceof ApiError && error.code === "concurrent_change" && translation.fileId && translation.physicalPage) {
        try {
          const rows = await api.listTranslations({ fileId: translation.fileId, physicalPage: translation.physicalPage });
          if (!mounted.current) return;
          const latest = rows.find(row => row.id === translation.id && row.sourceId === translation.sourceId);
          if (latest) onUpdated(latest);
          else onUnavailable();
        } catch (reloadError) {
          if (!mounted.current) return;
          if (translationUnavailable(reloadError)) onUnavailable();
          else setMessage(t("未能读取最新版本。草稿已保留，可以重试。", "Could not load the latest version. Your draft is retained for retry."));
        }
      } else {
        setMessage(t("未能保存修订。草稿已保留，可以重试。", "Could not save your changes. Your draft is retained for retry."));
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  const origin = translation.provenanceKind === "ai_draft" ? t("AI 初译", "AI draft")
    : translation.provenanceKind === "ai_human_revised" ? t("AI 初译 · 人工校订", "AI draft revised by hand") : t("人工翻译", "Human translation");
  const { notes, glossary } = translationReviewText(translation.uncertainNotes, translation.glossarySnapshot);
  return <div className="v1-reader-translation">
    <div className="v1-reader-translation__origin">{origin} · {translationScopeLabel(translation.scopeKind,t)}
      {translation.physicalPage != null && " · " + t(`第 ${translation.physicalPage} 页`, `p.${translation.physicalPage}`)}</div>
    <div><strong>{t("原文：", "Src: ")}</strong>{translation.sourceText}</div>
    <div><strong>{t("译文：", "Tr: ")}</strong>{translation.translatedText}</div>
    {notes && <div>{t("待核：", "Uncertain: ")}{notes}</div>}
    {glossary && <details>
      <summary>{t("初次保存时的术语对照", "Glossary at first save")}</summary>
      <div>{glossary}</div>
    </details>}
    {draft === null ? <button type="button" className="button button--quiet" onClick={() => {
      setDraft(translation.translatedText); setBaseRevision(translation.revision); setMessage("");
    }}>{t("修订译文", "Edit translation")}</button> : <>
      <label>{t("修订后的译文", "Revised translation")}
        <textarea rows={4} maxLength={60000} value={draft} disabled={busy} onChange={e => setDraft(e.target.value)} />
      </label>
      {message && <p role="alert">{message}</p>}
      {conflict && <p role="alert">{t("译文已有更新。请对照上方最新译文核对草稿，再确认保存。", "This translation changed. Compare your draft with the latest text above before saving.")}</p>}
      <div className="v1-reader-translation__actions">
        {conflict ? <button type="button" className="button" onClick={() => setBaseRevision(translation.revision)}>{t("已核对最新译文", "Reviewed latest translation")}</button>
          : <button type="button" className="button" disabled={busy || !draft.trim() || draft.trim() === translation.translatedText} onClick={() => void save()}>{t("保存修订", "Save changes")}</button>}
        <button type="button" className="button button--quiet" disabled={busy} onClick={() => setDraft(null)}>{t("取消", "Cancel")}</button>
      </div>
    </>}
  </div>;
}
