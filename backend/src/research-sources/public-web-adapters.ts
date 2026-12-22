import { parseHTML } from "linkedom";
import { ResearchSourceError } from "./model.js";
import {
  ResearchSourceRequestError,
  type SourceAuthHeader,
  type SourceEgressPort,
  type SourceHttpsClient,
  type SourceRequestScope,
} from "./ports.js";
import { parseSourceJson } from "./source-json.js";

const ADAPTER_DEADLINE_MS = 10_000;

export type PublicWebSearchProvider = "auto" | "wikimedia" | "duckduckgo" | "searxng" | "brave" | "tavily" | "serper";

export interface PublicWebProviderConfig {
  readonly searxngBaseUrl?: string;
  readonly searxngBearerToken?: string;
  readonly braveApiKey?: string;
  readonly tavilyApiKey?: string;
  readonly serperApiKey?: string;
}

export interface PublicWebSearchResultItem {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly sourceLabel: string;
  readonly provenanceTier: "public_web";
  readonly readingDepth: "snippet";
}

export interface PublicWebProviderAttempt {
  readonly provider: string;
  readonly status:
    | "ok"
    | "no_results"
    | "blocked_challenge"
    | "not_configured"
    | "auth_failed"
    | "rate_limited"
    | "unavailable"
    | "timeout"
    | "egress_denied"
    | "invalid_response"
    | "cancelled";
  readonly hitCount: number;
  readonly detail?: string;
}

export interface PublicWebAdapterTransport {
  readonly egress: SourceEgressPort;
  readonly client: SourceHttpsClient;
  readonly clock: () => number;
}

export function cleanWebText(value: unknown, max = 500): string | null {
  if (typeof value !== "string") return null;
  const s = value.replace(/<[^>]+>/gu, " ").replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").replace(/\s+/gu, " ").trim().normalize("NFC");
  return s ? s.slice(0, max).trimEnd() : null;
}

