import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { originalRequest, sameSourceVersion } from "./original-cache.mjs";
import { originalCacheKey } from "./offline-access.mjs";

import { requestAccountJson } from "./cloud-account.mjs";
import { DEVICE_TEXT_PAGE_SIZE, libraryTextLocators, searchLibraryText } from "./library-text-search.mjs";

const validId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
const catalogueFilters = new Set(["materialClass", "contributor", "language", "publisher", "year", "editionType",
  "dynasty", "reignTitle", "editorialRole", "series", "volume"]);

function searchFields(entry) {
  const info = entry.catalogue;
  return info ? [entry.title,info.title,...(info.authorLabels ?? []),info.date].filter(Boolean) : [entry.title];
}

function sharedCoverage(value) {
  if (value == null) return null;
  const {pageCount,nativeTextPages,sharedOcrPages,coveredPages} = value;
  if (![nativeTextPages,sharedOcrPages,coveredPages].every(n=>Number.isSafeInteger(n) && n>=0) ||
      (pageCount !== null && (!Number.isSafeInteger(pageCount) || pageCount < coveredPages)) ||
      coveredPages < Math.max(nativeTextPages,sharedOcrPages) || coveredPages > nativeTextPages+sharedOcrPages) return undefined;
  return {pageCount,nativeTextPages,sharedOcrPages,coveredPages};
}

export async function readAgentLibrary(kind, input, connection) {
  const { authority } = connection;
  if (authority.state !== "online" || !input || typeof input !== "object") return null;
  const { libraryId, limit, query, cursor } = input;
  let path = "/api/libraries";
  if (kind === "indexed_passages") {
    if (input.sourceFilters!==undefined || input.resourceIds!==undefined || !validId(libraryId) || typeof query !== "string" || !query.trim() || query.length>1000 ||
        !Number.isSafeInteger(limit) || limit<1 || limit>32 || !Number.isSafeInteger(input.offset) || input.offset<0 ||
        (input.documentId!==undefined && !validId(input.documentId)) ||
        (input.source!==undefined && !["resourceId","sourceId","artifactId","artifactVersionId"].every(key=>validId(input.source?.[key])))) return null;
    const body={query,limit,offset:input.offset,...(input.documentId && {documentId:input.documentId}),
      ...(input.source && {source:Object.fromEntries(["resourceId","sourceId","artifactId","artifactVersionId"].map(key=>[key,input.source[key]]))})};
    const reply=await requestAccountJson({...connection,method:"POST",requiresProtocol:true,path:path+"/"+libraryId+"/passages",body:JSON.stringify(body),maxResponseBytes:2*1024*1024});
    if (reply.statusCode===503 && reply.body?.error==="service_unreachable" && !connection.signal?.aborted) return {unreachable:true};
    if (reply.body?.error==="server_upgrade_required") return reply.body;
    return reply.statusCode===200 ? {window:reply.body,expiresAt:authority.expiresAt} : {statusCode:reply.statusCode};
  }
  if (kind === "source_locator" || kind === "reader_page") {
    if (!validId(input.resourceId) || !validId(input.sourceId) || input.physicalPage !== undefined) return null;
    const params = new URLSearchParams({resourceId:input.resourceId, sourceId:input.sourceId});
    if (kind === "source_locator" && input.coverage === true) params.set("coverage","1");
    if (kind === "reader_page") {
      if (!Number.isSafeInteger(input.page) || input.page < 1 || input.page > 1000000) return null;
      params.set("page",String(input.page));
    }
    path = "/api/research-agent/context/" + (kind === "reader_page" ? "page?" : "source?") + params;
  } else if (kind === "library_scope") {
    if (libraryId !== null && !validId(libraryId)) return null;
  } else if (kind === "catalogue_page" && input.inventory !== undefined) {
    if (!validId(libraryId) || !["full", "digest"].includes(input.inventory) ||
        (cursor != null && (typeof cursor !== "string" || !cursor || cursor.length > 8000))) return null;
    path += "/" + libraryId + "/catalogue-discovery?" + new URLSearchParams({
      filter:"uncatalogued", inventory:input.inventory, ...(cursor && {cursor}),
    });
  } else if (kind === "catalogue_summary") {
    if (!validId(libraryId)) return null;
    path += "/" + libraryId + "/catalogue-discovery?filter=uncatalogued&summary=1";
  } else if (kind === "library_text_states") {
    if (!validId(libraryId) || typeof input.state !== "string" || !/^[a-z_]{1,32}$/u.test(input.state)) return null;
    if (cursor !== undefined && !validId(cursor)) return null;
    path += "/" + libraryId + "/search/text-states?" + new URLSearchParams({state:input.state,...(cursor && {cursor})});
  } else {
    if (!validId(libraryId) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) return null;
    const params = new URLSearchParams({limit:String(limit)});
    if (kind === "catalogue_page") {
      if (cursor != null && (typeof cursor !== "string" || !cursor || cursor.length > 8000)) return null;
      params.set("filter", "uncatalogued");
      if (cursor) params.set("cursor", cursor);
      path += "/" + libraryId + "/catalogue-discovery?" + params;
    } else if (kind === "holdings_search") {
      if (typeof query !== "string" || query.length > 100) return null;
      if (cursor != null && (typeof cursor !== "string" || !cursor || cursor.length > 8000)) return null;
      if (cursor) params.set("cursor",cursor);
      if (input.sort !== undefined) {
        if (typeof input.sort !== "string" || !/^[a-z_]{1,32}$/u.test(input.sort)) return null;
        params.set("sort",input.sort);
      }
      if (input.mode !== undefined && input.mode !== "hybrid" && input.mode !== "exact") return null;
      if (input.mode === "exact") params.set("mode", "exact");
      params.set("q", query);
      if (input.filters !== undefined) {
        if (!input.filters || typeof input.filters !== "object" || Array.isArray(input.filters)) return null;
        for (const [key,value] of Object.entries(input.filters)) {
          if (!catalogueFilters.has(key) || typeof value !== "string" || !value.length || value.length > 128) return null;
          params.set(key,value);
        }
      }
      path += "/" + libraryId + "/holdings/search";
      if (input.resourceIds !== undefined) {
        const ids = input.resourceIds;
        if (!Array.isArray(ids) || !ids.length || ids.length > 10000 || !ids.every(validId)) return null;
        const allowed = new Set(ids);
        const options = { ...connection, maxResponseBytes: 2 * 1024 * 1024 };
        let response = await requestAccountJson({ ...options, method:"POST", path,
          body:JSON.stringify({ ...Object.fromEntries(params), limit, resourceIds: ids }) });
        // Existing Core releases only serve GET. Never expose an unfiltered response to an agent.
        if (response.statusCode === 404 || response.statusCode === 405) {
          response = await requestAccountJson({ ...options, method:"GET", path:path + "?" + params, requiresProtocol:input.mode==="exact" });
          if (response.body?.error==="server_upgrade_required") return response.body;
        }
        if (response.statusCode !== 200 || !Array.isArray(response.body?.results)) return null;
        return { catalogueOrigin:"cloud", results:response.body.results.filter(row => allowed.has(row?.fileId)), nextCursor:response.body.nextCursor };
      }
      path += "?" + params;
    } else return null;
  }
  const requiresProtocol = (kind==="source_locator" && input.coverage===true) ||
    (kind==="library_text_states" && !!cursor) || (kind==="holdings_search" && input.mode==="exact");
  const response = await requestAccountJson({...connection, path, method:"GET", requiresProtocol, maxResponseBytes:2 * 1024 * 1024});
  if (kind === "catalogue_page" || kind === "catalogue_summary") {
    // The host refreshes the account before retrying a lost read. Never retry denials or writes.
    if (!connection.signal?.aborted && [502,503,504].includes(response.statusCode)) return {unreachable:true};
    if (kind === "catalogue_page" && input.inventory) {
      if ([401,403,404].includes(response.statusCode)) return {error:"not_found"};
      if ((response.statusCode === 400 && ["invalid_query","invalid_request"].includes(response.body?.error)) ||
          (response.statusCode === 200 && Array.isArray(response.body?.entries))) return {error:"inventory_unsupported"};
    }
  }
  if (kind === "catalogue_summary") {
    if ([401,403,404].includes(response.statusCode)) return {error:"not_found"};
    if ((response.statusCode === 400 && ["invalid_query","invalid_request"].includes(response.body?.error))
        || (response.statusCode === 200 && Array.isArray(response.body?.entries))) return {error:"summary_unsupported"};
    if (response.statusCode !== 200 || !response.body || typeof response.body !== "object" || "error" in response.body) return null;
  }
  if (requiresProtocol && response.body?.error==="server_upgrade_required") return response.body;
  if ((kind === "reader_page" || (kind === "library_scope" && input.selectedHoldings)) &&
      response.statusCode===503 && response.body?.error==="service_unreachable" && !connection.signal?.aborted) return {unreachable:true};
  if (kind === "library_text_states" && cursor && response.statusCode === 400 && response.body?.error === "invalid_query")
    return {error:"invalid_input"};
  if (kind === "library_text_states" && [401,403,404].includes(response.statusCode)) return {error:"not_found"};
  if (response.statusCode !== 200) return null;
  if (kind === "source_locator" || kind === "reader_page") {
    const { source, libraryId } = response.body ?? {};
    if (!validId(libraryId) || source?.resourceId !== input.resourceId || source.sourceId !== input.sourceId
      || !validId(source.artifactId) || !validId(source.artifactVersionId)) return null;
    if (kind === "source_locator" && input.coverage === true) {
      const coverage = sharedCoverage(response.body.coverage);
      return coverage === undefined ? null : {source,libraryId,expiresAt:authority.expiresAt,coverage};
    }
    return {source, libraryId, expiresAt:authority.expiresAt,
      ...(kind === "reader_page" && {page:response.body.page, ...(typeof response.body.title === "string" && {title:response.body.title})})};
  }
  if (kind === "holdings_search") return Array.isArray(response.body?.results) ? {...response.body,catalogueOrigin:"cloud"} : null;
  if (kind !== "library_scope") return response.body;
  const libraries = response.body?.libraries;
  if (!Array.isArray(libraries)) return null;
  const membership = libraries.find(library => libraryId === null ? library?.isDefault === true : library?.id === libraryId);
  return validId(membership?.id) ? membership.id : null;
}

