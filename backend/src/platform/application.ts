import { AuthService } from "../auth/auth-service.js";
import { Argon2idPasswordHasher } from "../auth/password-hasher.js";
import { AccountAdministrationService } from "../accounts/account-administration-service.js";
import { AnnouncementService } from "../announcements/announcement-service.js";
import { DriveService } from "../drive/drive-service.js";
import { FavoriteService } from "../favorites/favorite-service.js";
import { AuditService } from "../audit/audit-service.js";
import { LibraryService } from "../library/library-service.js";
import { CredentialResetService } from "../auth/credential-reset-service.js";
import type { SqliteConfig } from "../persistence/sqlite/config.js";
import { openSqliteDatabase } from "../persistence/sqlite/database.js";
import { assertMigrationsCurrent } from "../persistence/sqlite/migrations.js";
import { assertRulesetAdmissionsCurrent, assertRuntimeRulesetReady } from "../persistence/sqlite/ruleset-admissions.js";
import { assertDocumentTextIndexReady, initializeDatabase } from "../persistence/sqlite/initialize.js";
import { SqlitePersistence } from "../persistence/sqlite/persistence.js";
import type { StorageAdapter } from "../storage/storage-adapter.js";
import { createApp } from "./app.js";
import type { AppConfig } from "./config.js";
import { UnavailableDerivedComputeDispatcher, type DerivedComputeRuntime } from "../compute/github-actions-dispatcher.js";
import { WorkspaceService } from "../workspace/service.js";
import { SqliteWorkspaceRepository } from "../persistence/sqlite/workspace-repository.js";
import { type AiVaultKey } from "../ai-gateway/credential-vault.js";
import { type VaultKeyring } from "../security/vault-keyring.js";
import type { AiConnectionRuntime } from "../ai-gateway/connection-ports.js";
import { SystemStatusService } from "../operations/system-status-service.js";
import { StorageStatsService } from "../drive/storage-stats-service.js";
import { IntegrityMonitorService } from "../maintenance/integrity-monitor.js";
import type { SourceEgressPort, SourceHttpsClient } from "../research-sources/ports.js";
import type { ResearchAgentCompositionOptions, ResearchAgentCore } from "../research-agent/serving-core.js";
import { registerSharedProjectHttp } from "../shared-projects/http.js";
import { SharedProjects } from "../shared-projects/service.js";
import { SharedSourceManifestService } from "../research-sources/shared-manifests.js";
import { registerLocalSyncHttp } from "./local-sync-http.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { CreateAppOptions } from "./app.js";
import { ResearchInboxUploadStaging } from "../workspace/inbox-upload-staging.js";
import { registerCollectionHttp, registerPrivateTagsHttp, registerRecentFilesHttp, registerWorkspaceHttp } from "../workspace/http.js";

declare module "fastify" {
  interface FastifyInstance {
    /** Internal Core composition for the research runtime. No HTTP grant. */
    researchAgentCore?: () => Promise<ResearchAgentCore>;
    deviceResearchApplication?: () => Promise<FastifyInstance>;
    ocrServices?: import("../ocr-services/service.js").OcrServicesService;
  }
}

