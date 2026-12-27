import type { DeviceIndexProgress } from "./search-match.tsx";
import { createJsonWriter, type ApiRequest } from "./api-request.ts";
import { desktopHost } from "./desktop-host.ts";
import type { ProjectMemoryEntry, ProjectMemoryKind, EpistemicStatus } from "../../backend/src/manuscripts/project-memory-service.ts";
import type { DocumentPageMapping, DocumentTranslation, ResolvedPageLocator, PageNumberingStyle, TranslationScopeKind } from "../../backend/src/workspace/reader-scholarly-service.ts";
import type { ManuscriptComment, ManuscriptTrackChange, RevisionBlockDiff, EvidenceImpactReport, EvidenceStance } from "../../backend/src/manuscripts/writing-review-service.ts";
import type { ChangeHistoryEntry } from "../../backend/src/workspace/change-history-service.ts";
import type { TaskCenterSnapshot } from "../../backend/src/tasks/task-center-service.ts";
import type { AcademicSubscription, AcademicSubscriptionItem, SubscriptionKind, SubscriptionTriageStatus } from "../../backend/src/subscriptions/subscriptions-service.ts";
export type { AcademicSubscription, AcademicSubscriptionItem, SubscriptionKind, SubscriptionTriageStatus };

export function translationReviewText(uncertainNotes: unknown, glossarySnapshot: unknown) {
  const notes = Array.isArray(uncertainNotes) ? uncertainNotes.filter(note => typeof note === "string").join("\n") : "";
  const glossary = Array.isArray(glossarySnapshot) ? glossarySnapshot.flatMap(item =>
    typeof item?.term === "string" && typeof item.rendering === "string" ? [item.term + " → " + item.rendering] : []
  ).join("\n") : "";
  return { notes, glossary };
}

export function translationScopeLabel(scope: unknown, text: (cn:string,en:string)=>string) {
  switch (scope) {
    case "document": return text("全文", "Whole document");
    case "page": return text("整页", "Whole page");
    case "paragraph": return text("段落", "Paragraph");
    case "selection": case undefined: case null: return text("节选", "Excerpt");
    default: return text("范围未明", "Unknown scope");
  }
}

import type { GlobalSearchEntityKind, GlobalHybridSearchInput as CoreSearchInput } from "../../backend/src/contracts/global-search.ts";
export type { GlobalSearchEntityKind };
export interface GlobalHybridSearchInput extends CoreSearchInput {
  readonly devicePageOffset?: number;
}
export interface GlobalHybridSearchResponse {
  readonly limitedSources?: boolean;
  readonly deviceIndex?: DeviceIndexProgress;
  readonly moreDevicePages?: boolean;
  readonly devicePages?: { readonly offset: number; readonly more: boolean };
  readonly coverage?: { readonly scope: "bounded_candidates"; readonly semanticVectors: boolean; readonly privateFullTextIndex: false };
  readonly query: string;
  readonly normalizedQuery: string;
  readonly mode: "exact" | "hybrid";
  readonly totalHits: number;
  readonly countsByKind: Record<GlobalSearchEntityKind, number>;
  readonly hits: ReadonlyArray<{
    readonly id: string;
    readonly kind: GlobalSearchEntityKind;
    readonly title: string;
    readonly snippet: string;
    readonly matchKind: "exact" | "variant_folded" | "normalized" | "lexical_similarity" | "semantic_vector";
    readonly matchRange?: readonly [number, number];
    readonly correctionRevision?: number;
    readonly machineOcr?: boolean;
    readonly sharedCorrection?: boolean;
    readonly score: number;
    readonly locator: { readonly source?: {resourceId:string;sourceId:string;artifactId:string;artifactVersionId:string}; readonly deviceKey?: string; readonly libraryId?: string; readonly fileId?: string; readonly sourceId?: string; readonly physicalPage?: number; readonly projectId?: string; readonly manuscriptId?: string; readonly entityId: string };
    readonly updatedAt: string | null;
  }>;
}
export type HistoricalEntityKind = "person" | "place" | "office" | "event" | "work" | "institution" | "concept";
export type EpistemicCertainty = "confirmed" | "probable" | "algorithmic";
export interface HistoricalEntity {
  readonly id: string; readonly projectId: string; readonly entityKind: HistoricalEntityKind; readonly canonicalName: string;
  readonly aliases: readonly string[]; readonly dateStart: string | null; readonly dateEnd: string | null;
  readonly description: string; readonly certainty: EpistemicCertainty; readonly evidenceIds: readonly string[];
  readonly createdAt: string; readonly updatedAt: string;
}
export interface HistoricalRelation {
  readonly id: string; readonly projectId: string; readonly sourceEntityId: string; readonly targetEntityId: string;
  readonly relationType: string; readonly dateLabel: string | null; readonly description: string;
  readonly certainty: EpistemicCertainty; readonly evidenceIds: readonly string[]; readonly createdAt: string; readonly updatedAt: string;
}
export interface HistoricalTimelineEvent {
  readonly id: string; readonly projectId: string; readonly title: string; readonly historicalDateLabel: string;
  readonly ceYearStart: number | null; readonly ceYearEnd: number | null; readonly location: string; readonly summary: string;
  readonly entityIds: readonly string[]; readonly evidenceIds: readonly string[]; readonly certainty: EpistemicCertainty;
  readonly createdAt: string; readonly updatedAt: string;
}
export interface ParallelAlignedUnit { readonly index: number; readonly sourceSegment: string; readonly targetSegment: string; readonly lengthRatio: number; readonly alignmentConfidence: "high" | "medium" | "needs_review"; }
export interface TextTransmissionAnalysis { readonly methodologyNotice: string; readonly algorithmicOverlapScore: number; readonly sharedSegments: readonly string[]; readonly witnessALength: number; readonly witnessBLength: number; readonly epistemicStatus: "algorithmic_similarity_only"; }

