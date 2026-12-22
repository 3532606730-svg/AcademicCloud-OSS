import type { FastifyInstance } from "fastify";
import type { SharedSourceManifestService } from "../research-sources/shared-manifests.js";
import type { DirectoryProvider } from "./directory-provider.js";
import { filterCapabilities, type HandbookCapabilityStatus } from "./matrix-model.js";

async function serverDirectoryProvider(sharedManifests?: SharedSourceManifestService): Promise<DirectoryProvider> {
  const { DATABASE_DIRECTORY } = await import("./database-directory.js");
  return async (_accountId, includeMatrix) => {
    const sharedSources = sharedManifests ? sharedManifests.buildFeedSnapshot() : undefined;
    const base = sharedSources ? { ...DATABASE_DIRECTORY, sharedSources } : DATABASE_DIRECTORY;
    if (!includeMatrix) return base;
    try {
      const { HANDBOOK_CAPABILITY_MATRIX } = await import("./capability-matrix.js");
      const capabilityMatrix = sharedManifests ? sharedManifests.overlayCapabilityMatrix(HANDBOOK_CAPABILITY_MATRIX) : HANDBOOK_CAPABILITY_MATRIX;
      return { ...base, capabilityMatrix };
    } catch {
      // Older/partial server data can still supply the usable handbook.
      return base;
    }
  };
}

/** Signed-in members only (ADR-060). Only the server loads the compiled handbook files. */
export async function registerDatabaseDirectoryHttp(
  app: FastifyInstance,
  device?: DirectoryProvider,
  sharedManifests?: SharedSourceManifestService,
): Promise<void> {
  const directory = device ?? await serverDirectoryProvider(sharedManifests);
  app.get<{ Querystring: { include?: string; refresh?: string } }>("/api/database-directory", { preHandler: app.authenticate }, async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const value = await directory(request.authAccount!.id, request.query.include === "capability-matrix", request.query.refresh === "1");
    return value ?? reply.code(503).send({ error: "directory_unavailable" });
  });

  app.get<{ Querystring: { status?: HandbookCapabilityStatus; accessStatus?: HandbookCapabilityStatus; query?: string; limit?: string } }>(
    "/api/database-directory/capability-matrix", { preHandler: app.authenticate }, async (request, reply) => {
      reply.header("cache-control", "private, no-store");
      const matrix = (await directory(request.authAccount!.id, true))?.capabilityMatrix;
      if (!matrix) return reply.code(503).send({ error: "directory_unavailable" });
      const { query, limit } = request.query;
      const status = request.query.status ?? request.query.accessStatus;
      const matches = filterCapabilities(matrix, { ...(status && { status }), ...(query && { query }) });
      return {
        summary: { ...matrix.summary, total: matrix.totalEntries },
        entries: matches.slice(0, limit ? Math.max(1, Math.min(matrix.totalEntries, Number(limit))) : matrix.totalEntries),
      };
    });
}
