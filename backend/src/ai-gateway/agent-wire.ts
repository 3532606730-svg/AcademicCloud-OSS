import type { AiAgentDialect } from "./agent-ports.js";
import { AiConnectionError, isGeminiModelId } from "./connection-ports.js";
import { aiThinkingEffort, anthropicThinkingSupported, type AiThinkingControl } from "./contracts.js";
import { AI_LOCAL_ENDPOINTS } from "./profile-policy.js";
import { AI_EXECUTION_LIMITS } from "./execution-wire.js";

/**
 * Request bound of one agent step (ADR-065 amendment, AR2). The single-shot execution wire keeps 64 KiB; an agent step carries every
 * advertised tool definition plus the run's history and tool results, so it uses the provider service's
 * existing 256 KiB native-body bound. Response, time and output bounds are unchanged.
 */
/** Technical ceilings for one agent request (Owner, 17 November 2026: native strength). Providers apply their own context limits first. */
export const AI_AGENT_REQUEST_BYTES = 16_777_216;
export const AI_AGENT_LIMITS = { maxOutputTokens: 393_216, streamBytes: 67_108_864, bufferedBytes: 16_777_216,
  messages: 4096, blocksPerMessage: 512, callsPerMessage: 128, tools: 128, signatureChars: 1_048_576, thinkingBytes: 8_388_608 } as const;

/** A separate, bounded transport operation for native tool adapters.
 * Not an HTTP request contract, model permission or executable tool registry.
 * Core must authenticate/lease/budget/reauthorize every step before issuance.
 * Mature provider adapters serialize/parse native messages; this module checks
 * the allowed text/function-tool transport surface and never executes tools.
 */
export interface AiAgentWire {
  readonly kind: "agent_step";
  readonly method: "POST";
  readonly dialect: AiAgentDialect;
  readonly endpoint: "chat/completions" | "v1/messages" | "responses" | `models/${string}:${"generateContent" | "streamGenerateContent?alt=sse"}`;
  readonly body: string;
  readonly stream: boolean;
  readonly maxResponseBytes: number;
  readonly timeLimitMs: number | null;
}
const issued = new WeakSet<object>();
// Structured device requests are never eligible for public Agent egress.
const deviceDecisions = new WeakMap<object,string>();
export function isDeviceDecisionWire(value: unknown, baseUrl: string): value is Readonly<AiAgentWire> {
  return object(value) && deviceDecisions.get(value) === baseUrl;
}
export const isAiAgentWire = (value: unknown): value is Readonly<AiAgentWire> =>
  typeof value === "object" && value !== null && issued.has(value);
const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
function deny(): never { throw new AiConnectionError("egress_denied"); }
function keys(value: unknown, allowed: readonly string[]): asserts value is Record<string, unknown> {
  if (!object(value) || Object.keys(value).some(k => !allowed.includes(k))) deny();
}
const identifier = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(v);
const text = (v: unknown): v is string => typeof v === "string" && !v.includes("\u0000");
function jsonObject(value: unknown, depth = 0): void {
  if (depth > 24) deny();
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") { if (!Number.isFinite(value)) deny(); return; }
  if (Array.isArray(value)) { for (const part of value) jsonObject(part, depth + 1); return; }
  if (!object(value)) deny();
  for (const part of Object.values(value)) jsonObject(part, depth + 1);
}
function argumentsObject(value: unknown): void {
  if (typeof value !== "string") deny();
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { deny(); }
  if (!object(parsed)) deny();
  jsonObject(parsed);
}
function toolArray(value: unknown, expected: number): unknown[] {
  if (value === undefined && expected === 0) return [];
  if (!Array.isArray(value) || value.length !== expected) deny();
  return value;
}

