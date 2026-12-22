import type { AuthenticatedAccount } from "../auth/auth-service.js";
import { CanonicalMetadataService } from "../metadata/metadata-service.js";
import { ProjectMemoryService, type ProjectMemoryKind, type EpistemicStatus } from "../manuscripts/project-memory-service.js";
import { ResearchProjectsService } from "../manuscripts/projects-service.js";
import { ManuscriptDraftService } from "../manuscripts/manuscript-draft-service.js";
import { normalizeManuscriptDocument } from "../manuscripts/validation.js";
import { verifyManuscriptCitations } from "./local-sync-citations.js";
import { archivedImageBibliography, imageBinding, standaloneEvidence } from "./local-sync-images.js";
import { WritingReviewService, type EvidenceStance } from "../manuscripts/writing-review-service.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { SqlitePersistence } from "../persistence/sqlite/persistence.js";
import { WorkspaceService } from "../workspace/service.js";
import { ChangeHistoryService } from "../workspace/change-history-service.js";
import type { WorkspaceRepository } from "../workspace/model.js";
import type { Kind, Row } from "./local-sync-http.js";

function strings(raw: unknown): string[] {
  if (typeof raw !== "string") throw new Error("sync_operation_invalid");
  const values = JSON.parse(raw) as unknown;
  if (!Array.isArray(values) || !values.every(x => typeof x === "string")) throw new Error("sync_operation_invalid");
  return values;
}

