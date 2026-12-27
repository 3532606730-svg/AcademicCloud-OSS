import { createHash } from "node:crypto";

const accountActions = new Set(["/api/auth/login", "/api/auth/logout", "/api/auth/register", "/api/auth/credential-reset"]);
const pending = new WeakMap();
const forbidden = () => ({ status: 403, body: { error: "forbidden" } });
const unavailable = () => ({ status: 503, body: { error: "service_unreachable" } });
const deviceOnly = () => ({ status: 200, body: { deviceSignedOut: true, cloudSession: "unconfirmed" } });

async function submit(session, origin, path, body) {
  try {
    const response = await session.fetch(origin + path, { method: "POST", credentials: "include", redirect: "error",
      cache: "no-store", bypassCustomProtocolHandlers: true, signal: AbortSignal.timeout(path === "/api/auth/logout" ? 3000 : 15000),
      headers: { origin, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body }) });
    if (response.status === 204) return { status: 204, body: null };
    if (!response.headers.get("content-type")?.includes("application/json")) return { status: 502, body: { error: "service_unavailable" } };
    return { status: response.status, body: await response.json() };
  } catch { return unavailable(); }
}

// Only native navigation supplies the host and frame. Serialize cookie-changing operations so
// an old logout response cannot clear a newer login. The fingerprint never enters the renderer.
export async function cloudAccountAction(session, origin, trusted, input, { offline } = {}) {
  if (!trusted() || !input || !accountActions.has(input.path) ||
    Object.keys(input).some(key => !["path", "body"].includes(key))) return forbidden();
  const { path, body } = input;
  if (body !== undefined && (typeof body !== "string" || Buffer.byteLength(body) > 32768)) {
    return { status: 400, body: { error: "invalid_request" } };
  }
  const logout = path === "/api/auth/logout" && offline;
  const initial = logout ? offline.cookieBinding().then(binding => ({ binding }), () => null) : null;
  const previous = pending.get(session) ?? Promise.resolve();
  const operation = previous.then(async () => {
    if (!trusted()) return forbidden();
    if (!logout) {
      const result = await submit(session, origin, path, body);
      return trusted() ? result : forbidden();
    }
    const snapshot = await initial;
    if (!snapshot) return unavailable();
    const current = await offline.cookieBinding();
    if (!trusted()) return forbidden();
    if (current?.key !== snapshot.binding?.key) return { status: 409, body: { error: "session_changed" } };
    if (!current) return await offline.clearCookie(null) ? deviceOnly() : unavailable();
    const revoked = await offline.revoke(current.key);
    const afterRevoke = await offline.cookieBinding();
    if (afterRevoke?.key !== current.key) return { status: 409, body: { error: "session_changed" } };
    const result = await submit(session, origin, path, body);
    if (!await offline.clearCookie(current) || !revoked) return unavailable();
    if (!trusted()) return forbidden();
    return result.status === 204 ? result : deviceOnly();
  }).catch(unavailable);
  const finished = operation.then(() => {});
  pending.set(session, finished);
  try { return await operation; }
  finally { if (pending.get(session) === finished) pending.delete(session); }
}

export function sessionCookieMatches(origin, header, bindingKey) {
  const name = origin.startsWith("https:") ? "__Host-ac_session=" : "ac_session=";
  if (typeof header !== "string" || !header.startsWith(name)) return false;
  const secret = header.slice(name.length);
  return /^[A-Za-z0-9_-]+$/u.test(secret) &&
    createHash("sha256").update(origin).update("\0").update(secret).digest("hex") === bindingKey;
}

/** Consume the stream once and cap the decoded payload even if the server omits Content-Length. */
export async function readBoundedJson(response, maxBytes) {
  if (!response.body || !response.headers.get("content-type")?.toLowerCase().includes("application/json")) {
    await response.body?.cancel();
    throw new SyntaxError("invalid_json_response");
  }
  const reader=response.body.getReader(),chunks=[];
  let size=0;
  try {
    if (Number(response.headers.get("content-length"))>maxBytes) throw new RangeError("response_too_large");
    for (;;) {
      const {done,value}=await reader.read();
      if (done) break;
      size+=value.byteLength;
      if (size>maxBytes) throw new RangeError("response_too_large");
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks,size)));
  } finally {await reader.cancel().catch(()=>{});reader.releaseLock();}
}

// A missing protocol alone is ambiguous. Require a Core request ID and a known incompatible operation.
export function unversionedCore(response) {
  return !response.headers.has("x-ac-workstation-protocol") &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(response.headers.get("x-request-id") ?? "");
}

// Callers select a fixed first-party route. All online account operations use the same cookie and response checks.
export async function requestAccountJson({path,method,body,origin,authority,fetchImpl,cookieHeader,current,maxResponseBytes,signal,requiresProtocol=false}) {
  const failure=(statusCode,error)=>({statusCode,body:{error}});
  try {
    signal?.throwIfAborted();
    const cookie=await cookieHeader?.();
    if (!sessionCookieMatches(origin,cookie,authority.binding?.key) || !await current()) return failure(404,"not_found");
    const response=await fetchImpl(origin+path,{method,cache:"no-store",redirect:"error",signal,
      headers:{origin,cookie,"x-ac-workspace-account":authority.accountId,accept:"application/json",
        ...(body!==undefined && {"content-type":"application/json"})},...(body!==undefined && {body})});
    let value;
    try {value=await readBoundedJson(response,maxResponseBytes);}
    catch {return await current() ? failure(response.ok ? 502 : response.status,"service_unavailable") : failure(404,"not_found");}
    if (signal?.aborted || !await current()) return failure(404,"not_found");
    if (requiresProtocol && unversionedCore(response) && (path.endsWith("/selected") || path.endsWith("/metadata/cataloguing-queue/latest")
        ? response.status===404 && value?.error==="not_found"
        : response.status===400 && value?.error==="invalid_request"))
      return {statusCode:response.status,body:{error:"server_upgrade_required"}};
    return {statusCode:response.status,body:value};
  } catch {return failure(503,"service_unreachable");}
}
