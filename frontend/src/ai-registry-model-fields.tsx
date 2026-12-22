import type { AiCapability } from "../../backend/src/ai-gateway/contracts.ts";
import type { ProviderModelConfig } from "../../backend/src/model-providers/contracts.ts";
import { useLanguage } from "./i18n-react.tsx";

const capabilities: Record<AiCapability, [string, string]> = {
  chat: ["对话", "Chat"], stream: ["流式输出", "Streaming"], tools: ["工具调用", "Tool calls"], json: ["结构化输出", "Structured output"],
  vision: ["图像输入", "Vision"], pdf: ["PDF 输入", "PDF input"], embedding: ["向量", "Embedding"], reranking: ["重排", "Reranking"],
};

export function AiRegistryModelFields({ config, onChange }: {
  config: ProviderModelConfig; onChange: (patch: Partial<ProviderModelConfig>) => void;
}) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const text = (cn: string, en: string) => zh ? cn : en;
  const price = config.price;
  return <>
    <label>{text("模型 ID", "Model ID")}<input required maxLength={512} value={config.remoteModelId} onChange={event => onChange({ remoteModelId: event.target.value })} /></label>
    <label>{text("显示名称", "Display name")}<input maxLength={120} value={config.alias} onChange={event => onChange({ alias: event.target.value })} placeholder={text("留空时使用模型 ID", "Use model ID if blank")} /></label>
    <details className="ai-settings-wide ai-registry-options">
      <summary>{text("高级设置", "Advanced settings")}</summary>
      <div className="ai-settings-fields">
        <label className="ai-settings-wide">{text("单次输出上限（tokens）", "Output token limit per call")}
          <input type="number" min={64} max={4096} step={1} value={config.maxOutputTokens ?? ""} placeholder={text("使用许可上限", "Use approval limit")}
            onChange={event => onChange({ maxOutputTokens: event.target.value === "" ? null : event.target.valueAsNumber })} />
        </label>
        <p className="ai-settings-wide ai-registry-muted">{text("手动标记支持后，仍需检测实际能力。", "Run a capability test to verify a manual declaration.")}</p>
        {Object.entries(capabilities).map(([key, names]) => {
          const capability = key as AiCapability;
          return <label key={key}>{names[zh ? 0 : 1]}<select value={config.capabilities[capability] ?? "unknown"}
            onChange={event => onChange({ capabilities: { ...config.capabilities, [capability]: event.target.value } })}>
            <option value="unknown">{text("未知", "Unknown")}</option>
            <option value="declared_supported">{text("标记支持", "Declared supported")}</option>
            <option value="disabled">{text("停用", "Disabled")}</option>
          </select></label>;
        })}
        <label className="ai-settings-check ai-settings-wide"><input type="checkbox" checked={price !== null}
          onChange={event => onChange({ price: event.target.checked ? { source: "manual", currency: "USD", inputPerMillion: null, outputPerMillion: null } : null })} />
          {text("记录参考价格（每百万 tokens）", "Record price per million tokens")}
        </label>
        {price && <>
          <label className="ai-settings-wide">{text("币种", "Currency")}<input required maxLength={3} pattern="[A-Z]{3}" value={price.currency}
            onChange={event => onChange({ price: { ...price, currency: event.target.value.toUpperCase() } })} /></label>
          <label>{text("输入价格", "Input price")}<input inputMode="decimal" maxLength={15} value={price.inputPerMillion ?? ""}
            onChange={event => onChange({ price: { ...price, inputPerMillion: event.target.value || null } })} /></label>
          <label>{text("输出价格", "Output price")}<input inputMode="decimal" maxLength={15} value={price.outputPerMillion ?? ""}
            onChange={event => onChange({ price: { ...price, outputPerMillion: event.target.value || null } })} /></label>
        </>}
      </div>
    </details>
  </>;
}
