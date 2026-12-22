import { PROVIDER_STEP_LIMITS } from "./provider-model.js";

/**
 * ADR-072: the text of a streamed model step while the provider is still writing it. One draft per run, in this process's memory only:
 * never persisted, logged, given to a model or shown to another account. It is not yet Core output: a step that settles is replaced by
 * the text the runtime appends to the run output, and a step that fails (source change, revocation, cancellation, invalid output, a
 * dropped attempt) is withdrawn at once. Bounded per step by the provider's text limit, and in number and age per process.
 */
export interface ResearchDraftView { stepId: string; text: string; reasoningActive?: true; writingActive?: true }
export const RESEARCH_DRAFT_LIMITS = { runs: 64, ageMs: 10 * 60_000, chars: PROVIDER_STEP_LIMITS.textChars } as const;
interface Draft extends ResearchDraftView { receiptIds: readonly string[]; settled: boolean; outputAtStart: number; updatedAt: number }

export class ResearchDraftStore {
  readonly #drafts = new Map<string, Draft>();
  constructor(private readonly now: () => number = Date.now) {}

  #key(accountId: string, runId: string): string { return `${accountId}\u0000${runId}`; }
  #sweep(): void {
    const cutoff = this.now() - RESEARCH_DRAFT_LIMITS.ageMs;
    for (const [key, draft] of this.#drafts) if (draft.updatedAt < cutoff) this.#drafts.delete(key);
    while (this.#drafts.size > RESEARCH_DRAFT_LIMITS.runs) this.#drafts.delete(this.#drafts.keys().next().value!);
  }
  /** A streamed step starts, or a dropped attempt is sent again: its draft starts empty. outputAtStart is the run output's length now. */
  begin(accountId: string, runId: string, stepId: string, outputAtStart: number, receiptIds: readonly string[] = []): void {
    const key = this.#key(accountId, runId);
    this.#drafts.delete(key);
    this.#drafts.set(key, { stepId, text: "", receiptIds: [...receiptIds], settled: false, outputAtStart, updatedAt: this.now() });
    this.#sweep();
  }
  reasoningStarted(accountId: string, runId: string, stepId: string): void {
    const draft = this.#drafts.get(this.#key(accountId, runId));
    if (!draft || draft.stepId !== stepId || draft.settled || draft.text) return;
    draft.reasoningActive = true;
    draft.updatedAt = this.now();
  }
  append(accountId: string, runId: string, stepId: string, text: string): void {
    const draft = this.#drafts.get(this.#key(accountId, runId));
    if (!draft || draft.stepId !== stepId || draft.settled || draft.text.length + text.length > RESEARCH_DRAFT_LIMITS.chars) return;
    draft.text += text;
    draft.updatedAt = this.now();
  }
  /** The step's result passed Core; the draft stays visible until the runtime has appended that text to the run output. */
  settle(accountId: string, runId: string, stepId: string): void {
    const draft = this.#drafts.get(this.#key(accountId, runId));
    if (draft?.stepId === stepId) { draft.settled = true; draft.updatedAt = this.now(); }
  }
  /** The step failed: its text is withdrawn. */
  discard(accountId: string, runId: string, stepId: string): void {
    const key = this.#key(accountId, runId);
    if (this.#drafts.get(key)?.stepId === stepId) this.#drafts.delete(key);
  }
  /**
   * What a client may show beside the run output: the draft of a running run's current step. A settled draft goes as soon as the output
   * has grown past it; a run that no longer runs has no draft. Receipt-backed drafts require current source access at delivery.
   */
  view(accountId: string, runId: string, outputLength: number, running: boolean,
    canRead?: (receiptIds: readonly string[]) => boolean | "status"): ResearchDraftView | null {
    const key = this.#key(accountId, runId), draft = this.#drafts.get(key);
    if (!draft) return null;
    if (!running || (draft.settled && outputLength !== draft.outputAtStart)) { this.#drafts.delete(key); return null; }
    if (!draft.text && (!draft.reasoningActive || draft.settled)) return null;
    const access = draft.receiptIds.length ? canRead?.(draft.receiptIds) : true;
    if (!access) { this.#drafts.delete(key); return null; }
    // A temporary desktop page grant ends with the read. Never reopen the PDF on each poll.
    if (access === "status") return draft.settled ? null : draft.text
      ? { stepId: draft.stepId, text: "", writingActive: true }
      : { stepId: draft.stepId, text: "", reasoningActive: true };
    return draft.text ? { stepId: draft.stepId, text: draft.text } : { stepId: draft.stepId, text: "", reasoningActive: true };
  }
}
