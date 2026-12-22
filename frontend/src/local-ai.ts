
import type { LocalModelState } from "../../backend/src/ai-gateway/public-contracts.ts";
export type { LocalModelState };

/** Browser-local model access (ADR-056): only the two loopback endpoints Core accepts and the CSP admits. */
export const LOCAL_AI_ENDPOINTS = [
  { endpoint: "http://127.0.0.1:11434/v1", name: "Ollama" },
  { endpoint: "http://127.0.0.1:1234/v1", name: "LM Studio" },
] as const;
export class LocalAiError extends Error {
  constructor(readonly code: "local_unreachable" | "model_missing" | "local_failed" | "local_invalid" | "local_timeout" | "connection_cancelled") {
    super(code); this.name = "LocalAiError";
  }
}
const known = (endpoint: string) => LOCAL_AI_ENDPOINTS.some((item) => item.endpoint === endpoint);
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Lists the server's models; unreachable, blocked by CORS or denied by the browser all look the same from here. */
export async function checkLocalModel(endpoint: string, modelId: string, signal?: AbortSignal): Promise<LocalModelState> {
  if (!known(endpoint) || signal?.aborted) return "unreachable";
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 4000);
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const response = await fetch(`${endpoint}/models`, { signal: controller.signal, credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", redirect: "error" });
    if (response.status === 401 || response.status === 403) return "access_denied";
    if (!response.ok) return "invalid_list";
    const data: unknown = await response.json().catch(() => null);
    if (controller.signal.aborted) return "unreachable";
    if (!object(data) || !Array.isArray(data.data)) return "invalid_list";
    const encoder = new TextEncoder();
    const valid = data.data.every(item => object(item) && typeof item.id === "string" && item.id.trim() &&
      !/[\u0000-\u001f\u007f]/u.test(item.id) && encoder.encode(item.id).byteLength <= 512);
    if (!valid) return "invalid_list";
    if (data.data.some(item => item.id === modelId)) return "ready";
    return data.has_more === true ? "incomplete_list" : "model_missing";
  } catch { return "unreachable"; }
  finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
}

/** One streamed chat request to the local server with the same instruction Core would send. */
