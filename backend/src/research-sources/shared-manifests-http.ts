import { requireJson } from "../platform/http-request.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import { ResearchSourceError } from "./model.js";
import type { SharedSourceManifestService, SharedSourceRegistrationInput } from "./shared-manifests.js";

const sourceKeyParam = { type: "object", additionalProperties: false, required: ["sourceKey"], properties: {
  sourceKey: { type: "string", minLength: 3, maxLength: 64, pattern: "^[a-z0-9][a-z0-9_-]{2,63}$" },
} } as const;

function sendError(reply: FastifyReply, error: unknown): unknown {
  if (error && typeof error === "object" && "statusCode" in error && (error as { statusCode?: number }).statusCode === 403) {
    return reply.code(403).send({ error: "forbidden" });
  }
  if (error instanceof ResearchSourceError) {
    const status = error.code === "not_found" ? 404 : error.code === "concurrent_change" ? 409 : 400;
    return reply.code(status).send({ error: error.code, ...(error.path !== undefined ? { path: error.path } : {}) });
  }
  throw error;
}


export async function registerSharedSourceManifestsHttp(
  app: FastifyInstance,
  service: SharedSourceManifestService,
  options: { allowAdminWrites?: boolean } = {},
): Promise<void> {
  const allowAdminWrites = options.allowAdminWrites !== false;

  app.get<{ Querystring: { sinceVersion?: string } }>(
    "/api/research-sources/shared-manifests",
    { preHandler: app.authenticate },
    (request, reply) => {
      reply.header("cache-control", "private, no-store");
      try {
        const snapshot = service.buildFeedSnapshot();
        const since = request.query.sinceVersion !== undefined ? Number(request.query.sinceVersion) : null;
        if (since !== null && Number.isSafeInteger(since) && since >= snapshot.registryVersion) {
          return { upToDate: true, registryVersion: snapshot.registryVersion, sha256: snapshot.sha256, updatedAt: snapshot.updatedAt };
        }
        return { upToDate: false, ...snapshot };
      } catch (e) { return sendError(reply, e); }
    },
  );

  if (!allowAdminWrites) return;

  app.get("/api/admin/shared-sources", { preHandler: app.authenticate }, (request, reply) => {
    reply.header("cache-control", "private, no-store");
    try { return service.listAll(request.authAccount!); } catch (e) { return sendError(reply, e); }
  });

  app.put<{ Params: { sourceKey: string }; Body: Omit<SharedSourceRegistrationInput, "sourceKey"> }>(
    "/api/admin/shared-sources/:sourceKey",
    { preHandler: app.authenticate, preValidation: requireJson, bodyLimit: 64 * 1024, schema: { params: sourceKeyParam } },
    (request, reply) => {
      reply.header("cache-control", "private, no-store");
      try {
        return service.registerOrUpdate(request.authAccount!, { ...request.body, sourceKey: request.params.sourceKey });
      } catch (e) { return sendError(reply, e); }
    },
  );

  app.post<{ Params: { sourceKey: string } }>(
    "/api/admin/shared-sources/:sourceKey/withdraw",
    { preHandler: app.authenticate, schema: { params: sourceKeyParam } },
    (request, reply) => {
      reply.header("cache-control", "private, no-store");
      try { return service.withdraw(request.authAccount!, request.params.sourceKey); } catch (e) { return sendError(reply, e); }
    },
  );
}
