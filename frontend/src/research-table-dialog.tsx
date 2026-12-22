import { useEffect, useMemo, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import {
  RESEARCH_TABLE_LIMITS, isResearchSourceNote, researchNoteReference, manuscriptCellText, manuscriptNoteTargets, researchCellStatuses, THREE_LINE_RULES,
  type ManuscriptTableCell, type ManuscriptDocumentV1, type ManuscriptFootnoteRun, type ResearchCellStatus, type ResearchTable, type ResearchTableEdit,
} from "@academiccloud/compute-contracts/manuscript-types";
import { applyResearchTable, createResearchTable, currentTable, humanEdit } from "./word-research-table.ts";
import { wordRangeLocator } from "./manuscript-word-tracking.ts";
import { CompareResearchTables, TableExport, TableRules } from "./research-table-actions.tsx";
import { useFootnoteSourceLink } from "./collection-evidence-link.tsx";
import { allDocumentFootnotes, researchStatusLabels as statuses } from "./manuscript-editor-utils.ts";
import type { WordCitationContext } from "./word-citation-drawer.tsx";
import { prepareProjectCitation } from "./manuscript-project-citation.ts";
import type { NoteSourceAction } from "./writing-source-navigation.ts";
import { wordBlockContext, WordToolDialog, type WordToolContext } from "./word-tool-dialog.tsx";
import "./research-table-dialog.css";

type Props = WordToolContext & {
  editor:Editor; doc:ManuscriptDocumentV1; title:string; zh:boolean; close:() => void;
  notes:ReadonlyMap<string, ManuscriptFootnoteRun>; initial:ReturnType<typeof currentTable>;
  citations:WordCitationContext | undefined; noteSource:NoteSourceAction | undefined;
};

function EarlierSources({doc,table,cell,zh,attach}:{
  doc:ManuscriptDocumentV1; table:ResearchTable; cell:ManuscriptTableCell; zh:boolean;
  attach:(note:ManuscriptFootnoteRun)=>void;
}) {
  const [selected,setSelected] = useState("");
  const earlier = useMemo(() => allDocumentFootnotes({...doc,blocks:doc.blocks.slice(0,doc.blocks.indexOf(table))})
    .filter(isResearchSourceNote),[doc,table]);
  const used = new Set(typeof cell === "string" ? [] : cell.flatMap(run =>
    run.type === "footnote" ? [run.referenceTo ?? run.id] : []));
  const options = earlier.filter(note => !used.has(note.id));
  const target = options.find(note => note.id === selected);
  if (!options.length) return null;
  return <details>
    <summary>{zh ? "引用前文出处" : "Cite an earlier source"}</summary>
    <div className="tt-font-tools">
      <select aria-label={zh ? "前文出处" : "Earlier source"} value={target?.id ?? ""} onChange={e => setSelected(e.target.value)}>
        <option value="">{zh ? "选择脚注或尾注…" : "Select a footnote or endnote…"}</option>
        {options.map(note => {
          const {citationLabel,locator,physicalPage} = note.sourceLink!;
          const kind = note.placement === "endnote" ? (zh ? "尾注" : "Endnote") : (zh ? "脚注" : "Footnote");
          return <option key={note.id} value={note.id}>
            {[`${kind} ${note.number}`,citationLabel,locator,physicalPage && (zh ? `原件第 ${physicalPage} 页` : `PDF p. ${physicalPage}`),
              note.text.slice(0,80)].filter(Boolean).join(" · ")}
          </option>;
        })}
      </select>
      <button type="button" className="tt-btn" disabled={!target} onClick={() => {
        if (target) { attach(target); setSelected(""); }
      }}>{zh ? "附到此格" : "Attach to cell"}</button>
    </div>
  </details>;
}

export function ResearchTableDialog({writing,editor,doc,title,zh,close,initial,notes,citations,noteSource}:Props) {
  const [draft,setDraft] = useState<{id:string;original:string;text:string}|null>(null);
  const editing = draft !== null;
  const t = (cn:string,en:string) => zh ? cn : en;
  const externalSource = useFootnoteSourceLink(citations?.project.project.id,citations?.project.sources,citations?.project.evidence,zh);
  const [id,setId] = useState(initial?.id);
  const tables = doc.blocks.filter((block):block is ResearchTable => block.type === "table");
  const table = tables.find(item => item.id === id);
  const [selected,select] = useState([initial?.row ?? 0,initial?.column ?? 0] as const);
  const pickedCell = useRef<string | undefined>(undefined);
  const row = table?.rows[selected[0]] ? selected[0] : 0;
  const column = table?.rows[row]?.[selected[1]] === undefined ? 0 : selected[1];
  const cell = table?.rows[row]?.[column] ?? "";
  const meta = table?.research?.cells[row]?.[column];
  const pageSize = 40;
  const [offset,setOffset] = useState(Math.floor(row / pageSize) * pageSize);
  const [filter,setFilter] = useState("");
  const [status,setStatus] = useState("");
  const [batch,setBatch] = useState<ResearchCellStatus>("unsearched");
  const [error,setError] = useState("");
  const [cardId,setCard] = useState("");
  const [busy,setBusy] = useState(false);
  const [captionEdit,setCaptionEdit] = useState<{original:string;text:string}|null>(null);
  const savedCaption=table?.caption ?? "";
  const caption=captionEdit?.text ?? savedCaption;
  const [columns,setColumns] = useState(3);
  const [rows,setRows] = useState(3);
  const active = useRef<AbortController|null>(null);
  useEffect(() => () => { active.current?.abort(); }, []);
  const cards = citations?.project.evidence.filter(card => !card.archivedAt && card.projectId === citations.project.project.id) ?? [];
  const card = cards.find(item => item.id === cardId);
  const statusOptions = researchCellStatuses.map(code => <option key={code} value={code}>{t(...statuses[code])}</option>);
  const visible = table?.rows.flatMap((cells,i) => {
    if (i === 0 && table.headerRow) return [i];
    const match = cells.some((value,c) => (!filter || manuscriptCellText(value).toLocaleLowerCase().includes(filter.toLocaleLowerCase())) &&
      (!status || status === table.research?.cells[i]?.[c]?.status));
    return match ? [i] : [];
  }) ?? [];
  const start = offset < visible.length ? offset : 0;
  const page = visible.slice(start,start + pageSize);
  // Another editor or an approved patch can replace, reorder or remove the
  // cell while this input has focus. Keep the draft available for copying.
  const detached=draft && (meta?.id!==draft.id || manuscriptCellText(cell)!==draft.original || !page.includes(row));
  const captionChanged=captionEdit && captionEdit.original!==savedCaption;
  // The grid has its own selection. Never reuse an underlying paragraph or
  // review thread for a different cell, or send the unsaved input as context.
  const pending=!!writing?.wordPending || editing || busy || (!!id && !table) || caption!==(table?.caption ?? "");
  const anchor=table && meta && page.includes(row)
    ? {row,column,cellId:meta.id,start:0,end:manuscriptCellText(cell).length} : undefined;
  const context=pending && writing ? {...writing,wordPending:true,word:undefined} :
    table ? wordBlockContext(writing,doc.blocks.indexOf(table),table.id,anchor) : writing;
  const logical = table?.columnSpans?.[row]?.slice(0,column).reduce((sum,n) => sum+n,0) ?? column;
  function finish(followSource = false) {
    // Transfer an explicit grid choice to the native editor before the dialog
    // releases its assistant context. Preserve a text selection in the same cell.
    if (followSource && (!table || !anchor || editor.isDestroyed || editing || busy)) return false;
    if (table && anchor && !editor.isDestroyed && (followSource || pickedCell.current === anchor.cellId)) {
      const range = wordRangeLocator(editor.state.doc).locate({
        ...anchor,blockId:table.id,context:manuscriptCellText(cell),
      });
      if (!range && followSource) {
        setError(t("原单元格已变动，请重新选择。","The cell changed. Select it again."));
        return false;
      }
      if (range && (editor.state.selection.from < range.from || editor.state.selection.to > range.to)) {
        editor.commands.setTextSelection(range.from);
      }
    }
    close();
    return true;
  }
  const targets = visible.flatMap(r => {
    if (!table || (table.headerRow && r === 0)) return [];
    let end = 0;
    const c = table.rows[r]!.findIndex((_,i) => (end += table.columnSpans?.[r]?.[i] ?? 1) > logical);
    return c < 0 ? [] : [{row:r,column:c}];
  });

  function commit(change:() => ResearchTable, append = false) {
    try {
      const next = change();
      applyResearchTable(editor,doc,next,append,meta?.id);
      if (next.id !== id) {
        setId(next.id); setCaptionEdit(null); setOffset(0); setFilter(""); setStatus(""); select([0,0]);
      } else if (meta) {
        const r = next.research?.cells.findIndex(line => line.some(item => item.id === meta.id)) ?? -1;
        if (r >= 0) {
          select([r,next.research!.cells[r]!.findIndex(item => item.id === meta.id)]);
          if (!filter && !status) setOffset(Math.floor(r/pageSize)*pageSize);
        }
      }
      if (next.caption===caption) setCaptionEdit(null);
      setCard(""); setError(""); setDraft(null);
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : "";
      setError(code === "review_anchor_changed" ? t("此次操作会让批注或修订失去原位置，已保留原表。","This would detach a comment or revision. Table unchanged.") :
        code === "note_order" ? t("此次操作会把交叉引用移到原注之前，已保留原表。","A reference would precede its original note. Table unchanged.") :
        code === "too_many_rows" ? t("对照结果超过 2000 行，请缩小范围。","The comparison exceeds 2,000 rows.") :
        code === "too_large" ? t("文稿超过 8 MiB，未应用。","The manuscript exceeds 8 MiB.") :
        code === "research_status_conflict" ? t("请先核对非空格的研究状态，状态不同不能合并。","Nonempty cells must have the same status to merge.") :
        code === "complex_research_cell" ? t("请在正文中直接修改带链接或混排的内容。","Edit linked or mixed formatting directly in the document.") :
        t("无法应用，请检查表格结构与输入范围。","Check the table structure and input range."));
    }
  }
  const edit = (op:ResearchTableEdit) => { if (table) commit(() => humanEdit(table,op)); };

  async function cite(copy:boolean) {
    if (!citations || !card || active.current) return;
    const before = editor.state.doc;
    const request = new AbortController();
    active.current = request;
    setBusy(true);
    try {
      const {api,style,project,accountId} = citations;
      const result = await prepareProjectCitation(api,project.project.id,style,{cards:[card],footnoteOnly:true},zh,request.signal,accountId);
      if (request.signal.aborted || editor.isDestroyed) return;
      if (before !== editor.state.doc || !result || !("note" in result) || !result.note.sourceLink) throw Error();
      const text = card.originalText || card.translationText || card.analysisNote;
      if (copy && (!text.trim() || text.length > 10000)) throw Error("invalid_cell");
      commit(() => {
        const base = table ?? createResearchTable([[t("资料","Source"),t("摘录与笔记","Excerpt or note"),t("考证","Assessment")],
          [card.sourceTitle || result.note.sourceLink?.citationLabel || "", "", ""]],caption);
        return humanEdit(base,{op:"cell",row:table ? row : 1,column:table ? column : 1,
          ...(copy && {text}), notes:[result.note]});
      });
    } catch {
      if (!request.signal.aborted) setError(t("文稿或证据已变化，或无法核对出处。请重新选择。","Check the draft and source, then reselect the evidence."));
    } finally { active.current = null; setBusy(false); }
  }

  const evidence = cards.length > 0 && <div className="tt-font-tools">
    <select aria-label={t("课题证据","Project evidence")} value={cardId} onChange={e => setCard(e.target.value)}>
      <option value="">{t("选择课题摘录或笔记…","Select an excerpt or note…")}</option>
      {cards.map(item => <option key={item.id} value={item.id}>
        {[item.sourceTitle,item.locator,(item.originalText || item.translationText || item.analysisNote).slice(0,60)].filter(Boolean).join(" · ")}
      </option>)}
    </select>
    {table && <button type="button" className="tt-btn" disabled={!card} onClick={() => void cite(false)}>{t("仅追加格注","Add source note")}</button>}
    <button type="button" className="tt-btn" disabled={!card || !!manuscriptCellText(cell)}
      onClick={() => void cite(true)}>{table ? t("填空格并附注","Fill empty cell with note") : t("据此制表","Create from evidence")}</button>
  </div>;
  const heading = id ? t("表格工具","Table tools") : t("插入研究表格","Insert research table");
  return <WordToolDialog title={heading} close={() => finish()} locked={editing} live zh={zh} writing={context} className="research-table-dialog">
    {error && <p role="alert">{error}</p>}
    {busy && <p role="status">{t("核对出处中…","Checking source…")}</p>}
    {detached && draft && <section role="alert">
      <p>{t("原单元格已变动，未覆盖新内容。请复制草稿后重新选择。","The cell changed. Copy your draft before reselecting a cell.")}</p>
      <textarea aria-label={t("未应用的草稿","Unapplied draft")} readOnly value={draft.text}/>
      <button className="tt-btn" type="button" onClick={()=>setDraft(null)}>{t("放弃修改","Discard edit")}</button>
    </section>}
    <fieldset disabled={busy || !!detached}>
      <div className="tt-font-tools" inert={editing}>
        <label>{t("表题","Table caption")}<input value={caption} maxLength={400} onChange={e => setCaptionEdit(e.target.value===savedCaption ? null :
          {original:captionEdit?.original ?? savedCaption,text:e.target.value})}/></label>
        {table && <button className="tt-btn" type="button" disabled={!captionEdit || !!captionChanged}
          onClick={() => commit(() => ({...table,caption}))}>{t("更新表题","Update caption")}</button>}
        {captionChanged && <button className="tt-btn" type="button" onClick={()=>setCaptionEdit(null)}>
          {t("表题已变动，使用最新表题","Caption changed. Use latest caption")}</button>}
      </div>
      {!id ? <>
        <div className="tt-font-tools">
          <label>{t("行数（含表头）","Rows including header")}<input type="number" min={2} max={RESEARCH_TABLE_LIMITS.rows} value={rows} onChange={e => setRows(Number(e.target.value))}/></label>
          <label>{t("列数","Columns")}<input type="number" min={1} max={RESEARCH_TABLE_LIMITS.columns} value={columns} onChange={e => setColumns(Number(e.target.value))}/></label>
          <button type="button" className="tt-btn" disabled={!Number.isInteger(rows) || rows < 2 || rows > RESEARCH_TABLE_LIMITS.rows || !Number.isInteger(columns) || columns < 1 || columns > RESEARCH_TABLE_LIMITS.columns}
            onClick={() => commit(() => createResearchTable(Array.from({length:rows},()=> Array(columns).fill("")),caption))}>{t("插入空表","Insert blank table")}</button>
        </div>
        {evidence}
      </> : !table ? <p role="alert">{t("原表已移除。","The table was removed.")}</p> : <>
        <div className="tt-font-tools" inert={editing}>
          {!meta && <button type="button" className="tt-btn" onClick={() => edit({op:"enable"})}>{t("转为研究表格","Convert to research table")}</button>}
          <button type="button" className="tt-btn" onClick={() => edit({op:"rules",rules:THREE_LINE_RULES})}>{t("三线表","Three-line table")}</button>
          {meta && <>
            <button type="button" className="tt-btn" onClick={() => commit(() => humanEdit(table,
              {op:"combineNotes",targets:manuscriptNoteTargets(doc.blocks)}))}>{t("合并相同出处的脚注","Combine identical source notes")}</button>
            <button type="button" className="tt-btn" disabled={table.rows.length >= RESEARCH_TABLE_LIMITS.rows}
              onClick={() => edit({op:"appendRow"})}>{t("加行","Add row")}</button>
            <button type="button" className="tt-btn" disabled={(table.columnWidthsTwips?.length ?? table.rows[0]?.length ?? 0) >= RESEARCH_TABLE_LIMITS.columns}
              onClick={() => edit({op:"appendColumn"})}>{t("加列","Add column")}</button>
          </>}
        </div>
        {meta && <>
          <div className="tt-font-tools" inert={editing}>
            <input type="search" value={filter} aria-label={t("筛选行","Filter rows")} placeholder={t("筛选行…","Filter rows…")} onChange={e => {setOffset(0); setFilter(e.target.value);}}/>
            <select value={status} aria-label={t("筛选研究状态","Filter status")} onChange={e => {setOffset(0); setStatus(e.target.value);}}>
              <option value="">{t("全部状态","All statuses")}</option>{statusOptions}
            </select>
            <button type="button" className="tt-btn" onClick={() => edit({op:"sort",column:logical})}>{t("整表按本列升序","Sort all ascending")}</button>
            <button type="button" className="tt-btn" onClick={() => edit({op:"sort",column:logical,descending:true})}>{t("降序","Descending")}</button>
          </div>
          <div className="research-grid" inert={editing}><table><tbody>
            {page.map(r => <tr key={r}>{table.rows[r]!.map((value,c) => {
              const info = table.research!.cells[r]![c]!;
              const content = manuscriptCellText(value);
              return <td key={info.id} colSpan={table.columnSpans?.[r]?.[c] ?? 1}>
                <button type="button" aria-pressed={r === row && c === column} onClick={() => { pickedCell.current=info.id; select([r,c]); }}
                  aria-label={t("第 " + (r+1) + " 行第 " + (c+1) + " 格","Row " + (r+1) + " cell " + (c+1)) + " " + content}>
                  {content || "—"}<small>{t(...statuses[info.status])}{info.manual && (zh ? " · 人工" : " · Protected")}</small>
                </button>
              </td>;
            })}</tr>)}
          </tbody></table></div>
          {visible.length > pageSize && <div className="tt-font-tools" inert={editing}>
            <button type="button" className="tt-btn" disabled={!start} onClick={() => setOffset(start-pageSize)}>{t("上页","Previous rows")}</button>
            <span>{start+1}–{start+page.length} / {visible.length}</span>
            <button type="button" className="tt-btn" disabled={start + pageSize >= visible.length} onClick={() => setOffset(start+pageSize)}>{t("下页","Next rows")}</button>
          </div>}
          {!detached && page.includes(row) && <section key={meta.id}>
            <strong>{t("行","Row")} {row+1} · {t("列","Column")} {logical+1}</strong>
            <form key={manuscriptCellText(cell)} onSubmit={e => {
              e.preventDefault();
              if (draft && !detached) edit({op:"cell",row,column,text:draft.text});
            }}>
              <textarea aria-label={t("格内文字","Cell text")} rows={2} value={draft?.text ?? manuscriptCellText(cell)} maxLength={10000}
                onChange={e => setDraft(e.target.value === manuscriptCellText(cell) ? null :
                  {id:meta.id,original:manuscriptCellText(cell),text:e.target.value})}/>
              <button type="submit" className="tt-btn" disabled={!editing}>{t("更新文字","Update text")}</button>
              {editing && <button type="button" className="tt-btn" onClick={() => { setDraft(null); setError(""); }}>{t("放弃修改","Discard edit")}</button>}
            </form>
            <div inert={editing}>
            <div className="tt-font-tools">
              <label>{t("研究状态","Status")}<select value={meta.status}
                onChange={e => edit({op:"cell",row,column,status:e.target.value as ResearchCellStatus})}>{statusOptions}</select></label>
              <label><input type="checkbox" checked={meta.manual} onChange={e => edit({op:"cell",row,column,manual:e.target.checked})}/>
                {t("保护人工校订","Protect manual edits")}</label>
              <button type="button" className="tt-btn" disabled={column + 1 >= table.rows[row]!.length}
                onClick={() => edit({op:"merge",row,column,count:2})}>{t("向右合并","Merge right")}</button>
              <button type="button" className="tt-btn" disabled={(table.columnSpans?.[row]?.[column] ?? 1) < 2}
                onClick={() => edit({op:"split",row,column})}>{t("拆分（内容留首格）","Split (keep content in first cell)")}</button>
            </div>
            {typeof cell !== "string" && cell.map(run => {
              if (run.type !== "footnote") return null;
              const target = run.referenceTo ? notes.get(run.referenceTo) : run;
              const source = target && noteSource?.(target);
              return <div key={run.id}>{target?.text} {externalSource(target?.sourceLink,target?.text,!!source)}
                {source && <button type="button" className="tt-btn" onClick={() => {
                  if (captionEdit) {
                    setError(t("请先更新表题或还原修改，再打开原件。","Update or revert the caption before opening the source."));
                    return;
                  }
                  if (finish(true)) source.open();
                }}>{source.label}</button>}
              </div>;
            })}
            <EarlierSources {...{doc,table,cell,zh}} attach={note => commit(() => humanEdit(table,
              {op:"cell",row,column,notes:[researchNoteReference(note,"fn_" + crypto.randomUUID())]}))}/>
            {evidence}
            </div>
          </section>}
          <details inert={editing}><summary>{t("批量调整筛选结果（不含表头）","Batch edit all matching data rows")} · {t("列","Column")} {logical+1} ({targets.length})</summary>
            <div className="tt-font-tools">
              <select aria-label={t("批量状态","Batch status")} value={batch} onChange={e => setBatch(e.target.value as ResearchCellStatus)}>{statusOptions}</select>
              <button type="button" className="tt-btn" disabled={!targets.length} onClick={() => edit({op:"batch",cells:targets,status:batch})}>{t("应用并保护","Apply and protect")}</button>
              <button type="button" className="tt-btn" disabled={!targets.length} onClick={() => edit({op:"batch",cells:targets,manual:false})}>{t("解除这批保护","Unprotect these cells")}</button>
            </div>
          </details>
        </>}
        <div className="research-table-more" inert={editing}>
        <TableRules key={JSON.stringify(table.tableFormat?.rules)} table={table} zh={zh} edit={edit}/>
        <CompareResearchTables key={"compare:"+table.id} table={table} zh={zh} others={tables.filter(item => item.id !== id)} insert={next => commit(() => next,true)}/>
        <TableExport pendingCaption={!!captionEdit} key={"export:"+table.id} table={table} zh={zh} notes={notes} title={title}/>
        </div>
      </>}
    </fieldset>
  </WordToolDialog>;
}
