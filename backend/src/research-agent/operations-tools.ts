import { CONTRIBUTOR_ROLES, MATERIAL_CLASSES } from "../bibliography/bibliography.js";
import { LOCAL_OCR_LIMITS, OCR_ENGINE_MAX_TEXT_UNITS } from "@academiccloud/compute-contracts";
import { CLOUD_OCR_MAX_PDF_PAGES } from "../local-ocr/cloud-ocr.js";
import { AUTHORITY_ROLES, CANONICAL_METADATA_FIELDS, MATERIAL_TYPES, TYPE_FIELDS_BY_MATERIAL, TYPE_FIELD_NAMES } from "../metadata/metadata.js";
import { RESEARCH_DEVICE_OBSERVATION_NOTE, RESEARCH_LIBRARY_ID_FIELD, RESEARCH_LIBRARY_ID_NOTE, RESEARCH_OCR_TASK_ID_FIELD, RESEARCH_READ_TIME_OBSERVATIONS,
  type CoreExecutionContext, type Json, type ProposedChange, type ToolDefinition,
  type ToolResult } from "./contracts.js";
import {
  PROPOSE_EVIDENCE_CARD_TOOL,
  PROPOSE_MANUSCRIPT_FOOTNOTE_TOOL,
  PROPOSE_MANUSCRIPT_PATCH_TOOL,
  PROPOSE_PROJECT_SOURCE_LINK_TOOL,
} from "./manuscript-tools-contract.js";
import { parseResearchBookResumeInspection, parseResearchOperation, parseResearchPageRetryInspection, ResearchOperationError, type ResearchAgentOperations, type ResearchOperationInput, type ResearchOperationReceipt, type ResearchWorkspaceWriteInput } from "./operations.js";
import { providerId, providerJson } from "./provider-model.js";
import { refusalKey } from "./refusal-reasons.js";
import { ResearchAgentStoreError } from "./store.js";
import { ResearchToolError, type RegisteredResearchTool } from "./tool-registry.js";

type CommitInput = { proposalId: string; approvalId: string; operationKey: string };
const identifierSchema: Json = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" };
/** A libraryId that may be null: only the account's own project PDF has no library. */
const optionalLibraryId: Json = { anyOf: [identifierSchema, { type: "null" }], description: RESEARCH_LIBRARY_ID_FIELD };
const ocrTaskIdSchema: Json = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$", maxLength: 128, description: RESEARCH_OCR_TASK_ID_FIELD };
const readTimeObservations = new Set<string>(RESEARCH_READ_TIME_OBSERVATIONS);
/** Replay compares the source, task and document facts a read recorded. Where a device was online is an observation of that moment:/n * the proposal and the commit recheck the device themselves, so a sleeping device must not fail an already-recorded read. */
const recordedFacts = (value: object): string => providerJson(Object.fromEntries(
  Object.entries(value as Record<string, Json>).filter(([key]) => !readTimeObservations.has(key))));
/**
 * A catalogue patch replaces whole top-level canonical metadata fields (normalizeMetadataInput's keys); fields it leaves out keep their
 * stored values. Named here so a model does not have to guess the shape (AR0c run 6: a change nested under "metadata" was refused).
 */
