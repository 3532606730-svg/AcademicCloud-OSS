import type { AgentDecision } from "./agent-session.ts";
import { useDesktopPreference, writeDesktopPreference } from "./desktop-preference-state.ts";

// Changes to the researcher's own drafts, notes and cards. All of them can be undone from the change history. Whatever is shared,
// leaves the computer, costs money or touches the records of the Library keeps its question.
const OWN_WRITING = new Set(["patch_manuscript_text", "insert_manuscript_footnote", "create_evidence_card", "link_project_source",
  "import_bibliography_records", "save_project_memory_entry", "save_document_page_mapping", "save_document_translation",
  "revise_document_translation", "record_history_entity", "record_history_relation", "record_timeline_event", "save_glossary_term",
  "create_scholarly_link", "save_classical_transcription", "save_argument_claim"]);

// History also includes subscription changes and catalogue records.
const WRITING_HISTORY = new Set(["project_memory", "evidence_card", "manuscript", "manuscript_comment",
  "page_mapping", "translation", "history_entity", "history_relation", "timeline_event"]);

/** Core still checks and records each of these confirmations; the setting only spares the researcher the click. */
export function isOwnWriting(decision: AgentDecision): boolean {
  if (decision.approvalState !== "pending" || decision.deviceOnly || decision.clientExecution || decision.directCatalogueCommit) return false;
  const after = decision.proposal.after;
  if (!after || typeof after !== "object" || Array.isArray(after)) return false;
  const { action, toolName, wordReviewChange, edits, manuscriptId, sharedId, editionId, input } = after as Record<string, unknown>;
  if (sharedId || editionId) return false;
  if (action === "v1_workstation_write" && toolName === "undo_change_history_entry") {
    const change = decision.proposal.before;
    return !!change && typeof change === "object" && "entityType" in change && typeof change.entityType === "string" &&
      WRITING_HISTORY.has(change.entityType) && "reversible" in change && change.reversible === true &&
      "undoneAt" in change && change.undoneAt === null && "id" in change && typeof change.id === "string" &&
      !!input && typeof input === "object" && "changeId" in input && input.changeId === change.id;
  }
  if (wordReviewChange) {
    // A signed annotation on a private draft is restored with its version.
    // Decisions about imported revisions and existing discussions stay explicit.
    return action === "patch_manuscript_text" && typeof manuscriptId === "string" && !!manuscriptId &&
      Array.isArray(edits) && edits.length === 1 && ["comment", "reply"].includes(edits[0]?.op) &&
      typeof wordReviewChange === "object" && "signedBy" in wordReviewChange &&
      typeof wordReviewChange.signedBy === "string" && !!wordReviewChange.signedBy.trim() &&
      "kind" in wordReviewChange && wordReviewChange.kind === "comment";
  }
  const name = action === "v1_workstation_write" || action === "scholarly_v2_write" ? toolName : action;
  return typeof name === "string" && OWN_WRITING.has(name);
}

const key = (accountId: string) => `assistant-direct-writing:${accountId}`;
/** Off unless this account turned it on, on this computer. */
export const useDirectWriting = (accountId: string) => useDesktopPreference(key(accountId), "off") === "on";
export const setDirectWriting = (accountId: string, on: boolean) => writeDesktopPreference(key(accountId), on ? "on" : "off");
