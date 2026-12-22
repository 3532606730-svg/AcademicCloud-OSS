import { requireJson } from "../platform/http-request.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AiRole } from "./contracts.js";
import { AiGatewayError } from "./model.js";
import { AI_ROLES, type AiBindingInput, type AiCredentialReplaceInput, type AiProfileCreateInput, type AiProfileUpdateInput, type AiRevisionInput } from "./public-contracts.js";
import type { AiGatewayService } from "./service.js";

const id = { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_-]{1,128}$" } as const;
const empty = { type: "object", additionalProperties: false, properties: {} } as const;
const params = { type: "object", additionalProperties: false, required: ["id"], properties: { id } } as const;
const revision = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 } as const;
const credentialRevision = { ...revision, minimum: 0 } as const;
const revisionProperties = { revision, credentialRevision } as const;
const revisionBody = { type: "object", additionalProperties: false, required: ["revision", "credentialRevision"], properties: revisionProperties } as const;
const config = { type: "object", additionalProperties: false, required: ["label", "protocol", "execution", "baseUrl", "modelId"], properties: {
  label: { type: "string", minLength: 1, maxLength: 120 }, protocol: { enum: ["openai_compatible", "native_vendor", "custom_compatible"] },
  execution: { enum: ["cloud", "member_device"] }, baseUrl: { type: "string", minLength: 1, maxLength: 2048 }, modelId: { type: "string", minLength: 1, maxLength: 512 },
  thinkingControl: { enum: [null, "thinking_disabled", "enable_thinking_false", "reasoning_effort_minimal", "thinking_enabled_low", "thinking_enabled_high", "thinking_enabled_max"] },
} } as const;
function account(request: FastifyRequest): string {
  if (!request.authAccount) throw new AiGatewayError("not_found");
  return request.authAccount.id;
}
function result(reply: FastifyReply, work: () => unknown): unknown {
  try { return work(); }
  catch (error) {
    if (!(error instanceof AiGatewayError)) throw error;
    const status = error.code === "not_found" ? 404 : error.code === "invalid_input" ? 400 : error.code === "vault_unavailable" ? 503 : 409;
    return reply.code(status).send({ error: error.code });
  }
}

export async function registerAiGatewayHttp(app: FastifyInstance, service: AiGatewayService): Promise<void> {
  const root = "/api/ai-gateway";
  app.get(`${root}/settings`, { preHandler: app.authenticate, schema: { querystring: empty } },
    (request, reply) => result(reply, () => service.settings(account(request))));
  app.post<{ Body: AiProfileCreateInput }>(`${root}/profiles`, { preHandler: app.authenticate, preValidation: requireJson,
    schema: { querystring: empty, body: { type: "object", additionalProperties: false, required: ["config", "enabled"], properties: { config, enabled: { type: "boolean" } } } } },
  (request, reply) => result(reply, () => ({ profile: service.createProfile(account(request), request.body) })));
  app.put<{ Params: { id: string }; Body: AiProfileUpdateInput }>(`${root}/profiles/:id`, { preHandler: app.authenticate, preValidation: requireJson,
    schema: { params, querystring: empty, body: { type: "object", additionalProperties: false, required: ["config", "enabled", "revision", "credentialRevision"],
      properties: { config, enabled: { type: "boolean" }, ...revisionProperties } } } },
  (request, reply) => result(reply, () => ({ profile: service.updateProfile(account(request), request.params.id, request.body) })));
  app.put<{ Params: { id: string }; Body: AiCredentialReplaceInput }>(`${root}/profiles/:id/credential`, { preHandler: app.authenticate, preValidation: requireJson,
    schema: { params, querystring: empty, body: { type: "object", additionalProperties: false, required: ["revision", "credentialRevision", "secret"],
      properties: { ...revisionProperties, secret: { type: "string", minLength: 1, maxLength: 8192 } } } } },
  (request, reply) => result(reply, () => ({ profile: service.replaceCredential(account(request), request.params.id, request.body) })));
  for (const action of ["revoke", "archive", "restore"] as const) {
    const path = action === "revoke" ? "credential/revoke" : action;
    app.post<{ Params: { id: string }; Body: AiRevisionInput }>(`${root}/profiles/:id/${path}`, { preHandler: app.authenticate, preValidation: requireJson,
      schema: { params, querystring: empty, body: revisionBody } }, (request, reply) => result(reply, () => {
      const actor = account(request);
      if (action === "revoke") return { profile: service.revokeCredential(actor, request.params.id, request.body) };
      return action === "archive" ? service.archiveProfile(actor, request.params.id, request.body) : service.restoreProfile(actor, request.params.id, request.body);
    }));
  }
  app.put<{ Params: { role: AiRole }; Body: AiBindingInput }>(`${root}/roles/:role`, { preHandler: app.authenticate, preValidation: requireJson,
    schema: { params: { type: "object", additionalProperties: false, required: ["role"], properties: { role: { enum: AI_ROLES } } }, querystring: empty,
      body: { type: "object", additionalProperties: false, required: ["profileId", "revision"], properties: { profileId: { type: ["string", "null"], pattern: id.pattern, maxLength: 128 }, revision: credentialRevision } } } },
  (request, reply) => result(reply, () => ({ binding: service.bindRole(account(request), request.params.role, request.body) })));
}
