import { randomUUID } from "node:crypto";
import { REQUEST_ID_HEADER, WORKSTATION_PROTOCOL_HEADER, type ApiErrorEnvelope, type StableErrorCode } from "../contracts/errors.js";

import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
  LogController,
} from "fastify";

import type { AccountAdministrationService } from "../accounts/account-administration-service.js";
import { registerAccountsHttp } from "../accounts/http.js";
import type { AnnouncementService } from "../announcements/announcement-service.js";
import { registerAnnouncementsHttp } from "../announcements/http.js";
import type { AuthService } from "../auth/auth-service.js";
import { registerAuthHttp } from "../auth/http.js";
import type { DriveService } from "../drive/drive-service.js";
import { registerDriveHttp } from "../drive/http.js";
import { registerFavoritesHttp } from "../favorites/http.js";
import type { FavoriteService } from "../favorites/favorite-service.js";
import type { AppConfig } from "./config.js";
import type { AuditService } from "../audit/audit-service.js";
import { registerAuditHttp } from "../audit/http.js";
import type { ScholarlyRecordService } from "../research/service.js";
import type { DuplicateLookupService } from "../research/duplicate-lookup-service.js";
import type { LibraryService } from "../library/library-service.js";
import { registerLibraryHttp } from "../library/http.js";
import type { LibraryResourceRelationService } from "../library/resource-relations.js";
import type { CanonicalMetadataService } from "../metadata/metadata-service.js";
import type { CredentialResetService } from "../auth/credential-reset-service.js";
import type { SuggestionService } from "../suggestions/suggestion-service.js";
import type { DocumentTextService } from "../retrieval/document-text-service.js";
import type { DocumentSearchService } from "../retrieval/document-search-service.js";
import type { SharedReaderTextService } from "../retrieval/shared-reader-text-service.js";
import type { CitationService } from "../citation/citation-service.js";
import type { ScholarlyExportService } from "../citation/scholarly-export-service.js";
import type { CatalogBatchService } from "../catalog-batch/catalog-batch-service.js";
import type { WorkspaceService } from "../workspace/service.js";
import type { ResearchInbox } from "../workspace/research-inbox.js";
import type { SavedLibraryViews } from "../workspace/saved-library-views.js";
import type { DesktopOcrRetention } from "../local-ocr/desktop-retention.js";
import type { LocalOcrService } from "../local-ocr/service.js";
import type { AiGatewayService } from "../ai-gateway/service.js";
import type { ModelProviderRegistryService } from "../model-providers/service.js";
import type { AiConnectionService } from "../ai-gateway/connection-service.js";
import type { AiProbeService } from "../ai-gateway/probe-service.js";
import type { AiExecutionService } from "../ai-gateway/execution-service.js";
import type { ResearchSourcesService } from "../research-sources/service.js";
import { registerSystemStatusHttp } from "../operations/system-status-http.js";
import type { SystemStatusService } from "../operations/system-status-service.js";
import { registerStorageStatsHttp } from "../drive/storage-stats-http.js";
import type { StorageStatsService } from "../drive/storage-stats-service.js";
import { registerIntegrityHttp } from "../maintenance/integrity-http.js";
import type { IntegrityMonitorService } from "../maintenance/integrity-monitor.js";
import type { ManuscriptsService } from "../manuscripts/manuscripts-service.js";
import type { ResearchProjectsService } from "../manuscripts/projects-service.js";
import { type V1WorkstationHttpDeps } from "./v1-workstation-http.js";
import { type ScholarlyV2HttpDeps } from "./scholarly-v2-http.js";

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;

