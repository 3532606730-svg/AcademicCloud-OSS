import { requireJson } from "../platform/http-request.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import { SHARED_READER_LIMITS, type SharedReaderPassagesInput, type SharedReaderTextSource } from "./shared-reader-text-model.js";
import { SharedReaderTextError, type SharedReaderTextService } from "./shared-reader-text-service.js";

const id = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$", maxLength: 128 } as const;
const page = { type: "integer", minimum: 1, maximum: SHARED_READER_LIMITS.maxPages } as const;
const source = { resourceId: id, sourceId: id };
const failure = (error: unknown, reply: FastifyReply) => {
  if (error instanceof SharedReaderTextError) return reply.code(error.code === "not_found" ? 404 : 400).send({ error: error.code });
  throw error;
};

/** Read-only current-source Reader access. This module has no connection to an OCR execution port. */
export async function registerSharedReaderTextHttp(app: FastifyInstance, service: SharedReaderTextService): Promise<void> {
  app.get<{ Querystring: SharedReaderTextSource & { page: number } }>("/api/reader/shared-text", { preHandler: app.authenticate,
    schema: { querystring: { type: "object", additionalProperties: false, required: ["resourceId", "sourceId", "page"], properties: { ...source, page } } },
  }, async (request, reply) => {
    if (!request.authAccount) return reply.code(404).send({ error: "not_found" });
    try { return service.page(request.authAccount.id, request.query); } catch (error) { return failure(error, reply); }
  });
  app.post<{ Body: SharedReaderPassagesInput }>("/api/reader/shared-text/passages", { preHandler: app.authenticate,
    preValidation: requireJson, bodyLimit: 16 * 1024,
    schema: { querystring: { type: "object", additionalProperties: false, properties: {} }, body: { type: "object", additionalProperties: false,
      required: ["resourceId", "sourceId", "question"], properties: { ...source,
        question: { type: "string", minLength: 1 }, excludePages: { type: "array", maxItems: SHARED_READER_LIMITS.excludedPages, uniqueItems: true, items: page } } } },
  }, async (request, reply) => {
    if (!request.authAccount) return reply.code(404).send({ error: "not_found" });
    try { return service.passages(request.authAccount.id, request.body); } catch (error) { return failure(error, reply); }
  });
}
