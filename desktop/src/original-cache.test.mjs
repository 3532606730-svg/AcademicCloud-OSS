import assert from "node:assert/strict";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { lstat, mkdir, mkdtemp, readFile, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DesktopOriginalCache } from "./original-cache.mjs";
import { DesktopOfflineAccess, originalCacheKey } from "./offline-access.mjs";

test("a socket lost after headers permits only verified, unexpired copies and never restores a denial", async t => {
  const profile = await mkdtemp(join(tmpdir(), "ac-reader-interruption-"));
  t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 5 }));
  let mode = "online", interrupted = 0;
  const server = createServer((request, response) => {
    if (mode === "online") return response.end(JSON.stringify({ account: { id: "member" } }));
    if (mode === "denied") { response.writeHead(403); return response.end(); }
    if (mode === "malformed") return response.end("{");
    response.writeHead(200, { "Content-Type": "application/json", "Content-Length": 128 });
    response.write('{"partial":');
    setTimeout(() => { interrupted++; response.destroy(); }, 25);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = "http://127.0.0.1:" + server.address().port;
  const session = { fetch, cookies: Object.assign(new EventEmitter(), {
    get: async () => [{ value: "test", httpOnly: true, expirationDate: Date.now() / 1000 + 172800 }],
  }) };
  const storage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => String(value) };
  const offline = new DesktopOfflineAccess({ session, origin, profile, storage });
  const cache = new DesktopOriginalCache({ session, origin, profile, offline });
  const authority = await offline.verifiedAccount();
  assert.equal(authority.state, "online");
  const source = { libraryId: "library", resourceId: "book", sourceId: "edition" };
  const bytes = Buffer.from("%PDF-test"), checksum = createHash("md5").update(bytes).digest("base64");
  const key = originalCacheKey(origin, "member", source, checksum);
  await writeFile(join(await cache.directory(), key + ".pdf"), bytes);
  assert.ok(await offline.grant({ key, session: authority.binding, accountId: "member", checksum, size: bytes.length }, source, "Book"));
  mode = "offline";
  assert.equal((await offline.verifiedAccount()).state, "offline");
  assert.equal((await cache.readerGrant(authority, source)).resource.sourceId, "edition");
  assert.equal(await cache.readerGrant(authority, { ...source, sourceId: "other" }), null);
  assert.equal(interrupted, 3);
  for (const code of ["EAI_AGAIN","ENOTFOUND","UND_ERR_HEADERS_TIMEOUT","ENETDOWN"]) {
    session.fetch = async () => { throw new TypeError("fetch failed", {cause: {code}}); };
    assert.equal((await offline.verifiedAccount()).state, "offline", code);
    assert.equal((await cache.readerGrant(authority,source)).resource.sourceId, "edition");
    assert.equal(await cache.readerGrant(authority,{...source,sourceId:"other"}), null);
  }
  session.fetch = fetch;
  mode = "malformed";
  assert.equal((await offline.verifiedAccount()).state, "unavailable");
  await assert.rejects(cache.readerGrant(authority, source), SyntaxError);
  mode = "denied";
  assert.equal(await cache.readerGrant(authority, source), null);
  mode = "offline";
  assert.equal(await cache.readerGrant(authority, source), null);
});

