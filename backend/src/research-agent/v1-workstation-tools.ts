import { operationLibrary } from "./catalogue-contract.js";
import { RESEARCH_LIBRARY_ID_FIELD, RESEARCH_LIBRARY_ID_NOTE, type AgentRunState, type CoreExecutionContext, type Json } from "./contracts.js";
import { windowOf, wordFormatUsage, wordMoveUsage } from "../manuscripts/review-window.js";
import { createHash } from "node:crypto";
import { providerJson, ResearchProviderError } from "./provider-model.js";
import { ResearchToolError, type RegisteredResearchTool } from "./tool-registry.js";
import type { ProjectMemoryService, ProjectMemoryKind, EpistemicStatus } from "../manuscripts/project-memory-service.js";
import { GLOBAL_SEARCH_KINDS } from "../contracts/global-search.js";
import { foldHistoricalVariants, globalSearchResult, type GlobalHybridSearchService, type GlobalHybridSearchResponse, type GlobalSearchEntityKind } from "../retrieval/global-hybrid-search.js";
import { writingScope } from "./manuscript-tools-contract.js";
import { DETERMINISTIC_SCHOLARLY_TOOLS } from "./scholarly-tools-contract.js";
import { ResearchProjectScopeError, selectedProjectTarget, type ResearchProjectScope } from "./project-scope.js";
import { translationMetadata, type ReaderScholarlyService, type PageNumberingStyle, type TranslationScopeKind } from "../workspace/reader-scholarly-service.js";
import { alignParallelTexts, analyzeTextTransmission, type HistoryToolsService, type HistoricalEntityKind, type EpistemicCertainty } from "../manuscripts/history-tools-service.js";
import type { WritingReviewService } from "../manuscripts/writing-review-service.js";
import type { ChangeHistoryService, ChangeEntityType } from "../workspace/change-history-service.js";
import type { AcademicSubscriptionsService, SubscriptionKind, SubscriptionTriageStatus } from "../subscriptions/subscriptions-service.js";
import type { TaskCenterService } from "../tasks/task-center-service.js";
import { ResearchOperationError, type ResearchAgentOperations, type ResearchWorkstationWritePorts } from "./operations.js";
import type { ResearchAgentStore, ResearchAgentPrincipal } from "./store.js";
import { workstationProposalTool } from "./operations-tools.js";
import { parseBoundedToolObject } from "./tool-input.js";
import { usesV40Tools } from "./research-instructions.js";
import { automaticSearchDefinition, exactMappingSchema, isLibraryListing, LIBRARY_LISTING, v1WorkstationToolScopeAllows } from "./v1-workstation-contract.js";
import { selectedWholeSource, type SourceVersion } from "./contracts.js";
import { sameResearchSource } from "./project-scope.js";
import type { DeviceTranscriptionAccess } from "./device-transcription-tools.js";
import { SearchInputError, type LibrarySearchPage } from "../library/search.js";
import { LibraryError } from "../library/library-service.js";
import { LIBRARY_HOLDING_SORTS } from "../library/holding-sort.js";

export interface V1WorkstationAgentDeps {
  readonly globalSearch?: GlobalHybridSearchService;
  readonly searchHoldings?: (accountId:string, libraryId:string|null, query:string, limit:number, cursor:string|null, filters:Record<string,string>, sort:string, mode?:"hybrid"|"exact", resourceIds?: readonly string[]) =>
    LibrarySearchPage | null | Promise<LibrarySearchPage | null>;
  readonly deviceSearch?: (accountId:string, input:Record<string,unknown>) => Promise<unknown>;
  /** Runs a search on the device while the host proves the originals quoted by matching private records. */
  readonly deviceRecordSearch?: <T>(accountId:string, input:Record<string,unknown>, search:() => T) => Promise<{value:T; unchecked:number}>;
  readonly projectMemory?: ProjectMemoryService;
  readonly readerScholarly?: ReaderScholarlyService;
  readonly historyTools?: HistoryToolsService;
  readonly writingReview?: WritingReviewService;
  readonly changeHistory?: ChangeHistoryService;
  readonly subscriptions?: AcademicSubscriptionsService;
  readonly taskCenter?: TaskCenterService;
}

const json = (v: unknown): Json => JSON.parse(providerJson(v)) as Json;
const catalogueOrigin = (page: LibrarySearchPage) => page.catalogueOrigin ?? "unspecified";
type HoldingRow = LibrarySearchPage["results"][number];
/** What the catalogue says about an edition besides title, authors and date. Unknown fields are left out. */
const editionFields = (row: HoldingRow) => {
  const type = row.materialClass && row.materialClass !== "unknown" ? row.materialClass : row.materialType;
  return {...(row.publisher && {publisher:row.publisher}), ...(row.editionStatement && {edition:row.editionStatement}),
    ...(row.language && {language:row.language}), ...(type && {type})};
};
const LISTED_AUTHORS = 12;
/** One line of a Library list. A page of up to 30 rows also carries the edition to read. Longer pages stay short. */
const LISTED_EDITIONS = 30;
const editionSource = (row: HoldingRow) => row.holding?.sourceId ? {source:{resourceId:row.fileId,sourceId:row.holding.sourceId,artifactId:row.holding.artifactId,artifactVersionId:row.holding.versionId}} : {};
const rowLibrary = (row: HoldingRow) => row.holding && "libraryId" in row.holding && typeof row.holding.libraryId === "string" ? row.holding.libraryId : null;
const listedHoldings = (page: LibrarySearchPage, libraryId: string | null) => page.results.map(row => ({...listedHolding(row),
  ...(page.results.length <= LISTED_EDITIONS && {...editionSource(row), ...(libraryId === null && rowLibrary(row) && {libraryId:rowLibrary(row)})})}));
const listedHolding = (row: HoldingRow) => ({resourceId:row.fileId, title:row.catalogueDisplayTitle.slice(0,400),
  ...(row.authorLabels?.length && {authors:row.authorLabels.slice(0,LISTED_AUTHORS)}),
  ...(row.authorLabels?.length > LISTED_AUTHORS && {moreAuthors:row.authorLabels.length-LISTED_AUTHORS}),
  ...(row.date && {date:row.date}), ...editionFields(row)});
const holdingSummaries = (page:LibrarySearchPage, libraryId?: string) => page.results.map(row =>
  ({libraryId:libraryId ?? rowLibrary(row),resourceId:row.fileId,catalogueOrigin:catalogueOrigin(page),title:row.catalogueDisplayTitle,...(row.displayName && {filename:row.displayName}),authors:row.authorLabels,date:row.date,...editionFields(row),
    ...editionSource(row)}));
function searchWorkspace(deps: V1WorkstationAgentDeps, context: CoreExecutionContext, input: Record<string,unknown>, representedHoldings?: ReadonlySet<string>) {
  if (!deps.globalSearch) throw new ResearchToolError("capability_unavailable");
  try {
    return deps.globalSearch.search(context.authenticatedAccountId, {
      query:String(input.query),
      ...(input.mode ? {mode:input.mode as "exact" | "hybrid"} : {}),
      ...(Array.isArray(input.kinds) ? {kinds:input.kinds as GlobalSearchEntityKind[]} : {}),
      ...(typeof input.libraryId === "string" ? {libraryId:input.libraryId} : {}),
      ...(typeof input.projectId === "string" ? {projectId:input.projectId} : {}),
      ...(typeof input.limit === "number" ? {limit:input.limit} : {}),
    }, !deps.deviceSearch, representedHoldings);
  } catch (error) { wrapErr(error); }
}

const sourceRecords: readonly unknown[] = ["page_note", "evidence_card", "translation"];
/** An external model receives records tied to an original only from the writing project selected for it. */
async function searchWithRecords(deps: V1WorkstationAgentDeps, context: CoreExecutionContext, input: Record<string,unknown>,
  representedHoldings: ReadonlySet<string>, permitted: boolean) {
  const search = () => searchWorkspace(deps, context, input, representedHoldings);
  const wanted = !Array.isArray(input.kinds) || !input.kinds.length || input.kinds.some(kind => sourceRecords.includes(kind));
  if (!deps.deviceRecordSearch || !wanted) return {base:search(), limits:{}};
  if (!permitted) return {base:search(), limits:{recordsNotSearched:
    "Page notes, evidence cards and translations tied to a document were left out. The researcher can open the writing project that holds them; projectId then searches them."}};
  const {value, unchecked} = await deps.deviceRecordSearch(context.authenticatedAccountId, input, search);
  return {base:value, limits:unchecked ? {recordsNotSearched:
    `Matching page notes, evidence cards and translations tied to ${unchecked} originals could not be checked. Narrow the query to reach them.`} : {}};
}

