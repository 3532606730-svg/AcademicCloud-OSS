import { describeAttachment } from "./attachment.js";
import { verifyNamedTask, type NamedTaskLookup } from "./named-task-tool.js";
import { verifyDiscussion } from "./named-discussion-tool.js";
import { createHash } from "node:crypto";
import { AiGatewayError, type AiGatewayRepository } from "../ai-gateway/model.js";
import type { Persistence } from "../persistence/contracts.js";
import { lastToolFailure, RESEARCH_MESSAGE_CHARS } from "./contracts.js";
import type { AgentFailureStage, AgentRunState, ConversationContext, ExplicitScope, ObjectReference, ProviderBinding, ReaderAnswerIssue, ResearchThinkingAvailability, RunBudget, RunEvent, RunFailureDetail, SourceReadReceipt } from "./contracts.js";
import { desktopOcrScope, parseDesktopOcrReport, type DesktopOcrReport } from "./desktop-ocr.js";
import type { ResearchModelStepRepository } from "./model-step-repository.js";
import { providerJson, ResearchProviderError } from "./provider-model.js";
import { sameResearchSource } from "./project-scope.js";
import type { ResearchReadEvidence } from "./read-tools.js";
import type { ResearchProviderService } from "./provider-service.js";
import type { ResearchRunDispatcher } from "./run-executor.js";
import { AI_THINKING_MODES, aiDialect, aiThinkingSupported, isAiThinkingMode, type AiThinkingControl, type AiThinkingMode } from "../ai-gateway/contracts.js";
import { thinkingModeShape } from "./thinking-admission.js";
import { nativeStepOutputTokens } from "./native-output.js";
import { assertResearchScope, RESEARCH_AGENT_LIMITS, ResearchAgentStoreError, type ResearchAgentPrincipal, type ResearchAgentStore } from "./store.js";
import type { ResearchDraftStore, ResearchDraftView } from "./drafts.js";
import type { ResearchWorkspaceFreezer, WorkspaceFreezeDrops } from "./workspace-freeze.js";
import { AUTOMATIC_REGISTRY, MAX_AUTOMATIC_SELECTION } from "./automatic-scope.js";
import { TRANSIENT_OCR_LIMITS } from "./transient-ocr.js";
import { FEDERATED_TOOL_VERSION, externalSearchRecords, recheckExternalSearch, type ExternalSearchBatch } from "./external-search-records.js";
import type { FederatedSearchResponse } from "../research-sources/federated-search.js";
import type { ResearchSourcesService } from "../research-sources/service.js";
import { ResearchSourceError } from "../research-sources/model.js";

/**
 * Every turn runs at the model's native strength (Owner, 17 November 2026). The step and tool-call counts only stop runaway loops; input,
 * output and evidence are bounded by the provider's own limits, with these ceilings far above a normal research run.
 */
export const RESEARCH_SESSION_LIMITS = { messageChars: RESEARCH_MESSAGE_CHARS, maxModelSteps: RESEARCH_AGENT_LIMITS.modelSteps, maxToolCalls: RESEARCH_AGENT_LIMITS.toolCalls,
  maxInputTokens: 1_000_000_000, maxEvidenceBytes: 32 * 1024 * 1024, eventPage: 100 } as const;

export type HistoricalEvidenceStatus = "current" | "changed" | "unavailable";
export interface DeviceTextReceipt { correctionRevision?: number; truncated: boolean; contentSha256: string; textUnits: number }
export interface VerifiedReaderPage { resourceId: string; sourceId: string; physicalPage: number; deviceText?: DeviceTextReceipt }

type ReadPage = VerifiedReaderPage & { title?: string };
export interface ReadPageBatch {
  pages: ReadPage[];
  /** Pages of this part that the answer read and that cannot be opened or checked now. */
  unverified?: number;
  precedingPage?: ReadPage;
  nextOffset: number | null;
  previousOffset: number | null;
}

function deviceTextReceipt(receipt: SourceReadReceipt): DeviceTextReceipt | undefined {
  if (receipt.origin.kind !== "desktop_transient_ocr" || receipt.location.kind !== "page_text" || receipt.location.start !== 0) return;
  const { correctionRevision, truncated } = receipt.origin;
  return { ...(correctionRevision && { correctionRevision }), truncated, contentSha256: receipt.contentSha256, textUnits: receipt.location.end };
}
export interface ResearchTurnInput { attachment?:import("./contracts.js").ResearchAttachment; requestId: string; expectedRevision: number; message: string; workspace: unknown; scope: ExplicitScope; profileId: string;
  /** Per-question thinking mode (ADR-073). Omitted uses the configured default. Explicit modes are admitted by the active provider contract. */
  thinkingMode?: AiThinkingMode | null;
  /** Q1: Core-enforced permission to call the account's enabled external research sources (off by default). */
  webEnabled?: boolean;
  submissionReview?: {profileRevision:number;credentialRevision:number};
  automatic?: { selectionText?: string }; desktopOcr?: DesktopOcrReport; retainedDesktopOcr?: { id: string; profileRevision: number };
  devicePageOcr?: { sourceId: string; physicalPage: number; profileRevision: number; text: string; truncated: boolean; correctionRevision?:number } }
export interface ResearchTurnResult { conversation: ConversationContext; run: AgentRunState; dropped: WorkspaceFreezeDrops | null }

const fail = (code: ConstructorParameters<typeof ResearchAgentStoreError>[0]): never => { throw new ResearchAgentStoreError(code); };
const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

function submissionDigest(conversationId: string, input: ResearchTurnInput, message: string, mode: AiThinkingMode | null): string {
  try {
    return hash(providerJson({
      conversationId, expectedRevision: input.expectedRevision, message, workspace: input.workspace,
      scope: input.scope, profileId: input.profileId, thinkingMode: mode,
      ...(input.webEnabled ? { webEnabled: true } : {}),
      ...(input.attachment ? {attachment:{...input.attachment,text:hash(input.attachment.text)}} : {}),
      ...(input.submissionReview ? {submissionReview:input.submissionReview} : {}),
      ...(input.desktopOcr ? { desktopOcr: input.desktopOcr } : {}),
      ...(input.retainedDesktopOcr ? { retainedDesktopOcr: input.retainedDesktopOcr } : {}),
      ...(input.devicePageOcr ? { devicePageOcr: { ...input.devicePageOcr, text: hash(input.devicePageOcr.text) } } : {}),
      ...(input.automatic ? { automatic: { selectionDigest: input.automatic.selectionText ? hash(input.automatic.selectionText) : null } } : {}),
    }, RESEARCH_AGENT_LIMITS.snapshotBytes + Buffer.byteLength(message, "utf8")));
  } catch (error) {
    if (error instanceof ResearchProviderError && error.code === "invalid_input") fail("invalid_input");
    throw error;
  }
}
const CHANGED = new Set(["source_changed", "version_conflict", "evidence_changed", "context_conflict"]);