test("rechecking 257 originals avoids rehashing unchanged files but verifies replacements and account changes", async t => {
  const profile = await mkdtemp(join(tmpdir(),"ac-original-identities-"));
  t.after(() => rm(profile,{recursive:true,force:true,maxRetries:5}));
  const cache = new DesktopOriginalCache({session:{cookies:new EventEmitter()},origin:"https://workstation.test",profile});
  const root = await cache.directory();
  const bytes = Buffer.from("%PDF-test");
  const checksum = createHash("md5").update(bytes).digest("base64");
  const entries = Array.from({length:257},(_,i)=>({key:i.toString(16).padStart(64,"0"),checksum,size:bytes.length}));
  const path = entry => join(root,entry.key+".pdf");
  for (const entry of entries) {
    await writeFile(path(entry),bytes);
    assert.ok(await cache.deviceOriginalPresent(entry));
  }
  const opened = t.mock.method(fsPromises,"open");
  syncBuiltinESMExports();
  try {
    for (const entry of entries) assert.ok(await cache.deviceOriginalPresent(entry));
    assert.equal(opened.mock.callCount(),0);
    assert.equal(await cache.deviceOriginalPresent({...entries[0],checksum:"wrong"}),false);
    await writeFile(path(entries[1]),"%PDF-edit");
    assert.equal(await cache.deviceOriginalPresent(entries[1]),false);
    await cache.invalidate();
    assert.ok(await cache.deviceOriginalPresent(entries[2]));
    assert.equal(opened.mock.callCount(),3);
  } finally {
    opened.mock.restore();
    syncBuiltinESMExports();
  }
});

test("only Library saves, post-download checks and renewals request the current citation snapshot", async t => {
  const profile = await mkdtemp(join(tmpdir(),"ac-save-citation-"));
  t.after(() => rm(profile,{recursive:true,force:true}));
  const bytes = Buffer.from("%PDF-test");
  const origin = "https://workstation.test", source = {libraryId:"library",resourceId:"book",sourceId:"source"};
  const version = {resourceId:"book",sourceId:"source",artifactId:"item",artifactVersionId:"version"};
  const calls = [];
  let legacy = false;
  const session = {cookies:Object.assign(new EventEmitter(),{get:async()=>[
    {value:"member",httpOnly:true,expirationDate:Date.now()/1000+3600}]}),
    fetch:async(url,options)=>{
      const requested = options.headers?.["x-ac-citation-snapshot"];
      if (url.endsWith("/api/auth/session")) {
        assert.equal(requested,undefined);
        return Response.json({account:{id:"member"}});
      }
      if (url.endsWith("/pdf")) {
        assert.equal(requested,undefined);
        return new Response(bytes);
      }
      assert.ok(url.endsWith("/download?disposition=inline"));
      calls.push(requested);
      const download = {method:"GET",url:origin+"/pdf",source,artifactId:"item",artifactVersionId:"version",
        checksum:{algorithm:"md5",value:createHash("md5").update(bytes).digest("base64")},
        expiresAt:new Date(Date.now()+60000).toISOString(),sizeBytes:bytes.length};
      const citationSnapshot = {libraryId:"library",source:version,metadataVersion:"m".repeat(43),bibliographyVersion:"b".repeat(43),
        normalized:{item:{id:"book",type:"book",title:"Book "+calls.length,"title-short":"Book"},completeness:"partial",materialClass:null}};
      return Response.json(legacy ? {download} : {download,citationSnapshot});
    }};
  const storage = {isEncryptionAvailable:()=>true,encryptString:value=>Buffer.from(value),decryptString:value=>String(value)};
  const offline = new DesktopOfflineAccess({session,origin,profile,storage});
  const cache = new DesktopOriginalCache({session,origin,profile,offline});
  const ready = await cache.prepare(source,true,"Book");
  assert.equal(ready.kind,"ready");
  await cache.release(ready.handle);
  const entry = async () => (await offline.listForCurrentSession()).entries[0];
  const first = await entry();
  assert.equal((await offline.citationSnapshot(first)).normalized.item.title,"Book 2");
  assert.ok(await cache.renewCached(first.key));
  assert.equal((await offline.citationSnapshot(await entry())).normalized.item.title,"Book 3");
  assert.equal((await cache.authorize(source)).citationSnapshot,undefined);
  assert.equal((await cache.authorize({...source,libraryId:null},undefined,undefined,true)).citationSnapshot,undefined);
  legacy = true;
  assert.ok(await cache.renewCached(first.key));
  assert.equal(await offline.citationSnapshot(await entry()),null);
  assert.deepEqual(calls,["1","1","1",undefined,undefined,"1"]);
});

