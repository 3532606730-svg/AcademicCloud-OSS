import { extractNativePages, TextExtractionError, type ExtractedPage } from "./document-text.js";
import type { LocalPullWorkerConfig } from "./local-pull.js";
import { MAX_PHYSICAL_PAGE, runTextWindow, TEXT_WINDOW_PAGES, type TextIterationOutcome } from "./text-worker-protocol.js";
import { HttpPdfRangeSource, parseWorkerSourceAuthorization, type WorkerSourceAuthorization } from "./worker.js";

const ID = /^[A-Za-z0-9_-]{1,128}$/u;
/** Core accepts 1 MiB per page batch (ADR-059 §5); keep a margin for the JSON envelope. */
const MAX_BATCH_BYTES = 900 * 1024;
// Bound each PDF operation, never the book. A pending PDF.js promise otherwise
// keeps renewing the shared worker lease even when no page can finish.
const NATIVE_OPERATION_TIMEOUT_MS = 120_000;

interface TextClaim {
  extraction: { id: string; attemptId: string; fileId: string; sourceId: string; sizeBytes: number; maxPages: number; nextPage: number };
  lease: { expiresAt: string; heartbeatAfterMilliseconds: number };
  source: WorkerSourceAuthorization;
}

export function parseTextClaim(value: unknown): TextClaim {
  const claim = value as Partial<TextClaim> | null;
  const extraction = claim?.extraction, lease = claim?.lease;
  if (!extraction || !lease || !ID.test(extraction.id ?? "") || !ID.test(extraction.attemptId ?? "")
    || !Number.isSafeInteger(extraction.nextPage) || extraction.nextPage < 1 || !Number.isSafeInteger(extraction.maxPages)
    || extraction.maxPages < 1 || extraction.maxPages > MAX_PHYSICAL_PAGE || extraction.nextPage > extraction.maxPages + 1
    || extraction.maxPages - extraction.nextPage >= TEXT_WINDOW_PAGES
    || !Number.isSafeInteger(lease.heartbeatAfterMilliseconds) || lease.heartbeatAfterMilliseconds < 1_000 || typeof lease.expiresAt !== "string") {
    throw new Error("text extraction claim is invalid");
  }
  return { extraction, lease, source: parseWorkerSourceAuthorization(claim.source, extraction.sizeBytes) };
}

/** Splits pages so each request body stays under Core's limit; a single page always fits (≤ 200,000 characters). */
export function byteBatches(pages: readonly ExtractedPage[], maximum = MAX_BATCH_BYTES): ExtractedPage[][] {
  const batches: ExtractedPage[][] = [];
  let current: ExtractedPage[] = [], size = 0;
  for (const page of pages) {
    const bytes = Buffer.byteLength(JSON.stringify(page)) + 1;
    if (current.length && size + bytes > maximum) { batches.push(current); current = []; size = 0; }
    current.push(page); size += bytes;
  }
  if (current.length) batches.push(current);
  return batches;
}

/** One native-text extraction for the Local Pull worker: pull, read, upload pages, complete or fail (ADR-059 §5). */
export async function runTextExtractionIteration(config: LocalPullWorkerConfig, options: {
  fetchImplementation?: typeof fetch;
  signal?: AbortSignal;
  extract?: typeof extractNativePages;
} = {}): Promise<TextIterationOutcome> {
  return runTextWindow(config, options, {
    kind: "native",
    parseClaim: parseTextClaim,
    failureCode: error => error instanceof TextExtractionError ? error.code : "internal_error",
    async run(claim, { call, signal, fetchImplementation }) {
      const source = new HttpPdfRangeSource(claim.source.url, claim.source.sizeBytes, fetchImplementation, {
        expiresAt: claim.source.expiresAt,
        renew: async () => parseWorkerSourceAuthorization(((await (await call("/source")).json()) as { source?: unknown }).source, claim.source.sizeBytes),
      });
      const { pageCount } = await (options.extract ?? extractNativePages)(source, {
        fromPage: claim.extraction.nextPage,
        throughPage: claim.extraction.maxPages,
        limits: { operationTimeoutMilliseconds: NATIVE_OPERATION_TIMEOUT_MS },
        signal,
        onBatch: async (pages) => { for (const batch of byteBatches(pages)) await call("/pages", { pages: batch }); },
      });
      return pageCount;
    },
  });
}
