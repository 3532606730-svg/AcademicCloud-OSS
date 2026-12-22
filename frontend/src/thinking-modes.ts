import { AI_THINKING_MODES, aiThinkingSupported, type AiDialect, type AiThinkingMode } from "../../backend/src/ai-gateway/contracts.ts";
import type { AiProbeSettingsView, AiProbeThinkingScope } from "../../backend/src/ai-gateway/probe-contracts.ts";
import { hasAiProbeSupportProof } from "../../backend/src/ai-gateway/probe-proof.ts";

/** Probe evidence displayed in model settings. Core evaluates turn admission separately. */
const REQUIRED = ["chat", "tools"] as const;
export interface ThinkingModeScope { id: string; revision: number; credentialRevision: number }

/**
 * Whether the settings page has valid chat and tools proof for this exact request shape on this profile revision.
 */
export function qualifiedThinkingShape(probes: AiProbeSettingsView | null | undefined, profile: ThinkingModeScope,
  adapterVersion: string | undefined, shape: AiProbeThinkingScope, now = Date.now()): boolean {
  if (!probes || !adapterVersion) return false;
  return REQUIRED.every((capability) => probes.observations.some((item) => item.profileId === profile.id && item.capability === capability
    && item.profileRevision === profile.revision && item.credentialRevision === profile.credentialRevision
    && item.adapterVersion === adapterVersion && item.thinkingControl === shape && item.evidence === "probe" && item.status === "supported"
    && item.valid && Number.isFinite(Date.parse(item.expiresAt)) && Date.parse(item.expiresAt) > now
    && hasAiProbeSupportProof(capability, item.proof)));
}

/**
 * ADR-073: which supported request shapes have current chat and tools proof in the settings snapshot.
 */
export function qualifiedThinkingModes(probes: AiProbeSettingsView | null | undefined, profile: ThinkingModeScope,
  adapterVersion: string | undefined, dialect: AiDialect | "openai_responses" | "google_gemini", now = Date.now()): AiThinkingMode[] {
  return (Object.keys(AI_THINKING_MODES) as AiThinkingMode[]).filter((mode) => {
    const shape = AI_THINKING_MODES[mode];
    if (!aiThinkingSupported(dialect, shape)) return false;
    return qualifiedThinkingShape(probes, profile, adapterVersion, shape, now);
  });
}
