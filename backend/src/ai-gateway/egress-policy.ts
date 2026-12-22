import { lookup, Resolver } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { isOfficialDeepSeekFlash, isOpenAiPlatform, type AiDialect, type ApprovedAiTarget } from "./contracts.js";
import { AI_DISCOVERY_MODEL_LIMIT, AiConnectionError, type AiConnectionScope, type AiEgressPort,
  type AiNativeModelsScope, type ApprovedAiNativeModelsTarget } from "./connection-ports.js";
import type { AiNativeProbeScope, AiProbeChallenge, AiProbeEgressPort, ApprovedAiNativeProbeTarget } from "./probe-ports.js";
import { aiNativeProbeEndpoint, aiProbeEndpoint, createAiNativeProbeWire, createAiProbeWire, isAiNativeProbeWire,
  type AiNativeProbeWire, type AiProbeWire } from "./probe-wire.js";
import { isAiExecutionWire, type AiExecutionWire } from "./execution-wire.js";
import { isAiAgentWire, type AiAgentWire } from "./agent-wire.js";
import type { AiAgentConnectionScope, AiAgentDialect, AiAgentEgressPort, ApprovedAiAgentTarget } from "./agent-ports.js";

export interface AiResolvedAddress { address: string; family: 4 | 6 }
export interface AiAddressResolver {
  resolve(hostname: string, signal: AbortSignal): Promise<readonly AiResolvedAddress[]>;
}
type PinnedProbe = Readonly<AiProbeWire | AiNativeProbeWire>;
interface PinnedTarget {
  hostname: string; hostHeader: string; port: number; path: string; address: string; family: 4 | 6; expiresAt: number;
  /** Every address this hostname resolved to, in resolver order, all validated public. A transport may try the next one when the
   * first cannot be reached at all; the certificate check still binds the connection to the hostname, never to an address. */
  addresses: readonly Readonly<AiResolvedAddress>[];
  /** Decides how the transport presents the key; it always comes from the saved protocol. */
  dialect: AiAgentDialect;
  probe?: PinnedProbe;
  probeAttemptId?: string;
  execution?: Readonly<AiExecutionWire>;
  agent?: Readonly<AiAgentWire>;
  nativeModels?: true;
}
/** Use one fixed page. Never send a provider-supplied page token back out. */
const MODELS_ENDPOINT: Record<AiAgentDialect, string> = {
  openai: "models", anthropic: "v1/models?limit=1000", openai_responses: "models", google_gemini: `models?pageSize=${AI_DISCOVERY_MODEL_LIMIT}`,
};
const EXECUTION_ENDPOINT: Record<AiDialect, AiExecutionWire["endpoint"]> = { openai: "chat/completions", anthropic: "v1/messages" };
type ApprovedTarget = ApprovedAiTarget | ApprovedAiAgentTarget | ApprovedAiNativeModelsTarget | ApprovedAiNativeProbeTarget;
const issuedTargets = new WeakMap<ApprovedTarget, Readonly<PinnedTarget>>();
const blockedV4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blockedV4.addSubnet(address, prefix, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new BlockList();
// Conservative global-unicast policy excludes IETF protocol assignments, 6to4 and documentation.
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  blockedV6.addSubnet(address, prefix, "ipv6");
}

/** Local proxies in tunnel mode (Clash, sing-box and others) answer DNS with 198.18.0.0/15 and forward by hostname. On the researcher's own
 * computer this is the way to the service. TLS still has to prove the hostname. A written-out address and a server never use this range. */
const tunnelV4 = new BlockList();
tunnelV4.addSubnet("198.18.0.0", 15, "ipv4");
export const isDeviceAiAddress = (item: AiResolvedAddress): boolean => isPublicAiAddress(item)
  || item.family === 4 && isIP(item.address) === 4 && tunnelV4.check(item.address, "ipv4");
export function isPublicAiAddress(item: AiResolvedAddress): boolean {
  if (typeof item.address !== "string" || item.address.includes("%") || isIP(item.address) !== item.family) return false;
  return item.family === 4 ? !blockedV4.check(item.address, "ipv4")
    : item.family === 6 && globalV6.check(item.address, "ipv6") && !blockedV6.check(item.address, "ipv6");
}
function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

