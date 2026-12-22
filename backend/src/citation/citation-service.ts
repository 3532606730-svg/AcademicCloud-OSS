import type { AuthenticatedAccount } from "../auth/auth-service.js";
import { MetadataError, type CanonicalMetadataService } from "../metadata/metadata-service.js";
import { metadataDetailToCsl } from "./csl-mapping.js";
import { normalizeCitationRequest, type CitationResult } from "./citation.js";
import { renderCitation } from "./processor.js";
import type { SourceVersion } from "../research-agent/contracts.js";

export interface OfflineCitation {
  libraryId: string;
  source: SourceVersion;
  savedAt: number;
  expiresAt: number;
  metadataVersion: string;
  bibliographyVersion: string;
  normalized: ReturnType<typeof metadataDetailToCsl>;
}

function format(input: ReturnType<typeof normalizeCitationRequest>, normalized: OfflineCitation["normalized"]): CitationResult {
  return {
    ...renderCitation(input.style, normalized.item, input.locators),
    completeness: normalized.completeness,
    materialClass: normalized.materialClass,
    locators: input.locators,
    cslItem: normalized.item,
  };
}

export class CitationService {
  constructor(private readonly metadata: Pick<CanonicalMetadataService, "getDetails"> & Partial<Pick<CanonicalMetadataService,"getHoldingSource">>) {}

  generate(actor: AuthenticatedAccount, libraryId: string, fileId: string, value: unknown, edition?: {sourceId:string;artifactVersionId?:string}): CitationResult {
    const input = normalizeCitationRequest(value);
    // CanonicalMetadataService resolves effective active membership and holding
    // authority before any metadata reaches the formatter.
    if (edition) {
      const current = this.metadata.getHoldingSource?.(actor,libraryId,fileId);
      if (!current || (current.documentSourceId !== edition.sourceId && current.legacyVersionId !== edition.sourceId) ||
          (edition.artifactVersionId !== undefined && edition.artifactVersionId !== current.detail.holding.versionId))
        throw new MetadataError("concurrent_change");
      const {metadataVersion,bibliographyVersion,holding} = current.detail;
      return { ...format(input, metadataDetailToCsl(current.detail)), metadataVersion, bibliographyVersion,
        source:{ resourceId:fileId,sourceId:edition.sourceId,artifactId:holding.artifactId,artifactVersionId:holding.versionId } };
    }
    const detail = this.metadata.getDetails(actor, libraryId, fileId);
    return format(input, metadataDetailToCsl(detail));
  }

  /** The authenticated host supplies the sealed projection, never a renderer or model argument. */
  static fromOffline(snapshot: OfflineCitation, value: unknown) {
    const now = Date.now();
    const { normalized, savedAt, expiresAt, source } = snapshot;
    const version = /^[A-Za-z0-9_-]{43}$/u;
    if (!Number.isSafeInteger(savedAt) || savedAt <= 0 || savedAt > now || !Number.isSafeInteger(expiresAt) || expiresAt <= now ||
        !version.test(snapshot.metadataVersion) || !version.test(snapshot.bibliographyVersion) ||
        normalized?.item?.id !== source.resourceId || typeof normalized.item.title !== "string" || !normalized.item.title.trim() ||
        typeof normalized.item.type !== "string" || !["structured","partial"].includes(normalized.completeness)) return null;
    return { ...format(normalizeCitationRequest(value), normalized), offlineSavedAt:savedAt };
  }
}
