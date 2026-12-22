import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";

export const offlinePage = "ac-offline://workstation/offline.html";
const policy = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const mime = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
  ".mjs": "text/javascript", ".wasm": "application/wasm", ".woff2": "font/woff2", ".ttf": "font/ttf", ".txt": "text/plain" };

export function serveOfflineAssets(root, request) {
  const url = new URL(request.url);
  if (request.method !== "GET" || url.protocol !== "ac-offline:" || url.host !== "workstation" || url.username ||
    url.password || url.search || (url.pathname !== "/offline.html" &&
      !/^\/assets\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.[a-z0-9]+$/u.test(url.pathname))) {
    return new Response(null, { status: 404 });
  }
  return readFile(join(root, url.pathname.slice(1))).then(bytes => new Response(bytes, { headers: {
    "content-type": mime[extname(url.pathname)] ?? "application/octet-stream",
    "content-security-policy": policy, "x-content-type-options": "nosniff", "cache-control": "no-store",
  } }), () => new Response(null, { status: 404 }));
}