export type {
  ProjectMemoryEntry, ProjectMemoryKind, EpistemicStatus,
  DocumentPageMapping, DocumentTranslation, ResolvedPageLocator,
  ManuscriptComment, ManuscriptTrackChange, RevisionBlockDiff, EvidenceImpactReport, EvidenceStance,
  ChangeHistoryEntry, TaskCenterSnapshot,
};

export interface V1WorkstationApi {
  checkSearchEditions?(locators: GlobalHybridSearchResponse["hits"][number]["locator"][], signal: AbortSignal): Promise<boolean>;
  globalSearch(input: GlobalHybridSearchInput, signal?: AbortSignal): Promise<GlobalHybridSearchResponse>;
  importBibliography(input: { rawText?: string; identifier?: string; projectId?: string; offset?: number;
    collectionImage?: import("../../backend/src/directory/collection-image.ts").CollectionImage }): Promise<{
    evidenceId?: string;
    parsedCount: number; importedCount: number; importedSourceIds: string[]; duplicateCount: number; skippedCount: number; skippedOffsets?: number[]; nextOffset: number | null;
  }>;
  listProjectMemory(projectId: string, kind?: ProjectMemoryKind): Promise<ProjectMemoryEntry[]>;
  createProjectMemory(projectId: string, input: { entryKind: ProjectMemoryKind; title: string; content: string; epistemicStatus?: EpistemicStatus; tags?: string[] }): Promise<ProjectMemoryEntry>;
  updateProjectMemory(projectId: string, memoryId: string, input: { title?: string; content?: string; epistemicStatus?: EpistemicStatus; revision: number }): Promise<ProjectMemoryEntry>;
  deleteProjectMemory(projectId: string, memoryId: string): Promise<void>;
  listPageMappings(libraryId: string, fileId: string, sourceId?: string): Promise<DocumentPageMapping[]>;
  createPageMapping(input: { libraryId: string; fileId: string; sourceId: string; physicalStart: number; physicalEnd: number; printedStartNumber?: number; numberingStyle?: PageNumberingStyle; citationPrefix?: string; note?: string }): Promise<{ mapping: DocumentPageMapping }>;
  resolvePhysicalPage(libraryId: string, fileId: string, sourceId: string, physicalPage: number): Promise<ResolvedPageLocator>;
  listTranslations(filter: { fileId?: string; projectId?: string; physicalPage?: number }): Promise<DocumentTranslation[]>;
  saveTranslation(input: { libraryId?: string; fileId?: string; sourceId?: string; projectId?: string; physicalPage?: number; scopeKind?: TranslationScopeKind; sourceLanguage?: string; targetLanguage?: string; sourceText: string; translatedText: string; uncertainNotes?: string[] }): Promise<{ translation: DocumentTranslation }>;
  updateTranslation(id: string, input: { revision: number; translatedText: string }): Promise<DocumentTranslation>;
  alignParallelTexts(sourceText: string, targetText: string): Promise<{ sourceCount: number; targetCount: number; units: ParallelAlignedUnit[] }>;
  analyzeTextTransmission(witnessA: string, witnessB: string, minSpan?: number): Promise<TextTransmissionAnalysis>;
  getHistoryGraph(projectId: string): Promise<{ entities: HistoricalEntity[]; relations: HistoricalRelation[]; timeline: HistoricalTimelineEvent[] }>;
  createHistoryEntity(projectId: string, input: { entityKind: HistoricalEntityKind; canonicalName: string; aliases?: string[]; dateStart?: string; dateEnd?: string; description?: string; certainty?: EpistemicCertainty }): Promise<{ entity: HistoricalEntity }>;
  createHistoryRelation(projectId: string, input: { sourceEntityId: string; targetEntityId: string; relationType: string; dateLabel?: string; description?: string; certainty?: EpistemicCertainty }): Promise<{ relation: HistoricalRelation }>;
  createTimelineEvent(projectId: string, input: { title: string; historicalDateLabel?: string; ceYearStart?: number; ceYearEnd?: number; location?: string; summary?: string; certainty?: EpistemicCertainty }): Promise<{ event: HistoricalTimelineEvent }>;
  getManuscriptReviewer(manuscriptId:string):Promise<{login:string;accountId:string}>;
  listManuscriptComments(manuscriptId: string): Promise<ManuscriptComment[]>;
  addManuscriptComment(manuscriptId: string, input: { blockId: string; anchorQuote?: string; body: string }): Promise<ManuscriptComment>;
  resolveManuscriptComment(manuscriptId: string, commentId: string, status: "open" | "resolved"): Promise<ManuscriptComment>;
  listTrackChanges(manuscriptId: string): Promise<ManuscriptTrackChange[]>;
  recordTrackChange(manuscriptId: string, input: { blockId: string; changeKind: "insert" | "delete" | "replace"; beforeText: string; afterText: string }): Promise<ManuscriptTrackChange>;
  decideTrackChange(manuscriptId: string, changeId: string, decision: "accepted" | "rejected"): Promise<ManuscriptTrackChange>;
  diffManuscriptRevisions(manuscriptId: string, from: number, to: number): Promise<{
    fromRevision: number; toRevision: number; diffs: RevisionBlockDiff[];
    nonTextChanges?: { pageSettings: boolean; review: boolean; blocks: number; order: boolean };
  }>;
  detectEvidenceImpact(projectId: string): Promise<EvidenceImpactReport>;
  listChangeHistory(limit?: number, entityType?: "translation", page?: {resourceId:string; sourceId:string; physicalPage:number}): Promise<{ entries: ChangeHistoryEntry[]; limitedSources?: boolean }>;
  undoChange(changeId: string): Promise<{ undone: ChangeHistoryEntry; undoRecord: ChangeHistoryEntry }>;
  listSubscriptions(): Promise<AcademicSubscription[]>;
  createSubscription(input: { title: string; kind: SubscriptionKind; queryOrUrl: string; sourceKeys?: string[]; checkIntervalMinutes?: number; maxLlmCostUsd?: number; targetProjectId?: string | null }): Promise<{ subscription: AcademicSubscription }>;
  setSubscriptionActive(id: string, active: boolean): Promise<AcademicSubscription>;
  checkSubscriptionNow(id: string): Promise<{ newItems: number; totalItems: number; status: string }>;
  listSubscriptionItems(filter?: { subscriptionId?: string; triageStatus?: SubscriptionTriageStatus }): Promise<AcademicSubscriptionItem[]>;
  triageSubscriptionItem(itemId: string, input: { status: SubscriptionTriageStatus; projectId?: string }): Promise<AcademicSubscriptionItem>;
  getTaskCenter(onlyActive?: boolean): Promise<TaskCenterSnapshot>;
  controlTaskCheckpoint(id: string, action: "pause" | "resume" | "cancel"): Promise<unknown>;
}

