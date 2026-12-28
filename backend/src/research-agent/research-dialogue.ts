import { isDeepStrictEqual } from "node:util";
import type { AgentRunState, Json, ProviderStep } from "./contracts.js";
import { writingScope } from "./manuscript-tools-contract.js";
import { ResearchIndexedReadError } from "./indexed-reader.js";
import { ResearchProjectScopeError } from "./project-scope.js";
import { ResearchReadToolError } from "./read-tools.js";
import { ResearchSourceReadError } from "./source-reader.js";
import { RESEARCH_HISTORY_LIMITS } from "./run-executor.js";
import { withoutReaderReceiptIds } from "./reader-answer.js";
import { ResearchAgentStoreError, type ResearchAgentPrincipal, type ResearchAgentStore } from "./store.js";

type Recheck = (principal: ResearchAgentPrincipal, previous: AgentRunState, current: AgentRunState, receiptId: string) => void | Promise<void>;
const MAX_HISTORY_RECEIPTS = 8192;
const ENDED = new Set(["completed", "partial", "failed", "cancelled", "expired"]);
/** Same note as the plain transcript, so that a follow-up such as "continue" knows what was left open. */
const UNFINISHED = "[This answer was not finished.]";

function record(value: Json): value is { [key: string]: Json } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A later answer may have seen earlier dialogue even if it took no new source reads. */
function inheritedWithheldDialogue(checkpoint: Json, withheld: ReadonlySet<string>): boolean {
  if (!record(checkpoint) || !Array.isArray(checkpoint.history)) return true;
  for (const message of checkpoint.history) {
    if (!record(message) || message.role !== "assistant" || !Array.isArray(message.parts)) continue;
    for (const part of message.parts) {
      if (!record(part) || part.kind !== "text" || typeof part.text !== "string") continue;
      for (const answer of withheld) if (part.text.includes(answer)) return true;
    }
  }
  return false;
}

