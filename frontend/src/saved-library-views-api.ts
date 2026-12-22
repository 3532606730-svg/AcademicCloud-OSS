import { jsonRequest, type ApiRequest } from "./api-request.ts";
import type { LibrarySearchFilters, LibrarySearchPage, LibrarySearchSort } from "./api.ts";

export interface SavedLibraryViewDefinition {
  version: 1;
  query: string;
  filters: LibrarySearchFilters;
  sort: LibrarySearchSort;
}

interface SavedLibraryViewInput {
  name: string;
  libraryId: string;
  definition: SavedLibraryViewDefinition;
  position: number;
  revision: number;
}

export interface SavedLibraryView extends SavedLibraryViewInput {
  id: string;
  archivedAt: string | null;
}

export function createSavedLibraryViewsApi(request: ApiRequest) {
  const root = "/api/workspace/saved-library-views";
  const item = (id: string) => `${root}/${encodeURIComponent(id)}`;
  return {
    list: (signal: AbortSignal) => request<{ views: SavedLibraryView[] }>(root + "?includeArchived=true", { signal }),
    save: (id: string, input: SavedLibraryViewInput) => request<{ view: SavedLibraryView }>(item(id), jsonRequest("PUT", input)),
    archive: (view: SavedLibraryView, archived: boolean) => request<{ view: SavedLibraryView }>(item(view.id) + "/archive", jsonRequest("PATCH", { revision: view.revision, archived })),
    results: (view: SavedLibraryView, signal: AbortSignal, cursor?: string) => {
      const params = new URLSearchParams({ revision: String(view.revision) });
      if (cursor) params.set("cursor", cursor);
      return request<LibrarySearchPage>(item(view.id) + "/results?" + params, { signal });
    },
  };
}

export type SavedLibraryViewsApi = ReturnType<typeof createSavedLibraryViewsApi>;
