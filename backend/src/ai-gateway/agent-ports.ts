import type { AiDialect, ApprovedAiTarget } from "./contracts.js";
import type { AiConnectionScope } from "./connection-ports.js";
import type { AiAgentWire } from "./agent-wire.js";

export type AiAgentDialect = AiDialect | "openai_responses" | "google_gemini";
export type AiAgentConnectionScope = Omit<AiConnectionScope, "dialect"> & { dialect: AiAgentDialect };

declare const approvedAgentTarget: unique symbol;
export interface ApprovedAiAgentTarget extends Pick<ApprovedAiTarget,
  "origin" | "accountId" | "profileId" | "profileRevision" | "credentialRevision"> {
  readonly [approvedAgentTarget]: true;
  readonly dialect: AiAgentDialect;
}

/** Internal, no arbitrary HTTP URL/body entry. Run authorization and evidence
 * revalidation must precede this transport approval at every model step.
 */
export interface AiAgentEgressPort {
  approveAgent(scope: AiAgentConnectionScope, wire: Readonly<AiAgentWire>, signal: AbortSignal,
    identity?: { runId: string; stepId: string }): Promise<ApprovedAiAgentTarget>;
}
