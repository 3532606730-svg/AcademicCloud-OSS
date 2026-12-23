import { createHash } from "node:crypto";
import type { AiAgentDialect } from "../ai-gateway/agent-ports.js";
import type { AgentErrorCode, CoreExecutionContext, EvidenceRead, Json, ProviderEvent, ProviderStep, ToolRegistry, ToolResult } from "./contracts.js";
import {freezeSnapshot} from "./contracts.js";

export const RESEARCH_SDK_CODEC_VERSION = "first_party_sdk_core_codec_v1";
export const RESPONSES_CODEC_VERSION = "openai_responses_sdk_core_v1";
export const GEMINI_CODEC_VERSION = "google_gemini_sdk_core_v1";

export class ResearchProviderError extends Error {
  /** `cause` carries the boundary error a codec translates (a transport failure keeps its own identity there for the diagnostic). */
  constructor(readonly code: AgentErrorCode, options?: ErrorOptions) {
    super(code, options);
    this.name = "ResearchProviderError";
  }
}
/** Fixed categories only. Never persist the rejected payload, tool name or SDK message. */
type ResponseFault = "tool_unavailable" | "tool_shape" | "tool_limit" | "duplicate_call" | "reused_call"
  | "model_identity" | "finish" | "usage_missing" | "usage_invalid" | "stream_order" | "sdk_event" | "decode";
class InvalidResponse extends ResearchProviderError {
  constructor(readonly fault: ResponseFault) { super("invalid_provider_output"); }
}
export function invalidResponse(fault: ResponseFault): never { throw new InvalidResponse(fault); }
/**
 * Migration 065's bounded token: what actually failed a paid step. `reason_code` is the product contract and deliberately collapses several
 * causes (run 23: every connection error that was neither a timeout nor a cancellation became `provider_failure`), so the step row keeps
 * this beside it. A codec translates a transport failure into `provider_failure` and keeps the transport error as its cause, so the identity
 * is read through the cause chain instead of being lost at the boundary. Only an error class or a provider status is kept — never a message,
 * body, header or key.
 */
