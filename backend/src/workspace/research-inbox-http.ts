import type { FastifyInstance, FastifyReply } from "fastify";
import { DriveError } from "../drive/drive-service.js";
import { LibraryError } from "../library/library-service.js";
import { ManuscriptError } from "../manuscripts/validation.js";
import { WorkspaceError } from "./model.js";
import type { InboxUpdate, ResearchInbox, ResolveInboxUpload } from "./research-inbox.js";

const root = "/api/workspace/research-inbox";
const id = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" } as const;
const params = { type: "object", additionalProperties: false, required: ["id"], properties: { id } } as const;
const revision = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 } as const;

function respond(reply: FastifyReply, work: () => unknown) {
  reply.header("cache-control", "private, no-store");
  try { return work(); }
  catch (error) {
    if (!(error instanceof WorkspaceError || error instanceof ManuscriptError || error instanceof LibraryError || error instanceof DriveError)) throw error;
    const code = error.code === "authorization_denied" ? "not_found" : error.code;
    const status = code === "not_found" ? 404 : code === "invalid_input" ? 400 : 409;
    return reply.code(status).send({ error: code });
  }
}

export async function registerResearchInboxHttp(app: FastifyInstance, inbox: ResearchInbox): Promise<void> {
  app.get<{ Querystring: { beforeId?: string; limit?: number } }>(root, {
    preHandler: app.authenticate,
    schema: { querystring: { type: "object", additionalProperties: false,
      properties: { beforeId: id, limit: { type: "integer", minimum: 1, maximum: 50 } } } },
  }, (request, reply) => respond(reply, () => inbox.list(request.authAccount!, request.query.beforeId, request.query.limit ?? 20)));

  app.post<{ Body: { libraryId: string; fileId: string } }>(root, {
    preHandler: app.authenticate, bodyLimit: 1024,
    schema: { body: { type: "object", additionalProperties: false, required: ["libraryId", "fileId"], properties: { libraryId: id, fileId: id } } },
  }, (request, reply) => respond(reply, () => ({ item: inbox.capture(request.authAccount!, request.body.libraryId, request.body.fileId) })));

  app.get<{ Params: { id: string } }>(`${root}/:id/duplicates`, {
    preHandler: app.authenticate, schema: { params },
  }, (request, reply) => respond(reply, () => inbox.findDuplicates(request.authAccount!, request.params.id)));

  app.patch<{ Params: { id: string }; Body: InboxUpdate }>(`${root}/:id`, {
    preHandler: app.authenticate, bodyLimit: 1024,
    schema: { params, body: { type: "object", additionalProperties: false, required: ["state", "revision"], properties: {
      state: { enum: ["pending", "project", "archived", "discarded"] }, projectId: id,
      revision,
    } } },
  }, (request, reply) => respond(reply, () => ({ item: inbox.triage(request.authAccount!, request.params.id, request.body) })));

  app.post<{ Params: { id: string }; Body: ResolveInboxUpload }>(`${root}/:id/resolve-upload`, {
    preHandler: app.authenticate, bodyLimit: 2048,
    schema: { params, body: { type: "object", oneOf: [
      { type: "object", additionalProperties: false, required: ["choice", "revision"],
        properties: { choice: { const: "new_record" }, revision } },
      { type: "object", additionalProperties: false, required: ["choice", "revision", "target"],
        properties: { choice: { const: "existing_record" }, revision,
          target: { type: "object", additionalProperties: false, required: ["libraryId", "fileId", "sourceId"],
            properties: { libraryId: id, fileId: id, sourceId: id } } } },
    ] } },
  }, (request, reply) => respond(reply, () => ({ item: inbox.resolveUpload(request.authAccount!, request.params.id, request.body) })));
}
