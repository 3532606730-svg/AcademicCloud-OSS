import { registerLibraryOperations } from "./library-http.js";
import type { FastifyInstance } from "fastify";
import type { CreateAppOptions } from "./app.js";
import { registerResearchHttp } from "../research/http.js";
import { registerWorkspaceHttp } from "../workspace/http.js";
import { registerResearchInboxHttp } from "../workspace/research-inbox-http.js";
import { registerSavedLibraryViewsHttp } from "../workspace/saved-library-views-http.js";
import { registerReaderOcrHttp } from "../reader-ocr/http.js";
import { UnavailableReaderOcrBackend } from "../reader-ocr/port.js";
import { registerAiGatewayHttp } from "../ai-gateway/http.js";
import { registerModelProviderHttp } from "../model-providers/http.js";
import { registerOcrServicesHttp } from "../ocr-services/http.js";
import { registerAiConnectionHttp } from "../ai-gateway/connection-http.js";
import { registerAiProbeHttp } from "../ai-gateway/probe-http.js";
import { registerAiExecutionHttp } from "../ai-gateway/execution-http.js";
import { registerResearchSourcesHttp } from "../research-sources/http.js";
import { registerManuscriptsHttp } from "../manuscripts/http.js";
import { registerV1WorkstationHttp } from "./v1-workstation-http.js";
import { registerScholarlyV2Http } from "./scholarly-v2-http.js";

export async function registerResearchRoutes(app: FastifyInstance, options: CreateAppOptions) {
  if (options.auth) await registerReaderOcrHttp(app, new UnavailableReaderOcrBackend());
  if (options.research) await registerResearchHttp(app, options.research.service, options.research.duplicateLookup);
  await registerLibraryOperations(app, options);
  if (options.workspace) {
    await registerWorkspaceHttp(app, options.workspace.service);
    if (options.workspace.savedLibraryViews) await registerSavedLibraryViewsHttp(app, options.workspace.savedLibraryViews);
    if (options.workspace.inbox) await registerResearchInboxHttp(app, options.workspace.inbox);
  }
  if (options.aiGateway) await registerAiGatewayHttp(app, options.aiGateway.service);
  if (options.aiModelRegistry) await registerModelProviderHttp(app, options.aiModelRegistry.service);
  if (options.ocrServices) await registerOcrServicesHttp(app, options.ocrServices.service);
  if (options.aiConnection) await registerAiConnectionHttp(app, options.aiConnection.service);
  if (options.aiProbes) await registerAiProbeHttp(app, options.aiProbes.service);
  if (options.aiExecution) await registerAiExecutionHttp(app, options.aiExecution.service);
  if (options.researchSources) await registerResearchSourcesHttp(app, options.researchSources.service);
  if (options.manuscripts) await registerManuscriptsHttp(app, options.manuscripts.projects, options.manuscripts.manuscripts);
  if (options.v1Workstation) await registerV1WorkstationHttp(app, options.v1Workstation);
  if (options.scholarlyV2) await registerScholarlyV2Http(app, options.scholarlyV2);

}