function openAi(body: Record<string, unknown>, allowed: Set<string>): void {
  // For an OpenAI reasoning model, at OpenAI or behind a gateway, the SDK sends the instruction as developer and turns reasoning off when
  // the Chat API requires that for tools.
  const developerInstruction = Array.isArray(body.messages) && object(body.messages[0]) && body.messages[0].role === "developer";
  const sdkToolEffort = developerInstruction && allowed.size > 0 && body.reasoning_effort === "none";
  keys(body, ["model","messages","tools","max_tokens","max_completion_tokens","stream","stream_options",
    ...(sdkToolEffort ? ["reasoning_effort"] : [])]);
  if (body.stream_options !== undefined) {
    keys(body.stream_options, ["include_usage"]);
    if (body.stream !== true || body.stream_options.include_usage !== true) deny();
  }
  const declared = new Set<string>();
  for (const tool of toolArray(body.tools, allowed.size)) {
    keys(tool, ["type","function"]); keys(tool.function, ["name","description","parameters","strict"]);
    const f = tool.function;
    if (tool.type !== "function" || !identifier(f.name) || !allowed.has(f.name) || declared.has(f.name) ||
      !text(f.description) || !object(f.parameters) || f.parameters.type !== "object" ||
      (f.strict !== undefined && typeof f.strict !== "boolean")) deny();
    declared.add(f.name);
  }
  if (!Array.isArray(body.messages) || body.messages.length < 2 || body.messages.length > AI_AGENT_LIMITS.messages) deny();
  const pending = new Set<string>(), seen = new Set<string>();
  for (const [index, message] of body.messages.entries()) {
    keys(message, ["role","content","tool_calls","tool_call_id","reasoning_content"]);
    // An earlier step's own reasoning, sent back to the chat-format endpoint that produced it: DeepSeek, Kimi, GLM and Qwen require it
    // inside a tool loop. It has no signature, so only its size and place are checked.
    if (message.reasoning_content !== undefined && (message.role !== "assistant" || !text(message.reasoning_content) ||
      Buffer.byteLength(message.reasoning_content, "utf8") > AI_AGENT_LIMITS.thinkingBytes)) deny();
    if (message.role === "system" || (developerInstruction && message.role === "developer")) {
      if (index !== 0 || !text(message.content) || !message.content || message.tool_calls !== undefined || message.tool_call_id !== undefined) deny();
    } else if (message.role === "user") {
      if (pending.size || !text(message.content) || message.tool_calls !== undefined || message.tool_call_id !== undefined) deny();
    } else if (message.role === "assistant") {
      if (pending.size || (message.content !== null && !text(message.content)) || message.tool_call_id !== undefined) deny();
      if (message.tool_calls !== undefined) {
        if (!Array.isArray(message.tool_calls) || !message.tool_calls.length || message.tool_calls.length > AI_AGENT_LIMITS.callsPerMessage) deny();
        for (const call of message.tool_calls) {
          keys(call, ["id","type","function"]); keys(call.function, ["name","arguments"]);
          if (!identifier(call.id) || seen.has(call.id) || call.type !== "function" || !identifier(call.function.name) || !allowed.has(call.function.name)) deny();
          argumentsObject(call.function.arguments); seen.add(call.id); pending.add(call.id);
        }
      }
    } else if (message.role === "tool") {
      if (!identifier(message.tool_call_id) || !pending.delete(message.tool_call_id) || !text(message.content) || message.tool_calls !== undefined) deny();
    } else deny();
  }
  const first = body.messages[0]?.role;
  if ((first !== "system" && !(developerInstruction && first === "developer")) || body.messages[1]?.role !== "user" || pending.size) deny();
}

function anthropic(body: Record<string, unknown>, allowed: Set<string>): void {
  keys(body, ["model","system","messages","tools","max_tokens","stream"]);
  if (!text(body.system) || !body.system) deny();
  const declared = new Set<string>();
  for (const tool of toolArray(body.tools, allowed.size)) {
    keys(tool, ["name","description","input_schema","strict"]);
    if (!identifier(tool.name) || !allowed.has(tool.name) || declared.has(tool.name) || !text(tool.description) ||
      !object(tool.input_schema) || tool.input_schema.type !== "object" || (tool.strict !== undefined && typeof tool.strict !== "boolean")) deny();
    declared.add(tool.name);
  }
  if (!Array.isArray(body.messages) || !body.messages.length || body.messages.length > AI_AGENT_LIMITS.messages) deny();
  const pending = new Set<string>(), seen = new Set<string>();
  for (const [index, message] of body.messages.entries()) {
    keys(message, ["role","content"]);
    if (message.role !== "user" && message.role !== "assistant") deny();
    if (index === 0 && message.role !== "user") deny();
    if (text(message.content)) { if (pending.size) deny(); continue; }
    if (!Array.isArray(message.content) || !message.content.length || message.content.length > AI_AGENT_LIMITS.blocksPerMessage) deny();
    if (message.role === "assistant" && pending.size) deny();
    let hadText = false;
    for (const part of message.content) {
      if (!object(part)) deny();
      if (part.type === "text") {
        keys(part, ["type","text"]);
        if (!text(part.text) || pending.size && message.role === "user") deny();
        hadText = true;
      } else if (part.type === "tool_use") {
        keys(part, ["type","id","name","input"]);
        if (message.role !== "assistant" || !identifier(part.id) || seen.has(part.id) || !identifier(part.name) || !allowed.has(part.name) || !object(part.input)) deny();
        seen.add(part.id); pending.add(part.id);
      } else if (part.type === "thinking") {
        // A signed thinking block replayed to the same Anthropic-format model: the provider's own signature is the only proof.
        keys(part, ["type","thinking","signature"]);
        if (message.role !== "assistant" || typeof part.thinking !== "string" || typeof part.signature !== "string" ||
          !part.signature.trim() || part.signature.length > AI_AGENT_LIMITS.signatureChars || Buffer.byteLength(part.thinking, "utf8") > AI_AGENT_LIMITS.thinkingBytes) deny();
        hadText = true;
      } else if (part.type === "tool_result") {
        keys(part, ["type","tool_use_id","content","is_error"]);
        if (message.role !== "user" || hadText || !identifier(part.tool_use_id) || !pending.delete(part.tool_use_id) || !text(part.content) ||
          part.is_error !== undefined && typeof part.is_error !== "boolean") deny();
      } else deny();
    }
    if (message.role === "user" && pending.size) deny();
  }
  if (pending.size) deny();
}

