import { createHash } from "node:crypto";
import type { Persistence } from "../persistence/contracts.js";
import type { WorkspaceRepository } from "../workspace/model.js";
import type { ExplicitScope, ObjectReference, SelectionHandle, SourceVersion, WorkspaceContext } from "./contracts.js";
import { ResearchProjectScopeError, sameResearchSource, type ResearchProjectScope } from "./project-scope.js";
import { assertResearchWorkspace, ResearchAgentStoreError, type ResearchAgentPrincipal } from "./store.js";
import { isLibraryHoldingSort } from "../library/holding-sort.js";

/** Why Core left part of the advisory workspace out of the frozen snapshot. */
export interface WorkspaceFreezeDrops {
  reader: "source_changed" | "unavailable" | null;
  selections: number;
  library: boolean;
  project: boolean;
  collection: boolean;
  tasks: number;
}
export interface FrozenWorkspace {
  workspace: WorkspaceContext;
  /** Candidate referents for the conversation, derived only from what Core verified. They grant nothing and are not evidence (ADR-066). */
  objects: ObjectReference[];
  dropped: WorkspaceFreezeDrops;
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex").slice(0, 24);
const catalogueFilters = new Set(["materialClass","contributor","language","publisher","year","editionType","dynasty","reignTitle","editorialRole","series","volume"]);
/** Stable conversation object ids: the same source version or selection maps to the same referent in every turn. */
export const sourceObjectId = (source: SourceVersion) => `src_${digest([source.resourceId, source.sourceId, source.artifactId, source.artifactVersionId])}`;
export const selectionObjectId = (selection: SelectionHandle) => `sel_${digest(selection)}`;

/**
 * AR1a: the App Shell publishes an advisory WorkspaceContext; Core freezes only what the account can reach now. A reader source is kept
 * only when the current authorized identity is exactly the advisory one (a changed source is never substituted), selections only on that
 * source, the Library only for a current member, the project or collection only when it is the account's own active collection, and tasks
 * only when their source verifies. Every later read still reauthorizes and checks versions.
 */
function readerReferences(reader: WorkspaceContext["reader"]): ObjectReference[] {
  if (!reader) return [];
  return [
    { kind: "source", id: sourceObjectId(reader.source), source: reader.source },
    ...reader.selections.map(selection => ({ kind: "selection" as const, id: selectionObjectId(selection), selection })),
  ];
}

export class ResearchWorkspaceFreezer {
  constructor(private readonly persistence: Persistence, private readonly workspace: Pick<WorkspaceRepository, "getCollection">,
    private readonly scope: Pick<ResearchProjectScope, "resolveContextSource" | "requireReaderAccountProject">,
    private readonly locateSelection?: (reader: NonNullable<WorkspaceContext["reader"]>, libraryId: string, text: string, accountId:string) => SelectionHandle | null,
    private readonly findActiveResearchProject?: (accountId: string, projectId: string) => { id: string } | undefined,
    private readonly deviceLibraryScope?: (accountId: string) => string | null,
    private readonly findActiveManuscript?: (accountId: string, projectId: string, manuscriptId: string) => { id: string } | undefined,
    private readonly canResumeSearch?: (accountId: string, id: string, projectId: string | null) => boolean) {}

