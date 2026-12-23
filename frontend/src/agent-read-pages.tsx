import { useEffect, useState } from "react";
import { manuscriptSourceLocation } from "../../backend/src/contracts/manuscripts.ts";
import type { ReadPageBatch, VerifiedReaderPage } from "../../backend/src/research-agent/session-service.ts";
import type { ChangeHistoryEntry, DocumentTranslation, V1WorkstationApi } from "./v1-workstation-api.ts";
import type { AgentSessionApi } from "./agent-session.ts";
import { useLanguage } from "./i18n-react.tsx";

/** Translations the assistant saved for this page. */
function savedByAssistant(item: ChangeHistoryEntry, { resourceId, sourceId, physicalPage }: VerifiedReaderPage): boolean {
  const saved = item.after as Partial<DocumentTranslation> | null;
  return item.entityType === "translation" && item.actorKind === "agent" && item.actionKind === "create" &&
    saved?.id === item.entityId && saved.fileId === resourceId && saved.sourceId === sourceId &&
    saved.physicalPage === physicalPage && typeof saved.sourceText === "string" && typeof saved.translatedText === "string";
}

export function AgentReadPages({ runId, load, openPage, citePage, disabled, translations }: {
  runId: string;
  load: NonNullable<AgentSessionApi["readPages"]>;
  openPage: (runId: string, resourceId: string, sourceId: string, physicalPage: number) => void;
  citePage?: (page: ReadPageBatch["pages"][number], single: boolean) => void;
  disabled?: boolean;
  translations?: V1WorkstationApi | undefined;
}) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const [offset, setOffset] = useState<number | null>(citePage ? 0 : null);
  const [batch, setBatch] = useState<ReadPageBatch | null>();
  useEffect(() => {
    if (offset === null) return;
    const stop = new AbortController();
    void load(runId, offset, stop.signal).then(result => {
      if (!stop.signal.aborted) setBatch(result);
    }, () => {
      if (!stop.signal.aborted) setBatch(null);
    });
    return () => stop.abort();
  }, [load, offset, runId]);
  const [translated, setTranslated] = useState<ChangeHistoryEntry[]>([]);
  const found = !!batch?.pages.length;
  useEffect(() => {
    if (!translations || !found) return;
    let stale = false;
    void translations.listChangeHistory(200, "translation").then(({ entries }) => { if (!stale) setTranslated(entries); }, () => { /* The pages stay usable without it. */ });
    return () => { stale = true; };
  }, [translations, found]);
  function select(next: number | null) {
    setBatch(undefined);
    setOffset(next);
  }
  const groups: ReadPageBatch["pages"][] = [];
  for (const page of batch?.pages ?? []) {
    const group = groups.at(-1);
    if (group && group[0]!.resourceId === page.resourceId && group[0]!.sourceId === page.sourceId) group.push(page);
    else groups.push([page]);
  }
  const preceding = batch?.precedingPage;
  return <div className="agent-search-sources">
    {!citePage && <button type="button" className="agent-source-toggle" aria-expanded={offset !== null}
      onClick={() => select(offset === null ? 0 : null)}>{zh ? "读过的原文页" : "PDF pages read in this answer"}</button>}
    {offset !== null && <div>
      {batch === undefined && <p role="status">{zh ? "正在核对原件…" : "Checking the original PDFs…"}</p>}
      {batch === null && <p role="alert">{zh ? "暂时无法核对原件。" : "Could not verify the original PDFs."}</p>}
      {batch?.pages.length === 0 && <p>{zh ? "这一组原文页当前无法核验。" : "These pages could not be verified."}</p>}
      {batch && groups.map((group, index) => {
        const first = group[0]!;
        const name = first.title || (zh ? "馆藏资料 " : "Library source ") + (index + 1);
        const title = first.title && groups.some(other => other !== group && other[0]!.title === first.title)
          ? name + (zh ? " · 来源 " : " · Source ") + (index + 1) : name;
        const grouped = group.length > 1 || (index === 0 && !!preceding);
        return <div key={JSON.stringify([first.resourceId, first.sourceId])} className="agent-read-edition">
          {grouped && <strong dir="auto">{title}</strong>}
          {index === 0 && preceding && <button type="button" className="ga-cite" disabled={disabled}
            onClick={() => openPage(runId, preceding.resourceId, preceding.sourceId, preceding.physicalPage)}>
            {zh ? `对照上一组的第 ${preceding.physicalPage} 页` : `Compare page ${preceding.physicalPage} from the previous group`}
          </button>}
          <ul>{group.map(page => {
            const location = manuscriptSourceLocation(page.physicalPage, null, zh);
            const label = title + " · " + location;
            return <li key={page.physicalPage}>
              <button type="button" className={citePage ? "ga-cite ms-ai-source" : "ga-cite"} disabled={disabled}
                aria-label={label} onClick={() => openPage(runId, page.resourceId, page.sourceId, page.physicalPage)}>
                {grouped ? location : label}</button>
              {translations && translated.some(item => savedByAssistant(item, page)) && <PageTranslationHistory api={translations} page={page} compact={grouped} />}
              {citePage && <button type="button" className="button button--quiet ms-mini-btn" disabled={disabled}
                onClick={() => citePage(page, batch.pages.length === 1 && batch.nextOffset === null && batch.previousOffset === null)}>
                {zh ? "采纳为该段脚注" : "Insert as footnote"}</button>}
            </li>;
          })}</ul>
        </div>;
      })}
      {found && !!batch?.unverified && <p>{zh ? `另有 ${batch.unverified} 页现在无法核对，可能是原件已移除、替换或暂时打不开。`
        : `${batch.unverified} more ${batch.unverified === 1 ? "page" : "pages"} could not be checked now. The original may have been removed, replaced or be unavailable.`}</p>}
      {batch?.previousOffset != null && <button type="button" onClick={() => select(batch.previousOffset)}>{zh ? "上一组" : "Previous pages"}</button>}
      {batch?.nextOffset != null && <button type="button" onClick={() => select(batch.nextOffset)}>{zh ? "下一组" : "Next pages"}</button>}
    </div>}
  </div>;
}

