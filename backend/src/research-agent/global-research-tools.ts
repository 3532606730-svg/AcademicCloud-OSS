import type { DirectoryProvider } from "../directory/directory-provider.js";
import { handbookSearchInput, handbookSearchTarget } from "../directory/handbook-search-targets.js";
import { listGlobalAcademicDatabaseCatalog, matchingWords, type DatabaseRegion, type GlobalDatabaseCatalogEntry } from "../research-sources/global-catalog.js";
import { ResearchSourceError } from "../research-sources/model.js";
import type { ResearchSourcesService } from "../research-sources/service.js";
import { PUBLIC_WEBPAGE_TOTAL_MS } from "../research-sources/ports.js";
import { MAX_WEBPAGE_WINDOW } from "../research-sources/public-web.js";
import type { CoreExecutionContext, Json } from "./contracts.js";
import { providerJson } from "./provider-model.js";
import type { ResearchAgentStore } from "./store.js";
import { ResearchToolError, type RegisteredResearchTool } from "./tool-registry.js";
import { parseBoundedToolObject } from "./tool-input.js";
import { FEDERATED_TOOL_VERSION, recheckExternalSearch } from "./external-search-records.js";
import type { FederatedSearchInput, FederatedSearchResponse } from "../research-sources/federated-search.js";

export const LIST_GLOBAL_ACADEMIC_DATABASES_TOOL = "list_global_academic_databases";
export const SEARCH_DATABASE_DIRECTORY_TOOL = "search_database_directory";
export const FEDERATED_ACADEMIC_SEARCH_TOOL = "federated_academic_search";
export const READ_PUBLIC_WEBPAGE_TOOL = "read_public_webpage";

export const GLOBAL_WEB_RESEARCH_TOOLS: ReadonlySet<string> = new Set([
  FEDERATED_ACADEMIC_SEARCH_TOOL,
  READ_PUBLIC_WEBPAGE_TOOL,
]);

type GlobalSourcesPort = Partial<Pick<ResearchSourcesService, "catalog" | "federatedSearch" | "readPublicWebpage" | "settings">>;
const json = (value: unknown): Json => JSON.parse(providerJson(value)) as Json;
const idSchema: Json = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$", maxLength: 128 };

function requireWebEnabled(store: ResearchAgentStore, context: CoreExecutionContext): void {
  store.inRunTransaction(context, (run) => {
    const { scope, webEnabled } = run.envelope;
    if (webEnabled !== true || scope.kind === "reader_page" || scope.kind === "reader_selection") {
      throw new ResearchToolError("tool_not_allowed");
    }
  });
}

function mapErr(error: unknown): never {
  if (error instanceof ResearchSourceError) {
    if (error.code === "invalid_input") throw new ResearchToolError("invalid_input");
    if (error.code === "not_found") throw new ResearchToolError("not_found_or_forbidden");
    if (error.code === "connection_busy") throw new ResearchToolError("budget_exhausted");
    if (error.code === "concurrent_change") throw new ResearchToolError("source_changed");
    throw new ResearchToolError("capability_unavailable");
  }
  throw error;
}

/** One line per database, so the whole catalogue fits one or two calls. */
const briefDatabase = ({ key, name, nativeName, region, domain, provenanceTier, authModel, defaultFederated, capabilities }: GlobalDatabaseCatalogEntry) => ({
  key, name, ...(nativeName !== name && { nativeName }), region, domain: domain.length > 90 ? domain.slice(0, 89) + "…" : domain,
  ...(provenanceTier === "public_web" && { provenanceTier }), authModel, ...(defaultFederated && { defaultFederated }),
  supports: Object.entries(capabilities).flatMap(([capability, level]) => level === "supported" ? [capability] : []),
});