/** Earlier questions and answers from the private transcript, projected for this run's current authority. */
export async function researchDialogue(store: ResearchAgentStore, principal: ResearchAgentPrincipal, current: AgentRunState,
  recheck: Recheck, findActiveProject?: (accountId: string, projectId: string) => { id: string } | undefined,
  authorizeHistory?: (previous: AgentRunState) => Promise<boolean>): Promise<{ history: ProviderStep["messages"]; question: string }> {
  const envelope = current.envelope;
  const { researchProjectId, savedSearchId } = envelope.workspace.navigation;
  const writingId = envelope.scope.kind === "auto" || (envelope.scope.kind === "project" && envelope.scope.projectId === researchProjectId)
    ? researchProjectId : undefined;
  const visibleWritingId = writingId && findActiveProject?.(principal.accountId, writingId)?.id;
  const { messages } = store.getConversation(principal, envelope.conversationId);
  const questionIndex = messages.findIndex(message => message.turnId === envelope.turnId && message.role === "user");
  if (questionIndex < 0) throw new ResearchAgentStoreError("context_conflict");
  if (envelope.submissionReview || envelope.workspace.navigation.word?.editionId || envelope.scope.kind === "shared_page" || envelope.scope.kind === "shared_task") return {history:[],question:messages[questionIndex]!.content};
  const pairs: { question: string; answer: string }[] = [];
  const withheld = new Set<string>();
  let remainingReceipts = MAX_HISTORY_RECEIPTS;
  for (let index = 1; index < questionIndex; index++) {
    const answer = messages[index]!, question = messages[index - 1]!;
    if (answer.role !== "assistant" || question.role !== "user" || question.turnId !== answer.turnId || (answer.state === "complete" && !answer.content.trim())) continue;
    let providerAnswer = answer.content;
    const keep = async () => {
      if (!answer.runId || question.state !== "complete") return false;
      const previous = store.load(principal, answer.runId);
      if (previous.envelope.submissionReview || previous.envelope.scope.kind === "shared_page" || previous.envelope.scope.kind === "shared_task" || previous.envelope.retainedDesktopOcrId || previous.envelope.devicePageOcr || !ENDED.has(previous.status) || previous.envelope.turnId !== answer.turnId
        || previous.envelope.conversationId !== envelope.conversationId) return false;
      // Only the answer can follow the file into conversation history. It may quote
      // private rows, so keep it within the original model and credential binding.
      if (previous.envelope.attachment) {
        const a = previous.envelope.provider, b = envelope.provider;
        if (a.profileId !== b.profileId || a.profileRevision !== b.profileRevision || a.credentialRevision !== b.credentialRevision
          || a.dialect !== b.dialect || a.model !== b.model) return false;
      }
      // Narrow scopes must also exclude broader turns which saw search hits but took no receipts.
      const priorScope = previous.envelope.scope;
      if (previous.envelope.workspace.navigation.savedSearchId !== savedSearchId) return false;
      if (envelope.scope.kind === "library" && (priorScope.kind !== "library" || priorScope.libraryId !== envelope.scope.libraryId)) return false;
      if (envelope.scope.kind === "objects") {
        const allowed = new Set(envelope.scope.objectIds);
        if (priorScope.kind !== "objects" || priorScope.objectIds.some(id => {
          const prior = previous.envelope.referents.find(ref => ref.id === id);
          return !allowed.has(id) || !prior || !isDeepStrictEqual(prior, envelope.referents.find(ref => ref.id === id));
        })) return false;
      }
      if (envelope.scope.kind === "reader_selection" && (priorScope.kind !== "reader_selection"
        || !isDeepStrictEqual(previous.envelope.workspace.reader, envelope.workspace.reader))) return false;
      if (envelope.scope.kind === "project" && (priorScope.kind !== "project" || priorScope.projectId !== envelope.scope.projectId
        || writingScope(priorScope, previous.envelope.workspace, previous.envelope.registryVersion)
          !== writingScope(envelope.scope, envelope.workspace, envelope.registryVersion))) return false;
      // An answer influenced by writing-project memory need not have a document receipt.
      const priorWritingId = previous.envelope.workspace.navigation.researchProjectId;
      if (priorWritingId && priorWritingId !== visibleWritingId) return false;
      // Drafts of one writing project share its conversation, whatever their revision or the passage that was open.
      if (previous.envelope.workspace.navigation.manuscriptId !== envelope.workspace.navigation.manuscriptId && (!priorWritingId || priorWritingId !== researchProjectId)) return false;
      // A later invitation can name the same shared edition. Old answers have no reusable grant.
      if (previous.envelope.workspace.navigation.word?.editionId) return false;
      const receipts = store.receiptIds(principal, answer.runId);
      providerAnswer = withoutReaderReceiptIds(answer.content, receipts);
      if (previous.status !== "completed") providerAnswer = (providerAnswer.trimEnd() + "\n" + UNFINISHED).trimStart();
      if (receipts.length > remainingReceipts) return false;
      if (authorizeHistory && !await authorizeHistory(previous)) return false;
      if (withheld.size && inheritedWithheldDialogue(store.privateCheckpoint(principal, answer.runId), withheld)) return false;
      // Spend the bounded recheck budget only on reads actually attempted.
      for (const receipt of receipts) {
        remainingReceipts--;
        await recheck(principal, previous, current, receipt);
      }
      pairs.push({ question: question.content, answer: providerAnswer });
      return true;
    };
    try {
      if (await keep()) continue;
    } catch (error) {
      if (!(error instanceof ResearchAgentStoreError || error instanceof ResearchIndexedReadError
        || error instanceof ResearchProjectScopeError || error instanceof ResearchSourceReadError || error instanceof ResearchReadToolError)) throw error;
    }
    if (answer.content.trim()) {
      withheld.add(answer.content);
      withheld.add(providerAnswer);
    }
  }
  let remaining = RESEARCH_HISTORY_LIMITS.chars;
  let first = pairs.length;
  while (first > 0 && pairs.length - first < RESEARCH_HISTORY_LIMITS.pairs) {
    const pair = pairs[first - 1]!;
    remaining -= pair.question.length + pair.answer.length;
    if (remaining < 0) break;
    first--;
  }
  const history: ProviderStep["messages"] = pairs.slice(first).flatMap(pair => [
    { role: "user", parts: [{ kind: "text", text: pair.question }] },
    { role: "assistant", parts: [{ kind: "text", text: pair.answer }] },
  ]);
  return { history, question: messages[questionIndex]!.content };
}
