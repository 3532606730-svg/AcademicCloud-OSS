import { cataloguingDetailsTool } from "./cataloguing-details-tool.js";
import { catalogueChangesTool, type CatalogueHistoryReader } from "./catalogue-changes-tool.js";
import { attachedFileTool } from "./attachment.js";
import { workstationInfo } from "./workstation-info.js";
import { withWordFontCheck, type DeviceFontCheck } from "./word-fonts.js";
import { investigationMode, modelTools, researchToolLoader } from "./device-tool-selection.js";
import { SharedProjects } from "../shared-projects/service.js";
import { SharedPageAnnotations } from "../shared-projects/page-annotations.js";
import { SharedProjectTasks } from "../shared-projects/tasks.js";
import { namedTaskTool, verifyNamedTask, type NamedTaskLookup } from "./named-task-tool.js";
import { namedDiscussionTool, verifyDiscussion, type DiscussionLookup } from "./named-discussion-tool.js";
import type { AiAgentEgressPort } from "../ai-gateway/agent-ports.js";
import type { ServerAiCredentialVault } from "../ai-gateway/credential-vault.js";
import type { AiExecutionRepository } from "../ai-gateway/execution-model.js";
import { investigationTool } from "./investigation.js";
import { EXTERNAL_ONLY_INSTRUCTION, RESEARCH_AGENT_INSTRUCTION, RESEARCH_TOOLS_REGISTRY } from "./research-instructions.js";
export { EXTERNAL_ONLY_INSTRUCTION, RESEARCH_AGENT_INSTRUCTION, RESEARCH_TOOLS_REGISTRY };
import type { AiAgentTransport } from "../ai-gateway/https-transport.js";
import type { AiGatewayRepository } from "../ai-gateway/model.js";
import type { AiOperationAdmission } from "../ai-gateway/operation-admission.js";
import type { AiProbeSettingsView } from "../ai-gateway/probe-contracts.js";
import type { AiProbeRepository } from "../ai-gateway/probe-model.js";
import type { DesktopOcrRetention } from "../local-ocr/desktop-retention.js";
import type { LocalOcrService } from "../local-ocr/service.js";
import type { CanonicalMetadataService } from "../metadata/metadata-service.js";
import type { LibraryService } from "../library/library-service.js";
import type { LibraryResourceRelationService } from "../library/resource-relations.js";
import type { SqliteModelProviderRepository } from "../model-providers/repository.js";
import type { Persistence } from "../persistence/contracts.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { SqliteDocumentTextRepository } from "../persistence/sqlite/document-text-repository.js";
import type { DocumentSearchService } from "../retrieval/document-search-service.js";
import type { WorkspaceRepository } from "../workspace/model.js";
import { ResearchDraftStore } from "./drafts.js";
import { ResearchIndexedReader } from "./indexed-reader.js";
import { ResearchModelStepRepository } from "./model-step-repository.js";
import { ResearchNativeContinuityStore } from "./native-continuity.js";
import { ResearchAgentOperations } from "./operations.js";
import { createResearchOperationTools, createResearchWorkspaceWriteTools, PROPOSAL_PAUSE_NOTE } from "./operations-tools.js";
import { ResearchProjectScope, ResearchProjectScopeError } from "./project-scope.js";
import { ResearchProviderService, type ResearchProviderServicePorts } from "./provider-service.js";
import { createResearchReadTools, ResearchReadEvidence, ResearchReadToolError } from "./read-tools.js";
import { ResearchServingCodecs, type QualifiedResearchAccountingRule, type QualifiedResearchCodecPolicy } from "./serving-codecs.js";
import { ResearchSourceReader } from "./source-reader.js";
import { ResearchRunDispatcher, type ResearchRunExecutor } from "./run-executor.js";
import { ResearchModelReasoning } from "./model-reasoning.js";
import { ResearchSessionService } from "./session-service.js";
import { ResearchAgentStore, ResearchAgentStoreError, type ResearchAgentPrincipal } from "./store.js";
import { advertisedResearchTools, EXTERNAL_ONLY_INSTRUCTION_ID, NO_DOCUMENT_INSTRUCTION_ID, ResearchToolError, ResearchToolRegistry, SCOPED_TOOLS_INSTRUCTION_ID } from "./tool-registry.js";
import { validWordPosition, verifySharedWord, type VerifiedDraft } from "./word-location.js";
import { readSharedReview } from "./shared-review.js";
import { ResearchWorkspaceFreezer } from "./workspace-freeze.js";
import type { ResearchExecutorCore } from "./runtime/executor.js";
import { researchDialogue } from "./research-dialogue.js";
import { scopedDialogue } from "./scoped-dialogue.js";
import { createCatalogueDiscoveryTool } from "./catalogue-tool.js";
import { ResearchTransientOcr } from "./transient-ocr.js";
import { createLibraryPdfStatesTool } from "./library-state-tool.js";
import { libraryTextTools } from "./library-text-tools.js";
import { cataloguingQueueTools } from "./cataloguing-queue-tools.js";
import { RESEARCH_LIBRARY_ID_NOTE, type Json } from "./contracts.js";
import { parseBoundedToolObject } from "./tool-input.js";
import { createExternalResearchSourceTools } from "./external-source-tools.js";
import { createGlobalResearchTools } from "./global-research-tools.js";
import { createV1WorkstationOperations, createV1WorkstationTools, PDF_TRANSLATION_GUIDANCE, type V1WorkstationAgentDeps } from "./v1-workstation-tools.js";
import { createScholarlyV2Operations, createScholarlyV2Tools, SCHOLARLY_V2_TOOL_NAMES, type ScholarlyV2AgentDeps } from "./scholarly-v2-tools.js";
import { automaticProposalSource, deviceTranscriptionTool, type DeviceTranscriptionAccess } from "./device-transcription-tools.js";
import { createResearchManuscriptTools } from "./manuscript-tools.js";
import { withManuscriptPaging } from "./manuscript-window.js";
import { createScholarlyResearchTools } from "./scholarly-tools.js";
import { createCoverageAndOcrTools } from "./coverage-and-ocr-tools.js";
import type { DuplicateLookupService } from "../research/duplicate-lookup-service.js";
import type { CitationService } from "../citation/citation-service.js";
import type { ManuscriptsService } from "../manuscripts/manuscripts-service.js";
import type { ResearchProjectsService } from "../manuscripts/projects-service.js";
import type { ResearchSourcesService } from "../research-sources/service.js";
import type { ResearchInbox } from "../workspace/research-inbox.js";
import type { SavedLibraryViews } from "../workspace/saved-library-views.js";

