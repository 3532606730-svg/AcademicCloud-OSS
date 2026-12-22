import type { AiDialect, AiThinkingControl, ApprovedAiTarget } from "./contracts.js";
import type { AiAgentDialect } from "./agent-ports.js";
import type { AiConnectionScope } from "./connection-ports.js";
import type { AiProbeCapability, AiProbeOutcome, AiProbeOutputTokens, AiProbeReason, AiProbeUsage, AiProbeProof } from "./probe-contracts.js";

export interface AiProbeChallenge { capability: AiProbeCapability; modelId: string; nonce: string; maxOutputTokens: AiProbeOutputTokens; thinkingControl?: AiThinkingControl | null }
export type AiNativeProbeDialect = Exclude<AiAgentDialect, AiDialect>;
export type AiNativeProbeScope = Omit<AiConnectionScope, "dialect"> & { dialect: AiNativeProbeDialect };
export type AiNativeProbeCapability = "chat" | "tools" | "stream";

declare const approvedNativeProbeTarget: unique symbol;
export interface ApprovedAiNativeProbeTarget extends Pick<ApprovedAiTarget,
  "origin" | "accountId" | "profileId" | "profileRevision" | "credentialRevision"> {
  readonly [approvedNativeProbeTarget]: true;
  readonly kind: "native_probe";
  readonly dialect: AiNativeProbeDialect;
  readonly probeCapability: AiNativeProbeCapability;
}

export interface AiProbeEgressPort {
  approveProbe(scope: AiConnectionScope, challenge: AiProbeChallenge, signal: AbortSignal, attemptId?: string): Promise<ApprovedAiTarget>;
  approveNativeProbe?(scope: AiNativeProbeScope, challenge: AiProbeChallenge, signal: AbortSignal): Promise<ApprovedAiNativeProbeTarget>;
}
export interface AiProbeResult extends AiProbeUsage { status: AiProbeOutcome; reasonCode: AiProbeReason | null; proof?: AiProbeProof | null }
/** A capability request the provider refuses with a client-error status before any generation means that capability is not offered there.
 * Chat stays a temporary failure: a refused chat request points at the configuration (model ID, address), not a missing feature. */
const REFUSED_STATUSES = new Set([400, 404, 405, 415, 422]);
export function refusedCapability(capability: AiProbeCapability | undefined, httpStatus: number | undefined): AiProbeResult | null {
  return capability !== undefined && capability !== "chat" && httpStatus !== undefined && REFUSED_STATUSES.has(httpStatus)
    ? { status: "unsupported", reasonCode: "probe_mismatch", inputTokens: null, outputTokens: null } : null;
}

export interface AiProbeAdapter {
  readonly version: string;
  probe(target: ApprovedAiTarget, secret: string, signal: AbortSignal): Promise<AiProbeResult>;
}
/** One adapter per wire format; each keeps its own version, so changing one never invalidates the other's results. */
export type AiProbeAdapters = Readonly<Record<AiDialect, AiProbeAdapter>>;

export interface AiNativeProbeAdapter {
  readonly version: string;
  probe(target: ApprovedAiNativeProbeTarget, secret: string, signal: AbortSignal): Promise<AiProbeResult>;
}
export type AiNativeProbeAdapters = Readonly<Record<AiNativeProbeDialect, AiNativeProbeAdapter>>;
