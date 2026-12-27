import type { DesktopOcrAnalysis, DesktopOcrStrategy, ReaderOcrRegion } from "@academiccloud/compute-contracts";
import type { ReaderTextBox } from "./shared-reader-text.ts";
import type { LocalPdfSource } from "./local-pdf-transport.ts";
import type { Account, CitationLocator, CitationResult, CitationStyleId } from "./api.ts";
import type { DeviceSyncBridge } from "./desktop-sync.tsx";
import type { PdfHighlight } from "./pdf-reader.tsx";
import type { ManuscriptDetailView, ManuscriptDocumentV1 } from "../../backend/src/contracts/manuscripts.ts";
import type { LocalResearchCapabilities, LocalResearchOutcome, LocalResearchRequest } from "@academiccloud/compute-contracts/local-research";

interface DesktopOriginalRequest {
  resourceId: string;
  sourceId: string;
  libraryId: string | null;
}

export interface WatchedBibliographyFile {
  id:string; name:string; version:string; state:"pending"|"processed"|"too_large"; added?:number; duplicates?:number;
}

export type DesktopPageOcr = (
  | { state: "unavailable" | "empty"; savedRegions?: ReaderOcrRegion[] }
  | { state: "ready"; engine?: string; modelVersion?: string | null; service?: { id: string; name: string; host: string; revision: number }; savedRegions?: ReaderOcrRegion[]; region?: ReaderOcrRegion; physicalPage: number; text: string; language: string; engineVersion: string; truncated: boolean; geometry?: { imageWidth: number; imageHeight: number; rotation: number; lineBoxes: ReaderTextBox[] }; revision?:number; correctedText?:string; correctedAt?:string }
) & { analysis?: DesktopOcrAnalysis; strategy?: DesktopOcrStrategy;
  emptyRescan?: { missingWindowsLanguages?: string[]; text?: string; strategy: DesktopOcrStrategy; engine: string; engineVersion: string } };

export interface DesktopOriginal {
  kind: "ready";
  handle: string;
  size: number;
  offlineSaved?: boolean;
}

type DesktopOriginalResult = DesktopOriginal | { kind: "missing" | "busy" | "failed" }
  | { kind: "limit"; reason?: "size" | "space" };

export interface OfflineOriginal { key: string; title: string; size: number; expiresAt: number; libraryHolding?: boolean }
export interface DesktopOfflineList { state: "offline" | "online" | "unavailable" | "signed_out"; entries: OfflineOriginal[]; language?: "zh-CN" | "en" }
export interface DesktopNoteDraft { id?: string; physicalPage: number; locator: string | null; body: string }
export interface DesktopOfflineNote extends DesktopNoteDraft { id: string; revision: number; pending: boolean; locked: boolean }
type PendingDesktopNote = DesktopNoteDraft & { id: string; revision: number; title: string };
export interface DesktopNoteSync {
  ok: boolean;
  pendingCount?: number;
  pending: (PendingDesktopNote & { issue: "blocked" | "conflict" | null })[];
  conflicts: { local: PendingDesktopNote; latest: null | { body: string; locator: string | null; revision: number; deleted: boolean } }[];
}
export interface DesktopHighlightSync {
  ok: boolean;
  pending: { id: string; title: string; text: string; physicalPage: number | null; issue: "blocked" | "conflict" | null }[];
}
export interface DesktopEvidenceDraft { projectId: string; physicalPage: number; quote: string; analysisNote: string }
export interface DesktopEvidenceList {
  projects: { id: string; title: string }[] | null;
  pending: { requestId: string; projectTitle: string; physicalPage: number; originalText: string; issue: "blocked" | null }[];
}
export interface DesktopEvidenceSync {
  ok: boolean;
  pending: { requestId: string; sourceTitle: string | null; projectTitle: string | null; physicalPage: number | null; issue: "blocked" | null }[];
}

