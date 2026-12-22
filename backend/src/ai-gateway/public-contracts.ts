import type { AiProfileConfig, AiRole } from "./contracts.js";
import type { AiProbeSettingsView } from "./probe-contracts.js";
import type { AiExecutionSettingsView } from "./execution-contracts.js";

/** Browser-safe settings contract. No credential or persistence internals. */
export const AI_ROLES = ["default", "chat", "research", "translation", "ocr", "vision", "embedding", "reranking"] as const satisfies readonly AiRole[];

export type LocalModelState = "ready" | "model_missing" | "unreachable" | "access_denied" | "invalid_list" | "incomplete_list";

export interface AiProfileView extends AiProfileConfig {
  id: string;
  enabled: boolean;
  revision: number;
  credentialRevision: number;
  credential: {
    custody: "server_vault" | "member_device" | null;
    status: "missing" | "configured" | "revoked";
  };
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface AiBindingView {
  role: AiRole;
  profileId: string | null;
  /** Zero means never configured; cleared bindings retain their new revision. */
  revision: number;
}

export interface AiSettingsSnapshot {
  profiles: AiProfileView[];
  bindings: AiBindingView[];
  vaultAvailable: boolean;
  /** Absent on the older settings-only runtime; no capability may be inferred. */
  probes?: AiProbeSettingsView;
  /** Usage approvals; absent when the execution module is not composed. */
  execution?: AiExecutionSettingsView;
}

export interface AiRevisionInput { revision: number; credentialRevision: number }
export interface AiProfileCreateInput { config: AiProfileConfig; enabled: boolean }
export interface AiProfileUpdateInput extends AiProfileCreateInput, AiRevisionInput {}
export interface AiCredentialReplaceInput extends AiRevisionInput { secret: string }
export interface AiBindingInput { profileId: string | null; revision: number }
export interface AiProfileResponse { profile: AiProfileView }
export interface AiBindingResponse { binding: AiBindingView }

/** Metadata discovery never establishes inference capability or a free price. */
export interface AiModelDiscoveryView {
  profileId: string;
  profileRevision: number;
  credentialRevision: number;
  adapterVersion: string;
  checkedAt: string;
  models: Array<{ id: string }>;
  truncated: boolean;
  capabilities: "untested";
  price: "unknown";
}
