import type { DevicePassageRequest, DeviceSourceFilter } from "../retrieval/indexed-passage-window.js";
import type { Persistence } from "../persistence/contracts.js";
import { operationLibrary } from "./catalogue-contract.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { projectForHolding, projectHoldingId, projectHoldings } from "../manuscripts/project-holdings.js";
import type { WorkspaceRepository, WorkspaceResource } from "../workspace/model.js";
import { AUTOMATIC_REGISTRY } from "./automatic-scope.js";
import { isStrictEvidenceScope, type AgentErrorCode, type AgentRunState, type CoreExecutionContext, type SelectionHandle, type SourceVersion } from "./contracts.js";
import type { ResearchAgentPrincipal } from "./store.js";

const ID = /^[A-Za-z0-9_-]{1,128}$/u;
export const RESEARCH_PROJECT_LIMITS = { collectionItems: 10000, libraries: 1000, listedSources: 20, listedCollections: 200, titleUnits: 200 } as const;
export class ResearchProjectScopeError extends Error {
  constructor(readonly code: AgentErrorCode) { super(code); this.name = "ResearchProjectScopeError"; }
}
function fail(code: AgentErrorCode): never { throw new ResearchProjectScopeError(code); }
function identifier(value: unknown): asserts value is string { if (typeof value !== "string" || !ID.test(value)) fail("invalid_input"); }
export function sameResearchSource(a: SourceVersion, b: SourceVersion): boolean {
  return a.resourceId === b.resourceId && a.sourceId === b.sourceId && a.artifactId === b.artifactId && a.artifactVersionId === b.artifactVersionId;
}
export type DeviceReaderAuthority = (accountId:string, resourceId:string, sourceId:string) => {source:SourceVersion;libraryId:string} | null;
export type DeviceCollectionRead = <T>(account: string, resourceIds: string[], read: () => T) => Promise<T>;
export interface ResearchSearchScope {
  libraryId: string;
  projectId: string | null;
  collectionRevision: number | null;
  /** null means the whole authorized Library. An empty array means no eligible sources. */
  sources: SourceVersion[] | null;
  /** Whole-source grants and selection grants are separate, before ranking. */
  wholeSources: SourceVersion[] | null;
  selections: SelectionHandle[];
}
type SourceGrant = Pick<ResearchSearchScope, "libraryId" | "projectId" | "collectionRevision">;
/** Keep the frozen selection windows when projecting an authorized holding to one document. */
export function sourceSearchScope(run: AgentRunState, source: SourceVersion, grant: SourceGrant): ResearchSearchScope {
  const scope = run.envelope.scope;
  const refs = scope.kind === "objects" ? run.envelope.referents.filter(ref => scope.objectIds.includes(ref.id)) : [];
  const whole = scope.kind !== "objects" || refs.some(ref => ref.kind === "source" && sameResearchSource(ref.source,source));
  return {...grant, sources:[source], wholeSources:whole ? [source] : [],
    selections:refs.flatMap(ref => ref.kind === "selection" && sameResearchSource(ref.selection.source,source) ? [ref.selection] : [])};
}
export interface ResearchSearchScopes {
  scopes: ResearchSearchScope[];
  /** Attached account-owned project PDFs eligible only for private-correction search. */
  accountSources: SourceVersion[];
  /** Account items lacking a supported PDF/private-record identity. */
  unsupportedAccountResources: number;
}
/** Current authorized presentation of one direct project item. Titles are
 * untrusted account data for choosing a source, never evidence or a citation. */
export type ResearchProjectSourceEntry =
  | { ownership: "library"; libraryId: string; source: SourceVersion; title: string; titleTruncated: boolean }
  | { ownership: "account"; libraryId: null; source: SourceVersion; title: string; titleTruncated: boolean }
  | { ownership: "unsupported"; resourceId: string; reason: "not_pdf" | "no_private_record" | "unavailable" };
export interface ResearchProjectSourceList {
  projectId: string;
  collectionRevision: number;
  sources: ResearchProjectSourceEntry[];
  /** Direct items no longer resolvable for this account are omitted, never described. */
  omittedUnavailable: number;
  hasMore: boolean;
  nextAfterResourceId: string | null;
}
/** Where a search looks: the open collection by default, another of the account's collections, one document, or the whole Library. */
export interface ResearchSearchFilters { libraryId?: string; projectId?: string; source?: SourceVersion; documentId?: string; wholeLibrary?: boolean }
/** One of the account's own collections, for choosing where to search. Names are the account's own data, never evidence. */
export interface ResearchCollectionEntry { projectId: string; name: string; nameTruncated: boolean; parentId: string | null; documents: number; open: boolean }
type Workspace = Pick<WorkspaceRepository, "getCollection" | "listCollectionItems" | "resolveResources" | "listCollections" | "listResourceCollections">;
/** An automatic turn on the current registry. It acts with the account's own authority; the open page and collection are context. */
function openAutomatic(run: AgentRunState): boolean {
  return run.envelope.scope.kind === "auto" && run.envelope.registryVersion !== AUTOMATIC_REGISTRY;
}
const cmp = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
function boundedTitle(title: string): { title: string; titleTruncated: boolean } {
  if (title.length <= RESEARCH_PROJECT_LIMITS.titleUnits) return { title, titleTruncated: false };
  let end = RESEARCH_PROJECT_LIMITS.titleUnits;
  if (/[\uD800-\uDBFF]/u.test(title[end - 1]!) && /[\uDC00-\uDFFF]/u.test(title[end]!)) end--;
  return { title: title.slice(0, end), titleTruncated: true };
}

