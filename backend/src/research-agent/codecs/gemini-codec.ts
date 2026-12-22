import { createHash, randomUUID } from 'node:crypto';
import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4GenerateResult, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import type { Json, ProviderEvent, ProviderStep } from '../contracts.js';
import { AI_AGENT_LIMITS } from '../../ai-gateway/agent-wire.js';
import {
  parseProviderStep, providerFail, providerId, providerInteger, providerJson, providerObject, providerString, ResearchProviderError,
  type ResearchNativeCodecState, type ResearchPreparedStep, type ResearchProviderCodec,
} from '../provider-model.js';
import type { ResearchInputTokenPolicy } from './core-codec.js';
import { matchUsage, nativeObject, tokenCount } from './native-response.js';

import { GEMINI_CODEC_VERSION } from '../provider-model.js';
export { GEMINI_CODEC_VERSION };
const BASE = 'https://gemini-codec.invalid/core/v1beta';
const PLACEHOLDER = 'SYNTHETIC_KEYLESS_GEMINI_CODEC';
const DIALECT = 'google_gemini';
const MAX_PARTS = 16;
const MAX_STATE_BYTES = 65_536;
const MAX_PENDING = 8;
const digest = (body: string) => createHash('sha256').update(body).digest('hex');
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const same = (left: unknown, right: unknown) => providerJson(left) === providerJson(right);

type NativeCall = { functionCall: { id: string; name: string; args: Record<string, Json> }; thoughtSignature: string };
type NativePart = { text: string; thoughtSignature?: string } | NativeCall;
type SdkToolCall = Extract<LanguageModelV4GenerateResult['content'][number], { type: 'tool-call' }>;
type SdkResult = Awaited<ReturnType<LanguageModelV4['doStream']>> | LanguageModelV4GenerateResult;
type DecodeResult = { events: ProviderEvent[]; nativeState: ResearchNativeCodecState | null };
type Policy = Omit<ResearchInputTokenPolicy, 'dialect'> & { dialect: typeof DIALECT };

function checkedSignature(value: unknown): void {
  providerString(value,16_384);
  if (!value.trim() || ['skip_thought_signature_validator','context_engineering_is_the_way_to_go'].includes(value)) providerFail('capability_unavailable');
}

function nativeParts(value: unknown): NativePart[] {
  if (!Array.isArray(value) || value.length > MAX_PARTS) providerFail('capability_unavailable');
  for (const part of value) {
    if (object(part) && Object.hasOwn(part, 'text')) {
      providerObject(part,['text'],['thoughtSignature']);
      providerString(part.text,16_384,part.thoughtSignature !== undefined);
      if (part.thoughtSignature !== undefined) checkedSignature(part.thoughtSignature);
    } else {
      providerObject(part, ['functionCall', 'thoughtSignature']);
      providerObject(part.functionCall, ['id', 'name', 'args']);
      providerId(part.functionCall.id);
      providerId(part.functionCall.name);
      if (!object(part.functionCall.args)) providerFail('capability_unavailable');
      checkedSignature(part.thoughtSignature);
    }
  }
  // Validate without reserializing the provider's signed string or reordering its parts.
  providerJson(value, MAX_STATE_BYTES);
  return value as NativePart[];
}

function textOf(parts: NativePart[]) {
  return parts.map(part => 'text' in part ? part.text : '').join('');
}

function signedCall(parts: NativePart[]): NativeCall {
  const call = parts.at(-1);
  if (!call || !('functionCall' in call) || parts.slice(0, -1).some(part => 'functionCall' in part)) providerFail('capability_unavailable');
  return call;
}

