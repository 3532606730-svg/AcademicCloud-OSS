/** Browser-safe contracts for AI actions, usage approvals and run receipts. No selection or reply text is persisted. */
import type { AiRole } from "./contracts.js";

export const AI_ACTIONS = ["translate", "explain", "summarize"] as const;
export type AiActionId = typeof AI_ACTIONS[number];
export const AI_ACTION_LANGUAGES = ["zh-CN", "en"] as const;
export type AiActionLanguage = typeof AI_ACTION_LANGUAGES[number];

/** Why an action cannot run right now; each maps to one thing the user can fix. */
export type AiActionUnavailable = "not_configured" | "disabled" | "profile_unsupported" | "vault_unavailable" | "approval_required"
  | "capability_untested" | "capability_unsupported" | "temporary_failure" | "daily_limit"
  /** Refused by Core because the bound profile runs in the user's browser, never on the server. */
  | "device_local";

/** What the browser needs to run an action on the user's own local model. The instruction is the same one Core would send. */
export interface AiLocalActionTarget {
  endpoint: string; modelId: string; maxOutputTokens: number; instructions: Record<AiActionLanguage, string>;
  /** Omission preserves existing streamed browser-local profiles. */
  streaming?: boolean;
}

export interface AiActionProfileSummary { id: string; label: string; origin: string; modelId: string }
export interface AiActionView {
  id: AiActionId; role: AiRole;
  /** The binding actually used; `default` when the action's own role is unassigned. */
  resolvedRole: AiRole | null;
  available: boolean; reason: AiActionUnavailable | null;
  profile: AiActionProfileSummary | null;
  streaming: boolean; maxOutputTokens: number | null; runsLeftToday: number | null;
  /** `member_device` actions are run by the browser against `local`; Core only resolves the binding. */
  execution: "cloud" | "member_device" | null;
  local: AiLocalActionTarget | null;
}
/** A user-defined action: the user's own instruction, routed through one of these roles. */
export const AI_PRESET_ROLES = ["default", "chat", "research", "translation"] as const;
export type AiPresetRole = typeof AI_PRESET_ROLES[number];
export const AI_PRESET_LIMITS = { label: 60, instruction: 4000, active: 50 } as const;
export interface AiPresetInput { label: string; instruction: string; role: AiPresetRole }
export interface AiPresetUpdateInput extends AiPresetInput { revision: number }
export interface AiPresetView extends AiPresetInput { id: string; revision: number; createdAt: string; updatedAt: string; archivedAt: string | null }
export interface AiPresetsView { presets: AiPresetView[] }
/** Same gates as a built-in action; `local.instructions` carries the preset's instruction for both languages. */
export type AiPresetActionView = Omit<AiActionView, "id"> & { id: "preset"; presetId: string; label: string };
/** The open 历史研究助手 (ADR-063): it reads no document, so it needs no source authority and is always offered. */
export type AiResearchActionView = Omit<AiActionView, "id"> & { id: "research" };
export interface AiActionsView {
  actions: AiActionView[]; presets: AiPresetActionView[]; research?: AiResearchActionView;
}
export interface AiPresetRunInput { text: string }

/** A member's private 问答偏好 (ADR-061); revision 0 means none saved yet. */
export const AI_ASK_PREFERENCES_LIMITS = { textChars: 1000 } as const;
export interface AiAskPreferencesView { text: string; revision: number }
export interface AiAskPreferencesInput { text: string; revision: number }
export interface AiAskCitations { pages: number[]; unknown: number[] }
export interface AiLibraryCitation { document: number; page: number }
export interface AiLibraryCitations { cited: AiLibraryCitation[]; unknown: AiLibraryCitation[] }

/** `language` is the translation target, or the reply language for explain/summarize. */
export interface AiActionRunInput { text: string; language: AiActionLanguage }

export interface AiApprovalInput {
  revision: number; credentialRevision: number;
  /** Zero when no approval exists yet. */
  approvalRevision: number;
  maxOutputTokens: number; dailyRunLimit: number;
}
export interface AiApprovalRevokeInput { approvalRevision: number }
export interface AiApprovalView {
  profileId: string; profileRevision: number; credentialRevision: number;
  maxOutputTokens: number; dailyRunLimit: number; revision: number;
  approvedAt: string; revokedAt: string | null;
  /** Not revoked and bound to the profile's current revisions. */
  valid: boolean;
}

export type AiRunState = "pending" | "completed" | "cancelled" | "failed" | "interrupted";
export type AiRunReason = "egress_denied" | "connection_failed" | "connection_timeout" | "connection_cancelled" | "provider_auth_failed"
  | "provider_rate_limited" | "provider_unavailable" | "provider_response_invalid" | "provider_redirect_refused" | "incomplete_output"
  | "refused" | "interrupted" | "source_changed";
export interface AiRunView {
  id: string; profileId: string; modelId: string; action: AiActionId | "preset" | "ask" | "ask_library" | "research"; presetId: string | null; presetRevision: number | null; role: AiRole;
  maxOutputTokens: number; inputChars: number; streamed: boolean;
  startedAt: string; finishedAt: string | null; state: AiRunState; reasonCode: AiRunReason | null;
  finish: "stop" | "length" | null; inputTokens: number | null; outputTokens: number | null; outputChars: number | null;
}
export interface AiUsageTotals { profileId: string; runs: number; inputTokens: number; outputTokens: number }
export interface AiUsageView { since: string; totals: AiUsageTotals[]; recentRuns: AiRunView[] }
export interface AiExecutionSettingsView { approvals: AiApprovalView[] }
export interface AiExecutionSettingsReader { executionSettingsView(accountId: string): AiExecutionSettingsView }

/** One NDJSON line each. `waiting` keeps idle proxies and sockets open before the first text arrives. */
export type AiRunEvent =
  | { type: "started"; runId: string; profile: AiActionProfileSummary; streaming: boolean; maxOutputTokens: number }
  | { type: "waiting" }
  | { type: "delta"; text: string }
  | { type: "done"; run: AiRunView; text?: string; citations?: AiAskCitations | AiLibraryCitations }
  | { type: "error"; code: string; run: AiRunView | null };