function mergeLibraryMatches(base: GlobalHybridSearchResponse, pages: unknown, holdings: ReturnType<typeof holdingSummaries>, libraryId: string | null, limit: number) {
  const extra = new Map<string, {id:string; kind: "library_holding" | "library_page"; catalogueOrigin?:string; title:string; matchKind?:string; locator:Record<string,unknown>}>();
  for (const book of holdings) {
    extra.set(JSON.stringify(["book",book.resourceId]), {id:"holding:"+book.resourceId,kind:"library_holding", title:book.title,catalogueOrigin:book.catalogueOrigin,
      locator:{entityId:book.resourceId,fileId:book.resourceId,libraryId:book.libraryId ?? libraryId,...(book.source && {sourceId:book.source.sourceId})}});
  }
  if (Array.isArray(pages)) for (const page of pages) {
    if (!page || typeof page.resourceId !== "string" || typeof page.sourceId !== "string" || !Number.isSafeInteger(page.physicalPage) || page.physicalPage < 1) continue;
    const pageId = page.resourceId + ":" + page.physicalPage;
    extra.set(JSON.stringify(["page",page.resourceId,page.sourceId,page.physicalPage]), {id:"page:"+pageId,kind:"library_page", title:page.title ?? "",
      ...(typeof page.matchKind === "string" && {matchKind:page.matchKind}),
      locator:{entityId:pageId,fileId:page.resourceId,sourceId:page.sourceId,physicalPage:page.physicalPage,libraryId:page.libraryId ?? libraryId}});
  }
  const countsByKind = {...base.countsByKind};
  for (const {kind} of extra.values()) countsByKind[kind]++;
  return {...base, totalHits:base.totalHits + extra.size,countsByKind,hits:[...extra.values(),...base.hits].slice(0,limit)};
}
const objSchema = (required: string[], properties: Record<string, Json>): Json => ({
  type: "object", required, additionalProperties: false, properties,
});
const anyObjOutput: Json = { type: "object", additionalProperties: true };

function scopedInput(run: AgentRunState, name: string, raw: Json): Record<string, unknown> {
  const { workspace, registryVersion } = run.envelope;
  if (!v1WorkstationToolScopeAllows(name, run.envelope.scope, writingScope(run.envelope.scope, workspace, registryVersion),
    registryVersion, workspace, run.envelope.webEnabled)) throw new ResearchToolError("tool_not_allowed");
  const input = { ...(raw as Record<string, unknown>) }, scope = run.envelope.scope;
  if (DETERMINISTIC_SCHOLARLY_TOOLS.has(name)) return input;
  // Re-run the submitted workspace search through the ordinary scoped path. Fields given with the call replace its own.
  // A displayed result is never evidence or a grant to its original.
  if (name==="global_hybrid_search" && workspace.navigation.module==="search" && scope.kind==="auto" && input.query===undefined &&
      workspace.navigation.search.query && input.wholeLibrary!==true &&
      ["libraryId","projectId","sort","cursor"].every(key=>input[key]===undefined)) {
    const {query,filters}=workspace.navigation.search;
    const kinds=(input.kinds ?? filters.kinds) as readonly string[] | undefined;
    if (kinds?.includes("transcription")) throw new ResearchToolError("tool_not_allowed");
    input.query=query;
    if (filters.mode && input.mode===undefined) input.mode=filters.mode[0];
    if (kinds) input.kinds=kinds;
    if (kinds?.[0]?.startsWith("library_") && workspace.navigation.libraryId)
      input.libraryId=workspace.navigation.libraryId;
  }
  if (name==="global_hybrid_search" && input.wholeLibrary!==undefined) {
    if (scope.kind!=="auto" || !usesV40Tools(registryVersion)) throw new ResearchToolError("tool_not_allowed");
    if (input.projectId!==undefined) throw new ResearchToolError("invalid_input");
  }
  if (scope.kind === "project") {
    if (input.projectId !== undefined && input.projectId !== scope.projectId) throw new ResearchToolError("tool_not_allowed");
    input.projectId = scope.projectId;
  }
  if (scope.kind === "library") {
    if (input.libraryId !== undefined && input.libraryId !== scope.libraryId) throw new ResearchToolError("tool_not_allowed");
    input.libraryId = scope.libraryId;
  }
  const privateLibraryQuery = scope.kind==="auto" && workspace.reader && workspace.navigation.libraryId===null &&
    input.libraryId!==undefined && input.projectId===undefined;
  if (name==="global_hybrid_search" && (scope.kind==="library" || input.wholeLibrary===true || privateLibraryQuery)) {
    const libraryId=operationLibrary(scope,workspace);
    if (scope.kind==="auto" && !libraryId && workspace.reader) throw new ResearchToolError("context_unavailable");
    if (scope.kind==="auto" && input.libraryId!==undefined && input.libraryId!==libraryId)
      throw new ResearchToolError("tool_not_allowed");
    // Widen past the collection only. Device pages and the workspace index must agree on the library.
    if (scope.kind==="auto" && libraryId) input.libraryId = libraryId;
    // A library filter by itself does not constrain personal projects, notes or drafts.
    const kinds = ["library_holding", "library_page"];
    if (input.projectId !== undefined || (Array.isArray(input.kinds) && input.kinds.some(kind => !kinds.includes(kind))))
      throw new ResearchToolError("tool_not_allowed");
    if (!Array.isArray(input.kinds) || !input.kinds.length) input.kinds = kinds;
  }
  return input;
}
function parseInput(input: Json, required: string[], optional: string[], properties: Record<string, Json>): Json {
  return parseBoundedToolObject(input, objSchema(required, properties));
}

function wrapErr(error: unknown): never {
  if (error instanceof ResearchToolError) throw error;
  const msg = error instanceof Error ? error.message : "";
  if (msg === "not_found") throw new ResearchToolError("not_found_or_forbidden");
  if (msg === "invalid_input" || msg === "invalid_query") throw new ResearchToolError("invalid_input");
  if (msg === "concurrent_change" || msg === "already_undone") throw new ResearchToolError("source_changed");
  throw new ResearchToolError("capability_unavailable");
}

function makeReadTool(
  name: string,
  version: string,
  description: string,
  required: string[],
  optional: string[],
  properties: Record<string, Json>,
  run: (ctx: CoreExecutionContext, input: Record<string, unknown>) => unknown,
  timeoutMs = 10_000,
): RegisteredResearchTool {
  return {
    definition: {
      name, version, description,
      inputSchema: objSchema(required, properties),
      outputSchema: anyObjOutput,
      effect: "read",
      requiredPermissions: ["workspace:read"],
      timeoutMs,
      maxOutputBytes: 131_072,
      replay: "reauthorize_read",
    },
    parse(input) { return parseInput(input, required, optional, properties); },
    async execute(ctx, raw) {
      try {
        const value = await run(ctx, raw as Record<string, unknown>);
        return {ok: true as const, value: json(value), receiptIds: [], operationReceiptId: null};
      } catch (e) { wrapErr(e); }
    },
    revalidate() {},
  };
}

function makeWriteTool(
  name: string,
  version: string,
  description: string,
  required: string[],
  optional: string[],
  properties: Record<string, Json>,
  run: (ctx: CoreExecutionContext, input: Record<string, unknown>) => { value: unknown; receiptId: string },
): RegisteredResearchTool {
  return {
    definition: {
      name, version, description,
      inputSchema: objSchema(required, properties),
      outputSchema: anyObjOutput,
      effect: "write",
      requiredPermissions: ["workspace:write"],
      timeoutMs: 10_000,
      maxOutputBytes: 65_536,
      replay: "core_operation_receipt",
    },
    parse(input) { return parseInput(input, required, optional, properties); },
    execute(ctx, raw) {
      try {
        const out = run(ctx, raw as Record<string, unknown>);
        return { ok: true, value: json(out.value), receiptIds: [], operationReceiptId: out.receiptId };
      } catch (e) { wrapErr(e); }
    },
    revalidate() {},
    recover() {
      return { ok: false, error: { code: "outcome_unknown", retry: "never", messageKey: "research_agent.outcome_unknown" } };
    },
  };
}

export const PDF_TRANSLATION_GUIDANCE = " When translating a PDF passage, bind it to the page read: use its libraryId, fileId (source.resourceId), sourceId (source.sourceId) and physicalPage. Copy sourceText verbatim.";