test("session invalidation during cache lookup aborts verification without crashing the host", async () => {
  const disk = await mkdtemp(join(tmpdir(), "ac-cache-interrupt-"));
  const key = "a".repeat(64);
  const file = join(disk, key + ".pdf");
  const source = { resourceId: "book", sourceId: "source", libraryId: "library" };
  const cache = new DesktopOriginalCache({ session: { cookies: new EventEmitter() }, origin: "http://127.0.0.1:4121", profile: disk });
  const bytes = Buffer.from("%PDF-cache-interruption-fixture");
  try {
    await writeFile(file, bytes);
    cache.authorize = async () => ({ key, size: bytes.length, checksum: createHash("md5").update(bytes).digest("base64"), expiresAt: Date.now() + 10_000 });
    cache.directory = async () => disk;
    const first = await cache.prepare(source, false);
    assert.equal(first.kind, "ready");
    assert.deepEqual(Buffer.from(await cache.read(first.handle, 0, 5)), Buffer.from("%PDF-"));
    await cache.release(first.handle);

    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    cache.directory = async () => { started.resolve(); await resume.promise; return disk; };
    const pending = cache.prepare(source, false);
    await started.promise;
    cache.invalidate();
    resume.resolve();
    assert.deepEqual(await pending, { kind: "failed" });
    const recovered = await cache.prepare(source, false);
    assert.equal(recovered.kind, "ready");
    await cache.release(recovered.handle);
  } finally {
    await unlink(file);
    await rmdir(disk);
  }
});

test("detecting Core reconnect aborts a pending offline open", async () => {
  const disk = await mkdtemp(join(tmpdir(), "ac-offline-reconnect-"));
  const key = "b".repeat(64);
  const file = join(disk, key + ".pdf");
  const bytes = Buffer.from("%PDF-local-read-proof");
  const grant = { key, binding: "cookie-binding", size: bytes.length,
    checksum: createHash("md5").update(bytes).digest("base64"), expiresAt: Date.now() + 60_000 };
  let online = false;
  const offline = {
    available: async () => online ? { state: "online", entries: [] } : { state: "offline", entries: [grant] },
    sessionKey: async () => ({ key: grant.binding }),
  };
  const cache = new DesktopOriginalCache({ session: { cookies: new EventEmitter() }, origin: "http://127.0.0.1:4121", profile: disk, offline });
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  try {
    await writeFile(file, bytes);
    cache.directory = async () => { started.resolve(); await resume.promise; return disk; };
    const pending = cache.prepareOffline(key);
    await started.promise;
    online = true;
    assert.equal((await cache.offlineList()).state, "online");
    resume.resolve();
    assert.deepEqual(await pending, { kind: "failed" });
  } finally {
    await unlink(file);
    await rmdir(disk);
  }
});

