import type { OcrServiceConfig, OcrServicePage, OcrServiceView } from "@academiccloud/compute-contracts";
import { createJsonWriter, type ApiRequest } from "./api-request.ts";

/** `secret`: left out keeps the saved key, null forgets it. */
export interface OcrServiceInput { config: OcrServiceConfig; secret?: string | null }
export interface OcrServiceTrial { service: OcrServiceView; page: OcrServicePage; elapsedMs: number }

/** Recognition services the researcher connects, on the device that reads the pages. */
export interface OcrServicesApi {
  list(signal?: AbortSignal): Promise<{ services: OcrServiceView[]; vaultAvailable: boolean }>;
  create(input: OcrServiceInput): Promise<OcrServiceView>;
  update(id: string, input: OcrServiceInput & { revision: number }): Promise<OcrServiceView>;
  remove(id: string, revision: number): Promise<unknown>;
  /** Reads one built-in sample page, which the service counts like any other page. */
  test(id: string, signal?: AbortSignal): Promise<OcrServiceTrial>;
}

export function createOcrServicesApi(request: ApiRequest): OcrServicesApi {
  const root = "/api/ocr-services", write = createJsonWriter(request, root), at = (id: string) => "/" + encodeURIComponent(id);
  const service = (reply: Promise<{ service: OcrServiceView }>) => reply.then(value => value.service);
  return {
    list: signal => request(root, signal ? { signal } : {}),
    create: input => service(write("", "POST", input)),
    update: (id, input) => service(write(at(id), "PUT", input)),
    remove: (id, revision) => write(at(id) + "/remove", "POST", { revision }),
    test: (id, signal) => write(at(id) + "/test", "POST", {}, signal),
  };
}
