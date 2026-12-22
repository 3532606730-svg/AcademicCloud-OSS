import { createHash, randomUUID } from "node:crypto";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { PublicSourceEgress } from "./egress.js";
import { NodeSourceHttpsClient } from "./https-client.js";
import { ResearchSourceError } from "./model.js";
import { PUBLIC_WEBPAGE_TOTAL_MS, ResearchSourceRequestError, type SourceEgressPort, type SourceHttpsClient, type SourceRequestScope } from "./ports.js";
import {
  fetchPublicWebViaEgress,
  parseDuckDuckGoInstantJson,
  parseDuckDuckGoLiteHtml,
  parseMediaWikiWebResults,
  queryBraveAdapter,
  querySearxngAdapter,
  querySerperAdapter,
  queryTavilyAdapter,
  readPublicWebEnvConfig,
  type PublicWebProviderAttempt,
  type PublicWebProviderConfig,
  type PublicWebSearchProvider,
  type PublicWebSearchResultItem,
} from "./public-web-adapters.js";
import { parseSourceJson } from "./source-json.js";

export {
  readPublicWebEnvConfig,
  type PublicWebProviderAttempt,
  type PublicWebProviderConfig,
  type PublicWebSearchProvider,
  type PublicWebSearchResultItem,
} from "./public-web-adapters.js";

/** Characters returned when a caller names no window, and the most that one call returns. */
export const WEBPAGE_WINDOW = 16_000;
export const MAX_WEBPAGE_WINDOW = 32_000;

export interface WebpageScholarlyMetadata {
  readonly title: string | null;
  readonly byline: string | null;
  readonly siteName: string | null;
  readonly authors: readonly string[];
  readonly doi: string | null;
  readonly publishedDate: string | null;
  readonly containerTitle: string | null;
  readonly description: string | null;
  readonly abstract?: string;
  readonly lang: string | null;
}

export interface ParsedPublicWebpage {
  readonly url: string;
  readonly title: string;
  readonly text: string;
  readonly textSha256: string;
  readonly metadata: WebpageScholarlyMetadata;
}

export interface PublicWebSearchInput {
  readonly query: string;
  readonly maxResults?: number;
  readonly language?: "zh" | "en" | "auto";
  readonly provider?: PublicWebSearchProvider;
  readonly includeWikisource?: boolean;
  readonly includeInstantAnswer?: boolean;
}

export interface PublicWebSearchResponse {
  readonly query: string;
  readonly retrievedAt: string;
  readonly provenanceTier: "public_web";
  readonly provider: string;
  readonly status: "ok" | "no_results" | "auth_required" | "auth_failed" | "unavailable" | "timeout" | "egress_denied" | "rate_limited" | "invalid_response" | "cancelled";
  readonly results: readonly PublicWebSearchResultItem[];
  readonly providerAttempts?: readonly PublicWebProviderAttempt[];
}

export interface PublicWebReadResponse {
  readonly readId: string;
  readonly url: string;
  readonly retrievedAt: string;
  readonly provenanceTier: "public_web";
  readonly readingDepth: "webpage_text";
  readonly status: "ok" | "unavailable" | "timeout" | "egress_denied" | "invalid_response" | "rate_limited" | "auth_failed" | "cancelled";
  readonly document: null | {
    readonly title: string;
    readonly textSha256: string;
    readonly startCharacter: number;
    readonly endCharacter: number;
    readonly totalCharacters: number;
    readonly nextStartCharacter: number | null;
    readonly text: string;
    readonly metadata: WebpageScholarlyMetadata;
  };
}

function clean(value: unknown, max = 500): string | null {
  if (typeof value !== "string") return null;
  const s = value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").replace(/\s+/gu, " ").trim().normalize("NFC");
  return s ? s.slice(0, max).trimEnd() : null;
}

interface DomElementLike {
  getAttribute(name: string): string | null;
  textContent: string | null;
  remove(): void;
  querySelector(selector: string): DomElementLike | null;
}
interface DomDocLike {
  querySelectorAll(selector: string): Iterable<DomElementLike>;
  documentElement?: { getAttribute(name: string): string | null } | null;
  body?: { textContent: string | null } | null;
  textContent?: string | null;
  title?: string;
}

