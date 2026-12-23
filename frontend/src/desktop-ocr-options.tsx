import { useEffect, useState } from "react";
import { chosenOcrService, desktopOcrStrategy, ocrServiceChoice, type DesktopOcrAnalysis, type DesktopOcrEngineChoice, type DesktopOcrStrategy } from "@academiccloud/compute-contracts";
import { desktopHost, type DesktopComputeCapabilities } from "./desktop-host.ts";
import { ocrRecoveryMessage } from "./desktop-ocr-progress.ts";
import { openDesktopPreferences } from "./desktop-preference-state.ts";
import { ocrServiceEstimate, ocrServiceRate } from "./ocr-service-text.ts";
import { ocrServiceOf, useOcrServices, useUsualOcrEngine, type OcrServicesConnection } from "./use-ocr-services.ts";
import "./settings-list.css";

type Compute = NonNullable<NonNullable<ReturnType<typeof desktopHost>>["compute"]>;

export function automaticOcr(scope: DesktopOcrStrategy["scope"], engine: DesktopOcrEngineChoice = "auto"): DesktopOcrStrategy {
  return { ...desktopOcrStrategy("auto", scope)!, engine };
}

/** Everything a page can be read with: this computer and the services the researcher connected. */
export function useOcrMethods(compute: Compute | undefined, connection: OcrServicesConnection | undefined, visible: boolean) {
  const probe = useOcrLanguages(compute, visible);
  const services = useOcrServices(connection, visible);
  const [usual] = useUsualOcrEngine(connection?.accountId);
  // A service that is gone no longer decides how the next document is read.
  const known = usual === "auto" || !services || !!ocrServiceOf(usual, services);
  return { probe, services, usual: known ? usual : "auto" as const };
}
export type OcrMethods = ReturnType<typeof useOcrMethods>;
export function ocrMethodReady({ engine, language }: DesktopOcrStrategy, { probe, services }: OcrMethods): boolean {
  if (chosenOcrService(engine)) return !!ocrServiceOf(engine, services);
  return !!probe.languages?.length && (language === "auto" || probe.languages.includes(language));
}

export function ocrRequest(strategy: DesktopOcrStrategy) {
  const { scope, layout, direction, engine, language } = strategy;
  return scope !== "all" && scope !== "region" && layout === "auto" && direction === "auto" && engine === "auto"
    ? language : strategy;
}

export function installedOcrLanguages(caps: Pick<DesktopComputeCapabilities, "engines"> | null) {
  return caps?.engines.find(engine => engine.id === "windows_media_ocr" && engine.status === "ready")?.languages ?? [];
}

export function useOcrLanguages(compute: Compute | undefined, visible: boolean) {
  const [attempt, setAttempt] = useState<"initial" | "stopped" | number>("initial");
  const [state, setState] = useState<"checking" | "slow" | "failed" | "stopped" | string[]>("checking");
  useEffect(() => {
    if (!visible) {
      setState("checking");
      setAttempt("initial");
      return;
    }
    if (attempt === "stopped") { setState("stopped"); return; }
    if (!compute) { setState("failed"); return; }
    setState("checking");
    let active = true;
    const timer = window.setTimeout(() => { if (active) setState("slow"); }, 8000);
    async function check(host: Compute) {
      try {
        const probe = host.ocrCapabilities ?? host.capabilities;
        const value = await (attempt === "initial" ? probe.call(host) : probe.call(host, true));
        if (active) setState(value ? installedOcrLanguages(value) : "failed");
      } catch {
        if (active) setState("failed");
      } finally { window.clearTimeout(timer); }
    }
    void check(compute);
    return () => { active = false; window.clearTimeout(timer); };
  }, [compute, visible, attempt]);
  return {
    languages: Array.isArray(state) ? state : undefined,
    state,
    stop: () => setAttempt("stopped"),
    retry: () => setAttempt(value => typeof value === "number" ? value + 1 : 1),
  };
}

export function ocrLanguageName(tag: string | undefined, zh: boolean) {
  if (tag === "auto") return zh ? "自动判断" : "Detect automatically";
  if (tag && tag !== "und") {
    try {
      const name = new Intl.DisplayNames([zh ? "zh-CN" : "en"], { type: "language", fallback: "none" }).of(tag);
      if (name) return name;
    } catch { /* Older readings may contain nonstandard language tags. */ }
  }
  return zh ? "未确定" : "Undetermined";
}

