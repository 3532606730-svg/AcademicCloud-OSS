import { AsyncLocalStorage } from "node:async_hooks";
import { isStrictEvidenceScope, type ConversationContext, type CoreExecutionContext, type ExplicitScope, type ProviderStep } from "./contracts.js";
import { RESEARCH_AGENT_LIMITS, type ResearchAgentPrincipal, type ResearchAgentStore } from "./store.js";
import { MAX_STEP_OUTPUT_TOKENS, PROVIDER_STEP_LIMITS } from "./provider-model.js";

const running = new AsyncLocalStorage<AbortSignal>();
/** The device IPC boundary forwards cancellation for this run's pending host requests. */
export const currentResearchRunSignal = () => running.getStore();

/**
 * What Core hands a runtime for one claimed run: the stored question, the model-visible earlier turns, whether it continues a run, and
 * the output cap of each model step (the run's output budget spread over its step budget, within the provider step bounds).
 */
export interface ResearchTurn { userText: string; history: ProviderStep["messages"]; resume: boolean; maxStepOutputTokens: number }
export const researchStepOutputTokens = (budget: { maxOutputTokens: number; maxModelSteps: number }) =>
  Math.min(MAX_STEP_OUTPUT_TOKENS, Math.max(1, Math.floor(budget.maxOutputTokens / budget.maxModelSteps)));

/**
 * AR0a: one framework-neutral port for the runtime candidates (ADR-066/067). An executor runs one claimed run and must persist every step,
 * output chunk and the terminal or waiting state through Core; it stops when the signal aborts. It never owns authority. A resumed run
 * continues from the executor's own Core checkpoint; the history is then informational only.
 */
export interface ResearchRunExecutor {
  readonly id: string;
  execute(context: CoreExecutionContext, turn: ResearchTurn, pauseRequested?: () => boolean): Promise<{ status: string }>;
}
export type ResearchRunOutcome = { status: string } | { error: unknown };

/** Bound for the earlier turns a model sees; the newest messages are kept. */
// Reserve the question, workspace and a full batch of assistant calls and results.
export const RESEARCH_HISTORY_LIMITS = { chars: 1_200_000,
  pairs: Math.floor((PROVIDER_STEP_LIMITS.messages - 3 - PROVIDER_STEP_LIMITS.calls) / 2) } as const;
const RESUMABLE = new Set(["paused", "waiting_approval", "waiting_client"]);

/**
 * The model-visible conversation before a turn, oldest first: completed questions and the answers Core recorded for them. Cancelled or
 * failed answers are left out, an unfinished answer is marked, adjacent same-role messages are joined, and an unanswered last question
 * is dropped so the history alternates and ends with an answer.
 */
export function researchTurnHistory(conversation: Pick<ConversationContext, "messages">, turnId: string, scope?: ExplicitScope, maxChars: number = RESEARCH_HISTORY_LIMITS.chars): ProviderStep["messages"] {
  if (scope && isStrictEvidenceScope(scope)) return [];
  const earlier = conversation.messages.filter((message) => message.turnId !== turnId && message.content.trim() !== ""
    && (message.role === "user" ? message.state === "complete" : message.state === "complete" || message.state === "incomplete"));
  const kept: { role: "user" | "assistant"; text: string }[] = [];
  let used = 0;
  for (let index = earlier.length - 1; index >= 0; index--) {
    const message = earlier[index]!;
    const text = message.role === "assistant" && message.state === "incomplete" ? `${message.content}\n[This answer was not finished.]` : message.content;
    if (used + text.length > maxChars) break;
    used += text.length;
    kept.unshift({ role: message.role, text });
  }
  const joined: { role: "user" | "assistant"; text: string }[] = [];
  for (const message of kept) {
    const last = joined.at(-1);
    if (last?.role === message.role) last.text += `\n\n${message.text}`;
    else if (joined.length || message.role === "user") joined.push({ ...message });
  }
  if (joined.at(-1)?.role === "user") joined.pop();
  return joined.slice(-2 * RESEARCH_HISTORY_LIMITS.pairs).map((message) => ({ role: message.role, parts: [{ kind: "text", text: message.text }] }));
}

