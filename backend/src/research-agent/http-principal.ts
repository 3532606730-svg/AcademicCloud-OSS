import type { FastifyRequest } from "fastify";
import { ResearchAgentStoreError } from "./store.js";

export function researchPrincipal(request: FastifyRequest) {
  if (!request.authPrincipal) throw new ResearchAgentStoreError("unauthenticated");
  return request.authPrincipal;
}
