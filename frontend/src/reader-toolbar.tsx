import { isImeKey } from "./ime-key.ts";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";

export type ReaderPanel = "search" | "highlights" | "outline" | "thumbnails" | "ocr" | "ai" | "recognized-text" | "device-ocr" | "device-book" | null;
export type ReaderOcrView = "page" | "book";

type IconName = "recognition" | "previous" | "next" | "search" | "highlight" | "note" | "evidence" | "more" | "outline" | "thumbnails" | "close" | "assistant" | "translation";
export function ReaderIcon({ name }: { name: IconName }) {
  const paths: Record<IconName, string> = {
    previous: "M14 5 7 12l7 7", next: "m10 5 7 7-7 7",
    search: "M16.5 16.5 21 21M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Z",
    highlight: "m7 15 8-10 4 4-9 8-3-2Zm0 0-3 5h6M3 22h18",
    note: "M5 3h10l4 4v14H5V3Zm10 0v5h4M8 12h8m-8 4h6",
    evidence: "M4 5h16v14H4V5Zm4 4h8M8 13h5M16 12v6m-3-3h6",
    more: "M5 11v2m7-2v2m7-2v2", outline: "M8 5h13M8 12h13M8 19h13M3 5h1M3 12h1M3 19h1",
    thumbnails: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
    close: "m6 6 12 12M6 18 18 6",
    recognition: "M4 8V4h4m8 0h4v4m0 8v4h-4m-8 0H4v-4M8 9h8m-8 3h8m-8 3h5",
    translation: "M3 5h11M8.5 2v3M5 8c1 3 4 6 7 7m0-10c0 4-3 9-8 12m9 4 4-12h1l4 12m-8-4h7",
    assistant: "M10 3.5 11.6 8 16 9.5 11.6 11 10 15.5 8.4 11 4 9.5 8.4 8 10 3.5ZM17.5 13l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2Z",
  };
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}

export interface ReaderToolbarProps {
  zh: boolean;
  /** Further actions on the document. With them the assistant's own button in the title row is enough. */
  actions?: ReactNode;
  page: number;
  pageDraft: string;
  pageCount: number | null;
  navigationPending: boolean;
  ready: boolean;
  busy: boolean;
  renderedScale: number;
  fitWidth: boolean;
  selection: boolean;
  canHighlight: boolean;
  saving: boolean;
  hasHighlights: boolean;
  highlightCount: number;
  showHighlights: boolean;
  /** Where text recognition opens; absent without any way of recognising a page. */
  ocrPanel?: "device-ocr" | "device-book" | "ocr" | undefined;
  /** Text without a position on the page can be quoted, not highlighted. */
  highlightable?: boolean;
  hasAssistant?: boolean;
  focusReading: boolean;
  activePanel: ReaderPanel;
  onPageDraft: (value: string) => void;
  onSubmitPage: (event: FormEvent) => void;
  onNavigate: (page: number) => void;
  onZoom: (delta: number) => void;
  onFitWidth: () => void;
  onCopy: () => void;
  onHighlight: () => void;
  onNewNote?: (() => void) | undefined;
  onTranslation?: (() => void) | undefined;
  translationOpen?: boolean | undefined;
  onSaveEvidence?: (() => void) | undefined;
  evidenceSelectionNeeded?: boolean;
  onRotate: (direction: "left" | "right") => void;
  onShowHighlights: (value: boolean) => void;
  onOpenPanel: (panel: Exclude<ReaderPanel, null>, trigger: HTMLElement | null, ocrView?: ReaderOcrView) => void;
}

