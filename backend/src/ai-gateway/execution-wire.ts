import { TextDecoder } from "node:util";
import type { AiDialect, AiThinkingControl } from "./contracts.js";
import { AiConnectionError } from "./connection-ports.js";
import { AI_PRESET_LIMITS, type AiRunReason } from "./execution-contracts.js";
import { aiThinkingWireFields } from "./thinking-control.js";

export interface AiExecutionWire {
  readonly kind: "execute_chat";
  readonly method: "POST";
  readonly dialect: AiDialect;
  readonly endpoint: "chat/completions" | "v1/messages";
  readonly body: string;
  readonly stream: boolean;
  readonly maxResponseBytes: number;
  readonly timeLimitMs: number;
  /** Once the response has started; a model may pause between streamed parts. */
  readonly idleLimitMs: number;
}
export const AI_EXECUTION_LIMITS = { inputChars: 8000, outputChars: 65_536, requestBytes: 65_536, timeMs: 120_000, idleMs: 30_000 } as const;
const issued = new WeakSet<object>();
export const isAiExecutionWire = (value: unknown): value is Readonly<AiExecutionWire> => typeof value === "object" && value !== null && issued.has(value);

/** The complete request is built here from fixed parts; callers cannot add fields, tools or other messages. */
export function createAiExecutionWire(input: { dialect?: AiDialect; modelId: string; instruction: string; text: string; maxOutputTokens: number; stream: boolean; maxInputChars?: number; thinkingControl?: AiThinkingControl | null; deepSeekChat?: boolean;
  /** Compatible dialect only: max_tokens is what compatible servers honour; max_completion_tokens is the fallback for servers that refuse it. */
  tokenField?: "max_tokens" | "max_completion_tokens" }): Readonly<AiExecutionWire> {
  const dialect = input.dialect ?? "openai";
  const maxInputChars = input.maxInputChars ?? AI_EXECUTION_LIMITS.inputChars;
  if ((dialect !== "openai" && dialect !== "anthropic")
    || typeof input.modelId !== "string" || !input.modelId.trim() || input.modelId.length > 512 || /[\u0000-\u001f\u007f]/u.test(input.modelId)
    || typeof input.instruction !== "string" || !input.instruction || input.instruction.length > AI_PRESET_LIMITS.instruction
    || !Number.isSafeInteger(maxInputChars) || maxInputChars < 64 || maxInputChars > 16_000
    || typeof input.text !== "string" || !input.text.trim() || input.text.length > maxInputChars || input.text.includes("\u0000")
    || !Number.isSafeInteger(input.maxOutputTokens) || input.maxOutputTokens < 64 || input.maxOutputTokens > 4096 || typeof input.stream !== "boolean") {
    throw new AiConnectionError("egress_denied");
  }
  const thinkingFields = aiThinkingWireFields(dialect, input.thinkingControl, input.deepSeekChat, input.modelId);
  // Anthropic: the instruction is the system prompt and the cap covers any thinking the model does too.
  const body = JSON.stringify(dialect === "anthropic"
    ? { model: input.modelId, max_tokens: input.maxOutputTokens, system: input.instruction, messages: [{ role: "user", content: input.text }], stream: input.stream, ...thinkingFields }
    : { model: input.modelId, messages: [{ role: "system", content: input.instruction }, { role: "user", content: input.text }],
      [input.tokenField === "max_completion_tokens" ? "max_completion_tokens" : "max_tokens"]: input.maxOutputTokens, stream: input.stream, store: false, n: 1,
      ...thinkingFields,
      ...(input.stream ? { stream_options: { include_usage: true } } : {}) });
  if (Buffer.byteLength(body, "utf8") > AI_EXECUTION_LIMITS.requestBytes) throw new AiConnectionError("egress_denied");
  const wire = Object.freeze({ kind: "execute_chat" as const, method: "POST" as const, dialect, endpoint: dialect === "anthropic" ? "v1/messages" as const : "chat/completions" as const,
    body, stream: input.stream, maxResponseBytes: input.stream ? 524_288 : 262_144, timeLimitMs: AI_EXECUTION_LIMITS.timeMs, idleLimitMs: AI_EXECUTION_LIMITS.idleMs });
  issued.add(wire);
  return wire;
}

