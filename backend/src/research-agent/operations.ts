import { manuscriptBlockRuns, wordReviewTime, type ManuscriptTocSettings } from "@academiccloud/compute-contracts/manuscript-types";
import type { TranslationScopeKind } from "../workspace/reader-scholarly-service.js";
import { verifiedPageQuote } from "./quote-normalization.js";
import { SHARED_REVIEW_WRITES } from "./shared-review.js";
import { writingScope } from "./manuscript-tools-contract.js";
import { runDeadlineTime } from "./contracts.js";
import { createHash, randomUUID } from "node:crypto";
import { ResearchToolError } from "./tool-registry.js";
import type { DeviceCatalogueAuthority } from "./device-catalogue.js";
import { LOCAL_OCR_BOOK_FEATURE, LOCAL_OCR_LIMITS, OCR_ENGINE_MAX_TEXT_UNITS, type LocalOcrBookJob, type LocalOcrJob } from "@academiccloud/compute-contracts";
import type { AuthenticatedAccount } from "../auth/auth-service.js";
import {
  EVIDENCE_KINDS as CONTRACT_EVIDENCE_KINDS,
  type AuthoredReview,
  type ComparisonTextBasis,
  type EvidenceCardView,
  type EvidenceKind,
  type ManuscriptDetailView,
  type ManuscriptDocumentV1,
  type ManuscriptFootnoteSourceLink,
  type ProjectSourceView,
  type ResearchProjectSummary,
} from "../contracts/manuscripts.js";
import { CLOUD_OCR_MAX_PDF_PAGES, isCloudOcrVirtualDeviceId, type CloudOcrPurpose } from "../local-ocr/cloud-ocr.js";
import { LocalOcrError } from "../local-ocr/model.js";
import type { CloudOcrProviderBinding, LocalOcrService } from "../local-ocr/service.js";
import { notePreviews } from "../manuscripts/bibliography.js";
import type { ResearchSource } from "../manuscripts/research-edits.js";
import { editManuscript, isNoteSizeEdit, manuscriptEdits, type ManuscriptEdit } from "../manuscripts/structured-edits.js";
import { isReviewEdit, type ReviewStamp } from "../manuscripts/word-review-edits.js";
import { usesV46Tools, usesV40Tools, usesStructuredEdits } from "./research-instructions.js";
import { ManuscriptError, normalizeFilelessBibliography } from "../manuscripts/validation.js";
import { placeManuscriptNote, withoutNoteMarks } from "../manuscripts/text-edits.js";
import type { RefusalReason } from "./refusal-reasons.js";
import { MetadataError, normalizeMetadataInput, reviewedContainerTitle, reviewedBibliography, assertClearedTypeFields, assertReviewedMetadata, type CatalogueProfileWrite, type CanonicalMetadataService, type MetadataDetail } from "../metadata/metadata-service.js";
import { AUTHORITY_ROLES_BY_TYPE, type CanonicalMetadataInput } from "../metadata/metadata.js";
import type { Persistence } from "../persistence/contracts.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { isStrictEvidenceScope, type AgentErrorCode, type AgentRunState, type CoreExecutionContext, type EvidenceRead, type HumanApproval, type Json,
  type ProposedChange, type SourceReadReceipt, type SourceVersion } from "./contracts.js";
import { ResearchProjectScope, ResearchProjectScopeError, sameResearchSource } from "./project-scope.js";
import { RESEARCH_AGENT_LIMITS, ResearchAgentStoreError, type ResearchAgentPrincipal, type ResearchAgentStore } from "./store.js";
import { type DesktopOcrBook, type ReadDesktopOcr, desktopOcrLanguage, desktopOcrPages, desktopOcrScope } from "./desktop-ocr.js";

/** A decision may wait a week. Every confirmation and write checks access, sources and revisions again. */
export const RESEARCH_OPERATION_LIMITS = Object.freeze({ lifetimeMs: 7 * 86_400_000, proposalsPerRun: 256, previewBytes: 262_144, evidenceReceipts: 32 });
/** Refusals raised before anything is written. The change can be prepared again from the current state. */
const UNAPPLIED: ReadonlySet<AgentErrorCode> = new Set(["version_conflict", "source_changed", "approval_expired", "invalid_input",
  "not_found_or_forbidden", "context_unavailable", "tool_not_allowed", "capability_unavailable"]);
/** These cannot resolve by waiting, so an undecided change is closed as well. */
const OUTDATED: ReadonlySet<AgentErrorCode> = new Set(["version_conflict", "source_changed", "approval_expired", "invalid_input"]);
const ID = /^[A-Za-z0-9_-]{1,128}$/u, SHA = /^[a-f0-9]{64}$/u, VERSION = /^[A-Za-z0-9_-]{43}$/u;
const TERMINAL = new Set(["completed", "partial", "failed", "cancelled", "expired"]);
export class ResearchOperationError extends Error {
  constructor(readonly code: AgentErrorCode, readonly reason?: RefusalReason) { super(code); this.name = "ResearchOperationError"; }
}
// The synchronous preflight validated the reviewed effect. The caller must send it outside SQLite.
class DeviceWriteReady extends Error {}
function fail(code: AgentErrorCode, reason?: RefusalReason): never { throw new ResearchOperationError(code, reason); }
/** Models may write Windows line breaks. The document stores plain ones. */
function plainLineBreaks(value: unknown): unknown {
  if (typeof value === "string") return value.replace(/\r\n?/gu, "\n");
  if (Array.isArray(value)) return value.map(plainLineBreaks);
  return value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plainLineBreaks(item)])) : value;
}
function isDesktopOcrCatalogue(run: AgentRunState, input?: OperationInput): boolean {
  return run.envelope.desktopOcrCatalogue === true && run.envelope.scope.kind === "reader_page"
    && (!!run.envelope.devicePageOcr || !!run.envelope.retainedDesktopOcrId)
    && (input === undefined || (input.operation === "catalogue_patch" && !("workspaceWriteAction" in input) && !("workstationWriteAction" in input)));
}
function requireOperationScope(run: AgentRunState, input?: OperationInput): void {
  if (isStrictEvidenceScope(run.envelope.scope) && !isDesktopOcrCatalogue(run, input)) fail("tool_not_allowed");
}
function id(value: unknown): string { if (typeof value !== "string" || !ID.test(value)) return fail("invalid_input"); return value; }
function integer(value: unknown, min = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value >= Number.MAX_SAFE_INTEGER) return fail("invalid_input"); return value;
}
function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null)) return fail("invalid_input");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).length !== keys.length || keys.some(key => !Object.hasOwn(descriptors, key)) ||
    Reflect.ownKeys(descriptors).some(key => typeof key !== "string" || !keys.includes(key) || !("value" in descriptors[key]!))) return fail("invalid_input");
  return value as Record<string, unknown>;
}
function canonical(value: unknown, maximum: number = RESEARCH_OPERATION_LIMITS.previewBytes): string {
  let nodes = 0, bytes = 0;
  const charge = (n: number) => { bytes += n; if (bytes > maximum) fail("invalid_input"); };
  function copy(v: unknown, depth: number): Json {
    if (++nodes > 20_000 || depth > 20) return fail("invalid_input");
    if (v === null || typeof v === "boolean") { charge(5); return v; }
    if (typeof v === "number") { if (!Number.isFinite(v)) return fail("invalid_input"); charge(32); return v; }
    if (typeof v === "string") { if (!v.isWellFormed()) return fail("invalid_input"); charge(Buffer.byteLength(JSON.stringify(v), "utf8")); return v; }
    if (Array.isArray(v)) {
      const descriptors = Object.getOwnPropertyDescriptors(v);
      if (Object.getPrototypeOf(v) !== Array.prototype || v.length > 1024 || Reflect.ownKeys(descriptors).length !== v.length + 1) return fail("invalid_input");
      charge(v.length + 2);
      return Array.from({ length: v.length }, (_, i) => { const d = descriptors[String(i)]; return d && "value" in d ? copy(d.value, depth + 1) : fail("invalid_input"); });
    }
    if (typeof v !== "object" || v === null || ![Object.prototype, null].includes(Object.getPrototypeOf(v) as object | null)) return fail("invalid_input");
    const result: Record<string, Json> = Object.create(null) as Record<string, Json>;
    charge(2);
    const keys = Reflect.ownKeys(v);
    if (keys.some(key => typeof key !== "string")) return fail("invalid_input");
    for (const key of (keys as string[]).sort()) {
      if (["__proto__", "constructor", "prototype"].includes(key) || !key.length || key.length > 128) return fail("invalid_input");
      const d = Object.getOwnPropertyDescriptor(v, key); if (!d || !("value" in d)) return fail("invalid_input");
      charge(Buffer.byteLength(JSON.stringify(key), "utf8") + 2); result[key] = copy(d.value, depth + 1);
    }
    return result;
  }
  const encoded = JSON.stringify(copy(value, 0));
  if (Buffer.byteLength(encoded, "utf8") > maximum) return fail("invalid_input"); return encoded;
}
const asJson = (value: unknown): Json => JSON.parse(canonical(value)) as Json;
const hash = (value: unknown): string => createHash("sha256").update(canonical(value)).digest("hex");
function source(value: unknown): SourceVersion {
  const s = exact(value, ["resourceId", "artifactId", "artifactVersionId", "sourceId"]);
  return { resourceId: id(s.resourceId), artifactId: id(s.artifactId), artifactVersionId: id(s.artifactVersionId), sourceId: id(s.sourceId) };
}
function parseComparisonWitnesses(value: unknown): ComparisonWitness[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 15) return fail("invalid_input");
  return value.map(raw => {
    const witness = exact(raw, ["libraryId", "fileId", "sourceId", "physicalPage", "originalText",
      ...(raw && typeof raw === "object" && Object.hasOwn(raw, "locator") ? ["locator"] : [])]);
    const physicalPage = integer(witness.physicalPage, 1);
    const originalText = boundedText(witness.originalText, 4000);
    if (physicalPage > 1_000_000 || !originalText.trim()) return fail("invalid_input");
    return {
      libraryId: id(witness.libraryId),
      fileId: id(witness.fileId),
      sourceId: id(witness.sourceId),
      physicalPage,
      locator: witness.locator == null ? null : boundedText(witness.locator, 200),
      originalText,
    };
  });
}
function receipts(value: unknown, allowEmpty = false): string[] {
  const copy = JSON.parse(canonical(value, 8192)) as unknown;
  if (!Array.isArray(copy) || (!allowEmpty && copy.length < 1) || copy.length > RESEARCH_OPERATION_LIMITS.evidenceReceipts) return fail("invalid_input");
  const result = copy.map(id).sort(); if (new Set(result).size !== result.length) return fail("invalid_input"); return result;
}
type OperationEvidenceRead = Pick<EvidenceRead, "receipt"> & Partial<Pick<EvidenceRead, "text">>;
export interface ResearchOperationEvidence {
  withDeviceEvidence?<T>(principal: ResearchAgentPrincipal, runId: string, receiptIds: readonly string[], work: () => T | Promise<T>): Promise<T>;
  revalidate(context: CoreExecutionContext, receiptId: unknown): OperationEvidenceRead;
  revalidateForApproval(principal: ResearchAgentPrincipal, runId: string, receiptId: unknown): OperationEvidenceRead;
}
type CatalogueInput = { operation: "catalogue_patch"; libraryId: string; target: SourceVersion; expectedRecordVersion: string; patch: Json; evidenceReceiptIds: string[] };
type CorrectionInput = { operation: "ocr_correction"; libraryId: string | null; target: SourceVersion; resultId: string; resultRevision: number; physicalPage: number; correctedText: string; evidenceReceiptIds: string[] };
type BookRetryInput = { operation: "ocr_retry"; libraryId: string | null; target: SourceVersion; bookId: string; expectedBookVersion: string; deviceId: string; evidenceReceiptIds: string[] };
/** Retry one failed single-page task. Only the confirming human's browser can
 * render the page, so Core executes it on that explicit client submission. */
type PageRetryInput = { operation: "ocr_retry"; libraryId: string | null; target: SourceVersion; taskId: string; physicalPage: number;
  expectedTaskSequence: number; deviceId: string; evidenceReceiptIds: string[] };
/** Start a new DeepSeek Official Native Cloud OCR book job after explicit human cost/privacy confirmation. */
type CloudOcrStartInput = { operation: "ocr_retry"; cloudOcrAction: "start_cloud_ocr"; libraryId: string | null; target: SourceVersion;
  deviceId: string; purpose: CloudOcrPurpose; pageCount: number; evidenceReceiptIds: string[] };
/** Pause or cancel an existing durable OCR book job (cloud or local) after explicit human confirmation. */
type OcrBookControlInput = { operation: "ocr_retry"; bookControlAction: "pause" | "cancel"; libraryId: string | null; target: SourceVersion;
  bookId: string; expectedBookVersion: string; evidenceReceiptIds: string[] };
type DesktopOcrInput = { operation: "ocr_retry"; desktopOcrAction: "recognize_on_device"; libraryId: string | null;
  target: SourceVersion; language: string; pages: number[] | null; evidenceReceiptIds: [] };
/** Link an authorized Library holding to the researcher's own private Research Project after explicit human confirmation. */
type ProjectSourceLinkInput = { operation: "catalogue_patch"; workspaceWriteAction: "link_project_source"; libraryId: string; target: SourceVersion;
  projectId: string; fileId: string; note: string; evidenceReceiptIds: string[] };
type EvidenceQuote = {
  projectSourceId?: string | null; libraryId: string | null; fileId: string | null; sourceId: string | null;
  physicalPage: number | null; locator: string | null; originalText: string;
};
type ComparisonWitness = Omit<EvidenceQuote, "projectSourceId">;
/** Create evidence in the researcher's private project after explicit human confirmation. */
type EvidenceCardCreateInput = EvidenceQuote & {
  operation: "catalogue_patch"; workspaceWriteAction: "create_evidence_card"; target: SourceVersion; projectId: string; projectSourceId: string | null;
  evidenceKind: EvidenceKind; translationText: string; analysisNote: string; evidenceReceiptIds: string[];
  comparisonWitnesses?: ComparisonWitness[];
  webReadId?: string;
};
/** Append a verified footnote to a text block in the researcher's own private Manuscript with optimistic revision CAS. */
type ManuscriptFootnoteInsertInput = { operation: "catalogue_patch"; workspaceWriteAction: "insert_manuscript_footnote"; libraryId: string | null; target: SourceVersion;
  manuscriptId: string; expectedRevision: number; blockIndex: number; afterText?: string; text: string; sourceLink: ManuscriptFootnoteSourceLink | null; changeSummary: string; evidenceReceiptIds: string[] };
type ManuscriptTextPatchInput = { operation: "catalogue_patch"; workspaceWriteAction: "patch_manuscript_text"; libraryId: null; target: SourceVersion;
  manuscriptId: string; expectedRevision: number; changeSummary?: string; evidenceReceiptIds: string[] } & ({ edits: ManuscriptEdit[]; reviewStamp?:ReviewStamp } | { blockIndex: number; expectedText: string; replacementText: string });
export type ResearchWorkspaceWriteInput = ProjectSourceLinkInput | EvidenceCardCreateInput | ManuscriptFootnoteInsertInput | ManuscriptTextPatchInput;
export type ResearchWorkstationWriteInput = { operation: "catalogue_patch"; workstationWriteAction: string; input: Json;
  libraryId: null; target: SourceVersion; evidenceReceiptIds: [] };
export interface ResearchWorkstationWritePorts {
  authorize(principal: ResearchAgentPrincipal, run: AgentRunState, action: string, input: Json): void;
  inspect(principal: ResearchAgentPrincipal, run: AgentRunState, action: string, input: Json): Pick<OperationPreview, "before" | "after" | "translationScope">;
  execute(principal: ResearchAgentPrincipal, run: AgentRunState, action: string, input: Json): Json;
}
export type ResearchOperationInput = CatalogueInput | CorrectionInput | BookRetryInput | PageRetryInput | CloudOcrStartInput | OcrBookControlInput | DesktopOcrInput | ResearchWorkspaceWriteInput | ResearchWorkstationWriteInput;
const isPageRetry = (input: ResearchOperationInput): input is PageRetryInput => input.operation === "ocr_retry" && "taskId" in input;
const isCloudOcrStart = (input: ResearchOperationInput): input is CloudOcrStartInput => input.operation === "ocr_retry" && "cloudOcrAction" in input;
const isOcrBookControl = (input: ResearchOperationInput): input is OcrBookControlInput => input.operation === "ocr_retry" && "bookControlAction" in input;
const isDesktopOcr = (input: ResearchOperationInput): input is DesktopOcrInput => input.operation === "ocr_retry" && "desktopOcrAction" in input;
const isWorkspaceWrite = (input: ResearchOperationInput): input is ResearchWorkspaceWriteInput => input.operation === "catalogue_patch" && "workspaceWriteAction" in input;
const isWorkstationWrite = (input: ResearchOperationInput): input is ResearchWorkstationWriteInput => input.operation === "catalogue_patch" && "workstationWriteAction" in input;
const isReviewWrite = (input:ResearchOperationInput): input is ResearchWorkstationWriteInput =>
  isWorkstationWrite(input) && SHARED_REVIEW_WRITES.has(input.workstationWriteAction);
const isCatalogue = (input: ResearchOperationInput): input is CatalogueInput =>
  input.operation === "catalogue_patch" && !isWorkspaceWrite(input) && !isWorkstationWrite(input);
function catalogueWrite(input: CatalogueInput, after: Json): {metadata: Json; profile?: CatalogueProfileWrite} {
  const patch = input.patch as Record<string, Json>;
  if (!Object.hasOwn(patch, "bibliography")) return {metadata: after};
  const { bibliography, containerTitle, ...metadata } = after as Record<string, Json>;
  const expectedBibliographyVersion = (patch.bibliography as Record<string, Json>).expectedBibliographyVersion as string;
  return {metadata, profile: {expectedBibliographyVersion, bibliography,
    ...(typeof containerTitle === "string" ? {containerTitle} : {})}};
}

function profilePreview(detail: MetadataDetail, patch: Json, metadata: CanonicalMetadataInput) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return fail("invalid_input");
  const {expectedBibliographyVersion, containerTitle, ...fields} = patch;
  if (typeof expectedBibliographyVersion !== "string" || !VERSION.test(expectedBibliographyVersion) ||
      (containerTitle === undefined && !Object.keys(fields).length) || Object.keys(fields).some(key => !["materialClass","publication","contributors","series","volume","language"].includes(key))) return fail("invalid_input");
  const {publication, contributors} = fields;
  if (publication !== undefined && (!publication || typeof publication !== "object" || Array.isArray(publication) || !Object.keys(publication).length)) return fail("invalid_input");
  if (contributors !== undefined && (!Array.isArray(contributors) || !contributors.length ||
      contributors.some(entry => !entry || typeof entry !== "object" || Array.isArray(entry) || "id" in entry || "authorityId" in entry))) return fail("invalid_input");
  const { contractVersion: _version, ...stored } = detail.bibliography ?? {};
  const before = detail.bibliography && stored;
  const bibliography = !before && !Object.keys(fields).length ? null : { ...(before ?? { materialClass:"unknown", contributors:[], carrierEdition:{}, sourceEdition:{} }),
    ...fields, publication: {...detail.bibliography?.publication, ...publication} };
  const title = containerTitle === undefined ? undefined : reviewedContainerTitle(metadata, containerTitle);
  return {before, after:reviewedBibliography(detail, {expectedBibliographyVersion, bibliography,
    ...(title ? {containerTitle:title} : {})}), containerTitle:title};
}

const EVIDENCE_KINDS = new Set<EvidenceKind>(CONTRACT_EVIDENCE_KINDS);
function syntheticWorkspaceTarget(anchorId: string, secondaryId?: string | null): SourceVersion {
  const safeAnchor = id(anchorId);
  const safeSecondary = secondaryId ? id(secondaryId) : safeAnchor;
  return { resourceId: safeSecondary, artifactId: safeAnchor, artifactVersionId: safeAnchor, sourceId: safeSecondary };
}
function boundedText(value: unknown, maxLength: number): string {
  if (typeof value !== "string" || value.length > maxLength || !value.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(value)) {
    return fail("invalid_input");
  }
  return value;
}
type ProjectEvidenceIndex = {cards:ReadonlyMap<string,EvidenceCardView>; sources:ReadonlyMap<string,ProjectSourceView>};
function researchCardIds(input: ManuscriptTextPatchInput) {
  if (!("edits" in input)) return [];
  const ids = input.edits.flatMap(edit => {
    const table = edit.op === "research" ? edit : edit.op === "insert" && edit.block.type === "research_table" ? edit.block : null;
    return table?.cells?.flatMap(cell => cell.evidenceIds ?? []) ?? [];
  });
  if (ids.length > 256) fail("invalid_input");
  return [...new Set(ids)];
}
function requiresWorkspaceSources(input: ResearchWorkspaceWriteInput) {
  return input.workspaceWriteAction !== "patch_manuscript_text" || researchCardIds(input).length > 0;
}

