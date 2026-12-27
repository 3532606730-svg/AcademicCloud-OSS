import { BIBLIOGRAPHY_IMPORT_BYTES } from "../contracts/bibliography-batches.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ProjectMemoryService, ProjectMemoryKind, EpistemicStatus } from "../manuscripts/project-memory-service.js";
import { ProjectMemoryError } from "../manuscripts/project-memory-service.js";
import type { GlobalHybridSearchService, GlobalSearchEntityKind } from "../retrieval/global-hybrid-search.js";
import { autoParseBibliographyText, importedBibliography, parseBibliographyPage, resolveIdentifierToBibliography } from "../research/bibliography-importer.js";
import type { ResearchSourcesService } from "../research-sources/service.js";
import type { ResearchProjectsService } from "../manuscripts/projects-service.js";
import type { CollectionImage } from "../directory/collection-image.js";
import type { ReaderScholarlyService, PageNumberingStyle, TranslationScopeKind, TranslationProvenanceKind } from "../workspace/reader-scholarly-service.js";
import { alignParallelTexts, analyzeTextTransmission, type HistoryToolsService, type HistoricalEntityKind, type EpistemicCertainty } from "../manuscripts/history-tools-service.js";
import type { WritingReviewService, EvidenceStance } from "../manuscripts/writing-review-service.js";
import { ChangeHistoryError, type ChangeHistoryService, type ChangeEntityType } from "../workspace/change-history-service.js";
import type { AcademicSubscriptionsService, SubscriptionKind, SubscriptionTriageStatus } from "../subscriptions/subscriptions-service.js";
import type { TaskCenterService, UnifiedTaskKind } from "../tasks/task-center-service.js";

/** An export of a whole reference library arrives in one request and is written in batches. */

export interface V1WorkstationHttpDeps {
  readonly projectMemory: ProjectMemoryService;
  readonly globalSearch: GlobalHybridSearchService;
  readonly researchSources: ResearchSourcesService;
  readonly projects: ResearchProjectsService;
  readonly readerScholarly: ReaderScholarlyService;
  readonly historyTools: HistoryToolsService;
  readonly writingReview: WritingReviewService;
  readonly changeHistory: ChangeHistoryService;
  readonly subscriptions: AcademicSubscriptionsService;
  readonly taskCenter: TaskCenterService;
}

function accountIdOf(req: FastifyRequest): string {
  if (!req.authAccount) throw Object.assign(new Error("unauthorized"), { statusCode: 401 });
  return req.authAccount.id;
}

function handleError(reply: FastifyReply, error: unknown): unknown {
  if (error instanceof ProjectMemoryError) {
    const code = error.code === "not_found" ? 404 : error.code === "concurrent_change" ? 409 : 400;
    return reply.code(code).send({ error: error.code });
  }
  if (error instanceof ChangeHistoryError) {
    const code = error.code === "not_found" ? 404 : error.code === "already_undone" || error.code === "concurrent_change" ? 409 : 400;
    return reply.code(code).send({ error: error.code });
  }
  const msg = error instanceof Error ? error.message : "internal_error";
  if (msg === "not_found") return reply.code(404).send({ error: "not_found" });
  if (msg === "source_verification_unavailable") return reply.code(503).send({ error: msg });
  if (msg === "invalid_input" || msg === "invalid_query") return reply.code(400).send({ error: msg });
  if (msg === "concurrent_change") return reply.code(409).send({ error: "concurrent_change" });
  throw error;
}

