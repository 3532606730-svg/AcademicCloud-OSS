import { aiThinkingEffort, anthropicThinkingSupported, type AiDialect, type AiThinkingControl } from "./contracts.js";
import { AiConnectionError } from "./connection-ports.js";

/** Only these saved, provider-documented top-level fields may enter a compatible chat request. */
export function aiThinkingWireFields(dialect: AiDialect, control: AiThinkingControl | null | undefined, deepSeekChat = false, modelId?: string): Record<string, unknown> {
  if (control === undefined || control === null) return {};
  // Anthropic-format endpoints document thinking.type and, when it is enabled, output_config.effort (DeepSeek Harness serialize.ts).
  if (dialect === "anthropic") {
    if (!modelId || !anthropicThinkingSupported(modelId, control)) throw new AiConnectionError("egress_denied");
    if (control === "thinking_disabled") return { thinking: { type: "disabled" } };
    const effort = aiThinkingEffort(control);
    if (effort === null) throw new AiConnectionError("egress_denied");
    return { thinking: { type: /^(?:claude-|deepseek-)/iu.test(modelId) ? "adaptive" : "enabled" }, output_config: { effort } };
  }
  if (dialect !== "openai") throw new AiConnectionError("egress_denied");
  const effort = aiThinkingEffort(control);
  if (deepSeekChat && effort) return { thinking: { type: "enabled" }, reasoning_effort: effort };
  switch (control) {
    case "thinking_disabled": return { thinking: { type: "disabled" } };
    case "enable_thinking_false": return { enable_thinking: false };
    case "reasoning_effort_minimal": return { reasoning_effort: "minimal" };
    default: throw new AiConnectionError("egress_denied");
  }
}
