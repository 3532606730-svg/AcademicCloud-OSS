import { TextDecoder } from "node:util";
import type { ApprovedAiTarget } from "./contracts.js";
import { AiConnectionError } from "./connection-ports.js";
import { AI_PROBE_OUTPUT_TOKENS, type AiProbeUsage, type AiProbeReason } from "./probe-contracts.js";
import { refusedCapability, type AiProbeAdapter, type AiProbeResult } from "./probe-ports.js";
import { NodeAiHttpsTransport, type AiProbeTransport, type AiProbeStreamTransport } from "./https-transport.js";
import { AI_PROBE_FUNCTION, isAiNonceObject, namesAiProbeCode } from "./probe-wire.js";
import { AiNonceStreamParser } from "./probe-stream-parser.js";
import { AI_EMBEDDING_DIMENSIONS, parseAiProbeProof, hasAiProbeSupportProof } from "./probe-proof.js";
import { aiProbeCode, aiRerankProbeInputs } from "./probe-media.js";

const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const tokens = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER ? value : null;
const unknownUsage = { inputTokens: null, outputTokens: null } as const;
function temporary(reasonCode: AiProbeReason, usage: AiProbeUsage = unknownUsage): AiProbeResult {
  return { status: "temporary_failure", reasonCode, ...usage };
}

export class CompatibleAiProbeAdapter implements AiProbeAdapter {
  readonly version = "compatible-probe-v3";
  constructor(private readonly transport: AiProbeTransport & Partial<AiProbeStreamTransport> = new NodeAiHttpsTransport()) {}

