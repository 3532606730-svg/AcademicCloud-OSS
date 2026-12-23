import { composeLibraryOperations, reconcileLibraryJobs } from "./library-application.js";
import { ResearchInbox } from "../workspace/research-inbox.js";
import { ResearchProjectsService } from "../manuscripts/projects-service.js";
import { ScholarlyRecordService } from "../research/service.js";
import { SqlitePersistence } from "../persistence/sqlite/persistence.js";
import type { StorageAdapter } from "../storage/storage-adapter.js";
import { createApp } from "./app.js";
import type { AppConfig } from "./config.js";
import { type DerivedComputeRuntime } from "../compute/github-actions-dispatcher.js";
import { SavedLibraryViews } from "../workspace/saved-library-views.js";
import { AiGatewayService } from "../ai-gateway/service.js";
import { SqliteModelProviderRepository } from "../model-providers/repository.js";
import { ModelProviderRegistryService } from "../model-providers/service.js";
import { ServerAiCredentialVault, type AiVaultKey } from "../ai-gateway/credential-vault.js";
import { normalizeVaultKeys, type VaultKeyring } from "../security/vault-keyring.js";
import { vaultKeyStatus } from "../security/vault-reseal.js";
import { SqliteAiGatewayRepository } from "../persistence/sqlite/ai-gateway-repository.js";
import { AiConnectionService } from "../ai-gateway/connection-service.js";
import { PublicAiEgress } from "../ai-gateway/egress-policy.js";
import { CompatibleAiModelsAdapter } from "../ai-gateway/compatible-adapter.js";
import { NativeAiProbeAdapter } from "../ai-gateway/native-probe-adapter.js";
import type { AiConnectionRuntime } from "../ai-gateway/connection-ports.js";
import { AiOperationAdmission } from "../ai-gateway/operation-admission.js";
import { AiProbeService } from "../ai-gateway/probe-service.js";
import { SqliteAiProbeRepository } from "../persistence/sqlite/ai-probe-repository.js";
import { CompatibleAiProbeAdapter } from "../ai-gateway/compatible-probe-adapter.js";
import { AnthropicAiProbeAdapter } from "../ai-gateway/anthropic-probe-adapter.js";
import { AiExecutionService } from "../ai-gateway/execution-service.js";
import { SqliteAiExecutionRepository } from "../persistence/sqlite/ai-execution-repository.js";
import { OcrServicesService } from "../ocr-services/service.js";
import type { OcrHttp } from "../ocr-services/transport.js";
import { SqliteOcrServiceRepository } from "../persistence/sqlite/ocr-service-repository.js";
import { ResearchSourcesService } from "../research-sources/service.js";
import { FederatedAcademicSearchService } from "../research-sources/federated-search.js";
import { ServerSourceCredentialVault } from "../research-sources/credential-vault.js";
import { SqliteResearchSourceRepository } from "../persistence/sqlite/research-source-repository.js";
import { ResearchSourcesRuntime } from "../research-sources/runtime.js";
import { ManuscriptsService } from "../manuscripts/manuscripts-service.js";
import { ProjectMemoryService } from "../manuscripts/project-memory-service.js";
import { HistoryToolsService } from "../manuscripts/history-tools-service.js";
import { WritingReviewService } from "../manuscripts/writing-review-service.js";
import { GlobalHybridSearchService } from "../retrieval/global-hybrid-search.js";
import { LocalSemanticVectorIndex } from "../retrieval/semantic-vector-index.js";
import { ScholarlyKnowledgeService } from "../research/scholarly-knowledge-service.js";
import { ClassicalTeiService } from "../research/classical-tei-service.js";
import { ScholarlyPublicationService } from "../research/scholarly-publication-service.js";
import { SkillsAndMcpService } from "../research-agent/skills-and-mcp-service.js";
import { DeepResearchService } from "../research-agent/deep-research-service.js";
import { SharedManuscriptsService } from "../shared-projects/shared-manuscripts.js";
import { ChangeHistoryService } from "../workspace/change-history-service.js";
import { ReaderScholarlyService } from "../workspace/reader-scholarly-service.js";
import { AcademicSubscriptionsService } from "../subscriptions/subscriptions-service.js";
import { TaskCenterService } from "../tasks/task-center-service.js";
import { PublicSourceEgress } from "../research-sources/egress.js";
import { NodeSourceHttpsClient } from "../research-sources/https-client.js";
import type { SourceEgressPort, SourceHttpsClient } from "../research-sources/ports.js";
import type { ResearchAgentCompositionOptions, ResearchAgentCore } from "../research-agent/serving-core.js";
import { registerResearchAgentApprovalHttp } from "../research-agent/approval-http.js";
import { registerResearchAgentContextHttp } from "../research-agent/context-http.js";
import { registerResearchAgentSessionHttp } from "../research-agent/session-http.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { DriveComposition } from "./application.js";

