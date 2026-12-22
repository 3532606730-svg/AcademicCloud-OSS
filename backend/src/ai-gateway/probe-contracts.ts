/** Private, redacted probe DTOs. They grant no general inference permission. */
import type { AiAgentDialect } from "./agent-ports.js";
import { AI_THINKING_CONTROLS, aiThinkingEnables, type AiDialect, type AiThinkingControl } from "./contracts.js";
import type { AiRevisionInput } from "./public-contracts.js";
import type { AiConnectionErrorCode } from "./connection-ports.js";

/** Executable probes; each matches one entry of the 047 capability registry and grants no other use. */
export const AI_PROBE_CAPABILITIES = ["chat", "json", "stream", "tools", "vision", "pdf", "embedding", "reranking"] as const;
/** A probe asks for 128 output tokens, or 4096 when the saved shape enables thinking: thinking counts toward max_tokens, so the smaller
 * ceiling can end before the model answers the nonce (ADR-056 amendment part 2). */
export const AI_PROBE_OUTPUT_TOKENS = { standard: 128, thinking: 4096 } as const;
export type AiProbeOutputTokens = typeof AI_PROBE_OUTPUT_TOKENS[keyof typeof AI_PROBE_OUTPUT_TOKENS];
export function probeAllowance(thinkingControl: AiThinkingControl | null | undefined): AiProbeOutputTokens {
  return aiThinkingEnables(thinkingControl) ? AI_PROBE_OUTPUT_TOKENS.thinking : AI_PROBE_OUTPUT_TOKENS.standard;
}
export type AiProbeCapability = typeof AI_PROBE_CAPABILITIES[number];
export type AiProbeOutcome = "supported" | "unsupported" | "temporary_failure";
export type AiProbeReason = AiConnectionErrorCode | "probe_mismatch" | "incomplete_output" | "refused"
  | "consent_expired" | "source_changed" | "interrupted" | "stream_not_observed";
export interface AiProbeUsage { inputTokens: number | null; outputTokens: number | null }
/**
 * ADR-073: a probe's evidence belongs to exactly one request shape. `provider_default` is the null saved shape, which sends no thinking
 * fields at all — a different request from `thinking_disabled`, so the two never share evidence either.
 */
export type AiProbeThinkingScope = AiThinkingControl | "provider_default";
export const AI_PROBE_THINKING_SCOPES = ["provider_default", ...AI_THINKING_CONTROLS] as const;
export const aiProbeThinkingScope = (control: AiThinkingControl | null | undefined): AiProbeThinkingScope => control ?? "provider_default";
/** The shape a scope actually asks the wire for; `provider_default` sends none. */
export const aiProbeThinkingControl = (scope: AiProbeThinkingScope): AiThinkingControl | null => scope === "provider_default" ? null : scope;
/** Bounded protocol facts only; never provider content, arguments, prompts or nonces. */
export type AiProbeProof =
  | { kind: "stream"; deltaEventCount: number; deltaArrivalBatches: number; earlyContent: boolean; completed: boolean }
  | { kind: "tools"; fixedCallMatched: boolean; executed: false }
  /** Identical inputs agreed and a different input was less similar; no vector values are kept. */
  | { kind: "embedding"; dimensions: number; consistent: boolean; distinct: boolean }
  /** Whether the one relevant passage among the fixed documents ranked first. */
  | { kind: "reranking"; documents: 4; results: number; topMatched: boolean };
export interface AiProbeConsentInput extends AiRevisionInput { capability: AiProbeCapability; adapterVersion: string;
  /** ADR-073: the shape this consent tests. Omitted means the profile's saved shape. */
  thinkingControl?: AiProbeThinkingScope }
export interface AiProbeConsentView {
  consentId: string; profileId: string; profileRevision: number; credentialRevision: number;
  adapterVersion: string; capability: AiProbeCapability; thinkingControl: AiProbeThinkingScope;
  maxOutputTokens: AiProbeOutputTokens; price: "unknown"; expiresAt: string;
}
export interface AiProbeRunInput { consentId: string; approved: true; acceptUnknownPrice: true }
export interface AiProbeAttemptView extends AiProbeUsage {
  id: string; profileId: string; capability: AiProbeCapability;
  profileRevision: number; credentialRevision: number; adapterVersion: string;
  /** The request shape this consent is for (ADR-073); a probe of one shape never licenses another. */
  thinkingControl: AiProbeThinkingScope;
  maxOutputTokens: AiProbeOutputTokens; price: "unknown"; quotedAt: string; consentExpiresAt: string;
  consentedAt: string | null; deadlineAt: string | null; dispatchedAt: string | null; finishedAt: string | null;
  state: "quoted" | "pending" | "completed" | "cancelled" | "stale" | "interrupted";
  outcome: AiProbeOutcome | null; reasonCode: AiProbeReason | null;
  proof?: AiProbeProof | null;
}
export interface AiProbeObservationView {
  profileId: string; capability: AiProbeCapability; profileRevision: number; credentialRevision: number;
  adapterVersion: string; thinkingControl: AiProbeThinkingScope; attemptId: string; evidence: "probe"; status: AiProbeOutcome;
  reasonCode: AiProbeReason | null; checkedAt: string; expiresAt: string; valid: boolean;
  proof?: AiProbeProof | null;
}
export interface AiProbeSettingsView {
  /** Results count only under the configured adapter version for the saved protocol. */
  adapterVersions: Record<AiDialect, string> & Partial<Record<AiAgentDialect, string>>; observations: AiProbeObservationView[]; recentAttempts: AiProbeAttemptView[];
}
export interface AiProbeRunView { attempt: AiProbeAttemptView; probes: AiProbeSettingsView }
export interface AiProbeSettingsReader { settingsView(accountId: string): AiProbeSettingsView }
