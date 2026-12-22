import { useEffect, useRef, useState } from "react";
import type { desktopHost, DesktopLocalBookCoverage } from "./desktop-host.ts";
import { desktopOcrStrategy, type DesktopOcrStrategy } from "@academiccloud/compute-contracts";
import { automaticOcr, OcrOptions, OcrPlanningNote, ocrRequest, useOcrLanguages } from "./desktop-ocr-options.tsx";
import { ocrRecoveryMessage, readerOcrProgress } from "./desktop-ocr-progress.ts";

type Compute = NonNullable<NonNullable<ReturnType<typeof desktopHost>>["compute"]>;

interface Props {
  compute: Compute;
  handle: string | undefined;
  prepare: ((scan: (handle: string) => Promise<void>) => Promise<void>) | undefined;
  visible: boolean;
  blocked: boolean;
  onBusyChange: (busy: boolean) => void;
  onReview: (page: number) => void;
  zh: boolean;
}

export function DesktopBookOcr({ compute, handle, prepare, visible, blocked, onBusyChange, onReview, zh }: Props) {
  const probe = useOcrLanguages(compute, visible);
  const {languages} = probe;
  const [choice, setChoice] = useState<DesktopOcrStrategy>();
  const [coverage, setCoverage] = useState<DesktopLocalBookCoverage | null>();
  const saved = desktopOcrStrategy(coverage?.readerBookStrategy, "missing");
  const strategy = choice ?? saved ?? automaticOcr("missing");
  const { language } = strategy;
  const available = languages?.length && (language === "auto" || languages.includes(language));
  const [reason, setReason] = useState("");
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
    const scan = async (source: string) => {
      if (task.current !== current) return;
      current.handle = source;
      setActiveHandle(source);
      const result = await recognize(source, ocrRequest(strategy));
      if (task.current !== current) return;
      readVersion.current++;
      if (result.ok) setCoverage(result.coverage);
      else {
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
  return <section className="pdf-reader__panel pdf-reader__recognized-plain" aria-label={zh ? "本机整书识别" : "On-device book OCR"}>
    {coverage && <p>{zh ? `共 ${coverage.pageCount} 页，${coverage.nonEmptyNativePages} 页已有原文，${coverage.recognizedMissingPages ?? 0} 页已识别出文字。`
      : `${coverage.pageCount} pages · ${coverage.nonEmptyNativePages} with native text · ${coverage.recognizedMissingPages ?? 0} with OCR text`}</p>}
    <OcrPlanningNote book missingWindowsLanguages={coverage?.missingWindowsLanguages} planning={coverage?.ocrPlanning} fallbackPages={coverage?.fallbackPages} strategy={saved ?? undefined} zh={zh}/>
    {empty > 0 && <p>{zh ? `${empty} 页未识别出文字。` : `No text found on ${empty} ${empty === 1 ? "page" : "pages"}.`}</p>}
    {!!coverage?.reviewPages?.length && <p>{zh ? `${coverage.reviewPages.length} 页识别结果存疑，请对照原页核对。` : `Check ${coverage.reviewPages.length} uncertain readings against the original.`}</p>}
    {reviewPages.length > 0 && <div className="pdf-reader__panel-actions">
      {reviewPages.slice(0, reviewLimit).map(page => <button key={page} type="button" onClick={() => onReview(page)}>
        {zh ? `核对第 ${page} 页` : `Review page ${page}`}
      </button>)}
      {reviewPages.length > reviewLimit && <button type="button" onClick={() => setReviewLimit(limit => limit + 20)}>{zh ? "更多页码" : "More pages"}</button>}
    </div>}
    {remaining !== undefined && <p role="status">{zh ? `还有 ${remaining} 页待识别` : `${remaining} ${remaining === 1 ? "page" : "pages"} remaining`}</p>}
    {!handle && !running && <p>{zh ? "识别时会将原件保存到本机。" : "Scanning saves the original on this device."}</p>}
    <OcrOptions strategy={strategy} probe={probe} disabled={running || coverage === undefined} checkingBlocked={running} onChange={setChoice} zh={zh}/>
    {running ? <>
      <p role="status">{activeHandle ? (zh ? "正在本机识别，已校订的页面会保留。" : "Scanning on this device. Corrections are preserved.") : (zh ? "正在准备原件…" : "Preparing the original…")}</p>
      <button type="button" disabled={stopping || !activeHandle} onClick={() => void pause()}>{stopping ? (zh ? "正在暂停…" : "Pausing…") : (zh ? "暂停识别" : "Pause OCR")}</button>
    </> : remaining !== 0 && <button type="button" disabled={blocked || !available || coverage === undefined} onClick={() => void start()}>
      {strategy.scope === "all" && !resumed ? (zh ? "重新识别全书" : "Rescan all pages") :
        coverage?.ocrPages || reason === "aborted" ? (zh ? "继续识别剩余页" : "Resume remaining pages") : (zh ? "在本机识别整书" : "Scan this book on this device")}
    </button>}
    {reason && <p role="status">{ocrRecoveryMessage(reason, zh)}</p>}
  </section>;
}
