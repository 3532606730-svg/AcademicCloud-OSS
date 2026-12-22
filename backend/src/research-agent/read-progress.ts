import type { Json, ToolResult } from "./contracts.js";
import { providerDigest } from "./provider-model.js";

// One instance per research turn (or independent investigation). Only Core
// results count. Never infer absence of a private record from an empty list.
export class ReadProgress {
  constructor(private readonly independentReader = false) {}
  private seen = new Map<string, number>();
  private failures = 0;
  private unchanged = 0;
  private empty = 0;
  stopped = false;

  observe(name: string, input: Json, result: ToolResult<Json>, read: boolean) {
    if (result.ok && (!read || (!this.independentReader && result.receiptIds.length > 0))) {
      this.seen.clear();
      this.failures = this.empty = this.unchanged = 0;
      this.stopped = false;
      return;
    }
    const value = result.ok ? result.value : null;
    const fields = value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
    // Ignore volatile top-level observation metadata, never page, cursor,
    // version or source fields. New data at a previously polled URL is progress.
    const { observedAt, ...stable } = fields ?? {};
    const empty = result.ok && !result.receiptIds.length && !!fields &&
      (fields.total === 0 || Object.values(fields).some(Array.isArray) &&
        Object.values(fields).every(v => !Array.isArray(v) || !v.length) &&
        Object.keys(fields).some(k => ["hits","documents","transcriptions","results","items","translations","matches"].includes(k)
          && Array.isArray(fields[k])));
    const key = [name, providerDigest(input), result.ok ? providerDigest(fields ? stable : value) : result.error.code].join(":");
    const repeats = (this.seen.get(key) ?? 0) + 1;
    this.seen.set(key, repeats);
    this.failures = result.ok ? 0 : this.failures + 1;
    this.empty = empty || !result.ok ? this.empty + 1 : 0;
    this.unchanged = repeats > 1 ? this.unchanged + 1 : 0;
    this.stopped = this.failures >= 8 || this.empty >= 6 || this.unchanged >= 3 ||
      (repeats >= 3 && this.unchanged >= 2);
  }
  get redirect() { return this.failures >= 2 || this.empty >= 2 || this.unchanged > 0; }
}
