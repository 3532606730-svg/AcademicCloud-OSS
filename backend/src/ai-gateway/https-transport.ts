import { Agent, request } from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { checkServerIdentity, connect, type ConnectionOptions, type TLSSocket } from "node:tls";
import type { ApprovedAiTarget } from "./contracts.js";
import type { ApprovedAiAgentTarget } from "./agent-ports.js";
import { AiConnectionError, type ApprovedAiNativeModelsTarget } from "./connection-ports.js";
import { consumeApprovedAiTarget } from "./egress-policy.js";
import type { AiProbeChallenge, ApprovedAiNativeProbeTarget } from "./probe-ports.js";

export type AiTlsDial = (options: ConnectionOptions) => TLSSocket;
export interface AiModelsTransport {
  getModels(target: ApprovedAiTarget, secret: string, signal: AbortSignal): Promise<Buffer>;
  getNativeModels?(target: ApprovedAiNativeModelsTarget, secret: string, signal: AbortSignal): Promise<Buffer>;
}
export interface AiProbeWireResponse { body: Buffer; challenge: Readonly<AiProbeChallenge> }
export interface AiProbeTransport {
  postProbe(target: ApprovedAiTarget, secret: string, signal: AbortSignal): Promise<AiProbeWireResponse>;
}
export interface AiProbeStreamSink {
  start(challenge: Readonly<AiProbeChallenge>): void;
  bytes(chunk: Uint8Array): "continue" | "done";
  end(): void;
}
export interface AiExecutionTransport {
  postExecution(target: ApprovedAiTarget, secret: string, signal: AbortSignal): Promise<Buffer>;
  streamExecution(target: ApprovedAiTarget, secret: string, signal: AbortSignal, sink: AiStreamSink): Promise<void>;
}
export interface AiAgentRequestIdentity { runId: string; stepId: string }
export interface AiAgentTransport {
  postAgent(target: ApprovedAiAgentTarget, secret: string, signal: AbortSignal, identity?: AiAgentRequestIdentity): Promise<Buffer>;
  streamAgent(target: ApprovedAiAgentTarget, secret: string, signal: AbortSignal, sink: AiStreamSink, identity?: AiAgentRequestIdentity): Promise<void>;
}
/** Qualification-only observation of the already consumed, pinned request. No credential is exposed. */
export interface AiHttpsRequestGuard {
  begin(pin: ReturnType<typeof consumeApprovedAiTarget>, streaming: boolean, identity?: AiAgentRequestIdentity): {
    bytes(chunk: Uint8Array): void;
    settled(error: unknown): void;
  };
  /** Lets the observed request move to the next resolved address while nothing of it was written, as unguarded requests do.
   * A qualification guard that counts dials leaves it off. */
  readonly addressFallback?: boolean;
}
/** A handshake not finished by then counts as an address that cannot be reached, so the next address is tried. */
export const AI_CONNECT_TIMEOUT_MS = 10_000;
/** Receives raw response bytes as they arrive; "done" ends the request early. */
export type AiStreamSink = Pick<AiProbeStreamSink, "bytes" | "end">;
export interface AiProbeStreamTransport {
  streamProbe(target: ApprovedAiTarget, secret: string, signal: AbortSignal, sink: AiProbeStreamSink): Promise<void>;
}
export interface AiNativeProbeTransport {
  postNativeProbe(target: ApprovedAiNativeProbeTarget, secret: string, signal: AbortSignal): Promise<AiProbeWireResponse>;
  streamNativeProbe(target: ApprovedAiNativeProbeTarget, secret: string, signal: AbortSignal, sink: AiProbeStreamSink): Promise<void>;
}
const MAX_BODY = 256 * 1024;
/** What services write when the account cannot pay. Several send it with the status for "too many requests" or "bad request". */
export const UNPAID = /insufficient_(?:quota|balance|user_quota)|exceeded_current_quota|billing_(?:error|not_active|hard_limit_reached)|arrearage|account_?overdue|credit balance is too low|"code"\s*:\s*"?1113\b|余额不足|欠费/iu;
const REFUSAL_BYTES = 16 * 1024, REFUSAL_MS = 3_000;
/** Seconds or a date, as HTTP allows. */
export function retryAfter(value: string | undefined, now: number): number | undefined {
  if (!value) return undefined;
  const wait = /^\s*\d+\s*$/u.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(wait) && wait > 0 ? wait : undefined;
}
/**
 * The long-standing API version. Requests use no field that differs in later versions (no sampling parameters,
 * documents only in user turns), and Anthropic-compatible relays recognise this value.
 */
