import { AI_THINKING_CONTROLS, aiRequestThinkingSupported, type AiProfileConfig, type AiThinkingControl } from "./contracts.js";

/**
 * Fixed endpoints on the user's device (Ollama and LM Studio defaults).
 * The page's CSP admits exactly these origins (ADR-056). The installed Core may use them for an authorized Agent turn. Hosted Core never dials them.
 */
export const AI_LOCAL_ENDPOINTS = ["http://127.0.0.1:11434/v1", "http://127.0.0.1:1234/v1"] as const;

export class AiProfileInputError extends Error {
  constructor() { super("invalid_ai_profile"); this.name = "AiProfileInputError"; }
}
const fail = (): never => { throw new AiProfileInputError(); };
function text(value: unknown, max: number): string {
  if (typeof value !== "string") return fail();
  const result = value.normalize("NFC").trim();
  return result && result.length <= max && !/[\u0000-\u001f\u007f]/u.test(result) ? result : fail();
}

/** Secret-free configuration validation only. DNS/egress approval is a separate mandatory port. */
export function normalizeAiProfile(input: unknown): AiProfileConfig {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return fail();
  const record = input as Record<string, unknown>;
  const fields = new Set(["label", "protocol", "execution", "baseUrl", "modelId", "thinkingControl"]);
  if (Object.keys(record).some((key) => !fields.has(key))) return fail();
  if (typeof record.protocol !== "string" || typeof record.execution !== "string" || !["openai_compatible", "native_vendor", "custom_compatible"].includes(record.protocol) || !["cloud", "member_device"].includes(record.execution)) return fail();
  const thinkingControl = record.thinkingControl ?? null;
  if (thinkingControl !== null && (typeof thinkingControl !== "string"
    || !AI_THINKING_CONTROLS.includes(thinkingControl as AiThinkingControl)
    || record.execution !== "cloud" || record.protocol === "native_vendor")) return fail();
  const baseUrl = normalizeAiEndpoint(record.baseUrl, { execution: record.execution as "cloud" | "member_device", anthropicRoot: record.protocol === "native_vendor" });
  const modelId = text(record.modelId, 512);
  if (!aiRequestThinkingSupported("openai", baseUrl, modelId, thinkingControl as AiThinkingControl | null)) return fail();
  return { label: text(record.label, 120), protocol: record.protocol as AiProfileConfig["protocol"], execution: record.execution as AiProfileConfig["execution"],
    baseUrl, modelId, thinkingControl: thinkingControl as Exclude<AiProfileConfig["thinkingControl"], undefined> };
}

/** Shared lexical endpoint policy for saved provider configurations. This
 * performs no network request; public DNS/pinned TLS approval remains required.
 * Browser-device addresses never become Core cloud endpoints.
 */
export function normalizeAiEndpoint(input: unknown, options: { execution: "cloud" | "member_device"; anthropicRoot: boolean }): string {
  if (!["cloud", "member_device"].includes(options.execution) || typeof options.anthropicRoot !== "boolean") return fail();
  let url: URL;
  try { url = new URL(text(input, 2048)); } catch { return fail(); }
  if (url.username || url.password || url.search || url.hash || !["http:", "https:"].includes(url.protocol)) return fail();
  const host = url.hostname.toLowerCase().replace(/\.$/u, "");
  if (options.execution === "cloud" && (url.protocol !== "https:" || !host.includes(".") || host === "localhost"
    || /(?:^|\.)(?:localhost|local|internal)$/u.test(host) || host.endsWith(".home.arpa")
    || /^(?:127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(?:1[6-9]|2\d|3[01])\.)/u.test(host)
    || host.startsWith("["))) return fail();
  let baseUrl = url.href.replace(/\/+$/u, "");
  if (options.execution === "member_device") {
    // Browser-local models speak the OpenAI form only.
    if (options.anthropicRoot) return fail();
    baseUrl = baseUrl.replace(/^http:\/\/localhost:/u, "http://127.0.0.1:");
    if (!(AI_LOCAL_ENDPOINTS as readonly string[]).includes(baseUrl)) return fail();
  }
  // An Anthropic address is the base vendors document (https://api.anthropic.com, https://relay.example/anthropic); requests add /v1/messages.
  if (options.anthropicRoot) baseUrl = baseUrl.replace(/\/v1$/u, "");
  return baseUrl;
}