export function createGlobalCatalogListTool(
  paged: boolean,
  now: () => Date = () => new Date(),
  catalog = listGlobalAcademicDatabaseCatalog,
): RegisteredResearchTool {
  const listCatalogTool: RegisteredResearchTool = {
    definition: {
      name: LIST_GLOBAL_ACADEMIC_DATABASES_TOOL,
      version: paged ? "global_academic_catalog_v2" : "global_academic_catalog_v1",
      description: paged ? "List the academic databases AcademicCloud knows, with their database keys, access requirements and capabilities. Without query every database is listed briefly. With query (a key, name or subject words) the best matches come first with full details. Follow nextAfterKey with the same filters to see more. The list works offline and queries no database."
        : "Find available academic databases by region, name or subject and inspect their database keys, access requirements, bibliographic search, abstract, fulltext, page locator and citation verification capabilities.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          region: { enum: ["global", "chinese", "classical_chinese", "public_web"] },
          authModel: { enum: ["free", "optional_key", "institutional_or_key"] },
          ...(paged ? { afterKey: idSchema, limit: { type: "integer", minimum: 1, maximum: 200 } } : {}),
          query: { type: "string", minLength: 1, maxLength: 120 },
        },
      },
      outputSchema: {
        type: "object",
        required: ["observation", "observedAt", "total", "databases"],
        additionalProperties: false,
        properties: {
          observation: { const: "global_academic_database_catalog" },
          observedAt: { type: "string" },
          total: { type: "integer", minimum: 0 },
          databases: { type: "array", items: { type: "object" } },
          ...(paged ? { nextAfterKey: { type: ["string", "null"] } } : {}),
        },
      },
      effect: "read",
      requiredPermissions: ["external_sources:read"],
      timeoutMs: 5_000,
      maxOutputBytes: 65_536,
      replay: "reauthorize_read",
    },
    parse(input) {
      return parseBoundedToolObject(input, listCatalogTool.definition.inputSchema);
    },
    execute(_context, raw) {
      const obj = raw as { region?: DatabaseRegion; authModel?: string; query?: string; afterKey?: string; limit?: number };
      const entries = catalog({
        ...(obj.region ? { region: obj.region } : {}),
        ...(obj.authModel ? { authModel: obj.authModel } : {}),
        ...(obj.query ? { query: obj.query } : {}),
      });
      // Search results keep their order: the cursor names the last database shown, wherever it stands.
      const ordered = paged && !obj.query ? [...entries].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0) : entries;
      const shown = paged && obj.afterKey ? ordered.findIndex(entry => entry.key === obj.afterKey) : -1;
      if (paged && obj.afterKey && shown < 0) throw new ResearchToolError("source_changed");
      const candidates = ordered.slice(shown + 1);
      const databases = [];
      let pageBytes = 0;
      for (const entry of candidates.slice(0, paged ? obj.limit ?? (obj.query ? 24 : 200) : candidates.length)) {
        const { key, name, nativeName, region, domain, provenanceTier, authModel, authGuidance,
          defaultFederated, officialPortalUrl, capabilities } = entry;
        const row = paged && !obj.query ? briefDatabase(entry) : { key, name, nativeName, region, domain, provenanceTier, authModel, authGuidance,
          defaultFederated, officialPortalUrl, capabilities };
        const bytes = Buffer.byteLength(JSON.stringify(row)) + 1;
        // Reserve room for the wrapper and cursor. An oversized entry must still be discoverable.
        if (paged && pageBytes + bytes > 60_000) {
          if (!databases.length) {
            databases.push({ key, name: name.slice(0, 160), nativeName: nativeName.slice(0, 160), region,
              provenanceTier, authModel, defaultFederated, capabilities, detailsTruncated: true });
          }
          break;
        }
        databases.push(row);
        pageBytes += bytes;
      }
      return {
        ok: true,
        value: json({
          observation: "global_academic_database_catalog",
          observedAt: now().toISOString(),
          total: entries.length,
          databases,
          ...(paged ? { nextAfterKey: candidates.length > databases.length ? databases.at(-1)!.key : null } : {}),
        }),
        receiptIds: [], operationReceiptId: null,
      };
    },
    revalidate() {},
  };
  return listCatalogTool;
}

