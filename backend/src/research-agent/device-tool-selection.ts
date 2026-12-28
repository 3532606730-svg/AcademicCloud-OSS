import { FORMAT_SCHOLARLY_CITATION_TOOL } from "./scholarly-tools-contract.js";
import { selectedProjectTargets } from "./project-scope.js";
import { matchesPagePassage } from "./quote-normalization.js";
import { CATALOGUE_DISCOVERY_TOOL, CATALOGUING_STATUS, LIBRARY_PDF_STATES_TOOL, READ_LIBRARY_TEXT, START_CATALOGUING, START_LIBRARY_TEXT } from "./catalogue-contract.js";
import { selectedWholeSource, EDITION_LIBRARY_ID_GUIDANCE, RESEARCH_LIBRARY_ID_FIELD, RESEARCH_LIBRARY_ID_NOTE, type CoreExecutionContext, type Json, type ProviderStep, type RunEnvelope, type ToolDefinition } from "./contracts.js";
import { foundPageListInput, indexedPageListInput } from "./read-tools.js";
import { PROPOSE_EVIDENCE_CARD_TOOL, LIST_RESEARCH_PROJECTS_TOOL, READ_RESEARCH_PROJECT_WORKSPACE_TOOL, PROPOSE_PROJECT_SOURCE_LINK_TOOL, PROPOSE_MANUSCRIPT_FOOTNOTE_TOOL, PROPOSE_MANUSCRIPT_PATCH_TOOL, READ_MANUSCRIPT_CONTENT_TOOL } from "./manuscript-tools-contract.js";
import { PROPOSAL_REVIEW_NOTE } from "./operations-tools.js";
import { deviceResearchInstruction } from "./research-instructions.js";
import { parseBoundedToolObject } from "./tool-input.js";
import { ResearchToolError, type RegisteredResearchTool } from "./tool-registry.js";

import { exactMappingProject, exactMappingSchema, isLibraryListing } from "./v1-workstation-contract.js";
import { SELECTED_HOLDING_KEYS } from "../drive/document-source.js";

export const LOAD_TOOLS = "load_research_tools";
const namesSchema: Json = { type: "array", minItems: 1, maxItems: 32, uniqueItems: true,
  items: { type: "string", minLength: 1, maxLength: 128 } };
const inputSchema: Json = { type: "object", required: ["names"], additionalProperties: false, properties: { names: namesSchema } };

/** One line for a tool that is not loaded: its exact name and what it is for. With bare names a model
 * reported that footnotes cannot be added, although the tool for them was on the list. */
function listed({ name, description }: ToolDefinition): string {
  const purpose = description.replace(PROPOSAL_REVIEW_NOTE, "").split(/(?<=(?<!e\.g)[.!?])\s/u, 1)[0]!;
  return name + ": " + (purpose.length > 110 ? purpose.slice(0, 109) + "…" : purpose);
}

export type InvestigationMode = "parallel" | "off";

/** Whether the main assistant may hand questions to independent readers. They work at the same time with every configured model. */
export function investigationMode(envelope: RunEnvelope, execution: "device" | "external" | null): InvestigationMode {
  if (!execution ||
    !["auto","library","project"].includes(envelope.scope.kind)) return "off";
  // Signed native call identifiers cannot be rebound to branch-local receipt identifiers.
  return envelope.provider.dialect === "google_gemini" ? "off" : "parallel";
}