export function safePublicResultUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2048 || !/^https?:\/\//iu.test(raw.trim())) return null;
  try {
    const parsed = new URL(raw.trim());
    return !parsed.username && !parsed.password ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function readPublicWebEnvConfig(env: NodeJS.ProcessEnv = process.env): PublicWebProviderConfig {
  const trim = (v?: string) => (v && v.trim() ? v.trim() : undefined);
  const searxngBaseUrl = trim(env.ACADEMICCLOUD_SEARXNG_BASE_URL ?? env.SEARXNG_BASE_URL);
  const searxngBearerToken = trim(env.ACADEMICCLOUD_SEARXNG_BEARER_TOKEN ?? env.SEARXNG_BEARER_TOKEN);
  const braveApiKey = trim(env.ACADEMICCLOUD_BRAVE_API_KEY ?? env.BRAVE_SEARCH_API_KEY);
  const tavilyApiKey = trim(env.ACADEMICCLOUD_TAVILY_API_KEY ?? env.TAVILY_API_KEY);
  const serperApiKey = trim(env.ACADEMICCLOUD_SERPER_API_KEY ?? env.SERPER_API_KEY);
  return {
    ...(searxngBaseUrl ? { searxngBaseUrl } : {}),
    ...(searxngBearerToken ? { searxngBearerToken } : {}),
    ...(braveApiKey ? { braveApiKey } : {}),
    ...(tavilyApiKey ? { tavilyApiKey } : {}),
    ...(serperApiKey ? { serperApiKey } : {}),
  };
}

export async function fetchPublicWebViaEgress(
  transport: PublicWebAdapterTransport,
  accountId: string,
  url: URL,
  responseFormat: "json" | "webpage_html",
  signal: AbortSignal,
  auth: { header: SourceAuthHeader; secret: string | null } = { header: null, secret: null },
  postJsonBody?: string,
): Promise<Buffer> {
  const scope: SourceRequestScope = {
    accountId,
    sourceAccountId: "public_web",
    sourceAccountRevision: 1,
    definitionId: "public_web",
    definitionRevision: 1,
    credentialRevision: auth.header ? 1 : 0,
    origin: url.origin,
    baseUrl: url.origin,
    path: `${url.pathname}${url.search}`,
    authHeader: auth.header,
    responseFormat,
    deadlineAt: transport.clock() + ADAPTER_DEADLINE_MS,
  };
  const target = await transport.egress.approve(scope, signal);
  if (postJsonBody !== undefined) {
    if (!transport.client.postJson) throw new ResearchSourceRequestError("unavailable");
    return transport.client.postJson(target, auth.secret, postJsonBody, signal);
  }
  return transport.client.get(target, auth.secret, signal);
}

export function parseDuckDuckGoLiteHtml(html: string, baseUrl: URL, limit: number): { items: PublicWebSearchResultItem[]; challenge: boolean } {
  const challenge = /anomaly-modal|Unfortunately,\s*bots\s+use\s+DuckDuckGo|challenge-form|verify\s+you\s+are\s+human/iu.test(html);
  const { document } = parseHTML(html);
  const items: PublicWebSearchResultItem[] = [];
  interface LiteNode { querySelector(sel: string): { getAttribute(name: string): string | null; textContent: string | null } | null }
  for (const node of (Array.from(document.querySelectorAll(".result")) as LiteNode[]).slice(0, limit)) {
    const link = node.querySelector("a.result__a");
    const snip = node.querySelector(".result__snippet");
    const rawHref = link?.getAttribute("href") ?? "";
    let resolvedUrl = rawHref;
    try {
      const linkUrl = new URL(rawHref, baseUrl);
      if ((linkUrl.hostname === "duckduckgo.com" || linkUrl.hostname === baseUrl.hostname) && linkUrl.searchParams.has("uddg")) {
        resolvedUrl = linkUrl.searchParams.get("uddg") ?? "";
      }
    } catch {
      continue;
    }
    const title = cleanWebText(link?.textContent, 300);
    const snippet = cleanWebText(snip?.textContent, 600) ?? "";
    if (title && /^https?:\/\//iu.test(resolvedUrl)) {
      items.push({ title, url: resolvedUrl, snippet, sourceLabel: "DuckDuckGo (Public Web)", provenanceTier: "public_web", readingDepth: "snippet" });
    }
  }
  return { items, challenge: challenge && items.length === 0 };
}

export function parseDuckDuckGoInstantJson(payload: unknown, limit: number): PublicWebSearchResultItem[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
  const data = payload as Record<string, unknown>;
  const items: PublicWebSearchResultItem[] = [];
  const absText = cleanWebText(data.AbstractText ?? data.Abstract, 600);
  const absUrl = safePublicResultUrl(data.AbstractURL);
  const heading = cleanWebText(data.Heading, 300);
  if (absText && absUrl && heading) {
    items.push({ title: heading, url: absUrl, snippet: absText, sourceLabel: "DuckDuckGo Instant (Public Web)", provenanceTier: "public_web", readingDepth: "snippet" });
  }
  const collectTopics = (topics: unknown): void => {
    if (!Array.isArray(topics)) return;
    for (const raw of topics) {
      if (items.length >= limit) return;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const t = raw as Record<string, unknown>;
      if (Array.isArray(t.Topics)) { collectTopics(t.Topics); continue; }
      const url = safePublicResultUrl(t.FirstURL);
      const text = cleanWebText(t.Text, 600);
      if (!url || !text || items.some((r) => r.url === url)) continue;
      const title = text.split(" - ")[0]?.slice(0, 200) || text.slice(0, 120);
      items.push({ title, url, snippet: text, sourceLabel: "DuckDuckGo Instant (Public Web)", provenanceTier: "public_web", readingDepth: "snippet" });
    }
  };
  collectTopics(data.RelatedTopics);
  return items.slice(0, limit);
}

export function parseMediaWikiWebResults(payload: unknown, host: string, label: string, limit: number): PublicWebSearchResultItem[] {
  const data = payload as { query?: { search?: Array<{ title?: string; snippet?: string }> } };
  const hits = Array.isArray(data?.query?.search) ? data.query.search : [];
  const items: PublicWebSearchResultItem[] = [];
  for (const hit of hits) {
    if (items.length >= limit) break;
    const title = cleanWebText(hit.title, 300);
    if (!title) continue;
    const url = `https://${host}/wiki/${encodeURIComponent(title.replace(/ /gu, "_"))}`;
    if (items.some((r) => r.url === url)) continue;
    const snippet = cleanWebText(hit.snippet ?? "", 600) ?? "";
    items.push({ title, url, snippet, sourceLabel: label, provenanceTier: "public_web", readingDepth: "snippet" });
  }
  return items;
}

export async function querySearxngAdapter(
  transport: PublicWebAdapterTransport,
  accountId: string,
  query: string,
  limit: number,
  lang: "zh" | "en",
  config: PublicWebProviderConfig,
  signal: AbortSignal,
): Promise<{ items: PublicWebSearchResultItem[]; attempt: PublicWebProviderAttempt }> {
  if (!config.searxngBaseUrl) {
    return { items: [], attempt: { provider: "searxng", status: "not_configured", hitCount: 0, detail: "Configure SEARXNG_BASE_URL (HTTPS) to enable SearXNG." } };
  }
  let base: URL;
  try {
    base = new URL(config.searxngBaseUrl);
    if (base.protocol !== "https:" || base.username || base.password) throw new ResearchSourceError("invalid_input");
  } catch {
    return { items: [], attempt: { provider: "searxng", status: "egress_denied", hitCount: 0, detail: "SearXNG baseUrl must be a valid public HTTPS URL." } };
  }
  const basePath = base.pathname.replace(/\/+$/u, "");
  const searchUrl = new URL(`${base.origin}${basePath}/search?${new URLSearchParams({ q: query, format: "json", language: lang === "zh" ? "zh-CN" : "en" })}`);
  const auth = config.searxngBearerToken ? { header: "authorization-bearer" as const, secret: config.searxngBearerToken } : { header: null, secret: null };
  const buf = await fetchPublicWebViaEgress(transport, accountId, searchUrl, "json", signal, auth);
  const data = parseSourceJson(buf) as { results?: Array<Record<string, unknown>> };
  const rows = Array.isArray(data?.results) ? data.results : [];
  const items: PublicWebSearchResultItem[] = [];
  for (const row of rows) {
    if (items.length >= limit) break;
    const title = cleanWebText(row.title, 300);
    const url = safePublicResultUrl(row.url);
    if (!title || !url || items.some((r) => r.url === url)) continue;
    const engine = cleanWebText(row.engine, 40);
    items.push({ title, url, snippet: cleanWebText(row.content, 600) ?? "", sourceLabel: engine ? `SearXNG (${engine})` : "SearXNG (Public Web)", provenanceTier: "public_web", readingDepth: "snippet" });
  }
  return { items, attempt: { provider: "searxng", status: items.length ? "ok" : "no_results", hitCount: items.length } };
}

export async function queryBraveAdapter(
  transport: PublicWebAdapterTransport,
  accountId: string,
  query: string,
  limit: number,
  lang: "zh" | "en",
  config: PublicWebProviderConfig,
  signal: AbortSignal,
): Promise<{ items: PublicWebSearchResultItem[]; attempt: PublicWebProviderAttempt }> {
  if (!config.braveApiKey) {
    return { items: [], attempt: { provider: "brave", status: "not_configured", hitCount: 0, detail: "Configure BRAVE_SEARCH_API_KEY to enable Brave Search." } };
  }
  const url = new URL(`https://api.search.brave.com/res/v1/web/search?${new URLSearchParams({ q: query, count: String(limit), search_lang: lang === "zh" ? "zh-hans" : "en" })}`);
  const buf = await fetchPublicWebViaEgress(transport, accountId, url, "json", signal, { header: "x-subscription-token", secret: config.braveApiKey });
  const data = parseSourceJson(buf) as { web?: { results?: Array<Record<string, unknown>> } };
  const rows = Array.isArray(data?.web?.results) ? data.web.results : [];
  const items: PublicWebSearchResultItem[] = [];
  for (const row of rows) {
    if (items.length >= limit) break;
    const title = cleanWebText(row.title, 300);
    const link = safePublicResultUrl(row.url);
    if (!title || !link || items.some((r) => r.url === link)) continue;
    items.push({ title, url: link, snippet: cleanWebText(row.description, 600) ?? "", sourceLabel: "Brave Search (Public Web)", provenanceTier: "public_web", readingDepth: "snippet" });
  }
  return { items, attempt: { provider: "brave", status: items.length ? "ok" : "no_results", hitCount: items.length } };
}

export async function queryTavilyAdapter(
  transport: PublicWebAdapterTransport,
  accountId: string,
  query: string,
  limit: number,
  config: PublicWebProviderConfig,
  signal: AbortSignal,
): Promise<{ items: PublicWebSearchResultItem[]; attempt: PublicWebProviderAttempt }> {
  if (!config.tavilyApiKey) {
    return { items: [], attempt: { provider: "tavily", status: "not_configured", hitCount: 0, detail: "Configure TAVILY_API_KEY to enable Tavily Search." } };
  }
  const url = new URL("https://api.tavily.com/search");
  const payload = JSON.stringify({ query, max_results: limit, search_depth: "basic", include_answer: false });
  const buf = await fetchPublicWebViaEgress(transport, accountId, url, "json", signal, { header: "authorization-bearer", secret: config.tavilyApiKey }, payload);
  const data = parseSourceJson(buf) as { results?: Array<Record<string, unknown>> };
  const rows = Array.isArray(data?.results) ? data.results : [];
  const items: PublicWebSearchResultItem[] = [];
  for (const row of rows) {
    if (items.length >= limit) break;
    const title = cleanWebText(row.title, 300);
    const link = safePublicResultUrl(row.url);
    if (!title || !link || items.some((r) => r.url === link)) continue;
    items.push({ title, url: link, snippet: cleanWebText(row.content, 600) ?? "", sourceLabel: "Tavily (Public Web)", provenanceTier: "public_web", readingDepth: "snippet" });
  }
  return { items, attempt: { provider: "tavily", status: items.length ? "ok" : "no_results", hitCount: items.length } };
}

export async function querySerperAdapter(
  transport: PublicWebAdapterTransport,
  accountId: string,
  query: string,
  limit: number,
  lang: "zh" | "en",
  config: PublicWebProviderConfig,
  signal: AbortSignal,
): Promise<{ items: PublicWebSearchResultItem[]; attempt: PublicWebProviderAttempt }> {
  if (!config.serperApiKey) {
    return { items: [], attempt: { provider: "serper", status: "not_configured", hitCount: 0, detail: "Configure SERPER_API_KEY to enable Serper Search." } };
  }
  const url = new URL("https://google.serper.dev/search");
  const payload = JSON.stringify({ q: query, num: limit, hl: lang === "zh" ? "zh-cn" : "en" });
  const buf = await fetchPublicWebViaEgress(transport, accountId, url, "json", signal, { header: "x-api-key", secret: config.serperApiKey }, payload);
  const data = parseSourceJson(buf) as { organic?: Array<Record<string, unknown>> };
  const rows = Array.isArray(data?.organic) ? data.organic : [];
  const items: PublicWebSearchResultItem[] = [];
  for (const row of rows) {
    if (items.length >= limit) break;
    const title = cleanWebText(row.title, 300);
    const link = safePublicResultUrl(row.link);
    if (!title || !link || items.some((r) => r.url === link)) continue;
    items.push({ title, url: link, snippet: cleanWebText(row.snippet, 600) ?? "", sourceLabel: "Serper (Public Web)", provenanceTier: "public_web", readingDepth: "snippet" });
  }
  return { items, attempt: { provider: "serper", status: items.length ? "ok" : "no_results", hitCount: items.length } };
}
