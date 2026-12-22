import { TextDecoder } from "node:util";
import { AiConnectionError } from "./connection-ports.js";
import { NodeAiHttpsTransport, type AiNativeProbeTransport, type AiProbeStreamSink } from "./https-transport.js";
import type { AiProbeReason, AiProbeUsage } from "./probe-contracts.js";
import { refusedCapability, type AiNativeProbeAdapter, type AiNativeProbeDialect, type AiProbeChallenge,
  type AiProbeResult, type ApprovedAiNativeProbeTarget } from "./probe-ports.js";
import { AI_PROBE_FUNCTION, isAiNonceObject } from "./probe-wire.js";

const VERSION = { openai_responses: "responses-probe-v1", google_gemini: "gemini-probe-v1" } as const;
const MAX_BYTES = 32_768;
const MAX_FRAME_BYTES = 8_192;
const MAX_EVENTS = 256;
const MAX_TEXT_BYTES = 2_048;
const UNKNOWN_USAGE = { inputTokens: null, outputTokens: null } as const;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const identifier = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
const text = (value: unknown, max = MAX_TEXT_BYTES): value is string => typeof value === "string" && value.isWellFormed() && Buffer.byteLength(value) <= max;
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000;
const temporary = (reasonCode: AiProbeReason, usage: AiProbeUsage = UNKNOWN_USAGE): AiProbeResult => ({ status: "temporary_failure", reasonCode, ...usage });
const verdict = (matches: boolean, usage: AiProbeUsage): AiProbeResult => ({
  status: matches ? "supported" : "unsupported", reasonCode: matches ? null : "probe_mismatch", ...usage,
});

class InvalidProbeOutput extends Error {
  constructor(readonly reason: AiProbeReason = "provider_response_invalid") { super(reason); }
}
function invalid(reason?: AiProbeReason): never { throw new InvalidProbeOutput(reason); }

/** The native Gemini args are an embedded object, unlike Responses' argument
 * string. Reject duplicate keys before any last-key-wins parse can prove it. */
function packet(source: string): Record<string, unknown> {
  const value: unknown = JSON.parse(source);
  if (!object(value)) invalid();
  const containers: (Set<string> | null)[] = [];
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (char === "{" || char === "[") {
      containers.push(char === "{" ? new Set() : null);
      if (containers.length > 64) invalid();
    } else if (char === "}" || char === "]") containers.pop();
    else if (char === '"') {
      const start = index++;
      while (source[index] !== '"') { if (source[index] === "\\") index++; index++; }
      let next = index + 1;
      while (/[ \r\n\t]/u.test(source[next] ?? "")) next++;
      if (source[next] === ":") {
        const name = JSON.parse(source.slice(start, index + 1)) as string;
        const keys = containers.at(-1);
        if (!keys || keys.has(name)) invalid();
        keys.add(name);
      }
    }
  }
  return value;
}

function usageOf(dialect: AiNativeProbeDialect, data: Record<string, unknown>): AiProbeUsage | null {
  const value = data[dialect === "openai_responses" ? "usage" : "usageMetadata"];
  if (value == null) return null;
  if (!object(value)) invalid();
  const read = (field: string): number | null => {
    const raw = value[field];
    if (raw == null) return null;
    if (!count(raw)) invalid();
    return raw;
  };
  const responses = dialect === "openai_responses";
  const prompt = read(responses ? "input_tokens" : "promptTokenCount");
  const candidate = read(responses ? "output_tokens" : "candidatesTokenCount");
  const tool = responses ? 0 : read("toolUsePromptTokenCount") ?? 0;
  const thought = responses ? 0 : read("thoughtsTokenCount") ?? 0;
  const total = read(responses ? "total_tokens" : "totalTokenCount");
  const inputTokens = prompt === null ? null : prompt + tool;
  const outputTokens = candidate === null ? null : candidate + thought;
  if (total !== null && inputTokens !== null && outputTokens !== null && inputTokens+outputTokens !== total) invalid();
  return { inputTokens,outputTokens };
}

function reportedModel(value: unknown, expected: string): void {
  if (typeof value !== "string" || value !== expected) invalid();
}
function completeUsage(usage: AiProbeUsage): boolean {
  return usage.inputTokens !== null && usage.inputTokens > 0 && usage.outputTokens !== null && usage.outputTokens > 0;
}

