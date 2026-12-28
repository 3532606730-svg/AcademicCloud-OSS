import { BibliographyFolder } from "./bibliography-folder.mjs";
import { DesktopIncrementalSyncEngine } from "./local-sync-engine.mjs";
import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { SealedJsonStore } from "./sealed-store.mjs";
import { DesktopLocalCoreProcess, localCoreDatabasePath, localCoreFailureCode } from "./local-core-process.mjs";
import { deviceVaultKey } from "./local-core-key.mjs";
import { DeviceModelBudgets } from "./local-model-budget.mjs";
import { passageDraftPath, requestPassageDraft } from "./passage-drafts.mjs";
import { requestSharedProject } from "./shared-projects.mjs";
import { DEVICE_TEXT_PAGE_SIZE } from "./library-text-search.mjs";
import { readAgentLibrary, requestCatalogueMetadata, requestLibraryCataloguing, requestLibraryTextProcessing } from "./device-library.mjs";
import { readPrivateDirectory } from "./private-directory.mjs";
import { requestAccountJson } from "./cloud-account.mjs";
import { validLoginName } from "./offline-access.mjs";

const day = 24 * 60 * 60 * 1000;
const folderOperations = ["folder.scope","folder.set","folder.status","folder.import","folder.stop"];
// What a request waits for. Reads run side by side. Changes keep the order in which the interface made them, and whatever is asked
// after a change sees it. Work that waits for an outside answer (slow) holds nothing up except the next of its own kind (only).
const sharedRoute = /^\/api\/(?:shared-projects|shared-manuscripts|member-discussions)(?:\/|$)/u;
const readingPosts = /^\/api\/(?:scholarly\/corpus\/search$|device-library\/)/u;
const outsideRoutes = [
  [/^\/api\/ai-gateway\/ocr-review$/u, "decision"],
  [/^\/api\/research-agent\/mcp-servers\/[^/]+\/(?:discover|call)$/u, "mcp"],
  [/^\/api\/search\/global$/u, "search"],
  [/^\/api\/search\/semantic\/rebuild$/u, "index"],
  [/^\/api\/ai-gateway\/(?:providers\/[^/]+\/discover|models\/[^/]+\/check-local|profiles\/[^/]+\/probes)$/u],
  [/^\/api\/research-sources\/(?:federated-search|search|web\/read|public-web\/search|accounts\/[^/]+\/test)$/u],
  [/^\/api\/subscriptions\/[^/]+\/check$/u],
];
const outsideMethods = { "native.ocrDecision": "decision", "sync.run": "sync", "sync.resolveConflict": "sync", "budget.update": "budget",
  "folder.set": "folder", "folder.status": "folder", "folder.import": "folder", "folder.stop": "folder" };
const sideBySide = 6, waitingLimit = 64;
function roadOf(method, payload) {
  if (method !== "core.request") return { place: "device", only: outsideMethods[method], slow: Object.hasOwn(outsideMethods, method),
    change: method === "native.desktopOcr" || overlayRecoveries.includes(method) };
  const path = String(payload?.path).split("?")[0], place = sharedRoute.test(path) ? "cloud" : "device";
  if (payload?.method === "GET" || readingPosts.test(path)) return { place };
  const outside = payload?.method === "POST" && outsideRoutes.find(([route]) => route.test(path));
  return outside ? { place, only: outside[1], slow: true } : { place, change: true };
}

const overlayReads = ["notes.list","highlights.list","evidence.destinations","citation.generate"];
const overlayRecoveries = ["notes.recover","highlights.recover","evidence.recover"];
const denied = () => ({ ok: false, code: "not_authorized" });
const validId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
const validLease = grant => grant === null || (typeof grant === "object" && typeof grant.origin === "string"
  && (grant.loginName === undefined || validLoginName(grant.loginName))
  && typeof grant.binding === "string" && validId(grant.accountId) && Number.isSafeInteger(grant.issuedAt)
  // Older Electron sessions persisted sub-millisecond cookie deadlines in the final day.
  && Number.isFinite(grant.expiresAt) && Number.isSafeInteger(Math.floor(grant.expiresAt))
  && Math.floor(grant.expiresAt) > grant.issuedAt && grant.expiresAt - grant.issuedAt <= day);

const reviewPaths = new Map(["page","check","receipt","apply"].map(name =>
  ["shared_review_"+name, "/api/shared-manuscripts/review/"+name]));
const reviewObject = (value,keys) => !!value && typeof value==="object" && !Array.isArray(value) &&
  Object.keys(value).every(key=>keys.includes(key));
const reviewOffset = value => Number.isSafeInteger(value) && value>=0;
const reviewText = (value,limit) => typeof value==="string" && value.length>0 && value.length<=limit;
const reviewDigest = value => typeof value==="string" && /^[a-f0-9]{64}$/u.test(value);

// Preflight and receipt reads carry identifiers only. Only a confirmed
// proposal can include text and an anchor, never a private document.
function reviewAnchorCoordinates(anchor) {
  return reviewObject(anchor,["start","end","row","column","item","cellId","endBlockId","endRow","endColumn","endCellId"]) &&
    reviewOffset(anchor.start) && reviewOffset(anchor.end) &&
    Object.entries(anchor).every(([key,value])=>["cellId","endBlockId","endCellId"].includes(key) ? reviewText(value,128) : reviewOffset(value));
}
function validReviewRequest(kind,input) {
  if (kind==="shared_review_page") {
    const ids=["editionId","sharedId","after"];
    return reviewObject(input,[...ids,"startBlock","startReview","startWordReview"]) &&
      Object.entries(input).every(([key,value])=>ids.includes(key) ? validId(value) : reviewOffset(value));
  }
  const check=kind==="shared_review_check", apply=kind==="shared_review_apply";
  if (!reviewObject(input,check ? ["action","fields","preparing"] :
      ["action","fields","operationKey","proposalDigest","reviewDigest"])) return false;
  if (check ? typeof input.preparing!=="boolean" :
    !validId(input.operationKey) || !reviewDigest(input.proposalDigest) || !reviewDigest(input.reviewDigest)) return false;
  const {action,fields}=input, deciding=action==="decide_shared_review";
  const patch=action==="propose_shared_manuscript_patch";
  if (!patch && !deciding && action!=="propose_shared_review") return false;
  const keys=["sharedId","editionId","accessScope","expectedRevision"];
  if (patch) {
    if (apply) keys.push("edits");
    else if (check && input.preparing) keys.push("previewBlocks","previewNotes","previewNoteTexts","previewSources","previewSelection");
  } else if (deciding) keys.push("suggestionId","decision");
  else {
    keys.push("blockId","kind","parentId");
    if (apply) keys.push("quoteText","proposedText","rationale","anchor");
  }
  if (!reviewObject(fields,keys) || !validId(fields.editionId) || !reviewText(fields.accessScope,512) ||
      !Number.isSafeInteger(fields.expectedRevision) || fields.expectedRevision<1 ||
      (fields.sharedId!==undefined && !validId(fields.sharedId))) return false;
  if (patch) {
    const list=(value,test)=>Array.isArray(value) && value.length>0 && value.length<=64 && value.every(test);
    if (!apply) return (fields.previewSelection===undefined || (reviewObject(fields.previewSelection,["blockId","anchor"]) &&
      reviewText(fields.previewSelection.blockId,128) && reviewAnchorCoordinates(fields.previewSelection.anchor))) &&
      (fields.previewBlocks===undefined || list(fields.previewBlocks,n=>reviewOffset(n) && n>0 && n<=5000)) &&
      (fields.previewNotes===undefined || list(fields.previewNotes,id=>reviewText(id,64))) &&
      [fields.previewNoteTexts,fields.previewSources].every(ids=>ids===undefined ||
        (list(ids,id=>reviewText(id,64)) && new Set(ids).size===ids.length));
    // The shared Zod schema is authoritative inside Core and on the server.
    return list(fields.edits,edit=>edit && typeof edit.op==="string" && !Array.isArray(edit)) &&
      Buffer.byteLength(JSON.stringify(input))<=128*1024;
  }
  if (deciding) return validId(fields.suggestionId) && ["accepted","rejected","open"].includes(fields.decision);
  if ((fields.blockId===undefined ? !fields.parentId : !reviewText(fields.blockId,128)) || !["comment","replace","insert","delete"].includes(fields.kind) ||
      (fields.parentId!==undefined && (!validId(fields.parentId) || fields.kind!=="comment"))) return false;
  if (!apply) return true;
  for (const [key,max] of [["quoteText",4000],["proposedText",8000],["rationale",2000]]) {
    if (key==="quoteText" && fields.kind==="insert" && fields.anchor && fields.quoteText==="") continue;
    if (fields[key]!==undefined && !reviewText(fields[key],max)) return false;
  }
  const {anchor}=fields;
  if (anchor===undefined) return true;
  if (fields.parentId || (fields.kind!=="insert" && !fields.quoteText) ||
      !reviewAnchorCoordinates(anchor)) return false;
  const {row,column,endRow,endColumn,endCellId,endBlockId}=anchor;
  if (endBlockId===undefined) {
    if (endRow!==undefined || endColumn!==undefined || endCellId!==undefined) return false;
    if (fields.kind==="insert") return anchor.start===anchor.end && anchor.item===undefined && !fields.quoteText &&
      reviewText(fields.proposedText,8000) && (row===undefined ? column===undefined && anchor.cellId===undefined : column!==undefined);
    return true;
  }
  if (fields.kind!=="comment" || anchor.end===0) return false;
  if (endBlockId!==fields.blockId) return Object.keys(anchor).length===3;
  return anchor.item===undefined && [row,column,endRow,endColumn].every(reviewOffset) &&
    (row<endRow || row===endRow && column<endColumn) && fields.quoteText.includes(row===endRow ? "\t" : "\n");
}