/** A cloud reader may use the selected collection or writing project, never an arbitrary discovered private target. */
export function selectedProjectTargets({scope,workspace:{navigation}}:AgentRunState["envelope"]): string[] {
  if (scope.kind==="project") return [scope.projectId];
  if (scope.kind!=="auto") return [];
  return [...new Set([navigation.projectId,navigation.collectionId,navigation.researchProjectId]
    .filter((id): id is string => !!id))];
}
export function selectedProjectTarget(run: AgentRunState, requested?: string): boolean {
  const targets=selectedProjectTargets(run.envelope);
  return requested===undefined ? !!targets.length : targets.includes(requested);
}

/** A verified writing project pins editions. Legacy collection runs keep their original item membership. */
export class ResearchProjectScope {
  constructor(private readonly persistence: Persistence, private readonly workspace: Workspace,
    private readonly deviceReader?: DeviceReaderAuthority, private readonly database?: SqliteDatabase,
    private readonly localModel?: (run:AgentRunState)=>boolean) {}
  private actor(principal: ResearchAgentPrincipal, run: AgentRunState): void {
    const a = this.persistence.repositories.accounts.findById(principal.accountId);
    if (!a || a.state !== "active" || a.authRevision !== principal.authRevision || run.envelope.accountId !== a.id) fail("not_found_or_forbidden");
  }
  private member(context: ResearchAgentPrincipal, libraryId: string): void {
    identifier(libraryId);
    if (!this.persistence.repositories.libraries.findById(libraryId) ||
      !this.persistence.repositories.libraries.findMembership(libraryId, context.accountId)) fail("not_found_or_forbidden");
  }
  private currentSource(context: ResearchAgentPrincipal, resourceId: string, known?: WorkspaceResource): { source: SourceVersion; libraryId: string } | null {
    const resource = known ?? this.workspace.resolveResources(context.accountId, [resourceId])[0];
    if (!resource || resource.mediaType !== "application/pdf" || resource.libraryId === null) return null;
    this.member(context, resource.libraryId);
    const holding = this.persistence.repositories.libraries.findHoldingByFile(resource.libraryId, resourceId);
    if (!holding) return null;
    return { source: { resourceId, sourceId: resource.sourceId, artifactId: holding.artifactId, artifactVersionId: holding.versionId }, libraryId: resource.libraryId };
  }
  /** Actual identity of an account-owned PDF: its attached artifact/version in the
   * account's own scholarly records (existing `/api/research/records` attachment).
   * A file without that private record has no stable identity and is not invented. */
  private accountSource(context: ResearchAgentPrincipal, resource: WorkspaceResource): SourceVersion | null {
    if (resource.libraryId !== null || resource.mediaType !== "application/pdf") return null;
    const research = this.persistence.repositories.research;
    const artifact = research?.findArtifactByStoredFile(context.accountId, resource.resourceId);
    if (!research || !artifact || artifact.attachmentState !== "attached") return null;
    const version = research.findVersion(context.accountId, artifact.id);
    if (!version || version.storedFileId !== resource.resourceId) return null;
    return { resourceId: resource.resourceId, sourceId: resource.sourceId, artifactId: artifact.id, artifactVersionId: version.id };
  }
  /** Resolve a UI locator only. This is neither a source read nor an execution grant;
   * the frozen run and current authority must still be checked for every use. */
  resolveContextSource(principal: ResearchAgentPrincipal, resourceId: string, sourceId: string): { source: SourceVersion; libraryId: string | null } {
    identifier(resourceId); identifier(sourceId);
    return this.persistence.runInTransaction(() => {
      const account = this.persistence.repositories.accounts.findById(principal.accountId);
      if (!account || account.state !== "active" || account.authRevision !== principal.authRevision) fail("not_found_or_forbidden");
      const device = this.deviceReader?.(principal.accountId, resourceId, sourceId);
      if (device) return device;
      const resource = this.workspace.resolveResources(principal.accountId, [resourceId])[0];
      if (!resource) fail("not_found_or_forbidden");
      if (resource.sourceId !== sourceId) fail("source_changed");
      if (resource.mediaType !== "application/pdf") fail("capability_unavailable");
      if (resource.libraryId !== null) {
        const shared = this.currentSource(principal, resourceId, resource);
        if (!shared) fail("not_found_or_forbidden");
        return shared;
      }
      const source = this.accountSource(principal, resource);
      if (!source) fail("capability_unavailable");
      return { source, libraryId: null };
    });
  }
  /** Titles of resources the account can open; others are left out. A label for the model, not an authorization. */
  resourceTitles(principal: ResearchAgentPrincipal, resourceIds: readonly string[]): Map<string, string> {
    if (!resourceIds.length) return new Map();
    for (const id of resourceIds) identifier(id);
    return new Map(this.workspace.resolveResources(principal.accountId, [...new Set(resourceIds)]).map(resource => [resource.resourceId, resource.title]));
  }
  /** Direct collection membership for a verified account-owned Reader locator. */
  requireReaderAccountProject(principal: ResearchAgentPrincipal, source: SourceVersion, projectId: string | null): void {
    if (projectId === null) fail("context_unavailable");
    const current = this.collection(principal, projectId);
    if (!current) fail("not_found_or_forbidden");
    if (!current.items.some(item => item.resourceId === source.resourceId)) fail("tool_not_allowed");
  }
  authorizeReaderPageForPrincipal(principal: ResearchAgentPrincipal, run: AgentRunState,
    requested?: { source: SourceVersion; physicalPage: number }): { source: SourceVersion; physicalPage: number; libraryId: string | null } {
    this.actor(principal, run);
    const { scope, workspace: { reader, navigation } } = run.envelope;
    // The open page belongs to the context of an automatic or selection turn as well as an explicit page turn.
    const automatic = run.envelope.registryVersion === AUTOMATIC_REGISTRY && (scope.kind === "auto" || scope.kind === "reader_selection");
    if (scope.kind !== "reader_page" && scope.kind !== "auto" && scope.kind !== "reader_selection") fail("tool_not_allowed");
    if (!reader) fail("context_unavailable");
    if (requested && (!sameResearchSource(reader.source, requested.source) || reader.physicalPage !== requested.physicalPage)) fail("tool_not_allowed");
    const current = this.resolveContextSource(principal, reader.source.resourceId, reader.source.sourceId);
    if (!sameResearchSource(current.source, reader.source) || navigation.libraryId !== current.libraryId) fail("source_changed");
    if (current.libraryId === null) {
      if (automatic) fail("tool_not_allowed");
      this.requireReaderAccountProject(principal, current.source, navigation.projectId ?? navigation.collectionId);
    }
    return { ...current, physicalPage: reader.physicalPage };
  }
  /** One project-selection rule for search, listing and account-owned reads. */
  private projectFor(run: AgentRunState, requested?: string, wholeLibrary = false): string | null {
    const scope = run.envelope.scope, navigation = run.envelope.workspace.navigation;
    if (openAutomatic(run)) {
      // The open collection is where the researcher is, not a boundary: the turn may name another of the account's own collections or ask
      // for the whole Library (Owner, 17 November 2026). An explicit project scope stays a boundary.
      if (requested !== undefined) { if (wholeLibrary) fail("invalid_input"); return requested; }
      return wholeLibrary ? null : navigation.projectId ?? navigation.collectionId ?? navigation.researchProjectId ?? null;
    }
    if (wholeLibrary && scope.kind === "project") fail("tool_not_allowed");
    const frozenProject = scope.kind === "project" ? scope.projectId : null;
    if (requested === undefined) return frozenProject;
    if (frozenProject !== null && requested !== frozenProject) fail("tool_not_allowed");
    if (frozenProject === null && !(scope.kind === "auto" && run.envelope.referents.some(r => r.kind === "project" && r.id === requested))) fail("tool_not_allowed");
    return requested;
  }
  private collection(context: ResearchAgentPrincipal, projectId: string) {
    identifier(projectId);
    const collection = this.workspace.getCollection(context.accountId, projectId);
    if (!collection || collection.archivedAt !== null) return null;
    const items = this.workspace.listCollectionItems(context.accountId, projectId, null, RESEARCH_PROJECT_LIMITS.collectionItems + 1);
    if (items.length > RESEARCH_PROJECT_LIMITS.collectionItems) fail("budget_exhausted");
    return { collection, items };
  }
  hasCollection(account: string, id: string) {
    // An archived collection must still route through collection authorization.
    return !!this.workspace.getCollection(account, id);
  }
  isWritingProject(run: AgentRunState, projectId: string) {
    const { scope, workspace: { navigation } } = run.envelope;
    if (scope.kind === "project") return scope.projectId === projectId && navigation.researchProjectId === projectId;
    if (!openAutomatic(run) || !this.database) return false;
    if (navigation.researchProjectId === projectId) return true;
    if (this.hasCollection(run.envelope.accountId, projectId)) return false;
    return !!this.database.prepare("SELECT 1 FROM research_projects WHERE account_id=? AND id=? AND archived_at IS NULL AND status<>'archived'")
      .get(run.envelope.accountId, projectId);
  }
  private projectItems(context: ResearchAgentPrincipal, run: AgentRunState, projectId: string) {
    if (this.isWritingProject(run, projectId)) {
      if (!this.database) fail("tool_not_allowed");
      const project = this.database.prepare<[string, string], { revision: number }>(`SELECT revision FROM research_projects
        WHERE account_id=? AND id=? AND archived_at IS NULL AND status<>'archived'`).get(context.accountId, projectId);
      if (!project) fail("not_found_or_forbidden");
      const items = projectHoldings(this.database, context.accountId, projectId);
      const versions = new Set(items.map(item => JSON.stringify([item.libraryId, item.resourceId, item.sourceId])));
      return { revision: project.revision, items, sourceFilters:items, matches: (resource: WorkspaceResource) =>
        versions.has(JSON.stringify([resource.libraryId, resource.resourceId, resource.sourceId])) };
    }
    const current = this.collection(context, projectId) ?? fail("not_found_or_forbidden");
    return { revision: current.collection.revision, items: current.items, sourceFilters:undefined, matches: () => true };
  }
  writingHoldings(context: CoreExecutionContext, run: AgentRunState, projectId: string) {
    this.actor({ accountId: context.authenticatedAccountId, authRevision: context.authRevision }, run);
    if (!this.database || !this.isWritingProject(run, projectId)) fail("tool_not_allowed");
    return projectHoldings(this.database, context.authenticatedAccountId, projectId);
  }
  collectionResourceIds(context: CoreExecutionContext, run: AgentRunState, requested: { projectId?: string }): string[] {
    const principal = { accountId: context.authenticatedAccountId, authRevision: context.authRevision };
    this.actor(principal, run);
    if (isStrictEvidenceScope(run.envelope.scope)) fail("tool_not_allowed");
    const project = this.projectFor(run, requested.projectId) ?? fail("context_unavailable");
    const { items } = this.projectItems(principal, run, project);
    return [...new Set(items.map(item => item.resourceId))].sort(cmp);
  }
  private project(context: ResearchAgentPrincipal, run: AgentRunState, projectId: string): { sources: { source: SourceVersion; libraryId: string }[]; accountSources: SourceVersion[]; revision: number; unsupported: number } {
    const { revision, items, matches } = this.projectItems(context, run, projectId);
    // Resolve only this account's own collection entries, before asking the index to rank.
    const resources = this.workspace.resolveResources(context.accountId, items.map(item => item.resourceId));
    const result: { source: SourceVersion; libraryId: string }[] = [];
    let unsupported = 0;
    const accountSources: SourceVersion[] = [];
    for (const resource of resources) {
      if (!matches(resource)) continue;
      if (resource.libraryId === null) {
        const source = this.accountSource(context,resource);
        if (source) accountSources.push(source); else unsupported++;
        continue;
      }
      const source = this.currentSource(context, resource.resourceId, resource);
      if (source) result.push(source);
    }
    return { sources: result, accountSources, revision, unsupported };
  }
  resolveSearch(context: CoreExecutionContext, run: AgentRunState, input: ResearchSearchFilters = {}): ResearchSearchScopes {
    if (context.signal.aborted) fail("cancelled");
    if (context.runId !== run.envelope.runId) fail("not_found_or_forbidden");
    return this.resolveForPrincipal({accountId: context.authenticatedAccountId, authRevision: context.authRevision}, run, input);
  }
  /** A missing navigation Library permits only host-verified cached holdings.
   * A selection never authorizes a full-document keyword search. */
  workstationSearch(context:CoreExecutionContext,run:AgentRunState,input:ResearchSearchFilters,external:boolean,
    prior?:SourceVersion & {libraryId:string}): (Pick<DevicePassageRequest,"libraryId"|"resourceIds"|"sourceFilters"|"cacheOnly"> & {omittedSelections?:boolean}) | null {
    if (context.signal.aborted) fail("cancelled");
    if (context.runId!==run.envelope.runId) fail("not_found_or_forbidden");
    const principal={accountId:context.authenticatedAccountId,authRevision:context.authRevision};
    this.actor(principal,run);
    const {scope,workspace:{navigation}}=run.envelope;
    const documentId=input.source?.resourceId ?? input.documentId;
    const restricted = (resourceIds:string[], sourceFilters?:DeviceSourceFilter[]) => {
      if (documentId && !resourceIds.includes(documentId)) fail("tool_not_allowed");
      if (documentId && sourceFilters && !sourceFilters.some(filter =>
        filter.resourceId===documentId && (!input.libraryId || !filter.libraryId || input.libraryId===filter.libraryId) &&
        (!input.source || (input.source.sourceId===filter.sourceId &&
          (!filter.artifactId || filter.artifactId===input.source.artifactId) &&
          (!filter.artifactVersionId || filter.artifactVersionId===input.source.artifactVersionId))))) fail("tool_not_allowed");
      return {libraryId:input.libraryId??null,resourceIds,...(sourceFilters && {sourceFilters})};
    };
    if (scope.kind==="objects") {
      if (input.projectId!==undefined || input.wholeLibrary) fail("tool_not_allowed");
      const refs=scope.objectIds.map(id=>run.envelope.referents.find(ref=>ref.id===id));
      if (refs.some(ref=>!ref)) fail("context_unavailable");
      const targets=refs.flatMap(ref=>ref?.kind==="source"?[ref.source]:[]);
      // Device FTS searches whole editions. Never send selection-only editions as candidates.
      if (!targets.length || refs.some(ref=>ref?.kind!=="source" && ref?.kind!=="selection")) return null;
      if (documentId && !targets.some(s=>s.resourceId===documentId) && refs.some(ref=>
          ref?.kind==="selection" && ref.selection.source.resourceId===documentId)) return null;
      const omittedSelections=!documentId && refs.some(ref=>ref?.kind==="selection" &&
        !targets.some(s=>sameResearchSource(s,ref.selection.source)));
      return {...restricted(targets.map(s=>s.resourceId),targets),...(omittedSelections && {omittedSelections:true})};
    }
    if (scope.kind!=="auto" && scope.kind!=="library" && scope.kind!=="project") return null;
    const projectId=documentId && openAutomatic(run) ? null : this.projectFor(run,input.projectId,input.wholeLibrary===true);
    if (projectId!==null) {
      if (external && !selectedProjectTarget(run,projectId)) fail("tool_not_allowed");
      const {items,sourceFilters}=this.projectItems(principal,run,projectId);
      return restricted(items.map(item=>item.resourceId),sourceFilters?.filter(s=>!input.libraryId || input.libraryId===s.libraryId));
    }
    if (prior && prior.resourceId===documentId && openAutomatic(run) && navigation.libraryId && navigation.libraryId!==prior.libraryId) {
      const {libraryId,...source}=prior;
      if (input.libraryId && input.libraryId!==libraryId) fail("tool_not_allowed");
      if (input.source && !sameResearchSource(input.source,source)) fail("source_changed");
      this.deviceSourceScope(principal,run,source,libraryId);
      return {libraryId,resourceIds:[source.resourceId],sourceFilters:[source]};
    }
    const libraryId=scope.kind==="library" ? scope.libraryId : operationLibrary(scope,run.envelope.workspace) ?? navigation.libraryId;
    if (!libraryId && run.envelope.workspace.reader && input.wholeLibrary) fail("context_unavailable");
    if (input.libraryId && libraryId && input.libraryId!==libraryId) fail("tool_not_allowed");
    if (!libraryId && !openAutomatic(run)) return null;
    return {libraryId:libraryId??input.libraryId??null,...(!libraryId && {cacheOnly:true})};
  }
  /** Pure authorization for human confirmation: no execution context or lease is fabricated. */
  resolveForPrincipal(context: ResearchAgentPrincipal, run: AgentRunState, input: ResearchSearchFilters = {}): ResearchSearchScopes {
    this.actor(context, run);
    const scope = run.envelope.scope, navigation = run.envelope.workspace.navigation;
    if (isStrictEvidenceScope(scope) || scope.kind === "reader_selection") fail("tool_not_allowed");
    if (!input || typeof input !== "object" || Array.isArray(input) || ![Object.prototype,null].includes(Object.getPrototypeOf(input) as object|null) ||
      Reflect.ownKeys(input).some(k => typeof k !== "string" || !["libraryId", "projectId", "source", "documentId", "wholeLibrary"].includes(k) || !("value" in Object.getOwnPropertyDescriptor(input,k)!))) fail("invalid_input");
    if (input.libraryId !== undefined) identifier(input.libraryId);
    if (input.projectId !== undefined) identifier(input.projectId);
    if (input.wholeLibrary !== undefined && typeof input.wholeLibrary !== "boolean") fail("invalid_input");
    if (input.source !== undefined || input.documentId !== undefined) {
      if ([input.source, input.documentId, input.projectId, input.wholeLibrary].filter(item => item !== undefined).length > 1) fail("invalid_input");
      return this.documentScope(context, run, input.source ?? this.documentSource(context, input.documentId!), input.libraryId);
    }
    if (scope.kind === "objects") {
      if (input.projectId !== undefined) fail("tool_not_allowed");
      const refs = scope.objectIds.map(objectId => run.envelope.referents.find(item => item.id === objectId));
      if (refs.some(item => item === undefined)) fail("context_unavailable");
      const byLibrary = new Map<string, ResearchSearchScope>();
      for (const ref of refs) {
        if (!ref || (ref.kind !== "source" && ref.kind !== "selection")) fail("capability_unavailable");
        const expected = ref.kind === "source" ? ref.source : ref.selection.source;
        const current = this.currentSource(context, expected.resourceId);
        if (!current) fail("not_found_or_forbidden");
        if (!sameResearchSource(expected, current.source)) fail("source_changed");
        if (input.libraryId !== undefined && input.libraryId !== current.libraryId) continue;
        let group = byLibrary.get(current.libraryId);
        if (!group) {
          group = { libraryId: current.libraryId, projectId: null, collectionRevision: null, sources: [], wholeSources: [], selections: [] };
          byLibrary.set(current.libraryId, group);
        }
        if (!group.sources!.some(s => sameResearchSource(s, expected))) group.sources!.push(expected);
        if (ref.kind === "source") {
          if (!group.wholeSources!.some(s => sameResearchSource(s, expected))) group.wholeSources!.push(expected);
        } else group.selections.push(ref.selection);
      }
      if (input.libraryId !== undefined) this.member(context, input.libraryId);
      if (!byLibrary.size && input.libraryId !== undefined) fail("tool_not_allowed");
      return { scopes: [...byLibrary.values()], accountSources: [], unsupportedAccountResources: 0 };
    }
    if (run.envelope.registryVersion === AUTOMATIC_REGISTRY && input.projectId !== undefined) fail("tool_not_allowed");
    const projectId = this.projectFor(run, input.projectId, input.wholeLibrary === true);
    if (projectId !== null) {
      const project = this.project(context, run, projectId), groups = new Map<string, ResearchSearchScope>();
      if (input.libraryId !== undefined) this.member(context, input.libraryId);
      for (const current of project.sources) {
        if (input.libraryId !== undefined && input.libraryId !== current.libraryId) continue;
        let group = groups.get(current.libraryId);
        if (!group) {
          group = { libraryId: current.libraryId, projectId, collectionRevision: project.revision, sources: [], wholeSources: [], selections: [] };
          groups.set(current.libraryId, group);
        }
        group.sources!.push(current.source); group.wholeSources!.push(current.source);
      }
      if (groups.size > RESEARCH_PROJECT_LIMITS.libraries) fail("budget_exhausted");
      return { scopes: [...groups.values()], accountSources: input.libraryId === undefined ? project.accountSources : [],
        unsupportedAccountResources: input.libraryId === undefined ? project.unsupported : 0 };
    }
    const frozenLibrary = scope.kind === "library" ? scope.libraryId : operationLibrary(scope,run.envelope.workspace) ?? navigation.libraryId;
    if (!frozenLibrary && scope.kind==="auto" && run.envelope.workspace.reader && input.wholeLibrary) fail("context_unavailable");
    // Outside any Library page an automatic turn searches the shared Library (ADR-022), for example from a collection in 我的研究.
    const libraryId = input.libraryId ?? frozenLibrary ?? (openAutomatic(run) ? this.persistence.repositories.libraries.findDefault()?.id : undefined);
    if (libraryId === null || libraryId === undefined) fail("context_unavailable");
    if (frozenLibrary !== null && libraryId !== frozenLibrary) fail("tool_not_allowed");
    this.member(context, libraryId);
    return { scopes: [{ libraryId, projectId: null, collectionRevision: null, sources: null, wholeSources: null, selections: [] }], accountSources: [], unsupportedAccountResources: 0 };
  }
  /** A document's current identity from its id alone, so a model that knows only the id does not have to supply the rest. */
  private documentSource(context: ResearchAgentPrincipal, resourceId: string): SourceVersion {
    identifier(resourceId);
    const resource = this.workspace.resolveResources(context.accountId, [resourceId])[0];
    const source = !resource ? null : resource.libraryId === null ? this.accountSource(context, resource) : this.currentSource(context, resourceId, resource)?.source;
    if (!source) fail("not_found_or_forbidden");
    return source;
  }
  /** One document, within what this run may read: a Library holding, or an account-owned PDF in one of the account's collections. */
  private documentScope(context: ResearchAgentPrincipal, run: AgentRunState, source: SourceVersion, libraryId?: string): ResearchSearchScopes {
    if (!source || typeof source !== "object" || Array.isArray(source)) fail("invalid_input");
    for (const value of [source.resourceId, source.sourceId, source.artifactId, source.artifactVersionId]) identifier(value);
    if (this.isAccountOwnedResource(context, source.resourceId)) {
      if (libraryId !== undefined) fail("invalid_input");
      this.authorizeAccountProjectSourceForPrincipal(context, run, source);
      return { scopes: [], accountSources: [source], unsupportedAccountResources: 0 };
    }
    const authorized = this.authorizeSourceForPrincipal(context, run, source, libraryId);
    return { scopes: [sourceSearchScope(run,source,authorized)], accountSources: [], unsupportedAccountResources: 0 };
  }
  /** Direct project items in stable resource-ID order. Library sources carry their
   * actual holding; account-owned PDFs carry their actual private-record artifact.
   * Discovery only: no read, receipt, OCR execution or lease is produced here. */
  listProjectSourcesForPrincipal(context: ResearchAgentPrincipal, run: AgentRunState,
    input: { projectId?: string; afterResourceId?: string; limit?: number } = {}): ResearchProjectSourceList {
    this.actor(context, run);
    if (isStrictEvidenceScope(run.envelope.scope)) fail("tool_not_allowed");
    if (input.afterResourceId !== undefined) identifier(input.afterResourceId);
    const limit = input.limit ?? RESEARCH_PROJECT_LIMITS.listedSources;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > RESEARCH_PROJECT_LIMITS.listedSources) fail("invalid_input");
    if (input.projectId !== undefined) identifier(input.projectId);
    const projectId = this.projectFor(run, input.projectId);
    if (projectId === null) fail("context_unavailable");
    const current = this.projectItems(context, run, projectId);
    const ids = [...new Set(current.items.map(item => item.resourceId))].sort(cmp)
      .filter(id => input.afterResourceId === undefined || cmp(id, input.afterResourceId) > 0);
    const page = ids.slice(0, limit), resources = new Map(this.workspace.resolveResources(context.accountId, page).filter(current.matches).map(r => [r.resourceId, r]));
    const sources: ResearchProjectSourceEntry[] = [];
    for (const id of page) {
      const resource = resources.get(id);
      if (!resource) continue;
      if (resource.mediaType !== "application/pdf") { sources.push({ ownership: "unsupported", resourceId: id, reason: "not_pdf" }); continue; }
      if (resource.libraryId === null) {
        const source = this.accountSource(context, resource);
        sources.push(source ? { ownership: "account", libraryId: null, source, ...boundedTitle(resource.title) }
          : { ownership: "unsupported", resourceId: id, reason: "no_private_record" });
        continue;
      }
      const shared = this.deviceReader?.(context.accountId,id,resource.sourceId) ?? this.currentSource(context, id, resource);
      sources.push(shared ? { ownership: "library", libraryId: shared.libraryId, source: shared.source, ...boundedTitle(resource.title) }
        : { ownership: "unsupported", resourceId: id, reason: "unavailable" });
    }
    return { projectId, collectionRevision: current.revision, sources, omittedUnavailable: page.length - resources.size,
      hasMore: ids.length > limit, nextAfterResourceId: ids.length > limit ? page.at(-1)! : null };
  }
  /** Read authority for one account-owned PDF in a project this run may address.
   * It checks the frozen project (or an Auto run's frozen project referents),
   * direct membership, actual account ownership and the current private-record
   * artifact/version and source. The caller supplies the run transaction and lease;
   * this never promotes a private file into a shared Library or index. */
  authorizeAccountProjectSourceForPrincipal(context: ResearchAgentPrincipal, run: AgentRunState, source: SourceVersion): { projectId: string; collectionRevision: number } {
    this.actor(context, run);
    for (const value of [source.resourceId, source.sourceId, source.artifactId, source.artifactVersionId]) identifier(value);
    const { scope } = run.envelope, frozen = this.projectFor(run), automatic = openAutomatic(run);
    if (scope.kind === "project" && run.envelope.workspace.navigation.researchProjectId) fail("tool_not_allowed");
    // An automatic turn may read the account's own PDF through any of the account's collections that hold it (amended ADR-066).
    const candidates = automatic ? [...new Set([...(frozen === null ? [] : [frozen]), ...this.workspace.listResourceCollections(context.accountId, source.resourceId)])]
      : frozen !== null ? [frozen] : scope.kind === "auto" ? [...new Set(run.envelope.referents.filter(r => r.kind === "project").map(r => r.id))] : [];
    if (!candidates.length) return fail("tool_not_allowed");
    let granted: { projectId: string; collectionRevision: number } | null = null;
    for (const projectId of candidates) {
      const current = this.collection(context, projectId);
      if (!current) { if (frozen !== null && !automatic) return fail("not_found_or_forbidden"); continue; }
      if (current.items.some(item => item.resourceId === source.resourceId)) { granted = { projectId, collectionRevision: current.collection.revision }; break; }
    }
    if (!granted) return fail("tool_not_allowed");
    const resource = this.workspace.resolveResources(context.accountId, [source.resourceId])[0];
    if (!resource) return fail("not_found_or_forbidden");
    if (resource.libraryId !== null) return fail("tool_not_allowed");
    if (resource.mediaType !== "application/pdf") return fail("capability_unavailable");
    if (resource.sourceId !== source.sourceId) return fail("source_changed");
    const actual = this.accountSource(context, resource);
    if (!actual) return fail("capability_unavailable");
    if (!sameResearchSource(actual, source)) return fail("source_changed");
    return granted;
  }
  authorizeAccountProjectSource(context: CoreExecutionContext, run: AgentRunState, source: SourceVersion): { projectId: string; collectionRevision: number } {
    if (context.signal.aborted) fail("cancelled");
    if (context.runId !== run.envelope.runId) fail("not_found_or_forbidden");
    return this.authorizeAccountProjectSourceForPrincipal({ accountId: context.authenticatedAccountId, authRevision: context.authRevision }, run, source);
  }
  listProjectSources(context: CoreExecutionContext, run: AgentRunState, input: { projectId?: string; afterResourceId?: string; limit?: number } = {}): ResearchProjectSourceList {
    if (context.signal.aborted) fail("cancelled");
    if (context.runId !== run.envelope.runId) fail("not_found_or_forbidden");
    return this.listProjectSourcesForPrincipal({ accountId: context.authenticatedAccountId, authRevision: context.authRevision }, run, input);
  }
  /** Ownership routing only; callers still authorize the exact source. */
  isAccountOwnedResource(context: ResearchAgentPrincipal, resourceId: string): boolean {
    identifier(resourceId);
    const resource = this.workspace.resolveResources(context.accountId, [resourceId])[0];
    return resource !== undefined && resource.libraryId === null;
  }

  authorizeSource(context: CoreExecutionContext, run: AgentRunState, source: SourceVersion, libraryId?: string): { libraryId: string; projectId: string | null; collectionRevision: number | null } {
    if (context.signal.aborted) fail("cancelled");
    if (context.runId !== run.envelope.runId) fail("not_found_or_forbidden");
    return this.authorizeSourceForPrincipal({accountId: context.authenticatedAccountId, authRevision: context.authRevision}, run, source, libraryId);
  }
  /** The host still verifies the exact edition. Only a local model may follow
   * a newly discovered private collection or writing project across Libraries. */
  private crossLibraryGrant(context:ResearchAgentPrincipal,run:AgentRunState,source:SourceVersion,libraryId:string) {
    if (!openAutomatic(run)) return null;
    const {navigation}=run.envelope.workspace;
    const local=this.localModel?.(run)===true;
    const writing=navigation.researchProjectId;
    if (this.database && writing && projectHoldingId(this.database,context.accountId,writing,{...source,libraryId}))
      return {libraryId,projectId:writing,collectionRevision:null};
    if (local && this.database) {
      const projectId=projectForHolding(this.database,context.accountId,{...source,libraryId});
      if (projectId) return {libraryId,projectId,collectionRevision:null};
    }
    const collections=this.workspace.listResourceCollections(context.accountId,source.resourceId);
    for (const projectId of collections) {
      if (!local && projectId!==navigation.collectionId && projectId!==navigation.projectId) continue;
      const collection=this.workspace.getCollection(context.accountId,projectId);
      if (collection && collection.archivedAt===null) return {libraryId,projectId,collectionRevision:collection.revision};
    }
    return null;
  }
  /** The host authorizes the holding. The local run still limits which of those holdings it may use. */
  /** An earlier list of a whole Library may be used again while the same Library, or none, is open. */
  libraryListingScope(context: ResearchAgentPrincipal, run: AgentRunState, libraryId: string | null) {
    this.actor(context, run);
    const open = operationLibrary(run.envelope.scope, run.envelope.workspace);
    if (open ? open !== libraryId : !openAutomatic(run)) fail("tool_not_allowed");
  }
  deviceSourceScope(context: ResearchAgentPrincipal, run: AgentRunState, source: SourceVersion, libraryId: string) {
    this.actor(context, run);
    const { scope, workspace: { navigation, reader } } = run.envelope;
    const wholeLibrary = { libraryId, projectId: null, collectionRevision: null };
    switch (scope.kind) {
      case "auto":
        if ((navigation.libraryId ?? navigation.operationLibraryId) && libraryId !== operationLibrary(scope,run.envelope.workspace)) {
          return this.crossLibraryGrant(context,run,source,libraryId) ?? fail("tool_not_allowed");
        }
        if (!openAutomatic(run) && navigation.libraryId === null) return fail("tool_not_allowed");
        return wholeLibrary;
      case "library":
        if (scope.libraryId === libraryId) return wholeLibrary;
        break;
      case "objects":
        if (run.envelope.referents.some(ref => scope.objectIds.includes(ref.id) &&
          ((ref.kind === "source" && sameResearchSource(ref.source, source)) ||
           (ref.kind === "selection" && sameResearchSource(ref.selection.source, source))))) return wholeLibrary;
        break;
      case "project": {
        if (navigation.researchProjectId) {
          if (navigation.researchProjectId !== scope.projectId || !this.database || !projectHoldingId(this.database, context.accountId, scope.projectId, { ...source, libraryId })) fail("tool_not_allowed");
          return { libraryId, projectId: scope.projectId, collectionRevision: null };
        }
        const project = this.collection(context, scope.projectId);
        if (project?.items.some(item => item.resourceId === source.resourceId))
          return { libraryId, projectId: scope.projectId, collectionRevision: project.collection.revision };
        break;
      }
      case "reader_page":
        if (run.envelope.desktopOcrCatalogue && navigation.libraryId === libraryId && reader && sameResearchSource(reader.source, source)) return wholeLibrary;
    }
    return fail("tool_not_allowed");
  }
  authorizeSourceForPrincipal(context: ResearchAgentPrincipal, run: AgentRunState, source: SourceVersion, libraryId?: string): { libraryId: string; projectId: string | null; collectionRevision: number | null } {
    this.actor(context, run);
    if (isStrictEvidenceScope(run.envelope.scope)) fail("tool_not_allowed");
    const verified = this.deviceReader?.(context.accountId,source.resourceId,source.sourceId);
    if (verified) {
      if (!sameResearchSource(verified.source, source)) fail("source_changed");
      if (libraryId !== undefined && verified.libraryId !== libraryId) fail("not_found_or_forbidden");
      return this.deviceSourceScope(context,run,source,verified.libraryId);
    }
    const current = this.currentSource(context, source.resourceId);
    if (!current) fail("not_found_or_forbidden");
    if (!sameResearchSource(current.source, source)) fail("source_changed");
    if (libraryId !== undefined && libraryId !== current.libraryId) fail("not_found_or_forbidden");
    // Auto may explicitly revisit a server-frozen historical project. This exact
    // source grant is rechecked on every read; it does not widen Library search.
    const { scope: explicit,workspace:{navigation} } = run.envelope;
    if (explicit.kind === "auto" && navigation.projectId === null && navigation.collectionId === null && navigation.libraryId !== current.libraryId) {
      for (const ref of run.envelope.referents) {
        if (ref.kind !== "project") continue;
        const project = this.collection(context,ref.id);
        if (project?.items.some(item => item.resourceId === source.resourceId))
          return {libraryId:current.libraryId,projectId:ref.id,collectionRevision:project.collection.revision};
      }
    }
    const resolved = this.resolveForPrincipal(context, run, libraryId === undefined ? {} : { libraryId });
    const holds = (s: ResearchSearchScope) => s.libraryId === current.libraryId && (s.sources === null || s.sources.some(candidate => sameResearchSource(candidate, source)));
    let scope = resolved.scopes.find(holds);
    // Outside the open collection an automatic turn still reads any holding of the Library the researcher may read.
    if (!scope && openAutomatic(run)) scope = this.resolveForPrincipal(context, run, { libraryId: current.libraryId, wholeLibrary: true }).scopes.find(holds);
    if (!scope) fail("tool_not_allowed");
    return { libraryId: current.libraryId, projectId: scope.projectId, collectionRevision: scope.collectionRevision };
  }
  /** The account's own collections, newest first, so an automatic turn can find one by name. */
  listCollectionsForPrincipal(context: ResearchAgentPrincipal, run: AgentRunState, onlyOpen = false): { collections: ResearchCollectionEntry[]; hasMore: boolean } {
    this.actor(context, run);
    if (!openAutomatic(run)) fail("tool_not_allowed");
    const navigation = run.envelope.workspace.navigation, open = navigation.projectId ?? navigation.collectionId;
    const all = this.workspace.listCollections(context.accountId).filter(collection => collection.archivedAt === null && (!onlyOpen || collection.id === open));
    const collections = all.slice(0, RESEARCH_PROJECT_LIMITS.listedCollections).map(collection => {
      const { title, titleTruncated } = boundedTitle(collection.name);
      return { projectId: collection.id, name: title, nameTruncated: titleTruncated, parentId: collection.parentId, documents: collection.itemCount, open: collection.id === open };
    });
    return { collections, hasMore: all.length > collections.length };
  }
  listCollections(context: CoreExecutionContext, run: AgentRunState, onlyOpen = false): { collections: ResearchCollectionEntry[]; hasMore: boolean } {
    if (context.signal.aborted) fail("cancelled");
    if (context.runId !== run.envelope.runId) fail("not_found_or_forbidden");
    return this.listCollectionsForPrincipal({ accountId: context.authenticatedAccountId, authRevision: context.authRevision }, run, onlyOpen);
  }
}
