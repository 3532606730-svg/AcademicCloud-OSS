import { prepareSearch, SearchInputError, SEARCH_QUERY_MAX_LENGTH } from "./search.js";
import { contributionReviewer, libraryAccess } from "./access.js";
import { randomUUID } from "node:crypto";
import { recordAuditEvent } from "../audit/audit-service.js";
import type { AuthenticatedAccount } from "../auth/auth-service.js";
import { sourceMatchesFile, type DocumentSource } from "../drive/document-source.js";
import type { Persistence, RepositorySet } from "../persistence/contracts.js";
import type { Library, LibraryHolding } from "./library.js";
import { LibraryError } from "./library-service.js";
import { SUPPORTED_CHECKSUM_ALGORITHMS, type ChecksumAlgorithm, type DuplicateLookupService } from "../research/duplicate-lookup-service.js";

export const RESOURCE_RELATION_KINDS = ["attachment", "alternate_scan", "edition", "translation", "transcription", "version"] as const;
export type ResourceRelationKind = typeof RESOURCE_RELATION_KINDS[number];
export interface LibraryResourceRelation {
  id: string; libraryId: string; parentFileId: string; parentSourceId: string; childFileId: string; childSourceId: string;
  kind: ResourceRelationKind; revision: number; createdByAccountId: string; createdAt: string; updatedAt: string; detachedAt: string | null;
}
export interface RelatedHoldingSummary {
  fileId: string; sourceId: string; displayName: string; mediaType: string | null; sizeBytes: number;
  recordId: string; artifactId: string; versionId: string;
}
export interface LibraryResourceRelationView extends LibraryResourceRelation {
  status: "current" | "unavailable" | "source_changed";
  child: RelatedHoldingSummary | null;
}
export interface LibraryResourceRelationPage { parentSourceId: string; relations: LibraryResourceRelationView[]; nextBeforeId: string | null; canManage: boolean }
export interface ResourceRelationCreate { parentSourceId: string; childFileId: string; childSourceId: string; kind: ResourceRelationKind }
export interface ResourceRelationUpdate { parentSourceId: string; childSourceId: string; revision: number; kind?: ResourceRelationKind; detached?: boolean }
export const PROVENANCE_CONFIDENCE_STATES = ["unreviewed", "provisional", "verified_edition", "contested", "corrupted_scan"] as const;
export type ProvenanceConfidence = typeof PROVENANCE_CONFIDENCE_STATES[number];
export interface ProvenanceReviewInput {
  sourceId: string; confidence: ProvenanceConfidence; editionLabel: string; sourceNote: string; revision: number;
}
export interface ProvenanceReview extends ProvenanceReviewInput { reviewedAt: string; reviewedByAccountId: string }
export interface ProvenanceHolding extends RelatedHoldingSummary { originalFilename: string }
export interface VersionFamilyMember {
  holding: ProvenanceHolding;
  relation: Pick<LibraryResourceRelation, "parentFileId" | "childFileId" | "kind">;
}
export interface HoldingProvenance {
  sourceId: string; canManage: boolean; review: ProvenanceReview | null;
  versionFamily: VersionFamilyMember[]; versionFamilyLimited: boolean;
  exactDuplicates: ProvenanceHolding[]; duplicateLimitReached: boolean;
}
export interface LibraryResourceRelationRepository {
  list(libraryId: string, parentFileId: string, includeDetached: boolean, beforeId: string | undefined, limit: number): LibraryResourceRelation[];
  find(libraryId: string, parentFileId: string, id: string): LibraryResourceRelation | null;
  graph(libraryId: string, limit: number): Array<Pick<LibraryResourceRelation, "id" | "parentFileId" | "childFileId">>;
  create(relation: LibraryResourceRelation): void;
  update(relation: LibraryResourceRelation, expectedRevision: number): boolean;
  currentVersionLinks(libraryId: string, fileId: string, limit: number): LibraryResourceRelation[];
  findReview(libraryId: string, fileId: string, sourceId: string): ProvenanceReview | null;
  saveReview(libraryId: string, fileId: string, review: ProvenanceReview, expectedRevision: number): boolean;
}
const validId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
const validKind = (value: unknown): value is ResourceRelationKind => typeof value === "string" && RESOURCE_RELATION_KINDS.includes(value as ResourceRelationKind);
const MAX_ACTIVE_RELATIONS = 10_000;
const MAX_VERSION_FAMILY = 50;
const MAX_RELATED_LINKS = 100;
const MAX_DUPLICATE_CANDIDATES = 50;

