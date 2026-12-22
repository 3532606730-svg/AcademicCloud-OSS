import type { FastifyInstance } from "fastify";
import type { Persistence } from "../persistence/contracts.js";
import { ResearchProjectScopeError, type ResearchProjectScope } from "./project-scope.js";
import type { SqliteDocumentTextRepository } from "../persistence/sqlite/document-text-repository.js";
import { TEXT_LIMITS } from "../retrieval/document-text-model.js";

/** Authenticate locators and indexed shared pages against the current account and source generation. */
export async function registerResearchAgentContextHttp(app: FastifyInstance, persistence: Persistence,
  scope: () => Promise<ResearchProjectScope>, text?: SqliteDocumentTextRepository): Promise<void> {
  const id = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" } as const;
  app.get<{ Querystring: { resourceId: string; sourceId: string; coverage?: "1" } }>("/api/research-agent/context/source", {
    preHandler: app.authenticate,
    schema: { querystring: { type: "object", additionalProperties: false, required: ["resourceId", "sourceId"],
      properties: { resourceId: id, sourceId: id, coverage: {type:"string",const:"1"} } } },
  }, async (request, reply) => {
    void reply.header("cache-control", "private, no-store");
    const principal = request.authPrincipal;
    if (!principal) return reply.code(401).send({ error: "unauthenticated" });
    try {
      const resolver = await scope();
      const {resourceId, sourceId, coverage} = request.query;
      return persistence.runInTransaction(() => {
        const current = resolver.resolveContextSource(principal,resourceId,sourceId);
        if (coverage !== "1" || current.libraryId === null || !text) return current;
        return {...current, coverage:text.sharedPageCoverage(resourceId,sourceId)};
      });
    } catch (error) {
      if (!(error instanceof ResearchProjectScopeError)) throw error;
      const status = error.code === "invalid_input" ? 400 : error.code === "not_found_or_forbidden" ? 404 : 409;
      return reply.code(status).send({ error: error.code });
    }
  });
  if (text) app.get<{Querystring:{resourceId:string;sourceId:string;page:number}}>("/api/research-agent/context/page", {
    preHandler:app.authenticate, schema:{querystring:{type:"object",additionalProperties:false,required:["resourceId","sourceId","page"],
      properties:{resourceId:id,sourceId:id,page:{type:"integer",minimum:1,maximum:TEXT_LIMITS.maxPages}}}},
  }, async (request,reply) => {
    void reply.header("cache-control","private, no-store");
    const principal = request.authPrincipal;
    if (!principal) return reply.code(401).send({error:"unauthenticated"});
    const resolver = await scope();
    const {resourceId,sourceId,page} = request.query;
    try {
      return persistence.runInTransaction(() => {
        const current = resolver.resolveContextSource(principal,resourceId,sourceId);
        if (current.libraryId === null) throw new ResearchProjectScopeError("not_found_or_forbidden");
        const indexed = text.researchPage(current.libraryId,resourceId,sourceId,page);
        const title = resolver.resourceTitles(principal,[resourceId]).get(resourceId);
        return {...current,...(title && {title}),page:indexed?.text.trim() ? indexed : null};
      });
    } catch (error) {
      if (!(error instanceof ResearchProjectScopeError)) throw error;
      return reply.code(error.code === "source_changed" ? 409 : 404).send({error:error.code});
    }
  });
}
