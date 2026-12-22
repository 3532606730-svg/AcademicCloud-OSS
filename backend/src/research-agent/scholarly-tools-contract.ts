import type { ExplicitScope } from "./contracts.js";
import { usesV40Tools } from "./research-instructions.js";

export const COLLATE_TEXTUAL_WITNESSES_TOOL = "collate_textual_witnesses";
export const CONVERT_HISTORICAL_DATE_TOOL = "convert_historical_date";
export const FORMAT_SCHOLARLY_CITATION_TOOL = "format_scholarly_citation";
export const LIST_SAVED_LIBRARY_VIEWS_TOOL = "list_saved_library_views";
export const RUN_SAVED_LIBRARY_VIEW_TOOL = "run_saved_library_view";
export const LIST_RESEARCH_INBOX_TOOL = "list_research_inbox";

/** Pure deterministic scholarly tools (no private corpus reads, safe in any source-capable scope). */
export const DETERMINISTIC_SCHOLARLY_TOOLS: ReadonlySet<string> = new Set([
  "align_parallel_texts", "analyze_text_transmission",
  COLLATE_TEXTUAL_WITNESSES_TOOL,
  CONVERT_HISTORICAL_DATE_TOOL,
]);

/** An external-only turn already has a tool-capable model. Pure computations
 * on supplied text need no permission to open a local source. Offline no-document
 * turns use the direct chat protocol, which has no tool result channel. */
export function allowsScholarlyComputation(scope:ExplicitScope, version:string, webEnabled=false):boolean {
  if (scope.kind==="shared_page" || scope.kind==="shared_task") return false;
  return scope.kind!=="none" || (webEnabled && usesV40Tools(version));
}

/** Account-private workspace discovery tools (saved library views & research inbox). */
export const PRIVATE_WORKSPACE_DISCOVERY_TOOLS: ReadonlySet<string> = new Set([
  LIST_SAVED_LIBRARY_VIEWS_TOOL,
  RUN_SAVED_LIBRARY_VIEW_TOOL,
  LIST_RESEARCH_INBOX_TOOL,
]);
