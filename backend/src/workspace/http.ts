import type { DriveService } from "../drive/drive-service.js";
import { DriveError } from "../drive/drive-service.js";
import { LibraryError } from "../library/library-service.js";
import type { WorkspaceResource } from "./model.js";
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { WorkspaceError, type ReadingState, type ReaderProgress } from "./model.js";
import type { CreateHighlight, CreatePageNote, UpdateHighlight, UpdatePageNote, WorkspaceService } from "./service.js";

const id = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" } as const;
const clientMutationId = { type: "string", pattern: "^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$" } as const;
// A type union preserves an empty string for pattern validation; anyOf with a
// null branch lets Ajv coerce it to null and silently turn a bad move into root.
const optionalParentId = { type: ["string", "null"], pattern: id.pattern } as const;
const revision = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 1 } as const;
const noteText = { body: { type: "string", minLength: 1, maxLength: 20_000 }, locator: { anyOf: [{ type: "null" }, { type: "string", minLength: 1, maxLength: 200 }] } } as const;
const params = { type: "object", additionalProperties: false, required: ["id"], properties: { id } } as const;
const physicalPage = { type: "integer", minimum: 1, maximum: 1_000_000 } as const;
const color = { enum: ["yellow", "green", "blue", "pink"] } as const;
const rect = { type: "object", additionalProperties: false, required: ["x", "y", "width", "height"], properties: {
  x: { type: "number", minimum: 0, maximum: 1 }, y: { type: "number", minimum: 0, maximum: 1 },
  width: { type: "number", exclusiveMinimum: 0, maximum: 1 }, height: { type: "number", exclusiveMinimum: 0, maximum: 1 },
} } as const;
const pageProperties = { beforeId: id, limit: { type: "integer", minimum: 1, maximum: 100 } } as const;
function account(request: FastifyRequest): string {
  if (!request.authAccount) throw new Error("workspace requires authentication");
  return request.authAccount.id;
}
function workspaceError(reply: FastifyReply, error: unknown) {
  if (!(error instanceof WorkspaceError)) throw error;
  return reply.code(error.code === "not_found" ? 404 : error.code === "invalid_input" ? 400 : 409).send({ error: error.code });
}
function result(reply: FastifyReply, work: () => unknown) {
  try { return work(); } catch (error) { return workspaceError(reply,error); }
}
type PageQuery = { beforeId?: string; limit?: number };
type CheckOriginal = (accountId: string, resource: WorkspaceResource) => ReturnType<DriveService["createDownload"]>;
export async function registerRecentFilesHttp(app: FastifyInstance, service: WorkspaceService, checkOriginal?: CheckOriginal): Promise<void> {
  app.get<{ Querystring: PageQuery }>("/api/workspace/recent", {
    preHandler: app.authenticate, schema: { querystring: { type: "object", additionalProperties: false, properties: pageProperties } },
  }, (request, reply) => result(reply, () => service.recent(account(request), request.query.beforeId, request.query.limit)));
  app.get<{ Params: { id: string } }>("/api/workspace/resources/:id", { preHandler: app.authenticate, schema: { params } },
    async (request, reply) => {
      const check = request.headers["x-ac-reader-check"];
      const accountId = account(request);
      if (!checkOriginal || (check !== "source" && check !== "metadata")) return result(reply, () => service.resource(accountId,request.params.id));
      reply.header("cache-control","private, no-store");
      try {
        const metadata = service.resource(accountId,request.params.id);
        if (check === "metadata" || metadata.resource.mediaType !== "application/pdf") return {...metadata,readerAccountId:accountId};
        const original = await checkOriginal(accountId,metadata.resource);
        // Storage verification is asynchronous. Resolve membership and generation again before returning any private fields.
        const current = service.resource(accountId,request.params.id);
        if (current.resource.sourceId !== original.source.sourceId || current.resource.libraryId !== metadata.resource.libraryId
          || original.source.resourceId !== current.resource.resourceId) throw new WorkspaceError("concurrent_change");
        return {...current,readerAccountId:accountId,readerOriginal:{source:original.source,checksum:original.checksum,
          sizeBytes:original.sizeBytes,expiresAt:original.expiresAt}};
      } catch (error) {
        if (error instanceof WorkspaceError) return workspaceError(reply,error);
        if (error instanceof LibraryError) return reply.code(404).send({error:"not_found"});
        if (error instanceof DriveError) return reply.code(error.code === "storage_unavailable" ? 503 : error.code === "not_found" ? 404 : 409)
          .send({error:error.code === "storage_unavailable" ? "source_unavailable" : "source_changed_or_unavailable"});
        throw error;
      }
    });
}

