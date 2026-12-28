import { isSelectedHoldings } from "../drive/document-source.js";
import { projectHoldingId } from "../manuscripts/project-holdings.js";
import { GLOBAL_SEARCH_KINDS } from "../contracts/global-search.js";
import { RESEARCH_ATTACHMENT_FORMATS, isInvestigationSummary, runDeadlineTime, WORKSPACE_MODULES } from "./contracts.js";
import { createHash, randomUUID } from "node:crypto";
import type { Persistence } from "../persistence/contracts.js";
import { cachedPrepare, type SqliteDatabase } from "../persistence/sqlite/database.js";
import { isStrictEvidenceScope, scopedReferents, type ExplicitScope } from "./contracts.js";
import { desktopOcrScope, parseDesktopOcrReport } from "./desktop-ocr.js";
import { TOOL_CALL_RECEIPTS } from "./provider-model.js";
import { wordAnswerLocations, readerAnswerIssue, reversedQuotePage, withoutHistoricalReaderPreamble, withoutReaderReceiptIds } from "./reader-answer.js";
import type {
  AgentConversationSummary, AgentErrorCode, AgentRunState, ConversationContext, CoreExecutionContext, Json, ToolResult,
  ObjectReference, RunEnvelope, RunEvent, RunStatus, SourceReadReceipt, SourceVersion, WorkspaceContext,
} from "./contracts.js";

import { TRANSIENT_OCR_LIMITS, type ResearchTransientOcr } from "./transient-ocr.js";

export interface ResearchAgentPrincipal { accountId: string; authRevision: number }
export type SourceReadInput = Omit<SourceReadReceipt, "contractVersion" | "id" | "accountId" | "runId" | "toolCallId" | "issuedAt">;
export class ResearchAgentStoreError extends Error {
  constructor(readonly code: AgentErrorCode) { super(code); this.name = "ResearchAgentStoreError"; }
}
export const RESEARCH_AGENT_LIMITS = {
  // Technical ceilings matching migration 067, not usage quotas.
  conversationsPerAccount: 1000, runsPerConversation: 1000, messages: 2000, objects: 64,
  messageChars: 400_000, conversationBytes: 16_777_216, snapshotBytes: 262144, checkpointBytes: 16_777_216, outputBytes: 4_194_304,
  receiptBytes: 65536, events: 100_000, eventBytes: 8192, replayPage: 200, leaseMs: 60000,
  outputChunks: 100_000,
  maxDeadlineMs: 24 * 60 * 60 * 1000, maxEvidenceBytes: 32 * 1024 * 1024,
  // Loop protection for one turn, set far above what research needs (Owner, 18 November 2026: no limits on how hard the model works).
  modelSteps: 200, toolCalls: 1000,
} as const;
const ID = /^[A-Za-z0-9_-]{1,128}$/u, SHA = /^[a-f0-9]{64}$/u;
const STATUSES: RunStatus[] = ["queued", "running", "waiting_input", "waiting_approval", "waiting_client", "paused", "completed", "partial", "failed", "cancelled", "expired"];
const TERMINAL = new Set<RunStatus>(["completed", "partial", "failed", "cancelled", "expired"]);
function fail(code: AgentErrorCode): never { throw new ResearchAgentStoreError(code); }
type Obj = Record<string, unknown>;
function exact(value: unknown, keys: readonly string[], optional: readonly string[] = []): asserts value is Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null)
    || keys.some(key => !Object.hasOwn(value, key))
    || Reflect.ownKeys(value).some(key => typeof key !== "string" || (!keys.includes(key) && !optional.includes(key)))
    || Object.values(Object.getOwnPropertyDescriptors(value)).some(d => !Object.hasOwn(d, "value"))) fail("invalid_input");
}
function id(value: unknown): asserts value is string { if (typeof value !== "string" || !ID.test(value)) fail("invalid_input"); }
function num(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER - 1): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) fail("invalid_input");
}
function str(value: unknown, max: number, empty = false): asserts value is string {
  if (typeof value !== "string" || (!empty && !value.length) || value.length > max || !value.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) fail("invalid_input");
}
function bool(value: unknown): asserts value is boolean { if (typeof value !== "boolean") fail("invalid_input"); }
function one(value: unknown, values: readonly unknown[]): void { if (!values.includes(value)) fail("invalid_input"); }
function ids(value: unknown, max: number): asserts value is string[] {
  if (!Array.isArray(value) || value.length > max) fail("invalid_input");
  for (const item of value) id(item);
  if (new Set(value).size !== value.length) fail("invalid_input");
}
function array(value: unknown, max: number): asserts value is unknown[] { if (!Array.isArray(value) || value.length > max) fail("invalid_input"); }
function nullableId(value: unknown): void { if (value !== null) id(value); }
function iso(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length !== 24 || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) fail("invalid_input");
}
function json(value: unknown, max: number): string {
  let nodes = 0, bytes = 0;
  const charge = (amount: number) => { bytes += amount; if (bytes > max) fail("invalid_input"); };
  function visit(v: unknown, depth: number): Json {
    if (++nodes > 20000 || depth > 20) fail("invalid_input");
    if (v === null || typeof v === "boolean") { charge(5); return v; }
    if (typeof v === "number") { if (!Number.isFinite(v)) fail("invalid_input"); charge(String(v).length); return v; }
    if (typeof v === "string") { str(v, max, true); charge(Buffer.byteLength(JSON.stringify(v), "utf8")); return v; }
    if (Array.isArray(v)) { charge(v.length + 2); return v.map(item => visit(item, depth + 1)); }
    if (typeof v !== "object" || v === null || ![Object.prototype, null].includes(Object.getPrototypeOf(v) as object | null)) fail("invalid_input");
    const out: { [key: string]: Json } = Object.create(null) as { [key: string]: Json };
    charge(2);
    for (const key of Object.keys(v).sort()) {
      if (["__proto__", "constructor", "prototype"].includes(key) || !key.length || key.length > 128) fail("invalid_input");
      charge(Buffer.byteLength(JSON.stringify(key), "utf8") + 2);
      const descriptor = Object.getOwnPropertyDescriptor(v, key);
      if (!descriptor || !Object.hasOwn(descriptor, "value")) fail("invalid_input");
      out[key] = visit(descriptor.value, depth + 1);
    }
    return out;
  }
  const result = JSON.stringify(visit(value, 0));
  if (Buffer.byteLength(result, "utf8") > max) fail("invalid_input");
  return result;
}
const digest = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

function runEnvelopeDigest(envelope: Omit<RunEnvelope, "referents">): string {
  return digest(json(envelope, RESEARCH_AGENT_LIMITS.snapshotBytes));
}
function boundSubmissionDigest(envelopeDigest: string, submissionDigest: string): string {
  if (typeof submissionDigest !== "string" || !SHA.test(submissionDigest)) fail("invalid_input");
  return digest(`research-agent-turn-v1:${envelopeDigest}:${submissionDigest}`);
}
function source(v: unknown): asserts v is SourceVersion {
  exact(v, ["resourceId", "artifactId", "artifactVersionId", "sourceId"]); for (const item of Object.values(v)) id(item);
}
function selection(v: unknown): void {
  exact(v, ["id", "revision", "source", "physicalPage", "textRevision", "start", "end"]);
  id(v.id); num(v.revision, 1); source(v.source); num(v.physicalPage, 1, 1000000); str(v.textRevision, 256); num(v.start, 0, 1000000); num(v.end, 1, 1000000);
  if (v.end <= v.start) fail("invalid_input");
}
function objects(v: unknown): asserts v is ObjectReference[] {
  array(v, RESEARCH_AGENT_LIMITS.objects);
  for (const obj of v) {
    if (!obj || typeof obj !== "object") fail("invalid_input");
    const kind = (obj as Obj).kind;
    if (kind === "source") { exact(obj, ["kind", "id", "source"]); source(obj.source); }
    else if (kind === "selection") { exact(obj, ["kind", "id", "selection"]); selection(obj.selection); }
    else if (kind === "task") { exact(obj, ["kind", "id", "taskKind"]); one(obj.taskKind, ["ocr", "catalogue"]); }
    else if (kind === "project") exact(obj, ["kind", "id"]);
    else fail("invalid_input");
    id(obj.id);
  }
  if (new Set(v.map(o => (o as Obj).id)).size !== v.length) fail("invalid_input");
}
function workspace(v: unknown, frozen = false): asserts v is WorkspaceContext {
  exact(v, ["contractVersion", "clientSessionId", "revision", "navigation", "reader", "tasks"], ["assistantMode"]);
  if (v.assistantMode !== undefined) one(v.assistantMode, ["chat", "deep"]);
  one(v.contractVersion, [1]); id(v.clientSessionId); num(v.revision, 0);
  exact(v.navigation, ["module", "libraryId", "projectId", "collectionId", "search"], ["researchProjectId", "manuscriptId", "word", "selectedHoldings", "savedSearchId", ...(frozen ? ["operationLibraryId"] : [])]);
  if (v.navigation.savedSearchId !== undefined) id(v.navigation.savedSearchId);
  if (v.navigation.selectedHoldings !== undefined) {
    if (v.navigation.module !== "library" || !v.navigation.libraryId || !isSelectedHoldings(v.navigation.selectedHoldings)) fail("invalid_input");
  }
  if (v.navigation.researchProjectId !== undefined) id(v.navigation.researchProjectId);
  if (v.navigation.manuscriptId !== undefined) {
    id(v.navigation.manuscriptId);
    if (v.navigation.researchProjectId === undefined) fail("invalid_input");
  }
  const word = v.navigation.word;
  if (word !== undefined) {
    exact(word, ["revision"], ["editionId","sharedId","blockId","blockIndex","anchor","reviewId","reviewKind"]);
    num(word.revision,1);
    for (const key of ["editionId","sharedId","blockId","reviewId"]) if (word[key] !== undefined) id(word[key]);
    if (word.reviewKind!==undefined && (word.editionId || !word.reviewId ||
        (word.reviewKind!=="comment" && word.reviewKind!=="revision"))) fail("invalid_input");
    if (word.blockIndex !== undefined) num(word.blockIndex,0,4999);
    if (v.navigation.savedSearchId || v.navigation.selectedHoldings || (word.editionId
      ? v.navigation.manuscriptId || v.navigation.researchProjectId || v.navigation.module !== "research" || v.reader
      : !v.navigation.manuscriptId || word.sharedId || !["reader","research"].includes(String(v.navigation.module)))) fail("invalid_input");
    const anchor=word.anchor;
    if (anchor !== undefined) {
      if (!word.blockId) fail("invalid_input");
      exact(anchor, ["start","end"], ["item","row","column","cellId","endBlockId","endRow","endColumn","endCellId"]);
      num(anchor.start);
      num(anchor.end);
      for (const key of ["item","row","column","endRow","endColumn"]) if (anchor[key] !== undefined) num(anchor[key]);
      for (const key of ["cellId","endBlockId","endCellId"]) if (anchor[key] !== undefined) id(anchor[key]);
      const cell = anchor.row !== undefined, span = anchor.endRow !== undefined;
      if (cell !== (anchor.column !== undefined) || span !== (anchor.endColumn !== undefined) ||
        (!cell && (anchor.cellId || span)) || (!span && anchor.endCellId) ||
        (cell && (!!anchor.endBlockId !== span || (span && anchor.endBlockId !== word.blockId))) ||
        (anchor.item !== undefined && (cell || anchor.endBlockId)) ||
        (!anchor.endBlockId && anchor.start>anchor.end)) fail("invalid_input");
    }
  }
  one(v.navigation.module, WORKSPACE_MODULES);
  nullableId(v.navigation.libraryId); nullableId(v.navigation.projectId); nullableId(v.navigation.collectionId);
  exact(v.navigation.search, ["query", "filters"]); str(v.navigation.search.query, 1000, true);
  const filters = v.navigation.search.filters;
  if (!filters || typeof filters !== "object" || Array.isArray(filters) || Object.keys(filters).length > 16) fail("invalid_input");
  for (const [key, values] of Object.entries(filters)) { id(key); array(values, 32); for (const item of values) str(item, 256); }
  if (v.navigation.module==="search") {
    if (v.reader || v.navigation.projectId || v.navigation.collectionId || v.navigation.researchProjectId ||
      v.navigation.savedSearchId || v.navigation.operationLibraryId) fail("invalid_input");
    const query=v.navigation.search.query;
    if (typeof query!=="string" || query.length>300 || query!==query.trim()) fail("invalid_input");
    exact(filters,[],query ? ["mode","kinds"] : []);
    for (const [key,values] of Object.entries(filters)) {
      if (!Array.isArray(values) || values.length!==1) fail("invalid_input");
      one(values[0],key==="mode" ? ["hybrid","exact"] : GLOBAL_SEARCH_KINDS);
    }
  }
  if (v.reader !== null) {
    exact(v.reader, ["source", "physicalPage", "selections", "nativeTextAvailable", "ocrResultId"]);
    source(v.reader.source); num(v.reader.physicalPage, 1, 1000000); bool(v.reader.nativeTextAvailable); nullableId(v.reader.ocrResultId);
    array(v.reader.selections, 16);
    for (const s of v.reader.selections) {
      selection(s);
      const item = s as { source: SourceVersion; physicalPage: number };
      if (json(item.source, 1024) !== json(v.reader.source, 1024) || item.physicalPage !== v.reader.physicalPage) fail("invalid_input");
    }
    if (new Set(v.reader.selections.map(s => (s as Obj).id)).size !== v.reader.selections.length) fail("invalid_input");
  }
  array(v.tasks, 32);
  for (const t of v.tasks) { exact(t, ["id", "kind", "source"]); id(t.id); one(t.kind, ["ocr", "catalogue"]); if (t.source !== null) source(t.source); }
}
/** The App Shell's advisory workspace shape (AR1a freezes only what Core then verifies). */
export function assertResearchWorkspace(v: unknown): asserts v is WorkspaceContext { workspace(v); }
export function assertResearchScope(scope: unknown): asserts scope is ExplicitScope {
  if (!scope || typeof scope !== "object") fail("invalid_input");
  const kind = (scope as Obj).kind;
  if (kind === "auto" || kind === "none" || kind === "reader_page" || kind === "reader_selection") exact(scope, ["kind"]);
  else if(kind==="shared_task"){
    exact(scope,["kind","shareId","taskId","readerId","sourceId","revision"]);
    id(scope.shareId);id(scope.taskId);id(scope.readerId);id(scope.sourceId);num(scope.revision,1);
  }
  else if (kind === "shared_page") {
    exact(scope, ["kind","shareId","noteId","readerId","sourceId","revision","physicalPage"]);
    id(scope.shareId); id(scope.noteId); id(scope.readerId); id(scope.sourceId); num(scope.revision,1); num(scope.physicalPage,1,1_000_000);
  }
  else if (kind === "library") { exact(scope, ["kind", "libraryId"]); id(scope.libraryId); }
  else if (kind === "objects") { exact(scope, ["kind", "objectIds"]); ids(scope.objectIds, 64); if (!scope.objectIds.length) fail("invalid_input"); }
  else if (kind === "project") { exact(scope, ["kind", "projectId"]); id(scope.projectId); }
  else fail("invalid_input");
}
function assertReadScope(envelope: RunEnvelope, data: Pick<SourceReadInput, "source" | "location" | "origin">): void {
  if (envelope.scope.kind === "none" || envelope.scope.kind === "shared_task" || envelope.scope.kind === "shared_page") fail("tool_not_allowed");
  const reader = envelope.workspace.reader;
  const catalogueMetadata = envelope.desktopOcrCatalogue === true && envelope.scope.kind === "reader_page"
    && data.origin.kind === "canonical_metadata" && data.location.kind === "metadata"
    && !!reader && json(data.source, 1024) === json(reader.source, 1024);
  if (data.origin.kind === "desktop_retained_ocr" && (envelope.scope.kind !== "reader_page" ||
    envelope.retainedDesktopOcrId !== data.origin.retentionId)) fail("tool_not_allowed");
  if (envelope.retainedDesktopOcrId && !catalogueMetadata && data.origin.kind !== "desktop_retained_ocr") fail("tool_not_allowed");
  if (!!envelope.devicePageOcr !== (data.origin.kind === "desktop_transient_ocr") && !catalogueMetadata) fail("tool_not_allowed");
  if (envelope.scope.kind !== "reader_page" && envelope.scope.kind !== "reader_selection") return;
  if (catalogueMetadata) return;
  const { location, origin } = data;
  if (!reader || location.kind !== "page_text" || location.physicalPage !== reader.physicalPage ||
      json(data.source, 1024) !== json(reader.source, 1024)) fail("tool_not_allowed");
  if (envelope.scope.kind === "reader_selection" && ((origin.kind !== "native_text" && origin.kind !== "shared_ocr") ||
      !reader.selections.some(selection => selection.textRevision === origin.pageTextId &&
        selection.start === location.start && selection.end === location.end))) fail("tool_not_allowed");
}

