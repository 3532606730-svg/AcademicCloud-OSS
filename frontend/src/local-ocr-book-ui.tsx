import { useEffect, useRef, useState, type MouseEvent } from "react";
import { LOCAL_OCR_BOOK_FEATURE, LOCAL_OCR_BOOK_LIMITS } from "@academiccloud/compute-contracts";
import type { CloudOcrPurpose, CloudOcrResumeEstimate, LocalOcrApi, LocalOcrBook, LocalOcrBookJob, LocalOcrDevice, LocalOcrResult } from "./local-ocr-api.ts";
import { LocalOcrBookController, backgroundBookBusy, bookOcrSummary, pageResultQuota, readBookOcrSnapshot, validateBookJob, validateBookProgress, type BookOcrDocument, type BookOcrState } from "./local-ocr-book-controller.ts";
import { OcrConnectionDialog, type ReaderLocalOcr } from "./local-ocr-ui.tsx";
import { OcrXmlExportControls } from "./ocr-xml-export-ui.tsx";
import { useLanguage } from "./i18n-react.tsx";
import { useReaderOcrEngines } from "./use-reader-ocr-engines.ts";
import { openDesktopPreferences } from "./desktop-preference-state.ts";
import { desktopHost } from "./desktop-host.ts";

const busy = (state: BookOcrState["state"]) => ["checking", "waiting", "capturing", "queued", "running"].includes(state);
const errorCode = (error: unknown) => error && typeof error === "object" && "code" in error ? String(error.code) : error instanceof Error ? error.message : "request_failed";
const supportsBook = (device: LocalOcrDevice | undefined) => device?.transportFeatures?.includes(LOCAL_OCR_BOOK_FEATURE) ?? false;
const sourceLost = (code: string) => ["not_found", "source_changed", "access_revoked", "invalid_result"].includes(code);
function readCloudOcrConsent(accountId: string): boolean {
  try { return window.localStorage.getItem(`ac_cloud_ocr_consent_v1:${accountId}`) === "1"; } catch { return false; }
}
function writeCloudOcrConsent(accountId: string, agreed: boolean): void {
  try {
    if (agreed) window.localStorage.setItem(`ac_cloud_ocr_consent_v1:${accountId}`, "1");
    else window.localStorage.removeItem(`ac_cloud_ocr_consent_v1:${accountId}`);
  } catch { /* ignore storage quota errors */ }
}
function message(code: string | undefined, zh: boolean) {
  const messages: Record<string, [string, string]> = {
    book_page_limit: ["整书识别目前支持最多500页的PDF。", "Whole-book OCR supports PDFs of up to 500 pages."],
    book_quota_exceeded: ["存储空间不足，无法保存剩余页面的录文。", "There is not enough space to save the remaining pages."],
    account_busy: ["你的账户正在处理另一个识别请求，结束后可继续。", "Your account has another OCR request. Resume after it ends."],
    engine_busy: ["设备正忙，空闲后可继续。", "Device is busy. Resume when it is available."],
    storage_full: ["存储空间不足，识别结果未完整保存。请先核对已保存的页面，重新提交云端识别可能再次收费。", "Storage ran low. Check the saved pages before retrying. A new cloud request may incur another charge."],
    engine_failed: ["本页识别失败。检查连接器后可继续。", "This page failed. Check your connector, then resume."],
    device_offline: ["设备离线，请启动连接器后继续。", "Device is offline. Start your connector, then resume."],
    device_unavailable: ["设备连接已失效，请重新配对并手动继续。", "Device connection is unavailable. Pair again, then resume manually."],
    device_feature_unsupported: ["该连接器需要更新才能在网站关闭后继续整书任务。", "Update this connector to continue whole-book jobs after closing the website."],
    expired: ["请求已过期，检查设备后可手动继续；整书任务保留七天。", "Request expired. Check the device, then resume manually; book jobs are retained for seven days."],
    invalid_result: ["结果身份或内容未通过验证，请重新打开原件。", "Result identity or content failed validation. Reopen the source."],
    not_found: ["原件或连接已不可访问，请重新打开资料并检查设备。", "Source or connection is unavailable. Reopen the resource and check your device."],
    source_changed: ["原件版本已变化，请重新打开资料。", "Source version changed. Reopen the resource."],
    access_revoked: ["资料或设备权限已失效，请重新打开资料并检查连接。", "Resource or device access was revoked. Reopen the resource and check the connection."],
    limit_exceeded: ["暂时无法继续识别，请检查可用空间和正在运行的任务。", "OCR cannot continue. Check available space and active jobs."],
    quota_exceeded: ["存储空间不足，识别未开始。", "There is not enough space to save the results. OCR was not started."],
    ocr_image_too_large: ["本页PNG超过2MiB，识别已停止。", "This page PNG exceeds 2 MiB. OCR stopped."],
    request_inactive: ["请求已结束，核对保存进度后可继续。", "Request ended. Check saved progress, then resume."],
    idempotency_conflict: ["待确认请求的设备或原件不一致，请刷新任务后再操作。", "The pending request has a different device or source. Refresh the job before continuing."],
    consent_required: ["请先阅读费用与隐私说明并勾选确认后，再使用云端 DeepSeek OCR。", "Review and confirm the cost & privacy notice before using cloud DeepSeek OCR."],
    provider_unavailable: ["当前 DeepSeek 连接不可用或密钥未配置，请在「模型连接」中检查并启用。", "DeepSeek connection is unavailable or missing an API key. Check and enable it in Model connections."],
  };
  return messages[code ?? ""]?.[zh ? 0 : 1] ?? (zh ? "操作未完成，检查连接后可继续。" : "Operation did not finish. Check the connection, then resume.");
}
type PendingStart = { clientRequestId: string; deviceId: string };
function pendingStart(key: string): PendingStart | null {
  try {
    const value: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? "null");
    return value && typeof value === "object" && "clientRequestId" in value && "deviceId" in value && typeof value.clientRequestId === "string" && typeof value.deviceId === "string" ? value as PendingStart : null;
  } catch { return null; }
}
function retainStart(key: string, value: PendingStart | null) {
  try { if (value) window.sessionStorage.setItem(key, JSON.stringify(value)); else window.sessionStorage.removeItem(key); } catch { /* The in-tab request retains its key in memory. */ }
}