export const LOGGER_REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "res.headers.set-cookie",
  "body.password",
  "body.secret",
  "secret",
  "*.secret",
  "ciphertext",
  "*.ciphertext",
  "nonce",
  "*.nonce",
  "tag",
  "*.tag",
  "handle",
  "*.handle",
  "password",
  "*.password",
  "body.currentPassword",
  "currentPassword",
  "*.currentPassword",
  "body.newPassword",
  "newPassword",
  "*.newPassword",
  "body.token",
  "token",
  "*.token",
  "body.inviteToken",
  "inviteToken",
  "*.inviteToken",
  "rawToken",
  "*.rawToken",
  "sessionSecret",
  "*.sessionSecret",
  "accessKeyId",
  "*.accessKeyId",
  "accessKeySecret",
  "*.accessKeySecret",
  "stsToken",
  "*.stsToken",
  "signedUrl",
  "*.signedUrl",
  "download.url",
  "upload.url",
  "upload.fields",
  "authorization.url",
  "authorization.headers",
  "capability.token",
  "*.capability.token",
  "capabilityToken",
  "*.capabilityToken",
  "source.url",
  "*.source.url",
  "body.pairingCode",
  "pairingCode",
  "*.pairingCode",
  "body.deviceToken",
  "deviceToken",
  "*.deviceToken",
  "body.imageBase64",
  "imageBase64",
  "*.imageBase64",
  "body.probeResult",
  "probeResult",
  "*.probeResult",
  "body.result",
  "result",
  "*.result",
  "machine",
  "*.machine",
  "pages[*].text",
  "body.pages[*].text",
  "devicePageOcr.text",
  "body.devicePageOcr.text",
  "req.body.devicePageOcr.text",
  "body.message",
  "req.body.message",
  "req.body.pages[*].text",
  "body.correctedText",
  "correctedText",
  "*.correctedText",
  "fields.policy",
  "fields.Signature",
  "fields.signature",
  "fields.OSSAccessKeyId",
  "fields.x-oss-signature",
  "fields.x-oss-credential",
  "fields.x-oss-security-token",
] as const;

export { REQUEST_ID_HEADER };

function errorEnvelope(error: StableErrorCode): ApiErrorEnvelope {
  return { error };
}

function isApiRequest(url: string): boolean {
  return url === "/api" || url.startsWith("/api/") || url.startsWith("/api?");
}

function secureLogger(logger: FastifyServerOptions["logger"]): NonNullable<FastifyServerOptions["logger"]> {
  if (logger === false) {
    return false;
  }

  const base = logger === undefined || logger === true ? {} : logger;
  return {
    ...base,
    redact: { paths: [...LOGGER_REDACT_PATHS], censor: "[REDACTED]" },
  };
}

function routeTemplate(request: FastifyRequest): string {
  const route = request.routeOptions.url;
  return route ? route.split("?", 1)[0]! : "unmatched";
}

function safeErrorType(error: unknown): string {
  if (!(error instanceof Error) || !/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(error.name)) {
    return "Error";
  }

  return error.name;
}

