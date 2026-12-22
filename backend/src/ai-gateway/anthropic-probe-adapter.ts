import { TextDecoder } from "node:util";
import type { ApprovedAiTarget } from "./contracts.js";
import { AiConnectionError } from "./connection-ports.js";
import { AI_PROBE_OUTPUT_TOKENS, type AiProbeReason, type AiProbeUsage } from "./probe-contracts.js";
import { refusedCapability, type AiProbeAdapter, type AiProbeResult } from "./probe-ports.js";
import { NodeAiHttpsTransport, type AiProbeTransport, type AiProbeStreamTransport } from "./https-transport.js";
import { AI_PROBE_FUNCTION, isAiNonceObject, namesAiProbeCode } from "./probe-wire.js";
import { AiNonceStreamParser } from "./probe-stream-parser.js";
import { hasAiProbeSupportProof, parseAiProbeProof } from "./probe-proof.js";
import { aiProbeCode } from "./probe-media.js";

const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const tokens = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER ? value : null;
const unknownUsage = { inputTokens: null, outputTokens: null } as const;
function temporary(reasonCode: AiProbeReason, usage: AiProbeUsage = unknownUsage): AiProbeResult {
  return { status: "temporary_failure", reasonCode, ...usage };
}

/**
 * The Anthropic Messages form of the same fixed probes (ADR-056 "Anthropic Messages"). Outcomes mean what they mean for
 * compatible profiles: a wrong answer is "unsupported", while empty, refused, cut-off or malformed replies are temporary.
 */
export class AnthropicAiProbeAdapter implements AiProbeAdapter {
  readonly version = "anthropic-messages-probe-v1";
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
    const { capability, nonce } = response.challenge;
    if (capability === "stream" || capability === "embedding" || capability === "reranking"
      || (target.probeCapability !== undefined && target.probeCapability !== capability) || !object(data)) return temporary("provider_response_invalid");
    const usage = object(data.usage) ? { inputTokens: tokens(data.usage.input_tokens), outputTokens: tokens(data.usage.output_tokens) } : unknownUsage;
    if (data.type !== "message" || data.role !== "assistant" || !Array.isArray(data.content) || data.content.length > 16) return temporary("provider_response_invalid", usage);
    if (data.stop_reason === "refusal") return temporary("refused", usage);
    if (data.stop_reason === "max_tokens" || data.stop_reason === null || data.stop_reason === undefined) return temporary("incomplete_output", usage);
    let text = "";
    const calls: Array<Record<string, unknown>> = [];
    for (const block of data.content as unknown[]) {
      if (object(block) && block.type === "text" && typeof block.text === "string") text += block.text;
      else if (object(block) && block.type === "tool_use") calls.push(block);
      // Models that always think return thinking blocks first; they carry no answer.
      else if (!object(block) || (block.type !== "thinking" && block.type !== "redacted_thinking")) return temporary("provider_response_invalid", usage);
    }
    if (Buffer.byteLength(text, "utf8") > 2048 || (usage.outputTokens !== null && usage.outputTokens > AI_PROBE_OUTPUT_TOKENS.thinking)) return temporary("provider_response_invalid", usage);
    if (capability === "tools") return this.tools(data.stop_reason, text, calls, nonce, usage);
    if ((data.stop_reason !== "end_turn" && data.stop_reason !== "stop_sequence") || calls.length) return temporary("provider_response_invalid", usage);
    if (!text.trim()) return temporary("incomplete_output", usage);
    const matches = capability === "chat" ? text === nonce : capability === "json" ? isAiNonceObject(text, nonce) : namesAiProbeCode(text, aiProbeCode(nonce));
    return { status: matches ? "supported" : "unsupported", reasonCode: matches ? null : "probe_mismatch", ...usage };
  }

  /** The tool is offered with `auto`, so a short sentence before the call is normal; the call itself must be the fixed one. */
  private tools(stopReason: unknown, text: string, calls: Array<Record<string, unknown>>, nonce: string, usage: AiProbeUsage): AiProbeResult {
    const proof = parseAiProbeProof({ kind: "tools", fixedCallMatched: false, executed: false })!;
    const failed = (reason: AiProbeReason): AiProbeResult => ({ ...temporary(reason, usage), proof });
    if (stopReason === "end_turn" && calls.length === 0) {
      return text.trim() ? { status: "unsupported", reasonCode: "probe_mismatch", ...usage, proof } : failed("incomplete_output");
    }
    if (stopReason !== "tool_use") return failed("provider_response_invalid");
    if (calls.length === 0) return failed("incomplete_output");
    if (calls.length !== 1) return { status: "unsupported", reasonCode: "probe_mismatch", ...usage, proof };
    const call = calls[0]!;
    if (typeof call.id !== "string" || !call.id || call.id.length > 256 || typeof call.name !== "string" || !object(call.input)) return failed("provider_response_invalid");
    const input = JSON.stringify(call.input);
    if (Buffer.byteLength(input, "utf8") > 2048) return failed("provider_response_invalid");
    const matches = call.name === AI_PROBE_FUNCTION && isAiNonceObject(input, nonce);
    const matchedProof = parseAiProbeProof({ kind: "tools", fixedCallMatched: matches, executed: false })!;
    if (matches && !hasAiProbeSupportProof("tools", matchedProof)) return failed("provider_response_invalid");
    return { status: matches ? "supported" : "unsupported", reasonCode: matches ? null : "probe_mismatch", ...usage, proof: matchedProof };
  }

  private async stream(target: ApprovedAiTarget, secret: string, signal: AbortSignal): Promise<AiProbeResult> {
    const parser = new AiNonceStreamParser("anthropic");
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