function metaValues(doc: DomDocLike, selectors: readonly string[], maxLength = 500): string[] {
  const out: string[] = [];
  for (const sel of selectors) {
    for (const el of Array.from(doc.querySelectorAll(sel))) {
      const content = clean(el.getAttribute("content"), maxLength);
      if (content && !out.includes(content)) out.push(content);
    }
  }
  return out;
}

/** Pure-JS extraction via linkedom + @mozilla/readability plus academic meta tags (Highwire/DC/OG). */
export function parsePublicWebpageHtml(html: string, url: string): ParsedPublicWebpage {
  const { document: rawDoc } = parseHTML(html);
  const doc = rawDoc as unknown as DomDocLike;
  const authors = metaValues(doc, [
    'meta[name="citation_author"]',
    'meta[name="DC.creator"]',
    'meta[name="dc.creator"]',
    'meta[name="author"]',
  ]).slice(0, 30);
  const doiRaw = metaValues(doc, ['meta[name="citation_doi"]', 'meta[name="DC.identifier"]', 'meta[name="dc.identifier"]'])
    .find((v) => /10\.\d{4,9}\/\S+/u.test(v));
  const doiMatch = doiRaw?.match(/10\.\d{4,9}\/[^\s"<>]+/u);
  const metaTitle = metaValues(doc, ['meta[name="citation_title"]', 'meta[property="og:title"]', 'meta[name="DC.title"]'])[0] ?? null;
  const publishedDate = metaValues(doc, ['meta[name="citation_publication_date"]', 'meta[name="citation_date"]', 'meta[property="article:published_time"]', 'meta[name="DC.date"]'])[0] ?? null;
  const containerTitle = metaValues(doc, ['meta[name="citation_journal_title"]', 'meta[name="citation_book_title"]', 'meta[property="og:site_name"]'])[0] ?? null;
  const description = metaValues(doc, ['meta[name="description"]', 'meta[property="og:description"]', 'meta[name="DC.description"]'])[0] ?? null;
  const abstract = metaValues(doc, ['meta[name="citation_abstract"]', 'meta[name="DCTERMS.abstract"]', 'meta[name="dcterms.abstract"]'], 4000)[0];
  const lang = clean(doc.documentElement?.getAttribute("lang"), 32);

  let articleTitle: string | null = null;
  let articleByline: string | null = null;
  let articleSiteName: string | null = null;
  let extractedText = "";
  try {
    // Some publishers place the opening sections in a CMS slot named "header".
    // Let Readability score its prose inside the main landmark, keeping site navigation outside it excluded.
    for (const slot of rawDoc.querySelectorAll(':is(main, article, [role="main"], #maincontent, #main-content) :is(div, section)[id="header" i]')) {
      if (slot.querySelectorAll("p").length > 1) slot.removeAttribute("id");
    }
    const reader = new Readability(rawDoc as unknown as ConstructorParameters<typeof Readability>[0], { charThreshold: 80 });
    const parsed = reader.parse();
    if (parsed) {
      articleTitle = clean(parsed.title, 400);
      articleByline = clean(parsed.byline, 300);
      articleSiteName = clean(parsed.siteName, 200);
      extractedText = (parsed.textContent ?? "").replace(/\r\n/gu, "\n").replace(/[ \t]+\n/gu, "\n").replace(/\n{3,}/gu, "\n\n").trim().normalize("NFC");
    }
  } catch {
    // Fallback below if Readability rejects malformed markup
  }
  if (!extractedText) {
    for (const bad of Array.from(doc.querySelectorAll("script, style, noscript, svg"))) bad.remove();
    extractedText = (doc.body?.textContent ?? doc.textContent ?? "").replace(/\s+/gu, " ").trim().normalize("NFC");
  }
  const boundedText = extractedText.slice(0, 200_000);
  const title = metaTitle ?? articleTitle ?? clean(doc.title, 400) ?? url;
  const textSha256 = createHash("sha256").update(boundedText, "utf8").digest("hex");
  return {
    url,
    title,
    text: boundedText,
    textSha256,
    metadata: {
      title: metaTitle ?? articleTitle,
      byline: articleByline,
      siteName: articleSiteName ?? containerTitle,
      authors,
      doi: doiMatch ? doiMatch[0].toLowerCase() : null,
      publishedDate,
      containerTitle,
      description,
      ...(abstract ? {abstract} : {}),
      lang,
    },
  };
}

function validatePublicHttpsUrl(raw: string): URL {
  if (typeof raw !== "string" || raw.length > 2048 || /[\u0000-\u001f\u007f-\u009f]/u.test(raw)) {
    throw new ResearchSourceError("invalid_input", "/url");
  }
  let parsed: URL;
  try { parsed = new URL(raw.trim()); } catch { throw new ResearchSourceError("invalid_input", "/url"); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new ResearchSourceError("invalid_input", "/url");
  }
  return parsed;
}

export class PublicWebService {
  constructor(
    private readonly egress: SourceEgressPort,
    private readonly client: SourceHttpsClient,
    private readonly now: () => Date = () => new Date(),
    private readonly clock: () => number = Date.now,
    private readonly providerConfig: PublicWebProviderConfig = {},
  ) {}

  private async fetchRaw(
    accountId: string,
    url: URL,
    signal: AbortSignal,
  ): Promise<Buffer> {
    const deadlineAt = this.clock() + PUBLIC_WEBPAGE_TOTAL_MS;
    const scope: SourceRequestScope = {
      accountId,
      sourceAccountId: "public_web",
      sourceAccountRevision: 1,
      definitionId: "public_web",
      definitionRevision: 1,
      credentialRevision: 0,
      origin: url.origin,
      baseUrl: url.origin,
      path: `${url.pathname}${url.search}`,
      authHeader: null,
      responseFormat: "webpage_html",
      deadlineAt,
    };
    const target = await this.egress.approve(scope, signal);
    return this.client.get(target, null, signal);
  }

  async readWebpage(
    accountId: string,
    input: { url: string; startCharacter?: number; maxCharacters?: number; expectedTextSha256?: string },
    signal: AbortSignal,
  ): Promise<PublicWebReadResponse> {
    const parsedUrl = validatePublicHttpsUrl(input.url);
    const start = input.startCharacter ?? 0;
    const maxChars = Math.min(input.maxCharacters ?? WEBPAGE_WINDOW, MAX_WEBPAGE_WINDOW);
    // The text digest is an optional guard. Every window reports its own, so a caller can also compare them afterwards.
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(maxChars) || maxChars < 1
      || (input.expectedTextSha256 !== undefined && !/^[a-f0-9]{64}$/u.test(input.expectedTextSha256))) {
      throw new ResearchSourceError("invalid_input");
    }
    const readId = randomUUID();
    const retrievedAt = this.now().toISOString();
    try {
      // CTP reader pages are for human navigation. Programmatic catalogue access
      // uses the provider's JSON API through its registered metadata adapter.
      if (/(?:^|\.)ctext\.(?:org|cn)$/u.test(parsedUrl.hostname.replace(/\.$/u, ""))) {
        throw new ResearchSourceRequestError("egress_denied");
      }
      const body = await this.fetchRaw(accountId, parsedUrl, signal);
      const html = new TextDecoder("utf-8", { fatal: false }).decode(body);
      const parsed = parsePublicWebpageHtml(html, parsedUrl.toString());
      if (input.expectedTextSha256 && input.expectedTextSha256 !== parsed.textSha256) {
        throw new ResearchSourceError("concurrent_change");
      }
      if (!parsed.text.length) {
        return { readId, url: parsedUrl.toString(), retrievedAt, provenanceTier: "public_web", readingDepth: "webpage_text", status: "invalid_response", document: null };
      }
      // A position past the end returns the last window. Its offsets show where it lies.
      const wanted = start < parsed.text.length ? start : Math.max(0, parsed.text.length - maxChars);
      const from = wanted > 0 && /[\udc00-\udfff]/u.test(parsed.text[wanted]!) ? wanted - 1 : wanted;
      let end = Math.min(parsed.text.length, from + maxChars);
      if (end < parsed.text.length && /[\ud800-\udbff]/u.test(parsed.text[end - 1]!)) end--;
      return {
        readId,
        url: parsedUrl.toString(),
        retrievedAt,
        provenanceTier: "public_web",
        readingDepth: "webpage_text",
        status: "ok",
        document: {
          title: parsed.title,
          textSha256: parsed.textSha256,
          startCharacter: from,
          endCharacter: end,
          totalCharacters: parsed.text.length,
          nextStartCharacter: end < parsed.text.length ? end : null,
          text: parsed.text.slice(from, end),
          metadata: parsed.metadata,
        },
      };
    } catch (error) {
      if (error instanceof ResearchSourceError) throw error;
      const status = error instanceof ResearchSourceRequestError ? error.code : "unavailable";
      return { readId, url: parsedUrl.toString(), retrievedAt, provenanceTier: "public_web", readingDepth: "webpage_text", status, document: null };
    }
  }

  /** Safe public web search: open Wikimedia + Wikisource + DuckDuckGo Lite/Instant, plus optional SearXNG/Brave/Tavily/Serper adapters. Strictly tagged `public_web`. */
  async searchWeb(
    accountId: string,
    input: PublicWebSearchInput,
    signal: AbortSignal,
    overrideConfig?: PublicWebProviderConfig,
  ): Promise<PublicWebSearchResponse> {
    const q = typeof input.query === "string" ? input.query.normalize("NFC").trim() : "";
    if (!q || q.length > 300 || /[\u0000-\u001f\u007f-\u009f]/u.test(q)) throw new ResearchSourceError("invalid_input", "/query");
    const limit = Math.max(1, Math.min(10, input.maxResults ?? 6));
    const isCjk = /[\u4e00-\u9fff]/u.test(q);
    const lang = input.language === "zh" || input.language === "en" ? input.language : (isCjk ? "zh" : "en");
    const requested = input.provider ?? "auto";
    const config = overrideConfig ?? this.providerConfig;
    const retrievedAt = this.now().toISOString();
    const transport = { egress: this.egress, client: this.client, clock: this.clock };

    const results: PublicWebSearchResultItem[] = [];
    const attempts: PublicWebProviderAttempt[] = [];
    const providersHit: string[] = [];
    let provider = requested === "auto" ? "duckduckgo_html" : requested;
    let lastStatus: PublicWebSearchResponse["status"] = "no_results";

    const cancelled = (): PublicWebSearchResponse => ({
      query: q, retrievedAt, provenanceTier: "public_web", provider, status: "cancelled", results: [], providerAttempts: attempts,
    });
    const mapError = (error: unknown): "timeout" | "egress_denied" | "rate_limited" | "auth_failed" | "invalid_response" | "unavailable" => {
      if (error instanceof ResearchSourceRequestError) {
        if (error.code === "timeout" || error.code === "egress_denied" || error.code === "rate_limited" || error.code === "auth_failed" || error.code === "invalid_response") {
          return error.code;
        }
      }
      return "unavailable";
    };
    const pushUnique = (items: readonly PublicWebSearchResultItem[], tag: string): number => {
      let added = 0;
      for (const item of items) {
        if (results.length >= limit) break;
        if (results.some((r) => r.url === item.url)) continue;
        results.push(item);
        added++;
      }
      if (added > 0 && !providersHit.includes(tag)) providersHit.push(tag);
      return added;
    };

    if (signal.aborted) return cancelled();

    const runConfigured = async (name: "searxng" | "brave" | "tavily" | "serper"): Promise<"done" | "cancelled" | "continue"> => {
      try {
        const res = name === "searxng"
          ? await querySearxngAdapter(transport, accountId, q, limit, lang, config, signal)
          : name === "brave"
            ? await queryBraveAdapter(transport, accountId, q, limit, lang, config, signal)
            : name === "tavily"
              ? await queryTavilyAdapter(transport, accountId, q, limit, config, signal)
              : await querySerperAdapter(transport, accountId, q, limit, lang, config, signal);
        attempts.push(res.attempt);
        if (res.attempt.status === "not_configured") {
          lastStatus = "auth_required";
          return requested === name ? "done" : "continue";
        }
        const added = pushUnique(res.items, name);
        if (added > 0) { provider = name; lastStatus = "ok"; }
        else if (res.attempt.status !== "ok") lastStatus = res.attempt.status === "egress_denied" ? "egress_denied" : "no_results";
        return requested === name || results.length >= limit ? "done" : "continue";
      } catch (error) {
        if (signal.aborted || (error instanceof ResearchSourceRequestError && error.code === "cancelled")) return "cancelled";
        const code = mapError(error);
        attempts.push({ provider: name, status: code, hitCount: 0 });
        lastStatus = code;
        return requested === name ? "done" : "continue";
      }
    };

    if (requested === "searxng" || requested === "brave" || requested === "tavily" || requested === "serper") {
      const state = await runConfigured(requested);
      if (state === "cancelled" || signal.aborted) return cancelled();
      return { query: q, retrievedAt, provenanceTier: "public_web", provider: requested, status: results.length ? "ok" : lastStatus, results, providerAttempts: attempts };
    }

    if (requested === "auto") {
      const configuredOrder: Array<"searxng" | "brave" | "tavily" | "serper"> = [
        ...(config.searxngBaseUrl ? ["searxng" as const] : []),
        ...(config.braveApiKey ? ["brave" as const] : []),
        ...(config.tavilyApiKey ? ["tavily" as const] : []),
        ...(config.serperApiKey ? ["serper" as const] : []),
      ];
      for (const adapter of configuredOrder) {
        const state = await runConfigured(adapter);
        if (state === "cancelled" || signal.aborted) return cancelled();
        if (state === "done" || results.length >= limit) {
          return { query: q, retrievedAt, provenanceTier: "public_web", provider: providersHit.join("+") || adapter, status: results.length ? "ok" : lastStatus, results, providerAttempts: attempts };
        }
      }
    }

    // 1) Open DuckDuckGo HTML Lite (when requested=auto|duckduckgo; detects CAPTCHA/challenge and degrades gracefully)
    if (requested === "auto" || requested === "duckduckgo") {
      try {
        const ddgUrl = new URL(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`);
        const htmlBuf = await fetchPublicWebViaEgress(transport, accountId, ddgUrl, "webpage_html", signal);
        const parsed = parseDuckDuckGoLiteHtml(new TextDecoder("utf-8", { fatal: false }).decode(htmlBuf), ddgUrl, limit);
        const added = pushUnique(parsed.items, "duckduckgo");
        attempts.push(parsed.challenge
          ? { provider: "duckduckgo_html", status: "blocked_challenge", hitCount: 0, detail: "DuckDuckGo served an anti-bot challenge; degraded without bypass." }
          : { provider: "duckduckgo_html", status: added ? "ok" : "no_results", hitCount: added });
        if (added) { provider = "duckduckgo_html"; lastStatus = "ok"; }
      } catch (error) {
        if (signal.aborted || (error instanceof ResearchSourceRequestError && error.code === "cancelled")) return cancelled();
        const code = mapError(error);
        attempts.push({ provider: "duckduckgo_html", status: code, hitCount: 0 });
        if (!results.length) lastStatus = code;
      }
    }

    // 2) Wikipedia MediaWiki Open API (clean JSON, high reliability)
    if ((requested === "auto" || requested === "wikimedia") && results.length < limit) {
      if (signal.aborted) return cancelled();
      const beforeWiki = results.length;
      if (!beforeWiki) provider = `wikipedia_${lang}`;
      try {
        const wikiHost = lang === "zh" ? "zh.wikipedia.org" : "en.wikipedia.org";
        const wikiUrl = new URL(`https://${wikiHost}/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=${limit}&format=json&utf8=1`);
        const jsonBuf = await fetchPublicWebViaEgress(transport, accountId, wikiUrl, "json", signal);
        const items = parseMediaWikiWebResults(parseSourceJson(jsonBuf), wikiHost, `Wikipedia (${lang.toUpperCase()})`, limit);
        const added = pushUnique(items, `wikipedia_${lang}`);
        attempts.push({ provider: `wikipedia_${lang}`, status: added ? "ok" : "no_results", hitCount: added });
        if (added) {
          provider = beforeWiki ? "duckduckgo+wikipedia" : `wikipedia_${lang}`;
          lastStatus = "ok";
        }
      } catch (error) {
        if (signal.aborted || (error instanceof ResearchSourceRequestError && error.code === "cancelled")) return cancelled();
        const code = mapError(error);
        attempts.push({ provider: `wikipedia_${lang}`, status: code, hitCount: 0 });
        if (!results.length) lastStatus = code;
      }
    }

    // 3) DuckDuckGo Instant Answer API (JSON, when explicitly requested or when DDG Lite + Wikipedia returned 0 hits)
    const runInstant = (requested === "duckduckgo" || input.includeInstantAnswer === true || (requested === "auto" && results.length === 0)) && results.length < limit;
    if (runInstant) {
      if (signal.aborted) return cancelled();
      try {
        const instantUrl = new URL(`https://api.duckduckgo.com/?${new URLSearchParams({ q, format: "json", no_html: "1", skip_disambig: "1" })}`);
        const jsonBuf = await fetchPublicWebViaEgress(transport, accountId, instantUrl, "json", signal);
        const items = parseDuckDuckGoInstantJson(parseSourceJson(jsonBuf), limit);
        const added = pushUnique(items, "duckduckgo_instant");
        attempts.push({ provider: "duckduckgo_instant", status: added ? "ok" : "no_results", hitCount: added });
        if (added) {
          provider = providersHit.length > 1 ? providersHit.join("+") : "duckduckgo_instant";
          lastStatus = "ok";
        }
      } catch (error) {
        if (signal.aborted || (error instanceof ResearchSourceRequestError && error.code === "cancelled")) return cancelled();
        const code = mapError(error);
        attempts.push({ provider: "duckduckgo_instant", status: code, hitCount: 0 });
        if (!results.length) lastStatus = code;
      }
    }

    // 4) Wikisource MediaWiki Open API (when requested=wikimedia, includeWikisource=true, or fallback on 0 hits)
    const runWikisource = (requested === "wikimedia" || input.includeWikisource === true || (requested === "auto" && results.length === 0)) && results.length < limit;
    if (runWikisource) {
      if (signal.aborted) return cancelled();
      try {
        const wsHost = lang === "zh" ? "zh.wikisource.org" : "en.wikisource.org";
        const wsUrl = new URL(`https://${wsHost}/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=${limit}&format=json&utf8=1`);
        const jsonBuf = await fetchPublicWebViaEgress(transport, accountId, wsUrl, "json", signal);
        const items = parseMediaWikiWebResults(parseSourceJson(jsonBuf), wsHost, `Wikisource (${lang.toUpperCase()})`, limit);
        const added = pushUnique(items, `wikisource_${lang}`);
        attempts.push({ provider: `wikisource_${lang}`, status: added ? "ok" : "no_results", hitCount: added });
        if (added) {
          provider = providersHit.length > 1 ? providersHit.join("+") : `wikisource_${lang}`;
          lastStatus = "ok";
        }
      } catch (error) {
        if (signal.aborted || (error instanceof ResearchSourceRequestError && error.code === "cancelled")) return cancelled();
        const code = mapError(error);
        attempts.push({ provider: `wikisource_${lang}`, status: code, hitCount: 0 });
        if (!results.length) lastStatus = code;
      }
    }

    return signal.aborted
      ? cancelled()
      : { query: q, retrievedAt, provenanceTier: "public_web", provider, status: results.length ? "ok" : lastStatus, results, providerAttempts: attempts };
  }
}

export interface SearchPublicWebDeps {
  readonly egress?: SourceEgressPort;
  readonly client?: SourceHttpsClient;
  readonly config?: PublicWebProviderConfig;
  readonly now?: () => Date;
  readonly clock?: () => number;
}

/** Standalone public web search entry point with SSRF-protected egress and strict `public_web` provenance. */
export async function searchPublicWeb(
  accountId: string,
  input: PublicWebSearchInput,
  signal: AbortSignal,
  deps: SearchPublicWebDeps = {},
): Promise<PublicWebSearchResponse> {
  const service = new PublicWebService(
    deps.egress ?? new PublicSourceEgress(),
    deps.client ?? new NodeSourceHttpsClient(),
    deps.now ?? (() => new Date()),
    deps.clock ?? Date.now,
    deps.config ?? readPublicWebEnvConfig(),
  );
  return service.searchWeb(accountId, {
    ...input,
    includeWikisource: input.includeWikisource ?? true,
    includeInstantAnswer: input.includeInstantAnswer ?? true,
  }, signal);
}
