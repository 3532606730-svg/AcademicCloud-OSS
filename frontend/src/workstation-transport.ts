import type { ReaderProgress, WorkspacePage } from "./workspace-api.ts";
import { workstationPlacement } from "../../backend/src/contracts/workstation-routing.ts";
import type { DeviceCoreBridge } from "./desktop-host.ts";
import { LOCAL_OCR_ROOT, type LocalOcrBookPage, type LocalOcrBookProgress, type LocalOcrResult } from "@academiccloud/compute-contracts";

const errorResponse = (code: string) => Response.json({ error: code },
  { status: code === "not_authorized" ? 403 : code === "device_core_busy" ? 429 : 503 });

type OcrRead = Partial<LocalOcrBookProgress> & { items?: LocalOcrResult[] };

function localPageWins(local: LocalOcrBookPage, remote: LocalOcrBookPage): boolean {
  if (local.resultId === remote.resultId && local.revision !== remote.revision) return local.revision > remote.revision;
  return (local.createdAt ?? "") >= (remote.createdAt ?? "");
}

function deviceHttpResponse({ statusCode, body }: { statusCode: number; body: unknown }, shared = false): Response {
  return statusCode === 204 || statusCode === 304
    ? new Response(null, { status: statusCode })
    : Response.json(body, { status: statusCode, ...(shared && { headers: { "cache-control": "private, no-store" } }) });
}

