import { requireJson } from "../platform/http-request.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { secureSecretEquals } from "../compute/github-actions-dispatcher.js";
import { OCR_LIMITS, TEXT_LIMITS, type OcrEngine, type OcrPage } from "./document-text-model.js";
import { DocumentTextError, type DocumentTextService } from "./document-text-service.js";

const idSchema = { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_-]+$" } as const;
const workerIdSchema = { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_.-]+$" } as const;
const params = { type: "object", required: ["id"], additionalProperties: false, properties: { id: idSchema } } as const;
const attempt = { attemptId: idSchema, workerId: workerIdSchema } as const;
const emptyQuery = { type: "object", additionalProperties: false, properties: {} } as const;
const STATUS: Record<DocumentTextError["code"], number> = { invalid_input: 400, invalid_pages: 400, incomplete_pages: 409, extraction_lease_lost: 409 };

interface AttemptBody { attemptId: string; workerId: string }
type Params = { Params: { id: string } };


/** Local Pull worker routes for native-text extraction (ADR-059 §5); every call needs the bootstrap secret. */
export async function registerDocumentTextHttp(app: FastifyInstance, service: DocumentTextService, options: { bootstrapSecret: string | null }): Promise<void> {
  const authorized = (request: FastifyRequest) => secureSecretEquals(options.bootstrapSecret, request.headers.authorization?.match(/^Bearer\s+(.+)$/u)?.[1]);
  const run = async (request: FastifyRequest, reply: FastifyReply, work: () => unknown) => {
    if (!authorized(request)) return reply.code(401).send({ error: "unauthorized" });
    try { return await work(); } catch (error) {
      if (error instanceof DocumentTextError) return reply.code(STATUS[error.code]).send({ error: error.code });
      if (error instanceof Error && error.message === "source_unavailable") return reply.code(503).send({ error: "source_unavailable" });
      request.log.error({ event: "document_text.request_failed", errorType: error instanceof Error ? error.name : typeof error }, "document text request failed");
      return reply.code(500).send({ error: "internal_error" });
    }
  };
  const body = (extra: Record<string, unknown> = {}, required: string[] = []) => ({
    type: "object", additionalProperties: false, required: ["attemptId", "workerId", ...required], properties: { ...attempt, ...extra },
  });

  app.post<{ Body: { workerId: string } }>("/api/internal/compute/text/pull", {
    preValidation: requireJson, bodyLimit: 4 * 1024,
    schema: { querystring: emptyQuery, body: { type: "object", additionalProperties: false, required: ["workerId"], properties: { workerId: workerIdSchema } } },
  }, async (request, reply) => run(request, reply, async () => (await service.pull(request.body.workerId,request.headers["x-academiccloud-text-windows"] === "1")) ?? reply.code(204).send()));

  // ADR-062: shared machine OCR; only a worker whose switch is on pulls it, and the native routes are unchanged.
  app.post<{ Body: { workerId: string } }>("/api/internal/compute/text/ocr/pull", {
    preValidation: requireJson, bodyLimit: 4 * 1024,
    schema: { querystring: emptyQuery, body: { type: "object", additionalProperties: false, required: ["workerId"], properties: { workerId: workerIdSchema } } },
  }, async (request, reply) => run(request, reply, async () => (await service.pullOcr(request.body.workerId,request.headers["x-academiccloud-text-windows"] === "1")) ?? reply.code(204).send()));

  const engineField = { type: "string", minLength: 1, maxLength: 256, pattern: "^[\\x20-\\x7e]+$" } as const;
  // nginx allows 1 MiB on these routes; the worker batches recognized pages by size, as for native text.
  app.post<Params & { Body: AttemptBody & { engine: OcrEngine; pages: OcrPage[] } }>("/api/internal/compute/text/:id/ocr-pages", {
    preValidation: requireJson, bodyLimit: 1024 * 1024,
    schema: { params, querystring: emptyQuery, body: body({
      engine: { type: "object", additionalProperties: false, required: ["id", "version", "model"], properties: { id: engineField, version: engineField, model: engineField } },
      pages: { type: "array", minItems: 1, maxItems: OCR_LIMITS.pagesPerCall, items: { type: "object", additionalProperties: false,
        required: ["page", "text", "truncated", "confidence", "lineGeometry"], properties: {
          page: { type: "integer", minimum: 1, maximum: TEXT_LIMITS.maxPages }, text: { type: "string", maxLength: TEXT_LIMITS.maxPageChars }, truncated: { type: "boolean" },
          confidence: { type: ["number", "null"], minimum: 0, maximum: 1 }, lineGeometry: {} } } } }, ["engine", "pages"]) },
  }, async (request, reply) => run(request, reply, () => service.ocrPages({ id: request.params.id, ...request.body })));

  app.post<Params & { Body: AttemptBody }>("/api/internal/compute/text/:id/heartbeat", {
    preValidation: requireJson, bodyLimit: 4 * 1024, schema: { params, querystring: emptyQuery, body: body() },
  }, async (request, reply) => run(request, reply, () => service.heartbeat({ id: request.params.id, ...request.body })));

  app.post<Params & { Body: AttemptBody }>("/api/internal/compute/text/:id/source", {
    preValidation: requireJson, bodyLimit: 4 * 1024, schema: { params, querystring: emptyQuery, body: body() },
  }, async (request, reply) => run(request, reply, () => service.source({ id: request.params.id, ...request.body })));

  app.post<Params & { Body: AttemptBody & { pages: Array<{ page: number; text: string; truncated: boolean }> } }>("/api/internal/compute/text/:id/pages", {
    preValidation: requireJson, bodyLimit: 1024 * 1024,
    schema: { params, querystring: emptyQuery, body: body({ pages: { type: "array", minItems: 1, maxItems: TEXT_LIMITS.pagesPerCall, items: {
      type: "object", additionalProperties: false, required: ["page", "text", "truncated"], properties: {
        page: { type: "integer", minimum: 1, maximum: TEXT_LIMITS.maxPages }, text: { type: "string", maxLength: TEXT_LIMITS.maxPageChars }, truncated: { type: "boolean" },
      } } } }, ["pages"]) },
  }, async (request, reply) => run(request, reply, () => service.pages({ id: request.params.id, ...request.body })));

  app.post<Params & { Body: AttemptBody & { pageCount: number } }>("/api/internal/compute/text/:id/complete", {
    preValidation: requireJson, bodyLimit: 4 * 1024,
    schema: { params, querystring: emptyQuery, body: body({ pageCount: { type: "integer", minimum: 0, maximum: 1_000_000 } }, ["pageCount"]) },
  }, async (request, reply) => run(request, reply, () => service.complete({ id: request.params.id, ...request.body })));

  app.post<Params & { Body: AttemptBody & { code: string } }>("/api/internal/compute/text/:id/fail", {
    preValidation: requireJson, bodyLimit: 4 * 1024,
    schema: { params, querystring: emptyQuery, body: body({ code: { type: "string", minLength: 1, maxLength: 64 } }, ["code"]) },
  }, async (request, reply) => run(request, reply, () => service.fail({ id: request.params.id, ...request.body })));
}