export interface ResearchAgentCompositionOptions {
  deviceCatalogue?: import("./device-catalogue.js").DeviceCatalogueAuthority;
  deviceMcp?: import("./mcp-transport.js").DeviceMcpAuthority;
  attestsOcrCorrection?: (accountId:string,sourceId:string,page:number,revision:number)=>boolean;
  deviceReader?: import("./project-scope.js").DeviceReaderAuthority;
  devicePrivateOcr?: import("./source-reader.js").DevicePrivateOcrPort;
  taskLookup?: NamedTaskLookup;
  discussionLookup?: DiscussionLookup;
  deviceFontCheck?: DeviceFontCheck;
  deviceReview?: import("./device-shared-review.js").DeviceSharedReview;
  deviceProjectRead?: import("./manuscript-tools.js").DeviceProjectRead;
  /** Asks the Library about the documents cited in a project before its notes are judged. */
  deviceCitationRead?: import("./manuscript-tools.js").DeviceProjectRead;
  deviceCoverage?: import("./coverage-and-ocr-tools.js").DeviceCoverageAccess;
  deviceProjectLinks?: import("./project-scope.js").DeviceCollectionRead;
  deviceCollections?: import("./project-scope.js").DeviceCollectionRead;
  deviceTaskHoldings?: import("./deep-research-service.js").DeviceTaskHoldings;
  deviceLibraryScope?: (accountId: string) => string | null;
  devicePage?: import("./indexed-reader.js").WorkstationIndexedPage;
  deviceInventory?: import("./catalogue-tool.js").InventoryReader;
  deviceCatalogueSummary?: import("./catalogue-tool.js").CatalogueSummaryReader;
  deviceCataloguePage?: import("./catalogue-tool.js").CataloguePageReader;
  deviceLibraryTextStates?: import("./library-state-tool.js").LibraryTextStatesReader;
  deviceLibraryTextProcessing?: import("../retrieval/library-text-processing.js").LibraryTextProcessingPort;
  deviceCataloguingDetails?: import("./cataloguing-details-tool.js").ReadCataloguingDetails;
  deviceCataloguingHistory?: CatalogueHistoryReader;
  deviceCataloguingQueue?: import("../suggestions/cataloguing-queue.js").CataloguingQueuePort;
  deviceHoldingSearch?: import("./v1-workstation-tools.js").V1WorkstationAgentDeps["searchHoldings"];
  deviceTranscriptions?: DeviceTranscriptionAccess;
  deviceSearch?: import("./v1-workstation-tools.js").V1WorkstationAgentDeps["deviceSearch"];
  deviceRecordSearch?: import("./v1-workstation-tools.js").V1WorkstationAgentDeps["deviceRecordSearch"];
  databaseDirectory?: import("../directory/directory-provider.js").DirectoryProvider;
  deviceModel?: import("./serving-codecs.js").DeviceModelAdmission;
  deviceContext?: ResearchProviderServicePorts["deviceContext"];
  deviceBudgetApproved?: (accountId: string, profileId: string) => boolean;
  stepOutputLimit?: (accountId:string, profileId:string) => number;
  codecPolicies?: readonly QualifiedResearchCodecPolicy[];
  /** Deployment-owned endpoint accounting rules (AR2); the application passes QUALIFIED_RESEARCH_ACCOUNTING. */
  codecRules?: readonly QualifiedResearchAccountingRule[];
  egress?: AiAgentEgressPort;
  transport?: AiAgentTransport;
  /**
   * The runtime that executes claimed runs, built from this Core's own services. The application composes the AI SDK tool loop
   * (ADR-070, runtime/executor.ts); the AR0 fixture may pass an evaluation factory; absent or null, runs stay queued (ADR-066).
   */
  executor?: ((core: ResearchExecutorCore) => ResearchRunExecutor) | null;
}
export interface ResearchAgentCoreServices {
  database: SqliteDatabase;
  persistence: Persistence;
  workspace: WorkspaceRepository;
  metadata: CanonicalMetadataService;
  library: LibraryService;
  libraryTextProcessing?: import("../retrieval/library-text-processing.js").LibraryTextProcessingPort;
  cataloguingQueue?: import("../suggestions/cataloguing-queue.js").CataloguingQueuePort;
  resourceRelations?: Pick<LibraryResourceRelationService, "provenance">;
  localOcr: LocalOcrService;
  desktopRetention?: DesktopOcrRetention;
  documentSearch: DocumentSearchService;
  documentText: SqliteDocumentTextRepository;
  gateway: AiGatewayRepository;
  providers: SqliteModelProviderRepository;
  vault: ServerAiCredentialVault;
  probes: AiProbeRepository;
  probeVersions: AiProbeSettingsView["adapterVersions"];
  executions: AiExecutionRepository;
  admission: AiOperationAdmission;
  researchSources?: Pick<ResearchSourcesService, "settings" | "search" | "readDocument" | "revalidateDocument">
    & Partial<Pick<ResearchSourcesService, "catalog" | "federatedSearch" | "readPublicWebpage">>;
  projects?: Pick<ResearchProjectsService, "listProjects" | "getProject" | "resolveHolding" | "listSources" | "listEvidence" | "addLibrarySource" | "createEvidence" | "createEvidenceComparison">;
  manuscripts?: Pick<ManuscriptsService, "listManuscripts" | "getManuscript" | "updateManuscript" | "reviewLogin"> & Partial<Pick<ManuscriptsService, "getBibliography">>;
  duplicateLookup?: Pick<DuplicateLookupService, "lookupDuplicates">;
  citations?: Pick<CitationService, "generate">;
  savedLibraryViews?: Pick<SavedLibraryViews, "list" | "execute">;
  researchInbox?: Pick<ResearchInbox, "list">;
  v1Workstation?: V1WorkstationAgentDeps;
  scholarlyV2?: ScholarlyV2AgentDeps;
}
export const NO_DOCUMENT_INSTRUCTION = "You are the research assistant inside AcademicCloud. For this question the researcher chose not to use the library, "
  + "so no AcademicCloud sources or tools are available; do not claim to have checked them. Answer from your own knowledge as a well-read scholar would: "
  + "lead with the answer, explain it clearly, and say where scholarship is uncertain or debated. Reply in the language of the researcher's latest message "
  + "and quote originals in their own script. Use Markdown when it helps.";