/** Account-owned collection metadata and membership, shared with Drive. */
export async function registerCollectionHttp(app: FastifyInstance, service: WorkspaceService): Promise<void> {
  app.get("/api/workspace/collections", { preHandler: app.authenticate }, (request, reply) =>
    result(reply, () => ({ collections: service.collections(account(request)) })));
  app.post<{ Body: { name: string; parentId?: string | null } }>("/api/workspace/collections", {
    preHandler: app.authenticate, schema: { body: { type: "object", additionalProperties: false, required: ["name"], properties: { name: { type: "string", minLength: 1, maxLength: 120 }, parentId: optionalParentId } } },
  }, (request, reply) => result(reply, () => ({ collection: service.createCollection(account(request), request.body.name, request.body.parentId) })));
  app.patch<{ Params: { id: string }; Body: { name: string; archived: boolean; revision: number; parentId?: string | null } }>("/api/workspace/collections/:id", {
    preHandler: app.authenticate, schema: { params, body: { type: "object", additionalProperties: false, required: ["name", "archived", "revision"], properties: {
      name: { type: "string", minLength: 1, maxLength: 120 }, archived: { type: "boolean" }, revision, parentId: optionalParentId,
    } } },
  }, (request, reply) => result(reply, () => ({ collection: service.updateCollection(account(request), request.params.id, request.body) })));
  app.get<{ Params: { id: string }; Querystring: PageQuery }>("/api/workspace/collections/:id/items", {
    preHandler: app.authenticate, schema: { params, querystring: { type: "object", additionalProperties: false, properties: pageProperties } },
  }, (request, reply) => result(reply, () => service.collectionItems(account(request), request.params.id, request.query.beforeId, request.query.limit)));
  app.put<{ Params: { id: string; resourceId: string }; Body: { included: boolean; revision: number } }>("/api/workspace/collections/:id/items/:resourceId", {
    preHandler: app.authenticate, schema: {
      params: { type: "object", additionalProperties: false, required: ["id", "resourceId"], properties: { id, resourceId: id } },
      body: { type: "object", additionalProperties: false, required: ["included", "revision"], properties: { included: { type: "boolean" }, revision } },
    },
  }, (request, reply) => result(reply, () => {
    return { collection: service.setCollectionItem(account(request), request.params.id, request.params.resourceId, request.body.included, request.body.revision) };
  }));
}

export async function registerPrivateTagsHttp(app: FastifyInstance, service: WorkspaceService): Promise<void> {
  app.get("/api/workspace/tags", { preHandler: app.authenticate }, (request, reply) =>
    result(reply, () => ({ tags: service.tags(account(request)) })));
  app.post<{ Body: { name: string } }>("/api/workspace/tags", {
    preHandler: app.authenticate, schema: { body: { type: "object", additionalProperties: false, required: ["name"], properties: { name: { type: "string", minLength: 1, maxLength: 120 } } } },
  }, (request, reply) => result(reply, () => ({ tag: service.createTag(account(request), request.body.name) })));
  app.patch<{ Params: { id: string }; Body: { name: string; archived: boolean; revision: number } }>("/api/workspace/tags/:id", {
    preHandler: app.authenticate, schema: { params, body: { type: "object", additionalProperties: false, required: ["name", "archived", "revision"], properties: {
      name: { type: "string", minLength: 1, maxLength: 120 }, archived: { type: "boolean" }, revision,
    } } },
  }, (request, reply) => result(reply, () => ({ tag: service.updateTag(account(request), request.params.id, request.body) })));
  app.get<{ Params: { id: string }; Querystring: PageQuery }>("/api/workspace/tags/:id/items", {
    preHandler: app.authenticate, schema: { params, querystring: { type: "object", additionalProperties: false, properties: pageProperties } },
  }, (request, reply) => result(reply, () => service.tagItems(account(request), request.params.id, request.query.beforeId, request.query.limit)));
  app.put<{ Params: { id: string; resourceId: string }; Body: { included: boolean; revision: number } }>("/api/workspace/tags/:id/items/:resourceId", {
    preHandler: app.authenticate, schema: {
      params: { type: "object", additionalProperties: false, required: ["id", "resourceId"], properties: { id, resourceId: id } },
      body: { type: "object", additionalProperties: false, required: ["included", "revision"], properties: { included: { type: "boolean" }, revision } },
    },
  }, (request, reply) => result(reply, () => ({ tag: service.setTagItem(account(request), request.params.id, request.params.resourceId, request.body.included, request.body.revision) })));
}

