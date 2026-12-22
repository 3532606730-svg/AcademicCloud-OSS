import type { Json } from "./contracts.js";
import { providerObject, ResearchProviderError } from "./provider-model.js";

/** Syntactic validation for the bounded object/primitive schemas used by workstation and global-source tools. */
function validate(value: unknown, rawSchema: Json): void {
  const schema = rawSchema as Record<string, unknown>;
  const bad = (): never => { throw new ResearchProviderError("invalid_input"); };
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) bad();
  if (schema.type === "string") {
    if (typeof value !== "string" || value.length < (Number(schema.minLength) || 0)
      || value.length > (Number(schema.maxLength) || 16_000) || !value.isWellFormed()
      || typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) bad();
  } else if (schema.type === "integer") {
    if (typeof value !== "number" || !Number.isSafeInteger(value)
      || value < (typeof schema.minimum === "number" ? schema.minimum : -Number.MAX_SAFE_INTEGER)
      || value > (typeof schema.maximum === "number" ? schema.maximum : Number.MAX_SAFE_INTEGER)) bad();
  } else if (schema.type === "boolean") {
    if (typeof value !== "boolean") bad();
  } else if (schema.type === "array") {
    if (!Array.isArray(value) || value.length < (Number(schema.minItems) || 0)
      || value.length > (Number(schema.maxItems) || 128)) bad();
    const items = value as unknown[];
    if (schema.uniqueItems === true && new Set(items.map(item => JSON.stringify(item))).size !== items.length) bad();
    for (const item of items) validate(item, schema.items as Json);
  } else if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) bad();
    const properties = schema.properties as Record<string, Json> | undefined;
    if (properties) {
      for (const key of (schema.required as string[] | undefined) ?? []) if (!Object.hasOwn(value as object, key)) bad();
      for (const [key, child] of Object.entries(value as object)) {
        if (properties[key]) validate(child, properties[key]);
        else if (schema.additionalProperties === false) bad();
      }
    }
  }
}

export function parseBoundedToolObject(input: Json, schema: Json): Json {
  const object = schema as { required?: string[]; properties: Record<string, Json> };
  const required = object.required ?? [], allowed = Object.keys(object.properties);
  providerObject(input, required, allowed.filter(key => !required.includes(key)));
  validate(input, schema);
  return input;
}
