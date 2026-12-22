import { ResearchSourceRequestError } from "./ports.js";

const MAX_RESPONSE = 1024 * 1024;

/** Root containers have depth 1; only nested arrays/objects add depth. Every container and leaf counts as one value. */
export function parseSourceJson(body: Buffer): unknown {
  if (!Buffer.isBuffer(body) || body.byteLength > MAX_RESPONSE) throw new ResearchSourceRequestError("invalid_response");
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); }
  catch { throw new ResearchSourceRequestError("invalid_response"); }
  const isContainer = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
  const pending = [{ value: parsed, depth: isContainer(parsed) ? 1 : 0 }];
  let values = 0;
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (++values > 200_000 || depth > 64) throw new ResearchSourceRequestError("invalid_response");
    if (isContainer(value)) {
      const keys = Object.keys(value);
      if (values + pending.length + keys.length > 200_000) throw new ResearchSourceRequestError("invalid_response");
      for (const key of keys) {
        const child = value[key];
        pending.push({ value: child, depth: depth + +isContainer(child) });
      }
    }
  }
  return parsed;
}
