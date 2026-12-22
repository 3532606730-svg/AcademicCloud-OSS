import { TextDecoder } from "node:util";
import type { AiDialect } from "./contracts.js";
import type { AiProbeChallenge, AiProbeResult } from "./probe-ports.js";
import { AI_PROBE_OUTPUT_TOKENS, type AiProbeProof, type AiProbeReason, type AiProbeUsage } from "./probe-contracts.js";
import { hasAiProbeSupportProof, parseAiProbeProof } from "./probe-proof.js";
import type { AiProbeStreamSink } from "./https-transport.js";
import { anthropicStreamError } from "./execution-wire.js";

const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const tokens = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER ? value : null;

/** A bounded live SSE state machine. Arrival batches are socket data callbacks, not parsed frame counts. */
export class AiNonceStreamParser implements AiProbeStreamSink {
  constructor(private readonly dialect: AiDialect = "openai") {}
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private challenge: Readonly<AiProbeChallenge> | null = null;
  private batch = 0;
  private totalBytes = 0;
  private line = "";
  private lineBytes = 0;
  private frameBytes = 0;
  private afterCr = false;
  private data: string[] = [];
  private eventName = "";
  private eventCount = 0;
  private streamId: string | null = null;
  private model: string | null = null;
  private assistant = false;
  private text = "";
  private textBytes = 0;
  private deltaEventCount = 0;
  private deltaArrivalBatches = 0;
  private firstContentBatch: number | null = null;
  private lastContentBatch: number | null = null;
  private stopBatch: number | null = null;
  private completed = false;
  private usageSeen = false;
  private usage: AiProbeUsage = { inputTokens: null, outputTokens: null };
  private failure: AiProbeReason | null = null;

  start(challenge: Readonly<AiProbeChallenge>): void {
    if (this.challenge || challenge.capability !== "stream") { this.fail("provider_response_invalid"); return; }
    this.challenge = challenge;
  }

  bytes(chunk: Uint8Array): "continue" | "done" {
    if (this.failure || this.completed) return "done";
    if (!this.challenge) { this.fail("provider_response_invalid"); return "done"; }
    this.batch++; this.totalBytes += chunk.byteLength;
    if (this.totalBytes > 32 * 1024) { this.fail("provider_response_invalid"); return "done"; }
    try { this.consume(this.decoder.decode(chunk, { stream: true })); }
    catch { this.fail("provider_response_invalid"); }
    return this.failure || this.completed ? "done" : "continue";
  }

  end(): void {
    if (this.failure || this.completed) return;
    try { this.consume(this.decoder.decode()); }
    catch { this.fail("incomplete_output"); }
    if (!this.failure && !this.completed) this.fail("incomplete_output");
  }

  result(reason?: AiProbeReason): AiProbeResult {
    const earlyContent = this.firstContentBatch !== null && this.stopBatch !== null && this.firstContentBatch < this.stopBatch;
    const proof = parseAiProbeProof({ kind: "stream", deltaEventCount: this.deltaEventCount, deltaArrivalBatches: this.deltaArrivalBatches,
      earlyContent, completed: this.completed }) as Extract<AiProbeProof, { kind: "stream" }>;
    const failure = reason ?? this.failure;
    if (failure) return { status: "temporary_failure", reasonCode: failure, ...this.usage, proof };
    if (!this.completed) return { status: "temporary_failure", reasonCode: "incomplete_output", ...this.usage, proof };
    if (!hasAiProbeSupportProof("stream", proof)) return { status: "temporary_failure", reasonCode: "stream_not_observed", ...this.usage, proof };
    const matches = this.text === this.challenge?.nonce;
    return { status: matches ? "supported" : "unsupported", reasonCode: matches ? null : "probe_mismatch", ...this.usage, proof };
  }

  private fail(reason: AiProbeReason): void { this.failure ??= reason; }

  private consume(text: string): void {
    for (const char of text) {
      if (this.failure || this.completed) return;
      if (this.afterCr) { this.afterCr = false; if (char === "\n") continue; }
      if (char === "\r" || char === "\n") {
        this.consumeLine(); this.line = ""; this.lineBytes = 0; this.afterCr = char === "\r";
      } else {
        this.line += char; this.lineBytes += Buffer.byteLength(char, "utf8");
        if (this.lineBytes > 8192) this.fail("provider_response_invalid");
      }
    }
  }

