import type { AiStreamSink } from "../ai-gateway/https-transport.js";
import { get, request } from "node:http";
import type { AiAgentConnectionScope, ApprovedAiAgentTarget } from "../ai-gateway/agent-ports.js";
import { isAiAgentWire, isDeviceDecisionWire, type AiAgentWire } from "../ai-gateway/agent-wire.js";
import { AiConnectionError, type AiModelsResult } from "../ai-gateway/connection-ports.js";
import { parseModelList } from "../ai-gateway/compatible-adapter.js";
import { AI_DISCOVERY_TIME_LIMIT_MS } from "../ai-gateway/egress-policy.js";
import { AI_LOCAL_ENDPOINTS } from "../ai-gateway/profile-policy.js";
import type { LocalModelState } from "../ai-gateway/public-contracts.js";

export const deviceEndpoint = (value: string) => AI_LOCAL_ENDPOINTS.some(base => base === value);
/** Reads the fixed local service's advertised IDs. This operation never loads a model or sends a prompt. */
export async function readInstalledModels(baseUrl: string, limit?: number, observe?: Parameters<typeof parseModelList>[4]): Promise<AiModelsResult> {
  if (!deviceEndpoint(baseUrl)) throw new AiConnectionError("egress_denied");
  return new Promise((resolve, reject) => {
    const query = get({
      hostname: "127.0.0.1", family: 4, port: new URL(baseUrl).port, path: "/v1/models",
      agent: false, signal: AbortSignal.timeout(4000), maxHeaderSize: 16 * 1024, headers: { accept: "application/json" },
    }, async response => {
      try {
        if (response.statusCode === 401 || response.statusCode === 403) throw new AiConnectionError("provider_auth_failed");
        if (response.statusCode !== 200 || (response.headers["content-encoding"] ?? "identity") !== "identity") {
          throw new AiConnectionError("provider_response_invalid");
        }
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const part of response) {
          size += part.length;
          if (size > 256 * 1024) throw new AiConnectionError("provider_response_invalid");
          chunks.push(part);
        }
        resolve(parseModelList(Buffer.concat(chunks), "openai", "", limit, observe));
      } catch (error) { reject(error); }
      finally { response.destroy(); }
    });
    query.on("error", () => reject(new AiConnectionError("connection_failed")));
  });
}

/** A loaded llama.cpp instance reports per-slot n_ctx. Training capacity
 * and the server's aggregate allocation are not request windows. */
export async function inspectInstalledModel(baseUrl:string, modelId:string): Promise<{state:LocalModelState; llamaWindow:number|null}> {
  let matches = 0, tokens: number | null = null;
  try {
    const listing = await readInstalledModels(baseUrl, Infinity, (id,item) => {
      if (id !== modelId) return;
      matches++;
      const meta = item.meta;
      if (item.owned_by !== "llamacpp" || !meta || typeof meta !== "object" || !("n_ctx" in meta)) return;
      const value = meta.n_ctx;
      if (typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2147483647) tokens = value;
    });
    const state = listing.models.some(item => item.id === modelId) ? "ready" : listing.truncated ? "incomplete_list" : "model_missing";
    return {state, llamaWindow: state === "ready" && matches === 1 && !listing.truncated ? tokens : null};
  } catch (error) {
    const code = error instanceof AiConnectionError ? error.code : null;
    return {state:code === "provider_auth_failed" ? "access_denied" : code === "provider_response_invalid" ? "invalid_list" : "unreachable",
      llamaWindow:null};
  }
}

/** One foreground account lease, including its concurrent research branches. */
export function deviceContextReader() {
  let last: { key: string; pending: Promise<number | null> } | undefined;
  return (runId: string, epoch: number, baseUrl: string, modelId: string) => {
    const key = JSON.stringify([runId,epoch,baseUrl,modelId]);
    if (last?.key !== key) last = {key, pending: inspectInstalledModel(baseUrl,modelId).then(info => info.llamaWindow)};
    return last.pending;
  };
}

export async function checkInstalledModel(baseUrl: string, modelId: string): Promise<LocalModelState> {
  return (await inspectInstalledModel(baseUrl,modelId)).state;
}

const denied = (): never => { throw new AiConnectionError("egress_denied"); };

interface LocalRequest {
  wire: Readonly<AiAgentWire>;
  port: number;
  expires: number;
}

/** The installed Core alone can consume a single validated wire on its numeric loopback socket. */
export class DeviceLoopbackModel {
  private readonly targets = new WeakMap<ApprovedAiAgentTarget, LocalRequest>();