  async probe(target: ApprovedAiTarget, secret: string, signal: AbortSignal): Promise<AiProbeResult> {
    if (target.probeCapability === "stream") return this.stream(target, secret, signal);
    let response: Awaited<ReturnType<AiProbeTransport["postProbe"]>>;
    try { response = await this.transport.postProbe(target, secret, signal); }
    catch (error) {
      if (error instanceof AiConnectionError) {
        if (error.code === "connection_cancelled") throw error;
        return refusedCapability(target.probeCapability, error.httpStatus) ?? temporary(error.code);
      }
      return temporary("connection_failed");
    }
    let data: unknown;
    try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(response.body)); }
    catch { return temporary("provider_response_invalid"); }
    if (response.challenge.capability === "stream" || (target.probeCapability !== undefined && target.probeCapability !== response.challenge.capability)) return temporary("provider_response_invalid");
    if (!object(data)) return temporary("provider_response_invalid");
    if (response.challenge.capability === "embedding") return this.embedding(data);
    if (response.challenge.capability === "reranking") return this.reranking(data, response.challenge.nonce);
    const usage = object(data.usage) ? { inputTokens: tokens(data.usage.prompt_tokens), outputTokens: tokens(data.usage.completion_tokens) } : unknownUsage;
    if (data.object !== "chat.completion" || !Array.isArray(data.choices) || data.choices.length !== 1 || !object(data.choices[0])) return temporary("provider_response_invalid", usage);
    const choice = data.choices[0];
    if (choice.index !== 0 || !object(choice.message) || choice.message.role !== "assistant") return temporary("provider_response_invalid", usage);
    const message = choice.message;
    if (message.refusal !== undefined && message.refusal !== null) return temporary(typeof message.refusal === "string" ? "refused" : "provider_response_invalid", usage);
    if (choice.finish_reason === "content_filter") return temporary("refused", usage);
    if (choice.finish_reason === "length" || choice.finish_reason === null) return temporary("incomplete_output", usage);
    if (response.challenge.capability === "tools") return this.tools(choice, message, response.challenge.nonce, usage);
    if (choice.finish_reason !== "stop" || (message.function_call !== undefined && message.function_call !== null)
      || (message.tool_calls !== undefined && message.tool_calls !== null && (!Array.isArray(message.tool_calls) || message.tool_calls.length !== 0))) return temporary("provider_response_invalid", usage);
    if (message.content === null || message.content === undefined || (typeof message.content === "string" && !message.content.trim())) return temporary("incomplete_output", usage);
    if (typeof message.content !== "string" || Buffer.byteLength(message.content, "utf8") > 2048 || (usage.outputTokens !== null && usage.outputTokens > 128)) return temporary("provider_response_invalid", usage);
    const { capability, nonce } = response.challenge;
    const matches = capability === "chat" ? message.content === nonce : capability === "json" ? isAiNonceObject(message.content, nonce)
      : namesAiProbeCode(message.content, aiProbeCode(nonce));
    return { status: matches ? "supported" : "unsupported", reasonCode: matches ? null : "probe_mismatch", ...usage };
  }

  /** Three vectors: identical first/third inputs must agree and the unrelated second must be less similar. */
  private embedding(data: Record<string, unknown>): AiProbeResult {
    const usage = object(data.usage) ? { inputTokens: tokens(data.usage.prompt_tokens ?? data.usage.total_tokens), outputTokens: null } : unknownUsage;
    if (!Array.isArray(data.data) || data.data.length !== 3) return temporary("provider_response_invalid", usage);
    const vectors: number[][] = [];
    for (const item of data.data as unknown[]) {
      if (!object(item) || typeof item.index !== "number" || !Number.isSafeInteger(item.index) || item.index < 0 || item.index > 2
        || vectors[item.index] || !Array.isArray(item.embedding)) return temporary("provider_response_invalid", usage);
      vectors[item.index] = item.embedding as number[];
    }
    const dimensions = vectors[0]!.length;
    if (dimensions < AI_EMBEDDING_DIMENSIONS.min || dimensions > AI_EMBEDDING_DIMENSIONS.max
      || vectors.some((vector) => vector.length !== dimensions || !vector.every((value) => typeof value === "number" && Number.isFinite(value)))) return temporary("provider_response_invalid", usage);
    const norms = vectors.map((vector) => Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)));
    if (norms.some((norm) => !(norm > 0) || !Number.isFinite(norm))) return temporary("provider_response_invalid", usage);
    const cosine = (a: number, b: number) => vectors[a]!.reduce((sum, value, index) => sum + value * vectors[b]![index]!, 0) / (norms[a]! * norms[b]!);
    const same = cosine(0, 2), different = cosine(0, 1);
    const proof = parseAiProbeProof({ kind: "embedding", dimensions, consistent: same >= 0.98, distinct: different <= same - 0.02 })!;
    const supported = hasAiProbeSupportProof("embedding", proof);
    return { status: supported ? "supported" : "unsupported", reasonCode: supported ? null : "probe_mismatch", ...usage, proof };
  }

  /** Accepts the common `results` (Cohere/Jina style) or `data` (Voyage style) list; the relevant passage must rank first alone. */
  private reranking(data: Record<string, unknown>, nonce: string): AiProbeResult {
    const usage = object(data.usage) ? { inputTokens: tokens(data.usage.total_tokens ?? data.usage.prompt_tokens), outputTokens: null } : unknownUsage;
    const list = Array.isArray(data.results) ? data.results as unknown[] : Array.isArray(data.data) ? data.data as unknown[] : null;
    if (!list || list.length < 1 || list.length > 4) return temporary("provider_response_invalid", usage);
    const scores = new Map<number, number>();
    for (const item of list) {
      const score = object(item) ? item.relevance_score ?? item.score : undefined;
      if (!object(item) || typeof item.index !== "number" || !Number.isSafeInteger(item.index) || item.index < 0 || item.index > 3 || scores.has(item.index)
        || typeof score !== "number" || !Number.isFinite(score)) return temporary("provider_response_invalid", usage);
      scores.set(item.index, score);
    }
    const best = Math.max(...scores.values());
    const leaders = [...scores].filter(([, score]) => score === best).map(([index]) => index);
    const topMatched = leaders.length === 1 && leaders[0] === aiRerankProbeInputs(nonce).target;
    const proof = parseAiProbeProof({ kind: "reranking", documents: 4, results: list.length, topMatched })!;
    return { status: topMatched ? "supported" : "unsupported", reasonCode: topMatched ? null : "probe_mismatch", ...usage, proof };
  }

  private tools(choice: Record<string, unknown>, message: Record<string, unknown>, nonce: string, usage: AiProbeUsage): AiProbeResult {
    const proof = parseAiProbeProof({ kind: "tools", fixedCallMatched: false, executed: false })!;
    const failed = (reason: AiProbeReason): AiProbeResult => ({ ...temporary(reason, usage), proof });
    if ((usage.outputTokens !== null && usage.outputTokens > AI_PROBE_OUTPUT_TOKENS.thinking) || (message.content !== null && message.content !== undefined
      && (typeof message.content !== "string" || Buffer.byteLength(message.content, "utf8") > 2048))) return failed("provider_response_invalid");
    if (choice.finish_reason === "stop") {
      if (message.content == null || (typeof message.content === "string" && !message.content.trim())) return failed("incomplete_output");
      return { status: "unsupported", reasonCode: "probe_mismatch", ...usage, proof };
    }
    if (choice.finish_reason !== "tool_calls" || message.function_call != null || !Array.isArray(message.tool_calls)) return failed("provider_response_invalid");
    const calls = message.tool_calls;
    if (calls.length === 0) return failed("incomplete_output");
    if (calls.length !== 1) return { status: "unsupported", reasonCode: "probe_mismatch", ...usage, proof };
    const call: unknown = calls[0];
    if (!object(call) || typeof call.id !== "string" || !call.id || call.id.length > 256 || call.type !== "function" || !object(call.function)
      || typeof call.function.name !== "string" || typeof call.function.arguments !== "string" || Buffer.byteLength(call.function.arguments, "utf8") > 2048) return failed("provider_response_invalid");
    if (!call.function.arguments.trim()) return failed("incomplete_output");
    // OpenAI-compatible assistants may include explanatory content alongside tool calls.
    const matches = call.function.name === AI_PROBE_FUNCTION && isAiNonceObject(call.function.arguments, nonce);
    const matchedProof = parseAiProbeProof({ kind: "tools", fixedCallMatched: matches, executed: false })!;
    if (matches && !hasAiProbeSupportProof("tools", matchedProof)) return failed("provider_response_invalid");
    return { status: matches ? "supported" : "unsupported", reasonCode: matches ? null : "probe_mismatch", ...usage, proof: matchedProof };
  }

  private async stream(target: ApprovedAiTarget, secret: string, signal: AbortSignal): Promise<AiProbeResult> {
    const parser = new AiNonceStreamParser();
    if (!this.transport.streamProbe) return parser.result("connection_failed");
    try { await this.transport.streamProbe(target, secret, signal, parser); }
    catch (error) {
      if (error instanceof AiConnectionError) {
        if (error.code === "connection_cancelled") throw error;
        return refusedCapability("stream", error.httpStatus) ?? parser.result(error.code);
      }
      return parser.result("connection_failed");
    }
    return parser.result();
  }
}
