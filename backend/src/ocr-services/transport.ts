import { lookup as resolve, type LookupAddress } from "node:dns";
import { request as httpRequest, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { AiResolvedAddress } from "../ai-gateway/egress-policy.js";
import { retryAfter } from "../ai-gateway/https-transport.js";
import { reachable } from "./address.js";
import { OcrServiceError } from "./contracts.js";

export interface OcrHttpRequest { method: "GET" | "POST"; url: URL; headers?: Record<string, string>; body?: Buffer }
export interface OcrHttpReply { status: number; retryAfterMs: number | undefined; body: Buffer }
export interface OcrHttpLimits { signal: AbortSignal; timeoutMs: number; maxBytes: number }
export type OcrHttp = (request: OcrHttpRequest, limits: OcrHttpLimits) => Promise<OcrHttpReply>;

const CONNECT_MS = 10_000;

/**
 * One connection per request, no proxy, no redirect: an address that forwards elsewhere is reported, not followed.
 * Every resolved address is checked before it is dialled (address.ts), and TLS still has to prove the name.
 */
export function nodeOcrHttp(device: boolean, connectMs = CONNECT_MS, names: typeof resolve = resolve): OcrHttp {
  return ({ method, url, headers, body }, { signal, timeoutMs, maxBytes }) => new Promise((done, fail) => {
    if (signal.aborted) { fail(new OcrServiceError("cancelled", { unsent: true })); return; }
    const secure = url.protocol === "https:";
    const host = url.hostname.replace(/^\[|\]$/gu, "");
    const family = isIP(host);
    if (family && !reachable({ address: host, family: family as 4 | 6 }, secure, device, true)) { fail(new OcrServiceError("service_address", { unsent: true })); return; }
    let connected = false, finished = false, forbidden = false;
    const lookup: RequestOptions["lookup"] = (hostname, options, callback) => {
      names(hostname, { all: true, verbatim: true }, (error, found) => {
        if (error) { callback(error, []); return; }
        const usable = (found as LookupAddress[]).filter(entry => reachable(entry as AiResolvedAddress, secure, device, false)).slice(0, 4);
        if (!usable.length) { forbidden = true; callback(Object.assign(new Error("address refused"), { code: "EACCES" }), []); return; }
        if (options.all) callback(null, usable);
        else callback(null, usable[0]!.address, usable[0]!.family);
      });
    };
    const options: RequestOptions & { autoSelectFamilyAttemptTimeout: number } = { method, agent: false, lookup, autoSelectFamilyAttemptTimeout: 4000,
      headers: { accept: "application/json", "user-agent": "AcademicCloud", ...headers, ...(body && { "content-length": String(body.length) }) } };
    const call = secure ? httpsRequest(url, options) : httpRequest(url, options);
    const finish = (error: OcrServiceError | null, reply?: OcrHttpReply) => {
      if (finished) return;
      finished = true;
      clearTimeout(whole); clearTimeout(connecting);
      signal.removeEventListener("abort", abort);
      if (error) { call.destroy(); fail(error); } else done(reply!);
    };
    const abort = () => finish(new OcrServiceError("cancelled", { unsent: !connected }));
    const whole = setTimeout(() => finish(new OcrServiceError(connected ? "service_timeout" : "service_unreachable", { unsent: !connected })), timeoutMs);
    const connecting = setTimeout(() => { if (!connected) finish(new OcrServiceError("service_unreachable", { unsent: true })); }, connectMs);
    signal.addEventListener("abort", abort, { once: true });
    call.on("socket", socket => socket.once(secure ? "secureConnect" : "connect", () => { connected = true; }));
    // A connection that breaks after the page went out may still have been read and charged.
    call.on("error", () => finish(forbidden ? new OcrServiceError("service_address", { unsent: true })
      : new OcrServiceError(connected ? "service_timeout" : "service_unreachable", { unsent: !connected })));
    call.on("response", response => {
      const parts: Buffer[] = [];
      let length = 0;
      response.on("data", (part: Buffer) => {
        length += part.length;
        if (length > maxBytes) finish(new OcrServiceError("service_reply"));
        else parts.push(part);
      });
      response.on("error", () => finish(new OcrServiceError("service_timeout")));
      response.on("aborted", () => finish(new OcrServiceError("service_timeout")));
      response.on("end", () => finish(null, { status: response.statusCode ?? 0, retryAfterMs: retryAfter(response.headers["retry-after"], Date.now()), body: Buffer.concat(parts, length) }));
    });
    call.end(body);
  });
}
