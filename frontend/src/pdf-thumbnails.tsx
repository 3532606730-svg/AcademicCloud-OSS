import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";

const BATCH_SIZE = 8;
const MAX_WIDTH = 150;
const MAX_HEIGHT = 200;
type ThumbnailStatus = "loading" | "ready" | "failed";

export interface PdfThumbnailsProps {
  document: PDFDocumentProxy;
  page: number;
  navigationPending: boolean;
  onNavigate: (page: number) => void;
  zh: boolean;
  rotation?: number;
  /** Parent owns shared page-cache housekeeping after our render has settled. */
  onThumbnailSettled?: (document: PDFDocumentProxy, physicalPage: number, page: PDFPageProxy) => void;
}

function batchStart(page: number) { return Math.floor((page - 1) / BATCH_SIZE) * BATCH_SIZE + 1; }

export function PdfThumbnails({ document, page, navigationPending, onNavigate, zh, rotation = 0, onThumbnailSettled }: PdfThumbnailsProps) {
  const pageCount = Number.isSafeInteger(document.numPages) && document.numPages > 0 ? document.numPages : 0;
  const activePage = Number.isSafeInteger(page) ? Math.max(1, Math.min(pageCount || 1, page)) : 1;
  const [range, setRange] = useState({ document, start: batchStart(activePage), page: activePage });
  const followPage = range.document !== document || (range.page !== activePage && (activePage < range.start || activePage >= range.start + BATCH_SIZE));
  const start = followPage ? batchStart(activePage) : range.start;
  const end = Math.min(pageCount, start + BATCH_SIZE - 1);
  const pages = Array.from({ length: Math.max(0, end - start + 1) }, (_, index) => start + index);
  const root = useRef<HTMLElement>(null);
  const previews = useRef(new Map<number, HTMLSpanElement>());
  const currentThumbnail = useRef<HTMLButtonElement>(null);
  const retry = useRef<((physicalPage: number) => void) | null>(null);
  const serial = useRef<{ document: PDFDocumentProxy; promise: Promise<void> } | null>(null);
  const generation = useRef(0);
  const settled = useRef(onThumbnailSettled); settled.current = onThumbnailSettled;
  const [renderState, setRenderState] = useState<{ document: PDFDocumentProxy; start: number; rotation: number; statuses: Record<number, ThumbnailStatus> } | null>(null);
  const statuses = renderState?.document === document && renderState.start === start && renderState.rotation === rotation ? renderState.statuses : {};

  useLayoutEffect(() => {
    // Reveal the authorized page on opening/navigation, without taking focus.
    // A manually browsed batch may have no current page; leave it untouched.
    currentThumbnail.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [document, start, activePage, rotation]);

  useEffect(() => {
    const element = root.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    let width = 0;
    const observer = new ResizeObserver((entries) => {
      const next = entries.find((entry) => entry.target === element)?.contentRect.width ?? 0;
      if (!(next > 0) || !Number.isFinite(next) || next === width) return;
      width = next;
      // Responsive column changes can move the active page outside the drawer.
      // Height-only notifications during loading must preserve manual scrolling.
      currentThumbnail.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setRange((current) => {
      if (current.document !== document) return { document, start: batchStart(activePage), page: activePage };
      if (current.page === activePage) return current;
      return { document, page: activePage, start: activePage >= current.start && activePage < current.start + BATCH_SIZE ? current.start : batchStart(activePage) };
    });
  }, [document, activePage]);

  useEffect(() => {
    const epoch = ++generation.current;
    const current = () => !cancelled && generation.current === epoch;
    let cancelled = false;
    let scheduled = false;
    let activeTask: RenderTask | null = null;
    const canvases = new Set<HTMLCanvasElement>();
    const failed = new Set<number>();
    const queue = Array.from({ length: Math.max(0, end - start + 1) }, (_, index) => start + index);
    setRenderState({ document, start, rotation, statuses: Object.fromEntries(queue.map((physicalPage) => [physicalPage, "loading" as const])) });
    const setStatus = (physicalPage: number, status: ThumbnailStatus) => {
      if (!current()) return;
      setRenderState((state) => current() && state?.document === document && state.start === start && state.rotation === rotation
        ? { ...state, statuses: { ...state.statuses, [physicalPage]: status } } : state);
    };
    const release = (canvas: HTMLCanvasElement) => {
      canvas.remove(); canvas.width = 0; canvas.height = 0; canvases.delete(canvas);
    };
    const schedule = () => {
      if (scheduled || !current()) return;
      scheduled = true;
      // A cancelled getPage cannot be aborted. Wait for it before requesting
      // another page of the same document; skipped batches never start work.
      // A replacement document does not wait for that obsolete source.
      const previous = serial.current?.document === document ? serial.current.promise : Promise.resolve();
      const promise = previous.catch(() => {}).then(async () => {
        while (current() && queue.length) {
          const physicalPage = queue.shift()!;
          let canvas: HTMLCanvasElement | null = null;
          let pdfPage: PDFPageProxy | null = null;
          try {
            pdfPage = await document.getPage(physicalPage);
            if (!current()) return;
            const host = previews.current.get(physicalPage);
            if (!host) return;
            const pageRotation = (pdfPage.rotate + rotation) % 360;
            const original = pdfPage.getViewport({ scale: 1, rotation: pageRotation });
            if (!(original.width > 0 && original.height > 0 && Number.isFinite(original.width) && Number.isFinite(original.height))) throw new Error("Invalid thumbnail dimensions");
            const viewport = pdfPage.getViewport({ scale: Math.min(MAX_WIDTH / original.width, MAX_HEIGHT / original.height), rotation: pageRotation });
            const outputScale = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
            canvas = window.document.createElement("canvas");
            canvases.add(canvas);
            canvas.width = Math.max(1, Math.floor(viewport.width * outputScale));
            canvas.height = Math.max(1, Math.floor(viewport.height * outputScale));
            canvas.style.width = `${viewport.width}px`;
            canvas.style.height = `${viewport.height}px`;
            canvas.setAttribute("aria-hidden", "true");
            const context = canvas.getContext("2d", { alpha: false });
            if (!context) throw new Error("PDF canvas unavailable");
            host.replaceChildren(canvas);
            activeTask = pdfPage.render({ canvas, canvasContext: context, viewport, transform: [outputScale, 0, 0, outputScale, 0, 0] });
            await activeTask.promise;
            if (!current()) return;
            activeTask = null;
            setStatus(physicalPage, "ready");
          } catch {
            if (!current()) return;
            if (canvas) release(canvas);
            activeTask = null;
            failed.add(physicalPage);
            setStatus(physicalPage, "failed");
          } finally {
            // Even an obsolete getPage may populate PDF.js's shared cache.
            // The parent decides what is safe to release, after our task ends.
            if (pdfPage) { try { settled.current?.(document, physicalPage, pdfPage); } catch { /* Cache housekeeping cannot fail the thumbnail panel. */ } }
          }
        }
      }).finally(() => { scheduled = false; });
      serial.current = { document, promise };
    };
    const retryPage = (physicalPage: number) => {
      if (!current() || !failed.delete(physicalPage)) return;
      setStatus(physicalPage, "loading");
      queue.push(physicalPage);
      schedule();
    };
    retry.current = retryPage;
    schedule();
    return () => {
      cancelled = true;
      queue.length = 0;
      if (retry.current === retryPage) retry.current = null;
      activeTask?.cancel();
      for (const canvas of canvases) release(canvas);
      // Page proxies are shared with the Reader/OCR. Only our own tasks and
      // canvases are disposable here; never clean up or destroy the document.
    };
  }, [document, start, end, rotation]);

  return <nav ref={root} className="pdf-thumbnails" aria-label={zh ? "页面缩略图" : "Page thumbnails"}>
    <div className="pdf-thumbnails__range">
      <button type="button" aria-label={zh ? "上一组缩略图" : "Previous thumbnail pages"} disabled={start <= 1} onClick={() => setRange({ document, page: activePage, start: Math.max(1, start - BATCH_SIZE) })}>←</button>
      <span aria-live="polite">{pageCount ? `${start}–${end} / ${pageCount}` : (zh ? "没有页面" : "No pages")}</span>
      <button type="button" aria-label={zh ? "下一组缩略图" : "Next thumbnail pages"} disabled={end >= pageCount} onClick={() => setRange({ document, page: activePage, start: Math.min(batchStart(pageCount), start + BATCH_SIZE) })}>→</button>
    </div>
    <ol className="pdf-thumbnails__pages" start={start}>
      {pages.map((physicalPage) => <li key={physicalPage} className="pdf-thumbnails__item">
        <button type="button" className="pdf-thumbnails__page" ref={physicalPage === activePage ? currentThumbnail : undefined} aria-label={zh ? `转到第 ${physicalPage} 页` : `Go to page ${physicalPage}`} aria-current={physicalPage === activePage ? "page" : undefined} disabled={navigationPending} onClick={() => { if (!navigationPending && physicalPage !== activePage) onNavigate(physicalPage); }}>
          <span className="pdf-thumbnails__preview" aria-hidden="true" ref={(element) => { if (element) previews.current.set(physicalPage, element); else previews.current.delete(physicalPage); }} />
          <span className="pdf-thumbnails__number">{physicalPage}</span>
        </button>
        {(statuses[physicalPage] ?? "loading") === "loading" && <span className="pdf-thumbnails__status">{zh ? "加载中…" : "Loading…"}</span>}
        {statuses[physicalPage] === "failed" && <div className="pdf-thumbnails__error">
          <span>{zh ? "缩略图加载失败" : "Thumbnail unavailable"}</span>
          <button type="button" aria-label={zh ? `重试第 ${physicalPage} 页缩略图` : `Retry page ${physicalPage} thumbnail`} onClick={() => retry.current?.(physicalPage)}>{zh ? "重试" : "Retry"}</button>
        </div>}
      </li>)}
    </ol>
  </nav>;
}
