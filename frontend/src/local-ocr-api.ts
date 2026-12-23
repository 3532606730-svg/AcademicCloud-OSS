import { createJsonWriter, type ApiRequest } from "./api-request.ts";
import { createOcrServicesApi, type OcrServicesApi } from "./ocr-services-api.ts";
import { LOCAL_OCR_ROOT, type OcrReviewCheck, type LocalOcrBookJob, type LocalOcrBookStartInput, type LocalOcrBookProgress, type LocalOcrDevice, type LocalOcrJob, type LocalOcrPairing, type LocalOcrRequestInput, type LocalOcrResult } from "@academiccloud/compute-contracts";

import type { DesktopOcrRetention, DesktopRetentionInput } from "../../backend/src/local-ocr/desktop-retention.ts";

export type DesktopRetentionRequest = ReturnType<DesktopOcrRetention["own"]>;
export interface OcrDelegation {
  enabled: boolean; autoApprove: boolean; profileId: string; modelId: string; maxChanges: number; maxCalls: number; budgetMicros: number; revision: number;
}
export interface OcrReview {
  approved: boolean; autoApprove?: boolean; reason: string; model: string; risks: string[];
  verified?: OcrReviewCheck[];
  verdict?: "match" | "mismatch" | "uncertain";
  grant?: Pick<OcrDelegation,"maxChanges"|"maxCalls"|"budgetMicros"> & { startedAt:string };
}
export interface OcrContribution extends LocalOcrPage {
  id: string; libraryId: string; text: string; contributor: string; version: number;
  state: "pending" | "approved" | "rejected" | "revoked" | "withdrawn";
  displayName?:string; expectedCurrent?:string|null; restoredFrom?:string;
  aiReview?: OcrReview; reviewReserved?: boolean;
  current: boolean; createdAt: string; reviewedAt: string | null; digest: string;
}
export type OcrDecision = "approve" | "reject" | "revoke" | "withdraw" | "restore";
export interface OcrContributionsApi {
  delegation?(id: string, signal?: AbortSignal): Promise<OcrDelegation & {usedCalls:number}>;
  saveDelegation?(id: string, policy: OcrDelegation): Promise<OcrDelegation & {usedCalls:number}>;
  submit(input: LocalOcrPage & { clientRequestId: string; text: string; consent: true }): Promise<OcrContribution>;
  list(view: "review" | "pending" | "mine" | "history", page?: LocalOcrPage, after?: string, signal?: AbortSignal):
    Promise<{items: OcrContribution[]; nextAfter: string | null}>;
  decide(item: OcrContribution, decision: OcrDecision): Promise<OcrContribution>;
}
export type DesktopRetainedPage = NonNullable<ReturnType<DesktopOcrRetention["readPage"]>>;
export interface DesktopRetentionApi {
  requests(source: Pick<LocalOcrPage, "resourceId" | "sourceId">, after?: string, signal?: AbortSignal):
    Promise<{ items: DesktopRetentionRequest[]; nextAfter: string | null }>;
  submit(input: DesktopRetentionInput): Promise<DesktopRetentionRequest>;
  withdraw(id: string): Promise<DesktopRetentionRequest>;
  confirm(id: string): Promise<DesktopRetentionRequest>;
  page(page: LocalOcrPage, signal?: AbortSignal): Promise<DesktopRetainedPage | null>;
}

export type { LocalOcrBookJob, LocalOcrBookStartInput, LocalOcrBookProgress, LocalOcrDevice, LocalOcrJob, LocalOcrResult } from "@academiccloud/compute-contracts";
export type CloudOcrPurpose = "rich_layout_recognition" | "text_recognition";
export interface CloudOcrEngineOption {
  id: string;
  deviceId: string;
  providerId: string;
  providerName: string;
  engineId: "deepseek_ocr";
  purposes: CloudOcrPurpose[];
  defaultPurpose: CloudOcrPurpose;
  estimatedCostCnyPer1000Pages: number;
  endpointOrigin: string;
}
export interface CloudOcrProviderBinding {
  providerId: string; providerRevision: number; credentialRevision: number; endpointOrigin: string;
}
export interface CloudOcrResumeEstimate {
  eligible: boolean; ineligibleReason: string | null;
  selectedEngine: CloudOcrEngineOption | null; providerBinding: CloudOcrProviderBinding | null;
  purpose: CloudOcrPurpose; pagesToBill: number | null;
  estimatedCostCny: number | null; estimatedCostUsd: number | null;
}
export interface CloudOcrResumeConsent { consentConfirmed: boolean; providerBinding: CloudOcrProviderBinding }
export type LocalOcrSubmitInput = LocalOcrRequestInput & {
  purpose?: CloudOcrPurpose;
  consentConfirmed?: boolean;
};

