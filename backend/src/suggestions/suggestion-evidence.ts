import { createHash } from "node:crypto";
import { parseIntelligentBibliographyResult } from "@academiccloud/compute-contracts";
import { catalogSourceIdentity } from "../drive/source-identity.js";
import type { StoredFile } from "../drive/file.js";
import { composeCatalogueDisplay } from "../library/catalogue-display.js";
import type { RepositorySet } from "../persistence/contracts.js";
import type { StorageAdapter } from "../storage/storage-adapter.js";
import type { AiSuggestedBibliography, SuggestionRunRecord } from "./suggestion.js";

export function sourceFingerprint(file: StoredFile): {
  value: string;
  fileRevision: number;
  checksumAlgorithm: string | null;
  checksum: string | null;
} {
  const identity = catalogSourceIdentity(file);
  return {
    value: identity.sourceFingerprint,
    fileRevision: identity.fileRevision,
    checksumAlgorithm: identity.checksumAlgorithm,
    checksum: identity.checksum,
  };
}

export function sourceMatches(run: SuggestionRunRecord, file: StoredFile): boolean {
  const current = sourceFingerprint(file);
  return current.value === run.sourceFingerprint.value
    && current.fileRevision === run.sourceFingerprint.fileRevision
    && current.checksumAlgorithm === run.sourceFingerprint.checksumAlgorithm
    && current.checksum === run.sourceFingerprint.checksum;
}

export function objectMatchesFile(
  metadata: Awaited<ReturnType<StorageAdapter["statObject"]>>,
  file: StoredFile,
): boolean {
  if (!metadata || metadata.sizeBytes !== file.sizeBytes) return false;
  if (file.checksum && metadata.checksum !== file.checksum) return false;
  if (file.checksumAlgorithm && metadata.checksumAlgorithm !== file.checksumAlgorithm) return false;
  return true;
}

export function readSuggestionBibliography(run: SuggestionRunRecord, repositories: RepositorySet): AiSuggestedBibliography | undefined {
  const aiEvidence = repositories.bibliography.findAiRunEvidenceBySuggestionRun(run.ownerDomainId, run.id);
  if (!aiEvidence) return undefined;
  if (aiEvidence.fileId !== run.fileId || aiEvidence.recordId !== run.recordId || aiEvidence.suggestionRunId !== run.id) {
    throw new Error("bibliographic AI evidence binding mismatch");
  }
  const actualSha256 = createHash("sha256").update(aiEvidence.structuredOutputJson, "utf8").digest("hex");
  if (actualSha256 !== aiEvidence.structuredOutputSha256) throw new Error("bibliographic AI evidence integrity mismatch");
  const structured = parseIntelligentBibliographyResult(JSON.parse(aiEvidence.structuredOutputJson));
  if (structured.status !== aiEvidence.status
    || structured.rulesetVersion !== aiEvidence.rulesetVersion
    || structured.provenance.promptVersion !== aiEvidence.promptVersion) {
    throw new Error("bibliographic AI evidence identity mismatch");
  }
  const display = structured.canonical
    ? composeCatalogueDisplay({
        canonicalTitle: structured.canonical.canonicalTitle,
        fallbackDisplayName: structured.canonical.canonicalTitle,
        bibliography: structured.canonical,
      })
    : null;
  return {
    ...structured,
    id: aiEvidence.id,
    displayTitle: display?.title ?? null,
    editionStatement: display?.editionStatement ?? null,
    autoApplied: aiEvidence.autoApplied,
    appliedFields: aiEvidence.appliedFields.map((field) => ({ ...field })),
    createdAt: aiEvidence.createdAt.toISOString(),
  };
}