function emptySharedPassages(window,input) {
  return window?.total===0 && window.libraryId===input.libraryId && window.offset===input.offset &&
    window.nextOffset===null && Array.isArray(window.entries) && !window.entries.length &&
    Array.isArray(window.documents) && !window.documents.length && Object.keys(window).length===6;
}

async function projectGrants(library,authority,targets,current) {
  const grants = [];
  for (let offset = 0; offset < targets.length; offset += 4) {
    if (!await current()) return null;
    const batch = await Promise.all(targets.slice(offset,offset + 4).map(async target => {
      const proof = await library.readerGrant(authority,target,Boolean(target.holdingOnly)).catch(error => {
        if (error?.code === "source_denied") return null;
        throw error;
      });
      if (!target.holdingOnly || !proof?.metadata) return proof;
      return {holdingOnly:true,accountId:authority.accountId,expiresAt:authority.expiresAt,resource:proof.metadata.resource};
    }));
    grants.push(...batch.filter(Boolean));
  }
  if (!await current()) return null;
  return grants;
}

const servicePath = /^\/api\/ocr-services\/([A-Za-z0-9_-]{1,140})\/test$/u;

export class DesktopLocalCoreHost {
  #generation = 0;
  #lifetime = new AbortController();
  #current = null;
  #opening = null;
  #traffic = [];
  #held = false;
  #searches = new Map();
  #verified = null;
  #verifying = null;

  constructor({ rootDir, origin, access, storage, trustedFrame, cookieHeader, deviceLibrary, confirmModelBudget, confirmMcp, confirmOcrService, checkWordFonts,
    fetchImpl = globalThis.fetch, processOptions = {}, now = Date.now,
    offlineNotesFrame = () => false, legacyNotes, legacyHighlights, legacyEvidence, createProcess = options => new DesktopLocalCoreProcess(options) }) {
    this.rootDir = rootDir;
    this.origin = origin;
    this.access = access;
    this.storage = storage;
    this.cookieHeader = cookieHeader;
    this.fetchImpl = fetchImpl;
    this.deviceLibrary = deviceLibrary;
    this.confirmModelBudget = confirmModelBudget;
    this.confirmMcp = confirmMcp;
    this.confirmOcrService = confirmOcrService;
    this.checkWordFonts = checkWordFonts;
    this.now = now;
    this.trustedFrame = trustedFrame;
    this.bibliographyFolder = new BibliographyFolder({notify:event=>{
      if (trustedFrame(event)) event.senderFrame.send("bibliography:folder-changed");
    }});
    this.offlineNotesFrame = offlineNotesFrame;
    this.legacyStores = {notes:legacyNotes, highlights:legacyHighlights, evidence:legacyEvidence};
    this.processOptions = processOptions;
    this.createProcess = createProcess;
    this.lease = new SealedJsonStore(join(rootDir, "workstation-grant.v1"), storage, 8192, () => ({ grant: null }),
      state => !!state && Object.hasOwn(state, "grant") && validLease(state.grant));
    // Which recognition services may receive pages, by account, service and address. Another address asks again.
    this.ocrConsent = new SealedJsonStore(join(rootDir, "ocr-services.v1"), storage, 65_536, () => ({ allowed: [] }),
      state => Array.isArray(state?.allowed) && state.allowed.length <= 500 && state.allowed.every(key => typeof key === "string" && /^[a-f0-9]{64}$/u.test(key)));
  }

