import { createHash, randomUUID } from 'node:crypto';
import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModelV4CallOptions, LanguageModelV4GenerateResult, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import type { Json, ProviderEvent, ProviderStep } from '../contracts.js';
import { AI_AGENT_LIMITS } from '../../ai-gateway/agent-wire.js';
import { type ResearchPreparedStep, parseProviderStep, providerFail, providerId, providerInteger, providerJson, providerString, ResearchProviderError } from '../provider-model.js';
import type { ResearchInputTokenPolicy } from './core-codec.js';
import { matchUsage, nativeObject, tokenCount } from './native-response.js';

import { RESPONSES_CODEC_VERSION } from '../provider-model.js';
export { RESPONSES_CODEC_VERSION };
const BASE = 'https://keyless-codec.invalid/v1';
const ENDPOINT = `${BASE}/responses`;
const PLACEHOLDER = 'SYNTHETIC_RESPONSES_CODEC_NO_SERVER_KEY';
const ENCRYPTED_REASONING = 'reasoning.encrypted_content';
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const subset = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every(key => keys.includes(key));

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function makeOptions(step: ProviderStep, instruction: string, signal: AbortSignal) {
  if (step.continuationId !== null) providerFail('capability_unavailable');
  providerString(instruction, 32000);
  const tools: NonNullable<LanguageModelV4CallOptions['tools']> = step.tools.map(tool => {
    providerId(tool.name);
    providerString(tool.description, 4000);
    if (!object(tool.inputSchema) || tool.inputSchema.type !== 'object') providerFail('invalid_input');
    return { type: 'function', name: tool.name, description: tool.description, inputSchema: tool.inputSchema, strict: false };
  });
  const names = new Set(tools.map(tool => tool.name));
  if (names.size !== tools.length || step.messages[0]?.role !== 'user') providerFail('invalid_input');
  const prompt: LanguageModelV4CallOptions['prompt'] = [{ role: 'system', content: instruction }];
  const input: Record<string, unknown>[] = [{ role: 'system', content: instruction }];
  const pending = new Map<string, string>(), seen = new Set<string>();
  for (const message of step.messages) {
    if (message.role !== 'tool' && pending.size) providerFail('invalid_input');
    if (message.role === 'user') {
      const content = message.parts.map(part => {
        if (part.kind !== 'text') providerFail('invalid_input');
        return { type: 'text' as const, text: part.text };
      });
      prompt.push({ role: 'user', content });
      input.push({ role: 'user', content: content.map(part => ({ type: 'input_text', text: part.text })) });
    } else if (message.role === 'assistant') {
      prompt.push({ role: 'assistant', content: message.parts.map(part => {
        if (part.kind === 'text') {
          input.push({ role: 'assistant', content: part.text });
          return { type: 'text', text: part.text };
        }
        if (part.kind !== 'tool_call' || !names.has(part.name) || seen.has(part.callId) || !object(part.input)) providerFail('invalid_input');
        seen.add(part.callId);
        pending.set(part.callId, part.name);
        input.push({ type: 'function_call', call_id: part.callId, name: part.name, arguments: JSON.stringify(part.input) });
        return { type: 'tool-call', toolCallId: part.callId, toolName: part.name, input: part.input };
      }) });
    } else {
      prompt.push({ role: 'tool', content: message.parts.map(part => {
        if (part.kind !== 'tool_result' || pending.get(part.callId) !== part.name) providerFail('invalid_input');
        pending.delete(part.callId);
        input.push({ type: 'function_call_output', call_id: part.callId, output: JSON.stringify(part.result) });
        return { type: 'tool-result', toolCallId: part.callId, toolName: part.name, output: { type: 'json', value: part.result as unknown as Json } };
      }) });
    }
  }
  if (pending.size) providerFail('invalid_input');
  const options: LanguageModelV4CallOptions = {
    prompt, tools, maxOutputTokens: step.maxOutputTokens, abortSignal: signal, includeRawChunks: true,
    providerOptions: { openai: { store: false, parallelToolCalls: false, include: [ENCRYPTED_REASONING] } },
  };
  return { options, input, names, seen };
}

