/**
 * ADR-070: the production ResearchRunExecutor. Each claimed run executes in the AI SDK tool loop over this Core's own provider, tools,
 * store and approvals (ai-sdk-tool-loop.ts). The `ai` package loads on the first execution, so a process that serves the agent's
 * conversations and decisions but never runs a turn does not pay for it.
 */
import type { AgentRunState } from "../contracts.js";
import type { ResearchAgentPrincipal } from "../store.js";
import type { ResearchAgentOperations } from "../operations.js";
import type { ResearchModelStepRepository } from "../model-step-repository.js";
import type { ResearchProviderService } from "../provider-service.js";
import type { ResearchRunExecutor } from "../run-executor.js";
import type { ResearchAgentStore } from "../store.js";
import { EXTERNAL_ONLY_INSTRUCTION_ID, NO_DOCUMENT_INSTRUCTION_ID, SCOPED_TOOLS_INSTRUCTION_ID, type ResearchToolRegistry } from "../tool-registry.js";
import { isStrictEvidenceScope } from "../contracts.js";

export const AI_SDK_EXECUTOR_ID = "ai-sdk-tool-loop";
export interface ResearchExecutorCore {
  tools: ResearchToolRegistry;
  provider: ResearchProviderService;
  store: ResearchAgentStore;
  operations: ResearchAgentOperations;
  steps?: Pick<ResearchModelStepRepository, "latestError">;
  readResearchDialogue?: (principal: ResearchAgentPrincipal, run: AgentRunState) => Promise<{ history: import("../contracts.js").ProviderStep["messages"] }>;
}

export function createAiSdkExecutor(core: ResearchExecutorCore): ResearchRunExecutor {
  let loop: Promise<typeof import("./ai-sdk-tool-loop.js")> | undefined;
  return {
    id: AI_SDK_EXECUTOR_ID,
    async execute(context, turn, pauseRequested) {
      const { createCoreToolLoopSession } = await (loop ??= import("./ai-sdk-tool-loop.js"));
      const principal = { accountId: context.authenticatedAccountId, authRevision: context.authRevision };
      const run = core.store.load(principal, context.runId);
      const { scope, registryVersion, webEnabled } = run.envelope;
      if (registryVersion !== core.tools.registry.version) throw new Error("Frozen Research Agent tool registry unavailable");
      const history = scope.kind === "shared_page" || scope.kind === "shared_task" || isStrictEvidenceScope(scope) || run.checkpointId
        ? [] : (await core.readResearchDialogue?.(principal, run))?.history ?? turn.history;
      // A resumed run continues from the loop's own Core checkpoint; the question must match it, and the history is then unused.
      const result = await createCoreToolLoopSession({ provider: core.provider, tools: core.tools, store: core.store, operations: core.operations,
        ...(pauseRequested && { pauseRequested }),
        ...(core.steps ? { latestStepError: (accountId, runId) => core.steps!.latestError(accountId, runId) } : {}),
        systemInstructionId: scope.kind === "none" ? (webEnabled ? EXTERNAL_ONLY_INSTRUCTION_ID : NO_DOCUMENT_INSTRUCTION_ID) : SCOPED_TOOLS_INSTRUCTION_ID,
        maxOutputTokens: turn.maxStepOutputTokens }, context).generate({ userText: turn.userText, history });
      return { status: result.status };
    },
  };
}