export function createSyncDomain(db: SqliteDatabase, persistence: SqlitePersistence, workspace: WorkspaceRepository) {
  const metadata = new CanonicalMetadataService(persistence);
  const projects = new ResearchProjectsService(db,metadata,workspace);
  const drafts = new ManuscriptDraftService(db,projects);
  const memory = new ProjectMemoryService(db);
  const history = new ChangeHistoryService(db);
  const review = new WritingReviewService(db,workspace,history);
  function apply(actor: AuthenticatedAccount, kind: Kind, id: string, projectId: string, before: Row | undefined, row: Row | null,
    missingArchivedSourceId?: string) {
    if (kind === "reader_progress") {
      if (!row || typeof row.file_id!=="string" || typeof row.source_id!=="string" || typeof row.physical_page!=="number")
        throw new Error("sync_operation_invalid");
      new WorkspaceService(persistence,workspace).saveProgress(actor.id,row.file_id,{
        sourceId:row.source_id,physicalPage:row.physical_page,revision:Number(before?.revision ?? 0)});
      return;
    }
    if (kind === "highlight") {
      if (!row || typeof row.file_id!=="string" || typeof row.source_id!=="string" || typeof row.physical_page!=="number" ||
          typeof row.selected_text!=="string" || typeof row.rectangles!=="string" ||
          (row.deleted_at!==null && typeof row.deleted_at!=="string") || !["yellow","green","blue","pink"].includes(String(row.color)))
        throw new Error("sync_operation_invalid");
      const highlights=new WorkspaceService(persistence,workspace,undefined,()=>id);
      const color=row.color as import("../workspace/model.js").HighlightColor;
      let revision=Number(before?.revision ?? 0);
      if (!before) {
        revision=highlights.createHighlight(actor.id,{resourceId:row.file_id,sourceId:row.source_id,physicalPage:row.physical_page,
          text:row.selected_text,rects:JSON.parse(row.rectangles),color}).revision;
        if (row.deleted_at===null) return;
      }
      highlights.updateHighlight(actor.id,id,{revision,color,deleted:row.deleted_at!==null});
      return;
    }
    if (kind === "page_note") {
      if (!row || typeof row.body!=="string" || (row.locator!==null && typeof row.locator!=="string") ||
        (row.deleted_at!==null && typeof row.deleted_at!=="string")) throw new Error("sync_operation_invalid");
      const notes = new WorkspaceService(persistence,workspace,undefined,()=>id);
      let existing=before ? notes.note(actor.id,id).note : undefined;
      const content = {body:row.body,locator:row.locator};
      if (!existing) {
        existing=notes.createNote(actor.id,{...content,resourceId:String(row.file_id),sourceId:String(row.source_id),physicalPage:Number(row.physical_page)});
        if (row.deleted_at===null) return;
      }
      notes.updateNote(actor.id,id,{...content,revision:existing.revision,deleted:row.deleted_at!==null});
      return;
    }
    const revision = Number(before?.revision);
    const archived = !row || row.archived_at !== null;
    if (kind === "project") {
      const fields = { title: row?.title, description: row?.description, researchQuestion: row?.research_question };
      const initial = before ? revision : projects.createProject(actor,fields,id).revision;
      if (before || row?.status !== "active" || archived) projects.updateProject(actor,id,{
        ...fields, status:row?.status, archived, revision:initial,
      });
      return;
    }
    if (kind === "project_source") {
      if (row && (typeof row.note !== "string" || (row.archived_at !== null && typeof row.archived_at !== "string"))) throw new Error("sync_operation_invalid");
      if (before && row && ["kind","library_id","file_id","source_id","bibliography_json","note"].some(key => row[key] !== before[key]))
        throw new Error("sync_operation_invalid");
      if (!before && row) {
        if (row.kind === "library_holding") {
          projects.addLibrarySource(actor,projectId,{libraryId:String(row.library_id),fileId:String(row.file_id),expectedSourceId:String(row.source_id),note:row.note},id);
        } else if (row.kind === "fileless_bibliography") {
          projects.addFilelessSource(actor,projectId,{bibliography:JSON.parse(String(row.bibliography_json)),note:row.note},id);
        } else throw new Error("sync_operation_invalid");
      }
      if (archived && !before?.archived_at) projects.archiveSource(actor,projectId,id);
      return;
    }
    if (kind === "memory") {
      const old = before ? memory.get(actor.id,projectId,id) : undefined;
      const fields = ["entry_kind","title","content","epistemic_status","tags_json","evidence_ids_json"];
      if (row && (!before || !before.archived_at && fields.some(key=>before[key]!==row[key]))) {
        const input = { entryKind:row.entry_kind as ProjectMemoryKind, title:row.title as string, content:row.content as string,
          epistemicStatus:row.epistemic_status as EpistemicStatus, tags:strings(row.tags_json), evidenceIds:strings(row.evidence_ids_json) };
        const after = before ? memory.update(actor.id,projectId,id,{...input,revision}) : memory.create(actor.id,projectId,input,id);
        history.record({accountId:actor.id,entityType:"project_memory",entityId:id,actionKind:old ? "update" : "create",
          summary:"同步项目记忆",actorKind:"human",before:old,after});
      }
      if (archived && !before?.archived_at) {
        const prior = memory.get(actor.id,projectId,id);
        memory.archive(actor.id,projectId,id);
        history.record({accountId:actor.id,entityType:"project_memory",entityId:id,actionKind:"archive",
          summary:"归档项目记忆",actorKind:"human",before:prior});
      }
      return;
    }
    if (kind === "manuscript") {
      const content = row ? normalizeManuscriptDocument(JSON.parse(String(row.content_json))) : undefined;
      if (content) verifyManuscriptCitations(db,metadata,workspace,actor,projectId,content);
      const authored = row?.authored_review_json;
      if (authored != null && typeof authored !== "string") throw new Error("sync_operation_invalid");
      const fields = row ? {title:row.title,manuscriptType:row.manuscript_type,citationStyle:row.citation_style,content,
        ...(authored !== undefined && {syncedAuthoredReview:authored === null ? null : JSON.parse(authored) as unknown})} : {};
      if (before) drafts.updateManuscript(actor,id,{...fields,archived,revision,expectedAccountId:actor.id,preservePriorRevision:true,changeSummary:"Workstation sync"});
      else if (row) {
        const first = drafts.createManuscript(actor,projectId,{...fields,title:row.title,changeSummary:"Workstation sync"},id);
        if (archived) drafts.updateManuscript(actor,id,{archived:true,revision:first.revision,expectedAccountId:actor.id});
      }
      return;
    }
    const fields = row ? {evidenceKind:row.evidence_kind, physicalPage:row.physical_page as number|null,
      locator:row.locator as string|null,originalText:row.original_text,translationText:row.translation_text,analysisNote:row.analysis_note} : {};
    let currentRevision = revision;
    if (row && !standaloneEvidence(row)) {
      if (missingArchivedSourceId) {
        // The first sync can happen after the source was archived. Commit the hidden parent
        // and the validated card atomically, without uploading the original bibliography or note.
        projects.addFilelessSource(actor,projectId,{bibliography:archivedImageBibliography(row)},missingArchivedSourceId);
        projects.archiveSource(actor,projectId,missingArchivedSourceId);
      }
      const binding = imageBinding(db,row);
      if (!binding) throw new Error("sync_operation_invalid");
      if (!before) {
        const saved = projects.saveCollectionImage(actor,projectId,binding.bibliography,"",binding.image,binding.sourceId,!!binding.source.archived_at);
        if (saved.evidenceId !== id) throw new Error("sync_operation_invalid");
        currentRevision = saved.revision;
      }
    }
    const evidence = before || row?.collection_image_json ? projects.updateEvidence(actor,id,{...fields,revision:currentRevision}) : projects.createEvidence(actor,projectId,fields,id);
    let next = evidence.revision;
    if (row && (row.stance !== (before?.stance ?? "neutral") || row.claim_ref !== (before?.claim_ref ?? null)
      || row.conflict_group_id !== (before?.conflict_group_id ?? null))) {
      review.updateEvidenceStance(actor.id,projectId,id,{stance:row.stance as EvidenceStance,claimRef:row.claim_ref as string|null,conflictGroupId:row.conflict_group_id as string|null});
      next++;
    }
    if (archived && !before?.archived_at) projects.updateEvidence(actor,id,{revision:next,archived:true});
  }
  return { apply };
}
