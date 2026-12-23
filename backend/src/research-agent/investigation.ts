import { ReadProgress } from "./read-progress.js";
import { MAX_INVESTIGATION_QUESTIONS } from "./contracts.js";
import type { CoreExecutionContext, ModelPart, ProviderEvent, ProviderStep, RunEnvelope, ToolDefinition } from "./contracts.js";
import { providerDigest, ResearchProviderError, TOOL_CALL_RECEIPTS } from "./provider-model.js";
import { researchStepOutputTokens } from "./run-executor.js";
import { parseBoundedToolObject } from "./tool-input.js";
import { advertisedResearchTools, ResearchReadPaused, SCOPED_TOOLS_INSTRUCTION_ID, type RegisteredResearchTool, type ResearchToolRegistry } from "./tool-registry.js";

export const INVESTIGATE = "investigate_sources";
/** Questions worked on at the same time. A model on this computer shares one graphics card and a hosted Core serves many accounts. */
export const investigationLanes = (shared: boolean) => shared ? 3 : MAX_INVESTIGATION_QUESTIONS;
const MAX_OUTPUT_BYTES = 262_144;
const reads = new Set(["global_hybrid_search", "list_project_sources", "list_deep_research_runs", "read_indexed_pages",
  "read_current_page", "read_current_selection", "search_indexed_passages"]);
export function investigationReads(tools: readonly ToolDefinition[], envelope: RunEnvelope) {
  const { navigation } = envelope.workspace;
  return tools.filter(tool => {
    if (tool.effect !== "read" || !reads.has(tool.name)) return false;
    if (tool.name === "list_project_sources") return !!(navigation.projectId || navigation.collectionId || navigation.researchProjectId || envelope.scope.kind === "project");
    if (tool.name === "list_deep_research_runs") return !!navigation.savedSearchId;
    return true;
  });
}
export const investigationPrefix = (callId: string) => `investigate-${providerDigest(callId).slice(0, 24)}-`;
const schema = { type: "object", required: ["questions"], additionalProperties: false, properties: {
  questions: { type: "array", minItems: 1, maxItems: MAX_INVESTIGATION_QUESTIONS, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 2000 } },
} };
type Calls = { callId: string; name: string; digest: string }[];
type Tools = Pick<ResearchToolRegistry, "registry" | "execute" | "resolveToolResult">;
type Inference = (step: ProviderStep, branch: number) => AsyncIterable<ProviderEvent>;
type Assignment = { evidence: string[]; question: string; answer: string; calls: Calls; status: "reported" | "incomplete"; problem?: string };
export type InvestigationResult = { reports: Assignment[]; mode?: "parallel"|"serial" };

/** Requests of one group that may be under way together. Fewer follow once the service asks for a slower pace or the amount left covers fewer. */
export class RequestLanes {
  private active = 0;
  private readonly waiting = new Set<() => void>();
  constructor(private open: number) {}
  async enter(signal: AbortSignal): Promise<() => void> {
    while (this.active >= this.open) {
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const stop = () => { this.waiting.delete(wake); reject(signal.reason); };
        const wake = () => { signal.removeEventListener("abort", stop); resolve(); };
        this.waiting.add(wake);
        signal.addEventListener("abort", stop, { once: true });
      });
    }
    signal.throwIfAborted();
    this.active++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.active--;
      const next = [...this.waiting];
      this.waiting.clear();
      for (const wake of next) wake();
    };
  }
  /** False for the only request under way: there is no other to wait for. */
  narrow(): boolean {
    if (this.active < 2) return false;
    this.open = Math.max(1, Math.floor(Math.min(this.open, this.active) / 2));
    return true;
  }
}

export function investigationTool(getTools: () => Tools, run: (context: CoreExecutionContext, questions: string[]) =>
  Promise<{value: InvestigationResult; receiptIds: string[]}>): RegisteredResearchTool {
  return {
    definition: { name: INVESTIGATE, version: "investigate_v1", effect: "read", replay: "reauthorize_read",
      description: "Delegate research to independent assistants in parallel. This is the only way to commission independent work. Send one self-contained question per assistant in a single call, up to eight together. Each has access to the same selected search and authorized originals.",
      inputSchema: schema, outputSchema: { type: "object", required: ["reports"] },
      requiredPermissions: ["workspace:read"], timeoutMs: 120000, maxOutputBytes: MAX_OUTPUT_BYTES },
    parse(input) {
      const parsed = parseBoundedToolObject(input, schema) as {questions: string[]};
      const questions = parsed.questions.map(q => q.trim());
      if (questions.includes("") || new Set(questions).size !== questions.length) throw new ResearchProviderError("invalid_input");
      return { questions };
    },
    async execute(context, input) {
      const result = await run(context, (input as {questions: string[]}).questions);
      return { ok: true, ...result, operationReceiptId: null };
    },
    async revalidate(context, _input, result) {
      if (!result.ok) return;
      const tools = getTools();
      for (const report of (result.value as InvestigationResult).reports) for (const call of report.calls) {
        if (!reads.has(call.name)) throw new ResearchProviderError("tool_not_allowed");
        const saved = await tools.resolveToolResult(context, {callId: call.callId, name: call.name});
        if (saved.redacted || providerDigest(saved.result) !== call.digest) throw new ResearchProviderError("source_changed");
      }
    },
  };
}