/**
 * AR1b: the App Shell's durable session on the existing Core store. A turn freezes the advisory workspace on the server, records the
 * question with its candidate referents and creates a queued run whose envelope Core builds; executing it is the runtime's job (AR0/AR2).
 * Reads of history recheck the account each time, and historical evidence is revalidated against current authority before it is shown.
 */
export class ResearchSessionService {
  constructor(private readonly deps: {
    externalSources?: Pick<ResearchSourcesService, "settings">;
    deepResearch?: Pick<import("./deep-research-service.js").DeepResearchService, "savedSearchContext">;
    persistence: Persistence; store: ResearchAgentStore; freezer: ResearchWorkspaceFreezer; evidence: Pick<ResearchReadEvidence, "revalidateForApproval"> & Partial<Pick<ResearchReadEvidence, "withDeviceEvidence" | "sourceTitleForReceipt">>;
    gateway: Pick<AiGatewayRepository, "findProfile">; registryVersion: string; now?: () => Date;
    taskLookup?:NamedTaskLookup;
    discussionLookup?: import("./named-discussion-tool.js").DiscussionLookup;
    /** The runtime that executes claimed runs (ADR-070); without one, runs stay queued. */
    dispatcher?: Pick<ResearchRunDispatcher, "dispatch" | "resume" | "abort" | "isActive"> & Partial<Pick<ResearchRunDispatcher, "available" | "requestPause" | "pauseRequested">>;
    provider?: Pick<ResearchProviderService, "thinkingAvailability"> & Partial<Pick<ResearchProviderService, "modelQueued" | "modelResend">>;
    /** ADR-072: the text of a running run's current streamed step. */
    drafts?: Pick<ResearchDraftStore, "view">;
    reasoning?: import("./model-reasoning.js").ResearchModelReasoning;
    /** Step ledger for bounded, secret-free failure diagnosis on failed runs (migration 065). */
    steps?: Pick<ResearchModelStepRepository, "latestError">;
    /** A trusted deployment's narrower approved output limit, evaluated before the run budget is frozen. */
    deviceModel?: import("./serving-codecs.js").DeviceModelAdmission;
    stepOutputLimit?: (accountId:string, profileId:string) => number;
    revalidateReaderReceipt?: (principal: ResearchAgentPrincipal, runId: string, receiptId: string) => SourceReadReceipt;
    attestsOcrCorrection?: (accountId:string,sourceId:string,page:number,revision:number)=>boolean;
    assertDesktopReaderPage?: (principal: ResearchAgentPrincipal, run: AgentRunState) => void;
    canCatalogueReaderPage?: (principal: ResearchAgentPrincipal, workspace: import("./contracts.js").WorkspaceContext) => boolean;
  }) {}

  createConversation(p: ResearchAgentPrincipal, requestId: string): ConversationContext {
    return this.conversationView(p, this.deps.store.createConversation(p, { requestId }));
  }
  listConversations(p: ResearchAgentPrincipal, cursor?: string) {
    const size = 20;
    const conversations = this.deps.store.listConversations(p, size + 1, cursor);
    if (conversations.length <= size) return { conversations, nextCursor: null };
    conversations.pop();
    const last = conversations.at(-1)!;
    return { conversations, nextCursor: `${last.activeStatus ? 1 : 0}|${last.updatedAt}|${last.conversationId}` };
  }
  private conversationView(p: ResearchAgentPrincipal, conversation: ConversationContext): ConversationContext {
    const hasAnswers = conversation.messages.some(m => m.role === "assistant" && m.runId);
    const navigation = hasAnswers ? this.deps.store.conversationNavigation(p, conversation.conversationId, FEDERATED_TOOL_VERSION) : undefined;
    return { ...conversation, messages: conversation.messages.map(message => {
      if (message.role !== "assistant" || !message.runId) return message;
      const cataloguingBatches = navigation?.cataloguing.get(message.runId);
      const run = this.deps.reasoning || navigation?.tools.has(message.runId) ? this.deps.store.load(p,message.runId) : undefined;
      const ocrBatches = navigation?.ocr.get(message.runId);
      const manuscriptResults = navigation?.manuscripts.get(message.runId);
      const readWord=navigation?.readWord.get(message.runId);
      const checks = navigation?.incompleteChecks.get(message.runId);
      const answer=message.content ? this.deps.store.readerAnswerView(p,message.runId,message.content) : undefined;
      return { ...message, content:answer?.content ?? "",
        ...(answer && "reversedQuotePage" in answer && answer.reversedQuotePage && {reversedQuotePage:answer.reversedQuotePage}),
        ...(checks?.missing && {incompleteChecks:checks}),
        ...(cataloguingBatches && {cataloguingBatches}),
        ...(ocrBatches && {ocrBatches}),
        ...(manuscriptResults && {manuscriptResults}),
        ...(readWord && {readWord}),
        ...(navigation?.searches.has(message.runId) ? { hasExternalSearch: true as const } : {}),
        ...(run && this.deps.reasoning?.count(p,run) && {hasModelReasoning:true as const}),
        ...(run && this.deps.reasoning?.activityCount(p,run) && {hasModelActivity:true as const}),
        ...(navigation?.tools.has(message.runId) && !run?.envelope.devicePageOcr && !run?.envelope.retainedDesktopOcrId && {hasToolActivity:true as const}),
        ...(navigation?.tasks.has(message.runId) ? {hasSharedTask:true as const} : {}),
        ...(navigation?.pages.has(message.runId) ? {hasReadPages:true as const} : {}),
        ...(navigation?.discussions.has(message.runId) ? { hasDiscussionPage: true as const } : {}) };
    }) };
  }
  requireConversation(p: ResearchAgentPrincipal, conversationId: string): void {
    this.deps.store.requireConversation(p, conversationId);
  }
  getConversation(p: ResearchAgentPrincipal, conversationId: string): ConversationContext {
    return this.conversationView(p, this.deps.store.getConversation(p, conversationId));
  }
  getTurn(p: ResearchAgentPrincipal, conversationId: string, requestId: string): ResearchTurnResult {
    const turn = this.deps.store.getTurn(p, conversationId, requestId);
    return { ...turn, conversation: this.conversationView(p, turn.conversation), dropped: null };
  }

