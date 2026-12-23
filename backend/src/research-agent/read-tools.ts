import { createHash } from "node:crypto";
import { AUTOMATIC_REGISTRY, RESEARCH_COLLECTIONS_TOOL } from "./automatic-scope.js";
import type { AuthenticatedAccount } from "../auth/auth-service.js";
import { LocalOcrError, type LocalOcrBookEvent, type LocalOcrRequestEvent } from "../local-ocr/model.js";
import type { DesktopOcrRetention } from "../local-ocr/desktop-retention.js";
import type { LocalOcrService } from "../local-ocr/service.js";
import { LibraryError } from "../library/library-service.js";
import { PROVENANCE_CONFIDENCE_STATES, RESOURCE_RELATION_KINDS, type LibraryResourceRelationService, type RelatedHoldingSummary } from "../library/resource-relations.js";
import { MetadataError, type CanonicalMetadataService, type MetadataDetail } from "../metadata/metadata-service.js";
import type { Persistence } from "../persistence/contracts.js";
import { isStrictEvidenceScope, RESEARCH_LIBRARY_ID_FIELD, RESEARCH_LIBRARY_ID_NOTE, RESEARCH_OCR_TASK_ID_FIELD, type AgentErrorCode, type AgentRunState, type CoreExecutionContext, type EvidenceRead, type Json,
  type SourceReadReceipt, type SourceVersion, type ToolDefinition, type ToolResult } from "./contracts.js";
import { INDEXED_READER_LIMITS, parseIndexedPageRead, type RecheckMemo, type ResearchIndexedReader } from "./indexed-reader.js";
import { selectedProjectTarget, RESEARCH_PROJECT_LIMITS, sameResearchSource, ResearchProjectScopeError, type ResearchProjectScope, type ResearchProjectSourceList } from "./project-scope.js";
import { PROVIDER_STEP_LIMITS, providerJson } from "./provider-model.js";
import { boundedPageRange, parsePrivateOcrReadInput, type DevicePrivateOcrPort, type ResearchSourceReader } from "./source-reader.js";
import type { ResearchAgentPrincipal, ResearchAgentStore, SourceReadInput } from "./store.js";
import type { RegisteredResearchTool } from "./tool-registry.js";
import { CORRECTION_DISCOVERY_LIMIT, parsePrivateOcrDiscovery, RESEARCH_SEARCH_WINDOW, SEARCH_DOCUMENT_LIMIT, type ResearchSearchDocument } from "./private-correction-search.js";

/** Technical bounds of one tool call: a full search window of receipts, and the tool ledger's stored result size (migration 056); the model pages through more. */
export const RESEARCH_READ_TOOL_LIMITS = Object.freeze({ receipts: RESEARCH_SEARCH_WINDOW.max, evidenceBytes: 262_144, outputBytes: 262_144, diagnosticEvents: 200 });
const METADATA_FIELDS = ["metadata", "bibliography", "bibliographyVersion", "fieldAuthorities"];
const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
export class ResearchReadToolError extends Error {
  constructor(readonly code: AgentErrorCode) { super(code); this.name = "ResearchReadToolError"; }
}
function fail(code: AgentErrorCode): never { throw new ResearchReadToolError(code); }
function object(value: unknown, required: readonly string[], optional: readonly string[] = []): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null)) fail("invalid_input");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (required.some(key => !Object.hasOwn(descriptors, key)) || Reflect.ownKeys(descriptors).some(key => typeof key !== "string" ||
    (!required.includes(key) && !optional.includes(key)) || !("value" in descriptors[key]!))) fail("invalid_input");
}
function id(value: unknown): asserts value is string { if (typeof value !== "string" || !ID.test(value)) fail("invalid_input"); }
function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) fail("invalid_input");
}
function array(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > max) fail("invalid_input");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).length !== value.length + 1) fail("invalid_input");
  return Array.from({ length: value.length }, (_, index) => {
    const descriptor = descriptors[String(index)]; if (!descriptor || !("value" in descriptor)) fail("invalid_input"); return descriptor.value as unknown;
  });
}
function source(value: unknown): SourceVersion {
  object(value, ["resourceId", "artifactId", "artifactVersionId", "sourceId"]);
  for (const item of Object.values(value)) id(item);
  return { resourceId: value.resourceId as string, artifactId: value.artifactId as string,
    artifactVersionId: value.artifactVersionId as string, sourceId: value.sourceId as string };
}
function json(value: unknown, max = RESEARCH_READ_TOOL_LIMITS.outputBytes): Json { return JSON.parse(providerJson(value, max)) as Json; }
function text(value: unknown): string { return providerJson(value, RESEARCH_READ_TOOL_LIMITS.evidenceBytes); }
function receiptIds(value: unknown, max: number = RESEARCH_READ_TOOL_LIMITS.receipts): string[] {
  const values = array(value, max); for (const item of values) id(item);
  const ids = values as string[]; if (new Set(ids).size !== ids.length) fail("invalid_input"); return ids;
}
export interface ResearchMetadataReadInput { libraryId: string; source: SourceVersion }
export interface ResearchOcrSourceInput { libraryId: string | null; source: SourceVersion }
export interface ResearchOcrRequestReadInput extends ResearchOcrSourceInput { requestId: string }
export interface ResearchOcrBookReadInput extends ResearchOcrSourceInput { bookId: string; afterSequence?: number }
function ocrLibraryId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  id(value); return value;
}
export function parseResearchMetadataRead(value: unknown): ResearchMetadataReadInput {
  object(value, ["libraryId", "source"]); id(value.libraryId); return { libraryId: value.libraryId, source: source(value.source) };
}
export function parseResearchOcrRequestRead(value: unknown): ResearchOcrRequestReadInput {
  object(value, ["source", "requestId"], ["libraryId"]); id(value.requestId);
  return { libraryId: ocrLibraryId(value.libraryId), source: source(value.source), requestId: value.requestId };
}
export interface ResearchOcrDiscoveryInput extends ResearchOcrSourceInput { physicalPage?: number; limit?: number }
export function parseResearchOcrDiscovery(value: unknown): ResearchOcrDiscoveryInput {
  object(value,["source"],["libraryId","physicalPage","limit"]);
  if (value.physicalPage !== undefined) integer(value.physicalPage,1,1_000_000);
  if (value.limit !== undefined) integer(value.limit,1,20);
  return { libraryId:ocrLibraryId(value.libraryId),source:source(value.source),
    ...(value.physicalPage === undefined ? {} : { physicalPage:value.physicalPage }),
    ...(value.limit === undefined ? {} : { limit:value.limit }) };
}
export const OCR_BOOK_STATES = ["queued", "running", "paused", "failed", "cancelled", "succeeded"] as const;
export const OCR_BOOK_DISCOVERY_LIMIT = 50;
export interface ResearchOcrBookDiscoveryInput { libraryId: string | null; source?: SourceVersion; state?: typeof OCR_BOOK_STATES[number]; limit?: number }
/** Every task this run may read, or one document's; `libraryId` qualifies only a named document, as in the other OCR tools. */
export function parseResearchOcrBookDiscovery(value: unknown): ResearchOcrBookDiscoveryInput {
  object(value, [], ["libraryId", "source", "state", "limit"]);
  if (value.libraryId !== undefined && value.libraryId !== null && value.source === undefined) fail("invalid_input");
  if (value.state !== undefined && !OCR_BOOK_STATES.includes(value.state as typeof OCR_BOOK_STATES[number])) fail("invalid_input");
  if (value.limit !== undefined) integer(value.limit, 1, OCR_BOOK_DISCOVERY_LIMIT);
  return { libraryId: ocrLibraryId(value.libraryId), ...(value.source === undefined ? {} : { source: source(value.source) }),
    ...(value.state === undefined ? {} : { state: value.state as typeof OCR_BOOK_STATES[number] }), ...(value.limit === undefined ? {} : { limit: value.limit }) };
}
export function parseResearchOcrBookRead(value: unknown): ResearchOcrBookReadInput {
  object(value, ["source", "bookId"], ["libraryId", "afterSequence"]); id(value.bookId);
  if (value.afterSequence !== undefined) integer(value.afterSequence, 0, 2048);
  return { libraryId: ocrLibraryId(value.libraryId), source: source(value.source), bookId: value.bookId,
    ...(value.afterSequence === undefined ? {} : { afterSequence: value.afterSequence }) };
}
export interface ResearchProjectSourceListInput { projectId?: string; afterResourceId?: string; limit?: number }
export function parseResearchProjectSourceList(value: unknown): ResearchProjectSourceListInput {
  object(value, [], ["projectId", "afterResourceId", "limit"]);
  if (value.projectId !== undefined) id(value.projectId); if (value.afterResourceId !== undefined) id(value.afterResourceId);
  if (value.limit !== undefined) integer(value.limit, 1, RESEARCH_PROJECT_LIMITS.listedSources);
  return { ...(value.projectId === undefined ? {} : { projectId: value.projectId }),
    ...(value.afterResourceId === undefined ? {} : { afterResourceId: value.afterResourceId }), ...(value.limit === undefined ? {} : { limit: value.limit }) };
}
export function parseResearchIndexedSearch(value: unknown): { query: string; libraryId?: string; projectId?: string; source?: SourceVersion; documentId?: string; wholeLibrary?: boolean; limit?: number; offset?: number } {
  object(value, ["query"], ["libraryId", "projectId", "source", "documentId", "wholeLibrary", "limit", "offset"]);
  if (typeof value.query !== "string" || !value.query.trim() || value.query.length > INDEXED_READER_LIMITS.queryChars || !value.query.isWellFormed() || value.query.includes("\0")) fail("invalid_input");
  if (value.libraryId !== undefined) id(value.libraryId); if (value.projectId !== undefined) id(value.projectId); if (value.documentId !== undefined) id(value.documentId);
  if (value.wholeLibrary !== undefined && typeof value.wholeLibrary !== "boolean") fail("invalid_input");
  // One place to look per search: a document, a collection or the whole Library. A named document is the narrowest and decides.
  if (value.source !== undefined && value.documentId !== undefined) fail("invalid_input");
  const named = value.source !== undefined || value.documentId !== undefined;
  const projectId = named ? undefined : value.projectId;
  const wholeLibrary = named || projectId !== undefined && !value.wholeLibrary ? undefined : value.wholeLibrary;
  if (projectId !== undefined && wholeLibrary !== undefined) fail("invalid_input");
  if (value.limit !== undefined) integer(value.limit, 1, RESEARCH_SEARCH_WINDOW.max);
  if (value.offset !== undefined) integer(value.offset, 0, Number.MAX_SAFE_INTEGER);
  return { query: value.query.trim(), ...(value.libraryId === undefined ? {} : { libraryId: value.libraryId }),
    ...(projectId === undefined ? {} : { projectId }), ...(value.source === undefined ? {} : { source: source(value.source) }),
    ...(value.documentId === undefined ? {} : { documentId: value.documentId }), ...(wholeLibrary === undefined ? {} : { wholeLibrary }),
    ...(value.limit === undefined ? {} : { limit: value.limit }), ...(value.offset === undefined ? {} : { offset: value.offset }) };
}
/** Where a stored search looked, for rechecking it. */
function searchFilters(search: ReturnType<typeof parseResearchIndexedSearch>) {
  return { ...(search.libraryId === undefined ? {} : { libraryId: search.libraryId }), ...(search.projectId === undefined ? {} : { projectId: search.projectId }),
    ...(search.source === undefined ? {} : { source: search.source }), ...(search.documentId === undefined ? {} : { documentId: search.documentId }),
    ...(search.wholeLibrary === undefined ? {} : { wholeLibrary: search.wholeLibrary }) };
}