export const AI_DISCOVERY_TIME_LIMIT_MS = 20_000;
const AI_DNS_LOOKUP_TIMEOUT_MS = 4000;

/** Each lookup owns its Resolver: cancelling one account cannot cancel another lookup. */
export class NodeAiAddressResolver implements AiAddressResolver {
  async resolve(hostname: string, signal: AbortSignal): Promise<readonly AiResolvedAddress[]> {
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    const resolver = new Resolver({ timeout: AI_DNS_LOOKUP_TIMEOUT_MS, tries: 1 });
    const cancel = () => resolver.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const results = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
      if (signal.aborted) throw new AiConnectionError("connection_cancelled");
      const addresses: AiResolvedAddress[] = [];
      for (let index = 0; index < results.length; index++) {
        const result = results[index]!;
        if (result.status === "fulfilled") {
          addresses.push(...result.value.map((address) => ({ address, family: index === 0 ? 4 as const : 6 as const })));
        } else if (!["ENODATA", "ENOTFOUND"].includes(errorCode(result.reason) ?? "")) {
          throw new AiConnectionError(errorCode(result.reason) === "ETIMEOUT" ? "connection_timeout" : "egress_denied");
        }
      }
      return addresses;
    } finally { signal.removeEventListener("abort", cancel); resolver.cancel(); }
  }
}

/** Consumed by the transport only. A structural cast/copy never grants network authority. */
export function consumeApprovedAiTarget(target: ApprovedTarget, now: number,
  kind: "models" | "native_models" | "probe" | "stream" | "native_probe" | "native_probe_stream"
    | "execution" | "execution_stream" | "agent" | "agent_stream" = "models"): Readonly<PinnedTarget> {
  const details = issuedTargets.get(target);
  issuedTargets.delete(target);
  const probe = details?.probe;
  const nativeProbe = isAiNativeProbeWire(probe) ? probe : undefined;
  const legacyProbe = probe && !isAiNativeProbeWire(probe) ? probe : undefined;
  const targetKind = nativeProbe ? "native_probe" : details?.nativeModels ? "native_models" : undefined;
  if (!details || !Number.isFinite(now) || details.expiresAt <= now
    || (details.agent ? details.agent.stream ? "agent_stream" : "agent"
      : details.execution ? details.execution.stream ? "execution_stream" : "execution"
      : nativeProbe ? nativeProbe.challenge.capability === "stream" ? "native_probe_stream" : "native_probe"
      : legacyProbe ? legacyProbe.challenge.capability === "stream" ? "stream" : "probe"
      : details.nativeModels ? "native_models" : "models") !== kind
    || target.dialect !== details.dialect
    || ("kind" in target ? target.kind : undefined) !== targetKind
    || (details.execution && (!isAiExecutionWire(details.execution) || details.execution.method !== "POST" || details.execution.dialect !== details.dialect
      || details.execution.endpoint !== EXECUTION_ENDPOINT[details.execution.dialect]))
    || (details.agent && (!isAiAgentWire(details.agent) || details.agent.method !== "POST" || details.agent.dialect !== details.dialect))
    || ("probeCapability" in target ? target.probeCapability : undefined) !== probe?.challenge.capability
    || (probe && (probe.method !== "POST" || probe.dialect !== details.dialect))
    || (legacyProbe && (legacyProbe.kind !== `probe_${legacyProbe.challenge.capability}`
      || legacyProbe.endpoint !== aiProbeEndpoint(legacyProbe.dialect, legacyProbe.challenge.capability)))
    || (nativeProbe && (nativeProbe.kind !== `native_probe_${nativeProbe.challenge.capability}`
      || nativeProbe.endpoint !== aiNativeProbeEndpoint(nativeProbe.dialect, nativeProbe.challenge)))) throw new AiConnectionError("egress_denied");
  return details;
}

// On Windows the native OS resolver honors per-interface DNS and VPN settings instead of c-ares's
// 127.0.0.1 fallback. Every returned address still passes isPublicAiAddress before pinning.
const windowsAiResolver: AiAddressResolver = {
  async resolve(hostname, signal) {
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    const addresses = await lookup(hostname, { all: true, order: "verbatim" });
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    return addresses.map(({ address, family }) => {
      if (family !== 4 && family !== 6) throw new AiConnectionError("egress_denied");
      return { address, family };
    });
  },
};