export function createResearchAgentCore(services: ResearchAgentCoreServices, options: ResearchAgentCompositionOptions = {}) {
  const { database,persistence,workspace,metadata,localOcr } = services;
  const duplicateLookup = services.duplicateLookup;
  const deviceReader = options.deviceCatalogue
    ? (account: string, resourceId: string, sourceId: string) => options.deviceCatalogue!.source(account,resourceId,sourceId)
      ?? options.deviceReader?.(account,resourceId,sourceId) ?? null
    : options.deviceReader;
  const store = new ResearchAgentStore(database, persistence, { transientOcr: new ResearchTransientOcr(), ...(deviceReader && { deviceReader }) });
  const projectScope = new ResearchProjectScope(persistence,workspace,deviceReader,database,run=>selectedModel(run)==="device");
  const privateReader = new ResearchSourceReader(persistence,metadata,localOcr,store,projectScope,options.devicePrivateOcr);
  const indexedReader = new ResearchIndexedReader(persistence,metadata,services.documentSearch,services.documentText,projectScope,store,options.devicePage);
  const selectedModel=(run:import("./contracts.js").AgentRunState)=>{
    const binding=run.envelope.provider,account=run.envelope.accountId;
    const profile=services.gateway.findProfile(account,binding.profileId);
    if (!profile || !profile.enabled || profile.archivedAt !== null || profile.revision !== binding.profileRevision
      || profile.credentialRevision !== binding.credentialRevision || profile.modelId !== binding.model) return null;
    if (profile.execution === "member_device" && options.deviceModel?.(account,binding.profileId,profile.baseUrl,binding.model)) return "device";
    return profile.execution === "cloud" && options.deviceBudgetApproved?.(account,binding.profileId) ? "external" : null;
  };
  const researchMode = (run: import("./contracts.js").AgentRunState) => investigationMode(run.envelope, selectedModel(run));
  const mayReadDeviceSources = (run:import("./contracts.js").AgentRunState) => selectedModel(run) !== null;
  const externalDeviceModel = (run:import("./contracts.js").AgentRunState) => selectedModel(run) === "external";
  const selectedSourcesOnly = (run:import("./contracts.js").AgentRunState) => !!options.deviceCollections && externalDeviceModel(run);
  const readServices = { persistence,store,metadata,localOcr,projectScope,privateReader,indexedReader,
    ...(options.devicePage && {devicePage:options.devicePage}),
    ...(options.deviceCoverage && {deviceCoverage:options.deviceCoverage}),
    mayReadDeviceSources, externalDeviceModel,
    ...(options.deviceCatalogue && { deviceCatalogue:options.deviceCatalogue }),
    ...(options.deviceCollections && { deviceCollections:options.deviceCollections }),
    ...(options.devicePrivateOcr ? { devicePrivateOcr: options.devicePrivateOcr } : {}),
    ...(services.resourceRelations ? { provenance: services.resourceRelations } : {}),
    ...(services.desktopRetention ? { desktopRetention: services.desktopRetention } : {}) };
  const evidence = new ResearchReadEvidence(readServices);
  const toolEvidence = { revalidateReceipts: (context: import("./contracts.js").CoreExecutionContext, ids: readonly string[]) => evidence.revalidateReceiptsAsync(context, ids) };
  const revalidateReaderReceipt = evidence.revalidateReaderReceipt.bind(evidence);
  const authorizeReaderPage = (principal: ResearchAgentPrincipal, run: import("./contracts.js").AgentRunState) => {
    try {
      if (run.envelope.retainedDesktopOcrId || run.envelope.devicePageOcr) evidence.assertDesktopReaderPage(principal, run);
      else projectScope.authorizeReaderPageForPrincipal(principal, run);
    } catch (error) {
      if (error instanceof ResearchProjectScopeError || error instanceof ResearchReadToolError) throw new ResearchAgentStoreError(error.code);
      throw error;
    }
  };
  const workspaceWrite = services.projects && services.manuscripts
    ? { projects: services.projects, manuscripts: services.manuscripts, resolveSource: projectScope.resolveContextSource.bind(projectScope),
        ...(options.deviceProjectLinks && { deviceLinks: { read: options.deviceProjectLinks, permitted: mayReadDeviceSources } }) }
    : undefined;
  const v1Ops = createV1WorkstationOperations(services.v1Workstation ?? {});
  const v2Ops = createScholarlyV2Operations({...services.scholarlyV2,store},options.deviceReview);
  const operations = new ResearchAgentOperations(database,persistence,store,metadata,localOcr,projectScope,evidence,{ ...(workspaceWrite ? { workspaceWrite } : {}),
    ...(options.deviceProjectRead && {graphAccess:{read:options.deviceProjectRead,selectedModel}}),
    ...(options.devicePage?.cachedPdf && {cachedPdf:options.devicePage.cachedPdf}),
    ...(options.deviceCoverage?.report && {readDesktopOcr:options.deviceCoverage.report}),
    ...(options.deviceCatalogue && {deviceCatalogue:options.deviceCatalogue}),
    ...(options.deviceReview && {deviceReview:options.deviceReview}),
    workstationWrite: action => SCHOLARLY_V2_TOOL_NAMES.has(action) ? v2Ops : v1Ops, ...(options.deviceTranscriptions && {
      withResumeSources:async (ctx,read)=>{
        const run=store.load({accountId:ctx.authenticatedAccountId,authRevision:ctx.authRevision},ctx.runId);
        const model = selectedModel(run);
        if (model === "external" && run.envelope.scope.kind === "auto") {
          return options.deviceTranscriptions!(ctx.authenticatedAccountId,{kind:"decisions",runId:ctx.runId,
            proposalSource:automaticProposalSource(run,ctx,store.deviceReadLocator.bind(store))},read);
        }
        return model === "device" || (model === "external" && run.envelope.scope.kind === "project")
          ? options.deviceTranscriptions!(ctx.authenticatedAccountId,{kind:"decisions",runId:ctx.runId},read) : read();
      },
    }) });
  const shares=new SharedProjects(database,workspace,persistence.repositories.files);
  const pages=new SharedPageAnnotations(database,shares),tasks=new SharedProjectTasks(database,shares);
  const taskLookup:NamedTaskLookup=options.taskLookup??((account,selection)=>tasks.status(account,selection));
  const discussionLookup:DiscussionLookup = options.discussionLookup ?? ((account,s)=>pages.locate(account,s.shareId,s,s.noteId));
  const reads = createResearchReadTools(readServices, evidence, true, undefined, true, true);
  const withDeviceSources = (tool: ReturnType<typeof createResearchOperationTools>[number]) =>
    deviceTranscriptionTool(tool, options.deviceTranscriptions, ctx=>store.load({accountId:ctx.authenticatedAccountId,authRevision:ctx.authRevision},ctx.runId),
      mayReadDeviceSources, run => selectedModel(run) === "device", store.deviceReadLocator.bind(store));
  // One tool set for every turn that may read sources (Owner, 17 November 2026). Which tools a turn sees follows its scope and open page.
  const locateSource = (p: ResearchAgentPrincipal, locator: {resourceId: string; sourceId: string}) =>
    options.devicePage?.locate ? options.devicePage.locate(p.accountId, locator.resourceId, locator.sourceId)
      : Promise.resolve(projectScope.resolveContextSource(p, locator.resourceId, locator.sourceId));
  const v1Workstation = createV1WorkstationTools({ ...services.v1Workstation, ...(options.deviceSearch && {deviceSearch:options.deviceSearch}),
    ...(options.deviceRecordSearch && {deviceRecordSearch:options.deviceRecordSearch}),
    searchHoldings:options.deviceHoldingSearch ?? ((account,library,...args)=>library ? services.library.searchHoldings(account,library,...args) : null) },
    { store, operations, mayReadDeviceSources, externalDeviceModel, projectScope, nativeReview:true, locateSource, indexedReader,
      ...(options.deviceTranscriptions && {mappingAccess:options.deviceTranscriptions}) }).map(withDeviceSources);
  const translationRevision = v1Workstation.filter(tool => tool.definition.name === "revise_document_translation");
  const coverageServices = { database, persistence, workspace, store, projectScope, localOcr,
    ...(duplicateLookup ? { duplicateLookup } : {}),
    ...(options.deviceCoverage && {deviceCoverage:{...options.deviceCoverage,permitted:mayReadDeviceSources}}) };
  const readPdfStates = options.deviceLibraryTextStates ?? services.documentSearch.textStates.bind(services.documentSearch);
  const baseHandlers = [...reads,...createResearchOperationTools(operations).map(withDeviceSources),
      ...(workspaceWrite ? createResearchWorkspaceWriteTools(operations) : []),
      createCatalogueDiscoveryTool(store, services.library, { listTitles: true, scopedRecords: true, paged:true,
        ...(options.deviceInventory && {readInventory:options.deviceInventory}),
        ...(options.deviceCatalogueSummary && {readSummary:options.deviceCatalogueSummary}),
        ...(options.deviceCataloguePage && {readPage:options.deviceCataloguePage}) }),
      createLibraryPdfStatesTool(store, readPdfStates),
      ...createCoverageAndOcrTools(coverageServices),
      ...createExternalResearchSourceTools(store, services.researchSources),
      ...createGlobalResearchTools(store, services.researchSources, undefined, options.databaseDirectory),
      ...v1Workstation.filter(tool => tool.definition.name !== "revise_document_translation"),
      ...createResearchManuscriptTools(store, persistence, services.projects, services.manuscripts,
        options.deviceProjectRead && {read:options.deviceProjectRead,selectedModel,database}),
      ...createScholarlyResearchTools({
        store,
        persistence,
        projectScope,
        indexedReader,
        ...(options.deviceCatalogue && {deviceCatalogue:options.deviceCatalogue,mayReadDeviceSources,locateSource}),
        ...(services.citations ? { citations: services.citations } : {}),
        ...(services.savedLibraryViews ? { savedLibraryViews: services.savedLibraryViews } : {}),
        ...(services.researchInbox ? { researchInbox: services.researchInbox } : {}),
      })];
  const workstationTools = createScholarlyV2Tools(services.scholarlyV2 ?? {}, { store, operations,
    ...(options.deviceCitationRead && {readCitations:options.deviceCitationRead}),
    locateSource,
    ...(options.deviceReview && {deviceReview:options.deviceReview}),
    includeDevice: (ctx, searchId) => {
      const run = store.load({accountId: ctx.authenticatedAccountId, authRevision: ctx.authRevision}, ctx.runId);
      const model = selectedModel(run);
      if (model === "external" &&
        searchId && run.envelope.workspace.navigation.savedSearchId === searchId) return "selected_external";
      return model === "device";
    },
  }).map(withDeviceSources);
  const textProcessing = options.deviceLibraryTextProcessing ?? services.libraryTextProcessing;
  const cataloguingQueue = options.deviceCataloguingQueue ?? services.cataloguingQueue;
  const handlers = [
    ...baseHandlers, attachedFileTool(store), namedDiscussionTool(store,discussionLookup), namedTaskTool(store,taskLookup),
    ...workstationTools, ...translationRevision,
    ...(textProcessing ? libraryTextTools(store,textProcessing) : []),
    ...(options.deviceCataloguingHistory || (!options.deviceCataloguingQueue && services.cataloguingQueue)
      ? [catalogueChangesTool(store,persistence,options.deviceCataloguingHistory)] : []),
    ...(cataloguingQueue ? [...cataloguingQueueTools(store,cataloguingQueue),cataloguingDetailsTool(store,database,persistence,options.deviceCataloguingDetails)] : []),
  ].map(tool => withWordFontCheck(withManuscriptPaging(tool), store, selectedModel, options.deviceFontCheck));
  handlers.push(investigationTool(() => tools,
    (context, questions) => provider.investigateSources(context, questions, tools)));
  const businessRegistry = { version: RESEARCH_TOOLS_REGISTRY, tools: handlers.map(handler => handler.definition) };
  const availableTools = (context:import("./contracts.js").CoreExecutionContext) => store.inRunTransaction(context, run =>
    modelTools(advertisedResearchTools(businessRegistry, run.envelope, SCOPED_TOOLS_INSTRUCTION_ID),
      run.envelope, researchMode(run), selectedModel(run)==="device", selectedSourcesOnly(run)));
  handlers.push(workstationInfo(store,availableTools,!!options.deviceCataloguingQueue));
  businessRegistry.tools=handlers.map(handler=>handler.definition);
  const loader = researchToolLoader(availableTools);
  const tools: ResearchToolRegistry = new ResearchToolRegistry(database,store,RESEARCH_TOOLS_REGISTRY,[...handlers, loader],toolEvidence);
  const codecs = new ResearchServingCodecs(options.codecPolicies, options.codecRules, options.deviceModel);
  const drafts = new ResearchDraftStore();
  const memory = services.v1Workstation?.projectMemory;
  const findActiveWritingProject = memory?.findActiveProject.bind(memory);
  const findActiveManuscript = memory?.findActiveManuscript.bind(memory);
  const readResearchDialogue = (principal: ResearchAgentPrincipal, current: import("./contracts.js").AgentRunState) =>
    researchDialogue(store, principal, current, (_principal, previous, active, id) =>
      evidence.withDeviceEvidence(principal, previous.envelope.runId, [id], () => {
        const { receipt } = evidence.revalidateForApproval(principal, previous.envelope.runId, id);
        const scope = active.envelope.scope;
        if (scope.kind === "reader_selection") {
          const { location, origin } = receipt;
          if (location.kind !== "page_text" || !("pageTextId" in origin)) throw new ResearchProjectScopeError("tool_not_allowed");
          const page = projectScope.authorizeReaderPageForPrincipal(principal, active,
            { source: receipt.source, physicalPage: location.physicalPage });
          if (page.libraryId === null || !active.envelope.workspace.reader?.selections.some(selection =>
            selection.start === location.start && selection.end === location.end && selection.textRevision === origin.pageTextId)) {
            throw new ResearchProjectScopeError("tool_not_allowed");
          }
        } else if (projectScope.isAccountOwnedResource(principal, receipt.source.resourceId)) {
          projectScope.authorizeAccountProjectSourceForPrincipal(principal, active, receipt.source);
        } else {
          projectScope.authorizeSourceForPrincipal(principal, active, receipt.source);
        }
      }), findActiveWritingProject, async previous =>
        (!externalDeviceModel(current) || (previous.envelope.provider.profileId === current.envelope.provider.profileId &&
          previous.envelope.provider.profileRevision === current.envelope.provider.profileRevision)) &&
        reasoning.permitsSearchHistory(principal, previous, current.envelope.scope.kind !== "auto" ? undefined : ({source,libraryId}) => {
          if (!source) projectScope.libraryListingScope(principal,current,libraryId);
          else if (libraryId === null) projectScope.authorizeAccountProjectSourceForPrincipal(principal,current,source);
          else if (options.devicePage?.locate) projectScope.deviceSourceScope(principal,current,source,libraryId);
          else projectScope.authorizeSourceForPrincipal(principal,current,source);
        }));
  const steps = new ResearchModelStepRepository(database);
  async function verifyWord(accountId:string, navigation:import("./contracts.js").WorkspaceContext["navigation"], afterWrite=false,
    onDraft?:(blocks:VerifiedDraft)=>void) {
    const {word,manuscriptId,researchProjectId}=navigation;
    if (!word) return true;
    if (word.editionId) {
      const svc=services.scholarlyV2?.sharedManuscripts;
      return verifySharedWord(word,async query=>options.deviceReview
        ? options.deviceReview.read(accountId,query) : svc && readSharedReview(svc,accountId,query),afterWrite);
    }
    const account=persistence.repositories.accounts.findById(accountId);
    if (!account || account.state!=="active" || !manuscriptId || !researchProjectId || !services.manuscripts) return false;
    const ms=services.manuscripts.getManuscript({id:accountId,loginName:account.loginName,role:account.role},manuscriptId);
    if (ms.projectId!==researchProjectId || ms.id!==manuscriptId) return false;
    if (afterWrite) return true;
    const review=ms.content.wordReview;
    const valid=ms.revision===word.revision && validWordPosition(word,ms.content.blocks) &&
      (!word.reviewId || (word.reviewKind!=="revision" && !!review?.comments.some(c=>c.id===word.reviewId)) ||
        (word.reviewKind!=="comment" && !!review?.revisions.some(r=>r.id===word.reviewId)));
    if (valid) onDraft?.(ms.content.blocks);
    return valid;
  }
  const providerPorts = {
    verifyWord,
    verifyTask:(account:string,scope:import("../contracts/shared-projects.js").NamedTaskSelection)=>verifyNamedTask(taskLookup,account,scope),
    verifyDiscussion: (account:string,scope:import("../contracts/shared-projects.js").NamedDiscussion)=>verifyDiscussion(discussionLookup,account,scope),
    ...(services.researchSources ? {externalSources:services.researchSources} : {}),
    ...(options.executor ? { readResearchDialogue } : {}),
    persistence,store,gateway:services.gateway,probes:services.probes,executions:services.executions,
    steps,vault:services.vault,admission:services.admission,...(options.deviceModel ? {deviceModel:options.deviceModel} : {}),
    ...(options.deviceContext ? {deviceContext:options.deviceContext} : {}),
    ...(options.deviceBudgetApproved ? { deviceBudgetApproved: options.deviceBudgetApproved } : {}),
    researchMode, selectedSourcesOnly, registry:tools.registry, instructions:{
      [SCOPED_TOOLS_INSTRUCTION_ID]:RESEARCH_AGENT_INSTRUCTION,
      [NO_DOCUMENT_INSTRUCTION_ID]:NO_DOCUMENT_INSTRUCTION,
      [EXTERNAL_ONLY_INSTRUCTION_ID]:EXTERNAL_ONLY_INSTRUCTION +
        " You may also compute directly on supplied passages or dates. Computation adds no source evidence. Do not access local documents.",
    },codecs:{},
    codecFor:(binding,target,allowStreaming,thinking,toolFree) => codecs.resolve(binding,target,allowStreaming,thinking,toolFree),
    accountingFor:(binding,target,allowStreaming,thinking,toolFree) => codecs.supports(binding,target,allowStreaming,thinking,toolFree),
    providerRegistry:{ repository:services.providers,vault:services.vault },
    nativeContinuity:new ResearchNativeContinuityStore(database,store),
    authority:{
      resolveToolResult:(context,call) => tools.resolveToolResult(context,call),
      revalidateEvidence:(context,ids) => evidence.revalidateEvidenceAsync(context,[...ids]),
    },
    revalidateReaderPage: (context, run) => authorizeReaderPage({
      accountId: context.authenticatedAccountId, authRevision: context.authRevision,
    }, run),
    readScopedDialogue: (principal, envelope) => scopedDialogue(store, principal, envelope, revalidateReaderReceipt),
    probeAdapterVersions:services.probeVersions,drafts,
    titles:(accountId,resourceIds) => new Map(services.workspace.resolveResources(accountId,[...resourceIds]).map(resource =>
      [resource.resourceId,{ title:resource.title,authors:resource.authorLabels,date:resource.date,
        libraryId:resource.libraryId,sourceId:resource.sourceId }])),
    ...(memory ? { projectMemory: memory.buildAgentContextSummary.bind(memory), findActiveManuscript: memory.findActiveManuscript.bind(memory) } : {}),
    ...(options.egress ? { egress:options.egress } : {}),
    ...(options.transport ? { transport:options.transport } : {}),
  } satisfies ResearchProviderServicePorts;
  const provider = new ResearchProviderService(providerPorts);
  const locateSelection = (reader: NonNullable<import("./contracts.js").WorkspaceContext["reader"]>, libraryId: string, text: string, accountId:string) =>
    indexedReader.locateSharedSelection(libraryId, reader.source, reader.physicalPage, text, accountId);
  store.expireRetiredRuns(tools.registry.version);
  const dispatcher = new ResearchRunDispatcher(store,options.executor ? options.executor({store,tools,provider,operations,steps,readResearchDialogue}) : null);
  const canCatalogueReaderPage = (principal: ResearchAgentPrincipal, current: import("./contracts.js").WorkspaceContext): boolean => {
    const libraryId = current.navigation.libraryId;
    const reader = current.reader;
    if (!libraryId || !reader) return false;
    const account = persistence.repositories.accounts.findById(principal.accountId);
    if (!account || account.state !== "active" || account.authRevision !== principal.authRevision) return false;
    try {
      return metadata.getDetails({ id: account.id, loginName: account.loginName, role: account.role }, libraryId, reader.source.resourceId).canEditMetadata;
    } catch { return false; }
  };
  const reasoning=new ResearchModelReasoning(database,store,evidence,{
    review:async(p,run,id,sources)=>run.envelope.registryVersion===tools.registry.version &&
      tools.reviewObservation(p,run.envelope.runId,id,sources),
    workspace:async(p,run)=>{
      const {scope,workspace:{navigation}}=run.envelope;
      if(scope.kind==="shared_task") return !!await verifyNamedTask(taskLookup,p.accountId,scope);
      if(scope.kind==="shared_page") return !!await verifyDiscussion(discussionLookup,p.accountId,scope);
      if (navigation.word) {
        try { if (!await verifyWord(p.accountId,navigation,true)) return false; } catch { return false; }
      }
      const collection=scope.kind==="project" && !navigation.researchProjectId ? scope.projectId : navigation.collectionId ?? navigation.projectId;
      if(collection && workspace.getCollection(p.accountId,collection)?.archivedAt!==null) return false;
      const project=navigation.researchProjectId, manuscript=navigation.manuscriptId;
      return (!project || !!findActiveWritingProject?.(p.accountId,project)) && (!manuscript || !!project && !!findActiveManuscript?.(p.accountId,project,manuscript));
    },
    member:options.devicePage?.member ?? (async(account,library)=>!!persistence.repositories.libraries.findMembership(library,account)),
    source: locateSource,
  });
  const session = new ResearchSessionService({ persistence,store,reasoning,freezer:new ResearchWorkspaceFreezer(persistence,workspace,projectScope,locateSelection,
    findActiveWritingProject,options.deviceLibraryScope,findActiveManuscript,
    services.scholarlyV2?.deepResearch?.canResumeSearch.bind(services.scholarlyV2.deepResearch)),evidence, ...(services.researchSources ? { externalSources: services.researchSources } : {}),
    ...(services.scholarlyV2?.deepResearch && {deepResearch:services.scholarlyV2.deepResearch}),
    taskLookup,discussionLookup, revalidateReaderReceipt, assertDesktopReaderPage: authorizeReaderPage, canCatalogueReaderPage, steps,
    ...(options.attestsOcrCorrection && {attestsOcrCorrection:options.attestsOcrCorrection}),
    ...(options.stepOutputLimit ? { stepOutputLimit:options.stepOutputLimit } : {}),...(options.deviceModel ? {deviceModel:options.deviceModel} : {}),
    gateway:services.gateway,registryVersion:tools.registry.version,dispatcher,drafts,provider });
  return { store,tools,evidence,operations,provider,projectScope,session,dispatcher };
}
export type ResearchAgentCore = ReturnType<typeof createResearchAgentCore>;