function capturedBody(raw: string, modelId: string, stream: boolean, cap: number, call: ReturnType<typeof makeOptions>) {
  const body: unknown = JSON.parse(raw);
  if (!object(body) || !subset(body, ['model', 'input', 'max_output_tokens', 'store', 'parallel_tool_calls', 'include', 'tools', 'stream'])
    || body.model !== modelId || body.store !== false || body.parallel_tool_calls !== false || body.max_output_tokens !== cap
    || (body.stream ?? false) !== stream || !Array.isArray(body.input)
    || JSON.stringify(body.include) !== JSON.stringify([ENCRYPTED_REASONING])) providerFail('capability_unavailable');
  const input = body.input.map((item, index) => {
    if (!object(item)) providerFail('capability_unavailable');
    if (item.type === 'function_call' || item.type === 'function_call_output') return item;
    if (!subset(item, ['type', 'role', 'content']) || (item.type !== undefined && item.type !== 'message')) providerFail('capability_unavailable');
    return { role: index === 0 && item.role === 'developer' ? 'system' : item.role, content: item.content };
  });
  const expectedTools = call.options.tools!.map(tool => tool.type === 'function' && ({
    type: 'function', name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false,
  }));
  const nativeTools = body.tools === undefined && !expectedTools.length ? [] : body.tools;
  if (!Array.isArray(nativeTools) || providerJson(input) !== providerJson(call.input)
    || providerJson(nativeTools) !== providerJson(expectedTools)) providerFail('capability_unavailable');
  return providerJson({ ...body, stream });
}

type SDKToolCall = { toolCallId: string; toolName: string; input: string; providerExecuted?: boolean };
type Finish = Extract<ProviderEvent, { kind: 'finish' }>;
type ToolCall = Extract<ProviderEvent, { kind: 'tool_call' }>;

function finish(
  reason: LanguageModelV4GenerateResult['finishReason'], usage: LanguageModelV4GenerateResult['usage'],
  native: ReturnType<typeof responseOutput>['usage'], hasCall: boolean,
): Finish {
  if (reason.unified !== (hasCall ? 'tool-calls' : 'stop')) providerFail('invalid_provider_output');
  return { kind: 'finish', reason: hasCall ? 'tool_calls' : 'stop', ...matchUsage(usage, native.input, native.output), continuationId: null };
}

function collector(call: ReturnType<typeof makeOptions>, cap: number) {
  const events: ProviderEvent[] = [], calls: ToolCall[] = [];
  const nativeCalls: unknown[][] = [], decodedCalls: unknown[][] = [];
  const nativeText: string[] = [], decodedText: string[] = [];
  const itemIds = new Set<string>();
  let chars = 0;
  function nativeItem(value: unknown) {
    if (!object(value) || !['message', 'function_call'].includes(String(value.type))) providerFail('capability_unavailable');
    providerId(value.id);
    if (itemIds.has(value.id) || value.status !== 'completed') providerFail('invalid_provider_output');
    itemIds.add(value.id);
    if (value.type === 'function_call') {
      if (!subset(value, ['type', 'id', 'status', 'call_id', 'name', 'arguments'])) providerFail('capability_unavailable');
      nativeCalls.push([value.call_id, value.name, value.arguments]);
    } else {
      if (value.role !== 'assistant' || value.phase != null || !Array.isArray(value.content)) providerFail('capability_unavailable');
      for (const part of value.content) {
        if (!object(part) || part.type !== 'output_text' || typeof part.text !== 'string' || !Array.isArray(part.annotations) || part.annotations.length) {
          providerFail('capability_unavailable');
        }
        nativeText.push(part.text);
      }
    }
  }
  function addTool(part: SDKToolCall) {
    if (part.providerExecuted || !call.names.has(part.toolName) || call.seen.has(part.toolCallId) || calls.length) providerFail('invalid_provider_output');
    providerId(part.toolCallId);
    const input: unknown = JSON.parse(part.input);
    if (!object(input)) providerFail('invalid_provider_output');
    const event: ToolCall = { kind: 'tool_call', callId: part.toolCallId, name: part.toolName, input: JSON.parse(providerJson(input, 65_536)) };
    decodedCalls.push([part.toolCallId, part.toolName, part.input]);
    calls.push(event);
    events.push(event);
  }
  function addText(text: string) {
    providerString(text, 65_536, true);
    chars += text.length;
    if (chars > 65_536 || events.length >= 8192) providerFail('invalid_provider_output');
    decodedText.push(text);
    events.push({ kind: 'text_delta', text });
  }
  function complete(result: Finish) {
    if (providerJson(nativeCalls) !== providerJson(decodedCalls) || nativeText.join('') !== decodedText.join('')
      || result.outputTokens === null || result.outputTokens > cap) providerFail('invalid_provider_output');
    return [...events, result];
  }
  return { nativeItem, addTool, addText, complete, get hasCall() { return calls.length > 0; } };
}

