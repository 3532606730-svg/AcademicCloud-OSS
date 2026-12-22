/** Optional account-owned AI boundary; no Library/Reader dependency on providers. */
export const AI_CAPABILITIES = ["chat", "stream", "tools", "json", "vision", "pdf", "embedding", "reranking"] as const;
export type AiCapability = typeof AI_CAPABILITIES[number];
export type AiRole = "default" | "chat" | "research" | "translation" | "ocr" | "vision" | "embedding" | "reranking";
export type AiProtocol = "openai_compatible" | "native_vendor" | "custom_compatible";
/** The wire format a cloud profile speaks; `native_vendor` is the Anthropic Messages API (ADR-056 "Anthropic Messages"). */
export type AiDialect = "openai" | "anthropic";
export const aiDialect = (protocol: AiProtocol): AiDialect => protocol === "native_vendor" ? "anthropic" : "openai";
export type AiExecution = "cloud" | "member_device";
/** Every saved shape names one provider-documented request. The three thinking_enabled_* shapes are the Anthropic Messages form
 * DeepSeek documents: thinking.type = enabled plus output_config.effort (AR2 thinking, ADR-056 amendment). */
export const AI_THINKING_CONTROLS = ["thinking_disabled", "enable_thinking_false", "reasoning_effort_minimal",
  "thinking_enabled_low", "thinking_enabled_high", "thinking_enabled_max"] as const;
export type AiThinkingControl = typeof AI_THINKING_CONTROLS[number];
/** The effort an enabling shape sends; null for every shape that does not enable thinking. */
export const aiThinkingEffort = (control: AiThinkingControl | null | undefined): "low" | "high" | "max" | null =>
  control === "thinking_enabled_low" ? "low" : control === "thinking_enabled_high" ? "high" : control === "thinking_enabled_max" ? "max" : null;
/** Explicit effort choices on Messages and the documented DeepSeek Chat wire. */
export const aiThinkingEnables = (control: AiThinkingControl | null | undefined): boolean => aiThinkingEffort(control) !== null;
/** Identifies the exact provider-owned Flash endpoints, excluding compatible proxies. */
/** OpenAI itself, with its regional hosts. Only it gets OpenAI's own request fields. */
export const isOpenAiPlatform = (baseUrl: string): boolean => /^https:\/\/(?:[a-z]{2}\.)?api\.openai\.com\/v1$/u.test(baseUrl);
export function isOfficialDeepSeekFlash(dialect: string, baseUrl: string, modelId: string): boolean {
  if (modelId !== "deepseek-flash") return false;
  return dialect === "anthropic" ? baseUrl === "https://api.deepseek.com/anthropic"
    : dialect === "openai" && (baseUrl === "https://api.deepseek.com" || baseUrl === "https://api.deepseek.com/v1");
}

/** The four per-question thinking modes and the saved shape each one sends (ADR-073). */
export const AI_THINKING_MODES = { off: "thinking_disabled", low: "thinking_enabled_low", high: "thinking_enabled_high", max: "thinking_enabled_max" } as const;
export type AiThinkingMode = keyof typeof AI_THINKING_MODES;
export const isAiThinkingMode = (value: unknown): value is AiThinkingMode => typeof value === "string" && Object.hasOwn(AI_THINKING_MODES, value);
/** Which saved shapes an agent step may send for a dialect: the chat-documented shapes on the OpenAI wire, thinking.type = disabled or an
 * enabling effort shape on the Anthropic wire, nothing on any other protocol. Null always means the provider default. */
export const aiThinkingSupported = (dialect: AiDialect | "openai_responses" | "google_gemini", control: AiThinkingControl | null | undefined): boolean =>
  control === null || control === undefined ? true
    : dialect === "openai" ? !aiThinkingEnables(control)
    : dialect === "anthropic" ? control === "thinking_disabled" || aiThinkingEnables(control)
    : false;
/** These Claude families cannot guarantee zero thinking, including between tool calls. */
export const anthropicThinkingSupported = (modelId: string, control: AiThinkingControl | null | undefined): boolean =>
  aiThinkingSupported("anthropic", control) && !(control === "thinking_disabled" &&
    /^claude-(?:(?:opus|sonnet)-5-5|fable|mythos)(?:-|$)/iu.test(modelId.trim()));

/** https://api-docs.deepseek.com/guides/thinking_mode — Flash Chat uses its own toggle
 * and three distinct efforts. The generic minimal alias maps to low, not to off. */
export function aiRequestThinkingSupported(dialect: Parameters<typeof aiThinkingSupported>[0], baseUrl: string, modelId: string,
  control: AiThinkingControl | null | undefined): boolean {
  if (dialect === "anthropic") return anthropicThinkingSupported(modelId, control);
  if (dialect === "openai" && isOfficialDeepSeekFlash(dialect,baseUrl,modelId)) {
    return control == null || control === "thinking_disabled" || aiThinkingEnables(control);
  }
  return aiThinkingSupported(dialect,control);
}
export interface AiProfileConfig {
  label: string; protocol: AiProtocol; execution: AiExecution; baseUrl: string; modelId: string;
  /** Omission is accepted from older clients; saved profiles expose null for the provider default. */
  thinkingControl?: AiThinkingControl | null;
}
export interface AiModelProfile extends AiProfileConfig {
  id: string; accountId: string; revision: number; credentialRevision: number; enabled: boolean;
  credential: { custody: "server_vault" | "member_device"; handle: string } | null;
}
export interface AiRoleBinding { accountId: string; role: AiRole; profileId: string | null; revision: number }
export interface AiCapabilityObservation {
  profileId: string; accountId: string; profileRevision: number; credentialRevision: number; adapterVersion: string;
  capability: AiCapability; status: "supported" | "unsupported" | "temporary_failure";
  evidence: "advertised" | "probe"; expiresAt: number;
}
export interface AiExecutionConsent {
  accountId: string; profileId: string; profileRevision: number; credentialRevision: number;
  /** A user permission for this bounded operation; unknown price requires it too. */
  approved: boolean; expiresAt: number; maxOutputTokens: number;
}
/** Never use the profile URL directly in an HTTP adapter. The egress port issues this after DNS/socket policy checks. */
declare const approvedTarget: unique symbol;
export interface ApprovedAiTarget {
  readonly [approvedTarget]: true; readonly origin: string; readonly accountId: string; readonly profileId: string;
  readonly profileRevision: number; readonly credentialRevision: number; readonly dialect: AiDialect;
  /** Dispatch hint only; transport still verifies the private single-use pin and operation. */
  readonly probeCapability?: AiCapability;
}
export interface AiCredentialVault {
  withCredential<T>(scope: { accountId: string; profileId: string; profileRevision: number; credentialRevision: number; origin: string }, handle: string,
    work: (secret: string) => Promise<T>): Promise<T>;
  revoke(accountId: string, profileId: string, handle: string): Promise<void>;
}
export interface AiProviderAdapter {
  readonly version: string;
  discoverModels(target: ApprovedAiTarget, signal: AbortSignal): Promise<Array<{ id: string; advertisedCapabilities: AiCapability[] }>>;
  probe(target: ApprovedAiTarget, capability: AiCapability, consent: AiExecutionConsent, signal: AbortSignal): Promise<"supported" | "unsupported">;
}
