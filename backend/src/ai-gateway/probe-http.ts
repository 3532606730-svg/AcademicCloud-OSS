import { requireJson } from "../platform/http-request.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import { AiGatewayError } from "./model.js";
import { AiProbeError } from "./probe-model.js";
import { AiConnectionError } from "./connection-ports.js";
import type { AiProbeService } from "./probe-service.js";
import { AI_PROBE_CAPABILITIES, AI_PROBE_THINKING_SCOPES, type AiProbeConsentInput, type AiProbeRunInput } from "./probe-contracts.js";

const params = { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$", maxLength: 128 } } };
const querystring = { type: "object", additionalProperties: false, properties: {} };
const revision = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 };

function failure(error: unknown, reply: FastifyReply) {
  if (error instanceof AiGatewayError) return reply.code(error.code === "not_found" ? 404 : error.code === "invalid_input" ? 400 : error.code === "vault_unavailable" ? 503 : 409).send({ error: error.code });
  if (error instanceof AiProbeError) return reply.code(error.code === "probe_limit" ? 429 : 409).send({ error: error.code });
  if (error instanceof AiConnectionError) return reply.code(error.code === "connection_busy" ? 429 : error.code === "connection_cancelled" ? 499 : error.code === "connection_timeout" ? 504 : 502).send({ error: error.code });
  throw error;
}
export async function registerAiProbeHttp(app: FastifyInstance, service: AiProbeService) {
  app.post<{ Params: { id: string }; Body: AiProbeConsentInput }>("/api/ai-gateway/profiles/:id/probe-consents", {
    preHandler: app.authenticate, preValidation: requireJson, schema: { params, querystring, body: { type: "object", additionalProperties: false,
      required: ["revision", "credentialRevision", "capability", "adapterVersion"], properties: { revision,
        credentialRevision: revision, capability: { type: "string", enum: [...AI_PROBE_CAPABILITIES] }, adapterVersion: { type: "string", pattern: "^[A-Za-z0-9._-]{1,128}$", maxLength: 128 },
        // ADR-073: which thinking shape this consent tests; omitted means the profile's saved shape.
        thinkingControl: { type: "string", enum: [...AI_PROBE_THINKING_SCOPES] } } } },
  }, async (request, reply) => {
    try {
      if (!request.authAccount) throw new AiGatewayError("not_found");
      return service.prepareConsent(request.authAccount.id, request.params.id, request.body);
    } catch (error) { return failure(error, reply); }
  });
  app.post<{ Params: { id: string }; Body: AiProbeRunInput }>("/api/ai-gateway/profiles/:id/probes", {
    preHandler: app.authenticate, preValidation: requireJson, schema: { params, querystring, body: { type: "object", additionalProperties: false,
      required: ["consentId", "approved", "acceptUnknownPrice"], properties: {
        consentId: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$", maxLength: 128 }, approved: { const: true }, acceptUnknownPrice: { const: true },
      } } },
  }, async (request, reply) => {
    const controller = new AbortController(), abort = () => controller.abort();
    const closed = () => { if (!reply.raw.writableEnded) abort(); };
    request.raw.once("aborted", abort); reply.raw.once("close", closed);
    if (request.raw.aborted || reply.raw.destroyed) abort();
    try {
      if (!request.authAccount) throw new AiGatewayError("not_found");
      const result = await service.runProbe(request.authAccount.id, request.params.id, request.body, controller.signal);
      if (result.attempt.state === "pending") reply.code(202);
      return result;
    } catch (error) { return failure(error, reply); }
    finally { request.raw.removeListener("aborted", abort); reply.raw.removeListener("close", closed); }
  });
  app.get<{ Params: { id: string } }>("/api/ai-gateway/profiles/:id/observations", {
    preHandler: app.authenticate, schema: { params, querystring },
  }, async (request, reply) => {
    try {
      if (!request.authAccount) throw new AiGatewayError("not_found");
      return service.profileView(request.authAccount.id, request.params.id);
    } catch (error) { return failure(error, reply); }
  });
}