  /** Bind the current account's configured model. Local monetary limits are enforced at the request ledger. */
  binding(p: ResearchAgentPrincipal, profileId: string): { provider: ProviderBinding; thinkingControl: AiThinkingControl | null;
    profile: { id: string; revision: number; credentialRevision: number; dialect: "openai" | "anthropic"; baseUrl: string; modelId: string } } {
    const profile = this.deps.gateway.findProfile(p.accountId, profileId);
    if (!profile || profile.accountId !== p.accountId) return fail("not_found_or_forbidden");
    const local = profile.execution==="member_device" && aiDialect(profile.protocol)==="openai" && profile.credentialStatus!=="configured" &&
      this.deps.deviceModel?.(p.accountId,profileId,profile.baseUrl,profile.modelId);
    if (profile.archivedAt !== null || !profile.enabled || (!local && (profile.execution !== "cloud" || profile.credentialStatus !== "configured"))) fail("capability_unavailable");
    return { thinkingControl: profile.thinkingControl ?? null,
      profile: { id: profile.id, revision: profile.revision, credentialRevision: profile.credentialRevision, dialect: aiDialect(profile.protocol),
        baseUrl: profile.baseUrl, modelId: profile.modelId },
      provider: { profileId, profileRevision: profile.revision, credentialRevision: profile.credentialRevision,
        // Persisted v1 envelopes and their ledger require a positive revision for this retired field.
        usageApprovalRevision: 1,
        dialect: profile.protocol === "native_vendor" ? "anthropic_messages" : "openai_chat_completions", model: profile.modelId } };
  }

  thinkingAvailability(p: ResearchAgentPrincipal, profileId: string, noDocument = false): ResearchThinkingAvailability[] {
    if (!this.accountActive(p)) fail("not_found_or_forbidden");
    const modes = [null, ...Object.keys(AI_THINKING_MODES).filter(isAiThinkingMode)];
    const all = (status: ResearchThinkingAvailability["status"]) => modes.map(mode => ({ mode, status }));
    let binding: ProviderBinding;
    try { binding = this.binding(p, profileId).provider; }
    catch (error) {
      if (error instanceof ResearchAgentStoreError && error.code === "capability_unavailable") return all("unsupported");
      throw error;
    }
    if (!this.deps.provider) return all("accounting_unavailable");
    try { return this.modelAvailability(p, binding, undefined, noDocument); }
    catch (error) {
      if (error instanceof ResearchAgentStoreError && (error.code === "capability_unavailable" || error.code === "not_found_or_forbidden")) return all("unsupported");
      throw error;
    }
  }

  private modelAvailability(p: ResearchAgentPrincipal, binding: ProviderBinding,
    modes?: readonly ResearchThinkingAvailability["mode"][], noDocument = false): ResearchThinkingAvailability[] {
    try {
      return this.deps.provider!.thinkingAvailability(p, binding, modes, noDocument);
    } catch (error) {
      if (error instanceof ResearchProviderError) throw new ResearchAgentStoreError(error.code);
      if (error instanceof AiGatewayError) {
        if (error.code === "invalid_state") fail("approval_required");
        if (error.code === "not_found") fail("not_found_or_forbidden");
        if (error.code === "concurrent_change") fail("source_changed");
      }
      throw error;
    }
  }

  /** Without a provider service, a named mode needs only a shape this wire can carry. */
  private admitThinkingMode(profile: { dialect: "openai" | "anthropic" }, mode: AiThinkingMode | null): void {
    if (mode === null) return;
    if (!isAiThinkingMode(mode)) fail("invalid_input");
    const shape = thinkingModeShape(mode, null);
    if (shape === null || !aiThinkingSupported(profile.dialect, shape)) fail("capability_unavailable");
  }