export function ReaderToolbar(props: ReaderToolbarProps) {
  const { zh } = props;
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const closeMore = (restore = false) => { setMoreOpen(false); if (restore) moreRef.current?.focus(); };
  useEffect(() => { if (props.focusReading) setMoreOpen(false); }, [props.focusReading]);
  useEffect(() => {
    if (!moreOpen) return;
    menuRef.current?.focus();
    const outside = (event: PointerEvent) => { if (event.target instanceof Node && !anchorRef.current?.contains(event.target)) setMoreOpen(false); };
    window.document.addEventListener("pointerdown", outside);
    return () => window.document.removeEventListener("pointerdown", outside);
  }, [moreOpen]);
  const openPanel = (panel: Exclude<ReaderPanel, null>, ocrView?: ReaderOcrView) => {
    setMoreOpen(false);
    props.onOpenPanel(panel, moreRef.current, ocrView);
  };
  const zoomControls = (compact = false) => <div className={compact ? "pdf-reader__menu-zoom" : "pdf-reader__zoom"} role="group" aria-label={zh ? "页面缩放" : "Page zoom"}>
    <button type="button" className="pdf-reader__icon-button" disabled={!props.ready || props.renderedScale <= 0.25} onClick={() => props.onZoom(-0.25)} aria-label={zh ? "缩小" : "Zoom out"}>−</button>
    <span className="pdf-reader__scale" aria-live="off">{Math.round(props.renderedScale * 100)}%</span>
    <button type="button" className="pdf-reader__icon-button" disabled={!props.ready || props.renderedScale >= 4} onClick={() => props.onZoom(0.25)} aria-label={zh ? "放大" : "Zoom in"}>+</button>
    <button type="button" className="pdf-reader__text-button" disabled={!props.ready} aria-pressed={props.fitWidth} onClick={props.onFitWidth}>{zh ? "适宽" : "Fit width"}</button>
  </div>;
  return <div className="pdf-reader__toolbar" role="toolbar" aria-label={zh ? "阅读工具" : "Reading tools"} onKeyDown={(event) => {
    if (!isImeKey(event.nativeEvent) && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") setMoreOpen(false);
  }}>
    <form className="pdf-reader__navigation" onSubmit={props.onSubmitPage} aria-label={zh ? "PDF 页码导航" : "PDF page navigation"}>
      <button type="button" className="pdf-reader__icon-button" disabled={!props.pageCount || props.page <= 1 || props.navigationPending} onClick={() => props.onNavigate(props.page - 1)} aria-label={zh ? "上一页" : "Previous page"} title={zh ? "上一页（← / Page Up）" : "Previous page (← / Page Up)"}><ReaderIcon name="previous" /></button>
      <label className="pdf-reader__page-label"><span className="pdf-reader__sr-only">{zh ? "页码" : "Page"}</span><input aria-label={zh ? "PDF 页码" : "PDF page number"} type="number" min={1} max={props.pageCount ?? 1} step={1} required disabled={!props.pageCount || props.navigationPending} value={props.pageDraft} onChange={(event) => props.onPageDraft(event.target.value)} onBlur={() => { if (props.pageDraft !== String(props.page)) props.onNavigate(Number(props.pageDraft)); }} /><span className="pdf-reader__total">/ {props.pageCount ?? "—"}</span></label>
      <button type="button" className="pdf-reader__icon-button" disabled={!props.pageCount || props.page >= props.pageCount || props.navigationPending} onClick={() => props.onNavigate(props.page + 1)} aria-label={zh ? "下一页" : "Next page"} title={zh ? "下一页（→ / Page Down）" : "Next page (→ / Page Down)"}><ReaderIcon name="next" /></button>
    </form>
    {zoomControls()}
    <div className="pdf-reader__primary-actions">
      <button type="button" className="pdf-reader__icon-button" disabled={!props.ready} aria-expanded={props.activePanel === "thumbnails"} aria-label={zh ? "页面缩略图" : "Page thumbnails"} title={zh ? "页面缩略图" : "Page thumbnails"} onClick={(event) => { setMoreOpen(false); props.onOpenPanel("thumbnails", event.currentTarget); }}><ReaderIcon name="thumbnails" /></button>
      <button type="button" className="pdf-reader__icon-button" aria-expanded={props.activePanel === "search"} aria-label={zh ? "搜索 / 导出" : "Search / export"} title={zh ? "搜索文内文字" : "Search document text"} onClick={(event) => props.onOpenPanel("search", event.currentTarget)}><ReaderIcon name="search" /></button>
      {props.canHighlight && <button type="button" className="pdf-reader__icon-button pdf-reader__wide-action" disabled={!props.selection || props.highlightable === false || props.busy || props.saving} onMouseDown={(event) => event.preventDefault()} onClick={props.onHighlight} aria-label={zh ? "高亮选文" : "Highlight selection"} title={zh ? "高亮选文" : "Highlight selection"}><ReaderIcon name="highlight" /></button>}
      {props.onTranslation && <button type="button" className="pdf-reader__icon-button" aria-expanded={props.translationOpen} disabled={props.busy}
        onMouseDown={event => event.preventDefault()} onClick={props.onTranslation} aria-label={zh ? "对照译文与页码映射" : "Translation & Page Map"} title={zh ? "对照译文与页码映射" : "Translation & Page Map"}><ReaderIcon name="translation" /></button>}
      {props.hasAssistant && !props.actions && <button type="button" className="pdf-reader__icon-button pdf-reader__wide-action" disabled={!props.ready} aria-expanded={props.activePanel === "ai"} onMouseDown={(event) => event.preventDefault()} onClick={(event) => { setMoreOpen(false); props.onOpenPanel("ai", event.currentTarget); }} aria-label={zh ? "AI 助手" : "AI assistant"} title={zh ? "AI 助手：翻译、解释或概括选中的文字" : "AI assistant: translate, explain or summarize the selection"}><ReaderIcon name="assistant" /></button>}
      {props.onNewNote && <button type="button" className="pdf-reader__icon-button pdf-reader__wide-action" disabled={props.busy} onMouseDown={event => event.preventDefault()} onClick={props.onNewNote} aria-label={zh ? "新建笔记" : "New note"} title={zh ? "新建笔记" : "New note"}><ReaderIcon name="note" /></button>}
      {props.onSaveEvidence && <button type="button" className="pdf-reader__text-button pdf-reader__wide-action" disabled={!props.ready || props.busy || props.evidenceSelectionNeeded} onMouseDown={(event) => event.preventDefault()} onClick={props.onSaveEvidence} title={props.evidenceSelectionNeeded ? (zh ? "请先选中原文" : "Select original text first") : (zh ? "存为写作证据卡" : "Save as a writing evidence card")}>{zh ? "存为证据卡" : "Save evidence"}</button>}
      {props.actions}
      <div className="pdf-reader__menu-anchor" ref={anchorRef}>
        <button ref={moreRef} type="button" onMouseDown={event => event.preventDefault()} className="pdf-reader__icon-button" aria-expanded={moreOpen} aria-haspopup="dialog" aria-label={zh ? "更多阅读工具" : "More reading tools"} title={zh ? "更多阅读工具" : "More reading tools"} onClick={() => setMoreOpen((value) => !value)}><ReaderIcon name="more" /></button>
        {moreOpen && <div ref={menuRef} className="pdf-reader__more-popover" role="dialog" aria-label={zh ? "更多阅读工具" : "More reading tools"} tabIndex={-1} onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeMore(true); } }}>
          <div className="pdf-reader__popover-heading"><strong>{zh ? "阅读工具" : "Reading tools"}</strong><button type="button" className="pdf-reader__icon-button" aria-label={zh ? "关闭更多工具" : "Close reading tools"} onClick={() => closeMore(true)}><ReaderIcon name="close" /></button></div>
          <div className="pdf-reader__compact-tools">{zoomControls(true)}
            {props.canHighlight && <button type="button" disabled={!props.selection || props.highlightable === false || props.busy || props.saving} onMouseDown={(event) => event.preventDefault()} onClick={() => { props.onHighlight(); closeMore(true); }}>{zh ? "高亮选文" : "Highlight selection"}</button>}
            {props.onNewNote && <button type="button" disabled={props.busy} onMouseDown={event => event.preventDefault()} onClick={() => { props.onNewNote?.(); closeMore(); }}>{zh ? "新建笔记" : "New note"}</button>}
            {props.onSaveEvidence && <button type="button" disabled={!props.ready || props.busy || props.evidenceSelectionNeeded} onMouseDown={(event) => event.preventDefault()} onClick={() => { props.onSaveEvidence?.(); closeMore(); }}>{zh ? "存为证据卡" : "Save as evidence card"}</button>}
          </div>
          <div className="pdf-reader__menu-section">
            <button type="button" onClick={() => openPanel("outline")}><ReaderIcon name="outline" />{zh ? "文档目录" : "Document outline"}</button>
            {props.hasAssistant && <button type="button" disabled={!props.ready} onMouseDown={(event) => event.preventDefault()} onClick={() => openPanel("ai")}><ReaderIcon name="assistant" />{zh ? "AI 助手" : "AI assistant"}</button>}
            {props.hasHighlights && <button type="button" onClick={() => openPanel("highlights")}><ReaderIcon name="highlight" />{zh ? "我的高亮" : "My highlights"}<small>{props.highlightCount}</small></button>}
            {props.ocrPanel && <button type="button" onClick={() => openPanel(props.ocrPanel!, props.ocrPanel === "device-book" ? "book" : "page")}><ReaderIcon name="recognition" />{zh ? "识别文字（OCR）" : "Recognize text (OCR)"}</button>}
          </div>
          <div className="pdf-reader__menu-section">
            <button type="button" disabled={!props.selection || props.busy} onMouseDown={(event) => event.preventDefault()} onClick={() => { props.onCopy(); closeMore(true); }}>{zh ? "复制选文" : "Copy selection"}</button>
            {props.hasHighlights && <button type="button" aria-pressed={props.showHighlights} onClick={() => props.onShowHighlights(!props.showHighlights)}>{zh ? "显示高亮" : "Show highlights"}<small>{props.showHighlights ? (zh ? "开" : "On") : (zh ? "关" : "Off")}</small></button>}
            <button type="button" disabled={props.busy} onClick={() => { props.onRotate("left"); closeMore(true); }}>{zh ? "向左旋转" : "Rotate left"}</button>
            <button type="button" disabled={props.busy} onClick={() => { props.onRotate("right"); closeMore(true); }}>{zh ? "向右旋转" : "Rotate right"}</button>
            <button type="button" onClick={() => openPanel("search")}>{zh ? "导出原生文字" : "Export native text"}</button>
          </div>
        </div>}
      </div>
    </div>
  </div>;
}
