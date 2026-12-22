import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { SealedJsonStore } from "./sealed-store.mjs";

const maxBytes = 12 * 1024 * 1024;
const id = /^[A-Za-z0-9_-]{1,128}$/u;
const detached = () => ({ ok: false, pending: [], conflicts: [] });
const sameSource = (a, b) => a.resourceId === b.resourceId && a.sourceId === b.sourceId;
const normalize = value => value.normalize("NFC").trim();

export class DesktopPageNotes {
  constructor({ origin, profile, storage, access }) {
    this.origin = origin;
    this.store = new SealedJsonStore(join(profile, "offline-notes.v1"), storage, maxBytes,
      () => ({ version: 1, snapshots: [], pending: [] }),
      data => data?.version === 1 && Array.isArray(data.snapshots) && Array.isArray(data.pending));
    this.access = access;
  }

  #read() { return this.store.read(); }
  #update(edit) { return this.store.update(edit); }

  async remember(authority, page) {
    if (!authority || !Array.isArray(page?.items)) return false;
    return this.#update(async state => {
      if (authority.expiry <= Date.now() || (await this.access.sessionKey())?.key !== authority.binding) return false;
      const {accountId,source,title} = authority;
      const matches = row => this.#owns(accountId,row) && sameSource(row.source,source);
      const previous = state.snapshots.find(matches);
      const current = page.items.filter(note => sameSource(note,source));
      const seen = new Set(current.map(note => note.id));
      // Older snapshots can contain cloud notes that have not reached this device yet.
      // A locally known soft deletion takes precedence over its old snapshot.
      const items = [...current.filter(note => !note.deletedAt), ...(previous?.items ?? []).filter(note => !seen.has(note.id))];
      const snapshot = { origin:this.origin, accountId, source, title, items:items.slice(0,50),
        more:Boolean(page.nextBeforeId) || items.length > 50 || (previous?.more === true && seen.size === 0) };
      if (previous && JSON.stringify(previous) === JSON.stringify(snapshot)) return false;
      state.snapshots = [snapshot,...state.snapshots.filter(row => !matches(row))].slice(0,16);
      return true;
    });
  }

  #owns(accountId, record) { return record.origin === this.origin && record.accountId === accountId; }

  async list(authority) {
    if (!authority) return null;
    try {
      const state = await this.#read();
      if (authority.expiry <= Date.now() || (await this.access.sessionKey())?.key !== authority.binding ||
        (authority.current && !authority.current())) return null;
      const snapshot = state.snapshots.find(item => this.#owns(authority.accountId, item) && sameSource(item.source, authority.source));
      const pending = state.pending.filter(item => this.#owns(authority.accountId, item) && sameSource(item, authority.source));
      const original = (snapshot?.items ?? []).filter(note => !pending.some(draft => draft.id === note.id));
      return { items: [...pending.map(item => ({ ...this.#project(item), pending: true, locked: item.locked })),
        ...original.map(note => ({ ...note, pending: false, locked: false }))], more: snapshot?.more === true };
    } catch { return null; }
  }

  save(authority, input) {
    if (!authority || !input || typeof input.body !== "string" || input.body.length > 20_000 ||
      !(input.locator === null || (typeof input.locator === "string" && input.locator.length <= 200)) ||
      !Number.isSafeInteger(input.physicalPage) || input.physicalPage < 1 || input.physicalPage > 1_000_000 ||
      (input.id !== undefined && (typeof input.id !== "string" || !id.test(input.id)))) return Promise.resolve(false);
    const body = normalize(input.body);
    const locator = input.locator ? normalize(input.locator) || null : null;
    if (!body || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(body) || (locator && /[\x00-\x1f\x7f]/u.test(locator))) return Promise.resolve(false);
    return this.#update(async state => {
      if (authority.expiry <= Date.now() || (await this.access.sessionKey())?.key !== authority.binding ||
          (authority.current && !authority.current())) return false;
      const snapshot = state.snapshots.find(item => this.#owns(authority.accountId, item) && sameSource(item.source, authority.source));
      const index = input.id === undefined ? -1 : state.pending.findIndex(item =>
        this.#owns(authority.accountId, item) && sameSource(item, authority.source) && item.id === input.id);
      const old = index < 0 ? null : state.pending[index];
      const base = old ?? snapshot?.items.find(note => note.id === input.id);
      if ((input.id !== undefined && !base) || (base && base.physicalPage !== input.physicalPage) || old?.locked) return false;
      if (index < 0 && state.pending.length >= 128) return false;
      const draft = { origin: this.origin, accountId: authority.accountId, title: authority.title, ...authority.source,
        id: base?.id ?? randomUUID(), revision: base?.revision ?? 0, physicalPage: input.physicalPage,
        body, locator, locked: false };
      if (index < 0) state.pending.push(draft);
      else state.pending[index] = draft;
      return true;
    });
  }

  #project(item) {
    const { id: noteId, resourceId, sourceId, title, revision, physicalPage, body, locator } = item;
    return { id: noteId, resourceId, sourceId, title, revision, physicalPage, body, locator };
  }

  async hasDrafts() {
    return (await this.#read()).pending.some(row => row.origin === this.origin);
  }

  async recover({ accountId, current, readerFor }, keepBothId) {
    if (typeof accountId !== "string" || !id.test(accountId) || !await current() ||
      (keepBothId !== undefined && (typeof keepBothId !== "string" || !id.test(keepBothId)))) return detached();
    const owned = row => this.#owns(accountId, row);
    const candidates = (await this.#read()).pending.filter(owned);
    const conflicts = [], visible = new Map();
    if (keepBothId !== undefined) {
      const position = candidates.findIndex(row => row.id === keepBothId && row.issue === "conflict");
      if (position < 0) return detached();
      candidates.unshift(...candidates.splice(position, 1));
    }
    const batch = candidates.slice(0,20);
    for (const candidate of batch) {
      if (!await current()) return detached();
      const request = await readerFor(candidate).catch(() => null);
      if (!request) continue;
      let draft;
      const locked = await this.#update(async state => {
        if (!await current()) return false;
        const item = state.pending.find(row => owned(row) && row.id === candidate.id);
        if (!item || !sameSource(item, candidate)) return false;
        if (keepBothId === item.id) {
          if (item.issue !== "conflict") return false;
          item.id = randomUUID();
          item.revision = 0;
          delete item.issue;
        }
        item.locked = true;
        draft = { ...item };
        return true;
      });
      if (!locked) continue;
      const save = await this.#apply(draft, accountId, current, request).catch(() => ({kind:"unavailable"}));
      if (!await current()) return detached();
      if (save.kind === "conflict") conflicts.push({ local: this.#project(draft), latest: save.latest });
      if (save.kind !== "blocked") visible.set(draft.id, true);
      await this.#update(async state => {
        if (!await current()) return false;
        const index = state.pending.findIndex(row => owned(row) && row.id === draft.id);
        if (index < 0) return false;
        if (save.kind === "saved") {
          let snapshot = state.snapshots.find(row => owned(row) && sameSource(row.source, draft));
          if (!snapshot) {
            snapshot = { origin:this.origin, accountId, source:{resourceId:draft.resourceId,sourceId:draft.sourceId},
              title:draft.title, items:[], more:false };
            state.snapshots = [snapshot,...state.snapshots].slice(0,16);
          }
          const remaining = snapshot.items.filter(row => row.id !== save.note.id);
          snapshot.more ||= remaining.length >= 50;
          snapshot.items = [save.note,...remaining].slice(0,50);
          state.pending.splice(index,1);
        } else if (save.kind !== "unavailable") state.pending[index].issue = save.kind;
        return true;
      });
    }
    if (candidates.length > batch.length) {
      // Rotate this bounded batch even when its sources were unavailable.
      const tried = new Set(batch.map(row => row.id));
      await this.#update(async state => {
        if (!await current()) return false;
        const attempted = row => owned(row) && tried.has(row.id);
        state.pending = [...state.pending.filter(row => !attempted(row)), ...state.pending.filter(attempted)];
        return true;
      });
    }
    const remaining = (await this.#read()).pending.filter(owned);
    const pending = [], authorized = new Map();
    for (const row of remaining.filter(row => visible.has(row.id))) {
      if (!await current()) return detached();
      const sourceKey = JSON.stringify([row.resourceId,row.sourceId]);
      if (!authorized.has(sourceKey)) authorized.set(sourceKey,Boolean(await readerFor(row).catch(() => null)));
      if (authorized.get(sourceKey)) pending.push({...this.#project(row),issue:row.issue ?? null});
    }
    return await current() ? {ok:true,pending,pendingCount:remaining.length,
      conflicts:conflicts.filter(conflict => pending.some(row => row.id === conflict.local.id))} : detached();
  }

  async #apply(draft, accountId, stillCurrent, request) {
    const { id: noteId, resourceId, sourceId, physicalPage, locator, body, revision } = draft;
    if (revision > 0) {
      const current = await request("/api/workspace/notes/" + noteId);
      if (current.status === 404) { await current.body?.cancel(); return { kind: "blocked" }; }
      if (!current.ok) { await current.body?.cancel(); return { kind: "unavailable" }; }
      const { note, resource } = await current.json();
      if (!note || note.id !== noteId || !sameSource(draft, note) || note.physicalPage !== physicalPage || resource?.sourceId !== sourceId) return { kind: "blocked" };
      if (!note.deletedAt && note.revision === revision + 1 && note.body === body && note.locator === locator) return { kind: "saved", note };
      if (note.deletedAt || note.revision !== revision) {
        return { kind: "conflict", latest: { body: note.body, locator: note.locator, revision: note.revision, deleted: !!note.deletedAt } };
      }
    }
    if (!(await stillCurrent())) return { kind: "unavailable" };
    const response = revision === 0
      ? await request("/api/workspace/notes", "POST", { resourceId, sourceId, physicalPage, locator, body,
        clientMutationId: noteId, expectedAccountId: accountId })
      : await request("/api/workspace/notes/" + noteId, "PATCH", { body, locator, revision, deleted: false,
        expectedSourceId: sourceId, expectedAccountId: accountId });
    if (response.ok) {
      const { note } = await response.json();
      if (!note || typeof note.id !== "string" || !id.test(note.id) || !Number.isSafeInteger(note.revision) || note.revision < 1 ||
        !sameSource(draft, note) || note.physicalPage !== physicalPage || note.body !== body ||
        note.locator !== locator || note.deletedAt) return { kind: "unavailable" };
      return { kind: "saved", note };
    }
    await response.body?.cancel().catch(() => {});
    // After a lost create acknowledgement the original note may already have been edited.
    // Preserve both versions until the user explicitly asks for a separate note.
    if (response.status === 409 && revision === 0) return {kind:"conflict",latest:null};
    if (response.status === 409 && revision > 0) {
      // Re-read to show the new version if another client won the CAS race.
      const current = await request("/api/workspace/notes/" + noteId);
      if (!current.ok) { await current.body?.cancel(); return { kind: "blocked" }; }
      const { note, resource } = await current.json();
      if (!note || note.id !== noteId || !sameSource(draft, note) || note.physicalPage !== physicalPage || resource?.sourceId !== sourceId) return { kind: "blocked" };
      return { kind: "conflict", latest: { body: note.body, locator: note.locator, revision: note.revision, deleted: !!note.deletedAt } };
    }
    return { kind: [400, 403, 404, 409].includes(response.status) ? "blocked" : "unavailable" };
  }
}
