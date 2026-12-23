/**
 * Rules that only the current draft or record can decide. The ledger keeps the key with the refusal, the model is shown the sentence.
 * Neither ever contains document text.
 */
export const REFUSAL_REASONS = {
  block_not_found: "The draft has no block with this number. Read the draft again and use the block numbers it shows.",
  block_type: "This operation does not fit the type of the block at this number. Read the block and choose the operation for its type.",
  text_not_matched: "The quoted current text differs from the draft. Copy it exactly from read_manuscript_content, with its punctuation, spaces and note marks such as [fn1].",
  text_repeated: "The quoted text occurs more than once in this block. Quote a longer passage that occurs only once.",
  text_has_field: "The quoted text contains a live cross-reference or a link that this operation cannot change. Quote only the words around it.",
  note_not_found: "The draft has no footnote or endnote with this noteId. Copy id from the footnotes list of read_manuscript_content.",
  note_is_reference: "This mark repeats another note and has no text of its own. Change the note it points to.",
  note_in_editor: "This note contains a table or linked labels. Its text can be changed only in the editor. Give the researcher the new wording to enter there.",
  note_twice: "One call changes each note at most once. Combine both changes of this note in one new text.",
  note_marks: "The quoted text or the new text does not carry the same note marks as the draft. Quote marks such as [fn1] where the draft shows them and keep each of them once, in the same order, in the new text.",
  note_repeated: "Another mark in the draft repeats a note of this passage, so the note cannot be removed on its own. Remove the repeated mark in the editor first.",
  note_place: "A footnote can be added to a heading, paragraph, quotation or list, not to this block.",
  send_alone: "This kind of change must be sent alone. Put the other changes in further calls.",
  nothing_to_change: "The draft already reads exactly like this. Nothing needs to be changed.",
  receipt_unknown: "An evidenceReceiptId does not belong to a page read for this question, or that page can no longer be read. Read the page again and use the receiptId of the new result.",
  quote_not_on_page: "The quotation was not found on a page read for this question. Read that page first, copy the words exactly as the page shows them, and name its physical page.",
  draft_too_large: "The draft would exceed its size limit with this change.",
  external_sources_off: "The researcher has not switched on 外部来源 (External) for this question. Leave the external databases out of the call, or ask the researcher to switch it on below the message box and ask again.",
} as const;
export type RefusalReason = keyof typeof REFUSAL_REASONS;
export const refusalKey = (code: string, reason?: RefusalReason) => `research_agent.${code}${reason ? `.${reason}` : ""}`;
/** The rule named in a stored message key, or nothing for a plain code or an unknown key. */
export function refusalReason(code: string, messageKey: string): RefusalReason | undefined {
  const prefix = `research_agent.${code}.`, key = messageKey.startsWith(prefix) ? messageKey.slice(prefix.length) : "";
  return Object.hasOwn(REFUSAL_REASONS, key) ? key as RefusalReason : undefined;
}
