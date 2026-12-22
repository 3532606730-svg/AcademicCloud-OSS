import type { DeviceIndexProgress } from "./search-match.tsx";
import { jsonRequest, type ApiRequest } from "./api-request.ts";
import type { LibraryTextStates } from "../../backend/src/retrieval/document-text-model.ts";
import type { LibraryPassagesResult, TextSearchDocument, TextSearchResult as SharedTextSearchResult } from "../../backend/src/retrieval/document-text-model.ts";
import type { SharedReaderPageResult, SharedReaderPassagesInput, SharedReaderPassagesResult, SharedReaderTextSource } from "../../backend/src/retrieval/shared-reader-text-model.ts";

export type { SharedReaderPageText, SharedReaderPassage, SharedReaderPageResult, SharedReaderPassagesResult } from "../../backend/src/retrieval/shared-reader-text-model.ts";
export interface SharedReaderTextApi {
  sharedPage(input: SharedReaderTextSource & { page: number }, signal?: AbortSignal): Promise<SharedReaderPageResult>;
  sharedPassages(input: SharedReaderPassagesInput, signal?: AbortSignal): Promise<SharedReaderPassagesResult>;
}

export type { LibraryPassage, LibraryPassagesResult, TextCoverage, TextSearchDocument, TextSearchPage } from "../../backend/src/retrieval/document-text-model.ts";
export type TextSearchResult = (Omit<SharedTextSearchResult, "documents"> | { scope: "device_index"; devicePages?: {offset:number; nextOffset:number | null} }) & {
  documents: Array<Omit<TextSearchDocument,"pages"> & { atLeast?: boolean;
    pages: Array<TextSearchDocument["pages"][number] & { fromDevice?: boolean }> }>;
  indexes?: { cloud?: "available" | "partial" | "offline" | "unavailable" | "unsearchable"; device: "available" | "unavailable" | DeviceIndexProgress };
};

export interface DocumentTextApi extends Partial<SharedReaderTextApi> {
  failedExtractions?(libraryId:string, cursor?:string, signal?:AbortSignal):Promise<LibraryTextStates>;
  retryExtraction?(libraryId:string, fileId:string, sourceId:string, signal?:AbortSignal):Promise<{queued:true}>;
  /** Full-text search over the Library's shared document text (ADR-059 §7). */
  search(libraryId: string, query: string, signal?: AbortSignal, mode?: "exact", offset?: number | {devicePageOffset:number}): Promise<TextSearchResult>;
  /** Server-side retrieval for a Library question; the answer route reloads these refs itself (ADR-059 §8). */
  passages(libraryId: string, question: string, signal?: AbortSignal): Promise<LibraryPassagesResult>;
}

export function createDocumentTextApi(request: ApiRequest): DocumentTextApi {
  return {
    failedExtractions: (libraryId,cursor,signal) => request<LibraryTextStates>(
      `/api/libraries/${encodeURIComponent(libraryId)}/search/text-states?${new URLSearchParams({state:"text_failed",...(cursor && {cursor})})}`,
      signal ? {signal} : {}),
    retryExtraction: (libraryId,fileId,sourceId,signal) => request<{queued:true}>(
      `/api/libraries/${encodeURIComponent(libraryId)}/text-processing/retry`,jsonRequest("POST",{fileId,sourceId,stage:"text_failed"},signal)),
    sharedPage: (input, signal) => request<SharedReaderPageResult>(`/api/reader/shared-text?${new URLSearchParams({ resourceId: input.resourceId, sourceId: input.sourceId, page: String(input.page) })}`, signal ? { signal } : {}),
    sharedPassages: (input, signal) => request<SharedReaderPassagesResult>("/api/reader/shared-text/passages",
      jsonRequest("POST", input, signal)),
    search: (libraryId, query, signal, mode, offset) => request<TextSearchResult>(
      `/api/libraries/${encodeURIComponent(libraryId)}/text-search?${new URLSearchParams({ q: query, ...(mode && {mode}), ...(typeof offset === "object" ? {devicePageOffset:String(offset.devicePageOffset)} : offset && {offset:String(offset)}) }).toString()}`, signal ? { signal } : {}),
    passages: (libraryId, question, signal) => request<LibraryPassagesResult>(`/api/libraries/${encodeURIComponent(libraryId)}/passages`,
      jsonRequest("POST", { question }, signal)),
  };
}
