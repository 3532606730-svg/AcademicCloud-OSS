import { isImeKey } from "../ime-key.ts";
import { Fragment, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import type { PrototypeDocument } from "./types.ts";
import "./document-table.css";

type Column = "title" | "authors" | "year" | "type";
type Widths = Record<Column, number>;

const COLUMNS: ReadonlyArray<{ key: Column; label: string }> = [
  { key: "title", label: "标题" }, { key: "authors", label: "作者" },
  { key: "year", label: "年份" }, { key: "type", label: "类型" },
];
const INITIAL_WIDTHS: Widths = { title: 57, authors: 24, year: 8, type: 11 };
const MIN_WIDTHS: Widths = { title: 24, authors: 14, year: 6, type: 8 };
const TYPE_LABELS: Record<string, string> = {
  book: "图书", article: "期刊文章", journal_article: "期刊文章", book_chapter: "书籍章节",
  thesis: "学位论文", thesis_dissertation: "学位论文", manuscript: "手稿", traditional_book: "古籍",
  archival_document: "档案", inscription: "碑铭", report: "报告", webpage: "网页",
};

export interface DocumentTableProps {
  documents: PrototypeDocument[];
  selectedIds: string[];
  activeId: string | null;
  onSelect: (ids: string[], activeId: string) => void;
  onOpen: (id: string) => void;
  onContextMenu: (id: string, x: number, y: number) => void;
}

function labelForType(value: string): string { return TYPE_LABELS[value] ?? value; }
function scriptLanguage(script: PrototypeDocument["script"]): string | undefined {
  return script === "mongolian" ? "mn-Mong" : script === "arabic" ? "ar" : script === "tibetan" ? "bo" : undefined;
}

/** An isolated interaction prototype. Attachment and note children are explicitly synthetic. */
export function DocumentTable({ documents, selectedIds, activeId, onSelect, onOpen, onContextMenu }: DocumentTableProps) {
  const instanceId = useId();
  const tableId = `${instanceId}-documents`;
  const helpId = `${instanceId}-help`;
  const tableRef = useRef<HTMLTableElement>(null);
  const rows = useRef(new Map<string, HTMLTableRowElement>());
  const anchor = useRef<string | null>(null);
  const [sort, setSort] = useState<{ key: Column; direction: "ascending" | "descending" }>({ key: "title", direction: "ascending" });
  const [widths, setWidths] = useState<Widths>(INITIAL_WIDTHS);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [resizing, setResizing] = useState(false);
  const drag = useRef<{ key: Column; next: Column; x: number; tableWidth: number; widths: Widths } | null>(null);
  const collator = useMemo(() => new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" }), []);
  const ordered = useMemo(() => documents.map((document, index) => ({ document, index })).sort((a, b) => {
    const left = sort.key === "type" ? labelForType(a.document.type) : String(a.document[sort.key] ?? "");
    const right = sort.key === "type" ? labelForType(b.document.type) : String(b.document[sort.key] ?? "");
    if (!left && right) return 1;
    if (left && !right) return -1;
    return collator.compare(left, right) * (sort.direction === "ascending" ? 1 : -1) || a.index - b.index;
  }).map(({ document }) => document), [documents, sort, collator]);
  const selected = useMemo(() => new Set(selectedIds), [selectedIds]);
  const indices = useMemo(() => new Map(ordered.map((document, index) => [document.id, index])), [ordered]);
  const activeRow = indices.has(activeId ?? "") ? activeId : ordered[0]?.id;
  const visibleRowCount = ordered.length + ordered.filter((document) => expanded.has(document.id)).length * 2;

  function orderedSelection(ids: Set<string>): string[] { return ordered.filter((document) => ids.has(document.id)).map((document) => document.id); }

  function selectDocument(id: string, shift: boolean, additive: boolean) {
    if (shift) {
      const fromId = anchor.current && indices.has(anchor.current) ? anchor.current : activeId && indices.has(activeId) ? activeId : id;
      const from = indices.get(fromId) ?? 0;
      const to = indices.get(id) ?? from;
      const next = additive ? new Set(selectedIds) : new Set<string>();
      for (const item of ordered.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(item.id);
      anchor.current = fromId;
      onSelect(orderedSelection(next), id);
    } else if (additive) {
      const next = new Set(selectedIds);
      if (next.has(id)) next.delete(id); else next.add(id);
      anchor.current = id;
      onSelect(orderedSelection(next), id);
    } else {
      anchor.current = id;
      onSelect([id], id);
    }
  }

  function focusRow(id: string) {
    const row = rows.current.get(id);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function toggleChildren(id: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  function contextMenu(id: string, event: MouseEvent) {
    event.preventDefault();
    if (!selected.has(id)) selectDocument(id, false, false);
    onContextMenu(id, event.clientX, event.clientY);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTableElement>) {
    if (event.defaultPrevented || isImeKey(event.nativeEvent) || !ordered.length) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("button, input, select, textarea, [role='separator']")) return;
    const focusedId = target?.closest<HTMLTableRowElement>("[data-document-id]")?.dataset.documentId;
    const currentId = focusedId ?? activeRow ?? ordered[0]!.id;
    const index = indices.get(currentId) ?? 0;
    const additive = event.ctrlKey || event.metaKey;
    const current = ordered[index]!;
    let nextIndex: number | undefined;
    if (event.key === "ArrowDown") nextIndex = Math.min(ordered.length - 1, index + 1);
    else if (event.key === "ArrowUp") nextIndex = Math.max(0, index - 1);
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = ordered.length - 1;
    if (nextIndex !== undefined) {
      event.preventDefault();
      const next = ordered[nextIndex]!;
      if (additive && !event.shiftKey) onSelect(orderedSelection(new Set(selectedIds)), next.id);
      else selectDocument(next.id, event.shiftKey, additive);
      focusRow(next.id);
    } else if (event.key === "Enter") {
      event.preventDefault(); onOpen(current.id);
    } else if (event.key === " ") {
      event.preventDefault(); selectDocument(current.id, event.shiftKey, !event.shiftKey || additive);
    } else if (additive && event.key.toLowerCase() === "a") {
      event.preventDefault(); anchor.current = ordered[0]!.id; onSelect(ordered.map((document) => document.id), current.id);
    } else if (event.key === "ArrowRight" && !expanded.has(current.id)) {
      event.preventDefault(); toggleChildren(current.id);
    } else if (event.key === "ArrowLeft" && expanded.has(current.id)) {
      event.preventDefault(); toggleChildren(current.id);
    } else if (event.key === "Escape") {
      event.preventDefault(); onSelect([], current.id);
    } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      const rect = rows.current.get(current.id)?.getBoundingClientRect();
      if (!selected.has(current.id)) selectDocument(current.id, false, false);
      onContextMenu(current.id, (rect?.left ?? 0) + 24, (rect?.top ?? 0) + 24);
    }
  }

  function resizedPair(current: Widths, key: Column, next: Column, delta: number): Widths {
    const bounded = Math.max(MIN_WIDTHS[key] - current[key], Math.min(delta, current[next] - MIN_WIDTHS[next]));
    return { ...current, [key]: current[key] + bounded, [next]: current[next] - bounded };
  }

  function startResize(event: PointerEvent<HTMLSpanElement>, key: Column, next: Column) {
    if (event.button !== 0) return;
    event.preventDefault(); event.stopPropagation();
    drag.current = { key, next, x: event.clientX, tableWidth: Math.max(1, tableRef.current?.getBoundingClientRect().width ?? 600), widths: { ...widths } };
    event.currentTarget.setPointerCapture(event.pointerId);
    setResizing(true);
  }

  function moveResize(event: PointerEvent<HTMLSpanElement>) {
    const start = drag.current;
    if (!start) return;
    setWidths(resizedPair(start.widths, start.key, start.next, (event.clientX - start.x) / start.tableWidth * 100));
  }

  function endResize(event: PointerEvent<HTMLSpanElement>) {
    drag.current = null;
    setResizing(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  let rowIndex = 1;
  return <div className={`zp-table${resizing ? " zp-table--resizing" : ""}`}>
    <div className="zp-table-scroll">
      <table ref={tableRef} id={tableId} className="zp-table-grid" role="grid" aria-label="文献列表" aria-multiselectable="true"
        aria-describedby={helpId} aria-colcount={4} aria-rowcount={1 + (visibleRowCount || 1)} onKeyDown={onKeyDown}>
        <caption className="zp-table-sr-only">Ctrl 或 Command 多选，Shift 连选；上下键移动，Enter 打开，左右键展开或收起附件与笔记。</caption>
        <colgroup>{COLUMNS.map(({ key }) => <col key={key} className={`zp-table-col zp-table-col--${key}`} style={{ width: `${widths[key]}%` }} />)}</colgroup>
        <thead><tr role="row" aria-rowindex={1}>{COLUMNS.map(({ key, label }, index) => {
          const next = COLUMNS[index + 1]?.key;
          return <th key={key} scope="col" role="columnheader" className={`zp-table-header zp-table-header--${key}`} aria-sort={sort.key === key ? sort.direction : "none"}>
            <button type="button" className="zp-table-sort" onClick={() => setSort((current) => ({ key, direction: current.key === key && current.direction === "ascending" ? "descending" : "ascending" }))}>
              <span>{label}</span><span className="zp-table-sort-mark" aria-hidden="true">{sort.key === key ? sort.direction === "ascending" ? "▴" : "▾" : ""}</span>
            </button>
            {next && <span className="zp-table-resizer" role="separator" tabIndex={0} aria-label={`调整${label}列宽`} aria-orientation="vertical" aria-controls={tableId}
              aria-valuemin={MIN_WIDTHS[key]} aria-valuemax={Math.round(widths[key] + widths[next] - MIN_WIDTHS[next])} aria-valuenow={Math.round(widths[key])} aria-valuetext={`${Math.round(widths[key])}%`}
              title="拖动调整列宽；方向键微调，Home 重置" onPointerDown={(event) => startResize(event, key, next)} onPointerMove={moveResize} onPointerUp={endResize}
              onPointerCancel={endResize} onLostPointerCapture={() => { drag.current = null; setResizing(false); }} onKeyDown={(event) => {
                if (event.key === "Home") { event.preventDefault(); setWidths(INITIAL_WIDTHS); }
                else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                  event.preventDefault(); const delta = (event.key === "ArrowRight" ? 1 : -1) * (event.shiftKey ? 5 : 1);
                  setWidths((current) => resizedPair(current, key, next, delta));
                }
              }} />}
          </th>;
        })}</tr></thead>
        <tbody>{ordered.length === 0 ? <tr className="zp-table-empty" role="row" aria-rowindex={2}><td role="gridcell" colSpan={4}>此视图中没有文献</td></tr> : ordered.map((document) => {
          const open = expanded.has(document.id);
          const parentIndex = ++rowIndex;
          const attachmentIndex = open ? ++rowIndex : 0;
          const noteIndex = open ? ++rowIndex : 0;
          const rowId = `${instanceId}-${encodeURIComponent(document.id)}`;
          return <Fragment key={document.id}>
            <tr ref={(element) => { if (element) rows.current.set(document.id, element); else rows.current.delete(document.id); }} id={rowId}
              className={`zp-table-row${activeId === document.id ? " zp-table-row--active" : ""}${document.script === "mongolian" ? " zp-table-row--mongolian" : document.script === "tibetan" ? " zp-table-row--tibetan" : ""}`}
              role="row" aria-rowindex={parentIndex} aria-selected={selected.has(document.id)} tabIndex={activeRow === document.id ? 0 : -1} data-document-id={document.id}
              onClick={(event) => { selectDocument(document.id, event.shiftKey, event.ctrlKey || event.metaKey); event.currentTarget.focus({ preventScroll: true }); }}
              onDoubleClick={(event) => { if (!(event.target instanceof Element && event.target.closest("button"))) onOpen(document.id); }}
              onContextMenu={(event) => contextMenu(document.id, event)}>
              <td role="gridcell" className="zp-table-cell zp-table-title-cell">
                <div className="zp-table-title-content">
                  <button type="button" className="zp-table-expand" aria-label={`${open ? "收起" : "展开"}附件与笔记：${document.title}`} aria-expanded={open}
                    aria-controls={open ? `${rowId}-attachment ${rowId}-note` : undefined} onClick={(event) => { event.stopPropagation(); toggleChildren(document.id); }}>
                    <span aria-hidden="true">{open ? "▾" : "▸"}</span>
                  </button>
                  <span className="zp-table-document-icon" aria-hidden="true"><svg width="13" height="15" viewBox="0 0 16 18" fill="none" stroke="currentColor" strokeWidth="1"><path d="M3 1.5h6l4 4v11H3zM9 1.5v4h4M5 9h6M5 12h6" /></svg></span>
                  <span className="zp-table-title-main">
                    <bdi className="zp-table-title-text" dir="auto" data-script={document.script} lang={document.language || scriptLanguage(document.script)} title={document.title}>{document.title}</bdi>
                    <bdi className="zp-table-mobile-authors" dir="auto" data-script={document.script} lang={document.language || scriptLanguage(document.script)} title={document.authors}>{document.authors || "—"}</bdi>
                  </span>
                </div>
              </td>
              <td role="gridcell" className="zp-table-cell zp-table-authors-cell"><bdi dir="auto" data-script={document.script} lang={document.language || scriptLanguage(document.script)} title={document.authors}>{document.authors || "—"}</bdi></td>
              <td role="gridcell" className="zp-table-cell zp-table-year-cell">{document.year || "—"}</td>
              <td role="gridcell" className="zp-table-cell zp-table-type-cell" title={labelForType(document.type)}>{labelForType(document.type) || "—"}</td>
            </tr>
            {open && <>
              <tr id={`${rowId}-attachment`} className="zp-table-child-row" role="row" aria-rowindex={attachmentIndex}><td role="gridcell" colSpan={4}>
                <span className="zp-table-child-kind" aria-hidden="true">↳</span><span className="zp-table-child-label">示例附件.pdf</span><span className="zp-table-synthetic">合成原型附件，未关联真实文件</span>
              </td></tr>
              <tr id={`${rowId}-note`} className="zp-table-child-row" role="row" aria-rowindex={noteIndex}><td role="gridcell" colSpan={4}>
                <span className="zp-table-child-kind" aria-hidden="true">↳</span><span className="zp-table-child-label">示例笔记</span><span className="zp-table-synthetic">合成原型笔记，未关联真实笔记</span>
              </td></tr>
            </>}
          </Fragment>;
        })}</tbody>
      </table>
    </div>
    <div className="zp-table-status" id={helpId}><span aria-live="polite">{ordered.length} 项文献 · 已选 {ordered.filter((document) => selected.has(document.id)).length} 项</span><span>附件与笔记子项为合成示例</span></div>
  </div>;
}
