import { createJsonWriter, type ApiRequest } from "./api-request.ts";
import type { AgentConversationSummary, ConversationContext, ExplicitScope, ReaderAnswerIssue, ResearchThinkingAvailability, RunEvent, RunFailureDetail, WorkspaceContext } from "../../backend/src/research-agent/contracts.ts";
import type { HistoricalEvidenceStatus, ReadPageBatch, VerifiedReaderPage } from "../../backend/src/research-agent/session-service.ts";
import type { WorkspaceFreezeDrops } from "../../backend/src/research-agent/workspace-freeze.ts";
import { ApiError } from "./api.ts";

/** The client view of a run (`researchRunView` in Core); the lease epoch and stored envelope never leave Core. */
export interface AgentRunView {
  assistantMode?: WorkspaceContext["assistantMode"];
  /** Missing means no saved search. Null means the previous one is no longer available. */
  savedSearch?: import("../../backend/src/research-agent/deep-research-service.ts").SavedSearchContext | null;
  runId: string; turnId: string; conversationId: string; requestId?: string; status: string; revision: number; lastEventSequence: number;
  pendingApprovalIds: string[]; completedOperationReceiptIds: string[]; deadline: string | null;
  catalogueLibraryId?: string;
  readerPage?: true;
  transient?: true;
  pauseRequested?: true;
  modelQueued?: true;
  /** The service turned the request away or could not be reached. The same step goes out again by itself. */
  modelRetry?: "busy" | "unreachable";
}
export type { AgentConversationSummary } from "../../backend/src/research-agent/contracts.ts";
export interface AgentConversationPage { conversations: AgentConversationSummary[]; nextCursor?: string | null }
/**
 * ADR-072: draft is the text of the run's current step while the model is still writing it. It is not yet Core output: show it after the
 * output as still being written, and drop it when it disappears; a draft that vanishes without the output growing was withdrawn.
 */
export interface AgentModelReasoningPage { steps: { stepId: string; text: string }[]; nextOffset: number | null }
export interface AgentRunSnapshot { modelReasoningSteps?: number; modelActivitySteps?:number; run: AgentRunView; output: { turnId: string; content: string; state: string }; draft?: { stepId: string; text: string; reasoningActive?: true; writingActive?: true } | null;
  events: RunEvent[]; temporaryUntil?: string; verifiedReaderPage?: VerifiedReaderPage; readerAnswerIssue?: ReaderAnswerIssue; failureDetail?: RunFailureDetail }
export interface AgentHistoricalEvidence { runId: string; receiptId: string; status: HistoricalEvidenceStatus }
export interface AgentTurnInput { message: string; workspace: WorkspaceContext; scope: ExplicitScope; profileId: string;
  attachment?: import("../../backend/src/research-agent/contracts.ts").ResearchAttachment;
  /** ADR-073: a per-question thinking mode. Omitted or null means the profile's saved shape; an unapproved mode is refused by Core. */
  thinkingMode?: ResearchThinkingAvailability["mode"];
  /** Q1: explicitly allow configured AI-permitted external academic sources for this turn. Defaults off. */
  webEnabled?: boolean;
  automatic?: { selectionText?: string };
  desktopOcr?: import("../../backend/src/research-agent/desktop-ocr.ts").DesktopOcrReport;
  submissionReview?: {profileRevision:number;credentialRevision:number};
  retainedDesktopOcr?: { id: string; profileRevision: number };
  devicePageOcr?: { sourceId: string; physicalPage: number; profileRevision: number; text: string; truncated: boolean; correctionRevision?:number } }
export type AgentTurnSubmission = AgentTurnInput & { requestId: string; expectedRevision: number };
export interface AgentTurnResult { conversation: ConversationContext; run: AgentRunView; dropped: WorkspaceFreezeDrops | null }
/** A decision the run waits for (Core `listRunDecisions`); the digest is what the human confirms. */
export interface AgentDecision {
  projectTitle?: string;
  sourceTitle?: string;
  translationScope?: import("../../backend/src/workspace/reader-scholarly-service.ts").TranslationScopeKind;
  proposal: { id: string; runId: string; operation: string; before: unknown; after: unknown; evidenceReceiptIds: string[]; digest: string; expiresAt: string };
  libraryId: string | null; approvalId: string; approvalState: "pending" | "approved"; clientExecution: boolean; deviceOnly?: true; directCatalogueCommit?: true;
}