export function createV1WorkstationApi(request: ApiRequest): V1WorkstationApi {
  const write = createJsonWriter(request);
  return {
    globalSearch: (input, signal) => write("/api/search/global", "POST", input, signal),
    // Device keys must never be posted to a cloud endpoint.
    async checkSearchEditions(locators, signal) {
      const core = desktopHost()?.localCore;
      if (!core) throw new Error("device_unavailable");
      signal.throwIfAborted();
      const id = core.cancelSearch ? crypto.randomUUID() : undefined;
      const cancel = () => { if (id) void core.cancelSearch?.(id).catch(() => {}); };
      signal.addEventListener("abort", cancel, {once:true});
      try {
        const reply = await core.request({method:"POST",path:"/api/search/global",body:{checkSearchEditions:locators}},id);
        signal.throwIfAborted();
        if (!reply.ok || reply.value.statusCode !== 200) throw new Error("search_unavailable");
        return (reply.value.body as {valid?:unknown})?.valid === true;
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
    importBibliography: (input) => write("/api/research/bibliography/import", "POST", input),
    listProjectMemory: (projectId, kind) => request<{ entries: ProjectMemoryEntry[] }>(`/api/research-projects/${encodeURIComponent(projectId)}/memory${kind ? `?kind=${encodeURIComponent(kind)}` : ""}`).then((r) => r.entries),
    createProjectMemory: (projectId, input) => write<{ entry: ProjectMemoryEntry }>(`/api/research-projects/${encodeURIComponent(projectId)}/memory`, "POST", input).then((r) => r.entry),
    updateProjectMemory: (projectId, memoryId, input) => write<{ entry: ProjectMemoryEntry }>(`/api/research-projects/${encodeURIComponent(projectId)}/memory/${encodeURIComponent(memoryId)}`, "PATCH", input).then((r) => r.entry),
    deleteProjectMemory: (projectId, memoryId) => request(`/api/research-projects/${encodeURIComponent(projectId)}/memory/${encodeURIComponent(memoryId)}`, { method: "DELETE" }).then(() => undefined),
    listPageMappings: (libraryId, fileId, sourceId) => {
      const qs = new URLSearchParams({ libraryId, fileId, ...(sourceId ? { sourceId } : {}) });
      return request<{ mappings: DocumentPageMapping[] }>(`/api/reader/page-mappings?${qs}`).then((r) => r.mappings);
    },
    createPageMapping: (input) => write("/api/reader/page-mappings", "POST", input),
    resolvePhysicalPage: (libraryId, fileId, sourceId, physicalPage) => {
      const qs = new URLSearchParams({ libraryId, fileId, sourceId, physicalPage: String(physicalPage) });
      return request(`/api/reader/page-mappings/resolve?${qs}`);
    },
    listTranslations: (filter) => {
      const qs = new URLSearchParams();
      if (filter.fileId) qs.set("fileId", filter.fileId);
      if (filter.projectId) qs.set("projectId", filter.projectId);
      if (filter.physicalPage !== undefined) qs.set("physicalPage", String(filter.physicalPage));
      return request<{ translations: DocumentTranslation[] }>(`/api/reader/translations?${qs}`).then((r) => r.translations);
    },
    saveTranslation: (input) => write("/api/reader/translations", "POST", input),
    updateTranslation: (id, input) => write<{ translation: DocumentTranslation }>(`/api/reader/translations/${encodeURIComponent(id)}`, "PATCH", input).then(result => result.translation),
    alignParallelTexts: (sourceText, targetText) => write("/api/history/align-parallel", "POST", { sourceText, targetText }),
    analyzeTextTransmission: (witnessA, witnessB, minSpan) => write("/api/history/text-transmission", "POST", { witnessA, witnessB, ...(minSpan ? { minSpan } : {}) }),
    getHistoryGraph: (projectId) => request(`/api/research-projects/${encodeURIComponent(projectId)}/history-graph`),
    createHistoryEntity: (projectId, input) => write(`/api/research-projects/${encodeURIComponent(projectId)}/history-entities`, "POST", input),
    createHistoryRelation: (projectId, input) => write(`/api/research-projects/${encodeURIComponent(projectId)}/history-relations`, "POST", input),
    createTimelineEvent: (projectId, input) => write(`/api/research-projects/${encodeURIComponent(projectId)}/timeline-events`, "POST", input),
    // Only the signed-in session or its offline lease can supply the reviewer's login.
    async getManuscriptReviewer() {
      const {account}=await request<{account:{id:string;loginName?:string}}>("/api/auth/session");
      const login=account?.loginName;
      if (!account?.id || typeof login!=="string" || !login || login.trim()!==login || login.length>254 ||
          /[\u0000-\u001f]/u.test(login)) throw new Error("reviewer_unavailable");
      return {login,accountId:account.id};
    },
    listManuscriptComments: (id) => request<{ comments: ManuscriptComment[] }>(`/api/manuscripts/${encodeURIComponent(id)}/comments`).then((r) => r.comments),
    addManuscriptComment: (id, input) => write<{ comment: ManuscriptComment }>(`/api/manuscripts/${encodeURIComponent(id)}/comments`, "POST", input).then((r) => r.comment),
    resolveManuscriptComment: (id, commentId, status) => write<{ comment: ManuscriptComment }>(`/api/manuscripts/${encodeURIComponent(id)}/comments/${encodeURIComponent(commentId)}`, "PATCH", { status }).then((r) => r.comment),
    listTrackChanges: (id) => request<{ trackChanges: ManuscriptTrackChange[] }>(`/api/manuscripts/${encodeURIComponent(id)}/track-changes`).then((r) => r.trackChanges),
    recordTrackChange: (id, input) => write<{ trackChange: ManuscriptTrackChange }>(`/api/manuscripts/${encodeURIComponent(id)}/track-changes`, "POST", input).then((r) => r.trackChange),
    decideTrackChange: (id, changeId, decision) => write<{ trackChange: ManuscriptTrackChange }>(`/api/manuscripts/${encodeURIComponent(id)}/track-changes/${encodeURIComponent(changeId)}`, "PATCH", { decision }).then((r) => r.trackChange),
    diffManuscriptRevisions: (id, from, to) => request(`/api/manuscripts/${encodeURIComponent(id)}/revisions/diff?from=${from}&to=${to}`),
    detectEvidenceImpact: (projectId) => request(`/api/research-projects/${encodeURIComponent(projectId)}/evidence-impact`),
    listChangeHistory: (limit = 50, entityType, page) => {
      const query = new URLSearchParams({limit:String(limit), ...(entityType && {entityType}),
        ...(page && {fileId:page.resourceId,sourceId:page.sourceId,physicalPage:String(page.physicalPage)})});
      return request<{ entries: ChangeHistoryEntry[]; limitedSources?: boolean }>(`/api/history/changes?${query}`);
    },
    undoChange: (changeId) => write(`/api/history/changes/${encodeURIComponent(changeId)}/undo`, "POST", {}),
    listSubscriptions: () => request<{ subscriptions: AcademicSubscription[] }>("/api/subscriptions").then((r) => r.subscriptions),
    createSubscription: (input) => write("/api/subscriptions", "POST", input),
    setSubscriptionActive: (id, active) => write<{ subscription: AcademicSubscription }>(`/api/subscriptions/${encodeURIComponent(id)}/active`, "PATCH", { active }).then((r) => r.subscription),
    checkSubscriptionNow: (id) => write(`/api/subscriptions/${encodeURIComponent(id)}/check`, "POST", {}),
    listSubscriptionItems: (filter) => {
      const qs = new URLSearchParams();
      if (filter?.subscriptionId) qs.set("subscriptionId", filter.subscriptionId);
      if (filter?.triageStatus) qs.set("triageStatus", filter.triageStatus);
      return request<{ items: AcademicSubscriptionItem[] }>(`/api/subscriptions/items?${qs}`).then((r) => r.items);
    },
    triageSubscriptionItem: (itemId, input) => write<{ item: AcademicSubscriptionItem }>(`/api/subscriptions/items/${encodeURIComponent(itemId)}/triage`, "POST", input).then((r) => r.item),
    getTaskCenter: (onlyActive = false) => request(`/api/task-center?onlyActive=${onlyActive}`),
    controlTaskCheckpoint: (id, action) => write(`/api/task-center/checkpoints/${encodeURIComponent(id)}/control`, "POST", { action }),
  };
}