/** Two rules span fields of an edit, so the published schema cannot name them. */
function editRefusal(edits: unknown): RefusalReason | undefined {
  if (!Array.isArray(edits)) return undefined;
  const list = edits.filter((edit): edit is Record<string, unknown> => edit !== null && typeof edit === "object");
  if (list.some(edit => (edit.op === "note_text" && edit.text === edit.expectedText) || (edit.op === "replace" && edit.replacementText === edit.expectedText))) return "nothing_to_change";
  const notes = list.flatMap(edit => typeof edit.noteId === "string" ? [edit.noteId] : []);
  return new Set(notes).size !== notes.length ? "note_twice" : list.length > 1 && list.some(edit => edit.target === "selection" || edit.op === "comment" || edit.op === "reply" || edit.op === "review") ? "send_alone" : undefined;
}
function manuscriptPatch(ms: ManuscriptDetailView, input: ManuscriptTextPatchInput, login:string|null, sources:ReadonlyMap<string,ResearchSource>) {
  if (ms.archivedAt !== null) return fail("not_found_or_forbidden");
  if (ms.revision !== input.expectedRevision) return fail("version_conflict");
  return editManuscript(ms.content, "edits" in input ? input.edits : [{ op: "replace", ...input }], ms.revision,sources,
    "edits" in input && input.reviewStamp ? {...input.reviewStamp,login:login ?? fail("unauthenticated")} : undefined);
}
function parseOptionalFootnoteSourceLink(value: unknown): ManuscriptFootnoteSourceLink | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value)) return fail("invalid_input");
  const raw = value as Record<string, unknown>;
  const allowed = new Set(["projectSourceId", "evidenceCardId", "libraryId", "fileId", "sourceId", "physicalPage", "locator", "citationLabel"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) return fail("invalid_input");
  }
  const projectSourceId = raw.projectSourceId !== undefined && raw.projectSourceId !== null ? id(raw.projectSourceId) : null;
  const evidenceCardId = raw.evidenceCardId !== undefined && raw.evidenceCardId !== null ? id(raw.evidenceCardId) : null;
  const libraryId = raw.libraryId !== undefined && raw.libraryId !== null ? id(raw.libraryId) : null;
  const fileId = raw.fileId !== undefined && raw.fileId !== null ? id(raw.fileId) : null;
  const sourceId = raw.sourceId !== undefined && raw.sourceId !== null ? id(raw.sourceId) : null;
  let physicalPage: number | null = null;
  if (raw.physicalPage !== undefined && raw.physicalPage !== null) {
    const p = integer(raw.physicalPage, 1);
    if (p > 1_000_000) return fail("invalid_input");
    physicalPage = p;
  }
  const locator = raw.locator !== undefined && raw.locator !== null ? boundedText(raw.locator, 200) : null;
  const citationLabel = raw.citationLabel !== undefined && raw.citationLabel !== null ? boundedText(raw.citationLabel, 500) : null;
  if (
    projectSourceId === null &&
    evidenceCardId === null &&
    libraryId === null &&
    fileId === null &&
    sourceId === null &&
    physicalPage === null &&
    locator === null &&
    citationLabel === null
  ) {
    return null;
  }
  return { projectSourceId, evidenceCardId, libraryId, fileId, sourceId, physicalPage, locator, citationLabel };
}
export interface ResearchPageRetryFrame { imageBase64: string; imageWidth: number; imageHeight: number; rotation: 0 | 90 | 180 | 270 }
export interface ResearchPageRetryInspectionInput { libraryId: string | null; target: SourceVersion; taskId: string }
export function parseResearchPageRetryInspection(value: unknown): ResearchPageRetryInspectionInput {
  const copied = JSON.parse(canonical(value,8192)) as unknown;
  if (!copied || typeof copied !== "object" || Array.isArray(copied)) return fail("invalid_input");
  if (!Object.hasOwn(copied,"libraryId")) (copied as Record<string,unknown>).libraryId = null;
  const v = exact(copied,["libraryId","target","taskId"]);
  return {libraryId:v.libraryId === null ? null : id(v.libraryId),target:source(v.target),taskId:id(v.taskId)};
}
export interface ResearchBookResumeInspectionInput { libraryId: string | null; target: SourceVersion; bookId: string }
export function parseResearchBookResumeInspection(value: unknown): ResearchBookResumeInspectionInput {
  const copied = JSON.parse(canonical(value,8192)) as unknown;
  if (!copied || typeof copied !== "object" || Array.isArray(copied)) return fail("invalid_input");
  if (!Object.hasOwn(copied,"libraryId")) (copied as Record<string,unknown>).libraryId = null;
  const v = exact(copied,["libraryId","target","bookId"]);
  return {libraryId:v.libraryId === null ? null : id(v.libraryId),target:source(v.target),bookId:id(v.bookId)};
}
type OperationInput = ResearchOperationInput;
function parse(value: unknown): OperationInput {
  const copied = JSON.parse(canonical(value)) as unknown;
  if (!copied || typeof copied !== "object" || Array.isArray(copied)) return fail("invalid_input");
  const kind = (copied as Record<string, unknown>).operation;
  if (kind === "catalogue_patch" && Object.hasOwn(copied, "workstationWriteAction")) {
    const raw = copied as Record<string, unknown>;
    // The target is only a ledger identity, never a Library permission grant.
    const v = exact(raw, ["operation", "workstationWriteAction", "input", ...("target" in raw ? ["target", "libraryId", "evidenceReceiptIds"] : [])]);
    const action = id(v.workstationWriteAction);
    if (!v.input || typeof v.input !== "object" || Array.isArray(v.input)) return fail("invalid_input");
    if ("target" in raw && (v.libraryId !== null || receipts(v.evidenceReceiptIds, true).length)) return fail("invalid_input");
    return { operation: "catalogue_patch", workstationWriteAction: action, input: asJson(v.input), libraryId: null,
      target: syntheticWorkspaceTarget(action), evidenceReceiptIds: [] };
  }
  // Only private OCR operations may omit a Library. Canonical metadata stays Library-only.
  if ((kind === "ocr_correction" || kind === "ocr_retry") && !Object.hasOwn(copied,"libraryId"))
    (copied as Record<string,unknown>).libraryId = null;
  if (kind === "ocr_retry" && Object.hasOwn(copied, "desktopOcrAction")) {
    const raw = copied as Record<string, unknown>;
    if (!Object.hasOwn(raw, "language")) raw.language = "auto";
    if (!Object.hasOwn(raw, "evidenceReceiptIds")) raw.evidenceReceiptIds = [];
    const v = exact(raw, ["operation", "desktopOcrAction", "libraryId", "target", "language", "pages", "evidenceReceiptIds"]);
    if (v.desktopOcrAction !== "recognize_on_device" || !desktopOcrLanguage(v.language) || receipts(v.evidenceReceiptIds, true).length) {
      return fail("invalid_input");
    }
    let pages: number[] | null = null;
    if (v.pages !== null) {
      try { pages = desktopOcrPages(v.pages); } catch { return fail("invalid_input"); }
      if (!pages.length) return fail("invalid_input");
    }
    return { operation: "ocr_retry", desktopOcrAction: v.desktopOcrAction, target: source(v.target), language: v.language,
      libraryId: v.libraryId === null ? null : id(v.libraryId), pages, evidenceReceiptIds: [] };
  }
  if (kind === "catalogue_patch" && Object.hasOwn(copied, "workspaceWriteAction")) {
    const rawObj = copied as Record<string, unknown>;
    const action = rawObj.workspaceWriteAction;
    if (!Object.hasOwn(rawObj, "evidenceReceiptIds")) rawObj.evidenceReceiptIds = [];
    // parse() is invoked both at the tool boundary and inside preview()/findPreview(); strip synthetic target if re-parsed.
    if (Object.hasOwn(rawObj, "target")) {
      source(rawObj.target);
      delete rawObj.target;
    }
    if (action === "link_project_source") {
      if (!Object.hasOwn(rawObj, "note")) rawObj.note = "";
      const v = exact(rawObj, ["operation", "workspaceWriteAction", "projectId", "libraryId", "fileId", "note", "evidenceReceiptIds"]);
      const projectId = id(v.projectId);
      const libraryId = id(v.libraryId);
      const fileId = id(v.fileId);
      return {
        operation: "catalogue_patch",
        workspaceWriteAction: "link_project_source",
        libraryId,
        target: syntheticWorkspaceTarget(projectId, fileId),
        projectId,
        fileId,
        note: boundedText(v.note, 8000),
        evidenceReceiptIds: receipts(v.evidenceReceiptIds, true),
      };
    }
    if (action === "create_evidence_card") {
      if (!Object.hasOwn(rawObj, "projectSourceId")) rawObj.projectSourceId = null;
      if (!Object.hasOwn(rawObj, "libraryId")) rawObj.libraryId = null;
      if (!Object.hasOwn(rawObj, "fileId")) rawObj.fileId = null;
      if (!Object.hasOwn(rawObj, "sourceId")) rawObj.sourceId = null;
      if (!Object.hasOwn(rawObj, "physicalPage")) rawObj.physicalPage = null;
      if (!Object.hasOwn(rawObj, "locator")) rawObj.locator = null;
      if (!Object.hasOwn(rawObj, "evidenceKind")) rawObj.evidenceKind = "primary_quote";
      if (!Object.hasOwn(rawObj, "originalText")) rawObj.originalText = "";
      if (!Object.hasOwn(rawObj, "translationText")) rawObj.translationText = "";
      if (!Object.hasOwn(rawObj, "analysisNote")) rawObj.analysisNote = "";
      const hasWitnesses = Object.hasOwn(rawObj, "comparisonWitnesses");
      const webReadId = Object.hasOwn(rawObj,"webReadId") ? id(rawObj.webReadId) : undefined;
      const v = exact(rawObj, [
        "operation", "workspaceWriteAction", "projectId", "projectSourceId", "libraryId", "fileId", "sourceId",
        "physicalPage", "locator", "evidenceKind", "originalText", "translationText", "analysisNote", "evidenceReceiptIds",
        ...(hasWitnesses ? ["comparisonWitnesses"] : []), ...(webReadId ? ["webReadId"] : []),
      ]);
      const comparisonWitnesses = hasWitnesses ? parseComparisonWitnesses(v.comparisonWitnesses) : undefined;
      const projectId = id(v.projectId);
      const projectSourceId = v.projectSourceId === null ? null : id(v.projectSourceId);
      const libraryId = v.libraryId === null ? null : id(v.libraryId);
      const fileId = v.fileId === null ? null : id(v.fileId);
      const sourceId = v.sourceId === null ? null : id(v.sourceId);
      if ((libraryId === null) !== (fileId === null)) return fail("invalid_input");
      const physicalPage = v.physicalPage === null ? null : integer(v.physicalPage, 1);
      if (physicalPage !== null && physicalPage > 1_000_000) return fail("invalid_input");
      const locator = v.locator === null ? null : boundedText(v.locator, 200);
      if (typeof v.evidenceKind !== "string" || !EVIDENCE_KINDS.has(v.evidenceKind as EvidenceKind)) return fail("invalid_input");
      const originalText = boundedText(v.originalText, 40_000);
      const translationText = boundedText(v.translationText, 40_000);
      const analysisNote = boundedText(v.analysisNote, 40_000);
      if (!originalText.trim() && !translationText.trim() && !analysisNote.trim()) return fail("invalid_input");
      if (webReadId && (projectSourceId || libraryId || fileId || sourceId || physicalPage || comparisonWitnesses ||
          !originalText.trim() || receipts(v.evidenceReceiptIds,true).length)) return fail("invalid_input");
      if (comparisonWitnesses && (!originalText.trim() || originalText.length > 4000 || physicalPage === null || sourceId === null
        || (!libraryId && !projectSourceId))) return fail("invalid_input");
      return {
        operation: "catalogue_patch",
        workspaceWriteAction: "create_evidence_card",
        libraryId,
        target: syntheticWorkspaceTarget(projectId, fileId ?? projectSourceId ?? projectId),
        projectId,
        projectSourceId,
        fileId,
        sourceId,
        physicalPage,
        locator,
        evidenceKind: v.evidenceKind as EvidenceKind,
        originalText,
        translationText,
        analysisNote,
        evidenceReceiptIds: receipts(v.evidenceReceiptIds, !comparisonWitnesses),
        ...(comparisonWitnesses ? { comparisonWitnesses } : {}), ...(webReadId && {webReadId}),
      };
    }
    if (action === "insert_manuscript_footnote") {
      if (!Object.hasOwn(rawObj, "sourceLink")) rawObj.sourceLink = null;
      if (!Object.hasOwn(rawObj, "changeSummary")) rawObj.changeSummary = "";
      if (Object.hasOwn(rawObj, "libraryId")) {
        if (rawObj.libraryId !== null) id(rawObj.libraryId);
        delete rawObj.libraryId;
      }
      const { afterText: place, ...note } = rawObj;
      const afterText = place === undefined || place === null || place === "" ? undefined : boundedText(place, 40_000).replace(/\r\n?/gu, "\n");
      const v = exact(note, [
        "operation", "workspaceWriteAction", "manuscriptId", "expectedRevision", "blockIndex",
        "text", "sourceLink", "changeSummary", "evidenceReceiptIds",
      ]);
      const manuscriptId = id(v.manuscriptId);
      const expectedRevision = integer(v.expectedRevision, 1);
      const blockIndex = integer(v.blockIndex, 1);
      if (blockIndex > 100_000) return fail("invalid_input");
      const text = boundedText(v.text, 20_000).trim();
      if (!text) return fail("invalid_input");
      const sourceLink = parseOptionalFootnoteSourceLink(v.sourceLink);
      if (sourceLink && ((sourceLink.libraryId !== null) !== (sourceLink.fileId !== null)) &&
          !(sourceLink.fileId && sourceLink.evidenceCardId && !sourceLink.projectSourceId)) {
        return fail("invalid_input");
      }
      const changeSummary = boundedText(v.changeSummary, 500);
      return {
        operation: "catalogue_patch",
        workspaceWriteAction: "insert_manuscript_footnote",
        libraryId: sourceLink?.libraryId ?? null,
        target: syntheticWorkspaceTarget(manuscriptId, sourceLink?.fileId ?? manuscriptId),
        manuscriptId,
        expectedRevision,
        blockIndex,
        ...(afterText !== undefined && { afterText }),
        text,
        sourceLink,
        changeSummary,
        evidenceReceiptIds: receipts(v.evidenceReceiptIds, true),
      };
    }
    if (action === "patch_manuscript_text") {
      if (rawObj.libraryId === null) delete rawObj.libraryId;
      const summary = rawObj.changeSummary === undefined || rawObj.changeSummary === null || rawObj.changeSummary === "" ? {} : { changeSummary: boundedText(rawObj.changeSummary, 500) };
      delete rawObj.changeSummary;
      if ("edits" in rawObj) {
        const v = exact(rawObj, ["operation", "workspaceWriteAction", "manuscriptId", "expectedRevision", "edits", "evidenceReceiptIds"]);
        const edits = manuscriptEdits.safeParse(plainLineBreaks(v.edits));
        if (!edits.success) return fail("invalid_input", editRefusal(v.edits));
        const manuscriptId = id(v.manuscriptId);
        return { operation: "catalogue_patch", workspaceWriteAction: action, libraryId: null, target: syntheticWorkspaceTarget(manuscriptId),
          manuscriptId, expectedRevision: integer(v.expectedRevision, 1), edits: edits.data, ...summary, evidenceReceiptIds: receipts(v.evidenceReceiptIds, true) };
      }
      const v = exact(rawObj, ["operation", "workspaceWriteAction", "manuscriptId", "expectedRevision", "blockIndex",
        "expectedText", "replacementText", "evidenceReceiptIds"]);
      const manuscriptId = id(v.manuscriptId), blockIndex = integer(v.blockIndex, 1);
      const expectedText = boundedText(v.expectedText, 40_000);
      const replacementText = boundedText(v.replacementText, 40_000).replace(/\r\n?/gu, "\n");
      if (!expectedText.trim() || expectedText === replacementText) return fail("invalid_input", expectedText.trim() ? "nothing_to_change" : undefined);
      return { operation: "catalogue_patch", workspaceWriteAction: action, libraryId: null, target: syntheticWorkspaceTarget(manuscriptId),
        manuscriptId, expectedRevision: integer(v.expectedRevision, 1), blockIndex, expectedText, replacementText, ...summary,
        evidenceReceiptIds: receipts(v.evidenceReceiptIds, true) };
    }
    return fail("invalid_input");
  }
  if (kind === "catalogue_patch") {
    const v = exact(copied, ["operation", "libraryId", "target", "expectedRecordVersion", "patch", "evidenceReceiptIds"]);
    if (typeof v.expectedRecordVersion !== "string" || !VERSION.test(v.expectedRecordVersion) || typeof v.patch !== "object" || v.patch === null || Array.isArray(v.patch) || !Object.keys(v.patch).length) return fail("invalid_input");
    return { operation: kind, libraryId: id(v.libraryId), target: source(v.target), expectedRecordVersion: v.expectedRecordVersion, patch: v.patch as Json, evidenceReceiptIds: receipts(v.evidenceReceiptIds) };
  }
  if (kind === "ocr_correction") {
    const v = exact(copied, ["operation", "libraryId", "target", "resultId", "resultRevision", "physicalPage", "correctedText", "evidenceReceiptIds"]);
    if (typeof v.correctedText !== "string" || v.correctedText.length > OCR_ENGINE_MAX_TEXT_UNITS || !v.correctedText.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(v.correctedText)) return fail("invalid_input");
    const physicalPage = integer(v.physicalPage, 1); if (physicalPage > 1_000_000) return fail("invalid_input");
    return { operation: kind, libraryId: v.libraryId === null ? null : id(v.libraryId), target: source(v.target), resultId: id(v.resultId), resultRevision: integer(v.resultRevision, 1), physicalPage,
      correctedText: v.correctedText, evidenceReceiptIds: receipts(v.evidenceReceiptIds) };
  }
  if (kind === "ocr_retry" && Object.hasOwn(copied, "cloudOcrAction")) {
    const rawObj = copied as Record<string, unknown>;
    if (!Object.hasOwn(rawObj, "purpose")) rawObj.purpose = "rich_layout_recognition";
    if (!Object.hasOwn(rawObj, "evidenceReceiptIds")) rawObj.evidenceReceiptIds = [];
    const v = exact(rawObj, ["operation", "cloudOcrAction", "libraryId", "target", "deviceId", "purpose", "pageCount", "evidenceReceiptIds"]);
    if (v.cloudOcrAction !== "start_cloud_ocr") return fail("invalid_input");
    const deviceId = id(v.deviceId);
    if (!isCloudOcrVirtualDeviceId(deviceId)) return fail("invalid_input");
    if (v.purpose !== "rich_layout_recognition" && v.purpose !== "text_recognition") return fail("invalid_input");
    const pageCount = integer(v.pageCount, 1);
    if (pageCount > CLOUD_OCR_MAX_PDF_PAGES) return fail("invalid_input");
    return {
      operation: kind,
      cloudOcrAction: "start_cloud_ocr",
      libraryId: v.libraryId === null ? null : id(v.libraryId),
      target: source(v.target),
      deviceId,
      purpose: v.purpose,
      pageCount,
      evidenceReceiptIds: receipts(v.evidenceReceiptIds, true),
    };
  }
  if (kind === "ocr_retry" && Object.hasOwn(copied, "bookControlAction")) {
    const rawObj = copied as Record<string, unknown>;
    if (!Object.hasOwn(rawObj, "evidenceReceiptIds")) rawObj.evidenceReceiptIds = [];
    const v = exact(rawObj, ["operation", "bookControlAction", "libraryId", "target", "bookId", "expectedBookVersion", "evidenceReceiptIds"]);
    if (v.bookControlAction !== "pause" && v.bookControlAction !== "cancel") return fail("invalid_input");
    if (typeof v.expectedBookVersion !== "string" || !SHA.test(v.expectedBookVersion)) return fail("invalid_input");
    return {
      operation: kind,
      bookControlAction: v.bookControlAction,
      libraryId: v.libraryId === null ? null : id(v.libraryId),
      target: source(v.target),
      bookId: id(v.bookId),
      expectedBookVersion: v.expectedBookVersion,
      evidenceReceiptIds: receipts(v.evidenceReceiptIds, true),
    };
  }
  if (kind === "ocr_retry" && Object.hasOwn(copied, "taskId")) {
    const v = exact(copied, ["operation", "libraryId", "target", "taskId", "physicalPage", "expectedTaskSequence", "deviceId", "evidenceReceiptIds"]);
    const physicalPage = integer(v.physicalPage, 1), expectedTaskSequence = integer(v.expectedTaskSequence, 1);
    if (physicalPage > 1_000_000 || expectedTaskSequence > 3) return fail("invalid_input");
    return { operation: kind, libraryId: v.libraryId === null ? null : id(v.libraryId), target: source(v.target), taskId: id(v.taskId), physicalPage,
      expectedTaskSequence, deviceId: id(v.deviceId), evidenceReceiptIds: receipts(v.evidenceReceiptIds) };
  }
  if (kind === "ocr_retry") {
    const v = exact(copied, ["operation", "libraryId", "target", "bookId", "expectedBookVersion", "deviceId", "evidenceReceiptIds"]);
    if (typeof v.expectedBookVersion !== "string" || !SHA.test(v.expectedBookVersion)) return fail("invalid_input");
    return { operation: kind, libraryId: v.libraryId === null ? null : id(v.libraryId), target: source(v.target), bookId: id(v.bookId), expectedBookVersion: v.expectedBookVersion,
      deviceId: id(v.deviceId), evidenceReceiptIds: receipts(v.evidenceReceiptIds) };
  }
  return fail("invalid_input");
}
/** Shared strict parser for the native-tool boundary; never admits approval flags. */
export const parseResearchOperation = parse;
interface WebCitation {
  bibliography: ReturnType<typeof normalizeFilelessBibliography>;
  locator: string;
  retrievedAt: string;
  textSha256: string;
  existingId: string | null;
}
interface OperationPreview {
  translationScope?: TranslationScopeKind;
  web?: WebCitation;
  before: Json;
  after: Json;
  recordVersion: string | null;
  cloudResumeBinding?: CloudOcrProviderBinding;
}
/** The passage a draft change was shown for. A later revision of the draft is accepted while this passage still stands. */
interface DraftPassage { blockId: string | null; textSha256: string | null; blocksSha256: string }
interface PrivateProposal { desktopBook?: DesktopOcrBook; proposal: ProposedChange; input: OperationInput; cloudResumeBinding?: CloudOcrProviderBinding; passage?: DraftPassage }
type DraftWriteInput = Extract<ResearchWorkspaceWriteInput, { manuscriptId: string }>;
const isDraftWrite = (input: OperationInput): input is DraftWriteInput => isWorkspaceWrite(input) &&
  (input.workspaceWriteAction === "patch_manuscript_text" || input.workspaceWriteAction === "insert_manuscript_footnote");
const blocksDigest = (ms: ManuscriptDetailView) => hash(ms.content.blocks.map(block => block.id));
/** Notes and formatting do not change the sentence a person reviewed. */
function passageDigest(block: ManuscriptDocumentV1["blocks"][number]) {
  return "children" in block ? hash(block.children.flatMap(node => node.type === "footnote" ? [] : [node.type === "text" ? node.text : canonical(node)]).join("")) : null;
}
function draftPassage(ms: ManuscriptDetailView, input: DraftWriteInput): DraftPassage {
  const block = "edits" in input ? undefined : ms.content.blocks[input.blockIndex - 1];
  return { blockId: block?.id ?? null, textSha256: block ? passageDigest(block) : null, blocksSha256: blocksDigest(ms) };
}

function verifyReviewedPreview(current: OperationPreview, stored: PrivateProposal, deviceWriting = false): void {
  if ((isDesktopOcr(stored.input) || isWorkstationWrite(stored.input) || (isWorkspaceWrite(stored.input) &&
      ("edits" in stored.input || "webReadId" in stored.input || stored.input.workspaceWriteAction === "link_project_source" ||
        (deviceWriting && stored.input.workspaceWriteAction !== "patch_manuscript_text"))))
    && (hash(current.before) !== hash(stored.proposal.before) || hash(current.after) !== hash(stored.proposal.after))) fail("version_conflict");
  if (!current.cloudResumeBinding && !stored.cloudResumeBinding) return;
  if (!current.cloudResumeBinding || !stored.cloudResumeBinding
    || hash(current.cloudResumeBinding) !== hash(stored.cloudResumeBinding)
    || hash(current.before) !== hash(stored.proposal.before)
    || hash(current.after) !== hash(stored.proposal.after)) fail("version_conflict");
}
interface ProposalRow { id: string; account_id: string; run_id: string; tool_call_id: string; auth_revision: number; request_digest: string; digest: string; body_json: string; expires_at: string }
interface ApprovalRow { id: string; proposal_id: string; account_id: string; run_id: string; auth_revision: number; proposal_digest: string;
  state: HumanApproval["state"]; operation_key: string | null; approved_at: string | null; expires_at: string; consumed_at: string | null }
interface ReceiptRow { id: string; account_id: string; run_id: string; tool_call_id: string; proposal_tool_call_id: string; proposal_id: string; approval_id: string; operation_key: string; proposal_digest: string;
  operation: OperationInput["operation"]; target_json: string; before_sha256: string; after_sha256: string; outcome_json: string; committed_at: string }
export interface ResearchOperationReceipt {
  contractVersion: 1; id: string; accountId: string; runId: string; toolCallId: string; proposalToolCallId: string; proposalId: string; approvalId: string; operationKey: string;
  operation: OperationInput["operation"]; target: SourceVersion; proposalDigest: string; beforeSha256: string; afterSha256: string;
  outcome: { metadataVersion: string | null; privateOcrResult: { id: string; revision: number } | null;
    privateOcrBook: { id: string; state: LocalOcrBookJob["state"]; version: string } | null;
    /** Present only on page-retry receipts (older receipts keep their exact stored outcome): the new task created
     * from the confirming human's actual browser render. Its later state belongs to LocalOcr. */
    privateOcrPage?: { requestId: string; physicalPage: number; deviceId: string; stateAtCommit: "queued"; renderedBy: "human_browser" } | null;
    desktopOcr?: { reportedBy: "desktop_client"; savedPages: number; searchablePages: number; reviewPages?: number };
    workstationWrite?: { action: string; result: Json };
    /** Present only on research workspace write receipts (project source link, evidence card, manuscript footnote). */
    researchWorkspace?: {
      action: ResearchWorkspaceWriteInput["workspaceWriteAction"];
      projectId: string;
      projectSourceId?: string | null;
      evidenceId?: string | null;
      comparisonId?: string;
      manuscriptId?: string | null;
      manuscriptRevision?: number | null;
      footnoteId?: string | null;
    } | null }; committedAt: string;
}
type WorkspaceEvidenceInput = {
  projectSourceId?: string | null;
  libraryId?: string | null;
  fileId?: string | null;
  sourceId?: string | null;
  physicalPage?: number | null;
  locator?: string | null;
  evidenceKind?: EvidenceKind;
  originalText?: string;
  translationText?: string;
  analysisNote?: string;
};

