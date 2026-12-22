import { randomUUID } from "node:crypto";
import type { SqliteDocumentTextRepository } from "../persistence/sqlite/document-text-repository.js";
import type { StorageAdapter } from "../storage/storage-adapter.js";
import { OCR_EXTRACTOR, OCR_LIMITS, TEXT_ERROR_CODES, TEXT_LIMITS, TRANSIENT_TEXT_ERRORS, TextExtractionLeaseLost, TextExtractionRejected,
  type ExtractedPage, type OcrEngine, type OcrPage, type TextExtractionErrorCode } from "./document-text-model.js";

const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const WORKER_ID = /^[A-Za-z0-9_.-]{1,128}$/u;
// C0 controls other than tab, newline and carriage return never reach the index (ADR-059 §5).
const CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu;

export type DocumentTextErrorCode = "invalid_input" | "invalid_pages" | "incomplete_pages" | "extraction_lease_lost";
export class DocumentTextError extends Error {
  constructor(readonly code: DocumentTextErrorCode) { super(code); this.name = "DocumentTextError"; }
}

export interface TextSourceAuthorization { method: "GET"; url: string; sizeBytes: number; mediaType: "application/pdf"; expiresAt: string }
export interface TextLease { expiresAt: string; heartbeatAfterMilliseconds: number }
export interface TextPull {
  extraction: { id: string; attemptId: string; fileId: string; sourceId: string; sizeBytes: number; maxPages: number; nextPage: number };
  lease: TextLease;
  source: TextSourceAuthorization;
}
/** A shared OCR job (ADR-062 §3): the unusable pages still to recognize, ascending. */
export interface OcrPull {
  extraction: { id: string; attemptId: string; fileId: string; sourceId: string; sizeBytes: number; extractor: typeof OCR_EXTRACTOR; pages: number[] };
  lease: TextLease;
  source: TextSourceAuthorization;
}
interface Attempt { id: string; attemptId: string; workerId: string }
const ENGINE_FIELD = /^[\x20-\x7e]{1,256}$/u;

/** Core side of native-text extraction on the Local Pull worker (ADR-059 §2, §5). */
export class DocumentTextService {
  constructor(
    private readonly repository: SqliteDocumentTextRepository,
    private readonly storage: StorageAdapter,
    private readonly now: () => Date = () => new Date(),
    private readonly createId: () => string = () => randomUUID(),
  ) {}