// satisfies: the schema names exactly the fields normalizeMetadataInput accepts, so the two cannot drift apart.
const CATALOGUE_PATCH_FIELDS = {
  materialType: { enum: [...MATERIAL_TYPES] },
  canonicalTitle: { type: "string", minLength: 1, maxLength: 512 },
  subtitle: { type: "string", maxLength: 512 },
  alternativeTitles: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 512 } },
  dateStatement: { type: "string", maxLength: 128 },
  identifiers: { type: "array", maxItems: 8, items: { type: "object", additionalProperties: false,
    properties: { scheme: { type: "string", minLength: 1, maxLength: 32 }, value: { type: "string", minLength: 1, maxLength: 128 } }, required: ["scheme", "value"] } },
  typeFields: { type: "object", additionalProperties: false,
    description: `Allowed keys by materialType: ${Object.entries(TYPE_FIELDS_BY_MATERIAL).map(([m, ks]) => `${m}=[${ks.join(",")}]`).join("; ")}.`,
    properties: Object.fromEntries(TYPE_FIELD_NAMES.map((name) => [name, { type: "string", minLength: 1 }])) },
  authorityLinks: { type: "array", maxItems: 32, items: { type: "object", additionalProperties: false,
    properties: { authorityId: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" }, role: { enum: [...AUTHORITY_ROLES] } }, required: ["authorityId", "role"] } },
} satisfies Record<(typeof CANONICAL_METADATA_FIELDS)[number], Json>;
export const CATALOGUE_PATCH_SCHEMA: Json = { type: "object", additionalProperties: false, minProperties: 1,
  description: "Only the canonical metadata fields to change, each at the top level, for example {\"dateStatement\": \"1765-1771\"}. When the holding is currently uncatalogued (metadata is null), include both materialType and canonicalTitle. A field you include replaces the stored value; fields you leave out are kept.",
  properties: CATALOGUE_PATCH_FIELDS };
/**
 * Every propose_ tool ends the model's turn: the run waits for the human as soon as the proposal exists, so the model gets no later step
 * to explain it (AR0c runs 6 and 7, scenario C). The note tells the model, where it decides to propose, to write its findings first.
 */
export const PROPOSAL_REVIEW_NOTE = "Prepare for explicit human review; this call does not apply the change. ";
export const PROPOSAL_PAUSE_NOTE = " The run pauses for the user's decision as soon as this call succeeds, so first write in the same message what the evidence shows " +
  "and why you propose this; you cannot add to that message afterwards.";
const targetSchema: Json = { type: "object", additionalProperties: false,
  properties: { resourceId: identifierSchema, artifactId: identifierSchema, artifactVersionId: identifierSchema, sourceId: identifierSchema },
  required: ["resourceId", "artifactId", "artifactVersionId", "sourceId"] };
const proposalOutput: Json = { type: "object", additionalProperties: false,
  properties: { proposalId: identifierSchema, operation: { enum: ["catalogue_patch", "ocr_correction", "ocr_retry"] },
    digest: { type: "string", pattern: "^[a-f0-9]{64}$" }, expiresAt: { type: "string" } }, required: ["proposalId", "operation", "digest", "expiresAt"] };
const commitOutput: Json = { type: "object", additionalProperties: false,
  properties: { receiptId: identifierSchema, proposalId: identifierSchema, operation: { enum: ["catalogue_patch", "ocr_correction", "ocr_retry"] },
    outcome: { type: "object" }, committedAt: { type: "string" } }, required: ["receiptId", "proposalId", "operation", "outcome", "committedAt"] };
const profileText = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
const profilePatch = {
  type: "object", additionalProperties: false, minProperties: 2, required: ["expectedBibliographyVersion"],
  description: "Fill only missing bibliographic fields. Copy bibliographyVersion from read_canonical_metadata. Preserve signed names in printed order, without guessing identities. Never overwrite existing or human-cleared fields.",
  properties: {
    expectedBibliographyVersion: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" },
    materialClass: { enum: [...MATERIAL_CLASSES] },
    contributors: { type: "array", minItems: 1, maxItems: 64, items: { type: "object", additionalProperties: false,
      required: ["label","role"], properties: { label: profileText(255), role: { enum: [...CONTRIBUTOR_ROLES] }, roleLabel: profileText(64) } } },
    publication: { type: "object", minProperties: 1, additionalProperties: false, properties: {
      publisher: profileText(255), place: profileText(255), publicationDate: profileText(64), editionNumber: profileText(128), printing: profileText(128) } },
    containerTitle: { ...profileText(255), description: "Exact full title of the containing journal, proceedings or edited volume as printed. Include distinguishing event or edition details. Links to an unambiguous work or creates it on approval. Omit if already linked or uncertain." },
    series: profileText(255), volume: profileText(128), language: profileText(128),
  },
};
const reviewedPatch = { ...CATALOGUE_PATCH_SCHEMA,
  description: "For a new record include materialType and canonicalTitle. Use bibliography for ordered names and publication details, not authorityLinks. With bibliography, only fill missing fields across both records. For a metadata-only edit each supplied top-level field replaces its previous value.",
  properties: { ...CATALOGUE_PATCH_FIELDS, bibliography: profilePatch } };

function schema(operation: ResearchOperationInput["operation"], withProfile: boolean): Json {
  const common = { operation: { const: operation }, libraryId: operation === "catalogue_patch" ? identifierSchema : optionalLibraryId, target: targetSchema,
    evidenceReceiptIds: { type: "array", minItems: 1, maxItems: 32, uniqueItems: true, items: identifierSchema } };
  const properties = operation === "catalogue_patch" ? { ...common,
    expectedRecordVersion: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" }, patch: withProfile ? reviewedPatch : CATALOGUE_PATCH_SCHEMA }
    : operation === "ocr_correction" ? { ...common, resultId: identifierSchema, resultRevision: { type: "integer", minimum: 1 },
      physicalPage: { type: "integer", minimum: 1, maximum: 1_000_000 }, correctedText: { type: "string", maxLength: OCR_ENGINE_MAX_TEXT_UNITS } }
    : { ...common, bookId: identifierSchema, expectedBookVersion: { type: "string", pattern: "^[a-f0-9]{64}$" }, deviceId: identifierSchema };
  return { type: "object", additionalProperties: false, properties, required: Object.keys(properties).filter(key => operation === "catalogue_patch" || key !== "libraryId") };
}
function commitInput(input: Json): CommitInput {
  const value = JSON.parse(providerJson(input, 2048)) as Partial<CommitInput>;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== "approvalId,operationKey,proposalId")
    throw new ResearchOperationError("invalid_input");
  providerId(value.proposalId); providerId(value.approvalId); providerId(value.operationKey);
  return value as CommitInput;
}
const json = (value: unknown): Json => JSON.parse(providerJson(value)) as Json;
function proposalResult(proposal: ProposedChange, action?: string): ToolResult<Json> {
  // The private diff is fetched through the authenticated review API. A model
  // gets an identity to propose, never a manufactured approval or grant.
  return { ok: true, value: { proposalId: proposal.id, ...(action ? { action } : {}), operation: proposal.operation, digest: proposal.digest, expiresAt: proposal.expiresAt },
    receiptIds: [], operationReceiptId: null };
}
function committedResult(receipt: ResearchOperationReceipt): ToolResult<Json> {
  return { ok: true, value: json({ receiptId: receipt.id, proposalId: receipt.proposalId, operation: receipt.operation,
    outcome: receipt.outcome, committedAt: receipt.committedAt }), receiptIds: [], operationReceiptId: receipt.id };
}
function sameResult(actual: ToolResult<Json>, expected: ToolResult<Json>): void {
  if (providerJson(actual) !== providerJson(expected)) throw new ResearchOperationError("idempotency_conflict");
}
export function operationFailure(error: unknown): ToolResult<Json> {
    if (error instanceof ResearchOperationError || error instanceof ResearchAgentStoreError || error instanceof ResearchToolError) return { ok: false, error: {
      code: error.code, retry: error.code === "outcome_unknown" ? "same_idempotency_key" : "never",
      messageKey: refusalKey(error.code, "reason" in error ? error.reason : undefined),
    } };
    throw error;
}
export function transactionalResult(work: () => ToolResult<Json>): ToolResult<Json> {
  try { return work(); } catch (error) { return operationFailure(error); }
}

/** Workstation and scholarly actions use the same Core proposal ledger and confirmed-write executor. */
export function workstationProposalTool(tool: RegisteredResearchTool, operations: ResearchAgentOperations): RegisteredResearchTool {
  const action = tool.definition.name;
  const request = (input: Json): Json => ({operation:"catalogue_patch",workstationWriteAction:action,input});
  return {...tool,
    definition: {...tool.definition,version:`${tool.definition.version}_confirmed`,effect:"propose",replay:"idempotent_proposal",
      description:PROPOSAL_REVIEW_NOTE + tool.definition.description + PROPOSAL_PAUSE_NOTE},
    execute(context,input) {
      return transactionalResult(() => proposalResult(operations.preview(context,request(input)),action));
    },
    recover(context,input) {
      const found = operations.findPreview(context,request(input));
      return found ? proposalResult(found,action) : null;
    },
    revalidate(context,input,previous) {
      if (!previous.ok) return;
      const found = operations.findPreview(context,request(input));
      if (!found) throw new ResearchToolError("source_changed");
      // The earliest saved proposal receipts predate the optional action label.
      const label = previous.value && typeof previous.value === "object" && Object.hasOwn(previous.value,"action") ? action : undefined;
      if (providerJson(proposalResult(found,label)) !== providerJson(previous)) throw new ResearchToolError("source_changed");
    },
  };
}

/** Server-created proposal/commit tools. Explicit human confirm/revoke are never
 * registered as model tools. Recovery reads Core receipts and performs no effect.
 */
export function createResearchOperationTools(operations: ResearchAgentOperations, withProfile = true): RegisteredResearchTool[] {
  const kinds = ["catalogue_patch", "ocr_correction", "ocr_retry"] as const;
  const descriptions = {
    catalogue_patch: "Prepare an evidence-backed catalogue change for explicit human review. This does not apply the change.",
    ocr_correction: "Prepare a correction to your private OCR text for explicit human review, preserving the authorized selection."+RESEARCH_LIBRARY_ID_NOTE,
    ocr_retry: "Prepare resuming an existing failed or paused durable OCR book job. Cloud resume sends the entire PDF and requires fresh human approval of the destination and estimated cost. Preparing starts no OCR."+RESEARCH_LIBRARY_ID_NOTE,
  };
  // The registry passes canonical input to each phase. Resolve the device grant before
  // inspecting the proposal, including when replaying or recovering a cached edition.
  const proposalActions: Pick<RegisteredResearchTool, "execute" | "recover" | "revalidate"> = {
    execute: async (context, input) => {
      try { return await operations.withOperationSource({accountId:context.authenticatedAccountId,authRevision:context.authRevision},
        context.runId,input,async()=>proposalResult(await operations.previewWithDeviceProgress(context,input))); }
      catch (error) { return operationFailure(error); }
    },
    recover: (context, input) => operations.withOperationSource({accountId:context.authenticatedAccountId,authRevision:context.authRevision},context.runId,input,()=> {
      const proposal = operations.findPreview(context,input); return proposal ? proposalResult(proposal) : null;
    }),
    revalidate: (context, input, result) => {
      if (!result.ok) return;
      return operations.withOperationSource({accountId:context.authenticatedAccountId,authRevision:context.authRevision},context.runId,input,()=> {
        const proposal = operations.findPreview(context,input);
        if (!proposal) throw new ResearchOperationError("not_found_or_forbidden");
        sameResult(result,proposalResult(proposal));
      });
    }
  };
  const proposals = kinds.map((operation): RegisteredResearchTool => {
    const definition: ToolDefinition = { name: `propose_${operation}`, version: "v1", description: descriptions[operation] + PROPOSAL_PAUSE_NOTE,
      inputSchema: schema(operation, withProfile), outputSchema: proposalOutput, effect: "propose", requiredPermissions: [operation === "catalogue_patch" ? "library_metadata_manage" : "own_private_ocr"],
      timeoutMs: 10_000, maxOutputBytes: 4096, replay: "idempotent_proposal" };
    const parse = (input: Json): Json => {
      const parsed = parseResearchOperation(input);
      if (!withProfile && parsed.operation === "catalogue_patch" && "patch" in parsed && Object.hasOwn(parsed.patch as object,"bibliography")) throw new ResearchOperationError("invalid_input");
      // Single-page retry, cloud OCR start, pause/cancel control, and workspace write actions each have their own dedicated tool.
      if (parsed.operation !== operation || "taskId" in parsed || "cloudOcrAction" in parsed || "bookControlAction" in parsed || "workspaceWriteAction" in parsed || "workstationWriteAction" in parsed) {
        throw new ResearchOperationError("invalid_input");
      }
      return json(parsed);
    };
    return { definition, parse, ...proposalActions };
  });
  const commit: RegisteredResearchTool = {
    definition: { name: "commit_confirmed_operation", version: "v1", description: "Apply an immutable Core proposal only with its genuine explicit human approval and operation key. Never invent approval IDs or keys.",
      inputSchema: { type: "object", additionalProperties: false, properties: { proposalId: identifierSchema, approvalId: identifierSchema, operationKey: identifierSchema },
        required: ["proposalId", "approvalId", "operationKey"] }, outputSchema: commitOutput, effect: "write", requiredPermissions: ["explicit_human_approval"],
      timeoutMs: 10_000, maxOutputBytes: 4096, replay: "core_operation_receipt" },
    parse: input => json(commitInput(input)),
    execute: async (context, input) => {
      try {
        const value=commitInput(input),receipt=await operations.commitWithCatalogue({accountId:context.authenticatedAccountId,authRevision:context.authRevision},
          context,value.proposalId,value.approvalId,value.operationKey);
        if (!receipt) throw new ResearchOperationError("outcome_unknown");
        return committedResult(receipt);
      } catch (error) {
        // The write may already be durable in the cloud. Leave the tool call recoverable.
        if (error instanceof ResearchToolError && error.code === "outcome_unknown") throw error;
        return operationFailure(error);
      }
    },
    recover: async (context, input) => { const value = commitInput(input), receipt = await operations.commitWithCatalogue(
      {accountId:context.authenticatedAccountId,authRevision:context.authRevision},context,value.proposalId,value.approvalId,value.operationKey,true);
      return receipt ? committedResult(receipt) : null; },
    revalidate: async (context: CoreExecutionContext, input, result) => {
      if (!result.ok) return;
      const value = commitInput(input), receipt = await operations.commitWithCatalogue(
        {accountId:context.authenticatedAccountId,authRevision:context.authRevision},context,value.proposalId,value.approvalId,value.operationKey,true);
      if (!receipt) throw new ResearchOperationError("outcome_unknown");
      sameResult(result, committedResult(receipt));
    },
  };
  const inspect: RegisteredResearchTool = {
    definition:{name:"inspect_ocr_book_resume",version:"v1",description:"Read actual private book state/version and usable own-device or cloud OCR engine IDs before proposing a resume or pause/cancel control."+RESEARCH_LIBRARY_ID_NOTE+" Observed preconditions are not an approval and are rechecked on write; no OCR/retry starts."+RESEARCH_DEVICE_OBSERVATION_NOTE,
      inputSchema:{type:"object",additionalProperties:false,properties:{libraryId:optionalLibraryId,target:targetSchema,bookId:identifierSchema},required:["target","bookId"]},
      outputSchema:{type:"object",additionalProperties:false,properties:{observation:{const:"core_book_resume_preconditions"},observedAt:{type:"string",format:"date-time"},target:targetSchema,
        bookId:identifierSchema,expectedBookVersion:{type:"string",pattern:"^[a-f0-9]{64}$"},currentDeviceId:identifierSchema,
        availableDeviceIds:{type:"array",items:identifierSchema,maxItems:LOCAL_OCR_LIMITS.maxDevicesPerAccount+16,uniqueItems:true},
        bookState:{enum:["queued","running","paused","failed","cancelled","succeeded"]},canProposeAtObservation:{type:"boolean"}},
        required:["observation","observedAt","target","bookId","expectedBookVersion","currentDeviceId","availableDeviceIds","bookState","canProposeAtObservation"]},
      effect:"read",requiredPermissions:["source:read","own_private_ocr"],timeoutMs:10_000,maxOutputBytes:4096,replay:"reauthorize_read"},
    parse:input=>json(parseResearchBookResumeInspection(input)),
    execute:(context,input)=>({ok:true,value:json(operations.inspectBookResume(context,input)),receiptIds:[],operationReceiptId:null}),
    revalidate:(context,input,result)=>{
      if (!result.ok) return;
      const current=operations.inspectBookResume(context,input),recorded=result.value as Record<string,Json>;
      if(recordedFacts(current)!==recordedFacts(recorded))throw new ResearchOperationError("source_changed");
    },
  };
  const pageProperties: Record<string, Json> = { operation: { const: "ocr_retry" }, libraryId: optionalLibraryId, target: targetSchema,
    taskId: ocrTaskIdSchema, physicalPage: { type: "integer", minimum: 1, maximum: 1_000_000 }, expectedTaskSequence: { type: "integer", minimum: 1, maximum: 3 },
    deviceId: identifierSchema, evidenceReceiptIds: { type: "array", minItems: 1, maxItems: 32, uniqueItems: true, items: identifierSchema } };
  const parsePage = (input: Json): Json => {
    const parsed = parseResearchOperation(input);
    if (parsed.operation !== "ocr_retry" || !("taskId" in parsed)) throw new ResearchOperationError("invalid_input");
    return json(parsed);
  };
  const pageProposal: RegisteredResearchTool = {
    definition: { name: "propose_ocr_page_retry", version: "v1", description: "Prepare retrying your newest failed or cancelled single-page OCR task on your online device, citing a diagnostics read of that exact task state. " +
      "Only after the human confirms does their own browser render that page and Core create the new task; you cannot commit it and must not call commit_confirmed_operation for it." + PROPOSAL_PAUSE_NOTE + " " +
      "Observe the outcome later with discover_ocr_requests/read_ocr_request_diagnostics."+RESEARCH_LIBRARY_ID_NOTE,
      inputSchema: { type: "object", additionalProperties: false, properties: pageProperties, required: Object.keys(pageProperties).filter(key => key !== "libraryId") },
      outputSchema: proposalOutput, effect: "propose", requiredPermissions: ["own_private_ocr"], timeoutMs: 10_000, maxOutputBytes: 4096, replay: "idempotent_proposal" },
    parse: parsePage,
    execute: (context, input) => transactionalResult(() => proposalResult(operations.preview(context, parsePage(input)))),
    recover: (context, input) => { const proposal = operations.findPreview(context, parsePage(input)); return proposal ? proposalResult(proposal) : null; },
    revalidate: (context, input, result) => {
      if (!result.ok) return;
      const proposal = operations.findPreview(context, parsePage(input));
      if (!proposal) throw new ResearchOperationError("not_found_or_forbidden");
      sameResult(result, proposalResult(proposal));
    },
  };
  const inspectPage: RegisteredResearchTool = {
    definition:{name:"inspect_ocr_page_retry",version:"v1",description:"Read the actual latest state of one of your single-page OCR tasks, whether it is the newest task for that page, and usable own-device IDs before proposing a page retry."+RESEARCH_LIBRARY_ID_NOTE+" Observed preconditions are not an approval and are rechecked on confirmation and execution; no render/OCR starts."+RESEARCH_DEVICE_OBSERVATION_NOTE,
      inputSchema:{type:"object",additionalProperties:false,properties:{libraryId:optionalLibraryId,target:targetSchema,taskId:ocrTaskIdSchema},required:["target","taskId"]},
      outputSchema:{type:"object",additionalProperties:false,properties:{observation:{const:"core_page_retry_preconditions"},observedAt:{type:"string",format:"date-time"},target:targetSchema,
        taskId:identifierSchema,physicalPage:{type:"integer",minimum:1,maximum:1_000_000},expectedTaskSequence:{type:"integer",minimum:1,maximum:3},
        latestRecordedState:{enum:["queued","running","succeeded","failed","cancelled"]},errorCode:{anyOf:[{type:"string"},{type:"null"}]},newestTaskForPage:{type:"boolean"},
        availableDeviceIds:{type:"array",items:identifierSchema,maxItems:LOCAL_OCR_LIMITS.maxDevicesPerAccount,uniqueItems:true},
        execution:{const:"human_browser_render_after_confirmation"},canProposeAtObservation:{type:"boolean"}},
        required:["observation","observedAt","target","taskId","physicalPage","expectedTaskSequence","latestRecordedState","errorCode","newestTaskForPage","availableDeviceIds","execution","canProposeAtObservation"]},
      effect:"read",requiredPermissions:["source:read","own_private_ocr"],timeoutMs:10_000,maxOutputBytes:4096,replay:"reauthorize_read"},
    parse:input=>json(parseResearchPageRetryInspection(input)),
    execute:(context,input)=>({ok:true,value:json(operations.inspectPageRetry(context,input)),receiptIds:[],operationReceiptId:null}),
    revalidate:(context,input,result)=>{
      if (!result.ok) return;
      const current=operations.inspectPageRetry(context,input),recorded=result.value as Record<string,Json>;
      if(recordedFacts(current)!==recordedFacts(recorded))throw new ResearchOperationError("source_changed");
    },
  };
  const parseCloudOcr = (input: Json): Json => {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new ResearchOperationError("invalid_input");
    const raw = input as Record<string, Json>;
    const normalized: Record<string, Json> = {
      operation: "ocr_retry",
      cloudOcrAction: "start_cloud_ocr",
      ...raw,
    };
    const parsed = parseResearchOperation(normalized);
    if (parsed.operation !== "ocr_retry" || !("cloudOcrAction" in parsed)) throw new ResearchOperationError("invalid_input");
    return json(parsed);
  };
  const cloudOcrProposal: RegisteredResearchTool = {
    definition: {
      name: "propose_cloud_ocr",
      version: "v1",
      description:
        "Prepare starting a DeepSeek Official Cloud OCR book job for an authorized PDF that lacks text coverage, showing exact page count, upfront cost estimate (CNY/USD), and privacy disclosure for explicit human approval. " +
        "Always call inspect_document_text_coverage first to obtain the target handle, pageCount, and recommendedDeviceId, and never start cloud OCR without human confirmation. " +
        "After the human confirms and commit_confirmed_operation starts the job, call wait_ocr_book_job and then discover_private_ocr/read_private_ocr to read the recognized text." +
        PROPOSAL_PAUSE_NOTE +
        RESEARCH_LIBRARY_ID_NOTE,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["target", "deviceId", "pageCount"],
        properties: {
          libraryId: optionalLibraryId,
          target: targetSchema,
          deviceId: identifierSchema,
          pageCount: { type: "integer", minimum: 1, maximum: CLOUD_OCR_MAX_PDF_PAGES },
          purpose: { enum: ["rich_layout_recognition", "text_recognition"] },
          evidenceReceiptIds: { type: "array", minItems: 0, maxItems: 32, uniqueItems: true, items: identifierSchema },
        },
      },
      outputSchema: proposalOutput,
      effect: "propose",
      requiredPermissions: ["own_private_ocr"],
      timeoutMs: 10_000,
      maxOutputBytes: 4096,
      replay: "idempotent_proposal",
    },
    parse: parseCloudOcr,
    execute: (context, input) => transactionalResult(() => proposalResult(operations.preview(context, parseCloudOcr(input)))),
    recover: (context, input) => {
      const proposal = operations.findPreview(context, parseCloudOcr(input));
      return proposal ? proposalResult(proposal) : null;
    },
    revalidate: (context, input, result) => {
      if (!result.ok) return;
      const proposal = operations.findPreview(context, parseCloudOcr(input));
      if (!proposal) throw new ResearchOperationError("not_found_or_forbidden");
      sameResult(result, proposalResult(proposal));
    },
  };

  const parseBookControl = (input: Json): Json => {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new ResearchOperationError("invalid_input");
    const raw = input as Record<string, Json>;
    const { action, ...rest } = raw;
    const bookControlAction = action !== undefined ? action : rest.bookControlAction ?? null;
    const normalized: Record<string, Json> = {
      operation: "ocr_retry",
      ...rest,
      bookControlAction,
    };
    const parsed = parseResearchOperation(normalized);
    if (parsed.operation !== "ocr_retry" || !("bookControlAction" in parsed)) throw new ResearchOperationError("invalid_input");
    return json(parsed);
  };
  const bookControlProposal: RegisteredResearchTool = {
    definition: {
      name: "propose_ocr_book_control",
      version: "v1",
      description:
        "Prepare pausing or cancelling an active/queued OCR book job (cloud or local) for explicit human confirmation. " +
        "Call inspect_ocr_book_resume first to read the current expectedBookVersion." +
        PROPOSAL_PAUSE_NOTE +
        RESEARCH_LIBRARY_ID_NOTE,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["target", "bookId", "action", "expectedBookVersion"],
        properties: {
          libraryId: optionalLibraryId,
          target: targetSchema,
          bookId: identifierSchema,
          action: { enum: ["pause", "cancel"] },
          expectedBookVersion: { type: "string", pattern: "^[a-f0-9]{64}$" },
          evidenceReceiptIds: { type: "array", minItems: 0, maxItems: 32, uniqueItems: true, items: identifierSchema },
        },
      },
      outputSchema: proposalOutput,
      effect: "propose",
      requiredPermissions: ["own_private_ocr"],
      timeoutMs: 10_000,
      maxOutputBytes: 4096,
      replay: "idempotent_proposal",
    },
    parse: parseBookControl,
    execute: (context, input) => transactionalResult(() => proposalResult(operations.preview(context, parseBookControl(input)))),
    recover: (context, input) => {
      const proposal = operations.findPreview(context, parseBookControl(input));
      return proposal ? proposalResult(proposal) : null;
    },
    revalidate: (context, input, result) => {
      if (!result.ok) return;
      const proposal = operations.findPreview(context, parseBookControl(input));
      if (!proposal) throw new ResearchOperationError("not_found_or_forbidden");
      sameResult(result, proposalResult(proposal));
    },
  };

  const desktopProposal: RegisteredResearchTool = {
    definition: {
      name: "propose_device_ocr", version: "v2", effect: "propose", replay: "idempotent_proposal",
      description: "Prepare OCR for a reported cached source. When desktopDevice.automaticLanguage is true, omit language or use 'auto' to choose from each page. Use an installed language tag for an explicit override or a legacy desktop with matching source evidence. " +
        "Pass up to 500 exact reported physical pages for a subset. For a whole book, pass null to cover the complete approved gap snapshot when wholeBookAvailable, otherwise only the reported pages. The result stays on this device and has no OCR fee. " +
        "Preparing does not start recognition or make its text available to Core." + RESEARCH_LIBRARY_ID_NOTE + PROPOSAL_PAUSE_NOTE,
      inputSchema: { type: "object", additionalProperties: false, required: ["target", "pages"],
        properties: { target: targetSchema, libraryId: optionalLibraryId, language: { type: "string", maxLength: 48 },
          pages: { anyOf: [{ type: "null" }, { type: "array", minItems: 1, maxItems: 500, uniqueItems: true,
            items: { type: "integer", minimum: 1, maximum: 1_000_000 } }] } } },
      outputSchema: proposalOutput, requiredPermissions: ["own_private_ocr"], timeoutMs: 10_000, maxOutputBytes: 4096,
    },
    parse(input) {
      const parsed = parseResearchOperation({ ...input as Record<string, Json>, operation: "ocr_retry", desktopOcrAction: "recognize_on_device" });
      if (!("desktopOcrAction" in parsed)) throw new ResearchOperationError("invalid_input");
      return json(parsed);
    },
    ...proposalActions,
  };
  return [...proposals, commit, inspect, pageProposal, inspectPage, cloudOcrProposal, bookControlProposal, desktopProposal];
}