export interface ResearchWorkspaceWritePorts {
  resolveSource: ResearchProjectScope["resolveContextSource"];
  deviceLinks?: {read: import("./project-scope.js").DeviceCollectionRead; permitted: (run: AgentRunState) => boolean};
  projects: {
    resolveHolding: import("../manuscripts/projects-service.js").ResearchProjectsService["resolveHolding"];
    getProject(actor: AuthenticatedAccount, projectId: string): ResearchProjectSummary;
    listSources(actor: AuthenticatedAccount, projectId: string): ProjectSourceView[];
    listEvidence(actor: AuthenticatedAccount, projectId: string): EvidenceCardView[];
    addFilelessSource?: import("../manuscripts/projects-service.js").ResearchProjectsService["addFilelessSource"];
    addLibrarySource(
      actor: AuthenticatedAccount,
      projectId: string,
      input: { libraryId: string; fileId: string; note?: unknown; expectedSourceId?: string },
    ): ProjectSourceView;
    createEvidence(actor: AuthenticatedAccount, projectId: string, input: WorkspaceEvidenceInput,
      stableId?: string, verifiedPage?: SourceReadReceipt): EvidenceCardView;
    createEvidenceComparison(
      actor: AuthenticatedAccount, projectId: string,
      inputs: readonly { evidence: WorkspaceEvidenceInput; textBasis: ComparisonTextBasis }[],
      verifiedPages?: readonly SourceReadReceipt[],
    ): EvidenceCardView[];
  };
  manuscripts: {
    reviewLogin(actor: AuthenticatedAccount): string|null;
    getManuscript(actor: AuthenticatedAccount, manuscriptId: string): ManuscriptDetailView;
    updateManuscript(
      actor: AuthenticatedAccount,
      manuscriptId: string,
      input: {
        content?: unknown;
        changeSummary?: unknown;
        authoredReview?: AuthoredReview;
        preservePriorRevision?: boolean;
        expectedAccountId?: string;
        createRevisionSnapshot?: boolean;
        revision: number;
      },
    ): ManuscriptDetailView;
  };
}
export interface ResearchPageRetryApproval {
  proposal: ProposedChange; libraryId: string | null; approvalId: string; approvalState: "pending" | "approved"; operationKey: string | null;
  taskId: string; physicalPage: number; deviceId: string;
}

/** No model/tool registry exposes confirm. Its principal must come only from an
 * authenticated explicit human interaction. All effects use existing Core APIs.
 */
export class ResearchAgentOperations {
  private readonly deviceCatalogue?: DeviceCatalogueAuthority;
  private readonly deviceReview?: import("./device-shared-review.js").DeviceSharedReview;
  private readonly readDesktopOcr?: ReadDesktopOcr;
  private readonly cachedPdf?: import("./indexed-reader.js").WorkstationIndexedPage["cachedPdf"];
  private readonly graphAccess?: {read: import('./manuscript-tools.js').DeviceProjectRead; selectedModel: (run:AgentRunState) => 'external' | 'device' | null};
  private readonly withResumeSources?: (ctx:CoreExecutionContext, work:()=>Promise<Array<HumanApproval|null>>)=>Promise<Array<HumanApproval|null>>;
  private readonly now: () => Date;
  private readonly createId: () => string;
  private readonly workspaceWrite: ResearchWorkspaceWritePorts | null;
  private readonly workstationWrite: (action: string) => ResearchWorkstationWritePorts;
  constructor(private readonly database: SqliteDatabase, private readonly persistence: Persistence, private readonly store: ResearchAgentStore,
    private readonly metadata: CanonicalMetadataService, private readonly localOcr: LocalOcrService,
    private readonly scope: Pick<ResearchProjectScope, "authorizeSource" | "authorizeSourceForPrincipal" | "authorizeAccountProjectSourceForPrincipal">
      & Partial<Pick<ResearchProjectScope, "authorizeReaderPageForPrincipal" | "deviceSourceScope" | "resourceTitles">>,
    private readonly evidence: ResearchOperationEvidence, options: { now?: () => Date; createId?: () => string; workspaceWrite?: ResearchWorkspaceWritePorts; workstationWrite?: (action: string) => ResearchWorkstationWritePorts;
      graphAccess?: NonNullable<ResearchAgentOperations['graphAccess']>; deviceReview?: NonNullable<ResearchAgentOperations["deviceReview"]>; deviceCatalogue?: DeviceCatalogueAuthority; readDesktopOcr?: ReadDesktopOcr; cachedPdf?: NonNullable<ResearchAgentOperations["cachedPdf"]>; withResumeSources?: NonNullable<ResearchAgentOperations["withResumeSources"]> } = {}) {
    if (options.graphAccess) this.graphAccess=options.graphAccess;
    this.cachedPdf=options.cachedPdf;
    if (options.readDesktopOcr) this.readDesktopOcr=options.readDesktopOcr;
    if (options.deviceCatalogue) this.deviceCatalogue=options.deviceCatalogue;
    if (options.deviceReview) this.deviceReview=options.deviceReview;
    if (this.deviceCatalogue || this.deviceReview) {
      // An approved request may have left this device before its response or local receipt was saved.
      // The durable claim binds the original call and prevents revoking or repurposing an in-flight write.
      database.exec(`CREATE TABLE IF NOT EXISTS device_catalogue_dispatches (
        approval_id TEXT PRIMARY KEY REFERENCES research_agent_human_approvals(id), run_id TEXT NOT NULL,
        tool_call_id TEXT NOT NULL, UNIQUE(run_id,tool_call_id)) STRICT`);
    }
    if (options.withResumeSources) this.withResumeSources=options.withResumeSources;
    this.now = options.now ?? (() => new Date()); this.createId = options.createId ?? randomUUID;
    this.workspaceWrite = options.workspaceWrite ?? null;
    this.workstationWrite = options.workstationWrite ?? (() => fail("capability_unavailable"));
  }
  private dispatched(approvalId: string) {
    return (this.deviceCatalogue || this.deviceReview) && this.database.prepare<[string],{tool_call_id:string}>(
      "SELECT tool_call_id FROM device_catalogue_dispatches WHERE approval_id=?").get(approvalId);
  }
  private newId(): string { return id(this.createId()); }
  private ocrSourceTitle(principal: ResearchAgentPrincipal, input: ResearchOperationInput) {
    const domain = input.libraryId ? `library:${input.libraryId}` : `account:${principal.accountId}`;
    return this.persistence.repositories.files.findByDomainId(domain, input.target.resourceId)?.displayName;
  }
  private catalogueDetails(actor: AuthenticatedAccount, input: CatalogueInput): MetadataDetail {
    return this.deviceCatalogue ? this.deviceCatalogue.detail(actor.id,input.libraryId,input.target) ?? fail("not_found_or_forbidden")
      : this.metadata.getDetails(actor,input.libraryId,input.target.resourceId);
  }
  async withGraphSources<T>(principal: ResearchAgentPrincipal, runId: string, raw: Json, work: (recordsOnly?: boolean) => T | Promise<T>): Promise<T> {
    const access = this.graphAccess;
    if (!access) return work();
    const run = this.boundRun(principal,runId);
    const {scope, workspace, registryVersion} = run.envelope;
    if (!usesV40Tools(registryVersion)) return work();
    const fields = raw as Record<string, Json>;
    const project = scope.kind === "project" ? scope.projectId : fields.projectId;
    if (!writingScope(scope,workspace,registryVersion) || (fields.projectId !== undefined && project !== fields.projectId))
      return fail("tool_not_allowed");
    const model = access.selectedModel(run);
    if (!model) return fail("tool_not_allowed");
    const recordsOnly = () => {
      if ([fields.fromKind,fields.toKind].some(kind => typeof kind === "string" &&
          ["holding","page_note","evidence_card","transcription"].includes(kind))) return fail("tool_not_allowed");
      return work(true);
    };
    if (project === undefined) return recordsOnly();
    if (typeof project !== "string" || !ID.test(project)) return fail("invalid_input");
    if (model === "external" && workspace.navigation.researchProjectId !== project) return recordsOnly();
    const actor = this.actor(principal);
    const account = principal.accountId;
    if (!this.database.prepare("SELECT 1 FROM research_projects WHERE id=? AND account_id=? AND archived_at IS NULL AND status <> 'archived'").get(project,actor.id))
      return fail("not_found_or_forbidden");
    return await access.read(account,project,null,()=>{
      if (access.selectedModel(this.boundRun(principal,runId)) !== model) return fail("tool_not_allowed");
      return work();
    },fields);
  }
  withOperationSource<T>(principal: ResearchAgentPrincipal, runId: string, request: unknown, work: () => T | Promise<T>, dispatched = false): T | Promise<T> {
    if (!this.deviceCatalogue && !this.deviceReview && !this.cachedPdf && !this.graphAccess && !this.workspaceWrite?.deviceLinks) return work();
    const input = parse(request);
    if (this.deviceReview && isReviewWrite(input)) {
      const run=this.boundRun(principal,runId);
      if (run.envelope.scope.kind!=="auto") return fail("tool_not_allowed");
      return this.deviceReview.withTarget(principal.accountId,input,work,!dispatched);
    }
    if (isWorkstationWrite(input) && input.workstationWriteAction === 'create_scholarly_link')
      return this.withGraphSources(principal, runId, input.input, work);
    const links = this.workspaceWrite?.deviceLinks;
    if (links && isWorkspaceWrite(input) && requiresWorkspaceSources(input)) {
      const run = this.boundRun(principal, runId);
      const { scope, workspace, registryVersion } = run.envelope;
      if (!writingScope(scope, workspace, registryVersion)) return fail("tool_not_allowed");
      const actor = this.actor(principal);
      const { projects, manuscripts } = this.workspaceWrite!;
      let ids: string[];
      const privateIds = new Set<string>();
      let researchProject: string | undefined;
      try {
        const projectId = "projectId" in input ? input.projectId : manuscripts.getManuscript(actor,input.manuscriptId).projectId;
        if (scope.kind === "project" && scope.projectId !== projectId) return fail("tool_not_allowed");
        projects.getProject(actor,projectId);
        if (input.workspaceWriteAction === "link_project_source") ids = [input.fileId];
        else if (input.workspaceWriteAction === "create_evidence_card") {
          const primary = this.evidenceAnchor(actor,projectId,input);
          ids = [...new Set([primary.fileId, ...(input.comparisonWitnesses ?? []).map(w => w.fileId)]
            .filter((id): id is string => !!id))];
        } else if (input.workspaceWriteAction === "patch_manuscript_text") {
          researchProject = projectId;
          const cards = new Set(researchCardIds(input));
          ids = [...new Set(projects.listEvidence(actor,projectId).flatMap(card => {
            if (!cards.has(card.id) || !card.fileId) return [];
            if (card.libraryId) return [card.fileId];
            privateIds.add(card.fileId);
            return [];
          }))];
        } else {
          const anchor = input.sourceLink && this.footnoteAnchor(actor,projectId,input.sourceLink);
          ids = anchor?.libraryId && anchor.fileId ? [anchor.fileId] : [];
          if (anchor?.privateCard && anchor.fileId) {
            privateIds.add(anchor.fileId);
            researchProject = projectId;
          }
        }
      } catch (error) {
        if (error instanceof ManuscriptError) return fail("not_found_or_forbidden");
        throw error;
      }
      if (privateIds.size && (!this.graphAccess || new Set([...ids,...privateIds]).size > 4))
        return fail("not_found_or_forbidden");
      const model = researchProject && this.graphAccess ? this.graphAccess.selectedModel(run) : null;
      if (researchProject && this.graphAccess && (!model || (model === "external" && workspace.navigation.researchProjectId !== researchProject)))
        return fail("tool_not_allowed");
      const needsPermission = ids.length || privateIds.size || input.evidenceReceiptIds.length;
      if (needsPermission && !links.permitted(run)) return fail("tool_not_allowed");
      // An edition proof authorizes metadata only. Quoting a card also requires
      // the live project reader grants for its original, including on replay.
      const checked = () => {
        if (needsPermission && !links.permitted(run)) return fail("tool_not_allowed");
        if (model && this.graphAccess?.selectedModel(this.boundRun(principal,runId)) !== model) return fail("tool_not_allowed");
        return work();
      };
      const execute = () => this.withDeviceEvidence(principal, runId, input.evidenceReceiptIds, async () =>
        ids.length ? await links.read(principal.accountId, ids, checked) : await checked());
      return researchProject && this.graphAccess
        ? this.graphAccess.read(principal.accountId,researchProject,null,execute).then(value => value)
        : execute();
    }
    if (isDesktopOcr(input) && input.libraryId && this.cachedPdf) {
      this.checkDeviceScope(principal,runId,input.target,input.libraryId);
      return this.cachedPdf.run(principal.accountId,input.libraryId,input.target,work);
    }
    if (!isCatalogue(input) || !this.deviceCatalogue) return work();
    this.checkDeviceScope(principal,runId,input.target,input.libraryId);
    return this.deviceCatalogue.withTarget(principal.accountId,{libraryId:input.libraryId,target:input.target},
      () => dispatched ? work() : this.withDeviceEvidence(principal,runId,input.evidenceReceiptIds,work));
  }
  private checkDeviceScope(principal: ResearchAgentPrincipal, runId: string, target:SourceVersion,libraryId:string) {
    try { this.scope.deviceSourceScope?.(principal,this.boundRun(principal,runId),target,libraryId); }
    catch (error) { if (error instanceof ResearchProjectScopeError) return fail(error.code); throw error; }
  }
  private async withDeviceEvidence<T>(principal: ResearchAgentPrincipal, runId: string, ids: readonly string[], work: () => T | Promise<T>) {
    try { return this.evidence.withDeviceEvidence && ids.length ? await this.evidence.withDeviceEvidence(principal,runId,ids,work) : await work(); }
    catch (error) {
      if (error instanceof Error && "code" in error && (error.code === "source_changed" || error.code === "not_found_or_forbidden" ||
        error.code === "context_unavailable" || error.code === "tool_not_allowed")) return fail(error.code);
      throw error;
    }
  }
  withProposalSource<T>(principal: ResearchAgentPrincipal, proposalId: string, work: () => T | Promise<T>): T | Promise<T> {
    if (!this.deviceCatalogue && !this.deviceReview && !this.cachedPdf && !this.graphAccess && !this.workspaceWrite?.deviceLinks) return work();
    const row = this.proposal(principal,proposalId);
    const {input} = JSON.parse(row.body_json) as PrivateProposal;
    const approval = this.approval(row);
    return this.withOperationSource(principal,row.run_id,input,work,approval.state === "consumed" || !!this.dispatched(approval.id));
  }
  private actor(principal: ResearchAgentPrincipal): AuthenticatedAccount {
    exact(principal, ["accountId", "authRevision"]); id(principal.accountId); integer(principal.authRevision);
    const account = this.persistence.repositories.accounts.findById(principal.accountId);
    if (!account || account.state !== "active" || account.authRevision !== principal.authRevision) return fail("not_found_or_forbidden");
    return { id: account.id, loginName: account.loginName, role: account.role };
  }
  private boundRun(principal: ResearchAgentPrincipal, runId: string): AgentRunState {
    this.actor(principal);
    const run = this.store.load(principal, runId);
    const row = this.database.prepare<[string, string], { auth_revision: number }>("SELECT auth_revision FROM research_agent_runs WHERE id=? AND account_id=?").get(runId, principal.accountId);
    if (!row || row.auth_revision !== principal.authRevision) return fail("approval_mismatch");
    requireOperationScope(run);
    return run;
  }
  private proposal(principal: ResearchAgentPrincipal, proposalId: string): ProposalRow {
    this.actor(principal); id(proposalId);
    return this.database.prepare<[string, string], ProposalRow>("SELECT * FROM research_agent_proposals WHERE id=? AND account_id=?").get(proposalId, principal.accountId) ?? fail("not_found_or_forbidden");
  }
  private approval(row: ProposalRow): ApprovalRow {
    return this.database.prepare<[string, string], ApprovalRow>("SELECT * FROM research_agent_human_approvals WHERE proposal_id=? AND account_id=?").get(row.id, row.account_id) ?? fail("approval_required");
  }
  private verifyEvidence(context: CoreExecutionContext | ResearchAgentPrincipal, run: AgentRunState, input: OperationInput, human: boolean, prepareQuote?: (witness: EvidenceQuote, quote: string) => void): SourceReadReceipt[] {
    if (isWorkstationWrite(input)) return [];
    // Only a saved quotation rests on the pages it cites. Pages a model names beside a draft or project change decide nothing there.
    if (isWorkspaceWrite(input) && (input.workspaceWriteAction !== "create_evidence_card" || !input.originalText.trim())) return [];
    let reads: OperationEvidenceRead[];
    try {
      reads = input.evidenceReceiptIds.map(receiptId => human ? this.evidence.revalidateForApproval(context as ResearchAgentPrincipal, run.envelope.runId, receiptId)
        : this.evidence.revalidate(context as CoreExecutionContext, receiptId));
    } catch (error) {
      if (error instanceof ResearchOperationError || error instanceof ResearchAgentStoreError) throw error;
      if (error && typeof error === "object" && "code" in error && typeof error.code === "string"
        && ["not_found_or_forbidden", "source_changed", "version_conflict", "context_unavailable", "tool_not_allowed", "invalid_input"].includes(error.code)) {
        return fail(error.code as AgentErrorCode, error.code === "not_found_or_forbidden" ? "receipt_unknown" : undefined);
      }
      throw error;
    }
    const values = reads.map(read => read.receipt);
    const accountId = human ? (context as ResearchAgentPrincipal).accountId : (context as CoreExecutionContext).authenticatedAccountId;
    if (values.some((receipt, index) => receipt.contractVersion !== 1 || receipt.accountId !== accountId || receipt.runId !== run.envelope.runId ||
      receipt.id !== input.evidenceReceiptIds[index])) return fail("not_found_or_forbidden");
    if (isWorkspaceWrite(input) && input.workspaceWriteAction === "create_evidence_card") {
      if (input.webReadId) {
        this.webQuote({accountId,authRevision:context.authRevision},run,input);
        return []; // A captured web quotation never receives a Library page receipt.
      }
      const principal = { accountId, authRevision: context.authRevision };
      const actor = this.actor(principal);
      const versions = new Set<string>();
      return [input, ...(input.comparisonWitnesses ?? [])].map(witness => {
        const origin = this.workspaceEvidenceOrigin(principal, actor, input.projectId, witness);
        if (!origin.libraryId || !origin.fileId || !origin.artifactVersionId || !witness.physicalPage) return fail("context_unavailable");
        if (versions.has(origin.artifactVersionId)) return fail("invalid_input");
        versions.add(origin.artifactVersionId);
        let quote: string | undefined;
        const verified = reads.find(({ receipt, text }) => (
          receipt.location.kind === "page_text"
          && receipt.location.physicalPage === witness.physicalPage
          && receipt.source.resourceId === origin.fileId
          && receipt.source.artifactId === origin.artifactId
          && receipt.source.artifactVersionId === origin.artifactVersionId
          && (origin.sourceId === null || receipt.source.sourceId === origin.sourceId)
          && typeof text === "string"
          && (quote = verifiedPageQuote(text, witness.originalText)) !== undefined
        ));
        if (!verified || quote === undefined) return fail("context_unavailable", "quote_not_on_page");
        prepareQuote?.(witness, quote);
        return verified.receipt;
      });
    }
    if (isCloudOcrStart(input) || isOcrBookControl(input) || isDesktopOcr(input)) return [];
    if (isDesktopOcrCatalogue(run, input)) {
      const expectedOrigin = run.envelope.devicePageOcr ? "desktop_transient_ocr" : "desktop_retained_ocr";
      const page = run.envelope.workspace.reader?.physicalPage;
      if (!page || !values.some(receipt => sameResearchSource(receipt.source, input.target) && receipt.origin.kind === expectedOrigin
        && receipt.location.kind === "page_text" && receipt.location.physicalPage === page)) return fail("context_unavailable");
      return [];
    }
    if (!values.some(receipt => sameResearchSource(receipt.source, input.target) && (input.operation === "ocr_correction"
      ? receipt.origin.kind === "private_ocr" && receipt.origin.resultId === input.resultId && receipt.origin.resultRevision === input.resultRevision &&
        receipt.location.kind === "page_text" && receipt.location.physicalPage === input.physicalPage
      // A page retry needs a read of this exact failed task state, not only any read of the source.
      : !isPageRetry(input) || (receipt.origin.kind === "task_events" && receipt.location.kind === "task_events" &&
        receipt.location.taskKind === "ocr_request" && receipt.location.taskId === input.taskId && receipt.location.lastSequence === input.expectedTaskSequence))))
      return fail("context_unavailable");
    return [];
  }
  private metadataInput(details: MetadataDetail): CanonicalMetadataInput | null {
    const m = details.metadata;
    return m === null ? null : normalizeMetadataInput({ materialType: m.materialType, canonicalTitle: m.canonicalTitle,
      subtitle: m.subtitle, alternativeTitles: m.alternativeTitles, dateStatement: m.dateStatement, identifiers: m.identifiers, typeFields: m.typeFields,
      authorityLinks: m.authorityLinks.map(link => ({ authorityId: link.id, role: link.role })) });
  }
  /** Current own durable-book state, not a new scan or client-render operation. */
  bookSnapshot(principal: ResearchAgentPrincipal, bookId: string): { book: LocalOcrBookJob; version: string; observationSequence: number } {
    return this.persistence.runInTransaction(() => {
      this.actor(principal); id(bookId);
      try {
        const observed = this.localOcr.bookEvents(principal.accountId, bookId);
        if (observed.latestSequence < 1 || observed.latestSequence >= 2048) return fail("context_unavailable");
        return { book: observed.job, version: hash({ book: observed.job, observationSequence: observed.latestSequence }), observationSequence: observed.latestSequence };
      }
      catch (error) { if (error instanceof LocalOcrError) return fail("not_found_or_forbidden"); throw error; }
    });
  }
  private workspaceHolding(principal: ResearchAgentPrincipal, actor: AuthenticatedAccount, libraryId: string, fileId: string,
    recordedIds: readonly (string | null | undefined)[]) {
    if (this.workspaceWrite?.deviceLinks) {
      const holding = this.workspaceWrite.projects.resolveHolding(actor, libraryId, fileId, null, true);
      const sourceId = holding.currentSourceId;
      if (holding.status !== "current" || !sourceId) return fail("not_found_or_forbidden");
      if (recordedIds.some(id => id != null && id !== sourceId)) return fail("source_changed");
      const live = this.workspaceWrite.resolveSource(principal,fileId,sourceId);
      if (!holding.edition || live.libraryId !== libraryId || !sameResearchSource(holding.edition,live.source)) return fail("source_changed");
      return { libraryId, fileId, sourceId, artifactId:live.source.artifactId, artifactVersionId:live.source.artifactVersionId,
        title:holding.displayTitle, fileName:holding.displayTitle };
    }
    const { detail, documentSourceId, legacyVersionId } = this.metadata.getHoldingSource(actor, libraryId, fileId);
    if (!documentSourceId || recordedIds.some(id => id != null && id !== documentSourceId && id !== legacyVersionId)) return fail("source_changed");
    if (recordedIds.includes(documentSourceId)) {
      const live = this.workspaceWrite!.resolveSource(principal, fileId, documentSourceId);
      if (live.libraryId !== libraryId || live.source.artifactVersionId !== detail.holding.versionId) return fail("source_changed");
    }
    return { libraryId, fileId, sourceId:documentSourceId, artifactId:detail.holding.artifactId, artifactVersionId:detail.holding.versionId,
      title:detail.metadata?.canonicalTitle ?? detail.displayTitle, fileName:detail.holding.file.displayName };
  }
  private evidenceAnchor(actor: AuthenticatedAccount, projectId: string, input: EvidenceQuote) {
    const matched = input.projectSourceId
      ? this.workspaceWrite!.projects.listSources(actor, projectId).find(candidate => candidate.id === input.projectSourceId)
      : undefined;
    if (input.projectSourceId && !matched) return fail("not_found_or_forbidden");
    if (matched && input.libraryId && (input.libraryId !== matched.libraryId || input.fileId !== matched.fileId)) return fail("invalid_input");
    const libraryId = matched?.libraryId ?? input.libraryId;
    const fileId = matched?.fileId ?? input.fileId;
    return {matched,libraryId,fileId};
  }
  // Accept only a successful read in this account and run. Neither the URL, title,
  // date nor the source text is supplied by the model. Recheck at confirmation and commit.
  private webQuote(principal:ResearchAgentPrincipal, run:AgentRunState, input:EvidenceCardCreateInput) {
    const {runId,webEnabled,registryVersion,scope}=run.envelope;
    if (!webEnabled || !usesV40Tools(registryVersion) || scope.kind==="reader_page" ||
        scope.kind==="reader_selection" || !this.workspaceWrite?.projects.addFilelessSource) return fail("tool_not_allowed");
    const value=this.store.publicWebReading(principal,runId,input.webReadId!);
    const doc=value?.document;
    if (value?.status!=="ok" || value.provenanceTier!=="public_web" || value.readingDepth!=="webpage_text" ||
        !doc || !doc.text.includes(input.originalText) || !input.originalText.trim()) return fail("context_unavailable");
    const bibliography=normalizeFilelessBibliography({itemType:"webpage",url:value.url,
      title:(doc.title || new URL(value.url).hostname).slice(0,400).toWellFormed(),authors:[]});
    const start=doc.startCharacter+doc.text.indexOf(input.originalText);
    const locator=["网页访问 "+value.retrievedAt.slice(0,10), "正文字符 "+(start+1)+"–"+(start+input.originalText.length),
      input.locator].filter(Boolean).join(" · ");
    if (locator.length>200) return fail("invalid_input");
    return {bibliography,locator,retrievedAt:value.retrievedAt,textSha256:doc.textSha256};
  }
  private workspaceEvidenceOrigin(principal: ResearchAgentPrincipal, actor: AuthenticatedAccount, projectId: string, input: EvidenceQuote) {
    const {matched,libraryId,fileId} = this.evidenceAnchor(actor,projectId,input);
    if (!libraryId || !fileId) {
      if (input.sourceId !== null) return fail("invalid_input");
      return { libraryId: null, fileId: null, artifactId: null, artifactVersionId: null, sourceId: null, title: matched?.displayTitle ?? null, fileName: null };
    }
    try {
      return this.workspaceHolding(principal, actor, libraryId, fileId, [matched?.sourceId, input.sourceId]);
    } catch (error) {
      if (error instanceof ResearchProjectScopeError) return fail(error.code);
      if (error instanceof MetadataError) return fail("not_found_or_forbidden");
      throw error;
    }
  }