function responseOutput(raw: unknown, modelId: string) {
  if (!object(raw) || raw.model !== modelId || raw.status !== 'completed' || raw.store !== false || raw.incomplete_details != null || raw.error != null
    || raw.reasoning && (!object(raw.reasoning) || raw.reasoning.context != null) || !Array.isArray(raw.output)) providerFail('invalid_provider_output');
  providerId(raw.id);
  const usage = nativeObject(raw.usage);
  const input = tokenCount(usage.input_tokens);
  const output = tokenCount(usage.output_tokens);
  if (usage.total_tokens != null && tokenCount(usage.total_tokens) !== input + output) providerFail('invalid_provider_output');
  return { id: raw.id, output: raw.output as unknown[], usage: { input, output } };
}

function plainOutput(result: LanguageModelV4GenerateResult, resultCollector: ReturnType<typeof collector>, modelId: string) {
  if (result.warnings.length) providerFail('capability_unavailable');
  const native = responseOutput(result.response?.body, modelId);
  for (const item of native.output) resultCollector.nativeItem(item);
  for (const part of result.content) {
    if (part.type === 'text') resultCollector.addText(part.text);
    else if (part.type === 'tool-call') resultCollector.addTool(part);
    else providerFail('capability_unavailable');
  }
  return resultCollector.complete(finish(result.finishReason, result.usage, native.usage, resultCollector.hasCall));
}

async function streamOutput(
  reader: ReadableStreamDefaultReader<LanguageModelV4StreamPart>, resultCollector: ReturnType<typeof collector>, signal: AbortSignal, modelId: string,
) {
  let responseId: string | undefined, terminal: Finish | undefined, native: ReturnType<typeof responseOutput> | undefined, count = 0;
  const active = new Map<number, { id: string; type: unknown }>(), done = new Map<number, unknown>();
  for (;;) {
    const next = await reader.read();
    if (signal.aborted) providerFail('cancelled');
    if (next.done) break;
    if (terminal || ++count > 8192) providerFail('invalid_provider_output');
    const part = next.value;
    if (part.type === 'raw') {
      const raw = part.rawValue;
      if (native || !object(raw)) providerFail('invalid_provider_output');
      if (raw.type === 'response.created') {
        if (responseId || !object(raw.response) || raw.response.model !== modelId) providerFail('invalid_provider_output');
        providerId(raw.response.id);
        responseId = raw.response.id;
      } else if (!responseId) {
        providerFail('invalid_provider_output');
      } else if (raw.type === 'response.in_progress') {
        if (!object(raw.response) || raw.response.model !== modelId || raw.response.id !== responseId) providerFail('invalid_provider_output');
      } else if (raw.type === 'response.output_item.added' || raw.type === 'response.output_item.done') {
        providerInteger(raw.output_index, 0, 63);
        if (!object(raw.item) || !['message', 'function_call'].includes(String(raw.item.type))) providerFail('capability_unavailable');
        providerId(raw.item.id);
        const index = raw.output_index;
        if (raw.type === 'response.output_item.added') {
          if (active.has(index) || done.has(index)) providerFail('invalid_provider_output');
          active.set(index, { id: raw.item.id, type: raw.item.type });
        } else {
          const started = active.get(index);
          if (started?.id !== raw.item.id || started.type !== raw.item.type) providerFail('invalid_provider_output');
          active.delete(index);
          resultCollector.nativeItem(raw.item);
          done.set(index, raw.item);
        }
      } else if (raw.type === 'response.completed') {
        const terminalResponse = responseOutput(raw.response, modelId);
        if (terminalResponse.id !== responseId || active.size || terminalResponse.output.length !== done.size
          || terminalResponse.output.some((item, index) => !done.has(index) || providerJson(item) !== providerJson(done.get(index)))) providerFail('invalid_provider_output');
        native = terminalResponse;
      } else if (!['response.content_part.added', 'response.content_part.done', 'response.output_text.delta',
        'response.output_text.done', 'response.function_call_arguments.delta', 'response.function_call_arguments.done'].includes(String(raw.type))) {
        providerFail('invalid_provider_output');
      }
    } else if (part.type === 'text-delta') resultCollector.addText(part.delta);
    else if (part.type === 'tool-call') resultCollector.addTool(part);
    else if (part.type === 'finish') {
      if (!native) providerFail('invalid_provider_output');
      terminal = finish(part.finishReason, part.usage, native.usage, resultCollector.hasCall);
    } else if (part.type === 'error') providerFail('invalid_provider_output');
    else if (part.type === 'stream-start' ? part.warnings.length : !['response-metadata', 'text-start', 'text-end', 'tool-input-start', 'tool-input-delta', 'tool-input-end'].includes(part.type)) {
      providerFail('capability_unavailable');
    }
  }
  if (!terminal) providerFail('invalid_provider_output');
  return resultCollector.complete(terminal);
}

