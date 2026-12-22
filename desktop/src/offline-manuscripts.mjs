import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readBoundedJson } from "./cloud-account.mjs";
import { SealedJsonStore } from "./sealed-store.mjs";

const maxDraftBytes = 8 * 1024 * 1024;
const maxEntries = 16;
const leaseMs = 24 * 60 * 60 * 1000;
const id = /^[A-Za-z0-9_-]{1,128}$/u;
const styles = new Set(["chicago", "lishi_yanjiu", "wenshizhe", "gbt7714"]);
const fields = ({ title, citationStyle, content }) => ({ title, citationStyle, content });
const sameDraft = (a, b) => isDeepStrictEqual(fields(a), fields(b));
// The structured offline editor edits text, not membership. Only Core can
// confirm that the original account links survived the write.
function retainedReview(base, draft, result) {
  return isDeepStrictEqual(draft.content.wordReview ?? base.content.wordReview,result.content?.wordReview) &&
    isDeepStrictEqual(base.authoredReview,result.authoredReview);
}
const unavailable = () => ({ kind: "unavailable" });
const validId = value => typeof value === "string" && id.test(value);
const revision = value => Number.isSafeInteger(value) && value > 0;
const validBlocks = blocks => Array.isArray(blocks) && blocks.every(block =>
  typeof block?.id === "string" && block.id.length > 0 && block.id.length <= 128);

function validTrackedDraft({ reviewTarget: target, sugBlockId, sugText, commentOnly }) {
  const { trackedSource, anchor, quoteText, blockId, parentId } = target;
  if (typeof trackedSource !== "string" || !anchor || parentId !== undefined || commentOnly ||
      !blockId || blockId !== sugBlockId || quoteText === sugText) return false;
  const { start, end, endBlockId, item, row, column, cellId } = anchor;
  const offset = n => Number.isSafeInteger(n) && n >= 0;
  if (endBlockId !== undefined || item !== undefined || !offset(start) || !offset(end) ||
      start > end || end > trackedSource.length || trackedSource.slice(start, end) !== quoteText) return false;
  return row === undefined ? column === undefined && cellId === undefined :
    offset(row) && offset(column) && (cellId === undefined || (typeof cellId === "string" && cellId.length > 0));
}

const hasEdits = draft => draft.document !== undefined || draft.changes.length > 0;

function validSharedDraft(value) {
  const target = value?.reviewTarget;
  return value && revision(value.revision) && validBlocks(value.original) && validBlocks(value.changes) &&
    Array.isArray(value.conflicts) && value.conflicts.every(key => typeof key === "string") &&
    (value.document === undefined ? value.documentConflict === undefined :
      value.document?.schemaVersion === 1 && validBlocks(value.document.blocks) &&
      typeof value.documentConflict === "boolean" && !value.original.length && !value.changes.length && !value.conflicts.length) &&
    Number.isSafeInteger(value.page) && value.page >= 0 && typeof value.commentOnly === "boolean" &&
    ["sugBlockId", "sugText", "sugRationale", "editSummary"].every(key => typeof value[key] === "string") &&
    (!target || (typeof target.blockId === "string" && revision(target.revision) &&
      (target.parentId === undefined || validId(target.parentId)) &&
      (target.trackedSource === undefined || validTrackedDraft(value)))) &&
    Buffer.byteLength(JSON.stringify(value)) <= 2 * maxDraftBytes + 128 * 1024;
}

export class DesktopManuscripts {
  #syncing;
  #copying = false;
  #shared = new Map();
  #pending = Promise.resolve();
  #queued = 0;

  constructor({ origin, session, storage, profile, access, now = Date.now }) {
    this.origin = origin;
    this.session = session;
    this.access = access;
    this.profile = profile;
    this.storage = storage;
    this.now = now;
    this.store = new SealedJsonStore(join(profile, "offline-manuscripts.v1"), storage, 48 * 1024 * 1024,
      () => ({ version: 1, entries: [] }), data => data?.version === 1 && Array.isArray(data.entries) && data.entries.length <= maxEntries);
  }