  /** Freezes the workspace, records the question and creates the queued run in one transaction; a retried request returns the same run. */
  startTurn(p: ResearchAgentPrincipal, conversationId: string, input: ResearchTurnInput): ResearchTurnResult {
    const message = typeof input.message === "string" ? input.message.normalize("NFC").trim() : "";
    if (!message || message.length > RESEARCH_SESSION_LIMITS.messageChars || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(message)) fail("invalid_input");
    assertResearchScope(input.scope);
    const attachment = input.attachment === undefined ? undefined : describeAttachment(input.attachment);
    if (attachment && (input.submissionReview || input.desktopOcr || input.devicePageOcr || input.retainedDesktopOcr ||
        !["auto","none","library","project","objects"].includes(input.scope.kind))) fail("invalid_input");
    let desktopOcr: DesktopOcrReport | undefined;
    if (input.desktopOcr !== undefined) {
      if (!desktopOcrScope(input.scope)) fail("invalid_input");
      try { desktopOcr = parseDesktopOcrReport(input.desktopOcr); } catch { fail("invalid_input"); }
    }
    const { retainedDesktopOcr, devicePageOcr } = input;
    if (devicePageOcr !== undefined && (!devicePageOcr || input.scope.kind !== "reader_page" || retainedDesktopOcr || input.desktopOcr ||
      Object.keys(devicePageOcr).length !== (devicePageOcr.correctionRevision === undefined ? 5 : 6) || typeof devicePageOcr.sourceId !== "string" ||
      !Number.isSafeInteger(devicePageOcr.physicalPage) || devicePageOcr.physicalPage < 1 ||
      !Number.isSafeInteger(devicePageOcr.profileRevision) || devicePageOcr.profileRevision < 1 ||
      typeof devicePageOcr.truncated !== "boolean" || typeof devicePageOcr.text !== "string" || !devicePageOcr.text.trim() ||
      !devicePageOcr.text.isWellFormed() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(devicePageOcr.text) ||
      Buffer.byteLength(devicePageOcr.text) > TRANSIENT_OCR_LIMITS.textBytes)) fail("invalid_input");
    if (devicePageOcr?.correctionRevision !== undefined && (!Number.isSafeInteger(devicePageOcr.correctionRevision) ||
      devicePageOcr.correctionRevision < 2 || !this.deps.attestsOcrCorrection?.(p.accountId,devicePageOcr.sourceId,devicePageOcr.physicalPage,devicePageOcr.correctionRevision))) fail("not_found_or_forbidden");
    if (retainedDesktopOcr !== undefined && (!retainedDesktopOcr || input.scope.kind !== "reader_page" ||
      Object.keys(retainedDesktopOcr).length !== 2 || typeof retainedDesktopOcr.id !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/u.test(retainedDesktopOcr.id) ||
      !Number.isSafeInteger(retainedDesktopOcr.profileRevision) || retainedDesktopOcr.profileRevision < 1)) fail("invalid_input");
    if (input.webEnabled !== undefined && typeof input.webEnabled !== "boolean") fail("invalid_input");
    const webEnabled = input.webEnabled === true;
    const review=input.submissionReview;
    if(review!==undefined && (!review || input.scope.kind!=="none" || webEnabled || input.desktopOcr ||
      !Number.isSafeInteger(review.profileRevision) || review.profileRevision<1 ||
      !Number.isSafeInteger(review.credentialRevision) || review.credentialRevision<0)) fail("invalid_input");
    if (webEnabled && (input.scope.kind === "shared_task" || input.scope.kind === "shared_page" || input.scope.kind === "reader_page" || input.scope.kind === "reader_selection")) fail("invalid_input");
    const requestedAutomatic = input.automatic;
    if (requestedAutomatic !== undefined && ((input.scope.kind !== "auto" && input.scope.kind !== "library" && input.scope.kind !== "reader_selection") || !requestedAutomatic
      || typeof requestedAutomatic !== "object" || Array.isArray(requestedAutomatic) || Object.keys(requestedAutomatic).some(key => key !== "selectionText")
      || (requestedAutomatic.selectionText !== undefined && ((input.scope.kind !== "auto" && input.scope.kind !== "reader_selection") || typeof requestedAutomatic.selectionText !== "string"
        || requestedAutomatic.selectionText.length > MAX_AUTOMATIC_SELECTION || !requestedAutomatic.selectionText.trim()
        || !requestedAutomatic.selectionText.isWellFormed())))) fail("invalid_input");
    if (input.scope.kind === "reader_selection" && !requestedAutomatic?.selectionText) fail("context_unavailable");
    const automatic = requestedAutomatic ?? (input.scope.kind === "auto" || input.scope.kind === "library" ? {} : undefined);
    const mode = input.thinkingMode ?? null;
    const digest = submissionDigest(conversationId, input, message, mode);
    const id = hash(JSON.stringify([p.accountId, input.requestId]));
    const runId = `run_${id}`, turnId = `turn_${id}`;
    let result: ResearchTurnResult, staged = false;
    try { result = this.deps.persistence.runInTransaction(() => {
      const replay = this.deps.store.replaySubmittedRun(p, input.requestId, digest);
      if (replay) {
        if (input.scope.kind === "reader_page") {
          const current = this.deps.freezer.freeze(p, input.workspace, input.scope).workspace.reader;
          if (providerJson(current) !== providerJson(replay.envelope.workspace.reader)) fail("idempotency_conflict");
        }
        const run = replay.envelope.registryVersion === this.deps.registryVersion ? replay
          : this.deps.store.expireRetiredRun(p, replay.envelope.runId, this.deps.registryVersion);
        return { conversation: this.deps.store.getConversation(p, conversationId), run, dropped: null };
      }
      const frozen = this.deps.freezer.freeze(p, input.workspace, input.scope, automatic);
      if ((input.scope.kind === "auto" || input.scope.kind === "reader_selection") && frozen.workspace.navigation.module === "reader") {
        if (frozen.dropped.reader === "source_changed") fail("source_changed");
        if (frozen.dropped.reader === "unavailable") fail("not_found_or_forbidden");
        if ((automatic && !frozen.workspace.reader) || (automatic?.selectionText && !frozen.workspace.reader?.selections.length)) fail("context_unavailable");
      }
      if (input.scope.kind === "reader_selection" && !frozen.workspace.reader?.selections.length) fail("context_unavailable");
      if (automatic && input.scope.kind === "library" && frozen.workspace.navigation.libraryId !== input.scope.libraryId) fail("not_found_or_forbidden");
      const { provider, profile, thinkingControl } = this.binding(p, input.profileId);
      if (input.attachment && (input.attachment.profileRevision!==provider.profileRevision ||
        input.attachment.credentialRevision!==provider.credentialRevision)) fail("source_changed");
      if (review && (review.profileRevision!==provider.profileRevision || review.credentialRevision!==provider.credentialRevision)) fail("source_changed");
      if (retainedDesktopOcr && retainedDesktopOcr.profileRevision !== provider.profileRevision) fail("source_changed");
      if (devicePageOcr) {
        if (provider.dialect !== "openai_chat_completions") fail("capability_unavailable");
        if (provider.profileRevision !== devicePageOcr.profileRevision || frozen.workspace.reader?.source.sourceId !== devicePageOcr.sourceId ||
          frozen.workspace.reader.physicalPage !== devicePageOcr.physicalPage) fail("source_changed");
      }
      // The frozen mode must be one this model and wire can carry.
      if (this.deps.provider) {
        if (mode !== null && !isAiThinkingMode(mode)) fail("invalid_input");
        const status = this.modelAvailability(p, provider, [mode], input.scope.kind === "none" && !webEnabled && !attachment)[0]?.status;
        if (status !== "ready") fail("capability_unavailable");
      } else this.admitThinkingMode(profile, mode);
      const nativeOutput = nativeStepOutputTokens(profile, thinkingModeShape(mode, thinkingControl));
      const profileOutputTokens = Math.min(nativeOutput, this.deps.stepOutputLimit?.(p.accountId, input.profileId) ?? nativeOutput);
      if (!Number.isSafeInteger(profileOutputTokens) || profileOutputTokens < 1) fail("budget_exhausted");
      const maxOutputTokens = devicePageOcr ? Math.min(profileOutputTokens, TRANSIENT_OCR_LIMITS.stepOutputTokens) : profileOutputTokens;
      const bound: ProviderBinding = mode === null ? provider : { ...provider, thinkingMode: mode };
      const conversation = this.deps.store.getConversation(p, conversationId);
      if (conversation.revision !== input.expectedRevision) fail("version_conflict");
      const objects: ObjectReference[] = [...conversation.objects];
      for (const object of frozen.objects) if (!objects.some((known) => known.id === object.id)) objects.push(object);
      if (objects.length > RESEARCH_AGENT_LIMITS.objects) fail("budget_exhausted");
      const saved = this.deps.store.saveConversation(p, input.expectedRevision, { ...conversation, objects, messages: [...conversation.messages,
        { id: `msg_${id}`, turnId, role: "user", content: devicePageOcr ? "" : message, state: "complete", referencedObjectIds: frozen.objects.map((object) => object.id), runId: null }] });
      const desktopOcrCatalogue = (devicePageOcr || retainedDesktopOcr) && input.scope.kind === "reader_page"
        && frozen.workspace.navigation.libraryId !== null && !!frozen.workspace.reader
        && this.deps.canCatalogueReaderPage?.(p, frozen.workspace) === true;
      const maxModelSteps = devicePageOcr
        ? (desktopOcrCatalogue ? TRANSIENT_OCR_LIMITS.catalogueSteps : TRANSIENT_OCR_LIMITS.steps)
        : RESEARCH_SESSION_LIMITS.maxModelSteps;
      const budget: RunBudget = { maxModelSteps,
        maxToolCalls: devicePageOcr ? (desktopOcrCatalogue ? TRANSIENT_OCR_LIMITS.catalogueToolCalls : 1) : RESEARCH_SESSION_LIMITS.maxToolCalls,
        maxInputTokens: devicePageOcr
          ? (desktopOcrCatalogue ? TRANSIENT_OCR_LIMITS.catalogueInputTokens : TRANSIENT_OCR_LIMITS.inputTokens)
          : RESEARCH_SESSION_LIMITS.maxInputTokens,
        maxOutputTokens: maxModelSteps * maxOutputTokens,
        maxEvidenceBytes: devicePageOcr ? TRANSIENT_OCR_LIMITS.textBytes : RESEARCH_SESSION_LIMITS.maxEvidenceBytes,
        deadline: null };
      // Automatic and explicit Library turns use the full research tool set; the model decides which tools the question needs.
      const registryVersion = this.deps.registryVersion;
      const run = this.deps.store.createRun(p, { contractVersion: 1, runId, requestId: input.requestId, turnId, conversationId, conversationRevision: saved.revision,
        accountId: p.accountId, referents: [], workspace: frozen.workspace, scope: input.scope, ...(webEnabled ? { webEnabled: true } : {}),
        ...(attachment && {attachment}),
        ...(review && {submissionReview:true as const}),
        ...(desktopOcr ? { desktopOcr } : {}), ...(retainedDesktopOcr ? { retainedDesktopOcrId: retainedDesktopOcr.id } : {}),
        ...(devicePageOcr ? { devicePageOcr: { digest: hash(devicePageOcr.text), textBytes: Buffer.byteLength(devicePageOcr.text), truncated: devicePageOcr.truncated,
          ...(devicePageOcr.correctionRevision !== undefined && {correctionRevision:devicePageOcr.correctionRevision}) } } : {}),
        ...(desktopOcrCatalogue ? { desktopOcrCatalogue: true } : {}),
        provider: bound, registryVersion, budget }, digest, input.attachment?.text);
      if (devicePageOcr) {
        const transient = this.deps.store.transientOcr;
        if (!transient || !this.deps.dispatcher?.available) return fail("capability_unavailable");
        transient.stage(p, run, message, devicePageOcr.text);
        staged = true;
      }
      if (retainedDesktopOcr || devicePageOcr) {
        const authorize = this.deps.assertDesktopReaderPage;
        if (!authorize) return fail("capability_unavailable");
        authorize(p, run);
      }
      return { conversation: saved, run, dropped: frozen.dropped };
    }); } catch (error) {
      if (staged) this.deps.store.transientOcr?.discard(runId);
      throw error;
    }
    // Execution starts only after the turn has committed.
    return { ...result, conversation: this.conversationView(p, result.conversation), run: this.dispatchQueued(p, result.run) };
  }

