/** Framework-neutral Agent contract, v1. Core substrate and isolated experiments
 * share this module; the final runtime/UI integration remains under validation.
 * Client snapshots/TypeScript brands are not authorization. Core ports must
 * authenticate, validate unknown inputs and recheck source versions themselves.
 */
import type { SelectedHolding, SourceVersion } from "../drive/document-source.js";
export type { SourceVersion } from "../drive/document-source.js";

export type Revision = number;
export type Id = string;
export type IsoTime = string;
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
/** Receipts one tool call may record: the read-call ledger's bound (migration 056); a search pages through more with offset. */
export const TOOL_CALL_RECEIPTS = 32;
export const RESEARCH_MESSAGE_CHARS = 120_000;
export const INLINE_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const RESEARCH_ATTACHMENT_FORMATS = ["csv","tsv","txt","xlsx","bib","ris","json","md","docx","pdf"] as const;
export interface ResearchAttachment {
  /** Untrusted client observation only. Cannot select holdings or authorize writes. */
  cataloguePreview?: { matched: number; flagged: number; notices: number; ready?: number };
  format: typeof RESEARCH_ATTACHMENT_FORMATS[number];
  text: string;
  profileRevision: number;
  credentialRevision: number;
}
export const DEVICE_PAGE_OCR_TEXT_BYTES = 12_000;
export const DEVICE_PAGE_OCR_ANSWER_MS = 120_000;
/**
 * A model tool call whose arguments are not a JSON object within Core's bounds keeps its call id and tool name, but its input becomes
 * only this marker. The registry always refuses it, so the model sees an ordinary invalid_input result for that call and can send the
 * call again; the rest of the reply stays usable (ADR-067 amendment, run 6 tool-argument recovery).
 */
export const RESEARCH_INVALID_ARGUMENTS_KEY = "$invalidArguments";
/** Which libraryId a tool takes when the library may be left out. A refusal carries only its code, so the description and the field say it
 * (AR0c run 16, C: the model sent null for a Library document twice, and the bare tool_not_allowed did not say why). */
export const RESEARCH_LIBRARY_ID_NOTE = " Give the workspace's libraryId for a library document; leave it out only for your own uploaded PDF.";
export const RESEARCH_LIBRARY_ID_FIELD = "The workspace's libraryId for a library document. Leave it out only for your own uploaded PDF.";
/** The two strings above are part of saved registry digests. Current model instructions use the edition's own locator. */
export const EDITION_LIBRARY_ID_GUIDANCE = "Use the libraryId returned for that edition. The workspace libraryId applies only to its own holdings. Omit it for your own uploaded PDF.";
/** Which id an OCR diagnostic or inspection takes: the taskId that discover_ocr_requests returned, never its attemptId or resultId
 * (AR0c run 20: the model passed attemptId values as requestId). */
export const RESEARCH_OCR_TASK_ID_FIELD = "The taskId that discover_ocr_requests returned for this document and page, not its attemptId or resultId.";
/** A planning read reports which devices were online when it ran, but that is not a lease. The proposal and the commit recheck device
 * authority themselves, so a device that sleeps mid-step must not invalidate the read (AR0c run 17: C's whole answer failed this way). */
export const RESEARCH_DEVICE_OBSERVATION_NOTE = " availableDeviceIds and canProposeAtObservation were true at that observation and are not a device lease; propose_ rechecks the device.";
/** Output fields a replay compares as read-time observations rather than as facts about the source, task or document. */
export const RESEARCH_READ_TIME_OBSERVATIONS = ["observedAt", "availableDeviceIds", "canProposeAtObservation"] as const;
export const researchInvalidArguments = (): { [key: string]: Json } =>
  ({ [RESEARCH_INVALID_ARGUMENTS_KEY]: "The arguments were not a valid JSON object; call the tool again with corrected arguments." });

