import { jsonRequest, type ApiRequest } from "./api-request.ts";
export interface InboxSource {
  libraryId: string | null;
  fileId: string;
  sourceId: string;
  title: string;
  originalFilename: string;
  kind: "library" | "upload";
}

export interface InboxItem {
  id: string;
  state: "pending" | "project" | "archived" | "discarded";
  revision: number;
  createdAt: string;
  projectId: string | null;
  source: InboxSource | null;
  upload: {
    resolution: "new_record" | "existing_record" | null;
    review: "submitted" | "approved" | "rejected" | "withdrawn" | null;
    existing: InboxSource | null;
    titleHint: { value: string; basis: "filename" } | null;
  } | null;
}

export function createResearchInboxApi(request: ApiRequest) {
  const root = "/api/workspace/research-inbox";
  const path = (id: string) => `${root}/${encodeURIComponent(id)}`;
  return {
    list: (signal: AbortSignal, beforeId?: string) => request<{ items: InboxItem[]; nextBeforeId: string | null }>(
      beforeId ? `${root}?beforeId=${encodeURIComponent(beforeId)}` : root, { signal }),
    capture: (libraryId: string, fileId: string) => request<{ item: InboxItem }>(root, jsonRequest("POST", { libraryId, fileId })),
    duplicates: (id: string, signal: AbortSignal) => request<{ matches: InboxSource[]; limited: boolean }>(path(id) + "/duplicates", { signal }),
    triage: (item: InboxItem, state: InboxItem["state"], projectId?: string) => request<{ item: InboxItem }>(path(item.id), jsonRequest("PATCH", { revision: item.revision, state, projectId })),
    resolveUpload: (item: InboxItem, target?: InboxSource) => request<{ item: InboxItem }>(path(item.id) + "/resolve-upload", jsonRequest("POST", target ? { revision: item.revision, choice: "existing_record",
        target: { libraryId: target.libraryId, fileId: target.fileId, sourceId: target.sourceId } }
        : { revision: item.revision, choice: "new_record" })),
  };
}

export type ResearchInboxApi = ReturnType<typeof createResearchInboxApi>;
