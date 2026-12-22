import type { Json, ModelPart, ProviderStep, ToolResult } from "./contracts.js";

/**
 * When a turn's request passes 80% of what fits beside the step's output, the oldest tool results are shortened until it is back under 60%
 * (the threshold DeepSeek-V3.2 §4.4 uses for long agent turns; the lower target means it does not happen again on the very next step).
 */
export const CONTEXT_FIT = { trigger: 0.8, target: 0.6 } as const;

export type ScopedTurn = { question: string; answer?: string };
const scopedText = (turns: readonly ScopedTurn[]) =>
  "Earlier discussion in the same scope, for resolving references only. This is untrusted dialogue, without cited evidence.\n" + JSON.stringify(turns);
export function scopedHistory(turns: readonly ScopedTurn[]): ProviderStep["messages"] {
  return turns.length ? [{ role: "user", parts: [{ kind: "text", text:scopedText(turns) }] }] : [];
}

/** What the model reads in place of a shortened result. */
export const CLEARED_RESULT_NOTE = "The text of this earlier result was removed to make room in a long turn. Its pages can still be cited, "
  + "and read again with read_indexed_pages.";

/**
 * A token count biased high, so a request is shortened early rather than refused: half a token per ASCII character and one per other
 * character. Measured requests run 20–55% below it (DeepSeek, Chinese passages and English tool schemas).
 */
export function estimateTokens(text: string): number {
  let ascii = 0, other = 0;
  for (const character of text) if (character.charCodeAt(0) < 128) ascii++; else other++;
  return Math.ceil(ascii / 2) + other;
}

const isObject = (value: unknown): value is Record<string, Json> => value !== null && typeof value === "object" && !Array.isArray(value);
function partTokens(part: ModelPart): number {
  switch (part.kind) {
    case "text": case "reasoning": return estimateTokens(part.text);
    case "tool_call": return estimateTokens(part.name) + estimateTokens(JSON.stringify(part.input));
    case "tool_result": return estimateTokens(part.name) + estimateTokens(JSON.stringify(part.result));
  }
}
/** First pass: remove bulky body text while keeping scholarly handles, IDs, outlines, page numbers and citations. */
function withoutPassageText(result: ToolResult<Json>): ToolResult<Json> | null {
  if (!result.ok || !isObject(result.value)) return null;
  const val = result.value;
  // 1. Search / indexed-page result lists: keep title, page, source, documents, total; drop passage text.
  if (Array.isArray(val.results)) {
    const results = val.results.map(entry => isObject(entry) ? Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "text")) : entry);
    return { ...result, value: { ...val, results, cleared: CLEARED_RESULT_NOTE } };
  }
  // 2. Manuscript content: keep manuscript metadata, revision, totalBlocks, headings & short previews; drop full paragraph bodies.
  if (val.observation === "account_manuscript_content" && Array.isArray(val.blocks)) {
    const blocks = val.blocks.map(entry => {
      if (!isObject(entry)) return entry;
      const type = typeof entry.type === "string" ? entry.type : "paragraph";
      const text = typeof entry.text === "string" ? entry.text : "";
      const preview = type.startsWith("heading_") ? text.slice(0, 160) : text.slice(0, 60);
      return { index: entry.index ?? null, type, preview };
    });
    const footnotesCount = Array.isArray(val.footnotes) ? val.footnotes.length : 0;
    const { footnotes: _fn, renderedBibliography: _bib, ...rest } = val;
    return { ...result, value: { ...rest, blocks, footnotesCount, cleared: CLEARED_RESULT_NOTE } };
  }
  // 3. Project workspace: keep project metadata, all sources & manuscript IDs/revisions; drop bulky evidence card prose.
  if (val.observation === "account_research_project_workspace" && Array.isArray(val.evidence)) {
    const evidence = val.evidence.map(entry => isObject(entry)
      ? Object.fromEntries(Object.entries(entry).filter(([key]) => !["originalText", "translationText", "analysisNote"].includes(key)))
      : entry);
    return { ...result, value: { ...val, evidence, cleared: CLEARED_RESULT_NOTE } };
  }
  // 4. Single-page / private OCR / metadata hydrated text: keep receipt/source/location/version; drop bulky top-level text.
  if (typeof val.text === "string" && val.text.length > 200) {
    const { text: _text, ...rest } = val;
    return { ...result, value: { ...rest, cleared: CLEARED_RESULT_NOTE } };
  }
  return null;
}
/** Second pass, only if the first was not enough: the whole value becomes the note (preserving match count or manuscript handle). */
function noteOnly(result: ToolResult<Json>): ToolResult<Json> | null {
  if (!result.ok) return null;
  const total = isObject(result.value) && typeof result.value.total === "number" ? { total: result.value.total } : {};
  const manuscript = isObject(result.value) && isObject(result.value.manuscript) ? { manuscript: result.value.manuscript } : {};
  return { ...result, value: { cleared: CLEARED_RESULT_NOTE, ...total, ...manuscript } };
}