/** These are changes on the verified page. The history API does not identify their originating run. */
export function PageTranslationHistory({ api, page, compact }: { api: V1WorkstationApi; page: VerifiedReaderPage; compact?: boolean }) {
  const zh = useLanguage().language === "zh-CN";
  const [expanded, setExpanded] = useState(false);
  const [revision, refresh] = useState(0);
  const [changes, setChanges] = useState<ChangeHistoryEntry[] | null>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const { resourceId, sourceId, physicalPage } = page;
  useEffect(() => {
    if (!expanded) return;
    let stale = false;
    const reload = () => refresh(n => n + 1);
    window.addEventListener("ac-translations-synced", reload);
    setChanges(undefined);
    void api.listChangeHistory(200, "translation", {resourceId,sourceId,physicalPage}).then(({entries:items}) => {
      if (stale) return;
      setChanges(items.filter(item => savedByAssistant(item, {resourceId,sourceId,physicalPage})));
    }, () => { if (!stale) setChanges(null); });
    return () => { stale = true; window.removeEventListener("ac-translations-synced", reload); };
  }, [api, expanded, resourceId, sourceId, physicalPage, revision]);

  async function undo(id: string) {
    setBusy(true);
    setFailed(false);
    try {
      await api.undoChange(id);
      window.dispatchEvent(new Event("ac-translations-synced"));
    } catch {
      setFailed(true);
      refresh(n => n + 1);
    } finally { setBusy(false); }
  }
  const historyLabel = zh ? `第 ${physicalPage} 页的 AI 译文记录` : `AI translation history on page ${physicalPage}`;
  return <div>
    <button type="button" className="ga-cite" aria-label={historyLabel} aria-expanded={expanded} disabled={busy}
      onClick={() => { setChanges(undefined); setFailed(false); setExpanded(!expanded); }}>
      {compact ? (zh ? "译文记录" : "Translations") : historyLabel}
    </button>
    {expanded && <>
      {failed && <p role="alert">{zh ? "撤销未确认，请核对最新记录。" : "Undo was not confirmed. Check the latest records."}</p>}
      {changes === undefined && <p role="status">{zh ? "正在读取译文记录…" : "Loading translation history…"}</p>}
      {changes === null && <p role="alert">{zh ? "无法读取译文记录。" : "Could not load translation history."}
        <button type="button" onClick={() => refresh(n => n + 1)}>{zh ? "重试" : "Retry"}</button></p>}
      {changes && <small>{zh ? "显示此页最近 200 条译文变更中的 AI 译文，可能来自其他对话。" :
        "AI translations from this page’s latest 200 changes, including other conversations."}</small>}
      {changes?.length === 0 && <p>{zh ? "未找到匹配记录。" : "No matching records."}</p>}
      {changes?.map(change => {
        const saved = change.after as DocumentTranslation;
        return <div key={change.id} className="agent-decision">
          <strong>{new Date(change.createdAt).toLocaleString(zh ? "zh-CN" : "en")} · {change.undoneAt ? (zh ? "已撤销" : "Undone") : (zh ? "保存时的内容" : "As saved")}</strong>
          <dl className="agent-decision-preview">
            <div className="agent-decision-field"><dt>{zh ? "原文" : "Original text"}</dt><dd><pre tabIndex={0}>{saved.sourceText}</pre></dd></div>
            <div className="agent-decision-field"><dt>{zh ? "译文" : "Translation"}</dt><dd><pre tabIndex={0}>{saved.translatedText}</pre></dd></div>
          </dl>
          {!change.undoneAt && change.reversible && <button type="button" className="agent-decision-reject" disabled={busy}
            onClick={() => void undo(change.id)}>{zh ? "撤销保存此译文" : "Undo saving this translation"}</button>}
        </div>;
      })}
    </>}
  </div>;
}
