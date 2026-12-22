/** Actual first-party SDK codecs behind Core's prepared-body/response-stream
 * port. This module has no credential, real endpoint, fetch or TLS authority.
 * Real-model/accounting/native-continuity qualification remains a separate gate.
 */
import { createParser } from 'eventsource-parser';
import { randomUUID } from 'node:crypto';
import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4GenerateResult, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import type { AiDialect } from '../../ai-gateway/contracts.js';
import type { AiAgentDialect } from '../../ai-gateway/agent-ports.js';
import { AI_AGENT_LIMITS } from '../../ai-gateway/agent-wire.js';
import { researchInvalidArguments, type Json, type ProviderEvent, type ProviderStep } from '../contracts.js';
import { CHAT_REASONING_SIGNATURE, MAX_THINKING_SIGNATURE, parseProviderStep, providerDigest, providerId, providerInteger, providerJson, providerObject, PROVIDER_STEP_LIMITS,
  invalidResponse, ResearchProviderError, type ResearchProviderCodec } from '../provider-model.js';
import { matchUsage, nativeObject, tokenCount } from './native-response.js';

import { RESEARCH_SDK_CODEC_VERSION } from '../provider-model.js';
export { RESEARCH_SDK_CODEC_VERSION };
const PLACEHOLDER = 'KEYLESS_CORE_CODEC_NO_SERVER_CREDENTIAL';
const BASE = 'https://keyless-codec.invalid';
function fail(code: 'invalid_input'|'invalid_provider_output'|'capability_unavailable'|'cancelled'|'budget_exhausted'|'provider_failure',cause?:unknown):never{
  throw cause === undefined ? new ResearchProviderError(code) : new ResearchProviderError(code,{cause});
}
/** A transport failure (the connection dropped before a whole response arrived) reaches decode through the response body, often
 * wrapped by the SDK. It is a provider failure, not invalid provider output; the step's outcome stays unknown either way. The transport
 * error is returned rather than only tested, so the step's diagnostic keeps the provider's own identity (migration 065). */
