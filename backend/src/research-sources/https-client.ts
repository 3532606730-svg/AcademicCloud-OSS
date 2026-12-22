import { setTimeout as delay } from "node:timers/promises";
import { DiscoveryRequestRate } from "./discovery-request-rate.js";
import { Agent, request } from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { checkServerIdentity, connect } from "node:tls";
import type { AiTlsDial } from "../ai-gateway/https-transport.js";
import { consumeApprovedSourceTarget } from "./egress.js";
import { isBodleianDataRequest, isCbetaApiRequest, ResearchSourceRequestError, sourceRequestBudgets, type ApprovedSourceTarget, type SourceHttpsClient } from "./ports.js";
import { validateSourceSecret } from "./credential-vault.js";

const discoveryRate = new DiscoveryRequestRate();
const MAX_BODY = 1024 * 1024;
/** Fixed, privacy-safe client identifier for public scholarly APIs; never embeds account, library, or host details. */
export const RESEARCH_SOURCE_USER_AGENT = "AcademicCloud-ResearchSources/1.0";

/** One consumed target, one agent and one TLS socket. Environment proxies and redirects are never used. */
export class NodeSourceHttpsClient implements SourceHttpsClient {
  constructor(private readonly dial: AiTlsDial = (options) => connect(options), private readonly now: () => number = Date.now,
    private readonly publicOrigin?: string) {}

  async get(target: ApprovedSourceTarget, secret: string | null, signal: AbortSignal): Promise<Buffer> {
    return this.send("GET", target, secret, null, signal);
  }

  async postJson(target: ApprovedSourceTarget, secret: string | null, jsonBody: string, signal: AbortSignal): Promise<Buffer> {
    if (typeof jsonBody !== "string" || Buffer.byteLength(jsonBody, "utf8") > 32 * 1024) {
      throw new ResearchSourceRequestError("invalid_response");
    }
    return this.send("POST", target, secret, jsonBody, signal);
  }

