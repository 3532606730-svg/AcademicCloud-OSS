import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { AiConnectionError } from "../ai-gateway/connection-ports.js";
import { isPublicAiAddress, NodeAiAddressResolver, type AiAddressResolver } from "../ai-gateway/egress-policy.js";
import { isCrossrefJournalRequest, isGeneralizedOpenSourceRequest, isOpenScholarlyHtmlRequest, isPublicFindingListRequest, isImperialCatalogueRequest, isPalaceCatalogueRequest, isRailwayCatalogueRequest, ResearchSourceRequestError, sourceRequestBudgets, type ApprovedSourceTarget, type SourceEgressPort, type SourceRequestScope } from "./ports.js";

interface PinnedSourceTarget {
  hostname: string; hostHeader: string; port: number; path: string; address: string; family: 4 | 6; expiresAt: number;
  scope: Readonly<SourceRequestScope>;
}
const issuedTargets = new WeakMap<ApprovedSourceTarget, Readonly<PinnedSourceTarget>>();
const headers = [null, "authorization-bearer", "x-api-key", "api-key", "x-apikey"] as const;
function check(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason instanceof ResearchSourceRequestError ? signal.reason : new ResearchSourceRequestError("cancelled");
}

/** A single consume removes the authority even when a caller supplies a mismatched or expired target. */
export function consumeApprovedSourceTarget(target: ApprovedSourceTarget, now: number): Readonly<PinnedSourceTarget> {
  const pin = issuedTargets.get(target);
  issuedTargets.delete(target);
  if (!pin || !Number.isFinite(now) || pin.expiresAt <= now
    || target.accountId !== pin.scope.accountId || target.sourceAccountId !== pin.scope.sourceAccountId
    || target.sourceAccountRevision !== pin.scope.sourceAccountRevision || target.definitionId !== pin.scope.definitionId
    || target.definitionRevision !== pin.scope.definitionRevision || target.credentialRevision !== pin.scope.credentialRevision
    || target.origin !== pin.scope.origin || target.authHeader !== pin.scope.authHeader) throw new ResearchSourceRequestError("egress_denied");
  return pin;
}

// On Windows the native resolver honors per-interface DNS and VPN configuration. Every returned
// address still passes the shared public-address check below before a single address is pinned.
const windowsSourceResolver: AiAddressResolver = {
  async resolve(hostname, signal) {
    signal.throwIfAborted();
    const addresses = await lookup(hostname, { all: true, order: "verbatim" });
    signal.throwIfAborted();
    return addresses.map(({ address, family }) => {
      if (family !== 4 && family !== 6) throw new ResearchSourceRequestError("egress_denied");
      return { address, family };
    });
  },
};

export class PublicSourceEgress implements SourceEgressPort {
  constructor(private readonly resolver: AiAddressResolver = process.platform === "win32" ? windowsSourceResolver : new NodeAiAddressResolver(),
    private readonly now: () => number = Date.now) {}