  /** Resolve the project's binding before requesting a live reader grant or holding proof. */
  private footnoteAnchor(actor: AuthenticatedAccount, projectId: string, link: ManuscriptFootnoteSourceLink, index?:ProjectEvidenceIndex) {
    const projects = this.workspaceWrite!.projects;
    const evidence = link.evidenceCardId ? (index ? index.cards.get(link.evidenceCardId) :
      projects.listEvidence(actor, projectId).find(card => card.id === link.evidenceCardId)) : undefined;
    if (link.evidenceCardId && !evidence) return fail("not_found_or_forbidden");
    if (link.projectSourceId && evidence?.projectSourceId && link.projectSourceId !== evidence.projectSourceId) return fail("invalid_input");
    const projectSourceId = link.projectSourceId ?? evidence?.projectSourceId ?? null;
    const projectSource = projectSourceId ? (index ? index.sources.get(projectSourceId) :
      projects.listSources(actor, projectId).find(source => source.id === projectSourceId)) : undefined;
    if (projectSourceId && !projectSource) return fail("not_found_or_forbidden");

    const libraryId = projectSource?.libraryId ?? evidence?.libraryId ?? link.libraryId;
    const fileId = projectSource?.fileId ?? evidence?.fileId ?? link.fileId;
    const anchors = [link, evidence, projectSource];
    const privateCard = evidence?.fileId && !evidence.libraryId ? evidence : null;
    if (privateCard && (privateCard.archivedAt || privateCard.projectId !== projectId || projectSourceId || libraryId ||
        !privateCard.sourceId || !privateCard.physicalPage || privateCard.physicalPage < 1 ||
        (link.sourceId && link.sourceId !== privateCard.sourceId)))
      return fail("invalid_input");
    if ((!privateCard && (libraryId === null) !== (fileId === null))
      || (libraryId && link.fileId && !link.libraryId)
      || anchors.some(anchor => anchor && ((anchor.libraryId !== null && anchor.libraryId !== libraryId)
        || (anchor.fileId !== null && anchor.fileId !== fileId)))
      || (fileId && (projectSource?.kind === "fileless_bibliography" || evidence?.sourceStatus === "fileless"))) return fail("invalid_input");
    if (evidence?.physicalPage != null && link.physicalPage !== null && link.physicalPage !== evidence.physicalPage) return fail("invalid_input");
    const physicalPage = link.physicalPage ?? evidence?.physicalPage ?? null;

    return {anchors,projectSourceId,libraryId,fileId,physicalPage,privateCard};
  }
  private workspaceFootnoteLink(principal: ResearchAgentPrincipal, actor: AuthenticatedAccount, projectId: string,
    link: ManuscriptFootnoteSourceLink | null, index?:ProjectEvidenceIndex): ManuscriptFootnoteSourceLink | null {
    if (link === null) return null;
    const {anchors,projectSourceId,libraryId,fileId,physicalPage,privateCard} = this.footnoteAnchor(actor,projectId,link,index);
    let sourceId: string | null = null;
    if (privateCard) {
      // Re-read within the project grant on each preview, approval and commit.
      if (privateCard.sourceStatus === "source_changed") return fail("source_changed");
      if (privateCard.sourceStatus !== "current") return fail("not_found_or_forbidden");
      sourceId = privateCard.sourceId;
    } else if (libraryId && fileId) {
      try {
        sourceId = this.workspaceHolding(principal, actor, libraryId, fileId, anchors.map(anchor => anchor?.sourceId)).sourceId;
      } catch (error) {
        if (error instanceof ResearchProjectScopeError) return fail(error.code);
        throw error;
      }
    } else if (anchors.some(anchor => anchor?.sourceId != null)) {
      return fail("invalid_input");
    }
    return { ...link, projectSourceId, libraryId, fileId, sourceId, physicalPage };
  }

  // Only an existing, readable card can supply a quotation. Re-resolve the project,
  // edition and excerpt for every approval and commit, including recovered proposals.
  private researchSources(principal:ResearchAgentPrincipal,run:AgentRunState,actor:AuthenticatedAccount,
    projectId:string,input:ManuscriptTextPatchInput) {
    const result = new Map<string,ResearchSource>();
    const ids = researchCardIds(input);
    if (!ids.length) return result;
    if (!usesV40Tools(run.envelope.registryVersion)) return fail("tool_not_allowed");
    if (this.graphAccess) {
      const model = this.graphAccess.selectedModel(run);
      if (!model || (model === "external" && run.envelope.workspace.navigation.researchProjectId !== projectId)) return fail("tool_not_allowed");
    }
    const {projects} = this.workspaceWrite!;
    const cards = new Map(projects.listEvidence(actor,projectId).map(card => [card.id,card]));
    const sources = new Map(projects.listSources(actor,projectId).map(source => [source.id,source]));
    for (const key of ids) {
      const card = cards.get(key);
      if (!card || card.projectId !== projectId || card.archivedAt) return fail("not_found_or_forbidden");
      const source = card.projectSourceId ? sources.get(card.projectSourceId) : undefined;
      if (card.projectSourceId && !source) return fail("not_found_or_forbidden");
      const locator = card.locator || card.mappedLocator || null;
      if (card.sourceStatus === "source_changed" || source?.sourceStatus === "source_changed") return fail("source_changed");
      if ((!card.physicalPage && !locator) || (!card.originalText.trim() && !card.translationText.trim())) return fail("context_unavailable");
      const link = this.workspaceFootnoteLink(principal,actor,projectId,{
        evidenceCardId:key,projectSourceId:card.projectSourceId,libraryId:card.libraryId,fileId:card.fileId,
        sourceId:card.sourceId,physicalPage:card.physicalPage,locator,citationLabel:null,
      },{cards,sources})!;
      let edition: SourceVersion | undefined;
      if (link.fileId) {
        if (!card.sourceId || !card.physicalPage || card.sourceStatus !== "current") return fail("not_found_or_forbidden");
        if (this.workspaceWrite!.deviceLinks && link.libraryId && link.sourceId) {
          const live = this.workspaceWrite!.resolveSource(principal,link.fileId,link.sourceId);
          this.scope.authorizeSourceForPrincipal(principal,run,live.source,link.libraryId);
          edition = live.source;
        }
      } else if (!source || source.kind !== "fileless_bibliography" || card.sourceStatus !== "fileless") {
        return fail("not_found_or_forbidden");
      }
      const title = source?.displayTitle || card.sourceTitle;
      if (!title) return fail("context_unavailable");
      const bib = source?.bibliography;
      const citationLabel = [title,source?.year,bib?.publisher,bib?.doi || bib?.url || bib?.isbn].filter(Boolean).join(" · ").slice(0,400).toWellFormed();
      // Keep machine identities and revisions in the approval digest, outside the printed citation.
      const citation = [citationLabel,link.physicalPage && "原件第 " + link.physicalPage + " 页",locator].filter(Boolean).join(" · ");
      const text = [citation,card.originalText && "原文  " + card.originalText,card.translationText && "译文  " + card.translationText]
        .filter(Boolean).join("\n");
      if (text.length > 20_000) return fail("invalid_input");
      result.set(key,{text,sourceLink:{...link,citationLabel},editionDigest:hash({
        edition:edition ?? null,cardRevision:card.revision,sourceId:link.sourceId,
      })});
    }
    return result;
  }