export async function requestCatalogueMetadata(kind, input, connection) {
  const invalid = {statusCode:400, body:{error:"invalid_input"}};
  if (connection.authority.state !== "online") return {statusCode:503,body:{error:"service_unreachable"}};
  if (!input || !validId(input.libraryId) || !input.target) return invalid;
  const { resourceId, sourceId, artifactId, artifactVersionId } = input.target;
  if (![resourceId,sourceId,artifactId,artifactVersionId].every(validId)) return invalid;
  const root = "/api/libraries/" + input.libraryId + "/holdings/" + resourceId + "/metadata";
  const source = {sourceId,artifactId,artifactVersionId};
  const query = new URLSearchParams(source);
  let method = "GET", path, body;
  if (kind === "catalogue_metadata_read" || kind === "catalogue_citation_read") path = root + "/source?" + query;
  else {
    const {operationKey,proposalDigest} = input;
    if (!validId(operationKey) || !/^[a-f0-9]{64}$/u.test(proposalDigest)) return invalid;
    path = root + "/operations/" + operationKey;
    if (kind === "catalogue_metadata_receipt") {
      query.set("proposalDigest",proposalDigest);
      path += "?" + query;
    } else if (kind === "catalogue_metadata_apply") {
      if (!/^[A-Za-z0-9_-]{43}$/u.test(input.expectedRecordVersion) || !input.metadata || typeof input.metadata !== "object") return invalid;
      method = "PUT";
      body = JSON.stringify({source,proposalDigest,expectedRecordVersion:input.expectedRecordVersion,metadata:input.metadata});
      if (Buffer.byteLength(body)>32*1024) return invalid;
    } else return invalid;
  }
  return requestAccountJson({...connection, method, path, body, maxResponseBytes:512*1024});
}

export async function requestLibraryCataloguing(kind,input,connection) {
  if (connection.authority.state !== "online" || !validId(input?.libraryId)) return {statusCode:503};
  if (kind==="library_cataloguing_history") {
    const {cursor}=input;
    if (Object.keys(input).some(key=>key!=="libraryId" && key!=="cursor") ||
        (cursor!=null && (!Number.isSafeInteger(cursor) || cursor<1))) return {statusCode:400};
    return requestAccountJson({...connection,method:"GET",maxResponseBytes:262144,
      path:"/api/libraries/"+input.libraryId+"/catalog-batches/history"+(cursor ? "?cursor="+cursor : "")});
  }
  if (kind==="library_cataloguing_details") {
    const {batchId,filter,cursor,selectedHoldings}=input;
    return requestAccountJson({...connection, method:"POST", requiresProtocol:true,
      path:"/api/libraries/"+input.libraryId+"/metadata/cataloguing-details",
      body:JSON.stringify({batchId,filter,cursor,selectedHoldings}),maxResponseBytes:262144});
  }
  const root="/api/libraries/"+input.libraryId+"/metadata/cataloguing-queue";
  if (kind==="library_cataloguing_start" && validId(input.requestId) && ["uncatalogued","incomplete"].includes(input.filter)) {
    return requestAccountJson({...connection,method:"POST",requiresProtocol:input.selectedHoldings!==undefined,path:input.selectedHoldings===undefined ? root : root+"/selected",
      body:JSON.stringify({requestId:input.requestId,filter:input.filter,selectedHoldings:input.selectedHoldings}),maxResponseBytes:4096});
  }
  if (kind==="library_cataloguing_status" && input.latest===true && input.batchId===undefined)
    return requestAccountJson({...connection,method:"POST",requiresProtocol:true,path:root+"/latest",
      body:JSON.stringify({selectedHoldings:input.selectedHoldings}),maxResponseBytes:4096});
  if (kind==="library_cataloguing_status" && /^[a-f0-9]{64}$/u.test(input.batchId ?? ""))
    return requestAccountJson({...connection,method:"GET",path:root+"/"+input.batchId,maxResponseBytes:4096});
  return {statusCode:400};
}

// The Agent can start only the first-party, zero-service-fee text queue. This route never accepts a provider or a remote URL.
export async function requestLibraryTextProcessing(kind,input,connection) {
  if (connection.authority.state !== "online" || !validId(input?.libraryId)) return null;
  const path="/api/libraries/"+input.libraryId+"/text-processing";
  let request;
  if (kind === "library_text_start") {
    if (!/^[a-f0-9]{64}$/u.test(input.requestId ?? "") || Object.keys(input).some(key=>!["libraryId","requestId","selectedHoldings"].includes(key))) return null;
    request={method:"POST",requiresProtocol:input.selectedHoldings!==undefined,path:input.selectedHoldings===undefined ? path : path+"/selected",
      body:JSON.stringify({requestId:input.requestId,selectedHoldings:input.selectedHoldings})};
  } else if (kind === "library_text_status") {
    if (Object.keys(input).some(key=>!["libraryId","batchId","cursor","limit"].includes(key))) return null;
    const params=new URLSearchParams();
    if (input.batchId != null) {
      if (!validId(input.batchId)) return null;
      params.set("batchId",input.batchId);
    }
    if (input.cursor != null) {
      if (typeof input.cursor !== "string" || !input.cursor || input.cursor.length>8000) return null;
      params.set("cursor",input.cursor);
    }
    if (input.limit != null) {
      if (!Number.isSafeInteger(input.limit) || input.limit<1 || input.limit>100) return null;
      params.set("limit",String(input.limit));
    }
    request={method:"GET",path:path+(params.size ? "?"+params : "")};
  } else return null;
  const {body,statusCode}=await requestAccountJson({...connection,...request,maxResponseBytes:2*1024*1024});
  if (kind==="library_text_start" && body?.error==="server_upgrade_required") return body;
  if (kind==="library_text_start" && statusCode===409 && body?.error==="conflict") return {error:"idempotency_conflict"};
  return statusCode>=200 && statusCode<300 && body?.libraryId===input.libraryId && validId(body.batchId)
    && (input.batchId==null || body.batchId===input.batchId) && body.execution==="local_pull" ? body : null;
}