/**
 * Private research-workspace write proposal tools (ADR-014 isolated, human-confirmed via commit_confirmed_operation).
 * Registered whenever ResearchProjectsService and ManuscriptsService are wired into Core.
 */
export function createResearchWorkspaceWriteTools(operations: ResearchAgentOperations): RegisteredResearchTool[] {
  const nullableIdSchema: Json = { anyOf: [identifierSchema, { type: "null" }] };
  const evidenceKindSchema: Json = {
    enum: ["primary_quote", "translation", "secondary_argument", "data_point", "note"],
  };
  const optionalEvidenceReceipts: Json = {
    type: "array",
    minItems: 0,
    maxItems: 32,
    uniqueItems: true,
    items: identifierSchema,
  };

  const makeWorkspaceProposalTool = (
    name: string,
    workspaceWriteAction: ResearchWorkspaceWriteInput["workspaceWriteAction"],
    description: string,
    inputSchema: Json,
  ): RegisteredResearchTool => {
    const parse = (input: Json): Json => {
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new ResearchOperationError("invalid_input");
      const raw = input as Record<string, Json>;
      const normalized: Record<string, Json> = {
        operation: "catalogue_patch",
        workspaceWriteAction,
        ...raw,
      };
      const parsed = parseResearchOperation(normalized);
      if (parsed.operation !== "catalogue_patch" || !("workspaceWriteAction" in parsed) || parsed.workspaceWriteAction !== workspaceWriteAction) {
        throw new ResearchOperationError("invalid_input");
      }
      return json(parsed);
    };
    const withSource = <T>(context: CoreExecutionContext, input: Json, work: () => T) =>
      operations.withOperationSource({accountId:context.authenticatedAccountId,authRevision:context.authRevision},context.runId,input,work);
    return {
      definition: {
        name,
        version: "v1",
        description: description + PROPOSAL_PAUSE_NOTE,
        inputSchema,
        outputSchema: proposalOutput,
        effect: "propose",
        requiredPermissions: ["source:read"],
        timeoutMs: 10_000,
        maxOutputBytes: 4096,
        replay: "idempotent_proposal",
      },
      parse,
      execute: async (context, input) => {
        try { return await withSource(context,input,()=>proposalResult(operations.preview(context,parse(input)),workspaceWriteAction)); }
        catch (error) { return operationFailure(error); }
      },
      recover: (context, input) => withSource(context,input,()=> {
        const proposal = operations.findPreview(context, parse(input));
        return proposal ? proposalResult(proposal, workspaceWriteAction) : null;
      }),
      revalidate: (context, input, result) => {
        if (!result.ok) return;
        return withSource(context,input,()=> {
          const proposal = operations.findPreview(context, parse(input));
          if (!proposal) throw new ResearchOperationError("not_found_or_forbidden");
          const expected = proposalResult(proposal, workspaceWriteAction);
          if (providerJson(result) !== providerJson(expected) && providerJson(result) !== providerJson(proposalResult(proposal))) {
            throw new ResearchOperationError("idempotency_conflict");
          }
        });
      },
    };
  };

  const withDescription = (base: Json, description: string): Json => ({ ...(base as Record<string, Json>), description });

  const linkProjectSourceTool = makeWorkspaceProposalTool(
    PROPOSE_PROJECT_SOURCE_LINK_TOOL,
    "link_project_source",
    "Prepare linking an authorized Library holding (libraryId + fileId, where fileId is source.resourceId) into one of the researcher's own private Research Projects for explicit human confirmation.",
    {
      type: "object",
      additionalProperties: false,
      required: ["projectId", "libraryId", "fileId"],
      properties: {
        projectId: withDescription(identifierSchema, "The private Research Project UUID from list_research_projects."),
        libraryId: withDescription(identifierSchema, "The Library UUID containing the holding."),
        fileId: withDescription(identifierSchema, "The holding's file UUID, identical to source.resourceId (not source.sourceId or source.artifactId)."),
        note: { type: "string", maxLength: 8000 },
        evidenceReceiptIds: optionalEvidenceReceipts,
      },
    },
  );

  const createEvidenceCardTool = makeWorkspaceProposalTool(
    PROPOSE_EVIDENCE_CARD_TOOL,
    "create_evidence_card",
    "Prepare creating a structured Evidence Card (original quote, translation, analysis note, optional Library page anchor) inside one of the researcher's own private Research Projects for explicit human confirmation. Use libraryId and fileId together for a direct Library source (fileId is source.resourceId), or use projectSourceId for a source already in this project. To save originalText, read the exact Library page in this run with read_indexed_pages or read_current_page, pass its receiptIds in evidenceReceiptIds along with physicalPage, and put ONLY verbatim text from that page in originalText (ellipses ... may join verbatim passages from the same page; put editorial prefixes, summaries, or interpretation in locator or analysisNote). To save a version comparison under one approval, include a verified primary Library witness with sourceId and add comparisonWitnesses from distinct versions. Include a page receipt for each witness, and keep interpretations and possible OCR differences in analysisNote.",
    {
      type: "object",
      additionalProperties: false,
      required: ["projectId"],
      properties: {
        projectId: withDescription(identifierSchema, "The private Research Project UUID from list_research_projects."),
        projectSourceId: nullableIdSchema,
        libraryId: { anyOf: [identifierSchema, { type: "null" }], description: "Supply with fileId for a direct Library source. Omit when using projectSourceId or when the card has no source." },
        fileId: withDescription(nullableIdSchema, "The holding's file UUID, identical to source.resourceId (not source.sourceId or source.artifactId)."),
        sourceId: nullableIdSchema,
        physicalPage: { anyOf: [{ type: "integer", minimum: 1, maximum: 1_000_000 }, { type: "null" }] },
        locator: { anyOf: [{ type: "string", maxLength: 200 }, { type: "null" }] },
        evidenceKind: evidenceKindSchema,
        originalText: { type: "string", maxLength: 40_000 },
        translationText: { type: "string", maxLength: 40_000 },
        analysisNote: { type: "string", maxLength: 40_000 },
        comparisonWitnesses: {
          type: "array", minItems: 1, maxItems: 15,
          items: {
            type: "object", additionalProperties: false,
            required: ["libraryId", "fileId", "sourceId", "physicalPage", "originalText"],
            properties: {
              libraryId: identifierSchema,
              fileId: identifierSchema,
              sourceId: identifierSchema,
              physicalPage: { type: "integer", minimum: 1, maximum: 1_000_000 },
              locator: { type: ["string", "null"], maxLength: 200 },
              originalText: { type: "string", minLength: 1, maxLength: 4_000 },
            },
          },
        },
        evidenceReceiptIds: withDescription(optionalEvidenceReceipts, "Required when saving originalText: pass the receiptIds returned by read_indexed_pages or read_current_page in this run for every quoted page."),
      },
    },
  );

  const insertManuscriptFootnoteTool = makeWorkspaceProposalTool(
    PROPOSE_MANUSCRIPT_FOOTNOTE_TOOL,
    "insert_manuscript_footnote",
    "Prepare a new footnote in one of the researcher's own private Manuscripts, protected by expectedRevision CAS. Always call read_manuscript_content first to read the current revision and blockIndex. Name the exact words the note belongs to in afterText, for example the quotation with its closing mark, and the mark is placed right after them. Without afterText it stands at the end of the block. Prepare several footnotes from the same read with the same expectedRevision, one call each. Each is confirmed and written on its own.",
    {
      type: "object",
      additionalProperties: false,
      required: ["manuscriptId", "expectedRevision", "blockIndex", "text"],
      properties: {
        manuscriptId: identifierSchema,
        expectedRevision: { type: "integer", minimum: 1 },
        blockIndex: { type: "integer", minimum: 1, maximum: 100_000, description: "1-based number of a heading, paragraph, quotation or list." },
        afterText: { type: "string", minLength: 1, maxLength: 40_000, description: "Exact words of this block that the note mark follows, copied from read_manuscript_content and occurring once. End with the last character before the mark." },
        text: { type: "string", minLength: 1, maxLength: 20_000 },
        sourceLink: {
          anyOf: [
            { type: "null" },
            {
              type: "object",
              additionalProperties: false,
              properties: {
                projectSourceId: nullableIdSchema,
                evidenceCardId: nullableIdSchema,
                libraryId: nullableIdSchema,
                fileId: withDescription(nullableIdSchema, "The holding's file UUID, identical to source.resourceId."),
                sourceId: nullableIdSchema,
                physicalPage: { anyOf: [{ type: "integer", minimum: 1, maximum: 1_000_000 }, { type: "null" }] },
                locator: { anyOf: [{ type: "string", maxLength: 200 }, { type: "null" }] },
                citationLabel: { anyOf: [{ type: "string", maxLength: 500 }, { type: "null" }] },
              },
            },
          ],
        },
        changeSummary: { type: "string", maxLength: 500 },
        evidenceReceiptIds: optionalEvidenceReceipts,
      },
    },
  );

  const patchManuscriptTool = makeWorkspaceProposalTool(
    PROPOSE_MANUSCRIPT_PATCH_TOOL,
    "patch_manuscript_text",
    "Prepare one change to existing manuscript text. Use read_manuscript_content for the current revision and block index. Match exact text occurring once within a single formatted text run of a paragraph, heading, quotation or list. The edit preserves styles, links and footnotes. An empty replacement removes the chosen text.",
    {
      type: "object",
      additionalProperties: false,
      required: ["manuscriptId", "expectedRevision", "blockIndex", "expectedText", "replacementText"],
      properties: {
        manuscriptId: identifierSchema,
        expectedRevision: { type: "integer", minimum: 1 },
        blockIndex: { type: "integer", minimum: 1, maximum: 5000 },
        expectedText: { type: "string", minLength: 1, maxLength: 40_000 },
        replacementText: { type: "string", maxLength: 40_000 },
        changeSummary: { type: "string", maxLength: 500 },
        evidenceReceiptIds: optionalEvidenceReceipts,
      },
    },
  );
  return [linkProjectSourceTool, createEvidenceCardTool, insertManuscriptFootnoteTool, patchManuscriptTool];
}