test("downloaded originals renew their offline period while online, a withdrawn or replaced one does not",async t=>{
  const profile=await mkdtemp(join(tmpdir(),"ac-renew-leases-")), origin="http://127.0.0.1:4121", hour=60*60*1000;
  t.after(()=>rm(profile,{recursive:true,force:true}));
  const checksum=Buffer.alloc(16).toString("base64"), sources=["read","withdrawn","replaced"].map(sourceId=>({resourceId:"book-"+sourceId,sourceId,libraryId:"library"}));
  let now=Date.now(), online=true, checks=0, cookie="first-sign-in";
  const session={
    cookies:Object.assign(new EventEmitter(),{get:async()=>[{value:cookie,expirationDate:(now+90*24*hour)/1000,httpOnly:true}]}),
    async fetch(url,options) {
      if (!online) throw new TypeError("offline");
      if (new URL(url).pathname==="/api/auth/session") return Response.json({account:{id:"member"}});
      checks++;
      return Response.json({accountId:"member",checks:JSON.parse(options.body).sources.map(item=>({...item,status:item.sourceId==="withdrawn" ? "denied" : "current",
        checksum:item.sourceId==="replaced" ? Buffer.alloc(16,1).toString("base64") : checksum,sizeBytes:512,artifactId:"item",artifactVersionId:"version"}))});
    }};
  const storage={isEncryptionAvailable:()=>true,encryptString:value=>Buffer.from(value),decryptString:value=>String(value)};
  const offline=new DesktopOfflineAccess({session,origin,profile,storage,now:()=>now});
  const cache=new DesktopOriginalCache({session,origin,profile,offline});
  for (const source of sources) assert.ok(await offline.grant({key:originalCacheKey(origin,"member",source,checksum),session:await offline.sessionKey(),accountId:"member",checksum,size:512},source,source.sourceId));
  const readable=async()=>(await offline.listForCurrentSession()).entries.map(entry=>entry.title);
  assert.equal(await cache.renewLeases(),0);
  assert.equal(checks,0,"a fresh permission is not asked for again");
  now+=20*hour;
  assert.deepEqual(await Promise.all([cache.renewLeases(),cache.renewLeases()]),[1,1]);
  assert.equal(checks,1);
  now+=20*hour;
  assert.deepEqual(await readable(),["read"]);
  online=false;
  assert.equal(await cache.renewLeases(),0);
  now+=5*hour;
  assert.deepEqual(await readable(),[],"offline it still ends a day after the last connection");
  online=true;cookie="signed-in-again";
  assert.equal(await cache.renewLeases(),1);
  assert.deepEqual(await readable(),["read"]);
});

test("search denies an old generation without revoking the current one and reports unconfirmed authorization", async t => {
  const profile = await mkdtemp(join(tmpdir(), "ac-search-authority-"));
  const origin = "http://127.0.0.1:4121";
  const accountId = "member";
  const source = { resourceId: "book", sourceId: "current", libraryId: "library" };
  const old = { ...source, sourceId: "old" };
  const checksum = Buffer.alloc(16).toString("base64");
  let responseCode = 200;
  let alter = body => body;
  const session = {
    cookies: Object.assign(new EventEmitter(), { get: async () => [
      { value: "search-fixture-cookie", expirationDate: Date.now() / 1000 + 60, httpOnly: true },
    ] }),
    async fetch(url, options) {
      if (new URL(url).pathname === "/api/auth/session") return Response.json({ account: { id: accountId } });
      assert.equal(url, origin + "/api/libraries/read-checks");
      assert.equal(options.method, "POST");
      if (responseCode !== 200) return new Response(null, { status: responseCode });
      const { sources } = JSON.parse(options.body);
      return Response.json(alter({ accountId, checks: sources.map(item => item.sourceId === old.sourceId
        ? { ...item, status: "stale" }
        : { ...item, status: "current", checksum, sizeBytes: 512, artifactId: "item", artifactVersionId: "version" }) }));
    },
  };
  const storage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => String(value) };
  const offline = new DesktopOfflineAccess({ session, origin, profile, storage });
  const cache = new DesktopOriginalCache({ session, origin, profile, offline });
  t.after(async () => { await unlink(offline.path).catch(() => {}); await rmdir(profile); });
  const binding = await offline.sessionKey();
  const keys = [];
  for (const version of [old, source]) {
    const key = originalCacheKey(origin, accountId, version, checksum);
    assert(await offline.grant({ key, session: binding, accountId, checksum, size: 512,
      sourceVersion: { ...version, artifactId: "item", artifactVersionId: "version" } }, version, "Book"));
    keys.push(key);
  }
  for (alter of [
    body => ({ ...body, accountId: "other" }),
    body => ({ ...body, checks: body.checks.slice(0, 1) }),
    body => ({ ...body, checks: [body.checks[0], body.checks[0]] }),
    body => ({ ...body, checks: body.checks.reverse() }),
    body => ({ ...body, checks: [body.checks[0], { ...body.checks[1], checksum: null }] }),
  ]) {
    await assert.rejects(cache.validateSearchGrants(binding.key, keys), /search_unavailable/u);
    assert.equal((await offline.listForCurrentSession()).entries.length, 2);
  }
  alter = body => body;
  assert.deepEqual(await cache.validateSearchGrants(binding.key, keys, { requireVersion: true }), [keys[1]]);
  assert.deepEqual((await offline.listForCurrentSession()).entries.map(entry => entry.key), [keys[1]]);
  responseCode = 500;
  await assert.rejects(cache.validateSearchGrants(binding.key, keys), /search_unavailable/u);
  responseCode = 200;
  for (const change of [{ artifactVersionId: "next" }, { sizeBytes: 511 }, { checksum: Buffer.alloc(16, 1).toString("base64") }]) {
    alter = body => ({ ...body, checks: [{ ...body.checks[0], ...change }] });
    assert.deepEqual(await cache.validateSearchGrants(binding.key, keys, { requireVersion: true }), []);
  }
  responseCode = 404;
  await assert.rejects(cache.validateSearchGrants(binding.key, keys), /search_unavailable/u);
  assert.deepEqual((await offline.listForCurrentSession()).entries.map(entry => entry.key), [keys[1]]);
  responseCode = 200;
  alter = () => ({ accountId, checks: [{ ...source, status: "denied" }] });
  assert.deepEqual(await cache.validateSearchGrants(binding.key, keys), []);
  assert.deepEqual((await offline.listForCurrentSession()).entries, []);
});