export interface ResearchReadToolServices {
  persistence: Persistence;
  store: Pick<ResearchAgentStore, "inRunTransaction" | "recordRead" | "getReceipt" | "load" | "receiptForPrincipal" | "transientOcr"> & Partial<Pick<ResearchAgentStore, "deviceReceiptLibrary" | "deviceReadLocator">>;
  metadata: CanonicalMetadataService;
  localOcr: LocalOcrService;
  projectScope: ResearchProjectScope;
  privateReader: ResearchSourceReader;
  indexedReader: ResearchIndexedReader;
  devicePage?: import("./indexed-reader.js").WorkstationIndexedPage;
  deviceCoverage?: Pick<import("./coverage-and-ocr-tools.js").DeviceCoverageAccess,"cached">;
  deviceCatalogue?: import("./device-catalogue.js").DeviceCatalogueAuthority;
  deviceCollections?: import("./project-scope.js").DeviceCollectionRead;
  devicePrivateOcr?: DevicePrivateOcrPort;
  mayReadDeviceSources?: (run: AgentRunState)=>boolean;
  externalDeviceModel?: (run: AgentRunState)=>boolean;
  desktopRetention?: Pick<DesktopOcrRetention, "readPage">;
  provenance?: Pick<LibraryResourceRelationService, "provenance">;
  now?: () => Date;
}
const RETAINED_OCR_EXCERPT_BYTES = 12_000;
type OcrEvents = (LocalOcrBookEvent | LocalOcrRequestEvent)[];
interface DiagnosticSnapshot { value: Json; events: OcrEvents; taskKind: "ocr_request" | "ocr_book"; taskId: string }

/** The same reloader serves the tool ledger, provider and human-confirmation
 * service. Only opaque Core IDs cross those boundaries; actual text is ephemeral.
 */