function composeDrive(config: AppConfig, sqliteConfig: SqliteConfig, storage: StorageAdapter,
  database: SqliteDatabase, persistence: SqlitePersistence, runtimeRuleset: ReturnType<typeof assertRulesetAdmissionsCurrent>,
  workspaceRepository: SqliteWorkspaceRepository) {
  const passwordHasher = new Argon2idPasswordHasher();
  const authService = new AuthService({
    persistence,
    passwordHasher,
  });
  const accountAdministrationService = new AccountAdministrationService({ persistence, passwordHasher });
  const credentialResetService = new CredentialResetService({ persistence, passwordHasher });
  const announcementService = new AnnouncementService({ persistence });
  const driveService = new DriveService(persistence, storage);
  const libraryService = new LibraryService(persistence, driveService);
  const favoriteService = new FavoriteService(persistence);
  const auditService = new AuditService(persistence);
  const workspace = new WorkspaceService(persistence, workspaceRepository);
  const sharedProjects = new SharedProjects(database, workspaceRepository, persistence.repositories.files);
  const sharedSourceManifests = new SharedSourceManifestService(database);
  const readinessCheck = () => {
    assertRuntimeRulesetReady(database, runtimeRuleset);
    return persistence.isReady();
  };
  const systemStatusService = new SystemStatusService({
    database,
    databasePath: sqliteConfig.databasePath,
    migrationsDirectory: sqliteConfig.migrationsDirectory,
    storage,
    environment: config.environment,
    appOrigin: config.appOrigin,
    readinessCheck,
    backupReceiptPath: process.env.AC_BACKUP_RECEIPT_PATH ?? null,
    cloudDrReceiptPath: process.env.AC_CLOUD_DR_RECEIPT_PATH ?? null,
    tlsCertificatePath: process.env.AC_TLS_CERT_PATH ?? null,
  });
  const storageStatsService = new StorageStatsService({ database });
  const integrityMonitorService = new IntegrityMonitorService({ database, storage });
  libraryService.setUploadStaging(new ResearchInboxUploadStaging(database, persistence));
  const options: CreateAppOptions = {
    logger: { level: config.logLevel },
    auth: {
      service: authService,
      appOrigin: config.appOrigin,
      environment: config.environment,
    },
    accounts: { service: accountAdministrationService },
    credentialReset: { service: credentialResetService },
    announcements: { service: announcementService },
    drive: {
      service: driveService,
      completeUpload: (actor, fileId) => libraryService.completeDefaultUpload(actor, fileId),
      completeMultipartUpload: (actor, fileId, version) =>
        libraryService.completeDefaultMultipartUpload(actor, fileId, version),
      getUploadStatus: (actor, fileId) => libraryService.getDefaultUploadStatus(actor, fileId),
      createMultipartUpload: (actor, input) => libraryService.createDefaultMultipartUpload(actor, input),
    },
    favorites: { service: favoriteService },
    audit: { service: auditService },
    libraries: { service: libraryService },
    systemStatus: { service: systemStatusService },
    storageStats: { service: storageStatsService },
    integrityMonitor: { service: integrityMonitorService },
    readinessCheck,
  };
  return { options, driveService, libraryService, workspaceRepository, workspace, sharedProjects, sharedSourceManifests };
}

export type DriveComposition = ReturnType<typeof composeDrive>;