type Output = { text: string; calls: { name: string; matches: boolean }[] };
function responsesPart(value: unknown): string {
  if (!object(value)) invalid();
  if (value.type === "refusal") invalid("refused");
  if (value.type !== "output_text" || !text(value.text) || (value.annotations !== undefined && (!Array.isArray(value.annotations) || value.annotations.length))) invalid();
  return value.text;
}

function responsesMessage(value: Record<string, unknown>): string {
  if (!identifier(value.id) || value.status !== "completed" || value.role !== "assistant" || value.phase != null
    || !Array.isArray(value.content) || value.content.length > 16) invalid();
  return value.content.map(responsesPart).join("");
}

function responsesTerminal(data: Record<string, unknown>, nonce: string, modelId: string): Output {
  if (data.object !== "response" || !identifier(data.id) || data.store !== false) invalid();
  if (data.status === "incomplete") invalid(object(data.incomplete_details) && data.incomplete_details.reason === "content_filter" ? "refused" : "incomplete_output");
  if (["in_progress", "queued"].includes(String(data.status))) invalid("incomplete_output");
  if (data.status !== "completed" || data.error != null || data.incomplete_details != null || !Array.isArray(data.output) || data.output.length > 16) invalid();
  reportedModel(data.model,modelId);
  const output: Output = { text: "", calls: [] };
  const seen = new Set<string>();
  const seenCalls = new Set<string>();
  for (const item of data.output as unknown[]) {
    if (!object(item) || !identifier(item.id) || seen.has(item.id)) invalid();
    seen.add(item.id);
    if (item.type === "message") output.text += responsesMessage(item);
    else if (item.type === "function_call") {
      if (item.status !== "completed" || !identifier(item.call_id) || seenCalls.has(item.call_id) || !identifier(item.name) || !text(item.arguments)
        || Object.keys(item).some(key => !["type", "id", "status", "call_id", "name", "arguments"].includes(key))) invalid();
      seenCalls.add(item.call_id);
      output.calls.push({ name: item.name, matches: isAiNonceObject(item.arguments, nonce) });
    } else invalid();
  }
  if (!text(output.text)) invalid();
  return output;
}

function geminiCandidate(data: Record<string, unknown>): Record<string, unknown> | null {
  if (data.promptFeedback != null) {
    if (!object(data.promptFeedback)) invalid();
    if (data.promptFeedback.blockReason != null) invalid("refused");
  }
  if (data.error != null) invalid();
  if (data.candidates == null) return null;
  if (!Array.isArray(data.candidates) || data.candidates.length > 1) invalid();
  if (!data.candidates.length) return null;
  const candidate: unknown = data.candidates[0];
  if (!object(candidate) || (candidate.index !== undefined && candidate.index !== 0)) invalid();
  if (candidate.continuationToken != null || candidate.finishReason === "CONTINUATION") invalid("incomplete_output");
  if (candidate.finishReason === "MAX_TOKENS") invalid("incomplete_output");
  if (["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII"].includes(String(candidate.finishReason))) invalid("refused");
  if (candidate.finishReason != null && candidate.finishReason !== "STOP") invalid();
  return candidate;
}

function signature(value: unknown): value is string {
  return text(value,16_384) && !!value.trim()
    && !["skip_thought_signature_validator","context_engineering_is_the_way_to_go"].includes(value);
}
function geminiParts(candidate: Record<string, unknown>, nonce: string): Output {
  const result: Output = { text: "", calls: [] };
  if (candidate.content === undefined) return result;
  if (!object(candidate.content) || candidate.content.role !== "model" || !Array.isArray(candidate.content.parts) || candidate.content.parts.length > 16) invalid();
  for (const part of candidate.content.parts as unknown[]) {
    if (!object(part)) invalid();
    if (text(part.text) && Object.keys(part).length === (Object.hasOwn(part,"thoughtSignature") ? 2 : 1)
      && (!Object.hasOwn(part,"thoughtSignature") || signature(part.thoughtSignature))) result.text += part.text;
    else {
      const { functionCall: call, thoughtSignature } = part;
      if (Object.keys(part).length !== 2 || !object(call) || Object.keys(call).length !== 3 || !identifier(call.id) || !identifier(call.name)
        || !object(call.args) || !signature(thoughtSignature)) invalid();
      result.calls.push({ name: call.name, matches: Object.keys(call.args).length === 1 && call.args.nonce === nonce });
    }
  }
  if (!text(result.text)) invalid();
  return result;
}

