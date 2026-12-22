import type { FastifyInstance } from "fastify";

import { AuthorizationDeniedError } from "../auth/authorization.js";
import type { StorageStatsService } from "./storage-stats-service.js";

const emptyQuerySchema = {
  type: "object",
  additionalProperties: false,
  properties: {},
} as const;

export async function registerStorageStatsHttp(
  app: FastifyInstance,
  service: StorageStatsService,
): Promise<void> {
  // Any active authenticated account may read its own account-domain logical stats.
  // Rejects client-supplied query params (ownerId/accountId/role/quota) via strict schema.
  app.get(
    "/api/drive/stats",
    {
      preHandler: app.authenticate,
      schema: { querystring: emptyQuerySchema },
    },
    async (request) => ({
      stats: service.getAccountStats(request.authAccount!),
    }),
  );

  // Owner-only capacity governance aggregates (never exposes filenames or per-account content).
  app.get(
    "/api/admin/storage-stats",
    {
      preHandler: app.authenticate,
      schema: { querystring: emptyQuerySchema },
    },
    async (request, reply) => {
      try {
        return { stats: service.getSystemStats(request.authAccount!) };
      } catch (error) {
        if (error instanceof AuthorizationDeniedError) {
          return reply.code(403).send({ error: "forbidden" });
        }
        throw error;
      }
    },
  );
}