export async function registerV1WorkstationHttp(app: FastifyInstance, deps: V1WorkstationHttpDeps): Promise<void> {
  // 1. Global Hybrid Search
  app.post("/api/search/global", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const body = (req.body ?? {}) as { query?: string; mode?: "exact" | "hybrid"; kinds?: GlobalSearchEntityKind[]; libraryId?: string; projectId?: string; limit?: number };
      return deps.globalSearch.searchForUser(accountIdOf(req), {
        query: body.query ?? "",
        ...(body.mode ? { mode: body.mode } : {}),
        ...(body.kinds ? { kinds: body.kinds } : {}),
        ...(body.libraryId ? { libraryId: body.libraryId } : {}),
        ...(body.projectId ? { projectId: body.projectId } : {}),
        ...(body.limit !== undefined ? { limit: body.limit } : {}),
      });
    } catch (e) { return handleError(reply, e); }
  });

  // 2. Zotero / BibTeX / RIS / CSL-JSON / DOI / ISBN / URL Importer
  app.post("/api/research/bibliography/import", {
    preHandler: app.authenticate,
    bodyLimit: BIBLIOGRAPHY_IMPORT_BYTES,
    schema: {body:{type:"object",additionalProperties:false,properties:{
      offset:{type:"integer",minimum:0,maximum:BIBLIOGRAPHY_IMPORT_BYTES},rawText:{type:"string",maxLength:BIBLIOGRAPHY_IMPORT_BYTES},identifier:{type:"string",maxLength:2048},projectId:{type:"string",maxLength:128},
      collectionImage: { type: "object", additionalProperties: false, required: ["key", "nativeId", "number", "count", "label", "imageUrl"],
        properties: { key: { type: "string", maxLength: 80 }, nativeId: { type: "string", maxLength: 128 },
          number: { type: "integer", minimum: 1 }, count: { type: "integer", minimum: 1 },
          label: { type: "string", maxLength: 200 }, imageUrl: { type: "string", maxLength: 600 } } }
    }}},
  }, async (req, reply) => {
    try {
      const accId = accountIdOf(req);
      const body = (req.body ?? {}) as { rawText?: string; identifier?: string; projectId?: string; offset?: number; collectionImage?: CollectionImage };
      if (body.projectId && req.authAccount) {
        deps.projects.requireActiveProject(req.authAccount, body.projectId);
      }
      // Legacy preflight callers inspect up to 500 results and write at most 100 valid entries.
      const page = body.offset === undefined ? null : parseBibliographyPage(body.rawText ?? "", body.offset);
      let records = page?.records ?? (body.rawText ? autoParseBibliographyText(body.rawText) : []);
      let examined = page?.examined ?? records.length;
      if (body.collectionImage) {
        const record = records[0];
        if (!body.projectId || !req.authAccount || body.identifier || body.offset !== 0 || !record || examined !== 1 || page?.nextOffset !== null) {
          throw new Error("invalid_input");
        }
        const saved = deps.projects.saveCollectionImage(req.authAccount, body.projectId, importedBibliography(record), record.note ?? "", body.collectionImage);
        return { parsedCount: 1, importedCount: saved.added ? 1 : 0, importedSourceIds: saved.added ? [saved.sourceId] : [], records,
          duplicateCount: saved.added ? 0 : 1, skippedCount: 0, nextOffset: null, evidenceId: saved.evidenceId };
      }
      if (!records.length && body.identifier) {
        const resolved = await resolveIdentifierToBibliography(accId, body.identifier, deps.researchSources, new AbortController().signal);
        if (resolved) { records = [resolved]; examined = 1; }
      }
      const importedSourceIds: string[] = [];
      let duplicateCount = 0;
      if (body.projectId && records.length && req.authAccount) {
        deps.projects.requireActiveProject(req.authAccount, body.projectId);
        const projectId = body.projectId;
        const actor = req.authAccount;
        deps.changeHistory.withTransaction(() => {
          const batch = page ? records : records.slice(0, 100);
          const existingKeys = deps.projects.existingFilelessWorkKeys(actor, projectId, new Set(batch.map(rec => rec.dedupKey)));
          for (const rec of batch) {
            if (existingKeys.has(rec.dedupKey)) { duplicateCount++; continue; }
            existingKeys.add(rec.dedupKey);
            const added = deps.projects.addFilelessSource(actor, projectId, {
              bibliography: importedBibliography(rec),
              note: rec.note ?? rec.abstract?.slice(0, 1000) ?? `Imported from ${rec.sourceFormat}`,
            });
            importedSourceIds.push(added.id);
          }
        });
      }
      return { parsedCount: records.length, importedCount: importedSourceIds.length, importedSourceIds, records,
        duplicateCount, skippedCount: examined - records.length, ...(page && { skippedOffsets: page.skippedOffsets }), nextOffset: page?.nextOffset ?? null };
    } catch (e) { return handleError(reply, e); }
  });

  // 3. Persistent Project Memory
  app.get<{ Params: { projectId: string }; Querystring: { kind?: ProjectMemoryKind } }>(
    "/api/research-projects/:projectId/memory", { preHandler: app.authenticate },
    async (req, reply) => {
      try { return { entries: deps.projectMemory.list(accountIdOf(req), req.params.projectId, req.query.kind ? { kind: req.query.kind } : {}) }; }
      catch (e) { return handleError(reply, e); }
    },
  );
  app.post<{ Params: { projectId: string } }>(
    "/api/research-projects/:projectId/memory", { preHandler: app.authenticate },
    async (req, reply) => {
      try {
        const accId = accountIdOf(req);
        const body = (req.body ?? {}) as { entryKind: ProjectMemoryKind; title: string; content: string; epistemicStatus?: EpistemicStatus; tags?: string[]; evidenceIds?: string[] };
        const entry = deps.changeHistory.withTransaction(() => {
          const created = deps.projectMemory.create(accId, req.params.projectId, body);
          deps.changeHistory.record({ accountId: accId, entityType: "project_memory", entityId: created.id, actionKind: "create", summary: `新增项目记忆：${created.title}`, actorKind: "human", after: created });
          return created;
        });
        return reply.code(201).send({ entry });
      } catch (e) { return handleError(reply, e); }
    },
  );
  app.patch<{ Params: { projectId: string; memoryId: string } }>(
    "/api/research-projects/:projectId/memory/:memoryId", { preHandler: app.authenticate },
    async (req, reply) => {
      try {
        const accId = accountIdOf(req);
        const body = (req.body ?? {}) as { entryKind?: ProjectMemoryKind; title?: string; content?: string; epistemicStatus?: EpistemicStatus; tags?: string[]; evidenceIds?: string[]; revision: number };
        const entry = deps.changeHistory.withTransaction(() => {
          const before = deps.projectMemory.get(accId, req.params.projectId, req.params.memoryId);
          const updated = deps.projectMemory.update(accId, req.params.projectId, req.params.memoryId, body);
          deps.changeHistory.record({ accountId: accId, entityType: "project_memory", entityId: updated.id, actionKind: "update", summary: `更新项目记忆：${updated.title}`, actorKind: "human", before, after: updated });
          return updated;
        });
        return { entry };
      } catch (e) { return handleError(reply, e); }
    },
  );
  app.delete<{ Params: { projectId: string; memoryId: string } }>(
    "/api/research-projects/:projectId/memory/:memoryId", { preHandler: app.authenticate },
    async (req, reply) => {
      try {
        const accId = accountIdOf(req);
        deps.changeHistory.withTransaction(() => {
          const before = deps.projectMemory.get(accId, req.params.projectId, req.params.memoryId);
          deps.projectMemory.archive(accId, req.params.projectId, req.params.memoryId);
          deps.changeHistory.record({ accountId: accId, entityType: "project_memory", entityId: before.id, actionKind: "archive", summary: `归档项目记忆：${before.title}`, actorKind: "human", before });
        });
        return { ok: true };
      } catch (e) { return handleError(reply, e); }
    },
  );

  // 4. Reader Page Mappings & Bilingual Translations
  app.get<{ Querystring: { libraryId: string; fileId: string; sourceId?: string } }>("/api/reader/page-mappings", { preHandler: app.authenticate }, async (req, reply) => {
    try { return { mappings: deps.readerScholarly.listPageMappings(accountIdOf(req), req.query.libraryId, req.query.fileId, req.query.sourceId) }; }
    catch (e) { return handleError(reply, e); }
  });
  app.post("/api/reader/page-mappings", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { libraryId: string; fileId: string; sourceId: string; physicalStart: number; physicalEnd: number; printedStartNumber?: number; numberingStyle?: PageNumberingStyle; citationPrefix?: string; note?: string };
      return reply.code(201).send(deps.readerScholarly.createPageMapping(accountIdOf(req), b));
    } catch (e) { return handleError(reply, e); }
  });
  app.get<{ Querystring: { libraryId: string; fileId: string; sourceId: string; physicalPage: string } }>("/api/reader/page-mappings/resolve", { preHandler: app.authenticate }, async (req, reply) => {
    try { return deps.readerScholarly.resolvePhysicalPage(accountIdOf(req), req.query.libraryId, req.query.fileId, req.query.sourceId, Number(req.query.physicalPage)); }
    catch (e) { return handleError(reply, e); }
  });
  app.get<{ Querystring: { fileId?: string; projectId?: string; physicalPage?: string } }>("/api/reader/translations", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      return {
        translations: deps.readerScholarly.listTranslations(accountIdOf(req), {
          ...(req.query.fileId ? { fileId: req.query.fileId } : {}),
          ...(req.query.projectId ? { projectId: req.query.projectId } : {}),
          ...(req.query.physicalPage ? { physicalPage: Number(req.query.physicalPage) } : {}),
        }),
      };
    } catch (e) { return handleError(reply, e); }
  });
  app.post("/api/reader/translations", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { libraryId?: string; fileId?: string; sourceId?: string; projectId?: string; physicalPage?: number; scopeKind?: TranslationScopeKind; sourceLanguage?: string; targetLanguage?: string; sourceText: string; translatedText: string; uncertainNotes?: string[]; glossarySnapshot?: Array<{ term: string; rendering: string }>; provenanceKind?: TranslationProvenanceKind; modelLabel?: string };
      return reply.code(201).send(deps.readerScholarly.saveTranslation(accountIdOf(req), { ...b, actorKind:"human" }));
    } catch (e) { return handleError(reply, e); }
  });
  app.patch<{ Params: { id: string } }>("/api/reader/translations/:id", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { translatedText: string; uncertainNotes?: string[]; provenanceKind?: TranslationProvenanceKind; revision: number };
      return { translation: deps.readerScholarly.updateTranslation(accountIdOf(req), req.params.id, { ...b, actorKind:"human" }) };
    } catch (e) { return handleError(reply, e); }
  });

  // 5. Historical Scholarship Tools
  app.post("/api/history/align-parallel", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      accountIdOf(req);
      const b = (req.body ?? {}) as { sourceText?: string; targetText?: string };
      if (!b.sourceText || !b.targetText) return reply.code(400).send({ error: "invalid_input" });
      return alignParallelTexts(b.sourceText, b.targetText);
    } catch (e) { return handleError(reply, e); }
  });
  app.post("/api/history/text-transmission", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      accountIdOf(req);
      const b = (req.body ?? {}) as { witnessA?: string; witnessB?: string; minSpan?: number };
      if (!b.witnessA || !b.witnessB) return reply.code(400).send({ error: "invalid_input" });
      return analyzeTextTransmission(b.witnessA, b.witnessB, b.minSpan);
    } catch (e) { return handleError(reply, e); }
  });
  app.get<{ Params: { projectId: string } }>("/api/research-projects/:projectId/history-graph", { preHandler: app.authenticate }, async (req, reply) => {
    try { return deps.historyTools.getGraph(accountIdOf(req), req.params.projectId); }
    catch (e) { return handleError(reply, e); }
  });
  app.post<{ Params: { projectId: string } }>("/api/research-projects/:projectId/history-entities", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { entityKind: HistoricalEntityKind; canonicalName: string; aliases?: string[]; dateStart?: string; dateEnd?: string; description?: string; certainty?: EpistemicCertainty; evidenceIds?: string[] };
      return reply.code(201).send(deps.historyTools.createEntity(accountIdOf(req), req.params.projectId, b));
    } catch (e) { return handleError(reply, e); }
  });
  app.post<{ Params: { projectId: string } }>("/api/research-projects/:projectId/history-relations", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { sourceEntityId: string; targetEntityId: string; relationType: string; dateLabel?: string; description?: string; certainty?: EpistemicCertainty; evidenceIds?: string[] };
      return reply.code(201).send(deps.historyTools.createRelation(accountIdOf(req), req.params.projectId, b));
    } catch (e) { return handleError(reply, e); }
  });
  app.post<{ Params: { projectId: string } }>("/api/research-projects/:projectId/timeline-events", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { title: string; historicalDateLabel?: string; ceYearStart?: number; ceYearEnd?: number; location?: string; summary?: string; entityIds?: string[]; evidenceIds?: string[]; certainty?: EpistemicCertainty };
      return reply.code(201).send(deps.historyTools.createTimelineEvent(accountIdOf(req), req.params.projectId, b));
    } catch (e) { return handleError(reply, e); }
  });

  // 6. Manuscript Comments, Track Changes, Revision Diff, Evidence Stance & Impact
  app.get<{ Params: { id: string } }>("/api/manuscripts/:id/comments", { preHandler: app.authenticate }, async (req, reply) => {
    try { return { comments: deps.writingReview.listComments(accountIdOf(req), req.params.id) }; } catch (e) { return handleError(reply, e); }
  });
  app.post<{ Params: { id: string } }>("/api/manuscripts/:id/comments", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { blockId: string; anchorQuote?: string; body: string };
      return reply.code(201).send({ comment: deps.writingReview.addComment(accountIdOf(req), req.params.id, {blockId:b.blockId,body:b.body,...(b.anchorQuote!==undefined && {anchorQuote:b.anchorQuote})}) });
    } catch (e) { return handleError(reply, e); }
  });
  app.patch<{ Params: { id: string; commentId: string } }>("/api/manuscripts/:id/comments/:commentId", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { status: "open" | "resolved" };
      return { comment: deps.writingReview.resolveComment(accountIdOf(req), req.params.id, req.params.commentId, b.status) };
    } catch (e) { return handleError(reply, e); }
  });
  app.get<{ Params: { id: string } }>("/api/manuscripts/:id/track-changes", { preHandler: app.authenticate }, async (req, reply) => {
    try { return { trackChanges: deps.writingReview.listTrackChanges(accountIdOf(req), req.params.id) }; } catch (e) { return handleError(reply, e); }
  });
  app.post<{ Params: { id: string } }>("/api/manuscripts/:id/track-changes", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { blockId: string; changeKind: "insert" | "delete" | "replace"; beforeText: string; afterText: string };
      return reply.code(201).send({ trackChange: deps.writingReview.recordTrackChange(accountIdOf(req), req.params.id, {blockId:b.blockId,changeKind:b.changeKind,beforeText:b.beforeText,afterText:b.afterText}) });
    } catch (e) { return handleError(reply, e); }
  });
  app.patch<{ Params: { id: string; changeId: string } }>("/api/manuscripts/:id/track-changes/:changeId", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { decision: "accepted" | "rejected" };
      return { trackChange: deps.writingReview.decideTrackChange(accountIdOf(req), req.params.id, req.params.changeId, b.decision), effect: "review_status_only" };
    } catch (e) { return handleError(reply, e); }
  });
  app.get<{ Params: { id: string }; Querystring: { from: string; to: string } }>("/api/manuscripts/:id/revisions/diff", { preHandler: app.authenticate }, async (req, reply) => {
    try { return deps.writingReview.diffRevisions(accountIdOf(req), req.params.id, Number(req.query.from), Number(req.query.to)); } catch (e) { return handleError(reply, e); }
  });
  app.patch<{ Params: { projectId: string; evidenceId: string } }>("/api/research-projects/:projectId/evidence/:evidenceId/stance", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { stance: EvidenceStance; claimRef?: string | null; conflictGroupId?: string | null };
      return deps.writingReview.updateEvidenceStance(accountIdOf(req), req.params.projectId, req.params.evidenceId, b);
    } catch (e) { return handleError(reply, e); }
  });
  app.get<{ Params: { projectId: string } }>("/api/research-projects/:projectId/evidence-impact", { preHandler: app.authenticate }, async (req, reply) => {
    try { return await deps.writingReview.detectEvidenceImpact(accountIdOf(req), req.params.projectId); } catch (e) { return handleError(reply, e); }
  });

  // 7. Global Change History & Undo
  app.get<{ Querystring: { entityType?: ChangeEntityType; limit?: string; fileId?:string; sourceId?:string; physicalPage?:string } }>("/api/history/changes", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      return {
        entries: deps.changeHistory.list(accountIdOf(req), {
          ...(req.query.fileId !== undefined || req.query.sourceId !== undefined || req.query.physicalPage !== undefined
            ? {page:{fileId:req.query.fileId ?? "",sourceId:req.query.sourceId ?? "",physicalPage:Number(req.query.physicalPage)}} : {}),
          ...(req.query.entityType ? { entityType: req.query.entityType } : {}),
          ...(req.query.limit ? { limit: Number(req.query.limit) } : {}),
        }),
      };
    } catch (e) { return handleError(reply, e); }
  });
  app.post<{ Params: { id: string } }>("/api/history/changes/:id/undo", { preHandler: app.authenticate }, async (req, reply) => {
    try { return deps.changeHistory.undo(accountIdOf(req), req.params.id, "human"); } catch (e) { return handleError(reply, e); }
  });

  // 8. Academic Subscriptions
  app.get("/api/subscriptions", { preHandler: app.authenticate }, async (req, reply) => {
    try { return { subscriptions: deps.subscriptions.list(accountIdOf(req)) }; } catch (e) { return handleError(reply, e); }
  });
  app.post("/api/subscriptions", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { title: string; kind: SubscriptionKind; queryOrUrl: string; sourceKeys?: string[]; checkIntervalMinutes?: number; maxLlmCostUsd?: number; targetProjectId?: string | null };
      return reply.code(201).send(deps.subscriptions.create(accountIdOf(req), b));
    } catch (e) { return handleError(reply, e); }
  });
  app.patch<{ Params: { id: string } }>("/api/subscriptions/:id/active", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { active: boolean };
      return { subscription: deps.subscriptions.setActive(accountIdOf(req), req.params.id, b.active) };
    } catch (e) { return handleError(reply, e); }
  });
  app.post<{ Params: { id: string } }>("/api/subscriptions/:id/check", { preHandler: app.authenticate }, async (req, reply) => {
    try { return await deps.subscriptions.checkNow(accountIdOf(req), req.params.id, new AbortController().signal); } catch (e) { return handleError(reply, e); }
  });
  app.get<{ Querystring: { subscriptionId?: string; triageStatus?: SubscriptionTriageStatus; limit?: string } }>("/api/subscriptions/items", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      return {
        items: deps.subscriptions.listItems(accountIdOf(req), {
          ...(req.query.subscriptionId ? { subscriptionId: req.query.subscriptionId } : {}),
          ...(req.query.triageStatus ? { triageStatus: req.query.triageStatus } : {}),
          ...(req.query.limit ? { limit: Number(req.query.limit) } : {}),
        }),
      };
    } catch (e) { return handleError(reply, e); }
  });
  app.post<{ Params: { itemId: string } }>("/api/subscriptions/items/:itemId/triage", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { status: SubscriptionTriageStatus; projectId?: string };
      return { item: deps.subscriptions.triageItem(accountIdOf(req), req.params.itemId, b) };
    } catch (e) { return handleError(reply, e); }
  });

  // 9. Unified Task Center
  app.get<{ Querystring: { limit?: string; onlyActive?: string } }>("/api/task-center", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      return deps.taskCenter.snapshot(accountIdOf(req), {
        ...(req.query.limit ? { limit: Number(req.query.limit) } : {}),
        onlyActive: req.query.onlyActive === "true",
      });
    } catch (e) { return handleError(reply, e); }
  });
  app.post("/api/task-center/checkpoints", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { taskKind: UnifiedTaskKind; title: string; progressTotal?: number; summary?: string; estimatedCostUsd?: number; budgetCapUsd?: number; externalRefId?: string | null; checkpoint?: unknown };
      return reply.code(201).send({ task: deps.taskCenter.createCheckpoint(accountIdOf(req), b) });
    } catch (e) { return handleError(reply, e); }
  });
  app.post<{ Params: { id: string } }>("/api/task-center/checkpoints/:id/control", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { action: "pause" | "resume" | "cancel" };
      return { task: deps.taskCenter.controlCheckpoint(accountIdOf(req), req.params.id, b.action) };
    } catch (e) { return handleError(reply, e); }
  });
}