  async pull(workerId: string,windows=false): Promise<TextPull | null> {
    if (!WORKER_ID.test(workerId)) throw new DocumentTextError("invalid_input");
    const attemptId = this.createId();
    const claim = this.repository.claim({ workerId, attemptId, now: this.#iso(), createId: this.createId,windows });
    if (!claim) return null;
    const attempt = { id: claim.id, attemptId, workerId };
    try {
      const source = await this.#authorize(attempt);
      return { extraction: { id: claim.id, attemptId, fileId: claim.fileId, sourceId: claim.sourceId, sizeBytes: claim.sizeBytes,
        maxPages: claim.endPage, nextPage: claim.nextPage }, lease: this.#lease(claim.leaseExpiresAt), source };
    } catch {
      // An unreadable source fails only this attempt; it is retried later like any transient failure.
      try { this.repository.fail({ ...attempt, now: this.#iso(), code: "source_unavailable", retryAfter: this.#retryAfter() }); } catch { /* lease already gone */ }
      return null;
    }
  }

  /** Only a worker whose shared-OCR switch is on calls this (ADR-062 §4). */
  async pullOcr(workerId: string,windows=false): Promise<OcrPull | null> {
    if (!WORKER_ID.test(workerId)) throw new DocumentTextError("invalid_input");
    const attemptId = this.createId();
    const claim = this.repository.claimOcr({ workerId, attemptId, now: this.#iso(), createId: this.createId,windows });
    if (!claim) return null;
    const attempt = { id: claim.id, attemptId, workerId };
    try {
      const source = await this.#authorize(attempt);
      return { extraction: { id: claim.id, attemptId, fileId: claim.fileId, sourceId: claim.sourceId, sizeBytes: claim.sizeBytes, extractor: OCR_EXTRACTOR,
        pages: claim.pages }, lease: this.#lease(claim.leaseExpiresAt), source };
    } catch {
      try { this.repository.fail({ ...attempt, now: this.#iso(), code: "source_unavailable", retryAfter: this.#retryAfter() }); } catch { /* lease already gone */ }
      return null;
    }
  }

  ocrPages(input: Attempt & { engine: OcrEngine; pages: readonly OcrPage[] }): { stored: number } {
    return this.#guard(input, () => {
      const { id, version, model } = input.engine;
      if (!input.pages.length || input.pages.length > OCR_LIMITS.pagesPerCall || ![id, version, model].every((field) => ENGINE_FIELD.test(field))) {
        throw new DocumentTextError("invalid_pages");
      }
      const pages = input.pages.map((page) => {
        const geometry = page.lineGeometry === null || page.lineGeometry === undefined ? null : JSON.stringify(page.lineGeometry);
        if ((page.confidence !== null && !(page.confidence >= 0 && page.confidence <= 1)) || (geometry !== null && geometry.length > OCR_LIMITS.maxGeometryChars)) {
          throw new DocumentTextError("invalid_pages");
        }
        return { ...page, text: page.text.replace(CONTROLS, "") };
      });
      return { stored: this.repository.appendOcrPages({ ...input, pages, now: this.#iso(), createId: this.createId }) };
    });
  }

  heartbeat(input: Attempt): { lease: TextLease } {
    return this.#guard(input, () => ({ lease: this.#lease(this.repository.heartbeat({ ...input, now: this.#iso() })) }));
  }

  async source(input: Attempt): Promise<{ source: TextSourceAuthorization }> {
    this.#valid(input);
    try { return { source: await this.#authorize(input) }; } catch (error) { throw this.#mapped(error); }
  }

  pages(input: Attempt & { pages: readonly ExtractedPage[] }): { stored: number } {
    return this.#guard(input, () => {
      const pages = input.pages.map((page) => ({ ...page, text: page.text.replace(CONTROLS, "") }));
      if (!pages.length || pages.length > TEXT_LIMITS.pagesPerCall) throw new DocumentTextError("invalid_pages");
      return { stored: this.repository.appendPages({ ...input, pages, now: this.#iso(), createId: this.createId }) };
    });
  }

  complete(input: Attempt & { pageCount: number }): { state: "queued"|"succeeded" } {
    return this.#guard(input, () => {
      if (!Number.isSafeInteger(input.pageCount) || input.pageCount < 0 || input.pageCount > 1_000_000) throw new DocumentTextError("invalid_input");
      return {state:this.repository.complete({ ...input, now: this.#iso(), createId: this.createId })};
    });
  }

  fail(input: Attempt & { code: string }): { state: "failed" } {
    return this.#guard(input, () => {
      if (!(TEXT_ERROR_CODES as readonly string[]).includes(input.code)) throw new DocumentTextError("invalid_input");
      const code = input.code as TextExtractionErrorCode;
      this.repository.fail({ ...input, code, now: this.#iso(), retryAfter: TRANSIENT_TEXT_ERRORS.has(code) ? this.#retryAfter() : null });
      return { state: "failed" as const };
    });
  }

  /** Signs a short read of the exact leased source generation, then re-checks the lease after the external call. */
  async #authorize(input: Attempt): Promise<TextSourceAuthorization> {
    const { fileId, sourceId } = this.repository.runningSource({ ...input, now: this.#iso() });
    const stored = this.repository.sourceObject(fileId, sourceId);
    if (!stored) throw new TextExtractionLeaseLost();
    const metadata = await this.storage.statObject(stored.objectKey);
    if (!metadata || metadata.sizeBytes !== stored.sizeBytes || (metadata.checksum !== null && metadata.checksum !== stored.checksum)) {
      throw new Error("source_unavailable");
    }
    const download = await this.storage.createDownloadAuthorization({ objectKey: stored.objectKey, downloadFilename: "academiccloud-text-source.pdf",
      disposition: "inline", expiresInSeconds: 15 * 60 });
    this.repository.runningSource({ ...input, now: this.#iso() });
    return { method: "GET", url: download.url, sizeBytes: stored.sizeBytes, mediaType: "application/pdf", expiresAt: download.expiresAt.toISOString() };
  }

  #guard<T>(input: Attempt, work: () => T): T {
    this.#valid(input);
    try { return work(); } catch (error) { throw this.#mapped(error); }
  }

  #valid(input: Attempt): void {
    if (!ID.test(input.id) || !ID.test(input.attemptId) || !WORKER_ID.test(input.workerId)) throw new DocumentTextError("invalid_input");
  }

  #mapped(error: unknown): unknown {
    if (error instanceof TextExtractionLeaseLost) return new DocumentTextError("extraction_lease_lost");
    if (error instanceof TextExtractionRejected) return new DocumentTextError(error.code);
    return error;
  }

  #lease(expiresAt: string): TextLease { return { expiresAt, heartbeatAfterMilliseconds: TEXT_LIMITS.heartbeatAfterMilliseconds }; }
  #iso(): string { return this.now().toISOString(); }
  #retryAfter(): string { return new Date(this.now().getTime() + TEXT_LIMITS.retryAfterMilliseconds).toISOString(); }
}