export function providerStepDiagnostic(error: unknown): string {
  if (error instanceof InvalidResponse) return `provider_response_invalid_${error.fault}`;
  if (error && typeof error === "object" && (error as { name?: unknown }).name === "AiConnectionError") return connectionIdentity(error as { code: unknown; httpStatus?: unknown });
  if (error instanceof ResearchProviderError) return error.code === "provider_failure" ? transportIdentity(error) ?? error.code : error.code;
  if (error && typeof error === "object" && "code" in error
    && ["source_changed", "not_found_or_forbidden", "capability_unavailable", "budget_exhausted"].includes(String(error.code))) return String(error.code);
  const transport = transportIdentity(error);
  if (transport !== null) return transport;
  const named = error && typeof error === "object" && "name" in error ? String((error as { name: unknown }).name) : "";
  const status = error && typeof error === "object" && "statusCode" in error ? Number((error as { statusCode: unknown }).statusCode) : Number.NaN;
  if (named === "AI_APICallError") return Number.isSafeInteger(status) && status >= 100 && status <= 599 ? `api_${status}` : "api_call_error";
  const slug = named.toLowerCase().replace(/[^a-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "").slice(0, 48);
  return slug ? `error_${slug}` : "unknown_error";
}
/** Beside a completed step, when the service says that another model id answered than the one requested. */
export const replyModelIdentity = (model: string) =>
  "answered_by_" + (model.toLowerCase().replace(/[^a-z0-9.]+/gu, "_").replace(/^_+|_+$/gu, "").slice(0, 52) || "other");
/** A transport failure carries both its code and, for a provider refusal, the status the provider answered with. */
function connectionIdentity(error: { readonly code: unknown; readonly httpStatus?: unknown; readonly interruptedDeviceResponse?: unknown }): string {
  const code = String(error.code);
  if (code === "connection_failed" && error.interruptedDeviceResponse === true) return "device_response_interrupted";
  const status = Number(error.httpStatus);
  return Number.isSafeInteger(status) && status >= 100 && status <= 599 ? `${code}_${status}` : code;
}
function transportIdentity(error: unknown): string | null {
  for (let current: unknown = error, depth = 0; current && typeof current === "object" && depth < 8; current = (current as { cause?: unknown }).cause, depth++)
    if ((current as { name?: unknown }).name === "AiConnectionError") return connectionIdentity(current as { code: unknown; httpStatus?: unknown });
  return null;
}
export function providerFail(code: AgentErrorCode): never { throw new ResearchProviderError(code); }
/**
 * Technical ceilings only (Owner, 17 November 2026): models run at their native strength. These bound memory and runaway loops; they are
 * set well above what a normal research run needs, and the provider's own context and output limits apply first.
 */
export const MAX_STEP_OUTPUT_TOKENS = 393_216;
export { TOOL_CALL_RECEIPTS } from "./contracts.js";
/** A provider's opaque signature on a thinking block; long thinking carries a long signature. */
export const MAX_THINKING_SIGNATURE = 1_048_576;
/** Marks reasoning a chat-format endpoint returned as reasoning_content (DeepSeek, Kimi, GLM, Qwen): it has no provider signature, is sent
 * back only as reasoning_content on that wire, and never as an Anthropic thinking block. */
export const CHAT_REASONING_SIGNATURE = "chat-reasoning-content";
export const PROVIDER_STEP_LIMITS = { messages: 1024, parts: 256, tools: 128, receipts: 4096, calls: 128,
  inputBytes: 16_777_216, outputBytes: 16_777_216, textChars: 2_000_000, events: 400_000,
  /** One step's thinking text; it is replayed to the provider, never shown as the answer. */
  reasoningChars: 4_000_000,
  /** A step that the model cannot have seen is sent again after a pause. Each attempt is its own ledger row (ADR-067 amendment). */
  attempts: 5 } as const;
export function providerObject(value: unknown, required: readonly string[], optional: readonly string[] = []): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null)) providerFail("invalid_input");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (required.some(key => !Object.hasOwn(descriptors,key)) || Reflect.ownKeys(descriptors).some(key => typeof key !== "string"
    || (!required.includes(key) && !optional.includes(key)) || !Object.hasOwn(descriptors[key]!,"value"))) providerFail("invalid_input");
}
export function providerId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(value)) providerFail("invalid_input");
}
export function providerString(value: unknown, max = 32000, empty = false): asserts value is string {
  if (typeof value !== "string" || (!empty && !value.length) || value.length > max || !value.isWellFormed()
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) providerFail("invalid_input");
}
export function providerInteger(value: unknown, min: number, max: number): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) providerFail("invalid_input");
}
/** Bounded detached JSON. No getters, class instances, sparse arrays or hidden
 * caller authority; this is not a tokenizer or a provenance assertion. */
export function providerJson(value: unknown, limit: number = PROVIDER_STEP_LIMITS.inputBytes): string {
  return canonicalProviderJson(value,limit,0);
}

// The ledger envelope adds one level outside the native request. Apply the
// same depth limit to the request itself as to its checked SDK representation.
// Keep the canonical byte stream, combined node limit and historical digests.
export function providerWireDigest(envelope:{wire:unknown;inputTokenUpperBound:number;tokenBoundRevision:string;
  stream?:boolean;codecVersion:string;systemInstructionId:string;receiptIds:readonly string[]}) {
  return createHash("sha256").update(canonicalProviderJson(envelope,PROVIDER_STEP_LIMITS.inputBytes,-1)).digest("hex");
}