interface ResearchComposition {
  deviceOnly: boolean;
  config: AppConfig;
  storage: StorageAdapter;
  database: SqliteDatabase;
  persistence: SqlitePersistence;
  drive: DriveComposition;
  computeRuntime: DerivedComputeRuntime;
  aiVaultKey: AiVaultKey | VaultKeyring | null;
  aiConnectionRuntime: AiConnectionRuntime | undefined;
  researchSourcesRuntime: { egress: SourceEgressPort; client: SourceHttpsClient } | undefined;
  researchAgentOptions: ResearchAgentCompositionOptions | undefined;
  /** Tests answer recognition requests themselves. */
  ocrHttp?: OcrHttp | undefined;
}

export async function composeResearchApplication({ config, storage, database, persistence, drive, computeRuntime,
  aiVaultKey, aiConnectionRuntime, researchSourcesRuntime, researchAgentOptions, deviceOnly, ocrHttp }: ResearchComposition) {
  const { libraryService, workspaceRepository, workspace, sharedProjects, sharedSourceManifests } = drive;
  const aiGatewayRepository = new SqliteAiGatewayRepository(database);
  const aiModelProviderRepository = new SqliteModelProviderRepository(database);
  const aiGatewayVault = new ServerAiCredentialVault(persistence, aiGatewayRepository, aiVaultKey);
  const { options: libraryOptions, canonicalMetadataService, documentTextRepository, documentSearchService, libraryTextProcessing,
    citationService, duplicateLookupService, resourceRelations } = composeLibraryOperations(database, persistence, storage, drive, config.appOrigin, computeRuntime, { modelProviders: aiModelProviderRepository, vault: aiGatewayVault }, deviceOnly);
  const researchProjectsService = new ResearchProjectsService(database, canonicalMetadataService, workspaceRepository);
  const researchInbox = new ResearchInbox(persistence, database, libraryService, duplicateLookupService, researchProjectsService);
  const researchSourceRepository = new SqliteResearchSourceRepository(database);
  const researchSourceVault = new ServerSourceCredentialVault(persistence, researchSourceRepository, aiVaultKey);
  const researchSourceEgress = researchSourcesRuntime?.egress ?? new PublicSourceEgress();
  const researchSourceClient = researchSourcesRuntime?.client ?? new NodeSourceHttpsClient(undefined, undefined, config.publicResearchOrigin);
  const researchSourceSearchRuntime = new ResearchSourcesRuntime(persistence, researchSourceRepository, researchSourceVault,
    researchSourceEgress, researchSourceClient, new AiOperationAdmission());
  const aiEgress = new PublicAiEgress();
  const aiAdmission = new AiOperationAdmission();
  const aiProbeRepository = new SqliteAiProbeRepository(database);
  const aiProbeAdapters = aiConnectionRuntime?.probeAdapters ?? { openai: new CompatibleAiProbeAdapter(), anthropic: new AnthropicAiProbeAdapter() };
  const nativeProbeAdapters = aiConnectionRuntime ? aiConnectionRuntime.nativeProbeAdapters : {
    openai_responses: new NativeAiProbeAdapter("openai_responses"),
    google_gemini: new NativeAiProbeAdapter("google_gemini"),
  };
  const aiProbes = new AiProbeService(persistence, aiGatewayRepository, aiGatewayVault, aiProbeRepository,
    aiConnectionRuntime?.probeEgress ?? aiEgress, aiProbeAdapters, aiAdmission, undefined, undefined, undefined,
    nativeProbeAdapters ? { registry:aiModelProviderRepository,vault:aiGatewayVault,adapters:nativeProbeAdapters } : undefined);
  const aiExecutionRepository = new SqliteAiExecutionRepository(database);
  const aiExecution = new AiExecutionService(persistence, aiGatewayRepository, aiGatewayVault, aiProbeRepository, aiExecutionRepository,
    { openai: aiProbeAdapters.openai.version, anthropic: aiProbeAdapters.anthropic.version }, undefined, undefined,
    aiModelProviderRepository);
  const scholarlyRecordService = new ScholarlyRecordService(persistence);
  const localOcrService = libraryOptions.localOcr.service;
  const researchSourcesService = new ResearchSourcesService(persistence, researchSourceRepository, researchSourceVault, undefined, undefined, researchSourceSearchRuntime, undefined, sharedSourceManifests);
  researchSourcesService.setFederatedSearch(new FederatedAcademicSearchService(researchSourcesService, researchSourceEgress, researchSourceClient, undefined, undefined, sharedSourceManifests));
  // A device partition can retain a previous login or an account ID as a placeholder.
  const manuscriptsService = new ManuscriptsService(database, researchProjectsService, !deviceOnly || config.deviceHasLoginName === true);
  const changeHistoryService = new ChangeHistoryService(database, undefined, deviceOnly);
  const projectMemoryService = new ProjectMemoryService(database);
  const globalHybridSearchService = new GlobalHybridSearchService(database, libraryService, documentSearchService, deviceOnly);
  const readerScholarlyService = new ReaderScholarlyService(database, changeHistoryService, undefined, deviceOnly);
  const historyToolsService = new HistoryToolsService(database, changeHistoryService);
  const writingReviewService = new WritingReviewService(database, workspaceRepository, changeHistoryService);
  const academicSubscriptionsService = new AcademicSubscriptionsService(
    database, researchSourcesService, researchSourceEgress, researchSourceClient, researchProjectsService, changeHistoryService,
  );
  const taskCenterService = new TaskCenterService(database);
  const semanticIndex = new LocalSemanticVectorIndex(database);
  const scholarlyKnowledgeService = new ScholarlyKnowledgeService(database,deviceOnly ? workspaceRepository : undefined);
  const classicalTeiService = new ClassicalTeiService(database, deviceOnly);
  const scholarlyPublicationService = new ScholarlyPublicationService(database, researchProjectsService);
  const skillsAndMcpService = new SkillsAndMcpService(database, deviceOnly && researchAgentOptions?.deviceMcp
    ? {authority:researchAgentOptions.deviceMcp, egress:researchSourceEgress, client:researchSourceClient} : undefined);
  const deepResearchService = new DeepResearchService(database, {
    globalSearch: globalHybridSearchService,
    ...(deviceOnly && researchAgentOptions?.deviceTaskHoldings && { deviceHoldings: researchAgentOptions.deviceTaskHoldings,
      sourceVersions: workspaceRepository.evidenceSourceVersions.bind(workspaceRepository) }),
    researchSources: researchSourcesService,
  });
  deepResearchService.recoverInterrupted(deviceOnly);
  const sharedManuscriptsService = new SharedManuscriptsService(database, sharedProjects);
  const scholarlyV2Deps = {
    semanticIndex,
    knowledge: scholarlyKnowledgeService,
    classicalTei: classicalTeiService,
    publication: scholarlyPublicationService,
    skillsAndMcp: skillsAndMcpService,
    deepResearch: deepResearchService,
    projects: researchProjectsService,
    researchSources: researchSourcesService,
  };
  const v1WorkstationDeps = {
    projectMemory: projectMemoryService,
    globalSearch: globalHybridSearchService,
    researchSources: researchSourcesService,
    projects: researchProjectsService,
    readerScholarly: readerScholarlyService,
    historyTools: historyToolsService,
    writingReview: writingReviewService,
    changeHistory: changeHistoryService,
    subscriptions: academicSubscriptionsService,
    taskCenter: taskCenterService,
  };
  const savedLibraryViews = new SavedLibraryViews(persistence, database, libraryService);
  const ocrServices = new OcrServicesService(persistence, new SqliteOcrServiceRepository(database), aiModelProviderRepository, aiGatewayVault, aiVaultKey, deviceOnly, ocrHttp);
  const app = await createApp({
    ...(deviceOnly ? {auth:drive.options.auth!,logger:drive.options.logger} : drive.options),
    ...(researchAgentOptions?.databaseDirectory ? { databaseDirectory: researchAgentOptions.databaseDirectory } : {}),
    sharedSourceManifests: { service: sharedSourceManifests, allowAdminWrites: !deviceOnly },
    ...(deviceOnly ? {} : {
      research: { service: scholarlyRecordService, duplicateLookup: duplicateLookupService },
      ...libraryOptions,
      workspace: { service: workspace, savedLibraryViews, inbox: researchInbox },
    }),
    localOcr: libraryOptions.localOcr,
    aiGateway: { service: new AiGatewayService(persistence, aiGatewayRepository, aiGatewayVault, undefined, undefined, aiProbes, aiExecution) },
    aiModelRegistry: { service: new ModelProviderRegistryService(persistence, aiModelProviderRepository, aiGatewayRepository, aiGatewayVault) },
    ocrServices: { service: ocrServices },
    aiConnection: { service: new AiConnectionService(persistence, aiGatewayRepository, aiGatewayVault,
      aiConnectionRuntime?.egress ?? aiEgress, aiConnectionRuntime?.adapter ?? new CompatibleAiModelsAdapter(), undefined, aiAdmission,
      { repository: aiModelProviderRepository, vault: aiGatewayVault }) },
    aiProbes: { service: aiProbes },
    aiExecution: { service: aiExecution },
    researchSources: { service: researchSourcesService },
    v1Workstation: v1WorkstationDeps,
    scholarlyV2: scholarlyV2Deps,
    manuscripts: { projects: researchProjectsService, manuscripts: manuscriptsService },
  });

  // The device reads pages through this service directly, next to its one-at-a-time request path (local-runtime/entry.ts).
  app.decorate("ocrServices", ocrServices);
  const desktopRetention = libraryOptions.localOcr.retention;
  let researchCore: Promise<ResearchAgentCore> | undefined;
  // Lazy: the agent Core, its deployment-owned accounting rules and its runtime load on first use. ADR-070: claimed runs execute in
  // the AI SDK tool loop, whose `ai` package loads only when the first run executes; an evaluation fixture may pass its own executor.
  app.decorate("researchAgentCore",() => researchCore ??= Promise.all([import("../research-agent/serving-core.js"), import("../research-agent/qualified-accounting.js"),
    import("../research-agent/runtime/executor.js")])
    .then(([{ createResearchAgentCore }, { QUALIFIED_RESEARCH_ACCOUNTING }, { createAiSdkExecutor }]) => createResearchAgentCore({
      database,persistence,workspace:workspaceRepository,metadata:canonicalMetadataService,localOcr:localOcrService,library:libraryService,desktopRetention,
      documentSearch:documentSearchService,documentText:documentTextRepository,libraryTextProcessing,cataloguingQueue:libraryOptions.suggestions.queue,gateway:aiGatewayRepository,
      providers:aiModelProviderRepository,vault:aiGatewayVault,probes:aiProbeRepository,probeVersions:aiProbes.adapterVersions(),
      executions:aiExecutionRepository,admission:aiAdmission,researchSources:researchSourcesService,
      projects:researchProjectsService,manuscripts:manuscriptsService,
      ...(!deviceOnly ? {duplicateLookup:duplicateLookupService,savedLibraryViews,researchInbox} : {}),resourceRelations,
      citations:citationService,v1Workstation:v1WorkstationDeps,
      scholarlyV2: { ...scholarlyV2Deps, sharedManuscripts: sharedManuscriptsService, persistence },
    },{ egress:aiEgress,codecRules:QUALIFIED_RESEARCH_ACCOUNTING,executor:createAiSdkExecutor,...researchAgentOptions })));
  // Human-only page-retry decisions; Core composition still loads lazily on first use.
  await registerResearchAgentApprovalHttp(app, async () => (await app.researchAgentCore!()).operations);
  await registerResearchAgentContextHttp(app, persistence, async () => (await app.researchAgentCore!()).projectScope, documentTextRepository);
  await registerResearchAgentSessionHttp(app, async () => (await app.researchAgentCore!()).session);

  if (!deviceOnly) reconcileLibraryJobs(app, libraryOptions.suggestions.service);
  app.addHook("onClose", async () => {
    const core = await researchCore?.catch(() => undefined);
    core?.store.transientOcr?.clear(runId => core.dispatcher.abort(runId));
    deepResearchService.close();
    if (!deviceOnly) persistence.close();
  });

  // ADR-071: one startup line states the vault, with no key material. A stored credential whose key version the keyring does not hold
  // cannot be opened (for example a key retired while a service that was not restarted still sealed with it): restore that key.
  const vaultKeys = normalizeVaultKeys(aiVaultKey), { unopenable } = vaultKeyStatus(database, vaultKeys);
  app.log[unopenable ? "warn" : "info"]({ event: "vault.status", configured: vaultKeys !== null, currentVersion: vaultKeys?.current.version ?? null,
    versions: vaultKeys?.keys.size ?? 0, unopenable }, vaultKeys ? "credential vault configured" : "credential vault not configured; AI and research-source keys cannot be saved");

  return app;
}
