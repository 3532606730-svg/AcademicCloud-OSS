import type { SourceManifestV1, SourceRecord } from "./manifest.js";
import type { ResearchSourceSearchStatus, ResearchSourceTemplateKey } from "./model.js";
import type { OfficialDocumentProvider } from "./official-documents.js";

/** Browser-safe configuration. Credential handles, ciphertext and account ownership stay private. */
export interface ResearchSourceDefinitionView {
  id: string;
  label: string;
  origin: string;
  manifest: SourceManifestV1;
  templateKey: ResearchSourceTemplateKey | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}
export interface ResearchSourceAccountView {
  id: string;
  definitionId: string;
  label: string;
  enabled: boolean;
  credentialStatus: "none" | "configured" | "revoked" | "credential_required";
  credentialRevision: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}
export interface ResearchSourcesSnapshot {
  templates: Array<{ key: ResearchSourceTemplateKey; label: string; manifest: SourceManifestV1 }>;
  definitions: ResearchSourceDefinitionView[];
  accounts: ResearchSourceAccountView[];
  vaultAvailable: boolean;
}
export interface ResearchSourceRevisionInput { revision: number }
export interface ResearchSourceDefinitionCreateInput { manifest: SourceManifestV1; templateKey?: ResearchSourceTemplateKey }
export interface ResearchSourceDefinitionUpdateInput extends ResearchSourceRevisionInput { manifest: SourceManifestV1 }
export interface ResearchSourceAccountCreateInput { definitionId: string; label: string }
export interface ResearchSourceAccountUpdateInput extends ResearchSourceRevisionInput { label: string; enabled: boolean }
export interface ResearchSourceCredentialRevisionInput extends ResearchSourceRevisionInput { credentialRevision: number }
export interface ResearchSourceCredentialReplaceInput extends ResearchSourceCredentialRevisionInput { secret: string }
export interface ResearchSourceDefinitionResponse { definition: ResearchSourceDefinitionView }
export interface ResearchSourceAccountResponse { account: ResearchSourceAccountView }
export interface ResearchSourceSearchInput { query: string; accountIds?: string[] }
export interface ResearchSourceTestInput { query: string }
/** Attribution for a completed search. This identifies a metadata response, not access to a document. */
export interface ResearchSourceSearchProvenance {
  searchId: string;
  definitionId: string;
  definitionRevision: number;
  sourceLabel: string;
  retrievedAt: string;
}
export interface ResearchSourceSearchResult {
  accountId: string;
  status: ResearchSourceSearchStatus;
  durationMs: number;
  total: number | null;
  truncated: boolean;
  records: SourceRecord[];
  provenance?: ResearchSourceSearchProvenance;
}
export interface ResearchSourceSearchResponse { results: ResearchSourceSearchResult[] }

export interface ResearchSourceDocumentInput { documentHandle: string; startCharacter?: number; maxCharacters?: number; expectedTextSha256?: string }
export interface ResearchSourceDocumentAuthority {
  documentHandle: string;
  provider: OfficialDocumentProvider;
  sourceAccountId: string;
  definitionId: string;
  definitionRevision: number;
  sourceLabel: string;
  origin: string;
  searchId: string;
  nativeId: string;
  expiresAt: string;
}
/** Offsets describe a rendered article-text or manifest window in UTF-16 characters. */
export interface ResearchSourceDocumentResponse extends ResearchSourceDocumentAuthority {
  status: Exclude<ResearchSourceSearchStatus, "no_results">;
  document: null | {
    readId: string;
    retrievedAt: string;
    url: string;
    title: string;
    licence: { kind: "CC0" | "PDM" | "CC-BY" | "CC-BY-SA" | "OPL-3.0"; url: string; attribution?: string };
    responseSha256: string;
    textSha256: string;
    startCharacter: number;
    endCharacter: number;
    totalCharacters: number;
    nextStartCharacter: number | null;
    text: string;
  };
}
