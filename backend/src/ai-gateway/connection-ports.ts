import type { AiDialect, ApprovedAiTarget } from "./contracts.js";
import type { AiAgentDialect } from "./agent-ports.js";
import type { AiNativeProbeAdapters, AiProbeAdapters, AiProbeEgressPort } from "./probe-ports.js";

export interface AiConnectionScope {
  accountId: string;
  profileId: string;
  profileRevision: number;
  credentialRevision: number;
  baseUrl: string;
  /** From the saved protocol; the egress binds it into the pinned target and the transport authenticates accordingly. */
  dialect: AiDialect;
}

export type AiNativeModelsDialect = Exclude<AiAgentDialect, AiDialect>;
export type AiNativeModelsScope = Omit<AiConnectionScope, "dialect"> & { dialect: AiNativeModelsDialect };
export const AI_DISCOVERY_MODEL_LIMIT = 200;
export const isGeminiModelId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value);

declare const approvedNativeModelsTarget: unique symbol;
export interface ApprovedAiNativeModelsTarget extends Pick<ApprovedAiTarget,
  "origin" | "accountId" | "profileId" | "profileRevision" | "credentialRevision"> {
  readonly [approvedNativeModelsTarget]: true;
  readonly kind: "native_models";
  readonly dialect: AiNativeModelsDialect;
}

export type AiConnectionErrorCode = "egress_denied" | "connection_failed" | "connection_timeout" | "connection_cancelled"
  | "provider_auth_failed" | "discovery_unavailable" | "provider_rate_limited" | "provider_unavailable"
  | "provider_response_invalid" | "provider_redirect_refused" | "connection_busy";
export class AiConnectionError extends Error {
  /**
   * Set only when the transport provably wrote nothing of the request — no TLS connection was established, so the provider cannot have
   * received it. A dropped connection after the handshake stays unmarked: the request may have reached the provider, and no layer may
   * send it again on that assumption.
   */
  beforeRequest?: true;
  /** The local model sent response headers, then closed before its HTTP body was complete. */
  interruptedDeviceResponse?: true;
  /** How long a busy service asked to be left alone. */
  retryAfterMs?: number;
  /** httpStatus is set when the provider refused an operation with a status, before any generation. */
  constructor(readonly code: AiConnectionErrorCode, readonly httpStatus?: number) { super(code); this.name = "AiConnectionError"; }
}

export interface AiEgressPort {
  approve(scope: AiConnectionScope, signal: AbortSignal): Promise<ApprovedAiTarget>;
  approveNativeModels?(scope: AiNativeModelsScope, signal: AbortSignal): Promise<ApprovedAiNativeModelsTarget>;
}
export interface AiModelsResult { models: Array<{ id: string }>; truncated: boolean }
export interface AiModelsAdapter {
  readonly version: string;
  discover(target: ApprovedAiTarget, secret: string, signal: AbortSignal): Promise<AiModelsResult>;
  discoverNativeModels?(target: ApprovedAiNativeModelsTarget, secret: string, signal: AbortSignal): Promise<AiModelsResult>;
}
/** Composition seam for deterministic qualification; production uses the pinned HTTPS implementation. */
export interface AiConnectionRuntime {
  egress: AiEgressPort;
  adapter: AiModelsAdapter;
  probeEgress?: AiProbeEgressPort;
  probeAdapters?: AiProbeAdapters;
  nativeProbeAdapters?: AiNativeProbeAdapters;
}