function makeCall(step: ProviderStep, instruction: string, states: readonly ResearchNativeCodecState[], signal: AbortSignal) {
  if (step.continuationId !== null) providerFail('capability_unavailable');
  providerString(instruction, 32_000);
  const tools = step.tools.map(tool => {
    providerId(tool.name);
    providerString(tool.description, 4_000);
    if (!object(tool.inputSchema) || tool.inputSchema.type !== 'object') providerFail('invalid_input');
    return { type: 'function' as const, name: tool.name, description: tool.description, inputSchema: tool.inputSchema };
  });
  const names = new Set(tools.map(tool => tool.name));
  if (step.messages[0]?.role !== 'user' || names.size !== tools.length || states.length > step.messages.length) providerFail('invalid_input');
  const byCall = new Map<string, string>();
  for (const state of states) {
    providerObject(state, ['callId', 'nativeState']);
    providerId(state.callId);
    providerString(state.nativeState, MAX_STATE_BYTES);
    if (byCall.has(state.callId)) providerFail('invalid_input');
    byCall.set(state.callId, state.nativeState);
  }

  const prompt: LanguageModelV4CallOptions['prompt'] = [{ role: 'system', content: instruction }];
  const contents: { role: 'user' | 'model'; parts: unknown[] }[] = [];
  const seen = new Set<string>();
  let awaiting: { id: string; name: string } | undefined;
  for (const message of step.messages) {
    if (message.role === 'tool') {
      const part = message.parts[0];
      if (!awaiting || message.parts.length !== 1 || part?.kind !== 'tool_result' || part.callId !== awaiting.id || part.name !== awaiting.name)
        providerFail('invalid_input');
      prompt.push({ role: 'tool', content: [{ type: 'tool-result', toolCallId: part.callId, toolName: part.name, output: { type: 'json', value: part.result as unknown as Json } }] });
      contents.push({ role: 'user', parts: [{ functionResponse: { id: part.callId, name: part.name, response: { name: part.name, content: part.result } } }] });
      awaiting = undefined;
      continue;
    }
    if (awaiting) providerFail('invalid_input');
    const calls = message.parts.filter(part => part.kind === 'tool_call');
    if (calls.length === 0) {
      const parts = message.parts.map(part => {
        if (part.kind !== 'text' || !part.text.length) providerFail('invalid_input');
        return { type: 'text' as const, text: part.text };
      });
      prompt.push({ role: message.role, content: parts });
      contents.push({ role: message.role === 'assistant' ? 'model' : 'user', parts: parts.map(({ text }) => ({ text })) });
      continue;
    }
    const call = calls[0]!;
    if (message.role !== 'assistant' || calls.length !== 1 || message.parts.at(-1) !== call || !names.has(call.name) || seen.has(call.callId))
      providerFail('invalid_input');
    const retained = byCall.get(call.callId);
    if (!retained) providerFail('capability_unavailable');
    const parts = nativeParts(JSON.parse(retained));
    const signed = signedCall(parts);
    if (signed.functionCall.id !== call.callId || signed.functionCall.name !== call.name || !same(signed.functionCall.args, call.input)
      || textOf(parts) !== message.parts.map(part => part.kind === 'text' ? part.text : '').join('')) providerFail('capability_unavailable');
    byCall.delete(call.callId);
    seen.add(call.callId);
    awaiting = signed.functionCall;
    contents.push({ role: 'model', parts });
    prompt.push({ role: 'assistant', content: parts.map(part => 'text' in part ? { type: 'text', text: part.text,
      ...(part.thoughtSignature ? { providerOptions:{google:{thoughtSignature:part.thoughtSignature}} } : {}) } : {
      type: 'tool-call', toolCallId: part.functionCall.id, toolName: part.functionCall.name, input: part.functionCall.args,
      providerOptions: { google: { thoughtSignature: part.thoughtSignature } },
    }) });
  }
  if (awaiting || byCall.size) providerFail('invalid_input');
  const options: LanguageModelV4CallOptions = { prompt, tools, maxOutputTokens: step.maxOutputTokens, abortSignal: signal, includeRawChunks: true };
  const expected = {
    contents, systemInstruction: { parts: [{ text: instruction }] }, generationConfig: { maxOutputTokens: step.maxOutputTokens },
    ...(tools.length ? { tools: [{ functionDeclarations: tools.map(({ name, description, inputSchema }) => ({ name, description, parametersJsonSchema: inputSchema })) }] } : {}),
  };
  return { options, expected, names, seen };
}