  private authorizeWorkspaceWrite(principal: ResearchAgentPrincipal, run: AgentRunState, input: ResearchWorkspaceWriteInput): Map<string,ResearchSource> | undefined {
    const scope = run.envelope.scope;
    if (!writingScope(scope, run.envelope.workspace, run.envelope.registryVersion)) return fail("tool_not_allowed");
    if (!this.workspaceWrite) return fail("capability_unavailable");
    const actor = this.actor(principal);
    try {
      if (input.workspaceWriteAction === "link_project_source") {
        if (scope.kind === "project" && scope.projectId !== input.projectId) return fail("tool_not_allowed");
        this.workspaceWrite.projects.getProject(actor, input.projectId);
        const holding = this.workspaceWrite.projects.resolveHolding(actor, input.libraryId, input.fileId, null, true);
        if (holding.status !== "current" || !holding.currentSourceId) return fail("not_found_or_forbidden");
        const live = this.workspaceWrite.resolveSource(principal, input.fileId, holding.currentSourceId);
        this.scope.authorizeSourceForPrincipal(principal, run, live.source, input.libraryId);
        return;
      }
      if (input.workspaceWriteAction === "create_evidence_card") {
        if (scope.kind === "project" && scope.projectId !== input.projectId) return fail("tool_not_allowed");
        this.workspaceWrite.projects.getProject(actor, input.projectId);
        for (const witness of [input, ...(input.comparisonWitnesses ?? [])]) {
          const origin = this.workspaceEvidenceOrigin(principal, actor, input.projectId, witness);
          if (this.workspaceWrite.deviceLinks && origin.fileId && origin.libraryId && origin.sourceId) {
            const live = this.workspaceWrite.resolveSource(principal,origin.fileId,origin.sourceId);
            this.scope.authorizeSourceForPrincipal(principal,run,live.source,origin.libraryId);
          }
        }
        return;
      }
      const ms = this.workspaceWrite.manuscripts.getManuscript(actor, input.manuscriptId);
      if (scope.kind === "project" && scope.projectId !== ms.projectId) return fail("tool_not_allowed");
      const project = this.workspaceWrite.projects.getProject(actor, ms.projectId);
      if (ms.archivedAt || project.archivedAt || project.status === "archived") return fail("not_found_or_forbidden");
      if (input.workspaceWriteAction === "insert_manuscript_footnote") {
        const link = this.workspaceFootnoteLink(principal, actor, ms.projectId, input.sourceLink);
        if (this.workspaceWrite.deviceLinks && link?.fileId && link.libraryId && link.sourceId) {
          const live = this.workspaceWrite.resolveSource(principal,link.fileId,link.sourceId);
          this.scope.authorizeSourceForPrincipal(principal,run,live.source,link.libraryId);
        }
      } else {
        return this.researchSources(principal,run,actor,ms.projectId,input);
      }
    } catch (error) {
      if (error instanceof ManuscriptError) return fail(error.code === "not_found" ? "not_found_or_forbidden" : error.code === "conflict" ? "version_conflict" : "invalid_input", error.reason);
      if (error instanceof MetadataError) return fail("not_found_or_forbidden");
      if (error instanceof ResearchProjectScopeError) return fail(error.code);
      throw error;
    }
  }
  private authorizeTarget(principal: ResearchAgentPrincipal, run: AgentRunState, input: Pick<OperationInput,"libraryId"|"target"> | OperationInput): Map<string,ResearchSource> | undefined {
    const typed = "operation" in input ? input : undefined;
    requireOperationScope(run, typed);
    if (typed && isWorkstationWrite(typed)) {
      this.workstationWrite(typed.workstationWriteAction).authorize(principal, run, typed.workstationWriteAction, typed.input);
      return;
    }
    if (typed && isWorkspaceWrite(typed)) {
      return this.authorizeWorkspaceWrite(principal, run, typed);
    }
    try {
      if (typed && isDesktopOcrCatalogue(run, typed)) {
        if (!this.scope.authorizeReaderPageForPrincipal) return fail("capability_unavailable");
        const page = this.scope.authorizeReaderPageForPrincipal(principal, run);
        if (page.libraryId === null || page.libraryId !== typed.libraryId || !sameResearchSource(page.source, typed.target)) return fail("tool_not_allowed");
        return;
      }
      if (input.libraryId === null) this.scope.authorizeAccountProjectSourceForPrincipal(principal,run,input.target);
      else this.scope.authorizeSourceForPrincipal(principal,run,input.target,input.libraryId);
    } catch (error) { if (error instanceof ResearchProjectScopeError) return fail(error.code); throw error; }
  }
  private wholeBookScope(run: AgentRunState, target: SourceVersion): boolean {
    return run.envelope.scope.kind !== "objects" || run.envelope.referents.some(ref => run.envelope.scope.kind === "objects" &&
      run.envelope.scope.objectIds.includes(ref.id) && ref.kind === "source" && sameResearchSource(ref.source,target));
  }
  private desktopOcrPlan(run: AgentRunState, input: DesktopOcrInput, supplemental?:DesktopOcrBook) {
    if (!desktopOcrScope(run.envelope.scope) || !this.wholeBookScope(run, input.target)) return fail("tool_not_allowed");
    const report = run.envelope.desktopOcr;
    const book = report?.books.find(item => item.resourceId === input.target.resourceId) ?? supplemental;
    if (book && (book.resourceId!==input.target.resourceId || book.sourceId!==input.target.sourceId ||
      book.libraryId!==input.libraryId)) return fail("source_changed");
    if (!report || !book || !(input.language === "auto" ? report.automaticLanguage : report.languages.includes(input.language))) {
      return fail("context_unavailable");
    }
    if (input.pages === null && book.snapshotId && book.pendingPageCount && book.scannedPages === book.pageCount) {
      return { instanceId: report.instanceId, pages: null, wholeBook: { snapshotId: book.snapshotId,
        pageCount: book.pageCount, pendingPageCount: book.pendingPageCount } };
    }
    const pages = input.pages ?? book.pendingPages;
    if (!pages.length || !pages.every(page => book.pendingPages.includes(page))) return fail("context_unavailable");
    return { instanceId: report.instanceId, pages };
  }
  private currentBookAuth(principal: ResearchAgentPrincipal, bookId: string): boolean {
    const book = this.database.prepare<[string,string],{auth_revision:number}>("SELECT auth_revision FROM personal_local_ocr_book_jobs WHERE id=? AND account_id=?")
      .get(bookId,principal.accountId);
    return book?.auth_revision === principal.authRevision;
  }
  /** Real version/device preconditions for native planning, never an approval or retry. */
  inspectBookResume(context: CoreExecutionContext, value: unknown) {
    const input = parseResearchBookResumeInspection(value);
    return this.store.inRunTransaction(context,run => {
      const principal = {accountId:context.authenticatedAccountId,authRevision:context.authRevision};
      this.actor(principal); this.authorizeTarget(principal,run,input);
      const {book,version} = this.bookSnapshot(principal,input.bookId);
      if (book.resourceId !== input.target.resourceId || book.sourceId !== input.target.sourceId) return fail("source_changed");
      const localDeviceIds = this.localOcr.devices(principal.accountId)
        .filter(device => device.online && device.transportFeatures.includes(LOCAL_OCR_BOOK_FEATURE)).map(device => device.id);
      const cloudDeviceIds = this.localOcr.cloudEngines(principal.accountId).map(engine => engine.deviceId);
      const availableDeviceIds = [...new Set([...localDeviceIds, ...cloudDeviceIds])].sort();
      if (localDeviceIds.length > LOCAL_OCR_LIMITS.maxDevicesPerAccount) return fail("budget_exhausted");
      return {observation:"core_book_resume_preconditions" as const,observedAt:this.now().toISOString(),target:input.target,
        bookId:book.id,expectedBookVersion:version,currentDeviceId:book.deviceId,availableDeviceIds,bookState:book.state,
        canProposeAtObservation:this.wholeBookScope(run,input.target) && this.currentBookAuth(principal,book.id) &&
          ["paused","failed"].includes(book.state) && Date.parse(book.expiresAt)>this.now().getTime() &&
          !["access_revoked","source_changed"].includes(book.errorCode ?? "") && availableDeviceIds.length>0};
    });
  }
  private pageScope(run: AgentRunState, target: SourceVersion, physicalPage: number): boolean {
    const scope = run.envelope.scope;
    if (scope.kind !== "objects") return true;
    return run.envelope.referents.some(ref => scope.objectIds.includes(ref.id) && (ref.kind === "source" ? sameResearchSource(ref.source, target)
      : ref.kind === "selection" && sameResearchSource(ref.selection.source, target) && ref.selection.physicalPage === physicalPage));
  }
  private pageDevices(accountId: string): string[] {
    return this.localOcr.devices(accountId).filter(device => device.online && device.capabilities.inputMimeTypes.includes("image/png")).map(device => device.id).sort();
  }
  /** Actual retained task state for one page; the observed newest task for that page is the only retry target. */
  private pageTask(principal: ResearchAgentPrincipal, input: { target: SourceVersion; taskId: string }) {
    const observed = this.localOcr.requestEvents(principal.accountId, input.taskId), latest = observed.events.at(-1);
    if (!latest || observed.events.some(event => event.resourceId !== input.target.resourceId || event.sourceId !== input.target.sourceId ||
      event.physicalPage !== latest.physicalPage)) return fail("source_changed");
    const newest = this.localOcr.discoverRequests(principal.accountId, input.target.resourceId, input.target.sourceId, [latest.physicalPage], 1).requests[0];
    return { latest, newestForPage: newest?.taskId === input.taskId,
      retryable: ["failed", "cancelled"].includes(latest.state) && latest.errorCode !== "source_changed" };
  }
  /** Real task/device preconditions for planning a page retry. No OCR or render starts. */
  inspectPageRetry(context: CoreExecutionContext, value: unknown) {
    const input = parseResearchPageRetryInspection(value);
    this.store.inRunTransaction(context, requireOperationScope);
    this.localOcr.sweep();
    return this.store.inRunTransaction(context,run => {
      const principal = {accountId:context.authenticatedAccountId,authRevision:context.authRevision};
      this.actor(principal); this.authorizeTarget(principal,run,input);
      try {
        const {latest,newestForPage,retryable} = this.pageTask(principal,input), availableDeviceIds = this.pageDevices(principal.accountId);
        if (availableDeviceIds.length > LOCAL_OCR_LIMITS.maxDevicesPerAccount) return fail("budget_exhausted");
        return {observation:"core_page_retry_preconditions" as const,observedAt:this.now().toISOString(),target:input.target,taskId:input.taskId,
          physicalPage:latest.physicalPage,expectedTaskSequence:latest.sequence,latestRecordedState:latest.state,errorCode:latest.errorCode,
          newestTaskForPage:newestForPage,availableDeviceIds,execution:"human_browser_render_after_confirmation" as const,
          canProposeAtObservation:retryable && newestForPage && availableDeviceIds.length > 0 && this.pageScope(run,input.target,latest.physicalPage)};
      } catch (error) { if (error instanceof LocalOcrError) return fail(error.code === "invalid_request" ? "invalid_input" : "not_found_or_forbidden"); throw error; }
    });
  }
  /** Places a reviewed change on the current draft. Other text may have changed meanwhile, by this run's confirmed writes or by the researcher.
   * Anything that touches the reviewed passage itself is a version conflict. */
  private carriedDraft<T extends DraftWriteInput>(principal: ResearchAgentPrincipal, run: AgentRunState, ms: ManuscriptDetailView, input: T, passage?: DraftPassage): T {
    if (ms.revision === input.expectedRevision) return input;
    if (!passage || ms.revision < input.expectedRevision) return fail("version_conflict");
    const own = new Set(this.database.prepare<[string, string, string], { revision: number }>(
      `SELECT json_extract(outcome_json,'$.researchWorkspace.manuscriptRevision') AS revision FROM research_agent_operation_receipts
        WHERE account_id=? AND run_id=? AND json_extract(outcome_json,'$.researchWorkspace.manuscriptId')=?`)
      .all(principal.accountId, run.envelope.runId, ms.id).map(row => row.revision));
    const onlyOwnWrites = Array.from({ length: ms.revision - input.expectedRevision }, (_, i) => input.expectedRevision + i + 1).every(revision => own.has(revision));
    if ("edits" in input) {
      if (!onlyOwnWrites || blocksDigest(ms) !== passage.blocksSha256) return fail("version_conflict");
      return { ...input, expectedRevision: ms.revision };
    }
    const index = ms.content.blocks.findIndex(block => block.id === passage.blockId), block = ms.content.blocks[index];
    // A replacement is guarded by its own quoted text. A note belongs to the sentence as it was reviewed.
    // Named words are looked up again when the note is written. Without them it belongs to the whole reviewed paragraph.
    if (!block || (input.workspaceWriteAction === "insert_manuscript_footnote" && input.afterText === undefined && !onlyOwnWrites && passageDigest(block) !== passage.textSha256)) return fail("version_conflict");
    return { ...input, expectedRevision: ms.revision, blockIndex: index + 1 };
  }
  private current(principal: ResearchAgentPrincipal, run: AgentRunState, input: OperationInput, expected: boolean, stored?: Partial<PrivateProposal>): OperationPreview {
    const desktopBook = stored?.desktopBook;
    const actor = this.actor(principal);
    const sources = this.authorizeTarget(principal,run,input);
    if (isWorkstationWrite(input)) {
      return { ...this.workstationWrite(input.workstationWriteAction).inspect(principal, run, input.workstationWriteAction, input.input), recordVersion: null };
    }
    if (isDesktopOcr(input)) {
      const { pages, wholeBook } = this.desktopOcrPlan(run, input, desktopBook);
      const domain = input.libraryId ? `library:${input.libraryId}` : `account:${principal.accountId}`;
      const file = this.persistence.repositories.files.findByDomainId(domain, input.target.resourceId);
      const title=this.cachedPdf && input.libraryId ? this.cachedPdf.title(principal.accountId,input.libraryId,input.target)
        : file?.mediaType === "application/pdf" ? file.displayName : null;
      if (!title) return fail("context_unavailable");
      return { before: asJson({ title }), after: asJson({ action: "recognize_on_device", language: input.language,
        pages, ...(wholeBook && { wholeBook }), retention: "device_only", cost: "free_local" }), recordVersion: null };
    }
    try {
      if (isWorkspaceWrite(input)) {
        if (!this.workspaceWrite) return fail("capability_unavailable");
        if (input.workspaceWriteAction === "link_project_source") {
          const project = this.workspaceWrite.projects.getProject(actor, input.projectId);
          const holding = this.workspaceWrite.projects.resolveHolding(actor, input.libraryId, input.fileId, null, true);
          if (!holding.currentSourceId) return fail("not_found_or_forbidden");
          const existingSources = this.workspaceWrite.projects.listSources(actor, input.projectId);
          if (existingSources.some(s => s.kind === "library_holding" && s.libraryId === input.libraryId && s.fileId === input.fileId)) {
            return fail("version_conflict");
          }
          return {
            before: asJson({
              projectId: project.id,
              projectTitle: project.title,
              sourceCount: project.sourceCount,
            }),
            after: asJson({
              action: "link_project_source",
              projectId: project.id,
              projectTitle: project.title,
              libraryId: input.libraryId,
              fileId: input.fileId,
              displayTitle: holding.displayTitle,
              sourceId: holding.currentSourceId,
              note: input.note,
            }),
            recordVersion: null,
          };
        }
        if (input.workspaceWriteAction === "create_evidence_card") {
          const project = this.workspaceWrite.projects.getProject(actor, input.projectId);
          const origin = this.workspaceEvidenceOrigin(principal, actor, input.projectId, input);
          const web = input.webReadId ? this.webQuote(principal,run,input) : undefined;
          const existing = web && this.workspaceWrite.projects.listSources(actor,input.projectId).find(source =>
            source.kind==="fileless_bibliography" && source.bibliography?.url===web.bibliography.url &&
            source.bibliography?.title===web.bibliography.title && source.note.endsWith("SHA-256 "+web.textSha256));
          const citation = web && {...web,existingId:existing?.id ?? null};
          const witnesses = input.comparisonWitnesses?.map(witness => {
            const holding = this.workspaceEvidenceOrigin(principal, actor, input.projectId, witness);
            return {
              sourceTitle: holding.fileName, artifactVersionId: holding.artifactVersionId, sourceId: holding.sourceId,
              physicalPage: witness.physicalPage, locator: witness.locator, originalText: witness.originalText,
            };
          });
          return {
            ...(citation && {web:citation}),
            before: asJson({
              projectId: project.id,
              projectTitle: project.title,
              evidenceCount: project.evidenceCount,
            }),
            after: asJson({
              action: "create_evidence_card",
              projectId: project.id,
              projectTitle: project.title,
              projectSourceId: input.projectSourceId,
              libraryId: origin.libraryId,
              fileId: origin.fileId,
              sourceId: origin.sourceId,
              artifactVersionId: origin.artifactVersionId,
              sourceTitle: web?.bibliography.title ?? origin.title,
              physicalPage: input.physicalPage,
              locator: web?.locator ?? input.locator,
              ...(citation && {web:citation}),
              evidenceKind: input.evidenceKind,
              originalText: input.originalText,
              translationText: input.translationText,
              analysisNote: input.analysisNote,
              ...(witnesses ? { sourceTitle: origin.fileName, comparisonWitnesses: witnesses } : {}),
            }),
            recordVersion: null,
          };
        }
        const ms = this.workspaceWrite.manuscripts.getManuscript(actor, input.manuscriptId);
        if (input.workspaceWriteAction === "patch_manuscript_text") {
          if ("edits" in input && !usesV46Tools(run.envelope.registryVersion) && input.edits.some(isReviewEdit)) return fail("tool_not_allowed");
          if ("edits" in input && !usesStructuredEdits(run.envelope.registryVersion)) return fail("tool_not_allowed");
          if ("edits" in input && !usesV40Tools(run.envelope.registryVersion) && input.edits.some(edit =>
            isNoteSizeEdit(edit) || (edit.op === "format" && (edit.target === "selection" || edit.target === "all" || edit.target === "blockquotes" ||
              edit.typography || edit.fontRules || edit.styleRole || edit.paragraphFormat ||
              (edit.align && typeof edit.target === "number" && ms.content.blocks[edit.target-1]?.type === "blockquote"))) ||
            (edit.op === "insert" && "text" in edit.block && (edit.block.paragraphFormat || edit.block.align)) ||
            edit.op === "research" || (edit.op === "insert" && edit.block.type === "research_table") ||
            edit.op === "figure" || (edit.op === "insert" && edit.block.type === "figure") ||
            ((edit.op === "move" || edit.op === "remove") && ms.content.blocks[edit.blockIndex - 1]?.type === "figure") ||
            edit.op === "toc" || (edit.op === "insert" && edit.block.type === "toc") ||
            ((edit.op === "move" || edit.op === "remove") && ms.content.blocks[edit.blockIndex - 1]?.type === "toc") ||
            edit.op === "section" || (edit.op === "insert" && edit.block.type === "page_break" && edit.block.section) ||
            (edit.op === "page" && (edit.settings.academicStyles || edit.settings.runningContent || edit.settings.columns || edit.settings.lineGridPitch !== undefined || typeof edit.settings.pageSize === "object")))) return fail("tool_not_allowed");
          if (expected && stored?.proposal && ms.revision !== input.expectedRevision) {
            manuscriptPatch(ms, this.carriedDraft(principal, run, ms, input, stored.passage), this.workspaceWrite.manuscripts.reviewLogin(actor), sources ?? new Map());
            return { before: stored.proposal.before, recordVersion: null, after: asJson({ ...(stored.proposal.after as Record<string, Json>), ...(sources?.size && {
              researchEvidence:Array.from(sources,([evidenceId,note]) => ({evidenceId,text:note.text,...(note.editionDigest && {editionDigest:note.editionDigest})})) }) }) };
          }
          const result = manuscriptPatch(ms, input,this.workspaceWrite.manuscripts.reviewLogin(actor),sources ?? new Map());
          if ("edits" in input) {
            const anchor = { manuscriptId: ms.id, manuscriptTitle: ms.title, revision: ms.revision };
            // Include previous custom text only for the running lines this proposal replaces or resets.
            const { runningContent, ...pageSettings } = ms.content.pageSettings;
            if (runningContent) {
              const touched = new Set(input.edits.flatMap(edit => {
                if (edit.op !== "page" || !edit.settings.runningContent) return [];
                const keys = Object.keys(edit.settings.runningContent);
                return keys.length ? keys : Object.keys(runningContent);
              }));
              const prior = Object.entries(runningContent).filter(([key]) => touched.has(key));
              if (prior.length) Object.assign(pageSettings, {runningContent:Object.fromEntries(prior)});
            }
            const tablesOfContents: Record<number, ManuscriptTocSettings> = {};
            const sectionBreaks: Record<number,string> = {};
            for (const edit of input.edits) {
              if (edit.op !== "move" && edit.op !== "remove" && edit.op !== "section" && edit.op !== "toc") continue;
              const original = ms.content.blocks[edit.blockIndex - 1];
              if (original?.type === "toc") {
                const { minLevel, maxLevel, pageNumbers, hyperlinks } = original;
                tablesOfContents[edit.blockIndex] = { minLevel, maxLevel, pageNumbers, hyperlinks };
              }
              if (original?.type === "page_break" && original.section) sectionBreaks[edit.blockIndex] = original.section.kind;
            }
            const requested = new Set(input.edits.flatMap(edit => edit.op === "note" || edit.op === "remove_note" ? [edit.noteId] : []));
            const texts = new Set(input.edits.flatMap(edit => edit.op === "note_text" ? [edit.noteId] : []));
            const notes = Array.from(notePreviews(ms.content.blocks,requested,texts),item=>item.preview);
            return {
              before: asJson({ ...anchor, pageSettings, blockCount: ms.content.blocks.length, notes,
                ...(Object.keys(tablesOfContents).length && {tablesOfContents}),
                ...(Object.keys(sectionBreaks).length && {sectionBreaks}) }),
              after: asJson({ ...anchor, action: "patch_manuscript_text", edits: input.edits,
                ...(result.wordReviewChange && {wordReviewChange:result.wordReviewChange}),
                ...(result.researchChanges && {researchChanges:result.researchChanges,
                  researchEvidence:Array.from(sources ?? [],([evidenceId,note]) => ({evidenceId,text:note.text,...(note.editionDigest && {editionDigest:note.editionDigest})}))}),
                ...(result.referenceChanges && {referenceChanges:result.referenceChanges}),
                ...(result.figureChanges && {figureChanges:result.figureChanges}),
                ...(result.removals && {removals:result.removals}),
                ...(result.noteSizeChanges && {noteSizeChanges:result.noteSizeChanges}), blockCount: result.content.blocks.length, contentSha256: result.digest }),
              recordVersion: null,
            };
          }
          const anchor = { manuscriptTitle: ms.title, blockIndex: input.blockIndex, revision: ms.revision };
          return {
            before: asJson({ ...anchor, text: input.expectedText }),
            after: asJson({ ...anchor, action: "patch_manuscript_text", text: input.replacementText }),
            recordVersion: null,
          };
        }
        const carried = expected && ms.revision !== input.expectedRevision ? this.carriedDraft(principal, run, ms, input, stored?.passage) : null;
        const targetBlock = ms.content.blocks[(carried ?? input).blockIndex - 1];
        if (!targetBlock) return fail("invalid_input", "block_not_found");
        placeManuscriptNote(targetBlock, { type: "footnote", id: "preview", text: input.text }, input.afterText);
        const sourceLink = this.workspaceFootnoteLink(principal, actor, ms.projectId, input.sourceLink);
        const edition = this.workspaceWrite.deviceLinks && sourceLink?.libraryId && sourceLink.fileId && sourceLink.sourceId
          ? this.workspaceWrite.resolveSource(principal,sourceLink.fileId,sourceLink.sourceId).source : null;
        if (carried && stored?.proposal) return { before: stored.proposal.before, recordVersion: null, after: asJson({ ...(stored.proposal.after as Record<string, Json>),
          sourceLink, ...(edition && { artifactId:edition.artifactId, artifactVersionId:edition.artifactVersionId }) }) };
        const words = manuscriptBlockRuns(targetBlock).map(node => (node.type === "text" ? node.text : `[注]`)).join("");
        const at = input.afterText === undefined ? 0 : Math.max(0, words.indexOf(withoutNoteMarks(input.afterText)) - 80);
        const blockPreview = ((at ? "…" : "") + words.slice(at, at + 240)).toWellFormed();
        return {
          before: asJson({
            manuscriptId: ms.id,
            manuscriptTitle: ms.title,
            revision: ms.revision,
            footnoteCount: ms.footnoteCount,
            blockIndex: input.blockIndex,
            blockType: targetBlock.type,
            blockPreview,
          }),
          after: asJson({
            action: "insert_manuscript_footnote",
            manuscriptId: ms.id,
            manuscriptTitle: ms.title,
            expectedRevision: ms.revision,
            blockIndex: input.blockIndex,
            ...(input.afterText !== undefined && { afterText: withoutNoteMarks(input.afterText) }),
            footnoteText: input.text,
            sourceLink,
            ...(edition && { artifactId:edition.artifactId, artifactVersionId:edition.artifactVersionId }),
            changeSummary: input.changeSummary || "AI 助手插入核验脚注",
          }),
          recordVersion: null,
        };
      }
      if (input.operation === "catalogue_patch") {
        const details = this.catalogueDetails(actor,input);
        if (!details.canEditMetadata) return fail("not_found_or_forbidden");
        if (expected && details.metadataVersion !== input.expectedRecordVersion) return fail("version_conflict");
        const before = this.metadataInput(details);
        const emptyBase = { alternativeTitles: [], identifiers: [], typeFields: {}, authorityLinks: [] };
        const {bibliography, ...patch} = input.patch as Record<string, Json>;
        if (bibliography !== undefined && patch.typeFields && typeof patch.typeFields === "object" && !Array.isArray(patch.typeFields))
          patch.typeFields = {...before?.typeFields, ...patch.typeFields};
        const after = normalizeMetadataInput({ ...(before ?? emptyBase), ...patch });
        if (bibliography !== undefined) {
          assertReviewedMetadata(details, after);
          const profile = profilePreview(details, bibliography, after);
          return { before: asJson({ ...before, bibliography:profile.before }), after: asJson({ ...after, bibliography:profile.after, ...(profile.containerTitle ? {containerTitle:profile.containerTitle} : {}) }),
            recordVersion:details.metadataVersion };
        }
        assertClearedTypeFields(details, after);
        if (before && before.materialType !== after.materialType && Object.keys(before.typeFields).length) return fail("version_conflict");
        if (!this.deviceCatalogue) {
          const library = this.persistence.repositories.libraries.findById(input.libraryId)!;
          for (const link of after.authorityLinks) {
            const authority = this.persistence.repositories.metadata.findAuthority(library.ownerDomainId, link.authorityId);
            if (!authority || !AUTHORITY_ROLES_BY_TYPE[authority.type].includes(link.role)) return fail("not_found_or_forbidden");
          }
        }
        return { before: asJson(before), after: asJson(after), recordVersion: details.metadataVersion };
      }
      if (isCloudOcrStart(input)) {
        if (!this.wholeBookScope(run, input.target)) return fail("tool_not_allowed");
        const estimate = this.localOcr.estimateCloudBook(principal.accountId, {
          resourceId: input.target.resourceId,
          sourceId: input.target.sourceId,
          pageCount: input.pageCount,
          deviceId: input.deviceId,
          purpose: input.purpose,
        });
        if (!estimate.eligible) {
          const reason = estimate.ineligibleReason;
          if (reason === "no_cloud_ocr_provider" || reason === "storage_unavailable") return fail("capability_unavailable");
          if (reason === "file_too_large" || reason === "page_limit_exceeded" || reason === "quota_exceeded") return fail("budget_exhausted");
          if (reason === "already_complete" || reason === "account_busy") return fail("version_conflict");
          return fail("invalid_input");
        }
        const title = this.ocrSourceTitle(principal, input) ?? input.target.resourceId;
        return {
          before: asJson({
            title,
            pageCount: input.pageCount,
            fileSizeBytes: estimate.fileSizeBytes,
            alreadySavedPrivateOcrPages: estimate.alreadySavedPrivateOcrPagesCount,
            missingPrivateOcrPages: estimate.missingPrivateOcrPagesCount,
          }),
          after: asJson({
            action: "start_cloud_ocr",
            engine: "deepseek_ocr",
            deviceId: input.deviceId,
            providerName: estimate.selectedEngine!.providerName,
            endpointOrigin: estimate.selectedEngine!.endpointOrigin,
            purpose: estimate.purpose,
            pageCount: input.pageCount,
            pagesToBill: estimate.pagesToBill,
            estimatedCostCny: estimate.estimatedCostCny,
            estimatedCostUsd: estimate.estimatedCostUsd,
            privacyDisclosure: "PDF content will be sent to your configured DeepSeek OCR endpoint; results are saved privately to your account.",
          }),
          recordVersion: null,
        };
      }
      if (isOcrBookControl(input)) {
        const { book, version } = this.bookSnapshot(principal, input.bookId);
        if (book.resourceId !== input.target.resourceId || book.sourceId !== input.target.sourceId) return fail("source_changed");
        if (!this.currentBookAuth(principal, book.id)) return fail("not_found_or_forbidden");
        if (!this.wholeBookScope(run, input.target)) return fail("tool_not_allowed");
        if (version !== input.expectedBookVersion) return fail("version_conflict");
        if (input.bookControlAction === "pause" && !["queued", "running"].includes(book.state)) return fail("version_conflict");
        if (input.bookControlAction === "cancel" && ["succeeded", "cancelled"].includes(book.state)) return fail("version_conflict");
        return {
          before: asJson({
            bookId: book.id,
            state: book.state,
            pageCount: book.pageCount,
            savedPhysicalPages: book.savedPhysicalPages.length,
            version,
          }),
          after: asJson({
            action: input.bookControlAction === "pause" ? "pause_ocr_book" : "cancel_ocr_book",
            bookId: book.id,
            expectedBookVersion: version,
          }),
          recordVersion: null,
        };
      }
      if (isPageRetry(input)) {
        const { latest, newestForPage, retryable } = this.pageTask(principal, input);
        if (latest.physicalPage !== input.physicalPage) return fail("source_changed");
        if (latest.sequence !== input.expectedTaskSequence || !retryable || !newestForPage) return fail("version_conflict");
        if (!this.pageDevices(principal.accountId).includes(input.deviceId)) return fail("context_unavailable");
        if (!this.pageScope(run, input.target, input.physicalPage)) return fail("tool_not_allowed");
        return { before: asJson({ taskId: input.taskId, physicalPage: input.physicalPage, latestSequence: latest.sequence, latestRecordedState: latest.state,
          errorCode: latest.errorCode, attemptId: latest.attemptId }), after: asJson({ action: "retry_page_with_client_render", physicalPage: input.physicalPage,
          deviceId: input.deviceId, renderedBy: "human_browser" }), recordVersion: null };
      }
      if (input.operation === "ocr_retry") {
        const { book, version } = this.bookSnapshot(principal, input.bookId);
        if (book.resourceId !== input.target.resourceId || book.sourceId !== input.target.sourceId) return fail("source_changed");
        if (!this.currentBookAuth(principal,book.id)) return fail("not_found_or_forbidden");
        if (version !== input.expectedBookVersion || !["paused", "failed"].includes(book.state)) return fail("version_conflict");
        if (Date.parse(book.expiresAt) <= this.now().getTime() || ["access_revoked", "source_changed"].includes(book.errorCode ?? "")) return fail("not_found_or_forbidden");
        if (!this.wholeBookScope(run,input.target)) return fail("tool_not_allowed");
        const before = asJson({ bookId: book.id, state: book.state, errorCode: book.errorCode, savedPhysicalPages: book.savedPhysicalPages,
          pageCount: book.pageCount, version });
        const target = { bookId: book.id, deviceId: input.deviceId, expectedBookVersion: version };
        if (isCloudOcrVirtualDeviceId(input.deviceId)) {
          const estimate = this.localOcr.estimateCloudBookResume(principal.accountId, book.id, input.deviceId);
          if (!estimate.eligible || !estimate.selectedEngine || !estimate.providerBinding || estimate.pagesToBill === null
            || estimate.estimatedCostCny === null || estimate.estimatedCostUsd === null) return fail("context_unavailable");
          return { before, after: asJson({
            action: "resume_cloud_book", ...target, wholePdf: true, pageCount: book.pageCount, pagesToBill: estimate.pagesToBill,
            providerName: estimate.selectedEngine.providerName, endpointOrigin: estimate.selectedEngine.endpointOrigin,
            purpose: estimate.purpose, estimatedCostCny: estimate.estimatedCostCny, estimatedCostUsd: estimate.estimatedCostUsd,
          }), recordVersion: null, cloudResumeBinding: estimate.providerBinding };
        }
        const device = this.localOcr.devices(principal.accountId).find(candidate => candidate.id === input.deviceId);
        if (!device || !device.online || !device.transportFeatures.includes(LOCAL_OCR_BOOK_FEATURE)) return fail("context_unavailable");
        return { before, after: asJson({ action: "resume_existing_book", ...target }), recordVersion: null };
      }
      const result = this.localOcr.result(principal.accountId, input.resultId);
      if (result.resourceId !== input.target.resourceId || result.sourceId !== input.target.sourceId || result.physicalPage !== input.physicalPage) return fail("source_changed");
      if (expected && result.revision !== input.resultRevision) return fail("version_conflict");
      const beforeText = result.correctedText !== null ? result.correctedText : result.machine.text;
      if (beforeText === null) return fail("context_unavailable");
      if (expected && run.envelope.scope.kind === "objects") {
        const refs = run.envelope.referents.filter(ref => run.envelope.scope.kind === "objects" && run.envelope.scope.objectIds.includes(ref.id));
        const whole = refs.some(ref => ref.kind === "source" && sameResearchSource(ref.source, input.target));
        if (!whole && !refs.some(ref => {
          if (ref.kind !== "selection" || !sameResearchSource(ref.selection.source, input.target) || ref.selection.physicalPage !== input.physicalPage ||
            ref.selection.textRevision !== `private_ocr:${input.resultId}:${input.resultRevision}`) return false;
          const { start, end } = ref.selection;
          if (start < 0 || end > beforeText.length || end <= start ||
            (start > 0 && /[\uD800-\uDBFF]/u.test(beforeText[start - 1]!) && /[\uDC00-\uDFFF]/u.test(beforeText[start]!)) ||
            (end < beforeText.length && /[\uD800-\uDBFF]/u.test(beforeText[end - 1]!) && /[\uDC00-\uDFFF]/u.test(beforeText[end]!))) return false;
          return input.correctedText.length >= start + beforeText.length - end && input.correctedText.startsWith(beforeText.slice(0, start)) && input.correctedText.endsWith(beforeText.slice(end));
        })) return fail("tool_not_allowed");
      }
      return { before: asJson({ physicalPage: input.physicalPage, kind: result.correctedText !== null ? "corrected" : "machine", text: beforeText }),
        after: asJson({ physicalPage: input.physicalPage, kind: "corrected", text: input.correctedText }), recordVersion: null };
    } catch (error) {
      if (error instanceof ManuscriptError) return fail(error.code === "conflict" ? "version_conflict" : error.code === "invalid_input" ? "invalid_input" : "not_found_or_forbidden", error.reason);
      if (error instanceof MetadataError) return fail(error.code === "concurrent_change" ? "version_conflict" : error.code === "invalid_input" ? "invalid_input" : "not_found_or_forbidden");
      if (error instanceof LocalOcrError) return fail(error.code === "concurrent_change" ? "version_conflict" : "not_found_or_forbidden");
      throw error;
    }
  }
  // The model supplies only a target and optional page subset. Fetch missing gaps
  // outside the transaction while the exact PDF grant is active. Only the signed
  // proposal keeps this supplemental snapshot, never a mutable run-wide override.
  async previewWithDeviceProgress(context:CoreExecutionContext, request:unknown):Promise<ProposedChange> {
    const input=parse(request);
    if (!isDesktopOcr(input)) return this.preview(context,input);
    const existing=this.findPreview(context,input);
    if (existing) return existing;
    const report=this.store.inRunTransaction(context,run=>{
      this.authorizeTarget({accountId:context.authenticatedAccountId,authRevision:context.authRevision},run,input);
      if (!desktopOcrScope(run.envelope.scope) || !this.wholeBookScope(run,input.target)) return fail("tool_not_allowed");
      return run.envelope.desktopOcr;
    });
    if (!report || !input.libraryId || !this.cachedPdf || !this.readDesktopOcr ||
      report.books.some(book=>book.resourceId===input.target.resourceId)) return this.preview(context,input);
    const books=await this.readDesktopOcr(context.authenticatedAccountId,report.instanceId,[input.target.resourceId]);
    context.signal.throwIfAborted();
    if (books.length!==1) return fail("context_unavailable");
    return this.preparePreview(context,input,books[0]);
  }
  preview(context: CoreExecutionContext, request: unknown): ProposedChange {
    return this.preparePreview(context,request);
  }
  private preparePreview(context:CoreExecutionContext,request:unknown,desktopBook?:DesktopOcrBook):ProposedChange {
    const input = parse(request), requestDigest = hash(input), principal = { accountId: context.authenticatedAccountId, authRevision: context.authRevision };
    if (isPageRetry(input)) {
      this.store.inRunTransaction(context, requireOperationScope);
      this.localOcr.sweep();
    }
    return this.store.inRunTransaction(context, run => {
      // Core owns the comment identity and timestamp. Freeze them in the private proposal
      // after hashing the caller's input so approval, retries and commit rebuild the same document.
      if (isWorkspaceWrite(input) && "edits" in input && input.edits.some(e=>e.op==="comment" || e.op==="reply")) {
        input.reviewStamp={id:randomUUID(),...wordReviewTime(this.now())};
      }
      let current = this.current(principal, run, input, true, desktopBook ? { desktopBook } : undefined);
      // Keep the caller digest for retries. Only prepare the private copy before signing the preview.
      let restored = false;
      this.verifyEvidence(context, run, input, false, (witness, quote) => {
        if (!usesV40Tools(run.envelope.registryVersion) || witness.originalText === quote) return;
        const limit = isWorkspaceWrite(input) && input.workspaceWriteAction === "create_evidence_card" && input.comparisonWitnesses ? 4000 : 40_000;
        witness.originalText = boundedText(quote, limit);
        restored = true;
      });
      if (restored) current = this.current(principal, run, input, true);
      const previous = this.database.prepare<[string, string], ProposalRow>("SELECT * FROM research_agent_proposals WHERE run_id=? AND tool_call_id=?").get(context.runId, context.toolCallId);
      if (previous) { if (previous.request_digest !== requestDigest) return fail("idempotency_conflict"); return (JSON.parse(previous.body_json) as PrivateProposal).proposal; }
      const count = this.database.prepare<[string], { n: number }>("SELECT count(*) AS n FROM research_agent_proposals WHERE run_id=?").get(context.runId)!.n;
      if (count >= Math.min(RESEARCH_OPERATION_LIMITS.proposalsPerRun, run.envelope.budget.maxToolCalls)) return fail("budget_exhausted");
      // The run continues with the decisions already waiting. More can be prepared afterwards.
      if (run.pendingApprovalIds.length >= 64) return fail("approval_required");
      const expiresAt = new Date(Math.min(this.now().getTime() + RESEARCH_OPERATION_LIMITS.lifetimeMs, runDeadlineTime(run.envelope.budget))).toISOString();
      const proposal: ProposedChange = { id: this.newId(), accountId: principal.accountId, runId: context.runId, toolCallId: context.toolCallId,
        operation: input.operation, target: input.target, expectedRecordVersion: current.recordVersion,
        expectedPrivateOcrResult: input.operation === "ocr_correction" ? { id: input.resultId, revision: input.resultRevision } : null,
        before: current.before, after: current.after, evidenceReceiptIds: input.evidenceReceiptIds, digest: "", expiresAt };
      const binding = desktopBook ? {desktopBook} : current.cloudResumeBinding ? { cloudResumeBinding: current.cloudResumeBinding }
        : isDraftWrite(input) ? { passage: draftPassage(this.workspaceWrite!.manuscripts.getManuscript(this.actor(principal), input.manuscriptId), input) } : {};
      proposal.digest = hash({ ...proposal, libraryId: input.libraryId, ...binding });
      const approvalId = this.newId(), now = this.now().toISOString();
      this.database.prepare("INSERT INTO research_agent_proposals VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(proposal.id, principal.accountId, context.runId,
        context.toolCallId, principal.authRevision, input.operation, requestDigest, proposal.digest, canonical({ proposal, input, ...binding }), expiresAt, now);
      this.database.prepare("INSERT INTO research_agent_human_approvals VALUES(?,?,?,?,?,?,'pending',NULL,NULL,?,NULL)").run(approvalId, proposal.id, principal.accountId,
        context.runId, principal.authRevision, proposal.digest, expiresAt);
      this.updateRunLists(context.runId, principal.accountId, [...run.pendingApprovalIds, approvalId], run.completedOperationReceiptIds);
      this.event(context.runId, principal.accountId, proposal.id, approvalId, "pending");
      return proposal;
    });
  }
  getPreview(principal: ResearchAgentPrincipal, proposalId: string): ProposedChange {
    return this.persistence.runInTransaction(() => {
      const row = this.proposal(principal, proposalId), body = JSON.parse(row.body_json) as PrivateProposal;
      this.authorizeCached(principal, this.store.load(principal, row.run_id), body.input);
      return body.proposal;
    });
  }
  /** Recover a proposal after a lost tool completion without creating a new one. */
  findPreview(context: CoreExecutionContext, request?: unknown): ProposedChange | null {
    const requestDigest = request === undefined ? null : hash(parse(request));
    return this.store.inRunTransaction(context, run => {
      requireOperationScope(run);
      const row = this.database.prepare<[string, string, string], ProposalRow>("SELECT * FROM research_agent_proposals WHERE account_id=? AND run_id=? AND tool_call_id=?")
        .get(context.authenticatedAccountId, context.runId, context.toolCallId);
      if (!row) return null;
      if (requestDigest !== null && row.request_digest !== requestDigest) return fail("idempotency_conflict");
      const body = JSON.parse(row.body_json) as PrivateProposal;
      this.authorizeCached({ accountId: context.authenticatedAccountId, authRevision: context.authRevision }, run, body.input);
      return body.proposal;
    });
  }
  /** Permit replay only across a continuous chain of this run's approved review writes. */
  approvedReviewTransition(context:CoreExecutionContext, previous:Json|undefined, current:Json|undefined):boolean {
    if (typeof previous !== "string" || typeof current !== "string" || previous===current) return false;
    return this.store.inRunTransaction(context,run=>{
      const rows=this.database.prepare<[number,string,string,...string[]],{id:string;before:string;after:string}>(`
        SELECT r.id, json_extract(p.body_json,'$.proposal.before.reviewDigest') AS before,
          json_extract(r.outcome_json,'$.workstationWrite.result.reviewDigest') AS after
        FROM research_agent_operation_receipts r JOIN research_agent_human_approvals a
          ON a.id=r.approval_id AND a.account_id=r.account_id AND a.run_id=r.run_id AND a.proposal_id=r.proposal_id
          AND a.operation_key=r.operation_key AND a.proposal_digest=r.proposal_digest AND a.state='consumed'
        JOIN research_agent_proposals p ON p.id=r.proposal_id AND p.run_id=r.run_id AND p.account_id=r.account_id
          AND p.digest=r.proposal_digest AND p.auth_revision=?
        WHERE r.account_id=? AND r.run_id=? AND json_extract(r.outcome_json,'$.workstationWrite.action')
          IN (${Array.from(SHARED_REVIEW_WRITES,()=>"?").join(",")})`).all(context.authRevision,context.authenticatedAccountId,context.runId,...SHARED_REVIEW_WRITES);
      const changes=new Map(rows.map(row=>[row.id,row]));
      let digest=previous;
      for (const id of run.completedOperationReceiptIds) {
        const change=changes.get(id);
        if (change && change.before===digest) digest=change.after;
      }
      return digest===current;
    });
  }