export const AI_ANTHROPIC_VERSION = "2023-06-01";

/** One agent and one TLS connection per consumed target; no proxy or pool reuse. */
export class NodeAiHttpsTransport implements AiModelsTransport, AiProbeTransport, AiProbeStreamTransport, AiNativeProbeTransport, AiExecutionTransport, AiAgentTransport {
  constructor(private readonly dial: AiTlsDial = (options) => connect(options), private readonly now: () => number = Date.now, private readonly guard?: AiHttpsRequestGuard,
    private readonly connectTimeoutMs: number = AI_CONNECT_TIMEOUT_MS) {}

  async getModels(target: ApprovedAiTarget, secret: string, signal: AbortSignal): Promise<Buffer> {
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    const pin = consumeApprovedAiTarget(target, this.now());
    return this.execute(pin, secret, signal);
  }

  async getNativeModels(target: ApprovedAiNativeModelsTarget, secret: string, signal: AbortSignal): Promise<Buffer> {
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    return this.execute(consumeApprovedAiTarget(target, this.now(), "native_models"), secret, signal);
  }

  async postProbe(target: ApprovedAiTarget, secret: string, signal: AbortSignal): Promise<AiProbeWireResponse> {
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    const pin = consumeApprovedAiTarget(target, this.now(), "probe");
    const body = await this.execute(pin, secret, signal);
    return { body, challenge: pin.probe!.challenge };
  }

  async streamProbe(target: ApprovedAiTarget, secret: string, signal: AbortSignal, sink: AiProbeStreamSink): Promise<void> {
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    const pin = consumeApprovedAiTarget(target, this.now(), "stream");
    sink.start(pin.probe!.challenge);
    await this.execute(pin, secret, signal, sink);
  }

  async postNativeProbe(target: ApprovedAiNativeProbeTarget, secret: string, signal: AbortSignal): Promise<AiProbeWireResponse> {
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    const pin = consumeApprovedAiTarget(target, this.now(), "native_probe");
    const body = await this.execute(pin, secret, signal);
    return { body, challenge: pin.probe!.challenge };
  }

  async streamNativeProbe(target: ApprovedAiNativeProbeTarget, secret: string, signal: AbortSignal, sink: AiProbeStreamSink): Promise<void> {
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    const pin = consumeApprovedAiTarget(target, this.now(), "native_probe_stream");
    sink.start(pin.probe!.challenge);
    await this.execute(pin, secret, signal, sink);
  }

  async postExecution(target: ApprovedAiTarget, secret: string, signal: AbortSignal): Promise<Buffer> {
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    return this.execute(consumeApprovedAiTarget(target, this.now(), "execution"), secret, signal);
  }

  async streamExecution(target: ApprovedAiTarget, secret: string, signal: AbortSignal, sink: AiStreamSink): Promise<void> {
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    await this.execute(consumeApprovedAiTarget(target, this.now(), "execution_stream"), secret, signal, sink);
  }

  async postAgent(target: ApprovedAiAgentTarget, secret: string, signal: AbortSignal, identity?: AiAgentRequestIdentity): Promise<Buffer> {
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    return this.execute(consumeApprovedAiTarget(target, this.now(), "agent"), secret, signal, undefined, identity);
  }

  async streamAgent(target: ApprovedAiAgentTarget, secret: string, signal: AbortSignal, sink: AiStreamSink, identity?: AiAgentRequestIdentity): Promise<void> {
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    await this.execute(consumeApprovedAiTarget(target, this.now(), "agent_stream"), secret, signal, sink, identity);
  }

  /**
   * One approval, one request. A hostname may resolve to several addresses and one of them may be a black hole (a resolver answer that
   * accepts no TCP connection at all): the request is then tried on the next pinned address of the same hostname, but only while nothing
   * of it can have left this machine. The handshake completing is the boundary: from that moment node may have written the request, so a
   * failure ends where it is and the step keeps `outcome_unknown` rather than being sent twice. The TLS certificate is still checked
   * against the hostname, never against the address, and the same approval, path, body and headers are reused.
   */
  private async execute(pin: ReturnType<typeof consumeApprovedAiTarget>, secret: string, signal: AbortSignal, sink?: AiStreamSink,
    identity?: AiAgentRequestIdentity): Promise<Buffer> {
    if (!this.guard) return this.sendPinned(pin, secret, signal, sink);
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    const attempt = this.guard.begin(pin, !!sink, identity);
    let body: Buffer;
    try {
      body = await this.sendPinned(pin, secret, signal, sink && {
        bytes(chunk) { attempt.bytes(chunk); return sink.bytes(chunk); }, end() { sink.end(); },
      });
      if (!sink) attempt.bytes(body);
    } catch (error) {
      attempt.settled(error);
      throw error;
    }
    attempt.settled(null);
    return body;
  }

