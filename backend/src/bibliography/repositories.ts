import type { ScholarlyAuthority } from "../metadata/metadata.js";
import type {
  BibliographicFieldAuthority,
  BibliographicFieldName,
  BibliographicProfile,
  BibliographicProfileInput,
} from "./bibliography.js";

export interface SaveBibliographicProfileInput extends BibliographicProfileInput {
  recordId: string;
  ownerDomainId: string;
  actorAccountId: string;
  expectedRevision: number | null;
  now: Date;
}
export interface SetFieldAuthorityInput {
  recordId: string;
  ownerDomainId: string;
  fieldName: BibliographicFieldName;
  scopeKey: string;
  source: "human" | "ai";
  sourceRunId?: string;
  actorAccountId?: string;
  now: Date;
}

export interface BibliographicAiRunEvidence {
  id: string;
  ownerDomainId: string;
  recordId: string;
  fileId: string;
  suggestionRunId: string;
  status: "auto_apply" | "ambiguous" | "no_bibliography";
  overallConfidence: number;
  structuredOutputJson: string;
  structuredOutputSha256: string;
  rulesetVersion: "l1-intelligent-library01-v1" | "l1-intelligent-library01-v2" | "l1-intelligent-library01-v3" | "l1-intelligent-library01-v4" | "l1-intelligent-library01-v5" | "l1-intelligent-library01-v6" | "l1-intelligent-library01-v7" | "l1-intelligent-library01-v8" | "l1-intelligent-library01-v9" | "l1-intelligent-library01-v10" | "l1-intelligent-library01-v11";
  promptVersion: "l1-intelligent-library01-prompt-v1" | "l1-intelligent-library01-prompt-v2" | "l1-intelligent-library01-prompt-v3" | "l1-intelligent-library01-prompt-v4" | "l1-intelligent-library01-prompt-v5" | "l1-intelligent-library01-prompt-v6" | "l1-intelligent-library01-prompt-v7";
  ocrEngineId: string;
  reasoningEngineId: string;
  selectedPages: number[];
  autoApplied: boolean;
  appliedFields: Array<{ fieldName: BibliographicFieldName; scopeKey: string }>;
  createdAt: Date;
}

export interface BibliographicRepository {
  findProfile(ownerDomainId: string, recordId: string): BibliographicProfile | null;
  findProfiles(ownerDomainId: string, recordIds: string[]): BibliographicProfile[];
  saveProfile(input: SaveBibliographicProfileInput): BibliographicProfile | null;
  restoreForBatchUndo(current: BibliographicProfile, before: BibliographicProfileInput | null, actorAccountId: string, now: Date): void;
  listFieldAuthorities(ownerDomainId: string, recordId: string): BibliographicFieldAuthority[];
  setFieldAuthority(input: SetFieldAuthorityInput): void;
  clearFieldAuthorities(ownerDomainId: string, recordId: string, fields: Array<{ fieldName: BibliographicFieldName; scopeKey: string }>): void;
  findExactAuthorities(ownerDomainId: string, type: "person" | "work", label: string): ScholarlyAuthority[];
  createAiRunEvidence(evidence: BibliographicAiRunEvidence): BibliographicAiRunEvidence;
  findAiRunEvidence(ownerDomainId: string, id: string): BibliographicAiRunEvidence | null;
  findAiRunEvidenceBySuggestionRun(ownerDomainId: string, suggestionRunId: string): BibliographicAiRunEvidence | null;
}
