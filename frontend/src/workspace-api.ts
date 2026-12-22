import { createJsonWriter, type ApiRequest } from "./api-request.ts";
import type { MaterialClass } from "./api.ts";

export interface WorkspaceResource {
  artifactId?: string;
  artifactVersionId?: string;
  resourceId: string; title: string; mediaType: string | null; libraryId: string | null; sourceId: string;
  /** Nullable saved catalogue facts; older resource DTOs may omit them. */
  authorLabels?: string[] | null; contributorLabels?: string[] | null; date?: string | null; materialClass?: MaterialClass | null;
}
export interface ReadingState { resourceId: string; status: "queued" | "reading" | "finished" | null; important: boolean; toCite: boolean; revision: number; updatedAt: string }
export interface ResearchCollection { id: string; parentId?: string | null; name: string; revision: number; archivedAt: string | null; createdAt: string; updatedAt: string; itemCount: number | null }
export interface CollectionItem { collectionId: string; resourceId: string; createdAt: string }
export interface ResourceTag { id: string; name: string; revision: number; archivedAt: string | null; createdAt: string; updatedAt: string; itemCount: number }
export interface TagItem { tagId: string; resourceId: string; createdAt: string }
export interface PageNote { id: string; resourceId: string; sourceId: string; physicalPage: number; locator: string | null; body: string; revision: number; createdAt: string; updatedAt: string; deletedAt: string | null }
export interface WorkspacePage<T> { items: T[]; nextBeforeId: string | null; resources: WorkspaceResource[]; coverage?: "authorized_device_sources" }
export interface ResourceWorkspace { resource: WorkspaceResource; reading: ReadingState | null; collectionIds: string[]; tagIds?: string[] | null }
export interface ReaderProgress { resourceId: string; sourceId: string; physicalPage: number; revision: number; updatedAt: string }
/** Normalized unrotated page coordinates from upper-left. */
export interface HighlightRect { x: number; y: number; width: number; height: number }
export type HighlightColor = "yellow" | "green" | "blue" | "pink";
export interface TextHighlight { id: string; resourceId: string; sourceId: string; physicalPage: number; text: string; rects: HighlightRect[]; color: HighlightColor; revision: number; createdAt: string; updatedAt: string; deletedAt: string | null }
export interface WorkspaceApi {
  progress(resourceId: string, signal?: AbortSignal): Promise<ReaderProgress | null>;
  saveProgress(resourceId: string, input: Pick<ReaderProgress, "sourceId" | "physicalPage" | "revision">): Promise<ReaderProgress>;
  recent(beforeId?: string, signal?: AbortSignal): Promise<WorkspacePage<ReaderProgress>>;
  highlights(filter: { resourceId: string; sourceId: string; deleted?: boolean; beforeId?: string }, signal?: AbortSignal): Promise<Pick<WorkspacePage<TextHighlight>, "items" | "nextBeforeId">>;
  createHighlight(input: Pick<TextHighlight, "resourceId" | "sourceId" | "physicalPage" | "text" | "rects" | "color">): Promise<TextHighlight>;
  updateHighlight(highlight: TextHighlight, input: { color: HighlightColor; deleted: boolean }): Promise<TextHighlight>;
  collections(signal?: AbortSignal): Promise<ResearchCollection[]>;
  createCollection(name: string, parentId?: string | null): Promise<ResearchCollection>;
  updateCollection(collection: ResearchCollection, name: string, archived: boolean, parentId?: string | null): Promise<ResearchCollection>;
  collectionItems(id: string, beforeId?: string, signal?: AbortSignal): Promise<WorkspacePage<CollectionItem>>;
  setCollectionItem(collection: ResearchCollection, resourceId: string, included: boolean): Promise<ResearchCollection>;
  tags?(signal?: AbortSignal): Promise<ResourceTag[]>;
  createTag?(name: string): Promise<ResourceTag>;
  updateTag?(tag: ResourceTag, name: string, archived: boolean): Promise<ResourceTag>;
  tagItems?(id: string, beforeId?: string, signal?: AbortSignal): Promise<WorkspacePage<TagItem>>;
  setTagItem?(tag: ResourceTag, resourceId: string, included: boolean): Promise<ResourceTag>;
  resource(resourceId: string, signal?: AbortSignal): Promise<ResourceWorkspace>;
  saveReading(resourceId: string, state: Pick<ReadingState, "status" | "important" | "toCite" | "revision">): Promise<ReadingState>;
  reading(beforeId?: string, signal?: AbortSignal): Promise<WorkspacePage<ReadingState>>;
  notes(filter: { resourceId?: string; deleted?: boolean; beforeId?: string }, signal?: AbortSignal): Promise<WorkspacePage<PageNote>>;
  note(id: string, signal?: AbortSignal): Promise<{ note: PageNote; resource: WorkspaceResource | null }>;
  createNote(input: Pick<PageNote, "resourceId" | "sourceId" | "physicalPage" | "locator" | "body">): Promise<PageNote>;
  updateNote(note: PageNote, input: Pick<PageNote, "body" | "locator"> & { deleted: boolean }): Promise<PageNote>;
}
export function createWorkspaceApi(request: ApiRequest): WorkspaceApi {
  const root = "/api/workspace";
  const enc = encodeURIComponent;
  const body = createJsonWriter(request, root);
  const get = <T>(path: string, signal?: AbortSignal) => request<T>(root + path, signal ? { signal } : {});
  const query = (input: Record<string, string | boolean | undefined>) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(input)) if (value !== undefined) params.set(key, String(value));
    return params.size ? `?${params}` : "";
  };
  return {
    progress: (resourceId, signal) => get<{ progress: ReaderProgress | null }>(`/resources/${enc(resourceId)}/progress`, signal).then((r) => r.progress),
    saveProgress: (resourceId, input) => body<{ progress: ReaderProgress }>(`/resources/${enc(resourceId)}/progress`, "PUT", input).then((r) => r.progress),
    recent: (beforeId, signal) => get(`/recent${query({ beforeId })}`, signal),
    highlights: (filter, signal) => get(`/highlights${query(filter)}`, signal),
    createHighlight: (input) => body<{ highlight: TextHighlight }>("/highlights", "POST", input).then((r) => r.highlight),
    updateHighlight: (h, input) => body<{ highlight: TextHighlight }>(`/highlights/${enc(h.id)}`, "PATCH", { ...input, revision: h.revision }).then((r) => r.highlight),
    collections: (signal) => get<{ collections: ResearchCollection[] }>("/collections", signal).then((r) => r.collections),
    createCollection: (name, parentId) => body<{ collection: ResearchCollection }>("/collections", "POST", { name, ...(parentId === undefined ? {} : { parentId }) }).then((r) => r.collection),
    updateCollection: (c, name, archived, parentId) => body<{ collection: ResearchCollection }>(`/collections/${enc(c.id)}`, "PATCH", { name, archived, revision: c.revision, ...(parentId === undefined ? {} : { parentId }) }).then((r) => r.collection),
    collectionItems: (id, beforeId, signal) => get(`/collections/${enc(id)}/items${query({ beforeId })}`, signal),
    setCollectionItem: (collection, resourceId, included) => body<{ collection: ResearchCollection }>(`/collections/${enc(collection.id)}/items/${enc(resourceId)}`, "PUT", { included, revision: collection.revision }).then((r) => r.collection),
    tags: (signal) => get<{ tags: ResourceTag[] }>("/tags", signal).then((r) => r.tags),
    createTag: (name) => body<{ tag: ResourceTag }>("/tags", "POST", { name }).then((r) => r.tag),
    updateTag: (tag, name, archived) => body<{ tag: ResourceTag }>(`/tags/${enc(tag.id)}`, "PATCH", { name, archived, revision: tag.revision }).then((r) => r.tag),
    tagItems: (id, beforeId, signal) => get(`/tags/${enc(id)}/items${query({ beforeId })}`, signal),
    setTagItem: (tag, resourceId, included) => body<{ tag: ResourceTag }>(`/tags/${enc(tag.id)}/items/${enc(resourceId)}`, "PUT", { included, revision: tag.revision }).then((r) => r.tag),
    resource: (resourceId, signal) => get(`/resources/${enc(resourceId)}`, signal),
    saveReading: (resourceId, state) => body<{ reading: ReadingState }>(`/resources/${enc(resourceId)}/reading`, "PUT", state).then((r) => r.reading),
    reading: (beforeId, signal) => get(`/reading${query({ beforeId })}`, signal),
    notes: (filter, signal) => get(`/notes${query(filter)}`, signal),
    note: (id, signal) => get(`/notes/${enc(id)}`, signal),
    createNote: (input) => body<{ note: PageNote }>("/notes", "POST", input).then((r) => r.note),
    updateNote: (note, input) => body<{ note: PageNote }>(`/notes/${enc(note.id)}`, "PATCH", { ...input, revision: note.revision }).then((r) => r.note),
  };
}