export type DesktopManuscriptDraft = Pick<ManuscriptDetailView, "title" | "citationStyle" | "content">;
type SharedBlock = import("../../backend/src/contracts/shared-manuscript-edits.ts").SharedManuscriptBlock;
export type DesktopSharedDraft = {
  document?:import("../../backend/src/contracts/shared-manuscript-edits.ts").SharedManuscriptDocument;
  documentConflict?:boolean;
  revision:number; original:SharedBlock[]; changes:SharedBlock[]; conflicts:string[];
  editSummary:string; page:number; sugBlockId:string; sugText:string; sugRationale:string; commentOnly:boolean;
  reviewTarget?:{blockId:string; revision:number; parentId?:string; quoteText?:string; trackedSource?:string;
    anchor?:import("../../backend/src/contracts/shared-manuscript-edits.ts").ReviewRange | undefined};
};
export interface DesktopManuscriptEntry {
  id: string;
  title: string;
  projectTitle: string;
  pending: boolean;
  revision: number;
  expiresAt: number;
  issue: "conflict" | "blocked" | "rejected" | "review_pending" | null;
}
export interface DesktopManuscriptComparison {
  base: ManuscriptDetailView;
  local: ManuscriptDetailView;
  cloud: ManuscriptDetailView;
}

export interface CachedOriginalEntry {
  key: string;
  title: string;
  size: number;
  verifiedAt: number;
  expiresAt: number;
  resourceId: string;
  sourceId: string;
  libraryId: string | null;
}
export interface DesktopCacheSummary {
  totalBytes: number;
  maxBytes: number;
  entries: CachedOriginalEntry[];
  stale?: { key: string; size: number; renewable: boolean }[];
  online?: boolean;
  unavailable?: boolean;
}
export type DesktopCacheIntegrity =
  | { state: "empty" | "busy" | "changed" | "unavailable" | "timed_out" }
  | { state: "checked"; checked: number; intact: number; needsRefresh: number; unreadable: number;
    issues: { title: string; problem: "needs_refresh" | "unreadable" }[] };
export interface DesktopComputeCapabilities {
  platform: string;
  cpuModel: string;
  cpuCores: number;
  totalMemoryBytes: number;
  freeMemoryBytes: number;
  gpu: { vendor: string; name: string; vramTotalMiB: number; vramFreeMiB: number | null } | null;
  retentionPolicy: "device_local_only_by_default";
  engines: { id: string; label: string; status: string; cost: "free_local"; accelerator: string; languages?: string[]; version?: string }[];
  probedAt: string;
}
export interface DesktopExportReceipt {
  format: "pdf" | "docx";
  columnLayout?: "writer" | "equalized";
  tocPagination?: "refreshed" | "unverified" | "omitted";
  noteLayout?: "native" | "collected";
  noteTableLayout?: "columnar" | "linear" | "mixed";
  tableNotePagination?: "refreshed" | "unverified";
  sourceKind: "manuscript" | "docx";
  engine: string;
  engineVersion: string;
  title: string;
  outputFileName: string;
  manuscriptId: string | null;
  manuscriptRevision: number | null;
  citationStyle: string | null;
  sourceSha256: string;
  outputSha256: string;
  bytes: number;
  pageCount: number | null;
  characterCount: number;
  footnoteCount: number;
  elapsedMs: number;
  exportedAt: string;
  fidelityReport?: import("../../backend/src/contracts/manuscripts.ts").DocxImportFidelityReport;
}
export type DesktopPdfExportResult =
  | { status: "saved"; receipt: DesktopExportReceipt }
  | { status: "cancelled" | "exists" | "failed"; code?: string };
