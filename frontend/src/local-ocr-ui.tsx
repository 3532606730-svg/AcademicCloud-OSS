import { useEffect, useRef, useState, type FormEvent } from "react";
import { LOCAL_OCR_BOOK_FEATURE, LOCAL_OCR_LIMITS, OCR_ENGINE_MAX_TEXT_UNITS } from "@academiccloud/compute-contracts";
import type { CloudOcrEngineOption, CloudOcrPurpose, DesktopRetainedPage, DesktopRetentionApi, LocalOcrApi, LocalOcrDevice, LocalOcrPage, LocalOcrResult } from "./local-ocr-api.ts";
import type { LocalOcrFrame, PaintedOcrPage } from "./local-ocr-frame.ts";
import { OcrContributionPanel } from "./ocr-contributions.tsx";
import { LocalOcrController, type OcrProgress } from "./local-ocr-controller.ts";
import { ocrEngineName } from "./ocr-service-text.ts";
import { useAssistantBroker } from "./assistant-context.tsx";
import { useLanguage } from "./i18n-react.tsx";
import { useModalDialog } from "./use-modal-dialog.ts";
import { openDesktopPreferences, useDesktopPreference, writeDesktopPreference } from "./desktop-preference-state.ts";
import { desktopHost } from "./desktop-host.ts";
import { saveDesktopAttachment } from "./local-library.ts";
import { useReaderOcrEngines } from "./use-reader-ocr-engines.ts";
import "./local-ocr.css";

export interface ReaderLocalOcr { libraryId?: string | null; api: LocalOcrApi; accountId: string; resourceId: string; sourceId: string }
type CorrectionDraft = { text: string; revision: number };
const errorCode = (error: unknown) => error && typeof error === "object" && "code" in error ? String(error.code) : error instanceof Error ? error.message : "request_failed";
function ocrError(error: unknown, zh: boolean) {
  const messages: Record<string, [string, string]> = {
    expired: ["识别请求已过期。确认设备在线后可重新识别。", "OCR request expired. Check the device and explicitly try again."],
    engine_busy: ["设备正在处理其他任务，请稍后重试。", "Device is busy. Try again later."],
    storage_full: ["存储空间不足，本页识别结果未保存。重新提交云端识别可能再次收费。", "There was not enough space to save this page. A new cloud request may incur another charge."],
    engine_failed: ["本地引擎未就绪或识别失败，请检查连接器配置与兼容版本，通过测试后再试。", "Local engine is not ready or recognition failed. Check connector configuration and compatible runtime, then pass its test before retrying."],
    invalid_result: ["引擎结果未通过验证，未保存。", "Engine result failed validation and was not saved."],
    device_offline: ["设备离线，请先启动自己的连接器。", "Device is offline. Start your connector first."],
    ocr_device_offline: ["设备离线，请先启动自己的连接器。", "Device is offline. Start your connector first."],
    device_limit_exceeded: ["最多连接三台设备，请先撤销不再使用的设备。", "Up to three devices can be connected. Revoke an unused device first."],
    result_quota_exceeded: ["私有结果存储空间不足，本次没有开始识别。", "Private result storage is full. OCR was not started."],
    ocr_result_quota_exceeded: ["私有结果存储空间不足，本次没有开始识别。", "Private result storage is full. OCR was not started."],
    quota_exceeded: ["存储空间不足，本次没有开始识别。", "There is not enough space to save the result. OCR was not started."],
    ocr_frame_changed: ["显示页面已变化，请在新页面绘制完成后重试。", "Displayed page changed. Wait for the new page to paint, then try again."],
    ocr_frame_unavailable: ["无法生成当前页图像，请重新打开原件。", "Current page image is unavailable. Reopen the source."],
    ocr_image_too_large: ["当前页 PNG 超过 2 MiB，未提交识别。", "Current page PNG exceeds 2 MiB and was not submitted."],
    source_changed: ["原件版本已变化，请重新打开资料。", "Source version changed. Reopen the resource."],
    access_revoked: ["资料或设备权限已失效。", "Resource or device access was revoked."],
    cancelled: ["识别已取消。", "OCR cancelled."],
    rate_limit_exceeded: ["操作太频繁，请稍后重试。", "Too many requests. Try again later."],
    request_limit_exceeded: ["当前识别请求已满，请稍后重试。", "OCR request capacity is full. Try again later."],
    limit_exceeded: ["请检查私有结果存储空间、已连接设备和正在运行的任务。每个账户最多配对三台设备，同时执行一个识别请求。已有结果保留。", "Connection or OCR limit reached. Check private storage, paired devices (up to three) and active requests (one per account). Saved results are retained."],
    device_unavailable: ["设备连接已失效，请重新配对。", "Device connection is unavailable. Pair again."],
    request_inactive: ["识别请求已结束或失效，请核对已保存结果后再重试。", "OCR request ended or became inactive. Check saved results before retrying."],
    not_found: ["资料、版本或私有结果已不可访问，请重新打开资料。", "Resource, source or private result is unavailable. Reopen the resource."],
    invalid_request: ["识别参数无效，本次操作未完成。", "Invalid OCR input. The operation did not finish."],
    idempotency_conflict: ["请求内容发生冲突，请重新打开当前页后再试。", "OCR request input conflicted. Reopen the current page before retrying."],
    consent_required: ["请先阅读费用与隐私说明并勾选确认后，再使用云端 DeepSeek OCR。", "Review and confirm the cost & privacy notice before using cloud DeepSeek OCR."],
    provider_unavailable: ["当前 DeepSeek 连接不可用或密钥未配置，请在「模型连接」中检查并启用。", "DeepSeek connection is unavailable or missing an API key. Check and enable it in Model connections."],
  };
  return messages[errorCode(error)]?.[zh ? 0 : 1] ?? (zh ? "OCR 操作未完成，请检查连接后重试。" : "OCR operation did not finish. Check the connection and try again.");
}
const isConflict = (error: unknown) => ["concurrent_change", "revision_conflict", "ocr_result_conflict"].includes(errorCode(error));
const matches = (result: LocalOcrResult, page: LocalOcrPage) => result.resourceId === page.resourceId && result.sourceId === page.sourceId && result.physicalPage === page.physicalPage;
async function copyText(text: string, zh: boolean, message: (value: string) => void) {
  try { await navigator.clipboard.writeText(text); message(zh ? "已复制" : "Copied"); }
  catch { message(zh ? "剪贴板不可用，请选中文字后使用 Ctrl/Cmd+C。" : "Clipboard unavailable. Select the text and press Ctrl/Cmd+C."); }
}