  private consumeLine(): void {
    this.frameBytes += this.lineBytes + 1;
    if (this.frameBytes > 8192) { this.fail("provider_response_invalid"); return; }
    if (this.line === "") {
      if (this.data.length) this.consumeEvent(this.data.join("\n"));
      this.data = []; this.eventName = ""; this.frameBytes = 0; return;
    }
    if (this.line.startsWith(":")) return;
    const colon = this.line.indexOf(":");
    const field = colon === -1 ? this.line : this.line.slice(0, colon);
    let value = colon === -1 ? "" : this.line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      if (this.data.length >= 256) { this.fail("provider_response_invalid"); return; }
      this.data.push(value);
    } else if (field === "event") this.eventName = value;
  }

  private consumeEvent(data: string): void {
    if (this.dialect === "anthropic") { this.anthropicEvent(data); return; }
    if (++this.eventCount > 256 || (this.eventName && this.eventName !== "message")) { this.fail("provider_response_invalid"); return; }
    if (data === "[DONE]") {
      if (this.stopBatch === null || !this.text.trim()) { this.fail("incomplete_output"); return; }
      if (!this.assistant) { this.fail("provider_response_invalid"); return; }
      this.completed = true; return;
    }
    let packet: unknown;
    try { packet = JSON.parse(data); } catch { this.fail("provider_response_invalid"); return; }
    if (!object(packet) || packet.object !== "chat.completion.chunk" || typeof packet.id !== "string" || !packet.id || packet.id.length > 256
      || !Array.isArray(packet.choices)) { this.fail("provider_response_invalid"); return; }
    if (this.streamId !== null && this.streamId !== packet.id) { this.fail("provider_response_invalid"); return; }
    this.streamId = packet.id;
    if (packet.model !== undefined) {
      if (typeof packet.model !== "string" || !packet.model || packet.model.length > 512 || (this.model !== null && this.model !== packet.model)) { this.fail("provider_response_invalid"); return; }
      this.model = packet.model;
    }
    if (packet.choices.length === 0) {
      if (this.stopBatch === null || this.usageSeen || !object(packet.usage)) { this.fail("provider_response_invalid"); return; }
      this.usageSeen = true;
      this.usage = { inputTokens: tokens(packet.usage.prompt_tokens), outputTokens: tokens(packet.usage.completion_tokens) };
      if (this.usage.outputTokens !== null && this.usage.outputTokens > AI_PROBE_OUTPUT_TOKENS.thinking) this.fail("provider_response_invalid");
      return;
    }
    if (this.stopBatch !== null || packet.choices.length !== 1 || !object(packet.choices[0])) { this.fail("provider_response_invalid"); return; }
    if (packet.usage !== undefined && packet.usage !== null) {
      // Usage may also ride on the chunk that carries finish_reason (DeepSeek's documented stream), never on an earlier one, and only once.
      const finishing = packet.choices[0].finish_reason;
      if (object(packet.usage)) this.usage = { inputTokens: tokens(packet.usage.prompt_tokens), outputTokens: tokens(packet.usage.completion_tokens) };
      if (!object(packet.usage) || finishing === null || finishing === undefined || this.usageSeen) { this.fail("provider_response_invalid"); return; }
      this.usageSeen = true;
      if (this.usage.outputTokens !== null && this.usage.outputTokens > AI_PROBE_OUTPUT_TOKENS.thinking) { this.fail("provider_response_invalid"); return; }
    }
    const choice = packet.choices[0];
    if (choice.index !== 0 || !object(choice.delta)) { this.fail("provider_response_invalid"); return; }
    const delta = choice.delta;
    if (delta.role !== undefined) {
      if (delta.role !== "assistant") { this.fail("provider_response_invalid"); return; }
      this.assistant = true;
    }
    if (delta.refusal !== undefined && delta.refusal !== null) { this.fail(typeof delta.refusal === "string" ? "refused" : "provider_response_invalid"); return; }
    if ((delta.function_call !== undefined && delta.function_call !== null)
      || (delta.tool_calls !== undefined && delta.tool_calls !== null && (!Array.isArray(delta.tool_calls) || delta.tool_calls.length > 0))) { this.fail("provider_response_invalid"); return; }
    if (delta.content !== undefined && delta.content !== null) {
      if (typeof delta.content !== "string") { this.fail("provider_response_invalid"); return; }
      if (delta.content) { this.content(delta.content); if (this.failure) return; }
    }
    if (choice.finish_reason === "stop") this.stopBatch = this.batch;
    else if (choice.finish_reason === "length") this.fail("incomplete_output");
    else if (choice.finish_reason === "content_filter") this.fail("refused");
    else if (choice.finish_reason !== null && choice.finish_reason !== undefined) this.fail("provider_response_invalid");
  }

  private content(text: string): void {
    this.textBytes += Buffer.byteLength(text, "utf8");
    if (this.textBytes > 2048) { this.fail("provider_response_invalid"); return; }
    this.text += text; this.deltaEventCount++;
    this.firstContentBatch ??= this.batch;
    if (this.lastContentBatch !== this.batch) this.deltaArrivalBatches++;
    this.lastContentBatch = this.batch;
  }

  /**
   * Anthropic Messages events: message_start first, text deltas, then message_delta carrying the stop reason and message_stop.
   * Thinking is skipped (it counts toward the requested ceiling); unknown event types are ignored, as Anthropic asks.
   */
  private anthropicEvent(data: string): void {
    // Ping and thinking events add frames that carry no text, so the frame budget is larger than for the OpenAI form.
    if (++this.eventCount > 512) { this.fail("provider_response_invalid"); return; }
    let packet: unknown;
    try { packet = JSON.parse(data); } catch { this.fail("provider_response_invalid"); return; }
    if (!object(packet) || typeof packet.type !== "string" || (this.eventName && this.eventName !== packet.type)) { this.fail("provider_response_invalid"); return; }
    if (packet.type === "error") { this.fail(anthropicStreamError(packet.error)); return; }
    if (packet.type === "ping") return;
    if (packet.type === "message_start") {
      const message = packet.message;
      if (this.assistant || !object(message) || message.type !== "message" || message.role !== "assistant" || typeof message.id !== "string"
        || !message.id || message.id.length > 256 || (message.model !== undefined && (typeof message.model !== "string" || message.model.length > 512))) { this.fail("provider_response_invalid"); return; }
      this.assistant = true; this.streamId = message.id;
      if (object(message.usage)) this.usage = { inputTokens: tokens(message.usage.input_tokens), outputTokens: null };
      return;
    }
    // Forward-compatible event types carry no authority over message framing or content.
    if (!["content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"].includes(packet.type)) return;
    if (!this.assistant || (this.stopBatch !== null && packet.type !== "message_stop")) { this.fail("provider_response_invalid"); return; }
    const block = object(packet.content_block) ? packet.content_block : null, delta = object(packet.delta) ? packet.delta : null;
    switch (packet.type) {
      case "content_block_start":
        if (block?.type === "text" && typeof block.text === "string") { if (block.text) this.content(block.text); }
        else if (block?.type !== "thinking" && block?.type !== "redacted_thinking") this.fail("provider_response_invalid");
        return;
      case "content_block_delta":
        if (delta?.type === "text_delta" && typeof delta.text === "string") { if (delta.text) this.content(delta.text); }
        else if (delta?.type !== "thinking_delta" && delta?.type !== "signature_delta") this.fail("provider_response_invalid");
        return;
      case "content_block_stop": return;
      case "message_delta":
        if (object(packet.usage)) {
          this.usage = { inputTokens: this.usage.inputTokens, outputTokens: tokens(packet.usage.output_tokens) };
          if (this.usage.outputTokens !== null && this.usage.outputTokens > AI_PROBE_OUTPUT_TOKENS.thinking) { this.fail("provider_response_invalid"); return; }
        }
        if (delta?.stop_reason === "end_turn" || delta?.stop_reason === "stop_sequence") this.stopBatch = this.batch;
        else if (delta?.stop_reason === "max_tokens") this.fail("incomplete_output");
        else if (delta?.stop_reason === "refusal") this.fail("refused");
        else if (delta?.stop_reason != null) this.fail("provider_response_invalid");
        return;
      case "message_stop":
        if (this.stopBatch === null || !this.text.trim()) { this.fail("incomplete_output"); return; }
        this.completed = true; return;
    }
  }
}
