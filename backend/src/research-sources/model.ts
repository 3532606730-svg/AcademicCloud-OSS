export type ResearchSourceErrorCode = "not_found" | "concurrent_change" | "invalid_input" | "invalid_manifest"
  | "source_limit" | "vault_unavailable" | "invalid_state" | "connection_busy";

export class ResearchSourceError extends Error {
  constructor(readonly code: ResearchSourceErrorCode, readonly path?: string) {
    super(code);
    this.name = "ResearchSourceError";
  }
}

export const RESEARCH_SOURCE_DEFINITION_LIMIT = 50;
export const RESEARCH_SOURCE_ACCOUNT_LIMIT = 100;
export const RESEARCH_SOURCE_SEARCH_LIMIT = 500;

export type ResearchSourceTemplateKey = "crossref_works" | "openalex_works";
export interface ResearchSourceDefinitionRecord {
  accountId: string;
  id: string;
  label: string;
  origin: string;
  manifestJson: string;
  templateKey: ResearchSourceTemplateKey | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}
export interface ResearchSourceAccountRecord {
  accountId: string;
  id: string;
  definitionId: string;
  label: string;
  enabled: boolean;
  credentialStatus: "none" | "configured" | "revoked";
  credentialRevision: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}
export interface ResearchSourceCredentialRecord {
  handle: string;
  accountId: string;
  sourceAccountId: string;
  credentialRevision: number;
  origin: string;
  keyVersion: string;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  tag: Uint8Array;
}
export type SourceCredentialSealScope = Pick<ResearchSourceCredentialRecord,
  "accountId" | "sourceAccountId" | "credentialRevision" | "origin" | "handle">;
export interface SourceCredentialScope {
  accountId: string;
  sourceAccountId: string;
  sourceAccountRevision: number;
  definitionId: string;
  definitionRevision: number;
  credentialRevision: number;
  origin: string;
}
export interface SourceCredentialVault {
  readonly available: boolean;
  seal(scope: SourceCredentialSealScope, secret: string): ResearchSourceCredentialRecord;
  withCredential<T>(scope: SourceCredentialScope, handle: string, work: (secret: string) => Promise<T>): Promise<T>;
}
export type ResearchSourceSearchStatus = "ok" | "no_results" | "auth_failed" | "rate_limited" | "unavailable" | "timeout"
  | "invalid_response" | "egress_denied" | "circuit_open" | "cancelled";
export interface ResearchSourceSearchRecord {
  accountId: string;
  id: string;
  sourceAccountId: string;
  definitionRevision: number;
  startedAt: string;
  durationMs: number;
  status: ResearchSourceSearchStatus;
  resultCount: number;
}
export interface ResearchSourceRepository {
  listDefinitions(accountId: string): ResearchSourceDefinitionRecord[];
  countDefinitions(accountId: string): number;
  findDefinition(accountId: string, id: string): ResearchSourceDefinitionRecord | null;
  createDefinition(definition: ResearchSourceDefinitionRecord): void;
  saveDefinition(definition: ResearchSourceDefinitionRecord, expectedRevision: number): boolean;
  listAccounts(accountId: string): ResearchSourceAccountRecord[];
  countAccounts(accountId: string): number;
  findAccount(accountId: string, id: string): ResearchSourceAccountRecord | null;
  createAccount(account: ResearchSourceAccountRecord): void;
  saveAccount(account: ResearchSourceAccountRecord, expectedRevision: number): boolean;
  findCredential(accountId: string, sourceAccountId: string): ResearchSourceCredentialRecord | null;
  replaceCredential(credential: ResearchSourceCredentialRecord): void;
  deleteCredential(accountId: string, sourceAccountId: string): void;
  /** Inserts and prunes in one transaction; a failed insertion never removes prior receipts. */
  createSearch(search: ResearchSourceSearchRecord): void;
  listSearches(accountId: string): ResearchSourceSearchRecord[];
  pruneSearches(accountId: string): void;
}
