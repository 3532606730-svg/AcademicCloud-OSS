import { createHash } from "node:crypto";
import type { AuthenticatedAccount } from "../auth/auth-service.js";
import type { LocalOcrService } from "../local-ocr/service.js";
import { LocalOcrError } from "../local-ocr/model.js";
import { MetadataError, type CanonicalMetadataService } from "../metadata/metadata-service.js";
import type { Persistence } from "../persistence/contracts.js";
import { isStrictEvidenceScope, type AgentErrorCode, type AgentRunState, type CoreExecutionContext, type EvidenceRead, type SelectionHandle, type SourceReadReceipt, type SourceVersion } from "./contracts.js";
import type { ResearchAgentPrincipal, ResearchAgentStore, SourceReadInput } from "./store.js";
import type { ResearchProjectScope } from "./project-scope.js";

export const PRIVATE_OCR_READ_LIMITS = Object.freeze({ maxTextUnits: 16_000, maxOutputBytes: 32_768, maxReceiptIds: 32 });
const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const READ_FIELDS = ["source", "physicalPage", "resultId", "resultRevision", "range"] as const;

export class ResearchSourceReadError extends Error {
  constructor(readonly code: AgentErrorCode) { super(code); this.name = "ResearchSourceReadError"; }
}

export interface PrivateOcrReadInput {
  /** null names an account-owned project source: there is no Library holding,
   * so authority comes only from the frozen project and the account's own record. */
  libraryId: string | null;
  source: SourceVersion;
  physicalPage: number;
  resultId: string;
  resultRevision: number;
  range: { start: number; end: number };
}
type PrivateOcrPageInput = Omit<PrivateOcrReadInput, "range">;
type CurrentPrivateOcr = { text: string; partial: boolean; corrected: boolean; range: PrivateOcrReadInput["range"] };

function fail(code: AgentErrorCode): never { throw new ResearchSourceReadError(code); }
function object(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return fail("invalid_input");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return fail("invalid_input");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).length !== fields.length || fields.some(key => !Object.hasOwn(descriptors, key)) ||
    Reflect.ownKeys(descriptors).some(key => typeof key !== "string" || !fields.includes(key) || !("value" in descriptors[key]!))) return fail("invalid_input");
  return value as Record<string, unknown>;
}
function identifier(value: unknown): string {
  if (typeof value !== "string" || !ID.test(value)) return fail("invalid_input");
  return value;
}
function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) return fail("invalid_input");
  return value;
}

/** Strict input boundary: no model-supplied actor, owner, role, receipt or approval.
 * Omitting libraryId (or null) selects the account-owned project-source path. */
export function parsePrivateOcrReadInput(value: unknown): PrivateOcrReadInput {
  const withLibrary = typeof value === "object" && value !== null && Object.hasOwn(value, "libraryId");
  const input = object(value, withLibrary ? ["libraryId", ...READ_FIELDS] : READ_FIELDS);
  const source = object(input.source, ["resourceId", "artifactId", "artifactVersionId", "sourceId"]);
  const range = object(input.range, ["start", "end"]);
  const start = integer(range.start, 0), end = integer(range.end, start);
  if (end - start > PRIVATE_OCR_READ_LIMITS.maxTextUnits) return fail("invalid_input");
  return { libraryId: input.libraryId === undefined || input.libraryId === null ? null : identifier(input.libraryId), source: { resourceId: identifier(source.resourceId),
    artifactId: identifier(source.artifactId), artifactVersionId: identifier(source.artifactVersionId), sourceId: identifier(source.sourceId) },
    physicalPage: integer(input.physicalPage, 1, 1_000_000), resultId: identifier(input.resultId),
    resultRevision: integer(input.resultRevision, 1), range: { start, end } };
}

const sameSource = (left: SourceVersion, right: SourceVersion) => left.resourceId === right.resourceId &&
  left.artifactId === right.artifactId && left.artifactVersionId === right.artifactVersionId && left.sourceId === right.sourceId;
const usesProject = (run: AgentRunState) => {
  const scope = run.envelope.scope, navigation = run.envelope.workspace.navigation;
  return scope.kind === "project" || (scope.kind === "auto" && (navigation.projectId !== null || navigation.collectionId !== null));
};

/** Named revision for selection handles; never a text hash or an authorization token. */
export function privateOcrTextRevision(resultId: string, revision: number): string {
  return `private_ocr:${identifier(resultId)}:${integer(revision, 1)}`;
}

