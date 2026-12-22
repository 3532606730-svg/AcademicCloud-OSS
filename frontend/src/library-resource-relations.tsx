import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AcademicCloudApi, LibrarySearchResult } from "./api.ts";
import type { LibraryResourceRelation, RelatedHoldingSummary, ResourceRelationKind, ResourceRelationPage } from "./library-resource-relations-api.ts";
import { describeError } from "./i18n.ts";
import { useLanguage } from "./i18n-react.tsx";
import { ResearchTitle } from "./research-title.tsx";
import "./library-resource-relations.css";
import { UserFacingError } from "./user-facing-error.ts";
import { LibraryProvenancePanel } from "./library-provenance.tsx";

const KINDS: Record<ResourceRelationKind, [string, string]> = {
  attachment: ["附件", "Attachment"], alternate_scan: ["另一扫描本", "Alternate scan"], edition: ["其他版本", "Edition"],
  translation: ["译本", "Translation"], transcription: ["录文本", "Transcription"], version: ["文件版本", "File version"],
};
type Props = {
  api: AcademicCloudApi; libraryId: string; fileId: string; editable?: boolean;
  onOpen: (child: RelatedHoldingSummary, trigger: HTMLElement) => void;
  onRegisterNavigationGuard?: (guard: (() => boolean) | null) => void;
  onBusyChange?: (busy: boolean) => void;
  onChanged?: () => void;
};
let scopeSequence = 0;

/** Remount on authority/client/source context changes, including sign-out and back. */
export function LibraryResourceRelations(props: Props) {
  const key = useMemo(() => ++scopeSequence, [props.api, props.libraryId, props.fileId]);
  return <RelationsScope key={key} {...props} />;
}