function responses(body: Record<string, unknown>, allowed: Set<string>): void {
  keys(body, ["model","input","max_output_tokens","parallel_tool_calls","store","include","tools","stream"]);
  if (body.store !== false || body.parallel_tool_calls !== false ||
    (body.include !== undefined && (!Array.isArray(body.include) || body.include.length !== 1 || body.include[0] !== "reasoning.encrypted_content"))) deny();
  declarations(body.tools, allowed, "responses");
  if (!Array.isArray(body.input) || body.input.length < 2 || body.input.length > AI_AGENT_LIMITS.messages * 2) deny();
  const pending = new Set<string>(), seen = new Set<string>();
  for (const [index, item] of body.input.entries()) {
    if (!object(item)) deny();
    if (item.type === "function_call") {
      keys(item, ["type","call_id","name","arguments"]);
      if (index < 2 || !identifier(item.call_id) || seen.has(item.call_id) || !identifier(item.name) || !allowed.has(item.name)) deny();
      argumentsObject(item.arguments);
      seen.add(item.call_id); pending.add(item.call_id);
    } else if (item.type === "function_call_output") {
      keys(item, ["type","call_id","output"]);
      if (!identifier(item.call_id) || !pending.delete(item.call_id)) deny();
      argumentsObject(item.output);
    } else {
      keys(item, ["type","role","content"]);
      if ((item.type !== undefined && item.type !== "message") || pending.size) deny();
      if (index === 0) {
        if ((item.role !== "system" && item.role !== "developer") || !text(item.content) || !item.content) deny();
      } else if (item.role === "user") {
        if (!Array.isArray(item.content) || !item.content.length || item.content.length > AI_AGENT_LIMITS.blocksPerMessage) deny();
        for (const part of item.content) {
          keys(part, ["type","text"]);
          if (part.type !== "input_text" || !text(part.text)) deny();
        }
      } else if (index === 1 || item.role !== "assistant" || !text(item.content)) deny();
    }
  }
  if (pending.size) deny();
}

function declarations(value: unknown, allowed: Set<string>, kind: "responses" | "gemini"): void {
  const seen = new Set<string>();
  for (const tool of toolArray(value, allowed.size)) {
    keys(tool, kind === "responses" ? ["type","name","description","parameters","strict"] : ["name","description","parametersJsonSchema"]);
    const schema = kind === "responses" ? tool.parameters : tool.parametersJsonSchema;
    if (!identifier(tool.name) || !allowed.has(tool.name) || seen.has(tool.name) || !text(tool.description) ||
      !object(schema) || schema.type !== "object" ||
      (kind === "responses" && (tool.type !== "function" || (tool.strict !== undefined && typeof tool.strict !== "boolean")))) deny();
    seen.add(tool.name);
  }
}

