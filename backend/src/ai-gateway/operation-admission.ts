import { AiConnectionError } from "./connection-ports.js";

type Release = () => void;
interface Waiter {
  accountId: string;
  runId: string;
  leaseEpoch: number;
  local: boolean;
  admit(): void;
}

export const AI_OPERATIONS = Object.freeze({ perAccount: 8, total: 32 });

/** Several conversations may wait for an online service at once. A model on this computer answers one run after another.
 * Interactive probes retain their immediate busy response. Research steps can wait for capacity without reserving
 * tokens, opening a connection or polling. */
export class AiOperationAdmission {
  private readonly accounts = new Map<string, number>();
  private readonly local = new Set<string>();
  private readonly waiting = new Set<Waiter>();
  private total = 0;

  isWaiting(accountId: string, runId: string, leaseEpoch: number): boolean {
    for (const w of this.waiting) {
      if (w.accountId === accountId && w.runId === runId && w.leaseEpoch === leaseEpoch) return true;
    }
    return false;
  }

  private available(accountId: string, local: boolean) {
    return this.total < AI_OPERATIONS.total && (this.accounts.get(accountId) ?? 0) < AI_OPERATIONS.perAccount
      && !(local && this.local.has(accountId));
  }

  wait(accountId: string, runId: string, leaseEpoch: number, signal: AbortSignal, local = false): Promise<Release> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.available(accountId, local)) return Promise.resolve(this.acquire(accountId, local));
    return new Promise((resolve, reject) => {
      const cancel = () => {
        if (this.waiting.delete(waiter)) reject(signal.reason);
      };
      const waiter: Waiter = { accountId, runId, leaseEpoch, local, admit: () => {
        signal.removeEventListener("abort", cancel);
        this.waiting.delete(waiter);
        resolve(this.acquire(accountId, local));
      }};
      this.waiting.add(waiter);
      signal.addEventListener("abort", cancel, {once:true});
    });
  }

  acquire(accountId: string, local = false): Release {
    if (!this.available(accountId, local)) throw new AiConnectionError("connection_busy");
    this.total++;
    this.accounts.set(accountId, (this.accounts.get(accountId) ?? 0) + 1);
    if (local) this.local.add(accountId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.total--;
      const left = this.accounts.get(accountId)! - 1;
      if (left) this.accounts.set(accountId, left); else this.accounts.delete(accountId);
      if (local) this.local.delete(accountId);
      // Oldest eligible request first. A busy account cannot block another account.
      for (const waiter of this.waiting) {
        if (this.available(waiter.accountId, waiter.local)) { waiter.admit(); break; }
      }
    };
  }
}
