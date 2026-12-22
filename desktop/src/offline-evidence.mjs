import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { SealedJsonStore } from "./sealed-store.mjs";

const id = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
const control = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u;
const excluded = () => ({ ok: false, pending: [] });
const normalize = text => text.normalize("NFC").trim();
const leaseMs = 24 * 60 * 60 * 1000;

export class DesktopEvidence {

  constructor({ origin, profile, storage, access, now = Date.now }) {
    this.origin = origin;
    this.access = access;
    this.now = now;
    this.store = new SealedJsonStore(join(profile, "offline-evidence.v1"), storage, 12 * 1024 * 1024,
      () => ({ version: 1, destinations: [], pending: [] }),
      data => data?.version === 1 && Array.isArray(data.destinations) && Array.isArray(data.pending) &&
        data.destinations.length <= 8 && data.pending.length <= 128);
  }

  #owned(accountId, row) { return row.origin === this.origin && row.accountId === accountId; }

  async #authorized(authority) {
    return !!authority && await this.access.isCurrentBinding(authority.binding) && authority.expiry > this.now() && authority.current();
  }

  async remember(authority, page) {
    if (!await this.#authorized(authority) || !Array.isArray(page?.projects) || page.projects.length > 128) return false;
    const {accountId,binding} = authority;
    const projects = page.projects.filter(p => id(p?.id) && typeof p.title === "string" && p.title.length <= 240)
      .map(({id,title}) => ({id,title}));
    return this.store.update(async state => {
      if (!await this.#authorized(authority)) return false;
      const expiry = Math.min(authority.expiry, this.now() + leaseMs);
      state.destinations = [{origin:this.origin,accountId,binding,expiry,projects},
        ...state.destinations.filter(row => !this.#owned(accountId,row))].slice(0,8);
      return true;
    });
  }

  #projects(state, authority) {
    return state.destinations.find(row => this.#owned(authority.accountId, row) && row.binding === authority.binding &&
      row.expiry > this.now())?.projects ?? null;
  }

  async list(authority, live = true) {
    if (!authority) return null;
    try {
      const state = await this.store.read();
      if (!(await this.#authorized(authority))) return null;
      const projects = live ? this.#projects(state,authority) : null;
      return {projects, pending:state.pending.filter(row => this.#owned(authority.accountId,row) &&
        projects?.some(project => project.id === row.projectId) && row.fileId === authority.source.resourceId && row.sourceId === authority.source.sourceId)
        .map(({ requestId, projectTitle, physicalPage, originalText, issue }) => ({ requestId, projectTitle, physicalPage, originalText, issue: issue ?? null })) };
    } catch { return null; }
  }

  save(authority, input) {
    if (!input || !id(input.projectId) || !Number.isSafeInteger(input.physicalPage) || input.physicalPage < 1 || input.physicalPage > 1_000_000 ||
      typeof input.quote !== "string" || input.quote.length > 10_000 || typeof input.analysisNote !== "string" || input.analysisNote.length > 4000) {
      return Promise.resolve(false);
    }
    const originalText = normalize(input.quote), analysisNote = normalize(input.analysisNote);
    if (!originalText || originalText.length > 10_000 || analysisNote.length > 4000 || control.test(originalText) || control.test(analysisNote)) return Promise.resolve(false);
    return this.store.update(async state => {
      if (!(await this.#authorized(authority)) || state.pending.length >= 128) return false;
      const project = this.#projects(state, authority)?.find(p => p.id === input.projectId);
      if (!project) return false;
      const { resourceId: fileId, sourceId, libraryId } = authority.source;
      state.pending.push({ origin: this.origin, accountId: authority.accountId, sourceTitle: authority.title, projectTitle: project.title,
        requestId: randomUUID(), projectId: project.id, fileId, sourceId, libraryId, physicalPage: input.physicalPage, originalText, analysisNote });
      return true;
    });
  }

  async hasDrafts() {
    return (await this.store.read()).pending.some(row => row.origin === this.origin);
  }

  async recover({accountId,current,readerFor}) {
    if (!id(accountId) || !await current()) return excluded();
    const state = await this.store.read();
    const owned = row => this.#owned(accountId,row);
    const pending = state.pending.filter(owned);
    const selected = [...pending.filter(row => !row.issue), ...pending.filter(row => row.issue)].slice(0, 20);
    for (const row of selected) {
      if (!await current()) return excluded();
      const request = await readerFor({resourceId:row.fileId,sourceId:row.sourceId}).catch(() => null);
      const status = request ? await this.#send(row,request).catch(() => null) : "blocked";
      if (!status) continue;
      const reconciled = await this.store.update(async data => {
        if (!await current()) return false;
        const index = data.pending.findIndex(entry => owned(entry) && entry.requestId === row.requestId);
        if (index < 0) return false;
        if (status === "saved") data.pending.splice(index, 1);
        else data.pending[index].issue = status;
        return true;
      });
      if (!reconciled) break;
    }
    if (pending.length > selected.length) {
      const tried = new Set(selected.map(item => item.requestId));
      await this.store.update(async state => {
        if (!await current()) return false;
        const attempted = item => owned(item) && tried.has(item.requestId);
        state.pending = [...state.pending.filter(item => !attempted(item)),...state.pending.filter(attempted)];
        return true;
      });
    }
    const remaining = (await this.store.read()).pending.filter(owned);
    const result = [];
    for (const row of remaining) {
      const readable = !row.issue && await readerFor({resourceId:row.fileId,sourceId:row.sourceId}).catch(() => null);
      if (!await current()) return excluded();
      result.push({requestId:row.requestId,physicalPage:readable ? row.physicalPage : null,issue:readable ? null : "blocked",
        sourceTitle:readable ? row.sourceTitle : null,projectTitle:readable ? row.projectTitle : null});
    }
    return await current() ? {ok:true,pending:result} : excluded();
  }

  async #send(row, request) {
    const { accountId, requestId, projectId, fileId, sourceId, libraryId, physicalPage, originalText, analysisNote } = row;
    const response = await request("/api/projects/" + projectId + "/evidence", "POST", { libraryId, fileId, sourceId, physicalPage,
      originalText, analysisNote, readerCapture: { expectedAccountId: accountId, requestId } });
    if (!response.ok) {
      await response.body?.cancel();
      return [400, 403, 404, 409, 413].includes(response.status) ? "blocked" : null;
    }
    const { evidence } = await response.json();
    const expectedId = "ev_" + createHash("sha256").update(JSON.stringify([accountId,requestId])).digest("hex");
    return evidence?.id === expectedId && evidence.projectId === projectId && evidence.fileId === fileId && evidence.sourceId === sourceId && evidence.libraryId === libraryId &&
      evidence.sourceStatus === "current" && !evidence.archivedAt && evidence.physicalPage === physicalPage && evidence.originalText === originalText &&
      evidence.analysisNote === analysisNote ? "saved" : null;
  }
}
