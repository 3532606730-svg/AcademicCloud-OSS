import { useEffect, useRef, useState } from "react";
import type { desktopHost, DesktopLocalBookCoverage } from "./desktop-host.ts";
import { desktopOcrStrategy, type DesktopOcrStrategy } from "@academiccloud/compute-contracts";
import { automaticOcr, ocrFallbackNotice, OcrLanguageNote, ocrMethodReady, OcrOptions, ocrRequest, useOcrMethods } from "./desktop-ocr-options.tsx";
import { ocrRecoveryMessage, readerOcrProgress } from "./desktop-ocr-progress.ts";
import { chosenOcrService } from "@academiccloud/compute-contracts";
import type { OcrServicesConnection } from "./use-ocr-services.ts";

type Compute = NonNullable<NonNullable<ReturnType<typeof desktopHost>>["compute"]>;

interface Props {
  compute: Compute;
  services?: OcrServicesConnection | undefined;
  handle: string | undefined;
  prepare: ((scan: (handle: string) => Promise<void>) => Promise<void>) | undefined;
  visible: boolean;
  blocked: boolean;
  onBusyChange: (busy: boolean) => void;
  onReview: (page: number) => void;
  zh: boolean;
}

export function DesktopBookOcr({ compute, services, handle, prepare, visible, blocked, onBusyChange, onReview, zh }: Props) {
  const methods = useOcrMethods(compute, services, visible);
  const [choice, setChoice] = useState<DesktopOcrStrategy>();
  /** Everything has been read, and the researcher wants it read once more. */
  const [again, setAgain] = useState(false);
  const [coverage, setCoverage] = useState<DesktopLocalBookCoverage | null>();
  // Unfinished work goes on the way it began. Otherwise the usual choice of the researcher applies.
  const saved = coverage?.remainingPages ? desktopOcrStrategy(coverage.readerBookStrategy, "missing") : null;
  const strategy = choice ?? saved ?? automaticOcr("missing", methods.usual);
  const { language } = strategy;
  const available = ocrMethodReady(strategy, methods);
  const online = chosenOcrService(strategy.engine) !== null;
  const [reason, setReason] = useState("");
  const [skipped, setSkipped] = useState<{ pages: number; code: string | undefined }>();
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [activeHandle, setActiveHandle] = useState<string>();
  const [reviewLimit, setReviewLimit] = useState(20);
  useEffect(() => { setReviewLimit(20); }, [language]);
  const task = useRef<{ handle?: string } | null>(null);
  const readVersion = useRef(0);

  useEffect(() => () => {
    const current = task.current;
    task.current = null;
    if (current?.handle) void compute.cancelReaderBook?.(current.handle).catch(() => {});
    if (current) onBusyChange(false);
  }, [compute, onBusyChange]);

  useEffect(() => {
    if (!visible) return;
    const source = activeHandle ?? handle;
    if (!source || !compute.readerBookCoverage) { setCoverage(null); return; }
    const read = compute.readerBookCoverage;
    const version = ++readVersion.current;
    let timer: number | undefined;
    const refresh = async () => {
      const value = await read(source).catch(() => null);
      if (readVersion.current !== version) return;
      setCoverage(value);
      if (running || value?.nativeScanPending) timer = window.setTimeout(refresh, 1500);
    };
    void refresh();
    return () => { readVersion.current++; window.clearTimeout(timer); };
  }, [compute, visible, running, handle, activeHandle]);

  async function start() {
    if (task.current || blocked || !available || !compute.recognizeReaderBook) return;
    const recognize = compute.recognizeReaderBook;
    const current: { handle?: string } = {};
    task.current = current;
    setRunning(true);
    onBusyChange(true);
    setReason("");
    setSkipped(undefined);
    setAgain(false);
    const scan = async (source: string) => {
      if (task.current !== current) return;
      current.handle = source;
      setActiveHandle(source);
      const result = await recognize(source, ocrRequest(strategy));
      if (task.current !== current) return;
      readVersion.current++;
      if (result.ok) {
        setCoverage(result.coverage);
        if (result.failedPages) setSkipped({ pages: result.failedPages, code: result.failure });
      } else {
        setReason(result.code);
        if (result.code === "source_unavailable" || result.code === "session_changed") setCoverage(null);
      }
    };
    try {
      if (handle) await scan(handle);
      else await prepare?.(scan);
      if (task.current === current && !current.handle) setReason("original_not_cached");
    } catch {
      if (task.current === current) setReason("source_unavailable");
    } finally {
      if (task.current === current) {
        task.current = null;
        setActiveHandle(undefined);
        setRunning(false);
        setStopping(false);
        onBusyChange(false);
      }
    }
  }

  async function pause() {
    const current = task.current;
    if (!current?.handle || stopping) return;
    setStopping(true);
    const accepted = await compute.cancelReaderBook?.(current.handle).catch(() => false);
    if (!accepted && task.current === current) setStopping(false);
  }

  if (!visible) return null;
  const { resumed, remaining } = readerOcrProgress(coverage, strategy);
  const empty = coverage?.ocrEmptyPagesByLanguage?.[language] ?? 0;
  const reviewPages = [...new Set([...(coverage?.reviewPages ?? []), ...(coverage?.ocrReviewPages?.[language] ?? [])])].sort((a, b) => a - b);
  const done = (coverage?.nonEmptyNativePages ?? 0) + (coverage?.recognizedMissingPages ?? 0);
  const complete = !running && remaining === 0 && !again;
  const count = remaining || (strategy.scope === "all" ? coverage?.pageCount : undefined);
  const fallback = !online && ocrFallbackNotice(coverage?.fallbackPages, zh);
  return <section className="pdf-reader__panel pdf-reader__recognized-plain" aria-label={zh ? "识别整本书" : "Whole-book text recognition"}>
    {coverage && <><p>{zh ? `共 ${coverage.pageCount} 页，${done} 页已有文字。` : `${done} of ${coverage.pageCount} pages have text.`}</p>
      <progress className="ocr-options__progress" max={coverage.pageCount} value={Math.min(done, coverage.pageCount)} aria-label={zh ? "已有文字的页数" : "Pages with text"} /></>}
    {!online && <OcrLanguageNote missingWindowsLanguages={coverage?.missingWindowsLanguages} zh={zh}/>}
    {fallback && <p>{fallback}</p>}
    {empty > 0 && <p>{zh ? `${empty} 页未识别出文字。` : `No text found on ${empty} ${empty === 1 ? "page" : "pages"}.`}</p>}
    {!!coverage?.reviewPages?.length && <p>{zh ? `${coverage.reviewPages.length} 页识别结果存疑，请对照原页核对。` : `Check ${coverage.reviewPages.length} uncertain readings against the original.`}</p>}
    {reviewPages.length > 0 && <div className="pdf-reader__panel-actions">
      {reviewPages.slice(0, reviewLimit).map(page => <button key={page} type="button" onClick={() => onReview(page)}>
        {zh ? `核对第 ${page} 页` : `Review page ${page}`}
      </button>)}
      {reviewPages.length > reviewLimit && <button type="button" onClick={() => setReviewLimit(limit => limit + 20)}>{zh ? "更多页码" : "More pages"}</button>}
    </div>}
    {complete && <>
      <p role="status">{zh ? "这本书已经识别完，可以搜索、划选和引用。" : "The whole book has been read. You can search, select and cite it."}</p>
      <button type="button" className="settings-link" onClick={() => { setAgain(true); setChoice(automaticOcr("all", methods.usual)); }}>{zh ? "换一种方式重新识别…" : "Read it again another way…"}</button>
    </>}
    {!!remaining && <p role="status">{zh ? `还有 ${remaining} 页待识别` : `${remaining} ${remaining === 1 ? "page" : "pages"} remaining`}</p>}
    {!handle && !running && <p>{zh ? "识别时会将原件保存到本机。" : "Scanning saves the original on this device."}</p>}
    {!complete && <OcrOptions strategy={strategy} methods={methods} pages={count} disabled={running || coverage === undefined} checkingBlocked={running} onChange={setChoice} zh={zh}/>}
    {skipped && <p role="status">{zh ? `有 ${skipped.pages} 页没有读出。` : `${skipped.pages} ${skipped.pages === 1 ? "page was" : "pages were"} not read. `}{skipped.code && ocrRecoveryMessage(skipped.code, zh)}{zh ? "点「继续」只补这些页。" : " Resume reads only those pages."}</p>}
    {running ? <>
      <p role="status">{activeHandle ? (zh ? "正在识别，可以继续阅读。你校订过的页不会被改动。" : "Reading the pages. You can go on reading. Pages you corrected stay as they are.") : (zh ? "正在准备原件…" : "Preparing the original…")}</p>
      <button type="button" disabled={stopping || !activeHandle} onClick={() => void pause()}>{stopping ? (zh ? "正在暂停…" : "Pausing…") : (zh ? "暂停识别" : "Pause OCR")}</button>
    </> : !complete && <button type="button" disabled={blocked || !available || coverage === undefined || remaining === 0} onClick={() => void start()}>
      {strategy.scope === "all" && !resumed ? (zh ? "重新识别整本" : "Read all pages again") :
        coverage?.ocrPages || reason === "aborted" ? (zh ? "继续识别剩余页" : "Resume remaining pages") : (zh ? "识别整本" : "Read the whole book")}
    </button>}
    {again && remaining === 0 && <p>{zh ? "这种方式已经读过整本书，换一种识别方式再开始。" : "This method has already read the whole book. Choose another one first."}</p>}
    {reason && <p role="status">{ocrRecoveryMessage(reason, zh)}</p>}
  </section>;
}