export interface CreateAppOptions {
  deferResearchRoutes?: boolean;
  databaseDirectory?: import("../directory/directory-provider.js").DirectoryProvider;
  sharedSourceManifests?: {
    service: import("../research-sources/shared-manifests.js").SharedSourceManifestService;
    allowAdminWrites?: boolean;
  };
  productMode?: AppConfig["productMode"];
  logger?: FastifyServerOptions["logger"];
  auth?: {
    service: AuthService;
    appOrigin: string;
    environment: AppConfig["environment"];
    loginRateLimitMax?: number;
  };
  accounts?: { service: AccountAdministrationService; registrationRateLimitMax?: number };
  credentialReset?: { service: CredentialResetService; redemptionRateLimitMax?: number };
  announcements?: { service: AnnouncementService };
  drive?: {
    service: DriveService;
    completeUpload?: LibraryService["completeDefaultUpload"];
    completeMultipartUpload?: LibraryService["completeDefaultMultipartUpload"];
    getUploadStatus?: LibraryService["getDefaultUploadStatus"];
    createMultipartUpload?: LibraryService["createDefaultMultipartUpload"];
  };
  favorites?: { service: FavoriteService };
  audit?: { service: AuditService };
  research?: { service: ScholarlyRecordService; duplicateLookup?: DuplicateLookupService };
  libraries?: { service: LibraryService };
  resourceRelations?: { service: LibraryResourceRelationService };
  metadata?: { service: CanonicalMetadataService };
  suggestions?: { details?:import("../suggestions/cataloguing-details.js").DetailsReader; recordTiming?:import("../catalog-batch/phase-timing.js").RecordCatalogueTiming; service: SuggestionService; queue?:import("../suggestions/cataloguing-queue.js").CataloguingQueuePort; bootstrapSecret?: string | null };
  documentText?: { service: DocumentTextService; bootstrapSecret?: string | null };
  documentSearch?: { service: DocumentSearchService;processing?:import("../retrieval/library-text-processing.js").LibraryTextProcessing };
  sharedReaderText?: { service: SharedReaderTextService };
  citations?: { service: CitationService; scholarlyExport?: ScholarlyExportService };
  catalogBatch?: { service: CatalogBatchService };
  workspace?: { service: WorkspaceService; savedLibraryViews?: SavedLibraryViews; inbox?: ResearchInbox };
  localOcr?: { service: LocalOcrService; retention?: DesktopOcrRetention; contributions?: import("../local-ocr/contributions.js").OcrContributions };
  aiGateway?: { service: AiGatewayService };
  aiModelRegistry?: { service: ModelProviderRegistryService };
  ocrServices?: { service: import("../ocr-services/service.js").OcrServicesService };
  aiConnection?: { service: AiConnectionService };
  aiProbes?: { service: AiProbeService };
  aiExecution?: { service: AiExecutionService };
  researchSources?: { service: ResearchSourcesService };
  v1Workstation?: V1WorkstationHttpDeps;
  scholarlyV2?: ScholarlyV2HttpDeps;
  systemStatus?: { service: SystemStatusService };
  storageStats?: { service: StorageStatsService };
  integrityMonitor?: { service: IntegrityMonitorService };
  manuscripts?: { projects: ResearchProjectsService; manuscripts: ManuscriptsService };
  readinessCheck?: () => boolean;
}