/** Apply this to the already scoped registry both before discovery and before dispatch. */
export function modelTools(tools: readonly ToolDefinition[], envelope: RunEnvelope, mode: InvestigationMode, local=false, selectedSourcesOnly=false): readonly ToolDefinition[] {
  const {scope}=envelope;
  const targets=selectedSourcesOnly && scope.kind==="auto" ? selectedProjectTargets(envelope) : undefined;
  const selectedOriginal=selectedWholeSource(envelope);
  return tools.filter(tool => tool.name !== "commit_confirmed_operation" &&
    (tool.name!=="list_project_sources" || !targets || targets.length>0) &&
    (scope.kind!=="objects" || tool.name!=="read_classical_transcriptions" || (local && selectedOriginal)) &&
    (tool.name!=="read_document_page_mappings" || (scope.kind!=="objects" && scope.kind!=="project") ||
      (scope.kind==="objects" ? selectedOriginal : exactMappingProject(scope,envelope.workspace))) &&
    (tool.name !== "investigate_sources" || mode !== "off")).map(tool => {
    if (tool.name === "propose_catalogue_patch") {
      tool = {...tool, description: tool.description +
        " Use patch.materialType and patch.canonicalTitle for the record. Put materialClass only in patch.bibliography.materialClass, alongside contributors, publication and expectedBibliographyVersion. Use patch.typeFields.locator for printed pages when supported." +
        " Only propose requested fields. Use patch.bibliography.containerTitle for the full journal or proceedings title. Leave series and volume unchanged unless independently evidenced and requested."};
    }
    if (tool.name === PROPOSE_MANUSCRIPT_PATCH_TOOL || tool.name === "propose_shared_manuscript_patch") {
      tool={...tool,description:tool.description+
        " For research_table insertion, the column names form the header at row 1. dataRows excludes that header. Number data cells from row 2 through dataRows + 1 and columns from 1. For existing tables count the header if present."};
    }
    if (tool.description.includes(RESEARCH_LIBRARY_ID_NOTE))
      tool = {...tool,description:tool.description.replace(RESEARCH_LIBRARY_ID_NOTE," "+EDITION_LIBRARY_ID_GUIDANCE)};
    const schema = tool.inputSchema;
    if (record(schema) && record(schema.properties) && record(schema.properties.libraryId) &&
      schema.properties.libraryId.description === RESEARCH_LIBRARY_ID_FIELD) {
      tool = {...tool,inputSchema:{...schema,properties:{...schema.properties,
        libraryId:{...schema.properties.libraryId,description:EDITION_LIBRARY_ID_GUIDANCE}}}};
    }
    if (scope.kind==="auto" && envelope.workspace.navigation.module==="search" && envelope.workspace.navigation.search.query &&
        tool.name==="global_hybrid_search" && record(tool.inputSchema) && record(tool.inputSchema.properties)) {
      const {query,cursor,...properties}=tool.inputSchema.properties;
      if (record(query)) return {...tool,inputSchema:{...tool.inputSchema,properties:{...properties,query:{...query,
        description:envelope.workspace.navigation.search.filters.kinds?.[0]==="transcription"
          ? "Supply query for a new search. This tool cannot replay a private transcription search."
          : "Call with {} for the submitted workspace search and its filters. Supply query for a new search."}}}};
    }
    if (scope.kind==="objects" && tool.name==="global_hybrid_search" && record(tool.inputSchema) && record(tool.inputSchema.properties)) {
      const {mode,limit}=tool.inputSchema.properties;
      return {...tool,description:"Search titles of the selected complete Library editions only. For passage text use search_indexed_passages. A selected excerpt does not authorize its entire document.",
        inputSchema:{type:"object",additionalProperties:false,required:["query"],properties:{
          query:{type:"string",minLength:1,maxLength:100},...(mode && {mode}),...(limit && {limit})}}};
    }
    if (tool.name === FORMAT_SCHOLARLY_CITATION_TOOL && record(tool.inputSchema) && record(tool.inputSchema.properties))
      return {...tool, description:tool.description+" For a bibliography choose output=bibliography and copy the entry exactly. Keep missing metadata and page locations separate.",
        inputSchema:{...tool.inputSchema,properties:{...tool.inputSchema.properties,output:{
          type:"string",enum:["bibliography","notes","all"],description:"Choose the requested form. Omit for all formats."}}}};
    if (tool.name==="read_knowledge_graph" || tool.name==="create_scholarly_link") {
      const project=scope.kind==="auto" ? " For a named writing project, find its projectId with list_research_projects and pass it explicitly." : "";
      const operation=tool.name==="read_knowledge_graph"
        ? " Supply both entityKind and entityId for backlinks. A graph shows only linked items. Check coverage before drawing conclusions."
        : " Use an existing project source's fileId for holding. Use the record ID for a term, manuscript or evidence card. Check existing links first.";
      return {...tool,description:tool.description+project+operation};
    }
    if (tool.name===PROPOSE_EVIDENCE_CARD_TOOL && record(tool.inputSchema) && record(tool.inputSchema.properties)) {
      const { originalText, translationText, analysisNote, evidenceReceiptIds } = tool.inputSchema.properties;
      if (record(translationText) && record(analysisNote)) return { ...tool,
        description: "Propose a private research project evidence card for human confirmation. For one quote uniquely matching a page read with read_indexed_pages, supply projectId, originalText, physicalPage and any requested note or locator. Core binds that page and its receipt. Omit other fields unless needed. For ambiguous text or multiple versions supply the exact sources and all corresponding page receipts. Use projectSourceId only for an existing project source. Use the confirmed projectId from the workspace or list_research_projects, never the project title. Wait for confirmation before reporting a save.",
        inputSchema: { ...tool.inputSchema,
        properties: { ...tool.inputSchema.properties,
          ...(record(evidenceReceiptIds) && {evidenceReceiptIds:{...evidenceReceiptIds,description:"Omit for one uniquely matched indexed quotation. Otherwise copy the verified page receipts for all quoted pages."}}),
          ...(record(originalText) && { originalText: { ...originalText, description: "Quote the requested passage verbatim. Locate the requested section first and count sentences within it, excluding headings and metadata. Preserve the newline after a line-end hyphen. Keep inline hyphens unchanged." } }),
          translationText: { ...translationText, description: "Include a translation only if requested." },
          analysisNote: { ...analysisNote, description: "Follow the requested language, length and sentence count. Supply just the note without a field label. Put page details in locator." },
        } } };
    }
    if (targets && tool.name==="list_project_sources" && record(tool.inputSchema) && record(tool.inputSchema.properties)) {
      return {...tool, description:"List available originals in the selected collection or writing project only. For records of a writing project found by list_research_projects use read_research_project_workspace. A zero sourceCount already establishes an empty project.",
        inputSchema:{...tool.inputSchema,properties:{...tool.inputSchema.properties,projectId:{type:"string",enum:targets}}}};
    }
    // Mirror the external automatic read boundary in deviceTranscriptionTool.
    // Keep the guidance on the signature so signed results and replay stay intact.
    if (selectedSourcesOnly && !local && scope.kind==="auto" &&
        (tool.name==="read_classical_transcriptions" || tool.name==="read_document_translations")) {
      tool={...tool,description:tool.description+
        " Private document records require the open Reader's resourceId as fileId or the active writing project's projectId. Catalogue hits and PDF reads do not grant access to other private records. An empty list cannot establish their absence. Report this limit, continue supported work and ask for the missing excerpt instead of retrying other IDs."};
    }
    if (tool.name==="read_classical_transcriptions") {
      const coverage=" For saved page-linked transcriptions (页联录文), query this record directly by fileId, not via the PDF page index. A saved transcription can cover only an excerpt. Its page link locates the text but does not establish full-page coverage, adjacent text or verification against the image. Keep claims within the words read.";
      if (scope.kind==="auto" && envelope.workspace.navigation.module==="reader" && envelope.workspace.reader)
        return {...tool, description:"Read saved transcriptions for the open document using fileId='current'. For a different authorized document use its exact fileId. "+tool.description+coverage};
      if (!selectedOriginal) return {...tool,description:tool.description+coverage};
      return {...tool,
        description:"Read standalone transcriptions of one selected complete PDF edition. Use its resourceId as fileId."+coverage,
        inputSchema:{type:"object",additionalProperties:false,required:["fileId"],properties:{fileId:{type:"string"},limit:{type:"integer",minimum:1,maximum:100}}}};
    }
    if ((scope.kind==="auto" || scope.kind==="library") && tool.name==="read_document_page_mappings") return {...tool,
      description:"Resolve a printed label for a PDF page you have read in this turn. Copy libraryId, fileId (resourceId), sourceId and physicalPage. A failed lookup leaves the mapping unknown."+
        (local ? " To list all rules of a cached document omit physicalPage." : "")};
    if ((scope.kind==="objects" || scope.kind==="project") && tool.name==="read_document_page_mappings") return {...tool,
      description:"Read the requested page first. Resolve that physical page to its printed page or folio for a complete selected PDF, collection member or linked project edition. Copy the exact source version, using resourceId as fileId. Only a successful lookup can establish that no mapping is saved.",
      inputSchema:exactMappingSchema};
    if ((scope.kind === "reader_page" || scope.kind === "reader_selection") && tool.name === "read_document_page_mappings") return {...tool,
      description: "Resolve only the open physical PDF page to its printed page or folio. Copy libraryId and fileId (reader.source.resourceId) from the workspace. A missing label leaves the printed page unknown."};
    if (tool.name === "list_deep_research_runs" && envelope.workspace.navigation.savedSearchId) return {...tool,
      description: "Read the selected saved search with {}. Follow nextOffset using offset. Use the returned sources to read originals.",
      inputSchema: {type:"object",additionalProperties:false,properties:{offset:{type:"integer",minimum:0}}}};
    return tool;
  });
}