function envelope(v: unknown): asserts v is RunEnvelope {
  exact(v, ["contractVersion", "runId", "requestId", "turnId", "conversationId", "conversationRevision", "accountId", "workspace", "scope", "provider", "registryVersion", "budget"], ["referents", "webEnabled", "attachment", "desktopOcr", "submissionReview", "retainedDesktopOcrId", "devicePageOcr", "desktopOcrCatalogue"]);
  one(v.contractVersion, [1]); for (const key of ["runId", "requestId", "turnId", "conversationId", "accountId", "registryVersion"]) id(v[key]);
  num(v.conversationRevision, 1); workspace(v.workspace,true);
  if (v.devicePageOcr !== undefined) {
    exact(v.devicePageOcr, ["digest", "textBytes", "truncated"],["correctionRevision"]);
    if (v.devicePageOcr.correctionRevision !== undefined) num(v.devicePageOcr.correctionRevision,2);
    str(v.devicePageOcr.digest, 64);
    if (!SHA.test(v.devicePageOcr.digest)) fail("invalid_input");
    num(v.devicePageOcr.textBytes, 1, TRANSIENT_OCR_LIMITS.textBytes);
    bool(v.devicePageOcr.truncated);
  }
  assertResearchScope(v.scope);
  if (v.webEnabled !== undefined) bool(v.webEnabled);
  const scope = v.scope;
  if (v.attachment !== undefined) {
    exact(v.attachment,["digest","format","records","bytes"],["cataloguePreview"]);
    if (v.attachment.cataloguePreview!==undefined) {
      const preview=v.attachment.cataloguePreview;
      exact(preview,["matched","flagged","notices"],["ready"]);
      num(preview.matched); num(preview.flagged,0,preview.matched); num(preview.notices);
      if (preview.ready!==undefined) num(preview.ready,0,preview.matched);
      if ((scope.kind!=="auto" && scope.kind!=="library") || !["csv","xlsx","tsv"].includes(String(v.attachment.format))
        || preview.matched>Number(v.attachment.records)) fail("invalid_input");
    }
    str(v.attachment.digest,64);
    if (!SHA.test(v.attachment.digest) || !["auto","none","library","project","objects"].includes(scope.kind)
      || v.submissionReview || v.devicePageOcr || v.retainedDesktopOcrId || v.desktopOcr) fail("invalid_input");
    one(v.attachment.format,RESEARCH_ATTACHMENT_FORMATS);
    num(v.attachment.bytes,1,Number.MAX_SAFE_INTEGER);
    num(v.attachment.records,1,Number.MAX_SAFE_INTEGER);
  }
  if (v.workspace.navigation.operationLibraryId !== undefined) {
    id(v.workspace.navigation.operationLibraryId);
    if (scope.kind !== "auto" || !v.workspace.reader || v.workspace.navigation.module !== "reader" ||
        v.workspace.navigation.libraryId !== null || !v.workspace.navigation.collectionId) fail("invalid_input");
  }
  if (v.workspace.navigation.selectedHoldings !== undefined && scope.kind !== "auto") fail("invalid_input");
  if (v.workspace.navigation.word?.editionId && scope.kind !== "auto") fail("invalid_input");
  const writingProject = v.workspace.navigation.researchProjectId;
  if (v.workspace.navigation.savedSearchId !== undefined && (v.workspace.navigation.module !== "research" ||
    (scope.kind !== "auto" && (scope.kind !== "project" || scope.projectId !== writingProject)))) fail("invalid_input");
  if (writingProject !== undefined && scope.kind !== "auto" && (scope.kind !== "project" || scope.projectId !== writingProject)) fail("invalid_input");
  if (v.submissionReview !== undefined && (v.submissionReview!==true || scope.kind!=="none" || v.webEnabled || v.desktopOcr)) fail("invalid_input");
  if (v.retainedDesktopOcrId !== undefined) {
    id(v.retainedDesktopOcrId);
    if (scope.kind !== "reader_page") fail("invalid_input");
  }
  if (v.desktopOcrCatalogue !== undefined) {
    if (v.desktopOcrCatalogue !== true || scope.kind !== "reader_page" || (!v.devicePageOcr && !v.retainedDesktopOcrId) || !v.workspace.navigation.libraryId) fail("invalid_input");
  }
  if (v.desktopOcr !== undefined) {
    if (!desktopOcrScope(scope)) fail("invalid_input");
    try { parseDesktopOcrReport(v.desktopOcr); } catch { fail("invalid_input"); }
  }
  if (v.webEnabled === true && (scope.kind === "shared_task" || scope.kind === "shared_page" || scope.kind === "reader_page" || scope.kind === "reader_selection")) fail("invalid_input");
  if (isStrictEvidenceScope(scope)) {
    const { navigation, reader, tasks } = v.workspace;
    if (tasks.length || navigation.search.query || Object.keys(navigation.search.filters).length) fail("invalid_input");
    if (scope.kind === "none") {
      if (navigation.module !== "research" || reader || navigation.libraryId || navigation.projectId || navigation.collectionId) fail("invalid_input");
    } else if (navigation.module !== "reader" || !reader || reader.selections.length || reader.ocrResultId || reader.nativeTextAvailable) {
      fail("invalid_input");
    }
  }
  exact(v.provider, ["profileId", "profileRevision", "credentialRevision", "usageApprovalRevision", "dialect", "model"], ["thinkingMode"]);
  id(v.provider.profileId); num(v.provider.profileRevision, 1); num(v.provider.credentialRevision); num(v.provider.usageApprovalRevision, 1);
  one(v.provider.dialect, ["openai_chat_completions", "anthropic_messages", "openai_responses", "google_gemini"]); str(v.provider.model, 512);
  if (v.devicePageOcr && (scope.kind !== "reader_page" || v.retainedDesktopOcrId || v.provider.dialect !== "openai_chat_completions")) fail("invalid_input");
  if (v.provider.thinkingMode !== undefined) one(v.provider.thinkingMode, ["off", "low", "high", "max"]);
  exact(v.budget, ["maxModelSteps", "maxToolCalls", "maxInputTokens", "maxOutputTokens", "maxEvidenceBytes", "deadline"]);
  num(v.budget.maxModelSteps, 1, RESEARCH_AGENT_LIMITS.modelSteps); num(v.budget.maxToolCalls, 1, RESEARCH_AGENT_LIMITS.toolCalls); num(v.budget.maxInputTokens, 1, 1_000_000_000);
  num(v.budget.maxOutputTokens, 1, 1_000_000_000); num(v.budget.maxEvidenceBytes, 1, RESEARCH_AGENT_LIMITS.maxEvidenceBytes); if (v.budget.deadline !== null) iso(v.budget.deadline);
  if (v.referents !== undefined) objects(v.referents);
  json(v, RESEARCH_AGENT_LIMITS.snapshotBytes);
}
function readInput(v: unknown): asserts v is SourceReadInput {
  exact(v, ["source", "visibility", "origin", "location", "contentSha256", "contentBytes"]);
  source(v.source); one(v.visibility, ["source_inherited", "account_private"]); str(v.contentSha256, 64);
  if (!SHA.test(v.contentSha256)) fail("invalid_input"); num(v.contentBytes, 0, RESEARCH_AGENT_LIMITS.receiptBytes);
  if (v.contentBytes === 0 && v.contentSha256 !== digest("")) fail("invalid_input");
  const o = v.origin;
  if (!o || typeof o !== "object") fail("invalid_input");
  const kind = (o as Obj).kind;
  if (kind === "native_text" || kind === "shared_ocr") {
    exact(o, ["kind", "pageTextId", "textDigest", "producerRevision"], kind === "shared_ocr" ? ["corrected","contributor"] : []);
    id(o.pageTextId); str(o.textDigest, 64); if (!SHA.test(o.textDigest)) fail("invalid_input");
    str(o.producerRevision, 256, kind === "native_text");
    if (kind === "shared_ocr") {
      bool(o.corrected);
      if (o.corrected) { str(o.contributor,256); if (o.producerRevision !== o.pageTextId) fail("invalid_input"); }
      else if (o.contributor !== undefined) fail("invalid_input");
    }
    if (v.visibility !== "source_inherited") fail("invalid_input");
  } else if (kind === "private_ocr") {
    exact(o, ["kind", "resultId", "resultRevision", "corrected", "verification"]);
    id(o.resultId); num(o.resultRevision, 1); bool(o.corrected); one(o.verification, ["client_rendered_unverified"]);
    if (v.visibility !== "account_private") fail("invalid_input");
  } else if (kind === "desktop_retained_ocr") {
    exact(o, ["kind", "retentionId", "truncated"]);
    id(o.retentionId); bool(o.truncated);
    if (v.visibility !== "account_private") fail("invalid_input");
  } else if (kind === "desktop_transient_ocr") {
    exact(o, ["kind", "truncated"],["correctionRevision"]); bool(o.truncated);
    if (o.correctionRevision !== undefined) num(o.correctionRevision,2);
    if (v.visibility !== "account_private") fail("invalid_input");
  } else if (kind === "canonical_metadata") { exact(o, ["kind", "version"]); id(o.version); }
  else if (kind === "task_events") { exact(o, ["kind", "revision"]); num(o.revision, 1); }
  else fail("invalid_input");
  const l = v.location;
  if (["native_text", "shared_ocr", "private_ocr", "desktop_retained_ocr", "desktop_transient_ocr"].includes(kind as string)) {
    exact(l, ["kind", "physicalPage", "start", "end"]); one(l.kind, ["page_text"]); num(l.physicalPage, 1, 1000000); num(l.start, 0, 1000000); num(l.end, 0, 1000000);
    if (l.end < l.start) fail("invalid_input");
    if (v.contentBytes < l.end - l.start || (v.contentBytes === 0 && l.end !== l.start)) fail("invalid_input");
  } else if (kind === "canonical_metadata") {
    exact(l, ["kind", "metadataVersion", "fields"]); one(l.kind, ["metadata"]); id(l.metadataVersion); ids(l.fields, 64);
    if (l.metadataVersion !== (o as Obj).version || !l.fields.length) fail("invalid_input");
  } else {
    exact(l, ["kind", "taskKind", "taskId", "attemptId", "firstSequence", "lastSequence"]); one(l.kind, ["task_events"]);
    one(l.taskKind, ["ocr_request", "ocr_book"]); id(l.taskId); nullableId(l.attemptId);
    num(l.firstSequence, 1); num(l.lastSequence, 1); if (l.lastSequence < l.firstSequence) fail("invalid_input");
  }
  json(v, 8192);
}
interface ConversationRow { id: string; account_id: string; request_digest: string; revision: number; messages_json: string; objects_json: string }
// A rollback must leave unknown and newer envelopes intact.
const retiredRegistry = (version: string) => version === "research-automatic-v1" || version === "research-catalogue-v2"
  || /^research-tools-v(?:2[5-9]|[3-5][0-9]|6[0-5])$/u.test(version);
