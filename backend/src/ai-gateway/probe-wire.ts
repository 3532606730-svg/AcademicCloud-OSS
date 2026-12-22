import { aiThinkingEnables, type AiDialect } from "./contracts.js";
import { AiConnectionError, isGeminiModelId } from "./connection-ports.js";
import { AI_PROBE_CAPABILITIES, type AiProbeCapability } from "./probe-contracts.js";
import type { AiNativeProbeCapability, AiNativeProbeDialect, AiProbeChallenge } from "./probe-ports.js";
import { aiEmbeddingProbeInputs, aiProbeCode, aiRerankProbeInputs, renderAiProbeCodePdf, renderAiProbeCodePng } from "./probe-media.js";
import { probeAllowance } from "./probe-contracts.js";
import { aiThinkingWireFields } from "./thinking-control.js";

export interface AiProbeWire {
  readonly kind: `probe_${AiProbeCapability}`;
  readonly method: "POST";
  readonly dialect: AiDialect;
  /** Appended to the saved base path; never caller supplied. */
  readonly endpoint: "chat/completions" | "embeddings" | "rerank" | "v1/messages";
  readonly body: string;
  readonly maxResponseBytes: number;
  readonly timeLimitMs: number;
  readonly challenge: Readonly<AiProbeChallenge>;
}
export interface AiNativeProbeWire extends Omit<AiProbeWire, "kind" | "dialect" | "endpoint" | "challenge"> {
  readonly kind: `native_probe_${AiNativeProbeCapability}`;
  readonly dialect: AiNativeProbeDialect;
  readonly endpoint: "responses" | `models/${string}:${"generateContent" | "streamGenerateContent?alt=sse"}`;
  readonly challenge: Readonly<Omit<AiProbeChallenge, "capability" | "thinkingControl"> & { capability: AiNativeProbeCapability }>;
}
const issuedNativeProbeWires = new WeakSet<object>();
export const isAiNativeProbeWire = (value: unknown): value is Readonly<AiNativeProbeWire> =>
  typeof value === "object" && value !== null && issuedNativeProbeWires.has(value);

export const AI_PROBE_FUNCTION = "academiccloud_nonce_probe";
export const AI_NATIVE_PROBE_CAPABILITIES: readonly AiNativeProbeCapability[] = Object.freeze(["chat", "tools", "stream"]);
/** The Anthropic Messages API has no embedding or reranking endpoint; those tests need an OpenAI-compatible profile. */
export const AI_DIALECT_PROBES: Readonly<Record<AiDialect, readonly AiProbeCapability[]>> = {
  openai: AI_PROBE_CAPABILITIES,
  anthropic: ["chat", "json", "stream", "tools", "vision", "pdf"],
};
/** The only path each dialect may use for a capability's probe. */
export function aiProbeEndpoint(dialect: AiDialect, capability: AiProbeCapability): AiProbeWire["endpoint"] {
  return dialect === "anthropic" ? "v1/messages" : capability === "embedding" ? "embeddings" : capability === "reranking" ? "rerank" : "chat/completions";
}

/** Image and PDF reading can take longer than a text reply; standard probes keep 20s to accommodate slower VPN/TUN handshakes. */
export function aiProbeTimeLimit(capability: AiProbeCapability): number {
  return capability === "vision" || capability === "pdf" ? 30_000 : 20_000;
}
const REQUEST_LIMIT: Record<AiProbeCapability, number> = { chat: 4096, json: 4096, stream: 4096, tools: 4096, vision: 16_384, pdf: 16_384, embedding: 4096, reranking: 4096 };
/** Three vectors of up to 8192 floats need far more room than a chat reply. */
const RESPONSE_LIMIT: Record<AiProbeCapability, number> = { chat: 32_768, json: 32_768, stream: 32_768, tools: 32_768, vision: 32_768, pdf: 32_768, embedding: 1_048_576, reranking: 32_768 };

function validateChallenge(input: AiProbeChallenge): void {
  if (typeof input !== "object" || input === null || Array.isArray(input) || (Object.keys(input).length !== 4 && Object.keys(input).length !== 5)
    || Object.keys(input).some((key) => !["capability", "modelId", "nonce", "maxOutputTokens", "thinkingControl"].includes(key))
    || !AI_PROBE_CAPABILITIES.includes(input.capability)
    // The ceiling follows the shape: thinking counts toward max_tokens, so an enabling shape asks for more room (ADR-056 part 2).
    || input.maxOutputTokens !== probeAllowance(input.thinkingControl)
    || typeof input.modelId !== "string" || !input.modelId.trim() || input.modelId.length > 512 || /[\u0000-\u001f\u007f]/u.test(input.modelId)
    || typeof input.nonce !== "string" || !/^[A-Za-z0-9_-]{16,64}$/u.test(input.nonce)) throw new AiConnectionError("egress_denied");
}

