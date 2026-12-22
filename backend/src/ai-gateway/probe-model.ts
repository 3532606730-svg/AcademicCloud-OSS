import type { AiProbeAttemptView, AiProbeObservationView, AiProbeReason } from "./probe-contracts.js";

export const AI_PROBE_REASONS = ["egress_denied", "connection_failed", "connection_timeout", "connection_cancelled", "provider_auth_failed",
  "discovery_unavailable", "provider_rate_limited", "provider_unavailable", "provider_response_invalid", "provider_redirect_refused", "connection_busy",
  "probe_mismatch", "incomplete_output", "refused", "consent_expired", "source_changed", "interrupted", "stream_not_observed"] as const satisfies readonly AiProbeReason[];
export class AiProbeError extends Error {
  constructor(readonly code: "consent_expired" | "probe_limit") { super(code); this.name = "AiProbeError"; }
}
export interface AiProbeAttemptRecord extends AiProbeAttemptView { accountId: string }
export interface AiProbeObservationRecord extends Omit<AiProbeObservationView, "valid"> { accountId: string }
export interface AiProbeRepository {
  findAttempt(accountId: string, profileId: string, id: string): AiProbeAttemptRecord | null;
  createAttempt(attempt: AiProbeAttemptRecord): void;
  transition(attempt: AiProbeAttemptRecord, expectedState: AiProbeAttemptRecord["state"]): boolean;
  recoverExpired(accountId: string | undefined, now: string): void;
  makeRoom(accountId: string, now: string): boolean;
  countQuotes(accountId: string): number;
  countPending(accountId?: string): number;
  observations(accountId: string, profileId?: string): AiProbeObservationRecord[];
  recentAttempts(accountId: string): AiProbeAttemptRecord[];
  saveObservation(observation: AiProbeObservationRecord): void;
}