  private async sendPinned(pin: ReturnType<typeof consumeApprovedAiTarget>, secret: string, signal: AbortSignal, sink?: AiStreamSink): Promise<Buffer> {
    const candidates = pin.addresses.length ? pin.addresses : [{ address: pin.address, family: pin.family }];
    let last: unknown;
    const canFallback = !this.guard || this.guard.addressFallback === true;
    for (let index = 0; index < candidates.length; index++) {
      const candidate = candidates[index]!;
      if (signal.aborted) throw new AiConnectionError("connection_cancelled");
      const hasFallback = canFallback && index < candidates.length - 1;
      try { return await this.attempt(pin, secret, signal, sink, candidate.address, hasFallback); }
      catch (error) {
        last = error;
        // Only "nothing of this request was written" may move on: an unconnected address, refused or timed out before the handshake.
        const unwritten = error instanceof AiConnectionError && error.beforeRequest === true
          && (error.code === "connection_failed" || error.code === "connection_timeout");
        if (!canFallback || !unwritten || this.now() >= pin.expiresAt) throw error;
      }
    }
    throw last instanceof Error ? last : new AiConnectionError("connection_failed");
  }

  private async attempt(pin: ReturnType<typeof consumeApprovedAiTarget>, secret: string, signal: AbortSignal, sink: AiStreamSink | undefined,
    address: string, hasFallback: boolean): Promise<Buffer> {
    if (typeof secret !== "string" || !secret.trim() || Buffer.byteLength(secret) > 8192 || /[\u0000-\u001f\u007f]/u.test(secret)) {
      throw new AiConnectionError("connection_failed");
    }
    const operation = pin.probe ?? pin.execution ?? pin.agent;
    const maxBody = operation ? operation.maxResponseBytes : MAX_BODY;
    const idleMs = pin.agent ? null : pin.execution?.idleLimitMs ?? 5000;
    const agent = new Agent({ keepAlive: false, maxSockets: 1, maxFreeSockets: 0, maxCachedSessions: 0, proxyEnv: {} });
    agent.createConnection = () => this.dial({ host: address, port: pin.port, servername: isIP(pin.hostname) ? "" : pin.hostname,
      rejectUnauthorized: true, checkServerIdentity: (_hostname, certificate) => checkServerIdentity(pin.hostname, certificate),
      ALPNProtocols: ["http/1.1"], minVersion: "TLSv1.2" });
    return new Promise<Buffer>((resolve, reject) => {
      // `linked` becomes true once the TLS connection exists, which is when node may start writing the request.
      let linked = false;
      const settle = (error: AiConnectionError | null, body?: Buffer) => {
        if (error && !linked) error.beforeRequest = true;
        if (error) reject(error); else resolve(body!);
      };
      let outgoing: ClientRequest | undefined;
      let incoming: IncomingMessage | undefined;
      let finished = false;
      let idle: ReturnType<typeof setTimeout> | undefined;
      const remainingMs = Math.max(1, pin.expiresAt - this.now());
      // A pin bounds dispatch and connection establishment. A live model stream may run until completion or cancellation.
      const total = pin.agent?.timeLimitMs === null ? undefined : setTimeout(() => finish(new AiConnectionError("connection_timeout")), remainingMs);
      const abort = () => finish(new AiConnectionError("connection_cancelled"));
      const resetIdle = (ms: number | null = idleMs) => {
        if (finished) return;
        clearTimeout(idle);
        if (ms !== null) idle = setTimeout(() => finish(new AiConnectionError("connection_timeout")), ms);
      };
      const finish = (error: AiConnectionError | null, body?: Buffer) => {
        if (finished) return;
        finished = true; clearTimeout(total); clearTimeout(idle); signal.removeEventListener("abort", abort);
        incoming?.destroy(); outgoing?.destroy(); agent.destroy();
        settle(error, body);
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) { abort(); return; }
      // Until the handshake finishes, an address that never answers is not waited on for the OS connect timeout (21 s on Windows, 2 min on Linux).
      // When fallback addresses remain, allow up to 8 s (bounded by half the remaining deadline) so slow TUN/VPN TLS handshakes succeed on the first address while a blackhole still fails over.
      const handshakeMs = hasFallback
        ? Math.min(this.connectTimeoutMs, 8000, Math.max(1, Math.floor(remainingMs / 2)))
        : Math.min(remainingMs, this.connectTimeoutMs);
      resetIdle(handshakeMs);
      // The pinned dialect, never the caller, decides where the key goes.
      const credential = pin.dialect === "anthropic" ? { "x-api-key": secret, "anthropic-version": AI_ANTHROPIC_VERSION }
        : pin.dialect === "google_gemini" ? { "x-goog-api-key": secret } : { Authorization: `Bearer ${secret}` };
      try {
        outgoing = request({ protocol: "https:", hostname: pin.hostname, port: pin.port, path: pin.path, method: operation?.method ?? "GET", agent,
          maxHeaderSize: 16 * 1024, headers: { Host: pin.hostHeader, Accept: sink ? "text/event-stream" : "application/json", "Accept-Encoding": "identity",
            ...credential, Connection: "close", ...(operation ? { "Content-Type": "application/json",
              "Content-Length": String(Buffer.byteLength(operation.body, "utf8")) } : {}) } }, (response) => {
          if (finished) { response.destroy(); return; }
          incoming = response; resetIdle();
          const status = response.statusCode ?? 0;
          // 402: the account behind the key cannot pay (Anthropic `billing_error`, relays' "insufficient balance").
          const code = status >= 300 && status < 400 ? "provider_redirect_refused"
            : status === 401 || status === 402 || status === 403 ? "provider_auth_failed"
            : status === 404 || status === 405 ? operation ? "provider_response_invalid" : "discovery_unavailable"
            : status === 429 ? "provider_rate_limited"
            : status >= 500 && status <= 599 ? "provider_unavailable" : status !== 200 ? "provider_response_invalid" : null;
          if (code) {
            const refused = new AiConnectionError(code, operation ? status : undefined);
            const wait = retryAfter(response.headers["retry-after"], this.now());
            if (operation && wait !== undefined) refused.retryAfterMs = wait;
            if (!operation || (status !== 400 && status !== 403 && status !== 429)) { finish(refused); return; }
            // Only the words tell an empty account from a request that came too fast. They are matched here and never kept.
            let words = "";
            const decide = () => { clearTimeout(limit); finish(UNPAID.test(words) ? new AiConnectionError("provider_auth_failed", 402) : refused); };
            const limit = setTimeout(decide, REFUSAL_MS);
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => { words += chunk; if (words.length >= REFUSAL_BYTES) decide(); });
            for (const event of ["end", "aborted", "error"]) response.on(event, decide);
            return;
          }
          const encoding = response.headers["content-encoding"];
          const length = response.headers["content-length"];
          if (!(sink ? /^text\/event-stream(?:\s*;|$)/iu : /^application\/json(?:\s*;|$)/iu).test(response.headers["content-type"] ?? "")
            || (encoding !== undefined && encoding.trim().toLowerCase() !== "identity")
            || (length !== undefined && (!/^\d+$/u.test(length) || Number(length) > maxBody))) {
            finish(new AiConnectionError("provider_response_invalid")); return;
          }
          let size = 0;
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => {
            if (finished) return;
            resetIdle(); size += chunk.length;
            if (size > maxBody) { finish(new AiConnectionError("provider_response_invalid")); return; }
            if (sink) {
              try { if (sink.bytes(chunk) === "done") finish(null, Buffer.alloc(0)); }
              catch { finish(new AiConnectionError("provider_response_invalid")); }
            } else chunks.push(chunk);
          });
          response.on("end", () => {
            if (!response.complete) finish(new AiConnectionError("connection_failed"));
            else if (sink) {
              try { sink.end(); finish(null, Buffer.alloc(0)); }
              catch { finish(new AiConnectionError("provider_response_invalid")); }
            } else finish(null, Buffer.concat(chunks, size));
          });
          response.on("aborted", () => finish(new AiConnectionError("connection_failed")));
          response.on("error", () => finish(new AiConnectionError("connection_failed")));
        });
        // A non-streaming model can remain silent until its final reply.
        outgoing.on("socket", (socket) => { socket.once("secureConnect", () => { linked = true; resetIdle(operation ? operation.timeLimitMs : idleMs); }); });
        outgoing.on("error", (error: NodeJS.ErrnoException) => finish(new AiConnectionError(
          error.code === "HPE_HEADER_OVERFLOW" ? "provider_response_invalid" : "connection_failed")));
        outgoing.end(operation?.body);
      } catch { finish(new AiConnectionError("connection_failed")); }
    });
  }
}
