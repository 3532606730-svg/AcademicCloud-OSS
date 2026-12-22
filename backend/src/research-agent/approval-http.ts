import { requireJson } from "../platform/http-request.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import { LOCAL_OCR_LIMITS as LIMIT } from "@academiccloud/compute-contracts";
import { researchPrincipal } from "./http-principal.js";
import type { AgentErrorCode } from "./contracts.js";
import { ResearchOperationError, type ResearchAgentOperations, type ResearchPageRetryFrame } from "./operations.js";
import { ResearchAgentStoreError } from "./store.js";
import { ResearchToolError } from "./tool-registry.js";

/** Authenticated human decision surface for agent page retries. The model never
 * reaches these routes; the session cookie is the only principal. */
export const RESEARCH_AGENT_APPROVAL_ROOT = "/api/research-agent";
const id = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" } as const;
const params = { type: "object", additionalProperties: false, required: ["id"], properties: { id } } as const;
const empty = { type: "object", additionalProperties: false, properties: {} } as const;
const digestBody = { type: "object", additionalProperties: false, required: ["digest"],
  properties: { digest: { type: "string", pattern: "^[a-f0-9]{64}$" } } } as const;
const maxBase64 = Math.ceil(LIMIT.maxImageBytes / 3) * 4;
const rate = (max: number) => ({ rateLimit: { max, timeWindow: "1 minute" } });
type Execute = { approvalId: string; operationKey: string } & ResearchPageRetryFrame;

const STATUS: Partial<Record<AgentErrorCode, number>> = { invalid_input: 400, unauthenticated: 401, not_found_or_forbidden: 404, budget_exhausted: 429 };

async function respond(reply: FastifyReply, work: () => unknown | Promise<unknown>) {
  void reply.header("cache-control", "private, no-store");
  try { return await work(); } catch (error) {
    if (!(error instanceof ResearchOperationError) && !(error instanceof ResearchAgentStoreError) && !(error instanceof ResearchToolError)) throw error;
    return reply.code(STATUS[error.code] ?? 409).send({ error: error.code });
  }
}

