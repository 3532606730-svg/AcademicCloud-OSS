import type { AiProfileConfig, AiRole, AiRoleBinding } from "./contracts.js";
import type { AiRevisionInput } from "./public-contracts.js";

export const AI_PROFILE_LIMIT = 100;
export type AiGatewayErrorCode = "invalid_input" | "not_found" | "concurrent_change" | "invalid_state" | "profile_limit" | "preset_limit" | "vault_unavailable";
export class AiGatewayError extends Error {
  constructor(readonly code: AiGatewayErrorCode) { super(code); this.name = "AiGatewayError"; }
}
export interface AiProfileRecord extends AiProfileConfig {
  id: string; accountId: string; enabled: boolean; revision: number; credentialRevision: number;
  credentialStatus: "missing" | "configured" | "revoked";
  createdAt: string; updatedAt: string; archivedAt: string | null;
  /** Registry policy narrows existing grants; declarations never grant access. */
  modelPolicy?: { maxOutputTokens:number|null; capabilities:Partial<Record<import("./contracts.js").AiCapability,"unknown"|"declared_supported"|"disabled">> };
}
export interface AiCredentialRecord {
  handle: string; accountId: string; profileId: string; credentialRevision: number;
  /** Actual provider-owned legacy AAD subject. Never exposed in public DTOs. */
  credentialSubjectId?: string;
  origin: string; keyVersion: string; nonce: Uint8Array; ciphertext: Uint8Array; tag: Uint8Array;
}
export interface AiGatewayRepository {
  credentialSubjectId(accountId:string,profileId:string):string;
  listProfiles(accountId: string): AiProfileRecord[];
  countProfiles(accountId: string): number;
  findProfile(accountId: string, id: string): AiProfileRecord | null;
  createProfile(profile: AiProfileRecord): void;
  saveProfile(profile: AiProfileRecord, expected: AiRevisionInput): boolean;
  listBindings(accountId: string): AiRoleBinding[];
  findBinding(accountId: string, role: AiRole): AiRoleBinding | null;
  saveBinding(binding: AiRoleBinding, expectedRevision: number, now: string): boolean;
  clearProfileBindings(accountId: string, profileId: string, now: string): void;
  findCredential(accountId: string, profileId: string): AiCredentialRecord | null;
  replaceCredential(credential: AiCredentialRecord): void;
  deleteCredential(accountId: string, profileId: string): void;
}

export function aiIdentifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(value)) throw new AiGatewayError("invalid_input");
  return value;
}
export function aiRevision(value: unknown, minimum = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value >= Number.MAX_SAFE_INTEGER) throw new AiGatewayError("invalid_input");
  return value;
}
export function exactAiInput(input: unknown, fields: readonly string[]): asserts input is Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)
    || Object.keys(input).length !== fields.length || Object.keys(input).some((key) => !fields.includes(key))) throw new AiGatewayError("invalid_input");
}