export interface AiExecutionUsage { inputTokens: number | null; outputTokens: number | null }
export type AiExecutionOutcome =
  | { ok: true; text: string; finish: "stop" | "length"; usage: AiExecutionUsage }
  | { ok: false; reason: AiRunReason; usage: AiExecutionUsage };

const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const tokens = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER ? value : null;
const usageOf = (value: unknown): AiExecutionUsage => object(value) ? { inputTokens: tokens(value.prompt_tokens), outputTokens: tokens(value.completion_tokens) } : { inputTokens: null, outputTokens: null };
const anthropicUsage = (value: unknown): AiExecutionUsage => object(value) ? { inputTokens: tokens(value.input_tokens), outputTokens: tokens(value.output_tokens) } : { inputTokens: null, outputTokens: null };
/** `end_turn`/`stop_sequence` finish normally; running out of tokens or context is a cut-off reply. */
export const anthropicFinish = (reason: unknown): "stop" | "length" | null => reason === "end_turn" || reason === "stop_sequence" ? "stop"
  : reason === "max_tokens" || reason === "model_context_window_exceeded" ? "length" : null;
/** An `error` event inside an Anthropic stream, by its documented error type. */
export const anthropicStreamError = (error: unknown): "provider_rate_limited" | "provider_unavailable" | "provider_auth_failed" | "provider_response_invalid" => {
  const type = object(error) ? error.type : undefined;
  return type === "rate_limit_error" ? "provider_rate_limited" : type === "overloaded_error" || type === "api_error" ? "provider_unavailable"
    : type === "authentication_error" || type === "permission_error" || type === "billing_error" ? "provider_auth_failed" : "provider_response_invalid";
};

/** One non-streamed chat completion. Reasoning fields are ignored; tool calls are not expected and fail the run. */
export function parseAiChatCompletion(body: Buffer): AiExecutionOutcome {
  let data: unknown;
  try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); }
  catch { return { ok: false, reason: "provider_response_invalid", usage: usageOf(null) }; }
  const usage = object(data) ? usageOf(data.usage) : usageOf(null);
  if (!object(data) || !Array.isArray(data.choices) || data.choices.length < 1 || !object(data.choices[0])) return { ok: false, reason: "provider_response_invalid", usage };
  const choice = data.choices[0];
  if (!object(choice.message)) return { ok: false, reason: "provider_response_invalid", usage };
  const message = choice.message;
  if (typeof message.refusal === "string" && message.refusal) return { ok: false, reason: "refused", usage };
  if (choice.finish_reason === "content_filter") return { ok: false, reason: "refused", usage };
  if (Array.isArray(message.tool_calls) && message.tool_calls.length) return { ok: false, reason: "provider_response_invalid", usage };
  if (typeof message.content !== "string" || !message.content.trim()) return { ok: false, reason: "incomplete_output", usage };
  if (message.content.length > AI_EXECUTION_LIMITS.outputChars) return { ok: false, reason: "provider_response_invalid", usage };
  if (choice.finish_reason !== "stop" && choice.finish_reason !== "length") return { ok: false, reason: choice.finish_reason == null ? "incomplete_output" : "provider_response_invalid", usage };
  return { ok: true, text: message.content, finish: choice.finish_reason, usage };
}

