import { jsonRequest, type ApiRequest } from "./api-request.ts";
/** Shared links pin both byte generations; they do not merge scholarly records. */
export type ResourceRelationKind = "attachment" | "alternate_scan" | "edition" | "translation" | "transcription" | "version";
export interface RelatedHoldingSummary {
  fileId: string; sourceId: string; displayName: string; mediaType: string | null; sizeBytes: number;
  recordId: string; artifactId: string; versionId: string;
}
export interface LibraryResourceRelation {
  id: string; libraryId: string; parentFileId: string; parentSourceId: string; childFileId: string; childSourceId: string;
  kind: ResourceRelationKind; revision: number; createdByAccountId: string; createdAt: string; updatedAt: string; detachedAt: string | null;
  status: "current" | "unavailable" | "source_changed"; child: RelatedHoldingSummary | null;
}
export interface ResourceRelationPage {
  parentSourceId: string; relations: LibraryResourceRelation[]; nextBeforeId: string | null; canManage: boolean;
}
export type ProvenanceConfidence = "unreviewed" | "provisional" | "verified_edition" | "contested" | "corrupted_scan";
export interface ProvenanceReviewInput { sourceId: string; confidence: ProvenanceConfidence; editionLabel: string; sourceNote: string; revision: number }
export interface ProvenanceReview extends ProvenanceReviewInput { reviewedAt: string; reviewedByAccountId: string }
export interface ProvenanceHolding extends RelatedHoldingSummary { originalFilename: string }
export interface HoldingProvenance {
  sourceId: string; canManage: boolean; review: ProvenanceReview | null;
  versionFamily: { holding: ProvenanceHolding; relation: Pick<LibraryResourceRelation, "parentFileId" | "childFileId" | "kind"> }[];
  versionFamilyLimited: boolean; exactDuplicates: ProvenanceHolding[]; duplicateLimitReached: boolean;
}
export interface LibraryResourceRelationsApi {
  list(libraryId: string, fileId: string, options?: { includeDetached?: boolean; beforeId?: string }, signal?: AbortSignal): Promise<ResourceRelationPage>;
  create(libraryId: string, fileId: string, input: { parentSourceId: string; childFileId: string; childSourceId: string; kind: ResourceRelationKind }): Promise<LibraryResourceRelation>;
  update(libraryId: string, fileId: string, relation: LibraryResourceRelation, input: { parentSourceId: string; detached?: boolean; kind?: ResourceRelationKind }): Promise<LibraryResourceRelation>;
  provenance?(libraryId: string, fileId: string, signal?: AbortSignal): Promise<HoldingProvenance>;
  reviewProvenance?(libraryId: string, fileId: string, input: ProvenanceReviewInput): Promise<ProvenanceReview>;
}
export function createLibraryResourceRelationsApi(request: ApiRequest): LibraryResourceRelationsApi {
  const holding = (libraryId: string, fileId: string) => `/api/libraries/${encodeURIComponent(libraryId)}/holdings/${encodeURIComponent(fileId)}`;
  const path = (libraryId: string, fileId: string) => holding(libraryId, fileId) + "/relations";
  return {
    list: (libraryId, fileId, options = {}, signal) => {
      const query = new URLSearchParams({ limit: "50" });
      if (options.includeDetached) query.set("includeDetached", "true");
      if (options.beforeId) query.set("beforeId", options.beforeId);
      return request(`${path(libraryId, fileId)}?${query}`, signal ? { signal } : {});
    },
    create: (libraryId, fileId, input) => request<{ relation: LibraryResourceRelation }>(path(libraryId, fileId), jsonRequest("POST", input)).then((result) => result.relation),
    update: (libraryId, fileId, relation, input) => request<{ relation: LibraryResourceRelation }>(`${path(libraryId, fileId)}/${encodeURIComponent(relation.id)}`, jsonRequest("PATCH", { ...input, childSourceId: relation.childSourceId, revision: relation.revision })).then((result) => result.relation),
    provenance: (libraryId, fileId, signal) => request<HoldingProvenance>(holding(libraryId, fileId) + "/provenance", signal ? { signal } : {}),
    reviewProvenance: (libraryId, fileId, input) => request<{ review: ProvenanceReview }>(holding(libraryId, fileId) + "/provenance", jsonRequest("PUT", input)).then(result => result.review),
  };
}
