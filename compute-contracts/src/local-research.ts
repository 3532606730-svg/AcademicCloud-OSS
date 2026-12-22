/** Versioned, bounded pure-computation boundary. This grants no access to any source or account. */
import type { CollationComparison } from "./collation.js";
import type { ceToHistorical, ganzhiLookup, hijriYearToCeRange, reignToCe } from "./chronology.js";

export const LOCAL_RESEARCH_PROTOCOL_VERSION = "academiccloud-local-research-v1";
export const LOCAL_RESEARCH_ENGINE_VERSION = "academiccloud-deterministic-research-v1";
export const LOCAL_RESEARCH_LIMITS = Object.freeze({
  witnessTextChars: 40_000,
  witnesses: 3,
  labelChars: 120,
  ganzhiSpan: 2_000,
  requestBytes: 700_000,
  responseBytes: 1_000_000,
});

export type ChronologyInput =
  | { mode: "reign_to_ce"; reignTitle: string; reignYear: number; dynasty?: string }
  | { mode: "ce_to_historical"; ceYear: number }
  | { mode: "ganzhi_lookup"; ganzhi: string; startYear: number; endYear: number }
  | { mode: "hijri_to_ce"; hijriYear: number };
export interface CollationInput {
  base: { label: string; text: string };
  witnesses: Array<{ label: string; text: string }>;
  ignorePunctuation: boolean;
  foldVariants: boolean;
}
export type LocalResearchRequest =
  | { operation: "chronology"; input: ChronologyInput }
  | { operation: "collation"; input: Omit<CollationInput, "ignorePunctuation" | "foldVariants">
    & Partial<Pick<CollationInput, "ignorePunctuation" | "foldVariants">> };
export type NormalizedLocalResearchRequest =
  | { operation: "chronology"; input: ChronologyInput }
  | { operation: "collation"; input: CollationInput };
export type LocalChronologyResult = ReturnType<typeof reignToCe> | ReturnType<typeof ceToHistorical>
  | ReturnType<typeof ganzhiLookup> | ({ datasetVersion: string; mode: "hijri_to_ce" } & ReturnType<typeof hijriYearToCeRange>);
export type LocalResearchValue =
  | { observation: "historical_chronology_conversion"; datasetVersion: string; datasetNote: string; result: LocalChronologyResult }
  | { observation: "textual_witness_collation"; baseLabel: string; options: { ignorePunctuation: boolean; foldVariants: boolean };
    limits: { units: number; edits: number; variants: number; contextUnits: number }; comparisons: Array<CollationComparison & { label: string }> };
export type LocalResearchErrorCode = "invalid_input" | "not_authorized" | "busy" | "aborted" | "timeout" | "runtime_unavailable"
  | "worker_failed" | "protocol_mismatch" | "result_too_large" | "closed";
export type LocalResearchOutcome =
  | { ok: true; protocolVersion: typeof LOCAL_RESEARCH_PROTOCOL_VERSION; engineVersion: typeof LOCAL_RESEARCH_ENGINE_VERSION;
    operation: LocalResearchRequest["operation"]; value: LocalResearchValue;
    execution: { placement: "device_local"; transport: "electron_utility_process" | "node_child_process";
      workerPid: number; durationMs: number; network: false; persisted: false; sourceAuthority: false } }
  | { ok: false; code: LocalResearchErrorCode };
export type LocalResearchCapabilities =
  | { available: false; code: "runtime_unavailable" }
  | { available: boolean; protocolVersion: typeof LOCAL_RESEARCH_PROTOCOL_VERSION; engineVersion: typeof LOCAL_RESEARCH_ENGINE_VERSION;
    operations: Array<LocalResearchRequest["operation"]>; placement: "device_local"; network: false; persisted: false;
    sourceAuthority: false; limits: typeof LOCAL_RESEARCH_LIMITS };

export class LocalResearchInputError extends Error {
  readonly code = "invalid_input";
  constructor() { super("invalid_input"); }
}

