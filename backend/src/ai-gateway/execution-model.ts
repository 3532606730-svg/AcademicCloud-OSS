import type { AiPresetView, AiRunView, AiUsageTotals } from "./execution-contracts.js";

export interface AiPresetRecord extends AiPresetView { accountId: string }

export interface AiApprovalRecord {
  accountId: string; profileId: string; profileRevision: number; credentialRevision: number;
  maxOutputTokens: number; dailyRunLimit: number; revision: number; approvedAt: string; revokedAt: string | null;
}
export interface AiRunRecord extends AiRunView {
  accountId: string; profileRevision: number; credentialRevision: number; adapterVersion: string; deadlineAt: string;
}
export const AI_RUN_HISTORY_LIMIT = 10_000;

export interface AiExecutionRepository {
  findApproval(accountId: string, profileId: string): AiApprovalRecord | null;
  listApprovals(accountId: string): AiApprovalRecord[];
  /** Inserts when `expectedRevision` is 0, otherwise compares and swaps; false on a stale revision. */
  saveApproval(approval: AiApprovalRecord, expectedRevision: number): boolean;
  createRun(run: AiRunRecord): void;
  /** Moves a pending receipt to its terminal state once; false if it already left pending. */
  finishRun(run: AiRunRecord): boolean;
  findRun(accountId: string, id: string): AiRunRecord | null;
  recoverExpired(now: string): void;
  /** Prunes the oldest finished receipts so one more fits under the history limit. */
  makeRoom(accountId: string): void;
  countRunsSince(accountId: string, profileId: string, since: string): number;
  recentRuns(accountId: string, limit: number): AiRunRecord[];
  totalsSince(accountId: string, since: string): AiUsageTotals[];
  listPresets(accountId: string): AiPresetRecord[];
  findPreset(accountId: string, id: string): AiPresetRecord | null;
  createPreset(preset: AiPresetRecord): void;
  /** Compare-and-swap on the stored revision; false when stale. */
  savePreset(preset: AiPresetRecord, expectedRevision: number): boolean;
  findAskPreferences(accountId: string): AiAskPreferencesRecord | null;
  /** Inserts when `expectedRevision` is 0, otherwise compares and swaps; false on a stale revision. */
  saveAskPreferences(preferences: AiAskPreferencesRecord, expectedRevision: number): boolean;
}
/** A member's private 问答偏好 (ADR-061). */
export interface AiAskPreferencesRecord { accountId: string; text: string; revision: number; updatedAt: string }
