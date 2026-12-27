import { isImeKey } from "./ime-key.ts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask, TextLayer } from "pdfjs-dist";
import type { DocumentInitParameters } from "pdfjs-dist/types/src/display/api";
import { loadPdfEngine, pdfDocumentOptions, type PdfEngine } from "./pdf-engine.ts";
import { useLanguage } from "./i18n-react.tsx";
import { remotePdfTransport, startRemotePdf } from "./remote-pdf-transport.ts";
import { localPdfHead, localPdfTransport, type LocalPdfSource } from "./local-pdf-transport.ts";
import { captureOcrFrame, renderOcrExportImage, type PaintedOcrPage } from "./local-ocr-frame.ts";
import { OCR_XML_EXPORT_LIMITS } from "./ocr-xml-export.ts";
import { ContributionVersions, OcrContributionPanel } from "./ocr-contributions.tsx";
import { CurrentPageOcr, type ReaderLocalOcr } from "./local-ocr-ui.tsx";
import { WholeBookOcr } from "./local-ocr-book-ui.tsx";
import type { BookOcrDocument } from "./local-ocr-book-controller.ts";
import { ReaderSelectionMenu, type SelectionAction } from "./reader-selection-menu.tsx";
import { ReaderIcon, ReaderToolbar, type ReaderOcrView, type ReaderPanel } from "./reader-toolbar.tsx";
import { PdfThumbnails } from "./pdf-thumbnails.tsx";
import { readPdfPageTexts, MAX_TEXT_CHARS } from "./pdf-text.ts";
import { deviceReading, looksBlank, readRecognizedPage, recognizedTextLayer, usableReaderNative, type ReaderSharedText, type RecognizedReaderPage } from "./shared-reader-text.ts";
import { useAssistantBroker, usePublishAssistantContext } from "./assistant-context.tsx";
import { desktopHost } from "./desktop-host.ts";
import type { VerifiedReaderPage } from "../../backend/src/research-agent/session-service.ts";
import { DesktopBookOcr } from "./desktop-book-ocr.tsx";
import { DesktopPageOcrPanel, type DeviceCorrectionDrafts } from "./desktop-page-ocr.tsx";
import { ReaderScholarlyDrawer } from "./v1-scholarly-drawers.tsx";
import type { V1WorkstationApi } from "./v1-workstation-api.ts";
import "./pdf-reader.css";

export interface PdfHighlightRect { x: number; y: number; width: number; height: number }
export interface PdfHighlight {
  id: string;
  physicalPage: number;
  text: string;
  rects: PdfHighlightRect[];
  color: "yellow" | "green" | "blue" | "pink";
}
type SelectionHighlight = Omit<PdfHighlight, "id">;
type PageGeometry = { page: number; pdfPage: PDFPageProxy; viewport: ReturnType<PDFPageProxy["getViewport"]>; sheet: HTMLDivElement };
type NativeTextReady = { geometry: PageGeometry; text: string; element: HTMLDivElement };
const HIGHLIGHT_COLORS = { yellow: "#f5d94a", green: "#7fcfa0", blue: "#8bbfee", pink: "#ee9dbb" };
const MAX_SEARCH_RESULTS = 1000;
/** Reading the text of a whole book. It can be cancelled at any time. */
const TEXT_READING_MS = 10 * 60_000;
const MAX_OUTLINE_ITEMS = 3000;
const MAX_OUTLINE_DEPTH = 32;
type OutlineEntry = { title: string; depth: number; destination: unknown };
function boundedOutline(raw: unknown): { entries: OutlineEntry[]; limited: boolean } {
  const entries: OutlineEntry[] = [];
  const seen = new Set<object>();
  const stack: Array<{ values: unknown[]; index: number; depth: number }> = Array.isArray(raw) ? [{ values: raw, index: 0, depth: 0 }] : [];
  let inspected = 0, limited = false;
  while (stack.length && inspected < MAX_OUTLINE_ITEMS) {
    const frame = stack[stack.length - 1]!;
    if (frame.index >= frame.values.length) { stack.pop(); continue; }
    const value: unknown = frame.values[frame.index++]; inspected++;
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    const item = value as { title?: unknown; dest?: unknown; items?: unknown };
    if (typeof item.title === "string") entries.push({ title: item.title.slice(0, 300), depth: frame.depth, destination: item.dest });
    if (Array.isArray(item.items) && item.items.length) {
      if (frame.depth + 1 < MAX_OUTLINE_DEPTH) stack.push({ values: item.items, index: 0, depth: frame.depth + 1 });
      else limited = true;
    }
  }
  return { entries, limited: limited || stack.some((frame) => frame.index < frame.values.length) };
}

export interface PdfReaderProps {
  inModal?: boolean;
  /** A derived manuscript print preview must not replace the active writing context. */
  manuscriptPreview?: boolean;
  contextIdentity?: { resourceId: string; sourceId: string; libraryId: string | null; collectionId?: string };
  url: string;
  localFile?: File | LocalPdfSource | undefined;
  deviceOcrHandle?: string | undefined;
  cacheForPageOcr?: (scan:(handle:string)=>Promise<void>) => Promise<void>;
  cachingForOcr?: boolean;
  remoteSource?: { size: number; getUrl: () => Promise<string> } | undefined;
  title: string;
  /** Authorized physical page. Navigation requests do not change this locally. */
  page: number;
  onPageChange: (page: number) => void;
  onDocumentLoaded?: (pageCount: number) => void;
  onPageRendered?: (page: number) => void;
  onReviewPage?: (page: number, frame: PaintedOcrPage) => void;
  onPageUnavailable?: () => void;
  onError?: (error: unknown) => void;
  /** Refresh the source authorization when provided; otherwise reload locally. */
  onRetry?: () => void;
  navigationPending?: boolean;
  highlights?: PdfHighlight[];
  onCreateHighlight?: (highlight: SelectionHighlight) => void | Promise<void>;
  onDeleteHighlight?: (highlight: PdfHighlight) => void | Promise<void>;
  scholarGuard?: RefObject<(() => boolean) | null>;
  onNewNote?: (selected?: { physicalPage: number; quote: string }) => void;
  onSaveEvidence?: ((payload: { physicalPage: number; quote: string }) => void) | undefined;
  /** Puts the passage with a footnote into the draft that is open beside this document. */
  onQuoteToDraft?: ((payload: { physicalPage: number; quote: string; origin: string; requestId: string }) => Promise<void>) | undefined;
  evidenceFromSelection?: boolean;
  v1Api?: V1WorkstationApi;
  /** Typed AI actions on the current selection; omitted where no AI gateway is composed. */
  localOcr?: ReaderLocalOcr | undefined;
  sharedText?: ReaderSharedText | undefined;
  focusReading?: boolean;
  /** Further actions on this document, placed at the end of the reading tools. */
  toolbarActions?: ReactNode;
}

const MAX_CANVAS_PIXELS = 12_000_000;
const MAX_CANVAS_DIMENSION = 8192;
// Both detached sheets share 20 MB of off-screen RGBA pixels.
const MAX_ADJACENT_PIXELS = 5_000_000;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;

type ReaderSize = { rotation: number; zoom: number | "width"; availableWidth: number; pixelRatio: number };

function preparePage(source: PDFDocumentProxy, engine: PdfEngine, page: number, canvas: HTMLCanvasElement,
  size: ReaderSize, previous?: RefObject<{ readonly pixels: number; cancel(discardCanvas: boolean): Promise<void> } | null>,
  preservePrevious = false) {
  const { rotation, zoom, availableWidth, pixelRatio } = size;
  const sheet = window.document.createElement("div");
  sheet.className = "pdf-reader__sheet";
  let renderTask: RenderTask | undefined;
  let textLayer: TextLayer | undefined;
  let pdfPage: PDFPageProxy | undefined;
  let pixels = 0;
  let cancelled = false;
  const stopped = Promise.withResolvers<null>();
  const ready = (async () => {
    // Until getPage resolves this task has no canvas ownership. A slow lookup
    // must not hold the rendering queue after a jump or a change of book.
    const loaded = await Promise.race([source.getPage(page), stopped.promise]);
    if (!loaded || cancelled) return null;
    pdfPage = loaded;
    const pageRotation = (pdfPage.rotate + rotation) % 360;
    const original = pdfPage.getViewport({ scale: 1, rotation: pageRotation });
    const scale = zoom === "width" ? Math.min(MAX_ZOOM, availableWidth / original.width) : zoom;
    const viewport = pdfPage.getViewport({ scale, rotation: pageRotation });
    const outputScale = Math.min(
      // At fit width a small sheet can shrink fine print below a screen pixel.
      // Rasterize up to the original resolution within the existing canvas budget.
      Math.max(pixelRatio, 1 / scale),
      2,
      Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)),
      MAX_CANVAS_DIMENSION / viewport.width,
      MAX_CANVAS_DIMENSION / viewport.height,
    );
    const pixelWidth = Math.max(1, Math.floor(viewport.width * outputScale));
    const pixelHeight = Math.max(1, Math.floor(viewport.height * outputScale));
    const required = pixelWidth * pixelHeight;
    if (previous) {
      if (required > MAX_ADJACENT_PIXELS) return null;
      const retained = previous.current;
      if (retained && retained.pixels + required > MAX_ADJACENT_PIXELS) {
        if (preservePrevious) return null;
        previous.current = null;
        void retained.cancel(true);
      }
    }
    pixels = required;
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    canvas.style.width = `${viewport.width}px`;
    canvas.style.height = `${viewport.height}px`;
    sheet.style.width = `${viewport.width}px`;
    sheet.style.height = `${viewport.height}px`;
    sheet.style.setProperty("--total-scale-factor", String(viewport.scale * pdfPage.userUnit));
    sheet.style.setProperty("--scale-round-x", "1px");
    sheet.style.setProperty("--scale-round-y", "1px");
    sheet.append(canvas);
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("PDF canvas unavailable");
    if (typeof context.reset === "function") context.reset();
    else canvas.width = pixelWidth;
    renderTask = pdfPage.render({
      canvas,
      canvasContext: context,
      viewport,
      transform: [outputScale, 0, 0, outputScale, 0, 0],
    });
    const text = window.document.createElement("div");
    text.className = "pdf-reader__text textLayer";
    text.dataset.mainRotation = String(pageRotation);
    sheet.append(text);
    // PDF.js can stream selectable text while it paints the same page.
    let textReady: Promise<boolean>;
    try {
      textLayer = new engine.TextLayer({ textContentSource: pdfPage.streamTextContent(), container: text, viewport });
      textReady = textLayer.render().then(() => true, () => false).finally(() => { textLayer = undefined; });
    } catch { textReady = Promise.resolve(false); }
    // PDF.js completes drawing and releases its canvas before settling.
    // Cancelling a settled task would run its completion callback again.
    try { await renderTask.promise; }
    finally { renderTask = undefined; }
    return cancelled ? null : { pdfPage, viewport, scale, pageRotation, sheet, text, textReady };
  })();
  function cancel(discardCanvas = false) {
    cancelled = true;
    if (!pdfPage) stopped.resolve(null);
    renderTask?.cancel();
    renderTask = undefined;
    textLayer?.cancel();
    textLayer = undefined;
    sheet.remove();
    if (canvas.parentNode === sheet) canvas.remove();
    return ready.catch(() => null).then(() => {
      if (pdfPage) releaseDecodedPage(pdfPage);
      if (discardCanvas) canvas.width = canvas.height = 0;
    });
  }
  return { source, page, canvas, sheet, size, get pixels() { return pixels; }, ready, cancel };
}

