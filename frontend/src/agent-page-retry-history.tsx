import { useEffect, useRef, useState } from "react";
import type { AgentOperationsApi, PageRetryExecution } from "./agent-operations-api.ts";
import type { AssistantContextData } from "./assistant-context.tsx";
import type { LocalOcrApi, LocalOcrResult } from "./local-ocr-api.ts";

/** A receipt is an execution identity, not a promise of OCR completion. */
export function AgentPageRetryHistory({ operations, ocr, accountId, context, visible, zh, onPresenceChange }: {
  operations: AgentOperationsApi; ocr: LocalOcrApi; accountId: string; context: AssistantContextData; visible: boolean; zh: boolean;
  onPresenceChange?: (present: boolean) => void;
}) {
  const [items, setItems] = useState<PageRetryExecution[]>([]);
  const [cursors, setCursors] = useState<Array<string | undefined>>([undefined]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const cursor = cursors[cursors.length - 1];
  const [results, setResults] = useState<Record<string, LocalOcrResult>>({});
  const [error, setError] = useState(false), [cancelError, setCancelError] = useState(false), [cancelling, setCancelling] = useState<string | null>(null);
  const epoch = useRef(0), refresh = useRef<() => void>(() => {});
  const t = (cn: string, en: string) => zh ? cn : en;
  useEffect(() => {
    onPresenceChange?.(visible && (items.length > 0 || nextCursor !== null || cursors.length > 1 || error));
  }, [cursors.length, error, items.length, nextCursor, onPresenceChange, visible]);
  useEffect(() => {
    const generation = ++epoch.current, abort = new AbortController();
    let timer: number | undefined, inFlight = false;
    setItems([]); setNextCursor(null); setResults({}); setError(false); setCancelError(false); setCancelling(null);
    if (!visible) return () => { abort.abort(); epoch.current++; };
    const current = () => !abort.signal.aborted && epoch.current === generation;
    const load = async () => {
      if (inFlight || !current()) return; inFlight = true;
      // A stalled revalidation must not keep previously authorized text visible indefinitely.
      let expired = false, pollAgain = true;
      const deadline = window.setTimeout(() => {
        expired = true;
        if (current()) { setItems([]); setNextCursor(null); setResults({}); setError(true); }
      }, 5000);
      const valid = () => current() && !expired;
      try {
        const pageResult = await operations.listExecutions(abort.signal, cursor);
        const next = pageResult.items;
        if (!valid()) return;
        setItems(next); setNextCursor(pageResult.nextCursor); setError(false);
        pollAgain = next.length > 0;
        const texts: Record<string, LocalOcrResult> = {};
        for (const item of next) {
          const page = item.receipt.outcome.privateOcrPage, target = item.receipt.target, last = item.history?.events.at(-1);
          if (!page || context.module !== "reader" || context.resourceId !== target.resourceId || context.sourceId !== target.sourceId || context.page !== page.physicalPage) continue;
          const resultId = item.job?.state === "succeeded" ? item.job.resultId : !item.job && last?.state === "succeeded" ? last.resultId : null;
          if (!resultId) continue;
          const result = await ocr.result(resultId, abort.signal);
          if (!valid()) return;
          if (result.id !== resultId || result.resourceId !== target.resourceId || result.sourceId !== target.sourceId || result.physicalPage !== page.physicalPage ||
            result.deviceId !== page.deviceId || result.machine.requestId !== page.requestId) throw new Error("invalid_result");
          texts[page.requestId] = result;
        }
        if (valid()) setResults(texts);
      } catch { if (valid()) { setItems([]); setNextCursor(null); setResults({}); setError(true); } }
      finally { window.clearTimeout(deadline); inFlight = false; if (current() && pollAgain) timer = window.setTimeout(load, 2000); }
    };
    refresh.current = () => { if (timer) window.clearTimeout(timer); void load(); };
    void load();
    return () => { abort.abort(); if (timer) window.clearTimeout(timer); epoch.current++; refresh.current = () => {}; };
  }, [operations, ocr, accountId, visible, context.module, context.resourceId, context.sourceId, context.page, cursor]);
  async function cancel(item: PageRetryExecution) {
    const page = item.receipt.outcome.privateOcrPage;
    if (!page || cancelling) return;
    const generation = epoch.current;
    setCancelling(page.requestId); setCancelError(false);
    try { await ocr.cancel(page.requestId); if (generation === epoch.current) refresh.current(); }
    catch { if (generation === epoch.current) setCancelError(true); }
    finally { if (generation === epoch.current) setCancelling(null); }
  }
  return <>
    {error && <p role="status">{t("无法读取任务状态；网络中断不等于任务取消或失败。请稍后重试。", "Could not read task state. A network interruption does not mean cancellation or failure; retry later.")}</p>}
    {cancelError && <p role="status">{t("取消请求未得到确认，请刷新查看实际任务状态。", "Cancellation was not confirmed; refresh to check the actual task state.")}</p>}
    <nav aria-label={t("\u4efb\u52a1\u5386\u53f2\u5206\u9875", "Task history pages")}>
      {cursors.length > 1 && <button type="button" onClick={() => setCursors(c => c.slice(0, -1))}>{t("\u8f83\u65b0\u4efb\u52a1", "Newer tasks")}</button>}
      {nextCursor && <button type="button" onClick={() => setCursors(c => [...c, nextCursor])}>{t("\u66f4\u65e9\u4efb\u52a1", "Older tasks")}</button>}
    </nav>
    {items.map(item => {
      const page = item.receipt.outcome.privateOcrPage; if (!page) return null;
      const last = item.history?.events.at(-1), state = item.job?.state ?? last?.state;
      const states: Record<string, string> = { queued: t("排队中（未完成）", "Queued (not complete)"), running: t("处理中（未完成）", "Running (not complete)"), succeeded: t("已返回结果", "Result returned"), failed: t("识别失败", "Recognition failed"), cancelled: t("已取消", "Cancelled") };
      const interrupted = !item.job && item.history?.continuity === "interrupted";
      const result = results[page.requestId];
      return <section className="ga-task-card" key={item.receipt.id} aria-label={t(`第 ${page.physicalPage} 页重试任务`, `Page ${page.physicalPage} retry task`)}>
        <strong>{t("已提交的单页重试", "Submitted page retry")}</strong>
        <dl><dt>{t("文献 ID", "Source")}</dt><dd>{item.receipt.target.resourceId}</dd><dt>{t("物理页", "Physical page")}</dt><dd>{page.physicalPage}</dd>
          <dt>{t("请求 ID", "Request ID")}</dt><dd>{page.requestId}</dd><dt>{t("状态", "State")}</dt><dd>{interrupted ? t("已中断（当前 Core 无法继续）", "Interrupted (current Core cannot continue)") : state ? states[state] ?? state : t("状态不可用", "State unavailable")}{!item.job && state && !interrupted ? t("（历史记录，当前进程状态未知）", " (historical; current process state unknown)") : ""}</dd>
          {(item.job?.errorCode ?? last?.errorCode) && !(state === "cancelled" && (item.job?.errorCode ?? last?.errorCode) === "cancelled") && <><dt>{t("失败原因", "Error")}</dt><dd>{item.job?.errorCode ?? last?.errorCode}</dd></>}</dl>
        {interrupted && <p role="status">{t("最后记录：", "Last recorded state: ")}{state ? states[state] ?? state : ""}. {t("设备是否仍在执行未知。请先确认原设备已停止该任务并检查已保存结果，然后回到原文献对应页面，使用“当前页OCR”主动重新捕获并识别；这会创建新请求，不会复用旧审批或回执。", "Whether the device is still executing is unknown. First confirm the original device has stopped the task and check saved results. Then return to the source page and explicitly use Current page OCR to recapture and recognize it. This creates a new request; the old approval and receipt are not reused.")}</p>}
        {item.job && ["queued", "running"].includes(item.job.state) && <button type="button" disabled={!!cancelling} onClick={() => void cancel(item)}>{t("取消此 OCR 任务", "Cancel this OCR task")}</button>}
        {result && <><strong>{t("OCR 结果（浏览器渲染，未经核验）", "OCR result (client-rendered, unverified)")}</strong><p dir="auto">{result.machine.text || t("没有识别到文字。", "No recognized text.")}</p></>}
      </section>;
    })}
  </>;
}
