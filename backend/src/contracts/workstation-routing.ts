const id = "[A-Za-z0-9_-]{1,128}";
export type DeviceMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

// Only local private research surfaces. Explicit paths keep future Core endpoints, account
// governance, shared holdings, credentials and paid operations outside the device bridge.
const routes: Record<DeviceMethod, string[]> = {
  GET: [
    "/workspace/resources/:id", "/workspace/resources/:id/progress", "/workspace/highlights", "/workspace/highlights/:id",
    "/workspace/notes", "/workspace/notes/:id", "/workspace/recent", "/workspace/reading",
    "/workspace/collections", "/workspace/collections/:id/items",
    "/projects", "/projects/:id", "/projects/:id/sources", "/projects/:id/evidence", "/projects/:id/evidence/:id/quotation",
    "/manuscripts", "/manuscripts/:id", "/manuscripts/:id/revisions", "/manuscripts/:id/revisions/diff", "/manuscripts/:id/exports",
    "/manuscripts/:id/comments", "/manuscripts/:id/track-changes",
    "/research-projects/:id/memory", "/research-projects/:id/history-graph", "/research-projects/:id/evidence-impact",
    "/reader/page-mappings", "/reader/page-mappings/resolve", "/reader/translations", "/history/changes",
    "/reader/local-ocr/cloud-engines", "/reader/local-ocr/requests/:id", "/reader/local-ocr/results",
    "/reader/local-ocr/results/:id", "/reader/local-ocr/book-progress",
    "/subscriptions", "/subscriptions/items", "/task-center", "/database-directory",
    "/research-sources", "/research-sources/catalog", "/research-sources/shared-manifests", "/research-sources/definitions/:id/export",
    "/research-agent/conversations", "/research-agent/conversations/:id", "/research-agent/conversations/:id/evidence",
    "/research-agent/conversations/:id/turns/:id", "/research-agent/runs/:id", "/research-agent/runs/:id/proposals",
    "/research-agent/models/:id/thinking", "/research-agent/runs/:id/citation", "/research-agent/runs/:id/read-pages", "/research-agent/runs/:id/reasoning", "/research-agent/runs/:id/discussion-page", "/research-agent/runs/:id/shared-task-status", "/research-agent/runs/:id/external-results", "/research-agent/context/source",
    "/research-agent/page-retry-approvals", "/research-agent/page-retry-executions",
    "/ocr-services",
    "/ai-gateway/settings", "/ai-gateway/registry", "/ai-gateway/actions", "/ai-gateway/usage", "/ai-gateway/ask-preferences",
    "/ai-gateway/profiles/:id/observations", "/ai-gateway/presets",
    "/search/semantic/stats", "/scholarly/glossary", "/scholarly/backlinks", "/scholarly/knowledge-graph",
    "/research-projects/:id/citation-network", "/research-projects/:id/recommendations",
    "/scholarly/transcriptions", "/scholarly/transcriptions/:id",
    "/research-projects/:id/arguments", "/research-projects/:id/integrity-check", "/research-projects/:id/digital-publication",
    "/research-agent/skills", "/research-agent/skills/:id/prompt", "/research-agent/mcp-servers",
    "/research-agent/deep-research", "/research-agent/deep-research/:id",
    "/database-directory/capability-matrix",
  ],
  POST: [
    "/task-center/checkpoints", "/task-center/checkpoints/:id/control",
    "/manuscripts/:id/bibliography", "/workspace/notes", "/workspace/highlights", "/workspace/collections",
    "/projects", "/projects/:id/sources", "/projects/:id/evidence", "/projects/:id/manuscripts", "/projects/:id/manuscripts/import-docx",
    "/manuscripts/:id/comments", "/manuscripts/:id/track-changes", "/manuscripts/:id/revisions/:id/restore",
    "/research-projects/:id/memory", "/research-projects/:id/history-entities", "/research-projects/:id/history-relations",
    "/research-projects/:id/timeline-events", "/history/align-parallel", "/history/text-transmission", "/history/changes/:id/undo",
    "/search/global", "/search/semantic/rebuild", "/research/bibliography/import", "/research/browser-capture",
    "/reader/page-mappings", "/reader/translations",
    "/reader/local-ocr/requests", "/reader/local-ocr/requests/:id/cancel",
    "/research-sources/federated-search", "/research-sources/web/read", "/research-sources/public-web/search",
    "/research-sources/definitions", "/research-sources/definitions/:id/archive", "/research-sources/definitions/:id/restore",
    "/research-sources/accounts", "/research-sources/accounts/:id/credential/revoke", "/research-sources/accounts/:id/archive",
    "/research-sources/accounts/:id/restore", "/research-sources/accounts/:id/test", "/research-sources/search",
    "/research-sources/catalog/:id/activate",
    "/scholarly/glossary", "/scholarly/links", "/scholarly/citation-edges",
    "/scholarly/transcriptions", "/scholarly/transcriptions/import-tei", "/scholarly/corpus/search",
    "/research-projects/:id/arguments", "/research-projects/:id/deliverable-bundle",
    "/research-agent/skills", "/research-agent/mcp-servers", "/research-agent/mcp-servers/:id/discover", "/research-agent/mcp-servers/:id/call",
    "/research-agent/deep-research", "/research-agent/deep-research/:id/control",
    "/subscriptions", "/subscriptions/:id/check", "/subscriptions/items/:id/triage", "/research-agent/conversations", "/research-agent/runs/:id/cancel", "/research-agent/runs/:id/pause",
    "/research-agent/proposals/:id/page-retry", "/research-agent/proposals/:id/revoke", "/research-agent/proposals/:id/confirm", "/research-agent/conversations/:id/attachment-parts", "/research-agent/conversations/:id/turns", "/research-agent/runs/:id/resume",
    "/ocr-services", "/ocr-services/:id/remove", "/ocr-services/:id/test",
    "/ai-gateway/providers", "/ai-gateway/providers/:id/discover", "/ai-gateway/providers/:id/models", "/ai-gateway/providers/:id/models/import",
    "/ai-gateway/providers/:id/credential/revoke", "/ai-gateway/providers/:id/archive", "/ai-gateway/providers/:id/restore",
    "/ai-gateway/models/:id/archive", "/ai-gateway/models/:id/restore", "/ai-gateway/models/:id/check-local",
    "/ai-gateway/profiles/:id/execution-approval/revoke", "/ai-gateway/profiles/:id/probe-consents", "/ai-gateway/profiles/:id/probes",
    "/ai-gateway/presets", "/ai-gateway/presets/:id/archive", "/ai-gateway/presets/:id/restore",
  ],
  PUT: ["/workspace/resources/:id/progress", "/workspace/resources/:id/reading", "/workspace/collections/:id/items/:id", "/ocr-services/:id", "/ai-gateway/providers/:id", "/ai-gateway/providers/:id/credential", "/ai-gateway/models/:id", "/ai-gateway/default-model",
    "/ai-gateway/ask-preferences", "/ai-gateway/roles/:id", "/ai-gateway/profiles/:id/execution-approval", "/ai-gateway/presets/:id",
    "/research-sources/definitions/:id", "/research-sources/accounts/:id", "/research-sources/accounts/:id/credential"],
  PATCH: ["/workspace/notes/:id", "/workspace/highlights/:id", "/workspace/collections/:id", "/projects/:id", "/evidence/:id", "/manuscripts/:id", "/manuscripts/:id/comments/:id", "/manuscripts/:id/track-changes/:id",
    "/research-projects/:id/memory/:id", "/research-projects/:id/evidence/:id/stance", "/reader/translations/:id", "/reader/local-ocr/results/:id", "/subscriptions/:id/active",
    "/scholarly/glossary/:id", "/scholarly/transcriptions/:id", "/research-projects/:id/arguments/:id"],
  DELETE: ["/projects/:id/sources/:id", "/research-projects/:id/memory/:id",
    "/scholarly/glossary/:id", "/scholarly/links/:id", "/scholarly/transcriptions/:id", "/research-projects/:id/arguments/:id",
    "/research-agent/skills/:id", "/research-agent/mcp-servers/:id"],
};
const allowed = new Map(Object.entries(routes).map(([method, paths]) => {
  const alternatives = paths.map(path => path.replaceAll(":id", id)).join("|");
  return [method, new RegExp("^/api(?:" + alternatives + ")$", "u")] as const;
}));