export interface LocalOcrPage { resourceId: string; sourceId: string; physicalPage: number }
export interface LocalOcrBook { resourceId: string; sourceId: string; pageCount: number }
export interface LocalOcrApi {
  /** Online services the account connected itself. */
  services?: OcrServicesApi;
  desktopRetention?: DesktopRetentionApi;
  contributions?: OcrContributionsApi;
  devices(signal?: AbortSignal): Promise<LocalOcrDevice[]>;
  cloudEngines?(signal?: AbortSignal): Promise<CloudOcrEngineOption[]>;
  pairing(label: string): Promise<LocalOcrPairing>;
  revoke(id: string): Promise<LocalOcrDevice>;
  create(input: LocalOcrSubmitInput): Promise<LocalOcrJob>;
  status(id: string, signal?: AbortSignal): Promise<LocalOcrJob>;
  cancel(id: string): Promise<LocalOcrJob>;
  results(page: LocalOcrPage, signal?: AbortSignal): Promise<LocalOcrResult[]>;
  result(id: string, signal?: AbortSignal): Promise<LocalOcrResult>;
  correct(id: string, revision: number, correctedText: string): Promise<LocalOcrResult>;
  books(book: LocalOcrBook, signal?: AbortSignal): Promise<LocalOcrBookJob[]>;
  createBook(input: LocalOcrBookStartInput): Promise<LocalOcrBookJob>;
  bookJob(id: string, signal?: AbortSignal): Promise<LocalOcrBookJob>;
  pauseBook(id: string): Promise<LocalOcrBookJob>;
  estimateCloudBookResume?(id: string, deviceId: string, signal?: AbortSignal): Promise<CloudOcrResumeEstimate>;
  resumeBook(id: string, deviceId: string, consent?: CloudOcrResumeConsent): Promise<LocalOcrBookJob>;
  cancelBook(id: string): Promise<LocalOcrBookJob>;
  bookProgress(book: LocalOcrBook, signal?: AbortSignal): Promise<LocalOcrBookProgress>;
  bookExportUrl(book: LocalOcrBook, format: "txt" | "jsonl"): string;
}