export interface DesktopSaveManuscriptPdfInput {
  title: string;
  html?: string;
  document?: ManuscriptDocumentV1;
  author?: string | null;
  bibliographyHeading?: string;
  bibliographyEntries?: readonly string[];
  manuscriptId?: string | null;
  manuscriptRevision?: number | null;
  citationStyle?: string | null;
  characterCount?: number;
  footnoteCount?: number;
}
export interface DesktopLocalBookCoverage {
  key: string;
  title: string;
  resourceId: string;
  sourceId: string;
  libraryId: string | null;
  engine: string;
  retention: "device_local";
  pageCount: number;
  processedPages: number;
  nonEmptyNativePages: number;
  nativeScanPending?: boolean;
  layoutReviewPending?: boolean;
  missingTextPagesCount: number;
  missingTextPagesSample: number[];
  ocrPages?: number;
  ocrTextPages?: number;
  recognizedMissingPages?: number;
  ocrEmptyPagesByLanguage?: Record<string, number>;
  ocrReviewPages?: Record<string, number[]>;
  readerBookStrategy?: DesktopOcrStrategy;
  missingWindowsLanguages?: string[];
  ocrPlanning?: DesktopOcrAnalysis["ocrPlanning"];
  fallbackPages?: number;
  reviewPages?: number[];
  reviewPageCount?: number;
  remainingPages?: number;
  /** Pages that an online service did not return. They are asked for again with the next run. */
  failedPages?: number;
  truncatedPages: number;
  totalBytesRead: number;
  elapsedMs: number;
  peakRssKiB: number;
  extractedAt: string;
}
export interface DesktopLocalSearchHit {
  key: string;
  title: string;
  resourceId: string;
  sourceId: string;
  libraryId: string | null;
  physicalPage: number;
  snippet: string;
  matchKind?: "exact" | "normalized" | "variant_folded";
  matchRange?: readonly [number, number];
  textSource?: "native" | "device_ocr" | "private_ocr_correction";
  correctionRevision?:number;
  retention: "device_local";
}
export interface DesktopLocalSearchResult {
  query: string;
  totalHits: number;
  hits: DesktopLocalSearchHit[];
  mode?: "fts5" | "sqlite_literal" | "literal_scan";
  reusedIndex?: boolean;
}
export interface CachedOcrStatus {
  undoToken?: string;
  undonePages?: number;
  skippedBooks?: number;
  fallbackPages?: number;
  language?: string;
  state: "running" | "stopping" | "stopped" | "finished";
  total: number;
  completed: number;
  failed: number;
  searchable: number;
  empty: number;
  reviewPages?: number;
  reason: string | null;
}

export interface DesktopComputeJob {
  jobId: string;
  key: string;
  title: string;
  resourceId: string;
  sourceId: string;
  kind?: "ocr";
  state: "running" | "succeeded" | "failed" | "cancelled";
  processedPages: number;
  /** Pages a recognition service could not read. They count as processed and stay open. */
  failedPages?: number;
  nonEmptyPages: number;
  missingCount: number;
  totalBytesRead: number;
  startedAt: string;
  finishedAt: string | null;
  errorCode: string | null;
}

export type DesktopSearchRebuildState = "ready" | "empty" | "changed" | "busy" | "unavailable";

export interface DesktopDiagnosticEntry {
  operation: "pdf_integrity" | "search_rebuild";
  state: "ok" | "attention" | "empty" | "busy" | "changed" | "timed_out" | "unavailable";
  at: string;
  durationMs: number;
}

export type DesktopDownloadState = "started" | "completed" | "cancelled" | "interrupted";
export type SubscribeDownload = (callback:(event:{key:string;state:DesktopDownloadState} | {key:string;state:"progressing";receivedBytes:number;totalBytes:number})=>void)=>()=>void;

type DesktopWorkstation =
  | { kind: "workspace"; firstRun?: boolean; open(section: import("../../desktop/src/workstation-commands.mjs").PreferenceSection): Promise<boolean>;
    setTheme?(mode: import("./theme.tsx").ThemeMode): void;
    /** Present where the page draws the title row itself: opens the application menu at this place. */
    menu?(x: number, y: number): Promise<void>;
    setAvailableCommands?(ids: string[], paletteShortcut?: string, language?: "zh-CN" | "en"): void;
    subscribeFontCheck?(check: (names:string[]) => Promise<boolean[]>): () => void;
    subscribeDownload?: SubscribeDownload;
    subscribeCommand(callback: (id: string) => void): () => void }
  | { kind: "preferences"; currentSection(): Promise<string | null>; subscribeSection(callback: (section: string) => void): () => void;
    subscribeDownload?: SubscribeDownload;
    openSystemSettings?(target: "fonts" | "language" | "apps"): Promise<boolean>;
    subscribeSession(callback: () => void): () => void; run(id: string): Promise<boolean>;
    openPage(target: { resourceId: string; sourceId: string; page?: number }): Promise<boolean>;
    diagnostics?(): Promise<DesktopDiagnosticEntry[] | null>;
    checkUpdate?(): Promise<DesktopUpdateResult | null>; installUpdate?(version: string): Promise<DesktopUpdateResult | null>; downloadUpdate?(): Promise<boolean>;
    info(): Promise<{ version: string; electron: string; origin: string } | null>; zoom(factor?: number): Promise<number | null> };