async function parseResult(result: SdkResult, signal: AbortSignal, call: ReturnType<typeof makeCall>, modelId: string): Promise<DecodeResult> {
  const parts: NativePart[] = [], calls: SdkToolCall[] = [];
  let text = '', rawFinish: string | undefined, frames = 0;
  let modelSeen = false, terminalUsage: Record<string, unknown> | undefined;
  let terminal: Pick<LanguageModelV4GenerateResult, 'finishReason' | 'usage'> | undefined;
  function raw(value: unknown) {
    if (!object(value) || (value.candidates !== undefined && (!Array.isArray(value.candidates) || value.candidates.length > 1)))
      providerFail('invalid_provider_output');
    if (Object.hasOwn(value, 'modelVersion')) {
      if (value.modelVersion !== modelId) providerFail('invalid_provider_output');
      modelSeen = true;
    }
    const candidate = (value.candidates as unknown[] | undefined)?.[0];
    if (candidate !== undefined) {
      if (rawFinish || !object(candidate)) providerFail('invalid_provider_output');
      if (candidate.finishReason === 'CONTINUATION' || Object.hasOwn(candidate, 'continuationToken')) providerFail('capability_unavailable');
      if (candidate.content !== undefined) {
        providerObject(candidate.content, ['role', 'parts']);
        if (candidate.content.role !== 'model') providerFail('capability_unavailable');
        parts.push(...nativeParts(candidate.content.parts));
        if (parts.length > MAX_PARTS) providerFail('invalid_provider_output');
      }
      if (candidate.finishReason !== undefined) {
        if (candidate.finishReason !== 'STOP') providerFail('invalid_provider_output');
        rawFinish = candidate.finishReason;
      }
    }
    if (rawFinish && value.usageMetadata != null) {
      if (terminalUsage) providerFail('invalid_provider_output');
      terminalUsage = nativeObject(value.usageMetadata);
    }
  }
  function addText(delta: string) {
    providerString(delta, 65_536, true);
    text += delta;
    if (text.length > 65_536) providerFail('invalid_provider_output');
  }
  if ('stream' in result) {
    const reader = result.stream.getReader();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    try {
      for (;;) {
        const next = await reader.read();
        if (signal.aborted) providerFail('cancelled');
        if (next.done) break;
        if (terminal || ++frames > 8_192) providerFail('invalid_provider_output');
        const part: LanguageModelV4StreamPart = next.value;
        if (part.type === 'raw') raw(part.rawValue);
        else if (part.type === 'text-delta') addText(part.delta);
        else if (part.type === 'tool-call') calls.push(part);
        else if (part.type === 'finish') terminal = part;
        else if (part.type === 'error' && part.error instanceof ResearchProviderError) throw part.error;
        else if (part.type === 'error') providerFail('invalid_provider_output');
        else if (part.type === 'stream-start' ? part.warnings.length : !['response-metadata', 'text-start', 'text-end', 'tool-input-start', 'tool-input-delta', 'tool-input-end'].includes(part.type))
          providerFail('capability_unavailable');
      }
    } finally {
      signal.removeEventListener('abort', cancel);
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } else {
    raw(result.response?.body);
    if (result.warnings.length) providerFail('capability_unavailable');
    terminal = result;
    for (const part of result.content) {
      if (part.type === 'text') addText(part.text);
      else if (part.type === 'tool-call') calls.push(part);
      else providerFail('capability_unavailable');
    }
  }
  if (!modelSeen || !terminalUsage || !terminal || rawFinish !== 'STOP' || terminal.finishReason.raw !== 'STOP' || textOf(parts) !== text)
    providerFail('invalid_provider_output');
  const input = tokenCount(terminalUsage.promptTokenCount) + tokenCount(terminalUsage.toolUsePromptTokenCount ?? 0);
  const output = tokenCount(terminalUsage.candidatesTokenCount) + tokenCount(terminalUsage.thoughtsTokenCount ?? 0);
  if ((terminalUsage.totalTokenCount != null && tokenCount(terminalUsage.totalTokenCount) !== input + output)
    || output > call.expected.generationConfig.maxOutputTokens) providerFail('invalid_provider_output');
  const { inputTokens, outputTokens } = matchUsage(terminal.usage, input, output);
  const events: ProviderEvent[] = text ? [{ kind: 'text_delta', text }] : [];
  let nativeState: ResearchNativeCodecState | null = null;
  if (calls.length || parts.some(part => 'functionCall' in part)) {
    const { functionCall, thoughtSignature } = signedCall(parts);
    const sdk = calls[0];
    if (calls.length !== 1 || !sdk || sdk.providerExecuted || sdk.toolCallId !== functionCall.id || sdk.toolName !== functionCall.name
      || sdk.providerMetadata?.google?.thoughtSignature !== thoughtSignature || !same(JSON.parse(sdk.input), functionCall.args)
      || !call.names.has(functionCall.name) || call.seen.has(functionCall.id) || terminal.finishReason.unified !== 'tool-calls') providerFail('invalid_provider_output');
    nativeParts(parts);
    nativeState = { callId: functionCall.id, nativeState: JSON.stringify(parts) };
    events.push({ kind: 'tool_call', callId: functionCall.id, name: functionCall.name, input: functionCall.args });
  } else if (terminal.finishReason.unified !== 'stop') providerFail('invalid_provider_output');
  events.push({ kind: 'finish', reason: nativeState ? 'tool_calls' : 'stop', inputTokens, outputTokens, continuationId: null });
  return { events, nativeState };
}

interface Pending {
  hash: string;
  bound: number;
  cancel(): void;
  decode(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<DecodeResult>;
  decoding: boolean;
  output: ResearchNativeCodecState | null;
}

/** Keyless SDK serializer/parser for Core's fixed Gemini transport. Signed
 * parts stay private until Core settles the model step and tool-call receipt. */
export function createGeminiResearchCodec(modelId: string, stream: boolean, policy: Policy): ResearchProviderCodec {
  if (typeof modelId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(modelId) || typeof stream !== 'boolean') providerFail('invalid_input');
  if (!policy || policy.modelId !== modelId || policy.dialect !== DIALECT || typeof policy.upperBound !== 'function') providerFail('capability_unavailable');
  const tokenBoundRevision = policy.revision;
  providerId(tokenBoundRevision);
  const endpoint = `${BASE}/models/${modelId}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
  const pending = new Map<string, Pending>();
  let preparing = 0;
  function match(prepared: ResearchPreparedStep) {
    const state = prepared.codecRequestId && pending.get(prepared.codecRequestId);
    return state && prepared.stream === stream && prepared.tokenBoundRevision === tokenBoundRevision && state.bound === prepared.inputTokenUpperBound
      && state.hash === digest(prepared.nativeBody) ? state : undefined;
  }
  return {
    version: GEMINI_CODEC_VERSION, dialect: DIALECT, modelId, tokenBoundRevision, streaming: stream, resumableNativeState: true,
    async prepare(raw, instruction, nativeState = []) {
      if (preparing + pending.size >= MAX_PENDING) providerFail('budget_exhausted');
      preparing++;
      const abort = new AbortController(), captured = Promise.withResolvers<string>(), response = Promise.withResolvers<Response>();
      const codecRequestId = randomUUID();
      void response.promise.catch(() => {});
      let wire: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let detachAbort: (() => void) | undefined;
      function cancel() {
        detachAbort?.();
        abort.abort();
        response.reject(new ResearchProviderError('cancelled'));
        void wire?.cancel().catch(() => {});
        pending.delete(codecRequestId);
      }
      try {
        const step = parseProviderStep(raw), call = makeCall(step, instruction, nativeState, abort.signal);
        const { createGoogle } = await import('@ai-sdk/google');
        let fetched = false;
        const sdk = createGoogle({ apiKey: PLACEHOLDER, baseURL: BASE, async fetch(input, init) {
          if (fetched || String(input) !== endpoint || init?.method !== 'POST' || typeof init.body !== 'string' || init.signal !== abort.signal)
            providerFail('capability_unavailable');
          fetched = true;
          if (!same(JSON.parse(init.body), call.expected)) providerFail('capability_unavailable');
          captured.resolve(init.body);
          return response.promise;
        } }).languageModel(modelId);
        const job = Promise.resolve<SdkResult>(stream ? sdk.doStream(call.options) : sdk.doGenerate(call.options));
        void job.catch(error => captured.reject(error));
        const nativeBody = await captured.promise, bound = policy.upperBound(step, nativeBody);
        providerInteger(bound, 1, 1_000_000);
        pending.set(codecRequestId, { hash: digest(nativeBody), bound, cancel, decoding: false, output: null, async decode(body, signal) {
          signal.addEventListener('abort', cancel, { once: true });
          detachAbort = () => signal.removeEventListener('abort', cancel);
          try {
            const reader = wire = body.getReader();
            if (signal.aborted) cancel();
            if (abort.signal.aborted) providerFail('cancelled');
            let bytes = 0;
            const bounded = new ReadableStream<Uint8Array>({
              async pull(controller) {
                const next = await reader.read();
                if (next.done) controller.close();
                else {
                  bytes += next.value.byteLength;
                  if (bytes > (stream ? AI_AGENT_LIMITS.streamBytes : AI_AGENT_LIMITS.bufferedBytes)) providerFail('invalid_provider_output');
                  controller.enqueue(next.value);
                }
              },
              cancel: reason => reader.cancel(reason),
            });
            response.resolve(new Response(bounded, { headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' } }));
            const result = await parseResult(await job, abort.signal, call, modelId);
            if (abort.signal.aborted) providerFail('cancelled');
            return result;
          } finally {
            await wire?.cancel().catch(() => {});
            wire?.releaseLock();
            wire = undefined;
          }
        } });
        return { codecRequestId, nativeBody, stream, inputTokenUpperBound: bound, tokenBoundRevision };
      } catch (error) {
        cancel();
        if (error instanceof ResearchProviderError) throw error;
        if (error instanceof Error && error.cause instanceof ResearchProviderError) throw error.cause;
        providerFail('capability_unavailable');
      } finally {
        preparing--;
      }
    },
    async *decode(prepared, body, signal) {
      const requestId = prepared.codecRequestId;
      const state = match(prepared);
      if (!requestId || !state || state.decoding) providerFail('invalid_input');
      state.decoding = true;
      try {
        const result = await state.decode(body, signal);
        for (const event of result.events) {
          if (signal.aborted || pending.get(requestId) !== state) providerFail('cancelled');
          yield event;
        }
        if (signal.aborted || pending.get(requestId) !== state) providerFail('cancelled');
        state.output = result.nativeState;
      } catch (error) {
        if (signal.aborted || pending.get(requestId) !== state) providerFail('cancelled');
        const failure = error instanceof Error && error.cause instanceof ResearchProviderError ? error.cause : error;
        if (failure instanceof ResearchProviderError && failure.code === 'capability_unavailable') throw failure;
        providerFail('invalid_provider_output');
      } finally {
        if (!state.output) state.cancel();
      }
    },
    takeNativeState(prepared) {
      const state = match(prepared);
      if (!state?.output) return null;
      const output = state.output;
      state.cancel();
      return output;
    },
    release(prepared) { match(prepared)?.cancel(); },
  };
}