export interface AgentSessionApi {
  modelActivity?(runId:string,signal?:AbortSignal):Promise<{activity:string[]}>;
  modelReasoning?(runId: string, offset: number, signal?: AbortSignal): Promise<AgentModelReasoningPage>;
  externalSearch?(runId: string, offset: number, signal?: AbortSignal): Promise<import("../../backend/src/research-agent/external-search-records.ts").ExternalSearchBatch>;
  createConversation(requestId: string): Promise<ConversationContext>;
  listConversations(cursor?: string, signal?: AbortSignal): Promise<AgentConversationPage>;
  getConversation(conversationId: string, signal?: AbortSignal): Promise<ConversationContext>;
  thinkingAvailability(profileId: string, signal?: AbortSignal, noDocument?: true): Promise<ResearchThinkingAvailability[]>;
  startTurn(conversationId: string, input: AgentTurnSubmission, signal?: AbortSignal): Promise<AgentTurnResult>;
  getTurn(conversationId: string, requestId: string, signal?: AbortSignal): Promise<AgentTurnResult>;
  runSnapshot(runId: string, after: number, signal?: AbortSignal, temporary?: true): Promise<AgentRunSnapshot>;
  resolveSharedTask?(runId:string,signal?:AbortSignal):Promise<import("../../backend/src/contracts/shared-projects.ts").TaskStatusView>;
  resolveDiscussion?(runId: string, signal?: AbortSignal): Promise<VerifiedReaderPage>;
  readPages?(runId: string, offset: number, signal?: AbortSignal): Promise<ReadPageBatch>;
  resolveCitation?(runId: string, page: VerifiedReaderPage, signal?: AbortSignal): Promise<VerifiedReaderPage>;
  cancelRun(runId: string, expectedRevision: number): Promise<AgentRunView>;
  pauseRun?(runId: string, expectedRevision: number): Promise<AgentRunView>;
  /** Continues a paused or waiting run, for example after the human confirmed its proposal. */
  resumeRun(runId: string, expectedRevision: number): Promise<AgentRunView>;
  runDecisions(runId: string, signal?: AbortSignal): Promise<AgentDecision[]>;
  confirmDecision(proposalId: string, digest: string): Promise<unknown>;
  commitCatalogueDecision?(proposalId: string, approvalId: string, operationKey: string): Promise<{ metadataVersion: string }>;
  revokeDecision(proposalId: string, digest: string): Promise<unknown>;
  historicalEvidence(conversationId: string, signal?: AbortSignal): Promise<AgentHistoricalEvidence[]>;
}
const ATTACHMENT_PART_CHARS = 128 * 1024;

async function uploadTurnAttachment(write: ReturnType<typeof createJsonWriter>, path: string,
  input: AgentTurnSubmission, signal?: AbortSignal) {
  const { attachment, ...turn } = input;
  if (!attachment || attachment.text.length <= ATTACHMENT_PART_CHARS) return input;
  const { text, ...meta } = attachment;
  if (!text.isWellFormed()) throw new ApiError(400, "attachment_invalid");
  signal?.throwIfAborted();
  // Keep the original input intact. Retrying a lost response must use the same
  // request and the same exact UTF-8 content, even after a partial upload.
  let digest: string;
  try {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof RangeError || error instanceof DOMException && error.name === "QuotaExceededError")
      throw new ApiError(507, "attachment_resource_unavailable");
    throw new ApiError(400, "attachment_part_unconfirmed");
  }
  let parts = 0;
  for (let start = 0; start < text.length; parts++) {
    signal?.throwIfAborted();
    let end = Math.min(start + ATTACHMENT_PART_CHARS, text.length);
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
    try {
      const response = await write<{ received: boolean }>(path + "/attachment-parts", "POST",
        { requestId: turn.requestId, index: parts, text: text.slice(start, end) }, signal);
      if (response?.received !== true) throw new ApiError(400, "attachment_part_unconfirmed");
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof ApiError && error.status === 507) throw new ApiError(507, "attachment_resource_unavailable");
      if (isAmbiguousTurnFailure(error)) throw new ApiError(400, "attachment_part_unconfirmed");
      throw error;
    }
    start = end;
  }
  return { ...turn, attachment: { ...meta, parts, digest } };
}

