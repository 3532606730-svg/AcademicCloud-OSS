import { CURRENT_SELECTION_TOOL, RESEARCH_COLLECTIONS_TOOL } from "./automatic-scope.js";
import { CATALOGUE_DISCOVERY_TOOL, LIBRARY_PDF_STATES_TOOL, operationLibrary } from "./catalogue-contract.js";
import { EXTERNAL_RESEARCH_TOOLS } from "./external-source-tools.js";
import {
  GLOBAL_WEB_RESEARCH_TOOLS,
  LIST_GLOBAL_ACADEMIC_DATABASES_TOOL,
  SEARCH_DATABASE_DIRECTORY_TOOL,
} from "./global-research-tools.js";
import { MANUSCRIPT_WORKSPACE_TOOLS, writingScope } from "./manuscript-tools-contract.js";
import { allowsScholarlyComputation, FORMAT_SCHOLARLY_CITATION_TOOL, DETERMINISTIC_SCHOLARLY_TOOLS, PRIVATE_WORKSPACE_DISCOVERY_TOOLS } from "./scholarly-tools-contract.js";
import { automaticSearchDefinition, v1WorkstationToolScopeAllows, V1_WORKSTATION_TOOL_NAMES } from "./v1-workstation-contract.js";
import { SCHOLARLY_V2_TOOL_NAMES, scholarlyV2ToolScopeAllows } from "./scholarly-v2-tools.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import { AGENT_ERROR_CODES as CODES, isInvestigationSummary, selectedWholeSource, freezeSnapshot as frozen, RESEARCH_INVALID_ARGUMENTS_KEY, type AgentErrorCode, type AgentRunState, type CoreExecutionContext, type CoreToolPort, type ExplicitScope, type Json, type SourceReadReceipt,
  type RunEnvelope, type ToolDefinition, type ToolRegistry, type ToolResult, type WorkspaceContext } from "./contracts.js";
import { ManuscriptError } from "../manuscripts/validation.js";
import { refusalKey, refusalReason, type RefusalReason } from "./refusal-reasons.js";
import { checkedRegistry, providerDigest, providerId, providerJson, TOOL_CALL_RECEIPTS } from "./provider-model.js";
import type { ResearchResolvedToolResult } from "./provider-model.js";
import { ResearchAgentStoreError, type ResearchAgentPrincipal, type ResearchAgentStore } from "./store.js";

/** Registration is server code, never a model-provided callback or permission.
 * parse must enforce the advertised schema. revalidate must check actual target
 * rights/version for replay, including source-free status/proposal outputs. A fresh
 * read has just checked its sources and need not repeat that same read for comparison.
 * recover only reads a genuine committed proposal/effect; it cannot redispatch.
 */
