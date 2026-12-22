import type { AiThinkingControl } from "../ai-gateway/contracts.js";
import { openAiDeviceModel, OPENAI_DEVICE_ENDPOINTS } from "../model-providers/device-pricing.js";

const DEEPSEEK = /^https:\/\/api\.deepseek\.com(?:\/|$)/u;
const ZHIPU = /^https:\/\/open\.bigmodel\.cn(?:\/|$)/u;
const MOONSHOT = /^https:\/\/api\.moonshot\.(?:cn|ai)(?:\/|$)/u;

/** Official DeepSeek endpoints, on either wire. Their documented defaults and thinking behaviour apply. */
export const isDeepSeekEndpoint = (baseUrl: string): boolean => DEEPSEEK.test(baseUrl);

type NativeModel = { dialect: string; baseUrl: string; modelId: string };

/** DeepSeek's documented maximum output in every mode (V4: 384K). Its 8K / 64K / 128K figures are only the defaults when max_tokens is omitted. */
export const DEEPSEEK_MAX_OUTPUT_TOKENS = 393_216;
/** Claude 4.6 and later (Fable, Mythos, Opus, Sonnet and Haiku 5.x): 1M window and 128K output. Earlier Claude models: 200K and 32K. */
const CURRENT_CLAUDE = /^claude-(?:fable|mythos|opus-5|sonnet-5|haiku-5|opus-4-[6-9]|sonnet-4-[6-9])/u;
/** GLM-5.2 and GLM-5.3 (with its Flash and FlashX) have a 1M window; GLM-5, 5.1 and the Turbo models 200K. All GLM-5 models write up to 128K. */
const GLM_1M = /^glm-5\.[23]/u;

/** OpenAI's documented output and window per model family. Its chat-latest models keep the smaller ones. */
function openAiLimits(model: NativeModel): { output: number; context: number } | null {
  if (model.dialect !== "openai" || !OPENAI_DEVICE_ENDPOINTS.some(url => url === model.baseUrl)) return null;
  const id = model.modelId;
  if (/chat-latest/u.test(id) || /^(?:gpt-4o|chatgpt-)/u.test(id)) return { output: 16_384, context: 128_000 };
  if (/^gpt-4\.1/u.test(id)) return { output: 32_768, context: 1_000_000 };
  if (/^gpt-[34]/u.test(id)) return { output: 4_096, context: 128_000 };
  if (/^o[1-9]/u.test(id)) return { output: 65_536, context: 200_000 };
  const input = openAiDeviceModel(model.baseUrl, id)?.inputLimit;
  return { output: 128_000, context: input ? input + 128_000 : 400_000 };
}

/**
 * The output a model gets per step at its native strength (Owner, 17 and 18 November 2026): the provider's documented maximum. A value above
 * what a model allows is refused by most providers, so a provider without a published maximum keeps a value every model there accepts.
 */
export function nativeStepOutputTokens(model: NativeModel, _shape: AiThinkingControl | null): number {
  if (isDeepSeekEndpoint(model.baseUrl)) return DEEPSEEK_MAX_OUTPUT_TOKENS;
  if (ZHIPU.test(model.baseUrl) && /^glm-5/u.test(model.modelId)) return 128_000;
  // Kimi asks for at least 16K with thinking on and shows 32K in its own examples; it publishes no higher per-request maximum.
  if (MOONSHOT.test(model.baseUrl)) return 32_768;
  const openAi = openAiLimits(model);
  if (openAi) return openAi.output;
  switch (model.dialect) {
    case "anthropic": return CURRENT_CLAUDE.test(model.modelId) ? 128_000 : 32_000;
    case "google_gemini": return /gemini-(?:2\.5|[3-9])/u.test(model.modelId) ? 65_536 : 8_192;
    case "openai_responses": return 16_384;
    default: return 8_192;
  }
}

/**
 * The provider's context window: input and output of one request must fit in it. DeepSeek documents 1M for its V4 models (read as one
 * million, a little under 2^20, to keep a margin). Elsewhere the provider's documented window, or the smallest window current models on
 * that wire have, so a long turn is shortened early rather than refused.
 */
export function nativeContextTokens(model: NativeModel): number {
  if (isDeepSeekEndpoint(model.baseUrl)) return 1_000_000;
  if (ZHIPU.test(model.baseUrl)) return GLM_1M.test(model.modelId) ? 1_000_000 : /^glm-5/u.test(model.modelId) ? 200_000 : 128_000;
  if (MOONSHOT.test(model.baseUrl)) return 262_144;
  const openAi = openAiLimits(model);
  if (openAi) return openAi.context;
  switch (model.dialect) {
    case "anthropic": return CURRENT_CLAUDE.test(model.modelId) ? 1_000_000 : 200_000;
    case "google_gemini": return /gemini-(?:2\.5|[3-9])/u.test(model.modelId) ? 1_048_576 : 32_768;
    default: return 128_000;
  }
}
