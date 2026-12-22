import type { AiThinkingControl } from "../../backend/src/ai-gateway/contracts.ts";
import type { ModelProtocol } from "../../backend/src/model-providers/contracts.ts";

/**
 * Each provider's best documented setup for a research turn that uses tools (checked 21 November 2026; docs/evidence/provider-presets-20261121.md).
 * DeepSeek uses its own OpenAI-format API, where Core sends every earlier step's reasoning back as DeepSeek documents for thinking with tools
 * (checked live on 21 November). Claude runs Opus 5.5 at high effort. Kimi, Qwen and GLM stay on their OpenAI-format endpoints: their
 * Anthropic-format endpoints lack a model list (Kimi, Qwen) or another key header (GLM).
 */
export const AI_CONNECTION_PRESETS = [
  { id: "deepseek", name: "DeepSeek", protocol: "openai_chat", baseUrl: "https://api.deepseek.com", model: "deepseek-flash", alias: "DeepSeek Flash" },
  { id: "openai", name: "OpenAI", protocol: "openai_chat", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini", alias: "GPT-4o mini" },
  { id: "claude", name: "Claude", protocol: "anthropic_messages", baseUrl: "https://api.anthropic.com", model: "claude-opus-5-5", alias: "Claude Opus 5.5",
    thinkingControl: "thinking_enabled_high" },
  { id: "kimi", name: "Kimi", protocol: "openai_chat", baseUrl: "https://api.moonshot.cn/v1", model: "kimi-k2.6", alias: "Kimi K2.6" },
  { id: "qwen", name: "通义千问 · 中国内地", protocol: "openai_chat", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus", alias: "Qwen Plus" },
  { id: "glm", name: "智谱 GLM", protocol: "openai_chat", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-5.3-flash", alias: "GLM-5.3 Flash" },
] as const satisfies readonly { id: string; name: string; protocol: ModelProtocol; baseUrl: string; model: string; alias: string; thinkingControl?: AiThinkingControl }[];