export function createAgentSessionApi(request: ApiRequest): AgentSessionApi {
  const root = "/api/research-agent", enc = encodeURIComponent, read = (signal?: AbortSignal) => (signal ? { signal } : {});
  const write = createJsonWriter(request, root);
  return {
    modelReasoning: (id, offset, signal) => request<AgentModelReasoningPage>(`${root}/runs/${enc(id)}/reasoning?offset=${offset}`, { ...read(signal), cache:"no-store" }),
    modelActivity: (id,signal) => request(`${root}/runs/${enc(id)}/reasoning?view=activity`,{...read(signal),cache:"no-store"}),
    externalSearch: (runId, offset, signal) => request(`${root}/runs/${enc(runId)}/external-results?offset=${offset}`, { ...read(signal), cache:"no-store" }),
    createConversation: (requestId) => write<{ conversation: ConversationContext }>("/conversations", "POST", { requestId }).then((value) => value.conversation),
    listConversations: (cursor, signal) => request<AgentConversationPage>(
      `${root}/conversations${cursor ? `?cursor=${enc(cursor)}` : ""}`, { ...read(signal), cache: "no-store" }),
    getConversation: (id, signal) => request<{ conversation: ConversationContext }>(`${root}/conversations/${enc(id)}`, read(signal)).then((value) => value.conversation),
    thinkingAvailability: (id, signal, noDocument) => request<{ modes: ResearchThinkingAvailability[] }>(`${root}/models/${enc(id)}/thinking${noDocument ? "?scope=none" : ""}`,
      { ...read(signal), cache: "no-store" }).then((value) => value.modes),
    async startTurn(id, input, signal) {
      const path = "/conversations/" + enc(id);
      const body = await uploadTurnAttachment(write, path, input, signal);
      signal?.throwIfAborted();
      return write<AgentTurnResult>(path + "/turns", "POST", body, signal);
    },
    getTurn: (id, requestId, signal) => request<AgentTurnResult>(`${root}/conversations/${enc(id)}/turns/${enc(requestId)}`,
      { ...read(signal), cache: "no-store" }),
    runSnapshot: (id, after, signal, temporary) => request<AgentRunSnapshot>(`${root}/runs/${enc(id)}?after=${after}${temporary ? "&temporary=true" : ""}`,
      { ...read(signal), cache: "no-store" }),
    resolveSharedTask:(id,signal)=>request<{task:import("../../backend/src/contracts/shared-projects.ts").TaskStatusView}>(`${root}/runs/${enc(id)}/shared-task-status`,
      {...read(signal),cache:"no-store"}).then(result=>result.task),
    resolveDiscussion: (id,signal) => request<{ page: VerifiedReaderPage }>(`${root}/runs/${enc(id)}/discussion-page`,
      { ...read(signal), cache:"no-store" }).then(value=>value.page),
    readPages: (id, offset, signal) => request<ReadPageBatch>(root + "/runs/" + enc(id) + "/read-pages?offset=" + offset,
      { ...read(signal), cache: "no-store" }),
    resolveCitation: (id, page, signal) => {
      const query = new URLSearchParams({ resourceId: page.resourceId, sourceId: page.sourceId, physicalPage: String(page.physicalPage) });
      return request<{ page: VerifiedReaderPage }>(`${root}/runs/${enc(id)}/citation?${query}`, { ...read(signal), cache: "no-store" }).then(value => value.page);
    },
    cancelRun: (id, expectedRevision) => write<{ run: AgentRunView }>(`/runs/${enc(id)}/cancel`, "POST", { expectedRevision }).then((value) => value.run),
    pauseRun: (id, expectedRevision) => write<{ run: AgentRunView }>(`/runs/${enc(id)}/pause`, "POST", { expectedRevision }).then((value) => value.run),
    resumeRun: (id, expectedRevision) => write<{ run: AgentRunView }>(`/runs/${enc(id)}/resume`, "POST", { expectedRevision }).then((value) => value.run),
    runDecisions: (id, signal) => request<{ items: AgentDecision[] }>(`${root}/runs/${enc(id)}/proposals`, read(signal)).then((value) => value.items),
    confirmDecision: (id, digest) => write<{ approval: unknown }>(`/proposals/${enc(id)}/confirm`, "POST", { digest }).then((value) => value.approval),
    commitCatalogueDecision: (id, approvalId, operationKey) => write<{ metadataVersion: string }>(`/proposals/${enc(id)}/catalogue-commit`, "POST", { approvalId, operationKey }),
    revokeDecision: (id, digest) => write<unknown>(`/proposals/${enc(id)}/revoke`, "POST", { digest }),
    historicalEvidence: (id, signal) => request<{ receipts: AgentHistoricalEvidence[] }>(`${root}/conversations/${enc(id)}/evidence`, read(signal)).then((value) => value.receipts),
  };
}