/** All reports share one size limit. Long ones divide what the short ones leave, and a cut report says so. */
function fitReports(reports: Assignment[]) {
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  let room = MAX_OUTPUT_BYTES - 8_192 - size(reports.map(report => ({...report, answer: ""})));
  for (const [index, report] of [...reports].sort((a, b) => size(a.answer) - size(b.answer)).entries()) {
    const share = Math.max(0, Math.floor(room / (reports.length - index)));
    if (size(report.answer) > share) {
      let end = report.answer.length;
      while (end && size(report.answer.slice(0, end)) > share) end = Math.floor(end * Math.min(0.98, share / size(report.answer.slice(0, end))));
      report.answer = report.answer.slice(0, end).toWellFormed();
      report.status = "incomplete";
    }
    room -= size(report.answer);
  }
}

/** Each question has a separate, read-only transcript. Deterministic step IDs replay the Core
 * ledger after interruption. The enclosing tool owns the only checkpoint in the main dialogue. */
export async function investigate(context: CoreExecutionContext, envelope: RunEnvelope, questions: string[], tools: Tools, infer: Inference,
  lanes = investigationLanes(true), settled?: (finished: number) => void) {
  const available = investigationReads(advertisedResearchTools(tools.registry, envelope, SCOPED_TOOLS_INSTRUCTION_ID), envelope);
  if (!available.length || !questions.length || questions.length > MAX_INVESTIGATION_QUESTIONS) throw new ResearchProviderError("tool_not_allowed");
  const checkBoundary = () => {
    context.signal.throwIfAborted();
    if (context.pauseRequested?.()) throw new ResearchReadPaused();
  };
  const group = investigationPrefix(context.toolCallId);
  const read = async (question: string, index: number, lane: number): Promise<Assignment> => {
    const messages: ProviderStep["messages"] = [{ role: "user", parts: [{kind:"text", text: question}] }];
    const calls: Calls = [];
    const receipts = new Set<string>();
    const progress = new ReadProgress(true);
    for (let i = 1; i < envelope.budget.maxModelSteps; i++) {
      checkBoundary();
      progress.beginStep();
      const stepId = `${group}${index + 1}-${i}`;
      const parts: ModelPart[] = [];
      let answer = "", finish: string | undefined;
      for await (const event of infer({envelope, messages, stepId, systemInstructionId: SCOPED_TOOLS_INSTRUCTION_ID,
        tools: available, continuationId: null, maxOutputTokens: researchStepOutputTokens(envelope.budget)}, lane)) {
        if (event.kind === "error") throw new ResearchProviderError(event.error.code);
        if (event.kind === "tool_call" || event.kind === "reasoning") parts.push(event);
        if (event.kind === "text_delta") answer += event.text;
        if (event.kind === "finish") finish = event.reason;
      }
      if (!finish) throw new ResearchProviderError("outcome_unknown");
      if (finish !== "tool_calls") {
        const complete = receipts.size > 0 && finish === "stop" && !!answer.trim();
        return { question, calls, evidence: [...receipts], status: complete ? "reported" : "incomplete", answer: answer.toWellFormed() };
      }
      messages.push({ role:"assistant", parts });
      for (const call of parts) {
        if (call.kind !== "tool_call") continue;
        checkBoundary();
        if (!available.some(tool => tool.name === call.name)) throw new ResearchProviderError("tool_not_allowed");
        const result = await tools.execute({...context, toolCallId:call.callId}, call.name, call.input);
        if (!result.ok && ["lease_lost","cancelled","outcome_unknown","budget_exhausted"].includes(result.error.code))
          throw new ResearchProviderError(result.error.code);
        calls.push({callId:call.callId, name:call.name, digest:providerDigest(result)});
        if (result.ok) for (const id of result.receiptIds) receipts.add(id);
        progress.observe(call.name, call.input, result, true);
        if (progress.stopped)
          return {question, calls, evidence: [...receipts], status: "incomplete", answer: ""};
        messages.push({role:"tool", parts:[{kind:"tool_result", name:call.name, callId:call.callId, result}]});
      }
    }
    throw new ResearchProviderError("budget_exhausted");
  };
  // One reading that fails leaves the others and the main assistant at work.
  const failed = (error: unknown) => error instanceof ResearchProviderError &&
    ["provider_failure", "invalid_provider_output", "timeout", "outcome_unknown"].includes(error.code) ? error.code : null;
  const reports: Assignment[] = [], stops: unknown[] = [], waiting = [...questions.entries()];
  let finished = 0;
  await Promise.all(Array.from({length: Math.min(lanes, questions.length)}, async (_, lane) => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const [index, question] = next;
      try { checkBoundary(); reports[index] = await read(question, index, lane + 1); }
      catch (reason) {
        const problem = failed(reason);
        // After a pause or a fatal error the waiting questions do not start.
        if (!problem) { stops.push(reason); waiting.length = 0; return; }
        reports[index] = {question, evidence: [], calls: [], status: "incomplete", answer: "", problem};
      }
      settled?.(++finished);
    }
  }));
  context.signal.throwIfAborted();
  // Failure or cancellation takes precedence over a concurrent pause.
  if (stops.length) throw stops.find(reason => !(reason instanceof ResearchReadPaused)) ?? stops[0];
  fitReports(reports);
  const receipts = new Set<string>();
  for (let i = 0; receipts.size < TOOL_CALL_RECEIPTS && reports.some(r => r.evidence.length > i); i++) {
    for (const report of reports) if (report.evidence[i]) receipts.add(report.evidence[i]!);
  }
  // Each underlying read retains its own receipt and is revalidated even if there are too many to inline.
  return {value: {reports,mode: "parallel" as const}, receiptIds: [...receipts].slice(0, TOOL_CALL_RECEIPTS)};
}
