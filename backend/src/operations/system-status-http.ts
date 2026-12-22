import type { FastifyInstance } from "fastify";

import { AuthorizationDeniedError } from "../auth/authorization.js";
import type { SystemStatusService } from "./system-status-service.js";

/**
 * OPS-DEPENDENCY01: Owner-only deeper dependency status endpoint.
 * Intentionally separate from public `/api/health` and `/api/ready`.
 */
export async function registerSystemStatusHttp(
  app: FastifyInstance,
  service: SystemStatusService,
): Promise<void> {
  app.get(
    "/api/admin/system-status",
    {
      preHandler: app.authenticate,
      config: {
        rateLimit: {
          max: 30,
          timeWindow: "1 minute",
        },
      },
    },
    async (request, reply) => {
      try {
        const status = await service.inspect(request.authAccount!);
        return { status };
      } catch (error) {
        if (error instanceof AuthorizationDeniedError) {
          return reply.code(403).send({ error: "forbidden" });
        }
        throw error;
      }
    },
  );
}
