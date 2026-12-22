import { ReadProgress } from '../read-progress.js';
/**
 * ADR-070: the selected agent runtime. The AI SDK ToolLoopAgent orchestrates the model–tool loop over Core-owned services only: every
 * model step goes through ResearchProviderService (admission, accounting, egress), every tool through ResearchToolRegistry, state through
 * ResearchAgentStore and human grants through ResearchAgentOperations. The SDK gets no provider SDK, key, URL, fetch or default model:
 * its model is the Core step below, and its own network, telemetry, download and approval paths are closed.
 */
import { ToolLoopAgent, isStepCount, jsonSchema, tool, type ModelMessage, type ToolSet } from 'ai';
import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4GenerateResult } from '@ai-sdk/provider';
import type { AgentErrorCode, CoreExecutionContext, Json, ModelPart, ProviderEvent, ProviderStep, ReaderAnswerIssue, ToolResult } from '../contracts.js';
import { freezeRun } from '../contracts.js';
import { fitMessageCount } from '../context-budget.js';
import { PROVIDER_STEP_LIMITS, checkedRegistry, MAX_STEP_OUTPUT_TOKENS, MAX_THINKING_SIGNATURE, providerDigest, providerId, providerInteger, providerJson, providerObject, providerStepDiagnostic, providerString, ResearchProviderError } from '../provider-model.js';
import type { ResearchProviderService } from '../provider-service.js';
import { advertisedResearchTools, InvestigationInterrupted, ResearchReadPaused, ResearchToolError, type ResearchToolRegistry } from '../tool-registry.js';
import type { ResearchAgentStore } from '../store.js';
import { refusalForModel } from '../tool-refusal.js';
import type { ResearchAgentOperations, ResearchOperationReceipt } from '../operations.js';
import { researchTurnHistory } from '../run-executor.js';
import { isStrictEvidenceScope } from '../contracts.js';
import { withoutReaderReceiptIds } from '../reader-answer.js';

const OWNER = 'academiccloud.ai-sdk.core.v1';
type History = ProviderStep['messages'];
type Call = Extract<ModelPart, { kind: 'tool_call' }>;
type Finish = Extract<ProviderEvent, { kind: 'finish' }>;
type Phase = 'ready' | 'model_pending' | 'tools_pending' | 'completed' | 'partial' | 'failed' | 'waiting_approval';
interface Checkpoint {
  owner: typeof OWNER; runId: string; registryVersion: string; systemInstructionId: string; maxOutputTokens: number;
  userText: string; nextModelStep: number; phase: Phase; history: History; pendingCalls: Call[]; approvalContextIds: string[];
  pendingCommits?: Array<{ approvalId: string; proposalId: string; operationKey: string }>;
  readerAnswerIssue?: ReaderAnswerIssue;
  reversedQuotePage?: number;
}
export interface CoreToolLoopPorts {
  provider: Pick<ResearchProviderService, 'capabilities' | 'streamStep'>;
  tools: Pick<ResearchToolRegistry, 'registry' | 'execute' | 'resolveToolResult'>;
  store: ResearchAgentStore;
  /** Read-only genuine grants and rejections; confirmation remains in authenticated human UI. */
  operations?: Pick<ResearchAgentOperations, 'approvedForResume'> & Partial<Pick<ResearchAgentOperations, 'revokedForResume' | 'approvalsForResume' | 'withdrawUnapplied'>>;
  /** Optional read-only diagnostic lookup from the Core step ledger to distinguish transient upstream errors from permanent failures. */
  latestStepError?: (accountId: string, runId: string) => { providerErrorCode: string | null } | null;
  systemInstructionId: string;
  pauseRequested?: () => boolean;
  maxOutputTokens: number;
}
export interface CoreToolLoopResult { status: 'completed' | 'partial' | 'waiting_approval' | 'paused'; text: string; modelSteps: number }
const detached = <T,>(value: T): T => JSON.parse(providerJson(value)) as T;
function fail(code: AgentErrorCode): never { throw new ResearchProviderError(code); }
const placeholder: ToolResult<Json> = { ok: false, error: { code: 'invalid_input', retry: 'never', messageKey: 'research_agent.invalid_input' } };

// Keep the stored operation envelope out of the model summary when the receipt identifies a more specific write.
export function confirmedWriteSummary(receipt: Pick<ResearchOperationReceipt, 'operation' | 'outcome'>) {
  const { researchWorkspace, workstationWrite, privateOcrBook } = receipt.outcome;
  const action = researchWorkspace?.action ?? workstationWrite?.action;
  return { ...(action ? { action } : { operation: receipt.operation, action: null }),
    manuscriptRevision: researchWorkspace?.manuscriptRevision ?? null, privateOcrBook };
}

/** Claimed context comes from authenticated Core code. The public call accepts
 * user text only; environment, native history, effects and approvals stay Core-owned. */