test("cancelling or changing accounts during a batch discards its reply before checking more originals", async () => {
  const entries = Array.from({length:101}, (_, index) => ({
    accountId:"member", key:String(index), source:{resourceId:"book-" + index, sourceId:"edition", libraryId:null},
  }));
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    let requests = 0, current = true, revocations = 0;
    const offline = {
      manage:async()=>({binding:{key:"session"},state:"online",entries}), hasLease:()=>true,
      isCurrentBinding:async()=>current, revokeSources:async()=>{revocations++;},
    };
    const session = { cookies:new EventEmitter(), fetch:async (_url, options) => {
      requests++;
      const {sources} = JSON.parse(options.body);
      assert.equal(sources.length,100);
      assert.ok(sources.every(item=>!Object.hasOwn(item,"libraryId")));
      if (cancel) controller.abort();
      else current = false;
      return Response.json({accountId:"member",checks:sources.map(item=>({...item,status:"denied"}))});
    }};
    const cache = new DesktopOriginalCache({origin:"https://workstation.test",offline,session});
    const lookup = cache.validateSearchGrants("session", entries.map(entry=>entry.key), {signal:controller.signal});
    if (cancel) await assert.rejects(lookup,{name:"AbortError"});
    else assert.deepEqual(await lookup,[]);
    assert.equal(requests,1);
    assert.equal(revocations,0);
  }
});