/** Build the complete allowlisted request before DNS. No caller-supplied prompt, schema or payload survives. */
export function createAiProbeWire(input: AiProbeChallenge, dialect: AiDialect = "openai", documentedDeepSeekChat = false, openAiPlatform = false): Readonly<AiProbeWire> {
  validateChallenge(input);
  if (!(dialect in AI_DIALECT_PROBES) || !AI_DIALECT_PROBES[dialect].includes(input.capability)) throw new AiConnectionError("egress_denied");
  if (documentedDeepSeekChat && (dialect !== "openai" || input.modelId !== "deepseek-flash" ||
      (aiThinkingEnables(input.thinkingControl) && !["chat","tools","stream","json"].includes(input.capability))))
    throw new AiConnectionError("egress_denied");
  const thinkingFields = aiThinkingWireFields(dialect, input.thinkingControl, documentedDeepSeekChat, input.modelId);
  const challenge = Object.freeze({ capability: input.capability, modelId: input.modelId, nonce: input.nonce, maxOutputTokens: input.maxOutputTokens,
    ...(input.thinkingControl == null ? {} : { thinkingControl: input.thinkingControl }) });
  const { capability, nonce, modelId } = challenge;
  const endpoint = aiProbeEndpoint(dialect, capability);
  const schema = { type: "object", properties: { nonce: { type: "string", enum: [nonce] } }, required: ["nonce"], additionalProperties: false };
  const reply = "Reply with exactly that code and nothing else.";
  let payload: Record<string, unknown>;
  if (dialect === "anthropic") {
    // The fixed texts of the OpenAI branch below. No thinking or effort setting: models differ in which values they accept,
    // and where a model always thinks, that counts toward the same 128 tokens.
    const content = capability === "chat" || capability === "stream" ? `Reply with exactly ${nonce} and nothing else.`
      : capability === "tools" ? "Call the provided synthetic tool exactly once using its required nonce value. No operation will be executed."
      : capability === "json" ? "Return only the JSON object required by the supplied schema, using its required nonce value."
      : capability === "vision" ? [{ type: "image", source: { type: "base64", media_type: "image/png", data: renderAiProbeCodePng(aiProbeCode(nonce)).toString("base64") } },
        { type: "text", text: `The image shows a six-character code. ${reply}` }]
      : [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: renderAiProbeCodePdf(aiProbeCode(nonce)).toString("base64") } },
        { type: "text", text: `The attached one-page PDF shows a six-character code. ${reply}` }];
    // Newer models refuse a forced tool choice, so the tool is offered with `auto` and at most one call. A profile's thinking.type
    // setting is tested exactly as execution will send it.
    // output_config carries both keys when the shape enables thinking and the capability needs a JSON schema.
    const outputConfig = { ...(thinkingFields.output_config as Record<string, unknown> | undefined ?? {}),
      ...(capability === "json" ? { format: { type: "json_schema", schema } } : {}) };
    payload = { model: modelId, max_tokens: challenge.maxOutputTokens, messages: [{ role: "user", content }], ...thinkingFields,
      ...(Object.keys(outputConfig).length ? { output_config: outputConfig } : {}),
      ...(capability === "stream" ? { stream: true } : {}),
      ...(capability === "tools" ? { tools: [{ name: AI_PROBE_FUNCTION, description: "A synthetic capability test. Nothing is executed.", input_schema: schema }],
        tool_choice: { type: "auto", disable_parallel_tool_use: true } } : {}) };
  } else if (capability === "embedding") {
    payload = { model: modelId, input: aiEmbeddingProbeInputs(nonce), encoding_format: "float" };
  } else if (capability === "reranking") {
    const { query, documents } = aiRerankProbeInputs(nonce);
    payload = { model: modelId, query, documents, top_n: documents.length, return_documents: false };
  } else {
    const content = capability === "chat" || capability === "stream" ? `Reply with exactly ${nonce} and nothing else.`
      : capability === "tools" ? documentedDeepSeekChat
        ? `Call the provided synthetic function exactly once with nonce "${nonce}". No operation will be executed.`
        : "Call the provided synthetic function exactly once using its required nonce value. No operation will be executed."
      : capability === "json" ? documentedDeepSeekChat
        ? `Return only this JSON object: {"nonce":"${nonce}"}`
        : "Return only the JSON object required by the supplied schema, using its required nonce value."
      : capability === "vision" ? [{ type: "text", text: `The image shows a six-character code. ${reply}` },
        { type: "image_url", image_url: { url: `data:image/png;base64,${renderAiProbeCodePng(aiProbeCode(nonce)).toString("base64")}` } }]
      : [{ type: "text", text: `The attached one-page PDF shows a six-character code. ${reply}` },
        { type: "file", file: { filename: "academiccloud-capability-test.pdf", file_data: `data:application/pdf;base64,${renderAiProbeCodePdf(aiProbeCode(nonce)).toString("base64")}` } }];
    payload = { model: modelId, messages: [{ role: "user", content }],
      // The same names as a research step sends: compatible services know max_tokens, OpenAI's newer models only the other one.
      [openAiPlatform ? "max_completion_tokens" : "max_tokens"]: challenge.maxOutputTokens, stream: capability === "stream",
      ...(openAiPlatform ? { store: false } : {}),
      ...thinkingFields,
      ...(capability === "stream" ? { stream_options: { include_usage: true } } : {}),
      ...(capability === "tools" ? {
        tools: [{ type: "function", function: { name: AI_PROBE_FUNCTION, ...(documentedDeepSeekChat ? {} : { strict: true }), parameters: schema } }],
        tool_choice: documentedDeepSeekChat ? "auto" : { type: "function", function: { name: AI_PROBE_FUNCTION } },
      } : {}),
      ...(capability === "json" ? { response_format: documentedDeepSeekChat ? { type: "json_object" } : {
        type: "json_schema", json_schema: { name: "academiccloud_nonce_probe", strict: true, schema },
      } } : {}) };
  }
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body, "utf8") > REQUEST_LIMIT[capability]) throw new AiConnectionError("egress_denied");
  return Object.freeze({ kind: `probe_${capability}` as const, method: "POST" as const, dialect, endpoint, body,
    maxResponseBytes: RESPONSE_LIMIT[capability], timeLimitMs: aiProbeTimeLimit(capability), challenge });
}

