import { writingScope } from "./manuscript-tools-contract.js";
import type { AuthenticatedAccount } from "../auth/auth-service.js";
import { sourceMatchesFile } from "../drive/document-source.js";
import { matchesCollectionImage, matchesImageCitation } from "../directory/collection-image.js";
import { blockFootnotes } from "../manuscripts/bibliography.js";
import { AgentNoteCounter, readDraftWindow } from "./manuscript-window.js";
import type { ManuscriptsService } from "../manuscripts/manuscripts-service.js";
import type { ResearchProjectsService } from "../manuscripts/projects-service.js";
import { ManuscriptError } from "../manuscripts/validation.js";
import type { ManuscriptBlockNode, ManuscriptFootnoteRun, ManuscriptInlineNode } from "../contracts/manuscripts.js";
import type { Persistence } from "../persistence/contracts.js";
import type { CoreExecutionContext, Json, ToolDefinition, ToolResult } from "./contracts.js";
import { providerId, providerInteger, providerJson, providerObject } from "./provider-model.js";
import type { ResearchAgentStore } from "./store.js";
import { ResearchToolError, type RegisteredResearchTool } from "./tool-registry.js";

import {
  AUDIT_MANUSCRIPT_CITATIONS_TOOL,
  LIST_RESEARCH_PROJECTS_TOOL,
  MANUSCRIPT_WORKSPACE_TOOLS,
  READ_MANUSCRIPT_CONTENT_TOOL,
  READ_RESEARCH_PROJECT_WORKSPACE_TOOL,
} from "./manuscript-tools-contract.js";
export {
  AUDIT_MANUSCRIPT_CITATIONS_TOOL,
  LIST_RESEARCH_PROJECTS_TOOL,
  MANUSCRIPT_WORKSPACE_TOOLS,
  READ_MANUSCRIPT_CONTENT_TOOL,
  READ_RESEARCH_PROJECT_WORKSPACE_TOOL,
};

const MAX_WORKSPACE_EVIDENCE_BYTES = 160_000;

function resolveLiveActor(persistence: Persistence, context: CoreExecutionContext): AuthenticatedAccount {
  const account = persistence.repositories.accounts.findById(context.authenticatedAccountId);
  if (!account || account.state !== "active") {
    throw new ResearchToolError("unauthenticated");
  }
  return {
    id: account.id,
    loginName: account.loginName,
    role: account.role,
  };
}

function assertManuscriptScopeAllowed(
  store: ResearchAgentStore,
  context: CoreExecutionContext,
): { scopedProjectId: string | null; registryVersion: string } {
  return store.inRunTransaction(context, (run) => {
    const { scope, registryVersion } = run.envelope;
    if (scope.kind === "auto") return { scopedProjectId: null, registryVersion };
    if (scope.kind === "project" && writingScope(scope, run.envelope.workspace, registryVersion)) return { scopedProjectId: scope.projectId, registryVersion };
    throw new ResearchToolError("tool_not_allowed");
  });
}

function mapManuscriptError(error: unknown): never {
  if (error instanceof ManuscriptError) {
    if (error.code === "not_found") throw new ResearchToolError("not_found_or_forbidden");
    if (error.code === "invalid_input") throw new ResearchToolError("invalid_input", error.reason);
    throw new ResearchToolError("capability_unavailable");
  }
  throw error;
}

function renderInlinesForAgent(nodes: readonly ManuscriptInlineNode[], fnCounter: AgentNoteCounter): string {
  return nodes
    .map((n) => {
      if (n.type === "text") return n.text;
      return `[fn${fnCounter.number(n)}]`;
    })
    .join("");
}

function summarizeBlockForAgent(block: ManuscriptBlockNode, fnCounter: AgentNoteCounter): { type: string; text: string } {
  switch (block.type) {
    case "heading":
      return { type: `heading_${block.level}`, text: renderInlinesForAgent(block.children, fnCounter) };
    case "paragraph":
      return { type: "paragraph", text: renderInlinesForAgent(block.children, fnCounter) };
    case "blockquote":
      return { type: "blockquote", text: renderInlinesForAgent(block.children, fnCounter) };
    case "list":
      return {
        type: block.ordered ? "ordered_list" : "bullet_list",
        text: block.items.map((item) => `- ${renderInlinesForAgent(item, fnCounter)}`).join("\n"),
      };
    case "table":
      return {
        type: "table",
        text: block.rows.map((r) => r.map(cell => typeof cell === "string" ? cell : renderInlinesForAgent(cell, fnCounter)).join(" | ")).join("\n"),
      };
    case "figure": return { type: "figure", text: block.caption };
    case "toc":
      return { type: "toc", text: "" };
    case "page_break":
      return { type: "page_break", text: "---" };
  }
}