test("read-only cache inspection reports damaged and missing copies, and discards results after lease revocation", async t => {
  const profile = await mkdtemp(join(tmpdir(), "ac-cache-integrity-"));
  const root = join(profile, "originals-v1");
  const origin = "http://127.0.0.1:4121";
  let cookie = "integrity-fixture-member";
  let requests = 0;
  const session = {
    cookies: Object.assign(new EventEmitter(), { get: async () => [
      { value: cookie, expirationDate: Date.now() / 1000 + 600, httpOnly: true },
    ] }),
    async fetch() { requests++; throw new Error("integrity check must use the local copy"); },
  };
  const storage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => String(value) };
  const offline = new DesktopOfflineAccess({ session, origin, profile, storage });
  const cache = new DesktopOriginalCache({ session, origin, profile, offline });
  const staging = join(root, "11111111-1111-1111-1111-111111111111.part");
  const files = [staging];
  t.after(async () => {
    for (const path of [...files, offline.path]) await unlink(path).catch(() => {});
    await rm(profile, { recursive: true, force: true });
  });
  assert.deepEqual(await cache.checkIntegrity(), { state: "empty" });
  await assert.rejects(lstat(root), { code: "ENOENT" });

  const binding = await offline.sessionKey();
  const bytes = Buffer.from("%PDF-cache-inspection");
  const damaged = Buffer.from(bytes);
  damaged[damaged.length - 1] ^= 1;
  const checksum = createHash("md5").update(bytes).digest("base64");
  await mkdir(root);
  await writeFile(staging, "incomplete");
  for (const item of [{ id: "intact", bytes }, { id: "damaged", bytes: damaged }, { id: "missing", bytes: null }]) {
    const source = { resourceId: item.id, sourceId: "version", libraryId: "library" };
    const key = originalCacheKey(origin, "member", source, checksum);
    assert(await offline.grant({ key, session: binding, accountId: "member", checksum, size: bytes.length }, source, item.id));
    if (item.bytes) {
      const file = join(root, key + ".pdf");
      files.push(file);
      await writeFile(file, item.bytes);
    }
  }
  const sealedBefore = await readFile(offline.path);
  const report = await cache.checkIntegrity();
  assert.deepEqual(report, { state: "checked", checked: 3, intact: 1, needsRefresh: 2, unreadable: 0,
    issues: [{ title: "missing", problem: "needs_refresh" }, { title: "damaged", problem: "needs_refresh" }] });
  assert.deepEqual(await readFile(offline.path), sealedBefore);
  assert.deepEqual(await readFile(files[1]), bytes);
  assert.deepEqual(await readFile(files[2]), damaged);
  assert.equal(await readFile(staging, "utf8"), "incomplete");

  cookie = "integrity-fixture-other-account";
  assert.deepEqual(await cache.checkIntegrity(), { state: "empty" });
  cookie = "integrity-fixture-member";
  const finalRead = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const leased = offline.listForCurrentSession.bind(offline);
  let reads = 0;
  t.mock.method(offline, "listForCurrentSession", async () => {
    if (++reads === 2) { finalRead.resolve(); await resume.promise; }
    return leased();
  });
  const pending = cache.checkIntegrity();
  await Promise.race([finalRead.promise, pending.then(result => { throw new Error(`Unexpected state: ${result.state}`); })]);
  try {
    assert.deepEqual(await cache.checkIntegrity(), { state: "busy" });
    await offline.revoke(binding.key);
  } finally {
    resume.resolve();
  }
  assert.deepEqual(await pending, { state: "changed" });
  assert.equal(requests, 0);
});

test("local PDF capacity follows free space and refuses an oversized stage without evicting older work", async t => {
  const profile = await mkdtemp(join(tmpdir(),"ac-cache-disk-"));
  const session = {cookies:new EventEmitter(), fetch:async () => { throw Error("unexpected download"); }};
  const origin = "https://workstation.test", binding = {key:"session"};
  const offline = {manage:async () => ({state:"online",binding,entries:[]}), isCurrentBinding:async () => true};
  const cache = new DesktopOriginalCache({session,origin,profile,offline});
  const root = await cache.directory();
  const previous = join(root, "a".repeat(64) + ".pdf");
  const bytes = Buffer.from("%PDF-kept");
  await writeFile(previous,bytes);
  let freeMiB = 4096;
  const mocked = t.mock.method(fsPromises, "statfs", async path => {
    assert.equal(path,root);
    return {bsize:4096, bavail:freeMiB*256};
  });
  t.after(async () => {
    mocked.mock.restore();
    syncBuiltinESMExports();
    await rm(profile,{recursive:true,force:true});
  });
  syncBuiltinESMExports();
  assert.equal((await cache.cacheSummary()).maxBytes, (4096-512)*1024*1024);
  freeMiB = 513;
  const target = join(root, "b".repeat(64) + ".pdf");
  assert.deepEqual(await cache.download(root,target,{size:2*1024*1024},{},new AbortController().signal), {kind:"limit",reason:"space"});
  assert.deepEqual(await readFile(previous),bytes);
  await assert.rejects(lstat(target),{code:"ENOENT"});
});

