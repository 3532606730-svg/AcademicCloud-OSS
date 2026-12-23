import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { OCR_SERVICE_KINDS, type OcrServiceConfig } from "@academiccloud/compute-contracts";
import { requireJson } from "../platform/http-request.js";
import { OcrServiceError } from "./contracts.js";
import type { OcrServicesService } from "./service.js";

const id = { type: "string", pattern: "^[A-Za-z0-9_-]{1,140}$" } as const;
const revision = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 } as const;
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: "object", additionalProperties: false, required, properties });
const config = object({
  name: { type: "string", minLength: 1, maxLength: 120 },
  kind: { enum: OCR_SERVICE_KINDS },
  baseUrl: { type: "string", maxLength: 2048 },
  model: { type: "string", maxLength: 200 },
  providerId: { anyOf: [{ type: "null" }, { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" }] },
  price: { anyOf: [{ type: "null" }, object({ perThousandPages: { type: "number", minimum: 0, maximum: 1_000_000 }, currency: { enum: ["CNY", "USD"] } })] },
});
const secret = { anyOf: [{ type: "null" }, { type: "string", maxLength: 8192 }] };
const params = object({ id });

const STATUS: Partial<Record<OcrServiceError["code"], number>> = { not_found: 404, service_missing: 404, vault_unavailable: 503,
  concurrent_change: 409, service_limit: 409, service_key_missing: 409, invalid_input: 400, invalid_address: 400, address_needs_https: 400, key_needs_https: 400 };

async function answer(reply: FastifyReply, work: () => unknown): Promise<unknown> {
  try { return await work(); } catch (error) {
    if (!(error instanceof OcrServiceError)) throw error;
    // What an outside service refused is an answer to the researcher, not a fault of Core.
    return reply.code(STATUS[error.code] ?? 422).send({ error: error.code, ...(error.detail && { detail: error.detail }) });
  }
}
const actor = (request: FastifyRequest): string => {
  if (!request.authAccount) throw new OcrServiceError("not_found");
  return request.authAccount.id;
};

/** Settings of the account's own recognition services. Pages are read through the desktop's recognition jobs, not here. */
export async function registerOcrServicesHttp(app: FastifyInstance, service: OcrServicesService): Promise<void> {
  const root = "/api/ocr-services", change = { preHandler: app.authenticate, preValidation: requireJson, bodyLimit: 32_768 };
  app.get(root, { preHandler: app.authenticate, schema: { querystring: object({}) } }, (request, reply) => answer(reply, () => service.list(actor(request))));
  app.post<{ Body: { config: OcrServiceConfig; secret?: string | null } }>(root, { ...change, schema: { querystring: object({}), body: object({ config, secret }, ["config"]) } },
    (request, reply) => answer(reply, () => ({ service: service.create(actor(request), request.body) })));
  app.put<{ Params: { id: string }; Body: { config: OcrServiceConfig; secret?: string | null; revision: number } }>(`${root}/:id`,
    { ...change, schema: { params, querystring: object({}), body: object({ config, secret, revision }, ["config", "revision"]) } },
    (request, reply) => answer(reply, () => ({ service: service.update(actor(request), request.params.id, request.body) })));
  app.post<{ Params: { id: string }; Body: { revision: number } }>(`${root}/:id/remove`, { ...change, schema: { params, querystring: object({}), body: object({ revision }) } },
    (request, reply) => answer(reply, () => { service.remove(actor(request), request.params.id, request.body.revision); return { removed: true }; }));
  app.post<{ Params: { id: string } }>(`${root}/:id/test`, { ...change, schema: { params, querystring: object({}), body: object({}) } }, (request, reply) => {
    const stopped = new AbortController();
    reply.raw.once("close", () => stopped.abort());
    return answer(reply, () => service.test(actor(request), request.params.id, stopped.signal));
  });
}