  // Shared drafts never enter the private offline lease, list or synchronization queue.
  // Only the online, account-bound /access response can release an existing draft.
  async beginShared(target, checkAccess) {
    const { accountId, sharedId, editionId, accessScope } = target ?? {};
    if (!validId(accountId) || !validId(editionId) || (sharedId !== null && !validId(sharedId)) ||
        !validId(accessScope) || !this.storage.isEncryptionAvailable() ||
        this.storage.getSelectedStorageBackend?.() === "basic_text") return unavailable();
    const binding = await this.access.sessionKey();
    if (!binding) return unavailable();
    const key = createHash("sha256").update(JSON.stringify([this.origin, accountId, sharedId, editionId])).digest("hex");
    const store = new SealedJsonStore(join(this.profile, "shared-draft-" + key + ".v1"), this.storage, 36 * 1024 * 1024,
      () => ({ version: 1, key, entry: null }), state => state?.version === 1 && state.key === key &&
        (state.entry === null || (validId(state.entry?.accessScope) && validSharedDraft(state.entry.draft))));
    const base = sharedId === null ? "/api/shared-manuscripts" : "/api/shared-projects/" + sharedId + "/manuscripts";
    const result = await checkAccess({ method:"GET", path:base + "/" + editionId + "/access", expectedAccountId:accountId });
    if (!result || !await this.access.isCurrentBinding(binding.key)) return unavailable();
    const {statusCode,body} = result;
    const revoked = statusCode === 403 || statusCode === 404;
    if (!revoked && (statusCode !== 200 || body?.id !== editionId || !revision(body.revision) || !validId(body.accessScope)))
      return unavailable();
    return this.#serialize(async () => {
      if (revoked || body.accessScope !== accessScope || !["edit","comment"].includes(body.permission)) {
        // An old response must never remove a later grant's pending changes.
        for (const [token,item] of this.#shared) {
          if (item.key === key && item.accessScope === accessScope) this.#shared.delete(token);
        }
        await store.update(state => {
          if (state.entry?.accessScope !== accessScope) return false;
          state.entry = null;
          return true;
        }, () => this.access.isCurrentBinding(binding.key));
        return {kind:"denied"};
      }
      const {entry} = await store.read();
      if (!await this.access.isCurrentBinding(binding.key)) return unavailable();
      const allowed = entry?.accessScope === accessScope && (body.permission === "edit" || !hasEdits(entry.draft));
      if (entry && !allowed) {
        if (!await store.update(state => { state.entry = null; return true; }, () => this.access.isCurrentBinding(binding.key)))
          return unavailable();
      }
      const draft = allowed ? entry.draft : null;
      if (draft && draft.revision > body.revision) return unavailable();
      if (!await this.access.isCurrentBinding(binding.key)) return unavailable();
      for (const [token, item] of this.#shared) if (item.key === key) this.#shared.delete(token);
      const handle = randomUUID();
      this.#shared.set(handle, {key, store, accessScope, binding:binding.key, project:sharedId !== null, edit:body.permission === "edit"});
      return {kind:"ready", handle, draft};
    });
  }

  #serialize(operation) {
    this.#queued++;
    const result = this.#pending.then(operation).finally(() => { this.#queued--; });
    this.#pending = result.then(() => {}, () => {});
    return result;
  }

  sharedIdle() { return this.#queued ? this.#pending : null; }

  async checkSharedSession(handle, permission) {
    const item = this.#shared.get(handle);
    return !!item && (!item.project || item.edit) && permission === (item.edit ? "edit" : "comment") &&
      await this.access.isCurrentBinding(item.binding) && this.#shared.get(handle) === item;
  }

  releaseShared(handle) {
    return this.#serialize(() => this.#shared.delete(handle));
  }

  saveShared(handle, draft) {
    return this.#serialize(async () => {
      const item = this.#shared.get(handle);
      if (!item || (draft !== null && (!validSharedDraft(draft) || (!item.edit && hasEdits(draft))))) return false;
      const current = () => this.access.isCurrentBinding(item.binding);
      if (!await current()) return false;
      return item.store.update(state => {
        state.entry = draft === null ? null : {accessScope:item.accessScope, draft};
        return true;
      }, current);
    });
  }

  async #request(path, body, method = "PATCH") {
    return this.session.fetch(this.origin + path, { credentials: "include", redirect: "error", cache: "no-store",
      signal: AbortSignal.timeout(8000), ...(body ? { method, headers: { "Content-Type": "application/json", Origin: this.origin },
        body: JSON.stringify(body) } : {}) });
  }

  async #identity(binding) {
    const response = await this.#request("/api/auth/session");
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        await this.store.update(state => {
          for (const entry of state.entries) if (entry.binding === binding.key) entry.expiresAt = 0;
          return true;
        });
      }
      return null;
    }
    const { account } = await response.json();
    if (typeof account?.id !== "string" || !id.test(account.id) || !await this.access.isCurrentBinding(binding.key)) return null;
    return { accountId: account.id, binding: binding.key, expiresAt: Math.min(binding.expiresAt, this.now() + leaseMs) };
  }

  #find(state, ident, manuscriptId) {
    return state.entries.find(entry => entry.origin === this.origin && entry.accountId === ident.accountId && entry.base.id === manuscriptId);
  }

  #readable(entry, binding) {
    return entry.origin === this.origin && entry.binding === binding && entry.expiresAt > this.now();
  }

  async #remote(manuscriptId, input) {
    const response = await this.#request("/api/manuscripts/" + manuscriptId, input);
    if (!response.ok) {
      await response.body?.cancel();
      return { status: response.status };
    }
    const { manuscript } = await response.json();
    if (manuscript?.id !== manuscriptId || !Number.isSafeInteger(manuscript.revision) || manuscript.revision < 1 ||
        typeof manuscript.projectId !== "string" || typeof manuscript.title !== "string" || !styles.has(manuscript.citationStyle) ||
        manuscript.content?.schemaVersion !== 1 || !Array.isArray(manuscript.content.blocks)) return { status: 502 };
    return { manuscript };
  }

  async #supportsReview(identity, base, local) {
    if (!base.authoredReview && !base.content.wordReview && !local.content.wordReview) return true;
    // The legacy offline queue skips the normal sync handshake. Use the
    // same single-manuscript projection as first-time sharing.
    const response=await this.#request("/api/sync/entry?kind=manuscript&id="+encodeURIComponent(base.id)+"&include=authored_review");
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status===400 || response.status===404) return false;
      throw new Error("sync_review_unavailable");
    }
    const state=await readBoundedJson(response,18*1024*1024);
    return state.accountId===identity.accountId && state.entry?.id===base.id &&
      state.entry.kind==="manuscript" && Object.hasOwn(state.entry.record ?? {},"authored_review_json");
  }

  async remember(manuscriptId) {
    if (typeof manuscriptId !== "string" || !id.test(manuscriptId)) return false;
    const binding = await this.access.sessionKey();
    if (!binding) return false;
    const identity = await this.#identity(binding);
    if (!identity) return false;
    const { manuscript } = await this.#remote(manuscriptId);
    if (!manuscript || manuscript.archivedAt) return false;
    const snapshot=await this.store.read().catch(()=>null);
    if (!snapshot) return false;
    const prior=this.#find(snapshot,identity,manuscriptId)?.base;
    if (prior && !retainedReview(prior,prior,manuscript) &&
        !await this.#supportsReview(identity,prior,manuscript)) return false;
    return this.store.update(async state => {
      if (!await this.access.isCurrentBinding(identity.binding)) return false;
      const entry = this.#find(state, identity, manuscriptId);
      if (entry) {
        if (entry.base.projectId !== manuscript.projectId || entry.base.revision > manuscript.revision ||
            prior?.revision!==entry.base.revision) return false;
        if (!entry.local) {
          if (entry.base.revision===manuscript.revision && !retainedReview(entry.base,entry.base,manuscript)) return false;
          entry.base = manuscript;
        }
        Object.assign(entry, identity);
      } else {
        if (state.entries.length >= maxEntries) return false;
        state.entries.push({ origin: this.origin, ...identity, base: manuscript, local: null, generation: 0, issue: null });
      }
      return true;
    });
  }

  async list() {
    const binding = (await this.access.sessionKey())?.key;
    if (!binding) return [];
    const state = await this.store.read();
    if (!await this.access.isCurrentBinding(binding)) return [];
    return state.entries.filter(entry => this.#readable(entry, binding)).map(({ base, local, issue, expiresAt }) => ({
      id: base.id, title: local?.title ?? base.title, projectTitle: base.projectTitle, revision: base.revision, pending: !!local, issue, expiresAt,
    }));
  }

  async open(manuscriptId) {
    const binding = (await this.access.sessionKey())?.key;
    if (!binding) return null;
    const state = await this.store.read();
    const entry = state.entries.find(item => item.base.id === manuscriptId && this.#readable(item, binding));
    if (!entry || !await this.access.isCurrentBinding(binding)) return null;
    return { ...entry.base, ...entry.local };
  }

  async save(manuscriptId, revision, input) {
    const binding = (await this.access.sessionKey())?.key;
    if (!binding || !input || typeof input.title !== "string" || !input.title.trim() || input.title.length > 240 ||
        !styles.has(input.citationStyle) || input.content?.schemaVersion !== 1 || !Array.isArray(input.content.blocks)) return null;
    const draft = { ...fields(input), title: input.title.trim() };
    if (Buffer.byteLength(JSON.stringify(draft)) > maxDraftBytes) return null;
    let manuscript;
    const written = await this.store.update(async state => {
      if (!await this.access.isCurrentBinding(binding)) return false;
      const entry = state.entries.find(item => item.base.id === manuscriptId && this.#readable(item, binding));
      if (!entry || entry.base.revision !== revision) return false;
      entry.local = draft;
      entry.generation++;
      manuscript = { ...entry.base, ...draft };
      return true;
    });
    return written && await this.access.isCurrentBinding(binding) ? manuscript : null;
  }

  async comparison(manuscriptId) {
    const binding = await this.access.sessionKey();
    if (!binding || typeof manuscriptId !== "string" || !id.test(manuscriptId)) return null;
    const identity = await this.#identity(binding);
    if (!identity) return null;
    const entry = this.#find(await this.store.read(), identity, manuscriptId);
    if (!entry?.local || entry.issue !== "conflict") return null;
    const { manuscript } = await this.#remote(manuscriptId);
    if (!manuscript || manuscript.projectId !== entry.base.projectId || !await this.access.isCurrentBinding(binding.key)) return null;
    return { base: entry.base, local: { ...entry.base, ...entry.local }, cloud: manuscript };
  }

  async keepBoth(manuscriptId, title) {
    if (this.#copying || this.#syncing || typeof manuscriptId !== "string" || !id.test(manuscriptId) ||
        typeof title !== "string" || !title.trim() || title.length > 240) return false;
    this.#copying = true;
    try { return await this.#copyConflict(manuscriptId, title.trim()); }
    finally { this.#copying = false; }
  }

  async #copyConflict(manuscriptId, title) {
    const binding = await this.access.sessionKey();
    const identity = binding && await this.#identity(binding);
    if (!identity) return false;
    const { manuscript: original } = await this.#remote(manuscriptId);
    if (!original) return false;
    let copy;
    const stored = await this.store.update(async state => {
      const entry = this.#find(state, identity, manuscriptId);
      if (!entry?.local || entry.issue !== "conflict" || entry.base.projectId !== original.projectId ||
          !await this.access.isCurrentBinding(identity.binding)) return false;
      entry.copy ??= { requestId: randomUUID(), generation: entry.generation,
        draft: { ...entry.local, title, manuscriptType: entry.base.manuscriptType } };
      copy = {...entry.copy,base:entry.base};
      return true;
    });
    if (!stored || !await this.#supportsReview(identity,copy.base,copy.draft) ||
        !await this.access.isCurrentBinding(identity.binding)) return false;
    const response = await this.#request("/api/projects/" + encodeURIComponent(original.projectId) + "/manuscripts", {
      ...copy.draft, offlineCopy: { sourceId: manuscriptId, expectedAccountId: identity.accountId, requestId: copy.requestId },
    }, "POST");
    if (response.status !== 201) { await response.body?.cancel(); return false; }
    const { manuscript } = await response.json();
    // Core validates a replay against revision 1. The returned copy may already have newer edits.
    if (typeof manuscript?.id !== "string" || !id.test(manuscript.id) || manuscript.id === manuscriptId ||
        manuscript.projectId !== original.projectId || !Number.isSafeInteger(manuscript.revision) || manuscript.revision < 1) return false;
    if (manuscript.revision===1 && !retainedReview(copy.base,copy.draft,manuscript)) return false;
    return this.store.update(async state => {
      const entry = this.#find(state, identity, manuscriptId);
      if (entry?.copy?.requestId !== copy.requestId || !await this.access.isCurrentBinding(identity.binding)) return false;
      entry.copy = null;
      if (entry.generation === copy.generation) {
        entry.base = original;
        entry.local = null;
        entry.issue = null;
      }
      return true;
    });
  }

  async sync() {
    const binding = await this.access.sessionKey();
    if (!binding || this.#copying) return unavailable();
    while (this.#syncing) {
      const active = this.#syncing;
      const result = await active.result;
      if (!await this.access.isCurrentBinding(binding.key)) return unavailable();
      if (active.binding === binding.key) return result;
    }
    const result = this.#sync(binding).catch(unavailable).finally(() => { this.#syncing = undefined; });
    this.#syncing = { binding: binding.key, result };
    return result;
  }

  async #sync(binding) {
    if (!(await this.store.read()).entries.some(entry => entry.origin === this.origin && entry.local)) return { kind: "ready", pending: 0 };
    const identity = await this.#identity(binding);
    if (!identity) return unavailable();
    const own = entry => entry.accountId === identity.accountId && entry.origin === this.origin && entry.local;
    const candidates = (await this.store.read()).entries.filter(own);
    for (const candidate of candidates) {
      if (!await this.access.isCurrentBinding(binding.key)) return unavailable();
      const result = await this.#reconcile(candidate, identity);
      if (result.kind === "unavailable" || !await this.access.isCurrentBinding(binding.key)) return unavailable();
      const written = await this.store.update(async state => {
        if (!await this.access.isCurrentBinding(binding.key)) return false;
        const entry = this.#find(state, identity, candidate.base.id);
        if (!entry?.local || entry.base.revision !== candidate.base.revision) return false;
        Object.assign(entry, identity);
        if (result.kind === "saved") {
          entry.base = result.manuscript;
          if (entry.generation === candidate.generation) entry.local = null;
          entry.issue = null;
        } else {
          entry.issue = result.kind;
          if (result.kind === "blocked") entry.expiresAt = 0;
        }
        return true;
      });
      if (!written) return unavailable();
    }
    const pending = (await this.store.read()).entries.filter(own).length;
    return await this.access.isCurrentBinding(binding.key) ? { kind: "ready", pending } : unavailable();
  }

  async #reconcile({ base, local }, identity) {
    const { manuscript, status } = await this.#remote(base.id);
    if (!manuscript) return status === 403 || status === 404 ? { kind: "blocked" } : unavailable();
    if (manuscript.projectId !== base.projectId) return { kind: "blocked" };
    if (manuscript.archivedAt || manuscript.revision < base.revision) return { kind: "conflict" };
    if (manuscript.revision <= base.revision + 1 && sameDraft(manuscript, local) && retainedReview(base,local,manuscript))
      return { kind: "saved", manuscript };
    if (manuscript.revision !== base.revision) return { kind: "conflict" };
    if (!await this.#supportsReview(identity,base,local)) return {kind:"review_pending"};
    if (!retainedReview(base,base,manuscript)) return {kind:"conflict"};
    if (!await this.access.isCurrentBinding(identity.binding)) return unavailable();
    const updated = await this.#remote(base.id, { ...local, revision: base.revision, expectedAccountId: identity.accountId,
      changeSummary: "Offline manuscript sync" });
    if (updated.manuscript?.revision === base.revision + 1 && updated.manuscript.projectId === base.projectId) {
      if (!retainedReview(base,local,updated.manuscript)) return {kind:"conflict"};
      return { kind: "saved", manuscript: updated.manuscript };
    }
    if (updated.status === 409) return { kind: "conflict" };
    if (updated.status === 403 || updated.status === 404) return { kind: "blocked" };
    if (updated.status === 400 || updated.status === 413) return { kind: "rejected" };
    return unavailable();
  }
}
