import { useEffect, useRef, useState } from "react";
import type { LocalOcrApi, LocalOcrBook } from "./local-ocr-api.ts";
import { buildOcrXmlExport, OCR_XML_EXPORT_LIMITS, type OcrExportImageSource, type OcrXmlFormat } from "./ocr-xml-export.ts";

function exportMessage(code: string, zh: boolean) {
  const messages: Record<string, [string, string]> = {
    export_range_invalid: ["页码范围无效。", "The page range is not valid."],
    export_range_too_large: [`一次最多导出${OCR_XML_EXPORT_LIMITS.maxPages}页。`, `Export at most ${OCR_XML_EXPORT_LIMITS.maxPages} pages at a time.`],
    export_no_saved_pages: ["这个范围内没有已保存的识别页。", "No saved OCR pages in this range."],
    export_cancelled: ["已取消导出。", "Export cancelled."],
    ocr_frame_changed: ["原件已切换或关闭，请重新打开后导出。", "The source changed or closed. Reopen it, then export."],
    source_changed: ["原件版本已变化，请重新打开资料。", "Source version changed. Reopen the resource."],
  };
  return messages[code]?.[zh ? 0 : 1] ?? (zh ? "导出未完成，请稍后重试。" : "Export did not finish. Try again later.");
}

/** PAGE XML / ALTO with matching page images, as one ZIP saved locally (ADR-050 amendment). */
export function OcrXmlExportControls({ api, book, images, savedPages, zh }: {
  api: Pick<LocalOcrApi, "bookProgress" | "result">; book: LocalOcrBook; images: OcrExportImageSource | null; savedPages: readonly number[]; zh: boolean;
}) {
  const first = savedPages.length ? Math.min(...savedPages) : 1;
  const last = savedPages.length ? Math.max(...savedPages) : book.pageCount;
  const [from, setFrom] = useState(first), [to, setTo] = useState(Math.min(last, first + OCR_XML_EXPORT_LIMITS.maxPages - 1));
  const [running, setRunning] = useState<{ done: number; total: number } | null>(null), [notice, setNotice] = useState("");
  const abort = useRef<AbortController | null>(null), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; abort.current?.abort(); }; }, []);
  useEffect(() => { abort.current?.abort(); setFrom(first); setTo(Math.min(last, first + OCR_XML_EXPORT_LIMITS.maxPages - 1)); setNotice(""); }, [book.resourceId, book.sourceId]);
  const count = to - from + 1;
  const invalid = !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from || to > book.pageCount;
  const tooLarge = !invalid && count > OCR_XML_EXPORT_LIMITS.maxPages;
  const run = async (format: OcrXmlFormat) => {
    if (!images || running || invalid || tooLarge) return;
    const controller = new AbortController(); abort.current = controller;
    setRunning({ done: 0, total: 0 }); setNotice("");
    try {
      const result = await buildOcrXmlExport({ api, book, images, format, from, to, signal: controller.signal,
        onProgress: (done, total) => { if (mounted.current && abort.current === controller) setRunning({ done, total }); } });
      if (!mounted.current || controller.signal.aborted) return;
      const url = URL.createObjectURL(result.blob), link = document.createElement("a");
      link.href = url; link.download = result.filename; link.rel = "noopener"; document.body.append(link); link.click(); link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setNotice(zh ? `已导出${result.pages}页${result.pagesWithoutLines ? `，其中${result.pagesWithoutLines}页没有行框` : ""}。`
        : `Exported ${result.pages} page${result.pages === 1 ? "" : "s"}${result.pagesWithoutLines ? `, ${result.pagesWithoutLines} without line boxes` : ""}.`);
    } catch (error) {
      if (mounted.current) setNotice(exportMessage(controller.signal.aborted ? "export_cancelled" : error instanceof Error ? error.message : "", zh));
    } finally { if (mounted.current && abort.current === controller) { abort.current = null; setRunning(null); } }
  };
  const page = (value: string) => Number.parseInt(value, 10);
  return <div className="local-ocr__xml-export">
    <p className="local-ocr__hint">{zh ? "PAGE XML / ALTO 附带按识别尺寸重新渲染的页面图像，可整包导入 eScriptorium 等工具。文字为机器识别结果；修订只在 TXT/JSONL 中。"
      : "PAGE XML / ALTO include each page re-rendered at its OCR size, so the ZIP imports as one archive into tools such as eScriptorium. Text is machine OCR; corrections are only in TXT/JSONL."}</p>
    <div className="local-ocr__actions">
      <label>{zh ? "从第" : "Pages"}<input type="number" inputMode="numeric" min={1} max={book.pageCount} value={Number.isNaN(from) ? "" : from} disabled={!!running}
        onChange={(event) => setFrom(page(event.target.value))} aria-label={zh ? "导出起始页" : "First page to export"} /></label>
      <label>{zh ? "到" : "to"}<input type="number" inputMode="numeric" min={1} max={book.pageCount} value={Number.isNaN(to) ? "" : to} disabled={!!running}
        onChange={(event) => setTo(page(event.target.value))} aria-label={zh ? "导出结束页" : "Last page to export"} />{zh ? "页" : ""}</label>
      <button type="button" disabled={!images || !!running || invalid || tooLarge} onClick={() => void run("page")}>{zh ? "导出 PAGE XML+图像 .zip" : "Export PAGE XML + images .zip"}</button>
      <button type="button" disabled={!images || !!running || invalid || tooLarge} onClick={() => void run("alto")}>{zh ? "导出 ALTO+图像 .zip" : "Export ALTO + images .zip"}</button>
      {running && <button type="button" onClick={() => abort.current?.abort()}>{zh ? "取消导出" : "Cancel export"}</button>}
    </div>
    {running && <p role="status">{zh ? `正在准备第${Math.min(running.done + 1, Math.max(running.total, 1))}/${running.total || "…"}页…` : `Preparing page ${Math.min(running.done + 1, Math.max(running.total, 1))} of ${running.total || "…"}…`}</p>}
    {!running && (tooLarge || notice) && <p role="status">{tooLarge ? exportMessage("export_range_too_large", zh) : notice}</p>}
  </div>;
}
