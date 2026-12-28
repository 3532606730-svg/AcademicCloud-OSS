import { catalogueReadFailure, describeRunFailureDetail, FAILURE, FailureReference, manuscriptProposalFailure, submittedOperations } from "./agent-failure.tsx";
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { HistoricalTaskStatus } from "./shared-project-tasks.tsx";
import { deviceTextLabel } from "./device-text-receipt.ts";
import { DEVICE_PAGE_OCR_ANSWER_MS, lastToolFailure } from "../../backend/src/research-agent/contracts.ts";
import { ApiError, type AcademicCloudApi } from "./api.ts";
import { browserSessionStorage } from "./assistant-session.ts";
import { AgentDecisionCard } from "./agent-decision-card.tsx";
import { isOwnWriting } from "./direct-writing.ts";
import { AnswerMarkdown } from "./answer-markdown.tsx";
import { AgentModelActivity, AgentModelReasoning, HistoricalActivity } from "./agent-model-reasoning.tsx";
import { AgentToolTrace, AgentTurnView } from "./agent-turn-view.tsx";
import { AgentReadPages, PageTranslationHistory } from "./agent-read-pages.tsx";
import { AgentSearchSources } from "./agent-search-sources.tsx";
import { CatalogueDiscoveryResults, LibraryBatchProgress } from "./catalogue-discovery-results.tsx";
import { CATALOGUE_DISCOVERY_TOOL } from "../../backend/src/research-agent/catalogue-contract.ts";
import { TERMINAL_AGENT_STATES, applyAgentTurn, browserLocalStorage, isAmbiguousTurnFailure, openAgentSession, persistAgentConversation, pollAgentRun, selectAgentConversation,
  forgetAgentSubmission, rememberAgentSubmission, restoreAgentSubmission,
  type AgentDecision, type AgentRunView, type AgentSessionState, type AgentSubmissionLocator, type AgentTurnInput, type AgentTurnResult, type AgentTurnSubmission } from "./agent-session.ts";
import { useLanguage } from "./i18n-react.tsx";
import { desktopHost } from "./desktop-host.ts";
import "./agent-conversation.css";

const ManuscriptResultActions = lazy(() => import("./manuscript-word-output.tsx").then(m => ({ default: m.ManuscriptResultActions })));
const POLL_MS = 800;
const PAUSED_POLL_MS = 15_000;
const READBACK_RETRY_MS = 600;
const WAITING = new Set(["paused", "waiting_approval", "waiting_client"]);
type RecoveryState = "checking" | "missing" | "unconfirmed" | "retrying" | "retry_refused";
type PendingTurn = AgentSubmissionLocator & { input: AgentTurnSubmission | null; onCommitted: () => void; displayTemporary?: () => boolean };

export interface AgentDockState {
  state: AgentSessionState | null;
  decisions: AgentDecision[];
  error: string | null;
  busy: boolean;
  activeOcr?: { runId:string; approvalId:string; counts?: { saved:number; total:number } } | null;
  deviceOcr?: { runId: string; savedPages: number; searchablePages: number; reviewPages?: number } | null;
  catalogueCommit?: { runId: string; proposalId: string; metadataVersion: string } | null;
}

/**
 * The dock's client session (AR1c/AR4). Core owns the conversation, the run and its workspace; this hook only follows them: it opens the
 * account's session, polls the active run from the last-applied cursor, and reports decisions the run is waiting for. Nothing here can
 * start a paid step except an explicit `send`, `resume` or `decide` from the member.
 */
