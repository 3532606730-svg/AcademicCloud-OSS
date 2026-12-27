import { readRemotePdfRange } from "./pdf-byte-range.mjs";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { coreAbsent, coreUnavailable, originalCacheKey } from "./offline-access.mjs";

const MiB = 1024 * 1024;
const maxOriginalBytes = 512 * MiB;
const diskReserveBytes = 512 * MiB;
// Leave room for SQLite journals and work in progress. A staged PDF needs its
// entire size even when it replaces a damaged copy.
export async function availableCacheBytes(root) {
  const { bavail, bsize } = await statfs(root);
  return Math.max(0, bavail * bsize - diskReserveBytes);
}
const maxReadBytes = MiB;
const maxIntegrityIssues = 20;
const cacheFile = /^[a-f0-9]{64}\.pdf$/u;
const incompleteFile = /^[a-f0-9-]{36}\.part$/u;
const opaqueId = /^[A-Za-z0-9_-]{1,128}$/u;
const validId = value => typeof value === "string" && opaqueId.test(value);
const sameSource = (left, right) => left.libraryId === right.libraryId &&
  left.resourceId === right.resourceId && left.sourceId === right.sourceId;
export function sameSourceVersion(left, right) {
  return !!left && !!right && left.resourceId === right.resourceId && left.sourceId === right.sourceId &&
    validId(left.artifactId) && validId(left.artifactVersionId) &&
    left.artifactId === right.artifactId && left.artifactVersionId === right.artifactVersionId;
}

export function originalRequest(input) {
  if (!input || typeof input !== "object" || !validId(input.resourceId) || !validId(input.sourceId) ||
    (input.libraryId != null && !validId(input.libraryId))) return null;
  return { resourceId: input.resourceId, sourceId: input.sourceId, libraryId: input.libraryId ?? null };
}

export function originalFileIdentity({ ino, dev, size, mtimeMs, ctimeMs }) {
  return { ino, dev, size, mtimeMs, ctimeMs };
}

export function sameOriginalFile(first, second) {
  return first.ino === second.ino && first.dev === second.dev && first.size === second.size &&
    first.mtimeMs === second.mtimeMs && first.ctimeMs === second.ctimeMs;
}

/** Cached originals that readers hold open, and how many are opened at the same time. */
const openOriginals = 64;
const preparedAtOnce = 16;

async function verifiedFile(path, size, checksum, signal) {
  let file;
  try {
    const leaf = await lstat(path);
    if (!leaf.isFile() || leaf.size !== size) return null;
    file = await open(path, "r");
    const before = await file.stat();
    if (!sameOriginalFile(leaf, before)) return null;
    const hash = createHash("md5");
    const buffer = Buffer.allocUnsafe(Math.min(size, MiB));
    for (let offset = 0; offset < size;) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (!bytesRead) return null;
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    signal.throwIfAborted();
    const after = await file.stat();
    if (hash.digest("base64") !== checksum || !sameOriginalFile(before, after)) return null;
    const result = { file, stats: after };
    file = null;
    return result;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return null;
  } finally {
    await file?.close();
  }
}

