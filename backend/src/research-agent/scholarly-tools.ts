import { LOCAL_RESEARCH_LIMITS, normalizeChronologyInput, normalizeCollationInput } from "@academiccloud/compute-contracts/local-research";
import type { AuthenticatedAccount } from "../auth/auth-service.js";
import {
  CITATION_LOCATOR_TYPES,
  CITATION_STYLES,
  CitationError,
  normalizeCitationRequest,
  type CitationRequest,
} from "../citation/citation.js";
import { CitationService, type OfflineCitation } from "../citation/citation-service.js";
import { sourceMatchesFile } from "../drive/document-source.js";
import { LibraryError } from "../library/library-service.js";
import { MetadataError } from "../metadata/metadata-service.js";
import type { Persistence } from "../persistence/contracts.js";
import { WorkspaceError } from "../workspace/model.js";
import type { InboxState, ResearchInbox } from "../workspace/research-inbox.js";
import type { SavedLibraryViews } from "../workspace/saved-library-views.js";
import {
  CHRONOLOGY_DATASET_NOTE,
  CHRONOLOGY_DATASET_VERSION,
  ceToHistorical,
  ganzhiLookup,
  hijriYearToCeRange,
  reignToCe,
} from "./chronology.js";
import { COLLATION_LIMITS, collateWitness } from "./collation.js";
import type { CoreExecutionContext, Json, SourceVersion, ToolDefinition, ToolResult } from "./contracts.js";
import { ResearchIndexedReadError, type ResearchIndexedReader } from "./indexed-reader.js";
import { usesV40Tools } from "./research-instructions.js";
import { sameResearchSource, ResearchProjectScopeError, type ResearchProjectScope } from "./project-scope.js";
import { providerId, providerInteger, providerJson, providerObject, providerString } from "./provider-model.js";
import {
  COLLATE_TEXTUAL_WITNESSES_TOOL,
  CONVERT_HISTORICAL_DATE_TOOL,
  FORMAT_SCHOLARLY_CITATION_TOOL,
  LIST_RESEARCH_INBOX_TOOL,
  LIST_SAVED_LIBRARY_VIEWS_TOOL,
  RUN_SAVED_LIBRARY_VIEW_TOOL,
} from "./scholarly-tools-contract.js";
import type { ResearchAgentStore, ResearchAgentPrincipal } from "./store.js";
import { ResearchToolError, type RegisteredResearchTool } from "./tool-registry.js";

const MAX_WITNESS_TEXT_CHARS = LOCAL_RESEARCH_LIMITS.witnessTextChars;
const MAX_WITNESSES = LOCAL_RESEARCH_LIMITS.witnesses;
const COLLATION_OUTPUT_BYTES = 131_072;
const MAX_VIEW_RESULTS = 25;
const DEFAULT_VIEW_RESULTS = 15;
const MAX_INBOX_ITEMS = 50;
const DEFAULT_INBOX_ITEMS = 20;
const INBOX_STATES: readonly InboxState[] = ["pending", "project", "archived", "discarded"];

const identifierSchema: Json = { type: "string", minLength: 1, maxLength: 128 };
const sourceSchema: Json = {
  type: "object",
  additionalProperties: false,
  required: ["resourceId", "sourceId", "artifactId", "artifactVersionId"],
  properties: {
    resourceId: identifierSchema,
    sourceId: identifierSchema,
    artifactId: identifierSchema,
    artifactVersionId: identifierSchema,
  },
};

function makeDefinition(
  name: string,
  description: string,
  inputSchema: Json,
  outputSchema: Json,
  maxOutputBytes = 131_072,
): ToolDefinition {
  return {
    name,
    version: "1",
    effect: "read",
    replay: "reauthorize_read",
    description,
    inputSchema,
    outputSchema,
    requiredPermissions: ["source:read"],
    timeoutMs: 15_000,
    maxOutputBytes,
  };
}

function asJson(value: unknown): Json {
  return JSON.parse(JSON.stringify(value)) as Json;
}