  /**
   * Reconnect: the run state, its private output snapshot and events after the client's cursor. Replay never reopens execution of a
   * started run; a run left behind by a stopped process is reconciled first, so its expired lease shows as paused rather than running.
   */
  runSnapshot(p: ResearchAgentPrincipal, runId: string, afterSequence: number, includeTemporary = false): { run: AgentRunState & { pauseRequested?: true; modelQueued?: true; modelRetry?: "busy" | "unreachable" }; output: { turnId: string; content: string; state: string };
    savedSearch?: import("./deep-research-service.js").SavedSearchContext | null;
    draft: ResearchDraftView | null; events: RunEvent[]; modelReasoningSteps?:number; modelActivitySteps?:number; temporaryUntil?: string; verifiedReaderPage?: VerifiedReaderPage; readerAnswerIssue?: ReaderAnswerIssue; failureDetail?: RunFailureDetail } {
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) fail("invalid_input");
    this.reconcile(p, runId);
    return this.deps.persistence.runInTransaction(() => {
      const run = this.deps.store.load(p, runId), output = this.deps.store.privateOutput(p, runId);
      if (run.envelope.devicePageOcr && !includeTemporary) output.content = "";
      // ADR-072: the current step's text while it is written. Not part of the output, the conversation or any model's history.
      const draft = run.envelope.scope.kind === "reader_page" ? null : this.deps.drafts?.view(p.accountId, runId, output.content.length, run.status === "running", (receiptIds) => {
        try {
          if (receiptIds.some(id => this.deps.store.deviceReceiptLibrary(p.accountId, runId, id))) return "status";
          for (const receiptId of receiptIds) this.deps.evidence.revalidateForApproval(p, runId, receiptId);
          return true;
        } catch { return false; }
      }) ?? null;
      if (draft?.text && run.envelope.workspace.navigation.word)
        draft.text=this.deps.store.readerAnswerView(p,runId,draft.text).content;
      const answer = this.deps.store.readerAnswerView(p, runId, output.content);
      const verifiedReaderPage = this.verifiedReaderPage(p, run, answer.content);
      const events = this.deps.store.events(p, runId, afterSequence, RESEARCH_SESSION_LIMITS.eventPage);
      const latestStepError = run.status === "failed" || run.status === "partial" || run.status === "expired" || run.status === "paused"
        ? this.deps.steps?.latestError(p.accountId, runId) ?? null
        : null;
      // The authoritative pause or retirement event may already be behind the polling cursor.
      const checkReason = run.status === "paused" || (run.status === "failed" && run.envelope.registryVersion !== this.deps.registryVersion);
      const stateEvent = checkReason && run.lastEventSequence > 0
        ? events.find(event => event.sequence === run.lastEventSequence)
          ?? this.deps.store.events(p, runId, run.lastEventSequence - 1, 1)[0]
        : undefined;
      const knownReason = stateEvent?.type === "run_state" && stateEvent.payload
        && typeof stateEvent.payload === "object" && !Array.isArray(stateEvent.payload)
        && (stateEvent.payload.reason === "decision_check_unavailable" || stateEvent.payload.reason === "registry_retired");
      const failureDetail = knownReason ? buildRunFailureDetail(run, null, [stateEvent])
        : run.status === "failed" || run.status === "partial" || run.status === "expired" || (run.status === "paused" && latestStepError !== null)
        ? buildRunFailureDetail(run, latestStepError, events)
        : undefined;
      const temporary = run.envelope.devicePageOcr && verifiedReaderPage && this.deps.store.transientOcr?.get(p, runId);
      const modelReasoningSteps=this.deps.reasoning?.count(p,run) ?? 0;
      const modelActivitySteps=this.deps.reasoning?.activityCount(p,run) ?? 0;
      const pausing = run.status === "running" && this.deps.dispatcher?.pauseRequested?.(runId, run.leaseEpoch);
      const queued = run.status === "running" && this.deps.provider?.modelQueued?.(p.accountId, runId, run.leaseEpoch);
      const retry = run.status === "running" && !queued && this.deps.provider?.modelResend?.(runId, run.leaseEpoch);
      const {savedSearchId, researchProjectId} = run.envelope.workspace.navigation;
      return { run: pausing ? { ...run, pauseRequested: true } : queued ? { ...run, modelQueued: true } : retry ? { ...run, modelRetry: retry } : run, ...(modelReasoningSteps && {modelReasoningSteps}), output: { ...output, content: run.envelope.devicePageOcr && !temporary ? "" : answer.content }, draft, events,
        ...(savedSearchId && {savedSearch: this.deps.deepResearch?.savedSearchContext(p.accountId, savedSearchId, researchProjectId ?? null) ?? null}),
        ...(modelActivitySteps && {modelActivitySteps}),
        ...(temporary && Number.isFinite(temporary.expiresAt) ? { temporaryUntil: new Date(temporary.expiresAt).toISOString() } : {}),
        ...(answer.issue ? { readerAnswerIssue: answer.issue } : {}),
        ...(verifiedReaderPage ? { verifiedReaderPage } : {}),
        ...(failureDetail ? { failureDetail } : {}) };
    });
  }

  async modelReasoning(p:ResearchAgentPrincipal,runId:string,offset:number,view?:"activity") {
    this.deps.store.load(p,runId);
    if(!Number.isSafeInteger(offset) || offset<0) fail("invalid_input");
    const empty=view==="activity" ? {activity:[]} : {steps:[],nextOffset:null};
    try {
      if(view==="activity") return await this.deps.reasoning?.activity(p,runId) ?? empty;
      return await this.deps.reasoning?.read(p,runId,offset) ?? empty;
    }
    catch(error) {
      if(!this.accountActive(p)) throw error;
      const code=error && typeof error==="object" && "code" in error ? String(error.code) : "";
      if(["source_changed","context_unavailable","not_found_or_forbidden","tool_not_allowed"].includes(code)) return empty;
      throw error;
    }
  }

  /** A historical search is read from the private tool journal and checked against today's source grant. */
  externalSearch(p: ResearchAgentPrincipal, runId: string, offset: number): ExternalSearchBatch {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= RESEARCH_AGENT_LIMITS.toolCalls) fail("invalid_input");
    return this.deps.persistence.runInTransaction(() => {
      const { total, result } = this.deps.store.externalSearchBatch(p, runId, offset, FEDERATED_TOOL_VERSION);
      if (!result.ok) return fail("not_found_or_forbidden");
      const snapshot = result.value as unknown as FederatedSearchResponse;
      try {
        const sources = this.deps.externalSources;
        recheckExternalSearch(p.accountId, snapshot, sources && (() => sources.settings(p.accountId)));
      } catch (error) {
        if (error instanceof ResearchSourceError && (error.code === "concurrent_change" || error.code === "not_found")) {
          return { offset, total, search: null };
        }
        throw error;
      }
      return { offset, total, search: externalSearchRecords(snapshot) };
    });
  }

  async resolveSharedTask(p:ResearchAgentPrincipal,runId:string) {
    const scope=this.deps.store.completedSharedTask(p,runId);
    if(!this.deps.taskLookup)return fail("not_found_or_forbidden");
    try {const live=await verifyNamedTask(this.deps.taskLookup,p.accountId,scope);this.deps.store.load(p,runId);return live;}
    catch {return fail("not_found_or_forbidden");}
  }
  async resolveDiscussion(p:ResearchAgentPrincipal,runId:string):Promise<VerifiedReaderPage> {
    const selection=this.deps.store.completedDiscussion(p,runId);
    if (!this.deps.discussionLookup) return fail("not_found_or_forbidden");
    try {
      const page=await verifyDiscussion(this.deps.discussionLookup,p.accountId,selection);
      this.deps.store.load(p,runId);
      return {resourceId:page.resourceId,sourceId:page.sourceId,physicalPage:page.physicalPage};
    } catch {return fail("not_found_or_forbidden");}
  }

  /** Both model links and the read-page list use the same authorization and version check. */
  async resolveCitation(p: ResearchAgentPrincipal, runId: string, page: VerifiedReaderPage): Promise<VerifiedReaderPage> {
    const verified = await this.verifiedCitation(p, runId, page);
    return verified?.page ?? fail("not_found_or_forbidden");
  }

  async readPages(p: ResearchAgentPrincipal, runId: string, offset: number): Promise<ReadPageBatch> {
    if (!Number.isSafeInteger(offset) || offset < 0) fail("invalid_input");
    const limit = 8;
    // Look back one receipt without changing the cursor or counting it twice.
    const start = Math.max(0, offset - 1);
    const locators = this.deps.store.readPageLocators(p, runId, start, limit + 1 + (offset - start));
    const previous = offset > 0 ? locators.shift() : undefined;
    const pages: ReadPageBatch["pages"] = [];
    let unverified = 0;
    for (const locator of locators.slice(0, limit)) {
      const verified = await this.verifiedCitation(p, runId, locator, true);
      if (verified) pages.push({ ...verified.page, ...(verified.title && {title:verified.title}) }); else unverified++;
    }
    const first = pages[0];
    const preceding = previous && first && previous.resourceId === first.resourceId &&
      previous.sourceId === first.sourceId && previous.physicalPage + 1 === first.physicalPage
      ? await this.verifiedCitation(p, runId, previous, true) : null;
    this.deps.store.load(p, runId);
    return { pages, ...(unverified && { unverified }), ...(preceding && { precedingPage: preceding.page }),
      nextOffset: locators.length > limit ? offset + limit : null, previousOffset: offset > 0 ? Math.max(0, offset - limit) : null };
  }

  private async verifiedCitation(p: ResearchAgentPrincipal, runId: string, page: VerifiedReaderPage, showTitle = false) {
    for (const receiptId of this.deps.store.pageReceiptIds(p, runId, page)) {
      try {
        const { evidence } = this.deps;
        const check = () => {
          const { receipt } = evidence.revalidateForApproval(p, runId, receiptId);
          if (receipt.location.kind !== "page_text" || receipt.location.physicalPage !== page.physicalPage ||
              receipt.source.resourceId !== page.resourceId || receipt.source.sourceId !== page.sourceId ||
              (showTitle && receipt.origin.kind === "desktop_transient_ocr")) return null;
          const deviceText = deviceTextReceipt(receipt);
          const title = showTitle ? evidence.sourceTitleForReceipt?.(p, runId, receipt) : undefined;
          return { page: { resourceId: page.resourceId, sourceId: page.sourceId, physicalPage: page.physicalPage,
            ...(deviceText && { deviceText }) }, title };
        };
        const verified = evidence.withDeviceEvidence ? await evidence.withDeviceEvidence(p, runId, [receiptId], check) : check();
        if (verified) return verified;
      } catch (error) {
        if (!error || typeof error !== "object" || !("code" in error) ||
            !["source_changed", "version_conflict", "not_found_or_forbidden", "context_unavailable", "tool_not_allowed"].includes(String(error.code))) throw error;
      }
    }
    return null;
  }

  /** A source link represents a page read in this run, independent of any citations the model writes. */
  private verifiedReaderPage(p: ResearchAgentPrincipal, run: AgentRunState, output: string): VerifiedReaderPage | undefined {
    const { scope, workspace, runId } = run.envelope, read = this.deps.revalidateReaderReceipt;
    const reader = workspace.reader;
    if (run.status !== "completed" || !output.trim() ||
      (scope.kind !== "reader_page" && scope.kind !== "reader_selection" && run.envelope.registryVersion !== AUTOMATIC_REGISTRY) || !reader || !read) return;
    const ids = this.deps.store.receiptIds(p, runId);
    if (ids.length < 1 || ids.length > 8) return;
    let sawPageText = false;
    let deviceText: DeviceTextReceipt | undefined;
    try {
      for (const id of ids) {
        const receipt = read(p, runId, id);
        if (receipt.id !== id || receipt.runId !== runId || receipt.accountId !== p.accountId
          || !sameResearchSource(receipt.source, reader.source)) return;
        if (receipt.location.kind === "page_text" && receipt.location.physicalPage === reader.physicalPage) {
          sawPageText = true;
          if (run.envelope.devicePageOcr) {
            const proof = deviceTextReceipt(receipt);
            if (!proof || proof.contentSha256 !== run.envelope.devicePageOcr.digest ||
              proof.correctionRevision !== run.envelope.devicePageOcr.correctionRevision || proof.truncated !== run.envelope.devicePageOcr.truncated) return;
            deviceText = proof;
          }
        } else if (run.envelope.desktopOcrCatalogue === true && receipt.location.kind === "metadata") {
          continue;
        } else {
          return;
        }
      }
    } catch {
      return;
    }
    if (!sawPageText) return;
    return { resourceId: reader.source.resourceId, sourceId: reader.source.sourceId, physicalPage: reader.physicalPage, ...(deviceText && { deviceText }) };
  }

  pause(p: ResearchAgentPrincipal, runId: string, expectedRevision: number): AgentRunState & { pauseRequested: true } {
    const run = this.deps.store.load(p, runId);
    if (run.revision !== expectedRevision) fail("version_conflict");
    if (run.status !== "running" || run.envelope.devicePageOcr) fail("context_conflict");
    if (!this.deps.dispatcher?.requestPause?.(runId, run.leaseEpoch)) fail("capability_unavailable");
    return { ...run, pauseRequested: true };
  }

  cancel(p: ResearchAgentPrincipal, runId: string, expectedRevision: number): AgentRunState {
    const run = this.deps.persistence.runInTransaction(() => {
      const current = this.deps.store.load(p, runId);
      // Only an explicit Stop can keep an in-flight answer. A source-backed step might still turn out to be tool narration.
      const draft = current.envelope.scope.kind === "none" && !current.envelope.webEnabled && current.status === "running" && current.revision === expectedRevision
        ? this.deps.drafts?.view(p.accountId, runId, this.deps.store.privateOutput(p, runId).content.length, true, () => false)
        : null;
      return this.deps.store.cancel(p, runId, expectedRevision, draft?.text);
    });
    this.deps.dispatcher?.abort(runId);
    return run;
  }

  /**
   * Continues a paused or waiting run when the account asks: after a human approval was given, or after the process running it stopped.
   * The runtime continues from its own Core checkpoint, and every tool, approval and provider step is rechecked as on first execution.
   */
  resume(p: ResearchAgentPrincipal, runId: string, expectedRevision: number): AgentRunState {
    const run = this.reconcile(p, runId);
    if (run.envelope.devicePageOcr) fail("context_unavailable");
    if (run.revision !== expectedRevision) fail("version_conflict");
    if (run.status !== "paused" && run.status !== "waiting_approval" && run.status !== "waiting_client") fail("context_conflict");
    if (run.envelope.registryVersion !== this.deps.registryVersion || !this.deps.dispatcher?.resume(p, runId)) fail("capability_unavailable");
    return this.deps.store.load(p, runId);
  }

  private dispatchQueued(p: ResearchAgentPrincipal, run: AgentRunState): AgentRunState {
    if (run.status !== "queued" || run.envelope.registryVersion !== this.deps.registryVersion || !this.deps.dispatcher) return run;
    const { runId, devicePageOcr } = run.envelope;
    if (devicePageOcr && !this.deps.store.transientOcr?.get(p, runId)) return this.deps.store.cancel(p, runId, run.revision);
    try {
      if (!this.deps.dispatcher.dispatch(p, runId)) return run;
    } catch (error) {
      // An old authorization or a competing claim/cancel must not hide the committed run.
      if (!(error instanceof ResearchAgentStoreError) || !["lease_lost", "version_conflict", "cancelled"].includes(error.code)) throw error;
    }
    return this.deps.store.load(p, runId);
  }

  /** A committed queued run is started; a running run that no process here executes is paused once its lease has expired. */
  private reconcile(p: ResearchAgentPrincipal, runId: string): AgentRunState {
    const run = this.deps.store.load(p, runId);
    if (run.envelope.registryVersion !== this.deps.registryVersion)
      return this.deps.store.expireRetiredRun(p, runId, this.deps.registryVersion);
    if (run.status === "queued") return this.dispatchQueued(p, run);
    if (run.status !== "running" || this.deps.dispatcher?.isActive(runId)) return run;
    try { return this.deps.store.recover(p, runId, run.revision); } catch (error) {
      if (error instanceof ResearchAgentStoreError && (error.code === "lease_lost" || error.code === "version_conflict")) return this.deps.store.load(p, runId);
      throw error;
    }
  }

  /**
   * Historical evidence review: every receipt the conversation's runs recorded is revalidated now against current authority, version and
   * digest. Text is never returned here; a changed or unavailable receipt must not be presented as current evidence.
   */
  historicalEvidence(p: ResearchAgentPrincipal, conversationId: string): { runId: string; receiptId: string; status: HistoricalEvidenceStatus }[] {
    const result: { runId: string; receiptId: string; status: HistoricalEvidenceStatus }[] = [];
    for (const runId of this.deps.store.conversationRunIds(p, conversationId)) {
      for (const receiptId of this.deps.store.receiptIds(p, runId)) {
        let status: HistoricalEvidenceStatus = "current";
        try { this.deps.evidence.revalidateForApproval(p, runId, receiptId); } catch (error) {
          const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
          if (code === "not_found_or_forbidden" && !this.accountActive(p)) throw error;
          status = CHANGED.has(code) ? "changed" : "unavailable";
        }
        result.push({ runId, receiptId, status });
      }
    }
    return result;
  }

  private accountActive(p: ResearchAgentPrincipal): boolean {
    const account = this.deps.persistence.repositories.accounts.findById(p.accountId);
    return !!account && account.state === "active" && account.authRevision === p.authRevision;
  }
}