export function createGlobalResearchTools(
  store: ResearchAgentStore,
  researchSources?: GlobalSourcesPort,
  now: () => Date = () => new Date(),
  directory: DirectoryProvider = async () => (await import("../directory/database-directory.js")).DATABASE_DIRECTORY,
): RegisteredResearchTool[] {
  const listCatalogTool = createGlobalCatalogListTool(true, now, researchSources?.catalog?.bind(researchSources));
  const directoryTool: RegisteredResearchTool = {
    definition: {
      name: SEARCH_DATABASE_DIRECTORY_TOOL,
      version: "handbook_directory_search_v1",
      description: "Search AcademicCloud's built-in 721-entry《中国史研究数据库手册》directory of Chinese history, classical texts, archives, epigraphy, gazetteers, and overseas Sinology databases by keyword, chapter, or section. Works offline and returns authoritative database names, chapters, pages, and official portal URLs.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          query: { type: "string", minLength: 1, maxLength: 120 },
          chapter: { type: "string", minLength: 1, maxLength: 80 },
          limit: { type: "integer", minimum: 1, maximum: 30 },
        },
      },
      outputSchema: {
        type: "object",
        required: ["observation", "totalDirectoryEntries", "matchedCount", "entries"],
        additionalProperties: false,
        properties: {
          observation: { const: "handbook_database_directory_search" },
          totalDirectoryEntries: { type: "integer", minimum: 0 },
          matchedCount: { type: "integer", minimum: 0 },
          entries: { type: "array", items: { type: "object" } },
        },
      },
      effect: "read",
      requiredPermissions: ["external_sources:read"],
      timeoutMs: 15_000,
      maxOutputBytes: 65_536,
      replay: "reauthorize_read",
    },
    parse(input) {
      return parseBoundedToolObject(input, directoryTool.definition.inputSchema);
    },
    async execute(context, raw) {
      const obj = raw as { query?: string; chapter?: string; limit?: number };
      const handbook = await directory(context.authenticatedAccountId);
      if (!handbook) throw new ResearchToolError("capability_unavailable");
      const chapter = obj.chapter?.trim().toLowerCase() ?? "";
      const limit = Math.max(1, Math.min(30, obj.limit ?? 15));
      const matched = matchingWords(handbook.entries.filter(entry => !chapter || entry.places.some(place => place.chapter.toLowerCase().includes(chapter))),
        obj.query, entry => `${entry.name} ${entry.urls.join(" ")} ${entry.places.map(place => `${place.chapter} ${place.section}`).join(" ")}`);
      return {
        ok: true,
        value: json({
          observation: "handbook_database_directory_search",
          totalDirectoryEntries: handbook.entries.length,
          matchedCount: matched.length,
          entries: matched.slice(0, limit).map((entry) => {
            const target = handbookSearchTarget(entry);
            return {
              id: entry.id, name: entry.name, urls: entry.urls, places: entry.places,
              ...(target ? { catalogSearch: { handbookEntryId: entry.id, databaseKey: target.sourceKey, scope: target.scope } } : {}),
            };
          }),
        }),
        receiptIds: [],
        operationReceiptId: null,
      };
    },
    revalidate() {},
  };

  const federatedTool: RegisteredResearchTool = {
    definition: {
      name: FEDERATED_ACADEMIC_SEARCH_TOOL,
      version: FEDERATED_TOOL_VERSION,
      description: "Search the global academic database catalog and authorized configured sources. Select databaseKeys returned by list_global_academic_databases to search a particular collection, such as Internet Archive historical item metadata. Results retain source identifiers and distinguish academic_database from public_web. Requires webEnabled=true.",
      inputSchema: {
        type: "object",
        required: ["query"],
        additionalProperties: false,
        properties: {
          query: { type: "string", minLength: 1, maxLength: 300, description: "For ctext_catalog, send a title to find catalogue entries, or a CTP URN returned by that search to look up one edition. CTP reader links are for human navigation. For princeton_eastasian_chinese_books, search a phrase or look up one returned ARK for its edition, rights and official IIIF manifest. For bodleian_chinese_collection, use the returned bodleian:UUID to inspect a copy or append /N to select its Nth image and rights statement." },
          databaseKeys: { type: "array", minItems: 1, maxItems: 8, uniqueItems: true, items: idSchema },
          handbookEntryId: { type:"string", pattern:"^hb-[0-9a-f]{10}$", description:"To search a specific collection from search_database_directory, pass its catalogSearch.handbookEntryId and your search terms. Core applies the same collection limits as the handbook button." },
          cbetaSearchMode: { type: "string", enum: ["catalog", "fulltext"], description: "With cbeta_canon selected, catalog searches a scripture title or exact work ID (e.g. T0251); fulltext (default) searches occurrences in texts. Both return bibliographic records and official reader links." },
          includeConfiguredSources: { type: "boolean" },
          includePublicWeb: { type: "boolean" },
          maxResultsPerSource: { type: "integer", minimum: 1, maximum: 20 },
        },
      },
      outputSchema: {
        type: "object",
        required: ["observation", "query", "retrievedAt", "provenanceSummary", "academicDatabaseResults", "publicWebResults", "sourceStatuses"],
        additionalProperties: false,
        properties: {
          observation: { const: "federated_academic_search_result" },
          query: { type: "string" },
          retrievedAt: { type: "string" },
          provenanceSummary: { type: "object" },
          academicDatabaseResults: { type: "array", items: { type: "object" } },
          publicWebResults: { type: "array", items: { type: "object" } },
          sourceStatuses: { type: "array", items: { type: "object" } },
        },
      },
      effect: "read",
      requiredPermissions: ["external_sources:read"],
      timeoutMs: 30_000,
      maxOutputBytes: 262_144,
      replay: "reauthorize_read",
    },
    parse(input) {
      return parseBoundedToolObject(input, federatedTool.definition.inputSchema);
    },
    async execute(context, raw) {
      requireWebEnabled(store, context);
      if (!researchSources?.federatedSearch) throw new ResearchToolError("capability_unavailable");
      const {handbookEntryId, ...obj} = raw as unknown as FederatedSearchInput & {handbookEntryId?:string};
      let search: FederatedSearchInput = obj;
      if (handbookEntryId) {
        if (!obj.query.trim()) throw new ResearchToolError("invalid_input");
        const handbook = await directory(context.authenticatedAccountId);
        if (!handbook) throw new ResearchToolError("capability_unavailable");
        const entry = handbook.entries.find(row => row.id === handbookEntryId);
        const target = entry && handbookSearchTarget(entry);
        if (!target) throw new ResearchToolError("not_found_or_forbidden");
        const scoped = handbookSearchInput(target, obj.query, obj.maxResultsPerSource ?? 8);
        if (obj.includePublicWeb || (obj.databaseKeys && (obj.databaseKeys.length !== 1 || obj.databaseKeys[0] !== target.sourceKey))
          || (obj.cbetaSearchMode && obj.cbetaSearchMode !== scoped.cbetaSearchMode)) throw new ResearchToolError("invalid_input");
        search = obj.includeConfiguredSources === false ? {...scoped, includeConfiguredSources:false} : scoped;
        requireWebEnabled(store, context);
      }
      try {
        const res = await researchSources.federatedSearch(context.authenticatedAccountId, search, context.signal);
        requireWebEnabled(store, context);
        return {
          ok: true,
          value: json({ observation: "federated_academic_search_result", ...res }),
          receiptIds: [],
          operationReceiptId: null,
        };
      } catch (error) {
        mapErr(error);
      }
    },
    revalidate(context, _input, result) {
      requireWebEnabled(store, context);
      if (!result.ok) return;
      try {
        recheckExternalSearch(context.authenticatedAccountId, result.value as unknown as FederatedSearchResponse,
          researchSources?.settings && (() => researchSources.settings!(context.authenticatedAccountId)));
      } catch (error) { mapErr(error); }
    },
  };

  const readWebTool: RegisteredResearchTool = {
    definition: {
      name: READ_PUBLIC_WEBPAGE_TOOL,
      version: "public_webpage_read_v1",
      description: "Read the main article text and scholarly meta tags (OpenGraph, Dublin Core, Highwire citation_*) from a public HTTPS webpage using @mozilla/readability behind SSRF/egress guards. Results are strictly tagged provenanceTier='public_web' (Part 2 supplemental web material, never presented as an academic database or local library holding). Requires webEnabled=true. "
        + `One call returns up to ${MAX_WEBPAGE_WINDOW} characters. To read on, pass nextStartCharacter as startCharacter. Add expectedTextSha256 only to refuse a page that changed between two windows.`,
      inputSchema: {
        type: "object",
        required: ["url"],
        additionalProperties: false,
        properties: {
          url: { type: "string", minLength: 10, maxLength: 2048 },
          startCharacter: { type: "integer", minimum: 0, maximum: 10_000_000 },
          maxCharacters: { type: "integer", minimum: 1, maximum: 1_000_000 },
          expectedTextSha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
        },
      },
      outputSchema: {
        type: "object",
        required: ["observation", "readId", "url", "retrievedAt", "provenanceTier", "readingDepth", "status", "document"],
        additionalProperties: false,
        properties: {
          observation: { const: "public_webpage_read_result" },
          readId: { type: "string" },
          url: { type: "string" },
          retrievedAt: { type: "string" },
          provenanceTier: { const: "public_web" },
          readingDepth: { const: "webpage_text" },
          status: { type: "string" },
          document: { anyOf: [{ type: "null" }, { type: "object" }] },
        },
      },
      effect: "read",
      requiredPermissions: ["external_sources:read"],
      timeoutMs: PUBLIC_WEBPAGE_TOTAL_MS + 5_000,
      maxOutputBytes: 131_072,
      replay: "reauthorize_read",
    },
    parse(input) {
      return parseBoundedToolObject(input, readWebTool.definition.inputSchema);
    },
    async execute(context, raw) {
      requireWebEnabled(store, context);
      if (!researchSources?.readPublicWebpage) throw new ResearchToolError("capability_unavailable");
      const obj = raw as { url: string; startCharacter?: number; maxCharacters?: number; expectedTextSha256?: string };
      try {
        const res = await researchSources.readPublicWebpage(context.authenticatedAccountId, obj, context.signal);
        requireWebEnabled(store, context);
        return {
          ok: true,
          value: json({ observation: "public_webpage_read_result", ...res }),
          receiptIds: [],
          operationReceiptId: null,
        };
      } catch (error) {
        mapErr(error);
      }
    },
    revalidate(context) {
      requireWebEnabled(store, context);
    },
  };

  return [listCatalogTool, directoryTool, federatedTool, readWebTool];
}
