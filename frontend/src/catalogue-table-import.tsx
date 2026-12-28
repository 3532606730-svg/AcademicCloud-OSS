import { useEffect, useRef, useState } from "react";
import { ApiError, type AcademicCloudApi, type CatalogueMatchPage, type CatalogueMatchHolding, type LibraryHolding, type MaterialType } from "./api.ts";
import type { CatalogTableRow } from "../../backend/src/contracts/catalogue.ts";
import { hasCatalogueHeader, matchCatalogueTable, type ExtractedTable } from "./catalogue-table.ts";
import type { SelectedHolding } from "../../backend/src/drive/document-source.ts";
import { describeError } from "./i18n.ts";

const types = {
  article: ["论文", "Article", "期刊论文", "文章", "journal article", "期刊文章"],
  book: ["图书", "Book", "专著", "书籍", "书"],
  manuscript: ["手稿", "Manuscript"],
  inscription: ["碑刻", "Inscription"],
  archival_document: ["档案", "Archival document", "档案文献"],
};
const kinds = Object.keys(types) as MaterialType[];
function category(kind?: string) {
  return kinds.find(key => [key, ...types[key]].some(label => label.toLowerCase() === kind?.toLowerCase()));
}
type Match = Awaited<ReturnType<typeof matchCatalogueTable>>["rows"][number] & Pick<CatalogTableRow, "sourceId">;
type Props = {
  api: AcademicCloudApi; libraryId: string; selected: readonly (LibraryHolding | SelectedHolding)[] | undefined;
  attachment?: ExtractedTable;
  onPreview?: (file: ExtractedTable, summary: { matched: number; ready: number; flagged: number; notices: number } | undefined) => void;
  onDismiss?: () => void;
  zh: boolean; busy: boolean; onBusy: (busy: boolean) => void; onApplied: () => void;
};