export class ResearchReadEvidence {
  constructor(private readonly services: ResearchReadToolServices) {}
  private principal(context: CoreExecutionContext): ResearchAgentPrincipal {
    return { accountId: context.authenticatedAccountId, authRevision: context.authRevision };
  }
  private actor(principal: ResearchAgentPrincipal): AuthenticatedAccount {
    const account = this.services.persistence.repositories.accounts.findById(principal.accountId);
    if (!account || account.state !== "active" || account.authRevision !== principal.authRevision) fail("not_found_or_forbidden");
    return { id: account.id, loginName: account.loginName, role: account.role };
  }
  private authorized(principal: ResearchAgentPrincipal, run: AgentRunState, target: SourceVersion, libraryId?: string): string {
    return this.services.projectScope.authorizeSourceForPrincipal(principal, run, target, libraryId).libraryId;
  }
  private authorizedOcr(principal: ResearchAgentPrincipal, run: AgentRunState, target: SourceVersion, libraryId: string | null) {
    if (libraryId === null) {
      const grant = this.services.projectScope.authorizeAccountProjectSourceForPrincipal(principal,run,target);
      return {libraryId:null,projectId:grant.projectId};
    }
    return this.services.projectScope.authorizeSourceForPrincipal(principal,run,target,libraryId);
  }
  private authorizedMetadata(principal: ResearchAgentPrincipal, run: AgentRunState, target: SourceVersion, libraryId?: string): string {
    if (run.envelope.desktopOcrCatalogue === true && run.envelope.scope.kind === "reader_page") {
      const page = this.services.projectScope.authorizeReaderPageForPrincipal(principal, run);
      if (page.libraryId === null || !sameResearchSource(page.source, target)) fail("tool_not_allowed");
      if (libraryId !== undefined && libraryId !== page.libraryId) fail("not_found_or_forbidden");
      return page.libraryId;
    }
    return this.authorized(principal, run, target, libraryId);
  }
  private details(principal: ResearchAgentPrincipal, run: AgentRunState, input: ResearchMetadataReadInput): MetadataDetail {
    this.authorizedMetadata(principal, run, input.source, input.libraryId);
    try {
      const actor = this.actor(principal);
      const detail = this.services.deviceCatalogue
        ? this.services.deviceCatalogue.detail(actor.id,input.libraryId,input.source) ?? fail("not_found_or_forbidden")
        : this.services.metadata.getDetails(actor,input.libraryId,input.source.resourceId);
      if (run.envelope.desktopOcrCatalogue === true && !detail.canEditMetadata) fail("not_found_or_forbidden");
      return detail;
    }
    catch (error) { if (error instanceof MetadataError) fail("not_found_or_forbidden"); throw error; }
  }
  sourceProvenance(context: CoreExecutionContext, target?: SourceVersion): Json {
    const provenance = this.services.provenance;
    if (!provenance) return fail("capability_unavailable");
    return this.services.store.inRunTransaction(context, run => {
      const anchor = target ?? run.envelope.workspace.reader?.source;
      if (!anchor) return fail("context_unavailable");
      const principal = this.principal(context);
      const libraryId = this.authorized(principal, run, anchor);
      const toSource = (holding: RelatedHoldingSummary): SourceVersion => ({
        resourceId: holding.fileId, sourceId: holding.sourceId, artifactId: holding.artifactId, artifactVersionId: holding.versionId,
      });
      const publicHolding = (holding: RelatedHoldingSummary) => ({ source: toSource(holding), title: holding.displayName });
      const included = new Map<string, boolean>();
      const includes = (holding: RelatedHoldingSummary) => {
        const { sourceId, mediaType } = holding;
        if (mediaType !== "application/pdf") return false;
        const known = included.get(sourceId);
        if (known !== undefined) return known;
        let allowed = true;
        try {
          this.authorized(principal, run, toSource(holding), libraryId);
        } catch (error) {
          if (!(error instanceof ResearchProjectScopeError) ||
              !["source_changed", "not_found_or_forbidden", "tool_not_allowed"].includes(error.code)) throw error;
          allowed = false;
        }
        included.set(sourceId, allowed);
        return allowed;
      };
      try {
        const view = provenance.provenance(this.actor(principal), libraryId, anchor.resourceId, includes);
        if (view.sourceId !== anchor.sourceId) return fail("source_changed");
        return json({ observation: "registered_library_provenance", libraryId, source: anchor,
          review: view.review ? { confidence: view.review.confidence, editionLabel: view.review.editionLabel, revision: view.review.revision } : null,
          versionFamily: view.versionFamily.map(({ holding, relation }) => ({
            ...publicHolding(holding), relation: { kind: relation.kind, parentResourceId: relation.parentFileId, childResourceId: relation.childFileId },
          })),
          exactDuplicates: view.exactDuplicates.map(publicHolding) });
      } catch (error) {
        if (error instanceof LibraryError && error.code === "not_found") return fail("not_found_or_forbidden");
        throw error;
      }
    });
  }
  private metadataText(detail: MetadataDetail): string {
    return text({ metadata: detail.metadata, bibliography: detail.bibliography,
      bibliographyVersion: detail.bibliographyVersion, fieldAuthorities: detail.fieldAuthorities });
  }
  private withCatalogueTarget<T>(context: CoreExecutionContext, input: ResearchMetadataReadInput, read: () => T): T | Promise<T> {
    const device = this.services.deviceCatalogue;
    if (!device) return read();
    const check = () => this.services.store.inRunTransaction(context, run => {
      if (!this.services.mayReadDeviceSources?.(run)) fail("tool_not_allowed");
      this.services.projectScope.deviceSourceScope(this.principal(context),run,input.source,input.libraryId);
    });
    check();
    return device.withTarget(context.authenticatedAccountId,{ libraryId:input.libraryId, target:input.source },() => {
      check();
      return read();
    });
  }
  readCatalogue(context: CoreExecutionContext, value: unknown) {
    const input = parseResearchMetadataRead(value);
    return this.withCatalogueTarget(context,input,() => this.readMetadata(context,input));
  }
  readMetadata(context: CoreExecutionContext, value: unknown): { read: EvidenceRead; metadataVersion: string; bibliographyVersion: string; canEditMetadata: boolean } {
    const input = parseResearchMetadataRead(value);
    return this.services.store.inRunTransaction(context, run => {
      const detail = this.details(this.principal(context), run, input), current = this.metadataText(detail);
      const receipt = this.services.store.recordRead(context, { source: input.source, visibility: "source_inherited",
        origin: { kind: "canonical_metadata", version: detail.metadataVersion },
        location: { kind: "metadata", metadataVersion: detail.metadataVersion, fields: [...METADATA_FIELDS] },
        contentSha256: sha(current), contentBytes: Buffer.byteLength(current) });
      return { read: { evidenceId: receipt.id, receipt, text: current }, metadataVersion: detail.metadataVersion,
        bibliographyVersion: detail.bibliographyVersion, canEditMetadata: detail.canEditMetadata };
    });
  }
  private retainedPage(principal: ResearchAgentPrincipal, run: AgentRunState): { input: SourceReadInput; text: string } {
    if (run.envelope.scope.kind !== "reader_page" || !run.envelope.retainedDesktopOcrId) fail("tool_not_allowed");
    if (!this.services.desktopRetention) fail("capability_unavailable");
    const { source, physicalPage } = this.services.projectScope.authorizeReaderPageForPrincipal(principal, run);
    try {
      const current = this.services.desktopRetention.readPage(principal.accountId, source.resourceId, source.sourceId, physicalPage);
      if (!current) fail("context_unavailable");
      if (current.id !== run.envelope.retainedDesktopOcrId) fail("source_changed");
      if (!current.text.isWellFormed() || !current.text.trim()) fail("source_changed");
      let bytes = 0, end = 0;
      for (const point of current.text) {
        const size = Buffer.byteLength(point);
        if (bytes + size > RETAINED_OCR_EXCERPT_BYTES) break;
        bytes += size;
        end += point.length;
      }
      const selected = current.text.slice(0, end);
      return { text: selected, input: { source, visibility: "account_private",
        origin: { kind: "desktop_retained_ocr", retentionId: current.id, truncated: current.truncated || end < current.text.length },
        location: { kind: "page_text", physicalPage, start: 0, end }, contentSha256: sha(selected), contentBytes: bytes } };
    } catch (error) {
      if (error instanceof LocalOcrError) fail("not_found_or_forbidden");
      throw error;
    }
  }
  private devicePage(principal: ResearchAgentPrincipal, run: AgentRunState): { input: SourceReadInput; text: string } {
    const { devicePageOcr, scope, runId } = run.envelope;
    if (!devicePageOcr || scope.kind !== "reader_page") return fail("tool_not_allowed");
    const { source, physicalPage } = this.services.projectScope.authorizeReaderPageForPrincipal(principal, run);
    const current = this.services.store.transientOcr?.get(principal, runId);
    if (!current) return fail("context_unavailable");
    if (Buffer.byteLength(current.text) !== devicePageOcr.textBytes || sha(current.text) !== devicePageOcr.digest) return fail("source_changed");
    return { text: current.text, input: { source, visibility: "account_private",
      origin: { kind: "desktop_transient_ocr", truncated: devicePageOcr.truncated, ...(devicePageOcr.correctionRevision && {correctionRevision:devicePageOcr.correctionRevision}) },
      location: { kind: "page_text", physicalPage, start: 0, end: current.text.length },
      contentSha256: devicePageOcr.digest, contentBytes: devicePageOcr.textBytes } };
  }
  assertDesktopReaderPage(principal: ResearchAgentPrincipal, run: AgentRunState): void {
    if (run.envelope.devicePageOcr) this.devicePage(principal, run);
    else if (run.envelope.retainedDesktopOcrId) this.retainedPage(principal, run);
  }
  readReaderPage(context: CoreExecutionContext) {
    return this.services.store.inRunTransaction(context, run => {
      if (!run.envelope.retainedDesktopOcrId && !run.envelope.devicePageOcr) return this.services.indexedReader.readCurrentPage(context, this.services.privateReader);
      const principal = this.principal(context);
      const current = run.envelope.devicePageOcr ? this.devicePage(principal, run) : this.retainedPage(principal, run);
      const receipt = this.services.store.recordRead(context, current.input);
      return { evidenceId: receipt.id, receipt, text: current.text };
    });
  }
  /** Reuse the receipt for citation without turning the OCR derivative into verified original text. */
  revalidateReaderReceipt(principal: ResearchAgentPrincipal, runId: string, receiptId: string): SourceReadReceipt {
    return this.services.persistence.runInTransaction(() => {
      const run = this.services.store.load(principal, runId);
      if (run.envelope.retainedDesktopOcrId || run.envelope.devicePageOcr) return this.revalidateForApproval(principal, runId, receiptId).receipt;
      return this.services.indexedReader.revalidateDialoguePage(principal, runId, receiptId, this.services.privateReader);
    });
  }
  /** Discovery of current project source identities only: no receipt or text. */
  listProjectSources(context: CoreExecutionContext, value: unknown): ResearchProjectSourceList {
    const input = parseResearchProjectSourceList(value);
    return this.services.store.inRunTransaction(context, run => this.services.projectScope.listProjectSources(context, run, input));
  }
  discoverOcrRequests(context: CoreExecutionContext, value: unknown) {
    const input = parseResearchOcrDiscovery(value);
    return this.services.store.inRunTransaction(context,run => {
      const principal = this.principal(context);
      const grant = this.authorizedOcr(principal,run,input.source,input.libraryId);
      let pages: number[] | null = null;
      if (grant.libraryId !== null) {
        const scope = this.services.projectScope.resolveSearch(context,run,{libraryId:grant.libraryId,
          ...(grant.projectId === null ? {wholeLibrary:true} : {projectId:grant.projectId})}).scopes.find(item => item.libraryId === grant.libraryId);
        if (!scope) fail("tool_not_allowed");
        const whole = scope.wholeSources === null || scope.wholeSources.some(item => sameResearchSource(item,input.source));
        pages = whole ? null : [...new Set(scope.selections.filter(item => sameResearchSource(item.source,input.source)).map(item => item.physicalPage))];
      }
      if (input.physicalPage !== undefined) {
        if (pages !== null && !pages.includes(input.physicalPage)) fail("tool_not_allowed");
        pages = [input.physicalPage];
      }
      try { return this.services.localOcr.discoverRequests(principal.accountId,input.source.resourceId,input.source.sourceId,pages,input.limit); }
      catch (error) { if (error instanceof LocalOcrError) fail("not_found_or_forbidden"); throw error; }
    });
  }
  /**
   * Your book OCR tasks, newest first, for one document or for every document this run may read. Each task names its document's full source
   * and Library, which read_ocr_book_diagnostics and inspect_ocr_book_resume take.
   */
  discoverOcrBooks(context: CoreExecutionContext, value: unknown) {
    const input = parseResearchOcrBookDiscovery(value);
    return this.services.store.inRunTransaction(context, run => {
      const principal = this.principal(context);
      if (input.source) this.authorizedOcr(principal, run, input.source, input.libraryId);
      let jobs: ReturnType<LocalOcrService["books"]>;
      try { jobs = this.services.localOcr.books(principal.accountId, input.source ? { resourceId: input.source.resourceId, sourceId: input.source.sourceId } : {}); }
      catch (error) { if (error instanceof LocalOcrError) fail("not_found_or_forbidden"); throw error; }
      // A task is listed only when its document is readable in this run; a task elsewhere is left out, not refused.
      const located = jobs.filter(job => input.state === undefined || job.state === input.state).flatMap(job => {
        if (input.source) return [{ job, source: input.source, libraryId: input.libraryId }];
        try {
          const resolved = this.services.projectScope.resolveContextSource(principal, job.resourceId, job.sourceId);
          this.authorizedOcr(principal, run, resolved.source, resolved.libraryId);
          return [{ job, source: resolved.source, libraryId: resolved.libraryId }];
        } catch (error) {
          if (error && typeof error === "object" && "code" in error) return [];
          throw error;
        }
      }).sort((left, right) => right.job.createdAt.localeCompare(left.job.createdAt) || left.job.id.localeCompare(right.job.id));
      const limit = input.limit ?? 20, listed = located.slice(0, limit);
      const titles = this.services.projectScope.resourceTitles(principal, listed.map(item => item.source.resourceId));
      return { observation: "core_book_ocr_jobs" as const, historicalSnapshot: true as const, observedAt: this.observationTime(), hasMore: located.length > limit,
        jobs: listed.map(({ job, source, libraryId }) => ({ bookId: job.id, title: titles.get(source.resourceId) ?? null, source, libraryId, state: job.state,
          errorCode: job.errorCode, failedPhysicalPage: job.failedPhysicalPage, pageCount: job.pageCount, savedPhysicalPageCount: job.savedPhysicalPages.length,
          createdAt: job.createdAt, updatedAt: job.updatedAt })) };
    });
  }
  /** A later step rechecks that each listed task's document is still readable here; the tasks' states may have moved on since the list. */
  authorizeOcrBooks(context: CoreExecutionContext, jobs: readonly { source: SourceVersion; libraryId: string | null }[]): void {
    this.services.store.inRunTransaction(context, run => {
      const principal = this.principal(context);
      for (const job of jobs) this.authorizedOcr(principal, run, job.source, job.libraryId);
    });
  }
  private observationTime(): string { return (this.services.now?.() ?? new Date()).toISOString(); }
  private diagnostic(principal: ResearchAgentPrincipal, run: AgentRunState,
    input: ResearchOcrRequestReadInput | ResearchOcrBookReadInput): DiagnosticSnapshot {
    this.authorizedOcr(principal, run, input.source, input.libraryId);
    try {
      if ("requestId" in input) {
        const observed = this.services.localOcr.requestEvents(principal.accountId, input.requestId), latest = observed.events.at(-1);
        if (!latest || observed.events.some(event => event.resourceId !== input.source.resourceId || event.sourceId !== input.source.sourceId)) fail("source_changed");
        return { taskKind: "ocr_request", taskId: input.requestId, events: observed.events,
          value: json({ observation: observed.observation, historicalSnapshot: true, observedAt: this.observationTime(), taskId: input.requestId,
            latestRecordedState: observed.latestRecordedState, liveInCurrentProcessAtObservation: observed.liveInCurrentProcess,
            latestSequence: latest.sequence, physicalPage: latest.physicalPage, errorCode: latest.errorCode,
            attemptId: latest.attemptId, resultId: latest.resultId, recordedAt: latest.recordedAt }) };
      }
      const observed = this.services.localOcr.bookEvents(principal.accountId, input.bookId, input.afterSequence ?? 0), job = observed.job;
      if (job.resourceId !== input.source.resourceId || job.sourceId !== input.source.sourceId) fail("source_changed");
      return { taskKind: "ocr_book", taskId: input.bookId, events: observed.events,
        value: json({ observation: observed.observation, historicalSnapshot: true, observedAt: this.observationTime(), taskId: job.id,
          stateAtObservation: job.state, errorCode: job.errorCode, failedPhysicalPage: job.failedPhysicalPage, pageCount: job.pageCount,
          savedPhysicalPageCount: job.savedPhysicalPages.length, updatedAt: job.updatedAt,
          latestSequence: observed.latestSequence, nextSequence: observed.nextSequence, historyLimited: observed.historyLimited }) };
    } catch (error) {
      if (error instanceof LocalOcrError) fail(error.code === "invalid_request" ? "invalid_input" : "not_found_or_forbidden"); throw error;
    }
  }
  private diagnosticText(target: SourceVersion, snapshot: Pick<DiagnosticSnapshot, "events" | "taskKind" | "taskId">): string {
    return text({ observation: "core_persisted_job_state", taskKind: snapshot.taskKind, source: target, taskId: snapshot.taskId, events: snapshot.events });
  }
  readDiagnostic(context: CoreExecutionContext, value: unknown, kind: "ocr_request" | "ocr_book"): { value: Json; reads: EvidenceRead[] } {
    const input = kind === "ocr_request" ? parseResearchOcrRequestRead(value) : parseResearchOcrBookRead(value);
    return this.services.store.inRunTransaction(context, run => {
      const snapshot = this.diagnostic(this.principal(context), run, input), { events } = snapshot;
      if (!events.length) return { value: snapshot.value, reads: [] };
      const first = events[0]!, last = events.at(-1)!;
      if (events.length > RESEARCH_READ_TOOL_LIMITS.diagnosticEvents || events.some((event, index) => event.sequence !== first.sequence + index)) fail("source_changed");
      const current = this.diagnosticText(input.source, snapshot);
      const receipt = this.services.store.recordRead(context, { source: input.source, visibility: "account_private",
        origin: { kind: "task_events", revision: last.sequence }, location: { kind: "task_events", taskKind: snapshot.taskKind,
          taskId: snapshot.taskId, attemptId: last.attemptId, firstSequence: first.sequence, lastSequence: last.sequence },
        contentSha256: sha(current), contentBytes: Buffer.byteLength(current) });
      return { value: snapshot.value, reads: [{ evidenceId: receipt.id, receipt, text: current }] };
    });
  }
  private validate(principal: ResearchAgentPrincipal, run: AgentRunState, receipt: SourceReadReceipt): EvidenceRead {
    if (receipt.origin.kind === "desktop_retained_ocr" || receipt.origin.kind === "desktop_transient_ocr") {
      const current = receipt.origin.kind === "desktop_transient_ocr" ? this.devicePage(principal, run) : this.retainedPage(principal, run);
      const { source, visibility, origin, location, contentSha256, contentBytes } = receipt;
      if (providerJson(current.input) !== providerJson({ source, visibility, origin, location, contentSha256, contentBytes })) fail("source_changed");
      return { evidenceId: receipt.id, receipt, text: current.text };
    }
    if (isStrictEvidenceScope(run.envelope.scope) && !(run.envelope.desktopOcrCatalogue === true && receipt.origin.kind === "canonical_metadata")) fail("tool_not_allowed");
    let current: string;
    if (receipt.origin.kind === "canonical_metadata") {
      const libraryId = this.authorizedMetadata(principal, run, receipt.source);
      if (receipt.visibility !== "source_inherited" || receipt.location.kind !== "metadata" ||
        receipt.location.metadataVersion !== receipt.origin.version || text(receipt.location.fields) !== text(METADATA_FIELDS)) fail("source_changed");
      const detail = this.details(principal, run, { libraryId, source: receipt.source });
      if (detail.metadataVersion !== receipt.origin.version) fail("source_changed");
      current = this.metadataText(detail);
    } else if (receipt.origin.kind === "task_events") {
      const libraryId = this.services.projectScope.isAccountOwnedResource(principal,receipt.source.resourceId)
        ? null : this.authorized(principal,run,receipt.source);
      const location = receipt.location;
      if (receipt.visibility !== "account_private" || location.kind !== "task_events" || receipt.origin.revision !== location.lastSequence) fail("source_changed");
      const snapshot = this.diagnostic(principal, run, location.taskKind === "ocr_request"
        ? { libraryId, source: receipt.source, requestId: location.taskId }
        : { libraryId, source: receipt.source, bookId: location.taskId, afterSequence: location.firstSequence - 1 });
      snapshot.events = snapshot.events.filter(event => event.sequence >= location.firstSequence && event.sequence <= location.lastSequence);
      if (snapshot.events.length !== location.lastSequence - location.firstSequence + 1 ||
        snapshot.events.some((event, index) => event.sequence !== location.firstSequence + index) ||
        snapshot.events.at(-1)?.attemptId !== location.attemptId) fail("source_changed");
      current = this.diagnosticText(receipt.source, snapshot);
    } else return fail("source_changed");
    if (sha(current) !== receipt.contentSha256 || Buffer.byteLength(current) !== receipt.contentBytes) fail("source_changed");
    return { evidenceId: receipt.id, receipt, text: current };
  }
  revalidate(context: CoreExecutionContext, receiptId: unknown, memo?: RecheckMemo): EvidenceRead {
    id(receiptId);
    return this.services.store.inRunTransaction(context, run => {
      const receipt = this.services.store.getReceipt(context, receiptId);
      if (receipt.origin.kind === "private_ocr") return this.services.privateReader.revalidate(context, receiptId);
      if (receipt.origin.kind === "native_text" || receipt.origin.kind === "shared_ocr") return this.services.indexedReader.revalidate(context, receiptId, memo);
      return this.validate(this.principal(context), run, receipt);
    });
  }
  /** Rechecks a whole conversation's evidence before each model step, so it takes every receipt a turn can hold, not one call's 32. */
  revalidateEvidence(context: CoreExecutionContext, values: readonly string[]): EvidenceRead[] {
    const ids = receiptIds(values, PROVIDER_STEP_LIMITS.receipts);
    return this.services.store.inRunTransaction(context, run => {
      if (run.envelope.scope.kind === "none" && ids.length > 0) fail("tool_not_allowed");
      const memo: RecheckMemo = new Map();
      return ids.map(value => this.revalidate(context, value, memo));
    });
  }
  revalidateReceipts(context: CoreExecutionContext, values: readonly string[]): SourceReadReceipt[] {
    return this.revalidateEvidence(context, values).map(read => read.receipt);
  }
  /** Reopen only authenticated device evidence for this operation, before entering its write transaction. */
  async withDeviceEvidence<T>(principal: ResearchAgentPrincipal, runId: string, values: readonly string[], work: () => T | Promise<T>): Promise<T> {
    const { devicePage,deviceCatalogue,devicePrivateOcr,store } = this.services;
    if (!devicePage && !deviceCatalogue && !devicePrivateOcr) return work();
    const plan = this.services.persistence.runInTransaction(() => {
      const run = store.load(principal,runId);
      const frozen = run.envelope.scope.kind === "library" ? run.envelope.scope.libraryId : run.envelope.workspace.navigation.libraryId;
      return receiptIds(values,PROVIDER_STEP_LIMITS.receipts).map(id => {
        const receipt = store.receiptForPrincipal(principal,runId,id);
        const libraryId = store.deviceReceiptLibrary?.(principal.accountId,runId,id) ?? frozen;
        return {receipt,libraryId};
      });
    });
    const bind = async (index: number): Promise<T> => {
      const item = plan[index];
      if (!item) return work();
      const next = () => bind(index+1);
      const {receipt:{source,origin,location},libraryId} = item;
      const account = principal.accountId;
      if (!libraryId) return next();
      if (origin.kind === "canonical_metadata" && deviceCatalogue && !deviceCatalogue.detail(account,libraryId,source))
        return deviceCatalogue.withTarget(account,{ libraryId,target:source },next);
      if (origin.kind === "private_ocr" && devicePrivateOcr && !devicePrivateOcr.active(account,libraryId,source))
        return devicePrivateOcr.run(account,source,libraryId,next);
      if ((origin.kind === "native_text" || origin.kind === "shared_ocr") && location.kind === "page_text" && devicePage
        && !devicePage.current(account,libraryId,source,location.physicalPage,origin.pageTextId)) {
        const loaded = await devicePage.run(account,source,libraryId,location.physicalPage,async () => ({value:await next()}),undefined,origin.pageTextId);
        return loaded ? loaded.value : fail("source_changed");
      }
      return next();
    };
    return this.withPagesOf(principal.accountId,plan.map(({receipt})=>receipt),() => bind(0));
  }
  /** The pages of these receipts are fetched together, not one after the other. */
  private withPagesOf<T>(account: string, receipts: readonly SourceReadReceipt[], work: () => Promise<T>): Promise<T> {
    const pages = receipts.flatMap(({source,origin,location}) => (origin.kind === "native_text" || origin.kind === "shared_ocr") && location.kind === "page_text"
      ? [{source,physicalPage:location.physicalPage,pageTextId:origin.pageTextId}] : []);
    return this.services.devicePage?.together?.(account,pages,work) ?? work();
  }
  async revalidateEvidenceAsync(context: CoreExecutionContext, values: readonly string[]): Promise<EvidenceRead[]> {
    if (!this.services.devicePrivateOcr && !this.services.devicePage && !this.services.deviceCatalogue) return this.revalidateEvidence(context, values);
    const principal = this.principal(context);
    const ids = receiptIds(values,PROVIDER_STEP_LIMITS.receipts);
    const memo: RecheckMemo = new Map(), out: EvidenceRead[] = [];
    const receipts = this.services.store.inRunTransaction(context,() => ids.map(id => this.services.store.getReceipt(context,id)));
    return this.withPagesOf(principal.accountId,receipts,async () => {
    for (const id of ids) {
      const check = () => this.services.store.inRunTransaction(context,run => {
        if (run.envelope.scope.kind === "none") fail("tool_not_allowed");
        const receipt = this.services.store.getReceipt(context,id);
        if (receipt.origin.kind === "canonical_metadata" && this.services.deviceCatalogue && !this.services.mayReadDeviceSources?.(run)) fail("tool_not_allowed");
      });
      check();
      out.push(await this.withDeviceEvidence(principal,context.runId,[id],() => {
        check();
        const read=this.revalidate(context,id,memo);
        if (!this.services.devicePage?.currentTitle || read.receipt.location.kind!=="page_text" ||
          !["native_text","shared_ocr"].includes(read.receipt.origin.kind)) return read;
        const sourceTitle=this.sourceTitleForReceipt(principal,context.runId,read.receipt);
        return sourceTitle && sourceTitle.length<=500 && sourceTitle.isWellFormed() && !sourceTitle.includes("\0") ? {...read,sourceTitle} : read;
      }));
    }
    return out;
    });
  }
  async revalidateReceiptsAsync(context: CoreExecutionContext, values: readonly string[]): Promise<SourceReadReceipt[]> {
    return (await this.revalidateEvidenceAsync(context, values)).map(read => read.receipt);
  }
  sourceTitleForReceipt(p: ResearchAgentPrincipal, runId: string, receipt: SourceReadReceipt): string | undefined {
    const source = receipt.source;
    const library = this.services.store.deviceReceiptLibrary?.(p.accountId,runId,receipt.id);
    const page = receipt.location.kind === "page_text" ? receipt.location.physicalPage : null;
    return (library && page ? this.services.devicePage?.currentTitle?.(p.accountId,library,source,page) : undefined)
      ?? this.services.projectScope.resourceTitles(p,[source.resourceId]).get(source.resourceId);
  }
  revalidateForApproval(principal: ResearchAgentPrincipal, runId: string, receiptId: unknown): EvidenceRead {
    id(runId); id(receiptId);
    return this.services.persistence.runInTransaction(() => {
      const run = this.services.store.load(principal, runId), receipt = this.services.store.receiptForPrincipal(principal, runId, receiptId);
      if (receipt.origin.kind === "private_ocr") return this.services.privateReader.revalidateForApproval(principal, runId, receiptId);
      if (receipt.origin.kind === "native_text" || receipt.origin.kind === "shared_ocr") return this.services.indexedReader.revalidateForApproval(principal, runId, receiptId);
      return this.validate(principal, run, receipt);
    });
  }
  /** Cached diagnostic summaries are explicitly historical observations. Appended
   * events do not rewrite them; source/task identity and private access still apply.
   */
  authorizeDiagnostic(context: CoreExecutionContext, value: Json, kind: "ocr_request" | "ocr_book"): void {
    const input = kind === "ocr_request" ? parseResearchOcrRequestRead(value) : parseResearchOcrBookRead(value);
    this.services.store.inRunTransaction(context, run => { this.diagnostic(this.principal(context), run, input); });
  }
}