const keyPattern=/^[a-f0-9]{64}$/u;
const handlePattern=/^[a-f0-9-]{36}$/u;
const unavailable=()=>({statusCode:404,body:{error:"source_unavailable"}});
const ok=body=>({statusCode:200,body});
const normalizeSelection=text=>text.normalize("NFC").replace(/\s+/gu," ").trim();

export class DeviceLibrary {
  #savedOriginals = new Map();
  #catalogueHints;
  #saveTail = Promise.resolve();
  constructor({compute,originals,offline}) { this.compute=compute;this.originals=originals;this.offline=offline; }

  clearCatalogueHints() {
    clearTimeout(this.#catalogueHints?.timer);
    this.#catalogueHints = undefined;
  }

  #searchHints(authority) {
    const {accountId,binding:{key}} = authority;
    if (this.#catalogueHints?.binding !== key || this.#catalogueHints.accountId !== accountId) {
      this.clearCatalogueHints();
      const timer = setTimeout(()=>this.clearCatalogueHints(),60_000);
      timer.unref();
      this.#catalogueHints = {binding:key,accountId,timer,values:new Map()};
    }
    return this.#catalogueHints.values;
  }

  readerGrant(authority, target, metadataOnly) { return this.originals.readerGrant(authority, target, metadataOnly); }

  async prepareOriginal(source, store, title, checkedSession) {
    const result = await this.originals.prepare(source, store, title, checkedSession);
    if (result.offlineSaved) {
      const grant = await this.originals.ocrAuthority(result.handle).catch(() => null);
      if (grant) void this.compute.queueCachedBook(grant);
    }
    return result;
  }

