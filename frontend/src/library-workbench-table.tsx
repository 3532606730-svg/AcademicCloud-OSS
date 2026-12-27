import { MAX_BULK_ITEMS } from "../../backend/src/drive/document-source.ts";
import { isImeKey } from "./ime-key.ts";
import { Fragment, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";

import type { LibraryHolding, LibraryHoldingSort, LibrarySummary } from "./api.ts";
import { translate, type Language } from "./i18n.ts";
import { libraryMaterialKey } from "./library-display-title.ts";
import "./library-workbench-table.css";

export const LIBRARY_WORKBENCH_SELECTION_LIMIT = MAX_BULK_ITEMS;

export interface LibraryWorkbenchTableProps {
  holdings: LibraryHolding[];
  library: LibrarySummary;
  /** File IDs, rather than record, artifact or source-generation IDs. */
  selectedIds: string[];
  activeId: string | null;
  /** Additive gestures preserve selections in the host's other entry table. */
  onSelect: (ids: string[], activeId: string | null, intent?: { additive: boolean; contextMenu?: true; pointerRow?: HTMLTableRowElement }) => void;
  sort: LibraryHoldingSort;
  onSortChange: (sort: LibraryHoldingSort) => void;
  onOpen: (holding: LibraryHolding, trigger: HTMLElement) => void;
  onContextMenu: (holding: LibraryHolding, x: number, y: number, trigger: HTMLElement) => void;
  disabled?: boolean;
  language: Language;
  initialColumnWidths?: LibraryWorkbenchColumnWidths;
  initialVisibleColumns?: readonly Column[];
  onVisibleColumnsChange?: (columns: readonly Column[]) => void;
  /** A completed drag or keyboard resize, rather than each pointer movement. */
  onColumnWidthsChange?: (widths: LibraryWorkbenchColumnWidths) => void;
  pageEnd?: ReactNode;
  /** Invoked only while this holding's related-resource subrow is expanded. */
  renderRelated?: (holding: LibraryHolding) => ReactNode;
}

type Column = "title" | "authors" | "date" | "type" | "edition" | "publisher" | "filename";
export type LibraryWorkbenchColumnWidths = Record<Column, number>;
type Widths = LibraryWorkbenchColumnWidths;
const DEFAULT_COLUMNS: readonly Column[] = ["title", "authors", "date", "type"];
const COLUMNS: readonly Column[] = [...DEFAULT_COLUMNS, "edition", "publisher", "filename"];
const COLUMN_SORTS: Partial<Record<Column, readonly [LibraryHoldingSort, LibraryHoldingSort]>> = {
  title: ["title_asc", "title_desc"], authors: ["author_asc", "author_desc"],
  date: ["year_asc", "year_desc"], type: ["material_class_asc", "material_class_desc"],
};
const INITIAL_WIDTHS: Widths = { title: 52, authors: 24, date: 12, type: 12, edition: 23, publisher: 17, filename: 28 };
const MIN_WIDTHS: Widths = { title: 24, authors: 14, date: 8, type: 8, edition: 10, publisher: 10, filename: 14 };

export function validateVisibleColumns(value: unknown): readonly Column[] {
  if (!Array.isArray(value)) return DEFAULT_COLUMNS;
  const columns = COLUMNS.filter(key => value.includes(key));
  return columns.length ? columns : DEFAULT_COLUMNS;
}

export function validateWorkbenchColumnWidths(value: unknown): Widths {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...INITIAL_WIDTHS };
  const input = value as Record<string, unknown>;
  const keys = COLUMNS.some(key => !DEFAULT_COLUMNS.includes(key) && key in input) ? COLUMNS : DEFAULT_COLUMNS;
  const total = keys.reduce((sum, key) => sum + INITIAL_WIDTHS[key], 0);
  if (!keys.every(key => typeof input[key] === "number" && Number.isFinite(input[key]) && input[key] >= MIN_WIDTHS[key] && input[key] <= total)
    || Math.abs(keys.reduce((sum, key) => sum + (input[key] as number), 0) - total) > 0.001) return { ...INITIAL_WIDTHS };
  const widths = { ...INITIAL_WIDTHS };
  for (const key of keys) widths[key] = input[key] as number;
  return widths;
}