export async function createApp(options: CreateAppOptions = {}): Promise<FastifyInstance> {
  if (!options.auth) {
    const { logger, productMode, readinessCheck, deferResearchRoutes, documentText, ...accountServices } = options;
    if (Object.values(accountServices).some(Boolean)) throw new Error("Account routes require authentication composition");
  }
  const app = Fastify({
    logger: secureLogger(options.logger),
    ajv: { customOptions: { removeAdditional: false } },
    bodyLimit: 16 * 1024,
    connectionTimeout: 10_000,
    logController: new LogController({ disableRequestLogging: true }),
    requestTimeout: 30_000,
    trustProxy: "127.0.0.1",
    // Correlation IDs are always minted server-side: a client-supplied header
    // is never trusted, so a browser-visible reference maps to exactly one
    // bounded server log line set (`reqId`) and cannot be forged or replayed.
    requestIdHeader: false,
    genReqId: () => randomUUID(),
  });

  app.addHook("onRequest", async (request, reply) => {
    if (!isApiRequest(request.url)) return;
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) reply.header(name, value);
    reply.header(REQUEST_ID_HEADER, request.id);
    // Revision 1 supports scoped passages, coverage, exact titles, selected queues and authored review.
    reply.header(WORKSTATION_PROTOCOL_HEADER, "1");
  });

  app.addHook("onResponse", async (request, reply) => {
    request.log.info(
      {
        event: "http.request_completed",
        method: request.method,
        route: routeTemplate(request),
        statusCode: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
      },
      "request completed",
    );
  });

  app.setNotFoundHandler(async (_request, reply) =>
    reply.code(404).send(errorEnvelope("not_found")),
  );

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error.validation || error.statusCode === 400) {
      void reply.code(400).send(errorEnvelope("invalid_request"));
      return;
    }

    if (error.statusCode === 413) {
      void reply.code(413).send(errorEnvelope("payload_too_large"));
      return;
    }

    if (error.statusCode === 415) {
      void reply.code(415).send(errorEnvelope("unsupported_media_type"));
      return;
    }

    if (error.statusCode === 429) {
      void reply.code(429).send(errorEnvelope("rate_limit_exceeded"));
      return;
    }

    request.log.error(
      {
        event: "http.unhandled_error",
        route: routeTemplate(request),
        errorType: safeErrorType(error),
      },
      "unhandled request error",
    );
    void reply.code(500).send(errorEnvelope("internal_error"));
  });

  app.get("/api/health", async () => ({
    status: "ok",
    service: "academiccloud-api",
  }));

  app.get("/api/ready", async (_request, reply) => {
    try {
      if (options.readinessCheck?.() ?? true) {
        return { status: "ready", service: "academiccloud-api" };
      }
    } catch {
      // The response remains stable and deliberately omits database details.
    }

    return reply.code(503).send({ status: "unavailable", service: "academiccloud-api" });
  });

  if (options.auth) {
    await registerAuthHttp(app, {
      authService: options.auth.service,
      appOrigin: options.auth.appOrigin,
      environment: options.auth.environment,
      ...(options.auth.loginRateLimitMax === undefined
        ? {}
        : { loginRateLimitMax: options.auth.loginRateLimitMax }),
      ...(options.credentialReset === undefined
        ? {}
        : { credentialResetService: options.credentialReset.service }),
      ...(options.credentialReset?.redemptionRateLimitMax === undefined
        ? {}
        : { credentialResetRateLimitMax: options.credentialReset.redemptionRateLimitMax }),
    });
  }

  if (options.drive) {
    await registerDriveHttp(
      app,
      options.drive.service,
      options.drive.completeUpload,
      options.drive.completeMultipartUpload,
      options.drive.getUploadStatus,
      options.drive.createMultipartUpload,
    );
  }

  if (options.accounts) {
    await registerAccountsHttp(app, {
      service: options.accounts.service,
      ...(options.credentialReset === undefined
        ? {}
        : { credentialResetService: options.credentialReset.service }),
      ...(options.accounts.registrationRateLimitMax === undefined
        ? {}
        : { registrationRateLimitMax: options.accounts.registrationRateLimitMax }),
    });
  }

  if (options.announcements) await registerAnnouncementsHttp(app, options.announcements.service);

  if (options.favorites) await registerFavoritesHttp(app, options.favorites.service);

  if (options.audit) await registerAuditHttp(app, options.audit.service);

  if (options.libraries) await registerLibraryHttp(app, options.libraries.service, options.metadata?.service);

  if (options.systemStatus) await registerSystemStatusHttp(app, options.systemStatus.service);

  if (options.storageStats) await registerStorageStatsHttp(app, options.storageStats.service);

  if (options.integrityMonitor) await registerIntegrityHttp(app, options.integrityMonitor.service);

  if (options.auth) {
    const { registerDatabaseDirectoryHttp } = await import("../directory/http.js");
    await registerDatabaseDirectoryHttp(app, options.databaseDirectory, options.sharedSourceManifests?.service);
    if (options.sharedSourceManifests) {
      const { registerSharedSourceManifestsHttp } = await import("../research-sources/shared-manifests-http.js");
      await registerSharedSourceManifestsHttp(app, options.sharedSourceManifests.service, {
        ...(options.sharedSourceManifests.allowAdminWrites !== undefined ? { allowAdminWrites: options.sharedSourceManifests.allowAdminWrites } : {}),
      });
    }
  }
  if (options.productMode === "cloud-drive") {
    const { registerLibraryOperations } = await import("./library-http.js");
    await registerLibraryOperations(app, options);
  } else if (!options.deferResearchRoutes) {
    const { registerResearchRoutes } = await import("./research-http.js");
    await registerResearchRoutes(app, options);
  }

  return app;
}