async function existingCacheDirectory(root) {
  const stats = await lstat(root).catch(error => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (stats && (!stats.isDirectory() || await realpath(root) !== root)) throw new Error("invalid cache directory");
  return stats;
}

function integrityLeaseScope(entries) {
  return JSON.stringify(entries.map(entry => [entry.key, entry.source.libraryId ?? null, entry.size, entry.checksum, entry.expiresAt]).sort());
}

export class DesktopOriginalCache {
  #lifetime = new AbortController();
  #accountLifetime = new AbortController();
  #offlineLifetime = new AbortController();
  #checkingOffline;
  #entries = new Map();
  #preparing = 0;
  #writing = false;
  #writes = Promise.resolve();
  #checkingIntegrity = false;
  #nativePages = new Map();
  #directory;

  constructor({ session, origin, profile, offline }) {
    this.session = session;
    this.origin = origin;
    this.profile = profile;
    this.offline = offline;
    const host = new URL(origin).hostname;
    session.cookies.on("changed", (_event, cookie) => {
      if ((cookie.name === "__Host-ac_session" || cookie.name === "ac_session") &&
        (cookie.domain === host || cookie.domain === "." + host)) this.invalidate();
    });
  }

  invalidate(source) {
    this.#nativePages.clear();
    if (!source) {
      this.#deviceIdentities.clear();
      this.#accountLifetime.abort();
      this.#accountLifetime = new AbortController();
    }
    for (const [key,flight] of this.#readerFlights) {
      if (!source || (flight.resourceId === source.resourceId && (!flight.sourceId || flight.sourceId === source.sourceId))) this.#readerFlights.delete(key);
    }
    this.#lifetime.abort();
    this.#lifetime = new AbortController();
    return Promise.all([...this.#entries].filter(([, entry]) => !source || sameSource(source, entry.source))
      .map(([handle]) => this.release(handle)));
  }

  async directory() {
    this.#directory ??= (async () => {
      const root = join(await realpath(this.profile), "originals-v1");
      await mkdir(root, { recursive: true });
      if (!(await lstat(root)).isDirectory() || await realpath(root) !== root) throw new Error("invalid cache directory");
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (entry.isFile() && incompleteFile.test(entry.name)) await unlink(join(root, entry.name));
      }
      return root;
    })().catch(error => { this.#directory = undefined; throw error; });
    return this.#directory;
  }

  #sourceSignal(signal,lifetime=this.#lifetime.signal) {
    return signal && signal !== lifetime ? AbortSignal.any([lifetime,signal]) : lifetime;
  }

  async authorize(source, signal, checkedSession, save = false) {
    signal=this.#sourceSignal(signal,this.#accountLifetime.signal);
    signal.throwIfAborted();
    const binding = await this.offline?.sessionKey().catch(() => null);
    const denied = () => Object.assign(new Error("unavailable"), { code: "source_denied" });
    if (checkedSession && binding?.key !== checkedSession.binding) throw denied();
    const request = async (path, snapshot = false) => {
      const response = await this.session.fetch(this.origin + path, { credentials: "include", redirect: "error", cache: "no-store", signal,
        ...(snapshot && {headers:{"x-ac-citation-snapshot":"1"}}) });
      if (response.status === 401) {
        this.invalidate();
        await this.offline?.revoke(binding?.key);
      }
      if ([403, 404, 409].includes(response.status)) {
        this.invalidate(source);
        await this.offline?.revoke(binding?.key, source);
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw [401, 403, 404, 409].includes(response.status) ? denied() : new Error("unavailable");
      }
      return response.json();
    };
    const accountId = checkedSession?.accountId ?? (await request("/api/auth/session")).account?.id;
    if (!validId(accountId)) throw new Error("unavailable");
    const route = source.libraryId ? `/api/libraries/${source.libraryId}/holdings/${source.resourceId}` : `/api/drive/files/${source.resourceId}`;
    const snapshot = save && !!source.libraryId;
    const { download, citationSnapshot } = await request(route + "/download?disposition=inline", snapshot);
    const expiresAt = Date.parse(download?.expiresAt);
    if (download?.source?.resourceId !== source.resourceId || !validId(download.source.sourceId)) throw new Error("unavailable");
    if (download.source.sourceId !== source.sourceId) {
      this.invalidate(source);
      await this.offline?.revoke(binding?.key, source, { generationOnly: true });
      throw denied();
    }
    if (download.method !== "GET" || download.checksum?.algorithm !== "md5" || typeof download.checksum.value !== "string" ||
      !/^[A-Za-z0-9+/]{22}==$/u.test(download.checksum.value) || typeof download.url !== "string" ||
      !Number.isSafeInteger(download.sizeBytes) || download.sizeBytes <= 0 ||
      !(expiresAt > Date.now())) throw new Error("unavailable");
    const url = new URL(download.url, this.origin);
    if (url.username || url.password || (this.origin.startsWith("http:") ? url.origin !== this.origin : url.protocol !== "https:")) {
      throw new Error("unavailable");
    }
    const checksum = download.checksum.value;
    const key = originalCacheKey(this.origin, accountId, source, checksum);
    const current = binding && await this.offline.sessionKey().catch(() => null);
    const sourceVersion = source.libraryId && validId(download.artifactId) && validId(download.artifactVersionId)
      ? { resourceId: source.resourceId, sourceId: source.sourceId, artifactId: download.artifactId, artifactVersionId: download.artifactVersionId } : undefined;
    return { key, url, expiresAt, checksum, size: download.sizeBytes, accountId, ...(typeof download.etag === "string" && { etag: download.etag }), ...(sourceVersion && {sourceVersion}),
      ...(snapshot && citationSnapshot && {citationSnapshot}), session: current?.key === binding?.key ? current : null };
  }

  /** A temporary range lease for an exact online holding. The compute worker gets bytes only. */
  async onlinePageSource(authority, expected, libraryId, requestSignal) {
    if (authority.state !== "online" || !authority.binding?.key) return null;
    const source = originalRequest({ ...expected, libraryId });
    if (!source?.libraryId) return null;
    const signal = this.#sourceSignal(requestSignal);
    const session = { accountId: authority.accountId, binding: authority.binding.key };
    const grant = await this.authorize(source, signal, session);
    const matches = receipt => receipt.session?.key === session.binding && receipt.accountId === session.accountId &&
      sameSourceVersion(receipt.sourceVersion,expected) && receipt.expiresAt > Date.now();
    if (!matches(grant) || typeof grant.etag !== "string") return null;
    const tag = grant.etag.startsWith('"') ? grant.etag : '"' + grant.etag + '"';
    if (!/^"[\x21\x23-\x7e]{1,512}"$/u.test(tag)) return null;
    let remaining = 16 * 1024 * 1024;
    const ranges = { size: grant.size,
      read: async (begin, end, jobSignal) => {
        if (grant.expiresAt <= Date.now() || !Number.isSafeInteger(begin) || !Number.isSafeInteger(end) ||
          begin < 0 || end > grant.size || end <= begin || end - begin > remaining) throw new Error("source_unavailable");
        remaining -= end - begin;
        const current = AbortSignal.any([signal, jobSignal]);
        current.throwIfAborted();
        return readRemotePdfRange(grant.url.href, grant.size, begin, end, current, (url, options) => this.session.fetch(url, options), tag);
      },
    };
    const versionKey = [session.binding, grant.key, libraryId, expected.artifactId, expected.artifactVersionId, tag, grant.size];
    return {
      nativePage: async (physicalPage, extract) => {
        signal.throwIfAborted();
        const key = JSON.stringify([...versionKey, physicalPage]);
        const now = Date.now();
        for (const [id, entry] of this.#nativePages) {
          if (entry.expiresAt <= now) this.#nativePages.delete(id);
        }
        let entry = this.#nativePages.get(key);
        if (!entry) {
          // Each page holds at most 16,000 characters. Concurrent checks of the same evidence share one parse.
          if (this.#nativePages.size >= 32) this.#nativePages.delete(this.#nativePages.keys().next().value);
          entry = { expiresAt: Math.min(authority.expiresAt, grant.expiresAt, now + 300_000), page: extract(ranges) };
          this.#nativePages.set(key, entry);
        }
        try {
          const page = await entry.page;
          if (!page && this.#nativePages.get(key) === entry) this.#nativePages.delete(key);
          signal.throwIfAborted();
          return page;
        } catch (error) {
          if (this.#nativePages.get(key) === entry) this.#nativePages.delete(key);
          throw error;
        }
      },
      current: async () => {
        const renewed = await this.authorize(source, signal, session);
        return matches(renewed) && renewed.key === grant.key && renewed.etag === grant.etag && renewed.size === grant.size;
      },
    };
  }

  #deviceIdentities = new Map();

  async #retireReaderReceipts(binding, resourceId, validSourceId) {
    const ledger = await this.offline.listForCurrentSession();
    if (ledger.binding?.key !== binding.key) return;
    for (const entry of ledger.entries) {
      if (entry.source.resourceId !== resourceId || entry.source.sourceId === validSourceId) continue;
      this.invalidate(entry.source);
      await this.offline.revoke(binding.key, entry.source, { generationOnly: true });
    }
  }

  #readerFlights = new Map();

  async readerGrant(authority, target, metadataOnly = false) {
    if (!validId(target?.resourceId) || (target.sourceId !== undefined && !validId(target.sourceId))
      || !validId(authority?.accountId) || !authority.binding?.key) return null;
    const key = JSON.stringify([authority.accountId,authority.binding.key,target.resourceId,target.sourceId ?? null,metadataOnly]);
    let flight = this.#readerFlights.get(key);
    if (!flight) {
      flight = {resourceId:target.resourceId,sourceId:target.sourceId};
      this.#readerFlights.set(key,flight);
      flight.result = this.#checkReader(authority,target,metadataOnly,flight,this.#accountLifetime.signal).then(async grant =>
        this.#readerFlights.get(key) === flight && await this.offline.isCurrentBinding(authority.binding.key) &&
        this.#readerFlights.get(key) === flight ? grant : null).finally(() => {
          if (this.#readerFlights.get(key) === flight) this.#readerFlights.delete(key);
        });
    }
    return flight.result;
  }

  async #offlineReader(authority,target) {
    const {accountId,binding} = authority;
    const ledger = await this.offline.listForCurrentSession();
    if (ledger.binding?.key !== binding.key) return null;
    const entries = ledger.entries.filter(entry => entry.accountId === accountId && entry.source.resourceId === target.resourceId &&
      this.offline.hasLease(entry,binding) && entry.key === originalCacheKey(this.origin,accountId,entry.source,entry.checksum));
    if (entries.length !== 1) return null;
    const [entry] = entries;
    if ((target.sourceId && target.sourceId !== entry.source.sourceId) || !await this.deviceOriginalPresent(entry)) return null;
    const current = await this.offline.listForCurrentSession([entry.key]);
    if (current.binding?.key !== binding.key || !current.entries.some(row => row.key === entry.key && this.offline.hasLease(row,binding))) return null;
    return { accountId, size: entry.size, checksum: entry.checksum, expiresAt: entry.expiresAt, resource: {
      ...entry.source, title: entry.title, mediaType: "application/pdf", authorLabels: null, contributorLabels: null, date: null, materialClass: null,
    } };
  }

  async #checkReader(authority,target,metadataOnly,flight,signal) {
    const {accountId,binding} = authority;
    if (!await this.offline.isCurrentBinding(binding.key)) return null;
    let result;
    try {
      result = await this.session.fetch(this.origin + "/api/workspace/resources/" + target.resourceId,{
        method:"GET", credentials:"include", redirect:"error", cache:"no-store", signal,
        headers:{"x-ac-reader-check":metadataOnly ? "metadata" : "source"}, bypassCustomProtocolHandlers:true});
    } catch (error) {
      if (!coreUnavailable(error)) throw error;
      return this.#offlineReader(authority,target);
    }
    if (!await this.offline.isCurrentBinding(binding.key)) { await result.body?.cancel(); return null; }
    if (!result.ok) {
      await result.body?.cancel().catch(() => {});
      if (coreAbsent(result.status)) return this.#offlineReader(authority,target);
      if (result.status === 401) await this.offline.revoke(binding.key);
      if (result.status === 403) await this.offline.observeAccountConnection();
      if ([403,404,409].includes(result.status)) await this.#retireReaderReceipts(binding,target.resourceId);
      if (![401,403,404,409].includes(result.status)) throw new Error("source_unavailable");
      return null;
    }
    let payload;
    try { payload = await result.json(); }
    catch (error) {
      if (signal.aborted || !coreUnavailable(error)) throw error;
      return this.#offlineReader(authority,target);
    }
    const {readerAccountId,readerOriginal,...metadata} = payload;
    if (readerAccountId !== undefined && readerAccountId !== accountId) { await this.offline.revoke(binding.key); return null; }
    if (readerAccountId === undefined) {
      // Older combined and Drive servers return the ordinary resource projection.
      const observed = await this.offline.observeAccountConnection();
      if (observed.binding?.key !== binding.key) return null;
      if (observed.state === "offline") return this.#offlineReader(authority,target);
      if (observed.state === "unavailable") throw new Error("source_unavailable");
      if (observed.state !== "online" || observed.accountId !== accountId) return null;
    }
    const resource = metadata.resource;
    const source = originalRequest(resource);
    if (!source || source.resourceId !== target.resourceId) return null;
    // A resource lookup can begin without an edition. Once verified, invalidate it only for its actual edition.
    flight.sourceId ??= source.sourceId;
    await this.#retireReaderReceipts(binding,target.resourceId,source.sourceId);
    if (target.sourceId && target.sourceId !== source.sourceId) return null;
    if (metadataOnly) return await this.offline.isCurrentBinding(binding.key) ? { metadata } : null;
    if (resource.mediaType !== "application/pdf") return null;
    if (readerAccountId !== undefined) {
      const expiresAt = Date.parse(readerOriginal?.expiresAt);
      if (readerOriginal?.source?.resourceId !== source.resourceId || readerOriginal?.source?.sourceId !== source.sourceId ||
        readerOriginal.checksum?.algorithm !== "md5" || typeof readerOriginal.checksum.value !== "string" ||
        !/^[A-Za-z0-9+/]{22}==$/u.test(readerOriginal.checksum.value) || !Number.isSafeInteger(readerOriginal.sizeBytes) ||
        readerOriginal.sizeBytes < 1 || !(expiresAt > Date.now())) return null;
      return {accountId,resource,expiresAt,size:readerOriginal.sizeBytes,checksum:readerOriginal.checksum.value,online:true};
    }
    const receipt = await this.authorize(source,signal,{accountId,binding:binding.key});
    if (receipt.session?.key !== binding.key || (target.sourceId && source.sourceId !== target.sourceId) ||
        !await this.offline.isCurrentBinding(binding.key)) return null;
    return { accountId, size:receipt.size, checksum:receipt.checksum, expiresAt:receipt.expiresAt, resource, online:true };
  }

  // Search snippets can be released only while the same verified original is still on disk.
  async deviceOriginalPresent(entry, requestSignal) {
    const signal=this.#sourceSignal(requestSignal);
    const path = join(await this.directory(), entry.key + ".pdf");
    try {
      const current = await lstat(path);
      if (!current.isFile() || current.size !== entry.size) return false;
      const known = this.#deviceIdentities.get(entry.key);
      if (known?.checksum === entry.checksum && sameOriginalFile(known, current)) {
        this.#rememberIdentity(entry.key, known);
      } else {
        const opened = await this.#openVerified(entry, signal);
        if (!opened) return false;
        await opened.file.close();
      }
      return !signal.aborted && sameOriginalFile(this.#deviceIdentities.get(entry.key), await lstat(path));
    } catch { return false; }
  }

  // Retain file metadata only, up to one full 10,000-resource query.
  #rememberIdentity(key, identity) {
    this.#deviceIdentities.delete(key);
    if (this.#deviceIdentities.size >= 10_000) this.#deviceIdentities.delete(this.#deviceIdentities.keys().next().value);
    this.#deviceIdentities.set(key, identity);
  }

  /** Opens a cached original. All of its bytes are compared with the checksum once. After that the unchanged identity of the file vouches for them. */
  async #openVerified({ key, size, checksum }, signal) {
    const path = join(await this.directory(), key + ".pdf");
    const known = this.#deviceIdentities.get(key);
    let opened;
    if (known && known.checksum === checksum && known.size === size) {
      const leaf = await lstat(path).catch(error => { if (error?.code !== "ENOENT") throw error; });
      if (!leaf) return null;
      if (leaf.isFile() && sameOriginalFile(known, leaf)) {
        const file = await open(path, "r"), stats = await file.stat().catch(() => null);
        if (stats && sameOriginalFile(known, stats)) opened = { file, stats };
        else await file.close();
      }
    }
    opened ??= await verifiedFile(path, size, checksum, signal);
    if (opened) this.#rememberIdentity(key, { ...originalFileIdentity(opened.stats), checksum });
    else this.#deviceIdentities.delete(key);
    return opened;
  }

  /** One change of the cache at a time. The next one waits for its turn and gets the function that ends it. */
  #writeTurn() {
    const before = this.#writes;
    let end;
    this.#writes = new Promise(resolve => { end = () => { this.#writing = false; resolve(); }; });
    return before.then(() => { this.#writing = true; return end; });
  }

  async openDeviceOriginal(entry, binding, requestSignal) {
    if (this.#preparing >= preparedAtOnce || this.#entries.size >= openOriginals) return {kind:"busy"};
    const signal=this.#sourceSignal(requestSignal);
    this.#preparing++;
    let opened;
    try {
      if (entry.binding!==binding || !await this.offline.isCurrentBinding(binding)) return {kind:"failed"};
      opened=await this.#openVerified(entry,signal);
      if (!opened) return {kind:"missing"};
      if (!(await this.validateSearchGrants(binding,[entry.key],{signal})).includes(entry.key) || signal.aborted || this.#entries.size>=openOriginals) return {kind:"failed"};
      const handle=randomUUID();
      this.#entries.set(handle,{...opened,key:entry.key,checksum:entry.checksum,source:entry.source,accountId:entry.accountId,
        binding,title:entry.title,expiry:entry.expiresAt,deviceOriginal:true});
      opened=null;
      return {kind:"ready",handle,size:entry.size};
    } finally {this.#preparing--;await opened?.file.close();}
  }

  async deviceOriginalCurrent(handle, accountId) {
    const e=this.#entries.get(handle);
    if (!e?.deviceOriginal || e.accountId!==accountId || e.expiry<=Date.now()) return false;
    try {
      if ((await this.validateSearchGrants(e.binding,[e.key])).includes(e.key) && this.#entries.get(handle)===e &&
        sameOriginalFile(e.stats,await lstat(join(await this.directory(),e.key+".pdf"))) &&
        await this.offline.isCurrentBinding(e.binding) && this.#entries.get(handle)===e) return true;
    } catch { /* an indeterminate source cannot authorize a cached read */ }
    await this.release(handle);return false;
  }

  async validateSearchGrants(bindingKey, keys, {requireVersion = false,expectedVersions,signal:requestSignal} = {}) {
    // A denial can retire one edition while the other matched PDFs remain readable.
    const signal=this.#sourceSignal(requestSignal,this.#accountLifetime.signal);
    signal.throwIfAborted();
    if (keys.length === 0) return [];
    const requested = new Set(keys);
    const { state, binding, entries } = await this.offline.manage(requested);
    if (state === "unavailable") {
      // A Core denial clears its grants. An indeterminate response leaves them intact.
      const current = await this.offline.listForCurrentSession(requested);
      if (current.binding?.key === bindingKey && current.entries.some(entry => requested.has(entry.key))) {
        throw new Error("search_unavailable");
      }
      return [];
    }
    if (binding?.key !== bindingKey) return [];
    const candidates = entries.filter(entry => requested.has(entry.key) && this.offline.hasLease(entry, binding) &&
      (!expectedVersions?.has(entry.key) || sameSourceVersion(entry.sourceVersion,expectedVersions.get(entry.key))));
    if (state === "offline") return candidates.map(entry => entry.key);
    if (state !== "online") return [];

    const verified = [];
    for (let start = 0; start < candidates.length; start += 100) {
      signal.throwIfAborted();
      const batch = candidates.slice(start, start + 100);
      const checks = await this.#checkCopies(batch, bindingKey, signal);
      if (!checks) return [];
      const denials = [];
      for (const [index, entry] of batch.entries()) {
        const check = checks[index];
        if (check.status !== "current") {
          denials.push({ source: entry.source, generationOnly: check.status === "stale" });
          continue;
        }
        if ((requireVersion || expectedVersions?.has(entry.key)) && !sameSourceVersion(entry.sourceVersion, check)) continue;
        if (entry.checksum === check.checksum && entry.size === check.sizeBytes) verified.push(entry.key);
      }
      if (denials.length) {
        await this.offline.revokeSources(bindingKey, denials);
        await Promise.all(denials.map(({ source }) => this.invalidate(source)));
      }
    }
    signal.throwIfAborted();
    return await this.offline.isCurrentBinding(bindingKey) ? verified : [];
  }

  // Never send local titles, query text, or grant keys. HTTP errors apply to the
  // whole request and cannot prove that an individual edition has been withdrawn.
  async #checkCopies(batch, bindingKey, signal) {
    const sources = batch.map(({ source }) => ({
      resourceId: source.resourceId, sourceId: source.sourceId, ...(source.libraryId && { libraryId: source.libraryId }),
    }));
    try {
      const response = await this.session.fetch(this.origin + "/api/libraries/read-checks", {
        method: "POST", credentials: "include", redirect: "error", cache: "no-store", bypassCustomProtocolHandlers: true,
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        headers: { origin: this.origin, accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ sources }),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 401 && await this.offline.isCurrentBinding(bindingKey)) {
          this.invalidate();
          await this.offline.revoke(bindingKey);
          return null;
        }
        throw new Error("unavailable");
      }
      const { accountId, checks } = await response.json();
      signal.throwIfAborted();
      if (!await this.offline.isCurrentBinding(bindingKey)) return null;
      if (!Array.isArray(checks) || checks.length !== batch.length) throw new Error("incomplete");
      // Validate the entire ordered reply before applying any denial.
      for (const [index, check] of checks.entries()) {
        if (!check || accountId !== batch[index].accountId || !sameSource(sources[index], check) ||
          !["current", "denied", "stale"].includes(check.status)) throw new Error("invalid");
        if (check.status === "current" && (
          !Number.isSafeInteger(check.sizeBytes) || check.sizeBytes <= 0 ||
          typeof check.checksum !== "string" || !/^[A-Za-z0-9+/]{22}==$/u.test(check.checksum) ||
          (check.libraryId && (!validId(check.artifactId) || !validId(check.artifactVersionId)))
        )) throw new Error("invalid");
      }
      return checks;
    } catch {
      signal.throwIfAborted();
      throw new Error("search_unavailable");
    }
  }

  async download(root, path, receipt, source, signal) {
    const stage = join(root, randomUUID() + ".part");
    try {
      if (receipt.size > await availableCacheBytes(root)) return { kind: "limit", reason: "space" };
      const response = await this.session.fetch(receipt.url.href, { credentials: "omit", redirect: "error", cache: "no-store", signal });
      if (response.status !== 200 || !response.body) { await response.body?.cancel(); return { kind: "failed" }; }
      let size = 0;
      const hash = createHash("md5");
      const header = Buffer.alloc(1024);
      const verify = new Transform({
        transform(chunk, _encoding, done) {
          if (size < header.length) chunk.copy(header, size, 0, Math.min(chunk.length, header.length - size));
          size += chunk.length;
          if (size > receipt.size) { done(new Error("original exceeds expected length")); return; }
          hash.update(chunk); done(null, chunk);
        }
      });
      await pipeline(Readable.fromWeb(response.body), verify, createWriteStream(stage, { flags: "wx" }), { signal });
      if (size !== receipt.size || hash.digest("base64") !== receipt.checksum || !header.includes("%PDF-")) return { kind: "failed" };
      const refreshed = await this.authorize(source, signal, undefined, true);
      if (refreshed.key !== receipt.key || refreshed.size !== receipt.size) return { kind: "failed" };
      signal.throwIfAborted();
      await rename(stage, path);
      return { kind: "saved", receipt: refreshed };
    } finally {
      try { await unlink(stage); } catch { /* The stage is already published or was never opened. */ }
    }
  }

  get writing() { return this.#writing; }

  async prepare(source, store, title, checkedSession) {
    if (!source || this.#preparing >= preparedAtOnce || this.#entries.size >= openOriginals) return { kind: "busy" };
    const savedTitle = typeof title === "string" && title.length <= 500 ? title.trim() : "";
    if (store && (!savedTitle || !this.offline)) return { kind: "failed" };
    const signal = this.#lifetime.signal;
    const endWriting = store && await this.#writeTurn();
    this.#preparing++;
    let opened, unpublished;
    try {
      let receipt = await this.authorize(source, signal, checkedSession, store);
      if (receipt.size > maxOriginalBytes) return { kind: "limit", reason: "size" };
      if (store && !receipt.session) return { kind: "failed" };
      const root = await this.directory();
      const path = join(root, receipt.key + ".pdf");
      opened = await this.#openVerified(receipt, signal);
      if (!opened && store) {
        const result = await this.download(root, path, receipt, source, signal);
        if (result.kind !== "saved") return result;
        receipt = result.receipt;
        unpublished = path;
        opened = await this.#openVerified(receipt, signal);
      }
      if (!opened) return { kind: "missing" };
      signal.throwIfAborted();
      if (receipt.expiresAt <= Date.now()) return { kind: "failed" };
      if (this.#entries.size >= openOriginals) return { kind: "busy" };
      if (store) {
        if (!(await this.offline.grant(receipt, source, savedTitle))) return { kind: "failed" };
        unpublished = undefined;
      }
      signal.throwIfAborted();
      const handle = randomUUID();
      this.#entries.set(handle, { ...opened, expiry: receipt.expiresAt, source, key: receipt.key, checksum: receipt.checksum,
        accountId: receipt.accountId, binding: receipt.session?.key });
      opened = null;
      return { kind: "ready", handle, size: receipt.size, ...(store ? { offlineSaved: true } : {}) };
    } catch {
      return { kind: "failed" };
    } finally {
      this.#preparing--;
      await opened?.file.close().catch(() => {});
      if (unpublished) await unlink(unpublished).catch(() => {});
      if (endWriting) endWriting();
    }
  }

  offlineList() {
    this.#checkingOffline ??= this.#checkOffline().finally(() => { this.#checkingOffline = undefined; });
    return this.#checkingOffline;
  }

  async #checkOffline(keys = null) {
    const result = await this.offline.available(keys);
    if (result.state !== "offline") {
      this.#offlineLifetime.abort();
      this.#offlineLifetime = new AbortController();
      await Promise.all([...this.#entries].filter(([, entry]) => entry.offline).map(([handle]) => this.release(handle)));
    }
    return result;
  }

  async prepareOffline(key) {
    if (typeof key !== "string" || !/^[a-f0-9]{64}$/u.test(key)) return { kind: "failed" };
    if (this.#preparing >= preparedAtOnce || this.#entries.size >= openOriginals) return { kind: "busy" };
    this.#preparing++;
    const signal = AbortSignal.any([this.#lifetime.signal, this.#offlineLifetime.signal]);
    let opened;
    try {
      const { entries } = await this.#checkOffline([key]);
      const grant = entries.find(entry => entry.key === key);
      if (!grant || !Number.isSafeInteger(grant.size) || grant.size <= 0 || grant.size > maxOriginalBytes
        || !/^[A-Za-z0-9+/]{22}==$/u.test(grant.checksum)) return { kind: "failed" };
      opened = await this.#openVerified(grant, signal);
      if (!opened) return { kind: "missing" };
      signal.throwIfAborted();
      if (grant.expiresAt <= Date.now() || (await this.offline.sessionKey())?.key !== grant.binding) return { kind: "failed" };
      signal.throwIfAborted();
      if (this.#entries.size >= openOriginals) return { kind: "busy" };
      const handle = randomUUID();
      this.#entries.set(handle, { ...opened, expiry: grant.expiresAt, source: grant.source, offline: true,
        accountId: grant.accountId, binding: grant.binding, title: grant.title, key: grant.key, checksum: grant.checksum });
      opened = null;
      return { kind: "ready", handle, size: grant.size };
    } catch {
      return { kind: "failed" };
    } finally {
      this.#preparing--;
      await opened?.file.close();
    }
  }

  async read(handle, begin, end) {
    const entry = this.#entries.get(handle);
    if (!entry || !Number.isSafeInteger(begin) || !Number.isSafeInteger(end) ||
      begin < 0 || end <= begin || end - begin > maxReadBytes || end > entry.stats.size) return null;
    if (entry.expiry <= Date.now()) { await this.release(handle); return null; }
    if (entry.deviceOriginal && !await this.deviceOriginalCurrent(handle,entry.accountId)) return null;
    try {
      if (!sameOriginalFile(entry.stats, await entry.file.stat())) { await this.release(handle); return null; }
      const bytes = new Uint8Array(end - begin);
      const { bytesRead } = await entry.file.read(bytes, 0, bytes.length, begin);
      return bytesRead === bytes.length && entry.expiry > Date.now() && this.#entries.get(handle) === entry &&
        sameOriginalFile(entry.stats, await entry.file.stat()) && this.#entries.get(handle) === entry ? bytes : null;
    } catch {
      return null;
    }
  }

  async offlineAuthority(handle) {
    const entry = this.#entries.get(handle);
    if (!entry?.offline || !validId(entry.accountId) || entry.expiry <= Date.now()) return null;
    if ((await this.offline.sessionKey())?.key !== entry.binding || this.#entries.get(handle) !== entry) return null;
    const { accountId, binding, title, source, expiry } = entry;
    return { accountId, binding, title, source, expiry, current: () => this.#entries.get(handle) === entry };
  }

  async ocrAuthority(handle) {
    const entry = this.#entries.get(handle);
    if (!entry?.binding || !entry.key || !entry.checksum || entry.expiry <= Date.now()) return null;
    if (entry.deviceOriginal && !await this.deviceOriginalCurrent(handle,entry.accountId)) return null;
    const current = () => this.#entries.get(handle) === entry && entry.expiry > Date.now();
    if (!await this.offline.isCurrentBinding(entry.binding) || !current()) return null;
    try {
      if (!sameOriginalFile(entry.stats, await entry.file.stat())) {
        await this.release(handle);
        return null;
      }
    } catch { return null; }
    const { accountId, binding, source, key, checksum, offline } = entry;
    return current() ? { accountId, binding, source, key, checksum, offline: offline === true, current } : null;
  }

  async release(handle) {
    const entry = this.#entries.get(handle);
    if (!entry) return;
    this.#entries.delete(handle);
    await entry.file.close().catch(() => {});
  }

  async cacheSummary() {
    const empty = { totalBytes: 0, maxBytes: 0, entries: [], stale: [], online: false };
    if (!this.offline) return empty;
    const { state, binding, entries } = await this.offline.manage();
    if (!binding) return { ...empty, unavailable: state === "unavailable" };
    const root = await this.directory();
    const active = [], stale = [];
    let totalBytes = 0;
    for (const entry of entries) {
      const stats = await lstat(join(root, entry.key + ".pdf")).catch(() => null);
      const size = stats?.isFile() ? stats.size : 0;
      totalBytes += size;
      if (size > 0 && size === entry.size && this.offline.hasLease(entry, binding)) {
        active.push({
          key: entry.key,
          title: entry.title,
          size,
          verifiedAt: entry.verifiedAt,
          expiresAt: entry.expiresAt,
          resourceId: entry.source.resourceId,
          sourceId: entry.source.sourceId,
          libraryId: entry.source.libraryId ?? null,
        });
      } else stale.push({ key: entry.key, size, renewable: size > 0 && size === entry.size });
    }
    if (!await this.offline.isCurrentBinding(binding.key)) return empty;
    return { ...empty, totalBytes, maxBytes: totalBytes + await availableCacheBytes(root), entries: active, stale, online: state === "online" };
  }

  async checkIntegrity(windowSignal) {
    if (this.#checkingIntegrity || this.#writing) return { state: "busy" };
    if (!this.offline) return { state: "unavailable" };
    this.#checkingIntegrity = true;
    const lifetime = this.#lifetime.signal;
    const signal = this.#sourceSignal(windowSignal,lifetime);
    try {
      const { binding, entries } = await this.offline.listForCurrentSession();
      signal.throwIfAborted();
      if (!binding) return { state: "unavailable" };
      if (entries.length === 0) return { state: "empty" };
      const expectedScope = integrityLeaseScope(entries);
      const root = join(await realpath(this.profile), "originals-v1");
      // The normal cache directory initializer clears staging files. Inspection only reads existing files.
      const directory = await existingCacheDirectory(root);
      const issues = [];
      const intactFiles = new Map();
      let needsRefresh = 0;
      let unreadable = 0;
      for (const grant of entries) {
        signal.throwIfAborted();
        let problem;
        try {
          const leaf = grant.key + ".pdf";
          if (!cacheFile.test(leaf) || !Number.isSafeInteger(grant.size) || grant.size <= 0 || grant.size > maxOriginalBytes ||
            typeof grant.checksum !== "string" || !/^[A-Za-z0-9+/]{22}==$/u.test(grant.checksum) ||
            grant.key !== originalCacheKey(this.origin, grant.accountId, grant.source, grant.checksum)) {
            throw new Error("invalid cache grant");
          }
          const path = join(root, leaf);
          const opened = directory ? await verifiedFile(path, grant.size, grant.checksum, signal) : null;
          if (opened) {
            await opened.file.close();
            intactFiles.set(path, opened.stats);
          } else {
            problem = "needs_refresh";
            needsRefresh++;
          }
        } catch {
          signal.throwIfAborted();
          problem = "unreadable";
          unreadable++;
        }
        if (problem && issues.length < maxIntegrityIssues) issues.push({ title: grant.title, problem });
      }
      for (const [path, identity] of intactFiles) {
        signal.throwIfAborted();
        const current = await lstat(path).catch(() => null);
        if (!current?.isFile() || !sameOriginalFile(identity, current)) return { state: "changed" };
      }
      const currentDirectory = await existingCacheDirectory(root);
      const current = await this.offline.listForCurrentSession();
      signal.throwIfAborted();
      if (this.#writing || current.binding?.key !== binding.key || integrityLeaseScope(current.entries) !== expectedScope ||
        (directory && currentDirectory ? !sameOriginalFile(directory, currentDirectory) : directory !== currentDirectory)) {
        return { state: "changed" };
      }
      return { state: "checked", checked: entries.length, intact: intactFiles.size, needsRefresh, unreadable, issues };
    } catch {
      return { state: signal.aborted ? "changed" : "unavailable" };
    } finally {
      this.#checkingIntegrity = false;
    }
  }

  async removeCached(key) {
    if (!this.offline || typeof key !== "string" || !/^[a-f0-9]{64}$/u.test(key)) return false;
    const endWriting = await this.#writeTurn();
    try {
      const { binding, entries } = await this.offline.manage([key]);
      const target = entries.find(entry => entry.key === key);
      return binding && target ? await this.#removeManaged(binding, target) : false;
    } catch { return false; }
    finally { endWriting(); }
  }

  async #removeManaged(binding, target) {
    const root = await this.directory();
    if (!(await this.offline.deactivate(target, binding.key))) return false;
    await this.invalidate(target.source);
    if (!await this.offline.isCurrentBinding(binding.key)) return false;
    try { await unlink(join(root, target.key + ".pdf")); }
    catch (error) { if (error?.code !== "ENOENT") return false; }
    await this.offline.forget(target);
    return true;
  }

  async clearCached() {
    const keys = [];
    let failed = 0;
    if (!this.offline) return null;
    const endWriting = await this.#writeTurn();
    try {
      const { binding, entries } = await this.offline.manage();
      if (!binding) return null;
      for (const entry of entries) {
        if (await this.#removeManaged(binding, entry).catch(() => false)) keys.push(entry.key);
        else failed++;
      }
    } catch { return null; }
    finally { endWriting(); }
    return { removed: keys.length, failed, keys };
  }

  #renewing;

  /** While the Library can be reached, downloaded originals keep their whole offline period without being opened again. */
  renewLeases() {
    return this.#renewing ??= this.#renewLeases().catch(() => 0).finally(() => { this.#renewing = undefined; });
  }

  async #renewLeases() {
    if (!this.offline) return 0;
    const signal = AbortSignal.any([this.#lifetime.signal, this.#accountLifetime.signal]);
    const { state, binding, entries } = await this.offline.manage();
    if (state !== "online") return 0;
    const due = this.offline.renewable(entries, binding);
    let renewed = 0;
    for (let start = 0; start < due.length; start += 100) {
      const batch = due.slice(start, start + 100), checks = await this.#checkCopies(batch, binding.key, signal);
      if (!checks) break;
      const current = batch.filter((entry, index) => checks[index].status === "current" && entry.checksum === checks[index].checksum &&
        entry.size === checks[index].sizeBytes && (!entry.sourceVersion || sameSourceVersion(entry.sourceVersion, checks[index])));
      if (current.length && await this.offline.renew(current.map(entry => entry.key), binding, current[0].accountId)) renewed += current.length;
    }
    return renewed;
  }

  async renewCached(key) {
    if (!this.offline || typeof key !== "string" || !/^[a-f0-9]{64}$/u.test(key)) return false;
    const endWriting = await this.#writeTurn();
    let opened;
    try {
      const { state, binding, entries } = await this.offline.manage([key]);
      const target = entries.find(entry => entry.key === key);
      if (state !== "online" || !binding || !target) return false;
      const signal = this.#lifetime.signal;
      const receipt = await this.authorize(target.source, signal, undefined, true);
      if (receipt.key !== key || receipt.accountId !== target.accountId || receipt.session?.key !== binding.key) return false;
      opened = await this.#openVerified(receipt, signal);
      if (!opened || signal.aborted || !(await this.offline.grant(receipt, target.source, target.title))) return false;
      return true;
    } catch { return false; }
    finally { await opened?.file.close().catch(() => {}); endWriting(); }
  }

  /**
   * Main-process-only helper for managed local compute (L1): verifies session ownership and
   * on-disk MD5 integrity of a cached original without exposing filesystem paths to the renderer.
   */
  async resolveVerifiedPathForCompute(key, signal) {
    if (!this.offline || typeof key !== "string" || !/^[a-f0-9]{64}$/u.test(key)) return null;
    signal = this.#sourceSignal(signal);
    const { binding, entries } = await this.offline.listForCurrentSession([key]);
    if (!binding) return null;
    const grant = entries.find(entry => entry.key === key);
    if (!grant || !validId(grant.accountId) || !Number.isSafeInteger(grant.size) || grant.size <= 0 || grant.size > maxOriginalBytes
      || !/^[A-Za-z0-9+/]{22}==$/u.test(grant.checksum)) return null;
    const path = join(await this.directory(), key + ".pdf");
    const opened = await this.#openVerified(grant, signal);
    if (!opened) return null;
    await opened.file.close().catch(() => {});
    if ((await this.offline.sessionKey())?.key !== binding.key || signal.aborted) return null;
    return {
      key: grant.key,
      path,
      identity: originalFileIdentity(opened.stats),
      size: grant.size,
      checksum: grant.checksum,
      source: grant.source,
      title: grant.title,
      accountId: grant.accountId,
      binding: binding.key,
    };
  }
}
