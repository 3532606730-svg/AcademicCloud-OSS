import type { Json, ToolResult } from "./contracts.js";
import { providerDigest } from "./provider-model.js";

/** Calls in a row without anything new, after which the model is asked for its answer. Working through a list of titles may rightly
 * bring many empty searches. */
const CONCLUDE = { unchanged: 4 };
/** Model steps left to write that answer. A run is ended without one only when they pass too. */
const CONCLUDING_STEPS = 2;

// One instance per research turn (or independent investigation). Only Core
// results count. Never infer absence of a private record from an empty list.
export class ReadProgress {
  constructor(private readonly independentReader = false) {}
  private seen = new Map<string, number>();
  private failures = 0;
  private unchanged = 0;
  private empty = 0;
  private concluding = 0;

  observe(name: string, input: Json, result: ToolResult<Json>, read: boolean) {
    if (result.ok && (!read || (!this.independentReader && result.receiptIds.length > 0))) {
      this.seen.clear();
      this.failures = this.empty = this.unchanged = 0;
      return;
    }
    const value = result.ok ? result.value : null;
    const fields = value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
    // Ignore volatile top-level observation metadata, never page, cursor,
    // version or source fields. New data at a previously polled URL is progress.
    const { observedAt, ...stable } = fields ?? {};
    const empty = result.ok && !result.receiptIds.length && !!fields &&
      !fields.next && !fields.nextCursor && !(typeof fields.matchingRows === "number" && fields.matchingRows > 0) &&
      !Object.entries(fields).some(([key,v]) => key !== "unavailable" && Array.isArray(v) && v.length) &&
      (fields.total === 0 || ["hits","documents","transcriptions","results","items","translations","matches","pages"]
        .some(key => Array.isArray(fields[key]) && !fields[key].length));
    const key = [name, providerDigest(input), result.ok ? providerDigest(fields ? stable : value) : result.error.code].join(":");
    const repeats = (this.seen.get(key) ?? 0) + 1;
    this.seen.set(key, repeats);
    this.failures = result.ok ? 0 : this.failures + 1;
    this.empty = empty || !result.ok ? this.empty + 1 : 0;
    this.unchanged = repeats > 1 ? this.unchanged + 1 : 0;
  }
  /** Call this before each model step. */
  beginStep() { this.concluding = this.conclude ? this.concluding + 1 : 0; }
  private get conclude() {
    return this.unchanged >= CONCLUDE.unchanged;
  }
  // If the model ignored the first request to conclude, leave one answer-only step.
  get answerOnly() { return this.conclude && this.concluding > 0; }
  get stopped() { return this.conclude && this.concluding >= CONCLUDING_STEPS; }
  /** What the model should know before its next step. */
  get advice() {
    if (this.conclude) return "\nMany calls in a row brought nothing new. Stop calling tools and write the final answer now, from the results already in this conversation. Say what you checked, what could not be checked and why. An empty search does not prove that something is absent.";
    if (this.failures >= 2 || this.empty >= 4 || this.unchanged > 0) return "\nRecent calls returned no new evidence. Do not repeat the same call. Try other words, another spelling or script, another authorized tool or another source. When you are working through a list, go on with its next item. If nothing can help, answer from what you have and say what could not be checked and why. Do not infer absence.";
    return "";
  }
}