export interface RegisteredResearchTool {
  definition: ToolDefinition;
  executionTimeoutMs?(run: AgentRunState, input: Json): number;
  parse(input: Json): Json;
  execute(context: CoreExecutionContext, input: Json): ToolResult<Json> | Promise<ToolResult<Json>>;
  /** "review" is the researcher looking back at an own run. Nothing is sent to a model, and a later draft withdraws nothing. */
  revalidate(context: CoreExecutionContext, input: Json, result: ToolResult<Json>, phase?: "fresh" | "replay" | "review"): void | Promise<void>;
  recover?(context: CoreExecutionContext, input: Json): ToolResult<Json> | null | Promise<ToolResult<Json> | null>;
}
export interface ResearchToolEvidence {
  revalidateReceipts(context: CoreExecutionContext, ids: readonly string[]): SourceReadReceipt[] | Promise<SourceReadReceipt[]>;
}
/** An interrupted composite read remains pending for the next lease. */
export class ResearchReadPaused extends Error {}
export class ResearchToolError extends Error {
  constructor(readonly code: AgentErrorCode, readonly reason?: RefusalReason) { super(code); this.name = "ResearchToolError"; }
}
function fail(code: AgentErrorCode): never { throw new ResearchToolError(code); }
const failure = (code: AgentErrorCode, reason?: RefusalReason): ToolResult<Json> => ({ok:false,error:{code,retry:code === "outcome_unknown" ? "same_idempotency_key" : "never",messageKey:refusalKey(code,reason)}});
/** Tools that read Library-wide state (the catalogue and the shared text pipeline) rather than chosen sources. */
const LIBRARY_WIDE_TOOLS: ReadonlySet<string> = new Set(["read_cataloguing_details",CATALOGUE_DISCOVERY_TOOL, LIBRARY_PDF_STATES_TOOL,"start_library_ocr","read_library_ocr_status","start_library_cataloguing","read_library_cataloguing_status"]);
function scopeAllows(version: string, scope: ExplicitScope, definition: ToolDefinition, workspace?: WorkspaceContext, webEnabled = false, desktopOcr = false): boolean {
  if(scope.kind==="shared_task" || definition.name==="check_named_task_status")return scope.kind==="shared_task" && definition.name==="check_named_task_status";
  if (scope.kind === "shared_page" || definition.name === "locate_named_discussion") return scope.kind === "shared_page" && definition.name === "locate_named_discussion";
  if (definition.name === "investigate_sources") return scope.kind === "auto" || scope.kind === "project" || scope.kind === "library";
  if (DETERMINISTIC_SCHOLARLY_TOOLS.has(definition.name)) return definition.effect === "read" && allowsScholarlyComputation(scope,version,webEnabled);
  if (definition.name===FORMAT_SCHOLARLY_CITATION_TOOL && (scope.kind==="reader_page" || scope.kind==="reader_selection"))
    return definition.effect==="read" && !!workspace?.navigation.libraryId &&
      !!workspace.reader && (scope.kind==="reader_page" || !!workspace.reader.selections.length);
  const writing = writingScope(scope, workspace, version);
  if (V1_WORKSTATION_TOOL_NAMES.has(definition.name)) return v1WorkstationToolScopeAllows(definition.name, scope, writing, version, workspace, webEnabled);
  if (SCHOLARLY_V2_TOOL_NAMES.has(definition.name)) return scholarlyV2ToolScopeAllows(definition.name, scope, writing, version);
  if (definition.name === "propose_device_ocr" && !desktopOcr) return false;
  if (EXTERNAL_RESEARCH_TOOLS.has(definition.name) || GLOBAL_WEB_RESEARCH_TOOLS.has(definition.name)) {
    return webEnabled && scope.kind !== "reader_page" && scope.kind !== "reader_selection";
  }
  if (definition.name === LIST_GLOBAL_ACADEMIC_DATABASES_TOOL || definition.name === SEARCH_DATABASE_DIRECTORY_TOOL) {
    if (scope.kind === "none" || scope.kind === "objects") return webEnabled;
    return scope.kind === "auto" || scope.kind === "library" || scope.kind === "project";
  }
  if (MANUSCRIPT_WORKSPACE_TOOLS.has(definition.name)) {
    return writing;
  }
  if (PRIVATE_WORKSPACE_DISCOVERY_TOOLS.has(definition.name)) {
    return scope.kind === "auto" || scope.kind === "library";
  }
  switch (scope.kind) {
    case "none": return false;
    case "reader_selection": return definition.name === CURRENT_SELECTION_TOOL;
    case "reader_page": return definition.effect === "read" && ["read_current_page", "revalidate_evidence"].includes(definition.name);
    case "auto":
      // An automatic turn sees the open page and selection when there is one, and the Library-wide tools when a Library is open.
      if (definition.name === "read_current_page") return !!workspace?.reader;
      if (definition.name === CURRENT_SELECTION_TOOL) return !!workspace?.reader?.selections.length;
      if (LIBRARY_WIDE_TOOLS.has(definition.name)) return !!operationLibrary(scope,workspace);
      return true;
    case "objects":
    case "library":
    case "project": return definition.name !== "read_current_page" && definition.name !== CURRENT_SELECTION_TOOL && definition.name !== RESEARCH_COLLECTIONS_TOOL
      && (!LIBRARY_WIDE_TOOLS.has(definition.name) || scope.kind === "library");
  }
}
export const SCOPED_TOOLS_INSTRUCTION_ID = "research_scoped_tools_v1";
export const NO_DOCUMENT_INSTRUCTION_ID = "research_no_document_v1";
export const EXTERNAL_ONLY_INSTRUCTION_ID = "research_external_only_v1";

type ToolContext = Pick<RunEnvelope, "scope"> & Partial<Pick<RunEnvelope,
  "workspace" | "referents" | "attachment" | "webEnabled" | "desktopOcr" | "devicePageOcr" | "desktopOcrCatalogue">>;