function plain(dialect: AiNativeProbeDialect, bytes: Buffer, challenge: Readonly<AiProbeChallenge>): AiProbeResult {
  let usage: AiProbeUsage = UNKNOWN_USAGE;
  try {
    if (bytes.byteLength > MAX_BYTES) invalid();
    const data = packet(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    usage = usageOf(dialect, data) ?? usage;
    if (usage.outputTokens !== null && usage.outputTokens > challenge.maxOutputTokens) invalid();
    let output: Output;
    if (dialect === "openai_responses") output = responsesTerminal(data,challenge.nonce,challenge.modelId);
    else {
      const candidate = geminiCandidate(data);
      if (candidate?.finishReason !== "STOP") invalid("incomplete_output");
      reportedModel(data.modelVersion,challenge.modelId);
      output = geminiParts(candidate,challenge.nonce);
    }
    if (!output.calls.length && !output.text.trim()) invalid("incomplete_output");
    if (!completeUsage(usage)) invalid();
    if (challenge.capability === "tools") {
      const call = output.calls[0];
      const matches = output.calls.length === 1 && call?.name === AI_PROBE_FUNCTION && call.matches && !output.text.trim();
      return { ...verdict(matches, usage), proof: { kind: "tools", fixedCallMatched: matches, executed: false } };
    }
    if (output.calls.length) invalid();
    return verdict(output.text === challenge.nonce, usage);
  } catch (error) {
    return temporary(error instanceof InvalidProbeOutput ? error.reason : "provider_response_invalid", usage);
  }
}

class NativeProbeStream implements AiProbeStreamSink {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true,ignoreBOM:true });
  private challenge?: Readonly<AiProbeChallenge>;
  private totalBytes = 0;
  private batch = 0;
  private frameBytes = 0;
  private line = "";
  private afterCr = false;
  private data: string[] = [];
  private eventName = "";
  private eventCount = 0;
  private output = "";
  private deltaEventCount = 0;
  private deltaArrivalBatches = 0;
  private firstDeltaBatch = 0;
  private lastDeltaBatch = 0;
  private terminalBatch = 0;
  private ended = false;
  private failure?: AiProbeReason;
  private usage: AiProbeUsage = UNKNOWN_USAGE;
  private finalUsage = false;
  private responseId?: string;
  private modelVersion?: string;
  private itemId?: string;
  private itemDone = false;
  private partState: "pending" | "open" | "text_done" | "part_done" = "pending";
  private sequence: number | null = null;
  private progress = false;
  private doneMarker = false;

  constructor(private readonly dialect: AiNativeProbeDialect) {}

  start(challenge: Readonly<AiProbeChallenge>): void {
    if (this.challenge || challenge.capability !== "stream" || challenge.maxOutputTokens !== 128) this.failure = "provider_response_invalid";
    else this.challenge = challenge;
  }

  bytes(chunk: Uint8Array): "continue" | "done" {
    if (this.failure || this.ended) return "done";
    if (!this.challenge || (this.totalBytes += chunk.byteLength) > MAX_BYTES) { this.failure = "provider_response_invalid"; return "done"; }
    if (!chunk.byteLength) return "continue";
    this.batch++;
    try { this.consume(this.decoder.decode(chunk, { stream: true })); }
    catch (error) { this.failure = error instanceof InvalidProbeOutput ? error.reason : "provider_response_invalid"; }
    return this.failure ? "done" : "continue";
  }

  end(): void {
    if (this.failure || this.ended) return;
    try {
      this.consume(this.decoder.decode());
      if (this.afterCr) this.finishLine();
      if (this.line || this.data.length || !this.terminalBatch || !this.output.trim()) invalid("incomplete_output");
      if (!this.modelVersion || !this.finalUsage || !completeUsage(this.usage)) invalid();
      this.ended = true;
    } catch (error) { this.failure = error instanceof InvalidProbeOutput ? error.reason : "provider_response_invalid"; }
  }

  result(reason?: AiProbeReason): AiProbeResult {
    const earlyContent = this.firstDeltaBatch > 0 && this.firstDeltaBatch < this.terminalBatch;
    const completed = this.ended && this.terminalBatch > 0;
    const proof = { kind: "stream" as const, deltaEventCount: this.deltaEventCount, deltaArrivalBatches: this.deltaArrivalBatches, earlyContent, completed };
    const failure = reason ?? this.failure ?? (!completed ? "incomplete_output" : undefined);
    if (failure) return { ...temporary(failure, this.usage), proof };
    if (this.deltaArrivalBatches < 2 || !earlyContent) return { ...temporary("stream_not_observed", this.usage), proof };
    return { ...verdict(this.output === this.challenge?.nonce, this.usage), proof };
  }

  private consume(fragment: string): void {
    for (const char of fragment) {
      if (this.afterCr) {
        if (char === "\n") {
          this.chargeFrame(1);
          this.finishLine();
          continue;
        }
        this.finishLine();
      }
      this.chargeFrame(Buffer.byteLength(char));
      if (char === "\r") this.afterCr = true;
      else if (char === "\n") this.finishLine();
      else this.line += char;
    }
  }

  private chargeFrame(bytes: number): void {
    if ((this.frameBytes += bytes) > MAX_FRAME_BYTES) invalid();
  }

  private finishLine(): void {
    this.afterCr = false;
    this.consumeLine();
    this.line = "";
  }

  private consumeLine(): void {
    if (this.line === "") {
      if (this.data.length) this.event(this.data.join("\n"));
      this.data = []; this.eventName = ""; this.frameBytes = 0;
      return;
    }
    if (this.line.startsWith(":")) return;
    const colon = this.line.indexOf(":");
    if (colon < 0) return;
    const name = this.line.slice(0, colon), value = this.line.slice(colon + 1).replace(/^ /u, "");
    if (name === "event") this.eventName = value;
    if (name === "data") this.data.push(value);
  }

  private event(source: string): void {
    if (++this.eventCount > MAX_EVENTS) invalid();
    if (source === "[DONE]" && this.dialect === "openai_responses") {
      if (!this.terminalBatch || this.doneMarker || (this.eventName && this.eventName !== "message")) invalid();
      this.doneMarker = true;
      return;
    }
    const data = packet(source);
    if (this.dialect === "google_gemini") this.gemini(data);
    else this.responses(data);
  }

  private addDelta(value: string): void {
    if (!value) return;
    this.output += value;
    if (!text(this.output) || ++this.deltaEventCount > MAX_EVENTS) invalid();
    this.firstDeltaBatch ||= this.batch;
    if (this.lastDeltaBatch !== this.batch) this.deltaArrivalBatches++;
    this.lastDeltaBatch = this.batch;
  }

  private captureUsage(data: Record<string, unknown>, final: boolean): void {
    const usage = usageOf(this.dialect,data);
    if (!usage) return;
    if (final && this.finalUsage) invalid();
    this.usage = usage;
    if (usage.outputTokens !== null && usage.outputTokens > this.challenge!.maxOutputTokens) invalid();
    if (final) this.finalUsage = true;
  }

  private captureModel(value: unknown): void {
    if (value === undefined) return;
    reportedModel(value,this.challenge!.modelId);
    this.modelVersion = this.challenge!.modelId;
  }

  private gemini(data: Record<string, unknown>): void {
    if (this.eventName && this.eventName !== "message") invalid();
    this.captureModel(data.modelVersion);
    if (data.responseId !== undefined) {
      if (!text(data.responseId, 256) || !data.responseId || (this.responseId && this.responseId !== data.responseId)) invalid();
      this.responseId = data.responseId;
    }
    const candidate = geminiCandidate(data);
    if (this.terminalBatch) {
      if (candidate || this.finalUsage || data.usageMetadata == null) invalid();
      this.captureUsage(data,true);
      return;
    }
    this.captureUsage(data,candidate?.finishReason === "STOP");
    if (!candidate) { if (data.usageMetadata == null) invalid(); return; }
    const result = geminiParts(candidate, this.challenge!.nonce);
    if (result.calls.length) invalid();
    this.addDelta(result.text);
    if (candidate.finishReason === "STOP") this.terminalBatch = this.batch;
  }

  private requireInProgress(data: Record<string,unknown>): void {
    if (data.object !== "response" || data.status !== "in_progress" || data.store !== false || data.error != null
      || data.incomplete_details != null || data.usage != null || !Array.isArray(data.output) || data.output.length !== 0) invalid();
  }

  private responses(data: Record<string, unknown>): void {
    const type = data.type;
    if (this.terminalBatch || typeof type !== "string" || (this.eventName && this.eventName !== "message" && this.eventName !== type)) invalid();
    const sequence = data.sequence_number;
    if (!count(sequence) || (this.sequence === null ? sequence > 1 : sequence !== this.sequence+1)) invalid();
    this.sequence = sequence;
    if (type === "response.refusal.delta" || type === "response.refusal.done") invalid("refused");
    if (type === "response.created") {
      if (this.responseId || !object(data.response) || !identifier(data.response.id)) invalid();
      this.requireInProgress(data.response);
      this.responseId = data.response.id;
      this.captureModel(data.response.model);
      return;
    }
    if (!this.responseId) invalid();
    if (type === "response.in_progress" || type === "response.completed" || type === "response.incomplete" || type === "response.failed") {
      const response = data.response;
      if (!object(response) || response.id !== this.responseId) invalid();
      this.captureModel(response.model);
      if (type === "response.in_progress") {
        if (this.progress || this.itemId) invalid();
        this.requireInProgress(response);
        this.progress = true;
        return;
      }
      this.captureUsage(response,true);
      const result = responsesTerminal(response,this.challenge!.nonce,this.challenge!.modelId);
      if (type !== "response.completed" || !this.itemDone || result.calls.length || result.text !== this.output
        || !Array.isArray(response.output) || response.output.length !== 1 || response.output[0]?.id !== this.itemId) invalid();
      this.terminalBatch = this.batch;
      return;
    }
    if (data.output_index !== 0 || this.itemDone) invalid();
    if (type === "response.output_item.added" || type === "response.output_item.done") {
      const item = data.item;
      if (!object(item) || item.type !== "message" || item.role !== "assistant" || !identifier(item.id)) invalid();
      if (type === "response.output_item.added") {
        if (this.itemId || item.status !== "in_progress" || !Array.isArray(item.content) || item.content.length !== 0) invalid();
        this.itemId = item.id;
      } else {
        if (this.partState !== "part_done" || item.id !== this.itemId || responsesMessage(item) !== this.output) invalid();
        this.itemDone = true;
      }
      return;
    }
    if (!this.itemId || data.item_id !== this.itemId || data.content_index !== 0) invalid();
    if (type === "response.output_text.delta") {
      if (this.partState !== "open" || !text(data.delta)) invalid();
      this.addDelta(data.delta);
    } else if (type === "response.output_text.done") {
      if (this.partState !== "open" || data.text !== this.output) invalid();
      this.partState = "text_done";
    } else if (type === "response.content_part.added") {
      if (this.partState !== "pending" || responsesPart(data.part) !== "") invalid();
      this.partState = "open";
    } else if (type === "response.content_part.done") {
      if (this.partState !== "text_done" || responsesPart(data.part) !== this.output) invalid();
      this.partState = "part_done";
    } else invalid();
  }
}