function buildV1WorkstationTools(deps: V1WorkstationAgentDeps, historicalV37 = false, nativeReview = false): RegisteredResearchTool[] {
  const tools: RegisteredResearchTool[] = [];
  const need = <T>(service: T | undefined): T => {
    if (!service) throw new ResearchToolError("capability_unavailable");
    return service;
  };

  // 1. Global Hybrid Search
  tools.push(makeReadTool(
    "global_hybrid_search", "global_hybrid_search_v2",
    "Unified global search across Library holdings, full-text PDF pages, private page notes, evidence cards, research projects, persistent project memory, translations, and manuscripts. Supports mode='exact' (strict philological match) vs mode='hybrid' (simplified/traditional/historical variant folding 异体字), returning explicit matchKind and jump locators. Without query it lists the Library's holdings with authors, date, language and type, e.g. to survey, count or date them; follow nextCursor for the rest. On the workstation cloudHoldings lists matching online catalogue records and devicePageMatches lists pages of the PDFs on this computer: native_text, own_ocr_unverified (recognised here, not proofread) or account_private_ocr_correction (the researcher's own correction, with its revision). These are matches only. Read the pages with read_indexed_pages. For saved private transcriptions use read_classical_transcriptions or search_academic_corpus with authorization." + RESEARCH_LIBRARY_ID_NOTE,
    [], ["query", "mode", "kinds", "libraryId", "projectId", "limit", "cursor", "sort"],
    {
      query: { type: "string", minLength: 1, maxLength: 300, description:"Search term. Omit query to list the Library's holdings, or the results of the search or filter open in the Library." },
      cursor: { type: "string", minLength:1, maxLength:8000, description:"nextCursor of a list read without query. Omit query and keep sort when continuing it." },
      sort: { enum: [...LIBRARY_HOLDING_SORTS], description:"Order of a list read without query. year_asc starts with the oldest work that has a year; works without one come last." },
      mode: { enum: ["exact", "hybrid"] },
      kinds: { type: "array", items: { enum: GLOBAL_SEARCH_KINDS.filter(kind => kind !== "transcription") } },
      libraryId: { type: "string", description: RESEARCH_LIBRARY_ID_FIELD }, projectId: { type: "string" },
      limit: { type: "integer", minimum: 1, maximum: 80 },
    },
    (ctx,i) => searchWorkspace(deps,ctx,i),
    // One call can ask several Libraries and check the originals of many private records.
    60_000,
  ));

  // 2. Persistent Project Memory (read + reversible write)
  tools.push(makeReadTool(
    "read_project_memory", "project_memory_read_v1",
    "Read persistent account-private Project Memory (goals, methods, core concepts, confirmed judgments, hypotheses, open questions, scope, glossary, style rules) for a research project to maintain cross-session research continuity.",
    ["projectId"], ["kind"],
    { projectId: { type: "string" }, kind: { enum: ["goal", "method", "concept", "judgment", "open_question", "scope", "glossary", "style_rule"] } },
    (ctx, i) => ({
      projectId: String(i.projectId),
      entries: need(deps.projectMemory).list(ctx.authenticatedAccountId, String(i.projectId), i.kind ? { kind: i.kind as ProjectMemoryKind } : {}),
    }),
  ));

  tools.push(makeWriteTool(
    "save_project_memory_entry", "project_memory_write_v1",
    "Record a persistent Project Memory entry (goal, method, concept, judgment, open_question, scope, glossary, or style_rule). Always mark epistemicStatus honestly ('hypothesis' or 'ai_inferred' unless explicitly confirmed by the researcher). Fully reversible via global undo.",
    ["projectId", "entryKind", "title", "content"], ["epistemicStatus", "tags", "evidenceIds"],
    {
      projectId: { type: "string" },
      entryKind: { enum: ["goal", "method", "concept", "judgment", "open_question", "scope", "glossary", "style_rule"] },
      title: { type: "string", minLength: 1, maxLength: 240 },
      content: { type: "string", minLength: 1, maxLength: 16000 },
      epistemicStatus: { enum: ["user_confirmed", "hypothesis", "ai_inferred"] },
      tags: { type: "array", items: { type: "string" } },
      evidenceIds: { type: "array", items: { type: "string" } },
    },
    (ctx, i) => {
      const entry = need(deps.projectMemory).create(ctx.authenticatedAccountId, String(i.projectId), {
        entryKind: i.entryKind as ProjectMemoryKind,
        title: String(i.title),
        content: String(i.content),
        epistemicStatus: (i.epistemicStatus as EpistemicStatus | undefined) ?? "ai_inferred",
        ...(Array.isArray(i.tags) ? { tags: i.tags as string[] } : {}),
        ...(Array.isArray(i.evidenceIds) ? { evidenceIds: i.evidenceIds as string[] } : {}),
      });
      const chg = deps.changeHistory?.record({
        accountId: ctx.authenticatedAccountId, entityType: "project_memory", entityId: entry.id, actionKind: "create",
        summary: `AI 记录项目记忆：${entry.title}`, actorKind: "agent", after: entry,
      });
      return { value: { entry, changeId: chg?.id ?? null }, receiptId: chg?.id ?? entry.id };
    },
  ));

  // 3. Reader Page Mappings & Bilingual Translations
  tools.push(makeReadTool(
    "read_document_page_mappings", "page_mappings_read_v1",
    "Read physical-PDF-page to printed/folio/citation-page mapping rules for a document and optionally resolve a specific physical page.",
    ["libraryId", "fileId"], ["sourceId", "physicalPage"],
    { libraryId: { type: "string" }, fileId: { type: "string" }, sourceId: { type: "string" }, physicalPage: { type: "integer", minimum: 1 } },
    (ctx, i) => {
      const svc = need(deps.readerScholarly);
      const mappings = svc.listPageMappings(ctx.authenticatedAccountId, String(i.libraryId), String(i.fileId), typeof i.sourceId === "string" ? i.sourceId : undefined);
      const resolved = typeof i.sourceId === "string" && typeof i.physicalPage === "number"
        ? svc.resolvePhysicalPage(ctx.authenticatedAccountId, String(i.libraryId), String(i.fileId), i.sourceId, i.physicalPage)
        : null;
      return { mappings, resolved };
    },
  ));

  tools.push(makeWriteTool(
    "save_document_page_mapping", "page_mappings_write_v1",
    "Save a physical-to-printed/citation page mapping rule (arabic, roman_lower, roman_upper, chinese_folio 1a/1b, custom) for a PDF. Reversible via global undo.",
    ["libraryId", "fileId", "sourceId", "physicalStart", "physicalEnd"], ["printedStartNumber", "numberingStyle", "citationPrefix", "note"],
    {
      libraryId: { type: "string" }, fileId: { type: "string" }, sourceId: { type: "string" },
      physicalStart: { type: "integer", minimum: 1 }, physicalEnd: { type: "integer", minimum: 1 },
      printedStartNumber: { type: "integer" }, numberingStyle: { enum: ["arabic", "roman_lower", "roman_upper", "chinese_folio", "custom"] },
      citationPrefix: { type: "string" }, note: { type: "string" },
    },
    (ctx, i) => {
      const out = need(deps.readerScholarly).createPageMapping(ctx.authenticatedAccountId, {
        libraryId: String(i.libraryId), fileId: String(i.fileId), sourceId: String(i.sourceId),
        physicalStart: Number(i.physicalStart), physicalEnd: Number(i.physicalEnd),
        ...(typeof i.printedStartNumber === "number" ? { printedStartNumber: i.printedStartNumber } : {}),
        ...(i.numberingStyle ? { numberingStyle: i.numberingStyle as PageNumberingStyle } : {}),
        ...(typeof i.citationPrefix === "string" ? { citationPrefix: i.citationPrefix } : {}),
        ...(typeof i.note === "string" ? { note: i.note } : {}),
        actorKind: "agent",
      });
      return { value: out, receiptId: out.changeId ?? out.mapping.id };
    },
  ));

  tools.push(makeReadTool(
    "read_document_translations", "translations_read_v1",
    "Read saved bilingual academic translations linked to a document, page, or research project (stored separately from original text and OCR).",
    [], ["fileId", "projectId", "physicalPage", "limit"],
    { fileId: { type: "string" }, projectId: { type: "string" }, physicalPage: { type: "integer", minimum: 1 }, limit: { type: "integer", minimum: 1, maximum: 100 } },
    (ctx, i) => ({
      translations: need(deps.readerScholarly).listTranslations(ctx.authenticatedAccountId, {
        ...(typeof i.fileId === "string" ? { fileId: i.fileId } : {}),
        ...(typeof i.projectId === "string" ? { projectId: i.projectId } : {}),
        ...(typeof i.physicalPage === "number" ? { physicalPage: i.physicalPage } : {}),
        ...(typeof i.limit === "number" ? { limit: i.limit } : {}),
      }),
    }),
  ));

  tools.push(makeWriteTool(
    "save_document_translation", historicalV37 ? "translations_write_v1" : "translations_write_v2",
    "Save a bilingual academic translation independently alongside its original text (never overwrites original/OCR). Explicitly flag uncertain terms, proper nouns, variants, or lacunae in uncertainNotes. Reversible via global undo." + RESEARCH_LIBRARY_ID_NOTE +
      (historicalV37 ? "" : PDF_TRANSLATION_GUIDANCE + " Identify the actual languages of the source and translation using language tags. Use mul for mixed text and und when undetermined."),
    historicalV37 ? ["sourceText", "translatedText"] : ["sourceText", "translatedText", "sourceLanguage", "targetLanguage"],
    ["libraryId", "fileId", "sourceId", "projectId", "physicalPage", "scopeKind", "uncertainNotes", "glossarySnapshot"],
    {
      sourceText: { type: "string", minLength: 1 }, translatedText: { type: "string", minLength: 1 },
      libraryId: { type: "string", description: RESEARCH_LIBRARY_ID_FIELD }, fileId: { type: "string" }, sourceId: { type: "string" }, projectId: { type: "string" },
      physicalPage: { type: "integer", minimum: 1 }, scopeKind: { enum: ["selection", "paragraph", "page", "document"] },
      sourceLanguage: historicalV37 ? { type: "string" } : { type: "string", minLength: 2, maxLength: 32, pattern: "\\S" },
      targetLanguage: historicalV37 ? { type: "string" } : { type: "string", minLength: 2, maxLength: 32, pattern: "\\S" },
      uncertainNotes: { type: "array", items: { type: "string" } },
      glossarySnapshot: { type: "array", items: { type: "object", additionalProperties: false, required: ["term", "rendering"],
        properties: { term: { type: "string", minLength: 1, maxLength: 240 }, rendering: { type: "string", minLength: 1, maxLength: 1000 } } } },
    },
    (ctx, i) => {
      const out = need(deps.readerScholarly).saveTranslation(ctx.authenticatedAccountId, {
        sourceText: String(i.sourceText), translatedText: String(i.translatedText),
        ...(typeof i.libraryId === "string" ? { libraryId: i.libraryId } : {}),
        ...(typeof i.fileId === "string" ? { fileId: i.fileId } : {}),
        ...(typeof i.sourceId === "string" ? { sourceId: i.sourceId } : {}),
        ...(typeof i.projectId === "string" ? { projectId: i.projectId } : {}),
        ...(typeof i.physicalPage === "number" ? { physicalPage: i.physicalPage } : {}),
        ...(i.scopeKind ? { scopeKind: i.scopeKind as TranslationScopeKind } : {}),
        ...(typeof i.sourceLanguage === "string" ? { sourceLanguage: i.sourceLanguage } : {}),
        ...(typeof i.targetLanguage === "string" ? { targetLanguage: i.targetLanguage } : {}),
        ...(Array.isArray(i.uncertainNotes) ? { uncertainNotes: i.uncertainNotes as string[] } : {}),
        ...(Array.isArray(i.glossarySnapshot) ? { glossarySnapshot: i.glossarySnapshot as Array<{ term: string; rendering: string }> } : {}),
        provenanceKind: "ai_draft", actorKind: "agent",
      });
      return { value: out, receiptId: out.changeId ?? out.translation.id };
    },
  ));

  tools.push(makeWriteTool(
    "revise_document_translation", "translation_revision_v1",
    "Revise the wording of an existing account-private bilingual translation in place. Use read_document_translations to obtain the translation ID and current revision. The researcher reviews both wordings before the revision is applied.",
    ["translationId", "expectedRevision", "translatedText"], [],
    {
      translationId: { type: "string", minLength: 1, maxLength: 128 },
      expectedRevision: { type: "integer", minimum: 1 },
      translatedText: { type: "string", minLength: 1, maxLength: 60_000 },
    },
    (ctx, input) => {
      const translation = need(deps.readerScholarly).updateTranslation(ctx.authenticatedAccountId, String(input.translationId), {
        translatedText: String(input.translatedText), revision: Number(input.expectedRevision), actorKind: "agent",
      });
      return { value: { translation: { id: translation.id, revision: translation.revision } }, receiptId: translation.id };
    },
  ));

  // 4. Historical Scholarship Tools (parallel alignment, transmission reuse, prosopography/entity graph & timeline)
  tools.push(makeReadTool(
    "align_parallel_texts", "align_parallel_texts_v1",
    "Deterministically align multilingual parallel texts clause-by-clause (e.g. Classical Chinese ↔ English/Modern Chinese/Japanese/Mongolian) with length ratio and review confidence.",
    ["sourceText", "targetText"], [],
    { sourceText: { type: "string", minLength: 1 }, targetText: { type: "string", minLength: 1 } },
    (_ctx, i) => alignParallelTexts(String(i.sourceText), String(i.targetText)),
  ));

  tools.push(makeReadTool(
    "analyze_text_transmission", "analyze_text_transmission_v1",
    "Run deterministic variant-folded text reuse / overlap detection between two historical textual witnesses to surface potential citation or transmission clues (explicitly labeled algorithmic similarity only, never conflated with confirmed philological lineage).",
    ["witnessA", "witnessB"], ["minSpan"],
    { witnessA: { type: "string", minLength: 5 }, witnessB: { type: "string", minLength: 5 }, minSpan: { type: "integer", minimum: 3, maximum: 12 } },
    (_ctx, i) => analyzeTextTransmission(String(i.witnessA), String(i.witnessB), typeof i.minSpan === "number" ? i.minSpan : 5),
  ));

  tools.push(makeReadTool(
    "read_project_history_graph", "history_graph_read_v1",
    "Read a research project's structured historical prosopography graph: entities (person/place/office/event/work), entity relations, and dated historical timeline events with certainty levels and evidence-card links.",
    ["projectId"], [],
    { projectId: { type: "string" } },
    (ctx, i) => need(deps.historyTools).getGraph(ctx.authenticatedAccountId, String(i.projectId)),
  ));

  tools.push(makeWriteTool(
    "record_history_entity", "history_entity_write_v1",
    "Record a historical entity (person, place, office, event, work) in a research project with explicit certainty ('confirmed'|'probable'|'algorithmic') and linked evidenceIds. Reversible via global undo.",
    ["projectId", "entityKind", "canonicalName"], ["aliases", "dateStart", "dateEnd", "description", "certainty", "evidenceIds"],
    {
      projectId: { type: "string" },
      entityKind: { enum: ["person", "place", "office", "event", "work"] },
      canonicalName: { type: "string", minLength: 1, maxLength: 240 },
      aliases: { type: "array", items: { type: "string" } }, dateStart: { type: "string" }, dateEnd: { type: "string" },
      description: { type: "string" }, certainty: { enum: ["confirmed", "probable", "algorithmic"] },
      evidenceIds: { type: "array", items: { type: "string" } },
    },
    (ctx, i) => {
      const out = need(deps.historyTools).createEntity(ctx.authenticatedAccountId, String(i.projectId), {
        entityKind: i.entityKind as HistoricalEntityKind, canonicalName: String(i.canonicalName),
        ...(Array.isArray(i.aliases) ? { aliases: i.aliases as string[] } : {}),
        ...(typeof i.dateStart === "string" ? { dateStart: i.dateStart } : {}),
        ...(typeof i.dateEnd === "string" ? { dateEnd: i.dateEnd } : {}),
        ...(typeof i.description === "string" ? { description: i.description } : {}),
        ...(i.certainty ? { certainty: i.certainty as EpistemicCertainty } : {}),
        ...(Array.isArray(i.evidenceIds) ? { evidenceIds: i.evidenceIds as string[] } : {}),
        actorKind: "agent",
      });
      return { value: out, receiptId: out.changeId ?? out.entity.id };
    },
  ));

  tools.push(makeWriteTool(
    "record_history_relation", "history_relation_write_v1",
    "Record a directed historical relationship between two project entities (e.g. kinship, office_tenure,師承,引用,同盟) with certainty and linked evidenceIds. Reversible via global undo.",
    ["projectId", "sourceEntityId", "targetEntityId", "relationType"], ["dateLabel", "description", "certainty", "evidenceIds"],
    {
      projectId: { type: "string" }, sourceEntityId: { type: "string" }, targetEntityId: { type: "string" },
      relationType: { type: "string", minLength: 1, maxLength: 120 },
      dateLabel: { type: "string" }, description: { type: "string" },
      certainty: { enum: ["confirmed", "probable", "algorithmic"] }, evidenceIds: { type: "array", items: { type: "string" } },
    },
    (ctx, i) => {
      const out = need(deps.historyTools).createRelation(ctx.authenticatedAccountId, String(i.projectId), {
        sourceEntityId: String(i.sourceEntityId), targetEntityId: String(i.targetEntityId), relationType: String(i.relationType),
        ...(typeof i.dateLabel === "string" ? { dateLabel: i.dateLabel } : {}),
        ...(typeof i.description === "string" ? { description: i.description } : {}),
        ...(i.certainty ? { certainty: i.certainty as EpistemicCertainty } : {}),
        ...(Array.isArray(i.evidenceIds) ? { evidenceIds: i.evidenceIds as string[] } : {}),
        actorKind: "agent",
      });
      return { value: out, receiptId: out.changeId ?? out.relation.id };
    },
  ));

  tools.push(makeWriteTool(
    "record_timeline_event", "timeline_event_write_v1",
    "Record a dated historical timeline event in a research project with historical date label, CE year span, location, linked entityIds & evidenceIds, and certainty. Reversible via global undo.",
    ["projectId", "title"], ["historicalDateLabel", "ceYearStart", "ceYearEnd", "location", "summary", "entityIds", "evidenceIds", "certainty"],
    {
      projectId: { type: "string" }, title: { type: "string", minLength: 1, maxLength: 240 },
      historicalDateLabel: { type: "string" }, ceYearStart: { type: "integer" }, ceYearEnd: { type: "integer" },
      location: { type: "string" }, summary: { type: "string" },
      entityIds: { type: "array", items: { type: "string" } }, evidenceIds: { type: "array", items: { type: "string" } },
      certainty: { enum: ["confirmed", "probable", "algorithmic"] },
    },
    (ctx, i) => {
      const out = need(deps.historyTools).createTimelineEvent(ctx.authenticatedAccountId, String(i.projectId), {
        title: String(i.title),
        ...(typeof i.historicalDateLabel === "string" ? { historicalDateLabel: i.historicalDateLabel } : {}),
        ...(typeof i.ceYearStart === "number" ? { ceYearStart: i.ceYearStart } : {}),
        ...(typeof i.ceYearEnd === "number" ? { ceYearEnd: i.ceYearEnd } : {}),
        ...(typeof i.location === "string" ? { location: i.location } : {}),
        ...(typeof i.summary === "string" ? { summary: i.summary } : {}),
        ...(Array.isArray(i.entityIds) ? { entityIds: i.entityIds as string[] } : {}),
        ...(Array.isArray(i.evidenceIds) ? { evidenceIds: i.evidenceIds as string[] } : {}),
        ...(i.certainty ? { certainty: i.certainty as EpistemicCertainty } : {}),
        actorKind: "agent",
      });
      return { value: out, receiptId: out.changeId ?? out.event.id };
    },
  ));

  // 5. Writing Review, Evidence Impact & Global Undo
  tools.push(makeReadTool(
    "read_manuscript_review_state", nativeReview ? "manuscript_review_read_v2" : "manuscript_review_read_v1",
    nativeReview
      ? "Read one saved private manuscript's Word comments, replies and tracked edits, earlier notes and replacement history. Only verifiedSelf proves account authorship. File names and authors are metadata only. Follow nextCursor with the same arguments and cursor. For an optional block diff provide both fromRevision and toRevision. Shared manuscripts use read_shared_manuscript_edition."
      : "Read margin comments, pending/resolved track changes, and optional block-level revision diff for a private manuscript.",
    ["manuscriptId"], ["fromRevision", "toRevision",...(nativeReview ? ["cursor"] : [])],
    { manuscriptId: { type: "string" }, fromRevision: { type: "integer", minimum: 1 }, toRevision: { type: "integer", minimum: 1 },
      ...(nativeReview && {cursor:{type:"string",pattern:"^[a-f0-9]{64}:[1-9][0-9]{0,8}$"}}) },
    (ctx, i) => {
      const svc = need(deps.writingReview);
      const manuscriptId = String(i.manuscriptId), actor=ctx.authenticatedAccountId;
      const projectId=typeof i.projectId === "string" ? i.projectId : undefined;
      if (nativeReview && (i.fromRevision===undefined)!==(i.toRevision===undefined)) throw new ResearchToolError("invalid_input");
      const diff=typeof i.fromRevision==="number" && typeof i.toRevision==="number" ? {from:i.fromRevision,to:i.toRevision} : undefined;
      if (!nativeReview) return {
        manuscriptId,comments:svc.listComments(actor,manuscriptId,projectId),
        trackChanges:svc.listTrackChanges(actor,manuscriptId),
        revisionDiff:diff ? svc.diffRevisions(actor,manuscriptId,diff.from,diff.to) : null,
      };
      const {comments,trackChanges,revisionDiff,word}=svc.reviewState(actor,manuscriptId,projectId,diff);
      const rows=[
        ...word.comments.map(item=>({source:"wordComment",...item})),
        ...word.revisions.map(item=>({source:"wordRevision",...item})),
        ...comments.map(item=>({source:"earlierComment",...item})),
        ...trackChanges.map(item=>({source:"replacementHistory",...item})),
        ...(revisionDiff?.diffs ?? []).map(item=>({source:"revisionDiff",...item})),
      ];
      // Historical decisions can change without changing the saved document revision.
      const digest=createHash("sha256").update(JSON.stringify([actor,manuscriptId,word.revision,diff,rows])).digest("hex");
      const [bound,offset]=String(i.cursor??"").split(":");
      const start=Number(offset??0);
      if (i.cursor!==undefined && (bound!==digest || !Number.isSafeInteger(start) || start<1 || start>=rows.length))
        throw new ResearchToolError("source_changed");
      const {page,next}=windowOf(rows,start,48000);
      if (Buffer.byteLength(JSON.stringify(page))>125000) throw new ResearchToolError("budget_exhausted");
      return {manuscriptId,revision:word.revision,total:rows.length,entries:page,nextCursor:next===null ? null : digest+":"+next,
        ...(page.some(row=>row.source==="wordRevision" && "kind" in row && row.kind==="format") && {wordFormatUsage}),
        ...(page.some(row=>row.source==="wordRevision" && "kind" in row && row.kind==="move") && {wordMoveUsage}),
        ...(trackChanges.length===200 && {replacementHistoryLimitedToMostRecent:200}),
        ...(revisionDiff && {fromRevision:i.fromRevision,toRevision:i.toRevision})};
    },
  ));

  tools.push(makeReadTool(
    "detect_evidence_impact", "evidence_impact_read_v2",
    "Check project evidence and the manuscripts that cite it. A changed edition and an original that cannot currently be verified are separate outcomes.",
    ["projectId"], [],
    { projectId: { type: "string" } },
    (ctx, i) => need(deps.writingReview).detectEvidenceImpact(ctx.authenticatedAccountId, String(i.projectId)),
  ));

  tools.push(makeReadTool(
    "list_change_history", "change_history_read_v1",
    "Inspect the account's Global Change History & Undo log (before/after diffs across project memory, evidence, manuscripts, comments, translations, history graph, and subscriptions).",
    [], ["entityType", "limit"],
    { entityType: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 100 } },
    (ctx, i) => ({
      entries: need(deps.changeHistory).list(ctx.authenticatedAccountId, {
        ...(typeof i.entityType === "string" ? { entityType: i.entityType as ChangeEntityType } : {}),
        ...(typeof i.limit === "number" ? { limit: i.limit } : {}),
      }),
    }),
  ));

  tools.push(makeWriteTool(
    "undo_change_history_entry", "change_history_undo_v1",
    "Undo a reversible change recorded in Global Change History (e.g. reverting a memory note, translation, entity, or subscription change) and record an audit trail.",
    ["changeId"], [],
    { changeId: { type: "string" } },
    (ctx, i) => {
      const res = need(deps.changeHistory).undo(ctx.authenticatedAccountId, String(i.changeId), "agent");
      return { value: res, receiptId: res.undoRecord.id };
    },
  ));

  // 6. Academic Subscriptions & Unified Task Center
  tools.push(makeReadTool(
    "list_academic_subscriptions", "subscriptions_read_v1",
    "List the researcher's academic subscriptions (scholars, keywords, journals, RSS/Atom feeds, database queries) and recently discovered unread/triaged items.",
    [], ["triageStatus", "limit"],
    { triageStatus: { enum: ["unread", "inbox", "project", "dismissed"] }, limit: { type: "integer", minimum: 1, maximum: 100 } },
    (ctx, i) => {
      const svc = need(deps.subscriptions);
      return {
        subscriptions: svc.list(ctx.authenticatedAccountId),
        items: svc.listItems(ctx.authenticatedAccountId, {
          ...(i.triageStatus ? { triageStatus: i.triageStatus as SubscriptionTriageStatus } : {}),
          ...(typeof i.limit === "number" ? { limit: i.limit } : {}),
        }),
      };
    },
  ));

  tools.push(makeWriteTool(
    "create_academic_subscription", "subscriptions_write_v1",
    "Create an opt-in academic subscription (scholar, keyword, journal, publisher, institution, rss_feed, or database_query) with explicit interval and zero-surprise $0 LLM cost cap by default. Reversible via global undo.",
    ["title", "kind", "queryOrUrl"], ["sourceKeys", "checkIntervalMinutes", "targetProjectId"],
    {
      title: { type: "string", minLength: 1, maxLength: 240 },
      kind: { enum: ["scholar", "keyword", "journal", "publisher", "institution", "rss_feed", "database_query"] },
      queryOrUrl: { type: "string", minLength: 1, maxLength: 2048 },
      sourceKeys: { type: "array", items: { type: "string" } },
      checkIntervalMinutes: { type: "integer", minimum: 30, maximum: 43200 },
      targetProjectId: { type: "string" },
    },
    (ctx, i) => {
      const out = need(deps.subscriptions).create(ctx.authenticatedAccountId, {
        title: String(i.title), kind: i.kind as SubscriptionKind, queryOrUrl: String(i.queryOrUrl),
        ...(Array.isArray(i.sourceKeys) ? { sourceKeys: i.sourceKeys as string[] } : {}),
        ...(typeof i.checkIntervalMinutes === "number" ? { checkIntervalMinutes: i.checkIntervalMinutes } : {}),
        ...(typeof i.targetProjectId === "string" ? { targetProjectId: i.targetProjectId } : {}),
        maxLlmCostUsd: 0, actorKind: "agent",
      });
      return { value: out, receiptId: out.changeId ?? out.subscription.id };
    },
  ));

  tools.push(makeWriteTool(
    "triage_subscription_item", "subscriptions_triage_v1",
    "Prepare triaging a discovered academic subscription item into a Research Project (creating a fileless bibliography source), Unread, or Dismissed. Fileless subscription records cannot be sent to the source-bound Research Inbox.",
    ["itemId", "status"], ["projectId"],
    { itemId: { type: "string" }, status: { enum: ["unread", "project", "dismissed"] }, projectId: { type: "string" } },
    (ctx, i) => {
      const item = need(deps.subscriptions).triageItem(ctx.authenticatedAccountId, String(i.itemId), {
        status: i.status as SubscriptionTriageStatus,
        ...(typeof i.projectId === "string" ? { projectId: i.projectId } : {}),
      });
      return { value: { item }, receiptId: `triage_${item.id}` };
    },
  ));

  tools.push(makeReadTool(
    "inspect_task_center", "task_center_read_v1",
    "Read this account's recent Agent runs, local OCR book jobs and saved task checkpoints. Cost totals cover only the recorded checkpoints. An unreported cost is unknown.",
    [], ["onlyActive", "limit"],
    { onlyActive: { type: "boolean" }, limit: { type: "integer", minimum: 1, maximum: 100 } },
    (ctx, i) => need(deps.taskCenter).snapshot(ctx.authenticatedAccountId, {
      includeSourceTitles: false,
      onlyActive: Boolean(i.onlyActive),
      ...(typeof i.limit === "number" ? { limit: i.limit } : {}),
    }),
  ));

  return tools;
}

