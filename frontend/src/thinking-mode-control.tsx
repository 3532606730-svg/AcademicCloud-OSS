import type { AiThinkingMode } from "../../backend/src/ai-gateway/contracts.ts";
import type { ResearchThinkingAvailability, ResearchThinkingAvailabilityStatus } from "../../backend/src/research-agent/contracts.ts";
import { useLanguage } from "./i18n-react.tsx";
import "./thinking-mode-control.css";

export type ThinkingChoice = ResearchThinkingAvailability["mode"];

const EN: Record<AiThinkingMode, string> = { off: "Off", low: "Low", high: "High", max: "Max" };
const ZH: Record<AiThinkingMode, string> = { off: "关闭", low: "低", high: "高", max: "最高" };
const REASONS: Record<Exclude<ResearchThinkingAvailabilityStatus, "ready">, [string, string]> = {
  needs_probe: ["这一档需要先在模型设置里测试一次。", "Test this level once in model settings first."],
  unsupported: ["当前模型不支持这一档。", "This model doesn't support this level."],
  accounting_unavailable: ["当前模型在这里不支持这一档。", "This level isn't available for this model here."],
  approval_required: ["请在模型设置中检查使用许可。", "Check authorization in model settings."],
  budget_exhausted: ["已达到可用额度。", "The available allowance has been used up."],
};

export function ThinkingModeControl({ options, value, disabled, onChange, onSettings, hint }: {
  options: readonly ResearchThinkingAvailability[]; value: ThinkingChoice; disabled?: boolean | undefined;
  onChange: (mode: ThinkingChoice) => void; onSettings?: () => void; hint?: string }) {
  const { language } = useLanguage();
  const zh = language === "zh-CN", text = (cn: string, en: string) => zh ? cn : en;
  const selectedStatus = options.find(({ mode }) => mode === value)?.status;
  return <div className="thinking-mode" role="radiogroup" aria-label={text("深度思考", "Thinking")}>
    <span className="thinking-mode-label" aria-hidden="true">{text("思考强度", "Thinking")}</span>
    {!selectedStatus && <button type="button" role="radio" disabled aria-checked="true" aria-disabled="true" className="is-selected" data-qualified="false">
      {value === null ? text("供应商默认", "Provider default") : (zh ? ZH : EN)[value]}
    </button>}
    {options.map(({ mode, status }) => {
      const key = mode ?? "default", selected = mode === value, ready = status === "ready";
      const canOpenSettings = !!onSettings && (status === "needs_probe" || status === "approval_required");
      return <button key={key} type="button" role="radio" aria-checked={selected} aria-disabled={!ready || !!disabled}
        disabled={!!disabled || (!ready && !canOpenSettings)} data-mode={key} data-status={status} data-qualified={ready}
        className={selected ? "is-selected" : undefined} title={status === "ready" ? undefined : text(...REASONS[status])}
        onClick={() => { if (ready) onChange(mode); else if (canOpenSettings) onSettings(); }}>
        {mode === null ? text("供应商默认", "Provider default") : (zh ? ZH : EN)[mode]}
      </button>;
    })}
    {selectedStatus !== "ready" && options.some(item => item.status === "ready") &&
      <small className="thinking-mode-hint">{text("请另选可用档位后发送。", "Choose an available level before sending.")}</small>}
    {hint && <small className="thinking-mode-hint">{hint}</small>}
    {selectedStatus !== "ready" && <small className="thinking-mode-hint" role="status">
      {selectedStatus ? text(...REASONS[selectedStatus]) : text("无法确认所选模式的可用状态。", "The selected mode's availability could not be verified.")}
    </small>}
  </div>;
}
