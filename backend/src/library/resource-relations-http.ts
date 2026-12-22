import { requireJson } from "../platform/http-request.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { LibraryError } from "./library-service.js";
import { PROVENANCE_CONFIDENCE_STATES, RESOURCE_RELATION_KINDS, type LibraryResourceRelationService, type ProvenanceReviewInput,
  type ResourceRelationCreate, type ResourceRelationUpdate } from "./resource-relations.js";

const id = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$", minLength: 1, maxLength: 128 } as const;
const empty = { type: "object", additionalProperties: false, properties: {} } as const;
interface Params { libraryId: string; fileId: string }
const params = { type: "object", additionalProperties: false, required: ["libraryId", "fileId"], properties: { libraryId: id, fileId: id } } as const;
function actor(request: FastifyRequest) { if (!request.authAccount) throw new LibraryError("not_found"); return request.authAccount; }
function sendError(reply: FastifyReply, error: unknown) {
  if (!(error instanceof LibraryError)) throw error;
  return reply.code(error.code === "invalid_input" ? 400 : ["concurrent_change", "conflict", "invalid_state"].includes(error.code) ? 409 : 404)
    .send({ error: error.code === "authorization_denied" ? "not_found" : error.code });
}

export async function registerLibraryResourceRelationsHttp(app: FastifyInstance, service: LibraryResourceRelationService): Promise<void> {
  app.get<{Params:{libraryId:string;contributionId:string}}>("/api/libraries/:libraryId/contributions/:contributionId/evidence", {
    preHandler:app.authenticate, schema:{querystring:empty,params:{type:"object",additionalProperties:false,
      required:["libraryId","contributionId"],properties:{libraryId:id,contributionId:id}}},
  },async (request,reply)=>{
    reply.header("cache-control","private, no-store");
    try {return service.contributionEvidence(actor(request),request.params.libraryId,request.params.contributionId);}
    catch(error){return sendError(reply,error);}
  });
  const sourceReview = "/api/libraries/:libraryId/holdings/:fileId/provenance";
  app.get<{ Params: Params }>(sourceReview, {
    preHandler: app.authenticate, schema: { params, querystring: empty },
  }, async (request, reply) => {
    try { return service.provenance(actor(request), request.params.libraryId, request.params.fileId); }
    catch (error) { return sendError(reply, error); }
  });
  app.put<{ Params: Params; Body: ProvenanceReviewInput }>(sourceReview, {
    preHandler: app.authenticate, preValidation: requireJson, bodyLimit: 8 * 1024,
    schema: { params, querystring: empty, body: { type: "object", additionalProperties: false,
      required: ["sourceId", "confidence", "editionLabel", "sourceNote", "revision"],
      properties: { sourceId: id, confidence: { enum: PROVENANCE_CONFIDENCE_STATES }, editionLabel: { type: "string", maxLength: 240 },
        sourceNote: { type: "string", maxLength: 1000 }, revision: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 1 } } } },
  }, async (request, reply) => {
    try { return { review: service.reviewProvenance(actor(request), request.params.libraryId, request.params.fileId, request.body) }; }
    catch (error) { return sendError(reply, error); }
  });
  const root = "/api/libraries/:libraryId/holdings/:fileId/relations";
  app.get<{ Params: Params; Querystring: { includeDetached?: boolean; beforeId?: string; limit?: number } }>(root, {
    preHandler: app.authenticate, preValidation: async (request, reply) => { if (request.body !== undefined) await reply.code(400).send({ error: "invalid_request" }); },
    schema: { params, querystring: { type: "object", additionalProperties: false, properties: { includeDetached: { type: "boolean" }, beforeId: id, limit: { type: "integer", minimum: 1, maximum: 100 } } } },
  }, async (request, reply) => { try { return service.list(actor(request), request.params.libraryId, request.params.fileId, request.query); } catch (error) { return sendError(reply, error); } });
  app.post<{ Params: Params; Body: ResourceRelationCreate }>(root, {
    preHandler: app.authenticate, preValidation: requireJson, bodyLimit: 8 * 1024,
    schema: { params, querystring: empty, body: { type: "object", additionalProperties: false, required: ["parentSourceId", "childFileId", "childSourceId", "kind"],
      properties: { parentSourceId: id, childFileId: id, childSourceId: id, kind: { enum: RESOURCE_RELATION_KINDS } } } },
  }, async (request, reply) => { try { return { relation: service.create(actor(request), request.params.libraryId, request.params.fileId, request.body) }; } catch (error) { return sendError(reply, error); } });
  app.patch<{ Params: Params & { relationId: string }; Body: ResourceRelationUpdate }>(`${root}/:relationId`, {
    preHandler: app.authenticate, preValidation: requireJson, bodyLimit: 8 * 1024,
    schema: { params: { ...params, required: ["libraryId", "fileId", "relationId"], properties: { ...params.properties, relationId: id } }, querystring: empty,
      body: { type: "object", additionalProperties: false, required: ["parentSourceId", "childSourceId", "revision"], anyOf: [{ required: ["kind"] }, { required: ["detached"] }],
        properties: { parentSourceId: id, childSourceId: id, revision: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, kind: { enum: RESOURCE_RELATION_KINDS }, detached: { type: "boolean" } } } },
  }, async (request, reply) => { try { return { relation: service.update(actor(request), request.params.libraryId, request.params.fileId, request.params.relationId, request.body) }; } catch (error) { return sendError(reply, error); } });
}