/** One non-streamed Anthropic message. Thinking blocks are skipped; a tool call or other block is not expected and fails the run. */
export function parseAnthropicMessage(body: Buffer): AiExecutionOutcome {
  let data: unknown;
  try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); }
  catch { return { ok: false, reason: "provider_response_invalid", usage: anthropicUsage(null) }; }
  const usage = object(data) ? anthropicUsage(data.usage) : anthropicUsage(null);
  if (!object(data) || data.type !== "message" || data.role !== "assistant" || !Array.isArray(data.content)) return { ok: false, reason: "provider_response_invalid", usage };
  if (data.stop_reason === "refusal") return { ok: false, reason: "refused", usage };
  let text = "";
  for (const block of data.content as unknown[]) {
    if (object(block) && block.type === "text" && typeof block.text === "string") text += block.text;
    else if (!object(block) || (block.type !== "thinking" && block.type !== "redacted_thinking")) return { ok: false, reason: "provider_response_invalid", usage };
  }
  if (text.length > AI_EXECUTION_LIMITS.outputChars) return { ok: false, reason: "provider_response_invalid", usage };
  if (!text.trim()) return { ok: false, reason: "incomplete_output", usage };
  const finish = anthropicFinish(data.stop_reason);
  if (!finish) return { ok: false, reason: data.stop_reason == null ? "incomplete_output" : "provider_response_invalid", usage };
  return { ok: true, text, finish, usage };
}

export const parseAiExecutionResponse = (dialect: AiDialect, body: Buffer): AiExecutionOutcome => dialect === "anthropic" ? parseAnthropicMessage(body) : parseAiChatCompletion(body);

/** Bounded live SSE parser for a streamed reply in either dialect; forwards text as it arrives. */
export class AiChatStreamParser {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private line = "";
  private afterCr = false;
  private data: string[] = [];
  private events = 0;
  private text = "";
  private finish: "stop" | "length" | null = null;
  private done = false;
  private anthropicStarted = false;
  private usage: AiExecutionUsage = { inputTokens: null, outputTokens: null };
  private failure: AiRunReason | null = null;
  constructor(private readonly onText: (delta: string) => void, private readonly dialect: AiDialect = "openai") {}

  bytes(chunk: Uint8Array): "continue" | "done" {
    if (this.failure || this.done) return "done";
    try { this.consume(this.decoder.decode(chunk, { stream: true })); }
    catch { this.fail("provider_response_invalid"); }
    return this.failure || this.done ? "done" : "continue";
  }
  end(): void {
    if (this.failure || this.done) return;
    try { this.consume(this.decoder.decode()); if (this.line) { this.consumeLine(); this.line = ""; } if (this.data.length) this.flushEvent(); }
    catch { this.fail("provider_response_invalid"); }
  }
  outcome(reason?: AiRunReason): AiExecutionOutcome {
    const failure = reason ?? this.failure;
    if (failure) return { ok: false, reason: failure, usage: this.usage };
    if (this.dialect === "anthropic" && (!this.anthropicStarted || !this.done)) return { ok: false, reason: "incomplete_output", usage: this.usage };
    // OpenAI-compatible servers may close after the final chunk without `[DONE]`.
    if (!this.finish || !this.text.trim()) return { ok: false, reason: "incomplete_output", usage: this.usage };
    return { ok: true, text: this.text, finish: this.finish, usage: this.usage };
  }
  /** Text received so far, for the receipt's character count after a cancellation or failure. */
  get received(): number { return this.text.length; }