export function workstationTransport(device: Pick<DeviceCoreBridge, "request" | "session" | "accountAction" | "cancelSearch">, cloud: typeof fetch, origin: string): typeof fetch {
  async function callDevice(method: string, path: string, body: unknown, shared: boolean, headers: Headers, signal?: AbortSignal) {
    const request = { method, path, ...(shared && { expectedAccountId: headers.get("x-ac-workspace-account") ?? "" }),
      ...(body === undefined ? {} : { body }) };
    const id = signal && device.cancelSearch && method === "POST" && path === "/api/search/global" ? crypto.randomUUID() : undefined;
    const cancel = () => { if (id) void device.cancelSearch?.(id).catch(() => {}); };
    if (id) signal?.addEventListener("abort", cancel, { once: true });
    try {
      const reply = await (id ? device.request(request, id) : device.request(request));
      signal?.throwIfAborted();
      return reply.ok ? deviceHttpResponse(reply.value, shared) : errorResponse(reply.code);
    } finally {
      if (id) signal?.removeEventListener("abort", cancel);
    }
  }

  return async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input), origin);
    if (url.origin !== origin) return cloud(input, init);
    const [, prefix, domain] = url.pathname.split("/");
    if (prefix !== "api") return cloud(input, init);
    const method = (init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const signal = init.signal ?? (input instanceof Request ? input.signal : undefined);
    signal?.throwIfAborted();
    if (url.pathname === "/api/auth/session" && method === "GET") {
      const reply = await device.session();
      signal?.throwIfAborted();
      if (!reply.ok && reply.code === "not_authorized") return Response.json({ error: "not_authenticated" }, { status: 401 });
      return reply.ok ? Response.json({ account: reply.value.account }) : errorResponse(reply.code);
    }
    if (domain === "auth" && method === "POST" && device.accountAction) {
      const body = init.body ?? (input instanceof Request && input.body ? await input.text() : undefined);
      signal?.throwIfAborted();
      if (body != null && typeof body !== "string") return Response.json({ error: "invalid_request" }, { status: 400 });
      const result = await device.accountAction({ path: url.pathname + url.search, ...(body == null ? {} : { body }) });
      signal?.throwIfAborted();
      return result.status === 204 ? new Response(null, { status: 204 }) : Response.json(result.body, { status: result.status });
    }
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    const pathWithQuery = url.pathname + url.search;

    if (method === "GET" && url.pathname === "/api/workspace/recent") {
      // Reading positions are saved on the device before sync. Each store owns its own cursor.
      const cursor = url.searchParams.get("beforeId");
      const pair = cursor?.match(/^recent:([A-Za-z0-9_-]{0,128}):([A-Za-z0-9_-]{0,128})$/u);
      const pathFor = (id: string | undefined) => {
        const query = new URLSearchParams(url.search);
        if (id) query.set("beforeId", id);
        else query.delete("beforeId");
        return url.pathname + (query.size ? "?" + query : "");
      };
      const localPath = pair ? pathFor(pair[2]) : pathWithQuery;
      let remote: Response;
      try {
        remote = await cloud(pair ? pathFor(pair[1]) : input, init);
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof TypeError)) throw error;
        return callDevice(method, localPath, undefined, false, headers, signal);
      }
      if (!remote.ok || (cursor && !pair)) return remote;
      const cloudPage = await remote.clone().json() as WorkspacePage<ReaderProgress>;
      signal?.throwIfAborted();
      if (pair && !pair[2]) return remote;
      const local = await callDevice(method, localPath, undefined, false, headers, signal);
      if (!local.ok) return local.status === 403 || pair ? local : remote;
      const devicePage = await local.json() as WorkspacePage<ReaderProgress>;
      signal?.throwIfAborted();
      if (!Array.isArray(devicePage.items) || !Array.isArray(devicePage.resources) ||
        !Array.isArray(cloudPage.items) || !Array.isArray(cloudPage.resources) ||
        (!devicePage.items.length && !devicePage.nextBeforeId && !pair)) return remote;
      const pages = pair && !pair[1] ? [devicePage] : [cloudPage, devicePage];
      const records = new Map<string, ReaderProgress>();
      const resources = new Map<string, WorkspacePage<ReaderProgress>["resources"][number]>();
      for (const page of pages) {
        const editions = new Map(page.resources.map(item => [item.resourceId, item]));
        for (const item of page.items) {
          const resource = editions.get(item.resourceId);
          if (!resource || resource.sourceId !== item.sourceId) continue;
          const previous = records.get(item.resourceId);
          if (previous && (previous.sourceId !== item.sourceId || previous.updatedAt > item.updatedAt)) continue;
          records.set(item.resourceId, item);
          resources.set(item.resourceId, resource);
        }
      }
      const items = [...records.values()].sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
      const cloudNext = pages.length === 2 ? cloudPage.nextBeforeId : null;
      const localNext = devicePage.nextBeforeId;
      return Response.json({items, resources:[...resources.values()],
        nextBeforeId:localNext ? "recent:" + (cloudNext ?? "") + ":" + localNext : cloudNext});
    }

    if (url.pathname === `${LOCAL_OCR_ROOT}/cloud-engines` && method === "GET") {
      return callDevice("GET", pathWithQuery, undefined, false, headers, signal);
    }
    if (url.pathname === `${LOCAL_OCR_ROOT}/requests` && method === "POST") {
      const raw = init.body ?? (input instanceof Request && input.body ? await input.clone().text() : undefined);
      if (typeof raw !== "string") return Response.json({ error: "invalid_request" }, { status: 400 });
      let body;
      try { body = JSON.parse(raw); } catch { return Response.json({ error: "invalid_request" }, { status: 400 }); }
      signal?.throwIfAborted();
      if (typeof body?.deviceId !== "string") return Response.json({error:"invalid_request"}, {status:400});
      return body.deviceId.startsWith("cloud-ds-")
        ? callDevice(method, pathWithQuery, body, false, headers, signal)
        : cloud(input, init);
    }

    const ocrItem = /^\/api\/reader\/local-ocr\/(requests|results)\/[A-Za-z0-9_-]{1,128}(?:\/cancel)?$/u.test(url.pathname);
    if (ocrItem && (method === "GET" || method === "POST" || method === "PATCH")) {
      // Locate the item by reading it. A correction must reach only the store that owns the result.
      const lookup = url.pathname.replace(/\/cancel$/u, "") + url.search;
      const local = await callDevice("GET", lookup, undefined, false, headers, signal);
      if (local.status === 404) {
        if (method !== "GET") {
          const owner = await cloud(new URL(lookup, origin), { method: "GET", headers, credentials: "include", ...(signal && { signal }) });
          signal?.throwIfAborted();
          if (!owner.ok) return owner;
        }
        return cloud(input, init);
      }
      if (method === "GET" || !local.ok) return local;
      const raw = init.body ?? (input instanceof Request && input.body ? await input.clone().text() : undefined);
      let body;
      try { body = typeof raw === "string" ? JSON.parse(raw) : undefined; }
      catch { return Response.json({ error: "invalid_request" }, { status: 400 }); }
      signal?.throwIfAborted();
      return callDevice(method, pathWithQuery, body, false, headers, signal);
    }
    const results = url.pathname === `${LOCAL_OCR_ROOT}/results`;
    if (method === "GET" && (results || url.pathname === `${LOCAL_OCR_ROOT}/book-progress`)) {
      const [local, remote] = await Promise.all([
        device.request({ method: "GET", path: pathWithQuery }).catch(() => null),
        cloud(input, init).catch(() => null),
      ]);
      signal?.throwIfAborted();
      const localBody = local?.ok && local.value.statusCode === 200 ? local.value.body as OcrRead | null : null;
      const cloudBody = remote?.ok ? await remote.clone().json().catch(() => null) as OcrRead | null : null;
      signal?.throwIfAborted();
      if (results) {
        const localItems = Array.isArray(localBody?.items) ? localBody.items : null;
        const cloudItems = Array.isArray(cloudBody?.items) ? cloudBody.items : null;
        if (localItems || cloudItems) {
          const byId = new Map((cloudItems ?? []).map(item => [item.id, item]));
          for (const item of localItems ?? []) byId.set(item.id, item);
          return Response.json({ items: [...byId.values()].sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "")) });
        }
        if (!remote && local?.ok) return deviceHttpResponse(local.value);
      } else if (Array.isArray(localBody?.pages) && Array.isArray(cloudBody?.pages)) {
        const byPage = new Map(cloudBody.pages.map(page => [page.physicalPage, page]));
        for (const page of localBody.pages) {
          const previous = byPage.get(page.physicalPage);
          if (!previous || localPageWins(page, previous)) byPage.set(page.physicalPage, page);
        }
        return Response.json({ ...cloudBody, deviceQuota: localBody.quota, activeJob: localBody.activeJob ?? cloudBody.activeJob,
          accountBusy: Boolean(localBody.accountBusy || cloudBody.accountBusy), pages: [...byPage.values()].sort((a, b) => a.physicalPage - b.physicalPage) });
      } else if (!remote?.ok && localBody) {
        return Response.json(localBody);
      }
      return remote ?? errorResponse(local && !local.ok ? local.code : "device_core_unavailable");
    }

    const placement = workstationPlacement(method, url.pathname);
    if (placement === "cloud") return cloud(input, init);
    let body: unknown;
    const raw = init.body ?? (input instanceof Request && input.body ? await input.text() : undefined);
    if (raw !== undefined && raw !== null) {
      if (typeof raw !== "string") return Response.json({ error: "device_operation_unavailable" }, { status: 415 });
      try { body = JSON.parse(raw); }
      catch { return Response.json({ error: "invalid_request" }, { status: 400 }); }
    }
    signal?.throwIfAborted();
    return callDevice(method, pathWithQuery, body, placement === "shared", headers, signal);
  };
}