  private async send(method: "GET" | "POST", target: ApprovedSourceTarget, secret: string | null, jsonBody: string | null, signal: AbortSignal): Promise<Buffer> {
    if (signal.aborted) throw new ResearchSourceRequestError("cancelled");
    const pin = consumeApprovedSourceTarget(target, this.now());
    if (pin.scope.authHeader === null) {
      if (secret !== null) throw new ResearchSourceRequestError("auth_failed");
    } else {
      try { validateSourceSecret(secret); } catch { throw new ResearchSourceRequestError("auth_failed"); }
    }
    if (pin.hostname==="discovery.nationalarchives.gov.uk" && pin.path.startsWith("/API/")) {
      const wait=discoveryRate.reserve(this.now(),pin.expiresAt);
      if(wait) { try { await delay(wait,undefined,{signal}); } catch { throw new ResearchSourceRequestError("cancelled"); } }
      if(this.now()>=pin.expiresAt) throw new ResearchSourceRequestError("timeout");
    }
    const agent = new Agent({ keepAlive: false, maxSockets: 1, maxFreeSockets: 0, maxCachedSessions: 0, proxyEnv: {} });
    agent.createConnection = () => this.dial({ host: pin.address, port: pin.port, servername: isIP(pin.hostname) ? "" : pin.hostname,
      rejectUnauthorized: true, checkServerIdentity: (_hostname, certificate) => checkServerIdentity(pin.hostname, certificate),
      ALPNProtocols: ["http/1.1"], minVersion: "TLSv1.2" });
    return new Promise<Buffer>((resolve, reject) => {
      let outgoing: ClientRequest | undefined, incoming: IncomingMessage | undefined;
      let finished = false, idle: ReturnType<typeof setTimeout>;
      const budgets = sourceRequestBudgets(pin.scope);
      const total = setTimeout(() => finish(new ResearchSourceRequestError("timeout")), Math.max(1, Math.min(budgets.total, pin.expiresAt - this.now())));
      const abort = () => finish(signal.reason instanceof ResearchSourceRequestError ? signal.reason : new ResearchSourceRequestError("cancelled"));
      const resetIdle = () => { if (finished) return; clearTimeout(idle); idle = setTimeout(() => finish(new ResearchSourceRequestError("timeout")), budgets.idle); };
      const finish = (error: ResearchSourceRequestError | null, body?: Buffer) => {
        if (finished) return;
        finished = true; clearTimeout(total); clearTimeout(idle); signal.removeEventListener("abort", abort);
        incoming?.destroy(); outgoing?.destroy(); agent.destroy();
        if (error) reject(error); else resolve(body!);
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) { abort(); return; }
      resetIdle();
      const credential: Record<string, string> = pin.scope.authHeader === null ? {} : pin.scope.authHeader === "authorization-bearer"
        ? { Authorization: `Bearer ${secret!}` } : { [pin.scope.authHeader]: secret! };
      try {
        const bodleian = isBodleianDataRequest(pin.scope);
        const datacite = pin.scope.origin === "https://api.datacite.org" && pin.scope.authHeader === null;
        const cinii = pin.scope.origin === "https://cir.nii.ac.jp" && pin.scope.authHeader === null;
        const ddgInstant = pin.scope.origin === "https://api.duckduckgo.com" && pin.scope.definitionId === "public_web" && pin.scope.authHeader === null;
        const html = pin.scope.responseFormat === "webpage_html" || pin.scope.responseFormat === "catalog_html";
        const acceptHeader = bodleian || cinii ? "application/ld+json, application/json"
          : datacite ? "application/vnd.api+json, application/json"
          : pin.scope.responseFormat === "jats_xml"
            ? "application/xml, text/xml"
            : pin.scope.responseFormat === "feed_xml"
              ? "application/atom+xml, application/rss+xml, application/xml, text/xml"
              : html
                ? "text/html, application/xhtml+xml;q=0.9"
                : pin.scope.responseFormat === "iiif_manifest_v3"
                  ? 'application/ld+json;profile="http://iiif.io/api/presentation/3/context.json", application/json'
                  : "application/json";
        const bodyBytes = method === "POST" && jsonBody !== null ? Buffer.from(jsonBody, "utf8") : null;
        outgoing = request({ protocol: "https:", hostname: pin.hostname, port: pin.port, path: pin.path, method, agent, maxHeaderSize: 16 * 1024,
          headers: { Host: pin.hostHeader, "User-Agent": RESEARCH_SOURCE_USER_AGENT, Accept: acceptHeader, "Accept-Encoding": "identity",
            ...(bodyBytes ? { "Content-Type": "application/json", "Content-Length": String(bodyBytes.byteLength) } : {}),
            ...(this.publicOrigin && isCbetaApiRequest(pin.scope) ? { Referer: this.publicOrigin + "/" } : {}), ...credential, Connection: "close" } }, (response) => {
          if (finished) { response.destroy(); return; }
          incoming = response; resetIdle();
          const status = response.statusCode ?? 0;
          const code = status >= 300 && status < 400 ? "egress_denied" : status === 401 || status === 402 || status === 403 ? "auth_failed"
            : status === 429 ? "rate_limited" : status >= 500 && status <= 599 ? "unavailable" : status !== 200 ? "invalid_response" : null;
          if (code) { finish(new ResearchSourceRequestError(code)); return; }
          const encoding = response.headers["content-encoding"], length = response.headers["content-length"];
          const contentType = bodleian || cinii ? /^application\/(?:ld\+)?json(?:\s*;|$)/iu
            : datacite ? /^application\/(?:vnd\.api\+)?json(?:\s*;|$)/iu
            : ddgInstant ? /^application\/(?:x-javascript|json)(?:\s*;|$)/iu
            : pin.scope.responseFormat === "jats_xml"
              ? /^(?:application|text)\/xml(?:\s*;|$)/iu
              : pin.scope.responseFormat === "feed_xml"
                ? /^(?:application\/(?:atom\+xml|rss\+xml|xml)|text\/xml)(?:\s*;|$)/iu
                : html
                  ? /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/iu
                  : pin.scope.responseFormat === "iiif_manifest_v3"
                    ? /^application\/(?:ld\+)?json(?:\s*;|$)/iu
                    : /^application\/json(?:\s*;|$)/iu;
          if (!contentType.test(response.headers["content-type"] ?? "")
            || (encoding !== undefined && encoding.trim().toLowerCase() !== "identity")
            || (length !== undefined && (!/^\d+$/u.test(length) || Number(length) > MAX_BODY))) {
            finish(new ResearchSourceRequestError("invalid_response")); return;
          }
          let size = 0;
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => {
            if (finished) return;
            resetIdle(); size += chunk.length;
            if (size > MAX_BODY) { finish(new ResearchSourceRequestError("invalid_response")); return; }
            chunks.push(chunk);
          });
          response.on("end", () => {
            if (!response.complete) finish(new ResearchSourceRequestError("unavailable"));
            else finish(null, Buffer.concat(chunks, size));
          });
          response.on("aborted", () => finish(new ResearchSourceRequestError("unavailable")));
          response.on("error", () => finish(new ResearchSourceRequestError("unavailable")));
        });
        outgoing.on("socket", (socket) => { socket.once("secureConnect", resetIdle); });
        outgoing.on("error", (error: NodeJS.ErrnoException) => finish(new ResearchSourceRequestError(error.code === "HPE_HEADER_OVERFLOW" ? "invalid_response" : "unavailable")));
        if (bodyBytes) outgoing.write(bodyBytes);
        outgoing.end();
      } catch { finish(new ResearchSourceRequestError("unavailable")); }
    });
  }
}