export interface ResponsesPreparation { readonly codecRequestId: string; readonly endpoint: 'responses'; readonly nativeBody: string; readonly stream: boolean }
type ExchangePreparation = Omit<ResponsesPreparation, 'endpoint'>;
const bodyHash = (body: string) => createHash('sha256').update(body).digest('hex');

/** Isolated Responses codec. Only the fake fetch seam has a URL or SDK headers.
 * A caller supplies response bytes, never transport or tool execution authority. */
export function createResponsesCodec(modelId: string, stream: boolean) {
  providerString(modelId, 512);
  const pending = new Map<string, { hash: string; cancel: () => void; decode: (body: ReadableStream<Uint8Array>, signal: AbortSignal) => Promise<ProviderEvent[]> }>();
  let preparing = 0;
  return {
    async prepare(raw: ProviderStep, instruction: string): Promise<ResponsesPreparation> {
      if (preparing + pending.size >= 8) providerFail('budget_exhausted');
      preparing++;
      const abort = new AbortController(), captured = deferred<string>(), response = deferred<Response>();
      void response.promise.catch(() => {});
      const cancelled = () => new ResearchProviderError('cancelled');
      const codecRequestId = randomUUID();
      let fetched = false, decoding = false, wireReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      function cancel() {
        abort.abort();
        response.reject(cancelled());
        void wireReader?.cancel().catch(() => {});
        if (!decoding) pending.delete(codecRequestId);
      }
      try {
        const step = parseProviderStep(raw), call = makeOptions(step, instruction, abort.signal);
        const sdk = createOpenAI({ apiKey: PLACEHOLDER, baseURL: BASE, fetch: async (input, init) => {
          if (fetched || String(input) !== ENDPOINT || init?.method !== 'POST' || typeof init.body !== 'string') providerFail('capability_unavailable');
          fetched = true;
          captured.resolve(capturedBody(init.body, modelId, stream, step.maxOutputTokens, call));
          return response.promise;
        } }).responses(modelId);
        const job = Promise.resolve(stream ? sdk.doStream(call.options) : sdk.doGenerate(call.options));
        void job.catch(error => captured.reject(error));
        const preparation: ResponsesPreparation = Object.freeze({ codecRequestId, endpoint: 'responses', nativeBody: await captured.promise, stream });
        pending.set(codecRequestId, { hash: bodyHash(preparation.nativeBody), cancel, async decode(body, signal) {
          if (decoding) providerFail('invalid_input');
          let sdkReader: ReadableStreamDefaultReader<LanguageModelV4StreamPart> | undefined;
          decoding = true;
          signal.addEventListener('abort', cancel, { once: true });
          try {
            wireReader = body.getReader();
            if (signal.aborted) cancel();
            if (abort.signal.aborted) providerFail('cancelled');
            const source = wireReader;
            let bytes = 0;
            const bounded = new ReadableStream<Uint8Array>({
              async pull(controller) {
                const next = await source.read();
                if (next.done) controller.close();
                else {
                  bytes += next.value.byteLength;
                  if (bytes > (stream ? AI_AGENT_LIMITS.streamBytes : AI_AGENT_LIMITS.bufferedBytes)) providerFail('invalid_provider_output');
                  controller.enqueue(next.value);
                }
              },
              cancel: reason => source.cancel(reason),
            });
            response.resolve(new Response(bounded, { headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' } }));
            const result = await job, out = collector(call, step.maxOutputTokens);
            const events = 'stream' in result ? await streamOutput(sdkReader = result.stream.getReader(), out, abort.signal, modelId) : plainOutput(result, out, modelId);
            if (abort.signal.aborted) providerFail('cancelled');
            return events;
          } catch (error) {
            if (abort.signal.aborted) providerFail('cancelled');
            if (error instanceof ResearchProviderError && error.code === 'capability_unavailable') throw error;
            providerFail('invalid_provider_output');
          } finally {
            signal.removeEventListener('abort', cancel);
            cancel();
            await sdkReader?.cancel().catch(() => {});
            sdkReader?.releaseLock();
            await wireReader?.cancel().catch(() => {});
            wireReader?.releaseLock();
            pending.delete(codecRequestId);
          }
        } });
        return preparation;
      } catch (error) {
        cancel();
        if (error instanceof ResearchProviderError) throw error;
        providerFail('capability_unavailable');
      } finally {
        preparing--;
      }
    },
    decode(prepared: ExchangePreparation, body: ReadableStream<Uint8Array>, signal: AbortSignal) {
      const state = pending.get(prepared.codecRequestId);
      if (!state || prepared.stream !== stream || state.hash !== bodyHash(prepared.nativeBody)) providerFail('invalid_input');
      return state.decode(body, signal);
    },
    release(prepared: ExchangePreparation) {
      const state = pending.get(prepared.codecRequestId);
      if (state && prepared.stream === stream && state.hash === bodyHash(prepared.nativeBody)) state.cancel();
    },
  };
}

/** Core owns the real request, credentials and token accounting policy. */
export function createResponsesResearchCodec(modelId: string, stream: boolean, policy: Omit<ResearchInputTokenPolicy, 'dialect'> & { dialect: 'openai_responses' }) {
  const dialect = 'openai_responses' as const;
  if (!policy || policy.modelId !== modelId || policy.dialect !== dialect || typeof policy.upperBound !== 'function')
    providerFail('capability_unavailable');
  const tokenBoundRevision = policy.revision;
  providerId(tokenBoundRevision);
  const codec = createResponsesCodec(modelId, stream);
  return {
    version: RESPONSES_CODEC_VERSION, dialect, modelId, tokenBoundRevision, streaming: stream, resumableNativeState: false,
    async prepare(raw: ProviderStep, instruction: string): Promise<ResearchPreparedStep> {
      const step = parseProviderStep(raw);
      const prepared = await codec.prepare(step, instruction);
      try {
        const { codecRequestId, nativeBody } = prepared;
        const inputTokenUpperBound = policy.upperBound(step, nativeBody);
        providerInteger(inputTokenUpperBound, 1, 1_000_000);
        return { codecRequestId, nativeBody, stream, inputTokenUpperBound, tokenBoundRevision };
      } catch (error) {
        codec.release(prepared);
        throw error;
      }
    },
    async *decode(prepared: ResearchPreparedStep, body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncIterable<ProviderEvent> {
      if (!prepared.codecRequestId || prepared.tokenBoundRevision !== tokenBoundRevision) providerFail('invalid_input');
      const events = await codec.decode({ ...prepared, codecRequestId: prepared.codecRequestId }, body, signal);
      for (const event of events) {
        if (signal.aborted) providerFail('cancelled');
        yield event;
      }
    },
    release(prepared: ResearchPreparedStep) {
      if (prepared.codecRequestId && prepared.tokenBoundRevision === tokenBoundRevision)
        codec.release({ ...prepared, codecRequestId: prepared.codecRequestId });
    },
  };
}