function scopeLibrary(run: AgentRunState): string {
  const { scope, workspace } = run.envelope;
  if (scope.kind === "project") return fail("capability_unavailable");
  const libraryId = scope.kind === "library" ? scope.libraryId : workspace.navigation.libraryId;
  if (libraryId === null) return fail("context_unavailable");
  return libraryId;
}
function enforceScope(run: AgentRunState, input: PrivateOcrReadInput, projectAuthorized = false): void {
  if (!projectAuthorized && run.envelope.scope.kind !== "objects" && input.libraryId !== scopeLibrary(run)) return fail("tool_not_allowed");
  const reader = run.envelope.workspace.reader;
  if (!projectAuthorized && run.envelope.scope.kind === "auto" && run.envelope.workspace.navigation.projectId !== null &&
    (!reader || !sameSource(reader.source, input.source))) return fail("capability_unavailable");
  if (run.envelope.scope.kind !== "objects") return;
  // Bind explicit object IDs to the frozen source, not to an input-supplied alias.
  const allowed = new Set(run.envelope.scope.objectIds);
  const matchesSelection = (selection: SelectionHandle) => sameSource(selection.source, input.source) &&
    selection.physicalPage === input.physicalPage && selection.textRevision === privateOcrTextRevision(input.resultId, input.resultRevision) &&
    input.range.start >= selection.start && input.range.end <= selection.end;
  const selected = run.envelope.referents.some(reference => allowed.has(reference.id) && (reference.kind === "source" ? sameSource(reference.source, input.source)
      : reference.kind === "selection" && matchesSelection(reference.selection)));
  if (!selected) return fail("context_unavailable");
}
function scalarBoundary(text: string, offset: number): boolean {
  return offset === 0 || offset === text.length || !(/[\uD800-\uDBFF]/u.test(text[offset - 1]!) && /[\uDC00-\uDFFF]/u.test(text[offset]!));
}
function digest(text: string): string { return createHash("sha256").update(text, "utf8").digest("hex"); }
export function boundedPageRange(text: string): PrivateOcrReadInput["range"] {
  let end = 0, bytes = 0;
  for (const point of text) {
    const length = Buffer.byteLength(point, "utf8");
    if (end + point.length > PRIVATE_OCR_READ_LIMITS.maxTextUnits || bytes + length > PRIVATE_OCR_READ_LIMITS.maxOutputBytes) break;
    end += point.length;
    bytes += length;
  }
  return { start: 0, end };
}
function evidenceInput(input: PrivateOcrPageInput, current: CurrentPrivateOcr): SourceReadInput {
  return { source: input.source, visibility: "account_private",
    origin: { kind: "private_ocr", resultId: input.resultId, resultRevision: input.resultRevision,
      corrected: current.corrected, verification: "client_rendered_unverified" },
    location: { kind: "page_text", physicalPage: input.physicalPage, ...current.range },
    contentSha256: digest(current.text), contentBytes: Buffer.byteLength(current.text, "utf8") };
}

export interface DevicePrivateOcrPort {
  run: <T>(accountId: string, source: SourceVersion, libraryId: string, work: () => T | Promise<T>) => Promise<T>;
  active: (accountId: string, libraryId: string, source: SourceVersion) => boolean;
}

/** Actual Core services supply all source/ownership facts. The run store owns the
 * transaction, actor/lease fence and evidence budget; this service owns neither
 * an OCR fallback nor a second evidence cache. Result text is ephemeral only.
 */
export class ResearchSourceReader {
  constructor(private readonly persistence: Persistence, private readonly metadata: CanonicalMetadataService,
    private readonly localOcr: LocalOcrService,
    private readonly store: Pick<ResearchAgentStore, "inRunTransaction" | "recordRead" | "getReceipt" | "load" | "receiptForPrincipal">,
    private readonly projectScope?: ResearchProjectScope,
    private readonly devicePrivateOcr?: DevicePrivateOcrPort) {}

  private principal(context: CoreExecutionContext): ResearchAgentPrincipal {
    return { accountId: context.authenticatedAccountId, authRevision: context.authRevision };
  }
  private enforce(principal: ResearchAgentPrincipal, run: AgentRunState, input: PrivateOcrReadInput): void {
    if (isStrictEvidenceScope(run.envelope.scope)) return fail("tool_not_allowed");
    if (input.libraryId === null) {
      // No Library and no reader/object fallback: only a project grant applies.
      if (!this.projectScope) return fail("capability_unavailable");
      this.projectScope.authorizeAccountProjectSourceForPrincipal(principal, run, input.source);
      return;
    }
    if (this.devicePrivateOcr?.active(principal.accountId, input.libraryId, input.source)) {
      enforceScope(run, input, false);
      return;
    }
    const authorized = (usesProject(run) || run.envelope.scope.kind === "auto") && this.projectScope !== undefined;
    if (authorized) this.projectScope!.authorizeSourceForPrincipal(principal, run, input.source, input.libraryId);
    enforceScope(run, input, authorized);
  }