/** The same domain executor is reachable only after Operations consumes a genuine human grant. */
export function createV1WorkstationOperations(deps: V1WorkstationAgentDeps): ResearchWorkstationWritePorts {
  // Operations can still receive approved, language-less translation drafts from older registries.
  const tools = new Map(buildV1WorkstationTools(deps, true).filter(tool => tool.definition.effect === "write").map(tool => [tool.definition.name, tool]));
  const need = <T>(service: T | undefined): T => {
    if (!service) throw new ResearchToolError("capability_unavailable");
    return service;
  };
  const domainCall = <T>(work: () => T): T => {
    try { return work(); }
    catch (error) {
      // Approval HTTP and cached-decision filtering consume the Operations domain, not model-tool exception classes.
      if (error instanceof ResearchToolError || error instanceof ResearchProviderError) throw new ResearchOperationError(error.code);
      throw error;
    }
  };
  const prepare = (principal: ResearchAgentPrincipal, run: AgentRunState, action: string, raw: Json, historical = false) => {
    const tool = tools.get(action);
    if (!tool) throw new ResearchToolError("tool_not_allowed");
    tool.parse(raw);
    const input = scopedInput(run, action, raw), accountId = principal.accountId;
    let before: unknown = null;
    let translationScope: TranslationScopeKind | undefined;
    try {
      if (typeof input.projectId === "string") need(deps.projectMemory).list(accountId, input.projectId);
      if (typeof input.targetProjectId === "string") need(deps.projectMemory).list(accountId, input.targetProjectId);
      if (action === "save_document_page_mapping") {
        before = { mappings: need(deps.readerScholarly).listPageMappings(accountId, String(input.libraryId), String(input.fileId), String(input.sourceId)) };
      } else if (action === "save_document_translation") {
        // The service validates optional project/document bindings independently of persisted translations.
        need(deps.readerScholarly).assertTranslationTarget(accountId, input,
          run.envelope.scope.kind === "project" ? run.envelope.scope.projectId : undefined);
        if (!historical) translationMetadata(input.uncertainNotes, input.glossarySnapshot);
        before = { sourceId: input.sourceId ?? null, projectId: input.projectId ?? null };
      } else if (action === "revise_document_translation") {
        const translation = need(deps.readerScholarly).getTranslation(accountId, String(input.translationId));
        if (run.envelope.scope.kind === "project" && translation.projectId !== run.envelope.scope.projectId)
          throw new ResearchToolError("not_found_or_forbidden");
        if (!historical && translation.revision !== input.expectedRevision) throw new ResearchToolError("version_conflict");
        input.translatedText = String(input.translatedText).trim();
        if (!input.translatedText) throw new ResearchToolError("invalid_input");
        // Display the authorized scope without changing the digest of pending approvals.
        translationScope = translation.scopeKind;
        before = { translationId: translation.id, translatedText: translation.translatedText, revision: translation.revision,
          projectId: translation.projectId, libraryId: translation.libraryId, fileId: translation.fileId,
          sourceId: translation.sourceId, physicalPage: translation.physicalPage };
      } else if (action === "undo_change_history_entry") {
        const change = need(deps.changeHistory).get(accountId, String(input.changeId));
        if (!historical && (!change.reversible || change.undoneAt !== null)) throw new ResearchToolError("source_changed");
        before = change;
      } else if (action === "triage_subscription_item") {
        before = need(deps.subscriptions).getItem(accountId, String(input.itemId));
      } else if (["record_history_relation", "record_timeline_event"].includes(action)) {
        const graph = need(deps.historyTools).getGraph(accountId, String(input.projectId));
        const ids = action === "record_history_relation" ? [input.sourceEntityId, input.targetEntityId] : (input.entityIds ?? []) as string[];
        const entities = (ids as string[]).map(id => graph.entities.find(entity => entity.id === id));
        if (!historical && entities.some(entity => !entity)) throw new ResearchToolError("not_found_or_forbidden");
        before = { projectId: input.projectId, entities: entities.filter(Boolean) };
      } else {
        before = { projectId: input.projectId ?? input.targetProjectId ?? null };
      }
      return { tool, input: json(input), before: json(before), translationScope };
    } catch (error) { wrapErr(error); }
  };
  return {
    authorize(principal, run, action, raw) { domainCall(() => { prepare(principal, run, action, raw, true); }); },
    inspect(principal, run, action, raw) {
      return domainCall(() => {
        const checked = prepare(principal, run, action, raw);
        return { ...(checked.translationScope && {translationScope: checked.translationScope}), before: checked.before, after: { action: "v1_workstation_write", toolName: action, input: checked.input } };
      });
    },
    execute(principal, run, action, raw) {
      return domainCall(() => {
        const checked = prepare(principal, run, action, raw);
        const result = checked.tool.execute({ runId: run.envelope.runId, authenticatedAccountId: principal.accountId,
          authRevision: principal.authRevision, leaseEpoch: run.leaseEpoch, toolCallId: "confirmed_workstation_write", signal: new AbortController().signal }, checked.input);
        if (result instanceof Promise) throw new ResearchToolError("capability_unavailable");
        if (!result.ok) throw new ResearchToolError(result.error.code);
        // The immutable review stores full input; the commit's bounded receipt needs only saved identities, not a second copy of long prose.
        const value = result.value as Record<string, unknown>;
        const entity = ["entry", "mapping", "translation", "entity", "relation", "event", "undoRecord", "subscription", "item"]
          .map(key => value[key]).find(candidate => candidate && typeof candidate === "object") as Record<string, unknown> | undefined;
        if (!entity || typeof entity.id !== "string") throw new ResearchToolError("outcome_unknown");
        return { entityId: entity.id, changeId: typeof value.changeId === "string" ? value.changeId : null,
          revision: typeof entity.revision === "number" ? entity.revision : null };
      });
    },
  };
}

