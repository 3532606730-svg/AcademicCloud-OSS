import { runDeadlineTime, DEVICE_PAGE_OCR_ANSWER_MS, DEVICE_PAGE_OCR_TEXT_BYTES, type AgentRunState } from "./contracts.js";
import { ResearchAgentStoreError, type ResearchAgentPrincipal } from "./store.js";

export const TRANSIENT_OCR_LIMITS = {
  textBytes: DEVICE_PAGE_OCR_TEXT_BYTES,
  outputBytes: 131_072,
  entries: 16,
  completedMs: DEVICE_PAGE_OCR_ANSWER_MS,
  steps: 8,
  catalogueSteps: 12,
  catalogueToolCalls: 16,
  inputTokens: 256_000,
  catalogueInputTokens: 512_000,
  stepOutputTokens: 32_768,
} as const;

interface Entry {
  accountId: string;
  authRevision: number;
  message: string;
  text: string;
  answer: string;
  expiresAt: number;
  expiry?: NodeJS.Timeout;
}

/** One process owns the authorized input and its live answer. A reload of Core
 * cannot resume a turn or refill its original input from the durable ledger. */
export class ResearchTransientOcr {
  private readonly live = new Map<string, Entry>();
  constructor(private readonly now = Date.now) {}

  stage(p: ResearchAgentPrincipal, run: AgentRunState, message: string, text: string): void {
    const { runId, accountId, devicePageOcr, budget } = run.envelope;
    if (!devicePageOcr || p.accountId !== accountId || this.live.has(runId)) throw new ResearchAgentStoreError("context_conflict");
    if (Buffer.byteLength(text) > TRANSIENT_OCR_LIMITS.textBytes) throw new ResearchAgentStoreError("invalid_input");
    if (this.live.size >= TRANSIENT_OCR_LIMITS.entries) throw new ResearchAgentStoreError("budget_exhausted");
    const sameTime = this.now();
    const expiresAt = runDeadlineTime(budget);
    if (expiresAt <= sameTime) throw new ResearchAgentStoreError("timeout");
    this.live.set(runId, { accountId, authRevision: p.authRevision, message, text, answer: "", expiresAt,
      ...(Number.isFinite(expiresAt) && { expiry: setTimeout(() => this.discard(runId), expiresAt - sameTime).unref() }) });
  }

  get(p: ResearchAgentPrincipal, runId: string): Readonly<Pick<Entry, "message" | "text" | "answer" | "expiresAt">> | null {
    const entry = this.live.get(runId);
    if (!entry || entry.accountId !== p.accountId || entry.authRevision !== p.authRevision) return null;
    if (entry.expiresAt <= this.now()) { this.discard(runId); return null; }
    return entry;
  }

  complete(p: ResearchAgentPrincipal, runId: string, answer: string): void {
    if (Buffer.byteLength(answer) > TRANSIENT_OCR_LIMITS.outputBytes) throw new ResearchAgentStoreError("budget_exhausted");
    const entry = this.get(p, runId) && this.live.get(runId);
    if (!entry) throw new ResearchAgentStoreError("context_unavailable");
    entry.answer = answer;
    entry.message = "";
    // Keep the source briefly so the answer's page can still be reauthorized.
    const remaining = Math.min(TRANSIENT_OCR_LIMITS.completedMs, entry.expiresAt - this.now());
    entry.expiresAt = this.now() + remaining;
    clearTimeout(entry.expiry);
    entry.expiry = setTimeout(() => this.discard(runId), remaining).unref();
  }

  clear(abort?: (runId: string) => void): void {
    for (const runId of this.live.keys()) {
      this.discard(runId);
      abort?.(runId);
    }
  }

  discard(runId: string): void {
    const entry = this.live.get(runId);
    if (entry) clearTimeout(entry.expiry);
    this.live.delete(runId);
  }
}