export interface SelectionHandle {
  id: Id;
  revision: Revision;
  source: SourceVersion;
  physicalPage: number;
  /** Offsets refer to the named text revision, never to a different OCR result. */
  textRevision: Id;
  start: number;
  end: number;
}
/** These surfaces expose their name, never a chat, notification, or unverified file as a source. */
export const CONTEXT_ONLY_MODULES = ["communication", "notifications", "preview", "pending", "recycle", "favorites", "other"] as const;
export const WORKSPACE_MODULES = ["library", "research", "reader", "ocr", "catalogue", "search", ...CONTEXT_ONLY_MODULES] as const;
export const isContextOnlyModule = (value:string) => (CONTEXT_ONLY_MODULES as readonly string[]).includes(value);
export interface WorkspaceContext {
  contractVersion: 1;
  /** Response preference for this turn. Absence leaves depth to the assistant. Never a grant or a model thinking level. */
  assistantMode?: "chat" | "deep";
  clientSessionId: Id;
  revision: Revision;
  navigation: {
    module: typeof WORKSPACE_MODULES[number];
    libraryId: Id | null;
    /** Core-only: verified Library for shared operations while the Reader holds a private PDF. */
    operationLibraryId?: Id;
    selectedHoldings?: SelectedHolding[];
    savedSearchId?: Id;
    projectId: Id | null;
    /** Active writing project. The legacy projectId refers to a workspace collection. */
    researchProjectId?: Id;
    manuscriptId?: Id;
    /** Coordinates in the saved revision. Never include a quote or grant here. */
    word?: {
      revision:number; editionId?:Id; sharedId?:Id; blockId?:Id; blockIndex?:number;
      anchor?:import("../contracts/shared-manuscript-edits.js").ReviewRange; reviewId?:Id; reviewKind?:'comment'|'revision';
    };
    collectionId: Id | null;
    search: { query: string; filters: Record<string, string[]> };
  };
  reader: null | {
    source: SourceVersion;
    physicalPage: number;
    selections: SelectionHandle[];
    /** Readiness is advisory; a tool must still read the actual current result. */
    nativeTextAvailable: boolean;
    ocrResultId: Id | null;
  };
  tasks: { id: Id; kind: "ocr" | "catalogue"; source: SourceVersion | null }[];
}
export type WorkspaceUpdate =
  | { owner: "navigation"; expectedRevision: Revision; value: WorkspaceContext["navigation"] }
  | { owner: "reader"; expectedRevision: Revision; value: WorkspaceContext["reader"] }
  | { owner: "tasks"; expectedRevision: Revision; value: WorkspaceContext["tasks"] };

export type ObjectReference =
  | { kind: "source"; id: Id; source: SourceVersion }
  | { kind: "selection"; id: Id; selection: SelectionHandle }
  | { kind: "task"; id: Id; taskKind: "ocr" | "catalogue" }
  | { kind: "project"; id: Id };
/** Only an explicitly selected full source can grant document-wide reads. */
export function selectedWholeSource({scope,referents}:Pick<RunEnvelope,"scope"|"referents">,fileId?:string) {
  if (scope.kind!=="objects") return undefined;
  const ref=referents.find(item=>item.kind==="source" && scope.objectIds.includes(item.id) &&
    (fileId===undefined || item.source.resourceId===fileId));
  return ref?.kind==="source" ? ref.source : undefined;
}
export interface AgentConversationSummary {
  conversationId: string;
  revision: number;
  updatedAt: string;
  preview: string;
  messageCount: number;
  /** Older Core versions provide previews without live task information. */
  activeStatus?: Exclude<RunStatus, "completed" | "partial" | "failed" | "cancelled" | "expired"> | null;
  lastOutcome?: Extract<RunStatus, "completed" | "partial" | "failed" | "cancelled" | "expired"> | null;
}