async function searchDeviceLibrary(deps: V1WorkstationAgentDeps, context: CoreExecutionContext, run: AgentRunState,
  input: Record<string, unknown>, libraryId: string | null, limit: number, external: boolean, allowed?: ReadonlyMap<string, string | null>) {
  // A writing project pins an edition. A collection follows the current authorized edition of each file.
  const ids = allowed && [...allowed.keys()];
  const accepts = (id: string, sourceId: string) => !allowed || (allowed.has(id) && (allowed.get(id) === null || allowed.get(id) === sourceId));
  const kinds = Array.isArray(input.kinds) && input.kinds.length ? input.kinds : null;
  const query = String(input.query).trim();
  const cachedTitles = !libraryId && ((run.envelope.scope.kind === "auto" && !allowed) ||
    (usesV40Tools(run.envelope.registryVersion) && !!allowed?.size));
  const includeHoldings = deps.searchHoldings && (libraryId || cachedTitles) && query.length <= 100 && (!kinds || kinds.includes("library_holding"));
  const [found, holdings] = await Promise.all([
    !kinds || kinds.includes("library_page")
      ? deps.deviceSearch!(context.authenticatedAccountId, { ...input, ...(libraryId && { sharedLibraryId: libraryId }),
        ...(ids && {resourceIds:ids, limit}) }) : [],
    includeHoldings ? deps.searchHoldings!(context.authenticatedAccountId, libraryId, query, limit,
      null, {}, "relevance", input.mode === "exact" ? "exact" : "hybrid", ids) : null,
  ]);
  const libraryResult = found && typeof found === "object" && "pages" in found && Array.isArray(found.pages)
    && "indexes" in found ? found : null;
  const matches = libraryResult ? libraryResult.pages : found;
  if (allowed && !Array.isArray(matches)) throw new ResearchToolError("context_unavailable");
  const pages = Array.isArray(matches) ? matches.flatMap(hit => {
    if (run.envelope.scope.kind === "library" && hit?.libraryId !== run.envelope.scope.libraryId) return [];
    if (!allowed && run.envelope.workspace.navigation.operationLibraryId && hit?.libraryId!==libraryId) return [];
    if (allowed && ((libraryId && hit?.libraryId !== libraryId) || !hit?.sourceId || !accepts(hit.resourceId, hit.sourceId))) return [];
    return external && (!libraryId || hit?.libraryId !== libraryId) ? [] : [hit];
  }) : [];
  const books = holdings ? holdingSummaries(holdings, libraryId ?? undefined).filter(book =>
    (!cachedTitles || (holdings.catalogueOrigin === "device_cache" && book.libraryId && book.source)) &&
    (!allowed || (book.source && accepts(book.resourceId, book.source.sourceId)))) : [];
  const cloudHoldings = holdings ? {available:true, catalogueOrigin:catalogueOrigin(holdings), libraryId, hasMore:holdings.nextCursor !== null, items:books} : {available:false};
  return { pages, books, details: {
    ...(libraryResult ? {libraryPageMatches:pages, indexes:libraryResult.indexes} : pages.length ? {devicePageMatches:pages} : {}),
    ...(includeHoldings && {cloudHoldings}),
  } };
}

