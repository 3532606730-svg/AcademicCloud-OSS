import type { ApiRequest } from "./api-request.ts";
import type { SourceVersion } from "../../backend/src/research-agent/contracts.ts";
/** An advisory, server-verified locator, never an execution grant or evidence. */
export interface AgentSourceLocator { source: SourceVersion; libraryId: string | null }
export interface AgentContextApi { source(resourceId: string, sourceId: string, signal?: AbortSignal): Promise<AgentSourceLocator> }
export function createAgentContextApi(request: ApiRequest): AgentContextApi {
  return { source: (resourceId, sourceId, signal) => {
    const query = new URLSearchParams({ resourceId, sourceId });
    return request<AgentSourceLocator>(`/api/research-agent/context/source?${query}`, signal ? { signal } : {});
  } };
}