function canonicalProviderJson(value:unknown,limit:number,rootDepth:number) {
  let nodes = 0, budget = 0;
  const charge = (n: number) => { budget += n; if (budget > limit) providerFail("invalid_input"); };
  function visit(v: unknown, depth: number): Json {
    // The byte limit bounds a long conversation. This count only stops a runaway structure.
    if (++nodes > 2_000_000 || depth > 24) providerFail("invalid_input");
    if (v === null || typeof v === "boolean") { charge(5); return v; }
    if (typeof v === "number") { if (!Number.isFinite(v)) providerFail("invalid_input"); charge(String(v).length); return v; }
    if (typeof v === "string") { providerString(v,limit,true); charge(Buffer.byteLength(JSON.stringify(v))); return v; }
    if (Array.isArray(v)) {
      if (Object.getPrototypeOf(v) !== Array.prototype || Reflect.ownKeys(v).length !== v.length + 1) providerFail("invalid_input");
      charge(v.length + 2);
      return Array.from({ length: v.length }, (_,i) => { const d = Object.getOwnPropertyDescriptor(v,String(i));
        if (!d || !Object.hasOwn(d,"value")) providerFail("invalid_input"); return visit(d.value,depth+1); });
    }
    if (!v || typeof v !== "object" || ![Object.prototype,null].includes(Object.getPrototypeOf(v) as object | null)) providerFail("invalid_input");
    const out: Record<string,Json> = Object.create(null) as Record<string,Json>;
    charge(2);
    const ownKeys = Reflect.ownKeys(v); if (ownKeys.some(key=>typeof key !== "string")) providerFail("invalid_input");
    for (const key of (ownKeys as string[]).sort()) {
      if (typeof key !== "string" || !key.length || key.length > 256 || ["__proto__","constructor","prototype"].includes(key)) providerFail("invalid_input");
      const d = Object.getOwnPropertyDescriptor(v,key); if (!d || !Object.hasOwn(d,"value")) providerFail("invalid_input");
      charge(Buffer.byteLength(JSON.stringify(key))+2); out[key] = visit(d.value,depth+1);
    }
    return out;
  }
  const result = JSON.stringify(visit(value,rootDepth));
  if (Buffer.byteLength(result) > limit) providerFail("invalid_input"); return result;
}
export const providerDigest = (value: unknown): string => createHash("sha256").update(providerJson(value)).digest("hex");
export function parseProviderStep(value: unknown): ProviderStep {
  providerObject(value,["envelope","stepId","systemInstructionId","messages","tools","continuationId","maxOutputTokens"]);
  const step = JSON.parse(providerJson(value)) as ProviderStep;
  providerId(step.stepId); providerId(step.systemInstructionId); providerInteger(step.maxOutputTokens,1,MAX_STEP_OUTPUT_TOKENS);
  if (step.continuationId !== null) providerId(step.continuationId);
  if (!Array.isArray(step.messages) || !step.messages.length || step.messages.length > PROVIDER_STEP_LIMITS.messages
    || !Array.isArray(step.tools) || step.tools.length > PROVIDER_STEP_LIMITS.tools) providerFail("invalid_input");
  for (const message of step.messages) {
    providerObject(message,["role","parts"]);
    if (!["user","assistant","tool"].includes(message.role) || !Array.isArray(message.parts) || !message.parts.length || message.parts.length > PROVIDER_STEP_LIMITS.parts) providerFail("invalid_input");
    for (const part of message.parts) {
      if (part.kind === "text") { providerObject(part,["kind","text"]); providerString(part.text,PROVIDER_STEP_LIMITS.textChars,true); if (message.role === "tool") providerFail("invalid_input"); }
      // Signed thinking only belongs to the assistant turn that produced it; its signature is provider-private and replayed verbatim.
      else if (part.kind === "reasoning") { providerObject(part,["kind","text","signature"]); providerString(part.text,PROVIDER_STEP_LIMITS.reasoningChars,true);
        providerString(part.signature,MAX_THINKING_SIGNATURE); if (!part.signature.trim() || message.role !== "assistant") providerFail("invalid_input"); }
      else if (part.kind === "tool_call") { providerObject(part,["kind","callId","name","input"]); providerId(part.callId); providerId(part.name); if (message.role !== "assistant") providerFail("invalid_input"); }
      else if (part.kind === "tool_result") { providerObject(part,["kind","callId","name","result"]); providerId(part.callId); providerId(part.name); if (message.role !== "tool") providerFail("invalid_input"); }
      else providerFail("invalid_input");
    }
  }
  return step;
}
export interface ResearchResolvedToolResult {
  callId: string; name: string; registryVersion: string; toolVersion: string; input: Json; result: ToolResult<Json>;
  /** Current authority removed historical data from this projection. */
  redacted?: true;
}
export interface ResearchProviderAuthority {
  resolveToolResult(context: CoreExecutionContext, call: { callId: string; name: string }): Promise<ResearchResolvedToolResult>;
  /** Implementations reload stored receipt IDs plus actual current Core data. */
  revalidateEvidence(context: CoreExecutionContext, receiptIds: readonly string[]): Promise<EvidenceRead[]>;
}
export interface ResearchPreparedStep {
  nativeBody: string;
  stream: boolean;
  inputTokenUpperBound: number;
  /** Exact model-specific accounting implementation, configured by Core. */
  tokenBoundRevision: string;
  /** Ephemeral serializer/parser association; never part of provider JSON or
   * durable request identity. Release it even when Core replays a saved step. */
  codecRequestId?: string;
}
/** Internal Core resolution. The SDK never receives an outbound target. */
export interface ResearchCodecTarget {
  accountId: string;
  providerId: string;
  providerRevision: number;
  baseUrl: string;
}

