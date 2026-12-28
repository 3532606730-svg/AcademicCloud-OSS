import type { SelectedHolding } from "../drive/document-source.js";
import type { CatalogTableCheck, CatalogTableRow } from "../contracts/catalogue.js";
import { MATERIAL_TYPES } from "../metadata/metadata.js";
import { selectedHoldingsSchema } from "../library/holding-selection.js";
import { requireJson } from "../platform/http-request.js";
import type { FastifyInstance, FastifyReply } from "fastify";

import type { AuthenticatedAccount } from "../auth/auth-service.js";
import { CatalogBatchError, type CatalogBatchService } from "./catalog-batch-service.js";
import { MAX_CATALOG_BATCH_RESOURCES, MAX_CATALOG_RESULTS_BYTES, MAX_CATALOG_APPLY_BYTES } from "./contracts.js";

const ID_PATTERN = "^[A-Za-z0-9_-]{1,128}$";
const idSchema = { type: "string", pattern: ID_PATTERN, minLength: 1, maxLength: 128 } as const;
const emptyQuerySchema = { type: "object", additionalProperties: false, properties: {} } as const;

interface LibraryParams { libraryId: string; }
interface SourceParams { batchId: string; resourceId: string; }
interface ExportBody { fileIds: string[]; }
interface ApplyBody { planId: unknown; selections: unknown; }

function requireActor(account: AuthenticatedAccount | null): AuthenticatedAccount {
  if (!account) throw new CatalogBatchError("not_found");
  return account;
}

function sendError(reply: FastifyReply, error: unknown) {
  if (!(error instanceof CatalogBatchError)) throw error;
  const status = error.code === "invalid_input" ? 400
    : error.code === "plan_too_large" ? 413
    : error.code === "stale" || error.code === "conflict" || error.code === "plan_expired" ? 409
      : error.code === "storage_unavailable" ? 503 : 404;
  return reply.code(status).send({ error: error.code });
}


