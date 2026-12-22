import { AI_LOCAL_ENDPOINTS } from "../ai-gateway/profile-policy.js";
import type { ModelProviderView, ProviderModelView } from "./contracts.js";

export interface DeviceModelPricing {
  inputMicrosPerMillion: number;
  outputMicrosPerMillion: number;
  source: string | null;
  maxInputTokensPerRequest?: number;
}

// Official, text/function-only contracts. OpenAI requests explicitly select standard service.
// The Luna input ceiling includes long-context 12h cache writes; generated reasoning is included in the output cap.
// https://developers.openai.com/api/docs/pricing and the linked model pages, checked 2026-12-07.
export const OPENAI_DEVICE_MODELS = [
  { ids: ["gpt-5.6-luna"], chat: "reasoning", inputLimit: 922_000, input: 1_000_000, output: 1_800_000 },
  { ids: ["gpt-4o-mini", "gpt-4o-mini-2024-07-18"], chat: "text", inputLimit: 128_000, input: 150_000, output: 600_000 },
] as const;
export const OPENAI_DEVICE_ENDPOINTS = ["https://api.openai.com/v1"] as const;
export const DEEPSEEK_DEVICE_MODELS = [
  { id: "deepseek-flash", input: 300_000, output: 1_200_000 },
  { id: "deepseek-v4-pro", input: 1_320_000, output: 3_960_000 },
] as const;
export const DEEPSEEK_CHAT_ENDPOINTS = ["https://api.deepseek.com", "https://api.deepseek.com/v1"] as const;
export const DEEPSEEK_ANTHROPIC_ENDPOINT = "https://api.deepseek.com/anthropic";

export function openAiDeviceModel(baseUrl: string, modelId: string) {
  return OPENAI_DEVICE_ENDPOINTS.some(endpoint => endpoint === baseUrl)
    ? OPENAI_DEVICE_MODELS.find(model => model.ids.some(id => id === modelId)) : undefined;
}

function microRate(amount: string | null): number {
  if (!amount) return 0;
  const [whole, fraction = ""] = amount.split(".");
  return Number(whole) * 1_000_000 + Number(fraction.slice(0, 6).padEnd(6, "0")) + Number(/[1-9]/u.test(fraction.slice(6)));
}

export function deviceModelPricing(provider: ModelProviderView | undefined, model: ProviderModelView): DeviceModelPricing | null {
  if (!provider || !model.effectiveEnabled || model.capabilities.chat === "disabled") return null;
  if (provider.execution === "member_device") {
    return provider.protocol === "openai_chat" && provider.credentialStatus !== "configured" && AI_LOCAL_ENDPOINTS.some(url => url === provider.baseUrl)
      ? {inputMicrosPerMillion: 0, outputMicrosPerMillion: 0, source: null} : null;
  }
  if (provider.credentialStatus !== "configured" || (model.price && model.price.currency !== "USD")) return null;
  const openAi = provider.protocol === "openai_chat" && openAiDeviceModel(provider.baseUrl, model.remoteModelId);
  const deepSeek = ((provider.protocol === "openai_chat" && DEEPSEEK_CHAT_ENDPOINTS.some(url => url === provider.baseUrl))
    || (provider.protocol === "anthropic_messages" && provider.baseUrl === DEEPSEEK_ANTHROPIC_ENDPOINT))
    && DEEPSEEK_DEVICE_MODELS.find(entry => entry.id === model.remoteModelId);
  const tariff = openAi || deepSeek;
  if (!tariff) return null;
  return {inputMicrosPerMillion: Math.max(tariff.input, microRate(model.price?.inputPerMillion ?? null)),
    outputMicrosPerMillion: Math.max(tariff.output, microRate(model.price?.outputPerMillion ?? null)),
    // DeepSeek publishes 1M. The larger binary interpretation bounds either meaning.
    maxInputTokensPerRequest: openAi ? openAi.inputLimit : 1_048_576,
    source: openAi ? "https://developers.openai.com/api/docs/pricing" : "https://api-docs.deepseek.com/quick_start/pricing/"};
}