function gemini(body: Record<string, unknown>, allowed: Set<string>, maxOutputTokens: number): void {
  keys(body, ["contents","systemInstruction","generationConfig","tools"]);
  keys(body.generationConfig, ["maxOutputTokens"]);
  keys(body.systemInstruction, ["parts"]);
  const systemParts = body.systemInstruction.parts;
  if (body.generationConfig.maxOutputTokens !== maxOutputTokens || !Array.isArray(systemParts) || systemParts.length !== 1) deny();
  keys(systemParts[0], ["text"]);
  if (!text(systemParts[0].text) || !systemParts[0].text) deny();
  for (const group of toolArray(body.tools, allowed.size ? 1 : 0)) {
    keys(group, ["functionDeclarations"]);
    declarations(group.functionDeclarations, allowed, "gemini");
  }
  if (!Array.isArray(body.contents) || !body.contents.length || body.contents.length > AI_AGENT_LIMITS.messages) deny();
  const seen = new Set<string>();
  let pending: { id: string; name: string } | undefined;
  for (const [index, item] of body.contents.entries()) {
    keys(item, ["role","parts"]);
    if ((item.role !== "model" && item.role !== "user") || (index === 0 && item.role !== "user") ||
      !Array.isArray(item.parts) || !item.parts.length || item.parts.length > AI_AGENT_LIMITS.blocksPerMessage) deny();
    if (pending) {
      if (item.role !== "user" || item.parts.length !== 1) deny();
      const part = item.parts[0];
      keys(part, ["functionResponse"]); keys(part.functionResponse, ["id","name","response"]);
      const { id, name, response } = part.functionResponse;
      keys(response, ["name","content"]);
      if (id !== pending.id || name !== pending.name || response.name !== name || !object(response.content)) deny();
      pending = undefined;
      continue;
    }
    for (const part of item.parts) {
      if (!object(part)) deny();
      if (Object.hasOwn(part, "functionCall")) {
        keys(part, ["functionCall","thoughtSignature"]); keys(part.functionCall, ["id","name","args"]);
        const { id, name, args } = part.functionCall, signature = part.thoughtSignature;
        if (item.role !== "model" || pending || !identifier(id) || seen.has(id) || !identifier(name) ||
          !allowed.has(name) || !object(args) || !text(signature) || !signature.trim() || signature.length > AI_AGENT_LIMITS.signatureChars ||
          signature === "skip_thought_signature_validator" || signature === "context_engineering_is_the_way_to_go") deny();
        seen.add(id); pending = { id, name };
      } else {
        keys(part,["text","thoughtSignature"]);
        if (!text(part.text)) deny();
        if (part.thoughtSignature !== undefined && (item.role !== "model" || !text(part.thoughtSignature) ||
          !part.thoughtSignature.trim() || part.thoughtSignature.length > AI_AGENT_LIMITS.signatureChars ||
          part.thoughtSignature === "skip_thought_signature_validator" || part.thoughtSignature === "context_engineering_is_the_way_to_go")) deny();
      }
    }
  }
  if (pending) deny();
}

// The short name is shared with other compatible servers. Only apply the
// llama.cpp template when Core observed its loaded slot for this exact ID.
export const needsDeviceTemplateCheck = (modelId: string) => modelId === "Qwen3.5-4B";

/** SDK serializers may only supply this bounded text/function subset. Signed
 * thinking, multimodal and hosted tools need explicit contracts before enabling.
 * This rejection is a truthful capability boundary, not a silent conversion.
 */