export interface ConversationContext {
  contractVersion: 1;
  conversationId: Id;
  revision: Revision;
  /** Private storage; authorization uses the authenticated principal, not this field. */
  accountId: Id;
  messages: {
    id: Id;
    turnId: Id;
    role: "user" | "assistant";
    content: string;
    state: "complete" | "incomplete" | "cancelled" | "failed";
    hasDiscussionPage?: true;
    hasReadPages?: true;
    reversedQuotePage?: number;
    incompleteChecks?: { missing: number; total: number };
    hasSharedTask?: true;
    cataloguingBatches?: {libraryId: Id; batchId: Id}[];
    ocrBatches?: {libraryId: Id; batchId: Id}[];
    readWord?: {id:Id;revision:number;shared:boolean;sharedId?:Id};
    manuscriptResults?: {manuscriptId: Id; revision: number; title: string}[];
    hasModelReasoning?: true;
    hasModelActivity?: true;
    hasToolActivity?: true;
    referencedObjectIds: Id[];
    runId: Id | null;
  }[];
  /** Referents are candidates. They do not grant access or constitute evidence. */
  objects: ObjectReference[];
}
export type ExplicitScope =
  | { kind: "auto" }
  | { kind: "none" }
  | { kind: "reader_page" }
  | { kind: "reader_selection" }
  | ({ kind: "shared_task" } & import("../contracts/shared-projects.js").NamedTaskSelection)
  | ({ kind: "shared_page" } & import("../contracts/shared-projects.js").NamedDiscussion)
  | { kind: "objects"; objectIds: Id[] }
  | { kind: "library"; libraryId: Id }
  | { kind: "project"; projectId: Id };
/** Conversation locators are hints, never a grant. Only automatic turns can refer to arbitrary prior objects. */
export function scopedReferents(scope: ExplicitScope, objects: ObjectReference[]): ObjectReference[] {
  if (scope.kind === "auto") return objects;
  if (scope.kind !== "objects") return [];
  const selected = new Set(scope.objectIds);
  return objects.filter(ref => selected.has(ref.id));
}

/** These choices isolate the current question from earlier corpus context. */
export function isStrictEvidenceScope(scope: ExplicitScope): scope is Extract<ExplicitScope, { kind: "none" | "reader_page" }> {
  return scope.kind === "none" || scope.kind === "reader_page";
}
export interface ProviderBinding {
  profileId: Id;
  profileRevision: Revision;
  credentialRevision: Revision;
  usageApprovalRevision: Revision;
  dialect: "openai_chat_completions" | "anthropic_messages" | "openai_responses" | "google_gemini";
  model: string;
  /** ADR-073 rule 3: the thinking mode this run froze, so a later profile edit cannot change a run in flight. Omitted means default. */
  thinkingMode?: "off" | "low" | "high" | "max";
}
export type ResearchThinkingAvailabilityStatus = "ready" | "needs_probe" | "unsupported" | "accounting_unavailable" | "approval_required" | "budget_exhausted";
export interface ResearchThinkingAvailability {
  mode: NonNullable<ProviderBinding["thinkingMode"]> | null;
  status: ResearchThinkingAvailabilityStatus;
}
export interface RunBudget {
  maxModelSteps: number;
  maxToolCalls: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxEvidenceBytes: number;
  deadline: IsoTime | null;
}
/** Historic runs may carry an explicit deadline. Interactive work is limited by cancellation and its usage budget. */
export function runDeadlineTime(budget: RunBudget): number {
  return budget.deadline === null ? Infinity : Date.parse(budget.deadline);
}
export interface RunEnvelope {
  contractVersion: 1;
  runId: Id;
  requestId: Id;
  turnId: Id;
  conversationId: Id;
  conversationRevision: Revision;
  accountId: Id;
  /** Core freezes these from persisted conversation objects, not model mappings.
   * Each source read must independently reauthorize and check its actual version.
   */
  referents: ObjectReference[];
  /** Detached and immutable for this run. Active UI may change independently. */
  workspace: WorkspaceContext;
  scope: ExplicitScope;
  /** Q1: Core-enforced external research permission (off by default); frozen at run start. */
  webEnabled?: boolean;
  desktopOcr?: import("./desktop-ocr.js").DesktopOcrReport;
  /** Explicit use of one retained OCR record for this Reader-page turn only. */
  submissionReview?: true;
  attachment?: { digest: string; format: ResearchAttachment["format"]; bytes: number; records: number; cataloguePreview?: NonNullable<ResearchAttachment["cataloguePreview"]> };
  retainedDesktopOcrId?: Id;
  /** Content of this authorized device page exists only in the active process. */
  devicePageOcr?: { digest: string; textBytes: number; truncated: boolean; correctionRevision?:number };
  /** Core-computed permission to propose canonical catalogue edits from this desktop OCR Reader page. */
  desktopOcrCatalogue?: true;
  provider: ProviderBinding;
  registryVersion: Id;
  budget: RunBudget;
}