function readCloudOcrConsent(accountId: string): boolean {
  try { return window.localStorage.getItem(`ac_cloud_ocr_consent_v1:${accountId}`) === "1"; } catch { return false; }
}
function writeCloudOcrConsent(accountId: string, agreed: boolean): void {
  try {
    if (agreed) window.localStorage.setItem(`ac_cloud_ocr_consent_v1:${accountId}`, "1");
    else window.localStorage.removeItem(`ac_cloud_ocr_consent_v1:${accountId}`);
  } catch { /* ignore storage quota errors */ }
}

export function CurrentPageOcr({ connection, physicalPage, painted, enginesVisible = true, focusReading = false, refreshVersion = 0, blocked = false, onBusyChange, onSaved }: { connection: ReaderLocalOcr; physicalPage: number; painted: PaintedOcrPage | null; enginesVisible?: boolean; focusReading?: boolean; refreshVersion?: number; blocked?: boolean; onBusyChange?: ((value: boolean) => void) | undefined; onSaved?: ((result: LocalOcrResult) => void) | undefined }) {
  const { language } = useLanguage(); const zh = language === "zh-CN";
  const { api, accountId, resourceId, sourceId } = connection;
  const page: LocalOcrPage = { resourceId, sourceId, physicalPage };
  const pageKey = `${accountId}:${resourceId}:${sourceId}:${physicalPage}`;
  const current = useRef({ pageKey, painted }); current.current = { pageKey, painted };
  const controller = useRef<LocalOcrController | null>(null);
  const engines = useReaderOcrEngines(api, accountId, enginesVisible, false);
  const { devices, cloudEngines, deviceId, setDeviceId } = engines;
  const [cloudPurpose, setCloudPurpose] = useState<CloudOcrPurpose>("rich_layout_recognition");
  const [cloudConsent, setCloudConsent] = useState(() => readCloudOcrConsent(accountId));
  useEffect(() => { setCloudConsent(readCloudOcrConsent(accountId)); }, [accountId]);
  const [open, setOpen] = useState(false);
  useEffect(() => { if (focusReading || !enginesVisible) setOpen(false); }, [focusReading, enginesVisible]);
  const [dialog, setDialog] = useState<HTMLElement | null>(null);
  const [progress, setProgress] = useState<OcrProgress | null>(null);
  const [message, setMessage] = useState("");
  const [history, setHistory] = useState({ api, pageKey, items: [] as LocalOcrResult[], selectedId: null as string | null });
  const [historyUnavailable, setHistoryUnavailable] = useState(false);
  const [frame, setFrame] = useState<{ resultId: string; value: LocalOcrFrame; painted: PaintedOcrPage } | null>(null);
  const [loading, setLoading] = useState(false);
  useEffect(() => { onBusyChange?.(!!progress); return () => onBusyChange?.(false); }, [!!progress, onBusyChange]);
  const recheckAfterRecognition = useRef<(() => void) | null>(null);
  const request = useRef(0);
  const [drafts, setDrafts] = useState(() => new Map<string, CorrectionDraft>());
  useEffect(() => { setDrafts(new Map()); }, [accountId]);
  useEffect(() => {
    setDialog(null);
    const active = new LocalOcrController(api); controller.current = active;
    return () => { active.cancel(); if (controller.current === active) controller.current = null; };
  }, [api, accountId]);
  useEffect(() => {
    request.current++; controller.current?.cancel(); setProgress(null); setFrame(null);
    return () => { request.current++; controller.current?.cancel(); };
  }, [api, pageKey, painted]);
  useEffect(() => { setMessage(""); }, [api, pageKey]);
  useEffect(() => {
    if (!open) {
      setHistory(previous => previous.items.length ? { ...previous, items: [] } : previous);
      setLoading(false);
      return;
    }
    setHistory(previous => previous.api === api && previous.pageKey === pageKey
      ? previous : { api, pageKey, items: [], selectedId: null });
    let stopped = false;
    let timer: number | undefined;
    let deadline: number | undefined;
    let active: AbortController | undefined;
    let delay = 2000;
    const check = async () => {
      if (stopped || active || document.visibilityState === "hidden") return;
      window.clearTimeout(timer);
      const abort = new AbortController();
      active = abort;
      let hasResults = false;
      const valid = () => !stopped && !abort.signal.aborted && current.current.pageKey === pageKey;
      try {
        const timeout = new Promise<never>((_, reject) => {
          deadline = window.setTimeout(() => reject(new Error("connection_timeout")), 5000);
        });
        const items = await Promise.race([api.results(page, abort.signal), timeout]);
        if (!valid()) return;
        const authorized = items.filter(item => matches(item, page)).slice(0, 20);
        hasResults = authorized.length > 0;
        setHistory(previous => {
          const items = authorized.map(item => {
            const known = previous.items.find(old => old.id === item.id);
            return known && known.revision > item.revision ? known : item;
          });
          const selectedId = items.some(item => item.id === previous.selectedId) ? previous.selectedId : items[0]?.id ?? null;
          return { api, pageKey, items, selectedId };
        });
        setHistoryUnavailable(false);
        setFrame(old => old && authorized.some(item => item.id === old.resultId) ? old : null);
      } catch {
        if (valid()) {
          setHistory(previous => ({ ...previous, items: [] }));
          setFrame(null);
          setHistoryUnavailable(true);
        }
      } finally {
        if (valid()) setLoading(false);
        if (active === abort) {
          active = undefined;
          window.clearTimeout(deadline);
          abort.abort();
          if (hasResults) delay = 2000;
          timer = window.setTimeout(check, delay);
          if (!hasResults) delay = Math.min(60_000, delay * 2);
        }
      }
    };
    const cancel = () => {
      window.clearTimeout(timer);
      window.clearTimeout(deadline);
      active?.abort();
      active = undefined;
    };
    recheckAfterRecognition.current = () => {
      cancel();
      delay = 2000;
      timer = window.setTimeout(check, delay);
    };
    const resume = () => {
      delay = 2000;
      void check();
    };
    const visibility = () => {
      if (document.visibilityState === "hidden") {
        cancel();
        setHistory(previous => ({ ...previous, items: [] }));
        setFrame(null);
        setLoading(false);
      } else {
        setLoading(true);
        resume();
      }
    };
    setHistoryUnavailable(false);
    visibility();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("online", resume);
    return () => {
      stopped = true;
      recheckAfterRecognition.current = null;
      cancel();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("online", resume);
    };
  }, [api, pageKey, refreshVersion, open]);
  const updateCorrection = (value: LocalOcrResult) => {
    setHistory(previous => ({ ...previous, items: previous.items.map(item =>
      item.id === value.id && item.revision < value.revision ? value : item) }));
  };
  const recognize = async () => {
    if (blocked) return;
    setOpen(true); setMessage("");
    const cloud = cloudEngines.find((item) => item.deviceId === deviceId);
    const device = devices.find((item) => item.id === deviceId && !item.revokedAt);
    if (cloud) {
      if (!cloudConsent) {
        setMessage(ocrError(new Error("consent_required"), zh));
        return;
      }
    } else {
      if (device && Date.parse(device.tokenExpiresAt) <= Date.now()) { setMessage(ocrError(new Error("device_unavailable"), zh)); return; }
      if (!device?.online) { setMessage(ocrError(new Error("device_offline"), zh)); return; }
    }
    const targetId = cloud?.deviceId ?? device?.id;
    if (!targetId || !painted || !painted.isCurrent() || progress || !controller.current) return;
    const epoch = ++request.current;
    try {
      const outcome = await controller.current.recognize(
        page,
        targetId,
        painted,
        (value) => { if (epoch === request.current && current.current.pageKey === pageKey && current.current.painted === painted) setProgress(value); },
        cloud ? { purpose: cloudPurpose, consentConfirmed: true } : undefined,
      );
      if (epoch !== request.current || current.current.pageKey !== pageKey || current.current.painted !== painted || !painted.isCurrent() || !outcome) return;
      const { result } = outcome;
      if (!matches(result, page)) throw new Error("invalid_result");
      if (document.visibilityState === "hidden") {
        onSaved?.(result);
        return;
      }
      recheckAfterRecognition.current?.();
      setHistoryUnavailable(false);
      setLoading(false);
      setHistory(previous => ({ api, pageKey, selectedId: result.id,
        items: [result, ...previous.items.filter(item => item.id !== result.id)].slice(0, 20) }));
      setFrame({ resultId: result.id, value: outcome.frame, painted });
      onSaved?.(outcome.result);
      setMessage(zh ? "机器结果已私有保存，请核对后修订。" : "Machine result saved privately. Review before correcting.");
    } catch (error) { if (epoch === request.current && current.current.pageKey === pageKey) setMessage(ocrError(error, zh)); }
    finally { if (epoch === request.current) setProgress(null); }
  };
  const selectResult = (selectedId: string) => {
    setHistory(previous => ({ ...previous, selectedId }));
    setMessage("");
  };
  const selectedDevice = devices.find((device) => device.id === deviceId && !device.revokedAt);
  const selectedCloud = cloudEngines.find((engine) => engine.deviceId === deviceId);
  const visibleHistory = history.api === api && history.pageKey === pageKey ? history.items : [];
  const visibleResult = visibleHistory.find(item => item.id === history.selectedId);
  const draftKey = (id: string) => pageKey + ":" + id;
  const updateDraft = (id: string, value: CorrectionDraft | null) => {
    setDrafts(previous => {
      const next = new Map(previous);
      if (value) next.set(draftKey(id), value);
      else next.delete(draftKey(id));
      return next;
    });
  };
  return <div className="local-ocr">
    {engines.failed && <p role="status">{zh ? "无法读取 OCR 连接。" : "Could not load OCR connections."} <button type="button" onClick={engines.refresh}>{zh ? "重试" : "Retry"}</button></p>}
    <div className="local-ocr__actions">
      <button type="button" className="pdf-reader__text-button" disabled={!painted || !!progress || blocked || !engines.ready || engines.failed} onClick={() => { if (!selectedDevice && !selectedCloud) { const trigger = document.activeElement as HTMLElement; openDesktopPreferences("ocr", () => setDialog(trigger)); setOpen(true); } else void recognize(); }}>{zh ? "当前页OCR" : "Current page OCR"}</button>
      <button type="button" className="pdf-reader__text-button" onClick={(event) => { const trigger = event.currentTarget; openDesktopPreferences("ocr", () => setDialog(trigger)); }}>{zh ? "连接OCR" : "Connect OCR"}</button>
      <button type="button" className="pdf-reader__text-button" aria-expanded={open} onClick={() => setOpen((value) => !value)}>{zh ? "私有OCR结果" : "Private OCR results"}{visibleHistory.length ? ` (${visibleHistory.length})` : ""}</button>
      {progress && <><span role="status">{progress.state === "capturing" ? (zh ? "正在生成当前页图像…" : "Rendering current page…") : progress.state === "queued" ? (zh ? "等待本地设备…" : "Waiting for your device…") : selectedCloud ? (zh ? "正在通过 DeepSeek 官方 OCR 识别…" : "Recognizing with DeepSeek Native OCR…") : (zh ? "正在本地识别…" : "Recognizing locally…")}</span><button type="button" onClick={() => { request.current++; controller.current?.cancel(); setProgress(null); setMessage(zh ? "识别已取消。" : "OCR cancelled."); }}>{zh ? "取消识别" : "Cancel OCR"}</button></>}
    </div>
    {open && <section className="local-ocr__panel" aria-label={zh ? "当前页私有OCR" : "Private current-page OCR"}>
      <div className="local-ocr__panel-heading"><p>{selectedCloud ? (zh ? `PDF 第 ${physicalPage} 页 · DeepSeek 官方原生 OCR（云端）` : `PDF page ${physicalPage} · DeepSeek Official Native OCR`) : (zh ? `PDF 第 ${physicalPage} 页 · 使用你的设备识别` : `PDF page ${physicalPage} · OCR on your device`)}</p><button type="button" aria-label={zh ? "收起当前页OCR" : "Collapse current-page OCR"} onClick={() => setOpen(false)}>{zh ? "收起" : "Collapse"}</button></div>
      {blocked && <p className="local-ocr__hint">{zh ? "整书识别正在运行，暂停后可识别当前页。" : "Book OCR is running. Pause it before starting current-page OCR."}</p>}
      <label>{zh ? "识别设备" : "OCR device"}<select value={deviceId} disabled={!!progress} onChange={(event) => setDeviceId(event.target.value)}><option value="">{zh ? "选择已配对设备或云端引擎" : "Choose a paired device or cloud engine"}</option>{devices.filter((device) => !device.revokedAt).map((device) => <option key={device.id} value={device.id}>{device.label} · {device.online ? (zh ? "在线" : "Online") : (zh ? "离线" : "Offline")}</option>)}{cloudEngines.map((engine) => <option key={engine.deviceId} value={engine.deviceId}>{engine.providerName} · DeepSeek OCR ({zh ? "云端直连" : "Cloud"})</option>)}</select></label>
      {selectedCloud && <div className="local-ocr__cloud-box">
        <label>{zh ? "DeepSeek OCR 模式" : "DeepSeek OCR mode"}<select value={cloudPurpose} disabled={!!progress} onChange={(event) => setCloudPurpose(event.target.value as CloudOcrPurpose)}><option value="rich_layout_recognition">{zh ? "版面还原与坐标框（推荐，保留栏/表/脚注）" : "Rich layout & bounding boxes (Recommended)"}</option><option value="text_recognition">{zh ? "纯文本快速识别" : "Fast text recognition"}</option></select></label>
        <p className="local-ocr__hint">{zh ? `将当前页 PNG 发送至你已配置的 DeepSeek 官方接口（${selectedCloud.endpointOrigin}，参考费用约 ¥${selectedCloud.estimatedCostCnyPer1000Pages}/千页），识别结果仅对你本人私密保存。` : `Sends only this page image to your configured DeepSeek endpoint (${selectedCloud.endpointOrigin}, approx. ¥${selectedCloud.estimatedCostCnyPer1000Pages}/1,000 pages). Results are saved privately to your account.`}</p>
        <label className="local-ocr__consent"><input type="checkbox" checked={cloudConsent} disabled={!!progress} onChange={(event) => { const next = event.target.checked; setCloudConsent(next); writeCloudOcrConsent(accountId, next); if (next) setMessage(""); }} /><span>{zh ? "我已知晓费用与隐私说明，允许使用我的 DeepSeek 连接进行 OCR" : "I understand the cost & privacy notice and allow using my DeepSeek connection for OCR"}</span></label>
      </div>}
      {historyUnavailable && <p role="status">{zh ? "暂时无法读取本页识别结果，正在自动重试。" : "Page OCR results are unavailable. Retrying automatically."}</p>}
      {message && <p role="status">{message}</p>}
      {loading && <p role="status">{zh ? "正在读取已保存结果…" : "Loading saved results…"}</p>}
      {visibleHistory.length > 0 && <label>{zh ? "当前页历史（最近20条）" : "Current page history (latest 20)"}<select value={visibleResult?.id ?? ""} disabled={loading || !!progress} onChange={(event) => selectResult(event.target.value)}>{visibleHistory.map((item) => <option key={item.id} value={item.id}>{new Date(item.createdAt).toLocaleString()} · {item.machine.provenance.engineId}{drafts.has(draftKey(item.id)) ? (zh ? " · 未保存草稿" : " · Unsaved draft") : ""}</option>)}</select></label>}
      {visibleResult && <OcrResultEditor key={draftKey(visibleResult.id)} api={api} result={visibleResult}
        draft={drafts.get(draftKey(visibleResult.id))} onDraft={value => updateDraft(visibleResult.id, value)}
        onUpdate={updateCorrection} onSaved={onSaved}
        frame={frame?.resultId === visibleResult.id && frame.painted === painted && painted?.isCurrent() ? frame.value : null} />}
      {!loading && !historyUnavailable && !visibleResult && <p>{api.desktopRetention
        ? (zh ? "当前页暂无配对或在线 OCR 历史。" : "No paired or online OCR history for this page.")
        : (zh ? "当前页还没有已保存结果。" : "No saved result for this page yet.")}</p>}
      {connection.libraryId && api.contributions && <OcrContributionPanel api={api.contributions} page={page}
        text={visibleResult && !drafts.has(draftKey(visibleResult.id)) ? visibleResult.correctedText ?? (visibleResult.machine.truncated ? undefined : visibleResult.machine.text ?? undefined) : undefined} />}
      {api.desktopRetention && <RetainedDesktopPage key={pageKey} api={api.desktopRetention} page={page} contributions={connection.libraryId ? api.contributions : undefined} />}
    </section>}
    {dialog && <OcrConnectionDialog api={api} returnFocus={dialog} onClose={() => { setDialog(null); engines.refresh(); }} />}
  </div>;
}