  /** Comparison only. Match live links to the exact write the user saw and approved. */
  approvedGraphAdditions(context:CoreExecutionContext, edges:readonly import("../research/scholarly-knowledge-service.js").ScholarlyLinkRecord[]) {
    return this.store.inRunTransaction(context,run=>{
      const matched=new Set<string>();
      if (!run.completedOperationReceiptIds.length || !usesV40Tools(run.envelope.registryVersion)) return matched;
      const additions=new Map(edges.map(edge=>[edge.id,edge]));
      const rows=this.database.prepare<[number,string,string],{id:string;link:string;fields:string}>(`
        SELECT r.id, json_extract(r.outcome_json,'$.workstationWrite.result.entityId') link,
          json_extract(p.body_json,'$.proposal.after.input') fields
        FROM research_agent_operation_receipts r JOIN research_agent_human_approvals a
          ON a.id=r.approval_id AND a.account_id=r.account_id AND a.run_id=r.run_id AND a.proposal_id=r.proposal_id
          AND a.operation_key=r.operation_key AND a.proposal_digest=r.proposal_digest AND a.state='consumed'
        JOIN research_agent_proposals p ON p.id=r.proposal_id AND p.run_id=r.run_id AND p.account_id=r.account_id
          AND p.digest=r.proposal_digest AND p.auth_revision=?
        WHERE r.account_id=? AND r.run_id=? AND json_extract(r.outcome_json,'$.workstationWrite.action')='create_scholarly_link'
          AND json_extract(p.body_json,'$.proposal.after.toolName')='create_scholarly_link'`)
        .all(context.authRevision,context.authenticatedAccountId,context.runId);
      for (const row of rows) {
        const edge=additions.get(row.link);
        if (!edge || !run.completedOperationReceiptIds.includes(row.id) || !row.fields) continue;
        const approved=JSON.parse(row.fields) as Record<string,string>;
        if (edge.projectId===(approved.projectId ?? null) && edge.fromKind===approved.fromKind && edge.toKind===approved.toKind &&
            edge.fromId===approved.fromId?.trim() && edge.toId===approved.toId?.trim() && edge.linkType===(approved.linkType ?? "relates") &&
            edge.label===(approved.label ?? "").trim().slice(0,240) && edge.excerpt===(approved.excerpt ?? "").trim().slice(0,2000))
          matched.add(edge.id);
      }
      return matched;
    });
  }