function ok(value: unknown): ToolResult<Json> {
  return { ok: true, value: asJson(value), receiptIds: [], operationReceiptId: null };
}

function principalOf(context: CoreExecutionContext): ResearchAgentPrincipal {
  return { accountId: context.authenticatedAccountId, authRevision: context.authRevision };
}

function resolveLiveActor(persistence: Persistence, context: CoreExecutionContext): AuthenticatedAccount {
  const account = persistence.repositories.accounts.findById(context.authenticatedAccountId);
  if (!account || account.state !== "active" || account.authRevision !== context.authRevision) {
    throw new ResearchToolError("unauthenticated");
  }
  return { id: account.id, loginName: account.loginName, role: account.role };
}

function parseSourceVersion(value: unknown): SourceVersion {
  providerObject(value, ["resourceId", "sourceId", "artifactId", "artifactVersionId"]);
  providerId(value.resourceId);
  providerId(value.sourceId);
  providerId(value.artifactId);
  providerId(value.artifactVersionId);
  return {
    resourceId: value.resourceId,
    sourceId: value.sourceId,
    artifactId: value.artifactId,
    artifactVersionId: value.artifactVersionId,
  };
}

function assertPrivateWorkspaceDiscoveryScope(
  store: ResearchAgentStore,
  context: CoreExecutionContext,
): { scopedLibraryId: string | null } {
  return store.inRunTransaction(context, (run) => {
    const scope = run.envelope.scope;
    if (scope.kind === "auto") return { scopedLibraryId: null };
    if (scope.kind === "library") return { scopedLibraryId: scope.libraryId };
    throw new ResearchToolError("tool_not_allowed");
  });
}

function mapScopeOrServiceError(error: unknown): never {
  if (error instanceof ResearchToolError) throw error;
  if (error instanceof ResearchProjectScopeError) throw new ResearchToolError(error.code);
  if (error instanceof CitationError) {
    throw new ResearchToolError(error.code === "formatting_failed" ? "capability_unavailable" : "invalid_input");
  }
  if (error instanceof MetadataError) {
    throw new ResearchToolError(error.code === "invalid_input" ? "invalid_input" : "not_found_or_forbidden");
  }
  if (error instanceof LibraryError) {
    throw new ResearchToolError(error.code === "invalid_input" ? "invalid_input" : "not_found_or_forbidden");
  }
  if (error instanceof WorkspaceError) {
    if (error.code === "not_found") throw new ResearchToolError("not_found_or_forbidden");
    if (error.code === "concurrent_change") throw new ResearchToolError("version_conflict");
    if (error.code === "invalid_input") throw new ResearchToolError("invalid_input");
    throw new ResearchToolError("capability_unavailable");
  }
  throw error;
}

function parseCollationInput(input: Json) {
  try { return normalizeCollationInput(input); }
  catch { throw new ResearchToolError("invalid_input"); }
}

function parseChronologyInput(input: Json) {
  try { return normalizeChronologyInput(input); }
  catch { throw new ResearchToolError("invalid_input"); }
}

interface FormatCitationInput {
  source: SourceVersion;
  request: CitationRequest;
}

function parseFormatCitationInput(input: Json): FormatCitationInput {
  providerObject(input, ["source", "style"], ["locators","output"]);
  if (input.output !== undefined && input.output !== "bibliography" && input.output !== "notes" && input.output !== "all")
    throw new ResearchToolError("invalid_input");
  const source = parseSourceVersion(input.source);
  try {
    const request = normalizeCitationRequest({ style: input.style, locators: input.locators ?? [] });
    return { source, request };
  } catch (error) {
    mapScopeOrServiceError(error);
  }
}

/** A saved definition, its evaluated page and an inbox listing can each change
 * independently. Reopen the same authorized snapshot before reusing its data. */
function workspaceObservation(tool: Omit<RegisteredResearchTool,"revalidate">): RegisteredResearchTool {
  return { ...tool, async revalidate(context,input,result,phase) {
    if (!result.ok || phase==="fresh") return;
    try {
      const current=await tool.execute(context,input);
      const limit=tool.definition.maxOutputBytes;
      if (!current.ok || providerJson(current.value,limit)!==providerJson(result.value,limit))
        throw new ResearchToolError("source_changed");
    } catch (error) {
      if (error instanceof ResearchToolError && error.code==="version_conflict") throw new ResearchToolError("source_changed");
      throw error;
    }
  }};
}