/** Desktop merged book OCR export: reads merged cloud + local DeepSeek OCR results via workstationTransport. */
export async function buildMergedBookOcrExport(
  api: Pick<LocalOcrApi, "bookProgress" | "result">,
  book: LocalOcrBook,
  format: "txt" | "jsonl",
  signal?: AbortSignal,
): Promise<{ blob: Blob; filename: string; text: string }> {
  const progress = validateBookProgress(book, await api.bookProgress(book, signal));
  const pages = new Map(progress.pages.map((page) => [page.physicalPage, page.resultId]));
  const source = { resourceId: progress.resourceId, sourceId: progress.sourceId, pageCount: progress.pageCount };
  const chunks: string[] = [
    format === "jsonl"
      ? `${JSON.stringify({ type: "book", ...source, origin: "client_rendered_unverified" })}\n`
      : `AcademicCloud private OCR book export\nResource: ${source.resourceId}\nSource: ${source.sourceId}\nPhysical pages: ${source.pageCount}\nOrigin: client_rendered_unverified\n`,
  ];
  for (let physicalPage = 1; physicalPage <= source.pageCount; physicalPage++) {
    signal?.throwIfAborted();
    const id = pages.get(physicalPage);
    let r: LocalOcrResult | null = null;
    if (id !== undefined) {
      r = await api.result(id, signal);
      signal?.throwIfAborted();
      if (r.id !== id || r.resourceId !== source.resourceId || r.sourceId !== source.sourceId || r.physicalPage !== physicalPage) {
        throw new Error("source_changed");
      }
    }
    if (!r) {
      chunks.push(
        format === "jsonl"
          ? `${JSON.stringify({ type: "page", resourceId: source.resourceId, sourceId: source.sourceId, physicalPage, state: "missing" })}\n`
          : `\n=== Physical page ${physicalPage} ===\nStatus: missing\n`,
      );
      continue;
    }
    chunks.push(
      format === "jsonl"
        ? `${JSON.stringify({
            type: "page", resourceId: source.resourceId, sourceId: source.sourceId,
            physicalPage, state: "saved", resultId: r.id, deviceId: r.deviceId, rotation: r.rotation,
            status: r.machine.status, truncated: r.machine.truncated, origin: r.origin, provenance: r.machine.provenance,
            imageSha256: r.imageSha256, imageWidth: r.imageWidth, imageHeight: r.imageHeight,
            confidence: r.machine.confidence, lineBoxes: r.machine.lineBoxes ?? null,
            rawText: r.machine.text, correctedText: r.correctedText, revision: r.revision, createdAt: r.createdAt, updatedAt: r.updatedAt,
          })}\n`
        : `\n=== Physical page ${physicalPage} ===\nResult: ${r.id}\nDevice: ${r.deviceId}\nRotation: ${r.rotation}\nFrame SHA-256: ${r.imageSha256}\nFrame dimensions: ${r.imageWidth}x${r.imageHeight}\nStatus: ${r.machine.status}\nTruncated: ${r.machine.truncated}\nRevision: ${r.revision}\nEngine: ${r.machine.provenance.engineId}\nEngine version: ${r.machine.provenance.engineVersion}\nModel version: ${r.machine.provenance.modelVersion ?? "unspecified"}\nCreated: ${r.createdAt}\nUpdated: ${r.updatedAt}\nText kind: ${r.correctedText === null ? "machine" : "corrected"}\nText:\n${r.correctedText ?? r.machine.text ?? ""}\n${r.correctedText === null ? "" : `Raw machine text:\n${r.machine.text ?? ""}\n`}`,
    );
  }
  chunks.push(
    format === "jsonl"
      ? `${JSON.stringify({ type: "end", ...source, savedPages: pages.size, missingPages: source.pageCount - pages.size })}\n`
      : `\n=== End of export ===\nSaved pages: ${pages.size}\nMissing pages: ${source.pageCount - pages.size}\n`,
  );
  const text = chunks.join("");
  const mime = format === "txt" ? "text/plain; charset=utf-8" : "application/x-ndjson; charset=utf-8";
  return { blob: new Blob([text], { type: mime }), filename: `academiccloud-private-ocr-book.${format}`, text };
}