/** The search ran over the text on the researcher's computer: text layers, recognised pages and corrections. Saved runs still carry the second name. */
const DEVICE_TEXT_LIMITATIONS = ["text_on_this_computer_first_16000_characters_per_page","cached_pdf_native_text_only_first_16000_characters_per_page"];
const identifierSchema: Json = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$", maxLength: 128 };
const objectSchema = (properties: Record<string, Json>, required = Object.keys(properties)): Json => ({ type: "object", additionalProperties: false, properties, required });
const sourceSchema = objectSchema({ resourceId: identifierSchema, artifactId: identifierSchema, artifactVersionId: identifierSchema, sourceId: identifierSchema });
const rangeSchema = objectSchema({ start: { type: "integer", minimum: 0 }, end: { type: "integer", minimum: 0 } });
const nullableId: Json = { anyOf: [identifierSchema, { type: "null" }] };
/** A libraryId that may be left out or null: only the account's own project PDF has no library. */
const optionalLibraryId: Json = { anyOf: [identifierSchema, { type: "null" }], description: RESEARCH_LIBRARY_ID_FIELD };
const omittableLibraryId: Json = { ...identifierSchema, description: RESEARCH_LIBRARY_ID_FIELD };
/** A task ID a model copies: it names discover_ocr_requests' taskId, never an attempt or result id (AR0c run 20). */
const ocrTaskIdSchema: Json = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$", maxLength: 128, description: RESEARCH_OCR_TASK_ID_FIELD };
const timestampSchema: Json = { type: "string", format: "date-time" };
const digestSchema: Json = { type: "string", pattern: "^[a-f0-9]{64}$" };
const originSchema: Json = { anyOf: [
  objectSchema({ kind: { const: "native_text" }, pageTextId: identifierSchema, textDigest: digestSchema, producerRevision: { type: "string", maxLength: 256 } }),
  objectSchema({ kind: { const: "shared_ocr" }, pageTextId: identifierSchema, textDigest: digestSchema, producerRevision: { type: "string", minLength: 1, maxLength: 256 }, corrected: { type: "boolean" }, contributor:{type:"string",maxLength:256} },["kind","pageTextId","textDigest","producerRevision","corrected"]),
  objectSchema({ kind: { const: "private_ocr" }, resultId: identifierSchema, resultRevision: { type: "integer", minimum: 1 }, corrected: { type: "boolean" }, verification: { const: "client_rendered_unverified" } }),
  objectSchema({ kind: { const: "desktop_retained_ocr" }, retentionId: identifierSchema, truncated: { type: "boolean" } }),
  objectSchema({ kind: { const: "desktop_transient_ocr" }, truncated: { type: "boolean" }, correctionRevision:{type:"integer",minimum:2} },["kind","truncated"]),
  objectSchema({ kind: { const: "canonical_metadata" }, version: identifierSchema }),
  objectSchema({ kind: { const: "task_events" }, revision: { type: "integer", minimum: 1 } }),
] };
const locationSchema: Json = { anyOf: [
  objectSchema({ kind: { const: "page_text" }, physicalPage: { type: "integer", minimum: 1, maximum: 1_000_000 }, start: { type: "integer", minimum: 0 }, end: { type: "integer", minimum: 0 } }),
  objectSchema({ kind: { const: "metadata" }, metadataVersion: identifierSchema, fields: { type: "array", items: identifierSchema, minItems: 1, maxItems: 64, uniqueItems: true } }),
  objectSchema({ kind: { const: "task_events" }, taskKind: { enum: ["ocr_request", "ocr_book"] }, taskId: identifierSchema, attemptId: nullableId,
    firstSequence: { type: "integer", minimum: 1 }, lastSequence: { type: "integer", minimum: 1 } }),
] };
const physicalPageSchema = { type: "integer", minimum: 1, maximum: 1_000_000 };
const pageSchema = objectSchema({ libraryId: identifierSchema, source: sourceSchema, physicalPage: physicalPageSchema,
  pageTextId: identifierSchema, range: rangeSchema }, ["libraryId", "source", "physicalPage"]);