/**
 * Maps Core's bounded, secret-free step diagnostic token (migration 065) and terminal run event into
 * an actionable stage + HTTP status + traceable request/run ID so the UI never collapses distinct failures
 * (e.g. 401 invalid key vs 402 balance vs 429 rate limit vs 400 protocol vs network/timeout vs tool error)
 * into one vague "check model settings and network" banner.
 */
export function buildRunFailureDetail(
  run: AgentRunState,
  latestStepError: { stepId: string; state: string; reasonCode: string | null; providerErrorCode: string | null } | null,
  events: readonly RunEvent[],
): RunFailureDetail {
  const runStateEvent = events.findLast((event) => event.type === "run_state")?.payload;
  const runReason = runStateEvent && typeof runStateEvent === "object" && !Array.isArray(runStateEvent) && typeof runStateEvent.reason === "string"
    ? runStateEvent.reason
    : null;
  if (runReason === "registry_retired") return {
    stage: "tool_execution", diagnosticCode: runReason, httpStatus: null, stepId: null,
    requestId: run.envelope.requestId, runId: run.envelope.runId,
  };
  const toolCode = lastToolFailure(events, run.envelope.runId)?.code;

  const diagnosticCode = latestStepError?.providerErrorCode || latestStepError?.reasonCode || runReason || toolCode || "unknown_error";
  const statusMatch = /_(\d{3})$/u.exec(diagnosticCode);
  const parsedStatus = statusMatch ? Number(statusMatch[1]) : null;
  const httpStatus = parsedStatus !== null && parsedStatus >= 100 && parsedStatus <= 599 ? parsedStatus : null;

  let stage: AgentFailureStage = "unknown";
  if (httpStatus === 402) {
    stage = "model_billing";
  } else if (httpStatus === 401 || httpStatus === 403 || diagnosticCode.startsWith("provider_auth_failed")) {
    stage = "model_auth";
  } else if (httpStatus === 429 || diagnosticCode.startsWith("provider_rate_limited")) {
    stage = "model_rate_limit";
  } else if (httpStatus === 400 || httpStatus === 404 || httpStatus === 405 || httpStatus === 422 || diagnosticCode === "capability_unavailable" || diagnosticCode === "approval_required" || diagnosticCode === "egress_denied") {
    stage = "model_request";
  } else if ((httpStatus !== null && httpStatus >= 500 && httpStatus <= 599) || diagnosticCode.startsWith("provider_unavailable")) {
    stage = "model_upstream";
  } else if (diagnosticCode === "connection_timeout" || diagnosticCode === "timeout" || run.status === "expired") {
    stage = "timeout";
  } else if (diagnosticCode === "connection_failed" || diagnosticCode === "device_response_interrupted"
      || diagnosticCode === "provider_redirect_refused" || diagnosticCode === "outcome_unknown") {
    stage = "network";
  } else if (diagnosticCode === "invalid_provider_output" || diagnosticCode.startsWith("provider_response_invalid")) {
    stage = "model_output";
  } else if (diagnosticCode === "budget_exhausted") {
    stage = "budget";
  } else if (diagnosticCode === "decision_check_unavailable" || (toolCode && !latestStepError)) {
    stage = "tool_execution";
  }

  return {
    stage,
    diagnosticCode,
    httpStatus,
    stepId: latestStepError?.stepId ?? null,
    requestId: run.envelope.requestId,
    runId: run.envelope.runId,
  };
}