function object(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null)) throw new LocalResearchInputError();
  const allowed = new Set([...required, ...optional]);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (required.some(key => !Object.hasOwn(descriptors, key)) || Reflect.ownKeys(descriptors).some(key => typeof key !== "string"
    || !allowed.has(key) || !Object.hasOwn(descriptors[key]!, "value"))) {
    throw new LocalResearchInputError();
  }
  return value as Record<string, unknown>;
}
function string(value: unknown, max: number, empty = false): string {
  if (typeof value !== "string" || value.length > max || (!empty && !value.length) || !value.isWellFormed()
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) throw new LocalResearchInputError();
  return empty ? value : value.trim();
}
function integer(value: unknown, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) throw new LocalResearchInputError();
  return value as number;
}

export function normalizeChronologyInput(value: unknown): ChronologyInput {
  const input = object(value, ["mode"], ["reignTitle", "reignYear", "dynasty", "ceYear", "ganzhi", "startYear", "endYear", "hijriYear"]);
  if (input.mode === "reign_to_ce") return {
    mode: input.mode, reignTitle: string(input.reignTitle, 40), reignYear: integer(input.reignYear, 1, 200),
    ...(input.dynasty !== undefined ? { dynasty: string(input.dynasty, 40) } : {}),
  };
  if (input.mode === "ce_to_historical") return { mode: input.mode, ceYear: integer(input.ceYear, -5000, 3000) };
  if (input.mode === "ganzhi_lookup") {
    const startYear = integer(input.startYear, -5000, 3000), endYear = integer(input.endYear, -5000, 3000);
    if (endYear < startYear || endYear - startYear > LOCAL_RESEARCH_LIMITS.ganzhiSpan) throw new LocalResearchInputError();
    return { mode: input.mode, ganzhi: string(input.ganzhi, 8), startYear, endYear };
  }
  if (input.mode === "hijri_to_ce") return { mode: input.mode, hijriYear: integer(input.hijriYear, 1, 2500) };
  throw new LocalResearchInputError();
}
export function normalizeCollationInput(value: unknown): CollationInput {
  const input = object(value, ["base", "witnesses"], ["ignorePunctuation", "foldVariants"]);
  const witness = (value: unknown) => {
    const item = object(value, ["label", "text"]);
    return { label: string(item.label, LOCAL_RESEARCH_LIMITS.labelChars), text: string(item.text, LOCAL_RESEARCH_LIMITS.witnessTextChars, true) };
  };
  if (!Array.isArray(input.witnesses) || Object.getPrototypeOf(input.witnesses) !== Array.prototype
    || input.witnesses.length < 1 || input.witnesses.length > LOCAL_RESEARCH_LIMITS.witnesses
    || Reflect.ownKeys(input.witnesses).length !== input.witnesses.length + 1
    || (input.ignorePunctuation !== undefined && typeof input.ignorePunctuation !== "boolean")
    || (input.foldVariants !== undefined && typeof input.foldVariants !== "boolean")) throw new LocalResearchInputError();
  const witnesses = Array.from({ length: input.witnesses.length }, (_, index) => {
    const item = Object.getOwnPropertyDescriptor(input.witnesses, String(index));
    if (!item || !Object.hasOwn(item, "value")) throw new LocalResearchInputError();
    return witness(item.value);
  });
  return { base: witness(input.base), witnesses,
    ignorePunctuation: input.ignorePunctuation as boolean | undefined ?? true, foldVariants: input.foldVariants as boolean | undefined ?? true };
}
export function normalizeLocalResearchRequest(value: unknown): NormalizedLocalResearchRequest {
  const request = object(value, ["operation", "input"]);
  if (request.operation === "chronology") return { operation: request.operation, input: normalizeChronologyInput(request.input) };
  if (request.operation === "collation") return { operation: request.operation, input: normalizeCollationInput(request.input) };
  throw new LocalResearchInputError();
}
