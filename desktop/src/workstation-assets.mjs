import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";

const types = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
  ".mjs": "text/javascript", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".ico": "image/x-icon", ".wasm": "application/wasm", ".woff": "font/woff", ".woff2": "font/woff2",
  ".ttf": "font/ttf", ".otf": "font/otf", ".txt": "text/plain; charset=utf-8", ".zip": "application/zip" };

const unsafeMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const catalogBridgePrefix = "/workstation/_catalog-bridge/";
const catalogBridgeOrigin = "http://127.0.0.1:43117/v1/catalog/";
const catalogBridgeHeader = "x-academiccloud-catalog-bridge";

async function forwardCatalogBridge(request, url, origin, fetchImpl) {
  const operation = url.pathname.slice(catalogBridgePrefix.length);
  const exporting = operation === "export" && request.method === "POST";
  if (!exporting && !(operation === "status" && request.method === "GET")) return new Response(null, { status: 404 });
  // Electron can omit Fetch Metadata here. The required custom header would force a
  // cross-origin preflight, and this handler serves neither OPTIONS nor CORS headers.
  if (url.search || request.headers.get(catalogBridgeHeader) !== "1" ||
      (request.headers.has("sec-fetch-site") && request.headers.get("sec-fetch-site") !== "same-origin") ||
      (request.headers.has("origin") && request.headers.get("origin") !== origin)) {
    return new Response(null, { status: 403 });
  }
  if (exporting && request.headers.get("content-type") !== "application/json") return new Response(null, { status: 415 });
  const headers = { origin, [catalogBridgeHeader]: "1" };
  try {
    const upstream = await fetchImpl(catalogBridgeOrigin + operation, {
      method: request.method, redirect: "error", signal: request.signal,
      headers: exporting ? { ...headers, "content-type": "application/json" } : headers,
      ...(exporting && { body: request.body, duplex: "half" }),
    });
    const responseHeaders = new Headers({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
    for (const name of ["content-length", "x-academiccloud-filename", "x-academiccloud-failed-resources"]) {
      const value = upstream.headers.get(name);
      if (value !== null) responseHeaders.set(name, value);
    }
    const zip = exporting && upstream.ok && upstream.headers.get("content-type") === "application/zip";
    responseHeaders.set("content-type", zip ? "application/zip" : "application/json");
    responseHeaders.set("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  } catch {
    return Response.json({ status: "failed", code: "unavailable" }, { status: 503 });
  }
}

export function forwardDesktopRequest(origin, request, fetchImpl) {
  const url = new URL(request.url);
  const sameOriginApi = url.origin === origin && (url.pathname === "/api" || url.pathname.startsWith("/api/"));
  if (sameOriginApi && unsafeMethods.has(request.method.toUpperCase())) {
    const site = request.headers.get("sec-fetch-site");
    if (site !== "cross-site") {
      const headers = new Headers(request.headers);
      // Electron's protocol.handle -> session.fetch drops Origin on forwarded Request objects.
      // Restore the verified desktop origin only for same-origin non-cross-site API writes.
      if (!headers.has("origin")) headers.set("origin", origin);
      return fetchImpl(request, { bypassCustomProtocolHandlers: true, headers });
    }
  }
  return fetchImpl(request, { bypassCustomProtocolHandlers: true });
}

// Keep the installed renderer and cloud account at the same Chromium origin. Session cookies,
// redirects, uploads and Range requests outside the renderer namespace use Chromium's transport.
export function workstationAssetHandler(root, origin, forward, fetchBridge = fetch) {
  const headers = {
    "x-content-type-options": "nosniff", "cache-control": "no-store",
    "content-security-policy": "default-src 'self'; script-src " + origin + "/workstation/ 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https:; font-src 'self' data: blob:; connect-src 'self' https:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  };
  return async request => {
    const url = new URL(request.url);
    if (url.origin !== origin || !url.pathname.startsWith("/workstation/")) return forward(request);
    if (url.pathname.startsWith(catalogBridgePrefix)) return forwardCatalogBridge(request, url, origin, fetchBridge);
    if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
    let file = url.pathname.slice("/workstation/".length);
    if (!file || file === "research") file = "index.html";
    // Installed bundle paths only. Queries are never interpreted as file names.
    if (!file.split("/").every(part => /^[a-zA-Z0-9_@-][a-zA-Z0-9_.@-]*$/u.test(part)
      && !part.endsWith(".") && !/^(CON|NUL|PRN|AUX|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(part))) {
      return new Response(null, { status: 404 });
    }
    try {
      const bytes = await readFile(join(root, file));
      return new Response(request.method === "HEAD" ? null : bytes, { headers: {
        ...headers, "content-type": types[extname(file)] ?? "application/octet-stream", "content-length": String(bytes.length),
      } });
    } catch { return new Response(null, { status: 404 }); }
  };
}
