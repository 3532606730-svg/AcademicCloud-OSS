import { useEffect, useState } from "react";
import { desktopOcrStrategy, type DesktopOcrAnalysis, type DesktopOcrStrategy } from "@academiccloud/compute-contracts";
import type { desktopHost, DesktopComputeCapabilities } from "./desktop-host.ts";
import { ocrRecoveryMessage } from "./desktop-ocr-progress.ts";

type Compute = NonNullable<NonNullable<ReturnType<typeof desktopHost>>["compute"]>;

export function automaticOcr(scope: DesktopOcrStrategy["scope"]): DesktopOcrStrategy {
  return desktopOcrStrategy("auto", scope)!;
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

export function OcrPlanningNote({ planning, strategy, zh, book = false, fallbackPages, missingWindowsLanguages }: {
  missingWindowsLanguages?: string[] | undefined;
  book?: boolean;
  fallbackPages?: number | undefined;
  planning: DesktopOcrAnalysis["ocrPlanning"];
  strategy: DesktopOcrStrategy | undefined;
  zh: boolean;
}) {
  const specified = strategy && [strategy.language, strategy.layout, strategy.direction, strategy.engine].some(value => value !== "auto");
  const source = planning === "model" ? (zh ? "本机 AI 已选择识别方式。" : "On-device AI selected the recognition method.")
    : planning === "unavailable" ? (zh ? "本机 AI 暂不可用，已采用基础识别。" : "On-device AI was unavailable. Basic OCR was used.")
    : planning === "invalid" ? (zh ? "本机 AI 未给出可用方案，已采用基础识别。" : "On-device AI returned no usable plan. Basic OCR was used.")
    : null;
  const settings = specified ? (zh ? "识别设置由你指定。" : "Custom OCR settings selected.") : null;
  const fallback = ocrFallbackNotice(fallbackPages, zh);
  const missing = missingWindowsLanguages?.map(code => ocrLanguageName(code, zh)).join(zh ? "、" : ", ");
  const notice = missing && (zh ? "原文可能含有" + missing + "。识别时 Windows 未提供对应的识别语言包，请对照原页核对。"
    : "The page may contain " + missing + ". Windows OCR had no matching language pack at scan time. Check the original.");
  if (!source && !settings && !fallback && !notice) return null;
  const latest = fallback && planning !== "model" ? null : source;
  return <p>{book && latest && (zh ? "最近一次识别 · " : "Latest scan · ")}{[latest, settings, fallback, notice].filter(Boolean).join(zh ? "" : " ")}</p>;
}

export function OcrLanguageOptions({ languages, zh }: { languages: string[]; zh: boolean }) {
  return <>
    <option value="auto">{zh ? "自动判断" : "Detect automatically"}</option>
    {languages.map(tag => <option key={tag} value={tag}>{ocrLanguageName(tag, zh)}</option>)}
  </>;
}

export function OcrOptions({ strategy, probe, disabled, checkingBlocked = disabled, onChange, zh }: {
  strategy: DesktopOcrStrategy;
  probe: ReturnType<typeof useOcrLanguages>;
  checkingBlocked?: boolean;
  disabled: boolean;
  onChange: (strategy: DesktopOcrStrategy) => void;
  zh: boolean;
}) {
  const {languages, state} = probe;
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
  const adjusted = strategy.scope === "all" || strategy.language !== "auto" || strategy.layout !== "auto" || strategy.direction !== "auto" || strategy.engine !== "auto";
  return <details open={adjusted}>
    <summary>{zh ? "调整识别方式" : "Adjust recognition"}</summary>
    <label>{zh ? "原文语言" : "Document language"} <select value={strategy.language} disabled={disabled}
      onChange={event => onChange({ ...strategy, language: event.target.value })}>
      {unavailable && <option value={strategy.language} disabled>{zh ? "上次的语言不可用，请重新选择" : "Previous language unavailable. Choose a language."}</option>}
      <OcrLanguageOptions languages={languages} zh={zh}/>
    </select></label>
    {strategy.engine !== "auto" && <button type="button" disabled={disabled} onClick={() => onChange({ ...strategy, engine: "auto" })}>
      {zh ? "恢复自动选择识别引擎" : "Choose the OCR engine automatically"}
    </button>}
    <label>{zh ? "排版" : "Layout"} <select value={strategy.layout} disabled={disabled}
      onChange={event => onChange({ ...strategy, layout: event.target.value as DesktopOcrStrategy["layout"] })}>
      <option value="auto">{zh ? "自动判断" : "Detect automatically"}</option>
      <option value="horizontal">{zh ? "横排" : "Horizontal"}</option>
      <option value="vertical">{zh ? "竖排" : "Vertical"}</option>
    </select></label>
    <label>{zh ? "阅读方向" : "Reading direction"} <select value={strategy.direction} disabled={disabled}
      onChange={event => onChange({ ...strategy, direction: event.target.value as DesktopOcrStrategy["direction"] })}>
      <option value="auto">{zh ? "自动判断" : "Detect automatically"}</option>
      <option value="ltr">{zh ? "从左到右" : "Left to right"}</option>
      <option value="rtl">{zh ? "从右到左" : "Right to left"}</option>
      <option value="ttb">{zh ? "从上到下" : "Top to bottom"}</option>
    </select></label>
    {(strategy.scope === "all" || strategy.scope === "missing") && <label>{zh ? "识别范围" : "Pages to scan"} <select value={strategy.scope} disabled={disabled}
      onChange={event => onChange({ ...strategy, scope: event.target.value === "all" ? "all" : "missing" })}>
      <option value="missing">{zh ? "仅补齐缺字页" : "Pages without text"}</option>
      <option value="all">{zh ? "重新识别全书，保留校订" : "Rescan all pages, keeping corrections"}</option>
    </select></label>}
  </details>;
}