const indexedPageList = { type: "array", items: pageSchema, minItems: 1, maxItems: INDEXED_READER_LIMITS.pages };
export const indexedPageListInput = objectSchema({ pages: indexedPageList });
export const foundPageListInput = (ids?: string[]) => objectSchema({ pages: { ...indexedPageList,
  items: objectSchema({ sourceId: ids && ids.length <= 64 ? {type:"string",enum:ids} : identifierSchema, physicalPage: physicalPageSchema }) } });

const receiptSchema = objectSchema({ receiptId: identifierSchema, source: sourceSchema, visibility: { enum: ["source_inherited", "account_private"] },
  origin: originSchema, location: locationSchema, contentBytes: { type: "integer", minimum: 0 },
  representation: objectSchema({ kind: { enum: ["native_text", "shared_ocr"] }, truncated: { type: "boolean" } }) },
  ["receiptId", "source", "visibility", "origin", "location", "contentBytes"]);
const readsSchema: Json = { type: "array", items: receiptSchema, maxItems: RESEARCH_READ_TOOL_LIMITS.receipts };
const diagnosticBase = { observation: { const: "core_persisted_job_state" }, historicalSnapshot: { const: true }, observedAt: timestampSchema,
  taskId: identifierSchema, latestSequence: { type: "integer", minimum: 0, maximum: 2048 }, errorCode: { type: ["string", "null"], maxLength: 128 } } satisfies Record<string, Json>;
const requestObservationSchema = objectSchema({ ...diagnosticBase, latestRecordedState: { enum: ["queued", "running", "succeeded", "failed", "cancelled"] },
  liveInCurrentProcessAtObservation: { type: "boolean" }, physicalPage: { type: "integer", minimum: 1 }, attemptId: nullableId, resultId: nullableId, recordedAt: timestampSchema });
const bookObservationSchema = objectSchema({ ...diagnosticBase, stateAtObservation: { enum: ["queued", "running", "paused", "failed", "cancelled", "succeeded"] },
  failedPhysicalPage: { type: ["integer", "null"], minimum: 1 }, pageCount: { type: "integer", minimum: 1, maximum: 500 }, savedPhysicalPageCount: { type: "integer", minimum: 0, maximum: 500 },
  updatedAt: timestampSchema, nextSequence: { type: "integer", minimum: 0, maximum: 2048 }, historyLimited: { type: "boolean" } });
function summary(read: EvidenceRead): Json {
  const receipt = read.receipt;
  return json({ receiptId: receipt.id, source: receipt.source, visibility: receipt.visibility, origin: receipt.origin,
    location: receipt.location, contentBytes: receipt.contentBytes, ...(read.representation ? { representation: read.representation } : {}) });
}
// Keep a window's source identities for follow-up reads. Bound page strings
// separately: ranges contain multibyte en dashes and the ledger also stores
// up to 32 receipt summaries plus its outer envelope.
function searchDocuments(documents: ResearchSearchDocument[], reads: readonly EvidenceRead[], matchingDocuments = documents.length) {
  const ids = new Set(reads.map(read => read.receipt.source.resourceId));
  const listed = documents.length > SEARCH_DOCUMENT_LIMIT ? documents.filter(doc => ids.has(doc.documentId)) : documents;
  let remaining = 64 * 1024;
  return {
    ...(matchingDocuments > listed.length && { matchingDocuments, documentsTruncated: true }),
    documents: listed.map(doc => {
      const bytes = Buffer.byteLength(doc.pages);
      if (bytes > remaining) return {...doc, pages:""};
      remaining -= bytes;
      return doc;
    }),
  };
}
function success(value: Json, reads: readonly EvidenceRead[]): ToolResult<Json> {
  return { ok: true, value, receiptIds: reads.map(read => read.receipt.id), operationReceiptId: null };
}
function definition(name: string, description: string, inputSchema: Json, outputSchema: Json, requiredPermissions = ["source:read"]): ToolDefinition {
  return { name, version: "research_read_v1", description, inputSchema, outputSchema, effect: "read", requiredPermissions,
    timeoutMs: 60_000, maxOutputBytes: RESEARCH_READ_TOOL_LIMITS.outputBytes, replay: "reauthorize_read" };
}

/** Registry owns reservation, quotas, leases, cancellation and persisted results.
 * Handlers own exact service calls and reauthorization, never provider/model routing.
 */