export function ocrFallbackNotice(pages: number | undefined, zh: boolean) {
  if (!pages) return null;
  return zh ? `有 ${pages} 页未获得可用的本机 AI 方案，已采用基础识别。`
    : `Basic OCR was used on ${pages} ${pages === 1 ? "page" : "pages"} without a usable on-device AI plan.`;
}

/** Only what the researcher can act on. How the engines were chosen belongs to the details of a page. */
export function OcrLanguageNote({ missingWindowsLanguages, zh }: { missingWindowsLanguages?: string[] | undefined; zh: boolean }) {
  if (!missingWindowsLanguages?.length) return null;
  const missing = missingWindowsLanguages.map(code => ocrLanguageName(code, zh)).join(zh ? "、" : ", ");
  return <p>{zh ? `原文可能含有${missing}，而 Windows 没有安装对应的语言包，容易读错。可以安装语言包，或改用在线识别服务。`
    : `The text may contain ${missing}, and Windows has no language pack for it, so misreadings are likely. Install the pack or use an online service.`}</p>;
}

export function ocrPlanningText(planning: DesktopOcrAnalysis["ocrPlanning"], zh: boolean) {
  return planning === "model" ? (zh ? "由本机 AI 选择识别方式" : "Method chosen by on-device AI")
    : planning ? (zh ? "本机 AI 不可用，按通用方式识别" : "On-device AI unavailable, general method used") : null;
}

export function OcrLanguageOptions({ languages, zh }: { languages: string[]; zh: boolean }) {
  return <>
    <option value="auto">{zh ? "自动判断" : "Detect automatically"}</option>
    {languages.map(tag => <option key={tag} value={tag}>{ocrLanguageName(tag, zh)}</option>)}
  </>;
}

/** One question first: how is it read? Language and layout only concern this computer and stay folded away. */
export function OcrOptions({ strategy, methods, disabled, checkingBlocked = disabled, pages, onChange, zh }: {
  strategy: DesktopOcrStrategy;
  methods: OcrMethods;
  checkingBlocked?: boolean;
  disabled: boolean;
  /** How many pages would be read, for the estimated cost. */
  pages?: number | undefined;
  onChange: (strategy: DesktopOcrStrategy) => void;
  zh: boolean;
}) {
  const { services, probe } = methods;
  const online = chosenOcrService(strategy.engine) !== null, service = ocrServiceOf(strategy.engine, services);
  const canAdd = desktopHost()?.workstation?.kind === "workspace";
  return <div className="ocr-options">
    {(!!services?.length || online || canAdd) && <label className="ocr-options__method"><span>{zh ? "识别方式" : "Read with"}</span>
      <select value={online ? strategy.engine : "auto"} disabled={disabled} onChange={event => {
        if (event.target.value === "add") openDesktopPreferences("ocr");
        else onChange({ ...strategy, engine: event.target.value as DesktopOcrEngineChoice });
      }}>
        <option value="auto">{zh ? "本机识别（免费，不联网）" : "This computer (free, offline)"}</option>
        {services?.map(item => <option key={item.id} value={ocrServiceChoice(item.id)}>{item.name}</option>)}
        {online && !service && <option value={strategy.engine} disabled>{!services ? (zh ? "正在读取…" : "Loading…") : (zh ? "原来的识别服务已移除" : "The earlier service was removed")}</option>}
        {canAdd && <option value="add">{zh ? "添加识别服务…" : "Add a recognition service…"}</option>}
      </select></label>}
    {service && <small className="ocr-options__note">{service.local ? (zh ? `书页送到你自己网络里的 ${service.host}，不经过互联网。` : `Pages go to ${service.host} in your own network, not over the internet.`)
      : zh ? `书页图片会发送到 ${service.host}，${pages ? `${pages} 页` : ""}${pages ? ocrServiceEstimate(service.price, pages, zh) : ocrServiceRate(service.price, zh)}。`
      : `Page images are sent to ${service.host}; ${pages ? `${pages} ${pages === 1 ? "page" : "pages"}, ${ocrServiceEstimate(service.price, pages, zh)}` : ocrServiceRate(service.price, zh)}.`}</small>}
    {(strategy.scope === "all" || strategy.scope === "missing") && <label className="ocr-options__method"><span>{zh ? "识别范围" : "Pages"}</span>
      <select value={strategy.scope} disabled={disabled} onChange={event => onChange({ ...strategy, scope: event.target.value === "all" ? "all" : "missing" })}>
        <option value="missing">{zh ? "只识别没有文字的页" : "Pages without text"}</option>
        <option value="all">{zh ? "整本重新识别，保留我的校订" : "All pages again, keeping my corrections"}</option>
      </select></label>}
    {!online && <LocalOcrOptions strategy={strategy} probe={probe} disabled={disabled} checkingBlocked={checkingBlocked} onChange={onChange} zh={zh} />}
  </div>;
}