  // A captured passage can be revisited offline as soon as its verified original is ready.
  // Serialize downloads without holding up the evidence transaction or the next page turn.
  retainCitedOriginal(authority, grant) {
    if (authority.state !== "online" || grant?.accountId !== authority.accountId || grant.holdingOnly) return;
    const source = originalRequest(grant.resource);
    if (!source || !grant.resource.title) return;
    const session = { accountId: authority.accountId, binding: authority.binding.key };
    const key = originalCacheKey(this.originals.origin, session.accountId, source, grant.checksum);
    const pending = `${session.binding}:${key}`;
    const inFlight = this.#savedOriginals.get(pending);
    if (inFlight) return inFlight;
    this.#saveTail = this.#saveTail.then(async () => {
      if (grant.expiresAt <= Date.now() || !await this.offline.isCurrentBinding(session.binding)) return;
      const cached = (await this.grants(authority,[key])).get(key);
      if (cached && this.offline.hasLease(cached, authority.binding) && await this.originals.deviceOriginalPresent(cached)) return;
      const result = await this.prepareOriginal(source, true, grant.resource.title, session);
      if (result.kind === "ready") await this.originals.release(result.handle);
    }).catch(() => { /* The saved passage remains available online if the optional download fails. */ })
      .finally(() => this.#savedOriginals.delete(pending));
    this.#savedOriginals.set(pending, this.#saveTail);
    return this.#saveTail;
  }

  async #sourceEntry(authority, source, signal) {
    const grants = await this.grants(authority);
    const entries = [...grants.values()].filter(e => e.source.resourceId === source.resourceId && e.source.sourceId === source.sourceId);
    if (entries.length !== 1) return null;
    let [entry] = entries;
    if (!entry.source.libraryId || !await this.originals.deviceOriginalPresent(entry,signal)) return null;
    if (!entry.sourceVersion && authority.state === "online") {
      // Older receipts gain a version only after the same authenticated bytes have been rechecked.
      const receipt = await this.originals.authorize(entry.source,signal,{accountId:entry.accountId,binding:entry.binding});
      await this.offline.rememberSourceVersion(receipt);
      entry = (await this.grants(authority,[entry.key])).get(entry.key);
    }
    return entry?.sourceVersion?.resourceId === source.resourceId && entry.sourceVersion.sourceId === source.sourceId ? entry : null;
  }

  async #readablePages(authority, source, signal) {
    const entry = await this.#sourceEntry(authority,source,signal);
    return entry && sameSourceVersion(entry.sourceVersion,source) ? this.compute.agentTextPages(entry) : null;
  }

  async offlineCitation(authority, libraryId, source, signal) {
    if (authority.state !== "offline" || !validId(libraryId) || !validId(source?.resourceId) || !validId(source.sourceId)) return null;
    const entry = await this.#sourceEntry(authority,source,signal);
    if (entry?.source.libraryId !== libraryId || (source.artifactId !== undefined && !sameSourceVersion(entry.sourceVersion,source)) ||
        (source.artifactVersionId !== undefined && entry.sourceVersion.artifactVersionId !== source.artifactVersionId)) return null;
    const snapshot = await this.offline.citationSnapshot(entry);
    const expiresAt = Math.min(authority.expiresAt,entry.expiresAt);
    if (signal?.aborted || snapshot?.libraryId !== libraryId || !sameSourceVersion(snapshot.source,entry.sourceVersion) ||
        !(expiresAt > Date.now())) return null;
    return {...snapshot, expiresAt};
  }

  /** A page as the researcher's assistant reads it. `confirmed` names the edition and carries the text the Library has for the page.
   * That text gives way only to the researcher's own correction. Without it the cached original and what was recognised here are read. */
  async readAgentPage(authority, confirmed, physicalPage, signal, locator) {
    let entry;
    if (authority.state === "offline") {
      if (!validId(locator?.resourceId) || !validId(locator?.sourceId) || locator.physicalPage !== undefined ||
        !Number.isSafeInteger(physicalPage) || physicalPage < 1 || physicalPage > 1000000) return null;
      entry = await this.#sourceEntry(authority, locator, signal);
      if (!entry || !this.offline.hasLease(entry,authority.binding)) return null;
      confirmed = {source:entry.sourceVersion, libraryId:entry.source.libraryId, title:entry.title, page:null,
        expiresAt:Math.min(entry.expiresAt,authority.expiresAt)};
    }
    if (confirmed?.page === undefined || !confirmed.source || confirmed.expiresAt <= Date.now()) return confirmed;
    const { source, libraryId, page: shared } = confirmed;
    // A reading asked for by its id stays valid while the Library has it.
    if (shared && locator?.textId === shared.pageTextId) return confirmed;
    entry ??= await this.#sourceEntry(authority, source, signal);
    // A copy of another edition says nothing about this one.
    if (entry && (entry.source.libraryId !== libraryId || !sameSourceVersion(entry.sourceVersion,source))) entry = null;
    let page;
    // An interrupted read says nothing about the page either. Only an empty answer means that it has no text.
    const attempt = async read => {
      try { return await read(); }
      catch (error) { if (signal?.aborted) throw error; }
    };
    if (entry) {
      const authorized = async () => (await this.originals.validateSearchGrants(authority.binding.key, [entry.key], {requireVersion:true,signal})).includes(entry.key);
      if (!await authorized()) return shared ? confirmed : null;
      page = await attempt(() => this.compute.readAgentPage(entry, physicalPage, signal, !!shared));
      if (page === undefined) return shared ? confirmed : null;
      if (page && (!await authorized() || !await this.originals.deviceOriginalPresent(entry, signal))) return shared ? confirmed : null;
    } else if (!shared && authority.state === "online") {
      const sourceRanges = await attempt(() => this.originals.onlinePageSource(authority, source, libraryId, signal));
      if (!sourceRanges) return null;
      page = await attempt(() => sourceRanges.nativePage(physicalPage, ranges => this.compute.readAgentPage(ranges, physicalPage, signal)));
      if (page === undefined || (page && !await sourceRanges.current())) return null;
    }
    if (confirmed.expiresAt <= Date.now()) return null;
    if (!page) return confirmed;
    const textDigest=createHash("sha256").update(page.text).digest("hex");
    const native=page.kind==="native", corrected=page.kind==="corrected", reader=native ? "device-pdfjs-native-v1" : "device-ocr-v1";
    const pageTextId=(native ? "" : "own_")+createHash("sha256").update(JSON.stringify([source.sourceId,source.artifactVersionId,physicalPage,reader,textDigest])).digest("hex");
    return {...confirmed,page:{resourceId:source.resourceId,sourceId:source.sourceId,physicalPage,
      derivation:native ? "native_text" : corrected ? "donated_transcription" : "ocr_machine",
      ...(corrected && {contributor:authority.loginName || "researcher"}),
      pageTextId,producerRevision:corrected ? pageTextId : reader,text:page.text,textDigest,truncated:page.truncated,rank:0}};
  }

  // Unlike evidence cards, linked transcriptions require the original to be present
  // before the first write. Recheck the ordinary grants after any shared download.
  async linkedTranscriptionGrants(authority, draft, select) {
    const { fileId: resourceId, sourceId, physicalPage } = draft;
    if (authority.state === "online" && validId(resourceId) && validId(sourceId) &&
        Number.isSafeInteger(physicalPage) && physicalPage > 0 && physicalPage <= 1_000_000) {
      const grant = await this.readerGrant(authority, { resourceId, sourceId });
      if (!grant || grant.holdingOnly || !(grant.expiresAt > Date.now()) || grant.accountId !== authority.accountId ||
          grant.resource?.resourceId !== resourceId || grant.resource.sourceId !== sourceId ||
          (draft.libraryId != null && grant.resource.libraryId !== draft.libraryId)) return [];
      await this.retainCitedOriginal(authority, grant);
    }
    return this.transcriptionGrants(authority, select);
  }

  async #presentOriginals(entries, signal) {
    const present = [];
    for (let start=0; start<entries.length; start+=4) {
      signal?.throwIfAborted();
      const batch = await Promise.all(entries.slice(start,start+4).map(async entry =>
        await this.originals.deviceOriginalPresent(entry,signal) ? entry : null));
      present.push(...batch.filter(Boolean));
    }
    signal?.throwIfAborted();
    return present;
  }

  async transcriptionGrants(authority, select,signal) {
    const ledger = await this.grants(authority);
    const cached = new Map();
    for (const entry of ledger.values()) {
      const {resourceId} = entry.source;
      if (!this.offline.hasLease(entry,authority.binding) ||
        entry.key !== originalCacheKey(this.originals.origin,authority.accountId,entry.source,entry.checksum)) continue;
      cached.set(resourceId,cached.has(resourceId) ? null : entry);
    }
    if (!cached.size) return [];
    const selected = await select([...cached.keys()], [...cached.values()].filter(Boolean).map(entry => entry.source));
    if (!Array.isArray(selected) || selected.length > cached.size || selected.some(id => !cached.has(id))) throw new Error("source_unavailable");
    const entries = [...new Set(selected)].map(id=>cached.get(id)).filter(Boolean);
    const present = await this.#presentOriginals(entries,signal);
    const valid = new Set();
    for (let start=0; start<present.length; start+=128) {
      const keys = present.slice(start,start+128).map(entry=>entry.key);
      for (const key of await this.originals.validateSearchGrants(authority.binding.key,keys,{signal})) valid.add(key);
    }
    return present.filter(entry=>valid.has(entry.key)).map(entry=>({
      accountId:authority.accountId, size:entry.size, checksum:entry.checksum, expiresAt:Math.min(entry.expiresAt,authority.expiresAt),
      resource:{...entry.source,title:entry.title,mediaType:"application/pdf",authorLabels:null,contributorLabels:null,date:null,materialClass:null},
    }));
  }

  async collectionHolding(authority, resourceId) {
    const verified = await this.readerGrant(authority,{resourceId},true);
    const resource = verified?.metadata?.resource ?? verified?.resource;
    if (!resource || resource.resourceId !== resourceId || (!verified.metadata && verified.accountId !== authority.accountId)) return null;
    return {holdingOnly:true, accountId:authority.accountId, resource,
      expiresAt:Math.min(authority.expiresAt, verified.expiresAt ?? authority.expiresAt)};
  }

  async projectLink(authority, resourceId, connection, coverage = false) {
    if (!validId(resourceId) || !(authority.expiresAt > Date.now())) return [];
    if (authority.state === "offline") return this.collectionSources(authority, [resourceId], connection?.signal);
    if (authority.state !== "online" || !connection || connection.authority.accountId !== authority.accountId ||
        connection.authority.binding.key !== authority.binding.key) return [];
    const proof = await this.collectionHolding(authority, resourceId);
    const resource = proof?.resource;
    if (!validId(resource?.libraryId) || !validId(resource.sourceId) || resource.mediaType !== "application/pdf" ||
        typeof resource.title !== "string" || !(proof.expiresAt > Date.now())) return [];
    // Obtain the exact edition without opening a page or requesting a download grant.
    const locator = await readAgentLibrary("source_locator", { resourceId, sourceId: resource.sourceId, ...(coverage && {coverage}) }, connection);
    if (coverage && locator?.error==="server_upgrade_required") return [locator];
    if (locator?.libraryId !== resource.libraryId || !(proof.expiresAt > Date.now())) return [];
    const { sourceId, artifactId, artifactVersionId } = locator.source;
    return [{ accountId: authority.accountId, libraryId: resource.libraryId, title: resource.title, ...(coverage && {coverage:locator.coverage}),
      source: { resourceId, sourceId, artifactId, artifactVersionId }, expiresAt: Math.min(locator.expiresAt, proof.expiresAt) }];
  }

  async collectionSources(authority, resourceIds, signal, queries, holdings) {
    const entries = await this.#matchingOriginals(authority, resourceIds, signal, queries, holdings);
    return entries && entries.map(e=>({accountId:authority.accountId,source:e.sourceVersion,libraryId:e.source.libraryId,title:e.title,expiresAt:Math.min(e.expiresAt,authority.expiresAt)}));
  }

  async #matchingOriginals(authority, resourceIds, signal, queries, holdings) {
    if (resourceIds === undefined && queries === undefined && !holdings) return null;
    if (resourceIds !== undefined && (!Array.isArray(resourceIds) || resourceIds.length > 10000 || !resourceIds.every(validId))) return null;
    let matchesTitle;
    if (queries !== undefined) {
      if (!Array.isArray(queries) || !queries.length || queries.length > 3 ||
          [...queries].some(query => typeof query !== "string" || !query.trim() || query.length > 300)) return null;
      const packaged = new URL("../compute-runtime/node_modules/@academiccloud/compute-contracts/dist/han-fold.js", import.meta.url);
      const { foldHistoricalVariants } = await import(existsSync(packaged) ? packaged :
        new URL("../../compute-contracts/dist/han-fold.js", import.meta.url));
      const normalize = holdings?.mode === "exact" ? text => text.normalize("NFC") : foldHistoricalVariants;
      const terms = queries.map(query => normalize(query).trim());
      if (terms.includes("")) return null;
      matchesTitle = title => {
        const folded = normalize(title);
        return terms.some(term => folded.includes(term));
      };
    }
    const wanted = resourceIds === undefined ? null : new Set(resourceIds);
    const current = await this.grants(authority), byResource = new Map();
    for (const entry of current.values()) {
      const id = entry.source.resourceId;
      if (!validId(id) || (wanted && !wanted.has(id))) continue;
      // A title match must not disambiguate two cached editions of one resource.
      byResource.set(id, byResource.has(id) ? null : entry);
    }
    const candidates = [];
    for (const entry of byResource.values()) {
      if (!entry?.source.libraryId || entry.sourceVersion?.resourceId !== entry.source.resourceId ||
          entry.sourceVersion.sourceId !== entry.source.sourceId || !validId(entry.sourceVersion.artifactId) ||
          !validId(entry.sourceVersion.artifactVersionId) || typeof entry.title !== "string" || !(entry.expiresAt > Date.now())) continue;
      if (holdings?.libraryId != null && entry.source.libraryId !== holdings.libraryId) continue;
      candidates.push(entry);
    }
    if (matchesTitle || holdings) {
      const tagged = holdings ? candidates.filter(e=>e.citationId) : [];
      // Never serve a hint as an authorized record. The final check below reads the current pair.
      const fields = tagged.length ? await this.offline.catalogueFields(tagged,signal,this.#searchHints(authority)) : new Map();
      let count = 0;
      for (const entry of candidates) {
        const catalogue = fields.get(entry.key);
        const candidate = catalogue ? {...entry,catalogue} : entry;
        if (matchesTitle && !searchFields(candidate).some(matchesTitle)) continue;
        candidates[count++] = candidate;
        if (!holdings && count === 12) break;
      }
      candidates.length = count;
    }
    if (holdings) {
      // Global results are score ordered. Prioritize literal titles before the
      // bounded integrity checks, without changing the Agent's cursor order.
      if (holdings.exactTitle) {
        candidates.sort((a,b)=>Number(holdings.exactTitle(b))-Number(holdings.exactTitle(a)));
      }
      const after = holdings.cursor == null ? -1 : candidates.findIndex(e => e.source.resourceId === holdings.cursor);
      if (holdings.cursor != null && after < 0) return null;
      candidates.splice(0, after + 1);
    }
    if (!candidates.length) return [];
    const present=[];
    for(let i=0;i<candidates.length;i+=4){
      const batch=await Promise.all(candidates.slice(i,i+4).map(async entry=>await this.originals.deviceOriginalPresent(entry,signal)?entry:null));
      present.push(...batch.filter(Boolean));
      if (holdings && present.length > holdings.limit && i+4 < candidates.length) {
        // Revoked or missing grants must not exhaust the page before later matches are checked.
        const valid = new Set(await this.originals.validateSearchGrants(authority.binding.key,present.map(e=>e.key),{requireVersion:true,signal}));
        for (let j=present.length-1;j>=0;j--) if (!valid.has(present[j].key)) present.splice(j,1);
        if (present.length > holdings.limit) break;
      }
    }
    const expectedVersions=new Map(present.map(entry=>[entry.key,entry.sourceVersion]));
    const keys=new Set(await this.originals.validateSearchGrants(authority.binding.key,[...expectedVersions.keys()],{requireVersion:true,expectedVersions,signal}));
    signal?.throwIfAborted();
    const verified = present.filter(e=>keys.has(e.key));
    const tagged = verified.filter(e=>e.catalogue);
    if (!tagged.length) return verified;
    // The saved catalogue may have been invalidated while verifying the original.
    const currentFields = await this.offline.catalogueFields(tagged,signal);
    signal?.throwIfAborted();
    return verified.filter(entry=>{
      if (!entry.catalogue) return true;
      entry.catalogue = currentFields.get(entry.key);
      return !matchesTitle || searchFields(entry).some(matchesTitle);
    });
  }

  async nativePassages(authority,input,signal) {
    const {libraryId,documentId,source,query,resourceIds,sourceFilters} = input ?? {};
    if ((libraryId !== null && !validId(libraryId)) || typeof query !== "string" || !query.trim() || query.length>1000 ||
        (documentId!==undefined && !validId(documentId)) ||
        (source!==undefined && !["resourceId","sourceId","artifactId","artifactVersionId"].every(key=>validId(source?.[key]))) ||
        (resourceIds!==undefined && (!Array.isArray(resourceIds) || resourceIds.length>10000 || !resourceIds.every(validId)))) return null;
    const filters = new Map();
    if (sourceFilters !== undefined) {
      if (!Array.isArray(sourceFilters) || sourceFilters.length>10000) return null;
      for (const filter of sourceFilters) {
        if (!validId(filter?.resourceId) || !validId(filter.sourceId) ||
            ["libraryId","artifactId","artifactVersionId"].some(k=>filter[k]!==undefined && !validId(filter[k]))) return null;
        const values = filters.get(filter.resourceId) ?? [];
        values.push(filter);
        filters.set(filter.resourceId,values);
      }
    }
    const ids = resourceIds && new Set(resourceIds);
    const requested = source?.resourceId ?? documentId;
    const included = id => (!requested || id===requested) && (!ids || ids.has(id)) && (!sourceFilters || filters.has(id));
    const grants = await this.grants(authority);
    const fields = ["resourceId","sourceId","artifactId","artifactVersionId"];
    const candidates = [...grants.values()].filter(entry => {
      const version = entry.sourceVersion;
      return version && fields.every(k=>validId(version[k])) && entry.expiresAt > Date.now() && validId(entry.source.libraryId) &&
        (!libraryId || entry.source.libraryId === libraryId) && included(version.resourceId) &&
        version.resourceId === entry.source.resourceId && version.sourceId === entry.source.sourceId &&
        (!documentId || version.resourceId === documentId) &&
        (!source || fields.every(k=>source[k]===version[k])) &&
        (!sourceFilters || filters.get(version.resourceId).some(filter=>
          (!filter.libraryId || filter.libraryId===entry.source.libraryId) &&
          fields.every(k=>filter[k]===undefined || filter[k]===version[k])));
    });
    let keys = candidates.map(entry=>entry.key);
    if (!keys.length) return null;
    const available = new Set(candidates.map(entry=>entry.source.resourceId));
    const expected = sourceFilters ? [...filters.keys()] : resourceIds ?? [...grants.values()]
      .filter(entry=>!libraryId || entry.source.libraryId===libraryId).map(entry=>entry.source.resourceId);
    const missing = expected.some(id=>included(id) && !available.has(id));
    // Removing even a nonmatching edition changes BM25 statistics. Recompute
    // once on the verified subset and fail closed if it changes again.
    for (let attempt=0;attempt<2;attempt++) {
      const window = await this.compute.searchNativePages(authority.binding.key,query,keys,signal,true);
      if (!window || !Array.isArray(window.matches)) return null;
      const idsToCheck = [...new Set(keys.map(key=>grants.get(key).source.resourceId))];
      const checked = await this.#matchingOriginals(authority,idsToCheck,signal);
      if (!checked?.length) return null;
      const current = new Map(checked.map(entry=>[entry.key,entry]));
      const verified = keys.filter(key=>{
        const entry = grants.get(key), proof = current.get(key);
        return proof && proof.source.libraryId===entry.source.libraryId &&
          fields.every(k=>entry.sourceVersion[k]===proof.sourceVersion[k]);
      });
      if (!verified.length) return null;
      if (verified.length !== keys.length) {
        keys = verified;
        continue;
      }
      const partial = missing || attempt>0 || window.partial;
      if (partial && !window.matches.length) return null;
      const expiresAt = Math.min(authority.expiresAt,...verified.map(key=>current.get(key).expiresAt));
      if (!(expiresAt>Date.now())) return null;
      const authorized = new Set(verified), hits = [];
      for (const {key,page,digest} of window.matches) {
        if (!authorized.has(key)) return null;
        const proof = current.get(key);
        hits.push({libraryId:proof.source.libraryId,source:proof.sourceVersion,physicalPage:page,digest});
      }
      return {nativeHits:hits,expiresAt,...(partial && {partial:true})};
    }
    return null;
  }

  async agentEvidence(authority, kind, input, connection) {
    const signal=connection?.signal;
    signal?.throwIfAborted();
    if (kind === "library_scope") {
      // Only attest the origin of an automatic selection. Each later read still requires its own grant.
      const {libraryId,selectedHoldings:rows}=input ?? {};
      if (authority.state!=="offline" || !validId(libraryId) || !Array.isArray(rows) || !rows.length || rows.length>100 ||
          !rows.every(row=>validId(row?.resourceId) && validId(row.sourceId))) return null;
      const selected=new Map(rows.map(row=>[row.resourceId,row]));
      if (selected.size!==rows.length) return null;
      const entries=await this.#matchingOriginals(authority,[...selected.keys()],signal);
      const now=Date.now();
      return entries?.length===selected.size && authority.expiresAt>now && entries.every(entry=>
        entry.expiresAt>now && entry.source.libraryId===libraryId && sameSourceVersion(entry.sourceVersion,selected.get(entry.source.resourceId)))
        ? libraryId : null;
    }
    if (kind === "indexed_passages") return this.nativePassages(authority,input,signal);
    if (kind === "holdings_search" && (authority.state === "offline" || (authority.state === "online" && input?.libraryId === null))) {
      const {libraryId,query,limit,cursor,filters,sort,mode,resourceIds} = input ?? {};
      // An explicit order without query asks for every holding, here the cached ones in no particular order.
      const all = query === "" && typeof sort === "string" && sort !== "relevance";
      if ((libraryId !== null && !validId(libraryId)) || typeof query !== "string" || (!query.trim() && !all) || query.length > 100 ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 100 || (cursor != null && !validId(cursor)) ||
          (sort !== undefined && sort !== "relevance" && !all) || (mode !== undefined && !["exact","hybrid"].includes(mode)) ||
          (filters !== undefined && (!filters || typeof filters !== "object" || Array.isArray(filters) || Object.keys(filters).length)) ||
          (resourceIds !== undefined && (!Array.isArray(resourceIds) || !resourceIds.length))) return null;
      const matches = await this.#matchingOriginals(authority,resourceIds,signal,all ? undefined : [query],{libraryId,limit,cursor,mode});
      // A cache miss cannot establish that the shared catalogue has no results.
      if (!matches?.length || !(authority.expiresAt > Date.now()) || matches.some(entry => entry.expiresAt <= Date.now())) return null;
      const results = matches.slice(0,limit).map(({sourceVersion:source,title,source:{libraryId:originLibrary},catalogue}) => ({
        fileId:source.resourceId,catalogueDisplayTitle:catalogue?.title ?? title,
        ...(catalogue && catalogue.title !== title && {displayName:title}),
        authorLabels:catalogue?.authorLabels ?? null,date:catalogue?.date ?? null,
        holding:{...(libraryId === null && {libraryId:originLibrary}),sourceId:source.sourceId,artifactId:source.artifactId,versionId:source.artifactVersionId},
      }));
      return {catalogueOrigin:"device_cache",results,nextCursor:matches.length > limit ? results.at(-1).fileId : null};
    }
    if (kind==="transcription_files") {
      const ledger=await this.grants(authority);
      return [...new Set([...ledger.values()].map(entry=>entry.source.resourceId))];
    }
    if (kind==="transcription_grants") {
      if (!Array.isArray(input) || input.length>128 || !input.every(id=>typeof id==="string" && /^[A-Za-z0-9_-]{1,128}$/u.test(id))) return null;
      const wanted=new Set(input);
      return this.transcriptionGrants(authority,cached=>cached.filter(id=>wanted.has(id)),signal);
    }
    if (kind === "ocr_progress") {
      const {instanceId,resourceIds}=input ?? {};
      if (!validId(instanceId) || !Array.isArray(resourceIds) || !resourceIds.length || resourceIds.length>20 ||
          !resourceIds.every(validId) || new Set(resourceIds).size!==resourceIds.length) return null;
      const entries=await this.#matchingOriginals(authority,resourceIds,signal);
      if (!entries?.length || signal?.aborted) return null;
      const grants=new Map(entries.map(entry=>[entry.key,entry]));
      const report=await this.compute.agentOcrReport(undefined,{instanceId,grants,binding:authority.binding.key});
      if (signal?.aborted || entries.some(e=>e.expiresAt<=Date.now())) return null;
      return report;
    }
    if (kind === "document_coverage") {
      if (!validId(input?.resourceId) || Object.keys(input).length !== 1) return null;
      try {
        const [entry] = await this.projectLink(authority,input.resourceId,connection,true);
        if (entry?.error==="server_upgrade_required") return entry;
        if (!entry || !Number.isSafeInteger(entry.expiresAt) || entry.expiresAt <= Date.now() ||
            !validId(entry.libraryId) || !validId(entry.source.sourceId)) return null;
        const {resourceId,sourceId,artifactId,artifactVersionId} = entry.source;
        const readable = await this.#readablePages(authority,entry.source,signal).catch(()=>null);
        return {...entry,source:{resourceId,sourceId,artifactId,artifactVersionId},coverage:entry.coverage ?? null,
          ...(readable && {device:readable}),offline:authority.state === "offline"};
      } catch { return null; }
    }
    if (kind === "project_link") return this.projectLink(authority, input?.resourceId, connection);
    if (kind === "collection_sources") return this.collectionSources(authority, input?.resourceIds, signal, input?.queries);
    if (kind === "search") {
      if (!input || typeof input.query !== "string" || input.kinds?.length && !input.kinds.includes("library_page")) return [];
      const limit = Math.max(1,Math.min(input.limit ?? 40,80));
      const libraryId = input.libraryId ?? input.sharedLibraryId;
      if (input.projectId && connection && validId(input.sharedLibraryId)) {
        const ids = input.resourceIds;
        if (!Array.isArray(ids) || !ids.length || ids.length > 10000 || !ids.every(validId)) return [];
        const result = await searchLibraryText(input.sharedLibraryId, input.query, input.mode,
          () => this.projectHits(authority, { ...input, libraryId: input.sharedLibraryId }, limit, signal), connection, ids);
        return libraryTextLocators(result, limit);
      }
      if (!input.projectId && input.resourceIds !== undefined) return [];
      if (!input.projectId && connection && validId(libraryId)) {
        const result = await this.libraryText(authority,libraryId,input.query,connection,input.mode,input.libraryId ?? null);
        return libraryTextLocators(result,limit);
      }
      const {hits} = input.projectId ? await this.projectHits(authority, input, limit, signal)
        : await this.#pageMatches(authority, input, limit, undefined, signal);
      return hits.map(({title,locator,machineOcr,correctionRevision,matchKind}) => ({title,matchKind,resourceId:locator.fileId,sourceId:locator.sourceId,...(locator.source && {source:locator.source}),
        libraryId:locator.libraryId ?? null,physicalPage:locator.physicalPage,...(correctionRevision && {correctionRevision}), representation:correctionRevision ? "account_private_ocr_correction" : machineOcr ? "own_ocr_unverified" : "native_text"}));
    }
    if (kind !== "source" || !input || typeof input.resourceId !== "string" || typeof input.sourceId !== "string") return null;
    const entry=await this.#sourceEntry(authority,input,signal);
    if (!entry) return null;
    if (input.physicalPage !== undefined) {
      if (!Number.isSafeInteger(input.physicalPage) || input.physicalPage < 1 || !/^[a-f0-9]{64}$/u.test(input.digest ?? "")) return null;
      const opened = await this.originals.openDeviceOriginal(entry,authority.binding.key,signal);
      if (opened.kind !== "ready") return null;
      try {
        const page = await this.compute.readPageOcr(opened.handle,input.physicalPage);
        if (page.state !== "ready") return null;
        const corrected = input.correctionRevision !== undefined;
        if (corrected && (!Number.isSafeInteger(input.correctionRevision) || input.correctionRevision < 2 ||
          page.revision !== input.correctionRevision || typeof page.correctedText !== "string")) return null;
        const selected = corrected ? page.correctedText : page.text;
        if (!selected.trim()) return null;
        const buffer = new Uint8Array(12000);
        const {read,written} = new TextEncoder().encodeInto(selected,buffer);
        if (input.truncated !== ((!corrected && page.truncated) || read < selected.length)) return null;
        if (createHash("sha256").update(buffer.subarray(0,written)).digest("hex") !== input.digest) return null;
      } finally { await this.originals.release(opened.handle); }
    }
    if (!(await this.originals.validateSearchGrants(authority.binding.key,[entry.key],{requireVersion:true,signal})).includes(entry.key)) return null;
    return {source:entry.sourceVersion,libraryId:entry.source.libraryId,expiresAt:entry.expiresAt,cachedPdfTitle:entry.title,
      ...(input.correctionRevision !== undefined && {physicalPage:input.physicalPage,correctionRevision:input.correctionRevision})};
  }

  async retireReaderGeneration(authority,resourceId,sourceId) {
    const ledger=await this.offline.listForCurrentSession();
    if (ledger.binding?.key!==authority.binding.key) throw new Error("sync_reader_authority_unavailable");
    for (const entry of ledger.entries) {
      if (entry.accountId!==authority.accountId || entry.source.resourceId!==resourceId || entry.source.sourceId!==sourceId) continue;
      await this.originals.invalidate(entry.source);
      if (!await this.offline.revoke(ledger.binding.key,entry.source,{generationOnly:true}))
        throw new Error("sync_reader_authority_unavailable");
    }
  }

  async readerWorkspacePage(authority, request, runtime, current) {
    // Reading status and collection entries name a file. They need its metadata, never its pages.
    const collection = request.path.startsWith("/api/workspace/collections/") || request.path.split("?")[0] === "/api/workspace/reading";
    const offlineRecent = authority.state === "offline" && request.path.split("?")[0] === "/api/workspace/recent";
    const remaining = offlineRecent ? new Set([...(await this.grants(authority)).values()].map(entry => entry.source.sourceId)) : null;
    const grants = new Map();
    let after, visible = 0;
    do {
      if (!await current()) return unavailable();
      const page = await runtime.call("reader-page-targets", {request, after});
      if (!page) return {statusCode:400,body:{error:"invalid_input"}};
      const candidates = remaining ? page.items.filter(item => remaining.has(item.sourceId)) : page.items;
      if (remaining) for (const item of candidates) remaining.delete(item.sourceId);
      const ids = [...new Set(candidates.map(item => item.resourceId))].filter(id => !grants.has(id));
      for (let index = 0; index < ids.length; index += 4) {
        if (!await current()) return unavailable();
        await Promise.all(ids.slice(index,index+4).map(async resourceId => {
          try { grants.set(resourceId,collection ? await this.collectionHolding(authority,resourceId) : await this.readerGrant(authority,{resourceId})); }
          catch(error) { if (error?.code !== "source_denied") throw error; grants.set(resourceId,null); }
        }));
      }
      visible += page.items.filter(item => {
        const grant = grants.get(item.resourceId);
        return grant && (collection || grant.resource.sourceId === item.sourceId);
      }).length;
      if (collection) for (const id of ids) if (!grants.get(id)) grants.delete(id);
      after = page.after;
      if (visible > page.limit || remaining?.size === 0) break;
    } while (after);
    if (!await current()) return unavailable();
    return runtime.call("reader-request",{request,grant:[...grants.values()].filter(Boolean)});
  }

  async grants(authority, keys = null) {
    const current=await this.offline.listForCurrentSession(keys);
    if (current.binding?.key!==authority.binding.key) return new Map();
    return new Map(current.entries.filter(e=>e.accountId===authority.accountId && e.binding===authority.binding.key).map(e=>[e.key,e]));
  }

  // Recheck only editions already on screen. Renderer locators never grant access.
  async checkSearchEditions(authority, locators, signal) {
    if (!Array.isArray(locators) || !locators.length || locators.length > 80 ||
        locators.some(item => typeof item?.deviceKey !== "string" || !/^[a-f0-9]{64}$/u.test(item.deviceKey))) return false;
    const keys = [...new Set(locators.map(item => item.deviceKey))];
    const ledger = await this.grants(authority,keys);
    const expectedVersions = new Map();
    for (const {deviceKey,fileId,sourceId,libraryId,source} of locators) {
      const entry = ledger.get(deviceKey);
      if (!entry || !this.offline.hasLease(entry,authority.binding) ||
          fileId !== entry.source.resourceId || sourceId !== entry.source.sourceId ||
          (libraryId ?? null) !== (entry.source.libraryId ?? null)) return false;
      if (source || entry.sourceVersion) {
        if (!sameSourceVersion(source,entry.sourceVersion)) return false;
        expectedVersions.set(deviceKey,entry.sourceVersion);
      }
    }
    const present = await this.#presentOriginals(keys.map(key => ledger.get(key)),signal);
    if (present.length !== keys.length) return false;
    const verified = new Set(await this.originals.validateSearchGrants(authority.binding.key,keys,{expectedVersions,signal}));
    return authority.expiresAt > Date.now() && keys.every(key => verified.has(key));
  }

  async search(authority,input,result,signal) {
    signal?.throwIfAborted();
    if (result.statusCode!==200 || !Array.isArray(result.body?.hits) || !input || typeof input.query!=="string" || input.projectId) return result;
    const limit=Math.max(1,Math.min(Number.isSafeInteger(input.limit)?input.limit:40,80));
    const include = kind => !input.kinds?.length || input.kinds.includes(kind);
    const offset=input.devicePageOffset;
    if (offset!==undefined && (!Number.isSafeInteger(offset) || offset<0 || input.kinds?.length!==1 || input.kinds[0]!=="library_page"))
      return {statusCode:400,body:{error:"invalid_query"}};
    const pages=include("library_page") ? await this.#pageMatches(authority,input,offset===undefined ? 100 : limit,undefined,signal,offset) : null;
    let fresh=pages?.hits ?? [];
    if (offset!==undefined) {
      // Do not mix in the unpaged Core preview or expose counts from unverified originals.
      return ok({query:input.query,normalizedQuery:result.body.normalizedQuery,mode:result.body.mode,
        hits:fresh,totalHits:fresh.length,countsByKind:{library_page:fresh.length},
        ...(pages.indexState && {deviceIndex:pages.indexState}),devicePages:{offset,more:pages.more}});
    }
    // On cold offline startup there is no shared catalogue. Reuse the Agent's
    // verified title lookup, keeping device keys on the local UI path only.
    const titles=[];
    if (include("library_holding") && authority.expiresAt>Date.now()) {
      const term=input.query.trim().normalize("NFC");
      const exactTitle=entry=>searchFields(entry).some(value=>value.normalize("NFC").includes(term));
      const entries=await this.#matchingOriginals(authority,undefined,signal,[input.query],{
        libraryId:input.libraryId,limit:100,mode:input.mode,exactTitle,
      });
      // Title verification can renew or retire leases while a search is in flight.
      if (fresh.length) {
        const current=await this.grants(authority,fresh.map(hit=>hit.locator.deviceKey));
        fresh=fresh.filter(({locator})=>{
          const entry=current.get(locator.deviceKey);
          return entry?.expiresAt>Date.now() && entry.source.sourceId===locator.sourceId &&
            entry.source.resourceId===locator.fileId && entry.source.libraryId===locator.libraryId &&
            (!locator.source || sameSourceVersion(entry.sourceVersion,locator.source));
        });
      }
      const represented=new Set(result.body.hits.filter(hit=>hit.kind==="library_holding").map(hit=>hit.locator.fileId));
      for (const entry of entries?.slice(0,100) ?? []) {
        if (Math.min(entry.expiresAt,authority.expiresAt)<=Date.now()) continue;
        const {resourceId,sourceId,libraryId}=entry.source;
        if (represented.has(resourceId)) continue;
        const exact=exactTitle(entry);
        titles.push({id:"device-title:"+entry.key,kind:"library_holding",title:entry.catalogue?.title ?? entry.title,
          snippet:entry.catalogue ? [entry.catalogue.authorLabels?.join(", "),entry.catalogue.date,
            entry.catalogue.title !== entry.title && entry.title].filter(Boolean).join(" · ") : "",
          matchKind:exact?"exact":"variant_folded",score:exact?120:95,updatedAt:null,
          locator:{entityId:resourceId,fileId:resourceId,sourceId,libraryId,deviceKey:entry.key,source:entry.sourceVersion}});
      }
    }
    if (pages?.indexState) result=ok({...result.body,deviceIndex:pages.indexState});
    if (!fresh.length && !titles.length && !pages?.more) return result;
    const merged=[...result.body.hits,...titles,...fresh].sort((a,b)=>b.score-a.score).slice(0,limit);
    // Count only editions that survived both the local integrity check and the final grant check.
    const counts = new Map();
    for (const hit of fresh) {
      const key = hit.locator.deviceKey;
      counts.set(key, hit.hitPages ?? (counts.get(key) ?? 0) + 1);
    }
    const total = [...counts.values()].reduce((sum,count) => sum + count, 0);
    const moreDevicePages=pages?.more || fresh.length>merged.filter(hit=>hit.kind==="library_page" && hit.locator.deviceKey).length;
    return ok({...result.body,hits:merged,...(moreDevicePages && {moreDevicePages:true}),totalHits:result.body.totalHits+total+titles.length,
      countsByKind:{...result.body.countsByKind,library_page:(result.body.countsByKind?.library_page ?? 0)+total,
        library_holding:(result.body.countsByKind?.library_holding ?? 0)+titles.length}});
  }

  // Private records open the exact original they belong to, from this device where a copy is kept.
  async locateRecordHits(authority,result,grants) {
    const linked = hit => ["translation","transcription","page_note","evidence_card"].includes(hit.kind) && hit.locator.fileId;
    if (result.statusCode!==200 || !result.body.hits.some(linked)) return result;
    const ledger = await this.grants(authority);
    const proofs = new Map(grants.map(grant => [grant.resource.resourceId,grant]));
    const hits = [];
    for (const hit of result.body.hits) {
      if (!linked(hit)) { hits.push(hit); continue; }
      const {fileId,sourceId} = hit.locator;
      const proof = proofs.get(fileId);
      // A page note does not record its Library.
      const libraryId = hit.kind==="page_note" ? proof?.resource.libraryId : hit.locator.libraryId;
      if (!proof || proof.holdingOnly || proof.accountId!==authority.accountId || !(proof.expiresAt>Date.now()) || proof.resource.sourceId!==sourceId || proof.resource.libraryId!==libraryId) return unavailable();
      const key = originalCacheKey(this.originals.origin,authority.accountId,proof.resource,proof.checksum);
      const entry = ledger.get(key);
      const located = {...hit,locator:{...hit.locator,libraryId},
        ...(hit.kind==="translation" && {title:proof.resource.title || hit.title})};
      if (entry && this.offline.hasLease(entry,authority.binding) && await this.originals.deviceOriginalPresent(entry)) {
        hits.push({...located,locator:{...located.locator,deviceKey:key}});
      } else if (authority.state === "online" && proof.online) {
        hits.push(located);
      } else return unavailable();
    }
    return ok({...result.body,hits});
  }

  async projectHits(authority, input, limit, signal) {
    const collection = await this.collectionSources(authority, input.resourceIds, signal);
    if (!collection?.length) return {hits:[]};
    const matches = await this.#pageMatches(authority, input, limit, collection, signal);
    const {hits} = matches;
    const checked = await this.collectionSources(authority, [...new Set(hits.map(hit => hit.locator.fileId))], signal);
    if (!checked || hits.some(({locator}) => !checked.some(({source}) => source.resourceId === locator.fileId && source.sourceId === locator.sourceId))) return {hits:[]};
    return matches;
  }

  async #pageMatches(authority,input,limit,collection,signal,offset) {
    const sources=collection && new Map(collection.map(e=>[e.source.resourceId,e.source.sourceId]));
    const windowSize=offset===undefined ? 100 : limit;
    const found=await this.compute.searchLocalText(input.query,windowSize,input.libraryId,input.mode ?? "hybrid",sources,offset,signal);
    signal?.throwIfAborted();
    const more=found.totalHits>(offset ?? 0)+windowSize;
    const status = {more, ...(found.indexState && {indexState:found.indexState})};
    if (!found.hits.length) return {hits:[],...status};
    const grants=await this.grants(authority,found.hits.map(hit=>hit.key));
    const candidates=new Map(), hits=[], eligible=[];
    for (const hit of found.hits) {
      const grant=grants.get(hit.key);
      if (!grant || (sources && sources.get(hit.resourceId)!==hit.sourceId) || (input.libraryId && input.libraryId!==grant.source.libraryId) || grant.source.resourceId!==hit.resourceId ||
        grant.source.sourceId!==hit.sourceId || grant.source.libraryId!==hit.libraryId) continue;
      candidates.set(hit.key,grant);
      eligible.push(hit);
    }
    // The search already bounds the page window. Limit concurrent disk
    // reads, not the number of distinct editions that can appear in it.
    const present = await this.#presentOriginals([...candidates.values()],signal);
    const verified = new Map(present.map(entry=>[entry.key,entry]));
    for (const hit of eligible) {
      const grant = verified.get(hit.key);
      if (!grant) continue;
      hits.push({id:"device-page:"+hit.key+":"+hit.physicalPage,kind:"library_page",title:grant.title,snippet:hit.snippet, ...(hit.quoteRange && {quoteRange:hit.quoteRange}),
        // Use the Core global search scale for library pages when merging private and shared results.
        hitPages:hit.hitPages,matchKind:hit.matchKind,matchRange:hit.matchRange,score:hit.matchKind==="exact"?115:88,
        locator:{entityId:hit.resourceId,fileId:hit.resourceId,sourceId:hit.sourceId,libraryId:hit.libraryId ?? undefined,
          ...(grant.sourceVersion?.resourceId === hit.resourceId && grant.sourceVersion.sourceId === hit.sourceId && {source:grant.sourceVersion}),
          physicalPage:hit.physicalPage,deviceKey:hit.key},updatedAt:null, ...(hit.textSource==="device_ocr" && {machineOcr:true}),
        ...(hit.textSource==="private_ocr_correction" && {correctionRevision:hit.correctionRevision})});
    }
    if (!hits.length) return {hits:[],...status};
    // Older caches only carry the source generation. Recheck all identified
    // editions in the same authorization batch without dropping legacy hits.
    const expectedVersions=new Map();
    for (const {locator} of hits) if (locator.source) expectedVersions.set(locator.deviceKey,locator.source);
    const permitted=new Set(await this.originals.validateSearchGrants(authority.binding.key,[...new Set(hits.map(h=>h.locator.deviceKey))],{expectedVersions,signal}));
    const visible=hits.filter(hit=>permitted.has(hit.locator.deviceKey));
    if (offset===undefined) visible.sort((a,b)=>b.score-a.score);
    return {hits:visible.slice(0,limit),...status};
  }

  async libraryText(authority,libraryId,query,connection,mode = "hybrid",deviceLibraryId = libraryId,searchWindow) {
    if (!validId(libraryId) || typeof query !== "string" || !query.trim() || query.length > 300) {
      return {statusCode:400,body:{error:"invalid_query"}};
    }
    const input = {libraryId:deviceLibraryId,query,mode};
    // Only the text browser requests windows. Agent evidence keeps the cross-edition sample.
    const browse = searchWindow && (offset => this.#pageMatches(authority,input,DEVICE_TEXT_PAGE_SIZE,undefined,connection?.signal,offset));
    return searchLibraryText(libraryId,query.trim(),mode,
      editions => this.#pageMatches(authority,input,100,editions,connection?.signal),connection,undefined,searchWindow,browse);
  }

  async request(authority,{method,path,body}) {
    if (method!=="POST" || !body || typeof body!=="object" || Array.isArray(body)) return unavailable();
    if (path === "/api/device-library/open") {
      let grant;
      if (Object.hasOwn(body, "key")) {
        if (typeof body.key !== "string" || !keyPattern.test(body.key) || Object.hasOwn(body, "source")) return unavailable();
        grant = (await this.grants(authority,[body.key])).get(body.key);
      } else {
        const source = originalRequest(body.source);
        if (!source) return unavailable();
        const grants = await this.grants(authority);
        const matches = [...grants.values()].filter(entry =>
          entry.source.resourceId === source.resourceId && entry.source.sourceId === source.sourceId &&
          entry.source.libraryId === source.libraryId);
        if (matches.length === 1) grant = matches[0];
      }
      if (!grant) return unavailable();
      let original;
      try {
        original=await this.originals.openDeviceOriginal(grant,authority.binding.key);
      } catch (error) {
        // An inconclusive source check is neither a grant nor a Core crash.
        if (error?.message==="search_unavailable") return {statusCode:503,body:{error:"search_unavailable"}};
        throw error;
      }
      const source = {...grant.source,...(grant.sourceVersion && {
        artifactId:grant.sourceVersion.artifactId,artifactVersionId:grant.sourceVersion.artifactVersionId
      })};
      return original.kind==="ready" ? ok({original,source,title:grant.title}) : unavailable();
    }
    if (!handlePattern.test(body.handle)) return unavailable();
    if (path==="/api/device-library/check") {
      return await this.originals.deviceOriginalCurrent(body.handle,authority.accountId) ? ok({current:true}) : unavailable();
    }
    if (path!=="/api/device-library/page" || !Number.isSafeInteger(body.physicalPage) || body.physicalPage<1 ||
      body.selection!==undefined && (typeof body.selection!=="string" || !body.selection.trim() || body.selection.length>4000)) return unavailable();
    const page=await this.compute.readDevicePage(body.handle,body.physicalPage,authority.accountId);
    if (!page) return unavailable();
    if (body.selection===undefined) return ok(page);
    const selection=normalizeSelection(body.selection);
    if (!normalizeSelection(page.text).includes(selection)) return unavailable();
    const {text,...source}=page;
    return ok({...source,selection});
  }
}