  approve(scope: AiAgentConnectionScope, wire: Readonly<AiAgentWire>, signal: AbortSignal) {
    if (signal.aborted || !deviceEndpoint(scope.baseUrl) || scope.dialect !== "openai" || (!isAiAgentWire(wire) && !isDeviceDecisionWire(wire,scope.baseUrl)) ||
        wire.method !== "POST" || wire.dialect !== "openai" || wire.endpoint !== "chat/completions") return denied();
    const { origin, port } = new URL(scope.baseUrl);
    const target = Object.freeze({ origin, accountId: scope.accountId, profileId: scope.profileId,
      profileRevision: scope.profileRevision, credentialRevision: scope.credentialRevision, dialect: scope.dialect }) as ApprovedAiAgentTarget;
    this.targets.set(target, { wire, port: Number(port), expires: Date.now() + (wire.timeLimitMs ?? AI_DISCOVERY_TIME_LIMIT_MS) });
    return target;
  }

  has(target: ApprovedAiAgentTarget) { return this.targets.has(target); }

  post(target: ApprovedAiAgentTarget, secret: string, signal: AbortSignal): Promise<Buffer> {
    return this.send(target,secret,signal);
  }

  async stream(target: ApprovedAiAgentTarget, secret: string, signal: AbortSignal, sink: AiStreamSink): Promise<void> {
    await this.send(target,secret,signal,sink);
  }

  private async send(target: ApprovedAiAgentTarget, secret: string, signal: AbortSignal, sink?: AiStreamSink): Promise<Buffer> {
    const pin = this.targets.get(target);
    this.targets.delete(target);
    if (!pin || pin.wire.stream !== !!sink || secret !== "" || signal.aborted || pin.expires <= Date.now()) return denied();
    const deadline = pin.wire.timeLimitMs === null ? signal : AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, pin.expires - Date.now()))]);
    return new Promise<Buffer>((resolve, reject) => {
      const req = request({
        hostname: "127.0.0.1", family: 4, port: pin.port, path: "/v1/chat/completions", method: "POST",
        agent: false, signal: deadline, maxHeaderSize: 16 * 1024,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(pin.wire.body), accept: sink ? "text/event-stream" : "application/json", "accept-encoding":"identity" },
      }, res => {
        const status = res.statusCode ?? 0;
        if (status !== 200 ||
          (sink && !/^text\/event-stream(?:\s*;|$)/iu.test(res.headers["content-type"] ?? "")) ||
          (res.headers["content-encoding"] && res.headers["content-encoding"] !== "identity")) {
          reject(new AiConnectionError(status >= 300 && status < 400 ? "provider_redirect_refused" : "provider_response_invalid", status >= 300 && status <= 599 ? status : undefined));
          res.destroy();
          return;
        }
        let size = 0;
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          if (res.destroyed) return;
          size += chunk.length;
          if (size > pin.wire.maxResponseBytes) {
            reject(new AiConnectionError("provider_response_invalid"));
            res.destroy();
            return;
          }
          if (sink) {
            try {
              if (sink.bytes(chunk) === "done") { resolve(Buffer.alloc(0)); res.destroy(); }
            } catch {
              reject(new AiConnectionError(signal.aborted ? "connection_cancelled" : "provider_response_invalid"));
              res.destroy();
            }
          } else chunks.push(chunk);
        });
        const incomplete = () => {
          const error = new AiConnectionError(signal.aborted ? "connection_cancelled" : deadline.aborted ? "connection_timeout" : "connection_failed");
          if (error.code === "connection_failed") error.interruptedDeviceResponse = true;
          reject(error);
        };
        res.on("end", () => {
          if (!res.complete || deadline.aborted) return incomplete();
          try { sink?.end(); resolve(sink ? Buffer.alloc(0) : Buffer.concat(chunks,size)); }
          catch { reject(new AiConnectionError("provider_response_invalid")); }
        });
        res.on("error", incomplete);
        res.on("aborted", incomplete);
      });
      req.on("error", error => {
        if (signal.aborted) reject(new AiConnectionError("connection_cancelled"));
        else if (deadline.aborted || error instanceof AiConnectionError && error.code === "connection_timeout")
          reject(new AiConnectionError("connection_timeout"));
        else {
          const failed = new AiConnectionError("connection_failed");
          // No server listens there, so nothing was sent. It may still be starting.
          if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") failed.beforeRequest = true;
          reject(failed);
        }
      });
      req.end(pin.wire.body);
    });
  }
}
