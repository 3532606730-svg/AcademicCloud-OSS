import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { SealedJsonStore } from "./sealed-store.mjs";

const id = /^[A-Za-z0-9_-]{1,128}$/u;
const sameSource = (a, b) => a.resourceId === b.resourceId && a.sourceId === b.sourceId;
const unavailable = () => ({ ok: false, pending: [] });
const collectionPath = "/api/workspace/highlights";
const canonicalId = (accountId,mutationId) => "dh_" + createHash("sha256").update(JSON.stringify([accountId,mutationId])).digest("hex");
const colours = ["yellow", "green", "blue", "pink"];

function checkedDraft(draft) {
  if (!draft || typeof draft.text !== "string" || draft.text.length > 10_000 ||
    !Number.isSafeInteger(draft.physicalPage) || draft.physicalPage < 1 || draft.physicalPage > 1_000_000 ||
    !colours.includes(draft.color) || !Array.isArray(draft.rects) || draft.rects.length < 1 || draft.rects.length > 100) return null;
  const text = draft.text.normalize("NFC").trim();
  if (!text || text.length > 10_000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text) || draft.rects.some(rect =>
    !rect || ![rect.x, rect.y, rect.width, rect.height].every(value => Number.isFinite(value) && value >= 0 && value <= 1) ||
    rect.width <= 0 || rect.height <= 0 || rect.x + rect.width > 1.000001 || rect.y + rect.height > 1.000001)) return null;
  return { text, physicalPage: draft.physicalPage, color: draft.color,
    rects: draft.rects.map(({ x, y, width, height }) => ({ x, y, width, height })) };
}

function projection(mark) {
  const { id: markId, text, physicalPage, color, rects } = mark;
  return { id: markId, text, physicalPage, color, rects };
}

export class DesktopHighlights {

  constructor({ origin, profile, storage, access }) {
    this.origin = origin;
    this.access = access;
    this.store = new SealedJsonStore(join(profile, "offline-highlights.v1"), storage, 24 * 1024 * 1024,
      () => ({ version: 1, snapshots: [], pending: [] }),
      data => data?.version === 1 && Array.isArray(data.snapshots) && Array.isArray(data.pending));
  }