  readPrivateOcr(context: CoreExecutionContext, value: unknown): EvidenceRead {
    return this.store.inRunTransaction(context, () => {
      const current = this.preparePrivateOcr(context, value), receipt = this.store.recordRead(context, current.input);
      return { evidenceId: receipt.id, receipt, text: current.text };
    });
  }

  /** The current-page tool supplies a Core-discovered result, never a model handle. */
  readFrozenPageOcr(context: CoreExecutionContext, requested: Omit<PrivateOcrPageInput, "libraryId">): EvidenceRead {
    return this.store.inRunTransaction(context, run => {
      if (!this.projectScope) return fail("capability_unavailable");
      const principal = this.principal(context);
      const { libraryId } = this.projectScope.authorizeReaderPageForPrincipal(principal, run, requested);
      const input = { ...requested, libraryId };
      const current = this.readCurrent(principal, input), receipt = this.store.recordRead(context, evidenceInput(input, current));
      return { evidenceId: receipt.id, receipt, text: current.text };
    });
  }

  /** Exact service-authorized projection for one atomic mixed-representation
   * receipt batch. Caller supplies identities/ranges, never source text. */
  preparePrivateOcr(context: CoreExecutionContext, value: unknown): { text: string; input: SourceReadInput } {
    const input = parsePrivateOcrReadInput(value);
    return this.store.inRunTransaction(context, run => {
      this.enforce(this.principal(context), run, input);
      const current = this.readCurrent(this.principal(context), input);
      return { text: current.text, input: evidenceInput(input, current) };
    });
  }

  /** Reload Core's opaque receipt and actual current text before a model step.
   * Does not trust caller receipt objects, mint a new receipt or recharge reads.
   */
  revalidate(context: CoreExecutionContext, receiptId: unknown): EvidenceRead {
    const id = identifier(receiptId);
    return this.store.inRunTransaction(context, run => this.revalidateCurrent(context, run, id));
  }

  /** Pure authorized source read for an authenticated human confirmation. No
   * execution context, tool ID, signal or lease is manufactured while waiting. */
  revalidateForApproval(principal: ResearchAgentPrincipal, runId: string, receiptId: unknown): EvidenceRead {
    const id = identifier(receiptId); identifier(runId);
    return this.persistence.runInTransaction(() => {
      const run = this.store.load(principal, runId), receipt = this.store.receiptForPrincipal(principal, runId, id);
      return this.validateReceipt(principal, run, receipt);
    });
  }

  /** Citation callers receive only validated locations/provenance, never text. */
  revalidateReceipts(context: CoreExecutionContext, receiptIds: unknown): SourceReadReceipt[] {
    if (!Array.isArray(receiptIds) || Object.getPrototypeOf(receiptIds) !== Array.prototype ||
      receiptIds.length > PRIVATE_OCR_READ_LIMITS.maxReceiptIds) return fail("invalid_input");
    const descriptors = Object.getOwnPropertyDescriptors(receiptIds);
    if (Reflect.ownKeys(descriptors).length !== receiptIds.length + 1) return fail("invalid_input");
    const ids = Array.from({ length: receiptIds.length }, (_, index) => {
      const descriptor = descriptors[String(index)];
      return descriptor && "value" in descriptor ? identifier(descriptor.value) : fail("invalid_input");
    });
    if (new Set(ids).size !== ids.length) return fail("invalid_input");
    return this.store.inRunTransaction(context, run => ids.map(id => this.revalidateCurrent(context, run, id).receipt));
  }

  private revalidateCurrent(context: CoreExecutionContext, run: AgentRunState, id: string): EvidenceRead {
    const receipt = this.store.getReceipt(context, id);
    return this.validateReceipt(this.principal(context), run, receipt);
  }

