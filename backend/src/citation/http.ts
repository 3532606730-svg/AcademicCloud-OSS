import { requireJson } from "../platform/http-request.js";
import type { FastifyInstance, FastifyReply } from "fastify";

import type { AuthenticatedAccount } from "../auth/auth-service.js";
import { MetadataError } from "../metadata/metadata-service.js";
import { CITATION_LOCATOR_TYPES, CITATION_STYLES, CitationError } from "./citation.js";
import type { CitationService } from "./citation-service.js";
import {
  MAX_SCHOLARLY_EXPORT_ITEMS,
  SCHOLARLY_EXPORT_FORMATS,
  type ScholarlyExportFormat,
  type ScholarlyExportService,
} from "./scholarly-export-service.js";

const ID_PATTERN = "^[A-Za-z0-9_-]{1,128}$";
const idSchema = { type: "string", pattern: ID_PATTERN, minLength: 1, maxLength: 128 } as const;
interface HoldingParams { libraryId: string; fileId: string; }

function actor(account: AuthenticatedAccount | null): AuthenticatedAccount {
  if (!account) throw new MetadataError("not_found");
  return account;
}

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof MetadataError) {
    if (error.code === "concurrent_change") return reply.code(409).send({error:error.code});
    return reply.code(error.code === "invalid_input" ? 400 : 404).send({ error: error.code === "invalid_input" ? "invalid_input" : "not_found" });
  }
  if (error instanceof CitationError) {
    const status = error.code === "formatting_failed" ? 500 : 400;
    return reply.code(status).send({ error: error.code });
  }
  throw error;
}


export async function registerCitationHttp(
  app: FastifyInstance,
  service: CitationService,
  scholarlyExport?: ScholarlyExportService,
): Promise<void> {
  app.post<{ Params: HoldingParams; Body: { sourceId?:string; artifactVersionId?:string; style: string; locators: Array<{ type: string; value: string; side?: string; label?: string }> } }>(
    "/api/libraries/:libraryId/holdings/:fileId/citation",
    {
      preHandler: app.authenticate,
      preValidation: requireJson,
      bodyLimit: 16 * 1024,
      schema: {
        params: {
          type: "object",
          additionalProperties: false,
          required: ["libraryId", "fileId"],
          properties: { libraryId: idSchema, fileId: idSchema },
        },
        querystring: { type: "object", additionalProperties: false, properties: {} },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["style", "locators"],
          properties: {
            style: { enum: CITATION_STYLES },
            sourceId: idSchema,
            artifactVersionId: idSchema,
            locators: {
              type: "array",
              minItems: 0,
              maxItems: 12,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["type", "value"],
                properties: {
                  type: { enum: CITATION_LOCATOR_TYPES },
                  value: { type: "string", minLength: 1, maxLength: 128 },
                  side: { enum: ["recto", "verso"] },
                  label: { type: "string", minLength: 1, maxLength: 32 },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        const {sourceId,artifactVersionId,...input}=request.body;
        if (artifactVersionId && !sourceId) throw new CitationError("invalid_input");
        return service.generate(actor(request.authAccount), request.params.libraryId, request.params.fileId, input,
          sourceId ? {sourceId,...(artifactVersionId && {artifactVersionId})} : undefined);
      } catch (error: unknown) {
        return sendError(reply, error);
      }
    },
  );

  if (scholarlyExport) {
    app.post<{
      Params: { libraryId: string };
      Body: { format: ScholarlyExportFormat; fileIds: string[]; includePersonalOverlay?: boolean };
    }>(
      "/api/libraries/:libraryId/export",
      {
        preHandler: app.authenticate,
        preValidation: requireJson,
        bodyLimit: 32 * 1024,
        schema: {
          params: {
            type: "object",
            additionalProperties: false,
            required: ["libraryId"],
            properties: { libraryId: idSchema },
          },
          querystring: { type: "object", additionalProperties: false, properties: {} },
          body: {
            type: "object",
            additionalProperties: false,
            required: ["format", "fileIds"],
            properties: {
              format: { enum: SCHOLARLY_EXPORT_FORMATS },
              fileIds: {
                type: "array",
                minItems: 1,
                maxItems: MAX_SCHOLARLY_EXPORT_ITEMS,
                items: idSchema,
              },
              includePersonalOverlay: { type: "boolean" },
            },
          },
        },
      },
      async (request, reply) => {
        try {
          return scholarlyExport.exportLibraryRecords(
            actor(request.authAccount),
            request.params.libraryId,
            request.body,
          );
        } catch (error: unknown) {
          return sendError(reply, error);
        }
      },
    );
  }
}