/** Fixed native probe parser. Only the already-approved Core transport can send
 * an HTTP request. Parsed text, nonces and tool arguments never leave the probe. */
export class NativeAiProbeAdapter implements AiNativeProbeAdapter {
  readonly version: string;
  constructor(private readonly dialect: AiNativeProbeDialect, private readonly transport: AiNativeProbeTransport = new NodeAiHttpsTransport()) {
    this.version = VERSION[dialect];
  }

  async probe(target: ApprovedAiNativeProbeTarget, secret: string, signal: AbortSignal): Promise<AiProbeResult> {
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    const capability = target.probeCapability;
    if (target.dialect !== this.dialect || (capability !== "chat" && capability !== "tools" && capability !== "stream"))
      return temporary("provider_response_invalid");
    const parser = capability === "stream" ? new NativeProbeStream(this.dialect) : undefined;
    try {
      if (parser) {
        await this.transport.streamNativeProbe(target, secret, signal, parser);
        if (signal.aborted) throw new AiConnectionError("connection_cancelled");
        return parser.result();
      }
      const { body, challenge } = await this.transport.postNativeProbe(target, secret, signal);
      if (signal.aborted) throw new AiConnectionError("connection_cancelled");
      if (challenge.capability !== capability || challenge.maxOutputTokens !== 128) return temporary("provider_response_invalid");
      return plain(this.dialect, body, challenge);
    } catch (error) {
      if (error instanceof AiConnectionError) {
        if (error.code === "connection_cancelled") throw error;
        return refusedCapability(capability, error.httpStatus) ?? parser?.result(error.code) ?? temporary(error.code);
      }
      return parser?.result("connection_failed") ?? temporary("connection_failed");
    }
  }
}