export type ReadLocation =
  | { kind: "page_text"; physicalPage: number; start: number; end: number }
  | { kind: "metadata"; metadataVersion: Id; fields: string[] }
  | { kind: "task_events"; taskKind: "ocr_request" | "ocr_book"; taskId: Id; attemptId: Id | null; firstSequence: number; lastSequence: number };
export type EvidenceOrigin =
  | { kind: "native_text"; pageTextId: Id; textDigest: string; producerRevision: Id }
  | { kind: "shared_ocr"; pageTextId: Id; textDigest: string; producerRevision: Id; corrected: boolean; contributor?: string }
  | { kind: "private_ocr"; resultId: Id; resultRevision: Revision; corrected: boolean; verification: "client_rendered_unverified" }
  | { kind: "desktop_retained_ocr"; retentionId: Id; truncated: boolean }
  | { kind: "desktop_transient_ocr"; truncated: boolean; correctionRevision?:number }
  | { kind: "canonical_metadata"; version: Id }
  | { kind: "task_events"; revision: Revision };
/** Core issues and persists this record after an actual authorized read.
 * The client/model may pass its opaque ID; neither can mint a trusted receipt.
 * The identifier/hash is not a bearer read capability.
 */
export interface SourceReadReceipt {
  contractVersion: 1;
  id: Id;
  accountId: Id;
  runId: Id;
  toolCallId: Id;
  source: SourceVersion;
  visibility: "source_inherited" | "account_private";
  origin: EvidenceOrigin;
  location: ReadLocation;
  contentSha256: string;
  contentBytes: number;
  issuedAt: IsoTime;
}
export interface EvidenceContext {
  contractVersion: 1;
  runId: Id;
  revision: Revision;
  entries: { evidenceId: Id; receiptId: Id; state: "read" | "verified" | "stale" | "revoked" }[];
}
export interface EvidenceRead {
  /** Revalidated index metadata. A range can be partial even when the index wasn't truncated. */
  representation?: { kind: "native_text" | "shared_ocr"; truncated: boolean };
  partial?: true;
  evidenceId: Id;
  /** Untrusted display label from the currently authorized original. Never part of a receipt. */
  sourceTitle?: string;
  receipt: SourceReadReceipt;
  /** Untrusted source data, ephemeral model input. Not operational log content. */
  text: string;
}

export type ReaderAnswerIssue = "output_limit" | "source_read_failed" | "source_access_denied";

export type AgentFailureStage =
  | "model_auth"
  | "model_billing"
  | "model_rate_limit"
  | "model_request"
  | "model_upstream"
  | "model_output"
  | "network"
  | "timeout"
  | "budget"
  | "tool_execution"
  | "unknown";

/** Bounded, secret-free failure diagnosis surfaced on failed/partial runs for user clarity and log correlation. */
export interface RunFailureDetail {
  readonly stage: AgentFailureStage;
  readonly diagnosticCode: string;
  readonly httpStatus: number | null;
  readonly stepId: string | null;
  readonly requestId: string;
  readonly runId: string;
}

