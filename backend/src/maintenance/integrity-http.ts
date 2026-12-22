import type { FastifyInstance } from "fastify";

import { AuthorizationDeniedError } from "../auth/authorization.js";
import type { IntegrityMonitorService } from "./integrity-monitor.js";

const MAX_HTTP_PROBE_OBJECTS = 25;

interface IntegrityQuery {
  probeObjects?: number;
}

/**
 * RF-INTEGRITY01: Owner-only read-only storage/metadata integrity monitor.
 * Defaults to zero provider calls (`probeObjects = 0`).
 */
export async function registerIntegrityHttp(
  app: FastifyInstance,
  service: IntegrityMonitorService,
): Promise<void> {
  app.get<{ Querystring: IntegrityQuery }>(
    "/api/admin/integrity",
    {
      preHandler: app.authenticate,
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            probeObjects: { type: "integer", minimum: 0, maximum: MAX_HTTP_PROBE_OBJECTS },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        const requested = request.query.probeObjects ?? 0;
        const report = await service.inspect(request.authAccount!, {
          probeStorage: requested > 0,
          maxObjects: requested,
        });
        return { report };
      } catch (error) {
        if (error instanceof AuthorizationDeniedError) {
          return reply.code(403).send({ error: "forbidden" });
        }
        throw error;
      }
    },
  );
}