type PreparedPage = ReturnType<typeof preparePage>;

function discardFailedPrediction(slot: RefObject<PreparedPage | null>, prediction: PreparedPage) {
  void prediction.ready.catch(() => null).then(result => {
    if (result || slot.current !== prediction) return;
    slot.current = null;
    void prediction.cancel(true);
  });
}

function releaseDecodedPage(pdfPage: PDFPageProxy) {
  try { pdfPage.cleanup(); } catch { /* The document may already be closing. */ }
}

export function PdfReader(props: PdfReaderProps) {
  const { url, localFile, title, page, navigationPending = false } = props;
  const remoteSize = props.remoteSource?.size;
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const [recognizedState, setRecognizedState] = useState<{ source: ReaderSharedText | undefined; device: string | undefined; revision: number; value: RecognizedReaderPage } | null>(null);
  /** A scanned page that nobody has read yet, and the page the researcher just asked to have read. */
  const [unreadPage, setUnreadPage] = useState<number | null>(null);
  const [scanRequest, setScanRequest] = useState<number | null>(null);
  const [scanHintClosed, setScanHintClosed] = useState(false);
  /** An own second computer is only offered once it has been paired, and only used when chosen here. */
  const [pairedDevice, setPairedDevice] = useState(false);
  const [viaPaired, setViaPaired] = useState(false);
  const [nativeTextReady, setNativeTextReady] = useState<NativeTextReady | null>(null);
  const localScholarGuard = useRef<(() => boolean) | null>(null);
  const scholarGuard = props.scholarGuard ?? localScholarGuard;
  const [scholarlyOpen, setScholarlyOpen] = useState(false);
  const callbacks = useRef(props);
  callbacks.current = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const geometry = useRef<PageGeometry | null>(null);
  const textOperation = useRef(0);
  const textController = useRef<AbortController | null>(null);
  const alive = useRef(true);
  const [rotation, setRotation] = useState(0);
  const [geometryVersion, setGeometryVersion] = useState(0);
  const [selection, setSelection] = useState<SelectionHighlight | null>(null);
  const [showHighlights, setShowHighlights] = useState(true);
  const [panel, setPanel] = useState<ReaderPanel>(null);
  const [review, setReview] = useState<(VerifiedReaderPage & {signal: AbortSignal}) | null>(null);
  useEffect(() => {
    if (!review) return;
    const close = () => { setReview(null); setPanel(null); };
    if (review.signal.aborted) close();
    else review.signal.addEventListener("abort", close, {once:true});
    return () => review.signal.removeEventListener("abort", close);
  }, [review]);
  useEffect(() => setReview(null), [page, props.deviceOcrHandle]);
  // The selection is captured when the assistant opens, so later clicks in the panel cannot lose it.
  const assistantBroker = useAssistantBroker();
  const [ocrView, setOcrView] = useState<ReaderOcrView>("page");
  const panelTrigger = useRef<HTMLElement | null>(null);
  const contextRef = useRef<HTMLElement>(null);
  const contextHeading = useRef<HTMLHeadingElement>(null);
  const outlineRequest = useRef(0);
  const outlineNavigation = useRef(0);
  const outlineCache = useRef<{ document: PDFDocumentProxy; entries: OutlineEntry[]; limited: boolean } | null>(null);
  const [outline, setOutline] = useState<{ status: "idle" | "loading" | "ready" | "failed"; entries: OutlineEntry[]; limited: boolean }>({ status: "idle", entries: [], limited: false });
  const [outlinePending, setOutlinePending] = useState(false);
  useEffect(() => { if (props.focusReading) setPanel(null); }, [props.focusReading]);
  const [toolMessage, setToolMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [pendingHighlight, setPendingHighlight] = useState<SelectionHighlight | null>(null);
  const highlightRequest = useRef(0);
  const highlightSaving = useRef(false);
  const wheelGesture = useRef({ lastAt: 0, direction: 0, distance: 0, blocked: false });
  const wheelLanding = useRef<{ url: string; page: number } | null>(null);
  const [query, setQuery] = useState("");
  const [rangeStart, setRangeStart] = useState("1");
  const [rangeEnd, setRangeEnd] = useState("");
  const [textBusy, setTextBusy] = useState(false);
  const [results, setResults] = useState<Array<{ page: number; excerpt: string }>>([]);
  const renderQueue = useRef<Promise<void>>(Promise.resolve());
  const pageCanvas = useRef<HTMLCanvasElement | null>(null);
  const adjacent = useRef<PreparedPage | null>(null);
  const previous = useRef<PreparedPage | null>(null);
  const displayed = useRef<PreparedPage | null>(null);
  // A jump can miss both neighbors. Keep their backing stores only until
  // this render queue can reuse them, never across document or size changes.
  const spareCanvases = useRef<HTMLCanvasElement[]>([]);
  const lastPaintedPage = useRef<number | null>(null);
  const [documentState, setDocumentState] = useState<{ document: PDFDocumentProxy; engine: PdfEngine; url: string; localFile?: PdfReaderProps["localFile"] } | null>(null);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState<unknown>(null);
  const [rendering, setRendering] = useState(true);
  const [textUnavailable, setTextUnavailable] = useState(false);
  const [pageDraft, setPageDraft] = useState(String(page));
  const [availableWidth, setAvailableWidth] = useState(0);
  const [zoom, setZoom] = useState<number | "width">("width");
  const [renderedScale, setRenderedScale] = useState(1);
  const [paintedOcrPage, setPaintedOcrPage] = useState<PaintedOcrPage | null>(null);
  const [ocrRefresh, setOcrRefresh] = useState(0);
  const recognizedPage = recognizedState && recognizedState.device === props.deviceOcrHandle && recognizedState.source?.api === props.sharedText?.api
    && recognizedState.source?.resourceId === props.sharedText?.resourceId && recognizedState.source?.sourceId === props.sharedText?.sourceId
    && recognizedState.value.page === page && recognizedState.revision === ocrRefresh ? recognizedState.value : null;
  const [deviceBookBusy, setDeviceBookBusy] = useState(false);
  const [bookOcrBusy, setBookOcrBusy] = useState(false);
  const [pageOcrBusy, setPageOcrBusy] = useState(false);
  const ocrSourceKey = props.localOcr ? `${props.localOcr.accountId}:${props.localOcr.resourceId}:${props.localOcr.sourceId}` : "";
  const currentView = useRef({ url, localFile, page, rotation, zoom, availableWidth, retry, navigationPending, ocrSourceKey });
  currentView.current = { url, localFile, page, rotation, zoom, availableWidth, retry, navigationPending, ocrSourceKey };
  const document = documentState?.url === url && documentState.localFile === localFile ? documentState.document : null;
  const currentDocument = useRef(document); currentDocument.current = document;
  const thumbnailWarmPage = useRef<{ document: PDFDocumentProxy; physicalPage: number; pdfPage: PDFPageProxy } | null>(null);
  const thumbnailSettled = useCallback((source: PDFDocumentProxy, physicalPage: number, pdfPage: PDFPageProxy) => {
    if (!alive.current || currentDocument.current !== source) return;
    if (currentView.current.page === physicalPage) {
      const previous = thumbnailWarmPage.current;
      if (previous && (previous.document !== source || previous.physicalPage !== physicalPage)) releaseDecodedPage(previous.pdfPage);
      thumbnailWarmPage.current = { document: source, physicalPage, pdfPage };
    } else releaseDecodedPage(pdfPage);
  }, []);
  useEffect(() => () => {
    const kept = thumbnailWarmPage.current;
    if (kept?.document === document && kept.physicalPage === page) {
      thumbnailWarmPage.current = null;
      releaseDecodedPage(kept.pdfPage);
    }
  }, [document, page]);
  const openPanel = (next: Exclude<ReaderPanel, null>, trigger: HTMLElement | null, nextOcrView?: ReaderOcrView) => {
    if (scholarGuard.current?.() === false) return;
    setScholarlyOpen(false);
    setReview(null);
    setViaPaired(false);
    panelTrigger.current = trigger;
    if (nextOcrView) setOcrView(nextOcrView);
    setPanel((current) => current === next && !nextOcrView ? null : next);
  };
  const closePanel = () => { outlineNavigation.current++; setOutlinePending(false); setPanel(null); if (panelTrigger.current?.isConnected) panelTrigger.current.focus(); };
  useEffect(() => {
    if (!panel) return;
    const target = panel === "search" ? contextRef.current?.querySelector<HTMLInputElement>('.pdf-reader__search-form > input') : contextHeading.current;
    target?.focus({ preventScroll: true });
  }, [panel]);
  useEffect(() => { if (panel !== "outline") { outlineNavigation.current++; setOutlinePending(false); } }, [panel]);
  useEffect(() => {
    outlineRequest.current++; outlineNavigation.current++; outlineCache.current = null;
    setOutline({ status: "idle", entries: [], limited: false }); setOutlinePending(false);
  }, [document]);
  useEffect(() => {
    if (panel !== "outline" || !document) return;
    if (outlineCache.current?.document === document) {
      setOutline({ status: "ready", entries: outlineCache.current.entries, limited: outlineCache.current.limited }); return;
    }
    const epoch = ++outlineRequest.current;
    let cancelled = false;
    setOutline({ status: "loading", entries: [], limited: false });
    void document.getOutline().then((raw) => {
      if (cancelled || !alive.current || epoch !== outlineRequest.current || currentDocument.current !== document) return;
      const result = boundedOutline(raw);
      outlineCache.current = { document, ...result }; setOutline({ status: "ready", ...result });
    }).catch(() => {
      if (!cancelled && alive.current && epoch === outlineRequest.current && currentDocument.current === document) setOutline({ status: "failed", entries: [], limited: false });
    });
    return () => { cancelled = true; };
  }, [panel, document]);
  const bookDocument = useMemo<BookOcrDocument | null>(() => {
    if (!document) return null;
    const isCurrent = () => alive.current && currentDocument.current === document && currentView.current.ocrSourceKey === ocrSourceKey;
    return { isCurrent, capture: async (physicalPage, signal) => {
      if (signal.aborted || !isCurrent()) throw new Error("ocr_frame_changed");
      const pdfPage = await document.getPage(physicalPage);
      try { return await captureOcrFrame(pdfPage, pdfPage.rotate, isCurrent, signal, true); }
      finally { if (geometry.current?.pdfPage !== pdfPage) pdfPage.cleanup(); }
    }, exportImage: async (physicalPage, frame, signal) => {
      if (signal.aborted || !isCurrent()) throw new Error("ocr_frame_changed");
      const pdfPage = await document.getPage(physicalPage);
      try { return await renderOcrExportImage(pdfPage, frame, isCurrent, signal, OCR_XML_EXPORT_LIMITS.jpegQuality); }
      finally { if (geometry.current?.pdfPage !== pdfPage) pdfPage.cleanup(); }
    } };
  }, [document, ocrSourceKey]);
  const pageCount = document?.numPages ?? null;
  const validPage = pageCount !== null && Number.isSafeInteger(page) && page >= 1 && page <= pageCount;
  const busy = !document || rendering || navigationPending;

  useEffect(() => { alive.current = true; return () => { alive.current = false; textOperation.current++; textController.current?.abort(); }; }, []);
  useEffect(() => { textOperation.current++; textController.current?.abort(); setTextBusy(false); setResults([]); setSelection(null); setToolMessage(""); setScanHintClosed(false);
    setPanel(current => (current === "device-ocr" || current === "device-book") && localFile && props.deviceOcrHandle ? current : null);
  }, [url, localFile, retry]);
  useEffect(() => { highlightRequest.current++; highlightSaving.current = false; setPendingHighlight(null); setSaving(false); }, [url, localFile, retry]);

  useEffect(() => { setPageDraft(String(page)); }, [page]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const measure = () => { if (element.clientWidth > 0) setAvailableWidth(Math.max(1, element.clientWidth - 32)); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    let task: PDFDocumentLoadingTask | undefined;
    const getRangeUrl = () => callbacks.current.remoteSource!.getUrl();
    const startup = !localFile && remoteSize ? startRemotePdf(remoteSize, getRangeUrl) : undefined;
    setDocumentState(null);
    setError(null);
    setRendering(true);
    callbacks.current.onPageUnavailable?.();
    void (async () => {
      try {
        const initial = localFile ? {
          end: Math.min(localFile.size, pdfDocumentOptions.rangeChunkSize),
          bytes: localPdfHead(localFile, pdfDocumentOptions.rangeChunkSize).catch(() => null),
        } : undefined;
        const engine = await loadPdfEngine();
        if (cancelled) return;
        const options: DocumentInitParameters = {
          ...(localFile ? { range: localPdfTransport(engine.PDFDataRangeTransport, localFile, (failure) => {
            if (cancelled) return;
            setError(failure); setRendering(false); callbacks.current.onError?.(failure);
            void task?.destroy().catch(() => {});
          }, initial), length: localFile.size } : remoteSize ? { range: remotePdfTransport(engine.PDFDataRangeTransport, remoteSize, getRangeUrl, (failure) => {
            if (cancelled) return;
            setError(failure); setRendering(false); callbacks.current.onError?.(failure);
            void task?.destroy().catch(() => {});
          }, fetch, startup), length: remoteSize } : { url }),
          ...pdfDocumentOptions,
          canvasMaxAreaInBytes: MAX_CANVAS_PIXELS * 4,
        };
        task = engine.getDocument(options);
        const loadedDocument = await task.promise;
        if (cancelled) return;
        setDocumentState({ document: loadedDocument, engine, url, localFile });
        callbacks.current.onDocumentLoaded?.(loadedDocument.numPages);
      } catch (failure) {
        startup?.abort();
        if (cancelled) return;
        setError(failure);
        setRendering(false);
        callbacks.current.onError?.(failure);
      }
    })();
    return () => {
      cancelled = true;
      // Aborts network requests and terminates this document's dedicated worker.
      startup?.abort();
      if (task) void task.destroy().catch(() => {});
    };
  }, [url, localFile, retry, remoteSize]);

  useEffect(() => {
    const canvas = window.document.createElement("canvas");
    canvas.setAttribute("aria-hidden", "true");
    pageCanvas.current = canvas;
    return () => {
      const foreground = pageCanvas.current;
      pageCanvas.current = null;
      void renderQueue.current.finally(() => {
        if (foreground) foreground.width = foreground.height = 0;
      }).catch(() => {});
    };
  }, [document]);

  // Invalidate detached sheets before a different view can take ownership.
  useEffect(() => () => {
    const pending = adjacent.current;
    adjacent.current = null;
    if (pending) void pending.cancel(true);
    void previous.current?.cancel(true);
    previous.current = null;
    void displayed.current?.cancel();
    displayed.current = null;
    for (const spare of spareCanvases.current.splice(0)) spare.width = spare.height = 0;
    lastPaintedPage.current = null;
  }, [document, availableWidth, zoom, rotation, props.manuscriptPreview]);

  useEffect(() => {
    const host = surfaceRef.current;
    const canvas = pageCanvas.current;
    callbacks.current.onPageUnavailable?.();
    geometry.current = null;
    setPaintedOcrPage(null);
    setNativeTextReady(null);
    setSelection(null);
    if (!document || !documentState || !host || !canvas || !availableWidth || !validPage) return;
    let cancelled = false;
    let active: PreparedPage | undefined;
    const snapshot = currentView.current;
    const size = { rotation, zoom, availableWidth, pixelRatio: window.devicePixelRatio || 1 };
    const pending = previous.current?.page === page ? previous.current : adjacent.current;
    const unused = pending === previous.current ? adjacent.current : previous.current;
    previous.current = null;
    adjacent.current = null;
    const hit = pending?.page === page && pending.source === document && pending.size.pixelRatio === size.pixelRatio;
    // At a book boundary the next turn leads back to the outgoing sheet.
    // Keep the page beyond it too, within the same two off-screen slots.
    const fromPage = displayed.current?.page;
    const atEdge = page === 1 || page === document.numPages;
    const retain = hit && fromPage !== undefined && Math.abs(fromPage - page) === 1 &&
      displayed.current && displayed.current.pixels <= MAX_ADJACENT_PIXELS / 2 &&
      unused?.page === (atEdge ? 2 * fromPage - page : 2 * page - fromPage) &&
      unused.source === document && unused.size.pixelRatio === size.pixelRatio &&
      unused.pixels > 0 && unused.pixels <= MAX_ADJACENT_PIXELS / 2;
    if (retain) {
      adjacent.current = unused;
      discardFailedPrediction(adjacent, unused);
    }
    for (const stale of [retain ? null : unused, hit ? null : pending]) {
      if (!stale) continue;
      const stopped = stale.cancel();
      spareCanvases.current.push(stale.canvas);
      renderQueue.current = renderQueue.current.finally(() => stopped);
    }
    if (hit) active = pending;
    setRendering(true);
    setError(null);
    setTextUnavailable(false);
    renderQueue.current = renderQueue.current.catch(() => {}).then(async () => {
      if (cancelled) return;
      try {
        let prepared = active && await active.ready.catch(() => null);
        if (cancelled) return;
        const outgoing = displayed.current;
        displayed.current = null;
        if (prepared && active) {
          pageCanvas.current = active.canvas;
          if (outgoing && canvas.width * canvas.height <= MAX_ADJACENT_PIXELS / 2) {
            previous.current = outgoing;
          } else {
            void outgoing?.cancel();
            spareCanvases.current.push(canvas);
          }
        } else {
          const keep = !!remoteSize && !localFile && !!outgoing && canvas.width * canvas.height <= MAX_ADJACENT_PIXELS / 2;
          if (keep) previous.current = outgoing;
          else void outgoing?.cancel();
          if (active) {
            await active.cancel(true);
            if (cancelled) return;
          }
          const target = keep ? spareCanvases.current.shift() ?? window.document.createElement("canvas") : canvas;
          if (keep) {
            target.setAttribute("aria-hidden", "true");
            pageCanvas.current = target;
          }
          active = preparePage(document, documentState.engine, page, target, size);
          prepared = await active.ready;
        }
        if (!prepared || cancelled) return;
        const { pdfPage, viewport, scale, pageRotation, sheet, text, textReady } = prepared;
        host.replaceChildren(sheet);
        // A painted sheet can be reused while its own text layer is streaming.
        if ((localFile || remoteSize) && !props.manuscriptPreview) displayed.current = active;
        const paintedGeometry = { page, pdfPage, viewport, sheet };
        geometry.current = paintedGeometry;
        const isCurrent = () => {
          const selected = currentView.current;
          return !cancelled && alive.current && geometry.current === paintedGeometry && !selected.navigationPending
            && selected.url === snapshot.url && selected.localFile === snapshot.localFile && selected.page === snapshot.page
            && selected.rotation === snapshot.rotation && selected.zoom === snapshot.zoom && selected.availableWidth === snapshot.availableWidth
            && selected.retry === snapshot.retry && selected.ocrSourceKey === snapshot.ocrSourceKey;
        };
        const sourcePage = pdfPage;
        const frame: PaintedOcrPage = { isCurrent, capture: signal => captureOcrFrame(sourcePage, pageRotation, isCurrent, signal) };
        setPaintedOcrPage(frame);
        callbacks.current.onReviewPage?.(page, { isCurrent, capture: signal => captureOcrFrame(sourcePage, pageRotation, isCurrent, signal, true) });
        setGeometryVersion((value) => value + 1);
        setRenderedScale(scale);
        setRendering(false);
        callbacks.current.onPageRendered?.(page);

        const from = lastPaintedPage.current;
        lastPaintedPage.current = page;
        const jump = from !== null && Math.abs(page - from) > 1;
        const direction = page === 1 ? 1 : page === document.numPages || (from !== null && from > page) ? -1 : 1;
        const next = page + direction;
        const pixels = active.canvas.width * active.canvas.height;
        if ((localFile || (remoteSize && remoteSize <= pdfDocumentOptions.rangeChunkSize)) &&
          !props.manuscriptPreview && !window.document.hidden && next >= 1 && next <= document.numPages
          && previous.current?.page !== next && adjacent.current?.page !== next && pixels <= MAX_ADJACENT_PIXELS) {
          const spare = spareCanvases.current.shift() ?? window.document.createElement("canvas");
          spare.setAttribute("aria-hidden", "true");
          const warm = preparePage(document, documentState.engine, next, spare, size, previous);
          adjacent.current = warm;
          discardFailedPrediction(adjacent, warm);
          // After a jump the return slot is empty. Either neighbor may be read next.
          const other = page - direction;
          if (localFile && jump && !previous.current && other >= 1 && other <= document.numPages && pixels <= MAX_ADJACENT_PIXELS / 2) {
            const extra = spareCanvases.current.shift() ?? window.document.createElement("canvas");
            extra.setAttribute("aria-hidden", "true");
            const reverse = preparePage(document, documentState.engine, other, extra, size, adjacent, true);
            previous.current = reverse;
            discardFailedPrediction(previous, reverse);
          }
        }
        for (const spare of spareCanvases.current.splice(0)) spare.width = spare.height = 0;
        // Text extraction can outlive the paint. A slow text layer must not
        // serialize page turns or publish text into a newer page.
        void textReady.then(readable => {
          if (cancelled || geometry.current !== paintedGeometry) return;
          if (!readable && displayed.current === active) displayed.current = null;
          if (!readable) text.remove();
          if (!text.textContent?.trim() || !readable) setTextUnavailable(true);
          setNativeTextReady({ geometry: paintedGeometry, text: readable ? text.textContent ?? "" : "", element: text });
        });
      } catch (failure) {
        if (cancelled) return;
        setError(failure);
        setRendering(false);
        callbacks.current.onError?.(failure);
      }
    });
    return () => {
      cancelled = true;
      if (active && active === displayed.current) {
        active.sheet.remove();
        return;
      }
      const stopped = active?.cancel(active === pending && active.canvas !== pageCanvas.current);
      renderQueue.current = renderQueue.current.finally(() => stopped);
    };
  }, [document, documentState, page, validPage, availableWidth, zoom, rotation, localFile, remoteSize, props.manuscriptPreview]);

  useEffect(() => {
    setRecognizedState(null);
    setUnreadPage(null);
    const source = props.sharedText, ready = nativeTextReady, device = props.deviceOcrHandle, readDevice = device ? desktopHost()?.compute?.readPageOcr : undefined;
    if (!ready || !source && !readDevice || geometry.current !== ready.geometry || usableReaderNative(ready.text)) return;
    let blank: boolean | undefined;
    let stopped = false, layer: HTMLDivElement | null = null, timer = 0;
    let displayedText: string | undefined, ownText = false, retryDelay = 2000, pending = false;
    const visible = () => window.document.visibilityState !== "hidden";
    let active: AbortController | null = null;
    const current = () => !stopped && geometry.current === ready.geometry && callbacks.current.deviceOcrHandle === device
      && callbacks.current.sharedText?.api === source?.api && callbacks.current.sharedText?.resourceId === source?.resourceId
      && callbacks.current.sharedText?.sourceId === source?.sourceId;
    // The researcher's own reading comes first; the Library may hold one that somebody shared.
    const read = async (signal: AbortSignal) => {
      const own = device && readDevice ? await readDevice(device, ready.geometry.page).then(value => deviceReading(value, ready.geometry.page), () => null) : null;
      return own ?? (source ? readRecognizedPage(source, props.localOcr, ready.geometry.page, signal) : null);
    };
    const clear = () => {
      displayedText = undefined;
      layer?.remove(); layer = null; ready.element.hidden = false;
      setRecognizedState(null); setTextUnavailable(true);
    };
    const unread = () => {
      clear();
      blank ??= looksBlank(ready.geometry.sheet.querySelector("canvas"));
      setUnreadPage(blank ? null : ready.geometry.page);
    };
    const load = async () => {
      if (!current() || !visible() || active) return;
      window.clearTimeout(timer);
      pending = false;
      const abort = new AbortController(); active = abort;
      let deadline = 0;
      try {
        const timeout = new Promise<never>((_, reject) => { deadline = window.setTimeout(() => reject(new Error("connection_timeout")), 5000); });
        const value = await Promise.race([read(abort.signal), timeout]);
        if (!current() || abort.signal.aborted) return;
        if (!value) { unread(); return; }
        // Recheck access without replacing a live text selection on an unchanged page.
        const snapshot = JSON.stringify(value);
        if (snapshot === displayedText) return;
        const pageRotation = (ready.geometry.pdfPage.rotate + rotation) % 360;
        const delta = value.shared ? rotation : (pageRotation - value.rotation + 360) % 360;
        const next = recognizedTextLayer(value, ready.geometry.viewport.width, ready.geometry.viewport.height, delta);
        layer?.remove(); layer = next; ready.element.hidden = true;
        if (layer) ready.geometry.sheet.append(layer);
        displayedText = snapshot; ownText = !value.shared;
        setUnreadPage(null);
        setRecognizedState({ source, device, revision: ocrRefresh, value }); setTextUnavailable(!layer);
      } catch { if (current() && !abort.signal.aborted) { if (device) unread(); else clear(); } }
      finally {
        window.clearTimeout(deadline);
        abort.abort();
        if (active === abort && current() && visible()) {
          active = null;
          // Shared text needs prompt revocation. This computer announces changes to its own readings.
          const delay = displayedText ? ownText ? 60000 : 4000 : retryDelay;
          retryDelay = displayedText ? 2000 : Math.min(60000, retryDelay * 2);
          timer = window.setTimeout(load, pending ? 250 : delay);
        }
      }
    };
    const refresh = () => {
      if (!current() || !visible() || pending) return;
      pending = true;
      if (!active) {
        window.clearTimeout(timer);
        timer = window.setTimeout(load, 250);
      }
    };
    const cancel = () => {
      window.clearTimeout(timer);
      active?.abort(); active = null; pending = false;
    };
    const visibility = () => {
      if (!visible()) { cancel(); clear(); }
      else { retryDelay = 2000; void load(); }
    };
    const unsubscribe = desktopHost()?.compute?.onTextReady?.(refresh);
    window.document.addEventListener("visibilitychange", visibility);
    window.addEventListener("online", refresh);
    void load();
    return () => {
      stopped = true; cancel(); unsubscribe?.();
      window.document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("online", refresh);
      layer?.remove(); ready.element.hidden = false;
    };
  }, [nativeTextReady, props.deviceOcrHandle, props.sharedText?.api, props.sharedText?.resourceId, props.sharedText?.sourceId, props.localOcr?.api, props.localOcr?.accountId, ocrRefresh, rotation]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0, left: 0 });
  }, [page, url]);

  useEffect(() => {
    if (wheelLanding.current?.url === url && wheelLanding.current.page === geometry.current?.page) {
      const viewport = scrollRef.current;
      viewport?.scrollTo({ top: viewport.scrollHeight, left: 0 });
      wheelLanding.current = null;
    }
  }, [geometryVersion, url]);

  // Native input must observe the readiness represented by the committed DOM.
  // A passive effect can leave the previous busy listener installed after paint.
  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      const now = performance.now();
      const direction = Math.sign(event.deltaY);
      const gesture = wheelGesture.current;
      // Require a fresh gesture after a turn; momentum must not skip pages.
      if (now - gesture.lastAt > 220 || direction !== gesture.direction) {
        gesture.distance = 0; gesture.blocked = false;
      }
      gesture.lastAt = now; gesture.direction = direction;
      const edge = direction > 0
        ? viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 2
        : viewport.scrollTop <= 2;
      if (!edge) { gesture.distance = 0; return; }
      if (busy || !pageCount || error) { gesture.blocked = true; return; }
      const target = page + direction;
      if (target < 1 || target > pageCount) return;
      event.preventDefault();
      if (gesture.blocked || !window.getSelection()?.isCollapsed) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1;
      gesture.distance += Math.abs(event.deltaY) * unit;
      if (gesture.distance < 80) return;
      gesture.blocked = true; gesture.distance = 0;
      wheelLanding.current = direction < 0 ? { url, page: target } : null;
      if (scholarGuard.current?.() !== false) callbacks.current.onPageChange(target);
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onWheel);
  }, [busy, pageCount, page, url, error]);

  useEffect(() => {
    let frame: number | null = null;
    const capture = () => {
      frame = null;
      const current = geometry.current;
      const selected = window.getSelection();
      if (!current || rendering || navigationPending || !selected || selected.isCollapsed || selected.rangeCount !== 1) { setSelection(null); return; }
      const textLayer = current.sheet.querySelector(".textLayer:not([hidden])");
      const range = selected.getRangeAt(0);
      // Some services return the words without their place on the page. They can be quoted from the text beside it.
      const reading = contextRef.current?.querySelector("[data-reading]");
      const beside = !!reading?.contains(range.startContainer) && reading.contains(range.endContainer);
      if (!beside && (!textLayer?.contains(range.startContainer) || !textLayer.contains(range.endContainer))) { setSelection(null); return; }
      const text = selected.toString().trim();
      if (!text || text.length > 8000) { setSelection(null); return; }
      if (beside) { setSelection({ physicalPage: current.page, text, rects: [], color: "yellow" }); return; }
      const bounds = current.sheet.getBoundingClientRect();
      const [x0, y0, x1, y1] = current.pdfPage.view as [number, number, number, number];
      if (!bounds.width || !bounds.height || x1 <= x0 || y1 <= y0) { setSelection(null); return; }
      const rects: PdfHighlightRect[] = [];
      for (const rect of Array.from(range.getClientRects())) {
        if (rect.width < 1 || rect.height < 1) continue;
        const left = Math.max(bounds.left, rect.left), top = Math.max(bounds.top, rect.top);
        const right = Math.min(bounds.right, rect.right), bottom = Math.min(bounds.bottom, rect.bottom);
        if (right <= left || bottom <= top) continue;
        const points = ([[left, top], [right, top], [left, bottom], [right, bottom]] as Array<[number, number]>).map(([x, y]) => current.viewport.convertToPdfPoint((x - bounds.left) * current.viewport.width / bounds.width, (y - bounds.top) * current.viewport.height / bounds.height));
        const xs = points.map(([x]) => Math.max(0, Math.min(1, (x - x0) / (x1 - x0))));
        const ys = points.map(([, y]) => Math.max(0, Math.min(1, (y1 - y) / (y1 - y0))));
        const box = { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
        if (box.width > 0 && box.height > 0 && !rects.some((item) => Math.abs(item.x-box.x)<0.0001 && Math.abs(item.y-box.y)<0.0001 && Math.abs(item.width-box.width)<0.0001 && Math.abs(item.height-box.height)<0.0001)) rects.push(box);
        if (rects.length > 100) { setSelection(null); return; }
      }
      setSelection(rects.length > 0 && rects.length <= 100 ? { physicalPage: current.page, text, rects, color: "yellow" } : null);
    };
    // A drag can emit many selection changes within one painted frame.
    const schedule = () => { if (frame === null) frame = window.requestAnimationFrame(capture); };
    window.document.addEventListener("selectionchange", schedule);
    return () => { window.document.removeEventListener("selectionchange", schedule); if (frame !== null) window.cancelAnimationFrame(frame); };
  }, [rendering, navigationPending, geometryVersion]);

  useEffect(() => {
    const current = geometry.current;
    if (!current) return;
    current.sheet.querySelector(".pdf-reader__highlights")?.remove();
    if (!showHighlights) return;
    const layer = window.document.createElement("div");
    layer.className = "pdf-reader__highlights";
    layer.setAttribute("aria-hidden", "true");
    const [x0, y0, x1, y1] = current.pdfPage.view as [number, number, number, number];
    const visibleHighlights = pendingHighlight ? [...(props.highlights ?? []), pendingHighlight] : props.highlights ?? [];
    for (const highlight of visibleHighlights) {
      if (highlight.physicalPage !== current.page) continue;
      for (const rect of highlight.rects) {
        if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) continue;
        const a = current.viewport.convertToViewportPoint(x0 + rect.x * (x1-x0), y1 - rect.y * (y1-y0));
        const b = current.viewport.convertToViewportPoint(x0 + (rect.x+rect.width) * (x1-x0), y1 - (rect.y+rect.height) * (y1-y0));
        const mark = window.document.createElement("span");
        mark.style.left = Math.min(a[0], b[0]) + "px";
        mark.style.top = Math.min(a[1], b[1]) + "px";
        mark.style.width = Math.abs(b[0]-a[0]) + "px";
        mark.style.height = Math.abs(b[1]-a[1]) + "px";
        mark.style.backgroundColor = HIGHLIGHT_COLORS[highlight.color] ?? HIGHLIGHT_COLORS.yellow;
        layer.append(mark);
      }
    }
    current.sheet.append(layer);
    return () => layer.remove();
  }, [props.highlights, pendingHighlight, showHighlights, geometryVersion]);

  const copySelection = async () => {
    if (!selection) return;
    try { await navigator.clipboard.writeText(selection.text); setToolMessage(zh ? "选中文字已复制" : "Selected text copied"); }
    catch { setToolMessage(zh ? "无法访问剪贴板，请选中文字后使用 Ctrl/Cmd+C" : "Clipboard unavailable; select text and press Ctrl/Cmd+C"); }
  };
  const createHighlight = async () => {
    if (!selection?.rects.length || selection.physicalPage !== page || !props.onCreateHighlight || saving || highlightSaving.current || busy) return;
    const draft = selection;
    const request = ++highlightRequest.current;
    highlightSaving.current = true;
    setSaving(true);
    setPendingHighlight(draft);
    setShowHighlights(true);
    setSelection(null);
    setToolMessage(zh ? "高亮正在保存…" : "Saving highlight…");
    window.getSelection()?.removeAllRanges();
    try {
      await props.onCreateHighlight(draft);
      if (alive.current && request === highlightRequest.current) setToolMessage(zh ? "高亮已保存" : "Highlight saved");
    } catch {
      if (alive.current && request === highlightRequest.current) {
        // Preserve a retryable draft only while its original page is visible.
        if (geometry.current?.page === draft.physicalPage) setSelection((current) => current ?? draft);
        setToolMessage(zh ? "高亮未保存，请重试" : "Highlight was not saved; please retry");
      }
    } finally {
      if (alive.current && request === highlightRequest.current) { highlightSaving.current = false; setPendingHighlight(null); setSaving(false); }
    }
  };
  const removeHighlights = async (items: PdfHighlight[]) => {
    if (!props.onDeleteHighlight || saving) return;
    setSaving(true);
    try { for (const item of items) await props.onDeleteHighlight(item); if (alive.current) setToolMessage(zh ? "高亮已删除" : "Highlights removed"); }
    catch { if (alive.current) setToolMessage(zh ? "部分高亮未删除，请重试" : "Some highlights were not removed; please retry"); }
    finally { if (alive.current) setSaving(false); }
  };
  const cancelTextOperation = () => { textOperation.current++; textController.current?.abort(); setTextBusy(false); setToolMessage(zh ? "已取消" : "Cancelled"); };
  const readText = async (mode: "search" | "export") => {
    if (!document || textBusy) return;
    const start = Number(rangeStart), end = rangeEnd ? Number(rangeEnd) : document.numPages;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end > document.numPages) {
      setToolMessage(zh ? "请选择有效页码范围" : "Choose a valid page range"); return;
    }
    const needle = query.trim().toLocaleLowerCase();
    if (mode === "search" && !needle) { setPanel("search"); return; }
    const operation = ++textOperation.current;
    const controller = new AbortController();
    textController.current = controller;
    const deadline = Date.now() + TEXT_READING_MS;
    const isCancelled = () => operation !== textOperation.current || !alive.current;
    setTextBusy(true); setToolMessage(""); if (mode === "search") setResults([]);
    const found: Array<{ page: number; excerpt: string }> = [];
    const chunks: string[] = [];
    const unreadable: number[] = [];
    let totalChars = 0, nonempty = false, reachedLimit = false;
    try {
      const compute = desktopHost()?.compute;
      const readings = props.deviceOcrHandle && compute?.readBookOcr
        ? await compute.readBookOcr(props.deviceOcrHandle).catch(() => null) : [];
      const recognized = new Map((readings ?? []).map(item => [item.page, item]));
      const coverage = readings === null ? (zh ? "未能载入本机识别文字，仅使用 PDF 原生文字。" : "Saved OCR unavailable. Only native PDF text was used. ") : "";
      for (let physicalPage=start; physicalPage<=end; physicalPage++) {
        if (isCancelled()) return;
        if (Date.now() > deadline) { reachedLimit = true; break; }
        // One-page batches preserve progressive search and stop before reading another page at the last match shown.
        let result;
        try {
          result = await readPdfPageTexts(document, { start: physicalPage, end: physicalPage, signal: controller.signal,
            deadline, maxChars: MAX_TEXT_CHARS - totalChars });
        } catch (error) {
          if (isCancelled() || controller.signal.aborted) return;
          if (error instanceof Error && ["AbortError", "AbortException", "ResponseException", "PasswordException"].includes(error.name)) throw error;
          unreadable.push(physicalPage);
          await new Promise<void>(resolve => window.setTimeout(resolve, 0));
          continue;
        }
        reachedLimit ||= result.reachedLimit;
        if (isCancelled()) return;
        const entry = result.pages[0];
        if (!entry) break;
        const saved = recognized.get(physicalPage);
        const text = !saved ? entry.text : !usableReaderNative(entry.text) ? saved.text : saved.supplement ? entry.text + "\n" + saved.text : entry.text;
        if (totalChars + text.length > MAX_TEXT_CHARS) { reachedLimit = true; break; }
        totalChars += text.length;
        nonempty ||= !!text.trim();
        if (mode === "export") chunks.push((zh ? "第 " : "Page ") + physicalPage + (zh ? " 页" : "") + "\n" + text + "\n");
        else {
          const lower = text.toLocaleLowerCase();
          const before = found.length;
          let index = lower.indexOf(needle);
          while (index >= 0 && found.length < MAX_SEARCH_RESULTS) {
            found.push({ page: physicalPage, excerpt: text.slice(Math.max(0,index-40), Math.min(text.length,index+needle.length+80)) });
            index = lower.indexOf(needle, index + Math.max(1,needle.length));
          }
          if (found.length > before) setResults([...found]);
          if (found.length >= MAX_SEARCH_RESULTS) reachedLimit = true;
        }
        setToolMessage((zh ? "正在读取第 " : "Reading page ") + physicalPage + " / " + end);
        if (reachedLimit) break;
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      }
      if (isCancelled()) return;
      if (unreadable.length) {
        const list = unreadable.slice(0, 12).join(zh ? "、" : ", ") + (unreadable.length > 12 ? "…" : "");
        const status = mode === "export" ? (zh ? "未导出，请缩小范围重试。" : "No file exported. Retry a smaller range.")
          : (zh ? `已找到 ${found.length} 处。` : `Found ${found.length} matches. `);
        const limit = reachedLimit ? (zh ? "已达到本次读取上限。" : "Reading limit reached. ") : "";
        setToolMessage(unreadable.length === end - start + 1
          ? coverage + (zh ? "没有读到文字，请重试" : "Could not read the text; please retry")
          : coverage + limit + status + (zh ? `未能读取第 ${list} 页。` : `Unreadable pages: ${list}.`));
        return;
      }
      if (coverage && !nonempty) { setToolMessage(coverage + (zh ? "此范围没有原生文字。" : "No native text in this range.")); return; }
      if (!nonempty) { setToolMessage(ocrPanel ? (zh ? "这份文献还没有文字，请先识别（阅读工具 → 识别文字）。" : "This document has no text yet. Recognize it first (Reading tools → Recognize text).") : (zh ? "此范围没有可提取的文字。" : "There is no text in this range.")); return; }
      if (mode === "export") {
        if (reachedLimit) { setToolMessage(zh ? "已达到本次文字或时间上限，请缩小页码范围后导出" : "Text or time limit reached; export a smaller page range"); return; }
        const objectUrl = URL.createObjectURL(new Blob(["\ufeff", chunks.join("\n")], { type: "text/plain;charset=utf-8" }));
        const link = window.document.createElement("a"); link.href = objectUrl;
        link.download = title.replace(/[\\/:*?"<>|]/g, "_") + "-" + start + "-" + end + ".txt";
        link.click(); window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      }
      const summary = mode === "export" ? (zh ? "已请求导出，请检查浏览器下载。" : "Export requested. Check your browser downloads.")
        : reachedLimit ? (zh ? "已达到本次搜索上限，请缩小页码范围继续" : "Search limit reached; narrow the page range to continue")
        : (zh ? "搜索完成，共 " + found.length + " 处" : "Search complete: " + found.length + " matches");
      setToolMessage(coverage + summary);
    } catch { if (!isCancelled()) setToolMessage(zh ? "没有读到文字，请重试" : "Could not read the text; please retry"); }
    finally { if (textController.current === controller) textController.current = null; if (!isCancelled()) setTextBusy(false); }
  };

  const goToPage = (target: number) => {
    if (!pageCount || navigationPending || !Number.isSafeInteger(target) || target < 1 || target > pageCount || target === page || scholarGuard.current?.() === false) {
      setPageDraft(String(page)); return;
    }
    props.onPageChange(target);
  };
  const submitPage = (event: FormEvent) => { event.preventDefault(); goToPage(Number(pageDraft)); };
  const navigateThumbnail = (target: number) => {
    if (!document || navigationPending || !Number.isSafeInteger(target) || target < 1 || target > document.numPages) return;
    goToPage(target);
    // The narrow drawer closes after choosing a page so the original is visible.
    if ((contextRef.current?.parentElement?.clientWidth ?? 0) < 680) closePanel();
  };
  const navigateOutline = async (entry: OutlineEntry) => {
    if (!document || navigationPending || outlinePending) return;
    const epoch = ++outlineNavigation.current;
    setOutlinePending(true);
    const isCurrent = () => alive.current && currentDocument.current === document && epoch === outlineNavigation.current;
    try {
      const destination: unknown = typeof entry.destination === "string" ? await document.getDestination(entry.destination) : entry.destination;
      if (!isCurrent()) return;
      if (!Array.isArray(destination) || !destination.length) throw new Error("outline_destination_unavailable");
      const reference: unknown = destination[0];
      let index: number;
      if (typeof reference === "number") index = reference;
      else if (reference && typeof reference === "object" && "num" in reference && "gen" in reference && Number.isSafeInteger(reference.num) && Number.isSafeInteger(reference.gen)) index = await document.getPageIndex(reference as Parameters<PDFDocumentProxy["getPageIndex"]>[0]);
      else throw new Error("outline_destination_unavailable");
      if (!isCurrent()) return;
      if (!Number.isSafeInteger(index) || index < 0 || index >= document.numPages) throw new Error("outline_destination_unavailable");
      goToPage(index + 1);
    } catch {
      if (isCurrent()) setToolMessage(zh ? "此目录位置暂不可用" : "This outline location is unavailable");
    } finally { if (isCurrent()) setOutlinePending(false); }
  };
  function openDocumentSearch() {
    panelTrigger.current = scrollRef.current;
    setPanel("search");
    contextRef.current?.querySelector<HTMLInputElement>(".pdf-reader__search-form > input")?.focus({ preventScroll: true });
  }
  useEffect(() => {
    const find = () => { if (scrollRef.current?.getClientRects().length) openDocumentSearch(); };
    window.addEventListener("academiccloud-reader-find", find);
    return () => window.removeEventListener("academiccloud-reader-find", find);
  }, []);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if ((event.target as HTMLElement).closest("dialog")) return;
    if (isImeKey(event.nativeEvent)) return;
    if (event.key === "Escape" && panel) { event.preventDefault(); event.stopPropagation(); closePanel(); return; }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f" && !(event.target as HTMLElement).closest("input, textarea, [contenteditable]")) {
      event.preventDefault();
      openDocumentSearch();
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat || busy) return;
    if ((event.target as HTMLElement).closest(".pdf-reader__toolbar, .pdf-reader__context")) return;
    if ((event.target as HTMLElement).closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft" || event.key === "PageDown" || event.key === "PageUp") {
      if (!window.getSelection()?.isCollapsed) return;
      event.preventDefault();
      wheelLanding.current = null;
      goToPage(page + (event.key === "ArrowRight" || event.key === "PageDown" ? 1 : -1));
    }
  };
  const retryDocument = () => {
    if (props.onRetry) props.onRetry();
    else setRetry((value) => value + 1);
  };
  const changeZoom = (delta: number) => setZoom(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round((renderedScale + delta) * 100) / 100)));
  const invalidPage = pageCount !== null && !validPage;
  const compute = desktopHost()?.compute;
  const localOcrRead = compute?.readPageOcr;
  const canScanOnDevice = !!(localOcrRead && compute?.recognizeReaderPage && (props.deviceOcrHandle || props.cacheForPageOcr) && desktopHost()?.platform === "win32");
  const canScanBook = !!(compute?.recognizeReaderBook && compute.readerBookCoverage && compute.cancelReaderBook &&
    (props.deviceOcrHandle || props.cacheForPageOcr) && desktopHost()?.platform === "win32");
  const preferDeviceBook = canScanBook && !bookOcrBusy;
  const onBook = panel === "device-book" || (panel === "ocr" && ocrView === "book");
  const onDevice = panel === "device-book" || panel === "device-ocr";
  const changeOcrScope = (scope: ReaderOcrView) => {
    setOcrView(scope);
    if (scope === "book") setPanel(!viaPaired && preferDeviceBook ? "device-book" : "ocr");
    else setPanel(!viaPaired && canScanOnDevice ? "device-ocr" : "ocr");
  };
  const servicesApi = props.localOcr?.api.services, servicesAccount = props.localOcr?.accountId;
  const ocrServices = useMemo(() => servicesApi && servicesAccount ? { api: servicesApi, accountId: servicesAccount } : undefined, [servicesApi, servicesAccount]);
  const deviceOcrHandle = props.deviceOcrHandle;
  const deviceOcrSource = props.contextIdentity;
  const correctionScope = JSON.stringify([props.localOcr?.accountId,deviceOcrHandle,deviceOcrSource?.resourceId,deviceOcrSource?.sourceId]);
  const bookScope = ocrSourceKey || correctionScope;
  const correctionDrafts = useMemo<DeviceCorrectionDrafts>(() => new Map(), [correctionScope,localFile]);
  // The workstation's assistant reads recognised pages itself. An assistant on a server only gets this page, for one question.
  const readsOwnPages = !!desktopHost()?.localCore;
  const askWithDeviceOcr = assistantBroker?.available && validPage && !navigationPending && deviceOcrHandle && deviceOcrSource
    ? (correctionRevision?:number) => assistantBroker.ask({ message: "", scope: "page", send: false,
      ...(!readsOwnPages && { devicePageOcr: { handle: deviceOcrHandle, resourceId: deviceOcrSource.resourceId, sourceId: deviceOcrSource.sourceId, physicalPage: page,
        ...(correctionRevision && {correctionRevision}) } }) })
    : undefined;
  const ocrPanel = canScanOnDevice ? "device-ocr" as const : props.localOcr ? "ocr" as const : localOcrRead && deviceOcrHandle ? "device-ocr" as const : canScanBook ? "device-book" as const : undefined;
  const panelTitle = review && panel === "device-ocr" ? (zh ? "回答所用的文字" : "Text used for this answer") : onBook || panel === "device-ocr" || panel === "ocr" ? (zh ? "识别文字" : "Text recognition")
    : panel === "recognized-text" ? (zh ? "本页文字" : "Page text") : panel === "search" ? (zh ? "搜索与导出" : "Search and export") : panel === "outline" ? (zh ? "目录" : "Outline") : panel === "thumbnails" ? (zh ? "缩略图" : "Thumbnails")
    : panel === "highlights" ? (zh ? "我的高亮" : "My highlights") : (zh ? "AI 助手" : "AI assistant");
  const paired = props.localOcr?.api, lookForPaired = onDevice && !review && !!paired;
  useEffect(() => {
    if (!lookForPaired || !paired) return;
    const request = new AbortController();
    void paired.devices(request.signal).then(devices => { if (!request.signal.aborted) setPairedDevice(devices.some(device => !device.revokedAt)); }, () => {});
    return () => request.abort();
  }, [lookForPaired, paired]);
  const otherDevice = props.localOcr && !review && (onDevice ? pairedDevice : panel === "ocr" && (onBook ? canScanBook : canScanOnDevice)) &&
    <button type="button" className="pdf-reader__text-button" onClick={() => {
      setViaPaired(onDevice);
      setOcrView(onBook ? "book" : "page");
      setPanel(onDevice ? "ocr" : onBook ? "device-book" : "device-ocr");
    }}>{onDevice ? (zh ? "改用已配对的电脑识别" : "Use a paired computer instead") : (zh ? "← 返回" : "← Back")}</button>;

  const assistantNative = nativeTextReady?.geometry.page === page && geometry.current === nativeTextReady.geometry
    && paintedOcrPage?.isCurrent() && usableReaderNative(nativeTextReady.text) ? nativeTextReady.text : null;
  usePublishAssistantContext({ module: "reader", title, page, pageReady: paintedOcrPage?.isCurrent() === true, ...(props.contextIdentity ?? {}),
    ...(selection?.physicalPage === page ? { selection: selection.text.slice(0, 4000) } : {}), textReady: !navigationPending && (!!assistantNative || !!recognizedPage?.text.trim()),
    goToPage,
    ...(deviceOcrHandle ? { deviceOcrHandle, reviewDeviceText: (target: VerifiedReaderPage, signal: AbortSignal) => {
      if (!target.deviceText || !validPage || navigationPending || target.physicalPage !== page ||
          target.resourceId !== deviceOcrSource?.resourceId || target.sourceId !== deviceOcrSource.sourceId) return false;
      setReview({...target, signal}); setPanel("device-ocr"); return true;
    } } : {}),
    ...(bookDocument && props.contextIdentity && validPage && !navigationPending ? { capturePage: async (physicalPage: number, signal: AbortSignal) => {
      const identity = props.contextIdentity!;
      const current = () => !signal.aborted && bookDocument.isCurrent() && !callbacks.current.navigationPending &&
        callbacks.current.page === physicalPage && callbacks.current.contextIdentity?.resourceId === identity.resourceId &&
        callbacks.current.contextIdentity?.sourceId === identity.sourceId;
      if (!current()) throw new Error("ocr_frame_changed");
      const frame = await bookDocument.capture(physicalPage, signal);
      if (!current()) throw new Error("ocr_frame_changed");
      return frame;
    } } : {}) }, props.inModal ? 40 : 30, !props.manuscriptPreview);

  const [translationSelection, setTranslationSelection] = useState<{ physicalPage: number; quote: string } | null>(null);
  const currentExcerpt = !busy && selection?.physicalPage === page ? { physicalPage: page, quote: selection.text.trim() } : null;
  const quoting = useRef(false);
  const quoteToDraft = async () => {
    if (!currentExcerpt || !props.onQuoteToDraft || quoting.current) return;
    quoting.current = true;
    setToolMessage(zh ? "正在核对出处并放入文稿…" : "Checking the source and adding it to the draft…");
    // Text read by a machine stays marked as such in the footnote.
    const origin = !recognizedPage ? "" : recognizedPage.contributor ? (zh ? "公共校订 · " : "Shared correction · ") + recognizedPage.contributor
      : recognizedPage.origin === "human_correction" ? (zh ? "据本人校订文字" : "own corrected text") : (zh ? "机器识别文字，未校订" : "machine-read text, not corrected");
    try {
      await props.onQuoteToDraft({ ...currentExcerpt, origin, requestId: crypto.randomUUID() });
      window.getSelection()?.removeAllRanges();
      if (alive.current) setToolMessage(zh ? "已引用到文稿，出处写在脚注里。在文稿中按 Ctrl+Z 可以撤销。" : "Quoted in the draft with its source in a footnote. Press Ctrl+Z in the draft to undo.");
    } catch {
      if (alive.current) setToolMessage(zh ? "没有放入文稿：原件或文稿刚有变化，请再试一次。" : "Not added: the original or the draft just changed. Try again.");
    } finally { quoting.current = false; }
  };
  const selectionActions: SelectionAction[] = !currentExcerpt ? [] : [
    ...(props.onQuoteToDraft ? [{ label: zh ? "引用到文稿" : "Quote in draft", main: true, run: () => void quoteToDraft() }] : []),
    ...(props.onSaveEvidence ? [{ label: zh ? "证据卡" : "Evidence card", run: () => props.onSaveEvidence?.(currentExcerpt) }] : []),
    ...(props.onCreateHighlight && selection?.rects.length ? [{ label: zh ? "高亮" : "Highlight", disabled: saving, run: () => void createHighlight() }] : []),
    ...(props.onNewNote ? [{ label: zh ? "记笔记" : "Take note", run: () => props.onNewNote?.(currentExcerpt) }] : []),
    ...(props.v1Api && props.contextIdentity?.libraryId && !scholarlyOpen ? [{ label: zh ? "翻译" : "Translate", run: () => openTranslation() }] : []),
    ...(!props.manuscriptPreview && assistantBroker?.available ? [{ label: zh ? "问助手" : "Ask assistant", run: () => assistantBroker.ask({ focusOnly: true, aboutSelection: true, send: false }) }] : []),
    { label: zh ? "复制" : "Copy", run: () => void copySelection() },
  ];
  const openTranslation = () => {
    if (scholarlyOpen) { if (scholarGuard.current?.() !== false) setScholarlyOpen(false); return; }
    setTranslationSelection(currentExcerpt);
    setPanel(null);
    setScholarlyOpen(true);
  };

  return (
    <section className="pdf-reader" onKeyDown={onKeyDown} aria-label={zh ? `PDF 阅读器：${title}` : `PDF reader: ${title}`}>
      <ReaderToolbar actions={props.toolbarActions} zh={zh} page={page} pageDraft={pageDraft} pageCount={pageCount} navigationPending={navigationPending} ready={!!document} busy={busy} renderedScale={renderedScale} fitWidth={zoom === "width"} selection={!!selection} canHighlight={!!props.onCreateHighlight} saving={saving} hasHighlights={!!props.highlights} highlightCount={props.highlights?.length ?? 0} showHighlights={showHighlights} ocrPanel={ocrPanel} highlightable={!selection || selection.rects.length > 0} hasAssistant={!props.manuscriptPreview && !!assistantBroker?.available} focusReading={props.focusReading ?? false} activePanel={panel} onPageDraft={setPageDraft} onSubmitPage={submitPage} onNavigate={goToPage} onZoom={changeZoom} onFitWidth={() => setZoom("width")} onCopy={() => void copySelection()} onHighlight={() => void createHighlight()} onNewNote={props.onNewNote ? () => props.onNewNote?.(currentExcerpt ?? undefined) : undefined}
        onTranslation={props.v1Api && props.contextIdentity?.libraryId ? openTranslation : undefined} translationOpen={scholarlyOpen} evidenceSelectionNeeded={props.evidenceFromSelection === true && selection?.physicalPage !== page} onSaveEvidence={props.onSaveEvidence ? () => {
        if (busy || (props.evidenceFromSelection && !currentExcerpt)) return;
        props.onSaveEvidence?.({ physicalPage: page, quote: currentExcerpt?.quote ?? "" });
      } : undefined} onRotate={(direction) => setRotation((value) => (value + (direction === "left" ? 270 : 90)) % 360)} onShowHighlights={setShowHighlights} onOpenPanel={(next, trigger, view) => { if (next === "ai") { assistantBroker?.setPresentation("dock"); return; } openPanel(next, trigger, view); }} />
      {selectionActions.length > 0 && <ReaderSelectionMenu area={contextRef.current?.contains(window.getSelection()?.anchorNode ?? null) ? contextRef : scrollRef}
        quote={currentExcerpt!.quote} actions={selectionActions} zh={zh} />}
      <div className={`pdf-reader__body${panel ? " pdf-reader__body--context" : ""}${panel === "thumbnails" ? " pdf-reader__body--thumbnails" : ""}`}>
      <div ref={scrollRef} className="pdf-reader__viewport" tabIndex={0} onPointerDown={(event) => event.currentTarget.focus({ preventScroll: true })}
        role="region" aria-label={zh ? "PDF 页面，左右方向键翻页，滚动至页边继续翻页" : "PDF page; Left / Right to navigate, scroll past page edges to turn"} aria-busy={busy && !error && !invalidPage}>
        {(error || invalidPage) && <div className="pdf-reader__message" role="alert">
          <p>{invalidPage ? (zh ? `本文件共有 ${pageCount} 页，请选择有效页码。` : `This document has ${pageCount} pages. Choose a valid page.`)
            : (zh ? "PDF 暂时无法显示，请重新加载。" : "The PDF could not be displayed. Please reload it.")}</p>
          {invalidPage ? <button type="button" className="button" onClick={() => goToPage(1)}>{zh ? "前往第一页" : "Go to first page"}</button>
            : <button type="button" className="button" onClick={retryDocument}>{zh ? "重新加载" : "Reload"}</button>}
        </div>}
        {!error && !invalidPage && busy && <div className="pdf-reader__loading" role="status">
          <span className="pdf-reader__spinner" aria-hidden="true" />{zh ? "正在加载页面…" : "Loading page…"}
        </div>}
        <div ref={surfaceRef} className="pdf-reader__surface" hidden={!!error || invalidPage} />
      </div>
      {unreadPage === page && canScanOnDevice && !onDevice && panel !== "ocr" && !scanHintClosed && !busy && !deviceBookBusy && !props.manuscriptPreview &&
        <div className="pdf-reader__scan-hint" role="note"><span>{zh ? "这一页是扫描图，还不能搜索、划选和引用。" : "This page is a scan. It cannot be searched, selected or cited yet."}</span>
          <button type="button" onClick={event => { setScanRequest(page); openPanel("device-ocr", event.currentTarget, "page"); }}>{zh ? "识别这一页" : "Read this page"}</button>
          {canScanBook && <button type="button" onClick={event => openPanel(preferDeviceBook ? "device-book" : "ocr", event.currentTarget, "book")}>{zh ? "识别整本" : "Read the whole book"}</button>}
          <button type="button" className="pdf-reader__icon-button" aria-label={zh ? "关闭提示" : "Close this hint"} onClick={() => setScanHintClosed(true)}><ReaderIcon name="close" /></button>
        </div>}
      <aside ref={contextRef} className={`pdf-reader__context${panel ? " is-open" : ""}`} data-panel={panel ?? "closed"} data-ocr-view={ocrView} aria-label={panel ? panelTitle : undefined}>
        {panel && <header className="pdf-reader__context-heading"><h3 ref={contextHeading} tabIndex={-1}>{panelTitle}</h3><button type="button" className="pdf-reader__icon-button" aria-label={zh ? "关闭阅读侧栏" : "Close reader panel"} onClick={closePanel}><ReaderIcon name="close" /></button></header>}
        <div className="pdf-reader__context-content">
          {panel === "thumbnails" && document && <PdfThumbnails document={document} page={page} navigationPending={navigationPending} onNavigate={navigateThumbnail} onThumbnailSettled={thumbnailSettled} zh={zh} rotation={rotation} />}
          {panel === "search" && <div className="pdf-reader__panel">
            <form className="pdf-reader__search-form" onSubmit={(event) => { event.preventDefault(); void readText("search"); }}>
              <input type="text" aria-label={zh ? "在文档中搜索" : "Search this document"} placeholder={zh ? "在文档中搜索" : "Search this document"} value={query} maxLength={200} onChange={(event) => setQuery(event.target.value)} />
              <div className="pdf-reader__search-range"><label>{zh ? "从" : "From"}<input aria-label={zh ? "文字操作起始页" : "Text operation first page"} type="number" min="1" max={pageCount ?? 1} value={rangeStart} onChange={(event) => setRangeStart(event.target.value)} /></label><label>{zh ? "到" : "To"}<input aria-label={zh ? "文字操作结束页" : "Text operation last page"} type="number" min="1" max={pageCount ?? 1} placeholder={String(pageCount ?? 1)} value={rangeEnd} onChange={(event) => setRangeEnd(event.target.value)} /></label></div>
              <div className="pdf-reader__panel-actions"><button type="submit" disabled={!document || textBusy || !query.trim()}>{zh ? "搜索" : "Search"}</button><button type="button" disabled={!document || textBusy} onClick={() => void readText("export")}>{zh ? "导出文字" : "Export text"}</button>{textBusy && <button type="button" onClick={cancelTextOperation}>{zh ? "取消" : "Cancel"}</button>}</div>
            </form>
            <p className="pdf-reader__hint">{zh ? "搜索整份文献，识别过的扫描页也能搜到。" : "Searches the whole document, including recognized scans."}{ocrPanel && <button type="button" className="pdf-reader__inline-action" onClick={() => { setOcrView("page"); setPanel(ocrPanel); }}>{zh ? "识别扫描页的文字" : "Recognize scanned pages"}</button>}</p>
            {!!results.length && <p className="pdf-reader__result-count">{zh ? `${results.length} 处匹配` : `${results.length} matches`}</p>}
            <ol className="pdf-reader__results">{results.map((result, index) => <li key={index}><button type="button" onClick={() => goToPage(result.page)}><strong>{zh ? "第 " + result.page + " 页" : "Page " + result.page}</strong><span>{result.excerpt}</span></button></li>)}</ol>
          </div>}
          {(props.localOcr || canScanBook) && !review && (panel === "ocr" || panel === "device-book" || (panel === "device-ocr" && canScanOnDevice)) &&
            <div className="pdf-reader__ocr-tabs" role="group" aria-label={zh ? "识别范围" : "Pages to read"}>
              {(canScanOnDevice || props.localOcr) && <button type="button" aria-pressed={!onBook} onClick={() => changeOcrScope("page")}>{zh ? "当前页" : "Current page"}</button>}
              <button type="button" aria-pressed={onBook} onClick={() => changeOcrScope("book")}>{zh ? "整本书" : "Whole book"}</button>
            </div>}
          {canScanBook && compute && <DesktopBookOcr key={bookScope} compute={compute} services={ocrServices} handle={deviceOcrHandle}
            prepare={props.cacheForPageOcr} visible={panel === "device-book"} blocked={bookOcrBusy || pageOcrBusy || !!props.cachingForOcr || !document}
            onBusyChange={setDeviceBookBusy} onReview={target => {
              if (!canScanOnDevice) return navigateThumbnail(target);
              goToPage(target);
              changeOcrScope("page");
            }} zh={zh} />}
          {!onDevice && otherDevice}
          {panel === "device-ocr" && (props.deviceOcrHandle || props.cacheForPageOcr) && localOcrRead &&
            <DesktopPageOcrPanel key={`${correctionScope}:${url}:${page}`} services={ocrServices} drafts={correctionDrafts} handle={props.deviceOcrHandle} physicalPage={page} read={localOcrRead} zh={zh}
              contribution={props.contextIdentity?.libraryId && props.localOcr?.api.contributions && props.contextIdentity.sourceId === props.localOcr.sourceId &&
                props.contextIdentity.resourceId === props.localOcr.resourceId ? text => <OcrContributionPanel api={props.localOcr!.api.contributions!}
                  page={{resourceId: props.localOcr!.resourceId, sourceId: props.localOcr!.sourceId, physicalPage: page}} text={text}/> : undefined}
              prepare={props.cacheForPageOcr} scanNow={scanRequest === page} onScanStarted={() => setScanRequest(null)}
              frame={paintedOcrPage?.isCurrent() && geometry.current?.page === page ? geometry.current : null}
              {...(review?.physicalPage === page && review.sourceId === deviceOcrSource?.sourceId && review.deviceText && { review: review.deviceText })}
              {...(canScanOnDevice && compute && { compute, scanReady: validPage && !deviceBookBusy && !props.cachingForOcr && !navigationPending && !busy && !error && geometry.current?.page === page })}
              {...(askWithDeviceOcr ? { onAsk: askWithDeviceOcr, askOnce: !readsOwnPages } : {})} />}
          {onDevice && otherDevice}
          {panel === "recognized-text" && <div className="pdf-reader__panel pdf-reader__recognized-plain">
            {recognizedPage ? <><p>{recognizedPage.contributor ? (zh ? "公共校订 · " : "Shared correction · ") + recognizedPage.contributor : recognizedPage.origin === "human_correction" ? (zh ? "人工校对 · 仅自己可见" : "Human correction · private") : recognizedPage.shared ? (zh ? "共享机器识别" : "Shared machine OCR") : (zh ? "私有机器识别" : "Private machine OCR")}</p>
              {recognizedPage.engineId && <small>{recognizedPage.engineId}</small>}
              {recognizedPage.truncated && <p>{zh ? "本页识别文字不完整。" : "OCR text of this page is incomplete."}</p>}
              <pre data-reading>{recognizedPage.text}</pre>
              {props.localOcr?.api.contributions && props.contextIdentity?.libraryId && <ContributionVersions key={ocrSourceKey + ":" + page}
                api={props.localOcr.api.contributions} page={{resourceId:props.contextIdentity.resourceId, sourceId:props.contextIdentity.sourceId, physicalPage:page}}/>}</> : <p>{zh ? "本页暂无已保存的识别文字。" : "No saved recognition text for this page."}</p>}
          </div>}
          {panel === "highlights" && <div className="pdf-reader__panel">
            {!props.highlights?.length && <p className="pdf-reader__hint">{zh ? "选中原文后点击“高亮选文”。" : "Select native text and choose Highlight selection."}</p>}
            <ol className="pdf-reader__results">{props.highlights?.map((highlight) => <li key={highlight.id}><button type="button" onClick={() => goToPage(highlight.physicalPage)}><strong>{zh ? "第 " + highlight.physicalPage + " 页" : "Page " + highlight.physicalPage}</strong><span>{highlight.text}</span></button>{props.onSaveEvidence && !props.evidenceFromSelection && <button type="button" className="pdf-reader__inline-action" disabled={saving} onClick={() => props.onSaveEvidence?.({ physicalPage: highlight.physicalPage, quote: highlight.text })}>{zh ? "存为证据卡" : "Evidence"}</button>}{props.onDeleteHighlight && <button type="button" className="pdf-reader__delete" disabled={saving} onClick={() => void removeHighlights([highlight])} aria-label={zh ? "删除高亮" : "Remove highlight"}><ReaderIcon name="close" /></button>}</li>)}</ol>
            {props.onDeleteHighlight && !!props.highlights?.length && <details className="pdf-reader__bulk-actions"><summary>{zh ? "管理这些高亮" : "Manage these highlights"}</summary><button type="button" disabled={saving} onClick={() => { if (window.confirm(zh ? "删除当前列表中的个人高亮？" : "Remove the personal highlights in this list?")) void removeHighlights(props.highlights ?? []); }}>{zh ? "清空列表高亮" : "Clear listed highlights"}</button></details>}
          </div>}
          {panel === "outline" && <nav className="pdf-reader__panel pdf-reader__outline" aria-label={zh ? "PDF 目录" : "PDF outline"}>
            {outline.status === "loading" && <p role="status">{zh ? "正在读取目录…" : "Loading outline…"}</p>}
            {outline.status === "failed" && <p role="status">{zh ? "目录暂不可用，关闭后可重新打开。" : "Outline unavailable. Close and reopen to retry."}</p>}
            {outline.status === "ready" && !outline.entries.length && <p className="pdf-reader__hint">{zh ? "此PDF没有内嵌目录，可使用页码导航。" : "This PDF has no embedded outline. Use page navigation instead."}</p>}
            <ol>{outline.entries.map((entry, index) => <li key={index} style={{ paddingInlineStart: `${entry.depth * 12}px` }}><button type="button" disabled={outlinePending || navigationPending || (!Array.isArray(entry.destination) && typeof entry.destination !== "string")} onClick={() => void navigateOutline(entry)}>{entry.title}</button></li>)}</ol>
            {outline.limited && <p className="pdf-reader__hint">{zh ? "目录很长，仅显示前 3000 项、最多 32 层。" : "Showing up to 3000 entries and 32 outline levels."}</p>}
          </nav>}
          {props.localOcr && <div className="pdf-reader__ocr">
            <div className="pdf-reader__ocr-page"><CurrentPageOcr enginesVisible={panel === "ocr" && ocrView === "page"} connection={props.localOcr} physicalPage={page} painted={!busy && !error && paintedOcrPage?.isCurrent() ? paintedOcrPage : null} focusReading={props.focusReading ?? false} refreshVersion={ocrRefresh} blocked={bookOcrBusy || deviceBookBusy} onBusyChange={setPageOcrBusy} onSaved={() => setOcrRefresh((value) => value + 1)} /></div>
            <div className="pdf-reader__ocr-book"><WholeBookOcr enginesVisible={panel === "ocr" && ocrView === "book"} connection={props.localOcr} document={bookDocument} pageCount={pageCount} blocked={pageOcrBusy || deviceBookBusy} onBusyChange={setBookOcrBusy} onCheckpoint={() => setOcrRefresh((value) => value + 1)} onReview={(target) => { setOcrRefresh((value) => value + 1); goToPage(target); }} /></div>
          </div>}
        </div>
      </aside>
      {scholarlyOpen && props.v1Api && props.contextIdentity?.libraryId && (
        <ReaderScholarlyDrawer
          onNavigate={goToPage}
          api={props.v1Api}
          libraryId={props.contextIdentity.libraryId}
          fileId={props.contextIdentity.resourceId}
          sourceId={props.contextIdentity.sourceId}
          physicalPage={page}
          {...(translationSelection?.physicalPage === page ? { selectedText: translationSelection.quote } : {})}
          open={scholarlyOpen} guardRef={scholarGuard}
          onClose={() => setScholarlyOpen(false)}
          zh={zh}
        />
      )}
      </div>
      {toolMessage && <div className="pdf-reader__tool-status" role="status">{toolMessage}</div>}
      <div className="pdf-reader__status" role="status">
        <span>{pageCount && !busy && !error && validPage ? (zh ? `第 ${page} / ${pageCount} 页` : `Page ${page} of ${pageCount}`) : "\u00a0"}</span>
        {(deviceBookBusy || bookOcrBusy || pageOcrBusy) && <button type="button" className="pdf-reader__ocr-status" onClick={(event) => openPanel(deviceBookBusy ? "device-book" : "ocr", event.currentTarget, deviceBookBusy || bookOcrBusy ? "book" : "page")}>{zh ? "正在识别文字" : "Recognizing text"}</button>}
        <span>{recognizedPage && <button type="button" className="pdf-reader__recognized-status" onClick={(event) => recognizedPage.device ? openPanel("device-ocr", event.currentTarget, "page") : openPanel("recognized-text", event.currentTarget)}>{recognizedPage.origin === "human_correction" ? (zh ? "人工校对 · 查看文字" : "Human correction · Read text") : (zh ? "机器识别 · 查看文字" : "Machine OCR · Read text")}</button>}{textUnavailable ? (zh ? "本页文字暂不可选中" : "Text selection unavailable on this page") : null}</span>
      </div>
    </section>
  );
}