export const AGENT_ERROR_CODES = Object.freeze([
  "invalid_input", "unauthenticated", "not_found_or_forbidden", "source_changed",
  "context_conflict", "context_unavailable", "ambiguous_reference", "capability_unavailable",
  "server_upgrade_required", "tool_not_allowed", "approval_required", "approval_expired",
  "approval_mismatch", "version_conflict", "idempotency_conflict", "budget_exhausted",
  "cancelled", "timeout", "provider_failure", "egress_denied",
  "invalid_provider_output", "lease_lost", "outcome_unknown",
] as const);
export type AgentErrorCode = typeof AGENT_ERROR_CODES[number];
export interface AgentFailure {
  code: AgentErrorCode;
  retry: "never" | "new_run" | "same_idempotency_key" | "reauthorize";
  /** Product-safe message key, not raw provider/worker exception or source text. */
  messageKey: string;
}
export type ToolResult<T extends Json> =
  | { ok: true; value: T; receiptIds: Id[]; operationReceiptId: Id | null }
  | { ok: false; error: AgentFailure };
export interface ToolDefinition {
  name: string;
  version: Id;
  description: string;
  inputSchema: Json;
  outputSchema: Json;
  effect: "read" | "propose" | "write";
  requiredPermissions: string[];
  timeoutMs: number;
  maxOutputBytes: number;
  /** Neither SDK retries nor resume may blindly repeat a write. */
  replay: "reauthorize_read" | "idempotent_proposal" | "core_operation_receipt";
}
export interface ToolRegistry {
  version: Id;
  tools: readonly ToolDefinition[];
}
/** Not a browser request body: created from server authentication and run lease. */
export interface CoreExecutionContext {
  authenticatedAccountId: Id;
  authRevision: Revision;
  runId: Id;
  toolCallId: Id;
  leaseEpoch: Revision;
  signal: AbortSignal;
  /** Local cooperative pause for composite reads. Never serialized. */
  pauseRequested?: () => boolean;
  /** A cooperative pause can interrupt admission, never an already dispatched request. */
  pauseSignal?: AbortSignal;
}
export interface CoreToolPort {
  execute(context: CoreExecutionContext, name: string, input: unknown): Promise<ToolResult<Json>>;
  revalidateReceipts(context: CoreExecutionContext, ids: readonly Id[]): Promise<SourceReadReceipt[]>;
}

export type RunStatus = "queued" | "running" | "waiting_input" | "waiting_approval"
  | "waiting_client" | "paused" | "completed" | "partial" | "failed" | "cancelled" | "expired";
export interface AgentRunState {
  envelope: RunEnvelope;
  status: RunStatus;
  revision: Revision;
  leaseEpoch: Revision;
  /** Server persisted upper bound, never the browser delivery cursor. */
  lastEventSequence: number;
  completedOperationReceiptIds: Id[];
  pendingApprovalIds: Id[];
  checkpointId: Id | null;
}
export const MAX_INVESTIGATION_QUESTIONS = 8;
export type InvestigationSummary = { total: number; reported: number; mode?: "parallel" | "serial" };
export function isInvestigationSummary(value: unknown): value is InvestigationSummary {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const {total, reported, mode} = value as Record<string, unknown>;
  return typeof total === "number" && Number.isInteger(total) && total >= 1 && total <= MAX_INVESTIGATION_QUESTIONS
    && typeof reported === "number" && Number.isInteger(reported) && reported >= 0 && reported <= total
    && (mode === undefined || mode === "parallel" || mode === "serial")
    && Object.keys(value).every(key => key === "total" || key === "reported" || key === "mode");
}