export function createAiAgentWire(input: {
  answerOnly?:boolean;
  dialect: AiAgentDialect; modelId: string; nativeBody: string; stream?: boolean; allowedToolNames: readonly string[];
  maxOutputTokens: number; remainingTimeMs: number | null;
  /** The profile's ADR-056 thinking shape. Core adds it after the SDK body is validated; a serializer can never supply it. */
  thinkingControl?: AiThinkingControl | null;
  /** Supplied by the installed Core for a verified keyless model, never by the SDK serializer. */
  deviceBaseUrl?: string;
  loadedLlamaCpp?: boolean;
  /** Host-selected billing tier for reviewed OpenAI text endpoints. */
  standardOpenAiChat?: "text" | "reasoning" | undefined;
}): Readonly<AiAgentWire> {
  if (!input || !(["openai", "anthropic", "openai_responses", "google_gemini"] as const).includes(input.dialect) ||
    !text(input.modelId) || !input.modelId.trim() || input.modelId.length > 512 || /[\u0000-\u001f\u007f]/u.test(input.modelId) ||
    typeof input.nativeBody !== "string" || Buffer.byteLength(input.nativeBody, "utf8") > AI_AGENT_REQUEST_BYTES ||
    !Number.isSafeInteger(input.maxOutputTokens) || input.maxOutputTokens < 1 || input.maxOutputTokens > AI_AGENT_LIMITS.maxOutputTokens ||
    (input.remainingTimeMs !== null && (!Number.isSafeInteger(input.remainingTimeMs) || input.remainingTimeMs < 1)) ||
    !Array.isArray(input.allowedToolNames) || input.allowedToolNames.length > AI_AGENT_LIMITS.tools ||
    input.allowedToolNames.some(n => !identifier(n)) || new Set(input.allowedToolNames).size !== input.allowedToolNames.length) deny();
  let body: unknown;
  try { body = JSON.parse(input.nativeBody); } catch { deny(); }
  if (!object(body)) deny();
  jsonObject(body);
  const allowed = new Set(input.allowedToolNames);
  let endpoint: AiAgentWire["endpoint"];
  let stream: boolean;
  if (input.dialect === "google_gemini") {
    if (!isGeminiModelId(input.modelId) || typeof input.stream !== "boolean") deny();
    stream = input.stream;
    endpoint = `models/${input.modelId}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
    gemini(body, allowed, input.maxOutputTokens);
  } else {
    if (body.model !== input.modelId || typeof body.stream !== "boolean" ||
      (input.stream !== undefined && input.stream !== body.stream)) deny();
    stream = body.stream;
    if (input.dialect === "openai_responses") {
      if (body.max_output_tokens !== input.maxOutputTokens) deny();
      endpoint = "responses";
      responses(body, allowed);
    } else {
      const cap = body.max_tokens ?? body.max_completion_tokens;
      if (cap !== input.maxOutputTokens || (body.max_tokens !== undefined && body.max_completion_tokens !== undefined)) deny();
      if (input.dialect === "openai") { endpoint = "chat/completions"; openAi(body, allowed); }
      else { endpoint = "v1/messages"; anthropic(body, allowed); }
    }
  }
  // ADR-056's provider-documented shapes. The enabling Anthropic shapes add output_config.effort after the SDK body is validated; a
  // serializer can never supply either field itself (the dialect checks above refuse unknown body keys).
  const thinking = input.thinkingControl ?? null;
  if (input.deviceBaseUrl !== undefined && (input.dialect !== "openai" || input.standardOpenAiChat ||
      !AI_LOCAL_ENDPOINTS.some(url => url === input.deviceBaseUrl))) deny();
  // This llama-server template ignores thinking.type. Keep its own default unless explicitly disabled.
  if (input.deviceBaseUrl && (input.modelId === "Qwen3.5-4B-Q5_K_M" ||
      (input.loadedLlamaCpp === true && needsDeviceTemplateCheck(input.modelId)))) {
    if (thinking === "thinking_disabled") body.chat_template_kwargs = { enable_thinking:false };
    else if (thinking !== null) deny();
  } else if (thinking !== null) {
    if (input.standardOpenAiChat && input.dialect === "openai" && thinking === "thinking_disabled") {
      if (input.standardOpenAiChat === "reasoning") body.reasoning_effort = "none";
    } else if (input.dialect === "openai" && thinking === "thinking_disabled") body.thinking = { type: "disabled" };
    else if (input.dialect === "openai" && thinking === "enable_thinking_false") body.enable_thinking = false;
    else if (input.dialect === "openai" && thinking === "reasoning_effort_minimal") body.reasoning_effort = "minimal";
    else if (input.dialect === "openai" && aiThinkingEffort(thinking) !== null) {
      // DeepSeek's chat-format thinking fields. In a tool loop the codec sends each step's reasoning back as reasoning_content.
      body.thinking = { type: "enabled" }; body.reasoning_effort = aiThinkingEffort(thinking);
    }
    else if (input.dialect === "anthropic" && thinking === "thinking_disabled") {
      if (!anthropicThinkingSupported(input.modelId, thinking)) deny();
      body.thinking = { type: "disabled" };
    } else if (input.dialect === "anthropic" && aiThinkingEffort(thinking) !== null) {
      // Adaptive is Claude 4.6+'s only on-mode (enabled needs a budget that Claude 5 refuses); DeepSeek's Anthropic endpoint reads it as enabled.
      body.thinking = { type: "adaptive" };
      body.output_config = { ...(object(body.output_config) ? body.output_config : {}), effort: aiThinkingEffort(thinking) };
    } else deny();
  }
  // Keep prior calls matched to their validated definitions while requesting a final answer.
  // This field comes from Core progress, never from model-supplied arguments.
  if (input.answerOnly && allowed.size) {
    if (input.dialect==="google_gemini") body.toolConfig={functionCallingConfig:{mode:"NONE"}};
    else body.tool_choice=input.dialect==="anthropic" ? {type:"none"} : "none";
  }
  // Claude caches only what a request marks; the whole growing prefix of a tool loop is marked once at the top level.
  if (input.dialect === "anthropic" && /^claude-/u.test(input.modelId)) body.cache_control = { type: "ephemeral" };
  // Transmit exactly the validated representation. Sending the original JSON
  // would retain duplicate control keys whose provider interpretation may differ.
  if (input.standardOpenAiChat) {
    if (input.dialect !== "openai") deny();
    // OpenAI's own fields. Another service may refuse a request for a field it does not know.
    body.store = false;
    body.service_tier = "default";
    if (body.max_tokens !== undefined) { body.max_completion_tokens = body.max_tokens; delete body.max_tokens; }
  }
  const serialized = JSON.stringify(body);
  if (Buffer.byteLength(serialized, "utf8") > AI_AGENT_REQUEST_BYTES) deny();
  const wire: Readonly<AiAgentWire> = Object.freeze({ kind: "agent_step", method: "POST", dialect: input.dialect,
    endpoint, body: serialized, stream, maxResponseBytes: stream ? AI_AGENT_LIMITS.streamBytes : AI_AGENT_LIMITS.bufferedBytes,
    timeLimitMs: input.remainingTimeMs });
  issued.add(wire);
  return wire;
}

/** Fixed local JSON completion. Only Core supplies the grammar, never a tool or SDK serializer. */
export function createDeviceDecisionWire(input: {
  loadedLlamaCpp?: boolean;
  modelId: string; baseUrl: string; system: string; prompt: string; schema: Record<string,unknown>; imageBase64?: string;
  maxOutputTokens: number; remainingTimeMs: number;
}): Readonly<AiAgentWire> {
  if (!AI_LOCAL_ENDPOINTS.some(url => url === input.baseUrl) || !text(input.system) || !text(input.prompt)
    || !input.prompt.trim() || !object(input.schema) || input.schema.type !== "object" || !object(input.schema.properties)) deny();
  const wire = createAiAgentWire({
    dialect:"openai", modelId:input.modelId, deviceBaseUrl:input.baseUrl, loadedLlamaCpp:input.loadedLlamaCpp === true, allowedToolNames:[],
    maxOutputTokens: input.maxOutputTokens, remainingTimeMs:input.remainingTimeMs, thinkingControl:"thinking_disabled",
    nativeBody:JSON.stringify({model:input.modelId, stream:false,
      max_tokens:input.maxOutputTokens, messages:[{role:"system",content:input.system},{role:"user",content:input.prompt}]}),
  });
  const request = JSON.parse(wire.body);
  if (input.imageBase64 !== undefined) {
    // Only the loopback decision wire may contain one inline raster, never a URL.
    const image = input.imageBase64;
    if (typeof image !== "string" || image.length > 5_592_408) deny();
    const png = Buffer.from(image, "base64");
    if (png.length < 57 || png.length > 4 * 1024 * 1024 || png.toString("base64") !== image ||
        png.subarray(0,16).toString("hex") !== "89504e470d0a1a0a0000000d49484452" ||
        png.subarray(-12).toString("hex") !== "0000000049454e44ae426082") deny();
    const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
    if (!width || !height || width > 8192 || height > 8192 || width * height > 16_000_000) deny();
    request.messages[1].content = [{type:"text",text:input.prompt},
      {type:"image_url",image_url:{url:"data:image/png;base64," + image}}];
  }
  const body = JSON.stringify({...request, temperature:0,
    response_format:{type:"json_schema",json_schema:{name:"ocr_decision",strict:true,schema:input.schema}}}, (key,value) => {
      if (key.startsWith("$")) deny(); // No external schema references.
      return value;
    });
  if (Buffer.byteLength(body) > (input.imageBase64 === undefined ? AI_EXECUTION_LIMITS.requestBytes : AI_AGENT_REQUEST_BYTES)) deny();
  jsonObject(JSON.parse(body));
  const decision = Object.freeze({...wire,body,maxResponseBytes:262_144});
  deviceDecisions.set(decision,input.baseUrl);
  return decision;
}