/**
 * Starts runs in this process: queued runs after their turn commits, and paused or waiting runs when the account resumes them. There is
 * no resident scheduler. A run executes at most once at a time here, and its lease is renewed while the executor works. If the process
 * dies, the lease expires and Core's recovery owns the state.
 */
export class ResearchRunDispatcher {
  private readonly active = new Map<string, { controller: AbortController; leaseEpoch: number; pause: AbortController }>();
  constructor(private readonly store: ResearchAgentStore, private readonly executor: ResearchRunExecutor | null,
    private readonly options: { leaseMs?: number; onSettled?: (runId: string, outcome: ResearchRunOutcome) => void } = {}) {}

  get available(): boolean { return this.executor !== null; }
  get executorId(): string | null { return this.executor?.id ?? null; }
  /** Whether this process is executing the run now. */
  isActive(runId: string): boolean { return this.active.has(runId); }

  /** Pause belongs to the current claim. Let the executor finish an admitted step before yielding its lease. */
  requestPause(runId: string, leaseEpoch: number): boolean {
    const active = this.active.get(runId);
    if (!active || active.leaseEpoch !== leaseEpoch || active.controller.signal.aborted) return false;
    active.pause.abort();
    return true;
  }
  pauseRequested(runId: string, leaseEpoch: number): boolean {
    const active = this.active.get(runId);
    return active?.leaseEpoch === leaseEpoch && active.pause.signal.aborted;
  }

  /** Claims and starts a queued run whose question is in the stored conversation; returns false when nothing was started. */
  dispatch(p: ResearchAgentPrincipal, runId: string): boolean { return this.start(p, runId, false); }
  /** Claims and continues a paused or waiting run from the executor's checkpoint; returns false when nothing was started. */
  resume(p: ResearchAgentPrincipal, runId: string): boolean { return this.start(p, runId, true); }

  private start(p: ResearchAgentPrincipal, runId: string, resume: boolean): boolean {
    const executor = this.executor;
    if (!executor || this.active.has(runId)) return false;
    const run = this.store.load(p, runId);
    if (!this.store.supportsRegistry(run.envelope.registryVersion)) return false;
    if (resume ? !RESUMABLE.has(run.status) : run.status !== "queued") return false;
    const conversation = this.store.getConversation(p, run.envelope.conversationId);
    const question = conversation.messages.find((message) => message.turnId === run.envelope.turnId && message.role === "user");
    const text = run.envelope.devicePageOcr ? this.store.transientOcr?.get(p, runId)?.message : question?.content;
    if (text === undefined) return false;
    const leaseMs = this.options.leaseMs ?? RESEARCH_AGENT_LIMITS.leaseMs;
    const claimed = this.store.claim(p, runId, { expectedRevision: run.revision, leaseMs });
    const controller = new AbortController();
    const claim = { controller, leaseEpoch: claimed.leaseEpoch, pause: new AbortController() };
    this.active.set(runId, claim);
    const context: CoreExecutionContext = { authenticatedAccountId: p.accountId, authRevision: p.authRevision, runId,
      toolCallId: `exec_${runId}`.slice(0, 128), leaseEpoch: claimed.leaseEpoch, signal: controller.signal, pauseSignal:claim.pause.signal };
    // Renewal stops at the first refusal: a cancelled or expired run must not be kept alive by this process.
    const renewal = setInterval(() => { try { this.store.renew(context, leaseMs); } catch { clearInterval(renewal); controller.abort(); } }, Math.max(1000, Math.floor(leaseMs / 3)));
    let execution: Promise<{ status: string }>;
    try {
      execution = running.run(controller.signal, () => executor.execute(context, { userText: text,
        history: researchTurnHistory(conversation, run.envelope.turnId, run.envelope.scope), resume,
        maxStepOutputTokens: researchStepOutputTokens(run.envelope.budget) }, () => claim.pause.signal.aborted));
    }
    catch (error) { execution = Promise.reject(error); }
    void execution.then(
      (outcome) => this.options.onSettled?.(runId, outcome),
      (error: unknown) => this.options.onSettled?.(runId, { error }),
    ).finally(() => { clearInterval(renewal); this.active.delete(runId); });
    return true;
  }

  /** Stops this process's execution of a run; Core's cancel records the state. */
  abort(runId: string): void { this.active.get(runId)?.controller.abort(); }
}