function LocalOcrOptions({ strategy, probe, disabled, checkingBlocked, onChange, zh }: {
  strategy: DesktopOcrStrategy; probe: ReturnType<typeof useOcrLanguages>; disabled: boolean; checkingBlocked: boolean; onChange: (strategy: DesktopOcrStrategy) => void; zh: boolean;
}) {
  const { languages, state } = probe;
  if (!languages?.length) {
    const checking = state === "checking" || state === "slow";
    const message = state === "checking" ? (zh ? "正在检查本机识别能力…" : "Checking on-device OCR…")
      : state === "slow" ? (zh ? "本机识别能力检查耗时较长。可以关闭面板继续阅读。" : "This check is taking longer than usual. You can close the panel and keep reading.")
      : state === "failed" ? (zh ? "未能检查本机识别能力，请重试。" : "Could not check on-device OCR. Try again.")
      : state === "stopped" ? (zh ? "已停止等待检查结果。" : "Stopped waiting for the check.")
      : ocrRecoveryMessage("engine_unavailable", zh);
    return <><p role="status">{message}</p>
      {checking && <button type="button" onClick={probe.stop}>{zh ? "停止等待" : "Stop waiting"}</button>}
      {!checking && <button type="button" disabled={checkingBlocked} onClick={probe.retry}>
        {zh ? "重新检查识别能力" : "Recheck OCR availability"}
      </button>}
    </>;
  }
  const unavailable = strategy.language !== "auto" && !languages.includes(strategy.language);
  const adjusted = strategy.language !== "auto" || strategy.layout !== "auto" || strategy.direction !== "auto" || strategy.engine !== "auto";
  return <details className="settings-more" open={adjusted}>
    <summary>{zh ? "识别不准？指定语言和版式" : "Misread? Set language and layout"}</summary>
    <label className="ocr-options__method"><span>{zh ? "原文语言" : "Document language"}</span><select value={strategy.language} disabled={disabled}
      onChange={event => onChange({ ...strategy, language: event.target.value })}>
      {unavailable && <option value={strategy.language} disabled>{zh ? "上次的语言不可用，请重新选择" : "Previous language unavailable. Choose a language."}</option>}
      <OcrLanguageOptions languages={languages} zh={zh}/>
    </select></label>
    {strategy.engine !== "auto" && <button type="button" disabled={disabled} onClick={() => onChange({ ...strategy, engine: "auto" })}>
      {zh ? "恢复自动选择识别引擎" : "Choose the OCR engine automatically"}
    </button>}
    <label className="ocr-options__method"><span>{zh ? "排版" : "Layout"}</span><select value={strategy.layout} disabled={disabled}
      onChange={event => onChange({ ...strategy, layout: event.target.value as DesktopOcrStrategy["layout"] })}>
      <option value="auto">{zh ? "自动判断" : "Detect automatically"}</option>
      <option value="horizontal">{zh ? "横排" : "Horizontal"}</option>
      <option value="vertical">{zh ? "竖排" : "Vertical"}</option>
    </select></label>
    <label className="ocr-options__method"><span>{zh ? "阅读方向" : "Reading direction"}</span><select value={strategy.direction} disabled={disabled}
      onChange={event => onChange({ ...strategy, direction: event.target.value as DesktopOcrStrategy["direction"] })}>
      <option value="auto">{zh ? "自动判断" : "Detect automatically"}</option>
      <option value="ltr">{zh ? "从左到右" : "Left to right"}</option>
      <option value="rtl">{zh ? "从右到左" : "Right to left"}</option>
      <option value="ttb">{zh ? "从上到下" : "Top to bottom"}</option>
    </select></label>
  </details>;
}