  #frameAllowed(event, method) {
    return this.trustedFrame(event) || ((method === "native.ocrDecision" || overlayReads.includes(method) || overlayRecoveries.includes(method)) && this.offlineNotesFrame(event));
  }

  async #authorize(event, generation, refresh, frameAllowed = this.trustedFrame) {
    if (!frameAllowed(event) || generation !== this.#generation) return null;
    const cached = this.#verified;
    // A concurrent catalogue or review request can invalidate the grant during the binding check.
    if (!refresh && cached && this.now() >= cached.checkedAt && this.now() < cached.checkedAt + 15_000
      && this.now() < cached.authority.expiresAt && await this.access.isCurrentBinding(cached.authority.binding.key)
      && this.#verified === cached && this.now() < cached.authority.expiresAt && this.now() < cached.checkedAt + 15_000) {
      return cached.authority;
    }
    if (!frameAllowed(event) || generation !== this.#generation) return null;
    if (refresh) return this.#verifyAccount(event, generation, frameAllowed);
    // Ordinary requests that arrive together share one check.
    if (this.#verifying?.generation === generation) {
      const authority = await this.#verifying.answer.catch(() => null);
      if (!frameAllowed(event) || generation !== this.#generation) return null;
      if (authority) return authority;
    }
    const check = { generation, answer: this.#verifyAccount(event, generation, frameAllowed) };
    this.#verifying = check;
    try { return await check.answer; }
    finally { if (this.#verifying === check) this.#verifying = null; }
  }

  async #verifyAccount(event, generation, frameAllowed) {
    this.#verified = null;
    const observed = await this.access.observeAccountConnection();
    const { binding } = observed;
    if (!binding || typeof binding.key !== "string" || !binding.key || !(binding.expiresAt > this.now())) return null;
    if (!frameAllowed(event) || generation !== this.#generation) return null;
    if (observed.state === "online" && validId(observed.accountId)) {
      const now = this.now();
      const next = { accountId: observed.accountId, binding: binding.key, origin: this.origin,
        ...(observed.account?.id === observed.accountId && validLoginName(observed.account.loginName) && {loginName:observed.account.loginName}),
        issuedAt: now, expiresAt: Math.min(now + day, binding.expiresAt) };
      // Persist the separately scoped grant only after a verified online login.
      await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
      const prior = (await this.lease.read()).grant;
      if (!prior || prior.accountId !== next.accountId || prior.loginName !== next.loginName || prior.binding !== next.binding || prior.origin !== next.origin
        || !Number.isSafeInteger(prior.expiresAt) || Math.abs(now - prior.issuedAt) > 5 * 60_000 || prior.expiresAt > binding.expiresAt) {
        if (!await this.lease.update(state => { state.grant = next; return true; })) return null;
      }
      return { state: "online", accountId: next.accountId, loginName: next.loginName, account: observed.account, binding, expiresAt: next.expiresAt };
    }
    if (observed.state !== "offline") {
      await this.lease.update(state => { if (state.grant?.binding !== binding.key) return false; state.grant = null; return true; });
      return null;
    }
    const grant = (await this.lease.read()).grant;
    const now = this.now();
    if (grant?.origin !== this.origin || grant.binding !== binding.key || grant.issuedAt > now || Math.floor(grant.expiresAt) <= now) return null;
    return { state: "offline", accountId: grant.accountId, loginName: grant.loginName, account: { id: grant.accountId, loginName: grant.loginName ?? "", role: "member" },
      binding, expiresAt: Math.min(binding.expiresAt, Math.floor(grant.expiresAt)) };
  }

  async #execute(event, method, payload, generation, cancelRunId, searchSignal) {
    const frameAllowed = e => this.#frameAllowed(e, method);
    const ocrReview = method === "core.request" && payload?.path === "/api/ai-gateway/ocr-review";
    const citation = method==="core.request" && payload?.method==="POST" &&
      /^\/api\/libraries\/([A-Za-z0-9_-]{1,128})\/holdings\/([A-Za-z0-9_-]{1,128})\/citation$/u.exec(payload.path);
    const sharedRequest = method === "core.request" && typeof payload?.path === "string" && (payload.path.startsWith("/api/shared-projects") || payload.path.startsWith("/api/shared-manuscripts") || payload.path.startsWith("/api/member-discussions"));
    let authority;
    try { authority = await this.#authorize(event, generation, ocrReview || !!citation || (sharedRequest && this.#verified?.authority.state === "offline") || ["session", "status", "sync.run", "budget.update", "citation.generate", ...overlayRecoveries].includes(method), frameAllowed); } catch { return denied(); }
    if (!authority) {
      // A window closed meanwhile ends its own request. Only a lost identity ends the work of the others.
      if (generation === this.#generation && frameAllowed(event)) this.#closeProcess();
      return denied();
    }
    const current = async () => {
      if (searchSignal?.aborted || generation !== this.#generation || !frameAllowed(event)) return false;
      const same = await this.access.isCurrentBinding(authority.binding.key);
      return !searchSignal?.aborted && same && generation === this.#generation && frameAllowed(event) && this.now() < authority.expiresAt;
    };
    try {
      if (!await current()) return denied();
      if (ocrReview && (payload.method !== "POST" || authority.state !== "online" ||
          authority.account?.role !== "owner" || authority.account.id !== authority.accountId)) return denied();
      if (method==="native.desktopOcr" && authority.binding.key!==payload.bindingKey) return denied();
      if (method === "native.ocrDecision" && (authority.binding.key !== payload.bindingKey ||
          authority.accountId !== payload.accountId || payload.signal.aborted)) return denied();
      // checkedAt measures time since the remote/lease verification, never time since the last use.
      if (this.#verified?.authority !== authority) this.#verified = { authority, checkedAt: this.now() };
      const key = authority.binding.key;
      if (this.#current && (this.#current.key !== key || this.#current.accountId !== authority.accountId
        || this.#current.loginName !== authority.loginName || this.#current.expiresAt <= this.now())) this.#closeProcess();
      if (cancelRunId) {
        const runtime=this.#current?.runtime;
        if (!runtime) return denied();
        const value=await runtime.call("cancel-run",{runId:cancelRunId,body:payload.body});
        return await current() ? {ok:true,value} : denied();
      }
      if (method === "folder.scope") return {ok:true,accountId:authority.accountId,binding:key,generation};
      if (method === "folder.set" && (payload?.selection?.accountId!==authority.accountId || payload?.selection?.binding!==key
        || payload?.selection?.generation!==generation)) return denied();
      if (method === "session") return { ok: true, value: { account: authority.account, connection: authority.state } };
      if (citation) {
        const [,libraryId,resourceId] = citation;
        const {sourceId,artifactVersionId,...request} = payload.body ?? {};
        if (!payload.body || Buffer.byteLength(JSON.stringify(payload.body))>16*1024 ||
            Object.keys(request).some(k=>!["style","locators"].includes(k)) ||
            (artifactVersionId!==undefined && !validId(artifactVersionId)) || (sourceId!==undefined && !validId(sourceId))) return denied();
        if (authority.state==="online") {
          const invalidate = await this.access.watchCitation(key,libraryId,{resourceId,sourceId,artifactVersionId});
          const value = await requestAccountJson({authority,origin:this.origin,fetchImpl:this.fetchImpl,cookieHeader:this.cookieHeader,
            current,signal:this.#lifetime.signal,method:"POST",path:payload.path,body:JSON.stringify(payload.body),maxResponseBytes:512*1024});
          if (sourceId && value.statusCode===200) {
            const source = value.body?.source;
            if (source?.resourceId!==resourceId || source.sourceId!==sourceId || !validId(source.artifactId) ||
                !validId(source.artifactVersionId) || (artifactVersionId && source.artifactVersionId!==artifactVersionId)) return denied();
            await invalidate?.(value.body);
          }
          if (sourceId && [401,403,404,409].includes(value.statusCode))
            await invalidate?.();
          return await current() ? {ok:true,value} : denied();
        }
        payload = {libraryId,resourceId,sourceId,artifactVersionId,request,accountId:authority.accountId,binding:key};
      }
      if(method==="core.request" && (payload?.path===passageDraftPath || payload?.path===passageDraftPath+"/remove")){
        const value=await requestPassageDraft({rootDir:this.rootDir,origin:this.origin,storage:this.storage,request:payload,authority,current});
        return await current()?{ok:true,value}:denied();
      }
      if (sharedRequest) {
        const readQuotation=async (projectId,cardId)=>{
          const result=await this.#execute(event,"core.request",{method:"GET",path:"/api/projects/"+projectId+"/evidence/"+cardId+"/quotation"},generation);
          return result.ok && result.value.statusCode===200 ? result.value.body : null;
        };
        const request = () => requestSharedProject({request:payload,authority,origin:this.origin,fetchImpl:this.fetchImpl,cookieHeader:this.cookieHeader,current,readQuotation,signal:this.#lifetime.signal});
        let value = await request();
        const project = payload.method==="PUT" && /^\/api\/shared-projects\/owned\/([A-Za-z0-9_-]{1,128})$/u.exec(payload.path);
        const publishing = payload.method === "POST" && payload.body?.snapshot;
        // Publishing a selected passage also needs the owner's saved source for hash verification.
        // Only its individual private sync record is prepared. The recipient gets the reviewed excerpt.
        const passage = payload.method === "POST" && /^\/api\/shared-projects\/[A-Za-z0-9_-]{1,128}\/passage$/u.test(payload.path)
          && typeof payload.body?.sourceHash === "string" && /^[a-f0-9]{64}$/u.test(payload.body.sourceHash);
        const manuscriptId = passage ? payload.body.manuscriptId : publishing && (
          /^\/api\/shared-manuscripts\/owned\/([A-Za-z0-9_-]{1,128})\/invite$/u.exec(payload.path)?.[1] ??
          (/^\/api\/shared-projects\/[A-Za-z0-9_-]{1,128}\/manuscripts$/u.test(payload.path) && payload.body.sourceManuscriptId)
        );
        if ((project || manuscriptId) && value.statusCode===404 && payload.expectedAccountId===authority.accountId
          && Object.keys(payload).every(key=>["method","path","body","expectedAccountId"].includes(key)) && await current()) {
          if (this.#current?.runtime.upgrading) return {ok:false,code:"device_upgrade_in_progress"};
          const engine=new DesktopIncrementalSyncEngine({databasePath:localCoreDatabasePath(this.rootDir,this.origin,authority.accountId)});
          try {
            const sync=await engine.sync(authority.accountId,{origin:this.origin,cookieHeader:await this.cookieHeader?.(),
              isCurrentBinding:current,fetchImpl:this.fetchImpl,signal:this.#lifetime.signal,sharing:manuscriptId ? {manuscriptId} : {projectId:project[1],material:payload.body?.material}});
            if (sync.pushedCount && await current()) value=await request();
          } catch (error) {
            if (!await current()) return denied();
            value=error?.message==="sync_server_upgrade_required"
              ? {statusCode:400,body:{error:"server_upgrade_required"}}
              : {statusCode:503,body:{error:"service_unreachable"}};
          }
        }
        if (!await current()) return denied();
        if (value.statusCode === 401) {
          await this.access.revoke(key);
          if (generation === this.#generation) this.#closeProcess();
          return denied();
        }
        return {ok:true,value};
      }
      const databasePath = localCoreDatabasePath(this.rootDir, this.origin, authority.accountId);
      const budgets = new DeviceModelBudgets(databasePath, this.storage, this.now);
      // The database has one core and one key. Requests that arrive while it starts wait for it.
      do {
        while (this.#opening) await this.#opening;
        if (!await current()) return denied();
      } while (this.#opening);
      if (!this.#current) {
        const opening = Promise.withResolvers();
        this.#opening = opening.promise;
        let vaultKey, modelPolicies;
        try {
          vaultKey = await deviceVaultKey(databasePath, this.storage);
          modelPolicies = await budgets.current(authority.accountId, this.origin);
          if (!await current()) return denied();
        } finally { this.#opening = null; opening.resolve(); }
        // Nothing is awaited until the process exists, so those waiting find it.
        const modelAuthority = async (refresh=false) => {
          // Settings may have started this child. Paid steps must follow the actual workspace
          // frame that submitted or resumed the run, even after the settings window closes.
          const frameEvent = this.#current?.modelEvent;
          if (!frameEvent || generation !== this.#generation || !this.trustedFrame(frameEvent)) return null;
          const verified = await this.#authorize(frameEvent, generation, refresh);
          return verified?.accountId === authority.accountId && verified.binding.key === key && await this.access.isCurrentBinding(key)
            && generation === this.#generation && this.trustedFrame(frameEvent) && this.now() < verified.expiresAt ? verified : null;
        };
        const authorizeModel = async () => !!await modelAuthority();
        const loadDirectory = async (requestedAccount, includeMatrix, refresh, signal) => {
          const frameEvent = this.#current?.directoryEvent;
          if (!frameEvent || requestedAccount !== authority.accountId) return null;
          const verified = await this.#authorize(frameEvent, generation, false);
          if (verified?.accountId !== requestedAccount || verified.binding.key !== key) return null;
          const currentDirectory = async () => generation === this.#generation && this.trustedFrame(frameEvent)
            && this.now() < verified.expiresAt && await this.access.isCurrentBinding(key) && generation === this.#generation;
          return readPrivateDirectory({ authority: verified, includeMatrix, refresh, databasePath, origin: this.origin, storage: this.storage, now: this.now,
            current: currentDirectory, signal, cookieHeader: this.cookieHeader, fetchImpl: this.fetchImpl, revoke: id => this.access.revoke(id) });
        };
        const deviceEvidence = async (requestedAccount,kind,input,signal) => {
          if (kind === "mcp_approval") {
            const pending = this.#current?.mcpConfirmation;
            if (!pending || !this.confirmMcp || requestedAccount !== authority.accountId || !input ||
              pending.serverId !== input.serverId || pending.method !== input.method || pending.tool !== input.tool ||
              pending.argumentsJson !== input.argumentsJson || !await authorizeModel()) return false;
            this.#current.mcpConfirmation = null;
            if (await this.confirmMcp(pending.event,input) !== true) return false;
            const live = await this.#authorize(pending.event,generation,true);
            return live?.accountId === requestedAccount && live.binding.key === key && await authorizeModel();
          }
          if (kind === "evidence_versions") {
            const frame = this.#current?.reviewEvent;
            if (!frame || requestedAccount !== authority.accountId || !Array.isArray(input) || input.length > 16 || !input.every(validId)) return null;
            const authorized = await this.#authorize(frame, generation, false);
            const library = this.deviceLibrary?.();
            if (!library || authorized?.accountId !== requestedAccount || authorized.binding.key !== key) return null;
            const grants = [];
            for (let offset = 0; offset < input.length; offset += 4) {
              const batch = await Promise.all(input.slice(offset, offset + 4).map(id => library.collectionHolding(authorized, id)));
              grants.push(...batch);
            }
            if (!await this.access.isCurrentBinding(key) || generation !== this.#generation || !this.trustedFrame(frame) ||
              this.now() >= authorized.expiresAt) return null;
            return grants.flatMap(proof => {
              if (!proof || proof.accountId !== requestedAccount || proof.expiresAt <= this.now()) return [];
              const {resourceId, libraryId, sourceId} = proof.resource;
              return [{resourceId, libraryId, sourceId, expiresAt: proof.expiresAt}];
            });
          }
          if (requestedAccount !== authority.accountId) return null;
          if (kind === "word_fonts") {
            const frame = this.#current?.modelEvent;
            if (!this.checkWordFonts || !frame || signal?.aborted || !Array.isArray(input?.names) ||
                !input.names.length || input.names.length>12 || !input.names.every(n=>typeof n==="string" && n.length<=64) ||
                typeof input.external!=="boolean" || !await authorizeModel()) return null;
            const flags = await this.checkWordFonts(frame,input.names,input.external,signal);
            if (signal?.aborted || !this.trustedFrame(frame) || !await authorizeModel()) return null;
            return flags==="declined" || (Array.isArray(flags) && flags.length===input.names.length &&
              flags.every(flag=>typeof flag==="boolean")) ? flags : null;
          }
          const reviewPath=reviewPaths.get(kind);
          if (reviewPath && (signal?.aborted || !validReviewRequest(kind,input))) return null;
          const reviewBody=reviewPath ? JSON.stringify(input) : undefined;
          const catalogue=["catalogue_metadata_read","catalogue_citation_read","catalogue_metadata_receipt","catalogue_metadata_apply"].includes(kind);
          const verified=await modelAuthority(catalogue || !!reviewPath);
          if (!verified) return null;
          if (catalogue || reviewPath) this.#verified={authority:verified,checkedAt:this.now()};
          const connection={authority:verified,origin:this.origin,fetchImpl:this.fetchImpl,cookieHeader:this.cookieHeader,current:authorizeModel,signal};
          if (reviewPath) {
            if (verified.state!=="online" || signal?.aborted) return null;
            const result=await requestAccountJson({...connection,path:reviewPath,
              method:"POST",body:reviewBody,maxResponseBytes:131072});
            if (signal?.aborted) return null;
            const refreshed=await modelAuthority(true);
            if (refreshed?.state!=="online" || signal?.aborted) return null;
            this.#verified={authority:refreshed,checkedAt:this.now()};
            return result;
          }
          if (catalogue) {
            if (kind==="catalogue_citation_read" && verified.state==="offline") {
              if (!validId(input?.target?.artifactId) || !validId(input.target.artifactVersionId)) return null;
              const offlineCitation=await this.deviceLibrary?.()?.offlineCitation(verified,input.libraryId,input.target,signal);
              return offlineCitation && await authorizeModel() ? {statusCode:200,body:{offlineCitation}} : {statusCode:404};
            }
            const invalidate=verified.state==="online" && kind!=="catalogue_metadata_receipt"
              ? await this.access.watchCitation(key,input.libraryId,input.target) : null;
            const result=await requestCatalogueMetadata(kind,input,connection);
            if (invalidate && [200,401,403,404,409].includes(result.statusCode))
              await invalidate(result.statusCode===200 ? result.body : undefined);
            return result;
          }
          if (kind === "document_coverage") {
            if (!validId(input?.resourceId) || Object.keys(input).length !== 1) return null;
            const proof = await this.deviceLibrary?.()?.agentEvidence(verified,kind,input,connection);
            if (proof?.error==="server_upgrade_required" && await authorizeModel()) return proof;
            return proof?.accountId === requestedAccount && proof.source?.resourceId === input.resourceId &&
              proof.expiresAt > this.now() && await authorizeModel() ? proof : null;
          }
          if (kind === "project_grants") {
            const library = this.deviceLibrary?.();
            if (!library || !Array.isArray(input) || input.length > 150 || input.some(t=>!validId(t?.resourceId) || !validId(t.sourceId))) return null;
            return projectGrants(library,verified,input,authorizeModel);
          }
          if (kind === "library_text_start" || kind === "library_text_status") return requestLibraryTextProcessing(kind,input,connection);
          if (kind === "library_cataloguing_start" || kind === "library_cataloguing_status" || kind === "library_cataloguing_details" || kind === "library_cataloguing_history") return requestLibraryCataloguing(kind,input,connection);
          if (kind === "source_locator") {
            if (!validId(input?.resourceId) || !validId(input?.sourceId) || input?.physicalPage !== undefined) return null;
            const local = await this.deviceLibrary?.()?.agentEvidence(verified, "source", input,connection);
            if (!await authorizeModel()) return null;
            if (local || verified.state !== "online") return local ?? null;
          }
          // An automatic title search without a Library always means verified local originals.
          // A cached connection observation may predate disconnection or reconnection.
          const selectedScope = kind==="library_scope" && Array.isArray(input?.selectedHoldings);
          const localPassages = kind === "indexed_passages" && !input?.sharedOnly;
          const deviceSearch = (kind === "holdings_search" || localPassages) && (verified.state === "offline" || input?.libraryId === null);
          if ((selectedScope && verified.state==="offline") || deviceSearch ||
              (localPassages && (input?.cacheOnly || input?.resourceIds !== undefined || input?.sourceFilters !== undefined))) {
            const cached = await this.deviceLibrary?.()?.agentEvidence(verified,kind,input,connection);
            return await authorizeModel() ? cached ?? null : null;
          }
          if (["library_scope", "catalogue_page", "catalogue_summary", "holdings_search", "library_text_states", "source_locator", "reader_page", "indexed_passages"].includes(kind)) {
            let confirmed=await readAgentLibrary(kind,input,connection), account=verified;
            // When the account service answers again, only this one request was lost and is sent once more.
            for (let again=0; confirmed?.unreachable && again<2; again++) {
              account=await modelAuthority(true);
              if (account?.state!=="online" || signal?.aborted) break;
              confirmed=await readAgentLibrary(kind,input,{...connection,authority:account});
            }
            if (confirmed?.unreachable && (kind==="catalogue_page" || kind==="catalogue_summary")) return null;
            const deviceLibrary=this.deviceLibrary?.();
            // A cached online observation may predate a disconnect. Only a fresh
            // offline account lease may reopen the cached edition. HTTP denials
            // and indeterminate account state cannot authorize a local read.
            if (confirmed?.unreachable && (selectedScope || kind==="reader_page" || kind==="indexed_passages")) {
              if (account?.state!=="offline" || !deviceLibrary || signal?.aborted || input?.sharedOnly) return null;
              this.#verified={authority:account,checkedAt:this.now()};
              const result=kind==="reader_page"
                ? await deviceLibrary.readAgentPage(account,null,input?.page,signal,input)
                : await deviceLibrary.agentEvidence(account,kind,input,{...connection,authority:account});
              return await authorizeModel() ? result : null;
            }
            if (kind==="indexed_passages" && deviceLibrary && !input?.sharedOnly && emptySharedPassages(confirmed?.window,input)) {
              const current=async()=>await authorizeModel() && !signal?.aborted && confirmed.expiresAt>this.now();
              if (!await current()) return null;
              const cached=await deviceLibrary.agentEvidence(verified,kind,input,connection);
              if (!await current()) return null;
              if (!Array.isArray(cached?.nativeHits) || !cached.nativeHits.length || !(cached.expiresAt>this.now())) return confirmed;
              // The device can verify individual editions, but cannot establish Library-wide coverage.
              return input.source || input.documentId ? cached : {...cached,partial:true};
            }
            if (kind!=="reader_page" || !deviceLibrary || (verified.state!=="offline" && confirmed?.page===undefined)) return confirmed;
            if (!await authorizeModel()) return null;
            const page=await deviceLibrary.readAgentPage(verified,confirmed,input?.page,signal,input);
            return await authorizeModel() ? page : null;
          }
          if(kind==="named_task"){
            if(!input || typeof input!=="object" || verified.state!=="online")return null;
            const {shareId,taskId,readerId,sourceId,revision}=input;
            const query=new URLSearchParams({readerId,sourceId,revision:String(revision)});
            const path="/api/shared-projects/"+encodeURIComponent(shareId)+"/tasks/"+encodeURIComponent(taskId)+"/status?"+query;
            const response=await requestSharedProject({request:{method:"GET",expectedAccountId:requestedAccount,path},...connection});
            return response.statusCode===200 && await authorizeModel()?response.body:null;
          }
          if (kind==="discussion") {
            if (!input || typeof input!=="object" || verified.state!=="online") return null;
            const {shareId,noteId,readerId,sourceId,revision,physicalPage}=input;
            const query=new URLSearchParams({readerId,sourceId,revision:String(revision),physicalPage:String(physicalPage)});
            const request={method:"GET",expectedAccountId:requestedAccount,
              path:"/api/shared-projects/"+encodeURIComponent(shareId)+"/annotations/"+encodeURIComponent(noteId)+"/locator?"+query};
            const response=await requestSharedProject({request,...connection});
            return response.statusCode===200 && await authorizeModel() ? response.body : null;
          }
          const result = await this.deviceLibrary?.()?.agentEvidence(verified,kind,input,connection);
          return await authorizeModel() ? result : null;
        };
        const runtime = this.createProcess({ ...this.processOptions, databasePath, vaultKey, modelPolicies, deviceEvidence,
          accountOrigin: this.origin, accountId: authority.accountId, loginName: authority.loginName, authorizeModel, loadDirectory,
          authorizeOcrModel: async () => this.#current?.runtime === runtime && !!await this.#current.ocrCurrent?.() });
        this.#current = { key, accountId: authority.accountId, loginName: authority.loginName, expiresAt: authority.expiresAt, runtime, modelEvent: null };
      }
      const { runtime } = this.#current;
      try {
        await runtime.ready;
      } catch (error) {
        if (this.#current?.runtime === runtime && error?.message!=="device_upgrade_in_progress") this.#closeProcess();
        throw error;
      }
      if (this.#current?.runtime!==runtime || !await current()) return denied();
      if (ocrReview) {
        const {id,sourceId,physicalPage,digest,revision,imageBase64}=payload.body??{};
        if (!validId(id) || !validId(sourceId) || !Number.isSafeInteger(physicalPage) || physicalPage < 1 || physicalPage > 1_000_000 ||
            !Number.isSafeInteger(revision) || revision < 1 || typeof imageBase64!=="string" ||
            imageBase64.length>5592408 || typeof digest !== "string" || !/^[a-f0-9]{64}$/u.test(digest)) return denied();
        const image=Buffer.from(imageBase64,"base64");
        if (image.length<57 || image.length>4*1024*1024 || image.toString("base64")!==imageBase64 ||
            image.subarray(0,16).toString("hex")!=="89504e470d0a1a0a0000000d49484452" ||
            image.subarray(-12).toString("hex")!=="0000000049454e44ae426082") return denied();
        const width=image.readUInt32BE(16),height=image.readUInt32BE(20);
        if (Math.min(width,height)<768 || Math.max(width,height)>8192 || width*height>16_000_000) return denied();
        const hash=value=>createHash("sha256").update(value).digest("hex");
        const binding={sourceId,physicalPage,digest,revision,imageDigest:hash(image)};
        const owner=this.#current;
        if (owner?.runtime!==runtime || !await current()) return denied();
        const signal=AbortSignal.any([this.#lifetime.signal,AbortSignal.timeout(45_000)]);
        const request=(action,body)=>requestAccountJson({authority,origin:this.origin,fetchImpl:this.fetchImpl,cookieHeader:this.cookieHeader,
          current,signal,method:"POST",path:"/api/reader/local-ocr/contributions/"+id+"/"+action,
          body:JSON.stringify(body),maxResponseBytes:1300000});
        const initial=await request("review-input",binding);
        if (!await current() || this.#current!==owner) return denied();
        if (initial.statusCode!==200) return {ok:true,value:initial};
        const {profileId,modelId,text,originalText,originalDigest,reviewId}=initial.body??{};
        const unavailable=()=>({ok:true,value:{statusCode:409,body:{error:"review_unavailable"}}});
        if (typeof reviewId!=="string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(reviewId) ||
            !validId(profileId) || typeof modelId!=="string" || !modelId.trim() || initial.body.physicalPage!==physicalPage ||
            typeof text!=="string" || typeof originalText!=="string" || hash(text)!==digest || hash(originalText)!==originalDigest) return unavailable();
        const decisionId=randomUUID(), previousEvent=owner.modelEvent;
        let cancelled=false,checking=false;
        const cancel=()=>{
          if (cancelled) return;
          cancelled=true;
          void runtime.call("cancel-ocr-decision",{decisionId}).catch(()=>{});
        };
        owner.modelEvent=event;
        owner.ocrCurrent=async()=>{
          if (cancelled || signal.aborted || !await current()) return false;
          const checked=await request("review-input",{...binding,reviewId});
          return !cancelled && !signal.aborted && checked.statusCode===200 && checked.body?.reviewId===reviewId && checked.body.originalDigest===originalDigest &&
            checked.body.physicalPage===physicalPage && checked.body.text===text && checked.body.originalText===originalText &&
            checked.body.profileId===profileId && checked.body.modelId===modelId && await current();
        };
        // A policy may be disabled while a long local inference is in progress.
        const watch=setInterval(async()=>{
          if (checking || cancelled) return;
          checking=true;
          try { if (!await owner.ocrCurrent?.()) cancel(); }
          catch { cancel(); }
          finally { checking=false; }
        },3000);
        signal.addEventListener("abort",cancel,{once:true});
        try {
          const review=await runtime.call("ocr-review",{decisionId,profileId,modelId,text,originalText,physicalPage,imageBase64}).catch(()=>null);
          clearInterval(watch);
          if (!await owner.ocrCurrent() || cancelled) return unavailable();
          const reliable=review?.model===modelId && review.profileId===profileId && review.physicalPage===physicalPage &&
            ["match","mismatch","uncertain"].includes(review.verdict) && typeof review.reason==="string" &&
            review.reason.trim() && review.reason.length<=400 && Array.isArray(review.risks) &&
            review.risks.length<=10 && review.risks.every(r=>typeof r==="string" && r.length<=64);
          const outcome=reliable ? {verified:review.verified,reason:review.reason,risks:review.risks,verdict:review.verdict} :
            {verdict:"uncertain",risks:["unavailable"],reason:"本机工作站未取得可验证的模型结果，请人工核对原页。"};
          const value=await request("review-result",{...binding,reviewId,model:modelId,profileId,originalDigest,...outcome});
          return await current()?{ok:true,value}:denied();
        } finally {
          clearInterval(watch);
          signal.removeEventListener("abort",cancel);
          delete owner.ocrCurrent;
          // A turn started meanwhile keeps its own window.
          if (owner.modelEvent===event) owner.modelEvent=previousEvent;
        }
      }
      if (method === "native.ocrDecision") {
        const { signal, request, granted } = payload;
        const owner = this.#current;
        const decisionId = randomUUID();
        const cancel = () => { void runtime.call("cancel-ocr-decision",{decisionId}).catch(() => {}); };
        const allowed = async () => !signal.aborted && await current() && await granted() && !signal.aborted;
        if (owner?.runtime !== runtime || !await allowed()) return denied();
        owner.ocrCurrent = allowed;
        signal.addEventListener("abort",cancel,{once:true});
        try {
          const value = await runtime.call("ocr-decision",{...request,decisionId});
          return await allowed() ? {ok:true,value} : denied();
        } finally {
          delete owner.ocrCurrent;
          signal.removeEventListener("abort",cancel);
        }
      }
      if (method==="native.desktopOcr") {
        this.#current.modelEvent=event;
        const value=await runtime.call("desktop-ocr-actuator",payload.request);
        return await current() ? {ok:true,value} : denied();
      }
      if (folderOperations.includes(method)) {
        if (!validId(payload?.projectId) || !await current()) return denied();
        if (method!=="folder.stop") {
          const project = await runtime.call("request",{method:"GET",path:"/api/projects/"+payload.projectId});
          if (project.statusCode!==200 || !await current()) {
            this.bibliographyFolder.closeProject(payload.projectId,key);
            return denied();
          }
        }
        const value = await this.bibliographyFolder.run(method.slice(7),payload,{event,current,binding:key,projectId:payload.projectId,
          databasePath,storage:this.storage,request:request=>runtime.call("request",request)}).catch(()=>({ok:false,code:"folder_unavailable"}));
        return await current() ? value : denied();
      }
      if (!await current()) return denied();
      if (method === "core.request" && typeof payload?.path === "string" && payload.path.startsWith("/api/research-agent/")) {
        this.#current.modelEvent = event;
        this.#current.reviewEvent = event;
      }
      if (method === "core.request" && payload?.method === "GET" && /^\/api\/research-projects\/[A-Za-z0-9_-]+\/evidence-impact$/u.test(payload.path)) {
        this.#current.reviewEvent = event;
      }
      if (method === "core.request" && (/^\/api\/database-directory(?:\/capability-matrix)?(?:\?|$)/u.test(payload?.path) || payload?.path?.startsWith("/api/research-agent/"))) {
        this.#current.directoryEvent = event;
      }
      if (method === "budget.status" || method === "budget.update") {
        if (!this.confirmModelBudget) return denied();
        const registry = await runtime.call("request", {method:"GET",path:"/api/ai-gateway/registry"});
        if (registry.statusCode !== 200 || !await current()) return denied();
        if (method === "budget.update") {
          const confirm = (zh, en) => this.confirmModelBudget(event, zh, en, payload.action === "authorize");
          const result = await budgets.update({ accountId:authority.accountId, origin:this.origin, input:payload, registry:registry.body, confirm, current });
          // A new allowance reaches the running core. Taking one back ends work under way at once, after the quick requests beside it.
          if (result.changed && (payload.action === "revoke" || !await runtime.call("model-policies", await budgets.current(authority.accountId, this.origin)).catch(() => false)))
            await this.#replaceProcess(runtime);
        }
        const value = (await budgets.current(authority.accountId,this.origin,registry.body,true)).map(({profileId,modelId,expiresAt,unlimited,needsReauthorization,maxCalls,maxCostMicros,maxInputTokens,maxOutputTokens}) =>
          unlimited === true ? {profileId,modelId,expiresAt:null,unlimited:true} : {profileId,modelId,expiresAt,maxCalls,maxCostMicros,maxInputTokens,maxOutputTokens,...(needsReauthorization && {needsReauthorization:true})});
        return await current() ? {ok:true,value} : denied();
      }
      if (citation || overlayReads.includes(method)) {
        const {resourceId,sourceId} = payload ?? {};
        if (citation || method==="citation.generate") {
          if (authority.state!=="offline" || payload.binding!==key || payload.accountId!==authority.accountId || !payload.request ||
              Buffer.byteLength(JSON.stringify(payload.request))>16*1024) return denied();
          const snapshot = await this.deviceLibrary?.()?.offlineCitation(authority,payload.libraryId,payload,this.#lifetime.signal);
          if (!await current()) return denied();
          if (!snapshot) return citation ? {ok:true,value:{statusCode:409,body:{error:"offline_citation_unavailable"}}} : denied();
          const value = await runtime.call("reader-citation",{snapshot,request:payload.request});
          return value && await current() && snapshot.expiresAt>this.now() ? {ok:true,value:citation ? {statusCode:200,body:value} : value} : denied();
        }
        if (!validId(resourceId) || !validId(sourceId) || payload.accountId !== authority.accountId) return denied();
        const grant = await this.deviceLibrary?.()?.readerGrant(authority,{resourceId,sourceId});
        if (!grant || !await current()) return denied();
        const request = {method:"GET",path:method === "notes.list" ? "/api/workspace/notes?resourceId=" + resourceId + "&limit=50" :
          method === "highlights.list" ? "/api/workspace/highlights?" + new URLSearchParams({resourceId,sourceId,expectedAccountId:authority.accountId,limit:"50"}) :
          "/api/projects/evidence-destinations?expectedAccountId=" + authority.accountId};
        const result = method === "evidence.destinations" ? await runtime.call("request",request) : await runtime.call("reader-request",{request,grant});
        return result.statusCode === 200 && await current() ? {ok:true,value:result.body} : denied();
      }
      if (overlayRecoveries.includes(method)) {
        const library = this.deviceLibrary?.();
        const store = this.legacyStores[method.split(".")[0]]?.();
        if (!store || !library) return denied();
        // The offline window may recover its own sealed drafts. It gets no general Core or model port.
        const readerFor = async ({resourceId,sourceId}) => {
          if (!validId(resourceId) || !validId(sourceId) || !await current()) return null;
          const target = {resourceId,sourceId};
          const obtainGrant = () => library.readerGrant(authority,target);
          if (!await obtainGrant() || !await current()) return null;
          return async (path, method = "GET", body) => {
            const grant = await obtainGrant();
            if (!grant || !await current()) return Response.json({error:"not_found"},{status:404});
            const result = await runtime.call("reader-request",{request:{method,path,...(body && {body})},grant});
            return await current() && await obtainGrant() && await current() ? Response.json(result.body,{status:result.statusCode}) :
              Response.json({error:"not_found"},{status:404});
          };
        };
        const value = await store.recover({accountId:authority.accountId,current,readerFor},payload);
        return await current() ? {ok:true,value} : denied();
      }
      if (method.startsWith("sync.")) {
        const account = authority.accountId;
        const engine = new DesktopIncrementalSyncEngine({ databasePath: localCoreDatabasePath(this.rootDir, this.origin, account) });
        try {
          let value;
          const prepareReaderSource = async (resourceId,sourceId,libraryId) => {
            if (!validId(resourceId) || !validId(sourceId) || !await current()) return false;
            const target={resourceId,sourceId};
            let grant;
            try { grant=await this.deviceLibrary?.()?.readerGrant(authority,target); }
            catch (error) { if (error?.code==="source_denied") return false; throw error; }
            if (!grant || (libraryId !== undefined && grant.resource?.libraryId !== libraryId) || !await current()) return false;
            return await runtime.call("reader-reference",{target,grant})===true && await current();
          };
          if (method === "sync.status") value = engine.getSyncStatus(account,await engine.readableReaderConflicts(account,prepareReaderSource));
          else if (method === "sync.resolveConflict") value = engine.resolveConflict(account,payload,
            ["page_note","highlight","reader_progress","translation"].includes(payload?.kind) ? await engine.readableReaderConflicts(account,prepareReaderSource) : undefined);
          else {
            if (authority.state !== "online") return {ok:false,code:"sync_requires_online_session"};
            const cookieHeader = await this.cookieHeader?.();
            if (!await current()) return denied();
            const retireReaderGeneration = (resourceId,sourceId) => this.deviceLibrary().retireReaderGeneration(authority,resourceId,sourceId);
            const prepareCollectionResource = async resourceId => {
              if (!validId(resourceId) || !await current()) return false;
              const grant = await this.deviceLibrary()?.collectionHolding(authority,resourceId);
              if (!grant || !await current()) return false;
              return await runtime.call("collection-reference",{resourceId,grant}) === true && await current();
            };
            value = await engine.sync(account,{origin:this.origin,cookieHeader,isCurrentBinding:current,fetchImpl:this.fetchImpl,signal:this.#lifetime.signal,prepareReaderSource,retireReaderGeneration,prepareCollectionResource});
          }
          return await current() ? {ok:true,value} : denied();
        } catch (error) {
          return await current() ? {ok:false,code:/^sync_[a-z0-9_]+$/.test(error?.message) ? error.message : "sync_unavailable"} : denied();
        }
      }
      const library=method==="core.request" ? this.deviceLibrary?.() : null;
      let limitedSources = false;
      const readerGrants = async () => {
        const select = cached => runtime.call("transcription-targets",{request:payload,cached});
        // Rank the entire eligible catalogue before limiting proofs by relevance or recency.
        const ranked = async cached => {
          const ids = await select(cached);
          if (!Array.isArray(ids) || !ids.every(validId)) throw new Error("source_unavailable");
          limitedSources = ids.length > 128;
          return ids.slice(0,128);
        };
        if (authority.state !== "online") return library.transcriptionGrants(authority, (ids,sources) =>
          ranked(payload.path === "/api/search/global" ? sources : ids));
        const ids = await ranked("online");
        // Originals kept on this device are checked together. Only the others need a request each.
        const kept = ids.length ? await library.transcriptionGrants(authority, stored => stored.filter(id => ids.includes(id))).catch(() => []) : [];
        const known = new Set(kept.map(grant => grant.resource.resourceId));
        const others = await projectGrants(library, authority, ids.filter(id => !known.has(id)).map(resourceId => ({resourceId})), current);
        if (!others) throw new Error("source_unavailable");
        return [...kept, ...others];
      };
      const listTranslations = payload?.method === "GET" && /^\/api\/reader\/translations(?:\?|$)/u.test(payload.path)
        && !new URL(payload.path,this.origin).searchParams.has("fileId");
      const listHistory = payload?.method === "GET" && /^\/api\/history\/changes(?:\?|$)/u.test(payload.path);
      if (library && (listTranslations || listHistory || (typeof payload?.path === "string" && /^\/api\/scholarly\/(?:transcriptions(?:[/?]|$)|corpus\/search(?:\?|$))/u.test(payload.path)))) {
        try {
          const route = payload.path.split("?")[0];
          const filelessWrite = payload.method === "POST" && (route === "/api/scholarly/transcriptions/import-tei" ||
            (route === "/api/scholarly/transcriptions" && payload.body?.fileId == null));
          const select = cached => runtime.call("transcription-targets",{request:payload,cached});
          const grants = listHistory ? await readerGrants() : filelessWrite ? [] : payload.method === "POST" && route === "/api/scholarly/transcriptions"
            ? await library.linkedTranscriptionGrants(authority, payload.body, select)
            : await library.transcriptionGrants(authority, select);
          if (!await current()) return denied();
          const value = await runtime.call("reader-request",{request:payload,grant:grants});
          if (limitedSources && value.statusCode === 200) value.body.limitedSources = true;
          return await current() ? {ok:true,value} : denied();
        } catch {
          return await current() ? {ok:true,value:{statusCode:503,body:{error:"source_unavailable"}}} : denied();
        }
      }
      if (library && payload?.method === "GET" && typeof payload.path === "string" && payload.path.startsWith("/api/libraries/")) {
        const url = new URL(payload.path, this.origin);
        const match = /^\/api\/libraries\/([A-Za-z0-9_-]{1,128})\/text-search$/u.exec(url.pathname);
        if (match) {
          const query = url.searchParams.get("q")?.trim();
          const exact = url.searchParams.get("mode") === "exact";
          const window = {};
          for (const key of ["offset", "limit", "devicePageOffset"]) {
            const raw = url.searchParams.get(key);
            if (raw === null) continue;
            const value = Number(raw);
            if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(value) || (key === "limit" && (value < 1 || value > 20)))
              return {ok:true,value:{statusCode:400,body:{error:"invalid_query"}}};
            window[key] = value;
          }
          if (window.devicePageOffset !== undefined && (window.offset !== undefined || window.limit !== undefined ||
              !Number.isSafeInteger(window.devicePageOffset + DEVICE_TEXT_PAGE_SIZE))) return {ok:true,value:{statusCode:400,body:{error:"invalid_query"}}};
          if (!query || url.searchParams.size !== (exact ? 2 : 1) + Object.keys(window).length || payload.body !== undefined || payload.path.length > 4096)
            return {ok:true,value:{statusCode:400,body:{error:"invalid_query"}}};
          const value = await library.libraryText(authority,match[1],query,
            {authority,origin:this.origin,fetchImpl:this.fetchImpl,cookieHeader:this.cookieHeader,current},exact ? "exact" : "hybrid",match[1],window);
          if (value.statusCode === 200) {
            // Derive coordinates from authorized results only. The renderer cannot supply its own list.
            const pages = [], hits = [];
            for (const document of value.body.documents) {
              for (const page of document.pages) {
                delete page.citationLabel;
                if (!document.current || document.libraryId !== match[1]) continue;
                pages.push(page);
                hits.push({fileId:document.fileId,sourceId:document.sourceId,page:page.page});
              }
            }
            if (hits.length && await current()) {
              // A failed local lookup must leave the verified physical page usable.
              const labels = await runtime.call("search-page-labels",{accountId:authority.accountId,libraryId:match[1],hits}).catch(() => []);
              if (Array.isArray(labels)) for (const {index,citation} of labels) {
                if (Number.isSafeInteger(index) && pages[index] && typeof citation === "string") pages[index].citationLabel = citation;
              }
            }
          }
          return await current() ? {ok:true,value} : denied();
        }
      }
      if (library && typeof payload?.path === "string" && /^\/api\/(?:projects\/|evidence\/|scholarly\/(?:knowledge-graph|backlinks|links)(?:\?|$)|manuscripts\/[A-Za-z0-9_-]{1,128}\/bibliography(?:\?|$)|research-projects\/[A-Za-z0-9_-]{1,128}\/(?:deliverable-bundle|integrity-check)(?:\?|$))/u.test(payload.path)) {
        const targets = await runtime.call("project-targets",payload);
        if (Array.isArray(targets) && targets.length) {
          const grants = await projectGrants(library,authority,targets,current);
          if (!grants) return denied();
          const value = await runtime.call("reader-request",{request:payload,grant:grants});
          if (!await current()) return denied();
          if (value.statusCode === 201 && payload.body?.readerCapture && value.body?.evidence?.sourceStatus === "current") {
            library.retainCitedOriginal(authority, grants.find(grant => grant.resource.sourceId === value.body.evidence.sourceId));
          }
          return {ok:true,value};
        }
      }
      const scholarlyReader = method === "core.request" && (payload?.path?.startsWith("/api/reader/") || payload?.path?.startsWith("/api/history/changes/"));
      if (method === "core.request" && (payload?.path?.startsWith("/api/workspace/") || scholarlyReader)) {
        const address = new URL(payload.path, this.origin);
        const collectionPath = address.pathname === "/api/workspace/collections" || address.pathname.startsWith("/api/workspace/collections/");
        const readingPath = /^\/api\/workspace\/resources\/([A-Za-z0-9_-]{1,128})\/reading$/u.exec(address.pathname);
        if (payload.method === "GET" && (address.pathname === "/api/workspace/recent" || address.pathname === "/api/workspace/reading" || address.pathname === "/api/workspace/notes" && !address.searchParams.has("resourceId")
          || collectionPath && address.pathname.endsWith("/items"))) {
          const value = await library?.readerWorkspacePage(authority,payload,runtime,current)
            .catch(() => ({statusCode:503,body:{error:"source_unavailable"}}));
          return await current() && value ? {ok:true,value} : denied();
        }
        if (collectionPath || readingPath) {
          const member = readingPath ?? (payload.method === "PUT" && /^\/api\/workspace\/collections\/[A-Za-z0-9_-]{1,128}\/items\/([A-Za-z0-9_-]{1,128})$/u.exec(address.pathname));
          let grant;
          if (member) {
            grant = await library?.collectionHolding(authority,member[1]);
            if (!grant || !await current()) return {ok:true,value:{statusCode:404,body:{error:"not_found"}}};
          }
          const value = await runtime.call("reader-request",{request:payload,grant:grant ? [grant] : []});
          return await current() ? {ok:true,value} : denied();
        }
        const target = await runtime.call("reader-target", payload);
        const metadataOnly = payload.method === "GET" && /^\/api\/workspace\/resources\/[A-Za-z0-9_-]{1,128}(?:\?|$)/u.test(payload.path);
        let grant;
        try { grant = target && await library?.readerGrant(authority, target, metadataOnly); }
        catch (error) {
          if (!await current()) return denied();
          return {ok:true,value:error?.code === "source_denied" ? {statusCode:404,body:{error:"not_found"}} :
            {statusCode:503,body:{error:"source_unavailable"}}};
        }
        if (!await current()) return denied();
        if (metadataOnly && grant?.metadata) {
          const proof = {holdingOnly:true,accountId:authority.accountId,resource:grant.metadata.resource,expiresAt:authority.expiresAt};
          const records = await runtime.call("personal-records",{resourceId:target.resourceId,grant:proof});
          if (!Array.isArray(records?.collectionIds) || !await current()) return denied();
          return {ok:true,value:{statusCode:200,body:{...grant.metadata,...records}}};
        }
        const value = grant || scholarlyReader ? await runtime.call("reader-request", { request: payload, grant:grant ?? [] })
          : {statusCode:404,body:{error:"not_found"}};
        return await current() ? {ok:true,value} : denied();
      }
      if (library && payload?.path?.startsWith("/api/device-library/")) {
        const value=await library.request(authority,payload);
        // A newly opened file belongs to the host until the final authority check succeeds.
        let deliver = false;
        try {
          deliver = await current();
          return deliver ? {ok:true,value} : denied();
        } finally {
          const opened = value.body?.original;
          if (!deliver && payload.path === "/api/device-library/open" && opened?.kind === "ready") {
            await library.originals.release(opened.handle);
          }
        }
      }
      const mcp = method === "core.request" && payload.method === "POST" &&
        /^\/api\/research-agent\/mcp-servers\/([A-Za-z0-9_-]{1,128})\/(discover|call)$/u.exec(payload.path);
      if (mcp) {
        const instance = this.#current;
        instance.mcpConfirmation = {event, serverId:mcp[1], method:mcp[2] === "discover" ? "tools/list" : "tools/call",
          tool:mcp[2] === "discover" ? "" : payload.body?.toolName, argumentsJson:JSON.stringify(mcp[2] === "discover" ? {} : payload.body?.arguments ?? {})};
        try {
          const value = await runtime.call("request",payload);
          return await current() ? {ok:true,value} : denied();
        } finally { instance.mcpConfirmation = null; }
      }
      let value;
      if (library && payload?.path==="/api/search/global" && payload.method==="POST") {
        try {
          const signal = searchSignal ? AbortSignal.any([searchSignal, this.#lifetime.signal]) : this.#lifetime.signal;
          if (payload.body?.checkSearchEditions !== undefined) {
            const valid = await library.checkSearchEditions(authority,payload.body.checkSearchEditions,signal);
            signal.throwIfAborted();
            return await current() ? {ok:true,value:{statusCode:200,body:{valid}}} : denied();
          }
          const grants = await readerGrants();
          if (!await current()) return denied();
          value = await runtime.call("reader-request",{request:payload,grant:grants});
          signal.throwIfAborted();
          value = await library.search(authority,payload.body,value,signal);
          signal.throwIfAborted();
          value = await library.locateRecordHits(authority,value,grants);
          if (limitedSources && value.statusCode === 200) value.body.limitedSources = true;
        } catch { value={statusCode:503,body:{error:"local_search_unavailable"}}; }
      } else {
        value = await runtime.call(method === "status" ? "status" : "request", payload);
      }
      return await current() ? { ok: true, value } : denied();
    } catch (error) {
      if (generation === this.#generation && this.#current?.runtime.closed) this.#closeProcess();
      return generation === this.#generation ? { ok: false, code: localCoreFailureCode(error?.message) } : denied();
    }
  }

  cancelSearch(event, id) {
    const search = this.#searches.get(id);
    if (!search || !this.trustedFrame(event) || search.frame !== event.senderFrame) return false;
    search.controller.abort();
    return true;
  }

  dispatch(event, method, payload, searchId) {
    if (!this.#frameAllowed(event, method)) return Promise.resolve(denied());
    if (!["session","status","core.request",...folderOperations,...overlayReads,...overlayRecoveries,"sync.run","sync.status","sync.resolveConflict","budget.status","budget.update"].includes(method)) return Promise.resolve({ ok: false, code: "device_operation_unavailable" });
    if (method === "core.request") {
      try {
        const route = typeof payload?.path === "string" ? payload.path.split("?")[0] : "";
        const draft = /^\/api\/(?:projects\/[A-Za-z0-9_-]{1,128}\/manuscripts|manuscripts\/[A-Za-z0-9_-]{1,128})$/u.test(route);
        const importing = payload?.method === "POST" && /^\/api\/projects\/[A-Za-z0-9_-]{1,128}\/manuscripts\/import-docx$/u.test(route);
        const cloudOcrPage = payload?.method === "POST" && route === "/api/reader/local-ocr/requests";
        const turnFile = payload?.method === "POST" && /^\/api\/research-agent\/conversations\/[A-Za-z0-9_-]{1,128}\/turns$/u.test(route) && !!payload.body?.attachment;
        const bibliography = payload?.method === "POST" && route === "/api/research/bibliography/import";
        if (!payload || typeof payload !== "object" || Buffer.byteLength(JSON.stringify(payload)) > (turnFile ? 17 : importing ? 24 : draft ? 9 : bibliography ? 8 : route === "/api/ai-gateway/ocr-review" ? 6 : cloudOcrPage ? 4 : 1) * 1024 * 1024 + 8192) {
          return Promise.resolve({ ok: false, code: "invalid_request" });
        }
      } catch { return Promise.resolve({ ok: false, code: "invalid_request" }); }
      if (searchId !== undefined) {
        if (!event.senderFrame || !this.trustedFrame(event) || typeof searchId !== "string" || !validId(searchId) ||
            payload.method !== "POST" || payload.path !== "/api/search/global" || this.#searches.has(searchId)) return Promise.resolve(denied());
        const controller = new AbortController();
        this.#searches.set(searchId, {frame:event.senderFrame, controller});
        return this.#enqueue(event, method, payload, controller.signal).finally(() => this.#searches.delete(searchId));
      }
      const tested = payload.method === "POST" && servicePath.exec(payload.path);
      if (tested && Object.keys(payload).every(key=>["method","path","body"].includes(key))) return this.#testOcrService(event, tested[1]);
      const cancel=this.#current && payload.method==="POST" && /^\/api\/research-agent\/runs\/([A-Za-z0-9_-]{1,128})\/cancel$/u.exec(payload.path);
      if (cancel && Object.keys(payload).every(key=>["method","path","body"].includes(key))) {
        return this.#execute(event,method,payload,this.#generation,cancel[1]);
      }
    }
    return this.#enqueue(event,method,payload);
  }

  // No renderer dispatch route. Only a live OCR job can supply the page grant.
  async ocrDecision(event, bindingKey, accountId, request, granted, signal) {
    if (!this.#frameAllowed(event,"native.ocrDecision") || signal.aborted) return null;
    const result = await this.#enqueue(event,"native.ocrDecision",{bindingKey,accountId,request,granted,signal});
    return result.ok ? result.value : null;
  }

  /**
   * A recognition service of the account for one job. It is looked up through the queue, which also opens the core. Its pages then travel
   * beside the queue, so that a slow service never holds up the rest of the interface.
   */
  async openOcrService(event, id) {
    if (!this.trustedFrame(event)) return { code: "service_missing" };
    const listed = await this.#enqueue(event, "core.request", { method: "GET", path: "/api/ocr-services" });
    if (!listed.ok) return { code: listed.code === "not_authorized" ? "source_unavailable" : listed.code };
    const service = listed.value.statusCode === 200 && listed.value.body?.services?.find(item => item.id === id);
    if (!service) return { code: "service_missing" };
    if (!service.ready) return { code: "service_key_missing" };
    const accountId = this.#current?.accountId;
    if (!accountId) return { code: "source_unavailable" };
    const consent = createHash("sha256").update(JSON.stringify([this.origin, accountId, service.id, service.baseUrl])).digest("hex");
    if (!(await this.ocrConsent.read().catch(() => ({ allowed: [] }))).allowed.includes(consent)) {
      if (!await this.confirmOcrService?.(event, service) || !this.trustedFrame(event)) return { code: "service_declined" };
      // If the answer cannot be kept, the next job asks again.
      await this.ocrConsent.update(state => { state.allowed = [...state.allowed.filter(key => key !== consent), consent].slice(-500); return true; });
    }
    return { ...service, read: (image, granted, signal) => this.#ocrServicePage(event, accountId, { serviceId: service.id, image }, granted, signal) };
  }

  async #testOcrService(event, id) {
    const status = await this.#enqueue(event, "status");
    if (!status.ok) return status;
    const accountId = this.#current?.accountId;
    if (!accountId) return denied();
    const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(300_000)]);
    const value = await this.#ocrServicePage(event, accountId, { serviceId: id }, async () => true, signal);
    if (value.code === "source_unavailable") return denied();
    const { ok, code, detail, ...body } = value;
    return { ok: true, value: ok ? { statusCode: 200, body } : { statusCode: 422, body: { error: code, ...(detail && { detail }) } } };
  }

  async #ocrServicePage(event, accountId, input, granted, signal) {
    // Saving a model allowance or signing in again replaces the core while a book is being read.
    if (!this.#current || this.#current.runtime.closed) await this.#enqueue(event, "status");
    const owner = this.#current, generation = this.#generation;
    const allowed = async () => !signal.aborted && this.trustedFrame(event) && generation === this.#generation && owner?.accountId === accountId
      && this.now() < owner.expiresAt && await this.access.isCurrentBinding(owner.key) && await granted() && !signal.aborted;
    if (!await allowed()) return { ok: false, code: signal.aborted ? "aborted" : "source_unavailable" };
    const pageId = randomUUID();
    const cancel = () => { void owner.runtime.call("ocr-service-cancel", { pageId }).catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const value = await owner.runtime.call("ocr-service-page", { pageId, ...input });
      return await allowed() ? value : { ok: false, code: signal.aborted ? "aborted" : "source_unavailable" };
    } catch { return { ok: false, code: signal.aborted ? "aborted" : "service_unreachable" }; }
    finally { signal.removeEventListener("abort", cancel); }
  }

  // Called only by Electron main after the native worker has measured the saved pages.
  async desktopOcrActuator(event,bindingKey,proposalId,action,body) {
    if (!this.trustedFrame(event) || typeof bindingKey !== "string" || !validId(proposalId) ||
      !["desktop-ocr","desktop-ocr-result"].includes(action) || !body || typeof body!=="object") return {statusCode:403,body:{error:"not_authorized"}};
    const request={method:"POST",path:`/api/research-agent/proposals/${proposalId}/${action}`,body};
    const result=await this.#enqueue(event,"native.desktopOcr",{bindingKey,request});
    return result.ok ? result.value : {statusCode:result.code==="not_authorized" ? 403 : 503,body:{error:result.code}};
  }

  #enqueue(event,method,payload,searchSignal) {
    if (this.#traffic.length >= waitingLimit) return Promise.resolve({ ok: false, code: "device_core_busy" });
    const generation = this.#generation;
    const {promise, resolve, reject} = Promise.withResolvers();
    const entry = { ...roadOf(method, payload), started: false, done: promise };
    const leave = () => {
      this.#traffic.splice(this.#traffic.indexOf(entry), 1);
      this.#advance();
    };
    const cancel = () => {
      if (entry.started) return;
      resolve(denied());
      leave();
    };
    entry.start = async () => {
      entry.started = true;
      searchSignal?.removeEventListener("abort", cancel);
      try { resolve(await this.#execute(event, method, payload, generation, undefined, searchSignal)); }
      catch (error) { reject(error); }
      finally { leave(); }
    };
    this.#traffic.push(entry);
    searchSignal?.addEventListener("abort", cancel, {once:true});
    this.#advance();
    return promise;
  }

  #advance() {
    let quick = this.#traffic.filter(entry => entry.started && !entry.slow).length;
    for (const [index, entry] of [...this.#traffic].entries()) {
      if (this.#held) return;
      if (entry.started || !this.#traffic.includes(entry) || (!entry.slow && quick >= sideBySide)) continue;
      if (this.#traffic.slice(0, this.#traffic.indexOf(entry)).some(earlier => (entry.only && earlier.only === entry.only) || (earlier.change && earlier.place === entry.place))) continue;
      if (!entry.slow) quick++;
      void entry.start();
    }
  }

  async #replaceProcess(runtime) {
    this.#held = true;
    try {
      await Promise.race([Promise.allSettled(this.#traffic.filter(entry => entry.started && !entry.slow).map(entry => entry.done)),
        new Promise(resolve => setTimeout(resolve, 5_000).unref?.())]);
      if (this.#current?.runtime === runtime) this.#closeProcess();
    } finally {
      this.#held = false;
      this.#advance();
    }
  }

  #closeProcess() {
    this.#lifetime.abort();
    this.#lifetime = new AbortController();
    this.bibliographyFolder.close();
    this.#current?.runtime.close();
    this.#current = null;
  }

  invalidate() {
    this.#generation++;
    this.#verified = null;
    this.#closeProcess();
  }

  close() { this.invalidate(); }
}