  freeze(principal: ResearchAgentPrincipal, advisory: unknown, scope: ExplicitScope = { kind: "auto" }, automatic?: { selectionText?: string }): FrozenWorkspace {
    assertResearchWorkspace(advisory);
    const account = this.persistence.repositories.accounts.findById(principal.accountId);
    if (!account || account.state !== "active" || account.authRevision !== principal.authRevision) throw new ResearchAgentStoreError("not_found_or_forbidden");
    const verify = (source: SourceVersion): "ok" | "source_changed" | "unavailable" => {
      try {
        return sameResearchSource(this.scope.resolveContextSource(principal, source.resourceId, source.sourceId).source, source) ? "ok" : "source_changed";
      } catch (error) {
        if (!(error instanceof ResearchProjectScopeError)) throw error;
        return error.code === "source_changed" ? "source_changed" : "unavailable";
      }
    };
    const ownCollection = (id: string | null) => {
      if (id === null) return null;
      const collection = this.workspace.getCollection(principal.accountId, id);
      return collection && collection.archivedAt === null ? id : null;
    };
    const dropped: WorkspaceFreezeDrops = { reader: null, selections: 0, library: false, project: false, collection: false, tasks: 0 };
    const { researchProjectId, manuscriptId, selectedHoldings, savedSearchId, ...navigation } = advisory.navigation;
    const librarySelection = (member: string | null) => {
      if (scope.kind !== "auto" || !selectedHoldings) return {};
      if (!member || member !== navigation.libraryId) throw new ResearchAgentStoreError("context_unavailable");
      // These frozen row locators express intent. The receiving tool reauthorizes their current versions before use.
      return { selectedHoldings: selectedHoldings.map(item => ({ ...item })) };
    };
    const currentSearch = (libraryId:string|null) => scope.kind==="auto" && navigation.module==="search"
      ? structuredClone(navigation.search)
      : scope.kind === "auto" && navigation.module === "library" && libraryId !== null && libraryId === navigation.libraryId
      ? {query:navigation.search.query,filters:Object.fromEntries(Object.entries(navigation.search.filters).filter(([key,values]) => catalogueFilters.has(key)
        || (key === "mode" && values.length === 1 && values[0] === "exact")
        || (key === "sort" && values.length === 1 && (values[0] === "relevance" || isLibraryHoldingSort(values[0])))))}
      : {query:"",filters:{}};
    const explicitWriting = scope.kind === "project" && scope.projectId === researchProjectId;
    const word = navigation.word;
    if (word && scope.kind !== "auto" && (!explicitWriting || word.editionId)) throw new ResearchAgentStoreError("context_unavailable");
    const writingProject: Pick<WorkspaceContext["navigation"], "researchProjectId" | "manuscriptId"> =
      (scope.kind === "auto" || explicitWriting) && researchProjectId && this.findActiveResearchProject?.(account.id, researchProjectId)
      ? { researchProjectId } : {};
    if (explicitWriting && !writingProject.researchProjectId) throw new ResearchAgentStoreError("context_unavailable");
    if ((scope.kind === "auto" || explicitWriting) && manuscriptId) {
      if (!writingProject.researchProjectId || !this.findActiveManuscript?.(account.id, writingProject.researchProjectId, manuscriptId)) {
        throw new ResearchAgentStoreError("context_unavailable");
      }
      writingProject.manuscriptId = manuscriptId;
    }
    if (savedSearchId && (navigation.module !== "research" || manuscriptId || selectedHoldings || advisory.reader ||
      (scope.kind === "auto" && researchProjectId) || (!explicitWriting && scope.kind !== "auto") ||
      !this.canResumeSearch?.(account.id, savedSearchId, explicitWriting ? scope.projectId : null)))
      throw new ResearchAgentStoreError("context_unavailable");
    if (explicitWriting) {
      return { workspace: { ...advisory, reader: null, tasks: [], navigation: {
        module: "research", ...writingProject, ...(word && {word}), ...(savedSearchId && { savedSearchId }), libraryId: null, projectId: null, collectionId: null, search: { query: "", filters: {} },
      } }, objects: [], dropped };
    }
    if (scope.kind === "none" || scope.kind === "reader_page" || scope.kind === "shared_page" || scope.kind === "shared_task") {
      let reader: WorkspaceContext["reader"] = null;
      let libraryId: string | null = null;
      let projectId: string | null = null;
      if (scope.kind === "reader_page") {
        if (advisory.navigation.module !== "reader" || !advisory.reader) throw new ResearchAgentStoreError("context_unavailable");
        const target = advisory.reader;
        try {
          const current = this.scope.resolveContextSource(principal, target.source.resourceId, target.source.sourceId);
          if (!sameResearchSource(current.source, target.source)) throw new ResearchAgentStoreError("source_changed");
          libraryId = current.libraryId;
          if (libraryId === null) {
            projectId = ownCollection(advisory.navigation.projectId ?? advisory.navigation.collectionId);
            this.scope.requireReaderAccountProject(principal, current.source, projectId);
          }
          reader = { source: current.source, physicalPage: target.physicalPage, selections: [], nativeTextAvailable: false, ocrResultId: null };
        } catch (error) {
          if (error instanceof ResearchProjectScopeError) throw new ResearchAgentStoreError(error.code);
          throw error;
        }
      }
      const workspace: WorkspaceContext = { ...advisory, reader, tasks: [], navigation: {
        module: reader ? "reader" : "research", libraryId, projectId, collectionId: null, search: { query: "", filters: {} },
      } };
      return { workspace, objects: [], dropped };
    }
    if (automatic) {
      const deviceLibrary = this.deviceLibraryScope?.(account.id);
      const listed = scope.kind === "library" ? scope.libraryId : advisory.navigation.libraryId ?? deviceLibrary ?? this.persistence.repositories.libraries.findDefault()?.id ?? null;
      let member = listed !== null && (listed === deviceLibrary || this.persistence.repositories.libraries.findMembership(listed, account.id)) ? listed : null;
      if (scope.kind==="auto" && navigation.module==="search" && navigation.libraryId && !member)
        throw new ResearchAgentStoreError("context_unavailable");
      const operationLibraryId = member;
      const collection = scope.kind === "auto" ? ownCollection(navigation.collectionId ?? navigation.projectId) : null;
      const candidate = (scope.kind === "auto" || scope.kind === "reader_selection") && advisory.navigation.module === "reader" ? advisory.reader : null;
      let reader: WorkspaceContext["reader"] = null;
      if (candidate) {
        try {
          const resolved = this.scope.resolveContextSource(principal, candidate.source.resourceId, candidate.source.sourceId);
          if (!sameResearchSource(resolved.source, candidate.source)) {
            dropped.reader = "source_changed";
          } else {
            if (resolved.libraryId === null) this.scope.requireReaderAccountProject(principal,resolved.source,collection);
            member = resolved.libraryId;
            const selection = automatic.selectionText && resolved.libraryId && this.locateSelection?.(candidate, resolved.libraryId, automatic.selectionText,account.id);
            reader = { source: resolved.source, physicalPage: candidate.physicalPage, selections: selection ? [selection] : [],
              nativeTextAvailable: false, ocrResultId: null };
          }
        } catch (error) {
          if (!(error instanceof ResearchProjectScopeError)) throw error;
          dropped.reader = error.code === "source_changed" ? "source_changed" : "unavailable";
        }
      }
      dropped.selections = automatic.selectionText && !reader?.selections.length ? 1 : 0;
      dropped.library = listed !== null && member === null && !reader;
      return { workspace: { ...advisory, navigation: { ...navigation, ...writingProject, ...(savedSearchId && { savedSearchId }), ...librarySelection(member), libraryId: member, projectId: null, collectionId: collection,
        ...(scope.kind==="auto" && reader && !member && operationLibraryId && {operationLibraryId}),
        search:currentSearch(member) }, reader, tasks: [] }, objects: scope.kind === "auto" ? readerReferences(reader) : [], dropped };
    }
    let reader = advisory.reader;
    let verifiedReaderLibrary: string | null = null;
    if (reader) {
      const candidate = reader;
      try {
        const resolved = this.scope.resolveContextSource(principal, candidate.source.resourceId, candidate.source.sourceId);
        if (sameResearchSource(resolved.source, candidate.source)) {
          verifiedReaderLibrary = resolved.libraryId;
        } else {
          dropped.reader = "source_changed";
          dropped.selections = candidate.selections.length;
          reader = null;
        }
      } catch (error) {
        if (!(error instanceof ResearchProjectScopeError)) throw error;
        dropped.reader = error.code === "source_changed" ? "source_changed" : "unavailable";
        dropped.selections = candidate.selections.length;
        reader = null;
      }
    }
    const { projectId, collectionId } = advisory.navigation;
    // The collection picker sends only its local ID. Use the host-verified shared library for its online items.
    const deviceLibrary = scope.kind === "project" ? this.deviceLibraryScope?.(account.id) : null;
    const libraryId = advisory.navigation.libraryId ?? deviceLibrary ?? null;
    const library = libraryId !== null && (
      libraryId === deviceLibrary || (verifiedReaderLibrary !== null && libraryId === verifiedReaderLibrary)
      || (this.persistence.repositories.libraries.findById(libraryId)
        && this.persistence.repositories.libraries.findMembership(libraryId, principal.accountId))
    ) ? libraryId : null;
    const project = ownCollection(projectId), collection = ownCollection(collectionId);
    dropped.library = libraryId !== null && library === null;
    dropped.project = projectId !== null && project === null;
    dropped.collection = collectionId !== null && collection === null;
    const tasks = advisory.tasks.filter((task) => task.source === null || (reader && sameResearchSource(task.source, reader.source)) || verify(task.source) === "ok");
    dropped.tasks = advisory.tasks.length - tasks.length;
    const workspace: WorkspaceContext = { ...advisory, navigation: { ...navigation, ...writingProject, ...librarySelection(library), libraryId: library, projectId: project, collectionId: collection,
      ...((navigation.module==="search" || scope.kind==="auto" && navigation.module==="library") && {search:currentSearch(library)}) },
      reader: reader ? { ...reader, selections: [...reader.selections] } : null, tasks };
    const objects = readerReferences(reader);
    for (const id of new Set([project, collection].filter((value): value is string => value !== null))) objects.push({ kind: "project", id });
    for (const task of tasks) objects.push({ kind: "task", id: task.id, taskKind: task.kind });
    return { workspace, objects, dropped };
  }
}