  /** Historical private receipt read: fresh authentication does not reopen a run. */
  getReceipt(principal: ResearchAgentPrincipal, runId: string, receiptId: string): ResearchOperationReceipt | null {
    id(runId); id(receiptId);
    return this.persistence.runInTransaction(() => {
      const run = this.store.load(principal, runId);
      requireOperationScope(run);
      const receipt = this.database.prepare<[string, string, string], ReceiptRow>("SELECT * FROM research_agent_operation_receipts WHERE id=? AND account_id=? AND run_id=?")
        .get(receiptId, principal.accountId, runId);
      if (!receipt) return null;
      const body = JSON.parse(this.proposal(principal, receipt.proposal_id).body_json) as PrivateProposal;
      this.authorizeCached(principal, run, body.input);
      return this.receipt(receipt);
    });
  }
  /** Receipt-only recovery. Missing evidence of completion never dispatches a write. */
  findCommitted(context: CoreExecutionContext, proposalId: string, approvalId: string, operationKey: string): ResearchOperationReceipt | null {
    id(proposalId); id(approvalId); id(operationKey);
    return this.store.inRunTransaction(context, run => {
      requireOperationScope(run);
      const principal = { accountId: context.authenticatedAccountId, authRevision: context.authRevision };
      const receipt = this.database.prepare<[string, string], ReceiptRow>("SELECT * FROM research_agent_operation_receipts WHERE account_id=? AND operation_key=?")
        .get(principal.accountId, operationKey);
      if (!receipt) return null;
      const proposal = this.proposal(principal, proposalId);
      if (proposal.run_id !== context.runId || proposal.auth_revision !== context.authRevision || receipt.run_id !== context.runId ||
        receipt.proposal_id !== proposalId || receipt.approval_id !== approvalId || receipt.proposal_digest !== proposal.digest) return fail("idempotency_conflict");
      this.authorizeCached(principal, run, (JSON.parse(proposal.body_json) as PrivateProposal).input);
      return this.receipt(receipt);
    });
  }
  /** Runtime resume reads an actual human grant; it never creates one. The
   * caller supplies only a pending ID from Core run state, not grant JSON. */
  async approvalsForResume(context: CoreExecutionContext, pending: readonly string[]) {
    const principal = {accountId:context.authenticatedAccountId,authRevision:context.authRevision};
    const read = async () => {
      if (!this.deviceCatalogue && !this.deviceReview && !this.cachedPdf && !this.graphAccess && !this.workspaceWrite?.deviceLinks) return pending.map(id => this.approvedForResume(context,id));
      const approvals: Array<HumanApproval|null> = [];
      for (const id of pending) {
        const row = this.database.prepare<[string,string,string],{proposal_id:string}>(
          "SELECT proposal_id FROM research_agent_human_approvals WHERE id=? AND account_id=? AND run_id=?").get(id,principal.accountId,context.runId);
        if (!row) return fail("approval_mismatch");
        approvals.push(await this.withProposalSource(principal,row.proposal_id,()=>this.approvedForResume(context,id)));
      }
      return approvals;
    };
    return this.withResumeSources ? this.withResumeSources(context,read) : read();
  }
  approvedForResume(context: CoreExecutionContext, approvalId: string): HumanApproval | null {
    id(approvalId);
    return this.store.inRunTransaction(context, run => {
      requireOperationScope(run);
      const principal = { accountId: context.authenticatedAccountId, authRevision: context.authRevision };
      if (!run.pendingApprovalIds.includes(approvalId)) return fail("approval_mismatch");
      const approval = this.database.prepare<[string,string,string],ApprovalRow>(
        "SELECT * FROM research_agent_human_approvals WHERE id=? AND account_id=? AND run_id=?").get(approvalId,principal.accountId,context.runId);
      if (!approval) return fail("not_found_or_forbidden");
      const row = this.proposal(principal,approval.proposal_id), body = JSON.parse(row.body_json) as PrivateProposal;
      if (row.run_id !== context.runId || row.auth_revision !== principal.authRevision || approval.auth_revision !== principal.authRevision ||
        approval.proposal_digest !== row.digest) return fail("approval_mismatch");
      const clientExecution = isDesktopOcr(body.input) || isDesktopOcrCatalogue(run, body.input)
        || (usesV40Tools(run.envelope.registryVersion) && isPageRetry(body.input));
      if (approval.state === "approved" && this.dispatched(approval.id)) {
        this.authorizeCached(principal,run,body.input);
        return clientExecution ? null : this.publicApproval(approval,row.tool_call_id);
      }
      if (approval.state === "approved" && (isDesktopOcr(body.input) || (clientExecution && isPageRetry(body.input)))) {
        this.authorizeCached(principal,run,body.input);
        return null;
      }
      if (Date.parse(row.expires_at) <= this.now().getTime() || Date.parse(approval.expires_at) <= this.now().getTime()) return fail("approval_expired");
      verifyReviewedPreview(this.current(principal,run,body.input,true,body), body, !!this.workspaceWrite?.deviceLinks);
      this.verifyEvidence(context,run,body.input,false);
      if (approval.state !== "approved") return null;
      if (clientExecution) return null;
      return this.publicApproval(approval,row.tool_call_id);
    });
  }
  /** Closes a change that Core refused before writing, so that one outdated change does not end the run. Returns null while the person can
   * still decide, and undefined when this path does not own the change and the refusal stands. */
  withdrawUnapplied(context: CoreExecutionContext, approvalId: string, reason: AgentErrorCode): { action: string; proposalId: string } | null | undefined {
    id(approvalId);
    if (!UNAPPLIED.has(reason)) return undefined;
    return this.store.inRunTransaction(context, run => {
      const principal = { accountId: context.authenticatedAccountId, authRevision: context.authRevision };
      const approval = this.database.prepare<[string,string,string],ApprovalRow>(
        "SELECT * FROM research_agent_human_approvals WHERE id=? AND account_id=? AND run_id=?").get(approvalId, principal.accountId, context.runId);
      if (!approval || !run.pendingApprovalIds.includes(approvalId) || !["pending","approved"].includes(approval.state) || this.dispatched(approvalId)) return undefined;
      const row = this.proposal(principal, approval.proposal_id), { input } = JSON.parse(row.body_json) as PrivateProposal;
      // A native page task or its catalogue entry is settled by the desktop client.
      if (isDesktopOcr(input) || isDesktopOcrCatalogue(run, input) || isPageRetry(input)) return undefined;
      if (approval.state === "pending" && !OUTDATED.has(reason)) return null;
      this.database.prepare("UPDATE research_agent_human_approvals SET state='revoked' WHERE id=?").run(approvalId);
      this.updateRunLists(context.runId, principal.accountId, run.pendingApprovalIds.filter(value => value !== approvalId), run.completedOperationReceiptIds);
      this.event(context.runId, principal.accountId, row.id, approvalId, "revoked");
      return { proposalId: row.id, action: isWorkspaceWrite(input) ? input.workspaceWriteAction : isWorkstationWrite(input) ? input.workstationWriteAction : input.operation };
    });
  }
  /** Runtime resume reads actual human rejections for this run so the model knows not to retry or claim them. */
  revokedForResume(context: CoreExecutionContext): Array<{ id: string; proposalId: string; operation: OperationInput["operation"]; state: "revoked" }> {
    return this.store.inRunTransaction(context, run => {
      if (isStrictEvidenceScope(run.envelope.scope)) return [];
      const rows = this.database.prepare<[string, string, number], { id: string; proposal_id: string; operation: OperationInput["operation"] }>(
        `SELECT a.id,a.proposal_id,p.operation FROM research_agent_human_approvals a
          JOIN research_agent_proposals p ON p.id=a.proposal_id AND p.account_id=a.account_id
         WHERE a.account_id=? AND a.run_id=? AND a.auth_revision=? AND p.auth_revision=a.auth_revision AND a.state='revoked'
         ORDER BY a.id LIMIT 256`).all(context.authenticatedAccountId, context.runId, context.authRevision);
      return rows.map(row => ({ id: row.id, proposalId: row.proposal_id, operation: row.operation, state: "revoked" as const }));
    });
  }
  confirm(principal: ResearchAgentPrincipal, proposalId: string, displayedDigest: string): HumanApproval {
    if (typeof displayedDigest !== "string" || !SHA.test(displayedDigest)) return fail("invalid_input");
    return this.persistence.runInTransaction(() => {
      const row = this.proposal(principal, proposalId), body = JSON.parse(row.body_json) as PrivateProposal, run = this.boundRun(principal, row.run_id), approval = this.approval(row);
      if (row.auth_revision !== principal.authRevision || approval.auth_revision !== principal.authRevision || displayedDigest !== row.digest) return fail("approval_mismatch");
      if (approval.state === "revoked") return fail("approval_required");
      if (approval.state === "consumed" || approval.state === "approved" && (isDesktopOcr(body.input) || this.dispatched(approval.id))) {
        this.authorizeCached(principal,run,body.input);
        return this.publicApproval(approval,row.tool_call_id);
      }
      if (TERMINAL.has(run.status)) return fail(run.status === "cancelled" ? "cancelled" : "approval_expired");
      if (Date.parse(row.expires_at) <= this.now().getTime() || runDeadlineTime(run.envelope.budget) <= this.now().getTime()) return fail("approval_expired");
      verifyReviewedPreview(this.current(principal, run, body.input, true, body), body, !!this.workspaceWrite?.deviceLinks);
      this.verifyEvidence(principal, run, body.input, true);
      if (approval.state === "pending") {
        this.database.prepare("UPDATE research_agent_human_approvals SET state='approved',operation_key=?,approved_at=? WHERE id=? AND state='pending'")
          .run(this.newId(), this.now().toISOString(), approval.id);
        this.event(row.run_id, row.account_id, row.id, approval.id, "approved");
      }
      return this.publicApproval(this.approval(row), row.tool_call_id);
    });
  }
  /** Explicit human denial; revoking a grant never rolls back a completed effect. */
  revoke(principal: ResearchAgentPrincipal, proposalId: string, displayedDigest: string): { proposalId: string; state: "revoked" } {
    if (typeof displayedDigest !== "string" || !SHA.test(displayedDigest)) return fail("invalid_input");
    let discardTransientRunId: string | null = null;
    const outcome = this.persistence.runInTransaction(() => {
      const row = this.proposal(principal, proposalId), body = JSON.parse(row.body_json) as PrivateProposal, run = this.store.load(principal, row.run_id), approval = this.approval(row);
      if (displayedDigest !== row.digest) return fail("approval_mismatch");
      if (approval.state === "consumed") return fail("approval_mismatch");
      if (this.dispatched(approval.id))
        return fail("outcome_unknown");
      if (approval.state !== "revoked") {
        this.database.prepare("UPDATE research_agent_human_approvals SET state='revoked' WHERE id=?").run(approval.id);
        const remaining = run.pendingApprovalIds.filter(value => value !== approval.id);
        this.updateRunLists(row.run_id, row.account_id, remaining, run.completedOperationReceiptIds);
        this.event(row.run_id, row.account_id, row.id, approval.id, "revoked");
        if (isDesktopOcrCatalogue(run, body.input) && remaining.length === 0 && !TERMINAL.has(run.status)) {
          this.settleDesktopOcrCatalogueRun(row.run_id, row.account_id, "cancelled");
          if (run.envelope.devicePageOcr) discardTransientRunId = row.run_id;
        }
      }
      return { proposalId: row.id, state: "revoked" as const };
    });
    if (discardTransientRunId) this.store.transientOcr?.discard(discardTransientRunId);
    return outcome;
  }
  /** Account-private review list of live page-retry decisions for this human. Reads only; no effect. */
  listPageRetryApprovals(principal: ResearchAgentPrincipal): ResearchPageRetryApproval[] {
    return this.persistence.runInTransaction(() => {
      this.actor(principal);
      const rows = this.database.prepare<[string, number, string], ProposalRow & { approval_id: string; approval_state: "pending" | "approved"; approval_key: string | null }>(
        `SELECT p.*,a.id AS approval_id,a.state AS approval_state,a.operation_key AS approval_key FROM research_agent_proposals p
          JOIN research_agent_human_approvals a ON a.proposal_id=p.id AND a.account_id=p.account_id
          JOIN research_agent_runs r ON r.id=p.run_id AND r.account_id=p.account_id
         WHERE p.account_id=? AND p.operation='ocr_retry' AND p.auth_revision=? AND a.state IN ('pending','approved') AND p.expires_at>?
           AND r.status NOT IN ('completed','partial','failed','cancelled','expired') ORDER BY p.created_at DESC,p.id DESC LIMIT 64`)
        .all(principal.accountId, principal.authRevision, this.now().toISOString());
      const items: ResearchPageRetryApproval[] = [];
      for (const row of rows) {
        const body = JSON.parse(row.body_json) as PrivateProposal;
        if (!isPageRetry(body.input) || items.length >= 20) continue;
        try {
          const run = this.store.load(principal, row.run_id);
          if (runDeadlineTime(run.envelope.budget) <= this.now().getTime()) continue;
          this.authorizeCached(principal, run, body.input);
        } catch (error) { if (error instanceof ResearchOperationError || error instanceof ResearchAgentStoreError) continue; throw error; }
        items.push({ proposal: body.proposal, libraryId: body.input.libraryId, approvalId: row.approval_id, approvalState: row.approval_state,
          operationKey: row.approval_state === "approved" ? row.approval_key : null, taskId: body.input.taskId, physicalPage: body.input.physicalPage, deviceId: body.input.deviceId });
      }
      return items;
    });
  }
  /** Historical receipt recovery is read-only: it never consumes an approval or replays an effect.
   * Live in-process status and durable observations are intentionally separate. */
  listPageRetryExecutions(principal: ResearchAgentPrincipal): Array<{ proposal: ProposedChange; receipt: ResearchOperationReceipt;
    job: LocalOcrJob | null; history: ReturnType<LocalOcrService["requestEvents"]> | null }> {
    return this.listPageRetryExecutionPage(principal).items;
  }
  /** Keyset navigation over immutable receipts; the cursor grants no authority. */
  listPageRetryExecutionPage(principal: ResearchAgentPrincipal, cursor?: string): { items: ReturnType<ResearchAgentOperations["listPageRetryExecutions"]>; nextCursor: string | null } {
    this.actor(principal);
    const anchor = cursor === undefined ? null : this.database.prepare<[string, string], Pick<ReceiptRow, "committed_at" | "id">>(
      "SELECT committed_at,id FROM research_agent_operation_receipts WHERE account_id=? AND operation='ocr_retry' AND id=?").get(principal.accountId, id(cursor));
    if (cursor !== undefined && !anchor) return fail("invalid_input");
    // Read at most 65 indexed candidates. Authorization and joins happen after
    // this bound; inaccessible receipts cannot force an unbounded scan.
    const rows = anchor
      ? this.database.prepare<[string, string, string], ReceiptRow>(`SELECT * FROM research_agent_operation_receipts
          WHERE account_id=? AND operation='ocr_retry' AND (committed_at,id)<(?,?)
          ORDER BY committed_at DESC,id DESC LIMIT 65`).all(principal.accountId, anchor.committed_at, anchor.id)
      : this.database.prepare<[string], ReceiptRow>(`SELECT * FROM research_agent_operation_receipts
          WHERE account_id=? AND operation='ocr_retry' ORDER BY committed_at DESC,id DESC LIMIT 65`).all(principal.accountId);
    const items: Array<{ proposal: ProposedChange; receipt: ResearchOperationReceipt; job: LocalOcrJob | null;
      history: ReturnType<LocalOcrService["requestEvents"]> | null }> = [];
    let processed = 0;
    for (const row of rows) {
      if (processed >= 64 || items.length >= 20) break;
      processed++;
      const valid = this.database.prepare<[string, string, string, string, string], { id: string }>(`SELECT a.id FROM research_agent_human_approvals a
        JOIN research_agent_proposals p ON p.id=a.proposal_id AND p.account_id=a.account_id
        WHERE a.id=? AND a.account_id=? AND a.proposal_id=? AND a.state='consumed' AND a.operation_key=?
          AND a.proposal_digest=? AND p.digest=a.proposal_digest`).get(row.approval_id, row.account_id, row.proposal_id, row.operation_key, row.proposal_digest);
      if (!valid) continue;
      const receipt = this.receipt(row), page = receipt.outcome.privateOcrPage;
      if (!page) continue;
      try {
        const proposalRow = this.proposal(principal, row.proposal_id), body = JSON.parse(proposalRow.body_json) as PrivateProposal;
        if (!isPageRetry(body.input) || page.physicalPage !== body.input.physicalPage || page.deviceId !== body.input.deviceId ||
          !sameResearchSource(receipt.target, body.input.target)) continue;
        this.authorizeCached(principal, this.store.load(principal, row.run_id), body.input);
        // Existing service may expire in-process tasks and must not sweep inside an outer transaction.
        const job = this.pageJob(principal.accountId, receipt);
        let history: ReturnType<LocalOcrService["requestEvents"]> | null = null;
        try { history = this.localOcr.requestEvents(principal.accountId, page.requestId); }
        catch (error) { if (!(error instanceof LocalOcrError && error.code === "not_found")) throw error; }
        items.push({ proposal: body.proposal, receipt, job, history });
      } catch (error) {
        if (error instanceof ResearchOperationError || error instanceof ResearchAgentStoreError || (error instanceof LocalOcrError && error.code === "not_found")) continue;
        throw error;
      }
    }
    return { items, nextCursor: processed < rows.length ? rows[processed - 1]!.id : null };
  }
  /**
   * Account-private decisions awaiting this human in one run, each with the exact digest its review must show. Reads only; no effect.
   * A page retry is marked for client execution: only the confirming human's browser can render its page.
   */
  private pendingDecisions(principal: ResearchAgentPrincipal, runId: string, proposalId: string | null = null) {
    return this.database.prepare<[string,string,number,string|null,string|null],ProposalRow & {approval_id:string;approval_state:"pending"|"approved"}>(
      `SELECT p.*,a.id AS approval_id,a.state AS approval_state FROM research_agent_proposals p
        JOIN research_agent_human_approvals a ON a.proposal_id=p.id AND a.account_id=p.account_id
       WHERE p.account_id=? AND p.run_id=? AND p.auth_revision=? AND a.state IN ('pending','approved') AND (? IS NULL OR p.id=?)
       ORDER BY p.created_at,p.id LIMIT 64`).all(principal.accountId,runId,principal.authRevision,proposalId,proposalId);
  }
  async reviewRunDecisions(principal: ResearchAgentPrincipal, runId: string) {
    if (!this.deviceCatalogue && !this.deviceReview && !this.cachedPdf && !this.graphAccess && !this.workspaceWrite?.deviceLinks) return this.listRunDecisions(principal,runId);
    this.store.load(principal,runId);
    const items: ReturnType<ResearchAgentOperations["listRunDecisions"]> = [];
    for (const row of this.pendingDecisions(principal,runId)) {
      try {
        items.push(...await this.withProposalSource(principal,row.id,()=>this.listRunDecisions(principal,runId,row.id)));
      } catch (error) {
        if ((error instanceof ResearchToolError || error instanceof ResearchOperationError) &&
          ["not_found_or_forbidden","source_changed","context_unavailable","tool_not_allowed"].includes(error.code)) continue;
        throw error;
      }
    }
    return items;
  }
  listRunDecisions(principal: ResearchAgentPrincipal, runId: string, proposalId: string | null = null): Array<{ proposal: ProposedChange; libraryId: string | null; approvalId: string;
    approvalState: "pending" | "approved"; clientExecution: boolean; deviceOnly?: true; directCatalogueCommit?: true; projectTitle?: string; sourceTitle?: string; translationScope?: TranslationScopeKind }> {
    return this.persistence.runInTransaction(() => {
      const actor = this.actor(principal);
      const run = this.store.load(principal, runId);
      const rows = this.pendingDecisions(principal,runId,proposalId);
      const items: ReturnType<ResearchAgentOperations["listRunDecisions"]> = [];
      for (const row of rows) {
        const body = JSON.parse(row.body_json) as PrivateProposal;
        // Display names belong to the authorized human view, outside the signed change and model context.
        let sourceTitle: string | undefined, projectTitle: string | undefined, translationScope: TranslationScopeKind | undefined;
        try {
          sourceTitle = this.authorizeCached(principal, run, body.input)?.displayTitle;
          if (body.input.operation === "ocr_correction" || (body.input.operation === "ocr_retry" &&
              !isDesktopOcr(body.input) && !isCloudOcrStart(body.input))) {
            sourceTitle = this.ocrSourceTitle(principal, body.input);
          }
          if (this.workspaceWrite && isWorkstationWrite(body.input)) {
            const fields = body.input.input as Record<string, Json>;
            const projectId = fields.projectId ?? fields.targetProjectId;
            if (typeof projectId === "string") {
              const project = this.workspaceWrite.projects.getProject(actor, projectId);
              if (project.archivedAt || project.status === "archived") continue;
              projectTitle = project.title;
            }
          }
          if (this.workspaceWrite?.deviceLinks && isWorkspaceWrite(body.input) && body.input.workspaceWriteAction === "create_evidence_card")
            this.verifyEvidence(principal,run,body.input,true);
          if (isReviewWrite(body.input)) {
            verifyReviewedPreview(this.current(principal,run,body.input,true),body);
          }
          if (isWorkstationWrite(body.input) && ["save_classical_transcription", "save_document_translation", "revise_document_translation"].includes(body.input.workstationWriteAction)) {
            const preview=this.current(principal,run,body.input,true);
            verifyReviewedPreview(preview,body);
            translationScope = preview.translationScope;
            const binding=body.input.workstationWriteAction==="revise_document_translation" ? preview.before
              : (preview.after as Record<string,Json>).input;
            const fileId=(binding as Record<string,Json> | null)?.fileId;
            if (typeof fileId==="string") sourceTitle=this.scope.resourceTitles?.(principal,[fileId]).get(fileId);
          }
        } catch (error) {
          if (error instanceof ResearchOperationError || error instanceof ResearchAgentStoreError || error instanceof ResearchToolError ||
              error instanceof ManuscriptError && error.code === "not_found") continue;
          throw error;
        }
        items.push({ ...(projectTitle && {projectTitle}), ...(sourceTitle && {sourceTitle}), ...(translationScope && {translationScope}), proposal: body.proposal, libraryId: body.input.libraryId, approvalId: row.approval_id, approvalState: row.approval_state,
          clientExecution: isPageRetry(body.input) || isDesktopOcr(body.input),
          ...(isDesktopOcr(body.input) ? { deviceOnly: true } : {}),
          ...(isDesktopOcrCatalogue(run, body.input) ? { directCatalogueCommit: true } : {}) });
      }
      return items;
    });
  }
  /** The human decision for any proposal kind; a page retry keeps its expiry sweep before the decision transaction. */
  confirmDecision(principal: ResearchAgentPrincipal, proposalId: string, displayedDigest: string): HumanApproval {
    return this.isPageProposal(principal, proposalId) ? this.confirmPageRetry(principal, proposalId, displayedDigest) : this.confirm(principal, proposalId, displayedDigest);
  }
  revokeDecision(principal: ResearchAgentPrincipal, proposalId: string, displayedDigest: string): { proposalId: string; state: "revoked" } {
    return this.isPageProposal(principal, proposalId) ? this.revokePageRetry(principal, proposalId, displayedDigest) : this.revoke(principal, proposalId, displayedDigest);
  }
  private isPageProposal(principal: ResearchAgentPrincipal, proposalId: string): boolean {
    return this.persistence.runInTransaction(() => isPageRetry((JSON.parse(this.proposal(principal, proposalId).body_json) as PrivateProposal).input));
  }
  /** The page-retry decision surface; other operations use confirmDecision/revokeDecision. */
  private pageProposal(principal: ResearchAgentPrincipal, proposalId: string): void {
    if (!isPageRetry((JSON.parse(this.proposal(principal, proposalId).body_json) as PrivateProposal).input)) fail("not_found_or_forbidden");
  }
  confirmPageRetry(principal: ResearchAgentPrincipal, proposalId: string, displayedDigest: string): HumanApproval {
    requireOperationScope(this.store.load(principal, this.proposal(principal, proposalId).run_id));
    this.localOcr.sweep(); // settle in-process expiry outside the decision transaction
    return this.persistence.runInTransaction(() => { this.pageProposal(principal, proposalId); return this.confirm(principal, proposalId, displayedDigest); });
  }
  revokePageRetry(principal: ResearchAgentPrincipal, proposalId: string, displayedDigest: string): { proposalId: string; state: "revoked" } {
    return this.persistence.runInTransaction(() => { this.pageProposal(principal, proposalId); return this.revoke(principal, proposalId, displayedDigest); });
  }
  /** The confirming human's browser submits its actual render of the approved page.
   * Core re-verifies the grant, task, device, scope and evidence, then creates the
   * LocalOcr task, receipt and consumed grant in one transaction. No lease/model. */
  executeClientPageRetry(principal: ResearchAgentPrincipal, proposalId: string, approvalId: string, operationKey: string, frame: ResearchPageRetryFrame):
    { receipt: ResearchOperationReceipt; job: LocalOcrJob | null } {
    id(proposalId); id(approvalId); id(operationKey);
    // This effect creates an in-memory OCR task as well as SQLite rows. An outer
    // transaction could roll back after this method returns, beyond our cleanup.
    // Require ownership of the top-level transaction; never leak a phantom job.
    if (this.database.inTransaction) return fail("context_unavailable");
    const image = exact(frame, ["imageBase64", "imageWidth", "imageHeight", "rotation"]);
    if (typeof image.imageBase64 !== "string" || ![0, 90, 180, 270].includes(image.rotation as number)) return fail("invalid_input");
    integer(image.imageWidth, 1); integer(image.imageHeight, 1);
    requireOperationScope(this.store.load(principal, this.proposal(principal, proposalId).run_id));
    // Settle LocalOcr's in-process expiry before the decision transaction, so the
    // transaction observes current task/device state rather than mutating it.
    this.localOcr.sweep();
    const pending: { job: LocalOcrJob | null } = { job: null };
    try {
      return this.persistence.runInTransaction(() => {
        const row = this.proposal(principal, proposalId), body = JSON.parse(row.body_json) as PrivateProposal, approval = this.approval(row);
        const input = body.input;
        if (!isPageRetry(input)) return fail("tool_not_allowed");
        const run = this.boundRun(principal, row.run_id);
        if (row.auth_revision !== principal.authRevision || approval.auth_revision !== principal.authRevision) return fail("approval_mismatch");
        const cached = this.database.prepare<[string, string], ReceiptRow>("SELECT * FROM research_agent_operation_receipts WHERE account_id=? AND operation_key=?").get(principal.accountId, operationKey);
        if (cached) {
          if (cached.proposal_id !== proposalId || cached.approval_id !== approvalId || cached.proposal_digest !== row.digest) return fail("idempotency_conflict");
          this.authorizeCached(principal, run, input);
          const receipt = this.receipt(cached);
          return { receipt, job: this.pageJob(principal.accountId, receipt) };
        }
        if (approval.id !== approvalId || approval.proposal_digest !== row.digest || approval.operation_key !== operationKey) return fail(approval.state === "pending" ? "approval_required" : "approval_mismatch");
        if (approval.state !== "approved") return fail(approval.state === "consumed" ? "outcome_unknown" : "approval_required");
        if (TERMINAL.has(run.status)) return fail(run.status === "cancelled" ? "cancelled" : "approval_expired");
        if (Date.parse(approval.expires_at) <= this.now().getTime() || runDeadlineTime(run.envelope.budget) <= this.now().getTime()) return fail("approval_expired");
        const current = this.current(principal, run, input, true); this.verifyEvidence(principal, run, input, true);
        if (hash(current.before) !== hash(body.proposal.before) || hash(current.after) !== hash(body.proposal.after)) return fail("version_conflict");
        try {
          pending.job = this.localOcr.createRequest(principal.accountId, { clientRequestId: `agent-retry-${operationKey}`, deviceId: input.deviceId,
            resourceId: input.target.resourceId, sourceId: input.target.sourceId, physicalPage: input.physicalPage, imageBase64: image.imageBase64 as string,
            imageWidth: image.imageWidth as number, imageHeight: image.imageHeight as number, rotation: image.rotation as ResearchPageRetryFrame["rotation"] });
        } catch (error) {
          if (!(error instanceof LocalOcrError)) throw error;
          const code: string = error.code;
          return fail(code === "invalid_request" ? "invalid_input" : code === "limit_exceeded" ? "budget_exhausted" : code === "idempotency_conflict" ? "idempotency_conflict"
            : code === "device_offline" || code === "device_unavailable" ? "context_unavailable" : "not_found_or_forbidden");
        }
        const job = pending.job, committedAt = this.now().toISOString(), receiptId = this.newId();
        const outcome: ResearchOperationReceipt["outcome"] = { metadataVersion: null, privateOcrResult: null, privateOcrBook: null,
          privateOcrPage: { requestId: job.id, physicalPage: input.physicalPage, deviceId: input.deviceId, stateAtCommit: "queued", renderedBy: "human_browser" } };
        // No commit tool call exists: the effect is the human's, recorded against the proposal call.
        this.database.prepare("INSERT INTO research_agent_operation_receipts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(receiptId, principal.accountId, row.run_id,
          row.tool_call_id, row.tool_call_id, proposalId, approvalId, operationKey, row.digest, input.operation, canonical(input.target), hash(body.proposal.before),
          hash(body.proposal.after), canonical(outcome), committedAt);
        this.database.prepare("UPDATE research_agent_human_approvals SET state='consumed',consumed_at=? WHERE id=? AND state='approved'").run(committedAt, approvalId);
        this.updateRunLists(row.run_id, principal.accountId, run.pendingApprovalIds.filter(value => value !== approvalId), [...run.completedOperationReceiptIds, receiptId]);
        this.event(row.run_id, principal.accountId, proposalId, approvalId, "consumed");
        const receipt = this.receipt(this.database.prepare<[string], ReceiptRow>("SELECT * FROM research_agent_operation_receipts WHERE id=?").get(receiptId)!);
        return { receipt, job: { ...job } };
      });
    } catch (error) {
      // The queued event rolled back with the decision; never leave a claimable in-process twin.
      if (pending.job) this.localOcr.discardUncommitted(principal.accountId, pending.job.id);
      throw error;
    }
  }
  private pageJob(accountId: string, receipt: ResearchOperationReceipt): LocalOcrJob | null {
    const requestId = receipt.outcome.privateOcrPage?.requestId;
    if (!requestId) return null;
    try { return this.localOcr.status(accountId, requestId); }
    catch (error) { if (error instanceof LocalOcrError) return null; throw error; }
  }
  private desktopOcrDecision(principal: ResearchAgentPrincipal, proposalId: string, instanceId: string) {
    const row = this.proposal(principal, proposalId), body = JSON.parse(row.body_json) as PrivateProposal, approval = this.approval(row);
    const input = body.input;
    if (!isDesktopOcr(input)) return fail("tool_not_allowed");
    const run = this.boundRun(principal, row.run_id);
    const plan = this.desktopOcrPlan(run, input, body.desktopBook);
    if (plan.instanceId !== id(instanceId) || approval.proposal_digest !== row.digest ||
      approval.auth_revision !== principal.authRevision || row.auth_revision !== principal.authRevision) return fail("approval_mismatch");
    this.authorizeCached(principal, run, input);
    verifyReviewedPreview(this.current(principal,run,input,true,body),body);
    return { row, body, approval, input, run, pages: plan.pages, wholeBook: plan.wholeBook };
  }
  private guardDesktopOcrStart(decision: ReturnType<ResearchAgentOperations["desktopOcrDecision"]>) {
    const { run, approval } = decision;
    if (approval.state !== "approved" || !approval.operation_key || !run.pendingApprovalIds.includes(approval.id)) return fail("approval_required");
    if (run.status === "cancelled") return fail("cancelled");
    // The approved native operation remains bound to this device, source and operation key throughout OCR.
    if (runDeadlineTime(run.envelope.budget) <= this.now().getTime()) return fail("approval_expired");
    if (run.status !== "waiting_approval" && run.status !== "waiting_client") return fail("context_unavailable");
    return approval.operation_key;
  }
  /** The authenticated native host asks for the exact reviewed plan. No OCR is performed in Core. */
  authorizeDesktopOcr(principal: ResearchAgentPrincipal, proposalId: string, instanceId: string) {
    return this.persistence.runInTransaction(() => {
      const decision = this.desktopOcrDecision(principal, proposalId, instanceId);
      const { input, pages } = decision;
      const operationKey = this.guardDesktopOcrStart(decision);
      return { operationKey, resourceId: input.target.resourceId, sourceId: input.target.sourceId, libraryId: input.libraryId,
        language: input.language, pages, ...(decision.wholeBook && { wholeBook: decision.wholeBook }) };
    });
  }
  /** Immutable, count-only outcome reported by the executing desktop. This is not a source read receipt. */
  finishDesktopOcr(principal: ResearchAgentPrincipal, proposalId: string, instanceId: string, operationKey: string, saved: number, searchable: number, review = 0) {
    id(operationKey);
    return this.persistence.runInTransaction(() => {
      const decision = this.desktopOcrDecision(principal, proposalId, instanceId);
      const { row, body, approval, input, run, pages } = decision;
      const savedPages = integer(saved), searchablePages = integer(searchable), reviewPages = integer(review);
      const expectedPages = decision.wholeBook?.pendingPageCount ?? pages?.length ?? 0;
      if (searchablePages > savedPages || reviewPages > savedPages || savedPages > expectedPages) return fail("invalid_input");
      if (approval.operation_key !== operationKey) return fail("approval_mismatch");
      const outcome = { reportedBy: "desktop_client" as const, savedPages, searchablePages, ...(reviewPages > 0 && { reviewPages }) };
      if (approval.state === "consumed") {
        const receipt = this.database.prepare<[string, string], ReceiptRow>("SELECT * FROM research_agent_operation_receipts WHERE proposal_id=? AND account_id=?")
          .get(proposalId, principal.accountId);
        if (!receipt || hash(this.receipt(receipt).outcome.desktopOcr ?? null) !== hash(outcome)) return fail("idempotency_conflict");
        return outcome;
      }
      // Earlier clients could commit partial counts. Only replay those exact receipts above.
      if (savedPages !== expectedPages) return fail("invalid_input");
      this.guardDesktopOcrStart(decision);
      const committedAt = this.now().toISOString(), receiptId = this.newId();
      this.database.prepare("INSERT INTO research_agent_operation_receipts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(receiptId, principal.accountId, row.run_id,
        row.tool_call_id, row.tool_call_id, proposalId, approval.id, operationKey, row.digest, input.operation, canonical(input.target), hash(body.proposal.before),
        hash(body.proposal.after), canonical({ metadataVersion: null, privateOcrResult: null, privateOcrBook: null, desktopOcr: outcome }), committedAt);
      this.database.prepare("UPDATE research_agent_human_approvals SET state='consumed',consumed_at=? WHERE id=? AND state='approved'").run(committedAt, approval.id);
      const remaining = run.pendingApprovalIds.filter(value => value !== approval.id);
      this.updateRunLists(row.run_id, principal.accountId, remaining, [...run.completedOperationReceiptIds, receiptId]);
      this.event(row.run_id, principal.accountId, proposalId, approval.id, "consumed");
      if (remaining.length === 0) {
        this.settleDesktopOcrCatalogueRun(row.run_id, principal.accountId, "completed");
      }
      return outcome;
    });
  }
  /**
   * Direct authenticated human commit for a desktop-OCR Reader catalogue proposal.
   * Re-checks live metadata manager permission, source version, OCR page evidence receipt,
   * and optimistic metadata CAS inside one transaction without another paid model step.
   */
  commitDesktopOcrCatalogue(principal: ResearchAgentPrincipal, proposalId: string, approvalId: string, operationKey: string):
    { receipt: ResearchOperationReceipt; metadataVersion: string } {
    id(proposalId); id(approvalId); id(operationKey);
    let discardTransientRunId: string | null = null;
    const result = this.persistence.runInTransaction(() => {
      const row = this.proposal(principal, proposalId), body = JSON.parse(row.body_json) as PrivateProposal, approval = this.approval(row);
      const run = this.boundRun(principal, row.run_id);
      if (!isDesktopOcrCatalogue(run, body.input) || body.input.operation !== "catalogue_patch" || isWorkspaceWrite(body.input) || isWorkstationWrite(body.input)) return fail("tool_not_allowed");
      if (row.auth_revision !== principal.authRevision || approval.auth_revision !== principal.authRevision) return fail("approval_mismatch");
      const cached = this.database.prepare<[string, string], ReceiptRow>("SELECT * FROM research_agent_operation_receipts WHERE account_id=? AND operation_key=?").get(principal.accountId, operationKey);
      if (cached) {
        if (cached.proposal_id !== proposalId || cached.approval_id !== approvalId || cached.proposal_digest !== row.digest) return fail("idempotency_conflict");
        this.authorizeCached(principal, run, body.input);
        const receipt = this.receipt(cached);
        if (!receipt.outcome.metadataVersion) return fail("outcome_unknown");
        return { receipt, metadataVersion: receipt.outcome.metadataVersion };
      }
      if (approval.id !== approvalId || approval.proposal_digest !== row.digest || approval.operation_key !== operationKey) return fail(approval.state === "pending" ? "approval_required" : "approval_mismatch");
      if (approval.state !== "approved") return fail(approval.state === "consumed" ? "outcome_unknown" : "approval_required");
      if (TERMINAL.has(run.status)) return fail(run.status === "cancelled" ? "cancelled" : "approval_expired");
      if (Date.parse(approval.expires_at) <= this.now().getTime() || runDeadlineTime(run.envelope.budget) <= this.now().getTime()) return fail("approval_expired");
      const current = this.current(principal, run, body.input, true);
      this.verifyEvidence(principal, run, body.input, true);
      if (hash(current.before) !== hash(body.proposal.before) || hash(current.after) !== hash(body.proposal.after)) return fail("version_conflict");
      let metadataVersion: string;
      try {
        if (this.deviceCatalogue) throw new DeviceWriteReady();
        const write = catalogueWrite(body.input, body.proposal.after);
        const saved = this.metadata.updateReviewedCatalogue(this.actor(principal), body.input.libraryId, body.input.target.resourceId,
          body.input.expectedRecordVersion, write.metadata, hash(["agent",operationKey]), write.profile);
        metadataVersion = saved.metadataVersion;
      } catch (error) {
        if (error instanceof MetadataError) return fail(error.code === "concurrent_change" ? "version_conflict" : "not_found_or_forbidden");
        throw error;
      }
      const outcome: ResearchOperationReceipt["outcome"] = { metadataVersion, privateOcrResult: null, privateOcrBook: null };
      const receipt = this.recordCommit(principal,run,row,approvalId,operationKey,row.tool_call_id,body,outcome);
      const remaining = run.pendingApprovalIds.filter(value => value !== approvalId);
      if (remaining.length === 0) {
        this.settleDesktopOcrCatalogueRun(row.run_id, principal.accountId, "completed");
        if (run.envelope.devicePageOcr) discardTransientRunId = row.run_id;
      }
      return { receipt, metadataVersion };
    });
    if (discardTransientRunId) this.store.transientOcr?.discard(discardTransientRunId);
    return result;
  }
  commit(context: CoreExecutionContext, proposalId: string, approvalId: string, operationKey: string): ResearchOperationReceipt {
    id(proposalId); id(approvalId); id(operationKey);
    const principal = { accountId: context.authenticatedAccountId, authRevision: context.authRevision };
    return this.store.inRunTransaction(context, run => {
      requireOperationScope(run);
      const row = this.proposal(principal, proposalId), body = JSON.parse(row.body_json) as PrivateProposal, approval = this.approval(row);
      // A resumed tool may retain call-p, while an explicit native execute uses
      // call-c. Approval stays bound to call-p and the immutable proposal; the
      // effect receipt records the actual call which performed the first write.
      if (row.run_id !== context.runId || row.auth_revision !== context.authRevision || approval.auth_revision !== context.authRevision) return fail("approval_mismatch");
      const sameCall = this.database.prepare<[string, string], ReceiptRow>("SELECT * FROM research_agent_operation_receipts WHERE run_id=? AND tool_call_id=?").get(context.runId, context.toolCallId);
      if (sameCall && (sameCall.proposal_id !== proposalId || sameCall.approval_id !== approvalId || sameCall.operation_key !== operationKey)) return fail("idempotency_conflict");
      const cached = this.database.prepare<[string, string], ReceiptRow>("SELECT * FROM research_agent_operation_receipts WHERE account_id=? AND operation_key=?").get(principal.accountId, operationKey);
      if (cached) {
        if (cached.proposal_id !== proposalId || cached.approval_id !== approvalId || cached.proposal_digest !== row.digest) return fail("idempotency_conflict");
        this.authorizeCached(principal, run, body.input); return this.receipt(cached);
      }
      // A runtime has no client PDF render. Only the confirming human's browser
      // executes a page retry (executeClientPageRetry); recovery above reads its receipt.
      if (isPageRetry(body.input) || isDesktopOcr(body.input) || isDesktopOcrCatalogue(run, body.input)) return fail("tool_not_allowed");
      if (approval.id !== approvalId || approval.proposal_digest !== row.digest || approval.operation_key !== operationKey) return fail(approval.state === "pending" ? "approval_required" : "approval_mismatch");
      if (approval.state !== "approved") return fail(approval.state === "consumed" ? "outcome_unknown" : "approval_required");
      if (Date.parse(approval.expires_at) <= this.now().getTime()) return fail("approval_expired");
      const current = this.current(principal, run, body.input, true, body);
      const verifiedQuotes = this.verifyEvidence(context, run, body.input, false);
      verifyReviewedPreview(current, body);
      if (hash(current.before) !== hash(body.proposal.before) || hash(current.after) !== hash(body.proposal.after)) return fail("version_conflict");
      let outcome: ResearchOperationReceipt["outcome"];
      try {
        if (isWorkstationWrite(body.input)) {
          if (this.deviceReview && isReviewWrite(body.input)) throw new DeviceWriteReady();
          const result = this.workstationWrite(body.input.workstationWriteAction).execute(principal, run, body.input.workstationWriteAction, body.input.input);
          outcome = { metadataVersion: null, privateOcrResult: null, privateOcrBook: null,
            workstationWrite: { action: body.input.workstationWriteAction, result } };
        } else if (isWorkspaceWrite(body.input)) {
          if (!this.workspaceWrite) return fail("capability_unavailable");
          const actor = this.actor(principal);
          if (body.input.workspaceWriteAction === "link_project_source") {
            const created = this.workspaceWrite.projects.addLibrarySource(actor, body.input.projectId, {
              libraryId: body.input.libraryId,
              fileId: body.input.fileId,
              expectedSourceId: id((body.proposal.after as Record<string, Json>).sourceId),
              note: body.input.note,
            });
            outcome = {
              metadataVersion: null,
              privateOcrResult: null,
              privateOcrBook: null,
              researchWorkspace: {
                action: "link_project_source",
                projectId: created.projectId,
                projectSourceId: created.id,
              },
            };
          } else if (body.input.workspaceWriteAction === "create_evidence_card") {
            const input = body.input;
            const primary: WorkspaceEvidenceInput = {
              projectSourceId: input.projectSourceId,
              libraryId: input.libraryId,
              fileId: input.fileId,
              sourceId: verifiedQuotes[0]?.source.sourceId ?? input.sourceId,
              physicalPage: input.physicalPage,
              locator: input.locator,
              evidenceKind: input.evidenceKind,
              originalText: input.originalText,
              translationText: input.translationText,
              analysisNote: input.analysisNote,
            };
            const projects = this.workspaceWrite.projects;
            if (input.webReadId) {
              const web = current.web ?? fail("context_unavailable");
              primary.projectSourceId = web.existingId ?? projects.addFilelessSource!(actor,input.projectId,{
                bibliography:web.bibliography,note:"公开网页 · "+web.retrievedAt+" · SHA-256 "+web.textSha256,
              }).id;
              primary.locator=web.locator;
            }
            const created = input.comparisonWitnesses
              ? projects.createEvidenceComparison(actor, input.projectId, [primary, ...input.comparisonWitnesses].map((evidence, index) => {
                const receipt = verifiedQuotes[index] ?? fail("context_unavailable");
                return {
                  evidence: { ...evidence, sourceId: receipt.source.sourceId, evidenceKind: input.evidenceKind },
                  textBasis: receipt.origin.kind === "native_text" ? "native_text" : "ocr",
                };
              }), verifiedQuotes)[0]!
              : projects.createEvidence(actor, input.projectId, primary, undefined, verifiedQuotes[0]);
            outcome = {
              metadataVersion: null,
              privateOcrResult: null,
              privateOcrBook: null,
              researchWorkspace: {
                action: "create_evidence_card",
                projectId: created.projectId,
                evidenceId: created.id,
                ...(created.comparisonId ? { comparisonId: created.comparisonId } : {}),
              },
            };
          } else if (body.input.workspaceWriteAction === "patch_manuscript_text") {
            const ms = this.workspaceWrite.manuscripts.getManuscript(actor, body.input.manuscriptId);
            const patch = this.carriedDraft(principal, run, ms, body.input, body.passage);
            const result = manuscriptPatch(ms, patch,this.workspaceWrite.manuscripts.reviewLogin(actor),this.researchSources(principal,run,actor,ms.projectId,patch));
            const saved = this.workspaceWrite.manuscripts.updateManuscript(actor, ms.id, {
              content: result.content, revision: patch.expectedRevision, preservePriorRevision: true, expectedAccountId: actor.id,
              ...("edits" in patch && patch.reviewStamp && {authoredReview:{comments:[patch.reviewStamp.id],revisions:[]}}),
              changeSummary: result.reviewSummary ?? (patch.changeSummary || ("edits" in patch ? "AI 助手修改文稿结构与排版" : "AI 助手修改文稿文字")), createRevisionSnapshot: true,
            });
            if (saved.revision !== ms.revision + 1 || createHash("sha256").update(JSON.stringify(saved.content)).digest("hex") !== result.digest) {
              return fail("version_conflict");
            }
            outcome = { metadataVersion: null, privateOcrResult: null, privateOcrBook: null, researchWorkspace: {
              action: patch.workspaceWriteAction, projectId: saved.projectId, manuscriptId: saved.id, manuscriptRevision: saved.revision,
            } };
          } else {
            const ms = this.workspaceWrite.manuscripts.getManuscript(actor, body.input.manuscriptId);
            const fnInput = this.carriedDraft(principal, run, ms, body.input, body.passage);
            const footnoteId = this.newId();
            const sourceLink = this.workspaceFootnoteLink(principal, actor, ms.projectId, fnInput.sourceLink);
            const updatedBlocks = ms.content.blocks.map((block, index) => {
              if (index !== fnInput.blockIndex - 1) return block;
              return placeManuscriptNote(block, { type: "footnote", id: footnoteId, text: fnInput.text, ...(sourceLink ? { sourceLink } : {}) }, fnInput.afterText);
            });
            const updatedDoc: ManuscriptDocumentV1 = { ...ms.content, blocks: updatedBlocks };
            const saved = this.workspaceWrite.manuscripts.updateManuscript(actor, fnInput.manuscriptId, {
              content: updatedDoc, preservePriorRevision: true, expectedAccountId: actor.id,
              revision: fnInput.expectedRevision,
              changeSummary: fnInput.changeSummary || "AI 助手插入核验脚注",
              createRevisionSnapshot: true,
            });
            outcome = {
              metadataVersion: null,
              privateOcrResult: null,
              privateOcrBook: null,
              researchWorkspace: {
                action: "insert_manuscript_footnote",
                projectId: saved.projectId,
                manuscriptId: saved.id,
                manuscriptRevision: saved.revision,
                footnoteId,
              },
            };
          }
        } else if (body.input.operation === "catalogue_patch") {
          if (this.deviceCatalogue) throw new DeviceWriteReady();
          const write = catalogueWrite(body.input, body.proposal.after);
          const saved = this.metadata.updateReviewedCatalogue(this.actor(principal), body.input.libraryId, body.input.target.resourceId,
            body.input.expectedRecordVersion, write.metadata, hash(["agent",operationKey]), write.profile);
          outcome = { metadataVersion: saved.metadataVersion, privateOcrResult: null, privateOcrBook: null };
        } else if (body.input.operation === "ocr_correction") {
          const saved = this.localOcr.correct(principal.accountId, body.input.resultId, { revision: body.input.resultRevision, correctedText: body.input.correctedText });
          outcome = { metadataVersion: null, privateOcrResult: { id: saved.id, revision: saved.revision }, privateOcrBook: null };
        } else if (isCloudOcrStart(body.input)) {
          const saved = this.localOcr.startCloudBook(principal.accountId, {
            clientRequestId: `agent-cloud-ocr-${operationKey}`,
            deviceId: body.input.deviceId,
            resourceId: body.input.target.resourceId,
            sourceId: body.input.target.sourceId,
            pageCount: body.input.pageCount,
            purpose: body.input.purpose,
            consentConfirmed: true,
          });
          outcome = { metadataVersion: null, privateOcrResult: null, privateOcrBook: { id: saved.id, state: saved.state, version: this.bookSnapshot(principal, saved.id).version } };
        } else if (isOcrBookControl(body.input)) {
          const saved = this.localOcr.controlBook(principal.accountId, body.input.bookId, body.input.bookControlAction);
          outcome = { metadataVersion: null, privateOcrResult: null, privateOcrBook: { id: saved.id, state: saved.state, version: this.bookSnapshot(principal, saved.id).version } };
        } else {
          const cloudConsent = current.cloudResumeBinding ? { consentConfirmed: true, providerBinding: current.cloudResumeBinding } : undefined;
          const saved = this.localOcr.controlBook(principal.accountId, body.input.bookId, "resume", body.input.deviceId, cloudConsent);
          outcome = { metadataVersion: null, privateOcrResult: null, privateOcrBook: { id: saved.id, state: saved.state, version: this.bookSnapshot(principal, saved.id).version } };
        }
      } catch (error) {
        if (error instanceof ManuscriptError) return fail(error.code === "conflict" ? "version_conflict" : error.code === "invalid_input" ? "invalid_input" : "not_found_or_forbidden", error.reason);
        if (error instanceof MetadataError) return fail(error.code === "concurrent_change" ? "version_conflict" : "not_found_or_forbidden");
        if (error instanceof LocalOcrError) {
          if (["concurrent_change", "request_inactive"].includes(error.code)) return fail("version_conflict");
          if (error.code === "limit_exceeded") return fail("budget_exhausted");
          if (["provider_unavailable", "device_unavailable", "device_offline"].includes(error.code)) return fail("capability_unavailable");
          return fail("not_found_or_forbidden");
        }
        throw error;
      }
      return this.recordCommit(principal,run,row,approvalId,operationKey,context.toolCallId,body,outcome);
    });
  }
  /** A retry first recovers the original cloud receipt. The read-only recovery path never submits a write. */
  async commitWithCatalogue(principal: ResearchAgentPrincipal, context: CoreExecutionContext | null,
    proposalId: string, approvalId: string, operationKey: string, recover = false): Promise<ResearchOperationReceipt | null> {
    const local = () => context ? recover ? this.findCommitted(context,proposalId,approvalId,operationKey) : this.commit(context,proposalId,approvalId,operationKey)
      : this.commitDesktopOcrCatalogue(principal,proposalId,approvalId,operationKey).receipt;
    if (!this.deviceCatalogue && !this.deviceReview && !this.graphAccess && !this.workspaceWrite?.deviceLinks) return local();
    id(proposalId); id(approvalId); id(operationKey);
    const row = this.proposal(principal,proposalId), {input,proposal} = JSON.parse(row.body_json) as PrivateProposal;
    if ((isWorkspaceWrite(input) && requiresWorkspaceSources(input) && this.workspaceWrite?.deviceLinks) ||
        (isWorkstationWrite(input) && input.workstationWriteAction === 'create_scholarly_link' && this.graphAccess)) {
      if (!context || context.runId !== row.run_id) return fail("approval_mismatch");
      return this.withOperationSource(principal,row.run_id,input,local);
    }
    const review=isReviewWrite(input) && this.deviceReview;
    if (!review && (!isCatalogue(input) || !this.deviceCatalogue)) return local();
    const approval = this.approval(row);
    if (row.auth_revision !== principal.authRevision || approval.auth_revision !== principal.authRevision || approval.id !== approvalId ||
      approval.operation_key !== operationKey || approval.proposal_digest !== row.digest || context && context.runId !== row.run_id)
      return fail(approval.state === "pending" ? "approval_required" : "approval_mismatch");
    const account=principal.accountId;
    type Outcome=ResearchOperationReceipt["outcome"];
    const remote=async (apply:boolean):Promise<Outcome|null>=>{
      if (review && isReviewWrite(input)) {
        const result=await review.result(account,input,operationKey,row.digest,proposal.before,apply);
        return result && {metadataVersion:null,privateOcrResult:null,privateOcrBook:null,
          workstationWrite:{action:input.workstationWriteAction,result}};
      }
      if (!isCatalogue(input) || !this.deviceCatalogue) return fail("tool_not_allowed");
      const operation={libraryId:input.libraryId,target:input.target,operationKey,proposalDigest:row.digest};
      const metadataVersion=await this.deviceCatalogue.result(account,operation,
        apply ? {expectedRecordVersion:input.expectedRecordVersion,...catalogueWrite(input,proposal.after)} : undefined);
      return metadataVersion===null ? null : {metadataVersion,privateOcrResult:null,privateOcrBook:null};
    };
    const dispatch=async () => {
      const run = this.boundRun(principal,row.run_id);
      if (context && (context.authenticatedAccountId !== principal.accountId || context.authRevision !== principal.authRevision)) return fail("approval_mismatch");
      this.authorizeCached(principal,run,input);
      if (Boolean(context) === isDesktopOcrCatalogue(run,input)) return fail("tool_not_allowed");
      if (context) {
        this.store.inRunTransaction(context,requireOperationScope);
        const sameCall = this.database.prepare<[string,string],{operation_key:string}>(
          "SELECT operation_key FROM research_agent_operation_receipts WHERE run_id=? AND tool_call_id=?").get(row.run_id,context.toolCallId);
        if (sameCall && sameCall.operation_key !== operationKey) return fail("idempotency_conflict");
      }
      const localReceipt = this.database.prepare<[string,string],ReceiptRow>("SELECT * FROM research_agent_operation_receipts WHERE account_id=? AND operation_key=?")
        .get(principal.accountId,operationKey);
      if (localReceipt) {
        if (localReceipt.proposal_id !== proposalId || localReceipt.approval_id !== approvalId || localReceipt.proposal_digest !== row.digest) return fail("idempotency_conflict");
        return this.receipt(localReceipt);
      }
      let claim = this.dispatched(approvalId);
      let outcome = claim ? await remote(false) : null;
      if (!outcome) {
        if (recover) return null;
        const call = context?.toolCallId ?? row.tool_call_id;
        const prepare = () => this.withDeviceEvidence(principal,row.run_id,input.evidenceReceiptIds,() => this.persistence.runInTransaction(() => {
          try { return {receipt:local()}; } catch (error) { if (!(error instanceof DeviceWriteReady)) throw error; }
          const existing = this.dispatched(approvalId);
          if (existing) return {claim:existing};
          if (this.database.prepare("SELECT 1 FROM device_catalogue_dispatches WHERE run_id=? AND tool_call_id=?").get(row.run_id,call)) return fail("idempotency_conflict");
          this.database.prepare("INSERT INTO device_catalogue_dispatches VALUES(?,?,?)").run(approvalId,row.run_id,call);
          return {claim:{tool_call_id:call}};
        }));
        // An unanswered dispatch may never have reached the server. Recheck
        // the full preview before resending if there is no durable receipt.
        const prepared = claim && review && isReviewWrite(input)
          ? await review.withTarget(account,input,prepare,true) : await prepare();
        if ("receipt" in prepared) return prepared.receipt ?? null;
        claim = prepared.claim;
        try { outcome = await remote(true); }
        catch (error) {
          if (error instanceof ResearchToolError && error.code !== "outcome_unknown")
            this.database.prepare("DELETE FROM device_catalogue_dispatches WHERE approval_id=?").run(approvalId);
          throw error;
        }
      }
      if (!outcome || !claim) return fail("outcome_unknown");
      const toolCall = claim.tool_call_id;
      return this.persistence.runInTransaction(() => {
        const current = this.boundRun(principal,row.run_id), active = this.approval(row);
        const cached = this.database.prepare<[string,string],ReceiptRow>("SELECT * FROM research_agent_operation_receipts WHERE account_id=? AND operation_key=?")
          .get(principal.accountId,operationKey);
        if (cached) return this.receipt(cached);
        if (active.state !== "approved" || active.operation_key !== operationKey) return fail("approval_mismatch");
        const receipt = this.recordCommit(principal,current,row,approvalId,operationKey,toolCall,{input,proposal},outcome);
        if (!context && current.pendingApprovalIds.filter(x => x !== approvalId).length === 0 && !TERMINAL.has(current.status)) {
          this.settleDesktopOcrCatalogueRun(row.run_id,principal.accountId,"completed");
          if (current.envelope.devicePageOcr) this.store.transientOcr?.discard(row.run_id);
        }
        this.database.prepare("DELETE FROM device_catalogue_dispatches WHERE approval_id=?").run(approvalId);
        return receipt;
      });
    };
    if (review && isReviewWrite(input)) {
      if (!context || context.runId!==row.run_id) return fail("approval_mismatch");
      // A committed edit can change the target. Recover its receipt under
      // current access without demanding the old text or submitting it again.
      const sent=!!this.dispatched(approvalId) || approval.state==="consumed" || recover;
      return review.withTarget(account,input,dispatch,!sent);
    }
    if (!this.deviceCatalogue || !isCatalogue(input)) return fail("tool_not_allowed");
    return this.deviceCatalogue.withTarget(account,{libraryId:input.libraryId,target:input.target},dispatch);
  }
  private recordCommit(principal: ResearchAgentPrincipal, run: AgentRunState, row: ProposalRow, approvalId: string, operationKey: string,
    callId: string, body: PrivateProposal, outcome: ResearchOperationReceipt["outcome"]): ResearchOperationReceipt {
    const receiptId = this.newId(), committedAt = this.now().toISOString();
    this.database.prepare("INSERT INTO research_agent_operation_receipts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(receiptId,principal.accountId,row.run_id,
      callId,row.tool_call_id,row.id,approvalId,operationKey,row.digest,body.input.operation,canonical(body.input.target),
      hash(body.proposal.before),hash(body.proposal.after),canonical(outcome),committedAt);
    this.database.prepare("UPDATE research_agent_human_approvals SET state='consumed',consumed_at=? WHERE id=? AND state='approved'").run(committedAt,approvalId);
    this.updateRunLists(row.run_id,principal.accountId,run.pendingApprovalIds.filter(x=>x!==approvalId),[...run.completedOperationReceiptIds,receiptId]);
    this.event(row.run_id,principal.accountId,row.id,approvalId,"consumed");
    return this.receipt(this.database.prepare<[string],ReceiptRow>("SELECT * FROM research_agent_operation_receipts WHERE id=?").get(receiptId)!);
  }
  private authorizeCached(principal: ResearchAgentPrincipal, run: AgentRunState, input: OperationInput): MetadataDetail | undefined {
    const actor = this.actor(principal);
    this.authorizeTarget(principal,run,input);
    try {
      if (isWorkstationWrite(input)) {
        // The adapter rechecks current account ownership and the frozen run scope above.
      } else if (isWorkspaceWrite(input)) {
        // Workspace ownership and Library source read rights were already verified by authorizeTarget -> authorizeWorkspaceWrite.
      } else if (input.operation === "catalogue_patch") {
        const detail = this.catalogueDetails(actor,input);
        if (!detail.canEditMetadata) return fail("not_found_or_forbidden");
        return detail;
      } else if (isPageRetry(input)) {
        // Durable task identity without a LocalOcr sweep. Task histories have bounded
        // retention; an immutable receipt stays readable under current source authority.
        const task = this.database.prepare<[string, string], { file_id: string; source_id: string; physical_page: number }>(
          "SELECT file_id,source_id,physical_page FROM personal_local_ocr_request_events WHERE account_id=? AND job_id=? ORDER BY sequence LIMIT 1")
          .get(principal.accountId, input.taskId);
        if (task && (task.file_id !== input.target.resourceId || task.source_id !== input.target.sourceId || task.physical_page !== input.physicalPage)) return fail("source_changed");
      } else if (isCloudOcrStart(input) || isDesktopOcr(input)) {
        // Target source authority is already rechecked by authorizeTarget above.
      } else if (isOcrBookControl(input) || input.operation === "ocr_retry") {
        // LocalOcr.book/bookEvents sweep mutable worker state. Receipt reads only
        // need current source authority and this account's durable job identity.
        const book = this.database.prepare<[string, string], { file_id: string; source_id: string }>("SELECT file_id,source_id FROM personal_local_ocr_book_jobs WHERE id=? AND account_id=?")
          .get(input.bookId, principal.accountId);
        if (!book) return fail("not_found_or_forbidden");
        if (book.file_id !== input.target.resourceId || book.source_id !== input.target.sourceId) return fail("source_changed");
      } else {
        const result = this.localOcr.result(principal.accountId, input.resultId);
        if (result.resourceId !== input.target.resourceId || result.sourceId !== input.target.sourceId || result.physicalPage !== input.physicalPage) return fail("source_changed");
      }
    } catch (error) {
      if (error instanceof MetadataError || error instanceof LocalOcrError) return fail("not_found_or_forbidden");
      throw error;
    }
  }
  private updateRunLists(runId: string, accountId: string, pending: string[], completed: string[]): void {
    if (pending.length > 64 || completed.length > 256 || new Set(pending).size !== pending.length || new Set(completed).size !== completed.length) return fail("budget_exhausted");
    if (this.database.prepare("UPDATE research_agent_runs SET pending_approvals_json=?,operation_receipts_json=?,revision=revision+1,updated_at=? WHERE id=? AND account_id=?")
      .run(canonical(pending), canonical(completed), this.now().toISOString(), runId, accountId).changes !== 1) return fail("not_found_or_forbidden");
  }
  private event(runId: string, accountId: string, proposalId: string, approvalId: string, state: "pending" | "approved" | "consumed" | "revoked"): void {
    const run = this.database.prepare<[string, string], { last_event_sequence: number; lease_epoch: number }>("SELECT last_event_sequence,lease_epoch FROM research_agent_runs WHERE id=? AND account_id=?").get(runId, accountId);
    if (!run || run.last_event_sequence >= RESEARCH_AGENT_LIMITS.events - 1) return fail("budget_exhausted");
    const sequence = run.last_event_sequence + 1;
    this.database.prepare("INSERT INTO research_agent_events VALUES(?,?,?,?,?,?)").run(runId, accountId, sequence, run.lease_epoch, "approval_state", canonical({ proposalId, approvalId, state }));
    this.database.prepare("UPDATE research_agent_runs SET last_event_sequence=? WHERE id=? AND account_id=?").run(sequence, runId, accountId);
  }
  private settleDesktopOcrCatalogueRun(runId: string, accountId: string, status: "completed" | "cancelled"): void {
    const run = this.database.prepare<[string, string], { last_event_sequence: number; lease_epoch: number }>("SELECT last_event_sequence,lease_epoch FROM research_agent_runs WHERE id=? AND account_id=?").get(runId, accountId);
    if (!run || run.last_event_sequence >= RESEARCH_AGENT_LIMITS.events - 1) return fail("budget_exhausted");
    const sequence = run.last_event_sequence + 1;
    const nextEpoch = run.lease_epoch + 1;
    this.database.prepare("UPDATE research_agent_runs SET status=?,revision=revision+1,lease_epoch=?,lease_expires_at=NULL,last_event_sequence=?,updated_at=? WHERE id=? AND account_id=?")
      .run(status, nextEpoch, sequence, this.now().toISOString(), runId, accountId);
    this.database.prepare("INSERT INTO research_agent_events VALUES(?,?,?,?,?,?)").run(runId, accountId, sequence, nextEpoch, "run_state", canonical({ status }));
  }
  private publicApproval(row: ApprovalRow, toolCallId: string): HumanApproval {
    if (row.operation_key === null || row.approved_at === null) return fail("approval_required");
    return { id: row.id, proposalId: row.proposal_id, proposalDigest: row.proposal_digest, accountId: row.account_id, runId: row.run_id,
      toolCallId, operationKey: row.operation_key, approvedAt: row.approved_at, expiresAt: row.expires_at, state: row.state };
  }
  private receipt(row: ReceiptRow): ResearchOperationReceipt {
    return { contractVersion: 1, id: row.id, accountId: row.account_id, runId: row.run_id, toolCallId: row.tool_call_id, proposalToolCallId: row.proposal_tool_call_id, proposalId: row.proposal_id,
      approvalId: row.approval_id, operationKey: row.operation_key, proposalDigest: row.proposal_digest, operation: row.operation,
      target: JSON.parse(row.target_json) as SourceVersion, beforeSha256: row.before_sha256, afterSha256: row.after_sha256,
      outcome: JSON.parse(row.outcome_json) as ResearchOperationReceipt["outcome"], committedAt: row.committed_at };
  }
}