/** The selected conversation is durable. Its active run and event cursor belong to this document. */
export interface AgentSessionPointer { conversationId: string | null; activeRunId: string | null;
  cursor: number }
const EMPTY: AgentSessionPointer = { conversationId: null, activeRunId: null, cursor: 0 };
const ID = /^[A-Za-z0-9_-]{1,128}$/u;
export const TERMINAL_AGENT_STATES: ReadonlySet<string> = new Set(["completed", "partial", "failed", "cancelled", "expired"]);
const pointerKey = (accountId: string) => `academiccloud.agent-session.${accountId}`;
export function browserLocalStorage(): Storage | null { try { return window.localStorage; } catch { return null; } }
export function restoreAgentPointer(storage: Pick<Storage, "getItem"> | null, accountId: string): AgentSessionPointer {
  try {
    const value = JSON.parse(storage?.getItem(pointerKey(accountId)) ?? "null") as Partial<AgentSessionPointer> | null;
    const id = (candidate: unknown) => typeof candidate === "string" && ID.test(candidate) ? candidate : null;
    if (!value || typeof value !== "object") return { ...EMPTY };
    // A cursor field written by an earlier version is ignored, not migrated: it belongs to whichever document wrote it last.
    return { conversationId: id(value.conversationId), activeRunId: id(value.activeRunId), cursor: 0 };
  } catch { return { ...EMPTY }; }
}
export function persistAgentConversation(storage: Pick<Storage, "setItem"> | null, accountId: string, conversationId: string): void {
  try {
    storage?.setItem(pointerKey(accountId), JSON.stringify({ conversationId }));
  } catch { /* the session still works for this page */ }
}

/** A tab may remember the locator of an ambiguous submission. The payload stays in memory. */
export interface AgentSubmissionLocator { conversationId: string; requestId: string }
const submissionKey = (accountId: string) => `academiccloud.agent-submission.${accountId}`;
export function restoreAgentSubmission(storage: Pick<Storage, "getItem"> | null, accountId: string): AgentSubmissionLocator | null {
  try {
    const value = JSON.parse(storage?.getItem(submissionKey(accountId)) ?? "null") as Partial<AgentSubmissionLocator> | null;
    return value && typeof value.conversationId === "string" && ID.test(value.conversationId)
      && typeof value.requestId === "string" && ID.test(value.requestId)
      ? { conversationId: value.conversationId, requestId: value.requestId } : null;
  } catch { return null; }
}
export function rememberAgentSubmission(storage: Pick<Storage, "setItem"> | null, accountId: string, locator: AgentSubmissionLocator): void {
  try { storage?.setItem(submissionKey(accountId), JSON.stringify(locator)); } catch { /* The current tab can still check it. */ }
}
export function forgetAgentSubmission(storage: Pick<Storage, "getItem" | "removeItem"> | null, accountId: string, locator: AgentSubmissionLocator): void {
  const current = restoreAgentSubmission(storage, accountId);
  if (current?.conversationId !== locator.conversationId || current.requestId !== locator.requestId) return;
  try { storage?.removeItem(submissionKey(accountId)); } catch { /* Storage may be unavailable. */ }
}