export interface ResearchNativeCodecState { callId: string; nativeState: string }

/** No key, arbitrary fetch, URL, egress authority or executable tool callback. */
export interface ResearchProviderCodec {
  readonly version: string;
  readonly dialect: AiAgentDialect;
  readonly modelId: string;
  /** Null until Core has verified this exact model/codec's input accounting,
   * including system/history/tool overhead. A character/byte heuristic shared
   * across arbitrary models is not a qualified upper bound. No fallback. */
  readonly tokenBoundRevision: string | null;
  readonly streaming: boolean;
  readonly resumableNativeState: boolean;
  prepare(step: ProviderStep, systemInstruction: string, nativeState?: readonly ResearchNativeCodecState[]): Promise<ResearchPreparedStep>;
  takeNativeState?(prepared: ResearchPreparedStep): ResearchNativeCodecState | null;
  /** The model that the service says answered. It can differ from the requested id: a dated release, a deployment name or a gateway route. */
  replyModel?(prepared: ResearchPreparedStep): string | null;
  decode(prepared: ResearchPreparedStep, response: ReadableStream<Uint8Array>, signal: AbortSignal, onReasoningStarted?: () => void): AsyncIterable<ProviderEvent>;
  release?(prepared: ResearchPreparedStep): void;
}
const checkedRegistries = new WeakSet<ToolRegistry>();
export function checkedRegistry(value: ToolRegistry): ToolRegistry {
  if (checkedRegistries.has(value)) return value;
  const result = JSON.parse(providerJson(value)) as ToolRegistry;
  providerObject(result,["version","tools"]); providerId(result.version);
  if (!Array.isArray(result.tools) || !result.tools.length || result.tools.length > PROVIDER_STEP_LIMITS.tools) providerFail("invalid_input");
  const names = new Set<string>();
  for (const tool of result.tools) {
    // Tools are written in this repository. Say which one breaks the size agreed with other installations.
    if (typeof tool?.description === "string" && tool.description.length > 4000) throw new Error(`Description of ${tool.name} has ${tool.description.length} characters, at most 4000`);
    providerObject(tool,["name","version","description","inputSchema","outputSchema","effect","requiredPermissions","timeoutMs","maxOutputBytes","replay"]);
    providerId(tool.name); providerId(tool.version); providerString(tool.description,4000); providerInteger(tool.timeoutMs,1,120000); providerInteger(tool.maxOutputBytes,1,262144);
    if (names.has(tool.name) || typeof tool.effect !== "string" || !["read","propose","write"].includes(tool.effect)
      || typeof tool.replay !== "string" || !["reauthorize_read","idempotent_proposal","core_operation_receipt"].includes(tool.replay)
      || !Array.isArray(tool.requiredPermissions) || tool.requiredPermissions.length > 32) providerFail("invalid_input");
    for (const permission of tool.requiredPermissions) providerString(permission,128);
    names.add(tool.name);
  }
  freezeSnapshot(result);
  checkedRegistries.add(result);
  return result;
}