export function aiNativeProbeEndpoint(dialect: AiNativeProbeDialect, challenge: AiNativeProbeWire["challenge"]): AiNativeProbeWire["endpoint"] {
  if (dialect === "openai_responses") return "responses";
  if (dialect !== "google_gemini" || !isGeminiModelId(challenge.modelId)) throw new AiConnectionError("egress_denied");
  return `models/${challenge.modelId}:${challenge.capability === "stream" ? "streamGenerateContent?alt=sse" : "generateContent"}`;
}

/** Native probes perform one fixed synthetic exchange and never submit a tool result. */
export function createAiNativeProbeWire(input: AiProbeChallenge, dialect: AiNativeProbeDialect): Readonly<AiNativeProbeWire> {
  validateChallenge(input);
  const { capability, modelId, nonce } = input;
  if ((capability !== "chat" && capability !== "tools" && capability !== "stream") || input.thinkingControl != null) {
    throw new AiConnectionError("egress_denied");
  }
  const challenge = Object.freeze({ capability, modelId, nonce, maxOutputTokens: 128 as const });
  const endpoint = aiNativeProbeEndpoint(dialect, challenge);
  const content = capability === "tools" ? "Call the provided synthetic function exactly once using its required nonce value. No operation will be executed."
    : `Reply with exactly ${nonce} and nothing else.`;
  const schema = { type: "object", properties: { nonce: { type: "string", enum: [nonce] } }, required: ["nonce"], additionalProperties: false };
  const tool = { name: AI_PROBE_FUNCTION, description: "A synthetic capability test. Nothing is executed." };
  const body = JSON.stringify(dialect === "openai_responses" ? {
    model: modelId, input: [{ role: "user", content: [{ type: "input_text", text: content }] }], max_output_tokens: 128,
    stream: capability === "stream", store: false, parallel_tool_calls: false,
    ...(capability === "tools" ? { tools: [{ type: "function", ...tool, strict: true, parameters: schema }],
      tool_choice: { type: "function", name: tool.name } } : {}),
  } : {
    contents: [{ role: "user", parts: [{ text: content }] }], generationConfig: { maxOutputTokens: 128, candidateCount: 1 },
    ...(capability === "tools" ? { tools: [{ functionDeclarations: [{ ...tool, parametersJsonSchema: schema }] }],
      toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [tool.name] } } } : {}),
  });
  if (Buffer.byteLength(body, "utf8") > REQUEST_LIMIT[capability]) throw new AiConnectionError("egress_denied");
  const wire: Readonly<AiNativeProbeWire> = Object.freeze({ kind: `native_probe_${capability}`, method: "POST", dialect, endpoint, body,
    maxResponseBytes: RESPONSE_LIMIT[capability], timeLimitMs: aiProbeTimeLimit(capability), challenge });
  issuedNativeProbeWires.add(wire);
  return wire;
}
/** The sole accepted JSON shape, including escaped string tokens, with no duplicate keys or trailing content. */
export function isAiNonceObject(text: string, nonce: string): boolean {
  let offset = 0;
  const whitespace = () => { while (offset < text.length && /[ \t\r\n]/u.test(text[offset]!)) offset++; };
  const token = (): string | null => {
    if (text[offset] !== '"') return null;
    const start = offset++;
    while (offset < text.length) {
      const char = text[offset++];
      if (char === "\\") { offset++; continue; }
      if (char === '"') {
        try { const result: unknown = JSON.parse(text.slice(start, offset)); return typeof result === "string" ? result : null; }
        catch { return null; }
      }
    }
    return null;
  };
  whitespace(); if (text[offset++] !== "{") return false;
  whitespace(); if (token() !== "nonce") return false;
  whitespace(); if (text[offset++] !== ":") return false;
  whitespace(); if (token() !== nonce) return false;
  whitespace(); if (text[offset++] !== "}") return false;
  whitespace(); return offset === text.length;
}

/** A reply names the code if, ignoring case, spacing and punctuation, it is the code or "code: X" / "the code is X". */
export function namesAiProbeCode(text: string, code: string): boolean {
  const letters = text.toUpperCase().replace(/[^A-Z0-9]/gu, "");
  return letters === code || letters === `CODE${code}` || letters === `THECODEIS${code}`;
}