interface RunRow {
  id: string; account_id: string; conversation_id: string; request_digest: string; auth_revision: number; envelope_json: string;
  status: RunStatus; revision: number; lease_epoch: number; lease_expires_at: string | null; last_event_sequence: number;
  evidence_bytes: number; operation_receipts_json: string; pending_approvals_json: string; checkpoint_id: string | null;
  private_checkpoint_json: string | null; private_output: string;
}
/** A run's fence: everything except the checkpoint and answer columns, which grow to megabytes over a long run and are read only where used. */
type RunFence = Omit<RunRow, "private_checkpoint_json" | "private_output">;
const RUN_FENCE_COLUMNS = "id,account_id,conversation_id,request_digest,auth_revision,envelope_json,status,revision,lease_epoch,lease_expires_at,last_event_sequence,evidence_bytes,operation_receipts_json,pending_approvals_json,checkpoint_id";
interface ReadRow {
  id: string; account_id: string; run_id: string; tool_call_id: string; payload_digest: string; resource_id: string; artifact_id: string; artifact_version_id: string; source_id: string;
  visibility: SourceReadReceipt["visibility"]; origin_json: string; location_json: string; content_sha256: string; content_bytes: number; issued_at: string;
}
type EventInput = { type: "tool_state" | "evidence_state" | "approval_state"; payload: Json };
/** Synchronous Core storage. Does not execute tools, read source text, call a model or authorize a provider. */
export class ResearchAgentStore {
  private readonly now: () => Date;
  private readonly createId: () => string;
  readonly transientOcr: ResearchTransientOcr | undefined;
  private readonly receiptView: "device_agent_source_reads" | "research_agent_source_reads";
  private readonly deviceReader: import("./project-scope.js").DeviceReaderAuthority | undefined;
  constructor(private readonly database: SqliteDatabase, private readonly persistence: Persistence,
    options: { now?: () => Date; createId?: () => string; transientOcr?: ResearchTransientOcr; deviceReader?: import("./project-scope.js").DeviceReaderAuthority } = {}) {
    this.sql = cachedPrepare(database);
    this.deviceReader = options.deviceReader;
    this.receiptView = options.deviceReader ? "device_agent_source_reads" : "research_agent_source_reads";
    this.transientOcr = options.transientOcr;
    this.now = options.now ?? (() => new Date()); this.createId = options.createId ?? randomUUID;
  }
  private readonly sql: SqliteDatabase["prepare"];
  private stamp(): string { return this.now().toISOString(); }
  private newId(): string { const result = this.createId(); id(result); return result; }
  private transaction<T>(work: () => T): T { return this.persistence.runInTransaction(() => work()); }
  private principal(p: ResearchAgentPrincipal): void {
    exact(p, ["accountId", "authRevision"]); id(p.accountId); num(p.authRevision);
    const current = this.persistence.repositories.accounts.findById(p.accountId);
    if (!current || current.state !== "active" || current.authRevision !== p.authRevision) fail("not_found_or_forbidden");
  }
  private row(p: ResearchAgentPrincipal, runId: string): RunRow {
    this.principal(p); id(runId);
    return this.sql<[string, string], RunRow>("SELECT * FROM research_agent_runs WHERE id=? AND account_id=?").get(runId, p.accountId) ?? fail("not_found_or_forbidden");
  }
  private fence(p: ResearchAgentPrincipal, runId: string): RunFence {
    this.principal(p); id(runId);
    return this.sql<[string, string], RunFence>(`SELECT ${RUN_FENCE_COLUMNS} FROM research_agent_runs WHERE id=? AND account_id=?`).get(runId, p.accountId) ?? fail("not_found_or_forbidden");
  }
  private state(row: RunFence): AgentRunState {
    return { envelope: JSON.parse(row.envelope_json) as RunEnvelope, status: row.status, revision: row.revision, leaseEpoch: row.lease_epoch,
      lastEventSequence: row.last_event_sequence, completedOperationReceiptIds: JSON.parse(row.operation_receipts_json) as string[],
      pendingApprovalIds: JSON.parse(row.pending_approvals_json) as string[], checkpointId: row.checkpoint_id };
  }
  private context(c: CoreExecutionContext): RunFence;
  private context(c: CoreExecutionContext, full: true): RunRow;
  private context(c: CoreExecutionContext, full = false): RunFence | RunRow {
    exact(c, ["authenticatedAccountId", "authRevision", "runId", "toolCallId", "leaseEpoch", "signal"], ["pauseRequested", "pauseSignal"]);
    if (c.pauseSignal !== undefined && !(c.pauseSignal instanceof AbortSignal)) fail("invalid_input");
    if (c.pauseRequested !== undefined && typeof c.pauseRequested !== "function") fail("invalid_input");
    id(c.toolCallId); num(c.leaseEpoch, 1); if (!(c.signal instanceof AbortSignal)) fail("invalid_input");
    const p = { accountId: c.authenticatedAccountId, authRevision: c.authRevision }, row = full ? this.row(p, c.runId) : this.fence(p, c.runId);
    if (row.auth_revision !== c.authRevision) fail("lease_lost");
    if (c.signal.aborted || row.status === "cancelled") fail("cancelled");
    const e = JSON.parse(row.envelope_json) as RunEnvelope, time = this.now().getTime();
    if (runDeadlineTime(e.budget) <= time || row.status === "expired") fail("timeout");
    if (row.status !== "running" || row.lease_epoch !== c.leaseEpoch || row.lease_expires_at === null || Date.parse(row.lease_expires_at) <= time) fail("lease_lost");
    return row;
  }
  private conversation(p: ResearchAgentPrincipal, conversationId: string): ConversationContext {
    this.principal(p); id(conversationId);
    const row = this.sql<[string, string], ConversationRow>("SELECT * FROM research_agent_conversations WHERE id=? AND account_id=?").get(conversationId, p.accountId);
    if (!row) fail("not_found_or_forbidden");
    return { contractVersion: 1, conversationId: row.id, accountId: row.account_id, revision: row.revision,
      messages: JSON.parse(row.messages_json) as ConversationContext["messages"], objects: JSON.parse(row.objects_json) as ObjectReference[] };
  }
  createConversation(p: ResearchAgentPrincipal, input: { requestId: string; objects?: ObjectReference[] }): ConversationContext {
    exact(input, ["requestId"], ["objects"]); id(input.requestId); objects(input.objects ?? []);
    const objectJson = json(input.objects ?? [], 131072), requestDigest = digest(objectJson);
    return this.transaction(() => {
      this.principal(p);
      const previous = this.sql<[string, string], ConversationRow>("SELECT * FROM research_agent_conversations WHERE account_id=? AND request_id=?").get(p.accountId, input.requestId);
      if (previous) { if (previous.request_digest !== requestDigest) fail("idempotency_conflict"); return this.conversation(p, previous.id); }
      const count = this.sql<[string], { n: number }>("SELECT count(*) AS n FROM research_agent_conversations WHERE account_id=?").get(p.accountId)!.n;
      if (count >= RESEARCH_AGENT_LIMITS.conversationsPerAccount) fail("budget_exhausted");
      const result = this.newId(), time = this.stamp();
      this.sql("INSERT INTO research_agent_conversations VALUES(?,?,?,?,1,'[]',?,?,?)").run(result, p.accountId, input.requestId, requestDigest, objectJson, time, time);
      return this.conversation(p, result);
    });
  }
  requireConversation(p: ResearchAgentPrincipal, conversationId: string): void {
    this.transaction(() => {
      this.principal(p); id(conversationId);
      if (!this.sql<[string,string],{id:string}>("SELECT id FROM research_agent_conversations WHERE id=? AND account_id=?")
        .get(conversationId,p.accountId)) fail("not_found_or_forbidden");
    });
  }
  getConversation(p: ResearchAgentPrincipal, conversationId: string): ConversationContext {
    return this.transaction(() => this.conversationView(p, conversationId));
  }
  private conversationView(p: ResearchAgentPrincipal, conversationId: string): ConversationContext {
    const conversation = this.conversation(p, conversationId);
    const question = conversation.messages.findLast(message => message.role === "user");
    if (!question || question.runId !== null || conversation.messages.some(message =>
      message.role === "assistant" && message.turnId === question.turnId && message.runId !== null)) return conversation;
    // Session turns commit the question and its run together. Older stored questions leave runId empty;
    // project the matching Core run so reload can recover even if the start response never arrived.
    const run = this.sql<[string, string, string], { id: string }>(
      "SELECT id FROM research_agent_runs WHERE account_id=? AND conversation_id=? AND json_extract(envelope_json, '$.turnId')=? ORDER BY created_at DESC,id DESC LIMIT 1",
    ).get(p.accountId, conversationId, question.turnId);
    if (run) question.runId = run.id;
    return conversation;
  }
  saveConversation(p: ResearchAgentPrincipal, expectedRevision: number, next: ConversationContext): ConversationContext {
    exact(next, ["contractVersion", "conversationId", "revision", "accountId", "messages", "objects"]); one(next.contractVersion, [1]);
    num(expectedRevision, 1); num(next.revision, 1); id(next.accountId); objects(next.objects); array(next.messages, RESEARCH_AGENT_LIMITS.messages);
    const known = new Set(next.objects.map(o => o.id));
    for (const m of next.messages) {
      exact(m, ["id", "turnId", "role", "content", "state", "referencedObjectIds", "runId"]); id(m.id); id(m.turnId);
      one(m.role, ["user", "assistant"]); str(m.content, RESEARCH_AGENT_LIMITS.messageChars, true); one(m.state, ["complete", "incomplete", "cancelled", "failed"]);
      ids(m.referencedObjectIds, 64); nullableId(m.runId); if (m.referencedObjectIds.some(ref => !known.has(ref))) fail("invalid_input");
    }
    if (new Set(next.messages.map(m => m.id)).size !== next.messages.length) fail("invalid_input");
    const messageJson = json(next.messages, RESEARCH_AGENT_LIMITS.conversationBytes), objectJson = json(next.objects, 131072);
    return this.transaction(() => {
      const current = this.conversation(p, next.conversationId);
      if (next.accountId !== p.accountId) fail("not_found_or_forbidden");
      if (next.revision !== expectedRevision || current.revision !== expectedRevision) fail("version_conflict");
      for (const m of next.messages) if (m.runId !== null) {
        const r = this.row(p, m.runId), e = JSON.parse(r.envelope_json) as RunEnvelope;
        if (r.conversation_id !== current.conversationId || e.turnId !== m.turnId) fail("invalid_input");
      }
      this.sql("UPDATE research_agent_conversations SET messages_json=?,objects_json=?,revision=revision+1,updated_at=? WHERE id=? AND account_id=? AND revision=?")
        .run(messageJson, objectJson, this.stamp(), current.conversationId, p.accountId, expectedRevision);
      return this.conversation(p, current.conversationId);
    });
  }
  private runByRequest(p: ResearchAgentPrincipal, requestId: string): RunRow | undefined {
    this.principal(p);
    id(requestId);
    return this.sql<[string, string], RunRow>(
      "SELECT * FROM research_agent_runs WHERE account_id=? AND request_id=?",
    ).get(p.accountId, requestId);
  }
  /** Reads the exact committed turn with the account's current authority to view its history. */
  getTurn(p: ResearchAgentPrincipal, conversationId: string, requestId: string): { conversation: ConversationContext; run: AgentRunState } {
    return this.database.transaction(() => {
      id(conversationId);
      const row = this.runByRequest(p, requestId);
      if (!row || row.conversation_id !== conversationId) fail("not_found_or_forbidden");
      return { conversation: this.conversationView(p, conversationId), run: this.state(row) };
    })();
  }
  /** Session replays prove the original submission against the immutable stored envelope. */
  replaySubmittedRun(p: ResearchAgentPrincipal, requestId: string, submissionDigest: string): AgentRunState | null {
    return this.transaction(() => {
      const row = this.runByRequest(p, requestId);
      if (!row) return null;
      const run = this.state(row);
      const { referents: _storedReferents, ...envelope } = run.envelope;
      if (row.auth_revision !== p.authRevision || row.request_digest !== boundSubmissionDigest(runEnvelopeDigest(envelope), submissionDigest)) fail("idempotency_conflict");
      return run;
    });
  }
  createRun(p: ResearchAgentPrincipal, input: RunEnvelope, submissionDigest?: string, attachmentText?:string): AgentRunState {
    envelope(input);
    // Referents are always loaded from this account's stored conversation.
    const { referents: _untrustedReferents, ...supplied } = input;
    const envelopeDigest = runEnvelopeDigest(supplied);
    const requestDigest = submissionDigest === undefined ? envelopeDigest : boundSubmissionDigest(envelopeDigest, submissionDigest);
    return this.transaction(() => {
      if (input.accountId !== p.accountId) fail("not_found_or_forbidden");
      const previous = this.runByRequest(p, input.requestId);
      if (previous) { if (previous.request_digest !== requestDigest) fail("idempotency_conflict"); return this.state(previous); }
      if (this.sql("SELECT 1 FROM research_agent_runs WHERE id=?").get(input.runId)) fail("idempotency_conflict");
      const c = this.conversation(p, input.conversationId);
      if (c.revision !== input.conversationRevision) fail("version_conflict");
      const stored: RunEnvelope = { ...JSON.parse(json(supplied, RESEARCH_AGENT_LIMITS.snapshotBytes)), referents: scopedReferents(input.scope, c.objects) } as RunEnvelope;
      if (input.scope.kind === "objects" && input.scope.objectIds.some(objectId => !c.objects.some(o => o.id === objectId))) fail("context_unavailable");
      const time = this.now().getTime(), deadline = runDeadlineTime(input.budget);
      if (deadline <= time || (input.budget.deadline !== null && deadline - time > RESEARCH_AGENT_LIMITS.maxDeadlineMs)) fail("invalid_input");
      const active = this.sql<[string, string], { n: number }>("SELECT count(*) AS n FROM research_agent_runs WHERE account_id=? AND conversation_id=? AND status NOT IN ('completed','partial','failed','cancelled','expired')").get(p.accountId, c.conversationId)!.n;
      if (active) fail("context_conflict");
      const count = this.sql<[string, string], { n: number }>("SELECT count(*) AS n FROM research_agent_runs WHERE account_id=? AND conversation_id=?").get(p.accountId, c.conversationId)!.n;
      if (count >= RESEARCH_AGENT_LIMITS.runsPerConversation) fail("budget_exhausted");
      const stamp = this.stamp();
      this.sql("INSERT INTO research_agent_runs(id,account_id,conversation_id,request_id,request_digest,auth_revision,envelope_json,status,revision,lease_epoch,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'queued',1,0,?,?)")
        .run(input.runId, p.accountId, c.conversationId, input.requestId, requestDigest, p.authRevision, json(stored, RESEARCH_AGENT_LIMITS.snapshotBytes), stamp, stamp);
      if (input.attachment) {
        if (!attachmentText || createHash("sha256").update(attachmentText).digest("hex")!==input.attachment.digest) fail("invalid_input");
        this.sql("INSERT INTO research_turn_attachments(run_id,account_id,body) VALUES(?,?,?)").run(input.runId,p.accountId,attachmentText);
      }
      return this.state(this.row(p, input.runId));
    });
  }
  // A confirmed import can be reviewed while the model lease is paused.
  bibliographyForTurn(p:ResearchAgentPrincipal,runId:string) {
    const run=this.load(p,runId);
    const meta=run.envelope.attachment;
    if (!meta || !["bib","ris","json","txt"].includes(meta.format)) return fail("invalid_input");
    const row=this.sql<[string,string],{body:string}>("SELECT body FROM research_turn_attachments WHERE account_id=? AND run_id=?").get(p.accountId,runId);
    if (!row || createHash("sha256").update(row.body).digest("hex")!==meta.digest) return fail("source_changed");
    return row.body;
  }
  // A terminal run's upload is deliberately deleted. Only the account-bound,
  // read-only history context can attest to the original upload after cleanup.
  reviewedAttachment(context:CoreExecutionContext) {
    if (!this.historyReads.has(context)) return undefined;
    return this.inRunTransaction(context,run=>TERMINAL.has(run.status) ? run.envelope.attachment : undefined);
  }
  attachmentForRun(context:CoreExecutionContext) {
    return this.inRunTransaction(context,run=>{
      const meta=run.envelope.attachment;
      if (!meta) return fail("tool_not_allowed");
      const row=this.sql<[string,string],{body:string}>("SELECT body FROM research_turn_attachments WHERE account_id=? AND run_id=?")
        .get(context.authenticatedAccountId,context.runId);
      if (!row) return fail("context_unavailable");
      return {meta,text:row.body};
    });
  }
  load(p: ResearchAgentPrincipal, runId: string): AgentRunState { return this.transaction(() => this.state(this.row(p, runId))); }
  latestLibraryBatch(context: CoreExecutionContext, libraryId: string, kind: "cataloguing" | "ocr") {
    const principal = { accountId: context.authenticatedAccountId, authRevision: context.authRevision };
    return this.inRunTransaction(context, run => this.libraryBatches(principal, run.envelope.conversationId)
      .find(batch => batch.kind === kind && batch.libraryId === libraryId)?.batchId);
  }
  private libraryBatches(p: ResearchAgentPrincipal, conversationId: string) {
    this.principal(p);
    // Only expose the location of a successful operation. Counts and access are checked live by the Library.
    return this.sql<[string,string], {runId:string; kind:"cataloguing"|"ocr"; libraryId:string; batchId:string}>(
      `SELECT CASE c.tool_version WHEN 'library_cataloguing_v1' THEN 'cataloguing' ELSE 'ocr' END AS kind,
        r.id AS runId, json_extract(t.result_json,'$.value.libraryId') AS libraryId,
        json_extract(t.result_json,'$.value.batchId') AS batchId
      FROM research_agent_runs r JOIN research_agent_tool_calls c ON c.run_id=r.id AND c.account_id=r.account_id
      JOIN research_agent_tool_private t ON t.run_id=c.run_id AND t.call_id=c.call_id AND t.account_id=c.account_id
      WHERE r.account_id=? AND r.conversation_id=? AND c.state='succeeded'
        AND ((c.tool_version='library_cataloguing_v1' AND c.tool_name IN ('start_library_cataloguing','read_library_cataloguing_status')
              AND json_type(t.result_json,'$.value.batchId')='text')
          OR (c.tool_version='library_text_processing_v1' AND c.tool_name IN ('start_library_ocr','read_library_ocr_status')))
        AND json_extract(t.result_json,'$.ok')=1
      ORDER BY r.rowid DESC,c.rowid DESC`).all(p.accountId,conversationId);
  }
  conversationNavigation(p: ResearchAgentPrincipal, conversationId: string, federatedVersion: string) {
    this.principal(p);
    const rows=this.sql<[string,string,string], { run_id:string; tool_name:string }>(`
      SELECT DISTINCT c.run_id,c.tool_name FROM research_agent_runs r JOIN research_agent_tool_calls c
        ON c.run_id=r.id AND c.account_id=r.account_id
      WHERE r.account_id=? AND r.conversation_id=? AND c.state='succeeded' AND
        ((c.tool_name='federated_academic_search' AND c.tool_version=?) OR
         (c.tool_name IN ('locate_named_discussion','check_named_task_status') AND c.tool_version='v1' AND r.status='completed'))
    `).all(p.accountId,conversationId,federatedVersion);
    const toolRuns = this.sql<[string,string], {run_id:string}>(`
      SELECT r.id AS run_id FROM research_agent_runs r
      WHERE r.account_id=? AND r.conversation_id=? AND EXISTS (
        SELECT 1 FROM research_agent_events e WHERE e.account_id=r.account_id AND e.run_id=r.id
          AND e.type='tool_state' AND json_extract(e.payload_json,'$.toolName') <> 'load_research_tools'
      )
    `).all(p.accountId,conversationId);
    // Read the counts in the public events, never the private reports. A started investigation counts what is finished so far.
    const incompleteChecks = new Map<string, {missing:number; total:number}>();
    const investigations = this.sql<[string,string], {runId:string; summary:string}>(`
      SELECT r.id AS runId, json_extract(e.payload_json,'$.investigation') AS summary
      FROM research_agent_runs r JOIN research_agent_events e ON e.account_id=r.account_id AND e.run_id=r.id
      WHERE r.account_id=? AND r.conversation_id=? AND EXISTS (
        SELECT 1 FROM research_agent_tool_calls c WHERE c.account_id=r.account_id AND c.run_id=r.id
          AND c.tool_name='investigate_sources' AND c.state='succeeded'
      ) AND e.type='tool_state' AND json_extract(e.payload_json,'$.state')='completed' AND json_type(e.payload_json,'$.investigation')='object'
    `).all(p.accountId,conversationId);
    for (const {runId,summary} of investigations) {
      const check:unknown = JSON.parse(summary);
      if (!isInvestigationSummary(check)) continue;
      const counts = incompleteChecks.get(runId) ?? {missing:0,total:0};
      counts.total += check.total;
      counts.missing += check.total - check.reported;
      incompleteChecks.set(runId,counts);
    }
    const pageRuns = this.sql<[string,string], {run_id:string}>(`
      SELECT r.id AS run_id FROM research_agent_runs r
      WHERE r.account_id=? AND r.conversation_id=? AND r.status='completed' AND EXISTS (
        SELECT 1 FROM ${this.receiptView} p WHERE p.account_id=r.account_id AND p.run_id=r.id
          AND json_extract(p.location_json,'$.kind')='page_text'
          AND json_extract(p.origin_json,'$.kind')<>'desktop_transient_ocr'
      )
    `).all(p.accountId,conversationId);
    // A later revision must never be offered as the result of an earlier approval.
    type ManuscriptResult = NonNullable<ConversationContext["messages"][number]["manuscriptResults"]>[number];
    const manuscripts = new Map<string, ManuscriptResult[]>();
    const writes = this.sql<[string, string], ManuscriptResult & {runId: string}>(`
      SELECT DISTINCT r.id AS runId, m.id AS manuscriptId, m.revision, m.title
      FROM research_agent_runs r
      JOIN research_agent_operation_receipts o ON o.account_id=r.account_id AND o.run_id=r.id
      JOIN research_manuscripts m ON m.account_id=o.account_id
        AND m.id=json_extract(o.outcome_json,'$.researchWorkspace.manuscriptId')
        AND m.project_id=json_extract(o.outcome_json,'$.researchWorkspace.projectId')
        AND m.revision=json_extract(o.outcome_json,'$.researchWorkspace.manuscriptRevision')
      JOIN research_projects p ON p.account_id=m.account_id AND p.id=m.project_id
      WHERE r.account_id=? AND r.conversation_id=? AND m.archived_at IS NULL AND p.archived_at IS NULL
        AND p.status<>'archived' AND json_extract(o.outcome_json,'$.researchWorkspace.action')
          IN ('patch_manuscript_text','insert_manuscript_footnote')
      ORDER BY m.title,m.id
    `).all(p.accountId, conversationId);
    for (const {runId, ...result} of writes) {
      const results = manuscripts.get(runId) ?? [];
      results.push(result);
      manuscripts.set(runId, results);
    }
    // A read can offer the existing Save As dialog for the *open* edition.
    // A model statement alone cannot offer an export or select a different draft.
    const readWord=new Map<string,NonNullable<ConversationContext["messages"][number]["readWord"]>>();
    const reads=this.sql<[string,string],{runId:string;id:string;revision:number;shared:number;sharedId:string|null}>(`
      WITH opening AS (
        SELECT id AS runId,account_id,
          json_extract(envelope_json,'$.workspace.navigation.word.revision') AS initialRevision,
          json_extract(envelope_json,'$.workspace.navigation.word.editionId') AS editionId,
          json_extract(envelope_json,'$.workspace.navigation.word.sharedId') AS sharedId,
          json_extract(envelope_json,'$.workspace.navigation.manuscriptId') AS manuscriptId
        FROM research_agent_runs WHERE account_id=? AND conversation_id=? AND status='completed'
        ORDER BY rowid DESC LIMIT 1
      ), targets AS (
        SELECT opening.*,coalesce((
          SELECT max(json_extract(o.outcome_json,'$.workstationWrite.result.revision'))
          FROM research_agent_operation_receipts o
          WHERE o.account_id=opening.account_id AND o.run_id=opening.runId
            AND json_extract(o.outcome_json,'$.workstationWrite.action')='propose_shared_manuscript_patch'
            AND json_extract(o.outcome_json,'$.workstationWrite.result.entityId')=opening.editionId
        ),initialRevision) AS revision FROM opening WHERE initialRevision IS NOT NULL
      )
      SELECT DISTINCT r.runId, coalesce(r.editionId,r.manuscriptId) AS id,r.revision,
        r.editionId IS NOT NULL AS shared,r.sharedId
      FROM targets r JOIN research_agent_tool_calls c ON c.account_id=r.account_id AND c.run_id=r.runId
      JOIN research_agent_tool_private t USING(account_id,run_id,call_id)
      WHERE r.revision IS NOT NULL AND c.effect='read' AND c.state='succeeded'
        AND c.tool_name IN ('read_shared_manuscript_edition','read_manuscript_content')
        AND json_extract(t.result_json,'$.ok')=1 AND (
          (c.tool_name='read_shared_manuscript_edition'
            AND json_extract(t.result_json,'$.value.edition.id')=r.editionId
            AND json_extract(t.result_json,'$.value.edition.sharedId') IS r.sharedId
            AND json_extract(t.result_json,'$.value.edition.revision')=r.revision)
          OR (c.tool_name='read_manuscript_content'
            AND json_extract(t.result_json,'$.value.manuscript.manuscriptId')=r.manuscriptId
            AND json_extract(t.result_json,'$.value.manuscript.revision')=r.revision))`
      ).all(p.accountId,conversationId);
    for (const {runId,id,revision,shared,sharedId} of reads)
      if (!manuscripts.has(runId)) readWord.set(runId,{id,revision,shared:!!shared,...(sharedId && {sharedId})});
    const cataloguing = new Map<string, {libraryId:string; batchId:string}[]>();
    const ocr = new Map<string, {libraryId:string; batchId:string}[]>();
    const seen = new Set<string>();
    for (const {kind,runId,libraryId,batchId} of this.libraryBatches(p,conversationId)) {
      const key = kind + ":" + batchId;
      if (seen.has(key)) continue;
      seen.add(key);
      const target = kind === "ocr" ? ocr : cataloguing;
      const batches = target.get(runId) ?? [];
      batches.push({libraryId,batchId});
      target.set(runId,batches);
    }
    return {cataloguing, ocr, manuscripts, readWord, incompleteChecks, tools:new Set(toolRuns.map(row=>row.run_id)), pages:new Set(pageRuns.map(row=>row.run_id)), searches:new Set(rows.filter(r=>r.tool_name==="federated_academic_search").map(r=>r.run_id)),
      tasks:new Set(rows.filter(r=>r.tool_name==="check_named_task_status").map(r=>r.run_id)),
      discussions:new Set(rows.filter(r=>r.tool_name==="locate_named_discussion").map(r=>r.run_id))};
  }
  completedSharedTask(p:ResearchAgentPrincipal,runId:string) {
    const run=this.load(p,runId),scope=run.envelope.scope;
    if(run.status!=="completed" || scope.kind!=="shared_task")return fail("not_found_or_forbidden");
    const receipt=this.sql<[string,string],{verified:number}>(`SELECT 1 AS verified FROM research_agent_tool_calls c
      JOIN research_agent_tool_private t USING(account_id,run_id,call_id)
      WHERE c.account_id=? AND c.run_id=? AND c.tool_name='check_named_task_status' AND c.tool_version='v1'
      AND c.effect='read' AND c.state='succeeded' AND json_extract(t.result_json,'$.ok')=1 LIMIT 1`).get(p.accountId,runId);
    return receipt?scope:fail("not_found_or_forbidden");
  }
  completedDiscussion(p:ResearchAgentPrincipal,runId:string) {
    const run=this.load(p,runId), scope=run.envelope.scope;
    if (run.status!=="completed" || scope.kind!=="shared_page") return fail("not_found_or_forbidden");
    const receipt=this.sql<[string,string,number],{verified:number}>(`
      SELECT 1 AS verified FROM research_agent_tool_calls c JOIN research_agent_tool_private t USING (account_id,run_id,call_id)
      WHERE c.account_id=? AND c.run_id=? AND c.tool_name='locate_named_discussion' AND c.tool_version='v1'
        AND c.effect='read' AND c.state='succeeded' AND json_extract(t.result_json,'$.ok')=1
        AND json_extract(t.result_json,'$.value.physicalPage')=? LIMIT 1`).get(p.accountId,runId,scope.physicalPage);
    if (!receipt) return fail("not_found_or_forbidden");
    return scope;
  }
  publicWebReading(p:ResearchAgentPrincipal, runId:string, readId:string) {
    const {webEnabled,devicePageOcr,registryVersion}=this.load(p,runId).envelope;
    if (!webEnabled || devicePageOcr) return fail("not_found_or_forbidden");
    const row=this.sql<[string,string,string,string],{result_json:string}>(
      `SELECT t.result_json FROM research_agent_tool_calls c
       JOIN research_agent_tool_private t USING(account_id,run_id,call_id)
       WHERE c.account_id=? AND c.run_id=? AND c.registry_version=? AND c.tool_name='read_public_webpage'
         AND c.tool_version='public_webpage_read_v1' AND c.effect='read' AND c.state='succeeded'
         AND json_extract(t.result_json,'$.value.readId')=? LIMIT 1`
    ).get(p.accountId,runId,registryVersion,readId);
    if (!row) return null;
    const result=JSON.parse(row.result_json) as ToolResult<Json & import("../research-sources/public-web.js").PublicWebReadResponse>;
    return result.ok ? result.value : null;
  }
  externalSearchBatch(p: ResearchAgentPrincipal, runId: string, offset: number, toolVersion: string) {
    const run = this.load(p, runId);
    if (run.envelope.webEnabled !== true || run.envelope.devicePageOcr) fail("not_found_or_forbidden");
    // Count small call rows before reading one bounded private result from SQLite.
    const call = this.sql<[string,string,string,number], { call_id:string; total:number }>(`
      SELECT call_id,count(*) OVER () AS total FROM research_agent_tool_calls
      WHERE account_id=? AND run_id=? AND tool_version=? AND tool_name='federated_academic_search' AND state='succeeded'
      ORDER BY started_at,rowid LIMIT 1 OFFSET ?
    `).get(p.accountId, runId, toolVersion, offset);
    if (!call) fail("not_found_or_forbidden");
    const row = this.sql<[string,string,string], { result_json:string|null }>(
      "SELECT result_json FROM research_agent_tool_private WHERE account_id=? AND run_id=? AND call_id=?"
    ).get(p.accountId, runId, call.call_id);
    if (!row?.result_json) fail("not_found_or_forbidden");
    return { total: call.total, result: JSON.parse(row.result_json) as ToolResult<Json> };
  }
  claim(p: ResearchAgentPrincipal, runId: string, input: { expectedRevision: number; leaseMs: number }): AgentRunState {
    exact(input, ["expectedRevision", "leaseMs"]); num(input.expectedRevision, 1); num(input.leaseMs, 1, RESEARCH_AGENT_LIMITS.leaseMs);
    return this.transaction(() => {
      const row = this.row(p, runId), e = JSON.parse(row.envelope_json) as RunEnvelope, now = this.now().getTime();
      if (row.auth_revision !== p.authRevision || !this.supportsRegistry(e.registryVersion)) fail("lease_lost");
      if (TERMINAL.has(row.status)) fail(row.status === "cancelled" ? "cancelled" : "lease_lost");
      if (row.revision !== input.expectedRevision) fail("version_conflict");
      if (runDeadlineTime(e.budget) <= now) fail("timeout");
      if (row.lease_expires_at !== null && Date.parse(row.lease_expires_at) > now) fail("lease_lost");
      const expiry = new Date(Math.min(now + input.leaseMs, runDeadlineTime(e.budget))).toISOString();
      this.sql("UPDATE research_agent_runs SET status='running',revision=revision+1,lease_epoch=lease_epoch+1,lease_expires_at=?,updated_at=? WHERE id=?")
        .run(expiry, this.stamp(), row.id);
      const next = this.row(p, row.id); this.event(next, "run_state", { status: "running" }, true);
      return this.state(this.row(p, row.id));
    });
  }
  private readonly historyReads = new WeakMap<CoreExecutionContext, ResearchAgentPrincipal>();
  /** Registered read handlers can recheck an existing observation without acquiring an execution lease. */
  async observeHistory<T>(principal:ResearchAgentPrincipal, runId:string, callId:string, work:(context:CoreExecutionContext)=>Promise<T>):Promise<T> {
    this.load(principal,runId);
    const context=Object.freeze({authenticatedAccountId:principal.accountId,authRevision:principal.authRevision,runId,toolCallId:callId,leaseEpoch:0,signal:new AbortController().signal});
    this.historyReads.set(context,principal);
    try { const value=await work(context); this.load(principal,runId); return value; }
    finally { this.historyReads.delete(context); }
  }
  inRunTransaction<T>(context: CoreExecutionContext, work: (run: AgentRunState) => T): T {
    if (typeof work !== "function" || work.constructor.name === "AsyncFunction") fail("invalid_input");
    const observer=this.historyReads.get(context);
    if(observer) {
      // Synchronous scope only. No peer can use the connection while query_only is set.
      // Mutating handlers and run lifecycle methods still require a live execution context.
      const queryOnly=this.database.pragma("query_only",{simple:true});
      this.database.pragma("query_only=ON");
      try { return this.database.transaction(()=>work(this.state(this.row(observer,context.runId)))).deferred(); }
      finally { if(!queryOnly) this.database.pragma("query_only=OFF"); }
    }
    return this.transaction(() => {
      const row = this.context(context), result = work(this.state(row));
      if (result !== null && (typeof result === "object" || typeof result === "function") && typeof (result as { then?: unknown }).then === "function") fail("invalid_input");
      this.context(context);
      return result;
    });
  }
  renew(context: CoreExecutionContext, leaseMs: number): AgentRunState {
    num(leaseMs, 1, RESEARCH_AGENT_LIMITS.leaseMs);
    return this.inRunTransaction(context, () => {
      const row = this.context(context), e = JSON.parse(row.envelope_json) as RunEnvelope;
      const expiry = new Date(Math.min(this.now().getTime() + leaseMs, runDeadlineTime(e.budget))).toISOString();
      this.sql("UPDATE research_agent_runs SET lease_expires_at=?,revision=revision+1,updated_at=? WHERE id=?").run(expiry, this.stamp(), row.id);
      return this.state(this.context(context));
    });
  }
  cancel(p: ResearchAgentPrincipal, runId: string, expectedRevision: number, chatDraft?: string): AgentRunState {
    num(expectedRevision, 1);
    return this.transaction(() => {
      const row = this.row(p, runId);
      if (TERMINAL.has(row.status)) return this.state(row);
      if (row.revision !== expectedRevision) fail("version_conflict");
      const envelope = JSON.parse(row.envelope_json) as RunEnvelope;
      if (chatDraft && row.status === "running" && envelope.scope.kind === "none" && !envelope.webEnabled &&
          Buffer.byteLength(row.private_output + chatDraft, "utf8") <= RESEARCH_AGENT_LIMITS.outputBytes) {
        this.sql("UPDATE research_agent_runs SET private_output=? WHERE id=?").run(row.private_output + chatDraft.toWellFormed(), row.id);
      }
      return this.stop(p, row, "cancelled");
    });
  }
  private servingRegistry?: string;
  /** Fence abandoned turns before accepting approvals. Only read the envelopes of unfinished runs. */
  expireRetiredRuns(current: string): void {
    this.servingRegistry = current;
    const candidates = this.sql<[], { id: string; account_id: string; version: string }>(
      `SELECT id,account_id,json_extract(envelope_json,'$.registryVersion') AS version FROM research_agent_runs
        WHERE status IN ('queued','running','waiting_input','waiting_approval','waiting_client','paused')`).all();
    for (const { id, account_id, version } of candidates) {
      if (version === current || !retiredRegistry(version)) continue;
      this.transaction(() => {
        const account = this.persistence.repositories.accounts.findById(account_id);
        if (account?.state !== "active") return;
        this.expireRetiredRun({ accountId: account_id, authRevision: account.authRevision }, id, current);
      });
    }
  }
  supportsRegistry(version: string): boolean {
    return this.servingRegistry === undefined || version === this.servingRegistry;
  }
  /** A previous process may still own the lease. Recheck under the same transaction as the terminal event. */
  expireRetiredRun(p: ResearchAgentPrincipal, runId: string, current: string): AgentRunState {
    return this.transaction(() => {
      const row = this.row(p, runId), run = this.state(row);
      if (TERMINAL.has(row.status) || run.envelope.registryVersion === current || !retiredRegistry(run.envelope.registryVersion)
        || row.lease_expires_at && Date.parse(row.lease_expires_at) > this.now().getTime()) return run;
      return this.stop(p, row, "failed", "registry_retired");
    });
  }
  /** Reconcile only this authenticated account's abandoned run; no resident scheduler. */
  recover(p: ResearchAgentPrincipal, runId: string, expectedRevision: number): AgentRunState {
    num(expectedRevision, 1);
    return this.transaction(() => {
      const row = this.row(p, runId);
      if (TERMINAL.has(row.status)) return this.state(row);
      if (row.revision !== expectedRevision) fail("version_conflict");
      const e = JSON.parse(row.envelope_json) as RunEnvelope, now = this.now().getTime();
      if (runDeadlineTime(e.budget) <= now) return this.stop(p, row, "expired");
      if (row.auth_revision !== p.authRevision) return this.stop(p, row, "failed");
      if (row.lease_expires_at !== null && Date.parse(row.lease_expires_at) <= now) return this.stop(p, row, e.devicePageOcr ? "expired" : "paused");
      fail("lease_lost");
    });
  }
  private stop(p: ResearchAgentPrincipal, row: RunRow, status: RunStatus, reason?: string): AgentRunState {
    if (TERMINAL.has(status)) this.transientOcr?.discard(row.id);
    this.sql("UPDATE research_agent_runs SET status=?,revision=revision+1,lease_epoch=lease_epoch+1,lease_expires_at=NULL,updated_at=? WHERE id=?").run(status, this.stamp(), row.id);
    this.event(this.row(p, row.id), "run_state", reason ? { status, reason } : { status }, true);
    this.settleTranscript(p, this.row(p, row.id));
    return this.state(this.row(p, row.id));
  }
  /**
   * A finished turn's answer joins its conversation in the same transaction as the terminal state, so later turns can give it to the
   * model. Only a turn whose question is in the conversation gets a reply; a reply that cannot fit is left in the run's private output.
   */
  private settleTranscript(p: ResearchAgentPrincipal, row: RunRow): void {
    if (!TERMINAL.has(row.status)) return;
    const turnId = (JSON.parse(row.envelope_json) as RunEnvelope).turnId;
    const c = this.sql<[string, string], ConversationRow>("SELECT * FROM research_agent_conversations WHERE id=? AND account_id=?").get(row.conversation_id, p.accountId);
    if (!c) return;
    const messages = JSON.parse(c.messages_json) as ConversationContext["messages"];
    if (messages.length >= RESEARCH_AGENT_LIMITS.messages || !messages.some(m => m.role === "user" && m.turnId === turnId)
      || messages.some(m => m.role === "assistant" && m.runId === row.id)) return;
    const state = row.status === "completed" ? "complete" : row.status === "cancelled" ? "cancelled" : row.status === "failed" ? "failed" : "incomplete";
    const clip = (text: string, units: number) => { const cut = text.slice(0, Math.max(0, units)); return /[\uD800-\uDBFF]$/u.test(cut) ? cut.slice(0, -1) : cut; };
    for (let units: number = RESEARCH_AGENT_LIMITS.messageChars; ; units = Math.floor(units / 2)) {
      const content = row.private_output.length > units ? `${clip(row.private_output, units - 4)} […]` : row.private_output;
      const encoded = JSON.stringify([...messages, { id: `reply_${row.id}`.slice(0, 128), turnId, role: "assistant", content, state, referencedObjectIds: [], runId: row.id }]);
      if (Buffer.byteLength(encoded, "utf8") <= RESEARCH_AGENT_LIMITS.conversationBytes) {
        this.sql("UPDATE research_agent_conversations SET messages_json=?,revision=revision+1,updated_at=? WHERE id=? AND account_id=?").run(encoded, this.stamp(), c.id, p.accountId);
        return;
      }
      if (units < 64) return;
    }
  }
  /** Private transcript projection for reconnect; never copied into operational events. */
  appendOutput(context: CoreExecutionContext, delta: string, chunk: { id: string; expectedOffsetUnits: number }): { turnId: string; content: string; state: RunStatus } {
    str(delta, 32768);
    exact(chunk,["id","expectedOffsetUnits"]); id(chunk.id); num(chunk.expectedOffsetUnits,0,RESEARCH_AGENT_LIMITS.outputBytes);
    return this.inRunTransaction(context, run => {
      if (run.envelope.devicePageOcr) fail("tool_not_allowed");
      const row = this.context(context, true), hash = digest(delta);
      const previous = this.sql<[string,string],{offset_units:number;length_units:number;payload_digest:string}>(
        "SELECT offset_units,length_units,payload_digest FROM research_agent_output_chunks WHERE run_id=? AND chunk_id=?").get(row.id,chunk.id);
      if(previous) {
        if(previous.offset_units!==chunk.expectedOffsetUnits || previous.length_units!==delta.length || previous.payload_digest!==hash) fail("idempotency_conflict");
        return {turnId:run.envelope.turnId,content:row.private_output,state:row.status};
      }
      if(chunk.expectedOffsetUnits!==row.private_output.length) fail("version_conflict");
      const count=this.sql<[string],{n:number}>("SELECT count(*) AS n FROM research_agent_output_chunks WHERE run_id=?").get(row.id)!.n;
      if(count>=RESEARCH_AGENT_LIMITS.outputChunks) fail("budget_exhausted");
      const text = row.private_output + delta;
      if (Buffer.byteLength(text, "utf8") > RESEARCH_AGENT_LIMITS.outputBytes) fail("budget_exhausted");
      this.sql("INSERT INTO research_agent_output_chunks VALUES(?,?,?,?,?,?)")
        .run(row.id,row.account_id,chunk.id,chunk.expectedOffsetUnits,delta.length,hash);
      this.sql("UPDATE research_agent_runs SET private_output=?,updated_at=? WHERE id=?").run(text, this.stamp(), row.id);
      return { turnId: run.envelope.turnId, content: text, state: row.status };
    });
  }
  privateOutput(p: ResearchAgentPrincipal, runId: string): { turnId: string; content: string; state: RunStatus } {
    return this.transaction(() => {
      const row = this.row(p, runId), envelope = JSON.parse(row.envelope_json) as RunEnvelope;
      const transient = envelope.devicePageOcr && this.transientOcr?.get(p, runId);
      return { turnId: envelope.turnId, content: envelope.devicePageOcr ? (row.status === "completed" && transient ? transient.answer : "") : row.private_output, state: row.status };
    });
  }
  private wordAnswer(p:ResearchAgentPrincipal,runId:string,nav:WorkspaceContext["navigation"],content:string) {
    const word=nav.word;
    if (!word) return content;
    // Only translate explicit labels for the open document and project.
    // Bare references, URLs and identifiers quoted from other works are unchanged.
    content=content.replace(/(^|[\s(（，,])(?:the )?(manuscript|project|edition|文稿|课题|项目|共享稿)(?: ?ID|编号)?[:： \t]*[`"']?([a-z0-9_-]{8,128})[`"']?(?=$|[\s).,;:!?。，、；：！？）])/giu,
      (raw,prefix:string,label:string,id:string)=>{
        const project=/^(?:project|课题|项目)$/iu.test(label);
        if (id!==(project ? nav.researchProjectId : word.editionId ?? nav.manuscriptId)) return raw;
        return prefix+(/^[a-z]/iu.test(label) ? "the current "+label.toLowerCase() : "当前"+label);
      });
    if (!/(?:block|paragraph|review ID|revision ID|段落|正文块|修订编号|批注编号|access ?scope|review ?digest|访问范围标识|审阅摘要值|word_(?:change_)?[a-f0-9]{64})/iu.test(content)) return content;
    const positions=new Map<string,number>();
    const bindings=new Set<string>();
    if (word.editionId && /[a-f0-9]{64}/iu.test(content)) {
      const rows=this.sql<[string,string,string,number],{scope:string;digest:string}>(`
        SELECT json_extract(t.result_json,'$.value.edition.accessScope') AS scope,
          json_extract(t.result_json,'$.value.reviewDigest') AS digest
        FROM research_agent_tool_calls c JOIN research_agent_tool_private t USING(account_id,run_id,call_id)
        WHERE c.account_id=? AND c.run_id=? AND c.tool_name='read_shared_manuscript_edition' AND c.state='succeeded'
          AND json_extract(t.result_json,'$.ok')=1 AND json_extract(t.result_json,'$.value.edition.id')=?
          AND json_extract(t.result_json,'$.value.edition.revision')=?`).all(p.accountId,runId,word.editionId,word.revision);
      for (const {scope,digest} of rows) {bindings.add(scope);bindings.add(digest);}
    }
    if (!/(?:block|paragraph|段落|正文块)/iu.test(content)) return wordAnswerLocations(content,positions,word.reviewId,bindings);
    if (word.editionId) {
      // The device has no copy of the shared database. Use only the pages
      // actually read by this member in this run, including their page offset.
      const rows=this.sql<[string,string,string,number],{id:string;n:number}>(`
        SELECT json_extract(b.value,'$.id') AS id, b.key+1+coalesce(json_extract(t.input_json,'$.startBlock'),0) AS n
        FROM research_agent_tool_calls c JOIN research_agent_tool_private t USING(account_id,run_id,call_id),
          json_each(t.result_json,'$.value.edition.document.blocks') b
        WHERE c.account_id=? AND c.run_id=? AND c.tool_name='read_shared_manuscript_edition' AND c.state='succeeded'
          AND json_extract(t.result_json,'$.ok')=1 AND json_extract(t.result_json,'$.value.edition.id')=?
          AND json_extract(t.result_json,'$.value.edition.revision')=?`).all(p.accountId,runId,word.editionId,word.revision);
      for (const {id,n} of rows) positions.set(id,n);
    } else if (nav.manuscriptId && nav.researchProjectId) {
      const rows=this.sql<[string,string,string,number],{id:string;n:number}>(`
        SELECT json_extract(b.value,'$.id') AS id,b.key+1 AS n FROM research_manuscripts m
        JOIN research_projects p ON p.account_id=m.account_id AND p.id=m.project_id,json_each(m.content_json,'$.blocks') b
        WHERE m.account_id=? AND m.id=? AND m.project_id=? AND m.revision=?
          AND m.archived_at IS NULL AND p.archived_at IS NULL AND p.status<>'archived'`
      ).all(p.accountId,nav.manuscriptId,nav.researchProjectId,word.revision);
      for (const {id,n} of rows) positions.set(id,n);
    }
    return wordAnswerLocations(content,positions,word.reviewId,bindings);
  }
  /** Public projection for both current and historical Reader answers. The
   * stored provider checkpoint, tool records and read receipts stay intact. */
  readerAnswerView(p: ResearchAgentPrincipal, runId: string, content: string) {
    return this.transaction(() => {
      const row = this.row(p, runId);
      const ids = content ? this.receiptIds(p, runId) : [];
      const envelope = JSON.parse(row.envelope_json) as RunEnvelope;
      if (envelope.scope.kind !== "reader_page") {
        const page = row.status==="completed" && content===row.private_output ? reversedQuotePage(row.private_checkpoint_json) : undefined;
        return {content:this.wordAnswer(p,runId,envelope.workspace.navigation,withoutReaderReceiptIds(content,ids)),
          ...(page && {reversedQuotePage:page})};
      }
      const checkpoint = row.private_checkpoint_json === null ? null : JSON.parse(row.private_checkpoint_json) as Json;
      if (envelope.devicePageOcr) return { content: withoutReaderReceiptIds(content, ids), issue: readerAnswerIssue(checkpoint) };
      const raw = row.private_output;
      const answer = withoutReaderReceiptIds(withoutHistoricalReaderPreamble(raw, checkpoint, ids), ids);
      if (content === raw) content = answer;
      else if (content.endsWith(" […]") && raw.startsWith(content.slice(0, -4))) {
        const limit = content.length - 4;
        const cut = answer.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
        content = cut.length < answer.length ? `${cut} […]` : answer;
      } else content = withoutReaderReceiptIds(content, ids);
      return { content, issue: readerAnswerIssue(checkpoint) };
    });
  }
  checkpoint(context: CoreExecutionContext, expectedRevision: number, next: AgentRunState, privateCheckpoint?: Json, finalAnswer?: string,
    failureReason?: string): AgentRunState {
    num(expectedRevision, 1);
    if (failureReason !== undefined && ((next.status !== "failed" && next.status !== "partial" && next.status !== "paused") || !ID.test(failureReason))) fail("invalid_input");
    exact(next, ["envelope", "status", "revision", "leaseEpoch", "lastEventSequence", "completedOperationReceiptIds", "pendingApprovalIds", "checkpointId"]);
    one(next.status, STATUSES); num(next.revision, 1); num(next.leaseEpoch); num(next.lastEventSequence);
    ids(next.completedOperationReceiptIds, 256); ids(next.pendingApprovalIds, 64); nullableId(next.checkpointId);
    const device = !!next.envelope.devicePageOcr;
    const safeIssue = device ? readerAnswerIssue(privateCheckpoint ?? null) : undefined;
    const checkpointJson = device ? (safeIssue ? json({ owner: "academiccloud.ai-sdk.core.v1", readerAnswerIssue: safeIssue }, 1000) : null)
      : privateCheckpoint === undefined ? undefined : json(privateCheckpoint, RESEARCH_AGENT_LIMITS.checkpointBytes);
    const principal = { accountId: context.authenticatedAccountId, authRevision: context.authRevision };
    const result = this.transaction(() => {
      const row = this.context(context, true);
      if (row.revision !== expectedRevision || next.revision !== expectedRevision) fail("version_conflict");
      if (json(next.envelope, RESEARCH_AGENT_LIMITS.snapshotBytes) !== json(JSON.parse(row.envelope_json), RESEARCH_AGENT_LIMITS.snapshotBytes)
        || next.leaseEpoch !== row.lease_epoch || next.lastEventSequence !== row.last_event_sequence || next.checkpointId !== row.checkpoint_id
        || json(next.completedOperationReceiptIds,32768) !== row.operation_receipts_json
        || json(next.pendingApprovalIds,16384) !== row.pending_approvals_json) fail("invalid_input");
      if (next.status === "queued" || next.status === "cancelled" || next.status === "expired") fail("invalid_input");
      if (finalAnswer !== undefined) {
        if (next.status !== "completed" && next.status !== "partial") fail("invalid_input");
        if (device) {
          if (next.status !== "completed" || !this.transientOcr?.get(principal, row.id)) fail("context_unavailable");
          if (Buffer.byteLength(finalAnswer) > TRANSIENT_OCR_LIMITS.outputBytes) fail("budget_exhausted");
        } else if ((JSON.parse(row.envelope_json) as RunEnvelope).scope.kind === "reader_page") {
          for (let start = 0; start < finalAnswer.length;) {
            let end = Math.min(start + 16000, finalAnswer.length);
            if (end < finalAnswer.length && /[\uD800-\uDBFF]/u.test(finalAnswer[end - 1]!)) end--;
            this.appendOutput(context, finalAnswer.slice(start, end), { id: `reader-final-answer-${start}`, expectedOffsetUnits: row.private_output.length + start });
            start = end;
          }
        } else this.appendOutput(context, finalAnswer, { id: "core-final-answer", expectedOffsetUnits: 0 });
      }
      const relinquish = next.status !== "running";
      this.sql("UPDATE research_agent_runs SET status=?,revision=revision+1,lease_epoch=lease_epoch+?,lease_expires_at=?,operation_receipts_json=?,pending_approvals_json=?,checkpoint_id=?,private_checkpoint_json=?,updated_at=? WHERE id=?")
        .run(next.status, relinquish ? 1 : 0, relinquish ? null : row.lease_expires_at, json(next.completedOperationReceiptIds, 32768), json(next.pendingApprovalIds, 16384),
          checkpointJson == null ? row.checkpoint_id : this.newId(), checkpointJson === undefined ? row.private_checkpoint_json : checkpointJson, this.stamp(), row.id);
      const p = { accountId: context.authenticatedAccountId, authRevision: context.authRevision };
      // A failed run says why, so the researcher sees a reason instead of a bare failure.
      this.event(this.row(p, row.id), "run_state", failureReason ? { status: next.status, reason: failureReason } : { status: next.status }, true);
      this.settleTranscript(p, this.row(p, row.id));
      return this.state(this.row(p, row.id));
    });
    if (device) {
      if (result.status === "completed" && finalAnswer !== undefined) this.transientOcr?.complete(principal, context.runId, finalAnswer);
      else if (TERMINAL.has(result.status)) this.transientOcr?.discard(context.runId);
    }
    return result;
  }
  privateCheckpoint(p: ResearchAgentPrincipal, runId: string): Json | null {
    return this.transaction(() => { const row = this.row(p, runId); return row.private_checkpoint_json === null ? null : JSON.parse(row.private_checkpoint_json) as Json; });
  }
  appendEvent(context: CoreExecutionContext, input: EventInput): RunEvent {
    exact(input, ["type", "payload"]); const payload = input.payload;
    if (input.type === "tool_state") {
      exact(payload, ["toolCallId", "toolName", "state"], ["code", "receiptIds", "investigation"]);
      if (payload.investigation !== undefined && (payload.toolName !== "investigate_sources" ||
        payload.state === "failed" || !isInvestigationSummary(payload.investigation))) fail("invalid_input");
      id(payload.toolCallId); id(payload.toolName); one(payload.state, ["started", "completed", "failed"]);
      if (payload.code !== undefined) id(payload.code);
      if (payload.receiptIds !== undefined) ids(payload.receiptIds, 32);
    } else if (input.type === "evidence_state") { exact(payload, ["receiptId", "state"]); id(payload.receiptId); one(payload.state, ["read", "verified", "stale", "revoked"]); }
    else if (input.type === "approval_state") {
      exact(payload, ["proposalId", "state"], ["approvalId"]); id(payload.proposalId); if (payload.approvalId !== undefined) id(payload.approvalId); one(payload.state, ["pending", "approved", "consumed", "revoked"]);
    } else fail("invalid_input");
    return this.inRunTransaction(context, () => this.event(this.context(context), input.type, payload, false));
  }
  private event(row: RunFence, type: RunEvent["type"], payload: Json, internal: boolean): RunEvent {
    // Reserve the final bounded row for a terminal transition, including Stop.
    const terminal = internal && TERMINAL.has(row.status);
    if (row.last_event_sequence >= RESEARCH_AGENT_LIMITS.events - (terminal ? 0 : 1)) fail("budget_exhausted");
    const encoded = json(payload, RESEARCH_AGENT_LIMITS.eventBytes), seq = row.last_event_sequence + 1;
    this.sql("INSERT INTO research_agent_events VALUES(?,?,?,?,?,?)").run(row.id, row.account_id, seq, row.lease_epoch, type, encoded);
    this.sql("UPDATE research_agent_runs SET last_event_sequence=? WHERE id=?").run(seq, row.id);
    const e = JSON.parse(row.envelope_json) as RunEnvelope;
    return { contractVersion: 1, runId: row.id, turnId: e.turnId, clientSessionId: e.workspace.clientSessionId, workspaceRevision: e.workspace.revision,
      leaseEpoch: row.lease_epoch, sequence: seq, type, payload: JSON.parse(encoded) as Json };
  }
  events(p: ResearchAgentPrincipal, runId: string, afterSequence: number, limit = 100): RunEvent[] {
    num(afterSequence); num(limit, 1, RESEARCH_AGENT_LIMITS.replayPage);
    return this.transaction(() => {
      const row = this.row(p, runId); if (afterSequence > row.last_event_sequence) fail("context_conflict");
      const e = JSON.parse(row.envelope_json) as RunEnvelope;
      const rows = this.sql<[string, string, number, number], { sequence: number; lease_epoch: number; type: RunEvent["type"]; payload_json: string }>(
        "SELECT * FROM research_agent_events WHERE run_id=? AND account_id=? AND sequence>? ORDER BY sequence LIMIT ?").all(runId, p.accountId, afterSequence, limit);
      if (rows.length !== Math.min(limit, row.last_event_sequence - afterSequence) || rows.some((r, index) => r.sequence !== afterSequence + index + 1)) fail("context_conflict");
      return rows.map(r => ({ contractVersion: 1, runId, turnId: e.turnId, clientSessionId: e.workspace.clientSessionId, workspaceRevision: e.workspace.revision,
        leaseEpoch: r.lease_epoch, sequence: r.sequence, type: r.type, payload: JSON.parse(r.payload_json) as Json }));
    });
  }
  private receipt(row: ReadRow): SourceReadReceipt {
    return { contractVersion: 1, id: row.id, accountId: row.account_id, runId: row.run_id, toolCallId: row.tool_call_id,
      source: { resourceId: row.resource_id, artifactId: row.artifact_id, artifactVersionId: row.artifact_version_id, sourceId: row.source_id },
      visibility: row.visibility, origin: JSON.parse(row.origin_json) as SourceReadReceipt["origin"], location: JSON.parse(row.location_json) as SourceReadReceipt["location"],
      contentSha256: row.content_sha256, contentBytes: row.content_bytes, issuedAt: row.issued_at };
  }
  /** Unfinished work first, then recent conversations. Keep private previews bounded to the returned rows. */
  listConversations(p: ResearchAgentPrincipal, limit = 20, cursor?: string) {
    num(limit, 1, 100);
    // Both task groups sort below 2. Subsequent pages resume at the exact previous sort key.
    let boundary: [number, string, string] = [2, "", ""];
    if (cursor !== undefined) {
      str(cursor, 155);
      const [active, updatedAt, conversationId, extra] = cursor.split("|");
      if (extra !== undefined || (active !== "0" && active !== "1")) fail("invalid_input");
      iso(updatedAt);
      id(conversationId);
      boundary = [Number(active), updatedAt, conversationId];
    }
    return this.transaction(() => {
      this.principal(p);
      const now = this.stamp();
      return this.sql<[number, string, string, string, number, string, string, number, number], AgentConversationSummary>(`
        WITH recent AS MATERIALIZED (
          SELECT c.id, c.revision, c.updated_at, json_array_length(c.messages_json) AS messageCount, a.status AS activeStatus
          FROM research_agent_conversations c
          LEFT JOIN research_agent_runs a ON a.account_id=c.account_id AND a.conversation_id=c.id
            AND a.auth_revision=? AND a.status IN ('queued','running','waiting_input','waiting_approval','waiting_client','paused')
            AND (a.lease_expires_at>? OR (a.lease_expires_at IS NULL AND a.status<>'running'))
            AND (json_extract(a.envelope_json,'$.budget.deadline') IS NULL OR julianday(json_extract(a.envelope_json,'$.budget.deadline'))>julianday(?))
          WHERE c.account_id=? AND json_array_length(c.messages_json)>0
            AND ((a.status IS NOT NULL), c.updated_at, c.id) < (?, ?, ?)
          ORDER BY (a.status IS NOT NULL) DESC, c.updated_at DESC, c.id DESC LIMIT ?
        )
          SELECT r.id AS conversationId, r.revision, r.updated_at AS updatedAt, r.messageCount, r.activeStatus, terminal.status AS lastOutcome,
          coalesce(substr(CASE WHEN json_extract(c.messages_json, '$[0].role')='user'
            THEN json_extract(c.messages_json, '$[0].content')
            ELSE (SELECT json_extract(m.value, '$.content') FROM json_each(c.messages_json) m
              WHERE json_extract(m.value, '$.role')='user' ORDER BY m.key LIMIT 1) END, 1, 80), '') AS preview
        FROM recent r JOIN research_agent_conversations c ON c.id=r.id
          LEFT JOIN research_agent_runs terminal ON terminal.id=json_extract(c.messages_json, '$[#-1].runId')
            AND terminal.account_id=c.account_id AND terminal.conversation_id=c.id AND terminal.auth_revision=?
            AND terminal.status IN ('completed','partial','failed','cancelled','expired') AND r.activeStatus IS NULL
        ORDER BY (r.activeStatus IS NOT NULL) DESC, r.updated_at DESC, r.id DESC
        `).all(p.authRevision, now, now, p.accountId, ...boundary, limit, p.authRevision);
    });
  }
  /** Run ids of one conversation, oldest first (identifiers only). */
  conversationRunIds(p: ResearchAgentPrincipal, conversationId: string): string[] {
    return this.transaction(() => {
      this.conversation(p, conversationId);
      return this.sql<[string, string], { id: string }>("SELECT id FROM research_agent_runs WHERE account_id=? AND conversation_id=? ORDER BY created_at,id")
        .all(p.accountId, conversationId).map(row => row.id);
    });
  }
  /** Receipt ids a run recorded, in read order (identifiers only). */
  receiptIds(p: ResearchAgentPrincipal, runId: string): string[] {
    return this.transaction(() => {
      this.row(p, runId);
      return this.sql<[string, string], { id: string }>(`SELECT id FROM ${this.receiptView} WHERE account_id=? AND run_id=? ORDER BY rowid`)
        .all(p.accountId, runId).map(row => row.id);
    });
  }
  pageReceiptIds(p: ResearchAgentPrincipal, runId: string, page: { resourceId: string; sourceId: string; physicalPage: number }): string[] {
    return this.transaction(() => {
      if (this.row(p, runId).status !== "completed") fail("not_found_or_forbidden");
      return this.sql<[string, string, string, string, number], { id: string }>(`
        SELECT id FROM ${this.receiptView} WHERE account_id=? AND run_id=? AND resource_id=? AND source_id=?
        AND json_extract(location_json,'$.kind')='page_text' AND json_extract(location_json,'$.physicalPage')=? ORDER BY rowid DESC LIMIT 32
      `).all(p.accountId, runId, page.resourceId, page.sourceId, page.physicalPage).map(row => row.id);
    });
  }
  readPageLocators(p: ResearchAgentPrincipal, runId: string, offset: number, limit: number): { resourceId: string; sourceId: string; physicalPage: number }[] {
    return this.transaction(() => {
      if (this.row(p, runId).status !== "completed") fail("not_found_or_forbidden");
      return this.sql<[string,string,number,number], {resourceId:string;sourceId:string;physicalPage:number}>(`
        SELECT resource_id resourceId, source_id sourceId, json_extract(location_json,'$.physicalPage') physicalPage
        FROM ${this.receiptView} WHERE account_id=? AND run_id=?
        AND json_extract(location_json,'$.kind')='page_text'
        AND json_extract(origin_json,'$.kind')<>'desktop_transient_ocr'
        GROUP BY resource_id,source_id,physicalPage
        ORDER BY MIN(MIN(issued_at)) OVER (PARTITION BY resource_id,source_id),
                 resource_id,source_id,physicalPage LIMIT ? OFFSET ?
      `).all(p.accountId,runId,limit,offset);
    });
  }
  recordRead(context: CoreExecutionContext, input: SourceReadInput): SourceReadReceipt {
    return this.recordReads(context,[input])[0]!;
  }
  recordReads(context: CoreExecutionContext, inputs: readonly SourceReadInput[]): SourceReadReceipt[] {
    array(inputs,TOOL_CALL_RECEIPTS); if(!inputs.length)fail("invalid_input");
    for(const input of inputs)readInput(input);
    const encoded=json(inputs,RESEARCH_AGENT_LIMITS.snapshotBytes),payloadDigest=digest(encoded);
    const items=JSON.parse(encoded) as SourceReadInput[];
    return this.inRunTransaction(context,()=>{
      const row=this.context(context);
      const previous=this.sql<[string,string],{payload_digest:string;receipt_count:number}>(
        "SELECT payload_digest,receipt_count FROM research_agent_read_calls WHERE run_id=? AND tool_call_id=?").get(row.id,context.toolCallId);
      if(previous) {
        if(previous.payload_digest!==payloadDigest || previous.receipt_count!==items.length)fail("idempotency_conflict");
      } else {
        const calls=this.sql<[string],{n:number}>("SELECT count(*) AS n FROM research_agent_read_calls WHERE run_id=?").get(row.id)!.n;
        if(calls>=(JSON.parse(row.envelope_json) as RunEnvelope).budget.maxToolCalls)fail("budget_exhausted");
        this.sql("INSERT INTO research_agent_read_calls VALUES(?,?,?,?,?)")
          .run(row.id,row.account_id,context.toolCallId,payloadDigest,items.length);
      }
      return items.map((input,index)=>this.recordReadItem(context,input,payloadDigest,index));
    });
  }
  private recordReadItem(context: CoreExecutionContext, input: SourceReadInput, requestDigest: string, readIndex: number): SourceReadReceipt {
    readInput(input);
    const data = JSON.parse(json(input,8192)) as SourceReadInput;
    return this.inRunTransaction(context, run => {
      const row = this.context(context);
      const previous = this.sql<[string, string,number], ReadRow>(`SELECT * FROM ${this.receiptView} WHERE run_id=? AND tool_call_id=? AND read_index=?`).get(row.id, context.toolCallId,readIndex);
      if (previous && previous.payload_digest !== requestDigest) fail("idempotency_conflict");
      assertReadScope(run.envelope, data);
      const s = data.source;
      const indexed = data.origin.kind === "native_text" || data.origin.kind === "shared_ocr";
      const device = (data.origin.kind === "desktop_transient_ocr" || data.origin.kind === "private_ocr" || data.origin.kind === "canonical_metadata" || indexed)
        ? this.deviceReader?.(row.account_id,s.resourceId,s.sourceId) : null;
      if (device && (device.source.artifactId !== s.artifactId || device.source.artifactVersionId !== s.artifactVersionId)) fail("source_changed");
      const readable = device ? {library_id:device.libraryId} : this.sql<[string, string, string, string, string, string], { library_id: string | null }>(`
        SELECT l.id AS library_id FROM files f
        JOIN document_current_sources current ON current.file_id=f.id AND current.source_id=?
        JOIN scholarly_artifact_versions v ON v.stored_file_id=f.id AND v.owner_domain_id=f.owner_domain_id AND v.id=?
        JOIN scholarly_artifacts a ON a.id=v.artifact_id AND a.owner_domain_id=v.owner_domain_id AND a.id=? AND a.attachment_state='attached'
        JOIN ownership_domains d ON d.id=f.owner_domain_id LEFT JOIN libraries l ON l.owner_domain_id=d.id
        WHERE f.id=? AND f.state='active' AND ((d.kind='account' AND d.account_id=?) OR
          (d.kind='library' AND EXISTS(SELECT 1 FROM library_memberships m WHERE m.library_id=l.id AND m.account_id=?)))
      `).get(s.sourceId, s.artifactVersionId, s.artifactId, s.resourceId, row.account_id, row.account_id);
      if (!readable) fail("source_changed");
      if (run.envelope.scope.kind === "library" && readable.library_id !== run.envelope.scope.libraryId) fail("not_found_or_forbidden");
      const scopedProject = run.envelope.scope.kind === "project" ? run.envelope.scope.projectId
        : run.envelope.scope.kind === "reader_page" && readable.library_id === null
          ? run.envelope.workspace.navigation.projectId ?? run.envelope.workspace.navigation.collectionId : undefined;
      if (run.envelope.scope.kind === "project" && run.envelope.workspace.navigation.researchProjectId) {
        if (!readable.library_id || !projectHoldingId(this.database, row.account_id, run.envelope.scope.projectId,
          { libraryId: readable.library_id, resourceId: s.resourceId, sourceId: s.sourceId })) fail("not_found_or_forbidden");
      } else if (scopedProject !== undefined && (scopedProject === null || !this.sql(`SELECT 1 FROM personal_collections c
        JOIN personal_collection_items i ON i.collection_id=c.id AND i.account_id=c.account_id
        WHERE c.account_id=? AND c.id=? AND c.archived_at IS NULL AND i.file_id=?`)
        .get(row.account_id,scopedProject,s.resourceId)))fail("not_found_or_forbidden");
      if (run.envelope.scope.kind === "objects") {
        const allowed = run.envelope.referents.filter(o => run.envelope.scope.kind === "objects" && run.envelope.scope.objectIds.includes(o.id));
        if (!allowed.some(o => (o.kind === "source" && json(o.source, 1024) === json(s, 1024))
          || (o.kind === "selection" && json(o.selection.source, 1024) === json(s, 1024) &&
            (data.location.kind!=="page_text" || data.location.physicalPage===o.selection.physicalPage &&
              data.location.start>=o.selection.start && data.location.end<=o.selection.end)))) fail("not_found_or_forbidden");
      }
      if (previous) return this.receipt(previous);
      if (row.evidence_bytes + data.contentBytes > run.envelope.budget.maxEvidenceBytes) fail("budget_exhausted");
      const resultId = this.newId(), issuedAt = this.stamp();
      const insert = device
        ? "INSERT INTO device_source_reads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
        : "INSERT INTO research_agent_source_reads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
      this.sql(insert).run(resultId, row.account_id, row.id, context.toolCallId,readIndex, requestDigest, s.resourceId, s.artifactId, s.artifactVersionId,
        s.sourceId, data.visibility, json(data.origin, 2048), json(data.location, 4096), data.contentSha256, data.contentBytes, issuedAt,
        ...(device ? [device.libraryId] : []));
      this.sql("UPDATE research_agent_runs SET evidence_bytes=evidence_bytes+? WHERE id=?").run(data.contentBytes, row.id);
      this.event(this.context(context), "evidence_state", { receiptId: resultId, state: "read" }, false);
      return this.getReceipt(context, resultId);
    });
  }
  /** A prior device read supplies a locator only. The caller must recheck
   * current scope, membership and edition before using it. */
  deviceReadLocator(context:CoreExecutionContext,resourceId:string,physicalPage?:number) {
    if (!this.deviceReader) return null;
    return this.inRunTransaction(context,()=>this.sql<[string,string,string,number|null,number|null],SourceVersion & {libraryId:string}>(`
      SELECT verified_library_id AS libraryId, resource_id AS resourceId, source_id AS sourceId,
        artifact_id AS artifactId, artifact_version_id AS artifactVersionId FROM device_source_reads
      WHERE account_id=? AND run_id=? AND resource_id=? AND visibility='source_inherited'
      AND (? IS NULL OR (json_extract(location_json,'$.kind')='page_text' AND json_extract(location_json,'$.physicalPage')=?))
      ORDER BY rowid DESC LIMIT 1`).get(context.authenticatedAccountId,context.runId,resourceId,physicalPage??null,physicalPage??null) ?? null);
  }
  deviceReceiptLibrary(accountId: string, runId: string, receiptId: string): string | null {
    if (!this.deviceReader) return null;
    return this.sql<[string,string,string],{verified_library_id:string}>(`SELECT verified_library_id FROM device_source_reads
      WHERE account_id=? AND run_id=? AND id=?`).get(accountId,runId,receiptId)?.verified_library_id ?? null;
  }
  getReceipt(context: CoreExecutionContext, receiptId: string): SourceReadReceipt {
    id(receiptId);
    return this.inRunTransaction(context, run => {
      const row = this.sql<[string, string, string], ReadRow>(`SELECT * FROM ${this.receiptView} WHERE id=? AND account_id=? AND run_id=?`)
        .get(receiptId, context.authenticatedAccountId, context.runId);
      if (!row) return fail("not_found_or_forbidden");
      const receipt = this.receipt(row);
      assertReadScope(run.envelope, receipt);
      return receipt;
    });
  }
  receiptForPrincipal(principal: ResearchAgentPrincipal, runId: string, receiptId: string): SourceReadReceipt {
    id(receiptId);
    return this.transaction(()=>{
      const run = this.row(principal, runId);
      const row=this.sql<[string,string,string],ReadRow>(`SELECT * FROM ${this.receiptView} WHERE id=? AND account_id=? AND run_id=?`)
        .get(receiptId,principal.accountId,runId);
      if (!row) return fail("not_found_or_forbidden");
      const receipt = this.receipt(row);
      assertReadScope(JSON.parse(run.envelope_json) as RunEnvelope, receipt);
      return receipt;
    });
  }
  usage(context: CoreExecutionContext): { evidenceBytes: number; evidenceReads: number } {
    return this.inRunTransaction(context, () => {
      const row = this.context(context);
      return { evidenceBytes: row.evidence_bytes, evidenceReads: this.sql<[string], { n: number }>(`SELECT count(*) AS n FROM ${this.receiptView} WHERE run_id=?`).get(row.id)!.n };
    });
  }
}
