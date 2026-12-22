import type { HumanApproval } from "../../backend/src/research-agent/contracts.ts";
import type { AgentOperationsApi, PageRetryApproval } from "./agent-operations-api.ts";
import type { LocalOcrApi, LocalOcrJob, LocalOcrResult } from "./local-ocr-api.ts";
import type { LocalOcrFrame } from "./local-ocr-frame.ts";

export type PageRetryProgress = { state: "capturing" | "queued" | "running"; job?: LocalOcrJob };
type ActiveRetry = { controller: AbortController; job: LocalOcrJob | null; cancelRequested: boolean; cancelSent: boolean };
const wait = (signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const abort = () => { window.clearTimeout(timer); reject(new Error("cancelled")); };
  const timer = window.setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, 1000);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
});

/** One human-approved effect, fenced against account/document changes at every await. */
export class AgentPageRetryController {
  #generation = 0;
  #active: ActiveRetry | null = null;
  constructor(private readonly operations: AgentOperationsApi, private readonly ocr: LocalOcrApi) {}
  /** Stop observing without changing the server-side task. */
  stopObserving() {
    this.#generation++;
    const active = this.#active; this.#active = null;
    active?.controller.abort();
  }
  private cancelRequestedJob(active: ActiveRetry) {
    if (!active.cancelRequested || active.cancelSent || !active.job || !["queued", "running"].includes(active.job.state)) return;
    active.cancelSent = true;
    void this.ocr.cancel(active.job.id).catch(() => {});
  }
  /** Only an explicit user action asks Core to cancel a task. */
  cancel() {
    const active = this.#active;
    if (active) { active.cancelRequested = true; this.cancelRequestedJob(active); }
    this.stopObserving();
  }
  async run(item: PageRetryApproval, grant: HumanApproval, capture: (page: number, signal: AbortSignal) => Promise<LocalOcrFrame>,
    isCurrent: () => boolean, progress: (value: PageRetryProgress) => void): Promise<{ result: LocalOcrResult; frame: LocalOcrFrame } | null> {
    this.stopObserving();
    const generation = this.#generation, active: ActiveRetry = { controller: new AbortController(), job: null, cancelRequested: false, cancelSent: false }; this.#active = active;
    const current = () => generation === this.#generation && !active.controller.signal.aborted && isCurrent();
    const stale = () => {
      if (current()) return false;
      this.cancelRequestedJob(active);
      return true;
    };
    try {
      if (grant.id !== item.approvalId || grant.proposalId !== item.proposal.id || grant.proposalDigest !== item.proposal.digest || grant.state !== "approved") throw new Error("approval_mismatch");
      if (!current()) return null;
      progress({ state: "capturing" });
      const frame = await capture(item.physicalPage, active.controller.signal);
      if (!current()) return null;
      // A write may finish after observation stops; only explicit cancellation requests cancel it.
      const committed = await this.operations.executePageRetry(item.proposal.id, grant.id, grant.operationKey,
        { imageBase64: frame.imageBase64, imageWidth: frame.imageWidth, imageHeight: frame.imageHeight, rotation: frame.rotation });
      active.job = committed.job;
      if (stale()) return null;
      const page = committed.receipt.outcome.privateOcrPage, target = item.proposal.target;
      if (!active.job || !page || page.requestId !== active.job.id || page.physicalPage !== item.physicalPage || page.deviceId !== item.deviceId ||
        committed.receipt.proposalId !== item.proposal.id || committed.receipt.approvalId !== grant.id || committed.receipt.operationKey !== grant.operationKey ||
        active.job.resourceId !== target.resourceId || active.job.sourceId !== target.sourceId || active.job.physicalPage !== item.physicalPage || active.job.deviceId !== item.deviceId) throw new Error("invalid_receipt");
      let job = active.job;
      while (job.state === "queued" || job.state === "running") {
        if (!Number.isFinite(Date.parse(job.expiresAt)) || Date.parse(job.expiresAt) <= Date.now()) throw new Error("expired");
        progress({ state: job.state, job });
        await wait(active.controller.signal);
        if (stale()) return null;
        job = await this.ocr.status(job.id, active.controller.signal); active.job = job;
        if (stale()) return null;
      }
      if (job.state !== "succeeded" || !job.resultId) throw new Error(job.errorCode ?? "engine_failed");
      const result = await this.ocr.result(job.resultId, active.controller.signal);
      if (!current()) return null;
      if (result.resourceId !== target.resourceId || result.sourceId !== target.sourceId || result.physicalPage !== item.physicalPage ||
        result.deviceId !== item.deviceId || result.imageWidth !== frame.imageWidth || result.imageHeight !== frame.imageHeight ||
        result.rotation !== frame.rotation || result.imageSha256 !== frame.imageSha256 || result.machine.requestId !== job.id) throw new Error("invalid_result");
      return { result, frame };
    } catch (error) {
      if (stale()) return null;
      throw error;
    } finally { if (this.#active === active) this.#active = null; }
  }
}