export function WholeBookOcr({ connection, document: sourceDocument, pageCount, enginesVisible = true, onReview, onCheckpoint, blocked = false, onBusyChange }: {
  connection: ReaderLocalOcr; document: BookOcrDocument | null; pageCount: number | null;
  onReview: (physicalPage: number) => void; onCheckpoint?: (() => void) | undefined;
  blocked?: boolean; onBusyChange?: ((value: boolean) => void) | undefined;
  enginesVisible?: boolean;
}) {
  const { language } = useLanguage(); const zh = language === "zh-CN";
  const { api, accountId, resourceId, sourceId } = connection;
  const bookKey = JSON.stringify([accountId, resourceId, sourceId, pageCount]);
  const storageKey = `academiccloud.ocr.pending-book:${bookKey}`;
  const current = useRef({ bookKey, sourceDocument }); current.current = { bookKey, sourceDocument };
  const controller = useRef<LocalOcrBookController | null>(null);
  const engines = useReaderOcrEngines(api, accountId, enginesVisible, true);
  const { devices, cloudEngines: selectedCloudEngines, deviceId, setDeviceId } = engines;
  const [cloudPurpose, setCloudPurpose] = useState<CloudOcrPurpose>("rich_layout_recognition");
  const [cloudConsent, setCloudConsent] = useState(() => readCloudOcrConsent(accountId));
  const [resumeConsent, setResumeConsent] = useState(false);
  const [resumeEstimate, setResumeEstimate] = useState<{ key: string; value: CloudOcrResumeEstimate } | null>(null);
  useEffect(() => { setCloudConsent(readCloudOcrConsent(accountId)); }, [accountId]);
  const [customRange, setCustomRange] = useState<{ start: string; end: string } | null>(null);
  useEffect(() => { setCustomRange(null); }, [bookKey]);
  const [dialog, setDialog] = useState<HTMLElement | null>(null);
  const [state, setState] = useState<BookOcrState>({ state: "paused", book: null, physicalPage: null });
  const [job, setJob] = useState<LocalOcrBookJob | null>(null);
  const [loaded, setLoaded] = useState(false); const [changing, setChanging] = useState(false);
  const [uncertain, setUncertain] = useState(false); const pending = useRef<PendingStart | null>(null);
  const latest = useRef({ state, job, changing, uncertain });
  latest.current = { state, job, changing, uncertain };
  const retryProgress = useRef(false);
  const exportsForBook = useRef<AbortController | null>(null);
  const clearBook = () => {
    retryProgress.current = false;
    setUncertain(false);
    exportsForBook.current?.abort();
    exportsForBook.current = null;
    setLoaded(false);
    setState({ state: "paused", book: null, physicalPage: null });
    setJob(null);
  };
  const [retainedKey, setRetainedKey] = useState(bookKey); const [notice, setNotice] = useState("");
  const request = useRef(0); const mounted = useRef(true); const checkpoint = useRef(onCheckpoint); checkpoint.current = onCheckpoint;
  const input: LocalOcrBook | null = Number.isSafeInteger(pageCount) && pageCount !== null && pageCount >= 1 && pageCount <= LOCAL_OCR_BOOK_LIMITS.maxPhysicalPages ? { resourceId, sourceId, pageCount } : null;
  const currentRequest = (epoch: number) => mounted.current && current.current.bookKey === bookKey && epoch === request.current;
  const read = async (signal?: AbortSignal, epoch = request.current) => {
    if (!input) return null;
    try {
      const snapshot = await readBookOcrSnapshot(api, input, signal);
      if (!signal?.aborted && currentRequest(epoch)) {
        retryProgress.current = false;
        setState({ state: snapshot.book.pages.length === pageCount ? "completed" : "paused", book: snapshot.book, physicalPage: null });
        setJob(snapshot.job); setLoaded(true); setNotice(""); setUncertain(false);
        if (pending.current && snapshot.jobs.some((value) => value.clientRequestId === pending.current?.clientRequestId)) { pending.current = null; retainStart(storageKey, null); }
        checkpoint.current?.();
      }
      return snapshot;
    } catch (error) {
      if (!signal?.aborted && currentRequest(epoch)) {
        const status = error && typeof error === "object" && "status" in error ? Number(error.status) : 0;
        retryProgress.current = !status || status === 408 || status >= 500;
        setLoaded(false);
        setNotice(message(errorCode(error), zh));
        if (sourceLost(errorCode(error)) || [401, 403, 404].includes(status)) clearBook();
      }
      throw error;
    }
  };
  const pauseLegacy = (hidden = false) => {
    request.current++; controller.current?.pause();
    setState((value) => ({ state: "paused", book: value.book, physicalPage: value.physicalPage }));
    setNotice(hidden ? (zh ? "页面已隐藏，识别暂停。返回后可继续未识别页。" : "Page hidden; OCR paused. Return to resume missing pages.") : (zh ? "识别已暂停，已保存页面可继续使用。" : "OCR paused. Saved pages are retained."));
  };
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    const active = new LocalOcrBookController(api);
    controller.current = active;
    retryProgress.current = false;
    const initial: BookOcrState = { state: "paused", book: null, physicalPage: null };
    // The first read runs before React commits the state reset for this source.
    latest.current = { state: initial, job: null, changing: false, uncertain: false };
    setState(initial); setJob(null); setLoaded(false); setChanging(false);
    setRetainedKey(bookKey); setNotice(""); setDialog(null); setUncertain(false); pending.current = pendingStart(storageKey);
    return () => {
      request.current++;
      exportsForBook.current?.abort();
      exportsForBook.current = null;
      active.pause();
      if (controller.current === active) controller.current = null;
    };
  }, [api, bookKey, sourceDocument]);
  useEffect(() => {
    if (!input) return;
    let pendingRead: AbortController | undefined;
    const refresh = () => {
      if (document.visibilityState === "hidden") return;
      pendingRead?.abort();
      const abort = new AbortController();
      pendingRead = abort;
      void read(abort.signal, ++request.current).catch(() => {}).finally(() => {
        if (pendingRead === abort) pendingRead = undefined;
      });
    };
    const reconnect = () => {
      if (latest.current.changing || busy(latest.current.state.state)) return;
      if (enginesVisible || backgroundBookBusy(latest.current.job) || latest.current.uncertain) refresh();
    };
    if (controller.current && !latest.current.changing && !busy(latest.current.state.state)) refresh();
    const timer = window.setInterval(() => {
      const needsProgress = backgroundBookBusy(latest.current.job) || latest.current.uncertain || (enginesVisible && retryProgress.current);
      if (!pendingRead && needsProgress) reconnect();
    }, 5_000);
    window.addEventListener("online", reconnect);
    document.addEventListener("visibilitychange", reconnect);
    return () => {
      pendingRead?.abort();
      window.clearInterval(timer);
      window.removeEventListener("online", reconnect);
      document.removeEventListener("visibilitychange", reconnect);
    };
  }, [api, bookKey, sourceDocument, enginesVisible]);
  useEffect(() => {
    const hidden = () => { if (window.document.visibilityState === "hidden" && busy(latest.current.state.state)) pauseLegacy(true); };
    window.document.addEventListener("visibilitychange", hidden);
    return () => window.document.removeEventListener("visibilitychange", hidden);
  }, [bookKey, zh]);
  const selectedDevices = devices.filter((device) => !device.revokedAt && Date.parse(device.tokenExpiresAt) > Date.now());
  const device = selectedDevices.find((value) => value.id === deviceId);
  const selectedCloudEngine = selectedCloudEngines.find((engine) => engine.deviceId === deviceId);
  const retained = retainedKey === bookKey;
  const visible = retained ? state : { state: "paused" as const, book: null, physicalPage: null };
  const visibleJob = retained ? job : null; const book = visible.book; const summary = book ? bookOcrSummary(book) : null;
  const background = !!visibleJob && !["succeeded", "cancelled"].includes(visibleJob.state);
  const useBackground = background || (!selectedCloudEngine && (supportsBook(device) || pending.current !== null));
  const legacyRunning = busy(visible.state); const serverRunning = backgroundBookBusy(visibleJob);
  const running = legacyRunning || serverRunning;
  const maxPage = input?.pageCount ?? (pageCount && pageCount > 0 ? Math.min(pageCount, LOCAL_OCR_BOOK_LIMITS.maxPhysicalPages) : 1);
  const saved = new Set(book?.pages.map(page => page.physicalPage));
  const missing = book ? Array.from({ length: book.pageCount }, (_, index) => index + 1).filter(page => !saved.has(page)) : [];
  const firstMissing = missing[0] ?? 1;
  const range = customRange ?? { start: String(firstMissing), end: String(Math.min(firstMissing + 19, maxPage)) };
  const rangeStart = Number(range.start);
  const rangeEnd = Number(range.end);
  const validRange = Number.isInteger(rangeStart) && Number.isInteger(rangeEnd) && rangeStart >= 1 && rangeEnd <= maxPage && rangeStart <= rangeEnd;
  const cloudTargetMissing = validRange ? missing.filter(page => page >= rangeStart && page <= rangeEnd).length : 0;
  const cloudEstimatedCny = selectedCloudEngine
    ? (cloudTargetMissing * selectedCloudEngine.estimatedCostCnyPer1000Pages) / 1000
    : 0;
  const quota = book && (useBackground ? book.quota : pageResultQuota(book, deviceId));
  const noQuota = !!quota && (selectedCloudEngine && !background ? cloudTargetMissing : missing.length) > quota.remaining;
  const canResume = background && ["paused", "failed"].includes(visibleJob!.state) && Date.parse(visibleJob!.expiresAt) > Date.now();
  const nativeCloudResume = !!selectedCloudEngine && background;
  const resumeKey = nativeCloudResume && canResume ? JSON.stringify([bookKey, visibleJob.id, visibleJob.updatedAt, deviceId]) : "";
  const cloudResumeEstimate = resumeEstimate?.key === resumeKey ? resumeEstimate.value : null;
  useEffect(() => {
    setResumeConsent(false); setResumeEstimate(null);
    if (!resumeKey || !visibleJob || !api.estimateCloudBookResume) return;
    const abort = new AbortController();
    void api.estimateCloudBookResume(visibleJob.id, deviceId, abort.signal).then(value => {
      if (!abort.signal.aborted) setResumeEstimate({ key: resumeKey, value });
    }).catch(error => { if (!abort.signal.aborted) setNotice(message(errorCode(error), zh)); });
    return () => abort.abort();
  }, [api, resumeKey, zh]);
  useEffect(() => { onBusyChange?.(running || changing); return () => onBusyChange?.(false); }, [running, changing, onBusyChange]);
  const start = async () => {
    if (!input || !sourceDocument?.isCurrent() || !controller.current || !loaded || running || changing || uncertain || blocked || noQuota) return;
    if (selectedCloudEngine) {
      if (background) {
        if (!canResume || !cloudResumeEstimate?.eligible || !cloudResumeEstimate.providerBinding || !visibleJob) return;
        if (!resumeConsent) { setNotice(message("consent_required", zh)); return; }
        const epoch = ++request.current; setChanging(true); setResumeConsent(false); setNotice("");
        try {
          const value = validateBookJob(input, await api.resumeBook(visibleJob.id, deviceId, {
            consentConfirmed: true, providerBinding: cloudResumeEstimate.providerBinding,
          }));
          if (value.id !== visibleJob.id || value.deviceId !== deviceId) throw new Error("invalid_result");
          if (currentRequest(epoch)) setJob(value);
        } catch (error) { if (currentRequest(epoch)) setNotice(message(errorCode(error), zh)); }
        finally { if (currentRequest(epoch)) setChanging(false); }
        return;
      }
      if (!cloudConsent) { setNotice(message("consent_required", zh)); return; }
      if (cloudTargetMissing <= 0) {
        setNotice(zh ? `第 ${rangeStart}–${rangeEnd} 页均已保存识别结果。` : `Pages ${rangeStart}–${rangeEnd} are already saved.`);
        return;
      }
      if (window.document.visibilityState === "hidden") { pauseLegacy(true); return; }
      const epoch = ++request.current; setNotice("");
      // Keep the approved range fixed while individual page checkpoints arrive.
      setCustomRange(range);
      const outcome = await controller.current.run(
        input,
        selectedCloudEngine.deviceId,
        sourceDocument,
        (value) => {
          if (!currentRequest(epoch) || current.current.sourceDocument !== sourceDocument) return;
          setState(value); if (value.state === "checking" && value.book?.pages.length) checkpoint.current?.();
        },
        { startPage: rangeStart, endPage: rangeEnd, purpose: cloudPurpose, consentConfirmed: true },
      );
      if (currentRequest(epoch) && current.current.sourceDocument === sourceDocument) {
        setState(outcome);
        if (outcome.state === "completed") {
          if (!customRange) setCustomRange(null);
          setNotice(
            rangeStart === 1 && rangeEnd === input.pageCount
              ? (zh ? "所有页面已处理。" : "All pages processed.")
              : (zh ? `第 ${rangeStart}–${rangeEnd} 页云端识别已完成并保存。` : `Cloud OCR completed for pages ${rangeStart}–${rangeEnd}.`),
          );
        }
      }
      return;
    }
    if (!device?.online) { setNotice(message("device_offline", zh)); return; }
    if (background && !canResume) return;
    if (useBackground) {
      if (!supportsBook(device)) { setNotice(message("device_feature_unsupported", zh)); return; }
      const epoch = ++request.current; setChanging(true); setNotice(""); let creating = false;
      try {
        const snapshot = await read(undefined, epoch);
        if (!snapshot || !currentRequest(epoch)) return;
        if (backgroundBookBusy(snapshot.job) || snapshot.book.accountBusy) throw new Error("account_busy");
        if (snapshot.book.pageCount - snapshot.book.pages.length > snapshot.book.quota.remaining) throw new Error("book_quota_exceeded");
        const resumable = snapshot.job && ["paused", "failed"].includes(snapshot.job.state);
        if (resumable && Date.parse(snapshot.job!.expiresAt) <= Date.now()) throw new Error("expired");
        if (!resumable) {
          pending.current ??= { clientRequestId: crypto.randomUUID(), deviceId: device.id }; retainStart(storageKey, pending.current);
          if (pending.current.deviceId !== device.id) throw new Error("idempotency_conflict");
        }
        creating = !resumable;
        const value = resumable ? await api.resumeBook(snapshot.job!.id, device.id) : await api.createBook({ ...input, ...pending.current! });
        validateBookJob(input, value);
        if (resumable ? value.id !== snapshot.job!.id : value.clientRequestId !== pending.current!.clientRequestId || value.deviceId !== pending.current!.deviceId) throw new Error("invalid_result");
        if (currentRequest(epoch)) { setJob(value); pending.current = null; retainStart(storageKey, null); setUncertain(false); }
      } catch (error) {
        if (currentRequest(epoch)) {
          setNotice(message(errorCode(error), zh));
          const rejected = creating && error && typeof error === "object" && "status" in error && [400, 404, 429, 503].includes(Number(error.status));
          if (rejected) { pending.current = null; retainStart(storageKey, null); setUncertain(false); }
          else if (pending.current) setUncertain(true);
          if (sourceLost(errorCode(error))) clearBook();
        }
      } finally { if (currentRequest(epoch)) setChanging(false); }
      return;
    }
    if (window.document.visibilityState === "hidden") { pauseLegacy(true); return; }
    const epoch = ++request.current; setNotice("");
    const outcome = await controller.current.run(input, device.id, sourceDocument, (value) => {
      if (!currentRequest(epoch) || current.current.sourceDocument !== sourceDocument) return;
      setState(value); if (value.state === "checking" && value.book?.pages.length) checkpoint.current?.();
    });
    if (currentRequest(epoch) && current.current.sourceDocument === sourceDocument) setState(outcome);
  };
  const mutate = async (action: "pause" | "cancel") => {
    if (!input || !visibleJob || changing) return;
    const epoch = ++request.current; setChanging(true); setNotice("");
    try {
      const value = validateBookJob(input, await (action === "pause" ? api.pauseBook(visibleJob.id) : api.cancelBook(visibleJob.id)));
      if (currentRequest(epoch)) { setJob(value); setNotice(action === "pause" ? (zh ? "后台任务已暂停，已保存页面保留。" : "Background job paused. Saved pages are retained.") : (zh ? "后台任务已取消，已保存页面保留。" : "Background job cancelled. Saved pages are retained.")); }
    } catch (error) { if (currentRequest(epoch)) { setNotice(message(errorCode(error), zh)); if (sourceLost(errorCode(error))) clearBook(); } }
    finally { if (currentRequest(epoch)) setChanging(false); }
  };
  const jobStatus = visibleJob?.state === "queued" ? (zh ? "识别已排队，正在等待设备。" : "OCR queued. Waiting for the device.")
    : visibleJob?.state === "running" ? (zh ? "正在后台识别，可关闭阅读器。" : "OCR is running in the background. You can close the reader.")
    : visibleJob?.state === "paused" ? (zh ? "已暂停，已保存页面会保留。" : "OCR paused. Saved pages are retained.")
    : visibleJob?.state === "failed" ? message(visibleJob.errorCode ?? undefined, zh)
    : visibleJob?.state === "cancelled" ? (zh ? "后台任务已取消，已保存页面保留。" : "Background job cancelled. Saved pages are retained.") : "";
  const status = notice || jobStatus || (visible.state === "completed" ? (zh ? "所有页面已处理。" : "All pages processed.") : visible.state === "failed" ? message(visible.errorCode, zh) : legacyRunning ? (zh ? "正在处理PDF第" + (visible.physicalPage ?? "—") + "页…" : "Processing PDF page " + (visible.physicalPage ?? "—") + "…") : "");
  const failedPage = visibleJob?.failedPhysicalPage ?? (visible.state === "failed" ? visible.physicalPage : null);
  const handleBookExportClick = (format: "txt" | "jsonl") => (event: MouseEvent<HTMLAnchorElement>) => {
    if (!desktopHost()?.localCore || !book) return;
    event.preventDefault();
    exportsForBook.current ??= new AbortController();
    const { signal } = exportsForBook.current;
    const currentExport = () => !signal.aborted && current.current.bookKey === bookKey;
    void buildMergedBookOcrExport(api, { resourceId, sourceId, pageCount: book.pageCount }, format, signal)
      .then(({ blob, filename }) => {
        if (!currentExport()) return;
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        link.rel = "noopener";
        document.body.append(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      })
      .catch((error) => {
        if (!currentExport()) return;
        if (sourceLost(errorCode(error))) clearBook();
        setNotice(message(errorCode(error), zh));
      });
  };
  return <div className="local-ocr local-ocr-book">
    {enginesVisible && <section className="local-ocr__panel" aria-label={zh ? "整书私有OCR" : "Private whole-book OCR"}>
      {book && summary && <p>{zh ? `已保存 ${summary.processed}/${book.pageCount} 页 · 需核对 ${summary.issues.length} 页 · 无文字 ${summary.noText} 页` : `${summary.processed}/${book.pageCount} pages processed · ${summary.issues.length} need review · ${summary.noText} without text`}</p>}
      {status && <p role="status">{!notice && !jobStatus && visible.failedPages?.length
        ? (zh ? "无法生成图像的 PDF 页码为 " + visible.failedPages.join("、") + "。其余页面已处理，继续时仅重试未保存页。"
          : "Could not capture PDF pages " + visible.failedPages.join(", ") + ". Other pages were processed. Resume to retry unsaved pages.")
        : <>{failedPage ? (zh ? "停止在PDF第" + failedPage + "页。" : "Stopped at PDF page " + failedPage + ". ") : ""}{status}</>}</p>}
      {missing.length > 0 && !selectedCloudEngine && !serverRunning && <p>{zh ? `全书还需识别 ${missing.length} 页，从第 ${firstMissing} 页开始。` : `${missing.length} pages left in the book, starting at page ${firstMissing}.`}</p>}
      {missing.length > 0 && !serverRunning && deviceId && !nativeCloudResume && <p className="local-ocr__hint">{useBackground
        ? (zh ? "可关闭阅读器，请保持识别设备在线。" : "You can close the reader. Keep the device online.")
        : (zh ? "请保持阅读器可见，离开时会暂停。" : "Keep the reader visible. Leaving pauses OCR.")}</p>}
      {pageCount !== null && pageCount > LOCAL_OCR_BOOK_LIMITS.maxPhysicalPages && <p role="status">{message("book_page_limit", zh)}</p>}
      {engines.failed && <p role="status">{zh ? "无法读取 OCR 连接。" : "Could not load OCR connections."} <button type="button" onClick={engines.refresh}>{zh ? "重试" : "Retry"}</button></p>}
      {selectedCloudEngine && !serverRunning && <div className="local-ocr__cloud-box">
        {!nativeCloudResume && <div className="local-ocr__range-row">
          <label>{zh ? "起始页" : "Start page"}<input type="number" min={1} max={maxPage} value={range.start} disabled={running || changing} onChange={(event) => setCustomRange({ ...range, start: event.target.value })} /></label>
          <label>{zh ? "结束页" : "End page"}<input type="number" min={1} max={maxPage} value={range.end} disabled={running || changing} onChange={(event) => setCustomRange({ ...range, end: event.target.value })} /></label>
          {input && <button type="button" disabled={running || changing} onClick={() => setCustomRange({ start: "1", end: String(input.pageCount) })}>{zh ? `全书 (1–${input.pageCount})` : `Full book (1–${input.pageCount})`}</button>}
          {customRange && missing.length > 0 && <button type="button" disabled={running || changing} onClick={() => setCustomRange(null)}>{zh ? "从未识别页开始" : "Start at first missing page"}</button>}
        </div>}
        {nativeCloudResume ? cloudResumeEstimate ? <p className="local-ocr__hint">{zh
          ? `本次继续将向 ${cloudResumeEstimate.selectedEngine?.endpointOrigin ?? selectedCloudEngine.endpointOrigin} 发送完整 PDF，共 ${cloudResumeEstimate.pagesToBill ?? "?"} 页（包括已保存页），按整份 PDF 重新计费，预计约 ¥${cloudResumeEstimate.estimatedCostCny ?? "?"}（US$${cloudResumeEstimate.estimatedCostUsd ?? "?"}），由你自己的 DeepSeek 账户支付；结果私有保存。`
          : `This resume sends the entire PDF (${cloudResumeEstimate.pagesToBill ?? "?"} pages, including already-saved pages) to ${cloudResumeEstimate.selectedEngine?.endpointOrigin ?? selectedCloudEngine.endpointOrigin}. The whole PDF is billed again: estimated ¥${cloudResumeEstimate.estimatedCostCny ?? "?"} (US$${cloudResumeEstimate.estimatedCostUsd ?? "?"}), paid by your own DeepSeek account. Results remain private.`}</p>
          : <p>{zh ? "正在核对云端费用与连接…" : "Checking cloud cost and connection…"}</p>
          : !validRange ? <p role="status">{zh ? `请输入 1–${maxPage} 之间的有效页码范围。` : `Enter a valid page range from 1 to ${maxPage}.`}</p>
          : <p className="local-ocr__hint">{zh
          ? `隐私与费用提示：本次将在第 ${rangeStart}–${rangeEnd} 页中向 ${selectedCloudEngine.endpointOrigin} 发送 ${cloudTargetMissing} 页未识别页面图像（已保存页自动跳过），预计费用约 ¥${cloudEstimatedCny.toFixed(4)}（参考 ¥${selectedCloudEngine.estimatedCostCnyPer1000Pages.toFixed(2)}/千页，由你自己的 DeepSeek 账户计费）。`
          : `Privacy & cost notice: This run sends ${cloudTargetMissing} unsaved page image(s) from pages ${rangeStart}–${rangeEnd} to ${selectedCloudEngine.endpointOrigin} (already-saved pages are skipped). Estimated cost ~¥${cloudEstimatedCny.toFixed(4)} (~¥${selectedCloudEngine.estimatedCostCnyPer1000Pages.toFixed(2)}/1,000 pages, billed to your own DeepSeek account).`}</p>}
        <label className="local-ocr__consent">
          <input type="checkbox" checked={nativeCloudResume ? resumeConsent : cloudConsent} disabled={running || changing || (nativeCloudResume && !cloudResumeEstimate?.eligible)} onChange={(event) => { const agreed = event.target.checked; if (nativeCloudResume) setResumeConsent(agreed); else { setCloudConsent(agreed); writeCloudOcrConsent(accountId, agreed); } if (agreed && notice === message("consent_required", zh)) setNotice(""); }} />
          <span>{nativeCloudResume ? (zh ? "我确认本次整份 PDF 的费用与外部发送，并同意继续云端识别" : "I confirm the cost and external transfer of the entire PDF for this cloud resume.") : (zh ? "我已了解费用与隐私说明，同意将所选页面图像发送至我的 DeepSeek 账户进行识别" : "I understand the cost & privacy notice and consent to sending the selected page images to my DeepSeek account.")}</span>
        </label>
        {nativeCloudResume && cloudResumeEstimate && !cloudResumeEstimate.eligible && <p role="status">{message(cloudResumeEstimate.ineligibleReason ?? undefined, zh)}</p>}
      </div>}
      <div className="local-ocr__actions">
        {!running && <button type="button" disabled={!input || !sourceDocument || !loaded || changing || uncertain || blocked || !deviceId || noQuota || (nativeCloudResume ? (!canResume || !resumeConsent || !cloudResumeEstimate?.eligible || !cloudResumeEstimate.providerBinding) : selectedCloudEngine ? (!cloudConsent || cloudTargetMissing === 0) : (!device?.online || summary?.processed === pageCount || (background && (!canResume || !supportsBook(device)))))} onClick={() => void start()}>{nativeCloudResume ? (zh ? "确认并继续云端整书识别" : "Resume cloud book OCR") : selectedCloudEngine ? (zh ? `云端识别所选范围（${cloudTargetMissing}页）` : `Run cloud OCR (${cloudTargetMissing} pages)`) : (summary?.processed || canResume ? (zh ? "继续未识别页" : "Resume missing pages") : (zh ? "开始整书识别" : "Start whole-book OCR"))}</button>}
        {running && <button type="button" disabled={changing} onClick={() => serverRunning ? void mutate("pause") : pauseLegacy()}>{zh ? "暂停识别" : "Pause book OCR"}</button>}
        {background && <button type="button" disabled={changing} onClick={() => void mutate("cancel")}>{zh ? "取消后台任务" : "Cancel background job"}</button>}
        <button type="button" disabled={!input || legacyRunning || changing} onClick={() => { const epoch = ++request.current; void read(undefined, epoch).catch(() => {}); }}>{zh ? "刷新保存进度" : "Refresh saved progress"}</button>
      </div>
      {blocked && !serverRunning && <p>{zh ? "等待当前页识别结束后可开始。" : "Start after current-page OCR ends."}</p>}
      {serverRunning && <p className="local-ocr__hint">{zh ? "执行设备：" : "Assigned device: "}{selectedDevices.find((value) => value.id === visibleJob?.deviceId)?.label ?? (zh ? "原配对设备" : "Original paired device")}</p>}
      {!serverRunning && engines.ready && !deviceId && !engines.failed && <p role="status">{zh ? "暂无可用设备，请检查识别连接。" : "No device is available. Check your OCR connection."}</p>}
      {!serverRunning && device && !device.online && <p role="status">{message("device_offline", zh)}</p>}
      {canResume && device?.online && !supportsBook(device) && <p role="status">{message("device_feature_unsupported", zh)}</p>}
      {uncertain && <p role="status">{zh ? "请求结果尚未确认，请刷新任务后再操作。" : "Request outcome is unknown. Refresh the job before continuing."}</p>}
      {background && !canResume && !serverRunning && <p>{zh ? "任务已超过七天保留期，取消此任务后可重新开始。" : "This job has passed its seven-day retention period. Cancel it before starting again."}</p>}
      {noQuota && <p role="status">{message("book_quota_exceeded", zh)}</p>}
      <details open={engines.ready && (!deviceId || device?.online === false || (canResume && !!device && !supportsBook(device)))}>
        <summary>{zh ? "识别设备与连接" : "OCR device and connection"}{!serverRunning && deviceId && ` · ${device?.label ?? selectedCloudEngine?.providerName}`}</summary>
        <label>{zh ? "整书识别设备" : "Book OCR device"}<select value={deviceId} disabled={running || changing} onChange={(event) => setDeviceId(event.target.value)}><option value="">{zh ? "自动选择" : "Automatic"}</option>{selectedDevices.map((value) => <option key={value.id} value={value.id}>{value.label} · {value.online ? (zh ? "在线" : "Online") : (zh ? "离线" : "Offline")} · {supportsBook(value) ? (zh ? "后台整书" : "Background books") : (zh ? "需开启阅读器" : "Reader required")}</option>)}{selectedCloudEngines.map((engine) => <option key={engine.deviceId} value={engine.deviceId}>{engine.providerName} · {zh ? "云端官方 OCR" : "Cloud Official OCR"}</option>)}</select></label>
        {selectedCloudEngine && !background && <label>{zh ? "识别模式" : "OCR mode"}
          <select value={cloudPurpose} disabled={running || changing} onChange={(event) => setCloudPurpose(event.target.value as CloudOcrPurpose)}>
            <option value="rich_layout_recognition">{zh ? "保留公式与表格" : "Keep formulas and tables"}</option>
            <option value="text_recognition">{zh ? "纯文本识别" : "Plain text recognition"}</option>
          </select>
        </label>}
        <button type="button" disabled={changing || legacyRunning} onClick={(event) => { const trigger = event.currentTarget; openDesktopPreferences("ocr", () => setDialog(trigger)); }}>{zh ? "管理OCR连接" : "Manage OCR connection"}</button>
        {quota && <p>{zh ? `已保存 ${quota.used} 条私有结果。按每页最大占用估算，本次最多可再保存 ${Math.min(quota.remaining, LOCAL_OCR_BOOK_LIMITS.maxPhysicalPages)} 页。`
          : `${quota.used} private results saved. This run can save up to ${Math.min(quota.remaining, LOCAL_OCR_BOOK_LIMITS.maxPhysicalPages)} more pages at maximum size.`}</p>}
      </details>
      {book && summary && summary.processed > 0 && <div className="local-ocr__actions"><a href={api.bookExportUrl({ resourceId, sourceId, pageCount: book.pageCount }, "txt")} download onClick={handleBookExportClick("txt")}>{zh ? "导出已保存文字.txt" : "Export saved text .txt"}</a><a href={api.bookExportUrl({ resourceId, sourceId, pageCount: book.pageCount }, "jsonl")} download onClick={handleBookExportClick("jsonl")}>{zh ? "导出逐页记录.jsonl" : "Export page records .jsonl"}</a></div>}
      {book && summary && summary.processed > 0 && <OcrXmlExportControls api={api} book={{ resourceId, sourceId, pageCount: book.pageCount }}
        images={sourceDocument?.exportImage ? { exportImage: (physicalPage, frame, signal) => sourceDocument.exportImage!(physicalPage, frame, signal) } : null}
        savedPages={book.pages.map((page) => page.physicalPage)} zh={zh} />}
      {summary && summary.issues.length > 0 && <details><summary>{zh ? "需要核对的页面" : "Pages needing review"}</summary><ol className="local-ocr-book__pages">{summary.issues.map((page) => <li key={page.physicalPage}><button type="button" onClick={() => onReview(page.physicalPage)}>{zh ? "查看第" + page.physicalPage + "页" : "Review page " + page.physicalPage}</button> · {page.status === "unsupported_script" ? (zh ? "不支持此文字" : "Unsupported script") : page.status === "low_confidence" ? (zh ? "低置信度" : "Low confidence") : ""}{page.truncated ? (zh ? " · 已截断" : " · Truncated") : ""}{page.hasCorrection ? (zh ? " · 已有修订" : " · Corrected") : ""}</li>)}</ol></details>}
      {failedPage && <button type="button" onClick={() => onReview(failedPage)}>{zh ? "查看失败页" : "Review failed page"}</button>}
    </section>}
    {dialog && <OcrConnectionDialog api={api} returnFocus={dialog} onClose={() => { setDialog(null); engines.refresh(); }} />}
  </div>;
}
