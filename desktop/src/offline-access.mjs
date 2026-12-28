import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SealedBookStore } from "./sealed-book-store.mjs";

const leaseMs = 24 * 60 * 60 * 1000;
// Every way in which no connection comes about, such as a proxy that was closed. A wrong certificate is not one of them.
const networkError = /^ERR_(?:INTERNET_DISCONNECTED|NETWORK_(?:CHANGED|IO_SUSPENDED|ACCESS_DENIED)|NAME_(?:NOT_RESOLVED|RESOLUTION_FAILED)|DNS_[A-Z_]+|CONNECTION_[A-Z_]+|ADDRESS_UNREACHABLE|TIMED_OUT|EMPTY_RESPONSE|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|SOCKS_CONNECTION_[A-Z_]+|HTTP2_PING_FAILED)$/u;
export function coreUnavailable(error) {
  if (error?.name === "AbortError" || error instanceof SyntaxError) return false;
  const raw = String(error?.code ?? error?.cause?.code ?? error?.message ?? "");
  // Fetch can resolve after headers and then lose the socket during json().
  if (["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH",
    "EAI_AGAIN", "ENOTFOUND", "ENETDOWN", "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(raw)) return true;
  const code = raw.match(/\bERR_[A-Z0-9_]+\b/u)?.[0];
  return networkError.test(code ?? "") || error?.name === "TimeoutError";
}

/** A gateway that answers because the Core is down says as little about rights as no answer at all. */
export const coreAbsent = status => status === 502 || status === 503 || status === 504;

export function originalCacheKey(origin, accountId, source, checksum) {
  return createHash("sha256").update(JSON.stringify([origin, accountId, source.resourceId, source.sourceId, checksum])).digest("hex");
}

const validId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
const validAccount = validId;
export const validLoginName = value => typeof value === "string" && value.length > 0 && value.length <= 254
  && value.trim() === value && !/[\u0000-\u001f]/u.test(value);
const noAccess = state => ({ state, binding: null, entries: [] });
const sameEdition = (a,b) => ["resourceId","sourceId","artifactId","artifactVersionId"]
  .every(field => validId(a?.[field]) && a[field] === b?.[field]);

function checkedCitation(value, entry) {
  if (!value || !validId(value.libraryId) || value.libraryId !== entry.source.libraryId ||
      !sameEdition(value.source,entry.sourceVersion) || value.source.resourceId !== entry.source.resourceId ||
      value.source.sourceId !== entry.source.sourceId) return null;
  const {libraryId,source,metadataVersion,bibliographyVersion,normalized} = value;
  const item = normalized?.item;
  if (![metadataVersion,bibliographyVersion].every(v => typeof v === "string" && /^[A-Za-z0-9_-]{43}$/u.test(v)) ||
      !["structured","partial"].includes(normalized?.completeness) ||
      !(normalized.materialClass === null || validId(normalized.materialClass)) ||
      item?.id !== source.resourceId || !validId(item.type) ||
      ![item.title,item["title-short"]].every(title => typeof title === "string" && title.trim())) return null;
  try {
    const serialized = JSON.stringify(value);
    if (Buffer.byteLength(serialized) > 256 * 1024) return null;
    return {libraryId,source:entry.sourceVersion,metadataVersion,bibliographyVersion,
      normalized:{item,completeness:normalized.completeness,materialClass:normalized.materialClass}};
  } catch { return null; }
}

function catalogueFields(item) {
  const text = value => typeof value === "string" ? value.trim() : "";
  const authorLabels = Array.isArray(item.author) ? item.author.map(name =>
    text(name?.literal) || [text(name?.given),text(name?.family)].filter(Boolean).join(" ")).filter(Boolean) : [];
  const parts = item.issued?.["date-parts"]?.[0];
  const date = text(item.issued?.raw) || (Array.isArray(parts) && parts.length > 0 && parts.length <= 3 && parts.every(Number.isSafeInteger)
    ? parts.map((part,index)=>index ? String(part).padStart(2,"0") : String(part)).join("-") : null);
  return {title:item.title,authorLabels:authorLabels.length ? authorLabels : null,date};
}

export class DesktopOfflineAccess {
  #denied = new Set();

  constructor({ session, origin, profile, storage, now = Date.now }) {
    this.session = session;
    this.origin = origin;
    this.path = join(profile, "offline-originals.v1");
    this.denials = join(profile, "revoked-sessions.v1");
    this.cookieName = origin.startsWith("https:") ? "__Host-ac_session" : "ac_session";
    this.storage = storage;
    this.now = now;
    this.store = new SealedBookStore(this.path, storage, undefined, "grants");
  }

  #sessionCookies() {
    return this.session.cookies.get({ url: this.origin + "/api/auth/session", name: this.cookieName });
  }

  #cookieKey(value) {
    return createHash("sha256").update(this.origin).update("\0").update(value).digest("hex");
  }

  async cookieBinding() {
    const cookies = await this.#sessionCookies();
    const [cookie] = cookies;
    const expiresAt = Math.floor(Number(cookie?.expirationDate) * 1000);
    if (cookies.length !== 1 || !cookie.httpOnly || !cookie.value || !Number.isSafeInteger(expiresAt) || !(expiresAt > this.now())) return null;
    return { key: this.#cookieKey(cookie.value), expiresAt };
  }

  async sessionKey() {
    if (!this.storage.isEncryptionAvailable() || this.storage.getSelectedStorageBackend?.() === "basic_text") return null;
    const binding = await this.cookieBinding();
    if (!binding || this.#denied.has(binding.key)) return null;
    try {
      await lstat(join(this.denials, binding.key));
      return null;
    } catch (error) {
      return error?.code === "ENOENT" && !this.#denied.has(binding.key) ? binding : null;
    }
  }

  async clearCookie(binding) {
    const cookies = await this.#sessionCookies();
    if (!binding) return cookies.length === 0;
    const matches = cookie => cookie.value && this.#cookieKey(cookie.value) === binding.key;
    if (cookies.some(matches)) {
      if (cookies.length !== 1) return false;
      await this.session.cookies.remove(this.origin + "/api/auth/session", this.cookieName);
    }
    await this.session.cookies.flushStore?.();
    return !(await this.#sessionCookies()).some(matches);
  }

  grant(receipt, source, title) {
    if (!receipt.session || !title || !validAccount(receipt.accountId) ||
      receipt.key !== originalCacheKey(this.origin, receipt.accountId, source, receipt.checksum)) return Promise.resolve(false);
    const verifiedAt = this.now();
    const entry = { key: receipt.key, accountId: receipt.accountId, binding: receipt.session.key, source, title, verifiedAt, ...(receipt.sourceVersion && { sourceVersion:receipt.sourceVersion }),
      expiresAt: Math.min(receipt.session.expiresAt, verifiedAt + leaseMs), checksum: receipt.checksum, size: receipt.size };
    const snapshot = checkedCitation(receipt.citationSnapshot,entry);
    return this.store.update([receipt.key], async state => {
      const entries = state.books;
      if (!(await this.isCurrentBinding(entry.binding)) || entry.expiresAt <= this.now()) return false;
      if (snapshot) {
        entry.citationId = randomUUID();
        state.citation = {key:entry.key,citationId:entry.citationId,snapshot};
      }
      const index = entries.findIndex(item => item?.key === entry.key);
      if (index >= 0) entries.splice(index, 1);
      entries.unshift(entry);
      return true;
    });
  }

  async #citationValues(entries, project, signal, hints) {
    const binding = await this.sessionKey();
    if (!binding) return new Map();
    const eligible = entries.filter(entry=>entry?.citationId && entry.source && this.hasLease(entry,binding));
    if (!eligible.length) return new Map();
    const result = await this.store.citationFields(eligible,(entry,grant,raw)=>{
      if (grant.citationId !== entry.citationId || grant.accountId !== entry.accountId ||
          grant.binding !== entry.binding || grant.verifiedAt !== entry.verifiedAt || grant.expiresAt !== entry.expiresAt ||
          grant.checksum !== entry.checksum || grant.size !== entry.size ||
          entry.key !== originalCacheKey(this.origin,entry.accountId,entry.source,entry.checksum) ||
          entry.source.libraryId !== grant.source.libraryId || !sameEdition(entry.sourceVersion,grant.sourceVersion) ||
          !this.hasLease(grant,binding)) return null;
      const snapshot = checkedCitation(raw,grant);
      return snapshot && project(snapshot,grant);
    },signal,hints);
    if (!await this.isCurrentBinding(binding.key)) return new Map();
    for (const entry of eligible) if (!this.hasLease(entry,binding)) result.delete(entry.key);
    return result;
  }

  async citationSnapshot(entry) {
    if (!entry?.citationId) return null;
    try {
      const values = await this.#citationValues([entry],(snapshot,grant)=>({...snapshot,savedAt:grant.verifiedAt}));
      return values.get(entry.key) ?? null;
    } catch { return null; }
  }

  catalogueFields(entries, signal, hints) {
    return this.#citationValues(entries,snapshot=>catalogueFields(snapshot.normalized.item),signal,hints);
  }

  async watchCitation(bindingKey, libraryId, target) {
    if (!bindingKey || !validId(libraryId) || !validId(target?.resourceId) || !validId(target.sourceId)) return null;
    // Capture the exact grant before the network round trip. A renewal may
    // complete in the same millisecond, so a timestamp cannot distinguish it.
    const matches = entry => entry.binding === bindingKey && entry.source?.libraryId === libraryId &&
      entry.citationId &&
      entry.sourceVersion?.resourceId === target.resourceId && entry.sourceVersion.sourceId === target.sourceId &&
      (target.artifactId === undefined || target.artifactId === entry.sourceVersion.artifactId) &&
      (target.artifactVersionId === undefined || target.artifactVersionId === entry.sourceVersion.artifactVersionId);
    const {books} = await this.store.read(null);
    const entries = books.filter(matches);
    if (!entries.length) return null;
    return async versions => {
      let changed = false;
      for (const entry of entries) {
        const deleted = await this.store.invalidateCitation(entry.key,(grant,snapshot) =>
          grant.citationId === entry.citationId && matches(grant) && (!versions ||
          snapshot.metadataVersion !== versions.metadataVersion || snapshot.bibliographyVersion !== versions.bibliographyVersion));
        if (deleted) changed = true;
      }
      return changed;
    };
  }

  rememberSourceVersion(receipt) {
    if (!receipt.sourceVersion || !receipt.session) return Promise.resolve(false);
    return this.store.update([receipt.key], async ({ books: entries }) => {
      const entry = entries.find(item => item.key === receipt.key && item.accountId === receipt.accountId && item.binding === receipt.session.key);
      if (!entry || entry.sourceVersion || entry.checksum !== receipt.checksum || entry.size !== receipt.size ||
        entry.source.resourceId !== receipt.sourceVersion.resourceId || entry.source.sourceId !== receipt.sourceVersion.sourceId ||
        !this.hasLease(entry,receipt.session) || !await this.isCurrentBinding(entry.binding)) return false;
      entry.sourceVersion = receipt.sourceVersion;
      return true;
    });
  }

  async revoke(key, source, { generationOnly = false } = {}) {
    if (source) return this.revokeSources(key, [{ source, generationOnly }]);
    return this.#revoke(key, null);
  }

  async revokeSources(key, denials) {
    if (!Array.isArray(denials) || !denials.length) return false;
    const targets = new Set();
    for (const denial of denials) {
      const { source, generationOnly } = denial ?? {};
      if (typeof generationOnly !== "boolean" || !validId(source?.resourceId) ||
          (source.libraryId != null && !validId(source.libraryId)) ||
          (generationOnly && !validId(source.sourceId))) return false;
      const resource = [source.libraryId ?? null, source.resourceId];
      if (generationOnly) resource.push(source.sourceId);
      targets.add(JSON.stringify(resource));
    }
    return this.#revoke(key, source => {
      if (!source) return false;
      const resource = [source.libraryId ?? null, source.resourceId];
      return targets.has(JSON.stringify(resource)) || targets.has(JSON.stringify([...resource, source.sourceId]));
    });
  }

  async #revoke(key, matches) {
    if (typeof key !== "string" || !/^[a-f0-9]{64}$/u.test(key)) return false;
    let persisted = false;
    if (!matches) {
      // One zero-byte marker invalidates this exact cookie for every device grant, even
      // across restarts. It contains no account identifier, credential, or source title.
      this.#denied.add(key);
      try {
        await mkdir(this.denials, { recursive: true, mode: 0o700 });
        await writeFile(join(this.denials, key), "", { mode: 0o600, flag: "wx", flush: true });
        persisted = true;
      } catch (error) { persisted = error?.code === "EEXIST"; }
    }
    const changed = await this.store.update(null, ({ books: entries }) => {
      let changed = false;
      for (const entry of entries) {
        if (entry?.binding !== key || (matches && !matches(entry.source))) continue;
        entry.binding = null;
        changed = true;
      }
      return changed;
    });
    return matches ? changed : persisted;
  }

  forget(entry) {
    return this.store.update([entry.key], ({ books: entries }) => {
      const index = entries.findIndex(row => row?.key === entry.key && row.accountId === entry.accountId);
      if (index < 0) return false;
      entries.splice(index, 1);
      return true;
    });
  }

  deactivate(entry, bindingKey) {
    return this.store.update([entry.key], async ({ books: entries }) => {
      const row = entries.find(item => item?.key === entry.key && item.accountId === entry.accountId);
      if (!row || !(await this.isCurrentBinding(bindingKey))) return false;
      row.binding = null;
      return true;
    });
  }

  /** Entries whose offline period would grow by more than an hour if their access were confirmed now. */
  renewable(entries, binding) {
    const next = Math.min(binding.expiresAt, this.now() + leaseMs);
    return entries.filter(entry => !this.hasLease(entry, binding) || next - entry.expiresAt > 60 * 60 * 1000);
  }

  /** The Library has just confirmed that this account may read these originals, so their offline period starts again. */
  renew(keys, binding, accountId) {
    const verifiedAt = this.now(), expiresAt = Math.min(binding.expiresAt, verifiedAt + leaseMs), confirmed = new Set(keys);
    return this.store.update(keys, async ({ books }) => {
      if (!(await this.isCurrentBinding(binding.key)) || expiresAt <= verifiedAt) return false;
      for (const entry of books) if (confirmed.has(entry?.key) && entry.accountId === accountId)
        Object.assign(entry, { binding: binding.key, verifiedAt, expiresAt });
      return true;
    });
  }

  hasLease(entry, binding) {
    const now = this.now();
    return entry?.binding === binding.key && entry.expiresAt > now && entry.verifiedAt <= now;
  }

  async listForCurrentSession(keys = null) {
    const binding = await this.sessionKey();
    if (!binding) return { binding: null, entries: [] };
    return this.#leased(binding, keys).catch(() => ({ binding: null, entries: [] }));
  }

  async isCurrentBinding(key) { return (await this.sessionKey())?.key === key; }

  async #leased(binding, keys = null) {
    const entries = (await this.store.read(keys)).books.filter(entry => this.hasLease(entry, binding));
    return this.isCurrentBinding(binding.key).then(current => current ? { binding, entries } : { binding: null, entries: [] });
  }

  #connections = new Map();

  #connection(binding) {
    let lookup = this.#connections.get(binding.key);
    if (!lookup) {
      lookup = this.#observeConnection(binding).finally(() => {
        if (this.#connections.get(binding.key) === lookup) this.#connections.delete(binding.key);
      });
      this.#connections.set(binding.key,lookup);
    }
    return lookup;
  }

  async #observeConnection(binding) {
    let response;
    try {
      response = await this.session.fetch(this.origin + "/api/auth/session", {
        credentials: "include", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(6000),
        bypassCustomProtocolHandlers: true,
      });
    } catch (error) { return { state: coreUnavailable(error) ? "offline" : "unavailable" }; }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) await this.revoke(binding.key);
      await response.body?.cancel().catch(() => {});
      return { state: coreAbsent(response.status) ? "offline" : "unavailable" };
    }
    try {
      const { account } = await response.json();
      if (!validAccount(account?.id) || (account.role !== undefined && !["member", "owner"].includes(account.role))) return { state: "unavailable" };
      const loginName = validLoginName(account.loginName) ? account.loginName : "";
      return { state: "online", accountId: account.id, account: { id: account.id, loginName, role: account.role === "owner" ? "owner" : "member" } };
    } catch (error) { return { state: coreUnavailable(error) ? "offline" : "unavailable" }; }
  }

  async available(keys = null) {
    const binding = await this.sessionKey();
    if (!binding) return noAccess("signed_out");
    const { state } = await this.#connection(binding);
    if (state !== "offline") return noAccess(state);
    const leased = await this.#leased(binding, keys).catch(() => null);
    if (!leased) return noAccess("unavailable");
    return leased.binding ? { state, entries: leased.entries } : noAccess("signed_out");
  }

  async verifiedAccount() {
    const denied = state => ({ state, accountId: null, binding: null });
    const binding = await this.sessionKey();
    if (!binding) return denied("signed_out");
    const connection = await this.#connection(binding);
    if (!(await this.isCurrentBinding(binding.key))) return denied("signed_out");
    if (connection.state === "online") {
      return { state: "online", accountId: connection.accountId, binding };
    }
    if (connection.state !== "offline") return denied(connection.state);
    const leased = await this.#leased(binding).catch(() => null);
    if (!leased?.binding) return denied("signed_out");
    const accounts = new Set(leased.entries.filter(entry =>
      validAccount(entry?.accountId) && entry.source &&
      entry.key === originalCacheKey(this.origin, entry.accountId, entry.source, entry.checksum),
    ).map(entry => entry.accountId));
    if (accounts.size !== 1) return denied("unavailable");
    if (!(await this.isCurrentBinding(binding.key))) return denied("signed_out");
    return { state: "offline", accountId: [...accounts][0], binding };
  }

  // A device-workspace grant has its own lifetime. Source receipts only authorize
  // their respective original and must never be promoted to a private-workspace grant.
  async observeAccountConnection() {
    const binding = await this.sessionKey();
    if (!binding) return { state: "signed_out", binding: null };
    const result = await this.#connection(binding);
    if (!await this.isCurrentBinding(binding.key)) return { state: "signed_out", binding: null };
    return { ...result, binding };
  }

  async manage(keys = null) {
    const binding = await this.sessionKey();
    if (!binding) return noAccess("signed_out");
    const { state, accountId } = await this.#connection(binding);
    if (state === "unavailable") return noAccess(state);
    const entries = (await this.store.read(keys)).books.filter(entry => {
      if (!entry?.source || !validAccount(entry.accountId) || entry.key !== originalCacheKey(this.origin, entry.accountId, entry.source, entry.checksum)) return false;
      return state === "online" ? entry.accountId === accountId : entry.binding === binding.key;
    });
    return await this.isCurrentBinding(binding.key) ? { state, binding, entries } : noAccess("signed_out");
  }
}