/** The desktop runs on Windows, the hosted Core on Linux. */
export const systemAiResolver = (): AiAddressResolver => process.platform === "win32" ? windowsAiResolver : new NodeAiAddressResolver();
export const permittedAiAddress = process.platform === "win32" ? isDeviceAiAddress : isPublicAiAddress;

export class PublicAiEgress implements AiEgressPort, AiProbeEgressPort, AiAgentEgressPort {
  constructor(
    private readonly resolver: AiAddressResolver = systemAiResolver(),
    private readonly now: () => number = Date.now,
  ) {}

  async approve(scope: AiConnectionScope, signal: AbortSignal): Promise<ApprovedAiTarget> {
    return this.approveOperation(scope, signal);
  }

  async approveNativeModels(scope: AiNativeModelsScope, signal: AbortSignal): Promise<ApprovedAiNativeModelsTarget> {
    return this.approveOperation(scope, signal, undefined, undefined, undefined, true);
  }

  async approveProbe(scope: AiConnectionScope, challenge: AiProbeChallenge, signal: AbortSignal, attemptId?: string): Promise<ApprovedAiTarget> {
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    if (scope.dialect !== "openai" && scope.dialect !== "anthropic") throw new AiConnectionError("egress_denied");
    if (attemptId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/u.test(attemptId)) throw new AiConnectionError("egress_denied");
    const documentedDeepSeekChat = scope.dialect === "openai" && isOfficialDeepSeekFlash(scope.dialect, scope.baseUrl, challenge.modelId);
    const target = await this.approveOperation(scope, signal, createAiProbeWire(challenge, scope.dialect, documentedDeepSeekChat, isOpenAiPlatform(scope.baseUrl)));
    if (attemptId !== undefined) issuedTargets.set(target, Object.freeze({ ...issuedTargets.get(target)!, probeAttemptId: attemptId }));
    return target;
  }

  async approveNativeProbe(scope: AiNativeProbeScope, challenge: AiProbeChallenge, signal: AbortSignal): Promise<ApprovedAiNativeProbeTarget> {
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    return this.approveOperation(scope, signal, createAiNativeProbeWire(challenge, scope.dialect));
  }

  /** Only wires built by createAiExecutionWire for the scope's own dialect are accepted; the scope supplies the saved origin and path. */
  async approveExecution(scope: AiConnectionScope, wire: Readonly<AiExecutionWire>, signal: AbortSignal): Promise<ApprovedAiTarget> {
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    if (!isAiExecutionWire(wire) || wire.dialect !== scope.dialect) throw new AiConnectionError("egress_denied");
    return this.approveOperation(scope, signal, undefined, wire);
  }

  /** Separate internal Agent operation. No public route or run authorization is
   * granted here; the Core provider step must enforce those before calling it.
   */
  async approveAgent(scope: AiAgentConnectionScope, wire: Readonly<AiAgentWire>, signal: AbortSignal): Promise<ApprovedAiAgentTarget> {
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    if (!isAiAgentWire(wire) || wire.dialect !== scope.dialect) throw new AiConnectionError("egress_denied");
    return this.approveOperation(scope, signal, undefined, undefined, wire);
  }

