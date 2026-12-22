import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { LocalSemanticVectorIndex } from "../retrieval/semantic-vector-index.js";
import type { ScholarlyKnowledgeService, ScholarlyEntityKind, ScholarlyLinkType, CitationRelationKind } from "../research/scholarly-knowledge-service.js";
import type { ClassicalTeiService, CollationNote } from "../research/classical-tei-service.js";
import type { ScholarlyPublicationService, ArgumentClaimKind, ArgumentClaimStatus } from "../research/scholarly-publication-service.js";
import type { SkillsAndMcpService, SkillCategory } from "../research-agent/skills-and-mcp-service.js";
import type { DeepResearchService } from "../research-agent/deep-research-service.js";
import type { ResearchProjectsService } from "../manuscripts/projects-service.js";
import { autoParseBibliographyText, importedBibliography, resolveIdentifierToBibliography } from "../research/bibliography-importer.js";
import type { ResearchSourcesService } from "../research-sources/service.js";

export interface ScholarlyV2HttpDeps {
  readonly semanticIndex: LocalSemanticVectorIndex;
  readonly knowledge: ScholarlyKnowledgeService;
  readonly classicalTei: ClassicalTeiService;
  readonly publication: ScholarlyPublicationService;
  readonly skillsAndMcp: SkillsAndMcpService;
  readonly deepResearch: DeepResearchService;
  readonly projects: ResearchProjectsService;
  readonly researchSources?: ResearchSourcesService;
}

function acc(req: FastifyRequest): string {
  if (!req.authAccount) throw Object.assign(new Error("unauthorized"), { statusCode: 401 });
  return req.authAccount.id;
}

function sendErr(reply: FastifyReply, error: unknown): unknown {
  const msg = error instanceof Error ? error.message : "internal_error";
  if (msg === "not_found") return reply.code(404).send({ error: "not_found" });
  if (msg === "invalid_input" || msg === "invalid_query") return reply.code(400).send({ error: msg });
  if (msg === "concurrent_change" || msg === "tei_source_requires_copy") return reply.code(409).send({ error: msg });
  if (msg === "approval_required" || msg === "mcp_server_disabled" || msg === "mcp_tool_not_allowed" || msg === "mcp_requires_desktop") {
    return reply.code(403).send({ error: msg });
  }
  if (msg.startsWith("mcp_")) return reply.code(502).send({ error: msg });
  throw error;
}

