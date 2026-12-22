import { DriveClient } from "./api.ts";
import { desktopHost } from "./desktop-host.ts";
import { workstationTransport } from "./workstation-transport.ts";
import { createWorkspaceApi } from "./workspace-api.ts";
import { createSavedLibraryViewsApi } from "./saved-library-views-api.ts";
import { createResearchInboxApi } from "./research-inbox-api.ts";
import { createLibraryResourceRelationsApi } from "./library-resource-relations-api.ts";
import { createLocalOcrApi } from "./local-ocr-api.ts";
import { createAgentOperationsApi } from "./agent-operations-api.ts";
import { createAgentContextApi } from "./agent-context-api.ts";
import { createAgentSessionApi } from "./agent-session.ts";
import { createAiGatewayApi } from "./ai-gateway-api.ts";
import { createResearchSourcesApi } from "./research-sources-api.ts";
import { createV1WorkstationApi } from "./v1-workstation-api.ts";
import { createScholarlyV2Api } from "./scholarly-v2-api.ts";
import { createDocumentTextApi } from "./document-text-api.ts";
import { createDatabaseDirectoryApi } from "./database-directory-api.ts";
import { createManuscriptsApi } from "./manuscript-api.ts";

export class ApiClient extends DriveClient {
  readonly workspace = createWorkspaceApi(this.request);
  readonly savedLibraryViews = createSavedLibraryViewsApi(this.request);
  readonly researchInbox = createResearchInboxApi(this.request);
  readonly resourceRelations = createLibraryResourceRelationsApi(this.request);
  readonly localOcr = createLocalOcrApi(this.request);
  readonly agentOperations = createAgentOperationsApi(this.request);
  readonly agentContext = createAgentContextApi(this.request);
  readonly agentSession = createAgentSessionApi(this.request);
  readonly aiGateway = createAiGatewayApi(this.request);
  readonly researchSources = createResearchSourcesApi(this.request);
  readonly v1Workstation = createV1WorkstationApi(this.request);
  readonly scholarlyV2 = createScholarlyV2Api(this.request);
  readonly documentText = createDocumentTextApi(this.request);
  readonly databaseDirectory = createDatabaseDirectoryApi(this.request);
  readonly manuscripts = createManuscriptsApi(this.request, (input, init) => this.fetcher(input, init));
}

export function createWorkstationApi(options: ConstructorParameters<typeof DriveClient>[0] = {}) {
  const host = desktopHost();
  const device = host?.localCore ?? host?.deviceSettings;
  return new ApiClient(device ? { ...options, fetcher: workstationTransport(device,
    options.fetcher ?? globalThis.fetch.bind(globalThis), window.location.origin) } : options);
}