type CitationAuditInput = { manuscriptId: string; firstFootnote?: number; firstReference?: number };
const MAX_FOOTNOTE_INDEX = 1_000_000;

function makeDefinition(
  name: string,
  description: string,
  inputSchema: Json,
  outputSchema: Json,
): ToolDefinition {
  return {
    name,
    version: "1",
    effect: "read",
    replay: "reauthorize_read",
    description,
    inputSchema,
    outputSchema,
    requiredPermissions: ["source:read"],
    timeoutMs: 15_000,
    maxOutputBytes: 262_144,
  };
}

export type DeviceProjectRead = <T>(account: string, projectId: string, manuscriptId: string | null, read: () => T, graph?: Record<string, Json>) => Promise<T>;

type WorkspaceSnapshot = {
  project: {projectId:string;totalSources:number;totalEvidence:number};
  sources: {projectSourceId:string}[];
  evidence: {evidenceId:string}[];
};

/** Strip only additions owned by this run for comparison. Never replace a historical observation. */
function matchesBeforeAdditions(db: import("../persistence/sqlite/database.js").SqliteDatabase,
  context: CoreExecutionContext, completed: readonly string[], previous: Json, current: Json): boolean {
  const old = previous as unknown as WorkspaceSnapshot, live = current as unknown as WorkspaceSnapshot;
  const project = live.project;
  if (!completed.length || !old?.project || project.projectId !== old.project.projectId ||
      project.totalSources < old.project.totalSources || project.totalEvidence < old.project.totalEvidence ||
      (project.totalSources === old.project.totalSources && project.totalEvidence === old.project.totalEvidence)) return false;
  const rows = db.prepare<[string,string,string],{id:string;action:string;link:string|null;card:string|null}>(`
    SELECT r.id, json_extract(r.outcome_json,'$.researchWorkspace.action') action,
      json_extract(r.outcome_json,'$.researchWorkspace.projectSourceId') link,
      json_extract(r.outcome_json,'$.researchWorkspace.evidenceId') card
    FROM research_agent_operation_receipts r JOIN research_agent_human_approvals a
      ON a.id=r.approval_id AND a.account_id=r.account_id AND a.run_id=r.run_id AND a.proposal_id=r.proposal_id
      AND a.operation_key=r.operation_key AND a.proposal_digest=r.proposal_digest AND a.state='consumed'
    WHERE r.account_id=? AND r.run_id=? AND json_extract(r.outcome_json,'$.researchWorkspace.projectId')=?`)
    .all(context.authenticatedAccountId,context.runId,project.projectId);
  const links = new Set<string>(), cards = new Set<string>();
  for (const row of rows) {
    if (!completed.includes(row.id)) continue;
    if (row.action==="link_project_source" && row.link && !old.sources.some(s=>s.projectSourceId===row.link)) links.add(row.link);
    if (row.action==="create_evidence_card" && row.card && !old.evidence.some(e=>e.evidenceId===row.card)) cards.add(row.card);
  }
  const sources = live.sources.filter(s=>!links.has(s.projectSourceId));
  const evidence = live.evidence.filter(e=>!cards.has(e.evidenceId));
  const comparable = {...live,sources,evidence,project:{...project,
    totalSources:project.totalSources-(live.sources.length-sources.length),
    totalEvidence:project.totalEvidence-(live.evidence.length-evidence.length)}};
  return providerJson(comparable,262_144)===providerJson(previous,262_144);
}

/** The counters of a draft move on with every edit, also with this run's own. They say nothing about the sources. */
function withoutDraftCounters(value: Json): Json {
  const {manuscripts, ...workspace} = value as {manuscripts?: {manuscriptId: string; title: string}[]};
  return {...workspace, manuscripts: manuscripts?.map(({manuscriptId, title}) => ({manuscriptId, title})) ?? []};
}