function RetainedDesktopPage({ api, page, contributions }: { api: DesktopRetentionApi; page: LocalOcrPage; contributions: LocalOcrApi["contributions"] }) {
  const assistant = useAssistantBroker();
  const { language } = useLanguage(), zh = language === "zh-CN";
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<DesktopRetainedPage | null>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { resourceId, sourceId, physicalPage } = page;
  useEffect(() => {
    if (!open) return;
    setResult(undefined);
    setFailed(false);
    const controller = new AbortController();
    void api.page({ resourceId, sourceId, physicalPage }, controller.signal).then(value => {
      if (!controller.signal.aborted) setResult(value && value.resourceId === resourceId && value.sourceId === sourceId &&
        value.physicalPage === physicalPage ? value : null);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [api, open, resourceId, sourceId, physicalPage, attempt]);
  return <details className="local-ocr__retained" onToggle={event => {
    if (!event.currentTarget.open) { setResult(undefined); setFailed(false); }
    setOpen(event.currentTarget.open);
  }}>
    <summary>{zh ? "我备份的识别文字" : "My backed-up text"}</summary>
    {open && (failed
      ? <div>
        <p role="alert">{zh ? "暂时读不到备份，请重试。" : "Could not read the backup. Try again."}</p>
        <button type="button" className="button button--small" onClick={() => setAttempt(value => value + 1)}>
          {zh ? "重新读取" : "Retry"}
        </button>
      </div>
      : result === undefined ? <p role="status">{zh ? "正在读取备份…" : "Reading the backup…"}</p>
      : result === null ? <p>{zh ? "这一页还没有备份。" : "This page has no backup."}</p>
      : <div>
        <p>{result.origin === "researcher_correction" ? (zh ? "我的校订" : "My correction") : ocrEngineName(result.engine, zh)} · {zh ? "仅本人可见" : "Private"}</p>
        {result.truncated && <p>{zh ? "识别文字已截断。" : "OCR text is truncated."}</p>}
        <pre>{result.text}</pre>
        {contributions && !result.truncated && <OcrContributionPanel api={contributions} page={page} text={result.text} />}
        {assistant?.available && <button type="button" className="button button--small" onClick={() => assistant.ask({
          message: "", scope: "page", send: false, retainedDesktopOcr: { id: result.id, resourceId, sourceId, physicalPage },
        })}>{zh ? "用此 OCR 结果提问" : "Ask using this OCR result"}</button>}
      </div>)}
  </details>;
}

function OcrResultEditor({ api, result, draft, onDraft, onUpdate, onSaved, frame }: {
  api: LocalOcrApi;
  result: LocalOcrResult;
  draft: CorrectionDraft | undefined;
  onDraft: (value: CorrectionDraft | null) => void;
  onUpdate: (result: LocalOcrResult) => void;
  onSaved: ((result: LocalOcrResult) => void) | undefined;
  frame: LocalOcrFrame | null;
}) {
  const { language } = useLanguage(); const zh = language === "zh-CN";
  const savedText = result.correctedText ?? result.machine.text ?? "";
  const text = draft?.text ?? savedText;
  const dirty = text !== savedText;
  const conflict = dirty && draft?.revision !== result.revision;
  const [busy, setBusy] = useState(false); const [message, setMessage] = useState("");
  const [showBoxes, setShowBoxes] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const [savedRevision, setSavedRevision] = useState<number | null>(null);
  useEffect(() => {
    if (draft && !dirty) onDraft(null);
  }, [draft, dirty, onDraft]);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || conflict || !dirty) return;
    setBusy(true);
    setMessage("");
    try {
      const saved = await api.correct(result.id, result.revision, text);
      if (!alive.current) return;
      if (saved.id !== result.id || !matches(saved, result) || saved.revision !== result.revision + 1 || saved.correctedText !== text) {
        throw new Error("invalid_result");
      }
      onUpdate(saved);
      onDraft(null);
      onSaved?.(saved);
      setSavedRevision(saved.revision);
    } catch (error) {
      if (!alive.current) return;
      if (isConflict(error)) {
        try {
          const latest = await api.result(result.id);
          if (!alive.current) return;
          if (latest.id !== result.id || !matches(latest, result) || !Number.isSafeInteger(latest.revision) || latest.revision <= result.revision) {
            throw new Error("invalid_result");
          }
          onUpdate(latest);
        } catch (failure) { if (alive.current) setMessage(ocrError(failure, zh)); }
      } else setMessage(ocrError(error, zh));
    } finally { if (alive.current) setBusy(false); }
  };
  const exportText = () => {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a"); link.href = url; link.download = `ocr-page-${result.physicalPage}${dirty ? "-draft" : ""}.txt`; link.click(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const status = { recognized: zh ? "已识别" : "Recognized", no_text: zh ? "没有识别到文字" : "No text recognized", low_confidence: zh ? "低置信度，请仔细核对" : "Low confidence; review carefully", unsupported_script: zh ? "引擎不支持此文字" : "Script unsupported by this engine" }[result.machine.status];
  return <div className="local-ocr__result">
    <p>{status}{result.machine.truncated ? (zh ? " · 文字已截断，结果不完整" : " · Text truncated; result incomplete") : ""} · {result.machine.provenance.engineId} {result.machine.provenance.engineVersion}</p>
    <p className="local-ocr__hint">{zh ? "原始机器文本保留，修订仅你可见。" : "Original machine text is retained; corrections are private."}</p>
    <details><summary>{zh ? "原始机器文本" : "Original machine text"}</summary><pre>{result.machine.text ?? ""}</pre></details>
    {result.machine.lineBoxes?.length ? <details><summary>{zh ? "原始行框与文字" : "Original line boxes and text"}</summary><p>{zh ? "行框按原始机器文本定位。" : "Boxes align with the original machine text."}</p>{frame && <><label><input type="checkbox" checked={showBoxes} onChange={(event) => setShowBoxes(event.target.checked)} />{zh ? "显示当前图像行框" : "Show boxes on current image"}</label><div className="local-ocr__frame"><img src={frame.previewUrl} alt={zh ? "本次识别的当前页图像" : "Current page image submitted for OCR"} />{showBoxes && result.machine.lineBoxes.map((line, index) => <span key={index} title={result.machine.text?.slice(line.start, line.end)} style={{ left: `${line.x * 100}%`, top: `${line.y * 100}%`, width: `${line.width * 100}%`, height: `${line.height * 100}%` }} />)}</div></>}{!frame && <p>{zh ? "历史记录保存原始文字和行框坐标。" : "History retains original text and box coordinates."}</p>}<ol>{result.machine.lineBoxes.map((line, index) => <li key={index}><span>{result.machine.text?.slice(line.start, line.end)}</span><small>{line.start}–{line.end} · ({line.x.toFixed(3)}, {line.y.toFixed(3)}, {line.width.toFixed(3)}, {line.height.toFixed(3)})</small></li>)}</ol></details> : null}
    <form onSubmit={(event) => void save(event)}><label>{zh ? "人工修订文本" : "Corrected text"}<textarea rows={7} maxLength={OCR_ENGINE_MAX_TEXT_UNITS} value={text} disabled={busy} onChange={event => {
        const value = event.target.value;
        setMessage("");
        setSavedRevision(null);
        onDraft(value === savedText ? null : { text: value, revision: draft?.revision ?? result.revision });
      }} /></label>
      {conflict && <div className="local-ocr__conflict">
        <p>{zh ? "最新已保存修订" : "Latest saved correction"}</p><pre>{savedText}</pre>
        <button type="button" disabled={busy} onClick={() => onDraft({ text, revision: result.revision })}>{zh ? "已核对，保留我的草稿" : "Reviewed: keep my draft"}</button>
        <button type="button" disabled={busy} onClick={() => onDraft(null)}>{zh ? "使用最新已保存文本" : "Use latest saved text"}</button>
      </div>}
      <div className="local-ocr__actions"><button type="submit" disabled={busy || !dirty || conflict}>{zh ? "保存修订" : "Save correction"}</button><button type="button" onClick={() => void copyText(text, zh, setMessage)}>{zh ? "复制文本" : "Copy text"}</button><button type="button" onClick={exportText}>{zh ? "导出.txt" : "Export .txt"}</button>{dirty && <span>{zh ? "尚未保存" : "Unsaved"}</span>}</div>
    </form>
    {message && <p role="status">{message}</p>}
    {!message && savedRevision === result.revision && <p role="status">{zh ? "修订已私有保存" : "Correction saved privately"}</p>}
  </div>;
}

const connectorPackage = `${import.meta.env.BASE_URL}local-ocr-connector.zip`;

function ConnectorDownload({zh}: {zh: boolean}) {
  const [attempt, setAttempt] = useState(0);
  const [size, setSize] = useState<number | null>(null);
  const [state, setState] = useState<"idle" | "saving" | "completed" | "cancelled" | "interrupted" | "unconfirmed">("idle");
  const [progress, setProgress] = useState<{received: number; total: number} | null>(null);
  const active = useRef<AbortController | null>(null);
  const subscribe = desktopHost()?.workstation?.subscribeDownload;
  useEffect(() => {
    const check = new AbortController();
    const timer = window.setTimeout(() => check.abort(), 15_000);
    let mounted = true;
    void fetch(connectorPackage, { method: "HEAD", credentials: "same-origin", signal: check.signal })
      .then(response => {
        const type = response.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase();
        const bytes = Number(response.headers.get("Content-Length"));
        if (mounted) setSize(response.ok && ["application/zip", "application/x-zip-compressed", "application/octet-stream"].includes(type ?? "")
          && Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0);
      }).catch(() => { if (mounted) setSize(0); }).finally(() => window.clearTimeout(timer));
    return () => { mounted = false; window.clearTimeout(timer); check.abort(); active.current?.abort(); };
  }, [attempt]);
  if (size === null) return <p role="status">{zh ? "正在检查连接器安装包…" : "Checking the connector package…"}</p>;
  if (!size) return <p><span role="status">{zh ? "连接器安装包暂不可用。" : "The connector package is unavailable."}</span>{" "}
    <button type="button" onClick={() => { setSize(null); setAttempt(n => n + 1); }}>{zh ? "重新检查" : "Check again"}</button></p>;
  const label = zh ? "下载本地连接器" : "Download local connector";
  if (!subscribe) return <a className="button" href={connectorPackage} download>{label}</a>;

  async function save() {
    if (!subscribe || active.current) return;
    const controller = active.current = new AbortController();
    setState("saving");
    setProgress(null);
    const link = document.createElement("a");
    link.download = "local-ocr-connector.zip";
    try {
      // A native save can outlive this tab. Give each attempt its own feedback key.
      link.href = connectorPackage + "?attempt=" + crypto.randomUUID();
      const result = await saveDesktopAttachment(link, subscribe, controller.signal, () => setProgress({received: 0, total: 0}),
        (received, total) => setProgress({received, total}));
      if (!controller.signal.aborted) setState(result);
    } catch {
      if (!controller.signal.aborted) setState("interrupted");
    } finally { active.current = null; }
  }
  const retry = state === "interrupted" || state === "cancelled" || state === "unconfirmed";
  return <div>
    <button type="button" className="button" disabled={state === "saving"} onClick={save}>
      {retry ? (zh ? "重新下载" : "Retry download") : label}
    </button>{" "}<small>{Math.ceil(size / 1024)} KiB · ZIP</small>
    <p role="status">
      {state === "saving" && (progress
        ? <>{zh ? "正在保存…" : "Saving…"} <progress aria-label={label}
          value={progress.total > 0 ? progress.received : undefined} max={progress.total || 1} />
          {progress.total > 0 && ` ${Math.floor(progress.received / progress.total * 100)}%`}</>
        : (zh ? "请选择保存位置。" : "Choose a save location."))}
      {state === "completed" && (zh ? "已保存。请解压后按说明安装依赖并配对。" : "Saved. Extract the ZIP, install dependencies and pair the connector.")}
      {state === "cancelled" && (zh ? "已取消下载。" : "Download cancelled.")}
      {state === "interrupted" && (zh ? "下载中断，请重试。" : "Download interrupted. Try again.")}
      {state === "unconfirmed" && (zh ? "未能确认下载状态，请先检查保存位置。" : "Download unconfirmed. Check the save location before retrying.")}
    </p>
  </div>;
}

export function OcrConnectionDialog({ api, returnFocus, onClose, embedded = false, accountId }: { api: LocalOcrApi; returnFocus: HTMLElement | null; onClose: () => void; embedded?: boolean; accountId?: string }) {
  const { language } = useLanguage(); const zh = language === "zh-CN";
  const [tab, setTab] = useState<"local" | "online">(embedded ? "online" : "local");
  const preferredKey = `ocr-device:${accountId ?? ""}`;
  const preferredDevice = useDesktopPreference(preferredKey, "");
  const [cloudState, setCloudState] = useState<"loading" | "ready" | "failed">("loading");
  const [devices, setDevices] = useState<LocalOcrDevice[]>([]);
  const [cloudEngines, setCloudEngines] = useState<CloudOcrEngineOption[]>([]);
  const [label, setLabel] = useState("");
  const [pairing, setPairing] = useState<{ pairingCode: string; expiresAt: string } | null>(null);
  const [busy, setBusy] = useState(false); const [message, setMessage] = useState("");
  const [devicesState, setDevicesState] = useState<"loading" | "ready" | "failed">("loading");
  const [now, setNow] = useState(Date.now());
  const dialogRef = useModalDialog(onClose, false, returnFocus); const alive = useRef(true);
  const refresh = async (signal?: AbortSignal) => {
    const [items, clouds] = await Promise.allSettled([api.devices(signal), api.cloudEngines?.(signal) ?? []]);
    if (!alive.current || signal?.aborted) return;
    setDevices(items.status === "fulfilled" ? items.value : []);
    setDevicesState(items.status === "fulfilled" ? "ready" : "failed");
    setCloudEngines(clouds.status === "fulfilled" ? clouds.value : []);
    setCloudState(clouds.status === "fulfilled" ? "ready" : "failed");
  };
  const deviceLimitReached = devices.filter((device) => !device.revokedAt && Date.parse(device.tokenExpiresAt) > now).length >= LOCAL_OCR_LIMITS.maxDevicesPerAccount;
  useEffect(() => {
    alive.current = true; const abort = new AbortController();
    void refresh(abort.signal);
    const timer = window.setInterval(() => { setNow(Date.now()); void refresh(abort.signal); }, 10_000);
    return () => { alive.current = false; abort.abort(); window.clearInterval(timer); };
  }, [api]);
  const pair = async (event: FormEvent) => {
    event.preventDefault(); if (busy || !label.trim() || devicesState !== "ready" || deviceLimitReached) return;
    setBusy(true); setPairing(null); setMessage("");
    try { const value = await api.pairing(label.trim()); if (alive.current) { setPairing(value); setNow(Date.now()); } }
    catch (error) { if (alive.current) setMessage(ocrError(error, zh)); }
    finally { if (alive.current) setBusy(false); }
  };
  const revoke = async (id: string) => {
    setBusy(true); setMessage("");
    try { await api.revoke(id); if (alive.current) { await refresh(); setMessage(zh ? "设备已撤销，其未完成请求已取消。" : "Device revoked; its pending requests were cancelled."); } }
    catch (error) { if (alive.current) setMessage(ocrError(error, zh)); }
    finally { if (alive.current) setBusy(false); }
  };
  const expired = !!pairing && Date.parse(pairing.expiresAt) <= now;
  const origin = window.location.origin;
  const content = <>
    {!embedded && <header><h2 id="local-ocr-title">{zh ? "连接OCR" : "Connect OCR"}</h2><button type="button" onClick={onClose}>{zh ? "返回阅读" : "Back to reading"}</button></header>}
    {embedded && accountId && <label>{zh ? "默认识别设备" : "Default OCR device"}
      <select aria-label={zh ? "默认识别设备" : "Default OCR device"} value={preferredDevice}
        onChange={event => writeDesktopPreference(preferredKey, event.target.value)}>
        <option value="">{zh ? "自动选择已连接的设备" : "Automatically select a connected device"}</option>
        {preferredDevice && !devices.some(device => device.id === preferredDevice && !device.revokedAt) &&
          !cloudEngines.some(engine => engine.deviceId === preferredDevice) &&
          <option value={preferredDevice}>{zh ? "首选设备当前不可用" : "Preferred device unavailable"}</option>}
        {devices.filter(device => !device.revokedAt).map(device => <option key={device.id} value={device.id}>{device.label}</option>)}
        {cloudEngines.map(engine => <option key={engine.id} value={engine.deviceId}>{engine.providerName} · DeepSeek OCR</option>)}
      </select>
    </label>}
    <div className="local-ocr__actions"><button type="button" aria-pressed={tab === "local"} onClick={() => setTab("local")}>{zh ? "我的本地设备" : "My local device"}</button><button type="button" aria-pressed={tab === "online"} onClick={() => setTab("online")}>{zh ? "我的在线账户" : "My online account"}</button></div>
    {tab === "local" ? <>
      <p>{zh ? "使用自己电脑上的引擎识别当前页或整书，连接仅供你的账户使用。新版连接器支持后台整书任务。" : "Recognize a page or book using an engine on your own computer. The connection is private to your account. The updated connector supports background book jobs."}</p>
      <ol><li>{zh ? "已有 Paddle 环境：直接连接。Linux/WSL 的 AcademicCloud 标准安装可以自动检测；其他安装使用配置文件指定自己的路径。" : "Already have Paddle installed: connect directly. The standard AcademicCloud installation on Linux/WSL supports detection; other installations use a configuration file with your own paths."}</li><li>{zh ? "尚未安装：按自己电脑的操作系统查看官方安装说明，安装并通过连接器测试。连接器与 OCR 引擎是两个独立安装项。" : "Not installed: follow official instructions for your computer's operating system, then pass the connector test. The connector and OCR engine are separate installations."} <a href="https://www.paddleocr.ai/main/quick_start.html" target="_blank" rel="noreferrer">PaddleOCR</a> · <a href="https://www.paddlepaddle.org.cn/install/quick" target="_blank" rel="noreferrer">PaddlePaddle</a></li><li>{zh ? "下载并解压连接器，在目录中安装依赖；运行后，把配对码粘贴到连接器提示中。配对码十分钟内有效、只能用一次；重新生成会使前一个码失效。" : "Download and extract the connector, install its dependencies, then paste the pairing code at its prompt. Codes expire in ten minutes and can be used once; generating a new code invalidates the previous one."}</li></ol>
      <p>{zh ? "首次使用请在运行引擎的 Linux/WSL 环境安装 Node.js 24。" : "Before first use, install Node.js 24 in the Linux/WSL environment running your engine."} <a href="https://nodejs.org/en/download" target="_blank" rel="noreferrer">{zh ? "Node.js 官方下载" : "Official Node.js download"}</a></p>
      <p>{zh ? "所需版本：PaddlePaddle 3.3.1、PaddleOCR 3.7.0，以及安装包指定的 PP-OCRv6 small 模型。配置和模型要求见安装包说明。" : "Required versions: PaddlePaddle 3.3.1, PaddleOCR 3.7.0 and the PP-OCRv6 small models specified by the package. See its instructions for configuration and model requirements."}</p>
      <ConnectorDownload zh={zh} />
      <p>{zh ? "标准 Linux/WSL 安装：" : "Standard Linux/WSL installation:"}</p><pre>npm install{"\n"}npm start -- --core {origin} --pair --detect-installed</pre>
      <p>{zh ? "其他本地安装（用自己的配置文件完整路径替换 /absolute/member-ocr.json）：" : "Other local installations (replace /absolute/member-ocr.json with your configuration file's full path):"}</p><pre>npm start -- --core {origin} --pair --config /absolute/member-ocr.json</pre>
      <details>
        <summary>{zh ? "整书原件在独立存储站点？" : "Are book originals hosted on a separate site?"}</summary>
        <p>{zh ? "新版连接器默认只从当前服务器下载整书。若另有存储站点，请向管理员确认 HTTPS 地址，将下方示例地址替换后追加到启动命令。多个地址用英文逗号分隔。"
          : "The updated connector downloads books from the current server by default. For separate storage, ask the administrator for the HTTPS origins, replace the example below and append it to the start command. Separate multiple origins with commas."}</p>
        <pre>--source-origins https://files.example.org</pre>
        <p>{zh ? "切换服务器时，先停止旧连接器，再使用新站点的命令和配对码。" : "When changing servers, stop the previous connector and pair again using the new site's command and code."}</p>
      </details>
      <p>{zh ? "按安装包示例填写自己的 Python、侧车、模型和缓存路径。检查失败时按连接器提示修复。" : "Use the package example to configure your Python, sidecar, model and cache paths. Follow connector diagnostics if checks fail."}</p>
      <form onSubmit={(event) => void pair(event)}><label>{zh ? "设备名称" : "Device name"}<input autoFocus={!embedded} required maxLength={80} value={label} disabled={busy} onChange={(event) => setLabel(event.target.value)} placeholder={zh ? "例如：我的笔记本" : "For example: My laptop"} /></label><button type="submit" disabled={busy || !label.trim() || devicesState !== "ready" || deviceLimitReached}>{zh ? "生成配对码" : "Generate pairing code"}</button></form>
      {deviceLimitReached && <p>{zh ? `已连接 ${LOCAL_OCR_LIMITS.maxDevicesPerAccount} 台设备；重新配对前，请在下方撤销不再使用的旧连接。已保存的 OCR 结果会保留。` : `All ${LOCAL_OCR_LIMITS.maxDevicesPerAccount} device slots are in use. Revoke an unused connection below before pairing again. Saved OCR results are retained.`}</p>}
      {pairing && <div className="local-ocr__pairing"><p>{expired ? (zh ? "配对码已过期，请生成新码。" : "Pairing code expired. Generate a new one.") : (zh ? `有效至 ${new Date(pairing.expiresAt).toLocaleTimeString()}，粘贴到连接器的输入提示中。` : `Valid until ${new Date(pairing.expiresAt).toLocaleTimeString()}. Paste into the connector's input prompt.`)}</p>{!expired && <><code>{pairing.pairingCode}</code><button type="button" onClick={() => void copyText(pairing.pairingCode, zh, setMessage)}>{zh ? "复制配对码" : "Copy pairing code"}</button></>}</div>}
      <h3>{zh ? "已配对设备" : "Paired devices"}</h3>
      {devicesState === "loading" && <p role="status">{zh ? "正在读取设备…" : "Loading paired devices…"}</p>}
      {devicesState === "ready" && !devices.length && <p>{zh ? "暂无设备。配对并通过测试后会出现在这里。" : "No devices yet. Paired devices appear after passing the test."}</p>}
      {devicesState === "failed" && <>
        <p role="status">{zh ? "暂时无法读取已配对设备。" : "Unable to load paired devices right now."}</p>
        <button type="button" disabled={busy} onClick={() => { setDevicesState("loading"); void refresh(); }}>{zh ? "重新读取设备" : "Reload devices"}</button>
      </>}
      <ul className="local-ocr__devices">{devices.map((device) => <li key={device.id}><strong>{device.label}</strong><span>{device.revokedAt ? (zh ? "已撤销" : "Revoked") : Date.parse(device.tokenExpiresAt) <= now ? (zh ? "连接已过期" : "Connection expired") : device.online ? (zh ? "在线" : "Online") : (zh ? "离线" : "Offline")}</span><small>{device.capabilities.engineId} {device.capabilities.engineVersion}</small><small>{device.transportFeatures?.includes(LOCAL_OCR_BOOK_FEATURE) ? (zh ? "支持后台整书" : "Background book jobs supported") : (zh ? "整书识别需开启阅读器" : "Book OCR requires the Reader to stay open")}</small>{device.lastSeenAt && <small>{zh ? "最近在线：" : "Last seen: "}{new Date(device.lastSeenAt).toLocaleString()}</small>}{!device.revokedAt && <button type="button" disabled={busy} onClick={() => void revoke(device.id)}>{zh ? "撤销" : "Revoke"}</button>}</li>)}</ul>
      <details><summary tabIndex={0}>{zh ? "连接与故障排查" : "Connection and troubleshooting"}</summary><p>{zh ? "Windows：安装 Node.js24 后，在 Windows PowerShell 中进入新版连接器的解压目录，运行下面的内存检查。若提示虚拟内存紧张，先保存并退出占用较大的程序，再检查。" : "Windows: after installing Node.js24, open Windows PowerShell in the updated connector's extracted folder and run the memory check below. If it reports memory pressure, save and close large applications, then check again."}</p><pre>node compute/dist/member-host-memory.js</pre><p>{zh ? "后台整书任务可在关闭网站后继续，电脑和连接器须保持运行。电脑或连接器重启后重新配对，再到阅读器手动继续；连接器不会自动启动。旧连接器识别整书时须保持阅读器开启。手机可发起任务并查看结果，OCR在自己的配对电脑上运行。" : "Background book jobs continue after you close the website while your computer and connector stay running. After restarting the computer or connector, pair again and resume manually in the Reader; the connector does not start automatically. Older connectors require the Reader to stay open for book OCR. A phone can start jobs and view results; recognition runs on your own paired computer."}</p></details>
    </> : <div className="local-ocr__online-tab">
      {embedded ? <p>{zh ? "云端 OCR 使用你的 DeepSeek 连接。开始识别前，阅读器会显示本次费用并请你确认。" : "Cloud OCR uses your DeepSeek connection. The Reader shows the cost and asks for confirmation before each run."}</p>
        : <p>{zh ? "云端 OCR 直接复用你在「模型连接」中配置并启用的官方 DeepSeek 密钥，无需运行本机连接器即可在桌面或手机端识别当前页；识别前需由你手动确认费用与隐私说明，结果仅对你本人私密保存。" : "Cloud OCR reuses your own enabled official DeepSeek connection from Model connections with no local connector required. Explicit cost & privacy confirmation is required before sending any page image, and results stay private to your account."}</p>}
      {cloudState === "failed" ? <p role="alert">{zh ? "暂时无法检查云端 OCR 连接。" : "Unable to check cloud OCR connections right now."}</p>
        : cloudState === "loading" ? <p role="status">{zh ? "正在检查云端 OCR 连接…" : "Checking cloud OCR connections…"}</p>
          : cloudEngines.length > 0 ? <>
        <h3>{zh ? "已就绪的云端 OCR 引擎" : "Ready cloud OCR engines"}</h3>
        <ul className="local-ocr__devices">{cloudEngines.map((engine) => <li key={engine.id}>
          <strong>{engine.providerName} · DeepSeek 官方原生 OCR</strong>
          <span>{zh ? "已就绪" : "Ready"}</span>
          <small>{engine.endpointOrigin}/v1/tools/ocr · {zh ? `参考费用约 ¥${engine.estimatedCostCnyPer1000Pages}/千页` : `Approx. ¥${engine.estimatedCostCnyPer1000Pages}/1,000 pages`}</small>
          <small>{zh ? "支持版面还原与坐标框（rich_layout_recognition）及纯文本识别（text_recognition），可在阅读器「识别设备」下拉框直接选用。" : "Supports rich layout with bounding boxes and fast text recognition. Select it directly in the Reader OCR engine dropdown."}</small>
        </li>)}</ul>
      </> : <p className="local-ocr__hint">{embedded ? zh ? "尚未连接 DeepSeek 云端 OCR。" : "DeepSeek cloud OCR is not connected."
        : zh ? "尚未检测到可用的官方 DeepSeek 连接。请前往「AI 助手 → 模型连接」添加并启用 DeepSeek（https://api.deepseek.com）并保存 API Key 后，即可在此自动激活 DeepSeek 原生 OCR。" : "No enabled official DeepSeek connection found yet. Add and enable DeepSeek (https://api.deepseek.com) with your API key in Model connections to automatically activate DeepSeek Native OCR here."}</p>}
      <a href="https://api-docs.deepseek.com/zh-cn/guides/ocr/" target="_blank" rel="noreferrer">{zh ? "DeepSeek 官方 OCR 文档与计费说明" : "Official DeepSeek OCR documentation & pricing"}</a>
    </div>}
    {message && <p role="status">{message}</p>}
  </>;
  return embedded ? <section className="local-ocr-dialog local-ocr-dialog--embedded" aria-label={zh ? "OCR 连接" : "OCR connections"}>{content}</section>
    : <dialog ref={dialogRef} className="local-ocr-dialog" aria-labelledby="local-ocr-title">{content}</dialog>;
}