export function createLocalOcrApi(request: ApiRequest): LocalOcrApi {
  const enc = encodeURIComponent;
  const get = <T>(path: string, signal?: AbortSignal) => request<T>(LOCAL_OCR_ROOT + path, signal ? { signal } : {});
  const write = createJsonWriter(request, LOCAL_OCR_ROOT);
  const bookQuery = (book: LocalOcrBook) => new URLSearchParams({ resourceId: book.resourceId, sourceId: book.sourceId, pageCount: String(book.pageCount) });
  const sourceQuery = (source: Pick<LocalOcrPage, "resourceId" | "sourceId">) =>
    new URLSearchParams({ resourceId: source.resourceId, sourceId: source.sourceId });
  return {
    services: createOcrServicesApi(request),
    contributions: {
      delegation: (id, signal) => get(`/contributions/${enc(id)}/delegation`, signal),
      saveDelegation: (id, policy) => write(`/contributions/${enc(id)}/delegation`, "POST", policy),
      submit: input => write("/contributions", "POST", input),
      list(view, page, after, signal) {
        const query = new URLSearchParams({view});
        if (page) {
          query.set("resourceId", page.resourceId);
          query.set("sourceId", page.sourceId);
          query.set("physicalPage", String(page.physicalPage));
        }
        if (after) query.set("after", after);
        return get(`/contributions?${query}`, signal);
      },
      decide: ({id, sourceId, physicalPage, digest, expectedCurrent}, decision) =>
        write(`/contributions/${enc(id)}/decision`, "POST", {decision, sourceId, physicalPage, digest, compared: decision === "approve" || decision === "restore", ...(decision === "restore" && {expectedCurrent})}),
    },
    desktopRetention: {
      requests(source, after, signal) {
        const query = sourceQuery(source);
        if (after) query.set("after", after);
        return get(`/retention/requests?${query}`, signal);
      },
      submit: (input) => write("/retention/requests", "POST", input),
      withdraw: (id) => write(`/retention/requests/${enc(id)}/withdraw`, "POST", {}),
      confirm: id => write(`/retention/requests/${enc(id)}/confirm`, "POST", {consent:true}),
      page(page, signal) {
        const query = sourceQuery(page);
        query.set("physicalPage", String(page.physicalPage));
        return get<{ result: DesktopRetainedPage | null }>(`/retention/page?${query}`, signal).then((r) => r.result);
      },
    },
    devices: (signal) => get<{ devices: LocalOcrDevice[] }>("/devices", signal).then((r) => r.devices),
    cloudEngines: (signal) => get<{ engines: CloudOcrEngineOption[] }>("/cloud-engines", signal).then((r) => r.engines),
    pairing: (label) => write<LocalOcrPairing>("/pairing", "POST", { label }),
    revoke: (id) => write<{ device: LocalOcrDevice }>(`/devices/${enc(id)}/revoke`, "POST", {}).then((r) => r.device),
    create: (input) => write<{ job: LocalOcrJob }>("/requests", "POST", input).then((r) => r.job),
    status: (id, signal) => get<{ job: LocalOcrJob }>(`/requests/${enc(id)}`, signal).then((r) => r.job),
    cancel: (id) => write<{ job: LocalOcrJob }>(`/requests/${enc(id)}/cancel`, "POST", {}).then((r) => r.job),
    results: (page, signal) => get<{ items: LocalOcrResult[] }>(`/results?${new URLSearchParams({ resourceId: page.resourceId, sourceId: page.sourceId, physicalPage: String(page.physicalPage) })}`, signal).then((r) => r.items),
    result: (id, signal) => get<{ result: LocalOcrResult }>(`/results/${enc(id)}`, signal).then((r) => r.result),
    correct: (id, revision, correctedText) => write<{ result: LocalOcrResult }>(`/results/${enc(id)}`, "PATCH", { revision, correctedText }).then((r) => r.result),
    books: (book, signal) => get<{ jobs: LocalOcrBookJob[] }>(`/books?${new URLSearchParams({ resourceId: book.resourceId, sourceId: book.sourceId })}`, signal).then((r) => r.jobs),
    createBook: (input) => write<{ job: LocalOcrBookJob }>("/books", "POST", input).then((r) => r.job),
    bookJob: (id, signal) => get<{ job: LocalOcrBookJob }>(`/books/${enc(id)}`, signal).then((r) => r.job),
    pauseBook: (id) => write<{ job: LocalOcrBookJob }>(`/books/${enc(id)}/pause`, "POST", {}).then((r) => r.job),
    estimateCloudBookResume: (id, deviceId, signal) => get<{ estimate: CloudOcrResumeEstimate }>(`/books/${enc(id)}/cloud-resume-estimate?${new URLSearchParams({ deviceId })}`, signal).then((r) => r.estimate),
    resumeBook: (id, deviceId, consent) => write<{ job: LocalOcrBookJob }>(`/books/${enc(id)}/resume`, "POST", { deviceId, ...consent }).then((r) => r.job),
    cancelBook: (id) => write<{ job: LocalOcrBookJob }>(`/books/${enc(id)}/cancel`, "POST", {}).then((r) => r.job),
    bookProgress: (book, signal) => get<LocalOcrBookProgress>(`/book-progress?${bookQuery(book)}`, signal),
    bookExportUrl: (book, format) => `${LOCAL_OCR_ROOT}/book-export?${bookQuery(book)}&format=${format}`,
  };
}
