import { randomUUID } from "node:crypto";
import { request } from "node:http";
import type { SourceEgressPort, SourceHttpsClient } from "../research-sources/ports.js";

export interface McpAction {
  serverId: string;
  name: string;
  endpoint: string;
  method: "tools/list" | "tools/call";
  tool: string;
  argumentsJson: string;
}
export interface DeviceMcpAuthority {
  approve(accountId: string, action: McpAction): Promise<boolean>;
  current(accountId: string): Promise<boolean>;
}

export function mcpEndpoint(target: string): URL {
  let url: URL;
  try { url = new URL(target); } catch { throw new Error("invalid_input"); }
  const local = url.protocol === "http:" && ["127.0.0.1","localhost","[::1]"].includes(url.hostname);
  const canonical = target.replace(/^(https?:\/\/[^/?#@]+?):(80|443)(?=\/|$)/iu, (all, origin: string, port: string) =>
    (url.protocol === "http:" && port === "80") || (url.protocol === "https:" && port === "443") ? origin : all);
  if (url.username || url.password || url.search || url.hash || /[\\\s\u0000-\u001f]/u.test(target)
    || target.length > 1024 || (url.href !== canonical && url.href !== canonical + "/")
    || (!local && (url.protocol !== "https:" || !url.hostname.includes(".") || url.hostname === "127.0.0.1"))) {
    throw new Error("invalid_input");
  }
  return url;
}

function devicePost(url: URL, body: string, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ipv6 = url.hostname === "[::1]";
    const req = request({hostname:ipv6 ? "::1" : "127.0.0.1", family:ipv6 ? 6 : 4, port:Number(url.port || 80), path:url.pathname,
      method:"POST", agent:false, signal, maxHeaderSize:16 * 1024,
      headers:{"Content-Type":"application/json", Accept:"application/json", "Accept-Encoding":"identity", "Content-Length":Buffer.byteLength(body)}},
    async res => {
      try {
        if (res.statusCode !== 200 || (res.headers["content-encoding"] ?? "identity") !== "identity"
          || !/^application\/json(?:\s*;|$)/iu.test(res.headers["content-type"] ?? "")) throw new Error("mcp_response_invalid");
        const parts: Buffer[] = [];
        let total = 0;
        for await (const part of res) {
          total += part.length;
          if (total > 1024 * 1024) throw new Error("mcp_response_invalid");
          parts.push(part);
        }
        resolve(Buffer.concat(parts));
      } catch { reject(new Error("mcp_response_invalid")); }
      finally { res.destroy(); }
    });
    req.on("error", () => reject(new Error("mcp_connection_failed")));
    req.end(body);
  });
}

/** Stateless JSON-RPC. The single approved request carries no cookies, keys or session headers. */
export async function sendMcpAction(accountId:string, action: McpAction,
  egress: SourceEgressPort, client: SourceHttpsClient, current: () => Promise<boolean>): Promise<unknown> {
  const url = mcpEndpoint(action.endpoint), id = randomUUID();
  const params = action.method === "tools/list" ? {} : {name:action.tool, arguments:JSON.parse(action.argumentsJson) as unknown};
  const body = JSON.stringify({jsonrpc:"2.0", id, method:action.method, params});
  const deadlineAt = Date.now() + 5000, signal = AbortSignal.timeout(5000);
  let bytes: Buffer;
  if (url.protocol === "http:") {
    if (!await current()) throw new Error("approval_required");
    bytes = await devicePost(url, body, signal);
  } else {
    if (!client.postJson) throw new Error("mcp_connection_failed");
    const pin = await egress.approve({accountId, sourceAccountId:action.serverId, sourceAccountRevision:1,
      definitionId:"device_mcp", definitionRevision:1, credentialRevision:0, baseUrl:url.origin,
      origin:url.origin, path:url.pathname, authHeader:null, responseFormat:"json", deadlineAt}, signal);
    if (!await current()) throw new Error("approval_required");
    bytes = await client.postJson(pin,null,body,signal);
  }
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("mcp_response_invalid"); }
  if (!value || typeof value !== "object" || !("id" in value) || value.id !== id
    || !("jsonrpc" in value) || value.jsonrpc !== "2.0" || "error" in value || !("result" in value)) throw new Error("mcp_response_invalid");
  return value.result;
}