export async function registerCatalogBatchHttp(app: FastifyInstance, service: CatalogBatchService): Promise<void> {
  const historyUrl = "/api/libraries/:libraryId/catalog-batches/history";
  const batchParams = { type: "object", additionalProperties: false, required: ["libraryId", "batchId"],
    properties: { libraryId: idSchema, batchId: { type: "string", pattern: "^(?:[A-Za-z0-9_-]{43}|[a-f0-9]{64})$" } } } as const;
  app.get<{ Params: LibraryParams; Querystring: { cursor?: string } }>(historyUrl, {
    preHandler: app.authenticate, schema: { params: { type: "object", required: ["libraryId"], properties: { libraryId: idSchema } },
      querystring: { type: "object", additionalProperties: false, properties: { cursor: { type: "string", pattern: "^[1-9][0-9]{0,15}$" } } } },
  }, async (request, reply) => {
    try { return service.history(requireActor(request.authAccount), request.params.libraryId, request.query.cursor ? Number(request.query.cursor) : null); }
    catch (error) { return sendError(reply, error); }
  });
  app.get<{ Params: LibraryParams & { batchId: string } }>(historyUrl + "/:batchId", {
    preHandler: app.authenticate, schema: { params: batchParams, querystring: emptyQuerySchema },
  }, async (request, reply) => {
    try { return { items: service.historyRows(requireActor(request.authAccount), request.params.libraryId, request.params.batchId) }; }
    catch (error) { return sendError(reply, error); }
  });
  app.post<{ Params: LibraryParams & { batchId: string } }>(historyUrl + "/:batchId/undo", {
    preHandler: app.authenticate, preValidation: requireJson, schema: { params: batchParams, querystring: emptyQuerySchema,
      body: { type: "object", additionalProperties: false, properties: {} } },
  }, async (request, reply) => {
    try { return { results: service.undo(requireActor(request.authAccount), request.params.libraryId, request.params.batchId) }; }
    catch (error) { return sendError(reply, error); }
  });
  app.post<{ Params: LibraryParams; Body: ExportBody }>(
    "/api/libraries/:libraryId/catalog-batches/export-request",
    {
      preHandler: app.authenticate,
      preValidation: requireJson,
      bodyLimit: 128 * 1024,
      schema: {
        params: { type: "object", additionalProperties: false, required: ["libraryId"], properties: { libraryId: idSchema } },
        querystring: emptyQuerySchema,
        body: {
          type: "object", additionalProperties: false, required: ["fileIds"],
          properties: { fileIds: { type: "array", minItems: 1, maxItems: MAX_CATALOG_BATCH_RESOURCES, uniqueItems: true, items: idSchema } },
        },
      },
    },
    async (request, reply) => {
      try {
        return await service.prepareExport(requireActor(request.authAccount), request.params.libraryId, request.body.fileIds);
      } catch (error: unknown) {
        return sendError(reply, error);
      }
    },
  );

  app.get<{ Params: SourceParams }>(
    "/api/catalog-batches/:batchId/resources/:resourceId/source",
    {
      schema: {
        params: {
          type: "object", additionalProperties: false, required: ["batchId", "resourceId"],
          properties: { batchId: idSchema, resourceId: idSchema },
        },
        querystring: emptyQuerySchema,
      },
    },
    async (request, reply) => {
      try {
        const token = request.headers.authorization?.match(/^Bearer\s+([^\s]+)$/u)?.[1];
        if (!token || token.length < 32 || token.length > 512) throw new CatalogBatchError("not_found");
        return {
          source: await service.authorizeExportSource(request.params.batchId, request.params.resourceId, token),
        };
      } catch (error: unknown) {
        return sendError(reply, error);
      }
    },
  );

  app.post<{ Params: LibraryParams; Body: { rows: CatalogTableRow[] } }>(
    "/api/libraries/:libraryId/catalog-batches/table",
    {
      preHandler: app.authenticate, preValidation: requireJson, bodyLimit: MAX_CATALOG_RESULTS_BYTES,
      schema: {
        params: { type: "object", required: ["libraryId"], properties: { libraryId: idSchema } },
        querystring: emptyQuerySchema,
        body: { type: "object", additionalProperties: false, required: ["rows"],
          properties: { rows: { type: "array", minItems: 1, maxItems: MAX_CATALOG_BATCH_RESOURCES,
            items: { type: "object", required: ["row"], properties: {
              row: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            } } } } },
      },
    }, async (request, reply) => {
      try {
        const result = service.previewTable(requireActor(request.authAccount), request.params.libraryId, request.body.rows);
        if (!result.preview) return result;
        // A preserved name is not a rename proposal. Older clients reject any non-null
        // proposal. Only normalize the public projection, never the stored plan.
        for (const item of result.preview.items) {
          if (item.proposedFilename === item.currentFilename) item.proposedFilename = null;
        }
        if (request.headers.prefer !== "return=minimal") return result;
        const { planId, items } = result.preview;
        // Keep the authoritative plan in Core. Don't send a field-by-field diff that the client discards.
        const check: CatalogTableCheck = { skipped: result.skipped, preview: { planId,
          items: items.map(({resourceId, currentFilename, proposedFilename, category, identityMatch, canonicalTitle, requiresAcknowledgement, previewVersion}) =>
            ({resourceId, currentFilename, proposedFilename, category, identityMatch, canonicalTitle, requiresAcknowledgement, previewVersion})),
        }};
        void reply.header("Preference-Applied","return=minimal");
        return check;
      }
      catch (error) { return sendError(reply, error); }
    },
  );

  app.post<{ Params: LibraryParams; Body: { selectedHoldings: SelectedHolding[] } }>(
    "/api/libraries/:libraryId/catalog-batches/suggestions",
    {
      preHandler: app.authenticate, preValidation: requireJson, bodyLimit: 320 * 1024,
      schema: {
        params: { type: "object", required: ["libraryId"], properties: { libraryId: idSchema } },
        querystring: emptyQuerySchema,
        body: { type: "object", additionalProperties: false, required: ["selectedHoldings"],
          properties: { selectedHoldings: { ...selectedHoldingsSchema, maxItems: MAX_CATALOG_BATCH_RESOURCES } } },
      },
    }, async (request, reply) => {
      try { return service.previewSuggestions(requireActor(request.authAccount), request.params.libraryId, request.body.selectedHoldings); }
      catch (error) { return sendError(reply, error); }
    },
  );

  app.post<{ Params: LibraryParams; Body: unknown }>(
    "/api/libraries/:libraryId/catalog-batches/preview",
    {
      preHandler: app.authenticate,
      preValidation: requireJson,
      bodyLimit: MAX_CATALOG_RESULTS_BYTES,
      schema: {
        params: { type: "object", additionalProperties: false, required: ["libraryId"], properties: { libraryId: idSchema } },
        querystring: emptyQuerySchema,
        body: { type: "object" },
      },
    },
    async (request, reply) => {
      try {
        return service.preview(requireActor(request.authAccount), request.params.libraryId, request.body);
      } catch (error: unknown) {
        return sendError(reply, error);
      }
    },
  );

  app.post<{ Params: LibraryParams; Body: ApplyBody }>(
    "/api/libraries/:libraryId/catalog-batches/apply",
    {
      preHandler: app.authenticate,
      preValidation: requireJson,
      bodyLimit: MAX_CATALOG_APPLY_BYTES,
      schema: {
        params: { type: "object", additionalProperties: false, required: ["libraryId"], properties: { libraryId: idSchema } },
        querystring: emptyQuerySchema,
        body: {
          type: "object", additionalProperties: false, required: ["planId", "selections"],
          properties: {
            planId: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$", minLength: 43, maxLength: 43 },
            selections: {
              type: "array", minItems: 1, maxItems: MAX_CATALOG_BATCH_RESOURCES,
              items: {
                type: "object", additionalProperties: false, required: ["resourceId", "previewVersion"],
                properties: {
                  resourceId: idSchema,
                  materialType: { type: "string", enum: MATERIAL_TYPES },
                  previewVersion: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$", minLength: 43, maxLength: 43 },
                  acknowledgeHumanConflict: { const: true },
                  acknowledgeClear: { const: true },
                  acknowledgeEvidence: { const: true },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        return {
          results: await service.apply(
            requireActor(request.authAccount), request.params.libraryId,
            request.body.planId, request.body.selections,
          ),
        };
      } catch (error: unknown) {
        return sendError(reply, error);
      }
    },
  );
}
