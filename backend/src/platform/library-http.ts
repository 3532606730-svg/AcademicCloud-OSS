import type { FastifyInstance } from "fastify";
import type { CreateAppOptions } from "./app.js";
import { registerLibraryResourceRelationsHttp } from "../library/resource-relations-http.js";
import { registerMetadataHttp } from "../metadata/http.js";
import { registerCataloguingDetails } from "../suggestions/cataloguing-details.js";
import { registerSuggestionHttp } from "../suggestions/http.js";
import { registerDocumentTextHttp } from "../retrieval/document-text-http.js";
import { registerDocumentSearchHttp } from "../retrieval/document-search-http.js";
import { registerSharedReaderTextHttp } from "../retrieval/shared-reader-text-http.js";
import { registerCitationHttp } from "../citation/http.js";
import { registerCatalogBatchHttp } from "../catalog-batch/http.js";
import { registerDesktopRetentionHttp, registerOcrContributions } from "../local-ocr/desktop-retention-http.js";
import { registerLocalOcrHttp } from "../local-ocr/http.js";

export async function registerLibraryOperations(app: FastifyInstance, options: CreateAppOptions) {
  if (options.resourceRelations) await registerLibraryResourceRelationsHttp(app, options.resourceRelations.service);
  if (options.metadata) await registerMetadataHttp(app, options.metadata.service);
  if (options.suggestions) {
    if (options.suggestions.details) registerCataloguingDetails(app,options.suggestions.details);
    await registerSuggestionHttp(app, options.suggestions.service, {
      bootstrapSecret: options.suggestions.bootstrapSecret ?? null,
      ...(options.suggestions.recordTiming && {recordTiming:options.suggestions.recordTiming}),
      ...(options.suggestions.queue && {queue:options.suggestions.queue}),
    });
  }
  if (options.documentText) await registerDocumentTextHttp(app, options.documentText.service, { bootstrapSecret: options.documentText.bootstrapSecret ?? null });
  if (options.documentSearch) await registerDocumentSearchHttp(app, options.documentSearch.service,options.documentSearch.processing);
  if (options.sharedReaderText) await registerSharedReaderTextHttp(app, options.sharedReaderText.service);

  if (options.citations) await registerCitationHttp(app, options.citations.service, options.citations.scholarlyExport);
  if (options.catalogBatch) await registerCatalogBatchHttp(app, options.catalogBatch.service);
  if (options.localOcr) {
    await registerLocalOcrHttp(app, options.localOcr.service);
    if (options.localOcr.contributions) await registerOcrContributions(app,options.localOcr.contributions);
    if (options.localOcr.retention) await registerDesktopRetentionHttp(app, options.localOcr.retention);
  }
}
