import { randomUUID } from "node:crypto";
import { ocrContract, ocrServicesContract } from "./windows-ocr.mjs";

const { desktopOcrStrategy } = await ocrContract();
const { stopsOcrBook } = await ocrServicesContract();
// The next book would meet the same obstacle, so the batch waits for the researcher. A page that a service cannot read is not one.
const pausing = new Set(["aborted", "session_changed", "busy", "engine_unavailable", "language_unavailable",
  "service_declined", "service_busy", "service_down", "service_unreachable"]);

// Count review flags independently of text availability. A searchable page can still need review.
export function recordCompletedOcrBook(status, coverage) {
  status.completed++;
  status.searchable += coverage.ocrTextPages ?? 0;
  status.empty += coverage.ocrEmptyPagesByLanguage?.[status.language] ?? 0;
  if (coverage.reviewPageCount) status.reviewPages = (status.reviewPages ?? 0) + coverage.reviewPageCount;
  if (coverage.fallbackPages) status.fallbackPages = (status.fallbackPages ?? 0) + coverage.fallbackPages;
}

/** Only the active controller is ephemeral. Selection and page checkpoints share the compute store. */
export class CachedOcrBatch {
  #run;
  constructor(offline, originals, compute) {
    this.offline = offline;
    this.originals = originals;
    this.compute = compute;
  }

  invalidate() {
    this.#run?.controller?.abort();
    this.#run = undefined;
  }

  /** `input` is a language tag or a whole strategy that may name a recognition service. For undo it is the token of the last batch. */
  async command(action, input, plan, openService) {
    const binding = (await this.offline.sessionKey())?.key;
    if (!binding) return null;
    const observed = this.#run;
    const revision = this.compute.textRevision;
    // Rebuild completed counts after a correction without reading the sealed store on every poll.
    const stale = !observed?.undoing && observed?.binding === binding && ["finished", "stopped"].includes(observed.status?.state) &&
      !observed.status.reason && !observed.status.failed && observed.revision !== revision;
    if ((!observed || stale) && this.compute.loadBatchSelection) {
      const saved = await this.compute.loadBatchSelection(binding);
      if (!await this.offline.isCurrentBinding(binding)) return null;
      if (this.#run === observed) this.#run = { binding, revision, ...saved };
    }
    const previous = this.#run?.binding === binding ? this.#run : undefined;
    if (action === "status") return previous?.status ?? null;
    if (previous?.undoing) return null;
    if (action === "undo") {
      if (!previous?.batchId || !input || input !== previous.status.undoToken ||
          !["finished","stopped"].includes(previous.status.state)) return null;
      previous.undoing = true;
      try {
        const result = await this.compute.undoCachedOcr(binding, previous.batchId, previous.keys);
        if (!result || this.#run !== previous || !await this.offline.isCurrentBinding(binding)) return null;
        return {...previous.status, undoToken:undefined, ...result};
      } finally {
        if (this.#run === previous) this.#run = undefined;
      }
    }
    if (action === "stop") {
      if (previous?.status?.state === "running") {
        previous.status.state = "stopping";
        previous.controller.abort();
      }
      return previous?.status ?? null;
    }
    if (action !== "start" && action !== "resume") return null;
    const strategy = desktopOcrStrategy(input, "missing");
    if (strategy?.scope !== "missing") return null;
    const { language } = strategy;
    if (["running", "stopping"].includes(previous?.status?.state)) return previous.status;
    const resume = previous?.status?.state === "stopped" || previous?.status?.failed > 0;
    // A stale Resume click must never become a new scan of the entire cache.
    if ((action === "resume") !== resume) return previous?.status ?? null;
    const cache = await this.originals.cacheSummary();
    if (!await this.offline.isCurrentBinding(binding)) return null;
    if (previous?.undoing || this.#run !== previous) return this.#run?.binding === binding ? this.#run.status : null;
    if (cache.unavailable) return null;
    const available = new Set(cache.entries.map(entry => entry.key));
    // Expired leases stay in the checkpoint but cannot be sent to an engine.
    const staleKeys = new Set(cache.stale?.map(entry => entry.key));
    const keys = resume ? previous.keys.filter(key => available.has(key) || staleKeys.has(key)) : [...available];
    const batchId = (resume && previous.batchId) || randomUUID();
    const run = { binding, keys, batchId, input, controller: new AbortController(), status: {
      state: "running", language, total: keys.length, completed: 0, failed: 0, searchable: 0, empty: 0, reason: null,
      ...(resume && previous.status.undoToken && {undoToken:randomUUID()}),
    } };
    this.#run = run;
    try {
      if (this.compute.saveBatchSelection && !await this.compute.saveBatchSelection(binding, input, keys, batchId)) {
        throw new Error("storage_unavailable");
      }
    } catch {
      run.status.state = "stopped";
      run.status.reason = "storage_unavailable";
      return this.#run === run ? run.status : null;
    }
    if (this.#run !== run || !await this.offline.isCurrentBinding(binding)) return null;
    if (!keys.length) {
      this.#run = { binding, revision };
      return null;
    }
    void this.#process(run, available, plan, openService);
    return run.status;
  }

  async #process(run, entries, plan, openService) {
    const {status, controller} = run;
    const {language} = status;
    const {signal} = controller;
    try {
      for (const key of run.keys) {
        if (signal.aborted || !await this.offline.isCurrentBinding(run.binding)) break;
        if (!entries.has(key)) {
          status.failed++;
          status.reason = "original_not_cached";
          continue;
        }
        const result = await this.compute.recognizeMissing(key, run.input, undefined, signal, undefined, {
          plan, openService, batchId:run.batchId, onProgress:({saved})=>{ if (saved) status.undoToken ??= randomUUID(); },
        });
        if (signal.aborted) break;
        if (result.ok) {
          const book = result.coverage;
          const empty = book.ocrEmptyPagesByLanguage?.[language] ?? 0;
          // processedPages measures native extraction. Only OCR on native gaps can close those gaps.
          if (book.nativeScanPending || book.processedPages !== book.pageCount ||
              (book.recognizedMissingPages ?? 0) + empty !== book.missingTextPagesCount) {
            status.failed++;
            status.reason = result.failure ?? "partial";
            continue;
          }
          recordCompletedOcrBook(status, book);
        } else if (pausing.has(result?.code) || stopsOcrBook(result?.code)) {
          status.reason = result.code;
          break;
        } else {
          status.failed++;
          status.reason = result?.code ?? "source_unavailable";
        }
      }
    } catch { status.reason = "source_unavailable"; }
    finally {
      run.revision = this.compute.textRevision;
      status.state = signal.aborted || status.completed + status.failed < status.total ? "stopped" : "finished";
    }
  }
}
