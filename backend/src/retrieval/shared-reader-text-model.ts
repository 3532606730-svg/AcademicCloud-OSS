/** Read-only Reader access to approved transcriptions and shared machine OCR. No private OCR representation enters these DTOs. */
export interface SharedReaderTextRef { pageTextId: string; start: number; end: number }
export interface SharedReaderTextSource { resourceId: string; sourceId: string }
export interface SharedReaderPageText extends SharedReaderTextSource {
  pageTextId: string; page: number; text: string; origin: "ocr_machine" | "human_correction"; contributor?:string;
  engineId: string|null; engineVersion: string|null; modelVersion: string|null; producerRevision: string;
  confidence: number | null; truncated: boolean; lineGeometry: unknown | null;
}
export interface SharedReaderPageResult { pageText: SharedReaderPageText | null }
export interface SharedReaderPassage extends Omit<SharedReaderPageText, "lineGeometry"> { ref: SharedReaderTextRef }
export interface SharedReaderPassagesInput extends SharedReaderTextSource { question: string; excludePages?: number[] }
export interface SharedReaderCoverage { withText: number; machineOcr: number; total: number | null; limited: boolean }
export interface SharedReaderPassagesResult { passages: SharedReaderPassage[]; coverage: SharedReaderCoverage }
/** Only these bounded references are reloaded by Core before using a model credential. */
export interface SharedReaderPassageCheck { page: number; origin: string; text: string; sharedRef?: SharedReaderTextRef }
export const SHARED_READER_LIMITS = { maxPages: 1_000_000, excludedPages:500, rankedPages: 40, questionChars: 1000, passages: 8, passageChars: 4000, totalChars: 12_000 } as const;
