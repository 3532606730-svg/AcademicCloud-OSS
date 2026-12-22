import { RESEARCH_SDK_CODEC_VERSION } from "./provider-model.js";
import type { ProviderStep } from "./contracts.js";
import type { QualifiedResearchAccountingRule } from "./serving-codecs.js";
import { DEEPSEEK_ANTHROPIC_ENDPOINT, DEEPSEEK_CHAT_ENDPOINTS, DEEPSEEK_DEVICE_MODELS, OPENAI_DEVICE_ENDPOINTS, OPENAI_DEVICE_MODELS } from "../model-providers/device-pricing.js";

/** Revision of the byte-level bound; any change to the formula needs a new revision and new qualification evidence. */
export const BYTE_LEVEL_BPE_BOUND_REVISION = "byte_level_bpe_bound_v1";

/**
 * Input-token upper bound for models whose tokenizer is a byte-level BPE (ADR-067 amendment, AR2). Every token of such a vocabulary
 * encodes at least one UTF-8 byte of the text it covers, so the native request body's bytes bound the tokens of everything the body
 * carries; the JSON framing the provider strips is counted too. The chat template's special tokens and tool-use preamble are not in the
 * body, so a fixed allowance and a per-message and per-tool allowance are added. Provider usage above the reservation fails the step.
 */
export function byteLevelBpeWireBound(nativeBody: string, messages: number, tools: number): number {
  return Buffer.byteLength(nativeBody, "utf8") + 1024 + 16 * (messages + 1 + tools);
}

export function byteLevelBpeInputBound(step: ProviderStep, nativeBody: string): number {
  return Math.min(1_000_000, byteLevelBpeWireBound(nativeBody, step.messages.length, step.tools.length));
}

export const QUALIFIED_SDK_CODEC_VERSION = RESEARCH_SDK_CODEC_VERSION;
// Official tool-accounting rules. The ordinary A–F measurements used Flash on /v1 and /anthropic.
const DEEPSEEK_MODELS = DEEPSEEK_DEVICE_MODELS.map(model => model.id);
const DEEPSEEK_ANTHROPIC = DEEPSEEK_ANTHROPIC_ENDPOINT;
const deepseek = (baseUrl: string, dialect: "openai" | "anthropic", stream: boolean): QualifiedResearchAccountingRule => ({
  baseUrl, dialect, modelIds: DEEPSEEK_MODELS, codecVersion: QUALIFIED_SDK_CODEC_VERSION, stream,
  // The Anthropic endpoint returns signed reasoning by default. The ordinary F runs disabled it explicitly.
  thinkingControls: dialect === "anthropic" ? ["thinking_disabled"]
    : ["provider_default", "thinking_disabled"],
  revision: BYTE_LEVEL_BPE_BOUND_REVISION,
  qualificationId: stream ? "ar2_deepseek_stream_byte_bound_20261107" : "ar2_deepseek_byte_bound_20261106",
  upperBound: byteLevelBpeInputBound,
});

/**
 * Deployment-owned qualified accounting. A rule applies to any account's profile whose saved Base URL is exactly this endpoint, with this
 * dialect and one of these provider-owned model ids; the profile and credential revisions still come from each run's frozen binding.
 * DeepSeek's models use a byte-level BPE tokenizer; its OpenAI-compatible API is documented at both base URLs and its Anthropic-format
 * API under /anthropic. Qualification evidence: docs/evidence/agent-runtime-ar0c-20261106 (reserved bound versus reported usage per step).
 * Stream mode (ADR-072) sends the same request with streaming on: the bound depends only on the request body, so the formula is the
 * same; its own evidence comes from AR0c runs in stream mode. A profile streams only when its stream probe passed.
 * Thinking is a third mode with its own evidence: enabling shapes change the request body and the output accounting, so a thinking profile
 * runs only where a real run recorded the reserved bound against reported usage (ADR-056 part 2). AR0c runs 24–25 measured DeepSeek Flash
 * with High effort on the streamed Anthropic wire. All eight completed steps carried a signed thinking block and stayed within reservation.
 */
export const QUALIFIED_RESEARCH_ACCOUNTING: readonly QualifiedResearchAccountingRule[] = Object.freeze([
  ...([
    ...DEEPSEEK_CHAT_ENDPOINTS.map(url => [url, "openai"] as const), [DEEPSEEK_ANTHROPIC, "anthropic"],
  ] as const).flatMap(([baseUrl, dialect]) => [deepseek(baseUrl, dialect, false), deepseek(baseUrl, dialect, true)]),
  // Two real tool steps per combination. See flash-qualification-20261213.json.
  ...DEEPSEEK_CHAT_ENDPOINTS.flatMap(url => [false,true].flatMap(stream =>
    (["low","high","max"] as const).map((level):QualifiedResearchAccountingRule => ({
      ...deepseek(url,"openai",stream), modelIds:["deepseek-flash"], thinkingControls:[`thinking_enabled_${level}`],
      qualificationId:`flash_chat_${level}_${stream ? "stream" : "buffered"}_20261213`,
    })))),
  // Keep legacy Pro controls separate. Flash needs measured reservations for each explicit Chat effort and stream mode.
  ...DEEPSEEK_CHAT_ENDPOINTS.flatMap(url => [false,true].map((stream): QualifiedResearchAccountingRule => ({
    ...deepseek(url,"openai",stream), modelIds:["deepseek-v4-pro"], thinkingControls:["enable_thinking_false","reasoning_effort_minimal"],
  }))),
  { ...deepseek(DEEPSEEK_ANTHROPIC, "anthropic", true), modelIds: ["deepseek-flash"], thinkingControls: ["thinking_enabled_high"],
    qualificationId: "ar2_deepseek_thinking_stream_20261109" },
  ...OPENAI_DEVICE_ENDPOINTS.flatMap(baseUrl => OPENAI_DEVICE_MODELS.flatMap(model => [false,true].map((stream): QualifiedResearchAccountingRule => ({
    baseUrl, dialect: "openai", modelIds: model.ids, codecVersion: QUALIFIED_SDK_CODEC_VERSION, stream,
    thinkingControls: ["provider_default", "thinking_disabled"], revision: "published_model_input_ceiling_v1",
    qualificationId: "openai_standard_text_20261207", upperBound: () => model.inputLimit,
  })))),
]);