// A null account pointer gives a single-purpose editor its own in-memory session. It starts
// explicitly with reset() and never opens or changes the dock's selected conversation.
export function useAgentSession(api: AcademicCloudApi, accountId: string | null, enabled: boolean, onRecovered?: (message: string) => void, initialConversationId?: string) {
  const initialTarget = useRef(initialConversationId);
  const [state, setState] = useState<AgentSessionState | null>(null);
  const lastReceipt = state?.run?.completedOperationReceiptIds?.at(-1);
  useEffect(() => {
    if (lastReceipt) window.dispatchEvent(new Event("academiccloud:operation-committed"));
  }, [lastReceipt]);
  const [decisions, setDecisions] = useState<AgentDecision[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusyState] = useState(false);
  const [activeOcr, setActiveOcr] = useState<AgentDockState["activeOcr"]>(null);
  const [deviceOcr, setDeviceOcr] = useState<AgentDockState["deviceOcr"]>(null);
  const [catalogueCommit, setCatalogueCommit] = useState<AgentDockState["catalogueCommit"]>(null);
  const [recovery, setRecovery] = useState<RecoveryState | null>(null);
  const busyRef = useRef(false), stateRef = useRef<AgentSessionState | null>(null), generation = useRef(0);
  const opening = useRef<AbortController | null>(null);
  const turnRequest = useRef<AbortController | null>(null);
  const pendingTurn = useRef<PendingTurn | null>(null);
  const restoredTurn = useRef<AgentSubmissionLocator | null>(null);
  const temporaryRun = useRef<string | undefined>(undefined);
  const session = api.agentSession;
  const setBusy = useCallback((value: boolean) => { busyRef.current = value; setBusyState(value); }, []);
  const apply = useCallback((next: AgentSessionState) => {
    stateRef.current = next; setState(next); setPollError(null);
  }, []);

  const reopen = useCallback(() => {
    if (accountId === null || !enabled || !session || stateRef.current || opening.current) return;
    const epoch = generation.current;
    setError(null);
    const controller = new AbortController();
    opening.current = controller;
    const target = restoredTurn.current ? undefined : initialTarget.current;
    const request = target ? selectAgentConversation(session, accountId, target, controller.signal)
      : openAgentSession(session, browserLocalStorage(), accountId, controller.signal, restoredTurn.current?.conversationId);
    void request.then((opened) => {
        if (generation.current !== epoch || controller.signal.aborted) return;
        if (target) persistAgentConversation(browserLocalStorage(), accountId, target);
        initialTarget.current = undefined;
        apply(opened);
      })
      .catch((caught: unknown) => { if (generation.current === epoch && !controller.signal.aborted) setError(code(caught)); })
      .finally(() => { if (opening.current === controller) opening.current = null; });
  }, [accountId, apply, enabled, session]);

  useLayoutEffect(() => {
    generation.current++;
    setBusy(false);
    restoredTurn.current = enabled && session && accountId !== null ? restoreAgentSubmission(browserSessionStorage(), accountId) : null;
    setRecovery(restoredTurn.current ? "checking" : null);
    setError(null);
    setPollError(null);
    setActiveOcr(null);
    setDeviceOcr(null);
    setCatalogueCommit(null);
    pendingTurn.current = null;
    temporaryRun.current = undefined;
    stateRef.current = null;
    setState(null);
    reopen();
    return () => {
      generation.current++;
      opening.current?.abort(); opening.current = null;
      turnRequest.current?.abort(); turnRequest.current = null;
    };
  }, [accountId, api, enabled, reopen, session, setBusy]);

  const clearTemporaryRun = useCallback(() => {
    temporaryRun.current = undefined;
    const current = stateRef.current;
    if (current?.temporaryUntil) apply({ ...current, output: "", verifiedReaderPage: undefined, temporaryUntil: undefined });
  }, [apply]);
  useEffect(() => {
    if (!state?.temporaryUntil) return;
    const remaining = Math.min(DEVICE_PAGE_OCR_ANSWER_MS, Math.max(0, Date.parse(state.temporaryUntil) - Date.now()));
    const timer = setTimeout(clearTemporaryRun, remaining);
    return () => clearTimeout(timer);
  }, [state?.temporaryUntil, clearTemporaryRun]);

  // One loop per active run: it reads from the last-applied cursor and stops as soon as Core's pointer has no run left.
  useEffect(() => {
    if (!enabled || !session || !state?.pointer.activeRunId) return;
    let active = true, timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const tick = async () => {
      const current = stateRef.current;
      if (!active || !current?.pointer.activeRunId) return;
      try {
        const next = await pollAgentRun(session, current, controller.signal, temporaryRun.current);
        if (!active || stateRef.current !== current) return;
        apply(next.temporaryUntil && next.run?.runId !== temporaryRun.current
          ? { ...next, output: "", verifiedReaderPage: undefined, temporaryUntil: undefined } : next);
      } catch (caught) {
        if (active && stateRef.current === current) {
          if (current.reasoningActive || current.writingActive) apply({...current, reasoningActive:false, writingActive:false});
          setPollError(isAmbiguousTurnFailure(caught) ? "reconnecting" : code(caught));
        }
      } finally {
        if (active && stateRef.current?.pointer.activeRunId === current.pointer.activeRunId) {
          // Resume and stop trigger an immediate refresh. A paused task only needs to notice changes from another window.
          timer = setTimeout(tick, stateRef.current.run?.status === "paused" ? PAUSED_POLL_MS : POLL_MS);
        }
      }
    };
    void tick();
    return () => { active = false; controller.abort(); if (timer !== undefined) clearTimeout(timer); };
  }, [accountId, apply, enabled, session, state?.pointer.activeRunId, refresh]);

  const commitTurn = useCallback((current: AgentSessionState, result: AgentTurnResult, turn: PendingTurn) => {
    const next = applyAgentTurn(current, result);
    pendingTurn.current = null;
    if (accountId !== null) forgetAgentSubmission(browserSessionStorage(), accountId, turn);
    setRecovery(null);
    temporaryRun.current = result.run.transient && turn.displayTemporary?.() ? result.run.runId : undefined;
    apply(next);
    turn.onCommitted();
  }, [accountId, apply]);

  const checkSubmission = useCallback(async (attempts = 1) => {
    const turn = pendingTurn.current, locator = turn ?? restoredTurn.current, current = stateRef.current;
    if (!session || !locator || !current || busyRef.current) return;
    if (current.conversation.conversationId !== locator.conversationId) { setRecovery("unconfirmed"); return; }
    const epoch = generation.current;
    const controller = new AbortController();
    turnRequest.current = controller;
    const live = () => generation.current === epoch && !controller.signal.aborted;
    setBusy(true); setRecovery("checking"); setError(null);
    try {
      for (let attempt = 0; attempt < attempts; attempt++) {
        try {
          const result = await session.getTurn(locator.conversationId, locator.requestId, controller.signal);
          if (!live()) return;
          if (turn) commitTurn(current, result, turn);
          else {
            const latest = stateRef.current;
            if (!latest || latest.conversation.conversationId !== locator.conversationId) return;
            const next = applyAgentTurn(latest, result);
            const question = result.conversation.messages.find(message => message.role === "user" && message.turnId === result.run.turnId);
            if (!question) throw new TypeError("Saved turn has no question");
            // Opening the conversation may already have polled this run, or a newer run from another tab.
            if (latest.run?.runId !== result.run.runId && result.conversation.revision > latest.conversation.revision) apply(next);
            restoredTurn.current = null;
            if (accountId !== null) forgetAgentSubmission(browserSessionStorage(), accountId, locator);
            onRecovered?.(question.content);
            setRecovery(null);
          }
          return;
        } catch (caught) {
          if (!live()) return;
          const missing = caught instanceof ApiError && caught.status === 404;
          if (attempt === attempts - 1 || (!missing && !isAmbiguousTurnFailure(caught))) {
            setRecovery(missing && turn ? "missing" : "unconfirmed");
            return;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, READBACK_RETRY_MS));
        if (!live()) return;
      }
    } finally {
      if (live()) { turnRequest.current = null; setBusy(false); }
    }
  }, [accountId, apply, commitTurn, onRecovered, session, setBusy]);

  const openedConversation = state?.conversation.conversationId;
  useEffect(() => {
    if (openedConversation && restoredTurn.current) void checkSubmission();
  }, [checkSubmission, openedConversation]);

  useEffect(() => {
    const reconnect = () => {
      if (!stateRef.current) reopen();
      else void checkSubmission();
    };
    window.addEventListener("online", reconnect);
    return () => window.removeEventListener("online", reconnect);
  }, [checkSubmission, reopen]);

  const submitTurn = useCallback(async (turn: PendingTurn, current: AgentSessionState, retry: boolean) => {
    const input = turn.input;
    if (!session || !input) return;
    const epoch = generation.current;
    const controller = new AbortController();
    turnRequest.current = controller;
    const live = () => generation.current === epoch && !controller.signal.aborted;
    setBusy(true); setError(null);
    if (retry) setRecovery("retrying");
    try {
      const result = await session.startTurn(turn.conversationId, input, controller.signal);
      if (live()) commitTurn(current, result, turn);
      return;
    } catch (caught) {
      if (!live()) return;
      if (!isAmbiguousTurnFailure(caught)) {
        if (retry) setRecovery("retry_refused");
        else {
          pendingTurn.current = null;
          if (accountId !== null) forgetAgentSubmission(browserSessionStorage(), accountId, turn);
          const failure = code(caught);
          setError(input.attachment && caught instanceof ApiError && caught.status === 413 ? "attachment_too_large" :
            input.attachment && failure === "invalid_input" ? "attachment_invalid" :
            input.attachment && failure === "capability_unavailable" ? "attachment_tools" : failure);
        }
        return;
      }
    } finally {
      if (live()) { turnRequest.current = null; setBusy(false); }
    }
    // A miss can race the original commit. These automatic attempts only read the exact submission.
    if (input.devicePageOcr) turn.input = null;
    await checkSubmission(2);
  }, [accountId, checkSubmission, commitTurn, session, setBusy]);

  const send = useCallback((input: AgentTurnInput, onCommitted: () => void, displayTemporary?: () => boolean) => {
    const current = stateRef.current;
    if (!session || !current || current.pointer.activeRunId || busyRef.current || pendingTurn.current || restoredTurn.current) return false;
    const requestId = globalThis.crypto.randomUUID(), conversationId = current.conversation.conversationId;
    const turn: PendingTurn = { conversationId, requestId, input: { ...input, requestId, expectedRevision: current.conversation.revision },
      onCommitted, ...(displayTemporary ? { displayTemporary } : {}) };
    pendingTurn.current = turn;
    if (accountId !== null) rememberAgentSubmission(browserSessionStorage(), accountId, { conversationId, requestId });
    void submitTurn(turn, current, false);
    return true;
  }, [accountId, session, submitTurn]);

  const retrySubmission = useCallback(() => {
    const turn = pendingTurn.current, current = stateRef.current;
    if (recovery === "missing" && turn?.input && current?.conversation.conversationId === turn.conversationId && !busyRef.current) {
      void submitTurn(turn, current, true);
    }
  }, [recovery, submitTurn]);

  const control = useCallback(async (action: "cancel" | "pause" | "resume", runId: string, revision: number) => {
    if (!session || busyRef.current || stateRef.current?.pointer.activeRunId !== runId) return;
    const epoch = generation.current;
    setBusy(true); setError(null);
    try {
      if (action === "resume") { await session.resumeRun(runId, revision); return; }
      const request = action === "pause" ? session.pauseRun : session.cancelRun;
      if (!request) return;
      try { await request(runId, revision); } catch (caught) {
        const current = stateRef.current;
        if (code(caught) !== "version_conflict" || generation.current !== epoch || current?.pointer.activeRunId !== runId) throw caught;
        const { run } = await session.runSnapshot(runId, current.pointer.cursor);
        if (generation.current === epoch && stateRef.current?.pointer.activeRunId === runId && run.runId === runId && !TERMINAL_AGENT_STATES.has(run.status)) {
          if (action === "pause" && (run.status !== "running" || run.pauseRequested || run.transient)) return;
          await request(runId, run.revision);
        }
      }
    }
    catch (caught) { if (generation.current === epoch) setError(code(caught)); }
    finally {
      if (generation.current === epoch) { setBusy(false); setRefresh(value => value + 1); }
    }
  }, [setBusy, session]);

  const decide = useCallback(async (decision: AgentDecision, accept: boolean) => {
    const run = stateRef.current?.run;
    if (!session || !run || (decision.clientExecution && !decision.deviceOnly) || decision.proposal.runId !== run.runId || busyRef.current) return;
    const epoch = generation.current;
    setBusy(true); setError(null);
    try {
      if (accept && decision.deviceOnly) {
        const host = desktopHost()?.compute;
        if (!host?.runApprovedOcr) return;
        if (decision.approvalState === "pending") await session.confirmDecision(decision.proposal.id, decision.proposal.digest);
        if (generation.current !== epoch) return;
        const approved = { runId:run.runId, approvalId:decision.approvalId };
        setActiveOcr(approved);
        const outcome = await host.runApprovedOcr(decision.proposal.id, counts => {
          if (generation.current === epoch) setActiveOcr({ ...approved, counts });
        });
        if (generation.current !== epoch) return;
        if (outcome.ok) {
          setDeviceOcr({ runId: run.runId, savedPages: outcome.savedPages, searchablePages: outcome.searchablePages,
            ...(outcome.reviewPages && { reviewPages: outcome.reviewPages }) });
        } else setError(outcome.code);
        return;
      }
      if (decision.directCatalogueCommit) {
        if (accept) {
          if (!session.commitCatalogueDecision) return;
          const approved = await session.confirmDecision(decision.proposal.id, decision.proposal.digest) as { id?: unknown; operationKey?: unknown } | null;
          if (generation.current !== epoch) return;
          if (!approved || typeof approved.id !== "string" || typeof approved.operationKey !== "string") {
            setError("approval_mismatch");
            return;
          }
          const committed = await session.commitCatalogueDecision(decision.proposal.id, approved.id, approved.operationKey);
          if (generation.current !== epoch) return;
          setCatalogueCommit({ runId: run.runId, proposalId: decision.proposal.id, metadataVersion: committed.metadataVersion });
        } else {
          await session.revokeDecision(decision.proposal.id, decision.proposal.digest);
          if (generation.current !== epoch) return;
        }
        return;
      }
      try {
        if (accept) await session.confirmDecision(decision.proposal.id, decision.proposal.digest);
        else await session.revokeDecision(decision.proposal.id, decision.proposal.digest);
      } catch (caught) {
        if (code(caught) !== "capability_unavailable") throw caught;
        if (generation.current === epoch) setError("decision_check_unavailable");
        return;
      }
      if (generation.current !== epoch) return;
      const latest = await session.runSnapshot(run.runId, run.lastEventSequence);
      if (generation.current === epoch && stateRef.current?.pointer.activeRunId === run.runId && latest.run.runId === run.runId
        && WAITING.has(latest.run.status)) await session.resumeRun(run.runId, latest.run.revision);
    } catch (caught) { if (generation.current === epoch) setError(code(caught)); }
    finally {
      if (generation.current === epoch) { setActiveOcr(null); setBusy(false); setRefresh(value => value + 1); }
    }
  }, [setBusy, session]);

  const reset = useCallback(async () => {
    if (!session || busyRef.current || pendingTurn.current || restoredTurn.current) return false;
    const epoch = generation.current;
    opening.current?.abort();
    setBusy(true); setError(null);
    try {
      const conversation = await session.createConversation(globalThis.crypto.randomUUID());
      if (generation.current !== epoch) return false;
      if (accountId !== null) persistAgentConversation(browserLocalStorage(), accountId, conversation.conversationId);
      temporaryRun.current = undefined;
      setDecisions([]);
      apply({ conversation, pointer: { conversationId: conversation.conversationId, activeRunId: null, cursor: 0 },
        run: null, output: "", draft: "", events: [], evidence: [], evidenceUnavailable: false });
      return true;
    } catch (caught) {
      if (generation.current === epoch) setError(upgradeFailure(code(caught)) ?? "conversation_create_failed");
      return false;
    }
    finally { if (generation.current === epoch) setBusy(false); }
  }, [accountId, apply, setBusy, session]);

  /** Switching changes the followed run. A committed run continues under Core's ownership. */
  const open = useCallback(async (conversationId: string) => {
    if (accountId === null || !session || busyRef.current || pendingTurn.current || restoredTurn.current) return false;
    if (stateRef.current?.conversation.conversationId === conversationId) return true;
    const epoch = generation.current;
    opening.current?.abort();
    const controller = new AbortController();
    opening.current = controller;
    setBusy(true); setError(null);
    try {
      const opened = await selectAgentConversation(session, accountId, conversationId, controller.signal);
      if (generation.current !== epoch || controller.signal.aborted) return false;
      persistAgentConversation(browserLocalStorage(), accountId, conversationId);
      temporaryRun.current = undefined;
      setDecisions([]);
      apply(opened);
      return true;
    } catch (caught) {
      if (generation.current === epoch && !controller.signal.aborted) setError(upgradeFailure(code(caught)) ?? "conversation_open_failed");
      return false;
    }
    finally {
      if (opening.current === controller) opening.current = null;
      if (generation.current === epoch) setBusy(false);
    }
  }, [accountId, apply, session, setBusy]);

  // A decision is read only while the run is actually waiting for one, so a card is never shown for a run that already moved on.
  const waiting = state?.run && WAITING.has(state.run.status) && state.run.pendingApprovalIds.length ? state.run : null;
  useEffect(() => {
    if (!session || !waiting) { setDecisions([]); return; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    setDecisions([]);
    const load = () => void session.runDecisions(waiting.runId, controller.signal)
      .then((items) => { if (!controller.signal.aborted) setDecisions(items); })
      .catch((error: unknown) => {
        if (!controller.signal.aborted && isAmbiguousTurnFailure(error)) timer = setTimeout(load, POLL_MS);
      });
    load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [session, waiting?.runId, waiting?.status, waiting?.revision, refresh]);

  const running = state?.pointer.activeRunId != null;
  const canRetrySubmission = recovery === "missing" && !!pendingTurn.current?.input;
  return { state, decisions, error: error ?? pollError, busy, running, send, recovery, checkSubmission, retrySubmission, canRetrySubmission, activeOcr, deviceOcr, catalogueCommit, clearTemporaryRun,
    cancel: (runId: string, revision: number) => control("cancel", runId, revision),
    pause: session?.pauseRun ? (run: AgentRunView) => control("pause", run.runId, run.revision) : undefined,
    resume: (runId: string, revision: number) => control("resume", runId, revision), decide, reset, open } as const;
}

/** The same union the local error text uses; Core's codes are shown as themselves, never as a raw exception message. */
function code(caught: unknown): string {
  return caught && typeof caught === "object" && "code" in caught ? String(caught.code)
    : caught && typeof caught === "object" && "status" in caught ? `http_${String((caught as { status: unknown }).status)}` : "connection_failed";
}

function upgradeFailure(value: string | null | undefined) {
  return value === "device_upgrade_in_progress" || value === "device_upgrade_space" || value === "device_upgrade_temp_space" || value === "device_upgrade_backup_failed" ? value : null;
}

const READER_FAILURE = {
  output_limit: ["回答达到输出上限。可以缩小问题范围后重试。", "The answer reached its output limit. Try asking a narrower question."],
  source_read_failed: ["本次未能核验原文。请检查当前页的文本或 OCR 后重试。", "Could not verify the page. Check its text or OCR and try again."],
  source_access_denied: ["无法访问所选原文。请检查文献权限后重试。", "The selected source is unavailable to your account. Check access and try again."],
} as const;

/**
 * One account's dock conversation: the messages Core recorded, the run being followed (with its draft and tool trace), and the decisions it
 * waits for. It renders no local transcript of its own, so a reload shows exactly what Core holds.
 */
export function AgentConversation({ dock, api, wordContext, visible = true, separateTaskDetails = false, showTranscript = true, onCancel, onResume, onDecide, directWriting = false, onOpenHistory, onPageRetry, onOpenVerifiedPage, onReviewDeviceText, onOpenDiscussionPage, onOpenSource, onOpenSettings }: {
  dock: ReturnType<typeof useAgentSession>;
  wordContext?:import("./assistant-context.tsx").AssistantContextData;
  visible?: boolean;
  separateTaskDetails?: boolean;
  showTranscript?: boolean;
  api?: AcademicCloudApi;
  onCancel?: (runId: string, revision: number) => void; onResume?: (runId: string, revision: number) => void;
  onDecide?: (decision: AgentDecision, accept: boolean) => void; onPageRetry?: () => void;
  /** The researcher lets the assistant write into the own drafts and notes without a question for each change. */
  directWriting?: boolean; onOpenHistory?: (() => void) | undefined;
  onOpenVerifiedPage?: (runId: string) => void;
  onReviewDeviceText?: (runId: string) => void;
  onOpenDiscussionPage?: (runId: string) => void;
  onOpenSource?: (runId: string, resourceId: string, sourceId: string, physicalPage: number) => void;
  onOpenSettings?: (() => void) | undefined }) {
  const { language } = useLanguage();
  const text = (cn: string, en: string) => language === "zh-CN" ? cn : en;
  const state = dock.state;
  const [approved, setApproved] = useState<{ runId: string; approvalId: string }[]>([]); // Approvals given by the setting; one that failed returns as a card.
  const written = approved.filter(item => item.runId === state?.run?.runId).map(item => item.approvalId);
  const automatic = !!(directWriting && visible && onDecide && !dock.busy && !dock.error && state?.run && WAITING.has(state.run.status));
  const nextWriting = automatic ? dock.decisions.find(decision => decision.proposal.runId === state!.run!.runId && isOwnWriting(decision) &&
    state!.run!.pendingApprovalIds.includes(decision.approvalId) && !written.includes(decision.approvalId)) : undefined;
  const write = useEffectEvent((decision: AgentDecision) => { setApproved(items => [...items, { runId: decision.proposal.runId, approvalId: decision.approvalId }]); onDecide?.(decision, true); });
  useEffect(() => { if (nextWriting) write(nextWriting); }, [nextWriting?.approvalId]);
  const upgrade = upgradeFailure(dock.error);
  if (!state && upgrade) return <p className="agent-dock-error" role="alert">{text(...FAILURE[upgrade]!)}</p>;
  if (!state) return dock.error ? <p className="agent-dock-error" role="alert">{text("无法打开会话。请检查连接后重试。", "Could not open the conversation. Check your connection and try again.")}</p>
    : <p className="agent-dock-loading" role="status">{text("正在打开会话…", "Opening the conversation…")}</p>;
  const run = state.run, active = run !== null && !TERMINAL_AGENT_STATES.has(run.status), verifiedPage = state.verifiedReaderPage;
  const executing = active && dock.activeOcr?.runId === run.runId ? dock.activeOcr : null;
  const decisions = active && WAITING.has(run.status) ? dock.decisions.filter((decision) => decision.proposal.runId === run.runId &&
    decision.approvalId !== executing?.approvalId && run.pendingApprovalIds.includes(decision.approvalId)) : [];
  const canResume = run?.pendingApprovalIds.every((id) => decisions.some((decision) => decision.approvalId === id && !decision.clientExecution && !decision.directCatalogueCommit && decision.approvalState === "approved"));
  const failure = dock.error === "reconnecting" ? text("连接中断，正在重新获取任务进度…", "Connection interrupted. Reconnecting to the task…")
    : dock.error ? text(...(FAILURE[dock.error] ?? ["本次回答未完成。可重试，或检查模型设置与网络。", "This answer did not complete. Retry, or check model settings and the network."])) : null;
  const readerFailure = state.readerAnswerIssue ? READER_FAILURE[state.readerAnswerIssue] : null;
  const lastFailure = run ? lastToolFailure(state.events, run.runId) : null;
  const toolFailureCode = lastFailure?.code;
  // A failed run records why on its final status event; that reason comes before any earlier tool error the model already handled.
  const runState = state.events.findLast(event => event.type === "run_state")?.payload;
  const runFailureCode = runState && typeof runState === "object" && !Array.isArray(runState) && typeof runState.reason === "string" ? runState.reason : null;
  const detailedFailure = state.failureDetail ? describeRunFailureDetail(state.failureDetail, language === "zh-CN", run?.status === "paused", lastFailure) : null;
  const submitted = run && submittedOperations(run, language === "zh-CN");
  const runFailure = detailedFailure ?? catalogueReadFailure(runFailureCode, lastFailure, language === "zh-CN") ?? (runFailureCode ? text(...(FAILURE[runFailureCode] ?? FAILURE.provider_failure!))
    : run?.status === "cancelled" ? text("已停止", "Stopped") : null);
  const citedPage = (runId?: string | null) => runId && onOpenSource
    ? (resourceId: string, sourceId: string, page: number) => onOpenSource(runId, resourceId, sourceId, page) : undefined;
  const temporaryTurns = new Set(state.conversation.messages.filter(message => message.role === "user" && !message.content).map(message => message.turnId));
  const toolFailure = toolFailureCode ? text(...(manuscriptProposalFailure(lastFailure) ?? FAILURE[toolFailureCode] ??
    ["资料工具未能完成，本轮没有核实结果。", "The source tool did not complete. No result was verified."])) : null;
  const answerMessage=showTranscript && run ? state.conversation.messages.find(message=>
    message.role==="assistant" && message.runId===run.runId && !temporaryTurns.has(message.turnId)) : undefined;
  const manuscriptApi = visible && desktopHost() ? api?.manuscripts : undefined;
  const word=wordContext?.word;
  const workNotes=visible && run && !run.transient && !!state.modelActivitySteps && api?.agentSession?.modelActivity &&
    <AgentModelActivity key={"activity-"+run.runId} runId={run.runId} count={state.modelActivitySteps} status={run.status}
      draft={state.draft} answer={answerMessage?.content ?? state.output} lookup={api.agentSession.modelActivity}/>;
  return <div className="agent-dock">
    {state.evidenceUnavailable && <p className="agent-dock-note" role="status">{text("历史引用的状态暂时无法复核，已按未知处理。", "Earlier evidence could not be re-checked; it is shown as unknown.")}</p>}
    {showTranscript && state.conversation.messages.filter((message) => !temporaryTurns.has(message.turnId)).map((message) => <article key={message.id} className={`agent-dock-turn agent-dock-turn--${message.role}`} data-state={message.state}>
      {message===answerMessage && workNotes}
      {visible && message.role === "assistant" && message.runId && message.runId !== run?.runId && api?.agentSession &&
        (message.hasModelActivity || message.hasToolActivity) &&
        <HistoricalActivity key={"history-"+message.runId} session={api.agentSession} conversationId={state.conversation.conversationId} message={message} />}
      {visible && message.role === "assistant" && message.runId && message.runId !== run?.runId && "hasModelReasoning" in message && message.hasModelReasoning === true && api?.agentSession?.modelReasoning &&
        <AgentModelReasoning key={"AgentModelReasoning-"+message.runId} runId={message.runId} lookup={api.agentSession.modelReasoning} />}
      {message.role === "assistant" ? <div className="agent-dock-body"><AnswerMarkdown text={message.content} runId={message.runId ?? undefined}
        readPages={visible && message.state === "complete" && message.hasReadPages && onOpenSource ? api?.agentSession?.readPages : undefined}
        onOpenSource={message.state === "complete" ? citedPage(message.runId) : undefined} /></div>
        : <div className="agent-dock-body" dir="auto">{message.content}</div>}
      {message.role==="assistant" && message.incompleteChecks &&
        <p className="agent-dock-note" role="status">{text(
          `本轮分派的 ${message.incompleteChecks.total} 项资料核查中，有 ${message.incompleteChecks.missing} 项未形成报告。`,
          `Source checks without a report this turn: ${message.incompleteChecks.missing} of ${message.incompleteChecks.total}.`)}</p>}
      {message.role==="assistant" && message.state==="complete" && message.reversedQuotePage &&
        <p className="agent-dock-note" role="status">{text(
          `第 ${message.reversedQuotePage} 页的一处引文中，两句话的顺序与所读原文相反。引用前请打开页码链接核对。`,
          `Two sentences in a quotation from page ${message.reversedQuotePage} appear in reverse order. Open the page link to check before citing.`)}</p>}
      {message.role === "assistant" && message.state === "complete" && run?.status === "completed" && message.runId === run.runId
        && verifiedPage && onOpenVerifiedPage && <div className="ga-citations"><button type="button" onClick={() => onOpenVerifiedPage(run.runId)}>
          {text(`查看本轮核验的第 ${verifiedPage.physicalPage} 页`, `Open verified PDF page ${verifiedPage.physicalPage}`)}
        </button></div>}
      {message.role === "assistant" && message.state === "complete" && message.runId === run?.runId && verifiedPage && api?.v1Workstation &&
        <PageTranslationHistory key={"PageTranslationHistory-"+message.runId} api={api.v1Workstation} page={verifiedPage} />}
      {message.role === "assistant" && message.state === "complete" && message.hasReadPages && message.runId &&
        api?.agentSession?.readPages && onOpenSource && message.runId !== (verifiedPage ? run?.runId : undefined) &&
        <AgentReadPages key={"AgentReadPages-"+message.runId} runId={message.runId} load={api.agentSession.readPages} openPage={onOpenSource} translations={api.v1Workstation} />}
      {message.role==="assistant" && message.state==="complete" && message.hasSharedTask && message.runId && api?.agentSession?.resolveSharedTask &&
        <HistoricalTaskStatus key={"HistoricalTaskStatus-"+message.runId} lookup={api.agentSession.resolveSharedTask} runId={message.runId} zh={language==="zh-CN"}/>}
      {visible && desktopHost() && message.role==="assistant" && message.state==="complete" && message.readWord &&
        word && !wordContext?.wordPending && word.revision===message.readWord.revision &&
        (message.readWord.shared ? wordContext?.saveReviewCopy && word.editionId===message.readWord.id &&
          word.sharedId===message.readWord.sharedId : manuscriptApi && !word.editionId && wordContext?.manuscriptId===message.readWord.id) &&
        <details className="agent-manuscript-result">
          <summary>{text("导出当前文稿","Export current manuscript")} · v{word.revision}</summary>
          {message.readWord.shared ? <>
            <p>{text("已核对正文版本。副本包含导出时的最新讨论。","Text version verified. The copy includes the latest discussion at the time of export.")}</p>
            <button type="button" className="tt-btn" onClick={wordContext?.saveReviewCopy}>
              {text("导出 Word 审阅副本","Export Word review copy")}</button>
          </> :
            manuscriptApi && <Suspense fallback={null}><ManuscriptResultActions api={manuscriptApi} manuscriptId={message.readWord.id}
              revision={word.revision} zh={language==="zh-CN"}/></Suspense>}
        </details>}
      {message.role === "assistant" && visible && api?.manuscripts && message.manuscriptResults?.map(({ manuscriptId, revision, title }) =>
        <div className="ga-citations agent-manuscript-result" key={`${manuscriptId}-${revision}`}>
          <span dir="auto">{title} · {text(`第 ${revision} 版`, `Revision ${revision}`)}</span>
          <Suspense fallback={null}>
            <ManuscriptResultActions api={api.manuscripts!} manuscriptId={manuscriptId} revision={revision} zh={language === "zh-CN"}
              {...(revision>1 && word?.revision===revision && !word.editionId && wordContext?.manuscriptId===manuscriptId &&
                !wordContext.wordPending && wordContext.restoreWordChange && api.v1Workstation?.diffManuscriptRevisions &&
                {restore:wordContext.restoreWordChange,compare:api.v1Workstation.diffManuscriptRevisions})} />
          </Suspense>
        </div>)}
      {message.role === "assistant" && api?.libraryCataloguingStatus && message.cataloguingBatches?.map(batch =>
        <CatalogueStatusDisclosure key={batch.batchId} api={api} {...batch} />)}
      {message.role === "assistant" && api?.libraryOcrStatus && message.ocrBatches?.map(batch =>
        <LibraryBatchProgress key={"ocr-" + batch.batchId} kind="ocr" api={api} {...batch} />)}
      {message.role==="assistant" && message.state==="complete" && message.hasDiscussionPage && message.runId && onOpenDiscussionPage && <div className="ga-citations">
        <button type="button" onClick={()=>onOpenDiscussionPage(message.runId!)}>{text("重新核对并打开批注原页","Verify and reopen the annotation page")}</button></div>}
      {message.role === "assistant" && message.state !== "complete" && <small className="agent-dock-note">{message.state === "cancelled" ? text("已停止", "Stopped")
        : message.state === "failed" ? text("没有完成", "Did not finish") : text("回答不完整", "Incomplete answer")}</small>}
      {message.role === "assistant" && message.runId && "hasExternalSearch" in message && message.hasExternalSearch === true && api?.agentSession?.externalSearch &&
        <AgentSearchSources key={"AgentSearchSources-"+message.runId} runId={message.runId} load={api.agentSession.externalSearch} />}
    </article>)}
    {!answerMessage && workNotes}
    {visible && run && !!state.modelReasoningSteps && api?.agentSession?.modelReasoning &&
      <AgentModelReasoning key={"reasoning-"+run.runId} runId={run.runId} count={state.modelReasoningSteps} lookup={api.agentSession.modelReasoning} />}
    {active && run && <AgentTurnView state={state} deviceOcr={executing} inlineTrace={!separateTaskDetails} onPause={dock.pause} busy={dock.busy} onCancel={onCancel ? (view) => onCancel(view.runId, view.revision) : undefined}
      onResume={onResume && canResume ? (view) => onResume(view.runId, view.revision) : undefined} />}
    {active && run && run.status === "paused" && (detailedFailure || submitted) && <><p className="agent-dock-note" role="status">
      {submitted} {detailedFailure} {submitted
        ? (onResume && canResume && text("点击「继续」可接着执行。", "Click Continue to resume."))
        : text("已完成的研究步骤已保留，可点击上方「继续」接着执行。", "Completed research steps are preserved. Click Continue to resume.")}
    </p><FailureReference zh={language === "zh-CN"} detail={state.failureDetail} run={run}/></>}
    {!active && run && <>
      {state.output && (run.transient || !state.conversation.messages.some(message => message.role === "assistant" && message.runId === run.runId))
        && <AnswerMarkdown text={state.output} onOpenSource={run.status === "completed" ? citedPage(run.runId) : undefined} />}
      {run.transient && run.status === "completed" && <p className="agent-dock-note" role="status">
        {state.output ? text("本次回答仅临时显示。", "This answer is shown temporarily.")
          : text("这次临时问答已结束。", "This temporary answer has ended.")}
      </p>}
      {run.transient && state.output && verifiedPage?.deviceText && <div className="ga-citations">
        <span>{deviceTextLabel(language === "zh-CN", verifiedPage.deviceText.correctionRevision)}{verifiedPage.deviceText.truncated ? text(" · 节选", " · excerpt") : ""}</span>
        {onReviewDeviceText && <button type="button" onClick={() => onReviewDeviceText(run.runId)}>{text("核对本轮读取的文字", "Review text used for this answer")}</button>}
      </div>}
      {run.transient && state.output && verifiedPage && onOpenVerifiedPage && <div className="ga-citations">
        <button type="button" onClick={() => onOpenVerifiedPage(run.runId)}>
          {text(`查看本轮核验的第 ${verifiedPage.physicalPage} 页`, `Open verified PDF page ${verifiedPage.physicalPage}`)}
        </button>
      </div>}
      {!separateTaskDetails && <AgentToolTrace events={state.events} />}
    </>}
    {api?.discoverLibraryCatalogue && run?.status === "completed" && run.catalogueLibraryId &&
      !state.conversation.messages.some(message => message.runId === run.runId && message.cataloguingBatches?.length) && state.events.some(event => {
      const payload = event.payload;
      return event.type === "tool_state" && payload !== null && typeof payload === "object" && !Array.isArray(payload)
        && payload.toolName === CATALOGUE_DISCOVERY_TOOL && payload.state === "completed";
    }) && <CatalogueStatusDisclosure key={run.runId} api={api} libraryId={run.catalogueLibraryId} />}
    {!active && run && run.status !== "completed" && <><p className="agent-dock-note" role="status">
      {submitted}{" "}
      {readerFailure ? text(readerFailure[0], readerFailure[1]) : runFailure ?? toolFailure ?? failure ?? text("这次没有完成。可以重试。", "This did not finish. Try again.")}</p>
      {run.status !== "cancelled" && <FailureReference zh={language === "zh-CN"} detail={state.failureDetail} run={run}/>}</>}
    {dock.deviceOcr?.runId === run?.runId && dock.deviceOcr && <p className="agent-dock-note" role="status">
      {text(`本机已保存 ${dock.deviceOcr.savedPages} 页识别结果，其中 ${dock.deviceOcr.searchablePages} 页可检索。`,
        `Saved OCR results for ${dock.deviceOcr.savedPages} ${dock.deviceOcr.savedPages===1 ? "page" : "pages"} on this device. ${dock.deviceOcr.searchablePages} ${dock.deviceOcr.searchablePages===1 ? "is" : "are"} searchable.`)}
      {dock.deviceOcr.reviewPages ? text(`有 ${dock.deviceOcr.reviewPages} 页需对照原图复核。`,
        dock.deviceOcr.reviewPages===1 ? " Check 1 page against the original." : ` Check ${dock.deviceOcr.reviewPages} pages against the originals.`) : null}
    </p>}
    {dock.catalogueCommit?.runId === run?.runId && dock.catalogueCommit && <p className="agent-dock-note" role="status">
      {text("已确认并写入书目元数据。", "Confirmed and saved catalogue metadata.")}
    </p>}
    {written.length > 0 && !dock.error && <p className="agent-dock-note agent-written" role="status">{text(`已直接写入 ${written.length} 处。`, written.length === 1 ? "Wrote 1 change." : `Wrote ${written.length} changes.`)}
      {onOpenHistory && <button type="button" onClick={onOpenHistory}>{text("查看与撤销", "Review and undo")}</button>}</p>}
    {decisions.filter((decision) => (!decision.clientExecution || decision.deviceOnly) && (dock.error || !directWriting || !isOwnWriting(decision))).map((decision) =>
      <AgentDecisionCard key={decision.approvalId} decision={decision} busy={dock.busy}
        {...(visible && wordContext && {wordContext})}
        onConfirm={onDecide && (!decision.deviceOnly || desktopHost()?.compute?.runApprovedOcr) ? (value) => onDecide(value, true) : undefined}
        onRevoke={onDecide ? (value) => onDecide(value, false) : undefined} />)}
    {decisions.some((decision) => decision.clientExecution && !decision.deviceOnly) && <section className="agent-decision">
      <p>{text("请在阅读器中打开对应的文献和物理页，然后查看单页重试审批。", "Open the exact source and physical page in the Reader to review the page retry.")}</p>
      {onPageRetry && <button type="button" onClick={onPageRetry}>{text("查看单页重试审批", "Review page retry approval")}</button>}
    </section>}
    {failure && <div className="agent-dock-error" role="alert">
      <span>{failure}</span>
      {onOpenSettings && dock.error && ["device_model_budget_required", "approval_required", "capability_unavailable", "budget_exhausted"].includes(dock.error) && (
        <>{" "}<button type="button" className="button button--small" onClick={onOpenSettings}>
          {text("打开模型设置", "Open model settings")}
        </button></>
      )}
    </div>}
    {dock.recovery && <section className="agent-dock-recovery">
      {dock.recovery === "checking" || dock.recovery === "retrying" ? <p className="agent-dock-note" role="status">{dock.recovery === "checking"
        ? text("正在核对消息是否已保存…", "Checking whether your message was saved…")
        : text("正在重试原提交…", "Retrying the original submission…")}</p> : <>
        <p className="agent-dock-error" role="alert">{dock.recovery === "retry_refused"
          ? text("重试被拒绝。仍可核对原提交的状态。", "The retry was refused. You can still check the original submission.")
          : text("无法确认消息是否已保存。", "We couldn’t confirm whether your message was saved.")}</p>
        {dock.canRetrySubmission && <p className="agent-dock-note">{text("重试会使用原来的问题、范围和模型设置。", "Retry uses the original question, scope and model settings.")}</p>}
        <div><button type="button" disabled={dock.busy} onClick={() => void dock.checkSubmission()}>{text("核对提交状态", "Check submission")}</button>
          {dock.canRetrySubmission && <button type="button" disabled={dock.busy} onClick={dock.retrySubmission}>{text("重试原提交", "Retry original submission")}</button>}</div>
      </>}
    </section>}
    {!state.conversation.messages.length && !active && <p className="visually-hidden">{text("这个会话还没有消息。", "This conversation has no messages yet.")}</p>}
  </div>;
}

// Only subscribe to an old queue when the researcher asks for its progress.
function CatalogueStatusDisclosure(props: { api: AcademicCloudApi; libraryId: string; batchId?: string }) {
  const [open,setOpen] = useState(false);
  const zh = useLanguage().language === "zh-CN";
  return <details className="ga-tools" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>{props.batchId ? (zh ? "查看后台编目进度" : "View background cataloguing")
      : (zh ? "查看馆藏清单" : "View library list")}</summary>
    {open && (props.batchId ? <LibraryBatchProgress {...props} batchId={props.batchId} /> :
      <CatalogueDiscoveryResults api={props.api} libraryId={props.libraryId} />)}
  </details>;
}
