import type { ExplicitScope, WorkspaceContext } from "./contracts.js";
import { usesV40Tools } from "./research-instructions.js";

// The project tag also represents collections. Current writing turns carry a separately verified project.
export function writingScope(scope: ExplicitScope, workspace: WorkspaceContext | undefined, version: string): boolean {
  if (scope.kind === "auto") return true;
  if (scope.kind !== "project") return false;
  const nav = workspace?.navigation;
  return nav?.researchProjectId === scope.projectId ||
    (!usesV40Tools(version) && !nav?.researchProjectId && nav?.collectionId !== scope.projectId);
}

export const LIST_RESEARCH_PROJECTS_TOOL = "list_research_projects";
export const READ_RESEARCH_PROJECT_WORKSPACE_TOOL = "read_research_project_workspace";
export const READ_MANUSCRIPT_CONTENT_TOOL = "read_manuscript_content";
export const AUDIT_MANUSCRIPT_CITATIONS_TOOL = "audit_manuscript_citations";
export const PROPOSE_PROJECT_SOURCE_LINK_TOOL = "propose_project_source_link";
export const PROPOSE_EVIDENCE_CARD_TOOL = "propose_evidence_card";
export const PROPOSE_MANUSCRIPT_FOOTNOTE_TOOL = "propose_manuscript_footnote";
export const PROPOSE_MANUSCRIPT_PATCH_TOOL = "propose_manuscript_patch";

export const MANUSCRIPT_WORKSPACE_TOOLS: ReadonlySet<string> = new Set([
  LIST_RESEARCH_PROJECTS_TOOL,
  READ_RESEARCH_PROJECT_WORKSPACE_TOOL,
  READ_MANUSCRIPT_CONTENT_TOOL,
  AUDIT_MANUSCRIPT_CITATIONS_TOOL,
  PROPOSE_PROJECT_SOURCE_LINK_TOOL,
  PROPOSE_EVIDENCE_CARD_TOOL,
  PROPOSE_MANUSCRIPT_FOOTNOTE_TOOL,
  PROPOSE_MANUSCRIPT_PATCH_TOOL,
]);