type DeviceReply<T> = { ok: true; value: T } | { ok: false; code: string };
export type DesktopUpdateState = "busy" | "unsupported" | "unpublished" | "unavailable" | "current" | "older-release" |
  "manual-install" | "unsigned-client" | "verification-failed" | "available" | "invalid-release" | "check-required" |
  "cancelled" | "missing-installer" | "invalid-installer" | "started" | "storage-failed" | "installation-space" | "temporary-space";
export type DesktopUpdateResult = { state: DesktopUpdateState; version?: string };
export type DesktopModelAllowance = {profileId:string; modelId:string} & (
  | {unlimited:true; expiresAt:null}
  | {unlimited?:false; needsReauthorization?:true; expiresAt:string|null; maxCalls:number; maxCostMicros:number; maxInputTokens:number; maxOutputTokens:number}
);
export type DesktopBudgetInput = {action:"status"} | {action:"revoke"|"authorize";profileId:string} |
  {action:"approve";profileId:string;maxCalls:number;maxInputTokens:number;maxOutputTokens:number;maxCostMicros:number;hours:number|null};
/** The amount of money is the limit that people choose. Requests and tokens only stop a runaway loop. */
export const defaultDeviceAllowance = {
  maxCalls: 10_000, maxInputTokens: 1_000_000_000, maxOutputTokens: 100_000_000, maxCostMicros: 2_000_000, hours: null,
} as const;
export interface DeviceCoreBridge extends DeviceSyncBridge {
  accountAction?(input: {path: string; body?: string}): Promise<{status: number; body: unknown}>;
  cancelSearch?(requestId: string): Promise<boolean>;
  request(input: { method: string; path: string; body?: unknown; expectedAccountId?: string }, searchId?: string): Promise<DeviceReply<{statusCode: number; body: unknown}>>;
  session(): Promise<DeviceReply<{account: Account; connection: "offline" | "online"}>>;
}

