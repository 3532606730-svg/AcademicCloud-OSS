import { requireJson } from "../platform/http-request.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AiGatewayError } from "./model.js";
import { AiConnectionError } from "./connection-ports.js";
import { AiExecutionUnavailableError, type AiExecutionService } from "./execution-service.js";
import { AI_PRESET_LIMITS, AI_PRESET_ROLES, AI_ASK_PREFERENCES_LIMITS, type AiAskPreferencesInput, type AiApprovalInput, type AiApprovalRevokeInput, type AiPresetInput, type AiPresetUpdateInput } from "./execution-contracts.js";

const id = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$", maxLength: 128 };
const params = { type: "object", additionalProperties: false, required: ["id"], properties: { id } };
const querystring = { type: "object", additionalProperties: false, properties: {} };
const revision = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER - 1 };

function failure(error: unknown, reply: FastifyReply) {
  if (error instanceof AiGatewayError) return reply.code(error.code === "not_found" ? 404 : error.code === "invalid_input" ? 400 : error.code === "vault_unavailable" ? 503 : 409).send({ error: error.code });
  if (error instanceof AiExecutionUnavailableError) return reply.code(error.code === "daily_limit" ? 429 : 409).send({ error: error.code });
  if (error instanceof AiConnectionError) return reply.code(error.code === "connection_busy" ? 429 : error.code === "connection_cancelled" ? 499 : 502).send({ error: error.code });
  throw error;
}

export async function registerAiExecutionHttp(app: FastifyInstance, service: AiExecutionService): Promise<void> {
  app.get("/api/ai-gateway/actions", { preHandler: app.authenticate, schema: { querystring } }, async (request, reply) => {
    try {
      if (!request.authAccount) throw new AiGatewayError("not_found");
      return service.actions(request.authAccount.id);
    } catch (error) { return failure(error, reply); }
  });
  app.get("/api/ai-gateway/usage", { preHandler: app.authenticate, schema: { querystring } }, async (request, reply) => {
    try {
      if (!request.authAccount) throw new AiGatewayError("not_found");
      return service.usage(request.authAccount.id);
    } catch (error) { return failure(error, reply); }
  });
  // Each member's private 问答偏好 (ADR-061); no one else has a read path.
  app.get("/api/ai-gateway/ask-preferences", { preHandler: app.authenticate, schema: { querystring } }, async (request, reply) => {
    try {
      if (!request.authAccount) throw new AiGatewayError("not_found");
      return service.askPreferences(request.authAccount.id);
    } catch (error) { return failure(error, reply); }
  });
  // The service trims before the 1,000-character check, so the schema leaves room for surrounding whitespace.
  app.put<{ Body: AiAskPreferencesInput }>("/api/ai-gateway/ask-preferences", { preHandler: app.authenticate, preValidation: requireJson, bodyLimit: 8 * 1024,
    schema: { querystring, body: { type: "object", additionalProperties: false, required: ["text", "revision"], properties: {
      text: { type: "string", maxLength: 2 * AI_ASK_PREFERENCES_LIMITS.textChars }, revision: { type: "integer", minimum: 0 } } } } },
  async (request, reply) => {
    try {
      if (!request.authAccount) throw new AiGatewayError("not_found");
      return service.updateAskPreferences(request.authAccount.id, request.body);
    } catch (error) { return failure(error, reply); }
  });
  app.put<{ Params: { id: string }; Body: AiApprovalInput }>("/api/ai-gateway/profiles/:id/execution-approval", {
    preHandler: app.authenticate, preValidation: requireJson, schema: { params, querystring, body: { type: "object", additionalProperties: false,
      required: ["revision", "credentialRevision", "approvalRevision", "maxOutputTokens", "dailyRunLimit"], properties: {
        revision, credentialRevision: revision, approvalRevision: revision,
        maxOutputTokens: { type: "integer", minimum: 64, maximum: 4096 }, dailyRunLimit: { type: "integer", minimum: 1, maximum: 500 } } } },
  }, async (request, reply) => {
    try {
      if (!request.authAccount) throw new AiGatewayError("not_found");
      return { approval: service.approve(request.authAccount.id, request.params.id, request.body) };
    } catch (error) { return failure(error, reply); }
  });
  app.post<{ Params: { id: string }; Body: AiApprovalRevokeInput }>("/api/ai-gateway/profiles/:id/execution-approval/revoke", {
    preHandler: app.authenticate, preValidation: requireJson, schema: { params, querystring, body: { type: "object", additionalProperties: false,
      required: ["approvalRevision"], properties: { approvalRevision: revision } } },
  }, async (request, reply) => {
    try {
      if (!request.authAccount) throw new AiGatewayError("not_found");
      return { approval: service.revokeApproval(request.authAccount.id, request.params.id, request.body) };
    } catch (error) { return failure(error, reply); }
  });
  const presetBody = { label: { type: "string", minLength: 1, maxLength: AI_PRESET_LIMITS.label }, instruction: { type: "string", minLength: 1, maxLength: AI_PRESET_LIMITS.instruction },
    role: { type: "string", enum: [...AI_PRESET_ROLES] } };
  const presetRoute = <B>(handler: (accountId: string, request: FastifyRequest<{ Params: { id: string }; Body: B }>) => unknown) =>
    async (request: FastifyRequest<{ Params: { id: string }; Body: B }>, reply: FastifyReply) => {
      try {
        if (!request.authAccount) throw new AiGatewayError("not_found");
        return { preset: handler(request.authAccount.id, request) };
      } catch (error) { return failure(error, reply); }
    };
  app.get("/api/ai-gateway/presets", { preHandler: app.authenticate, schema: { querystring } }, async (request, reply) => {
    try {
      if (!request.authAccount) throw new AiGatewayError("not_found");
      return service.presets(request.authAccount.id);
    } catch (error) { return failure(error, reply); }
  });
  // An instruction of up to 4,000 characters can exceed the ordinary 16 KiB body limit once encoded.
  app.post<{ Body: AiPresetInput }>("/api/ai-gateway/presets", { preHandler: app.authenticate, preValidation: requireJson, bodyLimit: 64 * 1024,
    schema: { querystring, body: { type: "object", additionalProperties: false, required: ["label", "instruction", "role"], properties: presetBody } } },
  async (request, reply) => {
    try {
      if (!request.authAccount) throw new AiGatewayError("not_found");
      return { preset: service.createPreset(request.authAccount.id, request.body) };
    } catch (error) { return failure(error, reply); }
  });
  app.put<{ Params: { id: string }; Body: AiPresetUpdateInput }>("/api/ai-gateway/presets/:id", { preHandler: app.authenticate, preValidation: requireJson, bodyLimit: 64 * 1024,
    schema: { params, querystring, body: { type: "object", additionalProperties: false, required: ["label", "instruction", "role", "revision"], properties: { ...presetBody, revision } } } },
  presetRoute<AiPresetUpdateInput>((accountId, request) => service.updatePreset(accountId, request.params.id, request.body)));
  for (const [path, change] of [["archive", "archivePreset"], ["restore", "restorePreset"]] as const) {
    app.post<{ Params: { id: string }; Body: { revision: number } }>(`/api/ai-gateway/presets/:id/${path}`, { preHandler: app.authenticate, preValidation: requireJson,
      schema: { params, querystring, body: { type: "object", additionalProperties: false, required: ["revision"], properties: { revision } } } },
    presetRoute<{ revision: number }>((accountId, request) => service[change](accountId, request.params.id, request.body)));
  }

}