/** Loads signatures for the next model step. All execution still goes through ResearchToolRegistry. */
export function researchToolLoader(available: (context: CoreExecutionContext) => readonly ToolDefinition[]): RegisteredResearchTool {
  function check(context: CoreExecutionContext, input: Json) {
    const nothingOpen = new Set(["list_project_sources"]);
    const { names } = input as { names: string[] };
    const permitted = new Set(available(context).map(tool => tool.name));
    const unavailable = names.filter(name => !permitted.has(name));
    return { names: names.filter(name => permitted.has(name)),
      ...(unavailable.length && { unavailable, advice: unavailable.every(name => nothingOpen.has(name))
        ? "list_project_sources needs an open writing project or collection. For the whole Library call global_hybrid_search without query. For a project from list_research_projects use read_research_project_workspace with its projectId."
        : "These names are not tools here. Copy names exactly from the list of available tools." }) };
  }
  return {
    definition: { name: LOAD_TOOLS, version: "tool_selection_v2", effect: "read", replay: "reauthorize_read",
      description: "Inspect the argument signatures of listed research tools on your next step. Loading does not execute them."
        + " Loaded tools stay available while you work on this question.",
      inputSchema, outputSchema: { type: "object", required: ["names"], properties: { names: { type: "array", items: { type: "string" } } } },
      requiredPermissions: ["workspace:read"], timeoutMs: 5000, maxOutputBytes: 2048 },
    parse: input => parseBoundedToolObject(input, inputSchema),
    execute(context, input) {
      return { ok: true, value: check(context, input), receiptIds: [], operationReceiptId: null };
    },
    revalidate(context, _input, result) {
      if (result.ok && check(context, { names: (result.value as { names: string[] }).names }).unavailable) throw new ResearchToolError("tool_not_allowed");
    },
  };
}