/** A confirmed writing project can supply a required projectId. Never infer it from a collection or automatic context. */
function boundProject({scope,workspace}:ToolContext, tool:ToolDefinition) {
  if (scope.kind !== "project" || workspace?.navigation.researchProjectId !== scope.projectId) return;
  const schema=tool.inputSchema;
  if (schema && typeof schema==="object" && !Array.isArray(schema) && Array.isArray(schema.required) && schema.required.includes("projectId") &&
      (V1_WORKSTATION_TOOL_NAMES.has(tool.name) || SCHOLARLY_V2_TOOL_NAMES.has(tool.name) || MANUSCRIPT_WORKSPACE_TOOLS.has(tool.name)))
    return {id:scope.projectId,schema,required:schema.required};
}

function availableForRun(version:string, context:ToolContext, tool:ToolDefinition):boolean {
  const {scope, workspace, desktopOcrCatalogue, devicePageOcr}=context;
  // A matched table already has a human-reviewed write path. A second extraction
  // would target the entire Library even when only some rows matched.
  if (tool.name==="start_library_cataloguing" && context.attachment?.cataloguePreview) return false;
  if (tool.name==="read_catalogue_changes") return !!operationLibrary(scope,workspace) && workspace?.navigation.selectedHoldings===undefined;
  if (tool.name==="read_attached_file") return !!context.attachment && ["auto","none","library","project","objects"].includes(scope.kind);
  if (tool.name==="inspect_workstation") return ["auto","library","project","objects"].includes(scope.kind);
  if (scope.kind==="objects" && (tool.name==="read_classical_transcriptions" || tool.name==="read_document_page_mappings" ||
      tool.name==="inspect_document_text_coverage" || tool.name==="global_hybrid_search") &&
      !selectedWholeSource({scope,referents:context.referents??[]})) return false;
  if (devicePageOcr || desktopOcrCatalogue) {
    if (scope.kind !== "reader_page") return false;
    if (tool.name === "read_current_page") return true;
    return !!desktopOcrCatalogue && (tool.name === "read_canonical_metadata" || tool.name === "propose_catalogue_patch"
      || (!devicePageOcr && tool.name === "revalidate_evidence"));
  }
  return scopeAllows(version,scope,tool,workspace,context.webEnabled,!!context.desktopOcr);
}

/** Tool visibility and execution share the same scope checks, regardless of the prompt. */
export function advertisedResearchTools(registry:ToolRegistry, context:ToolContext, instructionId:string):readonly ToolDefinition[] {
  const {scope,webEnabled}=context;
  if ((scope.kind === "shared_task" || scope.kind === "shared_page") && instructionId !== SCOPED_TOOLS_INSTRUCTION_ID) return [];
  if ((context.devicePageOcr || context.desktopOcrCatalogue) && (scope.kind !== "reader_page" || instructionId !== SCOPED_TOOLS_INSTRUCTION_ID)) fail("context_conflict");
  if (instructionId === NO_DOCUMENT_INSTRUCTION_ID && (scope.kind !== "none" || webEnabled)) fail("context_conflict");
  if (instructionId === EXTERNAL_ONLY_INSTRUCTION_ID && (scope.kind !== "none" || !webEnabled)) fail("context_conflict");
  return registry.tools.filter(tool=>availableForRun(registry.version,context,tool)).map(tool=>{
    if (scope.kind==="auto") return automaticSearchDefinition(tool);
    const binding=boundProject(context,tool);
    return binding ? {...tool,inputSchema:{...binding.schema,required:binding.required.filter(field=>field!=="projectId")}} : tool;
  });
}
function errorCode(error: unknown): AgentErrorCode {
  if (error && typeof error === "object" && "code" in error && CODES.includes(error.code as AgentErrorCode)) return error.code as AgentErrorCode;
  return "provider_failure";
}
function errorReason(error: unknown): RefusalReason | undefined {
  return error instanceof ResearchToolError || error instanceof ManuscriptError ? error.reason : undefined;
}
interface CallRow {
  run_id:string;account_id:string;call_id:string;registry_version:string;tool_name:string;tool_version:string;effect:ToolDefinition["effect"];
  request_digest:string;lease_epoch:number;state:"running"|"succeeded"|"failed"|"outcome_unknown";reason_code:string|null;
}
interface PrivateRow { input_json:string;result_json:string|null }
interface ActiveCall { digest:string; epoch:number; promise:Promise<ToolResult<Json>> }

