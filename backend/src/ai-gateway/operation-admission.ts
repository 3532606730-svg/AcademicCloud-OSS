import { AiConnectionError } from "./connection-ports.js";

type Release = () => void;
interface Waiter {
  accountId: string;
  runId: string;
  leaseEpoch: number;
  admit(): void;
}

/** Interactive probes retain their immediate busy response. Research steps can
 * wait for capacity without reserving tokens, opening a connection or polling. */
export class AiOperationAdmission {
  private readonly accounts = new Set<string>();
  private readonly waiting = new Set<Waiter>();

  isWaiting(accountId: string, runId: string, leaseEpoch: number): boolean {
    for (const w of this.waiting) {
      if (w.accountId === accountId && w.runId === runId && w.leaseEpoch === leaseEpoch) return true;
    }
    return false;
  }

  private available(accountId: string) {
    return !this.accounts.has(accountId) && this.accounts.size < 4;
  }

  wait(accountId: string, runId: string, leaseEpoch: number, signal: AbortSignal): Promise<Release> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.available(accountId)) return Promise.resolve(this.acquire(accountId));
    return new Promise((resolve, reject) => {
      const cancel = () => {
        if (this.waiting.delete(waiter)) reject(signal.reason);
      };
      const waiter: Waiter = { accountId, runId, leaseEpoch, admit: () => {
        signal.removeEventListener("abort", cancel);
        this.waiting.delete(waiter);
        resolve(this.acquire(accountId));
      }};
      this.waiting.add(waiter);
      signal.addEventListener("abort", cancel, {once:true});
    });
  }

  acquire(accountId: string): () => void {
    if (!this.available(accountId)) throw new AiConnectionError("connection_busy");
    this.accounts.add(accountId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.accounts.delete(accountId);
      // Oldest eligible request first. A busy account cannot block another account.
      for (const waiter of this.waiting) {
        if (this.available(waiter.accountId)) { waiter.admit(); break; }
      }
    };
  }
}