export async function registerResearchAgentApprovalHttp(app: FastifyInstance,
  operations: () => Promise<ResearchAgentOperations>): Promise<void> {
  const root = RESEARCH_AGENT_APPROVAL_ROOT;
  app.get(`${root}/page-retry-approvals`, { preHandler: app.authenticate, schema: { querystring: empty } }, (request, reply) =>
    respond(reply, async () => ({ items: (await operations()).listPageRetryApprovals(researchPrincipal(request)) })));
  app.get<{ Querystring: { cursor?: string } }>(`${root}/page-retry-executions`, { preHandler: app.authenticate, schema: { querystring: { type: "object", additionalProperties: false, properties: { cursor: id } } } }, (request, reply) =>
    respond(reply, async () => (await operations()).listPageRetryExecutionPage(researchPrincipal(request), request.query.cursor)));
  // The decisions a run is waiting for, with the digests the review shows; confirming one never resumes the run by itself.
  app.get<{ Params: { id: string } }>(`${root}/runs/:id/proposals`, { preHandler: app.authenticate, schema: { params, querystring: empty } }, (request, reply) =>
    respond(reply, async () => {
      const service = await operations(), principal = researchPrincipal(request);
      return { items: await service.reviewRunDecisions(principal,request.params.id) };
    }));
  app.post<{ Params: { id: string }; Body: { digest: string } }>(`${root}/proposals/:id/confirm`, {
    preHandler: app.authenticate, preValidation: requireJson, config: rate(30), schema: { params, body: digestBody } },
  (request, reply) => respond(reply, async () => {
    const service = await operations(), principal = researchPrincipal(request);
    return { approval: await service.withProposalSource(principal,request.params.id,()=>service.confirmDecision(principal,request.params.id,request.body.digest)) };
  }));
  app.post<{ Params: { id: string }; Body: { digest: string } }>(`${root}/proposals/:id/revoke`, {
    preHandler: app.authenticate, preValidation: requireJson, config: rate(30), schema: { params, body: digestBody } },
  (request, reply) => respond(reply, async () => (await operations()).revokeDecision(researchPrincipal(request), request.params.id, request.body.digest)));
  app.post<{ Params: { id: string }; Body: { instanceId: string } }>(`${root}/proposals/:id/desktop-ocr`, {
    preHandler: app.authenticate, preValidation: requireJson, bodyLimit: 2048, config: rate(20),
    schema: { params, body: { type: "object", additionalProperties: false, required: ["instanceId"], properties: { instanceId: id } } },
  }, (request, reply) => respond(reply, async () => {
    const service=await operations(), principal=researchPrincipal(request);
    return service.withProposalSource(principal,request.params.id,()=>service.authorizeDesktopOcr(principal,request.params.id,request.body.instanceId));
  }));
  app.post<{ Params: { id: string }; Body: { instanceId: string; operationKey: string; savedPages: number; searchablePages: number; reviewPages?: number } }>(
    `${root}/proposals/:id/desktop-ocr-result`, { preHandler: app.authenticate, preValidation: requireJson, bodyLimit: 2048, config: rate(20),
      schema: { params, body: { type: "object", additionalProperties: false, required: ["instanceId", "operationKey", "savedPages", "searchablePages"],
        properties: { instanceId: id, operationKey: id, savedPages: { type: "integer", minimum: 0, maximum: 1_000_000 },
          searchablePages: { type: "integer", minimum: 0, maximum: 1_000_000 }, reviewPages: { type: "integer", minimum: 0, maximum: 1_000_000 } } } } },
    (request, reply) => respond(reply, async () => {
      const { instanceId, operationKey, savedPages, searchablePages, reviewPages } = request.body;
      const service=await operations(), principal=researchPrincipal(request);
      return service.withProposalSource(principal,request.params.id,()=>service.finishDesktopOcr(principal,request.params.id,instanceId,operationKey,savedPages,searchablePages,reviewPages));
    }));
  app.post<{ Params: { id: string }; Body: { approvalId: string; operationKey: string } }>(`${root}/proposals/:id/catalogue-commit`, {
    preHandler: app.authenticate, preValidation: requireJson, bodyLimit: 2048, config: rate(20),
    schema: { params, body: { type: "object", additionalProperties: false, required: ["approvalId", "operationKey"],
      properties: { approvalId: id, operationKey: id } } },
  }, (request, reply) => respond(reply, async () => {
    const receipt = await (await operations()).commitWithCatalogue(researchPrincipal(request),null,request.params.id,request.body.approvalId,request.body.operationKey);
    if (!receipt?.outcome.metadataVersion) throw new ResearchOperationError("outcome_unknown");
    return { receipt, metadataVersion:receipt.outcome.metadataVersion };
  }));
  app.post<{ Params: { id: string }; Body: Execute }>(`${root}/proposals/:id/page-retry`, {
    onRequest: app.authenticate, preValidation: requireJson, bodyLimit: maxBase64 + 4096, config: rate(20),
    schema: { params, body: { type: "object", additionalProperties: false,
      required: ["approvalId", "operationKey", "imageBase64", "imageWidth", "imageHeight", "rotation"], properties: {
        approvalId: id, operationKey: id, imageBase64: { type: "string", minLength: 44, maxLength: maxBase64 },
        imageWidth: { type: "integer", minimum: 1, maximum: LIMIT.maxWidth }, imageHeight: { type: "integer", minimum: 1, maximum: LIMIT.maxHeight },
        rotation: { enum: [0, 90, 180, 270] },
      } } } },
  (request, reply) => respond(reply, async () => {
    const { approvalId, operationKey, ...frame } = request.body;
    return (await operations()).executeClientPageRetry(researchPrincipal(request), request.params.id, approvalId, operationKey, frame);
  }));
}