/** One Core-owned ledger across runtime candidates. No inference or routing.
 * Counts every admitted call, including zero-hit reads and failures. Account,
 * frozen registry, lease, receipt and output fences apply to both new and replay.
 */
export class ResearchToolRegistry implements CoreToolPort {
  readonly registry: ToolRegistry;
  private readonly tools = new Map<string,RegisteredResearchTool>();
  private readonly active = new Map<string,ActiveCall>();
  private readonly now: () => Date;
  constructor(private readonly database: SqliteDatabase, private readonly store: ResearchAgentStore,
    version: string, handlers: readonly RegisteredResearchTool[], private readonly evidence: ResearchToolEvidence, options: {now?:()=>Date} = {}) {
    this.now=options.now ?? (()=>new Date());
    this.registry=checkedRegistry({version,tools:handlers.map(h=>h.definition)});
    for (const [index,handler] of handlers.entries()) {
      if (typeof handler.parse !== "function" || typeof handler.execute !== "function" || typeof handler.revalidate !== "function"
        || handler.definition.effect !== "read" && typeof handler.recover !== "function") fail("invalid_input");
      const d=this.registry.tools[index]!;
      if (d.effect === "read" && d.replay !== "reauthorize_read" || d.effect === "propose" && d.replay !== "idempotent_proposal"
        || d.effect === "write" && d.replay !== "core_operation_receipt") fail("invalid_input");
      this.tools.set(d.name,{...handler,definition:d});
    }
  }
  private current(context: CoreExecutionContext): AgentRunState {
    return this.store.inRunTransaction(context,run=>{
      if(run.envelope.registryVersion!==this.registry.version)fail("capability_unavailable");
      return run;
    });
  }
  private row(context: CoreExecutionContext, callId=context.toolCallId): CallRow | undefined {
    return this.database.prepare<[string,string,string],CallRow>("SELECT * FROM research_agent_tool_calls WHERE run_id=? AND account_id=? AND call_id=?")
      .get(context.runId,context.authenticatedAccountId,callId);
  }
  private data(context: CoreExecutionContext, callId=context.toolCallId): PrivateRow {
    return this.database.prepare<[string,string,string],PrivateRow>("SELECT input_json,result_json FROM research_agent_tool_private WHERE run_id=? AND account_id=? AND call_id=?")
      .get(context.runId,context.authenticatedAccountId,callId) ?? fail("outcome_unknown");
  }
  private result(raw: unknown, definition: ToolDefinition): ToolResult<Json> {
    const value=JSON.parse(providerJson(raw,definition.maxOutputBytes)) as ToolResult<Json>;
    if (!value || typeof value !== "object" || Array.isArray(value))fail("invalid_input");
    const keys=Object.keys(value).sort().join(",");
    if(value.ok===true){
      if(keys!=="ok,operationReceiptId,receiptIds,value" || !Array.isArray(value.receiptIds) || value.receiptIds.length>TOOL_CALL_RECEIPTS
        || new Set(value.receiptIds).size!==value.receiptIds.length)fail("invalid_input");
      value.receiptIds.forEach(providerId); if(value.operationReceiptId!==null)providerId(value.operationReceiptId);
      if(definition.effect==="write" && value.operationReceiptId===null || definition.effect!=="write" && value.operationReceiptId!==null)fail("invalid_input");
    }else if(value.ok===false){
      if(keys!=="error,ok" || !value.error || Object.keys(value.error).sort().join(",")!=="code,messageKey,retry"
        || !CODES.includes(value.error.code) || !["never","new_run","same_idempotency_key","reauthorize"].includes(value.error.retry)
        || (value.error.messageKey!==refusalKey(value.error.code) && !refusalReason(value.error.code,value.error.messageKey)))fail("invalid_input");
    }else fail("invalid_input");
    return frozen(value);
  }
  async revalidateReceipts(context: CoreExecutionContext, ids: readonly string[]): Promise<SourceReadReceipt[]> {
    if(!Array.isArray(ids)||ids.length>TOOL_CALL_RECEIPTS||new Set(ids).size!==ids.length)fail("invalid_input");
    this.current(context); for(const id of ids){providerId(id);this.store.getReceipt(context,id);}
    const verified=await this.evidence.revalidateReceipts(context,ids);
    this.current(context);
    if(verified.length!==ids.length || new Set(verified.map(r=>r.id)).size!==ids.length)fail("source_changed");
    for(const id of ids){
      const stored=this.store.getReceipt(context,id), actual=verified.find(r=>r.id===id);
      if(!actual || providerJson(actual)!==providerJson(stored))fail("source_changed");
    }
    return verified;
  }
  private allows(run: AgentRunState, definition: ToolDefinition): boolean {
    return availableForRun(this.registry.version,run.envelope,definition);
  }
  private async validate(context: CoreExecutionContext, handler: RegisteredResearchTool, input: Json, result: ToolResult<Json>, phase: "fresh" | "replay" = "replay"): Promise<void> {
    if (!this.allows(this.current(context), handler.definition)) fail("tool_not_allowed");
    await handler.revalidate(context,input,result,phase);
    this.current(context);
    if(result.ok)await this.revalidateReceipts(context,result.receiptIds);
    this.current(context);
  }
  async execute(context: CoreExecutionContext, name: string, raw: unknown): Promise<ToolResult<Json>> {
    providerId(name);const run=this.current(context);
    const handler=this.tools.get(name);if(!handler)fail("tool_not_allowed");
    if(!this.allows(run,handler.definition))return this.refuse(context,handler.definition,raw,"tool_not_allowed");
    // Arguments the codec could not read arrive as the invalid-arguments marker; no handler sees them, however lenient its parser.
    if(raw!==null&&typeof raw==="object"&&!Array.isArray(raw)&&Object.hasOwn(raw,RESEARCH_INVALID_ARGUMENTS_KEY))return this.refuse(context,handler.definition,raw);
    let input: Json;
    try {
      const args=JSON.parse(providerJson(raw)) as Json;
      const binding=boundProject(run.envelope,handler.definition);
      if (binding && args && typeof args==="object" && !Array.isArray(args) && !Object.hasOwn(args,"projectId"))
        args.projectId=binding.id;
      if ((name==="propose_manuscript_patch" || name==="propose_shared_manuscript_patch") && args &&
          typeof args==="object" && !Array.isArray(args) && Array.isArray(args.edits)) {
        for (const edit of args.edits) {
          if (!edit || typeof edit!=="object" || Array.isArray(edit)) continue;
          if (Object.hasOwn(edit,"selection")) fail("invalid_input");
          if (edit.target!=="selection") continue;
          const selectedReference=edit.op==="reference_caption";
          const {word,manuscriptId}=run.envelope.workspace.navigation;
          if (args.edits.length!==1 || (!selectedReference && edit.op!=="format") ||
              !word?.anchor || !word.blockId || word.reviewId ||
              word.revision!==args.expectedRevision || (!word.anchor.endBlockId && word.anchor.start===word.anchor.end) ||
              (name==="propose_shared_manuscript_patch" ? !word.editionId || word.editionId!==args.editionId ||
                word.sharedId!==args.sharedId : word.editionId || !manuscriptId || manuscriptId!==args.manuscriptId)) fail("invalid_input");
          edit.selection={blockId:word.blockId,anchor:word.anchor as unknown as Json};
        }
      }
      input=frozen(JSON.parse(providerJson(handler.parse(args))) as Json);
    }
    catch(error){if(errorCode(error)!=="invalid_input")throw error;return this.refuse(context,handler.definition,raw);}
    const digest=providerDigest({registryVersion:this.registry.version,toolVersion:handler.definition.version,name,input});
    const key=context.runId+":"+context.toolCallId, inflight=this.active.get(key);
    if(inflight && inflight.epoch===context.leaseEpoch){
      if(inflight.digest!==digest)fail("idempotency_conflict");
      return this.bound(context,handler.definition,async scoped=>{
        const result=await inflight.promise;await this.validate(scoped,handler,input,result);return structuredClone(result);
      });
    }
    const admission=this.store.inRunTransaction(context,run=>{
      const existing=this.row(context);
      if(existing){
        if(existing.request_digest!==digest || existing.tool_name!==name || existing.registry_version!==this.registry.version)fail("idempotency_conflict");
        const data=this.data(context);
        if(data.result_json!==null)return {result:this.result(JSON.parse(data.result_json),handler.definition),recover:false};
        // Never repeat an unobserved in-process call, nor an effect after crash.
        if(existing.lease_epoch===context.leaseEpoch)return {result:failure("outcome_unknown"),recover:false};
        if(existing.lease_epoch>context.leaseEpoch)fail("lease_lost");
        this.database.prepare("UPDATE research_agent_tool_calls SET lease_epoch=? WHERE run_id=? AND call_id=?").run(context.leaseEpoch,context.runId,context.toolCallId);
        return {result:null,recover:handler.definition.effect!=="read"};
      }
      this.start(context,run,handler.definition,digest,providerJson(input));
      return {result:null,recover:false};
    });
    if(admission.result){
      const result=admission.result;
      return this.bound(context,handler.definition,async scoped=>{await this.validate(scoped,handler,input,result);return structuredClone(result);});
    }
    const promise=this.perform(context,handler,input,admission.recover);
    const active={digest,epoch:context.leaseEpoch,promise};this.active.set(key,active);
    try{return structuredClone(await promise);}finally{if(this.active.get(key)===active)this.active.delete(key);}
  }
  private start(context: CoreExecutionContext, run: AgentRunState, definition: ToolDefinition, digest: string, input: string): void {
    const count=this.database.prepare<[string],{n:number}>("SELECT count(*) AS n FROM research_agent_tool_calls WHERE run_id=?").get(context.runId)!.n;
    if(count>=run.envelope.budget.maxToolCalls)fail("budget_exhausted");
    this.database.prepare(`INSERT INTO research_agent_tool_calls(run_id,account_id,call_id,registry_version,tool_name,tool_version,effect,request_digest,lease_epoch,state,started_at)
      VALUES(?,?,?,?,?,?,?,?,?,'running',?)`).run(context.runId,context.authenticatedAccountId,context.toolCallId,this.registry.version,definition.name,definition.version,definition.effect,digest,context.leaseEpoch,this.now().toISOString());
    this.database.prepare("INSERT INTO research_agent_tool_private VALUES(?,?,?,?,NULL)").run(context.runId,context.toolCallId,context.authenticatedAccountId,input);
    this.store.appendEvent(context,{type:"tool_state",payload:{toolCallId:context.toolCallId,toolName:definition.name,state:"started"}});
  }
  /** Record a correctable, budgeted refusal without calling the handler. */
  private refuse(context: CoreExecutionContext, definition: ToolDefinition, raw: unknown, code: "invalid_input" | "tool_not_allowed" = "invalid_input"): ToolResult<Json> {
    let recorded: string;
    try{recorded=providerJson(raw,65536);}catch{recorded="null";}
    const digest=providerDigest({registryVersion:this.registry.version,toolVersion:definition.version,name:definition.name,refused:recorded});
    const result=failure(code);
    return this.store.inRunTransaction(context,run=>{
      const existing=this.row(context);
      if(existing){
        if(existing.request_digest!==digest || existing.tool_name!==definition.name || existing.registry_version!==this.registry.version)fail("idempotency_conflict");
        if(this.data(context).result_json!==null)return result;
        if(existing.lease_epoch>context.leaseEpoch)fail("lease_lost");
        this.database.prepare("UPDATE research_agent_tool_calls SET lease_epoch=? WHERE run_id=? AND call_id=?").run(context.leaseEpoch,context.runId,context.toolCallId);
      }else{
        this.start(context,run,definition,digest,code==="tool_not_allowed" || run.envelope.devicePageOcr ? "{}" : recorded);
      }
      this.finish(context,definition,result);
      return result;
    });
  }
  private async perform(context: CoreExecutionContext, handler: RegisteredResearchTool, input: Json, recovery: boolean): Promise<ToolResult<Json>> {
    let invoked=false,knownFailure=false;
    try {
      const timeoutMs=!recovery && handler.executionTimeoutMs?.(this.current(context),input);
      return await this.bound(context,timeoutMs ? {...handler.definition,timeoutMs} : handler.definition,async scoped=>{
        invoked=true;
        const raw=recovery ? await handler.recover!(scoped,input) ?? failure("outcome_unknown") : await handler.execute(scoped,input);
        const result=this.result(raw,handler.definition);knownFailure=!result.ok;
        await this.validate(scoped,handler,input,result,!recovery && handler.definition.effect === "read" ? "fresh" : "replay");
        this.finish(scoped,handler.definition,result);
        return result;
      });
    }catch(error){
      if (error instanceof ResearchReadPaused && handler.definition.effect === "read" && context.pauseRequested?.()) throw error;
      const result=failure(errorCode(error),errorReason(error));
      // Caller cancellation/lease loss fences publication. A late handler cannot
      // turn the pending ledger record into a successful current result.
      try{
        if(!result.ok && handler.definition.effect!=="read" && invoked && !knownFailure){
          this.store.inRunTransaction(context,()=>{
            const row=this.row(context);if(!row || row.lease_epoch!==context.leaseEpoch)fail("lease_lost");
            if(this.data(context).result_json!==null)fail("idempotency_conflict");
            this.database.prepare("UPDATE research_agent_tool_calls SET state='outcome_unknown',reason_code=?,finished_at=? WHERE run_id=? AND call_id=?")
              .run(result.error.code,this.now().toISOString(),context.runId,context.toolCallId);
            this.store.appendEvent(context,{type:"tool_state",payload:{toolCallId:context.toolCallId,toolName:handler.definition.name,state:"failed",code:"outcome_unknown"}});
          });
          return failure("outcome_unknown");
        }
        this.finish(context,handler.definition,result);
      }catch(fence){
        if(fence instanceof ResearchAgentStoreError || fence instanceof ResearchToolError)return failure(errorCode(fence));throw fence;
      }
      return result;
    }
  }
  private finish(context: CoreExecutionContext, definition: ToolDefinition, result: ToolResult<Json>): void {
    this.store.inRunTransaction(context,()=>{
      const row=this.row(context);if(!row || row.lease_epoch!==context.leaseEpoch)fail("lease_lost");
      if(this.data(context).result_json!==null)fail("idempotency_conflict");
      const code=result.ok ? null : result.error.code;
      this.database.prepare("UPDATE research_agent_tool_private SET result_json=? WHERE run_id=? AND call_id=? AND account_id=?")
        .run(providerJson(result,definition.maxOutputBytes),context.runId,context.toolCallId,context.authenticatedAccountId);
      this.database.prepare("UPDATE research_agent_tool_calls SET state=?,reason_code=?,finished_at=? WHERE run_id=? AND call_id=? AND account_id=?")
        .run(result.ok ? "succeeded" : code==="outcome_unknown" ? "outcome_unknown" : "failed",code,this.now().toISOString(),context.runId,context.toolCallId,context.authenticatedAccountId);
      const value = result.ok && result.value && typeof result.value === "object" && !Array.isArray(result.value) ? result.value : null;
      const reports = definition.name === "investigate_sources" ? value?.reports : null;
      const statuses = Array.isArray(reports) ? reports.map(report =>
        report && typeof report === "object" && !Array.isArray(report) ? report.status : null) : null;
      const investigation = statuses?.every(status => status === "reported" || status === "incomplete")
        ? { total: statuses.length, reported: statuses.filter(status => status === "reported").length,
            ...(statuses.length > 1 && value?.mode !== undefined ? {mode:value.mode} : {}) }
        : null;
      // Only expose coarse outcomes, never bibliographic fields or page labels.
      const detail = definition.name === "search_indexed_passages" && Array.isArray(value?.limitations) &&
          value.limitations.includes("incomplete_document_or_page_coverage") ? "partial_coverage"
        : definition.name === FORMAT_SCHOLARLY_CITATION_TOOL && value?.style && typeof value.style==="object" &&
          !Array.isArray(value.style) && typeof value.style.offlineSavedAt==="number"
          ? value.completeness==="partial" ? "offline_partial_citation" : "offline_citation"
        : definition.name === FORMAT_SCHOLARLY_CITATION_TOOL && value?.completeness === "partial" ? "partial_citation"
        : definition.name === "read_document_page_mappings" && value?.mapped === false ? "page_unmapped"
        : code;
      this.store.appendEvent(context,{type:"tool_state",payload:{toolCallId:context.toolCallId,toolName:definition.name,state:result.ok ? "completed" : "failed",
        ...(isInvestigationSummary(investigation) ? {investigation} : {}),
        ...(detail === null ? {} : {code:detail}),...(result.ok ? {receiptIds:result.receiptIds} : {})}});
    });
  }
  /** Verify the original read against its frozen registry. Never execute or recover a proposal from private history. */
  async reviewObservation(principal:ResearchAgentPrincipal,runId:string,callId:string,
    savedSourceRead:(name:string,value:Json)=>Promise<boolean|null>):Promise<boolean> {
    return this.store.observeHistory(principal,runId,callId,async context=>{
      const run=this.current(context), row=this.row(context), handler=row && this.tools.get(row.tool_name);
      if (!row || !handler || row.state!=="succeeded" || row.effect!=="read" || handler.definition.effect!=="read"
        || row.registry_version!==this.registry.version || row.tool_version!==handler.definition.version || !this.allows(run,handler.definition)) return false;
      const data=this.data(context);
      if (!data.result_json) return false;
      const result=this.result(JSON.parse(data.result_json),handler.definition);
      if (!result.ok) return false;
      const checked=await savedSourceRead(row.tool_name,result.value);
      if (checked===false) return false;
      if (checked===null) await handler.revalidate(context,JSON.parse(data.input_json) as Json,result,"review");
      await this.revalidateReceipts(context,result.receiptIds);
      return true;
    });
  }
  async resolveToolResult(context: CoreExecutionContext, call: {callId:string;name:string}): Promise<ResearchResolvedToolResult> {
    providerId(call.callId);providerId(call.name);const run=this.current(context);
    const row=this.row(context,call.callId),handler=this.tools.get(call.name);
    if(!row || !handler || row.tool_name!==call.name)fail("not_found_or_forbidden");
    if(row.registry_version!==this.registry.version || row.tool_version!==handler.definition.version)fail("source_changed");
    if(!this.allows(run,handler.definition)){
      const recordedDenial=row.state==="failed" && row.reason_code==="tool_not_allowed";
      return {callId:call.callId,name:call.name,registryVersion:this.registry.version,toolVersion:row.tool_version,input:{},result:failure("tool_not_allowed"),
        ...(recordedDenial ? {} : {redacted:true})};
    }
    const data=this.data(context,call.callId);if(data.result_json===null)fail("outcome_unknown");
    const input=frozen(JSON.parse(data.input_json) as Json),result=this.result(JSON.parse(data.result_json),handler.definition);
    let projected=result,projectedInput=input,redacted: true | undefined;
    try{await this.bound({...context,toolCallId:call.callId},handler.definition,scoped=>this.validate(scoped,handler,input,result));}
    catch(error){
      // Historical success is immutable private activity. It is not permanent
      // permission/evidence. A newly stale or inaccessible source becomes a
      // truthful Core failure in the current model context, without old value,
      // text or receipt IDs. The model may fetch fresh evidence or report loss.
      // Account/run/lease/cancel fences remain hard failures, never projections.
      this.current(context);
      const code=errorCode(error);
      if(!["source_changed","version_conflict","not_found_or_forbidden","context_unavailable","tool_not_allowed","approval_expired","approval_mismatch"].includes(code))throw error;
      projected=failure(code);projectedInput={};redacted=true;
    }
    return {callId:call.callId,name:call.name,registryVersion:this.registry.version,toolVersion:row.tool_version,input:projectedInput,result:projected,...(redacted ? { redacted } : {})};
  }
  private async bound<T>(context: CoreExecutionContext, definition: ToolDefinition, work:(scoped:CoreExecutionContext)=>T|Promise<T>):Promise<T>{
    const deadline=this.store.inRunTransaction(context, run => run.envelope.budget.deadline);
    if (deadline === null) return this.wait(context.signal, () => work(context));
    const controller=new AbortController(),abort=()=>controller.abort(new ResearchToolError("cancelled"));
    context.signal.addEventListener("abort",abort,{once:true});if(context.signal.aborted)abort();
    const timeout=setTimeout(()=>controller.abort(new ResearchToolError("timeout")),Math.max(1,Math.min(definition.timeoutMs,Date.parse(deadline)-this.now().getTime())));
    try{return await this.wait(controller.signal,()=>work({...context,signal:controller.signal}));}
    finally{clearTimeout(timeout);context.signal.removeEventListener("abort",abort);}
  }
  private wait<T>(signal: AbortSignal, work:()=>T|Promise<T>): Promise<T> {
    return new Promise((resolve,reject)=>{
      const abort=()=>reject(signal.reason ?? new ResearchToolError("cancelled"));
      if(signal.aborted){abort();return;}signal.addEventListener("abort",abort,{once:true});
      Promise.resolve().then(work).then(value=>{signal.removeEventListener("abort",abort);if(signal.aborted)abort();else resolve(value);},error=>{signal.removeEventListener("abort",abort);reject(error);});
    });
  }
}
