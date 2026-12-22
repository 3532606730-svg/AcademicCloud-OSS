import { AsyncLocalStorage } from "node:async_hooks";
import type { CatalogueProfileWrite, MetadataDetail } from "../metadata/metadata-service.js";
import type { OfflineCitation } from "../citation/citation-service.js";
import type { Json, SourceVersion } from "./contracts.js";
import { sameResearchSource } from "./project-scope.js";
import { ResearchToolError } from "./tool-registry.js";

export interface DeviceCatalogueTarget { libraryId: string; target: SourceVersion }
export interface DeviceCatalogueOperation extends DeviceCatalogueTarget { operationKey: string; proposalDigest: string }
export type DeviceCatalogueKind = "catalogue_metadata_read" | "catalogue_citation_read" | "catalogue_metadata_apply" | "catalogue_metadata_receipt";
type Snapshot = DeviceCatalogueTarget & { accountId: string; detail: MetadataDetail | null; offlineCitation?: OfflineCitation };
const version = /^[A-Za-z0-9_-]{43}$/u;

/** Only the synchronous work inside a fresh authenticated host read can see its metadata and source proof. */
export class DeviceCatalogueAuthority {
  private readonly active = new AsyncLocalStorage<readonly Snapshot[]>();
  constructor(private readonly host: (account: string, kind: DeviceCatalogueKind, input: DeviceCatalogueTarget) => Promise<unknown>) {}

  private async request(account: string, kind: DeviceCatalogueKind, input: DeviceCatalogueTarget): Promise<unknown> {
    let reply: { statusCode?: number; body?: { error?: string } } | null;
    try { reply = await this.host(account, kind, input) as typeof reply; }
    catch { throw new ResearchToolError(kind === "catalogue_metadata_apply" ? "outcome_unknown" : "capability_unavailable"); }
    if (reply?.statusCode === 200) return reply.body;
    if (reply?.statusCode === 404 || reply?.statusCode === 403 || reply?.statusCode === 401) throw new ResearchToolError("not_found_or_forbidden");
    if (reply?.statusCode === 409) throw new ResearchToolError(reply.body?.error === "conflict" ? "idempotency_conflict" : "version_conflict");
    if (reply?.statusCode === 400) throw new ResearchToolError("invalid_input");
    throw new ResearchToolError(kind === "catalogue_metadata_apply" ? "outcome_unknown" : "capability_unavailable");
  }
  private async read(accountId: string, ref: DeviceCatalogueTarget, citation = false): Promise<Snapshot> {
    const body = await this.request(accountId, citation ? "catalogue_citation_read" : "catalogue_metadata_read", {libraryId:ref.libraryId,target:ref.target});
    if (citation && body && typeof body === "object" && "offlineCitation" in body) {
      const offlineCitation = body.offlineCitation as OfflineCitation;
      if (offlineCitation?.libraryId !== ref.libraryId || !offlineCitation.source || !sameResearchSource(offlineCitation.source,ref.target))
        throw new ResearchToolError("source_changed");
      return { ...ref, accountId, detail:null, offlineCitation };
    }
    const detail = body as MetadataDetail | null;
    if (!detail || !version.test(detail.metadataVersion) || typeof detail.canEditMetadata !== "boolean" ||
      detail.file?.id !== ref.target.resourceId || detail.holding?.artifactId !== ref.target.artifactId ||
      detail.holding.versionId !== ref.target.artifactVersionId) throw new ResearchToolError("source_changed");
    return { ...ref, accountId, detail };
  }
  async withTarget<T>(accountId: string, ref: DeviceCatalogueTarget, work: () => T | Promise<T>): Promise<T> {
    return this.active.run([...(this.active.getStore() ?? []), await this.read(accountId, ref)], work);
  }
  async withCitation<T>(accountId: string, ref: DeviceCatalogueTarget, work: (snapshot?:OfflineCitation) => T | Promise<T>): Promise<T> {
    const proof = await this.read(accountId,ref,true);
    return this.active.run([proof], () => work(proof.offlineCitation));
  }
  detail(accountId: string, libraryId: string, target: SourceVersion): MetadataDetail | null {
    return this.active.getStore()?.findLast(x => x.accountId === accountId && x.libraryId === libraryId && sameResearchSource(x.target, target))?.detail ?? null;
  }
  source(accountId: string, resourceId: string, sourceId: string) {
    const found = this.active.getStore()?.findLast(x => x.accountId === accountId && x.target.resourceId === resourceId && x.target.sourceId === sourceId);
    return found ? { libraryId: found.libraryId, source: found.target } : null;
  }
  async result(accountId: string, operation: DeviceCatalogueOperation, write?: { expectedRecordVersion: string; metadata: Json; profile?: CatalogueProfileWrite }): Promise<string | null> {
    // Keep the extension inside metadata. Older hosts and servers reject unknown metadata keys
    // instead of silently dropping a companion field and committing a partial record.
    const payload = write?.profile ? {expectedRecordVersion:write.expectedRecordVersion,
      metadata:{...write.metadata as Record<string, Json>, profile:write.profile}} : write;
    const reply = await this.request(accountId, write ? "catalogue_metadata_apply" : "catalogue_metadata_receipt", { ...operation, ...payload }) as
      { receipt?: null; proposalDigest?: string; operationKey?: string; metadataVersion?: string } | null;
    if (!write && reply?.receipt === null) return null;
    if (reply?.operationKey !== operation.operationKey || reply.proposalDigest !== operation.proposalDigest ||
      !reply.metadataVersion || !version.test(reply.metadataVersion)) throw new ResearchToolError("outcome_unknown");
    return reply.metadataVersion;
  }
}