export function createResearchReadTools(services: ResearchReadToolServices,
  evidence = new ResearchReadEvidence(services), sharedIndex = true, cachedIndex = sharedIndex && !!services.devicePage?.search, windowedDocuments = false, singleHan = false): RegisteredResearchTool[] {
  const correctionSearch = services.indexedReader.correctionSearch(services.privateReader);
  const isAutomatic = (context: CoreExecutionContext) => services.store.inRunTransaction(context, run => run.envelope.registryVersion === AUTOMATIC_REGISTRY);
  const observedAt = () => (services.now?.() ?? new Date()).toISOString();
  // The registry reopens the sources for every receipt after this hook. Here
  // bind the displayed summaries to that exact list, including empty searches.
  const revalidate = (_context: CoreExecutionContext, _input: Json, result: ToolResult<Json>) => {
    if (!result.ok) return;
    const value = result.value;
    if (!value || typeof value !== "object" || Array.isArray(value)) fail("source_changed");
    const reads = "reads" in value ? value.reads : ["read" in value ? value.read : value];
    if (!Array.isArray(reads) || reads.length !== result.receiptIds.length ||
      reads.some((read, i) => !read || typeof read !== "object" || Array.isArray(read) ||
        read.receiptId !== result.receiptIds[i])) fail("source_changed");
  };
  const deviceScope=(context:CoreExecutionContext, search:ReturnType<typeof parseResearchIndexedSearch>,
    docs?:{source:SourceVersion;libraryId:string|null}[])=>services.store.inRunTransaction(context,run=>{
    const documentId=search.documentId ?? search.source?.resourceId;
    const prior=run.envelope.scope.kind==="auto" && run.envelope.workspace.navigation.libraryId && documentId
      ? services.store.deviceReadLocator?.(context,documentId) : null;
    const target=services.projectScope.workstationSearch(context,run,search,!!services.externalDeviceModel?.(run),prior??undefined);
    if (!target) return null;
    if (!services.mayReadDeviceSources?.(run)) fail("tool_not_allowed");
    const {resourceIds,sourceFilters}=target;
    const allowed=resourceIds && new Set(resourceIds);
    for (const {source,libraryId} of docs??[]) {
      if (!libraryId || (target.libraryId && target.libraryId!==libraryId) ||
        (search.documentId && search.documentId!==source.resourceId) || (search.source && !sameResearchSource(search.source,source)) ||
        (allowed && !allowed.has(source.resourceId)) ||
        (sourceFilters && !sourceFilters.some(s=>s.resourceId===source.resourceId && s.sourceId===source.sourceId &&
          (!s.libraryId || s.libraryId===libraryId) && (!s.artifactId || s.artifactId===source.artifactId) &&
          (!s.artifactVersionId || s.artifactVersionId===source.artifactVersionId)))) fail("tool_not_allowed");
      services.projectScope.deviceSourceScope({accountId:context.authenticatedAccountId,authRevision:context.authRevision},run,source,libraryId);
    }
    return target;
  });
  const titled = { source: sourceSchema, title: { type: "string", maxLength: RESEARCH_PROJECT_LIMITS.titleUnits }, titleTruncated: { type: "boolean" } } satisfies Record<string, Json>;
  const projectEntrySchema: Json = { anyOf: [
    objectSchema({ ownership: { const: "library" }, libraryId: identifierSchema, ...titled }),
    objectSchema({ ownership: { const: "account" }, libraryId: { type: "null" }, ...titled }),
    objectSchema({ ownership: { const: "unsupported" }, resourceId: identifierSchema, reason: { enum: ["not_pdf", "no_private_record", "unavailable"] } }),
  ] };
  const provenanceHolding = { source: sourceSchema, title: { type: "string" } } satisfies Record<string, Json>;
  const provenanceSource = (value: unknown) => {
    object(value, [], ["source"]);
    return value.source === undefined ? undefined : source(value.source);
  };
  async function withCollectionAccess<T>(context:CoreExecutionContext,input:{projectId?:string},read:()=>T):Promise<T> {
    if (!services.deviceCollections) return read();
    const ids=services.store.inRunTransaction(context,run=>{
      if (!services.mayReadDeviceSources?.(run)) fail("tool_not_allowed");
      if (services.externalDeviceModel?.(run) && !selectedProjectTarget(run,input.projectId)) fail("tool_not_allowed");
      return services.projectScope.collectionResourceIds(context,run,input);
    });
    return services.deviceCollections(context.authenticatedAccountId,ids,read);
  }
  const collectionList = (context:CoreExecutionContext) => services.store.inRunTransaction(context,run => {
    if (services.deviceCollections && !services.mayReadDeviceSources?.(run)) fail("tool_not_allowed");
    return services.projectScope.listCollections(context,run,services.externalDeviceModel?.(run));
  });
  const collectionEntrySchema = objectSchema({ projectId: identifierSchema, name: { type: "string", maxLength: RESEARCH_PROJECT_LIMITS.titleUnits },
    nameTruncated: { type: "boolean" }, parentId: nullableId, documents: { type: "integer", minimum: 0 }, open: { type: "boolean" } });
  const projectList = (context:CoreExecutionContext,input:Json)=>withCollectionAccess(context,parseResearchProjectSourceList(input),()=>evidence.listProjectSources(context,input));
  async function readOpenPage(context:CoreExecutionContext, selected:boolean) {
    const read = () => selected ? services.indexedReader.readCurrentPage(context,services.privateReader,true) : evidence.readReaderPage(context);
    const open = services.store.inRunTransaction(context,run => {
      const {reader,navigation} = run.envelope.workspace;
      return reader && navigation.libraryId && !run.envelope.devicePageOcr && !run.envelope.retainedDesktopOcrId
        ? {reader,library:navigation.libraryId} : null;
    });
    const verified = services.devicePage && open
      ? await services.devicePage.run(context.authenticatedAccountId,open.reader.source,open.library,open.reader.physicalPage,read,() => fail("context_unavailable"),
        selected ? open.reader.selections[0]?.textRevision : undefined) : null;
    return verified ?? read();
  }
  return [
    { definition: definition("read_current_selection", "Read only the selection currently verified on the open PDF page. Prefer this over the whole page when the user refers to selected words. Takes no arguments.",
      objectSchema({}), receiptSchema),
      parse: value => { object(value, []); return json(value); },
      execute: async context => { const read = await readOpenPage(context,true); return success(summary(read), [read]); },
      revalidate },
    { definition: definition("read_current_page", "Read the whole page open in the reader, from the shared full text or your own OCR. Takes no arguments.",
      objectSchema({}), receiptSchema, ["source:read", "personal_ocr:read"]),
      parse: value => { object(value, []); return json(value); },
      execute: async context => {
        if (services.devicePrivateOcr) {
          const open = services.store.inRunTransaction(context, run => {
            if (run.envelope.retainedDesktopOcrId || run.envelope.devicePageOcr || run.envelope.scope.kind !== "auto") return null;
            const reader = run.envelope.workspace.reader;
            const libraryId = run.envelope.workspace.navigation.libraryId;
            return reader && libraryId ? { reader, libraryId } : null;
          });
          if (open) {
            const read = await services.devicePrivateOcr.run(context.authenticatedAccountId, open.reader.source, open.libraryId, () => {
              const items = services.localOcr.results(context.authenticatedAccountId, {
                resourceId: open.reader.source.resourceId, sourceId: open.reader.source.sourceId, physicalPage: open.reader.physicalPage,
              });
              const newest = items.find(item => (item.correctedText !== null ? item.correctedText : item.machine.text) !== null);
              if (!newest) return null;
              const text = newest.correctedText !== null ? newest.correctedText : newest.machine.text!;
              return services.privateReader.readPrivateOcr(context, {
                libraryId: open.libraryId, source: open.reader.source, physicalPage: open.reader.physicalPage,
                resultId: newest.id, resultRevision: newest.revision, range: boundedPageRange(text),
              });
            }).catch(error => {
              // A cloud holding can be readable without a local OCR grant. The shared read authenticates the source independently.
              if (services.devicePage && error instanceof Error && "code" in error && error.code === "not_found_or_forbidden") return null;
              throw error;
            });
            if (read) return success(summary(read), [read]);
          }
        }
        const read = await readOpenPage(context,false);
        return success(summary(read), [read]);
      },
      revalidate },
    { definition: definition(RESEARCH_COLLECTIONS_TOOL, "List your own research collections (收藏集) with their names, how many documents each holds and which one is open, newest first. Use it to find a collection the researcher names, then pass its projectId to search_indexed_passages or list_project_sources. Takes no arguments.",
      objectSchema({}, []),
      objectSchema({ observation: { const: "collections_snapshot" }, observedAt: timestampSchema,
        collections: { type: "array", maxItems: RESEARCH_PROJECT_LIMITS.listedCollections, items: collectionEntrySchema }, hasMore: { type: "boolean" } })),
      parse: value => { object(value, []); return json({}); },
      execute: async context => success(json({ observation: "collections_snapshot", observedAt: observedAt(), ...await collectionList(context) }), []),
      revalidate: async (context, _input, result) => {
        if (!result.ok) return;
        object(result.value, ["observation", "observedAt", "collections", "hasMore"]);
        const { observation: _observation, observedAt: _observedAt, ...recorded } = result.value;
        if (providerJson(recorded) !== providerJson(await collectionList(context))) fail("source_changed");
      } },
    { definition: definition("list_project_sources", "List the documents in one of your research collections, with titles and the source identities needed to read or search them: the open collection (the workspace's projectId or collectionId) by default, or another one by its projectId from list_research_collections.",
      objectSchema({ projectId: identifierSchema, afterResourceId: identifierSchema, limit: { type: "integer", minimum: 1, maximum: RESEARCH_PROJECT_LIMITS.listedSources } }, []),
      objectSchema({ observation: { const: "project_scope_snapshot" }, observedAt: timestampSchema, projectId: identifierSchema, collectionRevision: { type: "integer", minimum: 0 },
        sources: { type: "array", maxItems: RESEARCH_PROJECT_LIMITS.listedSources, items: projectEntrySchema }, omittedUnavailable: { type: "integer", minimum: 0 },
        hasMore: { type: "boolean" }, nextAfterResourceId: nullableId })),
      parse: value => json(parseResearchProjectSourceList(value)),
      execute: async (context, input) => success(json({ observation: "project_scope_snapshot", observedAt: observedAt(), ...await projectList(context, input) }), []),
      revalidate: async (context, input, result) => {
        if (!result.ok) return;
        object(result.value, ["observation", "observedAt", "projectId", "collectionRevision", "sources", "omittedUnavailable", "hasMore", "nextAfterResourceId"]);
        const { observation: _observation, observedAt: _observedAt, ...recorded } = result.value;
        if (providerJson(recorded) !== providerJson(await projectList(context, input))) fail("source_changed");
      } },
    { definition: definition("discover_ocr_requests", "Find your single-page OCR tasks for a document page, newest first, with each task's state. Read a task with read_ocr_request_diagnostics to learn why it failed. Does not start OCR."+RESEARCH_LIBRARY_ID_NOTE,
      objectSchema({libraryId:optionalLibraryId,source:sourceSchema,physicalPage:{type:"integer",minimum:1,maximum:1_000_000},limit:{type:"integer",minimum:1,maximum:20}},["source"]),
      objectSchema({observation:{const:"core_persisted_job_state"},historicalSnapshot:{const:true},observedAt:timestampSchema,
        retentionLimited:{const:true},hasMore:{type:"boolean"},requests:{type:"array",maxItems:20,items:objectSchema({
          taskId:identifierSchema,physicalPage:{type:"integer",minimum:1,maximum:1_000_000},latestSequence:{type:"integer",minimum:1,maximum:3},
          latestRecordedState:{enum:["queued","running","succeeded","failed","cancelled"]},errorCode:{type:["string","null"],maxLength:128},
          attemptId:nullableId,resultId:nullableId,recordedAt:timestampSchema,liveInCurrentProcessAtObservation:{type:"boolean"},
        })}}),["source:read","personal_ocr:read"]),
      parse:value => json(parseResearchOcrDiscovery(value)),
      execute:(context,input) => success(json(evidence.discoverOcrRequests(context,input)),[]),
      revalidate:(context,input,result) => {
        if (!result.ok) return;
        const current = evidence.discoverOcrRequests(context,input);
        object(result.value,["observation","historicalSnapshot","observedAt","retentionLimited","hasMore","requests"]);
        if (providerJson({requests:result.value.requests,hasMore:result.value.hasMore}) !==
          providerJson({requests:current.requests,hasMore:current.hasMore})) fail("source_changed");
      } },
    { definition: definition("discover_ocr_book_jobs", "List your whole-book OCR tasks (both DeepSeek Cloud OCR and paired local device tasks), newest first, with each task's state (queued, running, "
        + "paused, failed, cancelled, succeeded), error code, failed page and progress. Omit both source and libraryId to list the tasks of every document you can read "
        + "here, or name one document with source (and libraryId for a Library document); state narrows the list. Each task gives the bookId, source and libraryId that read_ocr_book_diagnostics (why it "
        + "stopped), inspect_ocr_book_resume, wait_ocr_book_job, and propose_ocr_book_control take. Does not start OCR." + RESEARCH_LIBRARY_ID_NOTE,
      objectSchema({ libraryId: omittableLibraryId, source: sourceSchema, state: { enum: [...OCR_BOOK_STATES] },
        limit: { type: "integer", minimum: 1, maximum: OCR_BOOK_DISCOVERY_LIMIT } }, []),
      objectSchema({ observation: { const: "core_book_ocr_jobs" }, historicalSnapshot: { const: true }, observedAt: timestampSchema, hasMore: { type: "boolean" },
        jobs: { type: "array", maxItems: OCR_BOOK_DISCOVERY_LIMIT, items: objectSchema({ bookId: identifierSchema, title: { type: ["string", "null"] },
          source: sourceSchema, libraryId: { type: ["string", "null"] }, state: { enum: [...OCR_BOOK_STATES] }, errorCode: { type: ["string", "null"], maxLength: 128 },
          failedPhysicalPage: { type: ["integer", "null"] }, pageCount: { type: "integer", minimum: 1 }, savedPhysicalPageCount: { type: "integer", minimum: 0 },
          createdAt: timestampSchema, updatedAt: timestampSchema }) } }), ["source:read", "personal_ocr:read"]),
      parse: value => json(parseResearchOcrBookDiscovery(value)),
      execute: (context, input) => success(json(evidence.discoverOcrBooks(context, input)), []),
      revalidate: (context, _input, result) => {
        if (!result.ok) return;
        object(result.value, ["observation", "historicalSnapshot", "observedAt", "hasMore", "jobs"]);
        if (!Array.isArray(result.value.jobs)) fail("invalid_input");
        evidence.authorizeOcrBooks(context, result.value.jobs as unknown as { source: SourceVersion; libraryId: string | null }[]);
      } },
    { definition: definition("read_private_ocr", "Read your own saved OCR text, or your correction of it, for a page range of a document."+RESEARCH_LIBRARY_ID_NOTE,
      objectSchema({ libraryId: omittableLibraryId, source: sourceSchema, physicalPage: { type: "integer", minimum: 1, maximum: 1_000_000 },
        resultId: identifierSchema, resultRevision: { type: "integer", minimum: 1 }, range: rangeSchema }, ["source", "physicalPage", "resultId", "resultRevision", "range"]),
      receiptSchema, ["source:read", "personal_ocr:read"]),
      parse: value => json(parsePrivateOcrReadInput(value)),
      execute: async (context, input) => {
        const parsed = parsePrivateOcrReadInput(input);
        const read = services.devicePrivateOcr && parsed.libraryId
          ? await services.devicePrivateOcr.run(context.authenticatedAccountId, parsed.source, parsed.libraryId, () => services.privateReader.readPrivateOcr(context, input))
          : services.privateReader.readPrivateOcr(context, input);
        return success(summary(read), [read]);
      }, revalidate },
    { definition: definition("discover_private_ocr", "List your saved OCR results and corrections for a page of a document, so you can read them with read_private_ocr."+RESEARCH_LIBRARY_ID_NOTE,
      objectSchema({ libraryId: omittableLibraryId, source: sourceSchema, physicalPage: { type: "integer", minimum: 1, maximum: 1_000_000 },
        limit: { type: "integer", minimum: 1, maximum: CORRECTION_DISCOVERY_LIMIT } }, ["source", "physicalPage"]),
      objectSchema({ source: sourceSchema, physicalPage: { type: "integer", minimum: 1 }, hasMore: { type: "boolean" }, results: { type: "array", maxItems: CORRECTION_DISCOVERY_LIMIT,
        items: objectSchema({ resultId: identifierSchema, revision: { type: "integer", minimum: 1 }, hasCorrection: { type: "boolean" }, authoritative: { type: "boolean" },
          textAvailable: { type: "boolean" }, ranges: { type: "array", items: rangeSchema } }) } }), ["source:read", "personal_ocr:read"]),
      parse: value => json(parsePrivateOcrDiscovery(value)),
      execute: async (context, input) => {
        const parsed = parsePrivateOcrDiscovery(input);
        const discovered = services.devicePrivateOcr && parsed.libraryId
          ? await services.devicePrivateOcr.run(context.authenticatedAccountId, parsed.source, parsed.libraryId, () => correctionSearch.discoverDevicePrivateOcr(context, input, services.localOcr))
          : correctionSearch.discover(context, input);
        return success(json(discovered), []);
      },
      revalidate: async (context, input, result) => {
        if (!result.ok) return;
        const parsed = parsePrivateOcrDiscovery(input);
        const current = services.devicePrivateOcr && parsed.libraryId
          ? await services.devicePrivateOcr.run(context.authenticatedAccountId, parsed.source, parsed.libraryId, () => correctionSearch.discoverDevicePrivateOcr(context, input, services.localOcr))
          : correctionSearch.discover(context, input);
        if (providerJson(result.value) !== providerJson(current)) fail("source_changed");
      } },
    { definition: definition("read_indexed_pages", `Read whole pages, or a character range, of library documents from the full text, up to ${INDEXED_READER_LIMITS.pages} pages per call. Pass either { pages: [...] } for arbitrary pages, or the compact single-book form { libraryId, source, startPage, endPage } to read a contiguous page range without repeating source metadata. Your own OCR corrections take precedence. Copy libraryId and source from a search result or the workspace. A longer list or range returns its first ${INDEXED_READER_LIMITS.pages} pages. `
      + "Pages that cannot be returned are named in unavailable: no_text (nothing recognised yet, the page needs OCR), own_correction (your corrected transcription replaces it, read it with read_private_ocr), "
      + "past_end (the range starts after the page's text), outside_selection, changed (search again for the current edition), not_accessible, not_available.",
      objectSchema({
        pages: { ...indexedPageList, maxItems: 500 },
        libraryId: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$", maxLength: 128, description: "Required in range mode (alongside source, startPage, endPage). With pages[] it counts for the entries that name none." },
        source: sourceSchema,
        startPage: { type: "integer", minimum: 1, maximum: 1_000_000 },
        endPage: { type: "integer", minimum: 1, maximum: 1_000_000 },
      }, []), objectSchema({ reads: readsSchema, unavailable: { type: "array", items: objectSchema({ sourceId: identifierSchema, page: { type: "integer", minimum: 1 },
        reason: { enum: ["no_text", "own_correction", "past_end", "outside_selection", "changed", "not_accessible", "not_available"] } }) } }, ["reads"])),
      parse: value => {
        if (!value || typeof value !== "object" || Array.isArray(value)) fail("invalid_input");
        const raw = value as Record<string, unknown>;
        if (Object.hasOwn(raw, "pages")) {
          // A library or book given once beside the list counts for every entry that names none.
          object(raw, ["pages"], ["libraryId", "source"]);
          const { pages: list, ...shared } = raw;
          const pages = array(list, 500);
          if (!pages.length) fail("invalid_input");
          return json({ pages: pages.map(page => {
            if (!page || typeof page !== "object" || Array.isArray(page)) return parseIndexedPageRead(page);
            const entry: Record<string, unknown> = { ...shared, ...page };
            // Models repeat the document's id next to its source.
            if (entry.resourceId !== undefined && entry.resourceId === (entry.source as SourceVersion | undefined)?.resourceId) delete entry.resourceId;
            return parseIndexedPageRead(entry);
          }).slice(0, INDEXED_READER_LIMITS.pages) });
        }
        object(raw, ["libraryId", "source", "startPage", "endPage"]);
        id(raw.libraryId);
        const src = source(raw.source);
        integer(raw.startPage, 1, 1_000_000);
        integer(raw.endPage, raw.startPage as number, 1_000_000);
        const expanded = [];
        for (let p = raw.startPage as number; p <= (raw.endPage as number) && expanded.length < INDEXED_READER_LIMITS.pages; p++) {
          expanded.push(parseIndexedPageRead({ libraryId: raw.libraryId, source: src, physicalPage: p }));
        }
        return json({ pages: expanded });
      },
      execute: async (context, input) => {
        const { reads, unavailable } = await services.indexedReader.readAvailablePages(context,input,services.mayReadDeviceSources);
        return success(json({ reads: reads.map(summary), ...(unavailable.length ? { unavailable } : {}) }), reads);
      }, revalidate },
    { definition: definition("search_indexed_passages", "Full-text search of the library and of your own OCR corrections. The query is one or more keywords separated by spaces, not a sentence: "
        + "a page matches when it contains any of them, each Chinese keyword exactly as written (traditional and simplified forms match each other; "
        + (singleHan ? "single Chinese characters are searchable inside words" : "use two or more characters, since a single character matches only where it stands alone") + ") and each other word whole. "
        + "Use the sources' own language and script; put variants, synonyms and names in one query. "
        + (windowedDocuments ? "total counts matching pages. documents lists matching documents with page numbers. When documentsTruncated, matchingDocuments counts all matching documents and only documents in this window are listed. Follow nextOffset for more. If pages is empty, search that document by documentId. " :
          "The result counts every matching page (total) and lists every matching document with all its matching page numbers (documents), most matches first; an empty pages string means that list did not fit, so search that document by documentId to get it; ")
        + `results holds the text around the match for pages offset to offset + limit in relevance order (limit ${RESEARCH_SEARCH_WINDOW.default} by default, up to ${RESEARCH_SEARCH_WINDOW.max}); `
        + "when nextOffset is not null, search again with that offset for the next pages. To read a whole page, use read_indexed_pages. "
        + "Where it looks: by default the collection that is open (the workspace's projectId or collectionId), otherwise the whole library. Give at most one of: documentId, to search only one document (its id from any result); "
        + "projectId, to search another of your collections (from list_research_collections); wholeLibrary: true, to search the whole library while a collection is open. libraryId may be left out."
        + (cachedIndex ? " Pages that were only recognised on this computer are found by global_hybrid_search." : "")
        + (sharedIndex ? " The shared index covers Library content only. See privateCorrectionsIncluded for whether personal corrections were searched." : ""),
      objectSchema({ query: { type: "string", minLength: 1, maxLength: INDEXED_READER_LIMITS.queryChars }, libraryId: identifierSchema,
        projectId: identifierSchema, documentId: identifierSchema, wholeLibrary: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: RESEARCH_SEARCH_WINDOW.max }, offset: { type: "integer", minimum: 0 } }, ["query"]),
      objectSchema({ reads: readsSchema, indexedOnly: sharedIndex ? {type:"boolean"} : {const:false}, privateCorrectionsIncluded: sharedIndex ? {type:"boolean"} : {const:true}, limitations: { type: "array", maxItems: cachedIndex ? 2 : 1, items: cachedIndex ? { enum: ["account_private_machine_text_not_indexed",...DEVICE_TEXT_LIMITATIONS,"incomplete_document_or_page_coverage"] } : { const: "account_private_machine_text_not_indexed" } },
        unsupportedAccountResources: { type: "integer", minimum: 0 }, total: { type: "integer", minimum: 0 }, offset: { type: "integer", minimum: 0 },
        nextOffset: { anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }] },
        ...(windowedDocuments && { matchingDocuments: { type: "integer", minimum: 0 }, documentsTruncated: { const: true } }),
        documents: { type: "array", items: objectSchema({ documentId: identifierSchema, libraryId: nullableId, source: sourceSchema,
          matchingPages: { type: "integer", minimum: 1 }, pages: { type: "string" } }) },
        observation: { const: "indexed_search_snapshot" }, observedAt: { type: "string", format: "date-time" } }, ["reads", "indexedOnly", "privateCorrectionsIncluded", "limitations", "unsupportedAccountResources", "observation", "observedAt"])),
      parse: value => json(parseResearchIndexedSearch(value)),
      execute: async (context, input) => {
        if (isAutomatic(context)) {
          const found = services.indexedReader.searchPassages(context, input);
          return success(json({ reads: found.reads.map(summary), indexedOnly: true, privateCorrectionsIncluded: false,
            observation: "indexed_search_snapshot", observedAt: observedAt() }), found.reads);
        }
        const search=parseResearchIndexedSearch(input), remote=services.devicePage?.search;
        if (sharedIndex && remote) {
          const scoped=deviceScope(context,search);
          if (scoped && (cachedIndex || (scoped.libraryId && !scoped.resourceIds && !scoped.cacheOnly))) {
            const {omittedSelections,...target}=scoped;
            return remote(context.authenticatedAccountId,{...target,query:search.query,offset:search.offset??0,...(!cachedIndex && {sharedOnly:true}),
            limit:search.limit??RESEARCH_SEARCH_WINDOW.default,...(search.source && {source:search.source}),...(search.documentId && {documentId:search.documentId})},
            async window=>{
              if (window.cached && !deviceScope(context,search,window.documents)) fail("tool_not_allowed");
              const reads=window.entries.length ? await services.indexedReader.readToolPages(context,{pages:window.entries.map(({source,page,range,libraryId})=>({
                source,libraryId:window.cached?libraryId:target.libraryId,physicalPage:page.physicalPage,pageTextId:page.pageTextId,range}))},services.mayReadDeviceSources,"passages") : [];
              return success(json({reads:reads.map(summary),indexedOnly:true,privateCorrectionsIncluded:false,
                limitations:window.cached?[DEVICE_TEXT_LIMITATIONS[0],...(window.partial || omittedSelections?["incomplete_document_or_page_coverage"]:[])]:[],unsupportedAccountResources:0,
                total:window.total,offset:window.offset,nextOffset:window.nextOffset,...searchDocuments(window.documents,reads,window.matchingDocuments),
                observation:"indexed_search_snapshot",observedAt:observedAt()}),reads);
            });
          }
        }
        const result = await correctionSearch.searchPassages(context, input); return success(json({ reads: result.reads.map(summary),
        indexedOnly: result.indexedOnly, privateCorrectionsIncluded: result.privateCorrectionsIncluded, limitations: result.limitations, unsupportedAccountResources: result.unsupportedAccountResources,
        total: result.total, offset: result.offset, nextOffset: result.nextOffset, ...searchDocuments(result.documents,result.reads,result.matchingDocuments),
        observation: "indexed_search_snapshot", observedAt: observedAt() }), result.reads); },
      revalidate: async (context, input, result) => {
        if (!result.ok) return;
        const search = parseResearchIndexedSearch(input);
        const window=result.value as {indexedOnly?:boolean;total?:number;limitations?:string[];documents?:{source:SourceVersion;libraryId:string}[]};
        if (DEVICE_TEXT_LIMITATIONS.some(name=>window.limitations?.includes(name))) {
          if (!window.documents || !deviceScope(context,search,window.documents)) fail("tool_not_allowed");
          // Recheck the same local originals as the initial search, including books
          // outside this page of hits. Never substitute a remote locator for a missing copy.
          const ids=window.documents.map(doc=>doc.source.resourceId);
          if (ids.length>SEARCH_DOCUMENT_LIMIT || new Set(ids).size!==ids.length) fail("source_changed");
          const proofs=ids.length ? await services.deviceCoverage?.cached(context.authenticatedAccountId,ids)
            .catch(()=>fail("not_found_or_forbidden")) : undefined;
          for (const {source,libraryId} of window.documents) {
            const proof=proofs?.get(source.resourceId);
            if (!proof || proof.libraryId!==libraryId || !(proof.expiresAt>Date.now())) fail("not_found_or_forbidden");
            if (!sameResearchSource(proof.source,source)) fail("source_changed");
          }
          if (!deviceScope(context,search,window.documents)) fail("tool_not_allowed");
        } else if (services.devicePage?.member && window.indexedOnly===true && typeof window.total==="number") {
          const library=deviceScope(context,search)?.libraryId;
          if (!library || !await services.devicePage.member(context.authenticatedAccountId,library)) fail("not_found_or_forbidden");
        } else services.store.inRunTransaction(context, run => services.projectScope.resolveSearch(context, run, searchFilters(search)));
        return revalidate(context, input, result);
      } },
    ...(services.provenance ? [{
      definition: definition("read_library_provenance",
        "Inspect a bounded list of a Library PDF's registered provenance, linked versions, editions or translations, and separate byte-identical copies within the run's scope. Omit source for the open Reader PDF. Use the returned source handles with read_indexed_pages before comparing wording. A recorded relation or review is a catalogue observation. It does not verify a passage or establish that unlinked editions do not exist.",
        objectSchema({ source: sourceSchema }, []), objectSchema({ observation: { const: "registered_library_provenance" },
          libraryId: identifierSchema, source: sourceSchema, review: { anyOf: [{ type: "null" },
            objectSchema({ confidence: { enum: [...PROVENANCE_CONFIDENCE_STATES] }, editionLabel: { type: "string" }, revision: { type: "integer" } })] },
          versionFamily: { type: "array", items: objectSchema({ ...provenanceHolding, relation: objectSchema({
            kind: { enum: [...RESOURCE_RELATION_KINDS] }, parentResourceId: identifierSchema, childResourceId: identifierSchema,
          }) }) }, exactDuplicates: { type: "array", items: objectSchema(provenanceHolding) } })),
      parse: (value: Json) => { const current = provenanceSource(value); return current ? json({ source: current }) : {}; },
      execute: (context: CoreExecutionContext, input: Json) => success(evidence.sourceProvenance(context, provenanceSource(input)), []),
      revalidate: (context: CoreExecutionContext, input: Json, result: ToolResult<Json>) => {
        if (result.ok && text(result.value) !== text(evidence.sourceProvenance(context, provenanceSource(input)))) fail("source_changed");
      },
    }] : []),
    { definition: definition("read_canonical_metadata", "Read a document's catalogue record: title, authors, date, publisher, edition and bibliography.",
      objectSchema({ libraryId: identifierSchema, source: sourceSchema }), objectSchema({ read: receiptSchema, metadataVersion: identifierSchema,
        bibliographyVersion: identifierSchema, canEditMetadataAtObservation: { type: "boolean" }, observedAt: timestampSchema })),
      parse: value => json(parseResearchMetadataRead(value)),
      execute: async (context, input) => { const result = await evidence.readCatalogue(context, input); return success(json({ read: summary(result.read),
        metadataVersion: result.metadataVersion, bibliographyVersion: result.bibliographyVersion,
        canEditMetadataAtObservation: result.canEditMetadata, observedAt: observedAt() }), [result.read]); }, revalidate },
    ...(["ocr_request", "ocr_book"] as const).map(kind => ({
      definition: definition(kind === "ocr_request" ? "read_ocr_request_diagnostics" : "read_ocr_book_diagnostics",
        "Find out why an OCR task failed or stopped, from actual account-private Core OCR observations. Error codes are recorded facts, not an engine-cause diagnosis. Cached results are explicitly historical; no engine/request/retry is started."+RESEARCH_LIBRARY_ID_NOTE,
        kind === "ocr_request" ? objectSchema({ libraryId: optionalLibraryId, source: sourceSchema, requestId: ocrTaskIdSchema }, ["source","requestId"])
          : objectSchema({ libraryId: optionalLibraryId, source: sourceSchema, bookId: identifierSchema, afterSequence: { type: "integer", minimum: 0, maximum: 2048 } }, ["source", "bookId"]),
        objectSchema({ observation: kind === "ocr_request" ? requestObservationSchema : bookObservationSchema, reads: readsSchema }), ["source:read", "personal_ocr:read"]),
      parse: (value: Json) => json(kind === "ocr_request" ? parseResearchOcrRequestRead(value) : parseResearchOcrBookRead(value)),
      execute: (context: CoreExecutionContext, input: Json) => { const result = evidence.readDiagnostic(context, input, kind);
        return success(json({ observation: result.value, reads: result.reads.map(summary) }), result.reads); },
      revalidate: (context: CoreExecutionContext, input: Json, result: ToolResult<Json>) => {
        if (!result.ok) return;
        evidence.authorizeDiagnostic(context, input, kind);
        return revalidate(context, input, result);
      } })),
    { definition: definition("revalidate_evidence", "Check that passages read earlier in this conversation are still current. Rarely needed.",
      objectSchema({ receiptIds: { type: "array", items: identifierSchema, maxItems: RESEARCH_READ_TOOL_LIMITS.receipts, uniqueItems: true } }), objectSchema({ reads: readsSchema })),
      parse: value => { object(value, ["receiptIds"]); return json({ receiptIds: receiptIds(value.receiptIds) }); },
      execute: async (context, input) => { object(input, ["receiptIds"]); const reads = await evidence.revalidateEvidenceAsync(context, receiptIds(input.receiptIds));
        return success(json({ reads: reads.map(summary) }), reads); }, revalidate },
  ];
}