  private approveOperation(source: AiConnectionScope, signal: AbortSignal, probe?: Readonly<AiProbeWire>, execution?: Readonly<AiExecutionWire>): Promise<ApprovedAiTarget>;
  private approveOperation(source: AiNativeProbeScope, signal: AbortSignal, probe: Readonly<AiNativeProbeWire>): Promise<ApprovedAiNativeProbeTarget>;
  private approveOperation(source: AiAgentConnectionScope, signal: AbortSignal, probe: undefined, execution: undefined, agent: Readonly<AiAgentWire>): Promise<ApprovedAiAgentTarget>;
  private approveOperation(source: AiNativeModelsScope, signal: AbortSignal, probe: undefined, execution: undefined, agent: undefined,
    nativeModels: true): Promise<ApprovedAiNativeModelsTarget>;
  private async approveOperation(source: AiAgentConnectionScope, signal: AbortSignal, probe?: PinnedProbe, execution?: Readonly<AiExecutionWire>,
    agent?: Readonly<AiAgentWire>, nativeModels?: true): Promise<ApprovedTarget> {
    const scope = { ...source };
    if (signal.aborted) throw new AiConnectionError("connection_cancelled");
    const started = this.now();
    const nativeProbe = isAiNativeProbeWire(probe);
    let url: URL;
    try {
      url = new URL(scope.baseUrl);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || scope.baseUrl.length > 2048
        || (probe && probe.dialect !== scope.dialect)
        || (!agent && (nativeModels || nativeProbe ? scope.dialect !== "openai_responses" && scope.dialect !== "google_gemini"
          : scope.dialect !== "openai" && scope.dialect !== "anthropic"))
        || typeof scope.accountId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(scope.accountId)
        || typeof scope.profileId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(scope.profileId)
        || !Number.isSafeInteger(scope.profileRevision) || scope.profileRevision < 1
        || !Number.isSafeInteger(scope.credentialRevision) || scope.credentialRevision < 0 || !Number.isFinite(started)) throw new Error();
    } catch { throw new AiConnectionError("egress_denied"); }
    const hostname = url.hostname;
    const policyHost = hostname.toLowerCase().replace(/\.$/u, "");
    if (!policyHost.includes(".") || policyHost.startsWith("[") || /(?:^|\.)(?:localhost|local|internal)$/u.test(policyHost) || policyHost.endsWith(".home.arpa")) {
      throw new AiConnectionError("egress_denied");
    }
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, AI_DNS_LOOKUP_TIMEOUT_MS);
    let rejectAbort: ((error: AiConnectionError) => void) | undefined;
    const rejectCancelled = () => rejectAbort?.(new AiConnectionError(timedOut ? "connection_timeout" : "connection_cancelled"));
    const cancelled = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
    controller.signal.addEventListener("abort", rejectCancelled, { once: true });
    try {
      const literalFamily = isIP(hostname);
      const addresses = await Promise.race([
        literalFamily ? Promise.resolve([{ address: hostname, family: literalFamily as 4 | 6 }]) : this.resolver.resolve(hostname, controller.signal),
        cancelled,
      ]);
      if (signal.aborted || controller.signal.aborted) throw new AiConnectionError(timedOut ? "connection_timeout" : "connection_cancelled");
      if (!Array.isArray(addresses) || !addresses.length || addresses.length > 64 || !addresses.every(literalFamily ? isPublicAiAddress : permittedAiAddress)) throw new AiConnectionError("egress_denied");
      const selected = addresses[0]!;
      // Bounded on purpose: a resolver answer may carry dozens of addresses, and a step must not spend its deadline dialling them.
      const candidates = Object.freeze(addresses.slice(0, 4).map((entry) => Object.freeze({ address: entry.address, family: entry.family })));
      const target = Object.freeze({ accountId: scope.accountId, profileId: scope.profileId, profileRevision: scope.profileRevision,
        credentialRevision: scope.credentialRevision, origin: url.origin, dialect: scope.dialect,
        ...(probe ? { probeCapability: probe.challenge.capability } : {}),
        ...(nativeProbe ? { kind: "native_probe" } : nativeModels ? { kind: "native_models" } : {}) }) as ApprovedTarget;
      issuedTargets.set(target, Object.freeze({ hostname, hostHeader: url.host, port: Number(url.port || 443), dialect: scope.dialect,
        path: `${url.pathname.replace(/\/+$/u, "")}/${probe?.endpoint ?? execution?.endpoint ?? agent?.endpoint ?? MODELS_ENDPOINT[scope.dialect]}`,
        address: selected.address, family: selected.family, addresses: candidates, expiresAt: started + (probe?.timeLimitMs ?? execution?.timeLimitMs ?? agent?.timeLimitMs ?? AI_DISCOVERY_TIME_LIMIT_MS),
        ...(probe ? { probe } : {}), ...(execution ? { execution } : {}), ...(agent ? { agent } : {}), ...(nativeModels ? { nativeModels } : {}) }));
      return target;
    } catch (error) {
      if (error instanceof AiConnectionError) throw error;
      throw new AiConnectionError(timedOut ? "connection_timeout" : signal.aborted ? "connection_cancelled" : "egress_denied");
    } finally {
      clearTimeout(timer); signal.removeEventListener("abort", abort); controller.signal.removeEventListener("abort", rejectCancelled);
    }
  }
}
