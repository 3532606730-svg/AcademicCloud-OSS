import type {
  AuthorityType,
  CanonicalMetadata,
  CanonicalMetadataInput,
  NewScholarlyAuthority,
  ScholarlyAuthority,
} from "./metadata.js";

export interface SaveMetadataInput extends CanonicalMetadataInput {
  recordId: string;
  ownerDomainId: string;
  actorAccountId: string;
  expectedRevision: number | null;
  now: Date;
}

export interface UpdateAuthorityInput {
  ownerDomainId: string;
  authorityId: string;
  canonicalLabel: string;
  aliases: string[];
  expectedRevision: number;
  actorAccountId: string;
  now: Date;
}

export interface MetadataOperationRecord {
  sourceDigest: string;
  proposalDigest: string;
  requestDigest: string;
  metadataVersion: string;
}

export interface CanonicalMetadataRepository {
  findOperation(accountId: string, key: string): MetadataOperationRecord | null;
  recordOperation(accountId: string, key: string, receipt: MetadataOperationRecord): void;
  findMetadata(ownerDomainId: string, recordId: string): CanonicalMetadata | null;
  findMetadataMany(ownerDomainId: string, recordIds: string[]): CanonicalMetadata[];
  saveMetadata(input: SaveMetadataInput): CanonicalMetadata | null;
  restoreForBatchUndo(current: CanonicalMetadata, before: CanonicalMetadataInput | null, actorAccountId: string, now: Date): void;
  findAuthority(ownerDomainId: string, authorityId: string): ScholarlyAuthority | null;
  findAuthorities(ownerDomainId: string, authorityIds: string[]): ScholarlyAuthority[];
  listAuthorities(ownerDomainId: string, type: AuthorityType, beforeId: string | null, limit: number): ScholarlyAuthority[];
  createAuthority(authority: NewScholarlyAuthority): ScholarlyAuthority;
  updateAuthority(input: UpdateAuthorityInput): ScholarlyAuthority | null;
}