const firstTools = [LOAD_TOOLS, "global_hybrid_search", "read_indexed_pages", "read_current_page", "read_current_selection"];

const record = (value: Json | undefined): value is Record<string, Json> => !!value && typeof value === "object" && !Array.isArray(value);
type FoundBook = { libraryId: string; source: Record<string, Json> };

/** Resolve only exact versions from reauthorized search results in this turn. */
function foundBooks(step: ProviderStep) {
  const books = new Map<string, FoundBook>();
  for (const message of step.messages) {
    if (message.role !== "tool") continue;
    for (const part of message.parts) {
      if (part.kind !== "tool_result" || !part.result.ok) continue;
      const passages=part.name==="search_indexed_passages";
      if (!passages && !["global_hybrid_search", "list_project_sources", "list_deep_research_runs"].includes(part.name)) continue;
      const value = part.result.value;
      if (!record(value)) continue;
      const holdings = part.name === "global_hybrid_search" && (value.observation === "current_library_search" || isLibraryListing(value)) ? value : value.cloudHoldings;
      const items = passages && Array.isArray(value.documents) ? value.documents : record(holdings) && Array.isArray(holdings.items) ? holdings.items : Array.isArray(value.sources) ? value.sources : [];
      const pages = Array.isArray(value.devicePageMatches) ? value.devicePageMatches : value.libraryPageMatches;
      for (const item of [...items, ...(Array.isArray(pages) ? pages : [])]) {
        if (!record(item) || !record(item.source) || typeof item.source.sourceId !== "string") continue;
        const libraryId = item.libraryId ?? (record(holdings) ? holdings.libraryId : undefined);
        if (typeof libraryId !== "string") continue;
        const prior = books.get(item.source.sourceId);
        if (prior && (prior.libraryId !== libraryId || prior.source.resourceId !== item.source.resourceId
          || prior.source.artifactId !== item.source.artifactId || prior.source.artifactVersionId !== item.source.artifactVersionId)) return undefined;
        books.set(item.source.sourceId, { libraryId, source: item.source });
      }
    }
  }
  return books.size ? books : undefined;
}

/** A reauthorized desktop report can supply a missing library, never a target or a page range. */
export function bindDeviceOcrLibrary(step:ProviderStep, input:Json):Json {
  if (!step.envelope.desktopOcr || !record(input) || input.libraryId!==undefined || !record(input.target)) return input;
  const target=input.target;
  if (!SELECTED_HOLDING_KEYS.every(key=>typeof target[key]==="string" && target[key])) return input;
  let libraryId:string|undefined;
  for (const message of step.messages) {
    if (message.role!=="tool") continue;
    for (const part of message.parts) {
      if (part.kind!=="tool_result" || part.name!=="inspect_compute_capabilities" || !part.result.ok ||
          !record(part.result.value) || !record(part.result.value.desktopDevice)) continue;
      const {sources}=part.result.value.desktopDevice;
      if (!Array.isArray(sources)) continue;
      for (const item of sources) {
        if (!record(item) || !record(item.source) || item.source.resourceId!==target.resourceId) continue;
        const source=item.source;
        if (!SELECTED_HOLDING_KEYS.every(key=>target[key]===source[key]) || typeof item.libraryId!=="string" ||
            !item.libraryId || (libraryId && libraryId!==item.libraryId)) return input;
        libraryId=item.libraryId;
      }
    }
  }
  return libraryId ? {...input,libraryId} : input;
}

/** Complete a request for pages or for a catalogue record from the exact versions already found. Models mix the short form with the full one, or repeat only part of the
 * identifiers. Whatever they state themselves must agree with the found version; otherwise the request stays as it is. */
export function expandFoundPages(input: Json, books: ReadonlyMap<string, FoundBook>): Json {
  if (!record(input)) return input;
  const complete = (request: Record<string, Json>, shared: Record<string, Json> = {}): Json => {
    const { libraryId, source, sourceId, ...rest } = request;
    const named = source === undefined && sourceId === undefined ? shared.source : source;
    const stated: Record<string, Json> = { ...(record(named) ? named : {}), ...(sourceId === undefined ? {} : { sourceId }) };
    const editions = typeof stated.sourceId === "string" ? [books.get(stated.sourceId)]
      : typeof stated.resourceId === "string" ? [...books.values()].filter(found => found.source.resourceId === stated.resourceId) : [];
    const library = libraryId ?? shared.libraryId, book = editions.length === 1 ? editions[0] : undefined;
    if (!book || (library !== undefined && library !== book.libraryId) || Object.entries(stated).some(([key, value]) => book.source[key] !== value)) return request;
    return { ...rest, ...book };
  };
  if (!Array.isArray(input.pages)) return complete(input);
  const { pages, ...shared } = input;
  return { ...shared, pages: pages.map(page => record(page) ? complete(page, shared) : page) };
}

