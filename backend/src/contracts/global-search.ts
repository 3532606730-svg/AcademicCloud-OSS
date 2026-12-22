export const GLOBAL_SEARCH_KINDS = [
  "library_holding", "library_page", "page_note", "evidence_card", "project", "project_memory", "translation", "transcription", "manuscript",
] as const;
export type GlobalSearchEntityKind = typeof GLOBAL_SEARCH_KINDS[number];

export type GlobalSearchMode = "exact" | "hybrid";
export interface GlobalHybridSearchInput {
  readonly query: string;
  readonly mode?: GlobalSearchMode;
  readonly kinds?: readonly GlobalSearchEntityKind[];
  readonly libraryId?: string;
  readonly projectId?: string;
  readonly limit?: number;
}