  private fail(reason: AiRunReason): void { this.failure ??= reason; }
  private consume(chunk: string): void {
    for (const char of chunk) {
      if (this.failure || this.done) return;
      if (this.afterCr) { this.afterCr = false; if (char === "\n") continue; }
      if (char === "\r" || char === "\n") { this.consumeLine(); this.line = ""; this.afterCr = char === "\r"; }
      else if ((this.line += char).length > 65_536) this.fail("provider_response_invalid");
    }
  }
  private consumeLine(): void {
    if (this.line === "") { if (this.data.length) this.flushEvent(); return; }
    if (this.line.startsWith(":")) return;
    const colon = this.line.indexOf(":");
    const field = colon === -1 ? this.line : this.line.slice(0, colon);
    let value = colon === -1 ? "" : this.line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") this.data.push(value);
  }
  private append(text: string): void {
    if (this.text.length + text.length > AI_EXECUTION_LIMITS.outputChars) { this.fail("provider_response_invalid"); return; }
    this.text += text;
    this.onText(text);
  }
  private flushEvent(): void {
    const data = this.data.join("\n"); this.data = [];
    if (++this.events > 20_000) { this.fail("provider_response_invalid"); return; }
    if (data === "[DONE]" && this.dialect === "openai") { this.done = true; return; }
    let packet: unknown;
    try { packet = JSON.parse(data); } catch { this.fail("provider_response_invalid"); return; }
    if (!object(packet)) { this.fail("provider_response_invalid"); return; }
    if (this.dialect === "anthropic") { this.anthropicEvent(packet); return; }
    if (object(packet.error)) { this.fail("provider_unavailable"); return; }
    if (object(packet.usage)) this.usage = usageOf(packet.usage);
    if (!Array.isArray(packet.choices) || packet.choices.length === 0) return;
    const choice = packet.choices[0];
    if (!object(choice)) { this.fail("provider_response_invalid"); return; }
    const delta = object(choice.delta) ? choice.delta : {};
    if (typeof delta.refusal === "string" && delta.refusal) { this.fail("refused"); return; }
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) { this.fail("provider_response_invalid"); return; }
    if (typeof delta.content === "string" && delta.content) this.append(delta.content);
    if (choice.finish_reason === "stop" || choice.finish_reason === "length") this.finish = choice.finish_reason;
    else if (choice.finish_reason === "content_filter") this.fail("refused");
    else if (choice.finish_reason != null) this.fail("provider_response_invalid");
  }
  /** Text deltas are forwarded and thinking is skipped; tool use fails the run. Unknown event types are ignored, as Anthropic asks. */
  private anthropicEvent(packet: Record<string, unknown>): void {
    const block = object(packet.content_block) ? packet.content_block : null, delta = object(packet.delta) ? packet.delta : null;
    switch (packet.type) {
      case "message_start":
        if (this.anthropicStarted || !object(packet.message) || packet.message.type !== "message" || packet.message.role !== "assistant") this.fail("provider_response_invalid");
        else { this.anthropicStarted = true; this.usage = anthropicUsage(packet.message.usage); }
        return;
      case "content_block_start":
        if (!this.anthropicStarted || this.finish) { this.fail("provider_response_invalid"); return; }
        if (block?.type === "text" && typeof block.text === "string") { if (block.text) this.append(block.text); }
        else if (block?.type !== "thinking" && block?.type !== "redacted_thinking") this.fail("provider_response_invalid");
        return;
      case "content_block_delta":
        if (!this.anthropicStarted || this.finish) { this.fail("provider_response_invalid"); return; }
        if (delta?.type === "text_delta" && typeof delta.text === "string") { if (delta.text) this.append(delta.text); }
        else if (delta?.type !== "thinking_delta" && delta?.type !== "signature_delta") this.fail("provider_response_invalid");
        return;
      case "content_block_stop":
        if (!this.anthropicStarted || this.finish) this.fail("provider_response_invalid");
        return;
      case "message_delta": {
        if (!this.anthropicStarted || this.finish) { this.fail("provider_response_invalid"); return; }
        // Output tokens arrive here; input tokens only in message_start.
        if (object(packet.usage)) this.usage = { inputTokens: this.usage.inputTokens, outputTokens: tokens(packet.usage.output_tokens) };
        if (delta?.stop_reason == null) return;
        if (delta.stop_reason === "refusal") { this.fail("refused"); return; }
        const finish = anthropicFinish(delta.stop_reason);
        if (finish) this.finish = finish; else this.fail("provider_response_invalid");
        return;
      }
      case "message_stop":
        if (!this.anthropicStarted) this.fail("provider_response_invalid");
        else if (!this.finish) this.fail("incomplete_output");
        else this.done = true;
        return;
      case "error": this.fail(anthropicStreamError(packet.error)); return;
    }
  }
}