function scriptFor(text: string): "mongolian" | "tibetan" | "arabic" | undefined {
  if (/\p{Script=Mongolian}/u.test(text)) return "mongolian";
  if (/\p{Script=Tibetan}/u.test(text)) return "tibetan";
  if (/\p{Script=Arabic}/u.test(text)) return "arabic";
  return undefined;
}

function ScriptText({ text, className }: { text: string; className?: string }) {
  const script = scriptFor(text);
  const lang = script === "mongolian" ? "mn-Mong" : script === "tibetan" ? "bo" : script === "arabic" ? "ar" : undefined;
  return <bdi className={className} dir="auto" lang={lang} data-script={script} title={text}>{text}</bdi>;
}

function resizePair(widths: Widths, key: Column, next: Column, delta: number): Widths {
  const bounded = Math.max(MIN_WIDTHS[key] - widths[key], Math.min(delta, widths[next] - MIN_WIDTHS[next]));
  return { ...widths, [key]: widths[key] + bounded, [next]: widths[next] - bounded };
}

/** Pure presentation: row order, rights and data remain with the authenticated controller. */
export function LibraryWorkbenchTable({ holdings, library, selectedIds, activeId, onSelect, sort, onSortChange, onOpen, onContextMenu, disabled = false, language, initialColumnWidths, onColumnWidthsChange, initialVisibleColumns, onVisibleColumnsChange, renderRelated, pageEnd }: LibraryWorkbenchTableProps) {
  const instanceId = useId();
  const tableId = `${instanceId}-catalogue`;
  const helpId = `${instanceId}-help`;
  const table = useRef<HTMLTableElement>(null);
  const rows = useRef(new Map<string, HTMLTableRowElement>());
  const firstClick = useRef<string | null>(null);
  const anchor = useRef<string | null>(null);
  const [widths, setWidths] = useState<Widths>(() => validateWorkbenchColumnWidths(initialColumnWidths));
  const [columns, setColumns] = useState(() => validateVisibleColumns(initialVisibleColumns));
  const visibleWidth = columns.reduce((sum, key) => sum + widths[key], 0);
  const percent = (weight: number) => weight * 100 / visibleWidth;
  function toggleColumn(key: Column) {
    const next = COLUMNS.filter(item => item === key ? !columns.includes(key) : columns.includes(item));
    if (!next.length) return;
    setColumns(next);
    onVisibleColumnsChange?.(next);
  }
  const [resizing, setResizing] = useState(false);
  const [expandedIds, setExpandedIds] = useState(() => new Set<string>());
  const drag = useRef<{ key: Column; next: Column; x: number; width: number; widths: Widths; latest: Widths } | null>(null);
  const indices = useMemo(() => new Map(holdings.map((holding, index) => [holding.file.id, index])), [holdings]);
  const selected = useMemo(() => new Set(selectedIds), [selectedIds]);
  const tabStop = activeId && indices.has(activeId) ? activeId : holdings[0]?.file.id;
  const selectedCount = holdings.filter((holding) => selected.has(holding.file.id)).length;
  const zh = language === "zh-CN";
  const atLimit = selectedCount >= LIBRARY_WORKBENCH_SELECTION_LIMIT;
  const allChecked = selectedCount > 0 && selectedCount === holdings.length;
  const clearOnToggle = allChecked || atLimit;
  const checkLabel = clearOnToggle ? (zh ? "清除文献选择" : "Clear item selection")
    : holdings.length > LIBRARY_WORKBENCH_SELECTION_LIMIT
      ? (zh ? `选择前 ${LIBRARY_WORKBENCH_SELECTION_LIMIT} 项` : `Select first ${LIBRARY_WORKBENCH_SELECTION_LIMIT} items`)
      : (zh ? "全选已加载文献" : "Select all loaded items");
  const labels: Record<Column, string> = { title: zh ? "标题" : "Title", authors: zh ? "作者 / 责任者" : "Authors / contributors", date: zh ? "日期" : "Date",
    type: zh ? "资料类型" : "Material type", edition: zh ? "版本" : "Edition", publisher: zh ? "出版者" : "Publisher", filename: zh ? "原件文件名" : "Source filename" };
  let nextRowIndex = 2;
  const presentedRows = holdings.map((holding) => {
    const rowIndex = nextRowIndex++;
    const expanded = Boolean(renderRelated && expandedIds.has(holding.file.id));
    if (expanded) nextRowIndex++;
    return { holding, rowIndex, expanded };
  });
  function expand(id: string, expanded: boolean) {
    if (disabled || !renderRelated) return;
    setExpandedIds((current) => {
      if (current.has(id) === expanded) return current;
      const next = new Set(current);
      if (expanded) next.add(id); else next.delete(id);
      return next;
    });
  }

  function orderedSelection(ids: Set<string>): string[] {
    return holdings.filter((holding) => ids.has(holding.file.id)).slice(0, LIBRARY_WORKBENCH_SELECTION_LIMIT).map((holding) => holding.file.id);
  }

  function select(id: string, shift: boolean, additive: boolean, options?: { contextMenu?: true; pointerRow?: HTMLTableRowElement }) {
    if (disabled) return;
    if (shift) {
      const fromId = anchor.current && indices.has(anchor.current) ? anchor.current : activeId && indices.has(activeId) ? activeId : id;
      const from = indices.get(fromId) ?? 0;
      const to = indices.get(id) ?? from;
      const next = additive ? new Set(selectedIds) : new Set<string>();
      for (const holding of holdings.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(holding.file.id);
      anchor.current = fromId;
      onSelect(orderedSelection(next), id, { additive });
    } else if (additive) {
      const next = new Set(selectedIds);
      if (next.has(id)) next.delete(id);
      else if (orderedSelection(next).length < LIBRARY_WORKBENCH_SELECTION_LIMIT) next.add(id);
      anchor.current = id;
      onSelect(orderedSelection(next), id, { additive: true });
    } else {
      anchor.current = id;
      onSelect([id], id, { additive: false, ...options });
    }
  }

  function selectAll(active: string | null) {
    anchor.current = holdings[0]?.file.id ?? null;
    onSelect(holdings.slice(0, LIBRARY_WORKBENCH_SELECTION_LIMIT).map((holding) => holding.file.id), active, { additive: false });
  }

  function focusRow(id: string) {
    const row = rows.current.get(id);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }

  function contextMenu(holding: LibraryHolding, x: number, y: number, trigger: HTMLElement) {
    if (disabled) return;
    if (!selected.has(holding.file.id)) select(holding.file.id, false, false, { contextMenu: true });
    else onSelect(orderedSelection(new Set(selectedIds)), holding.file.id, { additive: true, contextMenu: true });
    onContextMenu(holding, x, y, trigger);
  }

  function keyDown(event: KeyboardEvent<HTMLTableElement>) {
    if (disabled || event.defaultPrevented || isImeKey(event.nativeEvent) || holdings.length === 0) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("button, input, select, textarea, [role='separator']")) return;
    const focusedId = target?.closest<HTMLTableRowElement>("[data-file-id]")?.dataset.fileId;
    const id = focusedId && indices.has(focusedId) ? focusedId : tabStop!;
    const index = indices.get(id) ?? 0;
    const current = holdings[index]!;
    const additive = event.ctrlKey || event.metaKey;
    let nextIndex: number | undefined;
    if (event.key === "ArrowDown") nextIndex = Math.min(holdings.length - 1, index + 1);
    else if (event.key === "ArrowUp") nextIndex = Math.max(0, index - 1);
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = holdings.length - 1;
    if (nextIndex !== undefined) {
      event.preventDefault();
      const nextId = holdings[nextIndex]!.file.id;
      if (additive && !event.shiftKey) onSelect(orderedSelection(new Set(selectedIds)), nextId, { additive: true });
      else select(nextId, event.shiftKey, additive);
      focusRow(nextId);
    } else if (renderRelated && focusedId && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
      event.preventDefault(); expand(id, event.key === "ArrowRight");
    } else if (event.key === "Enter") {
      event.preventDefault();
      const trigger = rows.current.get(id);
      if (trigger) onOpen(current, trigger);
    } else if (event.key === " ") {
      event.preventDefault(); select(id, event.shiftKey, !event.shiftKey || additive);
    } else if (additive && event.key.toLowerCase() === "a") {
      event.preventDefault(); selectAll(id);
    } else if (event.key === "Escape") {
      event.preventDefault(); onSelect([], id, { additive: false });
    } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      const trigger = rows.current.get(id);
      if (trigger) { const rect = trigger.getBoundingClientRect(); contextMenu(current, rect.left + 16, rect.top + 16, trigger); }
    }
  }

  function startResize(event: PointerEvent<HTMLSpanElement>, key: Column, next: Column) {
    if (disabled || event.button !== 0) return;
    event.preventDefault(); event.stopPropagation();
    drag.current = { key, next, x: event.clientX, width: Math.max(1, table.current?.getBoundingClientRect().width ?? 600), widths: { ...widths }, latest: widths };
    event.currentTarget.setPointerCapture(event.pointerId);
    setResizing(true);
  }

  function moveResize(event: PointerEvent<HTMLSpanElement>) {
    const start = drag.current;
    if (start && !disabled) {
      start.latest = resizePair(start.widths, start.key, start.next, (event.clientX - start.x) / start.width * visibleWidth);
      setWidths(start.latest);
    }
  }

  function finishResize() {
    const finished = drag.current;
    drag.current = null; setResizing(false);
    if (finished) onColumnWidthsChange?.(finished.latest);
  }

  function endResize(event: PointerEvent<HTMLSpanElement>) {
    finishResize();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  return <div className={`library-workbench-table${resizing ? " is-resizing" : ""}`}>
    <div className="lwt-scroll">
      <table ref={table} id={tableId} className="lwt-grid" style={columns.length > 4 ? { minWidth: 130 * columns.length } : undefined} role="grid" aria-label={zh ? `${library.name}文献列表` : `${library.name} catalogue`} aria-multiselectable="true" aria-disabled={disabled || undefined} aria-describedby={helpId} aria-colcount={columns.length} aria-rowcount={holdings.length ? nextRowIndex - 1 : 2} onKeyDown={keyDown}>
        <caption className="lwt-sr-only">{zh ? `Ctrl 或 Command 多选，Shift 连选；上下键移动，Enter 打开，Shift+F10 打开菜单。最多选择 ${LIBRARY_WORKBENCH_SELECTION_LIMIT} 项。` : `Ctrl or Command adds to selection; Shift selects a range. Arrow keys move, Enter opens, Shift+F10 opens the menu. Select up to ${LIBRARY_WORKBENCH_SELECTION_LIMIT} items.`}</caption>
        <colgroup>{columns.map((key) => <col key={key} className={`lwt-col-${key}`} style={{ width: `${percent(widths[key])}%` }} />)}</colgroup>
        <thead><tr role="row" aria-rowindex={1}>{columns.map((key, index) => {
          const next = columns[index + 1];
          const resizeLabel = zh ? `调整${labels[key]}列宽` : `Resize ${labels[key]} column`;
          const sorts = COLUMN_SORTS[key];
          return <th key={key} scope="col" role="columnheader" aria-label={labels[key]} className={`lwt-header lwt-header-${key}`} aria-sort={sorts ? sort === sorts[0] ? "ascending" : sort === sorts[1] ? "descending" : "none" : undefined}>
            {index === 0 && <label className="lwt-check" title={checkLabel}>
              <input type="checkbox" aria-label={checkLabel} checked={allChecked} disabled={disabled || !holdings.length}
                ref={(el) => { if (el) el.indeterminate = !allChecked && selectedCount > 0; }}
                onChange={() => clearOnToggle ? onSelect([], null, { additive: false }) : selectAll(null)} />
            </label>}
            {sorts ? <button type="button" className="lwt-sort" disabled={disabled} onClick={() => onSortChange(sort === sorts[0] ? sorts[1] : sorts[0])}><span>{labels[key]}</span><span aria-hidden="true">{sort === sorts[0] ? "▴" : sort === sorts[1] ? "▾" : ""}</span></button> : <span className="lwt-heading">{labels[key]}</span>}
            {next && <span className="lwt-resizer" role="separator" tabIndex={disabled ? -1 : 0} aria-label={resizeLabel} aria-orientation="vertical" aria-controls={tableId} aria-disabled={disabled || undefined} aria-valuemin={Math.round(percent(MIN_WIDTHS[key]))} aria-valuemax={Math.round(percent(widths[key] + widths[next] - MIN_WIDTHS[next]))} aria-valuenow={Math.round(percent(widths[key]))} aria-valuetext={`${Math.round(percent(widths[key]))}%`} onPointerDown={(event) => startResize(event, key, next)} onPointerMove={moveResize} onPointerUp={endResize} onPointerCancel={endResize} onLostPointerCapture={finishResize} onKeyDown={(event) => {
              if (disabled) return;
              const changed = event.key === "Home" ? { ...INITIAL_WIDTHS } : event.key === "ArrowLeft" || event.key === "ArrowRight" ? resizePair(widths, key, next, (event.key === "ArrowRight" ? 1 : -1) * (event.shiftKey ? 5 : 1) * visibleWidth / 100) : null;
              if (changed) { event.preventDefault(); setWidths(changed); onColumnWidthsChange?.(changed); }
            }} />}
          </th>;
        })}</tr></thead>
        <tbody>{holdings.length === 0 ? <tr className="lwt-empty" role="row" aria-rowindex={2}><td role="gridcell" colSpan={columns.length} aria-colspan={columns.length}>{zh ? "此视图中没有文献" : "No items in this view"}</td></tr> : presentedRows.map(({ holding, rowIndex, expanded }) => {
          const id = holding.file.id;
          const title = holding.canonicalTitle?.trim() || holding.catalogueDisplayTitle?.trim() || holding.file.displayName;
          const authors = (holding.contributorLabels?.length ? holding.contributorLabels : holding.authorLabels).join("、");
          const date = holding.date ?? "";
          const typeKey = libraryMaterialKey(holding.materialClass, holding.materialType);
          const type = typeKey ? translate(language, typeKey) : "";
          const facts: Record<Column, string> = { title, authors, date, type, edition: holding.editionStatement ?? "", publisher: holding.publisher ?? "", filename: holding.file.displayName };
          const primary = columns[0]!;
          const scripts = columns.map(key => scriptFor(facts[key]));
          const mongolian = scripts.includes("mongolian");
          const tibetan = scripts.includes("tibetan");
          const relatedId = `${instanceId}-related-${id}`;
          return <Fragment key={id}><tr ref={(element) => { if (element) rows.current.set(id, element); else rows.current.delete(id); }} role="row" aria-rowindex={rowIndex} aria-expanded={renderRelated ? expanded : undefined} aria-selected={selected.has(id)} tabIndex={tabStop === id ? 0 : -1} data-file-id={id} className={`lwt-row${activeId === id ? " is-active" : ""}${mongolian ? " has-mongolian" : ""}${tibetan ? " has-tibetan" : ""}`} onClick={(event) => {
            if (event.detail === 1) firstClick.current = id;
            if (event.detail === 2 && firstClick.current !== id) return;
            select(id, event.shiftKey, event.ctrlKey || event.metaKey, event.detail ? { pointerRow: event.currentTarget } : undefined);
            event.currentTarget.focus({ preventScroll: true });
          }} onDoubleClick={(event) => {
            // A late layout shift must never redirect a double-click to a different record.
            if (!disabled && (!event.detail || firstClick.current === id)) onOpen(holding, event.currentTarget);
          }} onContextMenu={(event) => { event.preventDefault(); contextMenu(holding, event.clientX, event.clientY, event.currentTarget); }}>
            <td role="gridcell" className={`lwt-cell lwt-primary lwt-${primary}`}><div className="lwt-title-content">
              <label className="lwt-check" onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()} onContextMenu={(event) => event.stopPropagation()}>
                <input type="checkbox" aria-label={zh ? `选择「${title}」` : `Select ${title}`} checked={selected.has(id)}
                  tabIndex={tabStop === id ? 0 : -1} disabled={disabled || (atLimit && !selected.has(id))}
                  onChange={() => select(id, false, true)} />
              </label>
              {renderRelated && <button type="button" className="lwt-related-toggle" disabled={disabled} tabIndex={tabStop === id ? 0 : -1} aria-expanded={expanded} aria-controls={expanded ? relatedId : undefined} aria-label={zh ? `${expanded ? "收起" : "展开"}关联资料：${title}` : `${expanded ? "Hide" : "Show"} related resources: ${title}`} onClick={(event) => { event.stopPropagation(); expand(id, !expanded); }} onDoubleClick={(event) => event.stopPropagation()} onContextMenu={(event) => event.stopPropagation()} onKeyDown={(event) => { event.stopPropagation(); if (event.key === "ArrowRight" || event.key === "ArrowLeft") { event.preventDefault(); expand(id, event.key === "ArrowRight"); } }}><span aria-hidden="true">{expanded ? "⌄" : "›"}</span></button>}
              <div className="lwt-title-main"><ScriptText text={facts[primary]} className="lwt-title-text" />{primary !== "authors" && columns.includes("authors") && authors && <ScriptText text={authors} className="lwt-mobile-authors" />}<span className="lwt-mobile-facts">{columns.filter(key => key !== primary && key !== "authors").map(key => facts[key]).filter(Boolean).join(" · ")}</span></div></div></td>
            {columns.slice(1).map(key => <td key={key} role="gridcell" className={`lwt-cell lwt-${key}`} title={facts[key]}>
              {key === "type" || key === "date" ? facts[key] : <ScriptText text={facts[key]}/>}
            </td>)}
          </tr>{expanded && renderRelated && <tr id={relatedId} className="lwt-related-row" role="row" aria-rowindex={rowIndex + 1}><td role="gridcell" colSpan={columns.length} aria-colspan={columns.length}><div className="lwt-related-content" inert={disabled || undefined} onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()} onContextMenu={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>{renderRelated(holding)}</div></td></tr>}</Fragment>;
        })}</tbody>
      </table>
      {pageEnd}
    </div>
    <div className="lwt-status"><span id={helpId} aria-live="polite">{zh ? `${holdings.length} 项文献 · 已选 ${selectedCount} 项` : `${holdings.length} ${holdings.length === 1 ? "item" : "items"} · ${selectedCount} selected`}{atLimit ? zh ? ` · 最多 ${LIBRARY_WORKBENCH_SELECTION_LIMIT} 项` : ` · Maximum ${LIBRARY_WORKBENCH_SELECTION_LIMIT} items` : ""}</span>
      <button className="lwt-columns-trigger" type="button" popoverTarget={`${instanceId}-columns`} disabled={disabled}>{zh ? "显示列" : "Columns"}</button>
      <fieldset className="lwt-columns-picker" id={`${instanceId}-columns`} popover="auto">
        <legend>{zh ? "显示列" : "Visible columns"}</legend>
        {COLUMNS.map(key => <label key={key}><input type="checkbox" checked={columns.includes(key)} disabled={disabled || (columns.length === 1 && columns[0] === key)} onChange={() => toggleColumn(key)}/>{labels[key]}</label>)}
      </fieldset>
    </div>
  </div>;
}
