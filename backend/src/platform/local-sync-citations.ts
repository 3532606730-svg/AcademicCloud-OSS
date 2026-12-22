import type { AuthenticatedAccount } from "../auth/auth-service.js";
import type { ManuscriptDocumentV1 } from "../contracts/manuscripts.js";
import { matchesCollectionImage, matchesImageCitation } from "../directory/collection-image.js";
import type { CanonicalMetadataService } from "../metadata/metadata-service.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { WorkspaceRepository } from "../workspace/model.js";
import { collectFootnotesFromDocument, resolveHoldingInfo } from "../manuscripts/bibliography.js";

interface CitationTarget {
  project_source_id?: string|null;
  library_id: string|null;
  file_id: string|null;
  source_id: string|null;
}

export function verifyManuscriptCitations(db: SqliteDatabase, metadata: CanonicalMetadataService,
  workspace: WorkspaceRepository, actor: AuthenticatedAccount, projectId: string, document: ManuscriptDocumentV1) {
  const evidence = db.prepare<[string,string,string],CitationTarget & {
    project_source_id: string|null; collection_image_json: string|null; locator: string|null; physical_page: number|null;
  }>(`SELECT project_source_id,library_id,file_id,source_id,collection_image_json,locator,physical_page
    FROM research_project_evidence WHERE account_id=? AND project_id=? AND id=? AND archived_at IS NULL`);
  const source = db.prepare<[string,string,string],CitationTarget & { record_url: string|null }>(`SELECT id AS project_source_id,library_id,file_id,source_id,
      CASE WHEN kind='fileless_bibliography' THEN json_extract(bibliography_json, '$.url') END AS record_url
    FROM research_project_sources WHERE account_id=? AND project_id=? AND id=? AND archived_at IS NULL`);
  const checked = new Set<string>();
  const privateEditions = new Map<string,string>();
  const denied = () => new Error("sync_citation_unavailable");
  for (const note of collectFootnotesFromDocument(document)) {
    const link = note.sourceLink;
    if (!link) continue;
    const key = JSON.stringify([link.projectSourceId,link.evidenceCardId,link.libraryId,link.fileId,link.sourceId,link.physicalPage,link.locator]);
    if (checked.has(key)) continue;
    checked.add(key);
    const references: CitationTarget[] = [];
    const card = link.evidenceCardId ? evidence.get(actor.id,projectId,link.evidenceCardId) : undefined;
    // A personal PDF is an account-owned Reader resource, never a holding.
    // A direct page link carries no authority to read a device's evidence card.
    if (link.fileId && !link.libraryId && !link.projectSourceId && !card?.library_id) {
      if (!link.sourceId || !link.physicalPage || (link.evidenceCardId && (!card ||
          card.library_id || card.project_source_id || card.collection_image_json || card.file_id !== link.fileId ||
          card.source_id !== link.sourceId || card.physical_page !== link.physicalPage))) throw denied();
      if (!privateEditions.has(link.fileId)) {
        const current = workspace.resolveResources(actor.id,[link.fileId])[0];
        if (!current || current.libraryId !== null || current.mediaType !== "application/pdf" ||
            current.resourceId !== link.fileId || !current.sourceId) throw denied();
        privateEditions.set(link.fileId,current.sourceId);
      }
      if (privateEditions.get(link.fileId) !== link.sourceId) throw denied();
      continue;
    }
    let projectSourceId = link.projectSourceId;
    if (link.evidenceCardId) {
      if (!card || link.projectSourceId && card.project_source_id !== link.projectSourceId) throw denied();
      if (card.collection_image_json) {
        if (!matchesImageCitation(link, card.project_source_id, card.locator)) throw denied();
        projectSourceId = card.project_source_id;
      }
      references.push(card);
    }
    if (projectSourceId) {
      const reference = source.get(actor.id,projectId,projectSourceId);
      if (!reference || (link.libraryId && link.libraryId!==reference.library_id) ||
          (link.fileId && link.fileId!==reference.file_id) || (link.sourceId && !reference.file_id)) throw denied();
      if (card?.collection_image_json && !matchesCollectionImage(JSON.parse(card.collection_image_json), reference.record_url, card.locator)) throw denied();
      references.push(reference);
    }
    if (link.libraryId || link.fileId || link.sourceId) {
      const bound = references.find(r=>r.library_id && r.file_id);
      references.push({library_id:link.libraryId ?? bound?.library_id ?? null,file_id:link.fileId ?? bound?.file_id ?? null,source_id:link.sourceId});
    }
    // A bibliographic locator confers no authority. Verify referenced holdings using the same
    // membership, file and source-generation lookup as ordinary project citations.
    const holdings = references.filter(r => r.library_id || r.file_id || r.source_id);
    for (const holding of holdings) {
      if (!holding.library_id || !holding.file_id || holding.library_id !== holdings[0]?.library_id || holding.file_id !== holdings[0]?.file_id) throw denied();
      const resolved = resolveHoldingInfo(metadata,actor,holding.library_id,holding.file_id,holding.source_id);
      if (resolved.status !== "current") throw denied();
    }
  }
}
