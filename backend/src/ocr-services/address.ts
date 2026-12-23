import { BlockList, isIP } from "node:net";
import type { OcrServiceKind } from "@academiccloud/compute-contracts";
import { permittedAiAddress, isPublicAiAddress, type AiResolvedAddress } from "../ai-gateway/egress-policy.js";
import { OcrServiceError } from "./contracts.js";

/** How one page is asked for. The address decides it, so that a pasted link works as it is. */
export type OcrWire = "paddle_jobs" | "paddle_lines" | "paddle_layout" | "deepseek" | "mistral" | "openai_chat" | "anthropic_messages";

const PADDLE_HOST = "paddleocr.aistudio-app.com";
/** Services of Baidu always need a token; a server somebody runs themselves often has none. */
const PADDLE_HOSTED = /(?:^|\.)(?:aistudio-app\.com|baidubce\.com|baidu\.com)$/u;

const own = new BlockList();
for (const [address, prefix] of [["127.0.0.0", 8], ["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16]] as const) own.addSubnet(address, prefix, "ipv4");
own.addAddress("::1", "ipv6");
own.addSubnet("fc00::", 7, "ipv6");
own.addSubnet("fe80::", 10, "ipv6");
const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

const inList = (list: BlockList, { address, family }: AiResolvedAddress) => isIP(address) === family && list.check(address, family === 6 ? "ipv6" : "ipv4");
/** This computer or its own network. */
export const isOwnNetwork = (entry: AiResolvedAddress): boolean => inList(own, entry);
const bare = (hostname: string) => hostname.replace(/^\[|\]$/gu, "");
const literal = (hostname: string): AiResolvedAddress | null => {
  const address = bare(hostname), family = isIP(address);
  return family ? { address, family: family as 4 | 6 } : null;
};
export function isThisComputer(hostname: string): boolean {
  const entry = literal(hostname);
  return entry ? inList(loopback, entry) : /^(?:[a-z0-9-]+\.)*localhost$/iu.test(hostname);
}
/** Certain from the spelling alone: this computer or a written-out address of the own network. */
export function isOwnNetworkHost(hostname: string): boolean {
  const entry = literal(hostname);
  return isThisComputer(hostname) || !!entry && isOwnNetwork(entry);
}

/**
 * Which resolved addresses a request may use. The hosted Core reaches public addresses only. The researcher's own computer may also reach
 * a recognition server on itself or in its own network, and plain http goes nowhere else.
 */
export function reachable(entry: AiResolvedAddress, secure: boolean, device: boolean, written: boolean): boolean {
  if (device && isOwnNetwork(entry)) return true;
  return secure && (written ? isPublicAiAddress(entry) : permittedAiAddress(entry));
}

/** Accept what people paste: with or without https://, a page link of the service, a trailing slash. */
export function ocrServiceAddress(input: unknown, device: boolean): string {
  if (typeof input !== "string" || !input.trim() || input.length > 2048) throw new OcrServiceError("invalid_address");
  let text = input.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//iu.test(text)) text = (device && isOwnNetworkHost(hostOf(text)) ? "http://" : "https://") + text;
  let url: URL;
  try { url = new URL(text); } catch { throw new OcrServiceError("invalid_address"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new OcrServiceError("invalid_address");
  const entry = literal(url.hostname);
  if (url.protocol === "http:" && (!device || entry && !isOwnNetwork(entry))) throw new OcrServiceError("address_needs_https");
  if (entry && !reachable(entry, url.protocol === "https:", device, true)) throw new OcrServiceError("invalid_address");
  if (!entry && !isThisComputer(url.hostname) && !device && !url.hostname.includes(".")) throw new OcrServiceError("invalid_address");
  return url.origin + url.pathname.replace(/\/+$/u, "");
}
const hostOf = (text: string) => text.startsWith("[") ? text.slice(0, text.indexOf("]") + 1) : text.split(/[/:?#]/u)[0]!;

/** A key only travels over https, or stays on this computer. */
export const keepsKeyPrivate = (baseUrl: string): boolean => {
  const url = new URL(baseUrl);
  return url.protocol === "https:" || isThisComputer(url.hostname);
};

export function needsKey(kind: OcrServiceKind, baseUrl: string): boolean {
  const { hostname } = new URL(baseUrl);
  if (kind === "paddleocr") return PADDLE_HOSTED.test(hostname);
  return kind !== "vision_model" || !isOwnNetworkHost(hostname);
}

/** Models that read the page as a whole. The others return one line after another. */
const readsLayout = (model: string) => /vl|structure/iu.test(model);

export function ocrEndpoint(kind: OcrServiceKind, baseUrl: string, model: string, dialect: "openai" | "anthropic" = "openai"): { url: URL; wire: OcrWire } {
  const { origin, hostname, pathname } = new URL(baseUrl);
  const path = pathname.replace(/\/+$/u, "");
  const at = (suffix: string) => new URL(origin + (path.endsWith(suffix) ? path : path + suffix));
  switch (kind) {
    case "paddleocr": {
      if (hostname === PADDLE_HOST) return { url: new URL("/api/v2/ocr/jobs", origin), wire: "paddle_jobs" };
      if (path.endsWith("/jobs")) return { url: at(""), wire: "paddle_jobs" };
      if (path.endsWith("/layout-parsing")) return { url: at(""), wire: "paddle_layout" };
      if (path.endsWith("/ocr")) return { url: at(""), wire: "paddle_lines" };
      return readsLayout(model) ? { url: at("/layout-parsing"), wire: "paddle_layout" } : { url: at("/ocr"), wire: "paddle_lines" };
    }
    case "deepseek":
      return { url: path.endsWith("/v1") ? at("/tools/ocr") : at("/v1/tools/ocr"), wire: "deepseek" };
    case "mistral":
      return { url: /\/(?:v1|ocr)$/u.test(path) ? at("/ocr") : at("/v1/ocr"), wire: "mistral" };
    case "vision_model":
      if (dialect === "anthropic") return { url: path.endsWith("/v1") ? at("/messages") : at("/v1/messages"), wire: "anthropic_messages" };
      return { url: at("/chat/completions"), wire: "openai_chat" };
  }
}
