import { isImeKey } from "../ime-key.ts";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { PdfReader, type PdfHighlight } from "../pdf-reader.tsx";
import { useLanguage } from "../i18n-react.tsx";
import "./prototype-reader.css";

type PrototypeReaderProps = {
  document: { id: string; title: string; url: string; size: number };
  page: number;
  onPageChange: (page: number) => void;
};
type LocalNote = { id: string; page: number; body: string };
type PageThumbnail = { page: number; image: string };

/** Prototype boundary:
 * - Reuse PdfReader's loading, page/zoom/rotation, text selection, outline,
 *   native-text search/export and highlight geometry without engine changes.
 * - Notes/highlights and visited-page previews are session-local synthetic UI.
 * - Full thumbnail generation, durable research state, OCR pairing and final
 *   typography/design remain separate integration work after Owner approval.
 * The parent keeps document tabs mounted. A source change gets fresh local
 * state; page changes keep the same PdfReader and its zoom/rotation. */
export function PrototypeReader(props: PrototypeReaderProps) {
  return <PrototypeDocumentReader key={`${props.document.id}:${props.document.url}`} {...props} />;
}

function PrototypeDocumentReader({ document: source, page, onPageChange }: PrototypeReaderProps) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const root = useRef<HTMLDivElement>(null);
  const pageTrigger = useRef<HTMLButtonElement>(null);
  const notesTrigger = useRef<HTMLButtonElement>(null);
  const noteInput = useRef<HTMLTextAreaElement>(null);
  const navigationHeading = useRef<HTMLHeadingElement>(null);
  const notesHeading = useRef<HTMLHeadingElement>(null);
  const currentPage = useRef(page); currentPage.current = page;
  const thumbnailFrame = useRef<number | null>(null);
  const localSequence = useRef(0);
  const [pageCount, setPageCount] = useState<number | null>(null);
  const [paintedPage, setPaintedPage] = useState<number | null>(null);
  const [navigationOpen, setNavigationOpen] = useState(false);
  const [navigationView, setNavigationView] = useState<"pages" | "thumbnails">("thumbnails");
  const [notesOpen, setNotesOpen] = useState(false);
  const [notesView, setNotesView] = useState<"notes" | "highlights" | "ocr">("notes");
  const [notes, setNotes] = useState<LocalNote[]>([]);
  const [highlights, setHighlights] = useState<PdfHighlight[]>([]);
  const [thumbnails, setThumbnails] = useState<PageThumbnail[]>([]);
  const [draft, setDraft] = useState("");
  const [draftPage, setDraftPage] = useState(page);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");

  useEffect(() => () => { if (thumbnailFrame.current !== null) window.cancelAnimationFrame(thumbnailFrame.current); }, []);
  useEffect(() => {
    if (navigationOpen) navigationHeading.current?.focus({ preventScroll: true });
  }, [navigationOpen]);
  useEffect(() => {
    if (notesOpen) notesHeading.current?.focus({ preventScroll: true });
  }, [notesOpen]);

  // Only derive a small preview from an already painted page. No second PDF
  // loader, offscreen page rendering, text extraction or background corpus work.
  const pagePainted = (physicalPage: number) => {
    setPaintedPage(physicalPage);
    if (thumbnailFrame.current !== null) window.cancelAnimationFrame(thumbnailFrame.current);
    thumbnailFrame.current = window.requestAnimationFrame(() => {
      thumbnailFrame.current = null;
      if (currentPage.current !== physicalPage) return;
      const painted = root.current?.querySelector<HTMLCanvasElement>(".pdf-reader__sheet canvas");
      if (!painted?.width || !painted.height) return;
      try {
        const thumbnail = window.document.createElement("canvas");
        const scale = Math.min(128 / painted.width, 176 / painted.height);
        thumbnail.width = Math.max(1, Math.round(painted.width * scale));
        thumbnail.height = Math.max(1, Math.round(painted.height * scale));
        const context = thumbnail.getContext("2d");
        if (!context) return;
        context.drawImage(painted, 0, 0, thumbnail.width, thumbnail.height);
        const image = thumbnail.toDataURL("image/jpeg", 0.65);
        thumbnail.width = thumbnail.height = 0;
        setThumbnails((items) => [...items.filter((item) => item.page !== physicalPage), { page: physicalPage, image }].slice(-12));
      } catch { /* The reading canvas remains usable when a preview cannot be captured. */ }
    });
  };
  const closeNavigation = () => { setNavigationOpen(false); pageTrigger.current?.focus(); };
  const closeNotes = () => {
    setNotesOpen(false);
    if (notesTrigger.current?.getClientRects().length) notesTrigger.current.focus();
    else root.current?.querySelector<HTMLButtonElement>(".pdf-reader__menu-anchor > button")?.focus();
  };
  const newNote = () => {
    setNavigationOpen(false); setNotesOpen(true); setNotesView("notes"); setNotice("");
    // Keep an unsaved draft when the user returns to the notebook.
    if (!draft.trim() && !editingId) setDraftPage(paintedPage ?? page);
    window.requestAnimationFrame(() => noteInput.current?.focus({ preventScroll: true }));
  };
  const saveNote = (event: FormEvent) => {
    event.preventDefault();
    const body = draft.trim(); if (!body) return;
    const note = { id: editingId ?? `${source.id}:note:${++localSequence.current}`, page: draftPage, body };
    setNotes((items) => editingId ? items.map((item) => item.id === editingId ? note : item) : [...items, note]);
    setDraft(""); setEditingId(null); setDraftPage(page);
    setNotice(zh ? "已保存在本次原型中" : "Saved in this prototype session");
  };
  const showOcrInfo = () => { setNotesOpen(true); setNotesView("ocr"); setNavigationOpen(false); };
  const firstPage = Math.max(1, Math.min(page - 15, Math.max(1, (pageCount ?? 1) - 39)));
  const visiblePages = Array.from({ length: Math.min(40, Math.max(0, (pageCount ?? 0) - firstPage + 1)) }, (_, index) => firstPage + index);

  return <div ref={root} className={`zpr${navigationOpen ? " zpr--navigation" : ""}${notesOpen ? " zpr--notes" : ""}`} data-document-id={source.id} onKeyDown={(event) => {
    if (isImeKey(event.nativeEvent)) return;
    if (event.key === "Escape" && (notesOpen || navigationOpen)) {
      event.preventDefault(); event.stopPropagation(); if (notesOpen) closeNotes(); else closeNavigation();
    }
  }}>
    <div className="zpr__engine" onClickCapture={(event) => {
      const target = event.target instanceof Element ? event.target : null;
      // Let the reader's native search/menu surface own its context when opened.
      if (target?.closest(".pdf-reader__menu-anchor, .pdf-reader__primary-actions > button:first-child")) { setNotesOpen(false); setNavigationOpen(false); }
    }} onKeyDownCapture={(event) => {
      if (!isImeKey(event.nativeEvent) && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") { setNotesOpen(false); setNavigationOpen(false); }
    }}>
      <PdfReader url={source.url} title={source.title} page={page} onPageChange={onPageChange} onDocumentLoaded={setPageCount} onPageRendered={pagePainted} onPageUnavailable={() => setPaintedPage(null)} highlights={highlights}
        onCreateHighlight={(value) => { setHighlights((items) => [...items, { ...value, id: `${source.id}:highlight:${++localSequence.current}` }]); }}
        onDeleteHighlight={(value) => { setHighlights((items) => items.filter((item) => item.id !== value.id)); }} onNewNote={newNote} />
    </div>
    <button ref={pageTrigger} type="button" className="zpr__edge-button zpr__navigation-trigger" aria-label={zh ? "页面导航与缩略图" : "Pages and thumbnails"} title={zh ? "页面导航与缩略图" : "Pages and thumbnails"} aria-expanded={navigationOpen} onClick={() => { setNavigationOpen((value) => !value); setNotesOpen(false); }}><PanelIcon /></button>
    <button ref={notesTrigger} type="button" className="zpr__edge-button zpr__notes-trigger" aria-label={zh ? "笔记与标注" : "Notes and annotations"} title={zh ? "笔记与标注" : "Notes and annotations"} aria-expanded={notesOpen} onClick={() => { setNotesOpen((value) => !value); setNavigationOpen(false); }}><PanelIcon right /></button>

    {navigationOpen && <aside className="zpr__navigation" aria-label={zh ? "文档页面导航" : "Document page navigation"}>
      <header className="zpr__panel-heading"><h3 ref={navigationHeading} tabIndex={-1}>{zh ? "页面" : "Pages"}</h3><button type="button" aria-label={zh ? "关闭页面导航" : "Close page navigation"} onClick={closeNavigation}>×</button></header>
      <div className="zpr__panel-tabs" role="group" aria-label={zh ? "页面导航方式" : "Page navigation view"}><button type="button" aria-pressed={navigationView === "thumbnails"} onClick={() => setNavigationView("thumbnails")}>{zh ? "缩略图" : "Thumbnails"}</button><button type="button" aria-pressed={navigationView === "pages"} onClick={() => setNavigationView("pages")}>{zh ? "页码" : "Page numbers"}</button></div>
      <div className="zpr__panel-scroll">
        <p className="zpr__hint">{zh ? "内嵌目录：更多阅读工具 → 文档目录。" : "Embedded outline: More reading tools → Document outline."}</p>
        {navigationView === "thumbnails" ? <><div className="zpr__thumbnails">{[...thumbnails].sort((a, b) => a.page - b.page).map((item) => <button type="button" key={item.page} aria-current={page === item.page ? "page" : undefined} onClick={() => onPageChange(item.page)}><img src={item.image} alt={zh ? `PDF第${item.page}页缩略图` : `Thumbnail of PDF page ${item.page}`} /><span>{item.page}</span></button>)}</div><p className="zpr__hint">{zh ? "显示最近阅读过的12页真实缩略图；打开其他页后继续生成。" : "Real previews of up to 12 visited pages. Open another page to add its preview."}</p></> : <><div className="zpr__page-grid">{visiblePages.map((value) => <button type="button" key={value} aria-current={value === page ? "page" : undefined} onClick={() => onPageChange(value)}>{value}</button>)}</div><p className="zpr__hint">{zh ? `共${pageCount ?? "—"}页；显示当前页附近页码。可用工具栏跳到任意页。` : `${pageCount ?? "—"} pages; nearby pages shown. Use the toolbar to jump to any page.`}</p></>}
      </div>
    </aside>}

    {notesOpen && <aside className="zpr__notebook" aria-label={zh ? "原型笔记本" : "Prototype notebook"}>
      <header className="zpr__panel-heading"><h3 ref={notesHeading} tabIndex={-1}>{zh ? "笔记与标注" : "Notes and annotations"}</h3><button type="button" aria-label={zh ? "关闭笔记侧栏" : "Close notebook"} onClick={closeNotes}>×</button></header>
      <div className="zpr__panel-tabs" role="group" aria-label={zh ? "笔记本内容" : "Notebook contents"}><button type="button" aria-pressed={notesView === "notes"} onClick={() => setNotesView("notes")}>{zh ? "笔记" : "Notes"} {notes.length || ""}</button><button type="button" aria-pressed={notesView === "highlights"} onClick={() => setNotesView("highlights")}>{zh ? "标注" : "Annotations"} {highlights.length || ""}</button><button type="button" aria-pressed={notesView === "ocr"} onClick={showOcrInfo}>OCR</button></div>
      <div className="zpr__panel-scroll">
        {notesView === "notes" && <><p className="zpr__hint">{zh ? "原型笔记仅保留在本次页面，不写入资料库。" : "Prototype notes stay in this page session and do not write to the Library."}</p><form className="zpr__note-form" onSubmit={saveNote}><label>{zh ? `PDF 第${draftPage}页` : `PDF page ${draftPage}`}<textarea ref={noteInput} aria-label={zh ? "原型笔记内容" : "Prototype note text"} rows={7} maxLength={20000} value={draft} onChange={(event) => setDraft(event.target.value)} placeholder={zh ? "记下此页的想法…" : "Write a note about this page…"} /></label><div><button type="submit" disabled={!draft.trim()}>{zh ? "保存笔记" : "Save note"}</button>{(draft || editingId) && <button type="button" onClick={() => { setDraft(""); setEditingId(null); setDraftPage(page); }}>{zh ? "清空草稿" : "Clear draft"}</button>}</div></form>{notice && <p className="zpr__notice" role="status">{notice}</p>}<ol className="zpr__notes">{notes.map((note) => <li key={note.id}><button type="button" className="zpr__page-link" onClick={() => onPageChange(note.page)}>{zh ? `第${note.page}页` : `Page ${note.page}`}</button><p>{note.body}</p><button type="button" className="zpr__text-action" onClick={() => { setEditingId(note.id); setDraftPage(note.page); setDraft(note.body); setNotice(""); noteInput.current?.focus(); }}>{zh ? "编辑" : "Edit"}</button></li>)}</ol></>}
        {notesView === "highlights" && <><p className="zpr__hint">{zh ? "选择PDF原文，使用工具栏的“高亮选文”。标注仅保留在此原型中。" : "Select PDF text and choose Highlight selection. Annotations remain local to this prototype."}</p><ol className="zpr__notes">{highlights.map((item) => <li key={item.id}><button type="button" className="zpr__page-link" onClick={() => onPageChange(item.physicalPage)}>{zh ? `第${item.physicalPage}页` : `Page ${item.physicalPage}`}</button><blockquote>{item.text}</blockquote><button type="button" className="zpr__text-action" onClick={() => setHighlights((items) => items.filter((value) => value.id !== item.id))}>{zh ? "移除此原型标注" : "Remove prototype annotation"}</button></li>)}</ol>{!highlights.length && <p className="zpr__empty">{zh ? "尚无标注" : "No annotations yet"}</p>}</>}
        {notesView === "ocr" && <div className="zpr__ocr-info"><strong>{zh ? "此原型未连接OCR" : "OCR is not connected in this prototype"}</strong><p>{zh ? "这里不运行识别、不调用模型，也不提交当前页或整书任务。当前PDF的原生文字仍可直接选择、搜索与复制。" : "No recognition, model calls or page/book jobs run here. Native PDF text remains available for selection, search and copying."}</p></div>}
      </div>
    </aside>}
  </div>;
}

function PanelIcon({ right = false }: { right?: boolean }) {
  return <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.3"><rect x="2.5" y="3.5" width="15" height="13" rx="1" /><path d={right ? "M12.5 4v12" : "M7.5 4v12"} /></svg>;
}