export function CatalogueTableImport({api, libraryId, selected, zh, busy, onBusy, onApplied, attachment, onPreview, onDismiss}: Props) {
  const [verified,setVerified] = useState(new Set<string>());
  const [rows, setRows] = useState<Match[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const [phase,setPhase] = useState<"idle"|"matching"|"matched"|"saving"|"saved"|"failed">("idle");
  const [status, setStatus] = useState("");
  const [fallback, setFallback] = useState<MaterialType | "">("");
  const [page, setPage] = useState(0);
  const [excluded, setExcluded] = useState(new Set<string>());
  const pending = useRef<AbortController | null>(null);
  const t = (cn: string, en: string) => zh ? cn : en;
  const auto = useRef(false);
  const selectionKey = JSON.stringify(selected);
  useEffect(() => {
    auto.current = false; setPhase("idle");
    setRows([]); setNotes([]); setStatus(""); setExcluded(new Set()); setPage(0);
    return () => {
      pending.current?.abort();
      pending.current = null;
      onBusy(false);
    };
  }, [api, libraryId, selectionKey, attachment]);
  useEffect(() => {
    if (!attachment || busy || auto.current || pending.current) return;
    auto.current = true;
    if (hasCatalogueHeader(attachment)) void run(signal => load(attachment, signal));
  }, [api, libraryId, selectionKey, attachment, busy]);
  const flagged = rows.filter(row => !!row.reviewNote);
  const chosen = rows.filter(row => !excluded.has(row.resourceId));
  const suggested = (row: Pick<Match,"kind"|"journal">) => category(row.kind) || (!row.kind && row.journal ? "article" : undefined);
  const missingType = chosen.filter(row => !suggested(row)).length;
  const ready = chosen.flatMap(row => {
    const materialType = suggested(row) || fallback;
    return materialType ? [{...row, materialType}] : [];
  });

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (busy || pending.current || selected?.length === 0) return;
    const controller = new AbortController();
    pending.current = controller;
    onBusy(true);
    try { await action(controller.signal); }
    catch (error) {
      if (!controller.signal.aborted) setPhase("failed");
      if (!controller.signal.aborted) setStatus(describeError(error, zh ? "zh-CN" : "en") +
        t(" 已写入的题录会保留，重新核对时自动跳过。", " Retry to continue. Existing records are skipped."));
    } finally {
      if (pending.current === controller) { pending.current = null; onBusy(false); }
    }
  }

  async function load(file: File | ExtractedTable, signal: AbortSignal) {
    if (attachment) onPreview?.(attachment, undefined);
    setPhase("matching");
    setRows([]); setNotes([]); setPage(0); setExcluded(new Set()); setFallback("");
    const files = new Map<string, CatalogueMatchHolding>();
    const scope = selected && new Map(selected.map(item => ["file" in item ? item.file.id : item.resourceId, item]));
    let cursor: string | null = null;
    const seen = new Set<string>();
    do {
      setStatus(t("正在核对未编目 PDF", "Checking uncatalogued PDFs") + " · " + files.size);
      const result: CatalogueMatchPage = api.catalogueMatchPage ? await api.catalogueMatchPage(libraryId, cursor, signal) :
        await api.discoverLibraryCatalogue!(libraryId, "uncatalogued", cursor, signal, 100);
      signal.throwIfAborted();
      for (const {holding, sourceId} of result.entries) {
        const original = scope?.get(holding.file.id);
        if (scope && (!original || original.artifactId !== holding.artifactId ||
          ("file" in original ? original.versionId !== holding.versionId || !!original.sourceId && original.sourceId !== sourceId
            : original.artifactVersionId !== holding.versionId || original.sourceId !== sourceId))) continue;
        files.set(holding.file.id, {...holding, sourceId});
      }
      cursor = result.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error("catalogue cursor");
      if (cursor) seen.add(cursor);
    } while (cursor && (!scope || files.size < scope.size));
    const match = await matchCatalogueTable(file, [...files.values()], signal, zh);
    signal.throwIfAborted();
    setRows(match.rows.map(row => ({...row, sourceId: files.get(row.resourceId)?.sourceId ?? null})));
    setNotes(match.notes);
    setVerified(match.verified);
    if (attachment) onPreview?.(attachment, {
      matched:match.rows.length, ready:match.rows.filter(suggested).length, flagged:match.rows.filter(row => !!row.reviewNote).length, notices:match.notes.length,
    });
    setPhase("matched");
    setStatus(t("已匹配 " + match.rows.length + " 份，尚未写入。", match.rows.length + " matched. Nothing written."));
  }

  async function apply(signal: AbortSignal) {
    if (attachment) onPreview?.(attachment, undefined);
    setPhase("saving");
    let saved = 0;
    const completed = new Set<string>();
    const reasons = {
      stale: t("文件已变化或缺少来源标识", "File changed or source unavailable"),
      recorded: t("已有编目或人工修改", "Already catalogued or edited"),
      invalid: t("请检查题名、日期和其他字段", "Check title, date and other fields"),
    };
    try {
      let batchSize = 500;
      for (let start = 0; start < ready.length;) {
        signal.throwIfAborted();
        const part = ready.slice(start, start + batchSize);
        setStatus(t("已写入 ", "Saved ") + saved + " / " + ready.length);
        // Only a definite body-size rejection can be retried with a smaller request.
        // A lost response to a write may mean it already committed. Recheck instead.
        try {
          const {preview, skipped} = await api.previewCatalogueTable!(libraryId, part, signal);
          signal.throwIfAborted();
          const messages = skipped.map(item => "#" + item.row + " · " + reasons[item.reason]);
          const targets = new Map(part.map(row => [row.resourceId, row]));
          if (preview) {
            const selections = preview.items.flatMap(item => {
              const row = targets.get(item.resourceId);
              if (!row || row.filename !== item.currentFilename || item.category !== "review" || !item.identityMatch ||
                (item.proposedFilename != null && item.proposedFilename !== item.currentFilename) || item.requiresAcknowledgement.clear || item.requiresAcknowledgement.humanConflict ||
                item.canonicalTitle !== row.title.normalize("NFC")) {
                messages.push(item.currentFilename + t(" · 预览发生变化，未写入", " · Preview changed, skipped"));
                return [];
              }
              return [{resourceId:item.resourceId, previewVersion:item.previewVersion, acknowledgeEvidence:true as const}];
            });
            if (selections.length) {
              const {results} = await api.applyCatalogBatchResults!(libraryId, preview.planId, selections);
              signal.throwIfAborted();
              for (const item of results) {
                if (item.status === "applied" || item.status === "unchanged") {
                  completed.add(item.resourceId);
                  if (item.status === "applied") saved++;
                } else messages.push(targets.get(item.resourceId)?.filename + t(" · 未写入，请重新核对文件和权限", " · Check file and permissions"));
              }
            }
          }
          start += part.length;
          setNotes(prev => [...prev, ...messages]);
        } catch (error) {
          if (signal.aborted || !(error instanceof ApiError) || error.status !== 413) throw error;
          if (part.length > 1) {
            batchSize = Math.ceil(part.length / 2);
            continue;
          }
          const row = part[0]!;
          setNotes(prev=>[...prev, row.filename + t(" · 单条题录仍超过服务器接收上限。请缩短过长字段或联系管理员。",
            " · Even one record exceeds the server limit. Shorten long fields or contact the administrator.")]);
          start++;
        }
        setRows(prev => prev.filter(item => !completed.has(item.resourceId)));
        setPage(0);
      }
      setPhase("saved");
      setStatus(t("本次已写入 " + saved + " 份。可在编目变更记录中分批撤销。", saved + " saved. Undo by batch in history."));
    } finally { if (saved && !signal.aborted) onApplied(); }
  }

  // Matching and paging belong to the assistant. The Library importer keeps the full worksheet.
  if (attachment) {
    if (phase === "idle") return null;
    const finished = phase === "saved";
    const waiting = phase === "matched";
    const retry = phase === "failed";
    const reviewCount = ready.filter(row => !!row.reviewNote).length;
    return <div className="ga-bibliography" role="group" aria-label={t("题录编目","Bibliography")}>
      <span role="status">{waiting
        ? ready.length ? t("已核对题录，尚未写入馆藏。","Ready to catalogue. Nothing saved yet.")
          : missingType ? null : t("没有匹配到未编目的文献。","No matching uncatalogued documents.")
        : status}</span>
      {waiting && reviewCount > 0 && <span>{t(`其中 ${reviewCount} 份带核对提示。`,`${reviewCount} with review notes.`)}</span>}
      {(waiting || finished) && missingType > 0 && <span>{t(`${missingType} 份缺少可识别的资料类型，暂不写入。`,
        `${missingType} without a recognised type will be skipped.`)}</span>}
      {finished && ready.length > 0 && <span>{t(`另有 ${ready.length} 份未写入。`,`${ready.length} not saved.`)}</span>}
      {waiting && ready.length > 0 && <button type="button" className="button button--primary" disabled={busy}
        onClick={() => void run(apply)}>{t(`确认写入 ${ready.length} 份`,`Confirm saving ${ready.length}`)}</button>}
      {(retry || (finished && ready.length > 0)) && <button type="button" disabled={busy}
        onClick={() => void run(signal => load(attachment,signal))}>{t("重新核对","Recheck")}</button>}
      {!!onDismiss && <button type="button" aria-label={t("收起编目","Dismiss cataloguing")} disabled={busy} onClick={onDismiss}>×</button>}
      {(waiting || finished || retry) && (notes.length > 0 || reviewCount > 0) && <details>
        <summary>{t("查看说明","View notes")}</summary>
        <pre>{[...notes,...ready.flatMap(row=>row.reviewNote ? [row.filename+" · "+row.reviewNote] : [])].join("\n")}</pre>
      </details>}
    </div>;
  }

  const body = <>
    <p>{selected ? t("只匹配本批勾选的未编目 PDF。", "Only checked uncatalogued PDFs in this batch.") :
      t("匹配整个馆藏中未编目的 PDF。", "Match uncatalogued PDFs in this Library.")}
      {t("支持 Excel、CSV、TSV。支持刊名、卷期、页码、DOI、作者和译校等列。题名必填，缺文件名时用题名匹配。不会重跑 AI 或修改原文件。",
        " Use XLSX, CSV or TSV with Filename, Title, Author, Year, Publisher and Type. Title is required and used when Filename is blank. No AI or file changes.")}</p>
    <input type="file" aria-label={t("选择题录表", "Choose bibliography table")} accept=".xlsx,.csv,.tsv" disabled={busy || selected?.length === 0}
      onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void run(signal => load(file, signal)); }}/>
    {status && <p role="status">{status}</p>}
    {notes.length > 0 && <details><summary>{t("未匹配及说明", "Skipped rows and notes")} · {notes.length}</summary>
      <pre style={{maxHeight:200, overflow:"auto", whiteSpace:"pre-wrap"}}>{notes.join("\n")}</pre></details>}
    {!!rows.length && <>
      {!!missingType && <label>{t("未注明或无法识别类型的资料", "Missing or unfamiliar types")} · {missingType}
        <select disabled={busy} value={fallback} onChange={e => setFallback(e.target.value as MaterialType | "")}>
          <option value="">{t("暂不写入这些条目", "Skip these rows for now")}</option>
          {kinds.map(k => <option key={k} value={k}>{types[k][zh ? 0 : 1]}</option>)}
        </select></label>}
      {!!flagged.length && <div>
        <p>{t("有核对提示 ","With review notes ")}{flagged.length}{t(" 份，其中已选 "," · selected ")}{flagged.filter(row => !excluded.has(row.resourceId)).length}</p>
        <button type="button" disabled={busy} onClick={() => setExcluded(prev => new Set([...prev, ...flagged.map(row => row.resourceId)]))}>
          {t("暂不写入带核对提示的条目","Skip rows with review notes")}</button>
        <button type="button" disabled={busy} onClick={() => setExcluded(new Set())}>{t("重新全选","Select all again")}</button>
      </div>}
      <div className="batch-catalog-resource-list">
        {rows.slice(page*50, page*50+50).map(row => <label key={row.resourceId}>
          <input type="checkbox" disabled={busy} checked={!excluded.has(row.resourceId)} onChange={() => {
            const next = new Set(excluded);
            if (!next.delete(row.resourceId)) next.add(row.resourceId);
            setExcluded(next);
          }}/>
          <span>{[row.filename + " → " + row.title, "#" + row.row, row.author,
            row.translator && t("译者 ","Translator ") + row.translator, row.collator && t("校者 ","Collator ") + row.collator,
            row.journal, row.year, row.volume && t("卷 ","Vol. ") + row.volume, row.issue && t("期 ","Issue ") + row.issue,
            row.pages && t("页 ","Pages ") + row.pages, row.originalIssue, row.doi, row.publisher,
            !row.kind && row.journal ? t("建议论文","Suggested article") :
              category(row.kind) ? types[category(row.kind)!][zh ? 0 : 1] : [row.kind, fallback && types[fallback][zh ? 0 : 1]].filter(Boolean).join(" → "),
            row.expectedBytes !== undefined && row.expectedBytes + t(" 字节"," bytes"),
            row.sha256 && verified.has(row.resourceId) ? t("SHA-256 已核实","SHA-256 verified") :
              row.expectedBytes !== undefined ? t("仅匹配文件名和大小","Filename and size only") : t("仅匹配文件名","Filename only"),
            row.reviewNote && t("核对提示 ","Review note ") + row.reviewNote].filter(Boolean).join(" · ")}</span>
        </label>)}
      </div>
      {rows.length > 50 && <nav className="catalog-review-pages">
        <button type="button" disabled={busy || !page} onClick={() => setPage(page-1)}>{t("上一页", "Previous")}</button>
        {page+1} / {Math.ceil(rows.length/50)}
        <button type="button" disabled={busy || (page+1)*50 >= rows.length} onClick={() => setPage(page+1)}>{t("下一页", "Next")}</button>
      </nav>}
      {ready.some(row => row.journal) && <p>{t("刊名会关联或新建同名作品。原卷期和核对提示仅供预览。","Journal names link to existing or new works. Original issue and review notes are for review only.")}</p>}
      <button type="button" className="button button--primary" disabled={busy || !ready.length}
        onClick={() => void run(apply)}>{t("确认将表中题录写入馆藏", "Confirm catalogue changes")} · {ready.length}</button>
    </>}
  </>;
  return <details className="catalog-preparation"><summary>{t("导入已有题录", "Import existing bibliography")}</summary>{body}</details>;
}