export function createResearchManuscriptTools(
  store: ResearchAgentStore,
  persistence: Persistence,
  projects?: Pick<ResearchProjectsService, "listProjects" | "getProject" | "listSources" | "listEvidence"> & Partial<Pick<ResearchProjectsService, "resolveHolding">>,
  manuscripts?: Pick<ManuscriptsService, "listManuscripts" | "getManuscript"> & Partial<Pick<ManuscriptsService, "getBibliography">>,
  device?: {read:DeviceProjectRead; database?:import("../persistence/sqlite/database.js").SqliteDatabase; selectedModel:(run:import("./contracts.js").AgentRunState)=>"device" | "external" | null},
): RegisteredResearchTool[] {
  if (!projects || !manuscripts) return [];

  const listProjectsTool: RegisteredResearchTool = {
    definition: makeDefinition(
      LIST_RESEARCH_PROJECTS_TOOL,
      "List the authenticated researcher's own private Research Projects (title, research question, status, source/evidence/manuscript counts). Private to the signed-in account.",
      {
        type: "object",
        additionalProperties: false,
        properties: {
          includeArchived: { type: "boolean" },
        },
        required: [],
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["observation", "projects"],
        properties: {
          observation: { const: "account_research_projects" },
          projects: { type: "array" },
        },
      },
    ),
    parse(input: Json) {
      providerObject(input, [], ["includeArchived"]);
      if (input.includeArchived !== undefined && typeof input.includeArchived !== "boolean") {
        throw new ResearchToolError("invalid_input");
      }
      return input;
    },
    execute(context: CoreExecutionContext, input: Json) {
      const { scopedProjectId } = assertManuscriptScopeAllowed(store, context);
      const actor = resolveLiveActor(persistence, context);
      const includeArchived = Boolean((input as { includeArchived?: boolean }).includeArchived);
      try {
        const allItems = projects.listProjects(actor, includeArchived);
        const items = (scopedProjectId ? allItems.filter((p) => p.id === scopedProjectId) : allItems).slice(0, 50);
        return {
          ok: true,
          value: {
            observation: "account_research_projects",
            projects: items.map((p) => ({
              projectId: p.id,
              title: p.title,
              researchQuestion: p.researchQuestion,
              status: p.status,
              sourceCount: p.sourceCount,
              evidenceCount: p.evidenceCount,
              manuscriptCount: p.manuscriptCount,
              updatedAt: p.updatedAt,
            })),
          } as unknown as Json,
          receiptIds: [],
          operationReceiptId: null,
        };
      } catch (error) {
        mapManuscriptError(error);
      }
    },
    revalidate(context: CoreExecutionContext) {
      assertManuscriptScopeAllowed(store, context);
      resolveLiveActor(persistence, context);
    },
  };

  // An overview names the records of a project that is not open. Card texts and the notes on originals stay with the open project.
  // Without an answer from the Library a holding is "not_checked", which is not the same as unavailable.
  const projectWorkspace = (includeEvidence: boolean, checked = true): RegisteredResearchTool => ({
    definition: makeDefinition(
      READ_RESEARCH_PROJECT_WORKSPACE_TOOL,
      "Read one of your private Research Projects: its linked Library holdings (with fileId/libraryId/sourceStatus), fileless bibliography entries with their saved DOI and ISBN, structured Evidence Cards (quotes, translations, page numbers), and Manuscript list.",
      {
        type: "object",
        additionalProperties: false,
        required: ["projectId"],
        properties: {
          projectId: { type: "string", minLength: 1, maxLength: 128 },
        },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["observation", "project", "sources", "evidence", "manuscripts"],
        properties: {
          observation: { const: "account_research_project_workspace" },
          project: { type: "object" },
          sources: { type: "array" },
          evidence: { type: "array" },
          manuscripts: { type: "array" },
        },
      },
    ),
    parse(input: Json) {
      providerObject(input, ["projectId"], []);
      providerId(input.projectId);
      return input;
    },
    execute(context: CoreExecutionContext, input: Json) {
      const { scopedProjectId } = assertManuscriptScopeAllowed(store, context);
      const projectId = (input as { projectId: string }).projectId;
      if (scopedProjectId !== null && projectId !== scopedProjectId) {
        throw new ResearchToolError("tool_not_allowed");
      }
      const actor = resolveLiveActor(persistence, context);
      try {
        const project = projects.getProject(actor, projectId);
        const allSources = projects.listSources(actor, projectId);
        const allEvidence = includeEvidence ? projects.listEvidence(actor, projectId) : [];
        const records = new Map(allSources.map(source => [source.id, source.bibliography?.url ?? null]));
        const allManuscripts = manuscripts.listManuscripts(actor, { projectId });
        const sources = allSources.slice(0, 150);
        const msList = allManuscripts.slice(0, 80);
        const evidenceOut: Array<Record<string, unknown>> = [];
        let evidenceBytes = 0;
        for (const e of allEvidence.slice(0, 150)) {
          const record = e.projectSourceId ? records.get(e.projectSourceId) ?? null : null;
          const item = {
            ...(e.collectionImage && matchesCollectionImage(e.collectionImage, record, e.locator) && { collectionImage: e.collectionImage }),
            evidenceId: e.id,
            projectSourceId: e.projectSourceId,
            evidenceKind: e.evidenceKind,
            libraryId: e.libraryId,
            fileId: e.fileId,
            physicalPage: e.physicalPage,
            locator: e.locator ?? e.mappedLocator ?? null,
            sourceStatus: e.sourceStatus,
            originalText: e.originalText.slice(0, 2400),
            translationText: e.translationText.slice(0, 2400),
            analysisNote: e.analysisNote.slice(0, 2400),
          };
          const bytes = Buffer.byteLength(JSON.stringify(item), "utf8");
          if (evidenceOut.length > 0 && evidenceBytes + bytes > MAX_WORKSPACE_EVIDENCE_BYTES) break;
          evidenceBytes += bytes;
          evidenceOut.push(item);
        }
        return {
          ok: true,
          value: {
            observation: "account_research_project_workspace",
            project: {
              projectId: project.id,
              title: project.title,
              description: project.description,
              researchQuestion: project.researchQuestion,
              status: project.status,
              totalSources: allSources.length,
              totalEvidence: project.evidenceCount,
              totalManuscripts: allManuscripts.length,
            },
            sources: sources.map((s) => ({
              projectSourceId: s.id,
              kind: s.kind,
              ...((checked || s.sourceStatus !== "unavailable") && {
                displayTitle: s.displayTitle,
                authors: [...s.authors],
                year: s.year,
              }),
              ...(s.bibliography?.doi && { doi: s.bibliography.doi }),
              ...(s.bibliography?.isbn && { isbn: s.bibliography.isbn }),
              sourceStatus: !checked && s.sourceStatus === "unavailable" ? "not_checked" : s.sourceStatus,
              libraryId: s.libraryId,
              fileId: s.fileId,
              sourceId: s.sourceId,
              note: includeEvidence || s.kind !== "library_holding" ? s.note : "",
            })),
            evidence: evidenceOut,
            ...(!includeEvidence && project.evidenceCount > 0 && {
              evidenceOmitted: "This project is not open, so its evidence cards were left out. The researcher can open it.",
            }),
            manuscripts: msList.map((m) => ({
              manuscriptId: m.id,
              title: m.title,
              manuscriptType: m.manuscriptType,
              citationStyle: m.citationStyle,
              wordCount: m.wordCount,
              footnoteCount: m.footnoteCount,
              revision: m.revision,
              updatedAt: m.updatedAt,
            })),
          } as unknown as Json,
          receiptIds: [],
          operationReceiptId: null,
        };
      } catch (error) {
        mapManuscriptError(error);
      }
    },
    revalidate(context: CoreExecutionContext, input: Json) {
      const { scopedProjectId } = assertManuscriptScopeAllowed(store, context);
      const actor = resolveLiveActor(persistence, context);
      const projectId = (input as { projectId: string }).projectId;
      if (scopedProjectId !== null && projectId !== scopedProjectId) {
        throw new ResearchToolError("tool_not_allowed");
      }
      try {
        projects.getProject(actor, projectId);
      } catch (error) {
        mapManuscriptError(error);
      }
    },
  });
  const readProjectWorkspaceTool = projectWorkspace(true);
  const projectOverview = projectWorkspace(false);
  const uncheckedOverview = projectWorkspace(false, false);

  const readManuscriptContentTool: RegisteredResearchTool = {
    definition: makeDefinition(
      READ_MANUSCRIPT_CONTENT_TOOL,
      "Read the text blocks, outline headings, numbered footnotes, and live server-rendered bibliography (with Library source freshness status) of one of your own private Manuscripts so you can review arguments, check citations against Library PDFs, or propose footnotes/edits. For very long manuscripts where truncated=true, pass startBlock (and optional endBlock) using nextStartBlock to read subsequent blocks.",
      {
        type: "object",
        additionalProperties: false,
        required: ["manuscriptId"],
        properties: {
          manuscriptId: { type: "string", minLength: 1, maxLength: 128 },
          startBlock: { type: "integer", minimum: 1, maximum: 100_000, description: "Optional 1-based starting block index for reading later sections of a long manuscript." },
          endBlock: { type: "integer", minimum: 1, maximum: 100_000, description: "Optional 1-based inclusive ending block index." },
        },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["observation", "manuscript", "blocks", "footnotes", "truncated"],
        properties: {
          observation: { const: "account_manuscript_content" },
          manuscript: { type: "object" },
          blocks: { type: "array" },
          footnotes: { type: "array" },
          renderedBibliography: { type: "object" },
          totalBlocks: { type: "integer" },
          nextStartBlock: { anyOf: [{ type: "integer" }, { type: "null" }] },
          truncated: { type: "boolean" },
        },
      },
    ),
    parse(input: Json) {
      providerObject(input, ["manuscriptId"], ["startBlock", "endBlock"]);
      providerId(input.manuscriptId);
      if (input.startBlock !== undefined && (!Number.isSafeInteger(input.startBlock) || (input.startBlock as number) < 1 || (input.startBlock as number) > 100_000)) {
        throw new ResearchToolError("invalid_input");
      }
      if (input.endBlock !== undefined && (!Number.isSafeInteger(input.endBlock) || (input.endBlock as number) < 1 || (input.endBlock as number) > 100_000)) {
        throw new ResearchToolError("invalid_input");
      }
      if (input.startBlock !== undefined && input.endBlock !== undefined && (input.endBlock as number) < (input.startBlock as number)) {
        throw new ResearchToolError("invalid_input");
      }
      return input;
    },
    execute(context: CoreExecutionContext, input: Json) {
      const { scopedProjectId } = assertManuscriptScopeAllowed(store, context);
      const actor = resolveLiveActor(persistence, context);
      const { manuscriptId } = input as { manuscriptId: string };
      try {
        const ms = manuscripts.getManuscript(actor, manuscriptId);
        if (scopedProjectId !== null && ms.projectId !== scopedProjectId) {
          throw new ResearchToolError("tool_not_allowed");
        }
        const bibliography = manuscripts.getBibliography?.bind(manuscripts, actor, manuscriptId);
        // A device asks the Library only for the citation audit. Here a holding is "not_checked", which is not the same as unavailable.
        const value = readDraftWindow(ms, input as { manuscriptId: string }, summarizeBlockForAgent, bibliography, !device);
        return { ok: true, value, receiptIds: [], operationReceiptId: null };
      } catch (error) {
        mapManuscriptError(error);
      }
    },
    revalidate(context: CoreExecutionContext, input: Json, result: ToolResult<Json>, phase?: "fresh" | "replay" | "review") {
      const { scopedProjectId } = assertManuscriptScopeAllowed(store, context);
      const actor = resolveLiveActor(persistence, context);
      const manuscriptId = (input as { manuscriptId: string }).manuscriptId;
      try {
        const ms = manuscripts.getManuscript(actor, manuscriptId);
        if (scopedProjectId !== null && ms.projectId !== scopedProjectId) {
          throw new ResearchToolError("tool_not_allowed");
        }
        if (result.ok && phase !== "review") {
          const saved = (result.value as { manuscript: { manuscriptId: string; revision: number } }).manuscript;
          if (saved.manuscriptId !== ms.id || saved.revision !== ms.revision) throw new ResearchToolError("source_changed");
        }
      } catch (error) {
        mapManuscriptError(error);
      }
    },
  };

  const computeCitationAudit = (context: CoreExecutionContext, { manuscriptId, firstFootnote = 1, firstReference = 1 }: CitationAuditInput): Json => {
    const { scopedProjectId } = assertManuscriptScopeAllowed(store, context);
    const actor = resolveLiveActor(persistence, context);
    try {
      const ms = manuscripts.getManuscript(actor, manuscriptId);
      if (scopedProjectId !== null && ms.projectId !== scopedProjectId) {
        throw new ResearchToolError("tool_not_allowed");
      }
      const projectSources = new Map(projects.listSources(actor, ms.projectId).map((s) => [s.id, s]));
      const evidenceCards = new Map(projects.listEvidence(actor, ms.projectId).map((e) => [e.id, e]));
      const filesRepo = persistence.repositories.files;
      const librariesRepo = persistence.repositories.libraries;

      type Position={row:number;column:number;status:string;manual:boolean};
      const researchPositions = new Map<string,Position>();
      const references = new Map<string,(Position & {blockIndex:number})[]>();
      const MAX_REPORT_ITEMS = 200, MAX_REPORT_BYTES = 180_000;
      const foundFootnotes: Array<{
        index: number;
        blockIndex: number;
        blockId: string;
        footnote: ManuscriptFootnoteRun;
      }> = [];
      ms.content.blocks.forEach((block, blockIndex) => {
        if (block.type === "table" && block.research) {
          block.research.cells.forEach((row,r) => row.forEach(({status,manual},c) => {
            const cell = block.rows[r]?.[c];
            if (typeof cell !== "string") for (const node of cell ?? []) {
              if (node.type !== "footnote") continue;
              const position={row:r+1,column:c+1,status,manual};
              if (!node.referenceTo) researchPositions.set(node.id,position);
              else {
                const cells=references.get(node.referenceTo) ?? [];
                cells.push({...position,blockIndex});
                references.set(node.referenceTo,cells);
              }
            }
          }));
        }
        for (const footnote of blockFootnotes(block)) {
          foundFootnotes.push({ index: foundFootnotes.length + 1, blockIndex, blockId: block.id, footnote });
        }
      });

      const seenSources = new Map<string, number>();
      let previousSignature: string | null = null;
      let linkedCount = 0;
      let unlinkedCount = 0;
      let cleanCount = 0;
      let firstCitations = 0;
      let subsequentCitations = 0;
      const citations: Json[] = [];
      const issues: Json[] = [];
      let issueCount = 0;
      let reportBytes = 0;
      let nextFootnote: number | null = null;
      let nextReference: number | null = null;
      let remainingReferences = MAX_REPORT_ITEMS;

      for (const entry of foundFootnotes) {
        const fn = entry.footnote;
        const link = fn.sourceLink ?? null;
        const position = researchPositions.get(fn.id);
        const fnIssues: Array<{ code: string; detail: string }> = [];

        if (!fn.text.trim()) {
          fnIssues.push({ code: "empty_footnote_text", detail: "Footnote text is empty." });
        }

        let citationOrder: "first" | "subsequent" | "unlinked" = "unlinked";
        let firstOccurrenceIndex: number | null = null;
        let sourceKey: string | null = null;

        if (!link) {
          unlinkedCount++;
          fnIssues.push({ code: "unlinked_footnote", detail: "Footnote has no structured project source or evidence card link." });
        } else {
          linkedCount++;
          const evidenceCard = link.evidenceCardId ? evidenceCards.get(link.evidenceCardId) ?? null : null;
          const image = evidenceCard?.collectionImage;
          const projectSourceId = link.projectSourceId ?? (image ? evidenceCard.projectSourceId : null);
          const projectSource = projectSourceId ? projectSources.get(projectSourceId) : null;
          if (projectSourceId && !projectSource) {
            fnIssues.push({ code: "missing_project_source", detail: `Referenced projectSourceId ${projectSourceId} no longer exists in this project.` });
          }
          const privatePdf = !image && ((link.fileId && !link.libraryId) || (evidenceCard?.fileId && !evidenceCard.libraryId));
          if (privatePdf && !evidenceCard) {
            fnIssues.push({code:"missing_evidence_card",detail:"No matching evidence card is available on this device. Check the original private PDF page to verify this citation."});
          } else if (link.evidenceCardId && !evidenceCard) {
            fnIssues.push({ code: "missing_evidence_card", detail: `Referenced evidenceCardId ${link.evidenceCardId} no longer exists in this project.` });
          }

          if (privatePdf && evidenceCard && (evidenceCard.archivedAt || projectSourceId || link.libraryId ||
            evidenceCard.libraryId || evidenceCard.projectSourceId || !link.fileId || evidenceCard.fileId !== link.fileId ||
            !link.sourceId || evidenceCard.sourceId !== link.sourceId || !link.physicalPage || evidenceCard.physicalPage !== link.physicalPage)) {
            fnIssues.push({code:"binding_mismatch",detail:"The private PDF citation does not match an active project card, edition and page."});
          } else if ((position || references.has(fn.id)) && !image && evidenceCard && (
            evidenceCard.projectSourceId !== link.projectSourceId ||
            evidenceCard.fileId !== link.fileId ||
            evidenceCard.libraryId !== link.libraryId ||
            evidenceCard.physicalPage !== link.physicalPage ||
            (evidenceCard.locator && evidenceCard.locator !== link.locator))) {
            fnIssues.push({code:"binding_mismatch",detail:"The research cell and evidence card no longer point to the same passage."});
          }
          if (image) {
            if (!matchesImageCitation(link, evidenceCard.projectSourceId, evidenceCard.locator) ||
              !matchesCollectionImage(image, projectSource?.bibliography?.url ?? null, evidenceCard.locator)) {
              fnIssues.push({ code: "binding_mismatch", detail: "The cited collection record or image position differs from the saved evidence." });
            }
          } else if (projectSource?.sourceStatus === "source_changed" || evidenceCard?.sourceStatus === "source_changed") {
            fnIssues.push({ code: "source_version_drifted", detail: "The underlying Library PDF has been replaced since this citation was recorded." });
          } else if (projectSource?.sourceStatus === "unavailable" || evidenceCard?.sourceStatus === "unavailable") {
            fnIssues.push({ code: "source_unavailable", detail: "The linked Library holding is currently unavailable or access was revoked." });
          } else if (link.libraryId && link.fileId && device) {
            const holding = projects.resolveHolding?.(actor,link.libraryId,link.fileId,link.sourceId,true);
            if (holding?.status === "source_changed") {
              fnIssues.push({code:"source_version_drifted",detail:"The pinned edition has changed."});
            } else if (holding?.status !== "current") {
              fnIssues.push({code:"source_unavailable",detail:"The cited Library holding is unavailable."});
            }
          } else if (link.libraryId && link.fileId) {
            const lib = librariesRepo.findById(link.libraryId);
            const holding = lib ? librariesRepo.findHoldingByFile(link.libraryId, link.fileId) : null;
            const storedFile = lib && holding ? filesRepo.findByDomainId(lib.ownerDomainId, link.fileId) : null;
            const currentDoc = storedFile && storedFile.state === "active" ? filesRepo.findCurrentDocumentSource(storedFile.id) : null;
            if (!lib || !holding || !storedFile || storedFile.state !== "active" || !currentDoc || !sourceMatchesFile(currentDoc, storedFile)) {
              fnIssues.push({ code: "source_unavailable", detail: "The cited Library holding is missing or inactive." });
            } else if (link.sourceId && currentDoc.sourceId !== link.sourceId) {
              fnIssues.push({ code: "source_version_drifted", detail: "The pinned footnote sourceId no longer matches the Library holding's current version." });
            }
          }

          const citesLibraryPdf = !image && Boolean((link.libraryId && link.fileId) || projectSource?.kind === "library_holding");
          if (citesLibraryPdf && link.physicalPage === null && !(link.locator && link.locator.trim())) {
            fnIssues.push({ code: "missing_locator", detail: "Library PDF citation lacks both physicalPage and locator." });
          }

          sourceKey = projectSourceId ?? (link.libraryId && link.fileId ? `${link.libraryId}:${link.fileId}`
            : privatePdf && link.fileId && link.sourceId ? `private:${link.fileId}:${link.sourceId}` : null);
          if (sourceKey) {
            const prior = seenSources.get(sourceKey);
            if (prior === undefined) {
              seenSources.set(sourceKey, entry.index);
              citationOrder = "first";
              firstCitations++;
            } else {
              citationOrder = "subsequent";
              firstOccurrenceIndex = prior;
              subsequentCitations++;
            }
            const sig = `${sourceKey}|${link.physicalPage ?? ""}|${(link.locator ?? "").trim()}`;
            if (previousSignature === sig) {
              fnIssues.push({
                code: "consecutive_duplicate_citation",
                detail: "Consecutive footnote cites the exact same source and page/locator as the preceding footnote.",
              });
            }
            previousSignature = sig;
          } else {
            previousSignature = null;
          }
        }

        if (fnIssues.length === 0) cleanCount++;
        issueCount += fnIssues.length;
        // The summary covers every footnote. The lists hold whole footnotes from firstFootnote until the report is full.
        if (entry.index < firstFootnote || nextFootnote !== null) continue;
        if (citations.length === MAX_REPORT_ITEMS || reportBytes > MAX_REPORT_BYTES) {
          nextFootnote = entry.index;
          continue;
        }
        const found: Json[] = fnIssues.map((item) => ({
          footnoteIndex: entry.index,
          footnoteId: fn.id,
          blockIndex: entry.blockIndex,
          ...(position && {cell:position}),
          code: item.code,
          detail: item.detail,
        }));
        const cells = references.get(fn.id) ?? [];
        const offset = entry.index === firstFootnote ? firstReference - 1 : 0;
        if (offset > 0 && offset >= cells.length) throw new ResearchToolError("invalid_input");
        const visible = cells.slice(offset, offset + remainingReferences);
        remainingReferences -= visible.length;
        if (offset + visible.length < cells.length) {
          nextFootnote = entry.index;
          nextReference = offset + visible.length + 1;
          if (!visible.length) continue;
        }
        const citation: Json = {
          index: entry.index,
          footnoteId: fn.id,
          blockIndex: entry.blockIndex,
          ...(position && {cell:position}),
          ...(visible.length && {referencingCells:visible}),
          citationOrder,
          firstOccurrenceIndex,
          physicalPage: link?.physicalPage ?? null,
          locator: link?.locator ?? null,
          projectSourceId: link?.projectSourceId ?? null,
          evidenceCardId: link?.evidenceCardId ?? null,
          textPreview: fn.text.slice(0, 240).toWellFormed(),
          issueCodes: fnIssues.map((i) => i.code),
        };
        issues.push(...found);
        citations.push(citation);
        reportBytes += Buffer.byteLength(JSON.stringify([citation, ...found]));
      }

      return {
        observation: "manuscript_citation_audit",
        manuscriptId: ms.id,
        projectId: ms.projectId,
        title: ms.title,
        revision: ms.revision,
        citationStyle: ms.citationStyle,
        summary: {
          footnoteCount: foundFootnotes.length,
          linkedCount,
          unlinkedCount,
          cleanCount,
          issueCount,
          firstCitations,
          subsequentCitations,
        },
        citations,
        issues,
        nextFootnote,
        ...(nextReference !== null && {nextReference}),
        truncated: nextFootnote !== null,
      } as unknown as Json;
    } catch (error) {
      mapManuscriptError(error);
    }
  };

  const auditManuscriptCitationsTool: RegisteredResearchTool = {
    definition: makeDefinition(
      AUDIT_MANUSCRIPT_CITATIONS_TOOL,
      "Deterministically audit all footnotes and citation links across a private manuscript: verifies project source and evidence card integrity, "
        + "detects replaced or revoked Library PDFs (source_version_drifted / source_unavailable), missing page locators, unlinked footnotes, "
        + "first vs subsequent citation sequence (初引/复引), and consecutive duplicate citations. The summary counts all footnotes. One report lists up to 200. Pass nextFootnote as firstFootnote. If nextReference is present also pass it as firstReference to continue the same note's referencing cells. Count each note's issues once.",
      {
        type: "object",
        additionalProperties: false,
        required: ["manuscriptId"],
        properties: {
          manuscriptId: { type: "string", minLength: 1, maxLength: 128 },
          firstFootnote: { type: "integer", minimum: 1, maximum: MAX_FOOTNOTE_INDEX },
          firstReference: { type: "integer", minimum: 1, maximum: MAX_FOOTNOTE_INDEX },
        },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["observation", "manuscriptId", "projectId", "title", "revision", "citationStyle", "summary", "citations", "issues", "truncated"],
        properties: {
          observation: { const: "manuscript_citation_audit" },
          manuscriptId: { type: "string" },
          projectId: { type: "string" },
          title: { type: "string" },
          revision: { type: "integer" },
          citationStyle: { type: "string" },
          summary: { type: "object" },
          citations: { type: "array" },
          issues: { type: "array" },
          nextFootnote: { type: ["integer", "null"] },
          nextReference: { type: "integer" },
          truncated: { type: "boolean" },
        },
      },
    ),
    parse(input: Json) {
      providerObject(input, ["manuscriptId"], ["firstFootnote","firstReference"]);
      if (input.firstReference !== undefined) providerInteger(input.firstReference, 1, MAX_FOOTNOTE_INDEX);
      providerId(input.manuscriptId);
      if (input.firstFootnote !== undefined) providerInteger(input.firstFootnote, 1, MAX_FOOTNOTE_INDEX);
      return input;
    },
    execute(context: CoreExecutionContext, input: Json) {
      return {
        ok: true,
        value: computeCitationAudit(context, input as unknown as CitationAuditInput),
        receiptIds: [],
        operationReceiptId: null,
      };
    },
    revalidate(context: CoreExecutionContext, input: Json, result: ToolResult<Json>) {
      if (!result.ok) return;
      const current = computeCitationAudit(context, input as unknown as CitationAuditInput);
      if (providerJson(current, 262_144) !== providerJson(result.value, 262_144)) {
        throw new ResearchToolError("source_changed");
      }
    },
  };

  function withProjectAccess(tool: RegisteredResearchTool, audit: boolean): RegisteredResearchTool {
    if (!device) return tool;
    const access = device;
    const target = (context: CoreExecutionContext,input: Json) => {
      const manuscriptId = audit ? (input as {manuscriptId:string}).manuscriptId : null;
      return store.inRunTransaction(context,run=>{
        const model = access.selectedModel(run);
        const {scope,workspace,registryVersion} = run.envelope;
        if (!model || !writingScope(scope,workspace,registryVersion)) throw new ResearchToolError("tool_not_allowed");
        const actor = resolveLiveActor(persistence,context);
        try {
          const projectId = manuscriptId ? manuscripts!.getManuscript(actor,manuscriptId).projectId : (input as {projectId:string}).projectId;
          if (scope.kind==="project" && scope.projectId !== projectId) throw new ResearchToolError("tool_not_allowed");
          projects!.getProject(actor,projectId);
          // Every model may read a whole draft. The audit adds the state of its references, never the text of an evidence card.
          return {projectId,manuscriptId,model,selected:audit || model==="device" || workspace.navigation.researchProjectId===projectId};
        } catch (error) { mapManuscriptError(error); }
      });
    };
    const execute = async (context: CoreExecutionContext,input: Json): Promise<ToolResult<Json>> => {
      const {projectId,manuscriptId,model,selected} = target(context,input);
      const read = (reader: RegisteredResearchTool) => access.read(context.authenticatedAccountId,projectId,manuscriptId,()=>{
        const live = target(context,input);
        if (live.selected !== selected || live.projectId !== projectId || live.model !== model)
          throw new ResearchToolError("tool_not_allowed");
        return reader.execute(context,input);
      });
      if (selected) return read(tool);
      // A discovered project can identify linked records, but cannot authorize any evidence text.
      return read(projectOverview).catch(() => {
        target(context,input);
        return uncheckedOverview.execute(context,input);
      });
    };
    return {...tool,execute,async revalidate(context,input,previous,phase) {
      if (!previous.ok || phase==="fresh") return;
      // An overview holds names only, and an audit only the researcher's own footnotes.
      if (!target(context,input).selected || (audit && phase==="review")) return;
      const current = await execute(context,input);
      if (!current.ok) throw new ResearchToolError("source_changed");
      const [before,now] = audit ? [previous.value,current.value] : [withoutDraftCounters(previous.value),withoutDraftCounters(current.value)];
      if (providerJson(now,262_144) === providerJson(before,262_144)) return;
      const db = access.database;
      if (!audit && db && store.inRunTransaction(context,run=>matchesBeforeAdditions(db,context,
          run.completedOperationReceiptIds,before,now))) return;
      throw new ResearchToolError("source_changed");
    }};
  }
  return [listProjectsTool, withProjectAccess(readProjectWorkspaceTool,false), readManuscriptContentTool,
    withProjectAccess(auditManuscriptCitationsTool,true)];
}