export async function registerScholarlyV2Http(app: FastifyInstance, deps: ScholarlyV2HttpDeps): Promise<void> {
  // 1. Local Semantic Vector Index
  app.get("/api/search/semantic/stats", { preHandler: app.authenticate }, async (req, reply) => {
    try { return deps.semanticIndex.stats(acc(req)); } catch (e) { return sendErr(reply, e); }
  });
  app.post("/api/search/semantic/rebuild", { preHandler: app.authenticate }, async (req, reply) => {
    try { return await deps.semanticIndex.rebuildAccountIndex(acc(req)); } catch (e) { return sendErr(reply, e); }
  });

  // 2. Personal Glossary
  app.get<{ Querystring: { projectId?: string; query?: string; limit?: string } }>("/api/scholarly/glossary", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      return {
        terms: deps.knowledge.listGlossary(acc(req), {
          ...(req.query.projectId ? { projectId: req.query.projectId } : {}),
          ...(req.query.query ? { query: req.query.query } : {}),
          ...(req.query.limit ? { limit: Number(req.query.limit) } : {}),
        }),
      };
    } catch (e) { return sendErr(reply, e); }
  });
  app.post("/api/scholarly/glossary", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { projectId?: string | null; term: string; variants?: string[]; translations?: Record<string, string>; definition?: string; usageNotes?: string; sourceRefs?: string[] };
      return reply.code(201).send({ term: deps.knowledge.createGlossaryTerm(acc(req), b) });
    } catch (e) { return sendErr(reply, e); }
  });
  app.patch<{ Params: { id: string } }>("/api/scholarly/glossary/:id", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { term?: string; variants?: string[]; translations?: Record<string, string>; definition?: string; usageNotes?: string; sourceRefs?: string[]; revision: number };
      return { term: deps.knowledge.updateGlossaryTerm(acc(req), req.params.id, b) };
    } catch (e) { return sendErr(reply, e); }
  });
  app.delete<{ Params: { id: string } }>("/api/scholarly/glossary/:id", { preHandler: app.authenticate }, async (req, reply) => {
    try { deps.knowledge.archiveGlossaryTerm(acc(req), req.params.id); return { ok: true }; } catch (e) { return sendErr(reply, e); }
  });

  // 3. Bi-Directional Links & Knowledge Graph
  app.post("/api/scholarly/links", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { projectId?: string | null; fromKind: ScholarlyEntityKind; fromId: string; toKind: ScholarlyEntityKind; toId: string; linkType?: ScholarlyLinkType; label?: string; excerpt?: string };
      if (typeof b.fromId !== "string" || typeof b.toId !== "string" ||
          (b.projectId != null && (typeof b.projectId !== "string" || !b.projectId))) throw new Error("invalid_input");
      deps.knowledge.assertProjectLink(acc(req),b.projectId ?? undefined,{...b,linkType:b.linkType ?? "relates"},true);
      return reply.code(201).send({ link: deps.knowledge.createLink(acc(req), b) });
    } catch (e) { return sendErr(reply, e); }
  });
  app.delete<{ Params: { id: string } }>("/api/scholarly/links/:id", { preHandler: app.authenticate }, async (req, reply) => {
    try { deps.knowledge.deleteLink(acc(req), req.params.id); return { ok: true }; } catch (e) { return sendErr(reply, e); }
  });
  app.get<{ Querystring: { kind: ScholarlyEntityKind; id: string } }>("/api/scholarly/backlinks", { preHandler: app.authenticate }, async (req, reply) => {
    try { return deps.knowledge.getBacklinks(acc(req), req.query.kind, req.query.id); } catch (e) { return sendErr(reply, e); }
  });
  app.get<{ Querystring: { projectId?: string } }>("/api/scholarly/knowledge-graph", { preHandler: app.authenticate }, async (req, reply) => {
    try { return deps.knowledge.getKnowledgeGraph(acc(req), req.query.projectId); } catch (e) { return sendErr(reply, e); }
  });

  // 4. Citation Network & Smart Recommendations
  app.get<{ Params: { projectId: string } }>("/api/research-projects/:projectId/citation-network", { preHandler: app.authenticate }, async (req, reply) => {
    try { return deps.knowledge.buildProjectCitationNetwork(acc(req), req.params.projectId); } catch (e) { return sendErr(reply, e); }
  });
  app.post("/api/scholarly/citation-edges", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { projectId?: string | null; citingKey: string; citingTitle: string; citingYear?: number | null; citedKey: string; citedTitle: string; citedYear?: number | null; relationKind?: CitationRelationKind; weight?: number };
      return reply.code(201).send({ edge: deps.knowledge.addCitationEdge(acc(req), b) });
    } catch (e) { return sendErr(reply, e); }
  });
  app.get<{ Params: { projectId: string }; Querystring: { limit?: string } }>("/api/research-projects/:projectId/recommendations", { preHandler: app.authenticate }, async (req, reply) => {
    try { return deps.knowledge.recommendLiterature(acc(req), req.params.projectId, req.query.limit ? Number(req.query.limit) : 10); } catch (e) { return sendErr(reply, e); }
  });

  // 5. Classical Transcriptions, TEI P5 XML & Academic Corpus
  app.get<{ Querystring: { projectId?: string; fileId?: string; limit?: string } }>("/api/scholarly/transcriptions", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      return {
        transcriptions: deps.classicalTei.listTranscriptions(acc(req), {
          includeSourceTitle: true,
          ...(req.query.projectId ? { projectId: req.query.projectId } : {}),
          ...(req.query.fileId ? { fileId: req.query.fileId } : {}),
          ...(req.query.limit ? { limit: Number(req.query.limit) } : {}),
        }),
      };
    } catch (e) { return sendErr(reply, e); }
  });
  app.get<{ Params: { id: string } }>("/api/scholarly/transcriptions/:id", { preHandler: app.authenticate }, async (req, reply) => {
    try { return { transcription: deps.classicalTei.getTranscription(acc(req), req.params.id, {includeSourceTitle: true}) }; } catch (e) { return sendErr(reply, e); }
  });
  app.post("/api/scholarly/transcriptions", { preHandler: app.authenticate, bodyLimit: 1024 * 1024 }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { projectId?: string | null; libraryId?: string | null; fileId?: string | null; sourceId?: string | null; physicalPage?: number | null; title: string; baseText?: string; punctuatedText?: string; collationNotes?: CollationNote[]; layoutDirection?: "vertical" | "horizontal"; status?: "draft" | "proofread" | "verified" };
      return reply.code(201).send({ transcription: deps.classicalTei.createTranscription(acc(req), b) });
    } catch (e) { return sendErr(reply, e); }
  });
  app.patch<{ Params: { id: string } }>("/api/scholarly/transcriptions/:id", { preHandler: app.authenticate, bodyLimit: 1024 * 1024 }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { title?: string; baseText?: string; punctuatedText?: string; collationNotes?: CollationNote[]; layoutDirection?: "vertical" | "horizontal"; status?: "draft" | "proofread" | "verified"; revision: number };
      return { transcription: deps.classicalTei.updateTranscription(acc(req), req.params.id, b) };
    } catch (e) { return sendErr(reply, e); }
  });
  app.post("/api/scholarly/transcriptions/import-tei", { preHandler: app.authenticate, bodyLimit: 1024 * 1024 }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { projectId?: string | null; teiXml: string };
      return reply.code(201).send({ transcription: deps.classicalTei.importTeiXml(acc(req), b) });
    } catch (e) { return sendErr(reply, e); }
  });
  app.delete<{ Params: { id: string } }>("/api/scholarly/transcriptions/:id", { preHandler: app.authenticate }, async (req, reply) => {
    try { deps.classicalTei.archiveTranscription(acc(req), req.params.id); return { ok: true }; } catch (e) { return sendErr(reply, e); }
  });
  app.post("/api/scholarly/corpus/search", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { query?: string; projectId?: string; exact?: boolean; limit?: number };
      return {
        matches: deps.classicalTei.searchAcademicCorpus(acc(req), b.query ?? "", {
          ...(b.projectId ? { projectId: b.projectId } : {}),
          ...(b.exact !== undefined ? { exact: b.exact } : {}),
          ...(b.limit !== undefined ? { limit: b.limit } : {}),
        }),
      };
    } catch (e) { return sendErr(reply, e); }
  });

  // 6. Argument & Counter-Evidence Matrix, Integrity Check, Digital Publication & Deliverable Bundle
  app.get<{ Params: { projectId: string } }>("/api/research-projects/:projectId/arguments", { preHandler: app.authenticate }, async (req, reply) => {
    try { return deps.publication.listArguments(acc(req), req.params.projectId); } catch (e) { return sendErr(reply, e); }
  });
  app.post<{ Params: { projectId: string } }>("/api/research-projects/:projectId/arguments", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { manuscriptId?: string | null; claimText: string; claimKind?: ArgumentClaimKind; status?: ArgumentClaimStatus; supportingEvidenceIds?: string[]; counterEvidenceIds?: string[]; rebuttalNotes?: string; confidenceNote?: string };
      return reply.code(201).send({ claim: deps.publication.createArgument(acc(req), req.params.projectId, b) });
    } catch (e) { return sendErr(reply, e); }
  });
  app.patch<{ Params: { projectId: string; id: string } }>("/api/research-projects/:projectId/arguments/:id", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { claimText?: string; claimKind?: ArgumentClaimKind; status?: ArgumentClaimStatus; supportingEvidenceIds?: string[]; counterEvidenceIds?: string[]; rebuttalNotes?: string; confidenceNote?: string; revision: number };
      return { claim: deps.publication.updateArgument(acc(req), req.params.projectId, req.params.id, b) };
    } catch (e) { return sendErr(reply, e); }
  });
  app.delete<{ Params: { projectId: string; id: string } }>("/api/research-projects/:projectId/arguments/:id", { preHandler: app.authenticate }, async (req, reply) => {
    try { deps.publication.archiveArgument(acc(req), req.params.projectId, req.params.id); return { ok: true }; } catch (e) { return sendErr(reply, e); }
  });
  app.get<{ Params: { projectId: string }; Querystring: { manuscriptId?: string } }>("/api/research-projects/:projectId/integrity-check", { preHandler: app.authenticate }, async (req, reply) => {
    try { return deps.publication.runAcademicIntegrityCheck(acc(req), req.params.projectId, req.query.manuscriptId ?? null); } catch (e) { return sendErr(reply, e); }
  });
  app.get<{ Params: { projectId: string }; Querystring: { manuscriptId?: string } }>("/api/research-projects/:projectId/digital-publication", { preHandler: app.authenticate }, async (req, reply) => {
    try { return deps.publication.buildDigitalPublication(acc(req), req.params.projectId, req.query.manuscriptId ?? null); } catch (e) { return sendErr(reply, e); }
  });
  app.post<{ Params: { projectId: string } }>("/api/research-projects/:projectId/deliverable-bundle", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { manuscriptId?: string | null };
      return deps.publication.buildDeliverableBundle(acc(req), req.params.projectId, b.manuscriptId ?? null);
    } catch (e) { return sendErr(reply, e); }
  });

  // 7. Browser Literature Capture Intake
  app.post("/api/research/browser-capture", { preHandler: app.authenticate, bodyLimit: 512 * 1024 }, async (req, reply) => {
    try {
      const accId = acc(req);
      const b = (req.body ?? {}) as {
        url?: string; title?: string; authors?: string[]; year?: string; doi?: string; isbn?: string;
        abstract?: string; excerpt?: string; rawBibtex?: string; projectId?: string;
      };
      if (b.projectId && req.authAccount) {
        deps.projects.requireActiveProject(req.authAccount, b.projectId);
      }
      let records = b.rawBibtex ? autoParseBibliographyText(b.rawBibtex) : [];
      if (!records.length && !b.title && !b.url && (b.doi || b.isbn) && deps.researchSources) {
        const resolved = await resolveIdentifierToBibliography(accId, b.doi || b.isbn!, deps.researchSources, AbortSignal.timeout(10_000));
        if (resolved) records = [resolved];
      }
      if (!records.length && (b.title || b.url)) {
        records = [{
          dedupKey: `web:${(b.doi || b.url || b.title || "").toLowerCase().slice(0, 120)}`,
          sourceFormat: "url",
          materialType: "other",
          title: (b.title || b.url || "Captured Web Reference").slice(0, 300),
          authors: (b.authors ?? []).slice(0, 30),
          year: b.year ? (String(b.year).match(/\d{4}/)?.[0] ?? null) : null,
          container: null,
          doi: b.doi?.trim() || null,
          isbn: b.isbn?.trim() || null,
          url: b.url?.trim() || null,
          abstract: (b.abstract || b.excerpt || "").slice(0, 4000) || null,
          publisher: null,
          volume: null,
          issue: null,
          pages: null,
          tags: [],
        }];
      }
      if (!records.length) return reply.code(400).send({ error: "invalid_input" });
      const rec = records[0]!;
      let addedSourceId: string | null = null;
      if (b.projectId && req.authAccount) {
        deps.projects.requireActiveProject(req.authAccount, b.projectId);
        const added = deps.projects.addFilelessSource(req.authAccount, b.projectId, {
          bibliography: importedBibliography(rec),
          note: (b.excerpt || rec.abstract || `Browser captured: ${b.url ?? ""}`).slice(0, 1000),
        });
        addedSourceId = added.id;
      }
      return reply.code(201).send({ captured: true, addedSourceId, record: rec });
    } catch (e) { return sendErr(reply, e); }
  });

  // 8. Reusable Research Skills, MCP Client & Deep Research Orchestrator
  app.get<{ Querystring: { onlyEnabled?: string; category?: SkillCategory } }>("/api/research-agent/skills", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      return {
        skills: deps.skillsAndMcp.listSkills(acc(req), {
          onlyEnabled: req.query.onlyEnabled === "true",
          ...(req.query.category ? { category: req.query.category } : {}),
        }),
      };
    } catch (e) { return sendErr(reply, e); }
  });
  app.post("/api/research-agent/skills", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { slug: string; title: string; description?: string; category?: SkillCategory; systemGuidance: string; recommendedTools?: string[]; outputTemplate?: string; enabled?: boolean };
      return reply.code(201).send({ skill: deps.skillsAndMcp.createSkill(acc(req), b) });
    } catch (e) { return sendErr(reply, e); }
  });
  app.delete<{ Params: { id: string } }>("/api/research-agent/skills/:id", { preHandler: app.authenticate }, async (req, reply) => {
    try { deps.skillsAndMcp.archiveSkill(acc(req), req.params.id); return { ok: true }; } catch (e) { return sendErr(reply, e); }
  });
  app.get<{ Params: { slug: string } }>("/api/research-agent/skills/:slug/prompt", { preHandler: app.authenticate }, async (req, reply) => {
    try { return deps.skillsAndMcp.resolveSkillPrompt(acc(req), req.params.slug); } catch (e) { return sendErr(reply, e); }
  });

  app.get("/api/research-agent/mcp-servers", { preHandler: app.authenticate }, async (req, reply) => {
    try { return { servers: deps.skillsAndMcp.listMcpServers(acc(req)) }; } catch (e) { return sendErr(reply, e); }
  });
  app.post("/api/research-agent/mcp-servers", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { name: string; transport: "stdio" | "http"; endpointOrCommand: string; args?: string[]; allowedTools?: string[]; approvalPolicy?: "always_ask" | "read_auto_write_ask"; enabled?: boolean };
      return reply.code(201).send({ server: deps.skillsAndMcp.upsertMcpServer(acc(req), b) });
    } catch (e) { return sendErr(reply, e); }
  });
  app.delete<{ Params: { id: string } }>("/api/research-agent/mcp-servers/:id", { preHandler: app.authenticate }, async (req, reply) => {
    try { deps.skillsAndMcp.deleteMcpServer(acc(req), req.params.id); return { ok: true }; } catch (e) { return sendErr(reply, e); }
  });
  app.post<{ Params: { id: string } }>("/api/research-agent/mcp-servers/:id/discover", { preHandler: app.authenticate }, async (req, reply) => {
    try { return await deps.skillsAndMcp.discoverMcpTools(acc(req), req.params.id); } catch (e) { return sendErr(reply, e); }
  });
  app.post<{ Params: { id: string } }>("/api/research-agent/mcp-servers/:id/call", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { toolName: string; arguments?: Record<string, unknown> };
      return await deps.skillsAndMcp.callMcpTool(acc(req), req.params.id, b.toolName ?? "", b.arguments ?? {});
    } catch (e) { return sendErr(reply, e); }
  });

  app.get<{ Querystring: { projectId?: string; limit?: string; view?: string; cursor?: string } }>("/api/research-agent/deep-research", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const { projectId, limit, view, cursor } = req.query;
      if (projectId !== undefined && typeof projectId !== "string") throw new Error("invalid_query");
      if (view === "history") return deps.deepResearch.taskHistory(acc(req), projectId, cursor);
      if (cursor !== undefined || view !== undefined) throw new Error("invalid_query");
      return { runs: await deps.deepResearch.listRuns(acc(req), projectId, limit ? Number(limit) : 30) };
    } catch (e) { return sendErr(reply, e); }
  });
  app.get<{ Params: { id: string } }>("/api/research-agent/deep-research/:id", { preHandler: app.authenticate }, async (req, reply) => {
    try { return { run: await deps.deepResearch.getRun(acc(req), req.params.id) }; } catch (e) { return sendErr(reply, e); }
  });
  app.post("/api/research-agent/deep-research", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { projectId?: string | null; topic: string; researchQuestion: string; useExternalDatabases?: boolean; sourceKeys?: string[]; budgetCapUsd?: number; background?: boolean };
      if (b.background === true && req.authPrincipal) {
        return reply.code(202).send({ run: deps.deepResearch.enqueueApproved(acc(req), req.authPrincipal.authRevision, b) });
      }
      return reply.code(201).send({ run: await deps.deepResearch.runDeepResearch(acc(req), b) });
    } catch (e) { return sendErr(reply, e); }
  });
  app.post<{ Params: { id: string } }>("/api/research-agent/deep-research/:id/control", { preHandler: app.authenticate }, async (req, reply) => {
    try {
      const b = (req.body ?? {}) as { action: "pause" | "resume" | "cancel" };
      return { run: deps.deepResearch.controlRun(acc(req), req.params.id, b.action) };
    } catch (e) { return sendErr(reply, e); }
  });
}