export function permitsDeviceRoute(method: string, pathname: string): boolean {
  return allowed.get(method)?.test(pathname) ?? false;
}

// An unknown operation in a private device namespace stays on the device.
const mixedDomains = new Set(["reader", "research", "workspace", "libraries"]);
const localDomains = new Set(Object.values(routes).flat().map(route => route.split("/")[1]!).filter(domain => !mixedDomains.has(domain)));
localDomains.add("device-library");
const privateWorkspace = /^\/api\/workspace\/(?:reading|resources\/[A-Za-z0-9_-]{1,128}\/(?:progress|reading)|(?:notes|highlights)(?:\/[A-Za-z0-9_-]{1,128})?)$/u;
const libraryText = /^\/api\/libraries\/[A-Za-z0-9_-]{1,128}\/text-search$/u;
const libraryCitation = /^\/api\/libraries\/[A-Za-z0-9_-]{1,128}\/holdings\/[A-Za-z0-9_-]{1,128}\/citation$/u;

export function workstationPlacement(method: string, pathname: string): "device" | "shared" | "cloud" {
  const [, api, domain, section] = pathname.split("/");
  if (api !== "api" || !domain) return "cloud";
  if (domain === "shared-projects" || domain === "shared-manuscripts" || domain === "member-discussions") return "shared";
  if (localDomains.has(domain)) return "device";
  if (method === "GET" && pathname === "/api/workspace/recent") return "cloud"; // A disconnected client can query verified device history.
  if (domain === "reader" && section === "local-ocr") return "cloud"; // Transport resolves the OCR store.
  if (permitsDeviceRoute(method, pathname)) return "device";
  if (domain === "workspace" && (section === "collections" || privateWorkspace.test(pathname))) return "device";
  if (domain === "research" && (pathname === "/api/research/bibliography/import" || pathname === "/api/research/browser-capture")) return "device";
  if (domain === "reader" && (section === "translations" || section === "page-mappings")) return "device";
  if (method === "GET" && libraryText.test(pathname)) return "device";
  if (method === "POST" && libraryCitation.test(pathname)) return "device";
  return "cloud";
}
