import { createJsonWriter, type ApiRequest } from "./api-request.ts";
import type { HumanApproval, ProposedChange } from "../../backend/src/research-agent/contracts.ts";
import type { ResearchAgentOperations, ResearchOperationReceipt } from "../../backend/src/research-agent/operations.ts";
export type PageRetryExecution = ReturnType<ResearchAgentOperations["listPageRetryExecutions"]>[number];
import type { LocalOcrJob } from "./local-ocr-api.ts";
import type { LocalOcrFrame } from "./local-ocr-frame.ts";

export interface PageRetryApproval {
  proposal: ProposedChange; libraryId: string | null; approvalId: string; approvalState: "pending" | "approved";
  operationKey: string | null; taskId: string; physicalPage: number; deviceId: string;
}
export type PageRetryFrame = Pick<LocalOcrFrame, "imageBase64" | "imageWidth" | "imageHeight" | "rotation">;
export interface AgentOperationsApi {
  list(signal?: AbortSignal): Promise<PageRetryApproval[]>;
  listExecutions(signal?: AbortSignal, cursor?: string): Promise<{ items: PageRetryExecution[]; nextCursor: string | null }>;
  confirm(proposalId: string, digest: string): Promise<HumanApproval>;
  revoke(proposalId: string, digest: string): Promise<void>;
  executePageRetry(proposalId: string, approvalId: string, operationKey: string, frame: PageRetryFrame): Promise<{ receipt: ResearchOperationReceipt; job: LocalOcrJob | null }>;
}
export function createAgentOperationsApi(request: ApiRequest): AgentOperationsApi {
  const root = "/api/research-agent", enc = encodeURIComponent;
  const write = createJsonWriter(request, root);
  return {
    list: signal => request<{ items: PageRetryApproval[] }>(root + "/page-retry-approvals", signal ? { signal } : {}).then(value => value.items),
    listExecutions: (signal, cursor) => request<{ items: PageRetryExecution[]; nextCursor: string | null }>(root + "/page-retry-executions" + (cursor ? `?cursor=${enc(cursor)}` : ""), signal ? { signal } : {}),
    confirm: (id, digest) => write<{ approval: HumanApproval }>(`/proposals/${enc(id)}/confirm`, "POST", { digest }).then(value => value.approval),
    revoke: (id, digest) => write(`/proposals/${enc(id)}/revoke`, "POST", { digest }).then(() => undefined),
    executePageRetry: (id, approvalId, operationKey, frame) => write(`/proposals/${enc(id)}/page-retry`, "POST", { approvalId, operationKey, ...frame }),
  };
}
