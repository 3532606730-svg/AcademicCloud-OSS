/** ADR-059 contracts shared by the text repository, service and routes. */
export const TEXT_EXTRACTOR = "pdfjs-native-text-v1" as const;
export const TEXT_LIMITS = {
  maxPages: 1_000_000,
  pagesPerLease: 500,
  maxPageChars: 200_000,
  pagesPerCall: 50,
  queuePerPull: 50,
  maxAttempts: 3,
  leaseMilliseconds: 10 * 60_000,
  heartbeatAfterMilliseconds: 2 * 60_000,
  retryAfterMilliseconds: 60 * 60_000,
  indexBatch: 200,
} as const;

export const TEXT_ERROR_CODES = ["invalid_pdf", "encrypted_pdf", "source_unavailable", "timeout", "limit_exceeded", "internal_error", "engine_unavailable"] as const;
export type TextExtractionErrorCode = typeof TEXT_ERROR_CODES[number];
export const TRANSIENT_TEXT_ERRORS: ReadonlySet<TextExtractionErrorCode> = new Set(["source_unavailable", "timeout", "internal_error", "engine_unavailable"]);

/** ADR-062: machine OCR of the unusable pages of canonical PDF holdings, run on the Owner's Local Pull worker into the shared index. */
export const OCR_EXTRACTOR = "paddle-ocr-shared-v1" as const;
export const OCR_PRODUCER_REVISION = "shared-ocr-v1" as const;
export const OCR_LIMITS = { pagesPerCall: 10, maxGeometryChars: 64 * 1024, minCharacters: 10, mojibakeShare: 0.3, sweepPerPull: 20, claimScan: 20 } as const;
export interface OcrEngine { id: string; version: string; model: string }
/** `confidence` is 0–1; `lineGeometry` is the reordered line boxes and set-apart margin lines, stored as JSON. */
export interface OcrPage { page: number; text: string; truncated: boolean; confidence: number | null; lineGeometry: unknown }
export interface OcrExtractionClaim { id: string; attemptId: string; fileId: string; sourceId: string; sizeBytes: number; pages: number[]; leaseExpiresAt: string }

/** Text recognised or corrected on the researcher's own computer. Its ids never occur in a shared index. */
export const ownReading = (pageTextId: string) => pageTextId.startsWith("own_");

/**
 * ADR-062 §1: a native page is unusable when, without whitespace, it has fewer than 10 characters, or when more than 30% of its
 * letters fall in U+0080–U+00FF, as in a mis-encoded layer. Ordinary French or German text stays far below that share.
 */
export function unusableTextLayer(text: string): boolean {
  const compact = text.replace(/\s+/gu, "");
  if ([...compact].length < OCR_LIMITS.minCharacters) return true;
  const letters = compact.match(/\p{L}/gu) ?? [];
  return letters.filter((letter) => letter >= "\u0080" && letter <= "ÿ").length > OCR_LIMITS.mojibakeShare * letters.length;
}

export interface TextExtractionClaim {
  id: string;
  attemptId: string;
  fileId: string;
  sourceId: string;
  sizeBytes: number;
  nextPage: number;
  endPage: number;
  leaseExpiresAt: string;
}

export interface ExtractedPage { page: number; text: string; truncated: boolean }

/** `machineOcr` counts holdings with shared machine OCR text (ADR-062 §5); Core always sends it. */
export interface TextCoverage { pdfHoldings: number; indexed: number; pending: number; failed: number; machineOcr?: number }

/**
 * Where a Library PDF stands in the shared text pipeline (ADR-059 native text, then ADR-062 machine OCR of unusable pages). `ready` PDFs have
 * searchable text; the other states are what a researcher asks about ("which books failed OCR", "which are not searchable yet").
 */
export const LIBRARY_TEXT_STATES = ["text_waiting", "text_failed", "ocr_waiting", "ocr_failed", "no_text"] as const;
export type LibraryTextState = typeof LIBRARY_TEXT_STATES[number];
export const LIBRARY_TEXT_STATE_LIMITS = { items: 500, itemBytes: 200_000, titleChars: 200 } as const;
/**
 * One current PDF source with its native-text and OCR extraction rows, as the repository reads them. `nativeText` is 1 when some native page
 * has at least OCR_LIMITS.minCharacters non-space characters, `nativeGaps` when some page has fewer (the length half of ADR-062's unusable
 * rule), `machineOcr` when shared OCR text exists.
 */