function RelationsScope({ api, libraryId, fileId, editable = false, onOpen, onRegisterNavigationGuard, onBusyChange, onChanged }: Props) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const [page, setPage] = useState<ResourceRelationPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [includeDetached, setIncludeDetached] = useState(false);
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<LibrarySearchResult[]>([]);
  const [candidate, setCandidate] = useState<Pick<RelatedHoldingSummary, "fileId" | "sourceId" | "displayName"> | null>(null);
  const [kind, setKind] = useState<ResourceRelationKind>("attachment");
  const [searching, setSearching] = useState(false);
  const [pendingExit, setPendingExit] = useState(false);
  const [provenanceRevision, setProvenanceRevision] = useState(0);
  const provenanceGuard = useRef<(() => boolean) | null>(null);
  const registerProvenanceGuard = useCallback((check: (() => boolean) | null) => { provenanceGuard.current = check; }, []);
  const alive = useRef(false);
  const generation = useRef(0);
  const searchGeneration = useRef(0);
  const guard = useRef<() => boolean>(() => true);
  guard.current = () => {
    if (busy || adding) { setPendingExit(true); return false; }
    return provenanceGuard.current?.() ?? true;
  };
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; generation.current++; searchGeneration.current++; };
  }, []);
  useEffect(() => {
    onRegisterNavigationGuard?.(() => guard.current());
    return () => onRegisterNavigationGuard?.(null);
  }, [onRegisterNavigationGuard]);
  useEffect(() => { onBusyChange?.(busy); return () => onBusyChange?.(false); }, [busy, onBusyChange]);
  useEffect(() => {
    if (!adding && !busy) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [adding, busy]);

  async function load(more = false, signal?: AbortSignal) {
    if (!api.resourceRelations) return;
    const request = ++generation.current;
    setLoading(true); setError(null);
    try {
      const next = await api.resourceRelations.list(libraryId, fileId, {
        includeDetached, ...(more && page?.nextBeforeId ? { beforeId: page.nextBeforeId } : {}),
      }, signal);
      if (!alive.current || request !== generation.current) return;
      setPage((previous) => more && previous && previous.parentSourceId === next.parentSourceId
        ? { ...next, relations: [...previous.relations, ...next.relations.filter((row) => !previous.relations.some((item) => item.id === row.id))] }
        : next);
    } catch (caught) { if (alive.current && request === generation.current && !signal?.aborted) setError(caught); }
    finally { if (alive.current && request === generation.current) setLoading(false); }
  }
  useEffect(() => {
    const controller = new AbortController();
    setPage(null); void load(false, controller.signal);
    return () => { controller.abort(); generation.current++; };
    // Each scope fixes api/library/file; only this filter changes the first page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [includeDetached]);

  function cancelAdd() {
    searchGeneration.current++; setAdding(false); setPendingExit(false); setQuery(""); setResults([]); setCandidate(null); setKind("attachment"); setSearching(false);
  }
  async function search() {
    if (!query.trim()) return;
    const request = ++searchGeneration.current;
    setSearching(true); setError(null); setCandidate(null); setResults([]);
    try {
      const found = await api.searchLibraryHoldings(libraryId, query.trim(), undefined, undefined, 20);
      if (alive.current && request === searchGeneration.current) setResults(found.results.filter((item) => item.fileId !== fileId));
    } catch (caught) { if (alive.current && request === searchGeneration.current) setError(caught); }
    finally { if (alive.current && request === searchGeneration.current) setSearching(false); }
  }
  async function choose(result: LibrarySearchResult) {
    if (!api.workspace) return;
    const request = ++searchGeneration.current;
    setSearching(true); setCandidate(null); setError(null);
    try {
      const current = await api.workspace.resource(result.fileId);
      if (!alive.current || request !== searchGeneration.current) return;
      if (current.resource.libraryId !== libraryId || current.resource.resourceId !== result.fileId) throw new UserFacingError(zh ? "资料已变化，请重新搜索。" : "Item changed. Search again.");
      setCandidate({ fileId: result.fileId, sourceId: current.resource.sourceId, displayName: current.resource.title });
    } catch (caught) { if (alive.current && request === searchGeneration.current) setError(caught); }
    finally { if (alive.current && request === searchGeneration.current) setSearching(false); }
  }
  async function write(action: () => Promise<unknown>, after?: () => void) {
    if (busy || loading) return;
    setBusy(true); setError(null);
    try {
      await action();
      if (!alive.current) return;
      after?.(); onChanged?.(); setProvenanceRevision(value => value + 1); await load();
    } catch (caught) { if (alive.current) setError(caught); }
    finally { if (alive.current) setBusy(false); }
  }
  function update(row: LibraryResourceRelation, detached: boolean) {
    const relations = api.resourceRelations;
    if (!relations || !page) return;
    void write(() => relations.update(libraryId, fileId, row, { parentSourceId: page.parentSourceId, detached }));
  }
  const canManage = editable && page?.canManage;
  return <section className="resource-relations" aria-label={zh ? "关联附件与版本" : "Related attachments and versions"} aria-busy={loading || busy}>
    {api.resourceRelations?.provenance && <LibraryProvenancePanel api={api.resourceRelations} libraryId={libraryId} fileId={fileId}
      generation={provenanceRevision} editable={editable} registerGuard={registerProvenanceGuard} kinds={KINDS}
      onOpen={(target, trigger) => { if (guard.current()) onOpen(target, trigger); }} />}
    {error !== null && <div role="alert">{describeError(error, language)} <button type="button" disabled={loading || busy} onClick={() => void load()}>{zh ? "刷新关系" : "Refresh links"}</button></div>}
    {loading && <p role="status">{zh ? "读取关系…" : "Loading links…"}</p>}
    {page && <>
      {page.relations.length === 0 && <p className="muted">{zh ? "暂无关联附件或版本" : "No related attachments or versions"}</p>}
      <ul className="resource-relations-list">{page.relations.map((row) => <li key={row.id}>
        <span className="resource-relation-kind">{KINDS[row.kind][zh ? 0 : 1]}</span>
        {row.child && row.status === "current" && !row.detachedAt
          ? <button type="button" className="resource-relation-open" disabled={busy} onClick={(event) => { if (guard.current()) onOpen(row.child!, event.currentTarget); }}><ResearchTitle value={row.child.displayName} workbench /></button>
          : <span className="muted">{row.detachedAt ? zh ? "已解除关联" : "Detached" : row.status === "source_changed" ? zh ? "原件已变化" : "Source changed" : zh ? "原件不可用" : "Source unavailable"}</span>}
        {canManage && <button type="button" disabled={busy || loading || adding || (!!row.detachedAt && row.status !== "current")} onClick={() => update(row, !row.detachedAt)}>{row.detachedAt ? zh ? "恢复关联" : "Restore link" : zh ? "解除关联" : "Detach"}</button>}
      </li>)}</ul>
      {page.nextBeforeId && <button type="button" disabled={loading || busy} onClick={() => void load(true)}>{zh ? "更多关系" : "More links"}</button>}
    </>}
    {editable && <div className="resource-relations-actions">
      <label><input type="checkbox" checked={includeDetached} disabled={busy || loading || adding} onChange={(event) => setIncludeDetached(event.currentTarget.checked)} />{zh ? "显示已解除的关联" : "Show detached links"}</label>
      {canManage && !adding && api.workspace && <button type="button" disabled={busy || loading} onClick={() => { if (guard.current()) setAdding(true); }}>{zh ? "关联已有资料" : "Link existing item"}</button>}
    </div>}
    {adding && <form className="resource-relations-form" onSubmit={(event) => { event.preventDefault(); void search(); }}>
      <p className="muted">{zh ? "先上传资料，再从资料库选择关联的原件。" : "Upload first, then select an existing Library item."}</p>
      <label>{zh ? "搜索资料库" : "Search Library"}<input value={query} disabled={busy} onChange={(event) => { searchGeneration.current++; setQuery(event.currentTarget.value); setResults([]); setCandidate(null); setSearching(false); }} /></label>
      <button type="submit" disabled={busy || searching || !query.trim()}>{zh ? "搜索" : "Search"}</button>
      {searching && <span role="status">{zh ? "读取…" : "Loading…"}</span>}
      <ul className="resource-relations-candidates">{results.map((result) => <li key={result.fileId}><button type="button" disabled={busy || searching} aria-pressed={candidate?.fileId === result.fileId} onClick={() => void choose(result)}><ResearchTitle value={result.canonicalTitle || result.catalogueDisplayTitle || result.displayName} workbench /></button></li>)}</ul>
      <label>{zh ? "关系类型" : "Relationship"}<select value={kind} disabled={busy} onChange={(event) => setKind(event.currentTarget.value as ResourceRelationKind)}>{Object.entries(KINDS).map(([value, labels]) => <option key={value} value={value}>{labels[zh ? 0 : 1]}</option>)}</select></label>
      {candidate && <p>{zh ? "已选：" : "Selected: "}<ResearchTitle value={candidate.displayName} workbench /></p>}
      <div className="resource-relations-actions"><button type="button" disabled={busy} onClick={cancelAdd}>{zh ? "取消" : "Cancel"}</button>
        <button type="button" disabled={busy || loading || searching || !candidate || !page || !canManage} onClick={() => {
          const relations = api.resourceRelations;
          if (!candidate || !page || !relations) return;
          void write(() => relations.create(libraryId, fileId, { parentSourceId: page.parentSourceId, childFileId: candidate.fileId, childSourceId: candidate.sourceId, kind }), cancelAdd);
        }}>{zh ? "保存关联" : "Save link"}</button></div>
    </form>}
    {pendingExit && <div role="alert" className="resource-relations-guard"><p>{busy ? zh ? "正在保存，请稍候。" : "Saving. Please wait." : zh ? "关联尚未保存。" : "The link has not been saved."}</p>
      <button type="button" onClick={() => setPendingExit(false)}>{zh ? "继续编辑" : "Keep editing"}</button>
      {!busy && <button type="button" onClick={cancelAdd}>{zh ? "放弃关联" : "Discard link"}</button>}
    </div>}
  </section>;
}

/** Disclosure itself honors the child draft guard before hiding the editor. */
export function ResourceRelationsDisclosure(props: Props) {
  const { language } = useLanguage();
  const [open, setOpen] = useState(false);
  const childGuard = useRef<(() => boolean) | null>(null);
  const register = useMemo(() => (guard: (() => boolean) | null) => { childGuard.current = guard; props.onRegisterNavigationGuard?.(guard); }, [props.onRegisterNavigationGuard]);
  return <details className="resource-disclosure" open={open}>
    <summary onClick={(event) => { event.preventDefault(); if (!open || !childGuard.current || childGuard.current()) setOpen(!open); }}>{language === "zh-CN" ? "附件与版本" : "Attachments and versions"}</summary>
    {open && <LibraryResourceRelations {...props} onRegisterNavigationGuard={register} />}
  </details>;
}
