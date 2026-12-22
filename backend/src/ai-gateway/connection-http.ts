import { requireJson } from "../platform/http-request.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ModelRegistryError, type ProviderRevision } from "../model-providers/contracts.js";
import { AiConnectionError } from "./connection-ports.js";
import type { AiConnectionService } from "./connection-service.js";
import { AiGatewayError } from "./model.js";
import type { AiRevisionInput } from "./public-contracts.js";


type DiscoveryRequest<Input> = { Params: { id: string }; Body: Input };

function discoveryRoute<Input>(app: FastifyInstance, path: string, revisionField: keyof Input & string,
  discover: (accountId: string, id: string, body: FastifyRequest<DiscoveryRequest<Input>>["body"], signal: AbortSignal) => Promise<unknown>,
  bodyLimit?: number): void {
  app.post<DiscoveryRequest<Input>>(path, {
    preHandler: app.authenticate, preValidation: requireJson, ...(bodyLimit === undefined ? {} : { bodyLimit }),
    schema: {
      params: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$", maxLength: 128 } } },
      querystring: { type: "object", additionalProperties: false, properties: {} },
      body: { type: "object", additionalProperties: false, required: [revisionField, "credentialRevision"], properties: {
        [revisionField]: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 },
        credentialRevision: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 1 },
      } },
    },
  }, async (request, reply) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const closed = () => { if (!reply.raw.writableEnded) abort(); };
    request.raw.once("aborted", abort);
    reply.raw.once("close", closed);
    if (request.raw.aborted || reply.raw.destroyed) abort();
    try {
      if (!request.authAccount) throw new AiGatewayError("not_found");
      return await discover(request.authAccount.id, request.params.id, request.body, controller.signal);
    } catch (error) {
      if (error instanceof AiGatewayError || error instanceof ModelRegistryError) {
        const status = error.code === "not_found" ? 404 : error.code === "invalid_input" ? 400 : error.code === "vault_unavailable" ? 503 : 409;
        return reply.code(status).send({ error: error.code });
      }
      if (error instanceof AiConnectionError) {
        const status = error.code === "connection_busy" ? 429 : error.code === "connection_timeout" ? 504
          : error.code === "connection_cancelled" ? 499 : error.code === "egress_denied" ? 400 : 502;
        return reply.code(status).send({ error: error.code });
      }
      throw error;
    } finally {
      request.raw.removeListener("aborted", abort);
      reply.raw.removeListener("close", closed);
    }
  });
}

export async function registerAiConnectionHttp(app: FastifyInstance, service: AiConnectionService): Promise<void> {
  discoveryRoute<AiRevisionInput>(app, "/api/ai-gateway/profiles/:id/models", "revision",
    (accountId, id, body, signal) => service.discoverModels(accountId, id, body, signal));
  discoveryRoute<ProviderRevision>(app, "/api/ai-gateway/providers/:id/discover", "providerRevision",
    (accountId, id, body, signal) => service.discoverProviderModels(accountId, id, body, signal), 4096);
}