export interface LibraryTextStateRow {
  fileId: string; sourceId: string; title: string; createdAt: string;
  textState: "queued" | "running" | "succeeded" | "failed" | null; textError: string | null; textAttempts: number | null;
  ocrState: "queued" | "running" | "succeeded" | "failed" | null; ocrError: string | null; ocrAttempts: number | null;
  nativeText: number; nativeGaps: number; machineOcr: number;
  retryAvailable?: number;
}
export interface LibraryTextStateItem { fileId: string; sourceId: string; title: string; reason: string | null; retryAvailable?: true }
export interface LibraryTextStates {
  counts: Record<LibraryTextState | "ready", number>;
  items: LibraryTextStateItem[];
  cursor?: string;
  nextCursor?: string;
}

const finalFailure = (state: string | null, error: string | null, attempts: number | null) => state === "failed"
  && (!TRANSIENT_TEXT_ERRORS.has(error as TextExtractionErrorCode) || (attempts ?? 0) >= TEXT_LIMITS.maxAttempts);

/**
 * Classifies a row with coverage()'s rules: a failure is final when its error is not transient or its attempts are used up; anything else
 * unfinished is waiting. A source whose OCR job the sweep has not created yet waits for OCR when some page lacks text.
 */
export function libraryTextState(row: LibraryTextStateRow): { state: LibraryTextState | "ready"; reason: string | null } {
  if (row.textState !== "succeeded") return finalFailure(row.textState, row.textError, row.textAttempts)
    ? { state: "text_failed", reason: row.textError } : { state: "text_waiting", reason: null };
  if (finalFailure(row.ocrState, row.ocrError, row.ocrAttempts)) return { state: "ocr_failed", reason: row.ocrError };
  if (row.ocrState === "queued" || row.ocrState === "running" || row.ocrState === "failed"
    || (row.ocrState === null && row.nativeGaps)) return { state: "ocr_waiting", reason: null };
  if (!row.nativeText && !row.machineOcr) return { state: "no_text", reason: null };
  return { state: "ready", reason: null };
}

/** Full-text search response (ADR-059 §7); pure types shared with the frontend. */
/** `machineOcr` marks a page whose shared text is machine OCR (ADR-062 §5), shown as 机器识别. */
export interface TextSearchPage {
  readonly pageTextId?: string;
  page: number;
  snippet: string;
  /** Offsets of verbatim indexed text within the displayed snippet, excluding added ellipses. */
  quoteRange?: [number, number];
  highlights: Array<[number, number]>;
  /** Private page mapping, attached by the device after verifying the result edition. */
  citationLabel?: string;
  matchKind?: "exact" | "normalized" | "variant_folded";
  contributor?:string;
  machineOcr?: true;
  correctionRevision?: number;
}
export interface TextSearchDocument { source?: import("../drive/document-source.js").SourceVersion; fileId: string; sourceId: string; current: boolean; title: string; hitPages: number; pages: TextSearchPage[] }
export interface TextSearchResult {
  mode?: "exact"; documents: TextSearchDocument[]; coverage: TextCoverage;
  /** Shared document generations only. Legacy servers omitted the window. */
  totalDocuments?: number; offset?: number; nextOffset?: number | null;
}

/** Library questions (ADR-059 §8): a passage is a range of one stored page text, reloaded by Core before any model call. */
export const LIBRARY_PASSAGE_LIMITS = { questionChars: 1000, rankedPages: 40, passages: 8, perDocument: 3, passageChars: 4000, totalChars: 12_000 } as const;
export interface LibraryPassageRef { pageTextId: string; start: number; end: number }
export interface LibraryPassage { ref: LibraryPassageRef; fileId: string; sourceId: string; page: number; title: string; text: string; machineOcr?: true; contributor?:string }
export interface LibraryPassagesResult { passages: LibraryPassage[]; coverage: TextCoverage }

/** A stale attempt, worker or lease; the worker stops without retrying the request. */
export class TextExtractionLeaseLost extends Error {
  constructor() { super("extraction_lease_lost"); this.name = "TextExtractionLeaseLost"; }
}

/** Pages that do not continue the stored sequence or exceed the bounds. */
export class TextExtractionRejected extends Error {
  constructor(readonly code: "invalid_pages" | "incomplete_pages") { super(code); this.name = "TextExtractionRejected"; }
}