export interface ScholarlyResearchToolServices {
  store: ResearchAgentStore;
  persistence: Persistence;
  projectScope: ResearchProjectScope;
  indexedReader?: Pick<ResearchIndexedReader,"withVerifiedSelection">;
  deviceCatalogue?: import("./device-catalogue.js").DeviceCatalogueAuthority;
  locateSource?: (principal:ResearchAgentPrincipal,source:SourceVersion)=>Promise<{source:SourceVersion;libraryId:string|null}|null>;
  mayReadDeviceSources?: (run:import("./contracts.js").AgentRunState)=>boolean;
  citations?: Pick<CitationService, "generate">;
  savedLibraryViews?: Pick<SavedLibraryViews, "list" | "execute">;
  researchInbox?: Pick<ResearchInbox, "list">;
}

export function createScholarlyResearchTools(services: ScholarlyResearchToolServices): RegisteredResearchTool[] {
  const { store, persistence, projectScope, citations, savedLibraryViews, researchInbox } = services;
  const tools: RegisteredResearchTool[] = [];

  // 1. Deterministic textual witness collation (ADR-079)
  tools.push({
    definition: makeDefinition(
      COLLATE_TEXTUAL_WITNESSES_TOOL,
      "Deterministically align 2 to 4 textual witnesses (a base text and 1–3 compared witnesses) using Myers shortest edit script. "
        + "Returns substitutions, omissions, additions, similarity and context. "
        + `Use up to ${MAX_WITNESS_TEXT_CHARS} UTF-16 units per text. Each comparison allows ${COLLATION_LIMITS.edits} insertions plus deletions in total. `
        + `If too_divergent, alignment failed. At most ${COLLATION_LIMITS.variants} variants per witness fit, fewer for large results. `
        + "Split corresponding passages and retry on failure or variantsTruncated. Use authorized text already read. No read receipts.",
      {
        type: "object",
        additionalProperties: false,
        required: ["base", "witnesses"],
        properties: {
          base: {
            type: "object",
            additionalProperties: false,
            required: ["label", "text"],
            properties: {
              label: { type: "string", minLength: 1, maxLength: 120 },
              text: { type: "string", maxLength: MAX_WITNESS_TEXT_CHARS },
            },
          },
          witnesses: {
            type: "array",
            minItems: 1,
            maxItems: MAX_WITNESSES,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["label", "text"],
              properties: {
                label: { type: "string", minLength: 1, maxLength: 120 },
                text: { type: "string", maxLength: MAX_WITNESS_TEXT_CHARS },
              },
            },
          },
          ignorePunctuation: { type: "boolean" },
          foldVariants: { type: "boolean" },
        },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["observation", "options", "limits", "baseLabel", "comparisons"],
        properties: {
          observation: { const: "textual_witness_collation" },
          options: { type: "object" },
          limits: { type: "object" },
          baseLabel: { type: "string" },
          comparisons: { type: "array" },
        },
      },
      COLLATION_OUTPUT_BYTES,
    ),
    parse(input: Json) {
      parseCollationInput(input);
      return input;
    },
    execute(context: CoreExecutionContext, input: Json) {
      store.inRunTransaction(context, () => {});
      const parsed = parseCollationInput(input);
      const options = { ignorePunctuation: parsed.ignorePunctuation, foldVariants: parsed.foldVariants };
      const comparisons = parsed.witnesses.map((witness) => ({
        label: witness.label,
        ...collateWitness(parsed.base.text, witness.text, options),
      }));
      const value = {
        observation: "textual_witness_collation",
        options,
        limits: COLLATION_LIMITS,
        baseLabel: parsed.base.label,
        comparisons,
      };
      // Keep all counts and complete, ordered readings for each witness. Reserve
      // the envelope before distributing the remaining bytes in reading order.
      const readings = comparisons.map(row=>row.variants);
      for (const row of comparisons) row.variants=[];
      let remaining = COLLATION_OUTPUT_BYTES - Buffer.byteLength(providerJson(ok(value)));
      // The provider validator also charges one delimiter per nonempty array
      // or object and five bytes per boolean, including true.
      remaining -= 16 + comparisons.length * 4;
      for (let i=0; i<COLLATION_LIMITS.variants; i++) {
        let added=false;
        for (const [index,row] of comparisons.entries()) {
          const variant=readings[index]![i];
          if (!variant || row.variants.length!==i) continue;
          const bytes=Buffer.byteLength(JSON.stringify(variant))+2;
          if (bytes>remaining) continue;
          remaining-=bytes;
          row.variants.push(variant);
          added=true;
        }
        if (!added) break;
      }
      for (const row of comparisons) row.variantsTruncated = row.variantCount > row.variants.length;
      return ok(value);
    },
    revalidate(context: CoreExecutionContext) {
      store.inRunTransaction(context, () => {});
    },
  });

  // 2. Deterministic historical chronology conversion (ADR-079)
  tools.push({
    definition: makeDefinition(
      CONVERT_HISTORICAL_DATE_TOOL,
      "Look up year-level correspondences from a versioned table of selected East and Inner Asian reign titles, "
        + "astronomical CE/BCE years (1 = 1 CE, 0 = 1 BCE, -1 = 2 BCE), the 60-year sexagenary cycle (干支), and tabular Hijri (AH ↔ CE). "
        + "Report parallel regimes and homonymous reign titles (e.g. 前至元 vs 后至元). Treat missing entries as gaps in this table. A reign-year result does not convert a month or day.",
      {
        type: "object",
        additionalProperties: false,
        required: ["mode"],
        properties: {
          mode: { enum: ["reign_to_ce", "ce_to_historical", "ganzhi_lookup", "hijri_to_ce"] },
          reignTitle: { type: "string", minLength: 1, maxLength: 40 },
          reignYear: { type: "integer", minimum: 1, maximum: 200 },
          dynasty: { type: "string", minLength: 1, maxLength: 40 },
          ceYear: { type: "integer", minimum: -5000, maximum: 3000 },
          ganzhi: { type: "string", minLength: 2, maxLength: 8 },
          startYear: { type: "integer", minimum: -5000, maximum: 3000 },
          endYear: { type: "integer", minimum: -5000, maximum: 3000 },
          hijriYear: { type: "integer", minimum: 1, maximum: 2500 },
        },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["observation", "datasetVersion", "datasetNote", "result"],
        properties: {
          observation: { const: "historical_chronology_conversion" },
          datasetVersion: { type: "string" },
          datasetNote: { type: "string" },
          result: { type: "object" },
        },
      },
    ),
    parse(input: Json) {
      parseChronologyInput(input);
      return input;
    },
    execute(context: CoreExecutionContext, input: Json) {
      store.inRunTransaction(context, () => {});
      const parsed = parseChronologyInput(input);
      const result =
        parsed.mode === "reign_to_ce"
          ? reignToCe(parsed.reignTitle, parsed.reignYear, parsed.dynasty)
          : parsed.mode === "ce_to_historical"
            ? ceToHistorical(parsed.ceYear)
            : parsed.mode === "ganzhi_lookup"
              ? ganzhiLookup(parsed.ganzhi, parsed.startYear, parsed.endYear)
              : { datasetVersion: CHRONOLOGY_DATASET_VERSION, mode: "hijri_to_ce" as const, ...hijriYearToCeRange(parsed.hijriYear) };
      return ok({
        observation: "historical_chronology_conversion",
        datasetVersion: CHRONOLOGY_DATASET_VERSION,
        datasetNote: CHRONOLOGY_DATASET_NOTE,
        result,
      });
    },
    revalidate(context: CoreExecutionContext) {
      store.inRunTransaction(context, () => {});
    },
  });

  // 3. Deterministic CSL scholarly citation formatter reusing Core CitationService
  if (citations) {
    const computeCitation = async (context: CoreExecutionContext, input: Json) => {
      const parsed = parseFormatCitationInput(input);
      const {mayReadDeviceSources,indexedReader}=services;
      const run=store.inRunTransaction(context,active=>active);
      if (!usesV40Tools(run.envelope.registryVersion) && typeof input==="object" && input && "output" in input)
        throw new ResearchToolError("invalid_input");
      const deviceCatalogue=usesV40Tools(run.envelope.registryVersion) ? services.deviceCatalogue : undefined;
      const {scope,workspace:{reader,navigation}}=run.envelope;
      const strict=scope.kind==="reader_page" || scope.kind==="reader_selection";
      if (strict && (!reader || !navigation.libraryId || !sameResearchSource(reader.source,parsed.source)))
        throw new ResearchToolError("tool_not_allowed");
      const format=(snapshot?:OfflineCitation)=>store.inRunTransaction(context, active=>{
        const actor=resolveLiveActor(persistence,context);
        const {libraryId}=strict && reader
          ? projectScope.authorizeReaderPageForPrincipal(principalOf(context),active,{source:parsed.source,physicalPage:reader.physicalPage})
          : projectScope.authorizeSourceForPrincipal(principalOf(context),active,parsed.source);
        if (!libraryId) throw new ResearchToolError("tool_not_allowed");
        let formatter=citations;
        if (deviceCatalogue) {
          if (!mayReadDeviceSources?.(active)) throw new ResearchToolError("tool_not_allowed");
          if (snapshot) {
            if (snapshot.libraryId!==libraryId) throw new ResearchToolError("source_changed");
          } else {
            const detail=deviceCatalogue.detail(actor.id,libraryId,parsed.source);
            if (!detail) throw new ResearchToolError("source_changed");
            formatter=new CitationService({getDetails:()=>detail});
          }
        }
        const rendered=snapshot ? CitationService.fromOffline(snapshot,parsed.request)
          : formatter.generate(actor,libraryId,parsed.source.resourceId,parsed.request);
        if (!rendered) throw new ResearchToolError("source_changed");
        return {
          observation: "formatted_scholarly_citation",
          libraryId,
          source: parsed.source,
          style: {
            id: rendered.style.id,
            label: rendered.style.label,
            revision: rendered.style.revision,
            compliance: rendered.style.compliance,
            supportsShortNote: rendered.style.supportsShortNote,
            ...(rendered.offlineSavedAt && {offlineSavedAt:rendered.offlineSavedAt}),
          },
          completeness: rendered.completeness,
          materialClass: rendered.materialClass,
          locators: rendered.locators,
          outputs: rendered.outputs,
        };
      });
      const checked=(snapshot?:OfflineCitation)=>{
        if (scope.kind!=="reader_selection") return format(snapshot);
        if (!indexedReader) throw new ResearchToolError("capability_unavailable");
        return indexedReader.withVerifiedSelection(context,()=>format(snapshot));
      };
      try {
        if (!deviceCatalogue) return await checked();
        if (!mayReadDeviceSources?.(run)) throw new ResearchToolError("tool_not_allowed");
        const principal=principalOf(context);
        let libraryId=strict ? navigation.libraryId : scope.kind==="library" ? scope.libraryId : null;
        if (!libraryId) {
          // Reject unrelated private targets before asking the host for an edition locator.
          if (scope.kind==="objects" && !run.envelope.referents.some(ref=>scope.objectIds.includes(ref.id) &&
              ((ref.kind==="source" && sameResearchSource(ref.source,parsed.source)) ||
               (ref.kind==="selection" && sameResearchSource(ref.selection.source,parsed.source)))))
            throw new ResearchToolError("tool_not_allowed");
          if (scope.kind==="project" && !projectScope.collectionResourceIds(context,run,{projectId:scope.projectId}).includes(parsed.source.resourceId))
            throw new ResearchToolError("tool_not_allowed");
          const proof=await services.locateSource?.(principal,parsed.source);
          if (!proof?.libraryId) throw new ResearchToolError("not_found_or_forbidden");
          if (!sameResearchSource(proof.source,parsed.source)) throw new ResearchToolError("source_changed");
          libraryId=proof.libraryId;
        }
        if (context.signal.aborted) throw new ResearchToolError("cancelled");
        if (!mayReadDeviceSources(run)) throw new ResearchToolError("tool_not_allowed");
        if (!strict) projectScope.deviceSourceScope(principal,run,parsed.source,libraryId);
        return await deviceCatalogue.withCitation(principal.accountId,{libraryId,target:parsed.source},checked);
      } catch (error) {
        if (error instanceof ResearchIndexedReadError) throw new ResearchToolError(error.code);
        mapScopeOrServiceError(error);
      }
    };

    tools.push({
      definition: makeDefinition(
        FORMAT_SCHOLARLY_CITATION_TOOL,
        "Deterministically format an authoritative scholarly citation (fullNote, shortNote, bibliography, citation) for a Library holding using Core's CSL processor "
          + "(chicago-notes-bibliography, lishi-yanjiu, wenshizhe, gb-t-7714-2025) and optional structured locators (page, page_range, volume, juan, folio, etc.). "
          + "Give each locator as type and bare value, for example {type:\"juan\",value:\"一\"} or {type:\"folio\",value:\"2\",side:\"verso\"}; the style adds the words. label belongs only to type custom.",
        {
          type: "object",
          additionalProperties: false,
          required: ["source", "style"],
          properties: {
            source: sourceSchema,
            style: { enum: [...CITATION_STYLES] },
            locators: {
              type: "array",
              maxItems: 12,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["type", "value"],
                properties: {
                  type: { enum: [...CITATION_LOCATOR_TYPES] },
                  value: { type: "string", minLength: 1, maxLength: 128 },
                  side: { enum: ["recto", "verso"] },
                  label: { type: "string", minLength: 1, maxLength: 32 },
                },
              },
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["observation", "libraryId", "source", "style", "completeness", "materialClass", "locators", "outputs"],
          properties: {
            observation: { const: "formatted_scholarly_citation" },
            libraryId: identifierSchema,
            source: sourceSchema,
            style: { type: "object" },
            completeness: { enum: ["structured", "partial"] },
            materialClass: { anyOf: [{ type: "string" }, { type: "null" }] },
            locators: { type: "array" },
            outputs: { type: "object" },
          },
        },
      ),
      parse(input: Json) {
        parseFormatCitationInput(input);
        return input;
      },
      async execute(context: CoreExecutionContext, input: Json) {
        return ok(await computeCitation(context, input));
      },
      async revalidate(context: CoreExecutionContext, input: Json, result: ToolResult<Json>) {
        if (!result.ok) return;
        const current = await computeCitation(context, input);
        if (providerJson(current, 131_072) !== providerJson(result.value, 131_072)) {
          throw new ResearchToolError("source_changed");
        }
      },
    });
  }

  // 4 & 5. Account-private Saved Library Views (C4 RF-VIEWS01, ADR-014)
  if (savedLibraryViews) {
    tools.push(workspaceObservation({
      definition: makeDefinition(
        LIST_SAVED_LIBRARY_VIEWS_TOOL,
        "List the signed-in researcher's own private Saved Library Views (name, libraryId, search query/filters/sort definition, revision). "
          + "Account-private under ADR-014; use run_saved_library_view with a view's id and revision to evaluate it against currently authorized holdings.",
        {
          type: "object",
          additionalProperties: false,
          required: [],
          properties: {
            includeArchived: { type: "boolean" },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["observation", "views"],
          properties: {
            observation: { const: "account_saved_library_views" },
            views: { type: "array" },
          },
        },
      ),
      parse(input: Json) {
        providerObject(input, [], ["includeArchived"]);
        if (input.includeArchived !== undefined && typeof input.includeArchived !== "boolean") {
          throw new ResearchToolError("invalid_input");
        }
        return input;
      },
      execute(context: CoreExecutionContext, input: Json) {
        const { scopedLibraryId } = assertPrivateWorkspaceDiscoveryScope(store, context);
        const actor = resolveLiveActor(persistence, context);
        const includeArchived = Boolean((input as { includeArchived?: boolean }).includeArchived);
        try {
          const all = savedLibraryViews.list(actor.id, includeArchived);
          const views = scopedLibraryId ? all.filter((v) => v.libraryId === scopedLibraryId) : all;
          return ok({ observation: "account_saved_library_views", views });
        } catch (error) {
          mapScopeOrServiceError(error);
        }
      },
    }));

    const parseRunViewInput = (input: Json) => {
      providerObject(input, ["viewId", "revision"], ["limit", "cursor"]);
      providerId(input.viewId);
      providerInteger(input.revision, 1, 1_000_000);
      if (input.limit !== undefined) providerInteger(input.limit, 1, MAX_VIEW_RESULTS);
      if (input.cursor !== undefined && input.cursor !== null) providerString(input.cursor, 1024, false);
      return {
        viewId: input.viewId,
        revision: input.revision,
        limit: input.limit ?? DEFAULT_VIEW_RESULTS,
        cursor: input.cursor ?? null,
      };
    };

    const runView = (context: CoreExecutionContext, input: Json) => {
      const { scopedLibraryId } = assertPrivateWorkspaceDiscoveryScope(store, context);
      const actor = resolveLiveActor(persistence, context);
      const parsed = parseRunViewInput(input);
      try {
        const view = savedLibraryViews.list(actor.id, false).find((item) => item.id === parsed.viewId);
        if (!view || (scopedLibraryId !== null && view.libraryId !== scopedLibraryId)) {
          throw new ResearchToolError("not_found_or_forbidden");
        }
        const page = savedLibraryViews.execute(actor.id, parsed.viewId, parsed.revision, parsed.limit, parsed.cursor);
        const libraryRecord = persistence.repositories.libraries.findById(view.libraryId);
        const filesRepo = persistence.repositories.files;
        const results = page.results.map((entry) => {
          const storedFile = libraryRecord ? filesRepo.findByDomainId(libraryRecord.ownerDomainId, entry.holding.file.id) : null;
          const docSource = storedFile && storedFile.state === "active" ? filesRepo.findCurrentDocumentSource(storedFile.id) : null;
          const validSource = storedFile && docSource && sourceMatchesFile(docSource, storedFile) ? docSource : null;
          return {
            libraryId: view.libraryId,
            fileId: entry.fileId,
            source: validSource
              ? {
                  resourceId: entry.holding.file.id,
                  sourceId: validSource.sourceId,
                  artifactId: entry.holding.artifactId,
                  artifactVersionId: entry.holding.versionId,
                }
              : null,
            title: entry.catalogueDisplayTitle,
            displayName: entry.holding.file.displayName,
            authors: entry.authorLabels,
            date: entry.date,
            publisher: entry.publisher,
            materialClass: entry.materialClass,
            language: entry.language,
            editionStatement: entry.editionStatement,
            mediaType: entry.mediaType,
          };
        });
        return asJson({
          observation: "saved_library_view_results",
          viewId: view.id,
          viewName: view.name,
          libraryId: view.libraryId,
          revision: view.revision,
          results,
          nextCursor: page.nextCursor,
        });
      } catch (error) {
        mapScopeOrServiceError(error);
      }
    };

    tools.push(workspaceObservation({
      definition: makeDefinition(
        RUN_SAVED_LIBRARY_VIEW_TOOL,
        "Execute one of the signed-in researcher's own non-archived Saved Library Views by viewId and revision against currently authorized Library holdings. "
          + "Returns bounded holding summaries and current SourceVersion handles ready for read_indexed_pages, read_library_provenance, or format_scholarly_citation.",
        {
          type: "object",
          additionalProperties: false,
          required: ["viewId", "revision"],
          properties: {
            viewId: identifierSchema,
            revision: { type: "integer", minimum: 1, maximum: 1_000_000 },
            limit: { type: "integer", minimum: 1, maximum: MAX_VIEW_RESULTS },
            cursor: { anyOf: [{ type: "string", minLength: 1, maxLength: 1024 }, { type: "null" }] },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["observation", "viewId", "viewName", "libraryId", "revision", "results", "nextCursor"],
          properties: {
            observation: { const: "saved_library_view_results" },
            viewId: identifierSchema,
            viewName: { type: "string" },
            libraryId: identifierSchema,
            revision: { type: "integer" },
            results: { type: "array" },
            nextCursor: { anyOf: [{ type: "string" }, { type: "null" }] },
          },
        },
      ),
      parse(input: Json) {
        parseRunViewInput(input);
        return input;
      },
      execute(context: CoreExecutionContext, input: Json) {
        return ok(runView(context, input));
      },
    }));
  }

  // 6. Account-private Research Inbox (C4 RF-INTAKE01, ADR-014)
  if (researchInbox) {
    const parseInboxInput = (input: Json) => {
      providerObject(input, [], ["state", "limit", "beforeId"]);
      if (input.state !== undefined && (typeof input.state !== "string" || !INBOX_STATES.includes(input.state as InboxState))) {
        throw new ResearchToolError("invalid_input");
      }
      if (input.limit !== undefined) providerInteger(input.limit, 1, MAX_INBOX_ITEMS);
      if (input.beforeId !== undefined) providerId(input.beforeId);
      return {
        state: input.state as InboxState | undefined,
        limit: input.limit ?? DEFAULT_INBOX_ITEMS,
        beforeId: input.beforeId as string | undefined,
      };
    };

    tools.push(workspaceObservation({
      definition: makeDefinition(
        LIST_RESEARCH_INBOX_TOOL,
        "List items in the signed-in researcher's own private Research Inbox (pending, project, archived, or discarded triage entries, pinned Library or upload handles, and duplicate resolution state). Account-private under ADR-014.",
        {
          type: "object",
          additionalProperties: false,
          required: [],
          properties: {
            state: { enum: [...INBOX_STATES] },
            limit: { type: "integer", minimum: 1, maximum: MAX_INBOX_ITEMS },
            beforeId: identifierSchema,
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["observation", "items", "nextBeforeId"],
          properties: {
            observation: { const: "account_research_inbox" },
            items: { type: "array" },
            nextBeforeId: { anyOf: [{ type: "string" }, { type: "null" }] },
          },
        },
      ),
      parse(input: Json) {
        parseInboxInput(input);
        return input;
      },
      execute(context: CoreExecutionContext, input: Json) {
        const { scopedLibraryId } = assertPrivateWorkspaceDiscoveryScope(store, context);
        const actor = resolveLiveActor(persistence, context);
        const parsed = parseInboxInput(input);
        try {
          const collected: ReturnType<ResearchInbox["list"]>["items"] = [];
          let cursor = parsed.beforeId;
          let scannedPages = 0;
          let nextBeforeId: string | null = null;
          while (collected.length < parsed.limit && scannedPages < 4) {
            const page = researchInbox.list(actor, cursor, parsed.limit);
            scannedPages++;
            let reachedLimitMidPage = false;
            for (let index = 0; index < page.items.length; index++) {
              const item = page.items[index]!;
              if (parsed.state !== undefined && item.state !== parsed.state) continue;
              if (scopedLibraryId !== null && item.source?.libraryId !== scopedLibraryId) continue;
              collected.push(item);
              if (collected.length >= parsed.limit) {
                const hasMore = index + 1 < page.items.length || page.nextBeforeId !== null;
                nextBeforeId = hasMore ? item.id : null;
                reachedLimitMidPage = true;
                break;
              }
            }
            if (reachedLimitMidPage) break;
            if (!page.nextBeforeId) {
              nextBeforeId = null;
              break;
            }
            cursor = page.nextBeforeId;
            nextBeforeId = page.nextBeforeId;
          }
          return ok({
            observation: "account_research_inbox",
            items: collected,
            nextBeforeId,
          });
        } catch (error) {
          mapScopeOrServiceError(error);
        }
      },
    }));
  }

  return tools;
}