export interface RunEvent {
  contractVersion: 1;
  runId: Id;
  turnId: Id;
  clientSessionId: Id;
  workspaceRevision: Revision;
  leaseEpoch: Revision;
  sequence: number;
  type: "run_state" | "model_delta" | "tool_state" | "evidence_state" | "approval_state";
  /** Text deltas are private conversation data. Never copied into the audit. */
  payload: Json;
}
/** An earlier failure may have been handled by a later action in this run. */
export function lastToolFailure(events: readonly RunEvent[], runId: string) {
  const last = events.findLast(event => event.runId === runId && event.type === "tool_state")?.payload;
  if (!last || typeof last !== "object" || Array.isArray(last) || last.state !== "failed" || typeof last.code !== "string") return null;
  return { code: last.code, toolName: typeof last.toolName === "string" ? last.toolName : "" };
}
/** Browser delivery progress differs from Core's last persisted sequence. */
export interface RunDeliveryCursor {
  runId: Id;
  lastAppliedSequence: number;
  mode: "live" | "replay";
  locallyCancelled: boolean;
}
export interface RunStorePort {
  /** Requires authentication and account scoping even when run ID is known. */
  load(accountId: Id, runId: Id): Promise<AgentRunState>;
  checkpoint(context: CoreExecutionContext, expectedRevision: Revision, state: AgentRunState): Promise<void>;
  events(accountId: Id, runId: Id, afterSequence: number): AsyncIterable<RunEvent>;
}

export interface ProposedChange {
  id: Id;
  accountId: Id;
  runId: Id;
  toolCallId: Id;
  operation: "catalogue_patch" | "ocr_correction" | "ocr_retry";
  target: SourceVersion;
  /** Use actual opaque Core versions; do not invent numeric metadata revisions. */
  expectedRecordVersion: Id | null;
  expectedPrivateOcrResult: { id: Id; revision: Revision } | null;
  before: Json;
  after: Json;
  evidenceReceiptIds: Id[];
  /** Core canonicalizes the complete operation/preconditions, not model-supplied digest. */
  digest: string;
  expiresAt: IsoTime;
}
export interface HumanApproval {
  id: Id;
  proposalId: Id;
  proposalDigest: string;
  accountId: Id;
  runId: Id;
  toolCallId: Id;
  operationKey: Id;
  approvedAt: IsoTime;
  expiresAt: IsoTime;
  state: "pending" | "approved" | "consumed" | "revoked";
}
export interface ApprovalPort {
  preview(context: CoreExecutionContext, request: unknown): Promise<ProposedChange>;
  /** Only the authenticated human interaction route may invoke this method.
   * It is never registered in the model tool registry.
   */
  confirm(principal: { accountId: Id; authRevision: Revision }, proposalId: Id, displayedDigest: string): Promise<HumanApproval>;
  commit(context: CoreExecutionContext, proposalId: Id, approvalId: Id, operationKey: Id): Promise<Id>;
}

/** Common data model; provider-native thinking/signatures remain adapter-owned,
 * checkpointed private opaque state. Do not lose or invent them on resume.
 */
export type ModelPart =
  | { kind: "text"; text: string }
  /** Provider-signed thinking a later step must send back verbatim, and only to the same model (Anthropic-format thinking). */
  | { kind: "reasoning"; text: string; signature: string }
  | { kind: "tool_call"; callId: Id; name: string; input: Json }
  | { kind: "tool_result"; callId: Id; name: string; result: ToolResult<Json> };
export interface ProviderStep {
  envelope: RunEnvelope;
  stepId: Id;
  systemInstructionId: Id;
  messages: { role: "user" | "assistant" | "tool"; parts: ModelPart[] }[];
  tools: readonly ToolDefinition[];
  /** Optional provider-private signed thinking / native continuity cursor. */
  continuationId: Id | null;
  maxOutputTokens: number;
}
export type ProviderEvent =
  | { kind: "text_delta"; text: string; reversedQuotePage?: number }
  /** One complete provider-signed thinking block for this step, before any answer text. Never shown as an answer or counted as output text. */
  | { kind: "reasoning"; text: string; signature: string }
  | { kind: "tool_call"; callId: Id; name: string; input: Json }
  | { kind: "finish"; reason: "stop" | "tool_calls" | "length"; inputTokens: number | null; outputTokens: number | null; continuationId: Id | null }
  | { kind: "error"; error: AgentFailure };
