import { recordPhaseTiming } from "../catalog-batch/phase-timing.js";
import { OcrContributions } from "../local-ocr/contributions.js";
import { DesktopOcrRetention } from "../local-ocr/desktop-retention.js";
import { LocalOcrService, type LocalOcrCloudDeps } from "../local-ocr/service.js";
import { SqliteLocalOcrRepository } from "../persistence/sqlite/local-ocr-repository.js";
import { CanonicalMetadataService } from "../metadata/metadata-service.js";
import { DuplicateLookupService } from "../research/duplicate-lookup-service.js";
import { DocumentTextService } from "../retrieval/document-text-service.js";
import { SqliteDocumentTextRepository } from "../persistence/sqlite/document-text-repository.js";
import { DocumentSearchService } from "../retrieval/document-search-service.js";
import { LibraryTextProcessing } from "../retrieval/library-text-processing.js";
import { SharedReaderTextService } from "../retrieval/shared-reader-text-service.js";
import { CitationService } from "../citation/citation-service.js";
import { ScholarlyExportService } from "../citation/scholarly-export-service.js";
import { CatalogBatchService } from "../catalog-batch/catalog-batch-service.js";
import { SuggestionService } from "../suggestions/suggestion-service.js";
import { cataloguePages } from "../retrieval/catalogue-pages.js";
import { catalogueDetails } from "../suggestions/cataloguing-details.js";
import { LibraryCataloguingQueue } from "../suggestions/cataloguing-queue.js";
import { LibraryResourceRelationService } from "../library/resource-relations.js";
import { SqliteLibraryResourceRelationRepository } from "../persistence/sqlite/library-resource-relations.js";
import type { FastifyInstance } from "fastify";
import type { DriveComposition } from "./application.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { SqlitePersistence } from "../persistence/sqlite/persistence.js";
import type { StorageAdapter } from "../storage/storage-adapter.js";
import type { DerivedComputeRuntime } from "../compute/github-actions-dispatcher.js";

/** Operations on the authoritative library are shared by Drive and the combined Core. */
export function composeLibraryOperations(database: SqliteDatabase, persistence: SqlitePersistence, storage: StorageAdapter,
  drive: DriveComposition, appOrigin: string, computeRuntime: DerivedComputeRuntime, cloudOcr?: LocalOcrCloudDeps, deviceOnly = false) {
  const { driveService, libraryService } = drive;
  const duplicateLookupService = new DuplicateLookupService({ database, persistence });
  const canonicalMetadataService = new CanonicalMetadataService(persistence);
  const documentTextRepository = new SqliteDocumentTextRepository(database);
  const documentSearchService = new DocumentSearchService(libraryService, documentTextRepository);
  const libraryTextProcessing = new LibraryTextProcessing(database, libraryService);
  const readerSourceAuthority = { canRead: (accountId: string, resourceId: string, sourceId: string) =>
    driveService.canRead(accountId, resourceId, sourceId) || libraryService.canRead(accountId, resourceId, sourceId) };
  const sharedReaderTextService = new SharedReaderTextService(documentTextRepository, readerSourceAuthority);
  const citationService = new CitationService(canonicalMetadataService);
  const scholarlyExportService = new ScholarlyExportService({
    database,
    libraries: libraryService,
    metadata: canonicalMetadataService,
  });
  const catalogBatchService = new CatalogBatchService({
    persistence,
    storage,
    coreBaseUrl: appOrigin,
  });
  const suggestionService = new SuggestionService({
    cataloguePages: file => cataloguePages(database, file),
    persistence,
    storage,
    metadata: canonicalMetadataService,
    dispatcher: computeRuntime.dispatcher,
    coreBaseUrl: computeRuntime.coreBaseUrl,
  });
  const cataloguingQueue = new LibraryCataloguingQueue(database,persistence,libraryService,suggestionService);
  libraryService.setHoldingAdmissionRecorder((repositories, actor, libraryId, fileId, now) => {
    suggestionService.recordAdmission(repositories, actor, libraryId, fileId, now);
  });
  libraryService.setHoldingAvailableListener(async () => { await suggestionService.reconcileUndispatchedJobs(); });
  const resourceRelations = new LibraryResourceRelationService(persistence, new SqliteLibraryResourceRelationRepository(database),
    undefined, undefined, duplicateLookupService);
  const localOcrService = new LocalOcrService(persistence, new SqliteLocalOcrRepository(database), drive.workspaceRepository, undefined, storage, cloudOcr, deviceOnly);
  const options = {
    localOcr: { service: localOcrService,
      ...(!deviceOnly && { contributions: new OcrContributions(database,persistence,localOcrService,documentTextRepository) }),
      retention: new DesktopOcrRetention(database, persistence, localOcrService) },
    metadata: { service: canonicalMetadataService },
    suggestions: { details:catalogueDetails(database,persistence), recordTiming:recordPhaseTiming.bind(null,database), service: suggestionService, queue:cataloguingQueue, bootstrapSecret: computeRuntime.bootstrapSecret },
    documentText: { service: new DocumentTextService(documentTextRepository, storage), bootstrapSecret: computeRuntime.bootstrapSecret },
    documentSearch: { service: documentSearchService, processing: libraryTextProcessing },
    sharedReaderText: { service: sharedReaderTextService },
    citations: { service: citationService, scholarlyExport: scholarlyExportService },
    catalogBatch: { service: catalogBatchService },
    resourceRelations: { service: resourceRelations },
  };
  return { options, canonicalMetadataService, documentTextRepository, documentSearchService, libraryTextProcessing, citationService, duplicateLookupService, resourceRelations };
}

export function reconcileLibraryJobs(app: FastifyInstance, suggestionService: SuggestionService) {
  const jobDeadlineSweep = setInterval(() => {
    try {
      suggestionService.recoverExpiredLocalPullLeases();
      suggestionService.expireDueJobs();
      void suggestionService.reconcileUndispatchedJobs();
    } catch {
      // A maintenance sweep must never become a Core availability boundary.
      // Per-request reads run the same durable expiry transition, so a later
      // healthy database interaction safely converges stale jobs.
    }
  }, 60_000);
  jobDeadlineSweep.unref();
  // Close the admission-to-provider hand-off gap promptly after startup.
  // The recurring sweep remains the durable recovery path for later crashes.
  suggestionService.recoverExpiredLocalPullLeases();
  void suggestionService.reconcileUndispatchedJobs();
  app.addHook("onClose", async () => { clearInterval(jobDeadlineSweep); });
}