test("the 512 MiB cache cap also applies to files eligible for paired processing", async t => {
  const profile = await mkdtemp(join(tmpdir(), "ac-cache-size-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const cache = new DesktopOriginalCache({ profile, origin: "https://workstation.test", session: {cookies:new EventEmitter()}, offline: {} });
  const source = { resourceId: "book", sourceId: "edition" };
  const cap = 512 * 1024 * 1024;
  const download = t.mock.method(cache, "download", async () => ({kind:"failed"}));
  for (const size of [cap, cap + 1, 2 * cap, 2 * cap + 1]) {
    cache.authorize = async () => ({ key: "a".repeat(64), size, session: {} });
    if (size === cap) assert.deepEqual(await cache.prepare(source, false), {kind:"missing"});
    else assert.deepEqual(await cache.prepare(source, true, "Book"), {kind:"limit", reason:"size"});
  }
  assert.equal(download.mock.callCount(), 0);
});

test("targeted offline checks decrypt only the requested editions and recheck lease and session", async t => {
  const profile = await mkdtemp(join(tmpdir(),"ac-targeted-lookup-"));
  t.after(() => rm(profile,{recursive:true,force:true}));
  const origin = "http://127.0.0.1:4121", accountId = "member";
  let now = Date.now(), cookie = "test-session";
  const session = {
    cookies: Object.assign(new EventEmitter(), {get:async()=>[
      {value:cookie,httpOnly:true,expirationDate:now / 1000 + 86400 * 2},
    ]}),
    fetch:async()=>{ throw new TypeError("net::ERR_CONNECTION_REFUSED"); },
  };
  const opened = [];
  const storage = {isEncryptionAvailable:()=>true, encryptString:value=>Buffer.from(value),
    decryptString:buffer=>{
      const value = String(buffer);
      const key = JSON.parse(value)?.key;
      if (key) opened.push(key);
      return value;
    }};
  const offline = new DesktopOfflineAccess({profile,origin,session,storage,now:()=>now});
  const cache = new DesktopOriginalCache({profile,origin,session,offline});
  const binding = await offline.sessionKey();
  const keys = [];
  for (const resourceId of ["first","other","last"]) {
    const source = {resourceId,sourceId:"active"};
    const key = originalCacheKey(origin,accountId,source,"x");
    assert.ok(await offline.grant({key,accountId,session:binding,checksum:"x",size:512},source,"Test"));
    keys.push(key);
  }
  const target = keys[1];
  opened.length = 0;
  assert.deepEqual(await cache.validateSearchGrants(binding.key,[target,target]),[target]);
  assert.deepEqual(opened,[target]);
  for (const method of ["listForCurrentSession","available","manage"]) {
    opened.length = 0;
    assert.deepEqual((await offline[method]([target])).entries.map(e=>e.key),[target]);
    assert.deepEqual(opened,[target]);
    assert.deepEqual((await offline[method]([])).entries,[]);
    assert.deepEqual(opened,[target]);
  }
  assert.equal((await offline.listForCurrentSession()).entries.length,3);
  cookie = "other-session";
  assert.deepEqual(await cache.validateSearchGrants(binding.key,[target]),[]);
  cookie = "test-session";
  now += 86400000;
  assert.deepEqual(await cache.validateSearchGrants(binding.key,[target]),[]);
  assert.deepEqual((await offline.available([target])).entries,[]);
  assert.equal((await offline.manage([target])).entries.length,1);
});
