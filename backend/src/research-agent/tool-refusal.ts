import { REFUSAL_REASONS, refusalReason } from "./refusal-reasons.js";
import { RESEARCH_INVALID_ARGUMENTS_KEY, type AgentErrorCode, type AgentFailure, type Json } from "./contracts.js";

type Schema = Record<string, unknown>;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const typeOf = (value: unknown) => value === null ? "null" : Array.isArray(value) ? "array"
  : typeof value === "number" ? Number.isInteger(value) ? "integer" : "number" : typeof value;
const name = (path: string) => path || "arguments";
const PROBLEMS = 4;

/** Name the fields a call got wrong, from the schema the model was given. Only field names, limits and allowed values appear, never a value. */
function problems(value: unknown, raw: unknown, path = ""): string[] {
  if (!record(raw)) return [];
  const schema: Schema = raw;
  const options = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(options)) {
    const tried = options.map(option => problems(value, option, path)).sort((a, b) => a.length - b.length);
    if (tried[0]?.length) {
      // Explain the variant the call was closest to: one that at least accepts this kind of value.
      return tried.find(list => !list.some(text => text.startsWith(`${name(path)} must be `))) ?? tried[0];
    }
  }
  if (schema.const !== undefined && value !== schema.const) return [`${name(path)} must be ${JSON.stringify(schema.const)}`];
  if (Array.isArray(schema.enum) && !schema.enum.includes(value))
    return [`${name(path)} must be one of ${schema.enum.slice(0, 24).map(item => JSON.stringify(item)).join(", ")}`];
  const types = typeof schema.type === "string" ? [schema.type] : Array.isArray(schema.type) ? schema.type as string[] : null;
  const actual = typeOf(value);
  if (types && !types.includes(actual) && !(actual === "integer" && types.includes("number")))
    return [`${name(path)} must be ${types.join(" or ")}, not ${actual}`];
  const found: string[] = [];
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) found.push(`${name(path)} needs at least ${schema.minLength} characters`);
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) found.push(`${name(path)} has ${value.length} characters; the limit is ${schema.maxLength}`);
    if (typeof schema.pattern === "string") {
      try { if (!new RegExp(schema.pattern, "u").test(value)) found.push(`${name(path)} has the wrong format`); } catch { /* Not a pattern this check can read. */ }
    }
  } else if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) found.push(`${name(path)} must be at least ${schema.minimum}`);
    if (typeof schema.maximum === "number" && value > schema.maximum) found.push(`${name(path)} must be at most ${schema.maximum}`);
  } else if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) found.push(`${name(path)} needs at least ${schema.minItems} items`);
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) found.push(`${name(path)} has ${value.length} items; the limit is ${schema.maxItems}. Split the call`);
    if (schema.uniqueItems === true && new Set(value.map(item => JSON.stringify(item))).size !== value.length) found.push(`${name(path)} must not repeat an item`);
    for (const [index, item] of value.entries()) {
      if (found.length >= PROBLEMS) break;
      found.push(...problems(item, schema.items, `${path}[${index}]`));
    }
  } else if (record(value)) {
    const fields = record(schema.properties) ? schema.properties : {};
    for (const key of Array.isArray(schema.required) ? schema.required as string[] : [])
      if (!Object.hasOwn(value, key)) found.push(`${path ? `${path}.` : ""}${key} is missing`);
    for (const [key, child] of Object.entries(value)) {
      if (found.length >= PROBLEMS) break;
      const at = `${path ? `${path}.` : ""}${key.replace(/[^\w-]/gu, "?").slice(0, 48)}`;
      if (Object.hasOwn(fields, key)) found.push(...problems(child, fields[key], at));
      else if (schema.additionalProperties === false) found.push(`${at} is not a field here. Allowed: ${Object.keys(fields).slice(0, 24).join(", ")}`);
    }
    if (typeof schema.minProperties === "number" && Object.keys(value).length < schema.minProperties) found.push(`${name(path)} needs at least ${schema.minProperties} fields`);
  }
  return found;
}

const ADVICE: Partial<Record<AgentErrorCode, string>> = {
  not_found_or_forbidden: "Nothing accessible matches these identifiers. Copy them exactly from an earlier result, or search again.",
  source_changed: "The document or record changed after it was read, or the identifiers belong to different versions. Read it again and use the current identifiers and revision.",
  version_conflict: "The record changed after it was read. Read it again, then repeat the call with its current revision.",
  context_unavailable: "The requested content is not available in this form right now. Try another page, source or tool, or tell the researcher what is missing.",
  context_conflict: "This call conflicts with the current state. Read the current state first.",
  ambiguous_reference: "More than one object matches. Name exactly one of them.",
  capability_unavailable: "This function is not available here at the moment. Continue without it and say so where it matters.",
  tool_not_allowed: "This tool or object is outside the scope of the current question. Use another way, or tell the researcher which scope is needed.",
  egress_denied: "The researcher has not allowed sending data to this service. Continue without it.",
  approval_required: "The researcher still has to decide on prepared changes. Stop preparing more and let them decide first.",
  approval_expired: "The confirmation expired before the change was applied. Propose it again if it is still needed.",
  timeout: "The call took too long. Try once more with a smaller request.",
  provider_failure: "The service did not answer properly. Try once more or use another source.",
  idempotency_conflict: "This call repeats an earlier one with different content. Send it as a new call.",
};

/**
 * What a model needs to continue after a refused call. The ledger stores the code and, for rules of the current draft or record, the
 * key of a fixed sentence. Problems of form are derived from the recorded arguments and the signature the model was given.
 */
export function refusalForModel(error: AgentFailure, input: Json, inputSchema: Json, stale = false): Json {
  const { code } = error;
  if (stale) return { code, advice: "This earlier result is no longer shown because its source changed or access ended. Call the tool again for the current state." };
  const reason = refusalReason(code, error.messageKey);
  if (reason) return { code, advice: REFUSAL_REASONS[reason] };
  if (code === "context_unavailable" && record(input) && !Object.hasOwn(input, "query") && record(inputSchema) && record(inputSchema.properties) && Object.hasOwn(inputSchema.properties, "query"))
    return { code, advice: "No list of Library holdings is available for this call. Call again with query: title words, an author or a phrase. list_project_sources lists an open writing project or collection." };
  if (code !== "invalid_input") return { code, advice: ADVICE[code] ?? "This call cannot be completed. Continue without it." };
  if (record(input) && Object.hasOwn(input, RESEARCH_INVALID_ARGUMENTS_KEY))
    return { code, advice: "The arguments were not readable JSON. Send the call again with one complete JSON object." };
  const wrong = problems(input, inputSchema).slice(0, PROBLEMS);
  const given = record(input) ? Object.keys(input).slice(0, 12).map(key => key.replace(/[^\w-]/gu, "?").slice(0, 48)).join(", ") : "";
  return { code, advice: wrong.length ? "Correct the arguments and call again."
    : `The fields have valid types, but this combination of fields or values is not accepted${given && ` (given: ${given})`}. Leave out what the request does not need, check the rules in the tool description and call again.`,
    ...(wrong.length ? { problems: wrong } : {}) };
}