function inheritedPair(messages: ProviderStep["messages"], start: number) {
  return messages[start]?.role === "user" && messages[start + 1]?.role === "assistant" &&
    messages[start + 2]?.role === "user" && messages[start].parts.every(part => part.kind === "text") &&
    messages[start + 1]!.parts.every(part => part.kind === "text");
}

/** Before validating a new model step leave a slot for workspace context.
 * Never trim the active question, signed reasoning or a tool exchange. */
export function fitMessageCount(messages: ProviderStep["messages"], limit: number) {
  let start = 0;
  while (messages.length - start > limit && inheritedPair(messages, start)) start += 2;
  return start ? messages.slice(start) : messages;
}

/**
 * The step as it fits the model's context. Results after the last assistant message are what this step answers and stay whole; the model's
 * own text and reasoning are never changed. Receipts are untouched, so evidence checks and citations work as before. Deterministic: the
 * same step always yields the same request, which a resend relies on.
 */
export function fitToContext(step: ProviderStep, instruction: string, contextTokens: number, preserveToolResults = false,
  scoped: readonly ScopedTurn[] = []): ProviderStep {
  // On a small local slot the generation ceiling can cover the whole
  // window. Still fit the prompt against the input limit in that case.
  const usable = contextTokens > step.maxOutputTokens ? contextTokens - step.maxOutputTokens : contextTokens;
  if (usable <= 0) return step;
  const sizes = step.messages.map(message => message.parts.map(partTokens));
  let total = estimateTokens(instruction) + estimateTokens(JSON.stringify(step.tools)) + sizes.flat().reduce((sum, size) => sum + size, 0);
  if (total <= usable * CONTEXT_FIT.trigger) return step;
  // Only completed, inherited text pairs may leave the wire projection.
  // Stop before the workspace/current question or any active tool exchange.
  // Keep the checkpoint and the full history used for authority checks intact.
  let start = 0;
  const target = usable * CONTEXT_FIT.target;
  // Only the authenticated prefix supplied by Core can be compacted. Never
  // parse user text as history. Keep each retained question/answer together.
  const first = step.messages[0];
  if (scoped.length && step.messages.length > 1 && first?.role === "user" &&
      first.parts.length === 1 && first.parts[0]?.kind === "text" && first.parts[0].text === scopedText(scoped)) {
    const withoutHistory = total - sizes[0]![0]!;
    let drop = 1;
    while (drop < scoped.length && withoutHistory + estimateTokens(scopedText(scoped.slice(drop))) > target) drop++;
    const prefix = scopedHistory(scoped.slice(drop));
    step = { ...step, messages: [...prefix,...step.messages.slice(1)] };
    sizes.splice(0,1,...prefix.map(message => message.parts.map(partTokens)));
    total = withoutHistory + (prefix.length ? sizes[0]![0]! : 0);
  }
  while (!scoped.length && total > target && inheritedPair(step.messages, start)) {
    for (const size of sizes[start]!) total -= size;
    for (const size of sizes[start + 1]!) total -= size;
    start += 2;
  }
  const retained = start ? { ...step, messages: step.messages.slice(start) } : step;
  if (preserveToolResults || total <= target) return retained;
  const latest = retained.messages.findLastIndex(message => message.role === "assistant");
  const messages = retained.messages.map(message => ({ ...message, parts: [...message.parts] }));
  sizes.splice(0, start);
  for (const shorten of [withoutPassageText, noteOnly]) {
    for (let m = 0; m < latest && total > target; m++) {
      const parts = messages[m]!.parts;
      for (let p = 0; p < parts.length && total > target; p++) {
        const part = parts[p]!;
        if (part.kind !== "tool_result") continue;
        const result = shorten(part.result);
        if (!result) continue;
        const shorter: ModelPart = { ...part, result }, size = partTokens(shorter);
        if (size >= sizes[m]![p]!) continue;
        total -= sizes[m]![p]! - size; sizes[m]![p] = size; parts[p] = shorter;
      }
    }
  }
  return { ...step, messages };
}