export async function registerWorkspaceHttp(app: FastifyInstance, service: WorkspaceService): Promise<void> {
  await registerRecentFilesHttp(app, service);
  app.get<{ Params: { id: string } }>("/api/workspace/resources/:id/progress", { preHandler: app.authenticate, schema: { params } },
    (request, reply) => result(reply, () => service.progress(account(request), request.params.id)));
  app.put<{ Params: { id: string }; Body: Pick<ReaderProgress, "sourceId" | "physicalPage" | "revision"> }>("/api/workspace/resources/:id/progress", {
    preHandler: app.authenticate, schema: { params, body: { type: "object", additionalProperties: false,
      required: ["sourceId", "physicalPage", "revision"], properties: { sourceId: id, physicalPage, revision } } },
  }, (request, reply) => result(reply, () => ({ progress: service.saveProgress(account(request), request.params.id, request.body) })));
  app.get<{ Querystring: PageQuery & { resourceId: string; sourceId: string; deleted?: boolean; expectedAccountId?: string } }>("/api/workspace/highlights", {
    preHandler: app.authenticate, schema: { querystring: { type: "object", additionalProperties: false, required: ["resourceId", "sourceId"],
      properties: { ...pageProperties, resourceId: id, sourceId: id, deleted: { type: "boolean" }, expectedAccountId: id } } },
  }, (request, reply) => result(reply, () => service.highlights(account(request), request.query)));
  app.get<{ Params: { id: string } }>("/api/workspace/highlights/:id", { preHandler: app.authenticate, schema: { params } },
    (request, reply) => result(reply, () => ({ highlight: service.highlight(account(request), request.params.id) })));
  app.post<{ Body: CreateHighlight }>("/api/workspace/highlights", {
    preHandler: app.authenticate, bodyLimit: 96 * 1024, schema: { body: { type: "object", additionalProperties: false,
      required: ["resourceId", "sourceId", "physicalPage", "text", "rects", "color"], properties: {
        resourceId: id, sourceId: id, physicalPage, text: { type: "string", minLength: 1, maxLength: 10_000 },
        rects: { type: "array", minItems: 1, maxItems: 100, items: rect }, color, clientMutationId, expectedAccountId: id,
      } } },
  }, (request, reply) => result(reply, () => ({ highlight: service.createHighlight(account(request), request.body) })));
  app.patch<{ Params: { id: string }; Body: UpdateHighlight }>("/api/workspace/highlights/:id", {
    preHandler: app.authenticate, schema: { params, body: { type: "object", additionalProperties: false,
      required: ["revision", "color", "deleted"], properties: { revision, color, deleted: { type: "boolean" }, expectedAccountId: id } } },
  }, (request, reply) => result(reply, () => ({ highlight: service.updateHighlight(account(request), request.params.id, request.body) })));
  await registerCollectionHttp(app, service);
  await registerPrivateTagsHttp(app, service);
  app.put<{ Params: { id: string }; Body: Pick<ReadingState, "status" | "important" | "toCite" | "revision"> }>("/api/workspace/resources/:id/reading", {
    preHandler: app.authenticate, schema: { params, body: { type: "object", additionalProperties: false, required: ["status", "important", "toCite", "revision"], properties: {
      status: { enum: [null, "queued", "reading", "finished"] }, important: { type: "boolean" }, toCite: { type: "boolean" }, revision,
    } } },
  }, (request, reply) => result(reply, () => ({ reading: service.saveReading(account(request), request.params.id, request.body) })));
  app.get<{ Querystring: PageQuery }>("/api/workspace/reading", {
    preHandler: app.authenticate, schema: { querystring: { type: "object", additionalProperties: false, properties: pageProperties } },
  }, (request, reply) => result(reply, () => service.reading(account(request), request.query.beforeId, request.query.limit)));
  app.get<{ Querystring: PageQuery & { resourceId?: string; deleted?: boolean } }>("/api/workspace/notes", {
    preHandler: app.authenticate, schema: { querystring: { type: "object", additionalProperties: false, properties: { ...pageProperties, resourceId: id, deleted: { type: "boolean" } } } },
  }, (request, reply) => result(reply, () => service.notes(account(request), request.query)));
  app.post<{ Body: CreatePageNote }>("/api/workspace/notes", {
    preHandler: app.authenticate, bodyLimit: 96 * 1024, schema: { body: { type: "object", additionalProperties: false, required: ["resourceId", "sourceId", "physicalPage", "locator", "body"], properties: {
      resourceId: id, sourceId: id, physicalPage, ...noteText, expectedAccountId: id,
      clientMutationId,
    } } },
  }, (request, reply) => result(reply, () => ({ note: service.createNote(account(request), request.body) })));
  app.patch<{ Params: { id: string }; Body: UpdatePageNote }>("/api/workspace/notes/:id", {
    preHandler: app.authenticate, bodyLimit: 96 * 1024, schema: { params, body: { type: "object", additionalProperties: false, required: ["body", "locator", "revision", "deleted"], properties: {
      ...noteText, revision, deleted: { type: "boolean" }, expectedAccountId: id, expectedSourceId: id,
    } } },
  }, (request, reply) => result(reply, () => ({ note: service.updateNote(account(request), request.params.id, request.body) })));
  app.get<{ Params: { id: string } }>("/api/workspace/notes/:id", { preHandler: app.authenticate, schema: { params } },
    (request, reply) => result(reply, () => service.note(account(request), request.params.id)));
  app.get("/api/workspace/export", { preHandler: app.authenticate }, (request, reply) => {
    reply.header("content-type", "application/x-ndjson; charset=utf-8");
    reply.header("content-disposition", 'attachment; filename="academiccloud-personal-workspace.ndjson"');
    return reply.send(Readable.from(service.exportLines(account(request))));
  });
}