  private validateReceipt(principal: ResearchAgentPrincipal, run: AgentRunState, receipt: SourceReadReceipt): EvidenceRead {
    if (run.envelope.scope.kind === "none") return fail("tool_not_allowed");
    if (receipt.visibility !== "account_private" || receipt.origin.kind !== "private_ocr" || receipt.location.kind !== "page_text" ||
      receipt.origin.verification !== "client_rendered_unverified") return fail("source_changed");
    const { source } = receipt, { physicalPage } = receipt.location;
    let libraryId: string | null;
    if (run.envelope.scope.kind === "reader_page") {
      if (!this.projectScope) return fail("capability_unavailable");
      libraryId = this.projectScope.authorizeReaderPageForPrincipal(principal, run, { source, physicalPage }).libraryId;
    } else libraryId = this.receiptLibrary(principal, run, source);
    const input: PrivateOcrReadInput = { libraryId, source, physicalPage,
      resultId: receipt.origin.resultId, resultRevision: receipt.origin.resultRevision,
      range: { start: receipt.location.start, end: receipt.location.end } };
    if (run.envelope.scope.kind !== "reader_page") this.enforce(principal, run, input);
    const current = this.readCurrent(principal, input);
    if (current.corrected !== receipt.origin.corrected || Buffer.byteLength(current.text, "utf8") !== receipt.contentBytes ||
      digest(current.text) !== receipt.contentSha256) return fail("source_changed");
    return { evidenceId: receipt.id, receipt, text: current.text, ...(current.partial && { partial: true }) };
  }

  /** null routes an account-owned project receipt back through project authority. */
  private receiptLibrary(context: ResearchAgentPrincipal, run: AgentRunState, source: SourceVersion): string | null {
    // Account-owned receipts originate only from a project grant (frozen project or
    // an Auto run's project referent) and are reauthorized through that grant.
    if (this.devicePrivateOcr && run.envelope.scope.kind !== "objects") {
      const scoped = scopeLibrary(run);
      if (this.devicePrivateOcr.active(context.accountId, scoped, source)) return scoped;
    }
    if (this.projectScope?.isAccountOwnedResource(context, source.resourceId)) return null;
    if (this.projectScope) return this.projectScope.authorizeSourceForPrincipal(context, run, source).libraryId;
    if (run.envelope.scope.kind !== "objects") return scopeLibrary(run);
    // Explicit historical objects follow their real holding, not the active UI's
    // library. This enumerates only the authenticated account's memberships.
    for (const { library } of this.persistence.repositories.libraries.listForAccount(context.accountId)) {
      const holding = this.persistence.repositories.libraries.findHoldingByFile(library.id, source.resourceId);
      if (holding && holding.artifactId === source.artifactId && holding.versionId === source.artifactVersionId) return library.id;
    }
    return fail("not_found_or_forbidden");
  }

  private readCurrent(context: ResearchAgentPrincipal, input: PrivateOcrPageInput & { range?: PrivateOcrReadInput["range"] }): CurrentPrivateOcr {
    try {
      const account = this.persistence.repositories.accounts.findById(context.accountId);
      if (!account || account.state !== "active" || account.authRevision !== context.authRevision) return fail("not_found_or_forbidden");
      const deviceVerified = input.libraryId !== null && this.devicePrivateOcr?.active(context.accountId, input.libraryId, input.source) === true;
      if (!deviceVerified) {
        const source = this.persistence.repositories.files.findCurrentDocumentSource(input.source.resourceId);
        if (input.libraryId !== null) {
          const actor: AuthenticatedAccount = { id: account.id, loginName: account.loginName, role: account.role };
          const details = this.metadata.getDetails(actor, input.libraryId, input.source.resourceId);
          if (details.file.mediaType !== "application/pdf" || details.holding.artifactId !== input.source.artifactId ||
            details.holding.versionId !== input.source.artifactVersionId) return fail("source_changed");
        } // Account-owned identity/ownership was checked by enforce() in this same transaction.
        if (!source || source.sourceId !== input.source.sourceId) return fail("source_changed");
      }
      const result = this.localOcr.result(account.id, input.resultId);
      if (result.resourceId !== input.source.resourceId || result.sourceId !== input.source.sourceId || result.physicalPage !== input.physicalPage ||
        result.revision !== input.resultRevision || result.origin !== "client_rendered_unverified") return fail("source_changed");
      const corrected = result.correctedText !== null;
      // An explicit empty correction is authoritative; never resurrect machine text.
      const text = corrected ? result.correctedText! : result.machine.text;
      if (text === null) return fail("context_unavailable");
      const range = input.range ?? boundedPageRange(text);
      const { start, end } = range;
      if (!text.isWellFormed() || end > text.length || (start === end && text.length !== 0) ||
        !scalarBoundary(text, start) || !scalarBoundary(text, end)) return fail("invalid_input");
      const excerpt = text.slice(start, end);
      if (excerpt.length > PRIVATE_OCR_READ_LIMITS.maxTextUnits || Buffer.byteLength(excerpt, "utf8") > PRIVATE_OCR_READ_LIMITS.maxOutputBytes) return fail("budget_exhausted");
      return { text: excerpt, corrected, range, partial: start > 0 || end < text.length };
    } catch (error) {
      if (error instanceof MetadataError || error instanceof LocalOcrError) return fail("not_found_or_forbidden");
      throw error;
    }
  }
}
