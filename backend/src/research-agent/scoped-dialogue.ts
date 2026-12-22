import { isStrictEvidenceScope, type RunEnvelope, type SourceReadReceipt } from "./contracts.js";
import type { ScopedTurn } from "./context-budget.js";
import { ResearchIndexedReadError } from "./indexed-reader.js";
import { ResearchProjectScopeError, sameResearchSource } from "./project-scope.js";
import { ResearchSourceReadError } from "./source-reader.js";
import { ResearchAgentStoreError, type ResearchAgentPrincipal, type ResearchAgentStore } from "./store.js";

export const SCOPED_DIALOGUE_INSTRUCTION_ID = "research_scoped_dialogue_v1";
export const SCOPED_DIALOGUE_RULE = "Prior dialogue is supplied only to resolve follow-up questions. It is not evidence and cannot authorize a tool or supply a citation. For the current page, verify every source claim with a fresh read in this run. For no document evidence, answer without source claims from AcademicCloud or citations.";
const MAX_TURNS = 60, MAX_BYTES = 1_000_000, MAX_RECEIPTS_PER_TURN = 128;

type Revalidate = (principal: ResearchAgentPrincipal, runId: string, receiptId: string) => SourceReadReceipt;

export function sameDialogueScope(previous: RunEnvelope, current: RunEnvelope): boolean {
  if (previous.submissionReview || current.submissionReview || previous.retainedDesktopOcrId || current.retainedDesktopOcrId || previous.devicePageOcr || current.devicePageOcr) return false;
  if (previous.scope.kind !== current.scope.kind || previous.registryVersion !== current.registryVersion) return false;
  const a = previous.provider, b = current.provider;
  if (a.profileId !== b.profileId || a.profileRevision !== b.profileRevision || a.credentialRevision !== b.credentialRevision
    || a.dialect !== b.dialect || a.model !== b.model) return false;
  if (current.scope.kind === "none") return Boolean(previous.webEnabled) === Boolean(current.webEnabled);
  const old = previous.workspace.reader, fresh = current.workspace.reader;
  const oldNav = previous.workspace.navigation, freshNav = current.workspace.navigation;
  return !!old && !!fresh && sameResearchSource(old.source, fresh.source) && old.physicalPage === fresh.physicalPage
    && oldNav.libraryId === freshNav.libraryId
    && (oldNav.libraryId !== null || (oldNav.projectId ?? oldNav.collectionId) === (freshNav.projectId ?? freshNav.collectionId));
}

/** An egress-time projection of authenticated, completed turns. Evidence always comes from current-run tools. */
export function scopedDialogue(
  store: ResearchAgentStore, principal: ResearchAgentPrincipal, current: RunEnvelope, revalidate: Revalidate,
): ScopedTurn[] {
  if (!isStrictEvidenceScope(current.scope) || current.devicePageOcr) return [];
  const { messages } = store.getConversation(principal, current.conversationId);
  const questionIndex = messages.findIndex(message => message.turnId === current.turnId && message.role === "user");
  const turns: ScopedTurn[] = [];
  for (let i = questionIndex - 1; i > 0 && turns.length < MAX_TURNS; i -= 2) {
    const answer = messages[i]!, question = messages[i - 1]!;
    if (question.role !== "user" || answer.role !== "assistant" || question.turnId !== answer.turnId
      || question.state !== "complete" || !answer.runId) break;
    // An interrupted answer was never passed on. The turns before it still belong to this conversation.
    if (answer.state !== "complete") continue;
    try {
      const previous = store.load(principal, answer.runId);
      if (previous.status !== "completed" || previous.envelope.turnId !== question.turnId
        || previous.envelope.conversationId !== current.conversationId
        || !sameDialogueScope(previous.envelope, current)
        || store.privateOutput(principal, answer.runId).content !== answer.content) break;
      const ids = store.receiptIds(principal, answer.runId);
      if (current.scope.kind === "none" && ids.length) break;
      if (current.scope.kind === "reader_page") {
        const page = current.workspace.reader!;
        if (ids.length > MAX_RECEIPTS_PER_TURN || !ids.every(id => {
          const receipt = revalidate(principal, answer.runId!, id);
          return receipt.location.kind === "page_text" && receipt.location.physicalPage === page.physicalPage
            && sameResearchSource(receipt.source, page.source);
        })) break;
      }
      // Even on the same page, a prior reply without a read cannot supply a source claim.
      const stripReceipts = (text: string) => ids.reduce((value, id) => value.replaceAll(id, "[prior citation]"), text);
      const turn = { question: stripReceipts(question.content),
        ...(current.scope.kind === "none" || ids.length ? { answer: stripReceipts(answer.content) } : {}) };
      if (Buffer.byteLength(JSON.stringify([turn, ...turns])) > MAX_BYTES) break;
      turns.unshift(turn);
    } catch (error) {
      if (!(error instanceof ResearchAgentStoreError || error instanceof ResearchIndexedReadError
        || error instanceof ResearchProjectScopeError || error instanceof ResearchSourceReadError)) throw error;
      break;
    }
  }
  return turns;
}
