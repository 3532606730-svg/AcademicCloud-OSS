import type { FastifyInstance, FastifyReply } from "fastify";
import { librarySearchFilterProperties } from "../library/http.js";
import { LIBRARY_HOLDING_SORTS } from "../library/holding-sort.js";
import { LibraryError } from "../library/library-service.js";
import { SEARCH_QUERY_MAX_LENGTH, SearchInputError } from "../library/search.js";
import { WorkspaceError } from "./model.js";
import type { SavedLibraryViewInput, SavedLibraryViews } from "./saved-library-views.js";

const root = "/api/workspace/saved-library-views";
const id = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" } as const;
const params = { type: "object", additionalProperties: false, required: ["id"], properties: { id } } as const;
const revision = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 } as const;
const definition = {
  type: "object", additionalProperties: false, required: ["version", "query", "filters", "sort"],
  properties: {
    version: { const: 1 },
    query: { type: "string", maxLength: SEARCH_QUERY_MAX_LENGTH },
    filters: { type: "object", additionalProperties: false, properties: librarySearchFilterProperties },
    sort: { enum: ["relevance", ...LIBRARY_HOLDING_SORTS] },
  },
} as const;

function respond(reply: FastifyReply, work: () => unknown) {
  reply.header("cache-control", "private, no-store");
  try { return work(); }
  catch (error) {
    if (error instanceof SearchInputError) return reply.code(400).send({ error: error.code === "invalid_cursor" ? "invalid_cursor" : "invalid_input" });
    if (error instanceof LibraryError && (error.code === "not_found" || error.code === "authorization_denied")) return reply.code(404).send({ error: "not_found" });
    if (!(error instanceof WorkspaceError)) throw error;
    return reply.code(error.code === "not_found" ? 404 : error.code === "invalid_input" ? 400 : 409).send({ error: error.code });
  }
}

export async function registerSavedLibraryViewsHttp(app: FastifyInstance, service: SavedLibraryViews): Promise<void> {
  app.get<{ Querystring: { includeArchived?: boolean } }>(root, {
    preHandler: app.authenticate,
    schema: { querystring: { type: "object", additionalProperties: false, properties: { includeArchived: { type: "boolean" } } } },
  }, (request, reply) => respond(reply, () => ({ views: service.list(request.authAccount!.id, request.query.includeArchived === true) })));

  app.put<{ Params: { id: string }; Body: SavedLibraryViewInput }>(`${root}/:id`, {
    preHandler: app.authenticate, bodyLimit: 8192,
    schema: { params, body: { type: "object", additionalProperties: false, required: ["name", "libraryId", "definition", "position", "revision"],
      properties: { name: { type: "string", minLength: 1, maxLength: 120 }, libraryId: id, definition,
        position: { type: "integer", minimum: 0, maximum: 1000000 }, revision: { ...revision, minimum: 0 } } } },
  }, (request, reply) => respond(reply, () => ({ view: service.save(request.authAccount!.id, request.params.id, request.body) })));

  app.patch<{ Params: { id: string }; Body: { revision: number; archived: boolean } }>(`${root}/:id/archive`, {
    preHandler: app.authenticate, bodyLimit: 1024,
    schema: { params, body: { type: "object", additionalProperties: false, required: ["revision", "archived"],
      properties: { revision, archived: { type: "boolean" } } } },
  }, (request, reply) => respond(reply, () => ({ view: service.archive(request.authAccount!.id, request.params.id, request.body.revision, request.body.archived) })));

  app.get<{ Params: { id: string }; Querystring: { revision: number; limit?: number; cursor?: string } }>(`${root}/:id/results`, {
    preHandler: app.authenticate,
    schema: { params, querystring: { type: "object", additionalProperties: false, required: ["revision"],
      properties: { revision, limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: { type: "string", minLength: 1, maxLength: 8000 } } } },
  }, (request, reply) => respond(reply, () => service.execute(request.authAccount!.id, request.params.id,
    request.query.revision, request.query.limit ?? 50, request.query.cursor ?? null)));
}