export function createCoreToolLoopSession(ports: CoreToolLoopPorts, claimed: CoreExecutionContext) {
  providerId(ports.systemInstructionId); providerInteger(ports.maxOutputTokens, 1, MAX_STEP_OUTPUT_TOKENS);
  const principal = Object.freeze({ accountId: claimed.authenticatedAccountId, authRevision: claimed.authRevision });
  const original = Object.freeze({ ...claimed });
  const envelope = freezeRun(ports.store.load(principal, original.runId).envelope);
  const envelopeDigest = providerDigest(envelope);
  const discussion = envelope.scope.kind === 'shared_page';
  const task = envelope.scope.kind === 'shared_task';
  const checkedSelection = discussion || task;
  const readerPage = envelope.scope.kind === 'reader_page';
  const registry = checkedRegistry(ports.tools.registry);
  if (registry.version !== envelope.registryVersion) fail('capability_unavailable');
  const controller = new AbortController();
  const context = Object.freeze({ ...original, signal: controller.signal });
  let busy = false, checkpoint: Checkpoint | null = null, fatal: ResearchProviderError | null = null, waitingApproval = false;
  const progress = new ReadProgress();
  const isRead = (name: string) => registry.tools.some(tool => tool.name === name && tool.effect === 'read');
  const advertisedTools = () => advertisedResearchTools(registry, envelope, checkpoint!.systemInstructionId);
  let lastModelEvidence: string | null = null, lastModelHadTools = false;
  const current = () => ports.store.inRunTransaction(context, run => {
    if (providerDigest(run.envelope) !== envelopeDigest || run.leaseEpoch !== original.leaseEpoch) fail('lease_lost');
    return run;
  });
  const persist = (next: Checkpoint, status: 'running' | 'paused' | 'completed' | 'partial' | 'failed' | 'waiting_approval' = 'running', finalAnswer?: string, reason?: string) => {
    const live = current();
    // checkpoint itself is transactional. A terminal checkpoint deliberately
    // relinquishes the lease, so an outer active-context transaction is invalid.
    ports.store.checkpoint(context, live.revision, { ...live, status }, detached(next) as unknown as Json, finalAnswer, reason);
    checkpoint = detached(next);
  };
  const load = (): Checkpoint | null => {
    if (envelope.devicePageOcr) return null;
    const raw = ports.store.privateCheckpoint(principal, envelope.runId);
    if (raw === null) return null;
    providerObject(raw, ['owner','runId','registryVersion','systemInstructionId','maxOutputTokens','userText','nextModelStep','phase','history','pendingCalls','approvalContextIds'], ['readerAnswerIssue','pendingCommits','reversedQuotePage']);
    const value = detached(raw) as unknown as Checkpoint;
    if (value.owner !== OWNER || value.runId !== envelope.runId || value.registryVersion !== registry.version
      || value.systemInstructionId !== ports.systemInstructionId || value.maxOutputTokens !== ports.maxOutputTokens) fail('context_conflict');
    providerString(value.userText, 120000); providerInteger(value.nextModelStep, 1, envelope.budget.maxModelSteps + 1);
    if (value.reversedQuotePage!==undefined) providerInteger(value.reversedQuotePage,1,9999999);
    if (!['ready','model_pending','tools_pending','completed','partial','failed','waiting_approval'].includes(value.phase)
      || !Array.isArray(value.history) || !Array.isArray(value.pendingCalls) || !Array.isArray(value.approvalContextIds)) fail('context_conflict');
    if (value.readerAnswerIssue && (!readerPage || !['output_limit','source_read_failed','source_access_denied'].includes(value.readerAnswerIssue))) fail('context_conflict');
    if (value.pendingCommits) {
      if (!Array.isArray(value.pendingCommits)) fail('context_conflict');
      for (const entry of value.pendingCommits) {
        providerObject(entry, ['approvalId','proposalId','operationKey']);
        providerId(entry.approvalId); providerId(entry.proposalId); providerId(entry.operationKey);
      }
    }
    for (const id of value.approvalContextIds) providerId(id);
    return value;
  };
  /** A signed thinking block's signature is the only provider option this loop accepts, and only from the Anthropic wire. */
  const reasoningSignature = (options: unknown): string => {
    if (!options || typeof options !== 'object' || Array.isArray(options)) fail('capability_unavailable');
    const keys = Object.keys(options); if (keys.length !== 1 || keys[0] !== 'anthropic') fail('capability_unavailable');
    const values = (options as Record<string, unknown>).anthropic;
    if (!values || typeof values !== 'object' || Array.isArray(values)) fail('capability_unavailable');
    const signature = (values as Record<string, unknown>).signature;
    if (Object.keys(values).length !== 1 || typeof signature !== 'string' || !signature.trim() || signature.length > MAX_THINKING_SIGNATURE) fail('capability_unavailable');
    return signature;
  };
  // Reject SDK-only instructions, hosted/media/thinking content and native
  // approval responses. Stored tool result JSON is never trusted as authority.
  const fromSdk = (prompt: LanguageModelV4CallOptions['prompt']): History => prompt.map(message => {
    if (message.role === 'system' || message.providerOptions && Object.keys(message.providerOptions).length) fail('capability_unavailable');
    return { role: message.role, parts: message.content.map(part => {
      // The SDK carries a signed thinking block's signature in Anthropic provider options; nothing else may travel there.
      if (part.type === 'reasoning' && message.role === 'assistant')
        return { kind: 'reasoning', text: part.text, signature: reasoningSignature(part.providerOptions) };
      if (part.providerOptions && Object.keys(part.providerOptions).length) fail('capability_unavailable');
      if (part.type === 'text' && message.role !== 'tool') return { kind: 'text', text: part.text };
      if (part.type === 'tool-call' && message.role === 'assistant' && !part.providerExecuted)
        return { kind: 'tool_call', callId: part.toolCallId, name: part.toolName, input: detached(part.input) as Json };
      if (part.type === 'tool-result' && message.role === 'tool')
        return { kind: 'tool_result', callId: part.toolCallId, name: part.toolName, result: detached(placeholder) };
      return fail('capability_unavailable');
    }) as ModelPart[] };
  });
  const toSdk = async (history: History): Promise<ModelMessage[]> => {
    const messages: ModelMessage[] = [];
    for (const message of history) {
      if (message.role === 'user') {
        if (message.parts.some(part => part.kind !== 'text')) fail('invalid_input');
        messages.push({ role: 'user', content: message.parts.map(part => ({ type: 'text' as const, text: (part as Extract<ModelPart,{kind:'text'}>).text })) });
      } else if (message.role === 'assistant') {
        messages.push({ role: 'assistant', content: message.parts.map(part => part.kind === 'text' ? { type: 'text' as const, text: part.text }
          : part.kind === 'reasoning' ? { type: 'reasoning' as const, text: part.text, providerOptions: { anthropic: { signature: part.signature } } }
          : part.kind === 'tool_call' ? { type: 'tool-call' as const, toolCallId: part.callId, toolName: part.name, input: part.input } : fail('invalid_input')) });
      } else {
        for (const part of message.parts) {
          if (part.kind !== 'tool_result') fail('invalid_input');
          const stored = await ports.tools.resolveToolResult(context, { callId: part.callId, name: part.name }); current();
          messages.push({ role: 'tool', content: [{ type: 'tool-result', toolCallId: part.callId, toolName: part.name, output: { type: 'json', value: stored.result as Json } }] });
        }
      }
    }
    return messages;
  };
  const checkEvidence = async () => {
    const actual = [];
    for (const message of checkpoint!.history) for (const part of message.parts) if (part.kind === 'tool_result') {
      actual.push(await ports.tools.resolveToolResult(context, { callId: part.callId, name: part.name })); current();
    }
    current();
    return providerDigest(actual);
  };
  // The SDK may convert a thrown tool error into a tool result. Keep the pause local to this
  // invocation and exit before any subsequent tool or model dispatch, including on replay.
  const pause = new Error('pause_requested');
  let yielding = false, interrupted = false;
  const pauseAtBoundary = () => {
    if (interrupted || (!envelope.devicePageOcr && !fatal && ports.pauseRequested?.())) {
      yielding = true;
      throw pause;
    }
  };
  const refusedCode = (error: unknown) => error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code as AgentErrorCode : undefined;
  /** Core refused a change before writing it. Close that change and tell the model, so that the others and the answer continue. */
  const withdraw = (approvalId: string, code: AgentErrorCode | undefined): 'closed' | 'waiting' | undefined => {
    const closed = code && ports.operations?.withdrawUnapplied?.(context, approvalId, code);
    if (!closed) return closed === null ? 'waiting' : undefined;
    const { advice } = refusalForModel({ code: code!, retry: 'never', messageKey: '' }, {}, {}) as { advice: string };
    const pendingCommits = checkpoint!.pendingCommits?.filter(entry => entry.approvalId !== approvalId);
    persist({ ...checkpoint!, ...(pendingCommits && { pendingCommits }), approvalContextIds: [...checkpoint!.approvalContextIds, approvalId],
      history: [...checkpoint!.history, { role: 'user', parts: [{ kind: 'text', text: 'Core did not write one prepared change. ' + advice
        + ' Nothing was saved from it. If it is still needed, read the current version and prepare it again for confirmation. Do not describe it as saved or as rejected by the researcher. '
        + providerJson({ action: closed.action, reason: code! }) }] }] });
    return 'closed';
  };
  const execute = async (call: Call): Promise<ToolResult<Json>> => {
    pauseAtBoundary();
    try {
    current();
    if (!checkpoint!.pendingCalls.some(p => p.callId === call.callId && p.name === call.name && providerDigest(p.input) === providerDigest(call.input))) fail('tool_not_allowed');
    await ports.tools.execute({ ...context, toolCallId: call.callId, ...(ports.pauseRequested && { pauseRequested: ports.pauseRequested }) }, call.name, call.input);
    const stored = await ports.tools.resolveToolResult(context, { callId: call.callId, name: call.name }); current();
    const remaining = checkpoint!.pendingCalls.filter(p => p.callId !== call.callId);
    const failure = stored.result.ok ? null : stored.result.error.code;
    const readerIssue = readerPage && failure && (call.name === 'read_current_page' || call.name === 'revalidate_evidence')
      ? failure === 'not_found_or_forbidden' || failure === 'unauthenticated' ? 'source_access_denied' : 'source_read_failed' : undefined;
    // On resume a confirmed operation may already have appended its decision.
    // Keep every result adjacent to its assistant call group on the model wire.
    const history = [...checkpoint!.history];
    let insert = history.length;
    while (insert && history[insert - 1]!.role === 'user') insert--;
    history.splice(insert, 0, { role: 'tool', parts: [{ kind: 'tool_result', callId: call.callId, name: call.name, result: stored.result }] });
    persist({ ...checkpoint!, history,
      pendingCalls: remaining, phase: remaining.length ? 'tools_pending' : 'ready', ...(readerIssue ? { readerAnswerIssue: readerIssue } : {}) });
    // Already-approved IDs remain in pendingApprovalIds until commit_confirmed_operation consumes them;
    // only unapproved proposals not yet revalidated into approvalContextIds pause the run.
    waitingApproval = current().pendingApprovalIds.some(id => !checkpoint!.approvalContextIds.includes(id));
    // A tool error goes back to the model, which can correct the call or choose another tool. Only cancellation, lost leases,
    // unknown outcomes, budget limits, or a provably stuck failure loop end it.
    progress.observe(call.name, stored.input, stored.result, isRead(call.name));
    if (failure && (['cancelled','lease_lost','budget_exhausted','outcome_unknown'].includes(failure) || failure === 'timeout' && !isRead(call.name)))
      fatal = new ResearchProviderError(failure);
    return stored.result;
    } catch(error) {
      if (error instanceof InvestigationInterrupted) interrupted = true;
      if (error instanceof ResearchReadPaused) pauseAtBoundary();
      fatal = error instanceof ResearchProviderError ? error : new ResearchProviderError(
        error && typeof error === 'object' && 'code' in error ? error.code as AgentErrorCode : 'provider_failure');
      throw fatal;
    }
  };
  const generateModel = async (options: LanguageModelV4CallOptions): Promise<LanguageModelV4GenerateResult> => {
    current(); if (fatal) throw fatal;
    pauseAtBoundary();
    progress.beginStep();
    const prompt = fromSdk(options.prompt), index = checkpoint!.nextModelStep;
    const messages = checkpoint!.phase === 'model_pending' ? prompt : fitMessageCount(prompt, PROVIDER_STEP_LIMITS.messages - 1);
    if (index > envelope.budget.maxModelSteps) fail('budget_exhausted');
    if (checkpoint!.phase === 'model_pending' && providerDigest(messages) !== providerDigest(checkpoint!.history)) fail('idempotency_conflict');
    persist({ ...checkpoint!, phase: 'model_pending', history: messages });
    const inputEvidence = await checkEvidence();
    pauseAtBoundary();
    const events: ProviderEvent[] = [];
    const stepId = `ai-sdk-model-${index}`;
    try {
      for await (const event of ports.provider.streamStep({ ...context, toolCallId: stepId }, {
        envelope: detached(envelope), stepId, systemInstructionId: checkpoint!.systemInstructionId, messages,
        tools: advertisedTools(), continuationId: null, maxOutputTokens: ports.maxOutputTokens,
      })) {
        current(); if (event.kind === 'error') throw new ResearchProviderError(event.error.code); events.push(event);
      }
    } catch (error) {
      if (error instanceof ResearchReadPaused) pauseAtBoundary();
      throw error;
    }
    current();
    const terminal = events.at(-1);
    if (!terminal || terminal.kind !== 'finish' || terminal.inputTokens === null || terminal.outputTokens === null) fail('outcome_unknown');
    const calls: Call[] = [], parts: ModelPart[] = [];
    for (const event of events) {
      // Signed thinking stays first in the assistant turn, exactly as the provider returned it.
      if (event.kind === 'reasoning') parts.push({ kind: 'reasoning', text: event.text, signature: event.signature });
      if (event.kind === 'text_delta') parts.push({ kind: 'text', text: event.text });
      if (event.kind === 'tool_call') { const call: Call = { kind: 'tool_call', callId: event.callId, name: event.name, input: event.input }; calls.push(call); parts.push(call); }
    }
    if (envelope.scope.kind === 'none' && !envelope.webEnabled && calls.length) fail('tool_not_allowed');
    if (await checkEvidence() !== inputEvidence) fail('source_changed');
    lastModelEvidence = inputEvidence;
    lastModelHadTools = calls.length > 0;
    const readerIssue = readerPage && terminal.reason === 'length' ? 'output_limit'
      : readerPage && terminal.reason === 'stop' && ports.store.receiptIds(principal, envelope.runId).length === 0 ? 'source_read_failed' : undefined;
    ports.store.inRunTransaction(context, () => {
      let offset = ports.store.privateOutput(principal, envelope.runId).content.length;
      // Only the step that answers without calling a tool becomes the answer; text a model writes while it plans tool calls is progress.
      for (const [partIndex, part] of parts.entries()) if (!checkedSelection && !readerPage && !calls.length && part.kind === 'text' && part.text) {
        for (let start = 0; start < part.text.length;) {
          let end = Math.min(start + 16000, part.text.length);
          if (end < part.text.length && /[\uD800-\uDBFF]/u.test(part.text[end - 1]!) && /[\uDC00-\uDFFF]/u.test(part.text[end]!)) end--;
          const value = part.text.slice(start, end);
          ports.store.appendOutput(context, value, { id: `${stepId}-text-${partIndex}-${start}`, expectedOffsetUnits: offset }); offset += value.length;
          start = end;
        }
      }
      const answerEvent=events.find(event=>event.kind==='text_delta');
      persist({ ...checkpoint!, nextModelStep: index + 1, phase: calls.length ? 'tools_pending' : 'ready',
        ...(!calls.length && answerEvent?.reversedQuotePage && {reversedQuotePage:answerEvent.reversedQuotePage}),
        history: parts.length ? [...messages, { role: 'assistant', parts }] : messages, pendingCalls: calls,
        // The first issue stays: a later reply cannot turn a denied read into a generic failure.
        ...(readerIssue && !checkpoint!.readerAnswerIssue ? { readerAnswerIssue: readerIssue } : {}) });
    });
    return {
      content: parts.map(part => part.kind === 'text' ? { type: 'text' as const, text: part.text }
        : part.kind === 'reasoning' ? { type: 'reasoning' as const, text: part.text, providerMetadata: { anthropic: { signature: part.signature } } }
        : part.kind === 'tool_call' ? { type: 'tool-call' as const, toolCallId: part.callId, toolName: part.name, input: JSON.stringify(part.input) } : fail('invalid_provider_output')),
      finishReason: { unified: terminal.reason === 'tool_calls' ? 'tool-calls' : terminal.reason, raw: terminal.reason },
      usage: { inputTokens: { total: terminal.inputTokens, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: terminal.outputTokens, text: undefined, reasoning: undefined } }, warnings: [],
    };
  };
  const model: LanguageModelV4 = { specificationVersion: 'v4', provider: 'academiccloud-core', modelId: envelope.provider.model,
    supportedUrls: {}, doGenerate: generateModel, doStream: () => fail('capability_unavailable') };
  const createAgent = () => {
    const definitions = advertisedTools();
    const sdkTools: ToolSet = {};
    for (const definition of definitions) sdkTools[definition.name] = tool({ description: definition.description,
      inputSchema: jsonSchema<Json>(definition.inputSchema as Parameters<typeof jsonSchema<Json>>[0], {
        // SDK shape acceptance is not permission; real handler.parse is Core authority.
        validate: value => { try { return { success: true as const, value: detached(value) as Json }; }
          catch { return { success: false as const, error: new Error('invalid_input') }; } },
      }), execute: (input, options) => execute({ kind: 'tool_call', callId: options.toolCallId, name: definition.name, input }),
    });
    return new ToolLoopAgent({ model, tools: sdkTools, maxRetries: 0, maxOutputTokens: ports.maxOutputTokens,
      stopWhen: [isStepCount(envelope.budget.maxModelSteps), () => yielding || fatal !== null || waitingApproval || progress.stopped || checkedSelection], toolCallConcurrency: 1,
      // Core's real proposal/confirmation/CAS chain is the only effect authority.
      toolApproval: Object.fromEntries(definitions.map(definition => [definition.name, 'not-applicable' as const])),
      telemetry: { isEnabled: false }, allowSystemInMessages: false,
      experimental_download: async requests => { if (requests.length) fail('capability_unavailable'); return []; },
    });
  };
  async function finishCheckedSelection(): Promise<CoreToolLoopResult> {
    let value: Json | undefined;
    for (const message of checkpoint!.history) for (const part of message.parts) {
      if (part.kind !== 'tool_result' || part.name !== (discussion ? 'locate_named_discussion' : 'check_named_task_status')) continue;
      const resolved = await ports.tools.resolveToolResult(context, { callId: part.callId, name: part.name });
      if (resolved.result.ok) value = resolved.result.value;
    }
    let text: string;
    if(task) {
      // History retains the fact that a check occurred. The dock obtains the state under the current named grant.
      text=value ? 'Shared task checked.' : '';
    } else {
      const page = value && typeof value === 'object' && !Array.isArray(value) ? value.physicalPage : null;
      text = typeof page === 'number' && envelope.scope.kind === 'shared_page' && page === envelope.scope.physicalPage ? `PDF · p. ${page}` : '';
    }
    const status = value === undefined || !text ? 'partial' : 'completed';
    persist({ ...checkpoint!, phase: status }, status, text || undefined);
    return { status, text, modelSteps: checkpoint!.nextModelStep - 1 };
  }
  return {
    /** `history` is the Core-composed earlier turns (`researchTurnHistory`); without it the stored conversation is used. */
    async generate(input: { userText?: string; history?: History } = {}): Promise<CoreToolLoopResult> {
      providerObject(input, [], ['userText', 'history']);
      if (busy) fail('context_conflict'); busy = true;
      const externalAbort = () => controller.abort(new ResearchProviderError('cancelled'));
      original.signal.addEventListener('abort', externalAbort, { once: true }); if (original.signal.aborted) externalAbort();
      let renewal: ReturnType<typeof setInterval> | undefined;
      let mayPersistFailure = false;
      try {
        checkpoint = load();
        if (checkpoint && input.userText !== undefined && input.userText !== checkpoint.userText) fail('idempotency_conflict');
        if (checkpoint?.phase === 'completed' || checkpoint?.phase === 'partial') return {
          status: checkpoint.phase, text: ports.store.privateOutput(principal, envelope.runId).content, modelSteps: checkpoint.nextModelStep - 1,
        };
        current();
        mayPersistFailure = true;
        if (!checkpoint) {
          providerString(input.userText, 120000);
          // Earlier turns only: the stored conversation already holds this turn's question, which is appended once below.
          const history: History = isStrictEvidenceScope(envelope.scope) ? [] : input.history !== undefined ? detached(input.history)
            : researchTurnHistory(ports.store.getConversation(principal, envelope.conversationId), envelope.turnId);
          history.push({ role: 'user', parts: [{ kind: 'text', text: input.userText }] });
          persist({ owner: OWNER, runId: envelope.runId, registryVersion: registry.version, systemInstructionId: ports.systemInstructionId,
            maxOutputTokens: ports.maxOutputTokens, userText: input.userText, nextModelStep: 1, phase: 'ready', history, pendingCalls: [], approvalContextIds: [] });
        }
        pauseAtBoundary();
        renewal = setInterval(() => { try { ports.store.renew(context, 60000); } catch (error) { controller.abort(error); } }, 10000);
        const capabilities = await ports.provider.capabilities(envelope.provider, context);
        if (!(envelope.scope.kind === 'none' && !envelope.webEnabled ? (capabilities.directChat ?? capabilities.nativeTools) : capabilities.nativeTools)) fail('capability_unavailable');
        current();
        const pending = current().pendingApprovalIds;
        let closed = false;
        const freshApprovals: NonNullable<ReturnType<NonNullable<CoreToolLoopPorts['operations']>['approvedForResume']>>[] = [];
        if (pending.length) {
          if (!ports.operations) fail('capability_unavailable');
          const readGrants = async (ids: string[]) => ports.operations!.approvalsForResume ? await ports.operations!.approvalsForResume(context,ids)
            : ids.map(id => ports.operations!.approvedForResume(context, id));
          let grants: Awaited<ReturnType<typeof readGrants>>;
          try {
            try { grants = await readGrants(pending); }
            catch (error) {
              if (!ports.operations.withdrawUnapplied || refusedCode(error) === 'capability_unavailable') throw error;
              // Find the changes that no longer fit. The others keep their decisions.
              grants = [];
              for (const id of pending) {
                try { grants.push(...await readGrants([id])); }
                catch (refusal) {
                  const code = refusedCode(refusal), outcome = code === 'capability_unavailable' ? undefined : withdraw(id, code);
                  if (!outcome) throw refusal;
                  if (outcome === 'waiting') grants.push(null);
                  else closed = true;
                }
              }
            }
          } catch (error) {
            // This is a read-only grant check. Keep the checkpoint for an explicit retry
            // before dispatch. A revoked grant or uncertain write must follow its own path.
            if (!(error instanceof ResearchToolError) || error.code !== 'capability_unavailable'
              || envelope.devicePageOcr || checkpoint!.pendingCommits?.length) throw error;
            persist(checkpoint!, 'paused', undefined, 'decision_check_unavailable');
            return { status: 'paused', text: ports.store.privateOutput(principal, envelope.runId).content, modelSteps: checkpoint!.nextModelStep - 1 };
          }
          if (grants.some(grant => grant === null)) {
            persist({ ...checkpoint!, phase: 'waiting_approval' }, 'waiting_approval');
            return { status: 'waiting_approval', text: ports.store.privateOutput(principal, envelope.runId).content, modelSteps: checkpoint!.nextModelStep - 1 };
          }
          for (const grant of grants) if (grant !== null && !checkpoint!.approvalContextIds.includes(grant.id)) freshApprovals.push(grant);
        }
        const revoked = ports.operations?.revokedForResume?.(context) ?? [];
        const freshRevoked = revoked.filter(item => !checkpoint!.approvalContextIds.includes(item.id));
        const commits = (checkpoint!.pendingCommits ?? []).filter(entry => !revoked.some(item => item.id === entry.approvalId));
        for (const grant of freshApprovals) {
          const entry = { approvalId: grant.id, proposalId: grant.proposalId, operationKey: grant.operationKey };
          const prior = commits.find(item => item.approvalId === grant.id);
          if (prior && providerDigest(prior) !== providerDigest(entry)) fail('approval_mismatch');
          if (!prior) commits.push(entry);
        }
        if (closed || freshApprovals.length || freshRevoked.length || commits.length) {
          const decisionMessages: History = [];
          if (commits.length) {
            // The private checkpoint survives interruption between the operation transaction and
            // the tool ledger. Replaying the same call recovers a consumed approval by receipt.
            persist({ ...checkpoint!, pendingCommits: commits });
            for (const entry of commits) {
              pauseAtBoundary();
              const callId = 'core_commit_' + providerDigest(entry.approvalId);
              const name = 'commit_confirmed_operation';
              await ports.tools.execute({ ...context, toolCallId: callId }, name, entry);
              pauseAtBoundary();
              const { result } = await ports.tools.resolveToolResult(context, { callId, name });
              if (!result.ok) {
                if (withdraw(entry.approvalId, result.error.code) !== 'closed') fail(result.error.code);
                continue;
              }
              if (!result.operationReceiptId || !current().completedOperationReceiptIds.includes(result.operationReceiptId)) fail('outcome_unknown');
              const receipt = result.value as unknown as Pick<ResearchOperationReceipt, 'operation' | 'outcome' | 'proposalId'>;
              if (receipt.proposalId !== entry.proposalId) fail('approval_mismatch');
              const { researchWorkspace } = receipt.outcome;
              const summary = confirmedWriteSummary(receipt);
              decisionMessages.push({ role: 'user', parts: [{ kind: 'text', text:
                'Core applied the confirmed change and verified its receipt. The researcher already approved this change. Do not ask for approval again or describe it as pending. Do not repeat the write. Check any queued job before claiming completion. ' +
                (researchWorkspace?.manuscriptRevision != null
                  ? 'This receipt confirms the manuscript revision only. If export is requested, the desktop app offers Word and PDF save actions below this reply while that revision is current. The researcher chooses the destination. No file export has been confirmed. ' : '') +
                (researchWorkspace?.action === 'link_project_source'
                  ? 'The link is confirmed. Report it briefly. No further lookup is needed unless the request requires more work. ' : '') +
                (researchWorkspace?.action === 'create_evidence_card'
                  ? 'The evidence card is saved. Report this once. The receipt is not a readback. Do not present a paraphrase as the saved note. For requested quotations preserve line-end hyphens with their line breaks and keep inline compounds intact. ' : '') +
                'Answer the original request in full. Approval previews and progress updates are not the final answer. Include requested quotations and verified inline page links. ' +
                'Describe the result in ordinary language without raw field names, parameter values, internal identifiers or receipt details. ' + providerJson(summary) }] });
            }
          }
          if (freshRevoked.length) decisionMessages.push({ role: 'user', parts: [{ kind: 'text', text: 'Core recorded human rejections (do not apply or re-propose these unless asked): ' + providerJson(freshRevoked) }] });
          const { pendingCommits: _done, ...ready } = checkpoint!;
          persist({ ...ready, phase: 'ready',
            approvalContextIds: [...new Set([...checkpoint!.approvalContextIds, ...commits.map(entry => entry.approvalId), ...freshRevoked.map(item => item.id)])],
            history: [...checkpoint!.history, ...decisionMessages] });
        }
        // Only restored, reauthorized tool results count, never SDK placeholders.
        if (checkpoint!.nextModelStep > 1) {
          const history = checkpoint!.history;
          for (const message of history.slice(history.findLastIndex(m => m.role === 'user') + 1)) {
            if (message.role === 'assistant') progress.beginStep();
            for (const part of message.parts) if (part.kind === 'tool_result') {
              const stored = await ports.tools.resolveToolResult(context, {callId:part.callId, name:part.name});
              current();
              progress.observe(part.name, stored.input, stored.result, isRead(part.name));
            }
          }
        }
        // Restart recovery of previously emitted calls only. Normal tool/model
        // orchestration below is owned by the actual SDK, not an application loop.
        for (const call of [...checkpoint!.pendingCalls]) { await execute(call); if (fatal) break; }
        if (fatal) throw fatal;
        if (checkedSelection && checkpoint!.phase === 'ready' && checkpoint!.nextModelStep > 1) return await finishCheckedSelection();
        if (waitingApproval) {
          persist({ ...checkpoint!, phase: 'waiting_approval' }, 'waiting_approval');
          return { status: 'waiting_approval', text: ports.store.privateOutput(principal, envelope.runId).content, modelSteps: checkpoint!.nextModelStep - 1 };
        }
        if (progress.stopped && checkpoint!.phase === 'ready') {
          persist({...checkpoint!, phase:'partial'}, 'partial', undefined, 'no_progress');
          return {status:'partial', text:ports.store.privateOutput(principal,envelope.runId).content, modelSteps:checkpoint!.nextModelStep-1};
        }
        const result = await createAgent().generate({ messages: await toSdk(checkpoint!.history), abortSignal: controller.signal });
        current(); if (fatal) throw fatal;
        if (yielding) throw pause;
        for (const step of result.steps) if (step.toolCalls.some(call => call.invalid) || step.content.some(part => part.type === 'tool-error')) fail('invalid_provider_output');
        if (!lastModelHadTools && lastModelEvidence !== null && await checkEvidence() !== lastModelEvidence) fail('source_changed');
        if (checkedSelection) return await finishCheckedSelection();
        if (waitingApproval) {
          persist({ ...checkpoint!, phase: 'waiting_approval' }, 'waiting_approval');
          return { status: 'waiting_approval', text: ports.store.privateOutput(principal, envelope.runId).content, modelSteps: checkpoint!.nextModelStep - 1 };
        }
        const selectionVerified = envelope.scope.kind !== 'reader_selection' || ports.store.receiptIds(principal, envelope.runId).length > 0;
        const completed = result.finishReason === 'stop' && !checkpoint!.pendingCalls.length && !checkpoint!.readerAnswerIssue && selectionVerified;
        const answer = readerPage && completed ? withoutReaderReceiptIds(result.steps.at(-1)?.text ?? '', ports.store.receiptIds(principal, envelope.runId)) : undefined;
        const status = completed && (answer === undefined || answer.trim()) ? 'completed' : 'partial';
        const partialReason = status !== 'partial' ? undefined : result.finishReason === 'length' ? 'output_limit'
          : progress.stopped ? 'no_progress' : undefined;
        persist({ ...checkpoint!, phase: status }, status, status === 'completed' ? answer : undefined, partialReason);
        return { status, text: ports.store.privateOutput(principal, envelope.runId).content, modelSteps: checkpoint!.nextModelStep - 1 };
      } catch (error) {
        if (yielding && checkpoint) {
          if (waitingApproval && !interrupted) {
            persist({ ...checkpoint, phase: 'waiting_approval' }, 'waiting_approval');
            return { status: 'waiting_approval', text: ports.store.privateOutput(principal, envelope.runId).content, modelSteps: checkpoint.nextModelStep - 1 };
          }
          persist(checkpoint, 'paused', undefined, interrupted ? 'outcome_unknown' : undefined);
          return { status: 'paused', text: ports.store.privateOutput(principal, envelope.runId).content, modelSteps: checkpoint.nextModelStep - 1 };
        }
        if (mayPersistFailure && checkpoint && checkpoint.phase !== 'completed' && checkpoint.phase !== 'partial') {
          try {
            // A model usage approval is frozen into this run. A change needs a new turn, while
            // actual human operation decisions are handled by the pending-approval paths above.
            const code = error instanceof ResearchProviderError ? error.code
              : error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : 'provider_failure';
            const diag = ports.latestStepError?.(principal.accountId, envelope.runId)?.providerErrorCode ?? providerStepDiagnostic(error);
            // Preserve durable multi-step research progress on transient mid-run upstream failures so the researcher
            // can explicitly click Continue (zero unauthorized auto-retries; failed step row stays intact in ledger).
            const recoverableMidRun = !envelope.devicePageOcr
              && checkpoint.nextModelStep > 1
              && checkpoint.nextModelStep < envelope.budget.maxModelSteps
              && checkpoint.phase === 'model_pending'
              && (
                code === 'timeout'
                || code === 'invalid_provider_output'
                || (code === 'provider_failure' && (
                  diag === 'connection_timeout'
                  || diag === 'connection_failed'
                  || diag === 'device_response_interrupted'
                  || diag.startsWith('provider_unavailable')
                  || diag.startsWith('provider_rate_limited')
                ))
              );
            if (recoverableMidRun) {
              persist({ ...checkpoint, nextModelStep: checkpoint.nextModelStep + 1, phase: 'ready' }, 'paused', undefined, code);
            } else {
              persist({ ...checkpoint, phase: 'failed' }, 'failed', undefined, code);
            }
          } catch { /* Revoked/expired/cancelled lease owns the authoritative state. */ }
        }
        throw error;
      } finally { if (renewal) clearInterval(renewal); original.signal.removeEventListener('abort', externalAbort); busy = false; }
    },
    cancel() {
      controller.abort(new ResearchProviderError('cancelled'));
      const live = ports.store.load(principal, envelope.runId);
      return ports.store.cancel(principal, envelope.runId, live.revision);
    },
  };
}
