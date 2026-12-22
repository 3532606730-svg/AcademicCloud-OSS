import type { ApiRequest } from "./api-request.ts";
import type { DatabaseDirectory } from "../../backend/src/directory/directory-model.ts";

export type { DatabaseDirectory, DirectoryEntry, DirectoryPlace } from "../../backend/src/directory/directory-model.ts";

import type { HandbookCapabilityEntry } from "../../backend/src/directory/matrix-model.ts";

export interface DatabaseDirectoryApi {
  /** 数据库导航 data for signed-in members (ADR-060). */
  load(signal?: AbortSignal, refresh?: boolean): Promise<DatabaseDirectory>;
  capability?(id: string, signal?: AbortSignal): Promise<HandbookCapabilityEntry | null>;
}

export function createDatabaseDirectoryApi(request: ApiRequest): DatabaseDirectoryApi {
  return {
    load: (signal, refresh) => request<DatabaseDirectory>(refresh ? "/api/database-directory?refresh=1" : "/api/database-directory", signal ? { signal } : {}),
    capability: async (id, signal) => {
      const result = await request<{ entries: HandbookCapabilityEntry[] }>(
        "/api/database-directory/capability-matrix?query=" + encodeURIComponent(id), signal ? { signal } : {});
      return result.entries.find(entry => entry.handbookId === id) ?? null;
    },
  };
}