export async function createApplication(
  config: AppConfig,
  sqliteConfig: SqliteConfig,
  storage: StorageAdapter,
  computeRuntime: DerivedComputeRuntime = {
    dispatcher: new UnavailableDerivedComputeDispatcher(),
    bootstrapSecret: null,
    coreBaseUrl: config.appOrigin,
  },
  aiVaultKey: AiVaultKey | VaultKeyring | null = null,
  aiConnectionRuntime?: AiConnectionRuntime,
  researchSourcesRuntime?: { egress: SourceEgressPort; client: SourceHttpsClient },
  researchAgentOptions?: ResearchAgentCompositionOptions,
  deviceWorkspaceRepository?: (database: ReturnType<typeof openSqliteDatabase>) => SqliteWorkspaceRepository,
) {
  const database = openSqliteDatabase(sqliteConfig.databasePath);

  try {
    // Explicit db:initialize:prod prepares schema and admission before serving.
    // Production startup never repairs or migrates persistent state implicitly.
    if (config.environment === "production") {
      assertMigrationsCurrent(database, sqliteConfig.migrationsDirectory);
    } else {
      initializeDatabase(database, sqliteConfig);
    }
    const runtimeRuleset = assertRulesetAdmissionsCurrent(database, sqliteConfig.rulesetAdmissionsDirectory);
    if (config.environment === "production" && config.productMode !== "cloud-drive") {
      assertDocumentTextIndexReady(database);
    }
    const persistence = new SqlitePersistence(database);
    const workspaceRepository = deviceWorkspaceRepository ? deviceWorkspaceRepository(database) : new SqliteWorkspaceRepository(database);
    const drive = composeDrive(config, sqliteConfig, storage, database, persistence, runtimeRuleset, workspaceRepository);
    const { workspace, sharedProjects, sharedSourceManifests } = drive;
    if (config.productMode === "cloud-drive") {
      const { composeLibraryOperations, reconcileLibraryJobs } = await import("./library-application.js");
      const { registerResearchAgentContextHttp } = await import("../research-agent/context-http.js");
      const { ResearchProjectScope } = await import("../research-agent/project-scope.js");
      const library = composeLibraryOperations(database, persistence, storage, drive, config.appOrigin, computeRuntime);
      const app = await createApp({ ...drive.options, ...library.options, productMode: "cloud-drive",
        sharedSourceManifests: { service: sharedSourceManifests, allowAdminWrites: true } });
      const sources = new ResearchProjectScope(persistence, workspaceRepository);
      await registerResearchAgentContextHttp(app, persistence, async () => sources, library.documentTextRepository);
      reconcileLibraryJobs(app, library.options.suggestions.service);
      await registerRecentFilesHttp(app, workspace, (accountId,resource) => resource.libraryId
        ? drive.libraryService.createDownload(accountId,resource.libraryId,resource.resourceId,"inline")
        : drive.driveService.createDownload(accountId,resource.resourceId,"inline"));
      await registerCollectionHttp(app, workspace);
      await registerPrivateTagsHttp(app, workspace);
      // These catalogue views and staged uploads still belong to the account's
      // server database. Triage may reference an already synchronized project.
      const { SavedLibraryViews } = await import("../workspace/saved-library-views.js");
      const { registerSavedLibraryViewsHttp } = await import("../workspace/saved-library-views-http.js");
      const { ResearchInbox } = await import("../workspace/research-inbox.js");
      const { registerResearchInboxHttp } = await import("../workspace/research-inbox-http.js");
      const { ResearchProjectsService } = await import("../manuscripts/projects-service.js");
      const projects = new ResearchProjectsService(database, library.canonicalMetadataService, workspaceRepository);
      await registerSavedLibraryViewsHttp(app, new SavedLibraryViews(persistence, database, drive.libraryService));
      await registerResearchInboxHttp(app, new ResearchInbox(persistence, database, drive.libraryService, library.duplicateLookupService, projects));
      registerSharedProjectHttp(app, sharedProjects, database, workspaceRepository);
      await registerLocalSyncHttp(app, database, persistence, workspaceRepository);
      app.addHook("onClose", async () => persistence.close());
      return app;
    }
    const composeResearch = async () => {
      const { composeResearchApplication } = await import("./research-application.js");
      return composeResearchApplication({ config, storage, database, persistence, drive, computeRuntime, aiVaultKey,
        aiConnectionRuntime, researchSourcesRuntime, researchAgentOptions, deviceOnly: Boolean(deviceWorkspaceRepository) });
    };
    if (deviceWorkspaceRepository) {
      // Sync and ordinary reading need the account database and the shared Workspace routes first.
      // Other tools mount on demand on the same authenticated session, database and scoped repository.
      const app = await createApp({ auth: drive.options.auth!, logger: drive.options.logger, deferResearchRoutes: true,
        sharedSourceManifests: { service: sharedSourceManifests, allowAdminWrites: false },
        ...(researchAgentOptions?.databaseDirectory && {databaseDirectory:researchAgentOptions.databaseDirectory}) });
      await registerWorkspaceHttp(app, workspace);
      let research: ReturnType<typeof composeResearch> | undefined;
      app.decorate("deviceResearchApplication", () => research ??= composeResearch().catch(error => {
        research = undefined;
        throw error;
      }));
      app.addHook("onClose", async () => {
        try { await (await research)?.close(); } finally { persistence.close(); }
      });
      return app;
    }
    const app = await composeResearch();
    registerSharedProjectHttp(app, sharedProjects, database, workspaceRepository);
    await registerLocalSyncHttp(app, database, persistence, workspaceRepository);
    return app;
  } catch (error: unknown) {
    database.close();
    throw error;
  }
}