/** Shared Library links, independent of scholarly identity and private research. */
export class LibraryResourceRelationService {
  constructor(readonly persistence: Persistence, readonly repository: LibraryResourceRelationRepository,
    readonly now: () => Date = () => new Date(), readonly createId: () => string = randomUUID,
    readonly duplicateLookup?: DuplicateLookupService) {}

  #authorize(repositories: RepositorySet, actor: AuthenticatedAccount, libraryId: string, manager = false) {
    const access = libraryAccess(repositories, libraryId, actor);
    if (!access || (manager && !access.canCatalogue)) throw new LibraryError("not_found");
    return access;
  }
  #holding(repositories: RepositorySet, library: Library, fileId: string) {
    const holding = repositories.libraries.findHoldingByFile(library.id, fileId);
    const file = holding && repositories.files.findByDomainId(library.ownerDomainId, fileId);
    const source = file && repositories.files.findCurrentDocumentSource(fileId);
    if (!holding || !file || file.state !== "active" || !source || !sourceMatchesFile(source, file)) throw new LibraryError("not_found");
    return { holding, sourceId: source.sourceId, source };
  }
  #summary(holding: LibraryHolding, sourceId: string): RelatedHoldingSummary {
    return { fileId: holding.file.id, sourceId, displayName: holding.canonicalTitle ?? holding.file.displayName,
      mediaType: holding.file.mediaType, sizeBytes: holding.file.sizeBytes, recordId: holding.recordId,
      artifactId: holding.artifactId, versionId: holding.versionId };
  }
  #provenanceHolding(holding: LibraryHolding, sourceId: string): ProvenanceHolding {
    return { ...this.#summary(holding, sourceId), originalFilename: holding.file.displayName };
  }
  #available(repositories: RepositorySet, library: Library, fileId: string) {
    try { return this.#holding(repositories, library, fileId); }
    catch (error) { if (error instanceof LibraryError && error.code === "not_found") return null; throw error; }
  }
  #view(repositories: RepositorySet, library: Library, parentSourceId: string, relation: LibraryResourceRelation): LibraryResourceRelationView {
    const child = this.#available(repositories, library, relation.childFileId);
    if (!child) return { ...relation, status: "unavailable", child: null };
    if (parentSourceId !== relation.parentSourceId || child.sourceId !== relation.childSourceId) return { ...relation, status: "source_changed", child: null };
    return { ...relation, status: "current", child: this.#summary(child.holding, child.sourceId) };
  }
  #duplicates(repositories:RepositorySet, actor:AuthenticatedAccount, library:Library, source:DocumentSource,
    includes?: (holding: RelatedHoldingSummary) => boolean) {
    const libraryId=library.id, fileId=source.resourceId;
    const algorithm = source.checksumAlgorithm as ChecksumAlgorithm;
    const supported = this.duplicateLookup && SUPPORTED_CHECKSUM_ALGORITHMS.includes(algorithm) &&
      /^[A-Za-z0-9+/=_-]{16,128}$/u.test(source.checksum);
    const matches = supported && this.duplicateLookup ? this.duplicateLookup.lookupDuplicates(actor, { algorithm, checksum: source.checksum, scope: "library", libraryId, limit: MAX_DUPLICATE_CANDIDATES }).matches
      : [];
    const exactDuplicates = [...new Set(matches.map(match => match.fileId))].flatMap(matchedFileId => {
      if (matchedFileId === fileId) return [];
      const candidate = this.#available(repositories, library, matchedFileId);
      return candidate && candidate.source.checksum === source.checksum &&
        candidate.source.checksumAlgorithm === algorithm && candidate.source.sizeBytes === source.sizeBytes &&
        (!includes || includes(this.#summary(candidate.holding, candidate.sourceId)))
        ? [this.#provenanceHolding(candidate.holding, candidate.sourceId)] : [];
    });
    return {exactDuplicates,duplicateLimitReached:matches.length===MAX_DUPLICATE_CANDIDATES,algorithm:supported ? algorithm : null};
  }

  contributionEvidence(actor:AuthenticatedAccount, libraryId:string, contributionId:string) {
    return this.persistence.runInTransaction(repositories=>{
      const library=contributionReviewer(repositories,libraryId,actor);
      if (!library) throw new LibraryError("not_found");
      const item=repositories.contributions.findCandidate(libraryId,contributionId);
      if (!item || item.contribution.state!=="submitted") throw new LibraryError("not_found");
      const submitter=item.contribution.contributorAccountId;
      const file=repositories.files.findById(submitter,item.file.id);
      const source=file && repositories.files.findCurrentDocumentSource(file.id);
      if (!libraryAccess(repositories,libraryId,submitter) || item.artifactState!=="attached" || file?.state!=="active"
        || !source || !sourceMatchesFile(source,file)) throw new LibraryError("invalid_state");
      const {exactDuplicates,duplicateLimitReached,algorithm}=this.#duplicates(repositories,actor,library,source);
      const title=item.recordLabel.trim().replace(/\.[a-z0-9]{1,8}$/iu,"").slice(0,SEARCH_QUERY_MAX_LENGTH);
      let query;
      try { query=prepareSearch(title,5); }
      catch(error) { if (!(error instanceof SearchInputError)) throw error; }
      if (query) repositories.libraries.refreshSearchProjection(library.ownerDomainId,query.mode);
      const candidates=query ? repositories.libraries.searchHoldingsPage(libraryId,query) : [];
      const describe=(holding:RelatedHoldingSummary)=>({fileId:holding.fileId,title:holding.displayName,sizeBytes:holding.sizeBytes});
      return {fileId:file.id,sourceId:source.sourceId,recordLabel:item.recordLabel,mediaType:file.mediaType,sizeBytes:source.sizeBytes,
        algorithm,duplicateLimitReached,duplicates:exactDuplicates.map(describe),query:query?.query ?? null,
        catalogue:candidates.slice(0,5).map(({holding})=>({fileId:holding.file.id,title:holding.canonicalTitle ?? holding.recordLabel,
          authors:holding.authorLabels,sizeBytes:holding.file.sizeBytes})),moreCandidates:candidates.length>5};
    });
  }

  provenance(actor: AuthenticatedAccount, libraryId: string, fileId: string,
    includes?: (holding: RelatedHoldingSummary) => boolean): HoldingProvenance {
    if (!validId(libraryId) || !validId(fileId)) throw new LibraryError("invalid_input");
    return this.persistence.runInTransaction((repositories) => {
      const { library, canCatalogue } = this.#authorize(repositories, actor, libraryId);
      const current = this.#holding(repositories, library, fileId);
      const versionFamily: VersionFamilyMember[] = [];
      const queue = [{ fileId, sourceId: current.sourceId }];
      const seen = new Set([fileId]);
      let versionFamilyLimited = false;
      for (const node of queue) {
        const links = this.repository.currentVersionLinks(libraryId, node.fileId, MAX_RELATED_LINKS + 1);
        if (links.length > MAX_RELATED_LINKS) versionFamilyLimited = true;
        for (const link of links.slice(0, MAX_RELATED_LINKS)) {
          const outgoing = link.parentFileId === node.fileId;
          if ((outgoing ? link.parentSourceId : link.childSourceId) !== node.sourceId) continue;
          const nextId = outgoing ? link.childFileId : link.parentFileId;
          if (seen.has(nextId)) continue;
          const next = this.#available(repositories, library, nextId);
          if (!next || next.sourceId !== (outgoing ? link.childSourceId : link.parentSourceId) ||
              (includes && !includes(this.#summary(next.holding, next.sourceId)))) continue;
          if (versionFamily.length === MAX_VERSION_FAMILY) { versionFamilyLimited = true; break; }
          seen.add(nextId);
          queue.push({ fileId: nextId, sourceId: next.sourceId });
          versionFamily.push({ holding: this.#provenanceHolding(next.holding, next.sourceId),
            relation: { parentFileId: link.parentFileId, childFileId: link.childFileId, kind: link.kind } });
        }
        if (versionFamily.length === MAX_VERSION_FAMILY && versionFamilyLimited) break;
      }
      const {exactDuplicates,duplicateLimitReached}=this.#duplicates(repositories,actor,library,current.source,includes);
      return { sourceId: current.sourceId, canManage: canCatalogue,
        review: this.repository.findReview(libraryId, fileId, current.sourceId), versionFamily, versionFamilyLimited,
        exactDuplicates, duplicateLimitReached };
    });
  }
  reviewProvenance(actor: AuthenticatedAccount, libraryId: string, fileId: string, input: ProvenanceReviewInput): ProvenanceReview {
    if (![libraryId, fileId, input.sourceId].every(validId) || !PROVENANCE_CONFIDENCE_STATES.includes(input.confidence) ||
      !Number.isSafeInteger(input.revision) || input.revision < 0 || input.revision >= Number.MAX_SAFE_INTEGER ||
      typeof input.editionLabel !== "string" || typeof input.sourceNote !== "string") throw new LibraryError("invalid_input");
    const editionLabel = input.editionLabel.normalize("NFC").trim();
    const sourceNote = input.sourceNote.normalize("NFC").trim();
    if (editionLabel.length > 240 || sourceNote.length > 1000 || /[\u0000-\u001f]/u.test(editionLabel) ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(sourceNote) ||
      (input.confidence === "verified_edition" && (!editionLabel || !sourceNote))) throw new LibraryError("invalid_input");
    return this.persistence.runInTransaction((repositories) => {
      const { library } = this.#authorize(repositories, actor, libraryId, true);
      const current = this.#holding(repositories, library, fileId);
      if (current.sourceId !== input.sourceId) throw new LibraryError("concurrent_change");
      const occurredAt = this.now();
      const review = { sourceId: current.sourceId, confidence: input.confidence, editionLabel, sourceNote,
        reviewedAt: occurredAt.toISOString(), reviewedByAccountId: actor.id, revision: input.revision + 1 };
      if (!this.repository.saveReview(libraryId, fileId, review, input.revision)) throw new LibraryError("concurrent_change");
      recordAuditEvent(repositories, { action: "libraries.provenance_review", actorKind: "account", actorAccountId: actor.id,
        targetId: libraryId, outcome: "succeeded", reason: null, occurredAt });
      return review;
    });
  }
  #acyclic(libraryId: string, parentFileId: string, childFileId: string, excludingId?: string): void {
    if (parentFileId === childFileId) throw new LibraryError("invalid_input");
    const edges = this.repository.graph(libraryId, MAX_ACTIVE_RELATIONS + 1);
    if (edges.length > MAX_ACTIVE_RELATIONS || (!excludingId && edges.length === MAX_ACTIVE_RELATIONS)) throw new LibraryError("invalid_state");
    const children = new Map<string, string[]>();
    for (const edge of edges) if (edge.id !== excludingId) children.set(edge.parentFileId, [...(children.get(edge.parentFileId) ?? []), edge.childFileId]);
    const visited = new Set<string>(); const pending = [childFileId];
    while (pending.length) {
      const next = pending.pop()!;
      if (next === parentFileId) throw new LibraryError("invalid_input");
      if (visited.has(next)) continue;
      visited.add(next); pending.push(...(children.get(next) ?? []));
    }
  }
  #write(work: (repositories: RepositorySet) => LibraryResourceRelationView): LibraryResourceRelationView {
    try { return this.persistence.runInTransaction(work); }
    catch (error) { if (error instanceof Error && /SQLITE_CONSTRAINT/u.test(String((error as { code?: string }).code))) throw new LibraryError("conflict"); throw error; }
  }
  list(actor: AuthenticatedAccount, libraryId: string, parentFileId: string, options: { includeDetached?: boolean; beforeId?: string; limit?: number } = {}): LibraryResourceRelationPage {
    if (!validId(libraryId) || !validId(parentFileId) || (options.beforeId !== undefined && !validId(options.beforeId)) || (options.includeDetached !== undefined && typeof options.includeDetached !== "boolean") || !Number.isSafeInteger(options.limit ?? 50) || (options.limit ?? 50) < 1 || (options.limit ?? 50) > 100) throw new LibraryError("invalid_input");
    return this.persistence.runInTransaction((repositories) => {
      const { library, canCatalogue } = this.#authorize(repositories, actor, libraryId);
      const parent = this.#holding(repositories, library, parentFileId);
      const limit = options.limit ?? 50;
      const rows = this.repository.list(libraryId, parentFileId, options.includeDetached ?? false, options.beforeId, limit + 1);
      return { parentSourceId: parent.sourceId, relations: rows.slice(0, limit).map((relation) => this.#view(repositories, library, parent.sourceId, relation)), nextBeforeId: rows.length > limit ? rows[limit - 1]!.id : null,
        canManage: canCatalogue };
    });
  }
  create(actor: AuthenticatedAccount, libraryId: string, parentFileId: string, input: ResourceRelationCreate): LibraryResourceRelationView {
    if (![libraryId, parentFileId, input.parentSourceId, input.childFileId, input.childSourceId].every(validId) || !validKind(input.kind)) throw new LibraryError("invalid_input");
    return this.#write((repositories) => {
      const { library } = this.#authorize(repositories, actor, libraryId, true);
      const parent = this.#holding(repositories, library, parentFileId); const child = this.#holding(repositories, library, input.childFileId);
      if (parent.sourceId !== input.parentSourceId || child.sourceId !== input.childSourceId) throw new LibraryError("concurrent_change");
      this.#acyclic(libraryId, parentFileId, input.childFileId);
      const timestamp = this.now().toISOString();
      const relation: LibraryResourceRelation = { id: this.createId(), libraryId, parentFileId, parentSourceId: parent.sourceId, childFileId: child.holding.file.id, childSourceId: child.sourceId,
        kind: input.kind, revision: 1, createdByAccountId: actor.id, createdAt: timestamp, updatedAt: timestamp, detachedAt: null };
      this.repository.create(relation);
      recordAuditEvent(repositories, { action: "libraries.relation_create", actorKind: "account", actorAccountId: actor.id, targetId: libraryId, outcome: "succeeded", reason: null, occurredAt: new Date(timestamp) });
      return this.#view(repositories, library, parent.sourceId, relation);
    });
  }
  update(actor: AuthenticatedAccount, libraryId: string, parentFileId: string, relationId: string, input: ResourceRelationUpdate): LibraryResourceRelationView {
    if (![libraryId, parentFileId, relationId, input.parentSourceId, input.childSourceId].every(validId) || !Number.isSafeInteger(input.revision) || input.revision < 1 || (input.kind !== undefined && !validKind(input.kind)) || (input.detached !== undefined && typeof input.detached !== "boolean") || (input.detached === undefined && input.kind === undefined)) throw new LibraryError("invalid_input");
    return this.#write((repositories) => {
      const { library } = this.#authorize(repositories, actor, libraryId, true);
      const parent = this.#holding(repositories, library, parentFileId);
      const relation = this.repository.find(libraryId, parentFileId, relationId);
      if (!relation) throw new LibraryError("not_found");
      if (input.revision !== relation.revision || input.parentSourceId !== parent.sourceId || input.childSourceId !== relation.childSourceId) throw new LibraryError("concurrent_change");
      const detached = input.detached ?? Boolean(relation.detachedAt);
      // Unlinking remains possible after a child disappears or either source changes.
      // Restoring/changing a relationship always requires both exact pinned sources.
      if (!detached || (input.kind !== undefined && input.kind !== relation.kind)) {
        const child = this.#holding(repositories, library, relation.childFileId);
        if (parent.sourceId !== relation.parentSourceId || child.sourceId !== relation.childSourceId) throw new LibraryError("concurrent_change");
        if (!detached) this.#acyclic(libraryId, parentFileId, relation.childFileId, relation.id);
      }
      const timestamp = this.now().toISOString();
      const next: LibraryResourceRelation = { ...relation, kind: input.kind ?? relation.kind, revision: relation.revision + 1, updatedAt: timestamp, detachedAt: detached ? relation.detachedAt ?? timestamp : null };
      if (!this.repository.update(next, relation.revision)) throw new LibraryError("concurrent_change");
      recordAuditEvent(repositories, { action: "libraries.relation_update", actorKind: "account", actorAccountId: actor.id, targetId: libraryId, outcome: "succeeded", reason: null, occurredAt: new Date(timestamp) });
      return this.#view(repositories, library, parent.sourceId, next);
    });
  }
}