/** Core implementation must reauthorize each step before vault decrypt/pinned TLS.
 * This interface supplies neither an SDK API key nor an arbitrary fetch/URL.
 */
export interface ProviderAdapter {
  capabilities(binding: ProviderBinding, context?: CoreExecutionContext): Promise<{
    nativeTools: boolean;
    directChat?: boolean;
    toolResults: boolean;
    streaming: boolean;
    resumableNativeState: boolean;
  }>;
  streamStep(context: CoreExecutionContext, step: ProviderStep): AsyncIterable<ProviderEvent>;
}

export class ContextConflict extends Error {
  readonly code = "context_conflict";
}
const sameSource = (a: SourceVersion, b: SourceVersion): boolean =>
  a.resourceId === b.resourceId && a.artifactId === b.artifactId && a.artifactVersionId === b.artifactVersionId && a.sourceId === b.sourceId;

/** A reference reducer for both experiments. Deliberately no publisher priority.
 * This is not an input/auth validator; callers validate incoming data separately.
 */
export function updateWorkspace(current: WorkspaceContext, update: WorkspaceUpdate): WorkspaceContext {
  if (update.expectedRevision !== current.revision) throw new ContextConflict("context_conflict");
  if (update.owner === "reader" && update.value !== null) {
    const { source, physicalPage, selections } = update.value;
    if (!Number.isSafeInteger(physicalPage) || physicalPage < 1 || selections.some(s =>
      !sameSource(s.source, source) || s.physicalPage !== physicalPage ||
      !Number.isSafeInteger(s.revision) || s.revision < 1 || !s.id || !s.textRevision ||
      !Number.isSafeInteger(s.start) || !Number.isSafeInteger(s.end) || s.start < 0 || s.end <= s.start) ||
      new Set(selections.map(s => s.id)).size !== selections.length) throw new Error("invalid_selection_handle");
  }
  return structuredClone({ ...current, [update.owner]: update.value, revision: current.revision + 1 });
}

/** Freeze a detached JSON tree before sharing it with other Agent components. */
export function freezeSnapshot<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeSnapshot(child);
    Object.freeze(value);
  }
  return value;
}

export function freezeRun(envelope: RunEnvelope): Readonly<RunEnvelope> {
  return freezeSnapshot(structuredClone(envelope));
}

/** UI delivery fence, not a server lease or permission check. A matching old-run
 * event belongs only to that old turn. Events never mutate active Workspace.
 * Gaps require replay, rather than silently discarding missing state events.
 */
export function routeRunEvent(run: AgentRunState, event: RunEvent, delivery: RunDeliveryCursor):
  "apply_to_own_turn" | "replay_to_own_turn" | "ignore" | "replay_gap" {
  const e = run.envelope;
  if (delivery.runId !== e.runId || event.contractVersion !== 1 || event.runId !== e.runId || event.turnId !== e.turnId ||
    event.clientSessionId !== e.workspace.clientSessionId || event.workspaceRevision !== e.workspace.revision ||
    !Number.isSafeInteger(event.sequence) || event.sequence <= delivery.lastAppliedSequence ||
    !Number.isSafeInteger(event.leaseEpoch) || event.leaseEpoch < 1) return "ignore";
  if (delivery.mode === "live") {
    if (delivery.locallyCancelled || ["completed", "partial", "failed", "cancelled", "expired"].includes(run.status) ||
      event.leaseEpoch !== run.leaseEpoch) return "ignore";
  } else if (event.sequence > run.lastEventSequence || event.leaseEpoch > run.leaseEpoch) return "ignore";
  if (event.sequence !== delivery.lastAppliedSequence + 1) return "replay_gap";
  // Replay hydrates private historical display only. It never executes tools,
  // regresses a terminal status or changes the current workspace/lease.
  return delivery.mode === "replay" ? "replay_to_own_turn" : "apply_to_own_turn";
}
