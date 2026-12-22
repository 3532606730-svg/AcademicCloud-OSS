import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import type { AgentOperationsApi, PageRetryApproval } from "./agent-operations-api.ts";
import { AgentPageRetryController, type PageRetryProgress } from "./agent-page-retry-controller.ts";
import { AgentPageRetryHistory } from "./agent-page-retry-history.tsx";
import type { AssistantContextData } from "./assistant-context.tsx";
import type { LocalOcrApi, LocalOcrDevice } from "./local-ocr-api.ts";

export function AgentOperations({ operations, ocr, accountId, context, visible, zh = false, detailsRef, approvalVersion }: {
  operations: AgentOperationsApi; ocr: LocalOcrApi; accountId: string; context: AssistantContextData; visible: boolean; zh?: boolean;
  detailsRef?: Ref<HTMLDetailsElement>; approvalVersion?: string;
}) {
  const t = (cn: string, en: string) => zh ? cn : en;
  const controller = useMemo(() => new AgentPageRetryController(operations, ocr), [operations, ocr]);
  const [items, setItems] = useState<PageRetryApproval[]>([]), [devices, setDevices] = useState<LocalOcrDevice[]>([]);
  const [loaded, setLoaded] = useState(false), [busy, setBusy] = useState(false);
  const [hasHistory, setHasHistory] = useState(false);
  const [progress, setProgress] = useState<PageRetryProgress | null>(null), [historyVersion, setHistoryVersion] = useState(0);
  const [message, setMessage] = useState<"load_failed" | "revoked" | "failed" | "cancelled" | "">("");
  const latest = useRef({ context, accountId, visible }); latest.current = { context, accountId, visible };
  const generation = useRef(0), busyRef = useRef(false), fetchController = useRef<AbortController | null>(null), fetchEpoch = useRef(0);
  const previousAccount = useRef(accountId);
  const key = `${accountId}:${context.resourceId ?? ""}:${context.sourceId ?? ""}:${context.page ?? ""}:${visible}`;
  useLayoutEffect(() => {
    generation.current++; controller.stopObserving(); busyRef.current = false; setBusy(false); setProgress(null); setMessage(""); setHasHistory(false);
    if (previousAccount.current !== accountId) { fetchEpoch.current++; fetchController.current?.abort(); setItems([]); setDevices([]); setLoaded(false); previousAccount.current = accountId; }
    return () => { generation.current++; controller.stopObserving(); };
  }, [controller, key]);
  const refresh = useCallback(async () => {
    fetchController.current?.abort(); const abort = new AbortController(); fetchController.current = abort;
    const epoch = ++fetchEpoch.current, requestedAccount = latest.current.accountId;
    const current = () => !abort.signal.aborted && epoch === fetchEpoch.current && latest.current.visible && latest.current.accountId === requestedAccount;
    // Device labels are optional; a failed device lookup must not hide a valid approval.
    void ocr.devices(abort.signal).then(next => { if (current()) setDevices(next); }, () => { if (current()) setDevices([]); });
    try {
      const next = await operations.list(abort.signal);
      if (current()) { setItems(next); setLoaded(true); setMessage(old => old === "load_failed" ? "" : old); }
    } catch { if (current()) { setItems([]); setLoaded(false); setMessage("load_failed"); } }
  }, [operations, ocr]);
  useEffect(() => {
    if (visible) { if (!busyRef.current) void refresh(); }
    else { fetchController.current?.abort(); setItems([]); setDevices([]); setLoaded(false); }
    return () => { fetchEpoch.current++; fetchController.current?.abort(); };
  }, [visible, accountId, refresh, approvalVersion]);
  const currentFor = (item: PageRetryApproval, epoch: number) => {
    const value = latest.current;
    return generation.current === epoch && value.visible && value.accountId === accountId && value.context.module === "reader" &&
      value.context.resourceId === item.proposal.target.resourceId && value.context.sourceId === item.proposal.target.sourceId &&
      value.context.page === item.physicalPage && !!value.context.capturePage;
  };
  async function decide(item: PageRetryApproval, action: "retry" | "revoke") {
    if (busyRef.current) return;
    const epoch = generation.current;
    if (action === "retry" && !currentFor(item, epoch)) return;
    fetchEpoch.current++; fetchController.current?.abort();
    busyRef.current = true; setBusy(true); setMessage("");
    try {
      if (action === "revoke") {
        await operations.revoke(item.proposal.id, item.proposal.digest);
        if (epoch === generation.current && latest.current.visible) { setItems(old => old.filter(value => value.proposal.id !== item.proposal.id)); setMessage("revoked"); }
        return;
      }
      const approval = await operations.confirm(item.proposal.id, item.proposal.digest);
      if (!currentFor(item, epoch)) return;
      const capture = latest.current.context.capturePage!;
      const completed = await controller.run(item, approval, capture, () => currentFor(item, epoch), value => { if (currentFor(item, epoch)) setProgress(value); });
      if (!completed || !currentFor(item, epoch)) return;
      setHistoryVersion(version => version + 1); setProgress(null); setItems(old => old.filter(value => value.proposal.id !== item.proposal.id)); setMessage("");
    } catch {
      if (epoch === generation.current && latest.current.visible) { setProgress(null); setMessage("failed"); }
    } finally { if (epoch === generation.current) { busyRef.current = false; setBusy(false); if (latest.current.visible) void refresh(); } }
  }
  function cancel() { generation.current++; controller.cancel(); busyRef.current = false; setBusy(false); setProgress(null); setMessage("cancelled"); }
  const messages = {
    load_failed: t("无法读取审批，请检查网络后刷新。", "Could not load page retry approvals."),
    revoked: t("已撤销审批；未启动 OCR。", "Approval revoked; no OCR was started."),
    failed: t("重试未完成。请检查文献版本、页码、设备和审批状态，然后刷新；若请求已提交，请先查看实际任务状态。", "Page retry could not be completed. Check the page, device and approval, then refresh; if submitted, check the actual job status."),
    cancelled: t("已请求停止等待和取消任务；取消结果尚未确认。已批准但未使用的授权可能保留至过期或撤销。", "Stopped waiting and requested cancellation; cancellation is not confirmed. An unused approval may remain until it expires or is revoked."),
  };
  const showPanel = visible && (items.length > 0 || !!message || !!progress || hasHistory);
  return <details className="ga-tools ga-page-retries" hidden={!showPanel} ref={detailsRef}>
    <summary>{t("单页重试审批", "Page retry approvals")}{items.length ? ` (${items.length})` : ""}</summary>
    <p>{t("请核对操作范围、物理页码和设备。排队不代表 OCR 已完成。", "Review the exact page and device before allowing a browser-rendered retry. Queued is not completed OCR.")}</p>
    <button type="button" onClick={() => void refresh()} disabled={busy}>{t("刷新审批", "Refresh approvals")}</button>
    {loaded && !items.length && <p>{t("没有待处理的单页重试。", "No pending page retries.")}</p>}
    {items.map(item => {
      const before = item.proposal.before && typeof item.proposal.before === "object" && !Array.isArray(item.proposal.before) ? item.proposal.before : null;
      const sameSource = context.module === "reader" && context.resourceId === item.proposal.target.resourceId && context.sourceId === item.proposal.target.sourceId;
      const matches = sameSource && context.page === item.physicalPage && !!context.capturePage;
      const device = devices.find(value => value.id === item.deviceId);
      const failure = String(before?.errorCode ?? before?.latestRecordedState ?? "unknown");
      const reason = ({ engine_failed: t("识别引擎报告失败", "Engine reported failure"), engine_busy: t("识别引擎忙", "Engine busy"),
        invalid_result: t("设备返回无效结果", "Invalid device result"), cancelled: t("任务已取消", "Task cancelled"), unknown: t("未知", "Unknown") } as Record<string, string>)[failure] ?? failure;
      return <section className="ga-task-card" key={item.proposal.id} aria-label={t(`第 ${item.physicalPage} 物理页重试审批`, `Page ${item.physicalPage} retry approval`)}>
        <strong>{t(`重试 PDF 物理第 ${item.physicalPage} 页`, `Retry page ${item.physicalPage}`)}</strong>
        <dl><dt>{t("文献", "Document")}</dt><dd>{sameSource && context.title ? context.title : t("请打开原文献查看名称", "Open the source to see its title")}</dd>
          <dt>{t("文献 ID", "Source")}</dt><dd>{item.proposal.target.resourceId}</dd><dt>{t("原任务", "Original task")}</dt><dd>{item.taskId}</dd>
          <dt>{t("失败记录", "Failure")}</dt><dd>{reason} ({failure})</dd><dt>{t("执行设备", "Device")}</dt><dd>{device ? `${device.label} · ${item.deviceId}` : item.deviceId}</dd>
          <dt>{t("审批", "Approval")}</dt><dd>{item.approvalState === "approved" ? t("已批准，待继续", "Approved, ready to continue") : t("待确认", "Pending")}</dd></dl>
        {!matches && <p>{t("请在阅读器中打开此原文献及对应物理页后继续。", "Open this exact source and page in the Reader to continue.")}</p>}
        <button type="button" disabled={busy || !matches} onClick={() => void decide(item, "retry")}>{item.approvalState === "approved" ? t("继续重试", "Continue retry") : t("确认并重试", "Confirm and retry")}</button>{" "}
        <button type="button" disabled={busy} onClick={() => void decide(item, "revoke")}>{t("撤销审批", "Revoke")}</button>
      </section>;
    })}
    <AgentPageRetryHistory key={`${key}:${context.module}:${historyVersion}`} operations={operations} ocr={ocr} accountId={accountId} context={context} visible={visible && (context.module === "reader" || showPanel)} zh={zh} onPresenceChange={setHasHistory} />
    {busy && <button type="button" onClick={cancel}>{t("取消重试", "Cancel retry")}</button>}
    {progress && <p role="status">{progress.state === "capturing" ? t("正在捕获页面…", "Capturing page...") : progress.state === "queued" ? t("任务已排队，等待设备领取；尚未完成。", "OCR queued; awaiting device result.") : t("设备正在处理，等待结果。", "OCR running; awaiting device result.")}</p>}
    {message && <p role="status">{messages[message]}</p>}
  </details>;
}
