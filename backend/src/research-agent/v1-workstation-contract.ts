import { allowsScholarlyComputation, DETERMINISTIC_SCHOLARLY_TOOLS } from "./scholarly-tools-contract.js";
import type { ExplicitScope, WorkspaceContext, ToolDefinition, Json } from "./contracts.js";
import { usesV40Tools } from "./research-instructions.js";

/** A list of holdings read without a query. It names works and holds no source or page text. */
export const LIBRARY_LISTING = "library_listing";
export const isLibraryListing = (value:Json) => value!==null && typeof value==="object" && !Array.isArray(value) && value.observation===LIBRARY_LISTING;

/** Automatic title and page lookup use the same wholeLibrary override as passage search. */
export function automaticSearchDefinition(tool:ToolDefinition):ToolDefinition {
  if (tool.name!=="global_hybrid_search") return tool;
  const schema=tool.inputSchema as {properties:Record<string,Json>};
  return {...tool,inputSchema:{...schema,properties:{...schema.properties,wholeLibrary:{
    type:"boolean", description:"With query, set true to search authorized Library holdings and pages beyond the open collection. Omit projectId. Only library_holding and library_page kinds are valid here. Search personal projects separately without libraryId or wholeLibrary. Without an open Library, only cached copies are available. Without query, set true to list every holding instead of the search open on the screen."
  }}}};
}

const identifier = {type:"string",pattern:"^[A-Za-z0-9_-]{1,128}$"};
export const exactMappingSchema = {
  type:"object",additionalProperties:false,
  required:["libraryId","fileId","sourceId","artifactId","artifactVersionId","physicalPage"],
  properties:{ libraryId:identifier,fileId:identifier,sourceId:identifier,artifactId:identifier,artifactVersionId:identifier,
    physicalPage:{type:"integer",minimum:1,maximum:1_000_000} },
};

export function exactMappingProject(scope:ExplicitScope, workspace?:WorkspaceContext): boolean {
  const nav=workspace?.navigation;
  return scope.kind==="project" && (nav?.researchProjectId ?? nav?.collectionId)===scope.projectId;
}

// Execution scopes only; own-account and source authority remain service checks.
const projectTools = new Set(["read_manuscript_review_state", "read_project_memory", "save_project_memory_entry", "read_project_history_graph", "record_history_entity",
  "record_history_relation", "record_timeline_event", "detect_evidence_impact", "read_document_translations", "save_document_translation", "revise_document_translation"]);
export const V1_WORKSTATION_TOOL_NAMES: ReadonlySet<string> = new Set(["global_hybrid_search", ...projectTools,
  "read_document_page_mappings", "save_document_page_mapping", "align_parallel_texts", "analyze_text_transmission",
  "list_change_history", "undo_change_history_entry", "list_academic_subscriptions", "create_academic_subscription", "triage_subscription_item", "inspect_task_center"]);

export function v1WorkstationToolScopeAllows(name: string, scope: ExplicitScope, writing: boolean, version: string, workspace?: WorkspaceContext, webEnabled=false): boolean {
  if (name === "global_hybrid_search" && scope.kind === "objects") return usesV40Tools(version);
  if (name === "read_document_page_mappings" && usesV40Tools(version) &&
      (scope.kind === "objects" || exactMappingProject(scope,workspace))) return true;
  if (scope.kind === "reader_selection" && name === "read_document_page_mappings")
    return usesV40Tools(version) && !!workspace?.reader?.selections.length && !!workspace.navigation.libraryId;
  if (scope.kind === "reader_page" && name === "read_document_page_mappings")
    return usesV40Tools(version) && !!workspace?.reader && !!workspace.navigation.libraryId;
  if (!V1_WORKSTATION_TOOL_NAMES.has(name)) return false;
  if (scope.kind === "auto") return true;
  if (DETERMINISTIC_SCHOLARLY_TOOLS.has(name)) return allowsScholarlyComputation(scope,version,webEnabled);
  if (scope.kind === "project") return name === "global_hybrid_search" || (writing && projectTools.has(name));
  return scope.kind === "library" && ["global_hybrid_search", "read_document_page_mappings", "save_document_page_mapping"].includes(name);
}