  #owns(accountId, row) { return row.origin === this.origin && row.accountId === accountId; }
  #snapshot(state, accountId, source) {
    return state.snapshots.find(item => this.#owns(accountId, item) && sameSource(item.source, source));
  }
  async #bound(binding) { return binding === (await this.access.sessionKey())?.key; }
  async #authorized(authority) {
    return authority && await this.#bound(authority.binding) && authority.expiry > Date.now() && authority.current();
  }

  async remember(authority, page) {
    if (!Array.isArray(page?.items) || !await this.#authorized(authority)) return false;
    const {accountId, source, title} = authority;
    return this.store.update(async state => {
      if (!await this.#authorized(authority)) return false;
      const previous = this.#snapshot(state, accountId, source);
      const items = page.items.filter(mark => sameSource(mark,source) && !mark.deletedAt);
      const snapshot = {origin:this.origin, accountId, source, title, items:items.slice(0,50),
        more:Boolean(page.nextBeforeId) || items.length > 50};
      state.snapshots = [snapshot,...state.snapshots.filter(item => item !== previous)].slice(0,16);
      return true;
    });
  }

  async list(authority) {
    try {
      const state = await this.store.read();
      if (!(await this.#authorized(authority))) return null;
      const snapshot = this.#snapshot(state, authority.accountId, authority.source);
      const pending = state.pending.filter(item => this.#owns(authority.accountId, item) && sameSource(item.mark, authority.source));
      const hidden = new Set(pending.filter(item => item.action === "remove" && !item.issue).map(item => item.mark.id));
      for (const item of pending) if (item.action === "add") hidden.add(canonicalId(authority.accountId,item.mark.id));
      const items = (snapshot?.items ?? []).filter(mark => !hidden.has(mark.id));
      items.push(...pending.filter(item => item.action === "add" && !item.removeAfterAck).map(item => item.mark));
      return { items: items.map(projection), more: snapshot?.more === true };
    } catch { return null; }
  }

  add(authority, input) {
    const draft = checkedDraft(input);
    if (!draft) return Promise.resolve(false);
    return this.store.update(async state => {
      if (!(await this.#authorized(authority)) || state.pending.length >= 128) return false;
      const mark = { ...draft, id: randomUUID(), resourceId: authority.source.resourceId, sourceId: authority.source.sourceId };
      state.pending.push({ origin: this.origin, accountId: authority.accountId, title: authority.title, action: "add", mark });
      return true;
    });
  }

  remove(authority, markId) {
    if (typeof markId !== "string" || !id.test(markId)) return Promise.resolve(false);
    return this.store.update(async state => {
      if (!(await this.#authorized(authority))) return false;
      const index = state.pending.findIndex(item => this.#owns(authority.accountId, item) &&
        sameSource(item.mark, authority.source) && item.mark.id === markId);
      if (index >= 0) {
        const entry = state.pending[index];
        if (entry.action !== "add" || entry.removeAfterAck) return false;
        if (entry.started) entry.removeAfterAck = true;
        else state.pending.splice(index, 1);
        return true;
      }
      const mark = this.#snapshot(state, authority.accountId, authority.source)?.items.find(item => item.id === markId);
      if (!mark || state.pending.length >= 128) return false;
      state.pending.push({ origin: this.origin, accountId: authority.accountId, title: authority.title, action: "remove", mark });
      return true;
    });
  }

  async hasDrafts() {
    return (await this.store.read()).pending.some(item => item.origin === this.origin);
  }

  async recover({accountId,current,readerFor}, keepRemoteId) {
    if (typeof accountId !== "string" || !id.test(accountId) || !await current() ||
      (keepRemoteId !== undefined && (typeof keepRemoteId !== "string" || !id.test(keepRemoteId)))) return unavailable();
    const owned = item => this.#owns(accountId, item);
    if (keepRemoteId) {
      const conflict = (await this.store.read()).pending.find(item => owned(item) && item.mark.id === keepRemoteId &&
        item.action === "remove" && item.issue === "conflict");
      if (!conflict || !await readerFor(conflict.mark).catch(() => null) || !await current()) return unavailable();
      const removed = await this.store.update(async state => {
        const index = state.pending.findIndex(item => owned(item) && item.mark.id === keepRemoteId &&
          item.action === "remove" && item.issue === "conflict");
        if (index < 0 || !await current()) return false;
        state.pending.splice(index, 1);
        return true;
      });
      if (!removed) return unavailable();
    }
    const pendingForAccount = (await this.store.read()).pending.filter(owned);
    const selected = [...pendingForAccount.filter(item => !item.issue), ...pendingForAccount.filter(item => item.issue === "blocked")].slice(0, 20);
    for (const entry of selected) {
      const request = await readerFor(entry.mark).catch(() => null);
      if (!request) {
        await this.store.update(async state => {
          if (!await current()) return false;
          const item = state.pending.find(item => owned(item) && item.mark.id === entry.mark.id);
          if (!item) return false;
          item.issue = "blocked";
          return true;
        });
        continue;
      }
      let draft;
      const started = await this.store.update(async state => {
        if (!await current()) return false;
        draft = state.pending.find(item => owned(item) && item.mark.id === entry.mark.id);
        if (!draft) return false;
        draft.started = true;
        return true;
      });
      if (!started || !await current()) break;
      const applied = await this.#apply(draft, current, request).catch(() => null);
      if (!await current()) return unavailable();
      if (!applied) continue;
      const saved = await this.store.update(async state => {
        if (!await current()) return false;
        const index = state.pending.findIndex(item => owned(item) && item.mark.id === draft.mark.id);
        if (index < 0) return false;
        const pending = state.pending[index];
        if (applied.mark) this.#rememberMark(state, pending, applied.mark);
        if (applied.issue) pending.issue = applied.issue;
        else if (pending.action === "add" && pending.removeAfterAck && !applied.mark.deletedAt) {
          state.pending[index] = { origin: this.origin, accountId, title: pending.title, action: "remove",
            mark: { ...applied.mark, revision: 1 } };
        } else state.pending.splice(index, 1);
        return true;
      });
      if (!saved) break;
    }
    if (pendingForAccount.length > selected.length && selected.length) {
      const tried = new Set(selected.map(item => item.mark.id));
      await this.store.update(async state => {
        if (!await current()) return false;
        const attempted = item => owned(item) && tried.has(item.mark.id);
        state.pending = [...state.pending.filter(item => !attempted(item)),...state.pending.filter(attempted)];
        return true;
      });
    }
    const remaining = (await this.store.read()).pending.filter(owned);
    const pending = [];
    for (const item of remaining) {
      const readable = await readerFor(item.mark).catch(() => null);
      if (!await current()) return unavailable();
      pending.push({id:item.mark.id,title:readable && item.issue !== "blocked" ? item.title : "",
        text:readable && item.issue !== "blocked" ? item.mark.text : "",physicalPage:readable ? item.mark.physicalPage : null,
        issue:readable ? item.issue ?? null : "blocked"});
    }
    return await current() ? {ok:true,pending} : unavailable();
  }

  #rememberMark(state, pending, mark) {
    const { origin, accountId, title } = pending;
    let snapshot = this.#snapshot(state, accountId, mark);
    if (!snapshot) {
      if (mark.deletedAt) return;
      const source = { resourceId: mark.resourceId, sourceId: mark.sourceId };
      snapshot = { origin, accountId, title, source, items: [], more: false };
      state.snapshots = [snapshot, ...state.snapshots].slice(0, 16);
    }
    const remaining = snapshot.items.filter(item => item.id !== mark.id);
    if (!mark.deletedAt) remaining.unshift(mark);
    snapshot.more ||= remaining.length > 50;
    snapshot.items = remaining.slice(0, 50);
  }

  async #readMark(markId, request) {
    const response = await request(collectionPath + "/" + markId);
    if (!response.ok) {
      await response.body?.cancel();
      return [403, 404, 409].includes(response.status) ? { issue: "blocked" } : null;
    }
    const { highlight } = await response.json();
    return highlight?.id === markId ? { mark: highlight } : null;
  }

  async #apply(draft, currentBinding, request) {
    const { mark, accountId } = draft;
    if (draft.action === "add") {
      const response = await request(collectionPath, "POST", { resourceId: mark.resourceId, sourceId: mark.sourceId,
        text: mark.text, physicalPage: mark.physicalPage, color: mark.color, rects: mark.rects,
        clientMutationId: mark.id, expectedAccountId: accountId });
      if (!response.ok) {
        await response.body?.cancel();
        return [400, 403, 404, 409].includes(response.status) ? { issue: "blocked" } : null;
      }
      const { highlight } = await response.json();
      return highlight?.id === canonicalId(accountId,mark.id) && sameSource(highlight, mark) && highlight.physicalPage === mark.physicalPage &&
        highlight.text === mark.text && Number.isSafeInteger(highlight.revision) && highlight.revision > 0 &&
        JSON.stringify(highlight.rects) === JSON.stringify(mark.rects) ? { mark: highlight } : null;
    }
    const current = await this.#readMark(mark.id, request);
    if (!current || !current.mark) return current;
    if (!sameSource(current.mark, mark)) return { issue: "blocked" };
    if (current.mark.deletedAt) return current;
    if (current.mark.revision !== mark.revision) return { ...current, issue: "conflict" };
    if (!await currentBinding()) return null;
    const response = await request(collectionPath + "/" + mark.id, "PATCH", { revision: mark.revision,
      color: mark.color, deleted: true, expectedAccountId: accountId });
    if (response.ok) {
      const { highlight } = await response.json();
      return highlight?.id === mark.id && highlight.deletedAt && sameSource(highlight, mark) ? { mark: highlight } : null;
    }
    await response.body?.cancel();
    if (response.status === 409) {
      const latest = await this.#readMark(mark.id, request);
      if (!latest || !latest.mark) return latest;
      if (!sameSource(latest.mark, mark)) return { issue: "blocked" };
      return latest.mark.deletedAt ? latest : { ...latest, issue: "conflict" };
    }
    return [400, 403, 404].includes(response.status) ? { issue: "blocked" } : null;
  }
}