export function createV1WorkstationTools(deps: V1WorkstationAgentDeps,
  options: { store: ResearchAgentStore; operations: ResearchAgentOperations; projectScope?: ResearchProjectScope; historicalV37?: boolean; nativeReview?:boolean;
    indexedReader?: Pick<import("./indexed-reader.js").ResearchIndexedReader,"withVerifiedSelection">;
    mappingAccess?: DeviceTranscriptionAccess;
    locateSource?: (p:ResearchAgentPrincipal, locator:{resourceId:string;sourceId:string})=>Promise<{source:SourceVersion;libraryId:string|null}|null>;
    mayReadDeviceSources?: (run:AgentRunState)=>boolean; externalDeviceModel?: (run:AgentRunState)=>boolean }): RegisteredResearchTool[] {
  return buildV1WorkstationTools(deps, options.historicalV37, options.nativeReview).map(tool => {
    async function read(context: CoreExecutionContext, raw: Json) {
      const run = options.store.load({accountId:context.authenticatedAccountId,authRevision:context.authRevision},context.runId);
      const input = scopedInput(run,tool.definition.name,raw);
      const project = options.projectScope, navigation = run.envelope.workspace.navigation;
      const scope=run.envelope.scope;
      if (tool.definition.name==="read_manuscript_review_state" && deps.deviceSearch && !options.mayReadDeviceSources?.(run))
        throw new ResearchToolError("tool_not_allowed");
      const mapping = tool.definition.name==="read_document_page_mappings";
      const readPageLabel = mapping && usesV40Tools(run.envelope.registryVersion) && !!options.mappingAccess &&
        (scope.kind==="auto" || scope.kind==="library") && input.physicalPage!==undefined;
      if (mapping && scope.kind!=="objects" && scope.kind!=="project" && input.artifactVersionId!==undefined)
        throw new ResearchToolError("invalid_input");
      if (mapping && (readPageLabel || scope.kind==="objects" || scope.kind==="project")) {
        const principal={accountId:context.authenticatedAccountId,authRevision:context.authRevision};
        // Only a read of this physical page can bind the short form. A catalogue match is insufficient.
        const page = readPageLabel ? options.store.deviceReadLocator(context,String(input.fileId),Number(input.physicalPage)) : null;
        if (readPageLabel && !page) throw new ResearchToolError("context_unavailable");
        if (page && (page.libraryId!==input.libraryId ||
            (input.sourceId!==undefined && input.sourceId!==page.sourceId))) throw new ResearchToolError("tool_not_allowed");
        const exact = page ? {sourceId:page.sourceId,artifactId:page.artifactId,artifactVersionId:page.artifactVersionId,...input} : raw;
        const {libraryId,fileId,sourceId,artifactId,artifactVersionId,physicalPage}=parseBoundedToolObject(exact as Json,exactMappingSchema) as
          {libraryId:string;fileId:string;sourceId:string;artifactId:string;artifactVersionId:string;physicalPage:number};
        const source={resourceId:fileId,sourceId,artifactId,artifactVersionId};
        const verifyModel = () => {
          if (!options.mayReadDeviceSources?.(run)) throw new ResearchToolError("tool_not_allowed");
          // External access to a saved label is limited to the same page already read
          // under this run's grant, even for an explicitly selected work or project.
          if (readPageLabel) return;
          const external = options.externalDeviceModel?.(run);
          if (external === false) return;
          if (!options.mappingAccess || !external) throw new ResearchToolError("tool_not_allowed");
          const read = options.store.deviceReadLocator(context,fileId,physicalPage);
          if (!read) throw new ResearchToolError("context_unavailable");
          if (read.libraryId!==libraryId || !sameResearchSource(read,source)) throw new ResearchToolError("tool_not_allowed");
        };
        const verify = async () => {
          if (!project || !options.locateSource) throw new ResearchToolError("tool_not_allowed");
          verifyModel();
          if (scope.kind==="objects") {
            const selected=selectedWholeSource(run.envelope,fileId);
            if (!selected || !sameResearchSource(selected,source)) throw new ResearchToolError("tool_not_allowed");
          }
          project.deviceSourceScope(principal,run,source,libraryId);
          const proof=await options.locateSource(principal,source);
          if (!proof || proof.libraryId!==libraryId) throw new ResearchToolError("not_found_or_forbidden");
          if (!sameResearchSource(proof.source,source)) throw new ResearchToolError("source_changed");
          if (context.signal.aborted) throw new ResearchToolError("cancelled");
          project.deviceSourceScope(principal,run,source,libraryId);
          verifyModel();
        };
        try {
          await verify();
          const resolve = () => {
            if (!deps.readerScholarly) throw new ResearchToolError("capability_unavailable");
            return deps.readerScholarly.resolvePhysicalPage(principal.accountId,libraryId,fileId,sourceId,physicalPage);
          };
          const {mapped,printedLabel}=options.mappingAccess ? await options.mappingAccess(principal.accountId,
            {kind:"mapping",fileId,libraryId,sourceId,selectedSource:{resourceId:fileId,libraryId,sourceId}},resolve) : resolve();
          await verify();
          return {ok:true as const,receiptIds:[],operationReceiptId:null,value:json({physicalPage,mapped,printedLabel:mapped?printedLabel:null})};
        } catch (error) {
          if (error instanceof ResearchProjectScopeError) throw new ResearchToolError(error.code);
          wrapErr(error);
        }
      }
      if (tool.definition.name === "read_document_page_mappings" && (scope.kind==="reader_page" || scope.kind==="reader_selection")) {
        const accountId = context.authenticatedAccountId;
        const label=()=>{
          try {
            if (!project || !deps.readerScholarly) throw new ResearchToolError("capability_unavailable");
            const { source, libraryId, physicalPage } = project.authorizeReaderPageForPrincipal(
              { accountId, authRevision: context.authRevision }, run);
            if (!libraryId || input.libraryId !== libraryId || input.fileId !== source.resourceId ||
                (input.sourceId !== undefined && input.sourceId !== source.sourceId) ||
                (input.physicalPage !== undefined && input.physicalPage !== physicalPage)) throw new ResearchToolError("tool_not_allowed");
            // Citation prefixes and mapping notes can contain arbitrary private text.
            const { printedLabel, mapped } = deps.readerScholarly.resolvePhysicalPage(
              accountId, libraryId, source.resourceId, source.sourceId, physicalPage);
            return { ok:true as const, receiptIds:[], operationReceiptId:null,
              value:json({ physicalPage, mapped, printedLabel: mapped ? printedLabel : null }) };
          } catch (error) {
            if (error instanceof ResearchProjectScopeError) throw new ResearchToolError(error.code);
            wrapErr(error);
          }
        };
        if (scope.kind==="reader_page") return label();
        if (!options.indexedReader) throw new ResearchToolError("capability_unavailable");
        return options.indexedReader.withVerifiedSelection(context,label);
      }
      if (tool.definition.name === "global_hybrid_search" && scope.kind==="objects") {
        // Title search only. The indexed passage reader owns excerpt and whole-text boundaries.
        if (input.projectId!==undefined || input.cursor!==undefined ||
            (Array.isArray(input.kinds) && input.kinds.some(kind=>kind!=="library_holding")))
          throw new ResearchToolError("tool_not_allowed");
        const query=typeof input.query==="string" ? input.query.trim() : "";
        if (!query || query.length>100) throw new ResearchToolError("invalid_input");
        if (!project || !deps.searchHoldings || !options.locateSource) throw new ResearchToolError("capability_unavailable");
        const principal={accountId:context.authenticatedAccountId,authRevision:context.authRevision};
        const editions=run.envelope.referents.flatMap(ref=>ref.kind==="source" && scope.objectIds.includes(ref.id) ? [ref.source] : []);
        if (!editions.length) throw new ResearchToolError("tool_not_allowed");
        const mode=input.mode==="exact" ? "exact" : "hybrid",limit=Number(input.limit ?? 40);
        const books:ReturnType<typeof holdingSummaries>=[];
        const check=()=>{
          if (context.signal.aborted) throw new ResearchToolError("cancelled");
          if (deps.deviceSearch && !options.mayReadDeviceSources?.(run)) throw new ResearchToolError("tool_not_allowed");
        };
        const groups=new Map<string,SourceVersion[]>();
        for (const source of editions) {
          check();
          const actual=await options.locateSource(principal,source);
          if (!actual?.libraryId) throw new ResearchToolError("not_found_or_forbidden");
          if (!sameResearchSource(actual.source,source)) throw new ResearchToolError("source_changed");
          project.deviceSourceScope(principal,run,source,actual.libraryId);
          if (input.libraryId!==undefined && input.libraryId!==actual.libraryId) continue;
          const group=groups.get(actual.libraryId) ?? [];
          group.push(source);
          groups.set(actual.libraryId,group);
        }
        if (!groups.size) throw new ResearchToolError("tool_not_allowed");
        let hasMore=false;
        for (const [libraryId,group] of groups) {
          check();
          const ids=[...new Set(group.map(source=>source.resourceId))];
          const page=await deps.searchHoldings(principal.accountId,libraryId,query,limit,null,{},"relevance",mode,ids);
          check();
          if (!page) throw new ResearchToolError("context_unavailable");
          for (const book of holdingSummaries(page,libraryId)) {
            // A replaced file is another edition than the selected one. The other books are still valid matches.
            if (book.source && group.some(source=>sameResearchSource(source,book.source!))) books.push(book);
          }
          hasMore ||= page.nextCursor!==null || books.length>limit;
        }
        const base=globalSearchResult(query,foldHistoricalVariants(query),mode,[],0);
        const sources=books.slice(0,limit);
        return {ok:true as const,value:json({...mergeLibraryMatches(base,[],sources,null,limit),sources,hasMore}),receiptIds:[],operationReceiptId:null};
      }
      if (tool.definition.name === "global_hybrid_search" && input.query === undefined) {
        if (input.projectId) throw new ResearchToolError("context_unavailable");
        const { sort: storedSort, mode: storedMode, ...storedFilters } = navigation.search.filters;
        const openFilters = Object.fromEntries(Object.entries(storedFilters).flatMap(([key, values]) => values.length === 1 ? [[key, values[0]!]] : []));
        const openQuery = navigation.search.query.trim();
        // The search or filter open in the Library, otherwise every holding.
        const asked = typeof input.libraryId === "string" ? input.libraryId : null;
        const open = scope.kind === "auto" && navigation.module === "library" && !!navigation.libraryId && input.wholeLibrary !== true &&
          (!asked || asked === navigation.libraryId) && (!!openQuery || !!Object.keys(openFilters).length);
        // Without a Library the device can still list its verified cached originals.
        const libraryId = open ? navigation.libraryId : asked ?? operationLibrary(scope, run.envelope.workspace);
        const filters = open ? openFilters : {}, query = open ? openQuery : "";
        const mode = open && storedMode?.[0] === "exact" ? "exact" : undefined;
        const sort = typeof input.sort === "string" ? input.sort : open ? storedSort?.[0] ?? "relevance" : "title_asc";
        if (Array.isArray(input.kinds) && input.kinds.some(kind => kind !== "library_holding" && kind !== "library_page"))
          throw new ResearchToolError("invalid_input");
        if (!deps.searchHoldings || (deps.deviceSearch && !options.mayReadDeviceSources?.(run))) throw new ResearchToolError("tool_not_allowed");
        const cursor = typeof input.cursor === "string" ? input.cursor : null;
        let page:LibrarySearchPage|null;
        try {
          page = await deps.searchHoldings(context.authenticatedAccountId,libraryId,query,Number(input.limit ?? (open ? 40 : 80)),cursor,filters,sort,mode);
        } catch (error) {
          if (error instanceof SearchInputError) throw new ResearchToolError("invalid_input");
          if (error instanceof LibraryError && error.code === "not_found") throw new ResearchToolError("not_found_or_forbidden");
          throw error;
        }
        if (!page) throw new ResearchToolError("context_unavailable");
        if (cursor && page.nextCursor === cursor) throw new ResearchToolError("source_changed");
        if (!open) return {ok:true as const,value:json({observation:LIBRARY_LISTING,catalogueOrigin:catalogueOrigin(page),libraryId,
          // Cached copies come in no particular order.
          ...(page.catalogueOrigin !== "device_cache" && {sort}),
          items:listedHoldings(page,libraryId),hasMore:page.nextCursor !== null,nextCursor:page.nextCursor}),receiptIds:[],operationReceiptId:null};
        return {ok:true as const,value:json({observation:"current_library_search",catalogueOrigin:catalogueOrigin(page),libraryId,query,filters,sort,...(mode && {mode}),
          items:holdingSummaries(page),hasMore:page.nextCursor !== null,nextCursor:page.nextCursor}),receiptIds:[],operationReceiptId:null};
      }
      if (tool.definition.name === "global_hybrid_search" && input.cursor !== undefined) throw new ResearchToolError("invalid_input");
      const wholeLibrary = input.wholeLibrary === true;
      delete input.wholeLibrary;
      if (wholeLibrary && deps.deviceSearch && !options.mayReadDeviceSources?.(run)) throw new ResearchToolError("tool_not_allowed");
      // Older workspace-only automatic runs did not default to the open collection.
      const autoTarget = scope.kind === "auto" && (!!deps.deviceSearch || usesV40Tools(run.envelope.registryVersion));
      const selectTarget = tool.definition.name === "global_hybrid_search" && (scope.kind === "project" || autoTarget);
      const personal = Array.isArray(input.kinds) && input.kinds.some(kind => kind !== "library_holding" && kind !== "library_page");
      const defaultTarget = wholeLibrary || input.libraryId || personal ? null : navigation.collectionId ?? navigation.projectId;
      const target = !selectTarget ? null : typeof input.projectId === "string" ? input.projectId : defaultTarget;
      if (target && options.externalDeviceModel?.(run) && !selectedProjectTarget(run,target)) {
        if (!project?.isWritingProject(run, target)) throw new ResearchToolError("tool_not_allowed");
        // An online model may search the drafts and records of every project. Those tied to an original stay with the open project.
        const {base, limits} = await searchWithRecords(deps, context, {...input, projectId:target}, new Set(), false);
        return {ok:true as const, value:json({...base, ...limits}), receiptIds:[], operationReceiptId:null};
      }
      if (target && !deps.deviceSearch && navigation.researchProjectId !== target &&
          (navigation.collectionId === target || project?.hasCollection(context.authenticatedAccountId, target))) {
        const collectionId = target;
        if (!project || !deps.globalSearch) throw new ResearchToolError("capability_unavailable");
        const members = () => options.store.inRunTransaction(context, current =>
          project.collectionResourceIds(context, current, { projectId: collectionId }));
        const ids = members();
        let result: GlobalHybridSearchResponse;
        try {
          result = deps.globalSearch.searchCollection(context.authenticatedAccountId, {
            query: String(input.query),
            ...(input.mode === "exact" && { mode: "exact" }),
            ...(Array.isArray(input.kinds) && { kinds: input.kinds as GlobalSearchEntityKind[] }),
            ...(typeof input.libraryId === "string" && { libraryId: input.libraryId }),
            ...(typeof input.limit === "number" && { limit: input.limit }),
          }, ids);
        } catch (error) { wrapErr(error); }
        if (providerJson(ids) !== providerJson(members())) throw new ResearchToolError("source_changed");
        return { ok: true as const, value: json({ ...result, collectionId }), receiptIds: [], operationReceiptId: null };
      }
      if (project && selectTarget && deps.deviceSearch) {
        if (target && project.isWritingProject(run, target)) {
          input.projectId = target;
          if (!options.mayReadDeviceSources?.(run)) throw new ResearchToolError("tool_not_allowed");
          const members = () => options.store.inRunTransaction(context, current => project.writingHoldings(context, current, target));
          const editions = members();
          const limit = Number(input.limit ?? 40);
          const books: ReturnType<typeof holdingSummaries> = [];
          const libraries = new Set(editions.map(item => item.libraryId));
          let singleLibraryHoldings;
          const coverage: unknown[] = [];
          const pages: unknown[] = [];
          for (const libraryId of libraries) {
            if (input.libraryId && input.libraryId !== libraryId) continue;
            const allowed = new Map(editions.filter(item => item.libraryId === libraryId).map(item => [item.resourceId, item.sourceId]));
            const matches = await searchDeviceLibrary(deps, context, run, input, libraryId, limit, !!options.externalDeviceModel?.(run), allowed);
            singleLibraryHoldings = matches.details.cloudHoldings;
            coverage.push({libraryId, indexes:"indexes" in matches.details ? matches.details.indexes : null, catalogueOrigin:singleLibraryHoldings?.catalogueOrigin ?? null});
            books.push(...matches.books.slice(0, limit - books.length));
            pages.push(...matches.pages.slice(0, limit - pages.length));
            if (pages.length === limit && books.length === limit) break;
          }
          if (providerJson(editions) !== providerJson(members())) throw new ResearchToolError("source_changed");
          const {base, limits} = await searchWithRecords(deps, context, input, new Set(books.map(book => book.resourceId)), true);
          const libraryId = libraries.size === 1 ? editions[0]!.libraryId : null;
          return { ok: true as const, value: json({ ...mergeLibraryMatches(base, pages, books, libraryId, limit), ...limits, devicePageMatches: pages, libraryCoverage:coverage,
            ...(libraryId ? {cloudHoldings:{...singleLibraryHoldings,libraryId, items:books}} : {sources:books}) }), receiptIds: [], operationReceiptId: null };
        }
        if (target && (target === navigation.collectionId || project.hasCollection(context.authenticatedAccountId, target))) {
          if (!options.mayReadDeviceSources?.(run)) throw new ResearchToolError("tool_not_allowed");
          const query = String(input.query).trim().normalize("NFC");
          if (!query || query.length > 200) throw new ResearchToolError("invalid_input");
          const members = () => options.store.inRunTransaction(context, current =>
            project.collectionResourceIds(context, current, { projectId: target }));
          const ids = members();
          const limit = Number(input.limit ?? 40);
          const libraryId = typeof input.libraryId === "string" ? input.libraryId : navigation.libraryId;
          const result = globalSearchResult(query, foldHistoricalVariants(query), input.mode === "exact" ? "exact" : "hybrid", [], 0);
          const { pages, books, details } = ids.length ? await searchDeviceLibrary(deps, context, run, { ...input, projectId:target },
            libraryId, limit, !!options.externalDeviceModel?.(run), new Map(ids.map(id => [id, null]))) : { pages:[], books:[], details:{} };
          if (providerJson(ids) !== providerJson(members())) throw new ResearchToolError("source_changed");
          return { ok:true as const, value:json({ ...mergeLibraryMatches(result, pages, books, libraryId, limit),
            collectionId:target, ...details }), receiptIds:[], operationReceiptId:null };
        }
        // Legacy runs can have a project locator without a distinct writing-project binding.
        if (target) input.projectId = target;
      }
      if (tool.definition.name === "global_hybrid_search" && deps.deviceSearch && options.mayReadDeviceSources?.(run) &&
        !input.projectId) {
        const libraryId = typeof input.libraryId === "string" ? input.libraryId : navigation.libraryId;
        const { pages, books, details } = await searchDeviceLibrary(
          deps, context, run, input, libraryId, Number(input.limit ?? 40), !!options.externalDeviceModel?.(run));
        const {base, limits} = await searchWithRecords(deps, context, input, new Set(books.map(book => book.resourceId)), !options.externalDeviceModel?.(run));
        const merged = mergeLibraryMatches(base, pages, books, libraryId, Number(input.limit ?? 40));
        return {ok:true as const, receiptIds:[], operationReceiptId:null, value:json({...merged, ...limits, ...details})};
      }
      return tool.execute(context,json(input));
    }
    if (tool.definition.effect === "read") return { ...tool,
      parse(raw) {
        if (tool.definition.name==="global_hybrid_search" && raw && typeof raw==="object" && "wholeLibrary" in raw)
          return parseBoundedToolObject(raw,automaticSearchDefinition(tool.definition).inputSchema);
        if (tool.definition.name==="read_document_page_mappings" && raw && typeof raw==="object" && "artifactVersionId" in raw)
          return parseBoundedToolObject(raw,exactMappingSchema);
        return tool.parse(raw);
      },
      execute: read,
      async revalidate(context, raw, result, phase) {
        if (phase === "fresh" || !result.ok) return;
        if (isLibraryListing(result.value)) {
          // Titles read earlier stay what they were when books are added or renamed. Only access to the Library is checked again.
          const {cursor:_cursor, ...rest} = raw as Record<string,Json>;
          await read(context,{...rest,limit:1});
          return;
        }
        const current = await read(context,raw);
        // Task progress changes continuously; only current account authorization is rechecked for that observation.
        if (tool.definition.name !== "inspect_task_center" && providerJson(current) !== providerJson(result)) throw new ResearchToolError("source_changed");
      },
    };
    return workstationProposalTool(tool,options.operations);
  });
}