/** Only an exact quotation on one reauthorized page can supply missing proposal fields.
 * Preserve explicit targets. The normal proposal and commit checks still authorize the edition. */
export function bindQuotedTranslation(step: ProviderStep, input: Json): Json {
  return bindPageQuote(step,input,"sourceText");
}

export function bindEvidenceCard(step:ProviderStep,input:Json): Json {
  if (!record(input) || input.comparisonWitnesses !== undefined || input.webReadId !== undefined) return input;
  return bindPageQuote(step,input,"originalText");
}

function bindPageQuote(step:ProviderStep, input:Json, field:"sourceText"|"originalText"):Json {
  if (!record(input) || typeof input[field] !== "string") return input;
  const quote = input[field].trim();
  if (!quote) return input;
  const calls = new Map<string, Json[]>();
  const matches = new Map<string, Record<string, Json>>();
  const translation = field === "sourceText" && step.envelope.scope.kind === "auto";
  const {reader, navigation} = step.envelope.workspace;
  const addTarget = (libraryId:Json|undefined,fileId:Json|undefined,sourceId:Json|undefined,physicalPage:Json|undefined,
    extra:Record<string,Json>={}) => {
    if (typeof libraryId!=="string" || !libraryId || typeof fileId!=="string" || !fileId ||
        typeof sourceId!=="string" || !sourceId || typeof physicalPage!=="number" ||
        !Number.isSafeInteger(physicalPage) || physicalPage<1) return;
    const target={libraryId,fileId,sourceId,physicalPage};
    if (Object.entries(target).some(([key,value]) => input[key] !== undefined && input[key] !== value)) return;
    matches.set(JSON.stringify(target),{...target,...extra});
  };
  for (const message of step.messages) for (const part of message.parts) {
    if (message.role === "assistant" && part.kind === "tool_call" && part.name === "read_indexed_pages" && record(part.input) && Array.isArray(part.input.pages))
      calls.set(part.callId, part.input.pages);
    if (message.role !== "tool" || part.kind !== "tool_result" || !part.result.ok || !record(part.result.value)) continue;
    // Transcriptions are revision-checked workspace records, never PDF evidence receipts.
    if (translation && part.name==="read_classical_transcriptions" && Array.isArray(part.result.value.transcriptions)) {
      for (const row of part.result.value.transcriptions) {
        if (record(row) && [row.baseText,row.punctuatedText].some(text=>typeof text==="string" && matchesPagePassage(text,quote)))
          addTarget(row.libraryId,row.fileId,row.sourceId,row.physicalPage);
      }
    }
    const pages = calls.get(part.callId), results = part.result.value.results;
    if (!Array.isArray(results) || results.length !== part.result.receiptIds.length) continue;
    if (translation && ["read_current_page","read_current_selection","read_private_ocr"].includes(part.name)) {
      for (const [i,row] of results.entries()) {
        if (!part.result.receiptIds[i] || !record(row) || !record(row.source) || typeof row.text!=="string" ||
            !matchesPagePassage(row.text,quote)) continue;
        const {resourceId,sourceId}=row.source;
        // Private passages omit the Library. Only the same open edition can supply it.
        const open = reader && reader.source.resourceId===resourceId && reader.source.sourceId===sourceId;
        addTarget(row.libraryId ?? (open ? navigation.libraryId : undefined),resourceId,sourceId,row.page);
      }
    }
    if (part.name !== "read_indexed_pages" || !pages) continue;
    // Results keep the order of the readable pages. A page named as unavailable has no result.
    const missing = Array.isArray(part.result.value.unavailable) ? part.result.value.unavailable : [];
    const readable = pages.filter(page => !missing.some(gap => record(gap) && record(page) && record(page.source) &&
      gap.page === page.physicalPage && gap.sourceId === page.source.sourceId));
    if (readable.length !== results.length) continue;
    for (const [i,page] of readable.entries()) {
      const result = results[i];
      if (!record(page) || !record(page.source) || !record(result) || result.page !== page.physicalPage ||
          typeof page.libraryId !== "string" || typeof page.source.resourceId !== "string" || typeof page.source.sourceId !== "string" ||
          typeof result.page !== "number" || typeof result.text !== "string" || !matchesPagePassage(result.text, quote)) continue;
      const receipt = part.result.receiptIds[i];
      if (!receipt) continue;
      if (field === "originalText") {
        if (result.private === true) continue;
        const supplied = input.evidenceReceiptIds;
        if (supplied !== undefined && (!Array.isArray(supplied) || !supplied.includes(receipt))) continue;
        addTarget(page.libraryId,page.source.resourceId,page.source.sourceId,result.page,{evidenceReceiptIds:supplied ?? [receipt]});
      } else addTarget(page.libraryId,page.source.resourceId,page.source.sourceId,result.page);
    }
  }
  return matches.size === 1 ? {...input,...matches.values().next().value} : input;
}