interface DesktopHostBridge {
  localCore?: DeviceCoreBridge;
  deviceSettings?: Pick<DeviceCoreBridge, "request" | "session" | "accountAction"> & { budget(input:DesktopBudgetInput):Promise<DeviceReply<DesktopModelAllowance[]>> };
  localResearch?: {
    capabilities(): Promise<LocalResearchCapabilities | null>;
    execute(requestId: string, request: LocalResearchRequest): Promise<LocalResearchOutcome>;
    cancel(requestId: string): Promise<boolean>;
  };
  workstation?: DesktopWorkstation;
  readerLink?: {
    /** Without a page the document opens where it was left. */
    pending(): Promise<{ id: number; resourceId: string; sourceId: string; physicalPage: number | null } | null>;
    seen(id: number): void;
    subscribe(onAvailable: () => void): () => void;
  };
  platform: string;
  saveManuscriptPdf(input: DesktopSaveManuscriptPdfInput): Promise<DesktopPdfExportResult | "saved" | "cancelled" | "exists" | "failed">;
  previewManuscriptPdf?(id: string, input: DesktopSaveManuscriptPdfInput): Promise<
    { status: "ready"; bytes: Uint8Array<ArrayBuffer>; receipt: DesktopExportReceipt } | { status: "busy" | "cancelled" | "failed" | "too_large" }>;
  releaseManuscriptProof?(id: string): Promise<void>;
  saveManuscriptProof?(id: string): Promise<DesktopPdfExportResult | { status: "busy" }>;
  bibliographyFolder?: {
    run(input:{action:"choose"|"stop"|"status"|"import"; projectId:string; id?:string; version?:string; folderId?:string; page?:number}): Promise<
      {ok:false;code:string}|{ok:true;folder:string|null;folderId?:string;unavailable?:boolean;limited?:boolean;page?:number;pageCount?:number;files:WatchedBibliographyFile[]}|
      {ok:true;added:number;duplicates:number;skipped?:number;skippedEntries?:number[];oversizedEntries?:number[]}>;
    subscribe(callback:()=>void):()=>void;
  };
  saveProjectBibliography?(input: { projectId: string; expectedAccountId: string; format: "bibtex" | "ris" }):
    Promise<{ status: "saved"; count: number } | { status: "cancelled" | "exists" | "denied" | "failed" | "busy" }>;
  checkReviewCopy?(input: DesktopSaveManuscriptPdfInput): Promise<
    {status:"matched";comments:number;changes:number} | {status:"different";reason?:"caption_fields"} | {status:"cancelled"|"failed"|"incomplete"}>;
  saveManuscriptDocx?(input: DesktopSaveManuscriptPdfInput): Promise<DesktopPdfExportResult>;
  saveResearchTable?(input: {
    title: string;
    table: Extract<ManuscriptDocumentV1["blocks"][number], {type: "table"}>;
    notes?: readonly import("../../backend/src/contracts/manuscripts.ts").ManuscriptFootnoteRun[];
    format: "xlsx" | "csv";
    zh?: boolean;
  }): Promise<{status: "saved" | "exists" | "cancelled" | "failed"; code?: string}>;
  convertDocxToPdf?(): Promise<DesktopPdfExportResult>;
  manuscripts?: {
    beginShared?(target:{accountId:string; sharedId:string|null; editionId:string; accessScope:string}):Promise<
      {kind:"ready";handle:string;draft:DesktopSharedDraft|null}|{kind:"denied"|"unavailable"}>;
    checkSharedSession?(handle:string, permission:"edit"|"comment"):Promise<boolean>;
    saveShared?(handle:string, draft:DesktopSharedDraft|null):Promise<boolean>;
    releaseShared?(handle:string):Promise<boolean>;
    cache(id: string): Promise<boolean>;
    list(): Promise<DesktopManuscriptEntry[]>;
    open(id: string): Promise<ManuscriptDetailView | null>;
    save(id: string, revision: number, draft: DesktopManuscriptDraft): Promise<ManuscriptDetailView | null>;
    compare(id: string): Promise<DesktopManuscriptComparison | null>;
    keepBoth(id: string, title: string): Promise<boolean>;
    sync(): Promise<{ kind: "ready"; pending: number } | { kind: "unavailable" }>;
  };
  originals?: {
    prepare(source: DesktopOriginalRequest, store?: boolean, title?: string): Promise<DesktopOriginalResult>;
    read(handle: string, begin: number, end: number): Promise<Uint8Array | null>;
    release(handle: string): Promise<void>;
    summary?(): Promise<DesktopCacheSummary>;
    checkIntegrity?(): Promise<DesktopCacheIntegrity>;
    renew?(key: string): Promise<boolean>;
    remove?(key: string): Promise<boolean>;
    clear?(): Promise<{ removed: number; failed: number } | null>;
  };
  compute?: {
    backgroundOcr?: boolean;
    capabilities(force?: boolean): Promise<DesktopComputeCapabilities | null>;
    ocrCapabilities?(force?: boolean): Promise<Pick<DesktopComputeCapabilities, "engines"> | null>;
    coverage(): Promise<DesktopLocalBookCoverage[]>;
    onTextReady?(callback: () => void): () => void;
    extract(key: string): Promise<{ ok: true; coverage: DesktopLocalBookCoverage } | { ok: false; code: string }>;
    ocr?(key: string, method: string | DesktopOcrStrategy): Promise<{ ok: true; coverage: DesktopLocalBookCoverage } | { ok: false; code: string }>;
    cachedOcr?(action: "status" | "start" | "resume" | "stop" | "undo", methodOrUndoToken?: string | DesktopOcrStrategy): Promise<CachedOcrStatus | null>;
    cancelOcr?(jobId: string): Promise<boolean>;
    recognizeReaderBook?(handle: string, strategy: string | DesktopOcrStrategy): Promise<{ ok: true; coverage: DesktopLocalBookCoverage; failedPages?: number; failure?: string } | { ok: false; code: string }>;
    readerBookCoverage?(handle: string): Promise<DesktopLocalBookCoverage | null>;
    cancelReaderBook?(handle: string): Promise<boolean>;
    recognizeReaderPage?(handle: string, physicalPage: number, strategy: string | DesktopOcrStrategy, region?: ReaderOcrRegion): Promise<{ ok: true } | { ok: false; code: string }>;
    readPageOcr?(handle: string, physicalPage: number, region?: ReaderOcrRegion): Promise<DesktopPageOcr>;
    /** The recognised pages of an opened original. A supplement only adds what the PDF's own text lacks. */
    readBookOcr?(handle: string): Promise<{ page: number; text: string; supplement?: true }[] | null>;
    correctPageOcr?(handle:string,physicalPage:number,revision:number,correctedText:string,region?: ReaderOcrRegion):Promise<{ok:true;revision:number}|{ok:false;code:string}>;
    retentionPages?(key: string): Promise<{ physicalPage: number; language: string; engine?: string; engineVersion: string; corrected?: true }[] | null>;
    retainOcr?(key: string, requestId: string): Promise<{ ok: true } | { ok: false; code: string }>;
    agentOcrReport?(preferred?: (import("../../backend/src/drive/document-source.ts").SelectedHolding & { libraryId: string | null })[]): Promise<import("../../backend/src/research-agent/desktop-ocr.ts").DesktopOcrReport | null>;
    runApprovedOcr?(proposalId: string, onProgress?: (progress: { saved:number; total:number }) => void): Promise<{ ok: true; savedPages: number; searchablePages: number; reviewPages?: number } | { ok: false; code: string }>;
    search(query: string, limit?: number): Promise<DesktopLocalSearchResult>;
    rebuildSearch?(): Promise<{ state: DesktopSearchRebuildState }>;
    jobs(): Promise<DesktopComputeJob[]>;
  };
  offline?: {
    list(): Promise<DesktopOfflineList>;
    open(key: string): Promise<DesktopOriginalResult>;
    citation?(handle: string, request: { style: CitationStyleId; locators: CitationLocator[] }): Promise<CitationResult | null>;
    /** Returns to the workstation, to the page being read if there is one. */
    retry(reading?: { key: string; page: number }): Promise<void>;
    show?(): Promise<void>;
    notes?(handle: string): Promise<{ items: DesktopOfflineNote[]; more: boolean } | null>;
    saveNote?(handle: string, draft: DesktopNoteDraft): Promise<boolean>;
    syncNotes?(keepBothId?: string): Promise<DesktopNoteSync>;
    syncSummary?(): Promise<number | null>;
    highlights?(handle: string): Promise<{ items: PdfHighlight[]; more: boolean } | null>;
    addHighlight?(handle: string, draft: Omit<PdfHighlight, "id">): Promise<boolean>;
    removeHighlight?(handle: string, id: string): Promise<boolean>;
    syncHighlights?(keepRemoteId?: string): Promise<DesktopHighlightSync>;
    highlightSummary?(): Promise<number | null>;
    evidence?(handle: string): Promise<DesktopEvidenceList | null>;
    saveEvidence?(handle: string, draft: DesktopEvidenceDraft): Promise<boolean>;
    syncEvidence?(): Promise<DesktopEvidenceSync>;
    evidenceSummary?(): Promise<number | null>;
  };
  publicCatalog?: {
    search(id: string, input: { query: string; source: string }): Promise<
      { ok: true; value: { source: string; records: Array<{ title: string; creators: string[]; date: string | null; doi: string | null; url: string | null;
        originalConditions?: { viewing: string[]; rights: string[] } }> } }
      | { ok: false; code: string }>;
    cancel(id: string): Promise<boolean>;
  };
}

declare global {
  interface Window {
    __AC_DESKTOP__?: DesktopHostBridge;
  }
}

export function desktopHost() {
  return window.__AC_DESKTOP__;
}

export function desktopLocalPdf(original: DesktopOriginal, cache: NonNullable<DesktopHostBridge["originals"]>): LocalPdfSource {
  return {
    size: original.size,
    async readRange(begin, end) {
      const bytes = new Uint8Array(end - begin);
      // Offset reads are independent. Keep IPC bounded and never deliver
      // a partial range if the host invalidates the original during a read.
      const block = 1024 * 1024;
      for (let offset = begin; offset < end; offset += 2 * block) {
        const read = async (start: number) => {
          const until = Math.min(start + block, end);
          const chunk = await cache.read(original.handle, start, until);
          if (!chunk || chunk.byteLength !== until - start) throw new Error("desktop original no longer available");
          bytes.set(chunk, start - begin);
        };
        if (offset + block < end) await Promise.all([read(offset), read(offset + block)]);
        else await read(offset);
      }
      return bytes;
    },
  };
}