function transportFailure(error: unknown): unknown | null {
  for (let current = error, depth = 0; current && typeof current === 'object' && depth < 8; current = (current as { cause?: unknown }).cause, depth++)
    if ((current as { name?: unknown }).name === 'AiConnectionError') return current;
  return null;
}
function deferred<T>(){let resolve!:(value:T)=>void,reject!:(error:unknown)=>void;
  const promise=new Promise<T>((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}
/** A trusted server implementation, never a browser/model value or an inferred
 * universal tokenizer. It must be qualified for this exact model/protocol.
 */
export interface ResearchInputTokenPolicy {
  readonly revision:string;
  readonly modelId:string;
  readonly dialect:AiAgentDialect;
  upperBound(step:ProviderStep,nativeBody:string):number;
}
interface Pending {
  body:string;stream:boolean;response:ReturnType<typeof deferred<Response>>;abort:AbortController;
  job:Promise<LanguageModelV4GenerateResult | Awaited<ReturnType<LanguageModelV4['doStream']>>>;
  digest:string;decoded:boolean;
  cancelResponse?:()=>void;
}

function chatUsage(value: unknown) {
  const usage = nativeObject(value);
  const input = tokenCount(usage.prompt_tokens);
  const output = tokenCount(usage.completion_tokens);
  if (usage.total_tokens != null && tokenCount(usage.total_tokens) !== input + output) invalidResponse('usage_invalid');
  return { input, output };
}

function anthropicUsage(usage: Record<string, unknown>) {
  if (usage.iterations != null && (!Array.isArray(usage.iterations) || usage.iterations.length)) fail('capability_unavailable');
  const input = tokenCount(usage.input_tokens) + tokenCount(usage.cache_creation_input_tokens ?? 0) + tokenCount(usage.cache_read_input_tokens ?? 0);
  return { input, output: tokenCount(usage.output_tokens) };
}

/** A provider-signed thinking block: the SDK keeps the signature in Anthropic provider metadata. Without it the block cannot be replayed,
 * so the step fails closed rather than storing reasoning that a later step could not send back (AR2 thinking, ADR-056/067). */
function thinkingSignature(metadata: unknown): string {
  const anthropic = metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>).anthropic : undefined;
  const signature = anthropic && typeof anthropic === 'object' ? (anthropic as Record<string, unknown>).signature : undefined;
  if (typeof signature !== 'string' || !signature.trim() || signature.length > MAX_THINKING_SIGNATURE) fail('invalid_provider_output');
  return signature;
}
/** reasoning_content of a chat-format reply ('message') or stream chunk ('delta'): DeepSeek, Kimi, GLM and Qwen return it beside content. */
function chatReasoning(choices: unknown, key: 'message' | 'delta'): string {
  if (!Array.isArray(choices) || !choices.length) return '';
  const choice: unknown = choices[0];
  if (!choice || typeof choice !== 'object') return '';
  const part = (choice as Record<string, unknown>)[key];
  if (!part || typeof part !== 'object') return '';
  const text = (part as Record<string, unknown>).reasoning_content;
  if (text === undefined || text === null) return '';
  if (typeof text !== 'string') fail('invalid_provider_output');
  return text;
}

/**
 * Each assistant message goes back with the reasoning it was written with, as reasoning_content beside its content (the SDK serialiser has
 * no such field). Kimi, GLM and Qwen need it to keep their reasoning across a tool loop; DeepSeek refuses a thinking request with tools
 * unless every assistant message has the field, so Core gives DeepSeek an empty reasoning part where none is kept. Once any assistant
 * message has a reasoning part, all of them carry the field, empty where nothing is kept. A step with no reasoning at all is left as it is,
 * because endpoints that never think may refuse the unknown field.
 */
function withChatReasoning(body: string, step: ProviderStep): string {
  const assistantMessages = step.messages.filter(message => message.role === 'assistant');
  if (!assistantMessages.some(message => message.parts.some(part => part.kind === 'reasoning'))) return body;
  const reasonings = assistantMessages.map(message => message.parts.flatMap(part => part.kind === 'reasoning' ? [part.text] : []).join(''));
  const parsed = JSON.parse(body) as { messages?: unknown };
  if (!Array.isArray(parsed.messages)) fail('invalid_input');
  const assistants = parsed.messages.filter((message): message is Record<string, unknown> =>
    !!message && typeof message === 'object' && (message as Record<string, unknown>).role === 'assistant');
  if (assistants.length !== reasonings.length) fail('invalid_input');
  assistants.forEach((message, index) => { message.reasoning_content = reasonings[index]; });
  return JSON.stringify(parsed);
}

function streamMetadata(dialect: AiDialect, modelId: string) {  let modelSeen = false;
  let stopReason: string | undefined;
  let chatTerminal: ReturnType<typeof chatUsage> | undefined;
  let anthropicStart: Record<string, unknown> | undefined;
  let anthropicDelta: Record<string, unknown> | undefined;
  let anthropicStopped = false;

  function observe(value: unknown) {
    const frame = nativeObject(value);
    if (dialect === 'openai') {
      if (Object.hasOwn(frame, 'model')) {
        if (frame.model !== modelId) invalidResponse('model_identity');
        modelSeen = true;
      }
      if (!Array.isArray(frame.choices) || frame.choices.length > 1) fail('invalid_provider_output');
      const choice = frame.choices.length ? nativeObject(frame.choices[0]) : undefined;
      if (choice && stopReason) invalidResponse('stream_order');
      if (typeof choice?.finish_reason === 'string') stopReason = choice.finish_reason;
      if (frame.usage != null && stopReason) { if (chatTerminal) invalidResponse('stream_order'); chatTerminal = chatUsage(frame.usage); }
      return;
    }

    if (frame.type === 'ping') return;
    if (anthropicStopped || (stopReason && frame.type !== 'message_stop')) fail('invalid_provider_output');
    if (frame.type === 'message_start') {
      const message = nativeObject(frame.message);
      if (anthropicStart) invalidResponse('stream_order');
      if (message.model !== modelId) invalidResponse('model_identity');
      anthropicStart = nativeObject(message.usage);
      tokenCount(anthropicStart.input_tokens);
      modelSeen = true;
    } else if (frame.type === 'message_delta') {
      if (!anthropicStart) fail('invalid_provider_output');
      const delta = nativeObject(frame.delta);
      if (typeof delta.stop_reason === 'string') {
        stopReason = delta.stop_reason;
        anthropicDelta = nativeObject(frame.usage);
        tokenCount(anthropicDelta.output_tokens);
      }
    } else if (frame.type === 'message_stop') {
      if (!stopReason) fail('invalid_provider_output');
      anthropicStopped = true;
    }
  }

  function finish(part: Extract<LanguageModelV4StreamPart, { type: 'finish' }>) {
    if (!modelSeen) invalidResponse('model_identity');
    if (!stopReason || part.finishReason.raw !== stopReason) invalidResponse('finish');
    if (dialect === 'openai') {
      if (!chatTerminal) invalidResponse('usage_missing');
      return matchUsage(part.usage, chatTerminal.input, chatTerminal.output);
    }
    if (!anthropicStart || !anthropicDelta || !anthropicStopped) fail('invalid_provider_output');
    const { input, output } = anthropicUsage({ ...anthropicStart, ...anthropicDelta });
    return matchUsage(part.usage, input, output);
  }

  return { observe, finish };
}

// Local grammar compilers may expand maxLength into one rule per character. The registry
// still validates the original schema before executing any model-generated tool arguments.
function localToolSchema(schema:Json):Json {
  if (!schema || typeof schema!=="object" || Array.isArray(schema)) return schema;
  const projected={...schema};
  if (schema.type==="string") {
    const bounds=[];
    for (const [key,label] of [["minLength","Minimum"],["maxLength","Maximum"]] as const) {
      if (typeof schema[key]==="number" && schema[key]>1024) {
        bounds.push(label+" "+schema[key]+" characters.");
        delete projected[key];
      }
    }
    if (bounds.length) projected.description=[schema.description,...bounds].filter(Boolean).join(" ");
  }
  if (schema.properties && typeof schema.properties==="object" && !Array.isArray(schema.properties))
    projected.properties=Object.fromEntries(Object.entries(schema.properties).map(([key,value])=>[key,localToolSchema(value)]));
  if (schema.items) projected.items=localToolSchema(schema.items);
  for (const key of ["anyOf","oneOf","allOf"]) if (Array.isArray(schema[key])) projected[key]=schema[key].map(localToolSchema);
  return projected;
}

export function createResearchSdkCodec(options:{dialect:AiDialect;modelId:string;stream:boolean;deviceGrammar?:boolean;policy:ResearchInputTokenPolicy;maxPending?:number}):ResearchProviderCodec{
  providerId(options.policy.revision);providerInteger(options.maxPending??8,1,32);
  if(options.policy.modelId!==options.modelId||options.policy.dialect!==options.dialect)fail('capability_unavailable');
  const dialect=options.dialect,modelId=options.modelId,stream=options.stream,policy=options.policy;
  const states=new Map<string,Pending>(),maximumPending=options.maxPending??8;
  let preparing=0;
  function model(fetch:typeof globalThis.fetch):LanguageModelV4{
    return dialect==='openai'?createOpenAI({apiKey:PLACEHOLDER,baseURL:BASE+'/v1',fetch}).chat(modelId)
      :createAnthropic({apiKey:PLACEHOLDER,baseURL:BASE+'/v1',fetch}).languageModel(modelId);
  }
  function nativeBody(raw:string):string{
    const body=JSON.parse(raw) as Record<string,unknown>;
    if(body.model!==modelId)fail('invalid_input');
    if(body.stream===undefined)body.stream=false;
    if(body.stream!==stream)fail('invalid_input');
    if(dialect==='openai'){
      for(const [key,expected] of [['store',false],['n',1],['parallel_tool_calls',false]] as const){
        if(body[key]!==undefined&&body[key]!==expected)fail('capability_unavailable');body[key]=expected;
      }
    }else if(Array.isArray(body.system)){
      if(body.system.length!==1)fail('capability_unavailable');
      providerObject(body.system[0],['type','text']);if(body.system[0].type!=='text'||typeof body.system[0].text!=='string')fail('capability_unavailable');
      body.system=body.system[0].text;
    }
    return providerJson(body);
  }
  function callOptions(step:ProviderStep,instruction:string,signal:AbortSignal):LanguageModelV4CallOptions{
    if(step.continuationId!==null)fail('capability_unavailable');
    const prompt:LanguageModelV4CallOptions['prompt']=[{role:'system',content:instruction}];
    // Signed thinking goes back only to the assistant turn whose tool results are still pending, and only on the Anthropic wire. Earlier
    // turns may drop it (the API ignores them), which keeps the request body bounded.
    const lastAssistant=step.messages.reduce((last,message,index)=>message.role==='assistant'?index:last,-1);
    for(const [index,message] of step.messages.entries()){
      // A user message goes as one text. OpenAI-compatible endpoints such as DeepSeek take only string user content, and the SDK sends
      // several parts as a content array, which the agent wire refuses. Several parts are pieces of one text (a long workspace snapshot).
      if(message.role==='user')prompt.push({role:'user',content:[{type:'text',text:message.parts.map(part=>{
        if(part.kind!=='text')fail('invalid_input');return part.text;
      }).join('')}]});
      else if(message.role==='assistant'){
        const content:Extract<LanguageModelV4CallOptions['prompt'][number],{role:'assistant'}>['content']=[];
        for(const part of message.parts){
          if(part.kind==='text')content.push({type:'text',text:part.text});
          else if(part.kind==='reasoning'){
            // Chat-format reasoning goes back as reasoning_content once the SDK has serialised the message (withChatReasoning); a signed
            // block never goes to a chat-format endpoint, and chat-format reasoning never becomes an Anthropic thinking block.
            if((dialect==='anthropic')===(part.signature===CHAT_REASONING_SIGNATURE))fail('capability_unavailable');
            if(dialect!=='anthropic')continue;
            if(index!==lastAssistant)continue;
            content.push({type:'reasoning',text:part.text,providerOptions:{anthropic:{signature:part.signature}}});
          }
          else if(part.kind==='tool_call')content.push({type:'tool-call',toolCallId:part.callId,toolName:part.name,input:part.input});
          else fail('invalid_input');
        }
        prompt.push({role:'assistant',content});
      }
      else prompt.push({role:'tool',content:message.parts.map(part=>{
        if(part.kind!=='tool_result')fail('invalid_input');
        return {type:'tool-result' as const,toolCallId:part.callId,toolName:part.name,output:{type:'json' as const,value:part.result as unknown as Json}};
      })});
    }
    return {prompt,tools:step.tools.map(tool=>({type:'function' as const,name:tool.name,description:tool.description,
      inputSchema:options.deviceGrammar?localToolSchema(tool.inputSchema) as typeof tool.inputSchema:tool.inputSchema})),
      maxOutputTokens:step.maxOutputTokens,abortSignal:signal,includeRawChunks:true,
      ...(dialect==='anthropic'?{providerOptions:{anthropic:{toolStreaming:false}}}:{})};
  }
  function reason(value:string):'stop'|'tool_calls'|'length'{
    if(value==='stop')return 'stop';if(value==='tool-calls')return 'tool_calls';if(value==='length')return 'length';invalidResponse('finish');
  }
  function tool(part:{toolCallId:string;toolName:string;input:string;providerExecuted?:boolean}):ProviderEvent{
    if(part.providerExecuted)fail('capability_unavailable');
    try { providerId(part.toolCallId); providerId(part.toolName); } catch { invalidResponse('tool_shape'); }
    // Arguments that are not a bounded JSON object become the invalid-arguments marker: the registry refuses that one call and the
    // model can correct it, instead of the whole reply being rejected.
    let input:Json;try{input=JSON.parse(providerJson(JSON.parse(part.input))) as Json;}catch{input=researchInvalidArguments();}
    if(input===null||typeof input!=='object'||Array.isArray(input))input=researchInvalidArguments();
    return {kind:'tool_call',callId:part.toolCallId,name:part.toolName,input};
  }
  return {
    version:RESEARCH_SDK_CODEC_VERSION,dialect,modelId,streaming:stream,resumableNativeState:false,tokenBoundRevision:policy.revision,
    async prepare(raw,instruction){
      if(states.size+preparing>=maximumPending)fail('budget_exhausted');
      preparing++;
      try{
      const step=parseProviderStep(raw),response=deferred<Response>(),captured=deferred<string>(),abort=new AbortController();
      void response.promise.catch(()=>{});
      let fetched=false;
      const fetch:typeof globalThis.fetch=async(input,init)=>{
        if(fetched||String(input)!==(dialect==='openai'?BASE+'/v1/chat/completions':BASE+'/v1/messages')||init?.method!=='POST'||typeof init.body!=='string')fail('capability_unavailable');
        fetched=true;captured.resolve(nativeBody(init.body));return response.promise;
      };
      const sdk=model(fetch),sdkOptions=callOptions(step,instruction,abort.signal);
      const job:Pending['job']=Promise.resolve(stream?sdk.doStream(sdkOptions):sdk.doGenerate(sdkOptions));
      // Capture every SDK rejection, including release before a response exists.
      void job.catch(error=>captured.reject(error));
      let requestId:string|undefined;
      try{
        const body=dialect==='openai'?withChatReasoning(await captured.promise,step):await captured.promise,bound=policy.upperBound(step,body);providerInteger(bound,1,1000000);
        requestId=randomUUID();const digest=providerDigest({body,stream,policy:policy.revision,bound});
        states.set(requestId,{body,stream,response,abort,job,digest,decoded:false});
        return {nativeBody:body,stream,inputTokenUpperBound:bound,tokenBoundRevision:policy.revision,codecRequestId:requestId};
      }catch(error){abort.abort();response.reject(error);if(requestId)states.delete(requestId);throw error;}
      }finally{preparing--;}
    },
    async *decode(prepared,body,signal,onReasoningStarted){
      if(!prepared.codecRequestId)fail('invalid_input');
      const state=states.get(prepared.codecRequestId);
      if(!state||state.decoded||state.digest!==providerDigest({body:prepared.nativeBody,stream:prepared.stream,
        policy:prepared.tokenBoundRevision,bound:prepared.inputTokenUpperBound}))fail('invalid_input');
      state.decoded=true;
      const wireReader=body.getReader();
      state.cancelResponse=()=>{void wireReader.cancel(new ResearchProviderError('cancelled')).catch(()=>{});};
      // The Chat SDK buffers reasoning-only frames until the first answer/tool delta.
      // Observe just the start of the stream. The SDK still receives the original bytes.
      const decoder=new TextDecoder('utf-8',{fatal:true});
      let observe=state.stream && dialect==='openai' && onReasoningStarted ? createParser({
        maxBufferSize:PROVIDER_STEP_LIMITS.outputBytes,
        onEvent({data}){
          if (!observe || signal.aborted || state.abort.signal.aborted) return;
          const frame=nativeObject(JSON.parse(data));
          if(frame.model!==modelId || frame.error || !Array.isArray(frame.choices) || frame.choices.length!==1) {
            observe=null;
            return;
          }
          const choice=nativeObject(frame.choices[0]), delta=nativeObject(choice.delta);
          if(choice.index!==0 || choice.finish_reason || delta.content || delta.tool_calls) {observe=null;return;}
          const text=chatReasoning(frame.choices,'delta');
          if(text.trim() && text.length<=PROVIDER_STEP_LIMITS.reasoningChars){
            observe=null;
            onReasoningStarted?.();
            onReasoningStarted=undefined;
          }
        }
      }) : null;
      let wireBytes=0;
      const responseBody=new ReadableStream<Uint8Array>({
        async pull(controller){
          const next=await wireReader.read();
          if(next.done)controller.close();
          else {
            wireBytes+=next.value.byteLength;
            if(wireBytes>(state.stream?AI_AGENT_LIMITS.streamBytes:AI_AGENT_LIMITS.bufferedBytes))fail('invalid_provider_output');
            if(observe) {
              try { observe.feed(decoder.decode(next.value,{stream:true})); }
              catch { observe=null; } // Only the regular decoder can accept or reject the response.
            }
            controller.enqueue(next.value);
          }
        },
        cancel(reason){return wireReader.cancel(reason);},
      });
      const abort=()=>{state.abort.abort();state.response.reject(new ResearchProviderError('cancelled'));void wireReader.cancel(signal.reason).catch(()=>{});};
      signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
      let reader:ReadableStreamDefaultReader<LanguageModelV4StreamPart>|undefined;
      try{
        if(signal.aborted||state.abort.signal.aborted)fail('cancelled');
        state.response.resolve(new Response(responseBody,{status:200,headers:{'content-type':state.stream?'text/event-stream':'application/json'}}));
        const result=await state.job;
        if(signal.aborted||state.abort.signal.aborted)fail('cancelled');
        const events: ProviderEvent[] = [];
        if(!state.stream){
          const value=result as LanguageModelV4GenerateResult;
          const raw=nativeObject(value.response?.body);
          if(raw.model!==modelId)invalidResponse('model_identity');
          const native=dialect==='openai'?chatUsage(raw.usage):anthropicUsage(nativeObject(raw.usage));
          let reasoning:Extract<ProviderEvent,{kind:'reasoning'}>|null=null;
          if(dialect==='openai'){
            const chat=chatReasoning(raw.choices,'message');
            if(chat)reasoning={kind:'reasoning',text:chat,signature:CHAT_REASONING_SIGNATURE};
          }
          for(const part of value.content){
            if(part.type==='text')events.push({kind:'text_delta',text:part.text});
            else if(part.type==='tool-call')events.push(tool(part));
            // One signed thinking block per reply: a second block cannot be merged without inventing a signature, so it fails closed.
            else if(part.type==='reasoning'){
              if(dialect!=='anthropic'||reasoning)fail('capability_unavailable');
              reasoning={kind:'reasoning',text:part.text,signature:thinkingSignature(part.providerMetadata)};
            }
            else fail('capability_unavailable');
          }
          if(reasoning)events.unshift(reasoning);
          events.push({kind:'finish',reason:reason(value.finishReason.unified),...matchUsage(value.usage,native.input,native.output),continuationId:null});
        }else{
          const value=result as Awaited<ReturnType<LanguageModelV4['doStream']>>;
          const metadata=streamMetadata(dialect,modelId);
          let reasoningText='',reasoningSignature:string|null=null,reasoningOpen=false,chatReasoningText='';
          // Signal arrival only. Never send unverified reasoning text or signatures to the draft.
          const observeReasoning=(delta:string)=>{
            if(onReasoningStarted && delta.trim()){onReasoningStarted();onReasoningStarted=undefined;}
          };
          reader=value.stream.getReader();let terminal=false,frames=0;
          for(;;){
            const next=await reader.read();if(signal.aborted||state.abort.signal.aborted)fail('cancelled');if(next.done)break;
            const part=next.value;if(terminal||++frames>PROVIDER_STEP_LIMITS.events)fail('invalid_provider_output');
            if(part.type==='raw'){
              metadata.observe(part.rawValue);
              if(dialect==='openai'){
                const delta=chatReasoning(nativeObject(part.rawValue).choices,'delta');
                chatReasoningText+=delta;
                if(chatReasoningText.length>PROVIDER_STEP_LIMITS.reasoningChars)fail('invalid_provider_output');
                observeReasoning(delta);
              }
            }
            // ADR-072: streamed text goes on as it arrives, so the run's draft grows while the model writes; the provider service still
            // holds every result back until the step settles. Tool calls and the finish stay buffered for the end-of-stream checks below.
            else if(part.type==='text-delta'){if(signal.aborted||state.abort.signal.aborted)fail('cancelled');yield {kind:'text_delta',text:part.delta};}
            else if(part.type==='tool-call')events.push(tool(part));
            else if(part.type==='reasoning-start'){
              // Signed thinking is never an answer draft: it is buffered and replayed, not yielded as text.
              if(dialect!=='anthropic'||reasoningOpen)fail('capability_unavailable');reasoningOpen=true;
            }
            else if(part.type==='reasoning-delta'){
              if(dialect!=='anthropic')fail('capability_unavailable');
              if(part.providerMetadata!==undefined)reasoningSignature=thinkingSignature(part.providerMetadata);
              reasoningText+=part.delta;
              if(reasoningText.length>PROVIDER_STEP_LIMITS.reasoningChars)fail('invalid_provider_output');
              observeReasoning(part.delta);
            }
            else if(part.type==='reasoning-end'){if(dialect!=='anthropic'||!reasoningOpen)fail('capability_unavailable');reasoningOpen=false;}
            else if(part.type==='finish'){
              terminal=true;
              // The signature may arrive on the last delta, after which the block is complete.
              // Claude 5 returns signed thinking with no text by default; the signed block must still go back unchanged on the next step.
              if(reasoningSignature)events.unshift({kind:'reasoning',text:reasoningText,signature:reasoningSignature});
              else if(chatReasoningText)events.unshift({kind:'reasoning',text:chatReasoningText,signature:CHAT_REASONING_SIGNATURE});
              events.push({kind:'finish',reason:reason(part.finishReason.unified),...metadata.finish(part),continuationId:null});
            }
            else if(part.type==='error')invalidResponse('sdk_event');
            else if(part.type==='custom'&&dialect==='anthropic'&&part.kind==='anthropic.message_start'){/* parsed native message identity, no tool/effect */}
            else if(!['stream-start','response-metadata','text-start','text-end','tool-input-start','tool-input-delta','tool-input-end','raw'].includes(part.type))fail('capability_unavailable');
          }
          if(!terminal)invalidResponse('finish');
        }
        for (const event of events) {
          if(signal.aborted||state.abort.signal.aborted)fail('cancelled');
          yield event;
        }
      }catch(error){
        if(signal.aborted||state.abort.signal.aborted)fail('cancelled');
        const dropped=transportFailure(error);
        if(dropped)fail('provider_failure',dropped);
        if(error instanceof ResearchProviderError && (error.code==='capability_unavailable'||error.code==='invalid_provider_output'))throw error;
        invalidResponse('decode');
      }finally{
        signal.removeEventListener('abort',abort);await reader?.cancel().catch(()=>{});reader?.releaseLock();
        await wireReader.cancel().catch(()=>{});wireReader.releaseLock();
        state.abort.abort();states.delete(prepared.codecRequestId);
      }
    },
    release(prepared){
      if(!prepared?.codecRequestId)return;const state=states.get(prepared.codecRequestId);if(!state)return;
      state.abort.abort();state.cancelResponse?.();state.response.reject(new ResearchProviderError('cancelled'));states.delete(prepared.codecRequestId);
    },
  };
}
