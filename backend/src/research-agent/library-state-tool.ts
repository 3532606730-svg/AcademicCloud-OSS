import { LibraryError } from "../library/library-service.js";
import { DocumentSearchError } from "../retrieval/document-search-service.js";
import { LIBRARY_TEXT_STATES, type LibraryTextState, type LibraryTextStates } from "../retrieval/document-text-model.js";
import type { CoreExecutionContext, Json } from "./contracts.js";
import { providerObject } from "./provider-model.js";
import type { ResearchAgentStore } from "./store.js";
import { ResearchToolError, type RegisteredResearchTool } from "./tool-registry.js";

import { LIBRARY_PDF_STATES_TOOL, operationLibrary } from "./catalogue-contract.js";
export { LIBRARY_PDF_STATES_TOOL };
export type LibraryTextStatesReader = (accountId: string, libraryId: string, state: LibraryTextState, cursor?: string) => LibraryTextStates | Promise<LibraryTextStates>;

const DESCRIPTION = "List the library's PDFs by where they stand in full-text processing, with exact counts for every state and the PDFs of the "
  + "state you ask for (newest first, with title, resourceId and sourceId). States: text_waiting (text not extracted yet), text_failed (text "
  + "extraction failed for good; reason is the recorded error code), ocr_waiting (scanned pages waiting for machine OCR), ocr_failed (machine OCR "
  + "failed for good, with its error code), no_text (no searchable text and no OCR text). PDFs not in any of these are searchable. Error codes are "
  + "recorded facts: invalid_pdf, encrypted_pdf, source_unavailable, timeout, limit_exceeded, internal_error, engine_unavailable. For PDFs without a "
  + "catalogue record use discover_uncatalogued_library_pdfs.";
const PAGING = " To continue, pass nextCursor as cursor with the same state. Counts are live. "
  + "If an incomplete first list has no nextCursor, report partial coverage.";

/** The Library this run may list: the one its Library scope names, or the open one in an automatic turn. */
export function libraryOf(store: ResearchAgentStore, context: CoreExecutionContext): string {
  return store.inRunTransaction(context, run => {
    const { scope, workspace } = run.envelope;
    const libraryId = operationLibrary(scope,workspace);
    if (!libraryId) throw new ResearchToolError("tool_not_allowed");
    return libraryId;
  });
}

export function batchSelection(store:ResearchAgentStore, context:CoreExecutionContext, scope?: "selected" | "library") {
  if (scope === "library") return undefined;
  const selected = store.inRunTransaction(context, run => run.envelope.workspace.navigation.selectedHoldings);
  if ((scope === "selected" || selected !== undefined) && !selected?.length) throw new ResearchToolError("invalid_input");
  return selected;
}

/**
 * A timestamped observation of shared processing state, not evidence: the states change while the OCR worker runs, so a later step rechecks
 * only that the researcher may still read this Library, and the model reads `observedAt` as the time of the list.
 */
export function createLibraryPdfStatesTool(store: ResearchAgentStore, readStates: LibraryTextStatesReader,
  now: () => Date = () => new Date(), paged = true): RegisteredResearchTool {
  async function read(context: CoreExecutionContext, state: LibraryTextState, cursor?: string): Promise<Json> {
    const libraryId = libraryOf(store, context);
    try {
      const { counts, items, nextCursor } = await readStates(context.authenticatedAccountId, libraryId, state, cursor);
      return { observation: "core_library_text_states", observedAt: now().toISOString(), state, total: counts[state], counts, listed: items.length,
        ...(paged && nextCursor && { nextCursor }),
        items: items.map(item => ({ title: item.title, resourceId: item.fileId, sourceId: item.sourceId, ...(item.reason ? { reason: item.reason } : {}) })) };
    } catch (error) {
      if (error instanceof LibraryError && error.code === "not_found") throw new ResearchToolError("not_found_or_forbidden");
      if (error instanceof DocumentSearchError) throw new ResearchToolError("invalid_input");
      throw error;
    }
  }
  const count = { type: "integer", minimum: 0 };
  const cursorSchema = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" };
  return {
    definition: {
      name: LIBRARY_PDF_STATES_TOOL, version: paged ? "library_text_states_v2" : "library_text_states_v1", effect: "read", replay: "reauthorize_read", requiredPermissions: ["library:read"],
      timeoutMs: 10_000, maxOutputBytes: 262_144, description: paged ? DESCRIPTION + PAGING : DESCRIPTION,
      inputSchema: { type: "object", properties: { state: { enum: [...LIBRARY_TEXT_STATES] }, ...(paged && {cursor: cursorSchema}) }, required: ["state"], additionalProperties: false },
      outputSchema: { type: "object", required: ["observation", "observedAt", "state", "total", "counts", "listed", "items"], properties: {
        observation: { const: "core_library_text_states" }, observedAt: { type: "string", format: "date-time" }, state: { enum: [...LIBRARY_TEXT_STATES] },
        total: count, listed: count, ...(paged && {nextCursor: cursorSchema}),
        counts: { type: "object", properties: Object.fromEntries([...LIBRARY_TEXT_STATES, "ready"].map(key => [key, count])) },
        items: { type: "array", items: { type: "object", required: ["title", "resourceId", "sourceId"], properties: {
          title: { type: "string" }, resourceId: { type: "string" }, sourceId: { type: "string" }, reason: { type: "string" } } } },
      } },
    },
    parse(input) {
      providerObject(input, ["state"], paged ? ["cursor"] : []);
      if (!LIBRARY_TEXT_STATES.includes(input.state as LibraryTextState) ||
        (input.cursor !== undefined && (typeof input.cursor !== "string" || !new RegExp(cursorSchema.pattern, "u").test(input.cursor)))) {
        throw new ResearchToolError("invalid_input");
      }
      return { state: input.state as string, ...(input.cursor && { cursor: input.cursor }) };
    },
    async execute(context, input) {
      const {state, cursor} = input as { state: LibraryTextState; cursor?: string };
      return { ok: true, value: await read(context, state, cursor), receiptIds: [], operationReceiptId: null };
    },
    async revalidate(context, input, result, phase) {
      if (phase !== "fresh" && result.ok) await read(context, (input as { state: LibraryTextState }).state);
    },
  };
}
