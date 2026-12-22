export type ApiRequest = <T>(path: string, init?: RequestInit) => Promise<T>;

type JsonMethod = "POST" | "PUT" | "PATCH" | "DELETE";

export function jsonRequest(method: JsonMethod, body: unknown, signal?: AbortSignal): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    ...(signal && { signal }),
  };
}

export function createJsonWriter(request: ApiRequest, root = "") {
  return <T>(path: string, method: JsonMethod, body: unknown, signal?: AbortSignal) =>
    request<T>(root + path, jsonRequest(method, body, signal));
}