/** What the App Shell renders: the Core conversation, the recovered run, and whether each historical receipt is still current evidence. */
export interface AgentSessionState {
  conversation: ConversationContext;
  pointer: AgentSessionPointer;
  run: AgentRunView | null;
  output: string;
  /** The current step's text while it is being written (ADR-072); empty when there is none. */
  draft: string;
  reasoningActive?: boolean;
  writingActive?: boolean;
  events: RunEvent[];
  evidence: AgentHistoricalEvidence[];
  evidenceUnavailable: boolean;
  modelReasoningSteps?: number | undefined;
  modelActivitySteps?: number | undefined;
  temporaryUntil?: string | undefined;
  verifiedReaderPage?: VerifiedReaderPage | undefined;
  readerAnswerIssue?: ReaderAnswerIssue | undefined;
  failureDetail?: RunFailureDetail | undefined;
}
const missing = (error: unknown) => error instanceof ApiError && error.status === 404;
const requestId = () => globalThis.crypto.randomUUID();

export function isAmbiguousTurnFailure(error: unknown): boolean {
  if (error instanceof ApiError && error.code === "attachment_resource_unavailable") return false;
  if (error && typeof error === "object" && "status" in error && typeof error.status === "number") {
    return error.status === 408 || (error.status >= 500 && error.status < 600);
  }
  return error instanceof TypeError || error instanceof SyntaxError ||
    (error instanceof DOMException && ["NetworkError", "TimeoutError", "AbortError"].includes(error.name));
}

/**
 * Opens the selected conversation. Core's last recorded question identifies the run to recover, even if its start response was lost.
 */
export async function openAgentSession(api: AgentSessionApi, storage: Storage | null, accountId: string, signal?: AbortSignal, pendingConversationId?: string): Promise<AgentSessionState> {
  const selected = restoreAgentPointer(storage, accountId);
  const conversationId = pendingConversationId ?? selected.conversationId;
  let conversation = conversationId ? await api.getConversation(conversationId, signal).catch((error: unknown) => { if (missing(error)) return null; throw error; }) : null;
  signal?.throwIfAborted();
  let legacyRunId = selected.activeRunId;
  if (!conversation) {
    conversation = await api.createConversation(requestId());
    signal?.throwIfAborted();
    if (restoreAgentPointer(storage, accountId).conversationId === selected.conversationId) persistAgentConversation(storage, accountId, conversation.conversationId);
    legacyRunId = null;
  }
  return readAgentConversation(api, conversation, signal, conversationId === selected.conversationId ? legacyRunId : null);
}

/** History opens an exact conversation and never turns a missing one into a newly created session. */
export async function selectAgentConversation(api: AgentSessionApi, accountId: string, conversationId: string, signal: AbortSignal): Promise<AgentSessionState> {
  const conversation = await api.getConversation(conversationId, signal);
  signal.throwIfAborted();
  if (conversation.conversationId !== conversationId || conversation.accountId !== accountId) throw new TypeError("Invalid conversation response");
  return readAgentConversation(api, conversation, signal, null);
}

async function readAgentConversation(api: AgentSessionApi, conversation: ConversationContext, signal: AbortSignal | undefined,
  legacyRunId: string | null): Promise<AgentSessionState> {
  const lastQuestion = conversation.messages.findLast(message => message.role === "user");
  const lastRunId = lastQuestion?.runId ?? (lastQuestion && conversation.messages.findLast(message =>
    message.role === "assistant" && message.turnId === lastQuestion.turnId)?.runId) ?? legacyRunId;
  const pointer = { conversationId: conversation.conversationId, activeRunId: lastRunId, cursor: 0 };
  let state: AgentSessionState = { conversation, pointer, run: null, output: "", draft: "", reasoningActive: false, writingActive: false, events: [], evidence: [], evidenceUnavailable: false };
  // A recovered run is re-read from its first retained event: this document holds none of them yet, so asking for the tail only would
  // silently drop the beginning of the trace.
  if (pointer.activeRunId) state = await pollAgentRun(api, state, signal);
  try { state = { ...state, evidence: await api.historicalEvidence(conversation.conversationId, signal) }; } catch (error) {
    if (signal?.aborted) throw error;
    state = { ...state, evidenceUnavailable: true };
  }
  return state;
}