  async approve(source: SourceRequestScope, signal: AbortSignal): Promise<ApprovedSourceTarget> {
    const scope = { ...source }, started = this.now();
    check(signal);
    let url: URL;
    try {
      url = new URL(scope.baseUrl);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || scope.baseUrl.length > 2048
        || url.origin !== scope.origin || (!headers.includes(scope.authHeader as (typeof headers)[number]) && !(scope.definitionId === "public_web" && scope.authHeader === "x-subscription-token"))
        || ![scope.accountId, scope.sourceAccountId, scope.definitionId].every((id) => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(id))
        || ![scope.sourceAccountRevision, scope.definitionRevision].every((revision) => Number.isSafeInteger(revision) && revision >= 1)
        || !Number.isSafeInteger(scope.credentialRevision) || scope.credentialRevision < 0 || !Number.isFinite(started)
        || !Number.isFinite(scope.deadlineAt) || scope.deadlineAt <= started || scope.deadlineAt > started + sourceRequestBudgets(scope).total
        || typeof scope.path !== "string" || !scope.path.startsWith("/") || scope.path.startsWith("//")
        || (scope.responseFormat !== undefined && scope.responseFormat !== "json" && scope.responseFormat !== "jats_xml" && scope.responseFormat !== "iiif_manifest_v3" && scope.responseFormat !== "feed_xml" && scope.responseFormat !== "webpage_html" && scope.responseFormat !== "catalog_html")
        || (scope.responseFormat === "webpage_html" && (scope.authHeader !== null || scope.definitionId !== "public_web"))
        || (scope.responseFormat === "catalog_html" && !isPublicFindingListRequest(scope) && !isRailwayCatalogueRequest(scope) && !isPalaceCatalogueRequest(scope) && !isImperialCatalogueRequest(scope) && !isOpenScholarlyHtmlRequest(scope))
        || (scope.responseFormat === "feed_xml" && scope.authHeader !== null)
        || (scope.responseFormat === "jats_xml" && (scope.baseUrl !== "https://www.ebi.ac.uk/europepmc/webservices/rest"
          || scope.authHeader !== null || !/^\/europepmc\/webservices\/rest\/PMC[1-9][0-9]{0,11}\/fullTextXML$/u.test(scope.path)))
        || (scope.responseFormat === "iiif_manifest_v3" && (scope.baseUrl !== "https://www.loc.gov"
          || scope.authHeader !== null || scope.path.includes("..")
          || !/^\/item\/[A-Za-z0-9][A-Za-z0-9._-]{1,63}\/manifest\.json$/u.test(scope.path)))
        || /[\u0000-\u0020\u007f-\u009f\\#]/u.test(scope.path) || /%(?![0-9a-f]{2})/iu.test(scope.path)) throw new Error();
      const destination = new URL(scope.path, url.origin);
      if (destination.origin !== url.origin || `${destination.pathname}${destination.search}` !== scope.path) throw new Error();
    } catch { throw new ResearchSourceRequestError("egress_denied"); }
    const hostname = url.hostname, policyHost = hostname.toLowerCase().replace(/\.$/u, "");
    if (!policyHost.includes(".") || policyHost.startsWith("[") || /(?:^|\.)(?:localhost|local|internal)$/u.test(policyHost) || policyHost.endsWith(".home.arpa")) {
      throw new ResearchSourceRequestError("egress_denied");
    }
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const dnsTimeout = isCrossrefJournalRequest(scope) || isGeneralizedOpenSourceRequest(scope) ? 8000 : 2000;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, Math.max(1, Math.min(dnsTimeout, scope.deadlineAt - this.now())));
    let rejectAbort: ((error: ResearchSourceRequestError) => void) | undefined;
    const rejectCancelled = () => rejectAbort?.(new ResearchSourceRequestError(timedOut ? "timeout" : "cancelled"));
    const cancelled = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
    controller.signal.addEventListener("abort", rejectCancelled, { once: true });
    if (signal.aborted) abort();
    try {
      const literalFamily = isIP(hostname);
      const addresses = await Promise.race([
        literalFamily ? Promise.resolve([{ address: hostname, family: literalFamily as 4 | 6 }]) : this.resolver.resolve(hostname, controller.signal), cancelled,
      ]);
      check(signal);
      if (this.now() >= scope.deadlineAt) throw new ResearchSourceRequestError("timeout");
      if (controller.signal.aborted) throw new ResearchSourceRequestError(timedOut ? "timeout" : "cancelled");
      if (!Array.isArray(addresses) || !addresses.length || addresses.length > 64 || !addresses.every(isPublicAiAddress)) throw new ResearchSourceRequestError("egress_denied");
      const selected = addresses[0]!;
      const target = Object.freeze({ accountId: scope.accountId, sourceAccountId: scope.sourceAccountId, sourceAccountRevision: scope.sourceAccountRevision,
        definitionId: scope.definitionId, definitionRevision: scope.definitionRevision, credentialRevision: scope.credentialRevision,
        origin: scope.origin, authHeader: scope.authHeader }) as ApprovedSourceTarget;
      issuedTargets.set(target, Object.freeze({ hostname, hostHeader: url.host, port: Number(url.port || 443), path: scope.path,
        address: selected.address, family: selected.family, expiresAt: scope.deadlineAt, scope: Object.freeze(scope) }));
      return target;
    } catch (error) {
      if (error instanceof ResearchSourceRequestError) throw error;
      if (error instanceof AiConnectionError) throw new ResearchSourceRequestError(error.code === "connection_timeout" ? "timeout" : error.code === "connection_cancelled" ? "cancelled" : "egress_denied");
      throw new ResearchSourceRequestError(timedOut ? "timeout" : signal.aborted ? "cancelled" : "egress_denied");
    } finally {
      clearTimeout(timer); signal.removeEventListener("abort", abort); controller.signal.removeEventListener("abort", rejectCancelled);
    }
  }
}