/** Only call on Core-hydrated messages. User text and assistant calls cannot add tool signatures. */
export function researchToolsForModel(step: ProviderStep, memberDevice: boolean, delegated = false): { step: ProviderStep; instruction?: string; books?: ReadonlyMap<string, FoundBook> } {
  const {navigation}=step.envelope.workspace;
  const automatic = step.envelope.scope.kind === "auto";
  const withoutLibrary = (tool: ToolDefinition) => {
    // Resolve cached editions individually when there is no verified online Library.
    if (navigation.libraryId || navigation.operationLibraryId || step.envelope.scope.kind !== "auto" || tool.name !== "global_hybrid_search" ||
        !record(tool.inputSchema) || !record(tool.inputSchema.properties)) return tool;
    const {libraryId,...properties}=tool.inputSchema.properties;
    return {...tool,inputSchema:{...tool.inputSchema,properties},
      description:"Search by query across available workspace records and verified cached titles. Copy the returned edition to read pages. For a particular project or collection supply its projectId."};
  };
  if (!step.tools.some(tool => tool.name === LOAD_TOOLS)) {
    const books = delegated && step.tools.some(tool => tool.name === "read_indexed_pages") ? foundBooks(step) : undefined;
    const nav = step.envelope.workspace.navigation;
    const libraryBranch = delegated && nav.module!=="search" &&
      nav.libraryId && !nav.collectionId && !nav.projectId && !nav.researchProjectId && !nav.savedSearchId &&
      (step.envelope.scope.kind === "auto" || step.envelope.scope.kind === "library");
    if (!books && !libraryBranch && !(delegated && !navigation.libraryId)) return { step };
    const tools = step.tools.map(tool => {
      if (tool.name==="search_indexed_passages") return {...tool,
        description:tool.description+" Use documentId only by copying documentId or resourceId from a verified result. A filename is a title query. If the work is unknown, search by keyword without IDs. Use a small limit for leads."};
      if (books && tool.name === "read_indexed_pages") return {...tool, inputSchema: foundPageListInput(automatic ? [...books.keys()] : undefined),
        description: "Read original PDF pages. Each entry in pages needs only sourceId and physicalPage from your leads. Pages without text are named in unavailable."};
      if (libraryBranch && tool.name === "global_hybrid_search" && record(tool.inputSchema) && record(tool.inputSchema.properties)) {
        const {libraryId, projectId, ...properties} = tool.inputSchema.properties;
        return {...tool, inputSchema: {...tool.inputSchema, properties},
          description: "Search the current Library. Use query for a filename, title or phrase. A title match locates the edition. Read the original page to verify its contents."};
      }
      return withoutLibrary(tool);
    });
    return { ...(books && {books}), step: {...step, tools} };
  }
  const selected = new Set([...firstTools,"read_attached_file","inspect_workstation"]);
  // The same research conversation can open from a holding, project, reader or draft.
  // Scope and provider eligibility were checked before this projection.
  selected.add("investigate_sources");
  if (automatic && navigation.module==="search" && navigation.search.filters.kinds?.[0]==="transcription") {
    selected.add("search_academic_corpus");
    selected.add("read_classical_transcriptions");
  }
  // A scan may have linked scholarly records even when its text layer is empty.
  if (automatic && navigation.module==="reader" && step.envelope.workspace.reader) {
    selected.add("read_classical_transcriptions");
    selected.add("read_document_translations");
  }
  if (step.envelope.scope.kind === "reader_page" || step.envelope.scope.kind === "reader_selection") selected.add("read_document_page_mappings");
  if (step.envelope.workspace.navigation.savedSearchId) selected.add("list_deep_research_runs");
  // The current collection or project can be enumerated without guessing a title or search term.
  if (selectedProjectTargets(step.envelope).length) selected.add("list_project_sources");
  // Continue from verified source text without requiring another discovery turn.
  // Selection only projects tools already authorized in step.tools.
  if (step.messages.some(message => message.role === "tool" && message.parts.some(part =>
    part.kind === "tool_result" && ["read_indexed_pages", "read_current_page", "read_current_selection"].includes(part.name) &&
    part.result.ok && part.result.receiptIds.length > 0))) {
    selected.add("save_document_translation");
    selected.add("read_document_page_mappings");
    selected.add(PROPOSE_EVIDENCE_CARD_TOOL);
    if (automatic) selected.add(LIST_RESEARCH_PROJECTS_TOOL);
  }
  if (automatic && step.messages.some(message => message.role === "tool" && message.parts.some(part =>
    part.kind === "tool_result" && part.result.ok && (
      (part.name==="read_private_ocr" && part.result.receiptIds.length>0) ||
      (part.name==="read_classical_transcriptions" && record(part.result.value) &&
        Array.isArray(part.result.value.transcriptions) && part.result.value.transcriptions.length>0)
    )))) selected.add("save_document_translation");
  const loaded = new Set<string>();
  for (const message of step.messages) {
    if (message.role !== "tool") continue;
    for (const part of message.parts) {
      if (part.kind !== "tool_result" || part.name !== LOAD_TOOLS || !part.result.ok) continue;
      const value = part.result.value;
      if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray(value.names)) continue;
      for (const name of value.names) if (typeof name === "string") loaded.add(name);
    }
  }
  let detailedPages = loaded.has("read_indexed_pages");
  for (const name of loaded) selected.add(name);
  // An active selection has no text in the workspace snapshot. Lead with the
  // authorized reader and promote the matching patch after hydration. Explicit
  // loads remain available for unrelated work in the same conversation.
  const word=navigation.word;
  const selection=!word?.reviewId && word?.anchor &&
    (word.anchor.endBlockId || word.anchor.start!==word.anchor.end);
  const readSelection=selection && step.messages.some(m=>m.role==="tool" && m.parts.some(p=>
    p.kind==="tool_result" && p.name===(word.editionId ? "read_shared_manuscript_edition" : READ_MANUSCRIPT_CONTENT_TOOL) &&
    p.result.ok && record(p.result.value) && typeof p.result.value.selectedText==="string" && p.result.value.selectedText.length>0));
  const sharedEditor = automatic && navigation.word?.editionId;
  if (!sharedEditor && navigation.manuscriptId && navigation.researchProjectId) {
    selected.add(READ_MANUSCRIPT_CONTENT_TOOL);
    if (!selection || readSelection) {
      selected.add(PROPOSE_MANUSCRIPT_PATCH_TOOL);
      selected.add(PROPOSE_MANUSCRIPT_FOOTNOTE_TOOL);
    }
  }
  if (sharedEditor) {
    selected.add("read_shared_manuscript_edition");
    selected.add("propose_shared_review");
    selected.add("decide_shared_review");
    // Keep the large structured edit signature available on demand on device.
    if ((selection ? readSelection : !memberDevice) && !selected.has(PROPOSE_MANUSCRIPT_PATCH_TOOL)) selected.add("propose_shared_manuscript_patch");
  } else if (navigation.word && navigation.manuscriptId) {
    selected.add("read_manuscript_review_state");
    selected.add("audit_manuscript_citations");
  }
  // Keep discovery, execution and follow-up together when managing the Library.
  for (const group of [
    [CATALOGUE_DISCOVERY_TOOL, START_CATALOGUING, CATALOGUING_STATUS, "read_cataloguing_details", "read_catalogue_changes"],
    [LIBRARY_PDF_STATES_TOOL, START_LIBRARY_TEXT, READ_LIBRARY_TEXT],
  ]) {
    if (navigation.module === "library" || navigation.module === "catalogue" || group.some(name => selected.has(name))) {
      for (const name of group) selected.add(name);
    }
  }
  const delegate = selected.has("investigate_sources") && step.tools.some(tool => tool.name === "investigate_sources")
    ? "\nWhen asked to delegate, first call investigate_sources with one question per assistant. Keep the original question for each work distinct. Include the works and the evidence needed in each question. Send all independent questions together once. Reuse the verified pages in the reports. They can search or open a selected search themselves. Use investigators only for genuinely independent evidence questions. They cannot write, translate for storage or seek approval. After reading a passage, use load_research_tools for the requested operation and submit it yourself. Treat reports as hypotheses. Check every factual claim against the cited passages and discard unsupported elaborations. A list alone does not establish a ranking. Say explicitly what the source leaves undecided. Never simulate other researchers." : "";
  const books = detailedPages && !automatic ? undefined : foundBooks(step);
  if (automatic) {
    const last = step.messages.at(-1);
    // Only live, Core-hydrated locators can promote a matching reader. A
    // manuscript or writing project is not an indexed PDF page.
    if (last?.role==="tool") for (const part of last.parts) {
      if (part.kind!=="tool_result" || part.name!=="global_hybrid_search" || !part.result.ok ||
          !record(part.result.value) || !Array.isArray(part.result.value.hits)) continue;
      for (const hit of part.result.value.hits) {
        if (!record(hit) || !record(hit.locator)) continue;
        if (hit.kind==="manuscript" && typeof hit.locator.manuscriptId==="string" && hit.locator.manuscriptId)
          selected.add(READ_MANUSCRIPT_CONTENT_TOOL);
        if (hit.kind==="project" && typeof hit.locator.projectId==="string" && hit.locator.projectId)
          selected.add(READ_RESEARCH_PROJECT_WORKSPACE_TOOL);
      }
    }
    // A discovered writing project has its own source records, distinct from
    // the collection open in the Library. Only project tools already in scope survive.
    if (last?.role === "tool" && last.parts.some(part=>part.kind==="tool_result" &&
      part.name===LIST_RESEARCH_PROJECTS_TOOL && part.result.ok && record(part.result.value) &&
      Array.isArray(part.result.value.projects) && part.result.value.projects.length)) {
      selected.add(READ_RESEARCH_PROJECT_WORKSPACE_TOOL);
      selected.add(PROPOSE_PROJECT_SOURCE_LINK_TOOL);
      selected.add("read_knowledge_graph");
    }
    // Offer a scoped alternative for a private project lookup mixed into a Library-only search.
    const previous = step.messages.at(-2);
    if (last?.role === "tool" && previous?.role === "assistant" && last.parts.some(result =>
      result.kind === "tool_result" && result.name === "global_hybrid_search" && !result.result.ok &&
      result.result.error.code === "tool_not_allowed" && previous.parts.some(call =>
        call.kind === "tool_call" && call.name === result.name && call.callId === result.callId &&
        record(call.input) && call.input.wholeLibrary === true && Array.isArray(call.input.kinds) && call.input.kinds.includes("project")))) {
      selected.add(LIST_RESEARCH_PROJECTS_TOOL);
    }
    if (last?.role === "tool" && last.parts.some(part=>part.kind==="tool_result" && part.name==="read_indexed_pages" &&
        (part.result.ok ? record(part.result.value) && Array.isArray(part.result.value.unavailable)
          : ["context_unavailable","invalid_input"].includes(part.result.error.code)))) {
      selected.add("search_indexed_passages");
      if (books) detailedPages = false;
    }
  }
  // Wire validation checks historical calls against the declared tools.
  // Filter against step.tools below so history can never restore revoked access.
  let usedLoader = false;
  for (const message of step.messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts) if (part.kind === "tool_call") {
      selected.add(part.name);
      if (part.name === LOAD_TOOLS) usedLoader = true;
    }
  }
  const remaining = step.tools.filter(tool => !selected.has(tool.name)).map(listed).sort();
  const pageGuidance = selected.has("read_document_page_mappings") &&
    step.tools.some(tool=>tool.name==="read_document_page_mappings") && step.tools.some(tool=>tool.name==="read_indexed_pages")
    ? "\nFor requested page mappings, read the exact page once. If a lookup lacked page context, retry read_document_page_mappings after that read. Report only a successful result for that edition and page in plain language without field names. On failure the mapping remains unverified." : "";
  if (!usedLoader && !remaining.length && (!step.tools.some(tool => tool.name === "read_indexed_pages") || detailedPages)) {
    return { step: { ...step, tools: step.tools.filter(tool => tool.name !== LOAD_TOOLS) }, ...(automatic && books && {books}), instruction: deviceResearchInstruction([]) + delegate + pageGuidance };
  }
  // An explicit load restores the registered signature, including contiguous page ranges.
  const tools = step.tools.filter(tool => selected.has(tool.name))
    .sort((a,b) => Number(b.name === "read_classical_transcriptions") - Number(a.name === "read_classical_transcriptions")).map(tool => tool.name === "read_indexed_pages" && !detailedPages ? {
    ...tool, inputSchema: books ? foundPageListInput(automatic ? [...books.keys()] : undefined) : indexedPageListInput,
    description: (books ? "Read physical PDF pages from the search results. Each entry in pages needs only sourceId (copy source.sourceId from a page or holding result) and physicalPage starting at 1. For character ranges or other sources load the detailed read_indexed_pages signature with load_research_tools."
      : "Read exact physical PDF pages. Each entry in pages needs libraryId, source copied from the result, and physicalPage starting at 1. Omit range and pageTextId for whole pages. Cite the returned text.")
      + " Pages that cannot be returned are named in unavailable: no_text means nothing is recognised yet and the page needs OCR, own_correction means read_private_ocr has the researcher's corrected text."
      + " For contiguous pages load read_indexed_pages with load_research_tools to use startPage and endPage."
      + " Reuse passages already returned for the same page. Reading the PDF does not check saved page mappings.",
  } : tool.name === "save_document_translation" && record(tool.inputSchema) && record(tool.inputSchema.properties) &&
    !detailedPages && selected.has("save_document_translation") ?
    {...tool,description:tool.description+" When asked to create a translation, translate the verified text yourself and submit it here for review. You do not need an existing translation. Copy the exact passage into sourceText. A unique quotation from an indexed page"+(automatic?" or a page-linked transcription or Reader passage":"")+" can supply missing page identifiers. If ambiguous, specify fileId, sourceId, libraryId and physicalPage. The proposal pauses for approval."}
    : withoutLibrary(tool));
  return { step: { ...step, tools }, ...(books && { books }), instruction: deviceResearchInstruction(remaining) + delegate + pageGuidance };
}