/** Applies the same Core turn result from the initial POST or an exact submission readback. */
export function applyAgentTurn(state: AgentSessionState, result: AgentTurnResult): AgentSessionState & { dropped: WorkspaceFreezeDrops | null } {
  const id = state.conversation.conversationId;
  if (result?.conversation?.conversationId !== id || result.conversation.accountId !== state.conversation.accountId ||
    !Array.isArray(result.conversation.messages) || result.run?.conversationId !== id || !result.run.runId) {
    throw new TypeError("Invalid turn response");
  }
  const pointer = { conversationId: result.conversation.conversationId, activeRunId: result.run.runId, cursor: 0 };
  return { ...state, conversation: result.conversation, pointer, run: result.run, output: "", draft: "", reasoningActive: false, writingActive: false, events: [],
    temporaryUntil: undefined, verifiedReaderPage: undefined, modelReasoningSteps:undefined, modelActivitySteps:undefined, readerAnswerIssue: undefined, failureDetail: undefined, dropped: result.dropped };
}

/**
 * Follows the active run from the last-applied cursor. A finished run clears the pointer's run and reloads the conversation, where Core
 * recorded the answer at a new revision that the next turn must send; a run this account cannot read is dropped.
 */
export async function pollAgentRun(api: AgentSessionApi, state: AgentSessionState,
  signal?: AbortSignal, temporaryRunId?: string): Promise<AgentSessionState> {
  const runId = state.pointer.activeRunId;
  if (!runId) return state;
  let snapshot: AgentRunSnapshot;
  const showTemporary = temporaryRunId === runId;
  try { snapshot = await (showTemporary ? api.runSnapshot(runId, state.pointer.cursor, signal, true) : api.runSnapshot(runId, state.pointer.cursor, signal)); } catch (error) {
    if (!missing(error)) throw error;
    const pointer = { ...state.pointer, activeRunId: null, cursor: 0 };
    return { ...state, pointer, run: null, output: "", draft: "", reasoningActive: false, writingActive: false, events: [], verifiedReaderPage: undefined, modelReasoningSteps:undefined, modelActivitySteps:undefined, readerAnswerIssue: undefined, failureDetail: undefined };
  }
  if (snapshot.run.runId !== runId || snapshot.run.conversationId !== state.conversation.conversationId) return { ...state,
    pointer: { ...state.pointer, activeRunId: null, cursor: 0 }, run: null, output: "", draft: "", reasoningActive: false, writingActive: false, events: [], verifiedReaderPage: undefined, modelReasoningSteps:undefined, modelActivitySteps:undefined, readerAnswerIssue: undefined, failureDetail: undefined };
  // Applied events are filtered by sequence *and* by what this document already holds, so a server that repeats an event (or a state
  // replayed from an older copy) cannot show it twice.
  const applied = new Set(state.events.filter((event) => event.runId === runId).map((event) => event.sequence));
  const fresh = snapshot.events.filter((event) => event.runId === runId && event.sequence > state.pointer.cursor && !applied.has(event.sequence));
  const reached = [...applied, ...fresh.map((event) => event.sequence)].reduce((highest, sequence) => Math.max(highest, sequence), state.pointer.cursor);
  const pointer = { ...state.pointer, activeRunId: TERMINAL_AGENT_STATES.has(snapshot.run.status) ? null : runId, cursor: TERMINAL_AGENT_STATES.has(snapshot.run.status) ? 0 : reached };
  const conversation = TERMINAL_AGENT_STATES.has(snapshot.run.status) ? await api.getConversation(state.conversation.conversationId, signal) : state.conversation;
  const events = [...state.events, ...fresh].sort((left, right) => left.sequence - right.sequence);
  const allowOutput = !snapshot.run.transient || (showTemporary && Date.parse(snapshot.temporaryUntil ?? "") > Date.now());
  const statusOnly = allowOutput && snapshot.run.status === "running" && !snapshot.run.modelQueued && !snapshot.run.modelRetry && snapshot.draft?.text === "";
  return { ...state, conversation, pointer, reasoningActive: statusOnly && snapshot.draft?.reasoningActive === true,
    writingActive: statusOnly && snapshot.draft?.writingActive === true, run: snapshot.run, output: allowOutput ? snapshot.output.content : "", draft: snapshot.draft?.text ?? "", events,
    modelReasoningSteps: snapshot.modelReasoningSteps,
    modelActivitySteps: snapshot.modelActivitySteps,
    temporaryUntil: allowOutput ? snapshot.temporaryUntil : undefined,
    verifiedReaderPage: allowOutput ? snapshot.verifiedReaderPage : undefined, readerAnswerIssue: snapshot.readerAnswerIssue, failureDetail: snapshot.failureDetail };
}
