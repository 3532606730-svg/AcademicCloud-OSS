import { useEffect, useRef, useState, type FormEvent } from "react";
import { describeError } from "./i18n.ts";
import { useLanguage } from "./i18n-react.tsx";
import type { HoldingProvenance, LibraryResourceRelationsApi, ProvenanceConfidence, ProvenanceReviewInput,
  ProvenanceHolding, RelatedHoldingSummary, ResourceRelationKind } from "./library-resource-relations-api.ts";
import { ResearchTitle } from "./research-title.tsx";

const STATES: Record<ProvenanceConfidence, [string, string]> = {
  unreviewed: ["未审核", "Unreviewed"], provisional: ["来源待核对", "Provisional"],
  verified_edition: ["版本已核对", "Edition reviewed"], contested: ["来源有争议", "Contested"], corrupted_scan: ["扫描损坏", "Damaged scan"],
};

function HoldingLabel({ holding }: { holding: ProvenanceHolding }) {
  return <>
    <ResearchTitle value={holding.displayName} workbench />
    {holding.originalFilename !== holding.displayName && <small className="resource-provenance__via">
      <ResearchTitle value={holding.originalFilename} workbench />
    </small>}
  </>;
}

export function LibraryProvenancePanel({ api, libraryId, fileId, generation, editable, onOpen, registerGuard, kinds }: {
  api: LibraryResourceRelationsApi;
  libraryId: string;
  fileId: string;
  generation: number;
  editable: boolean;
  onOpen: (target: RelatedHoldingSummary, trigger: HTMLElement) => void;
  registerGuard: (guard: (() => boolean) | null) => void;
  kinds: Record<ResourceRelationKind, [string, string]>;
}) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const locale = zh ? 0 : 1;
  const [view, setView] = useState<HoldingProvenance | null>(null);
  const [draft, setDraft] = useState<ProvenanceReviewInput | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [retry, setRetry] = useState(0);
  const [retainingDraft, setRetainingDraft] = useState(false);
  const alive = useRef(false);
  const inFlight = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setView(null);
    setError(null);
    void api.provenance?.(libraryId, fileId, controller.signal).then(next => {
      if (!controller.signal.aborted) setView(next);
    }, caught => { if (!controller.signal.aborted) setError(caught); });
    return () => controller.abort();
  }, [api, libraryId, fileId, generation, retry]);
  useEffect(() => {
    registerGuard(() => {
      if (!draft && !inFlight.current) return true;
      setRetainingDraft(true);
      return false;
    });
    return () => registerGuard(null);
  }, [draft, registerGuard]);
  useEffect(() => {
    if (!draft) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [draft]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || !api.reviewProvenance || inFlight.current || !view?.canManage || draft.sourceId !== view.sourceId) return;
    inFlight.current = true;
    setSaving(true);
    setError(null);
    try {
      const review = await api.reviewProvenance(libraryId, fileId, draft);
      if (!alive.current) return;
      setView(current => current && current.sourceId === review.sourceId ? { ...current, review } : current);
      setDraft(null);
      setRetainingDraft(false);
    } catch (caught) {
      if (alive.current) setError(caught);
    } finally {
      inFlight.current = false;
      if (alive.current) setSaving(false);
    }
  }

  return <section className="resource-provenance" aria-label={zh ? "版本与来源" : "Versions and provenance"} aria-busy={saving}>
    <h4>{zh ? "来源审核" : "Source review"}</h4>
    {error !== null && <p role="alert">{describeError(error, language)}</p>}
    {!view && !error && <p role="status">{zh ? "正在检查版本与来源…" : "Loading versions and provenance…"}</p>}
    {!draft && error !== null && <button type="button" onClick={() => setRetry(value => value + 1)}>{zh ? "重试" : "Retry"}</button>}
    {view && <>
      <p><strong>{STATES[view.review?.confidence ?? "unreviewed"][locale]}</strong>
        {view.review?.reviewedAt && <span className="muted"> · {new Date(view.review.reviewedAt).toLocaleDateString(language)}</span>}</p>
      {view.review?.editionLabel && <p>{view.review.editionLabel}</p>}
      {view.review?.sourceNote && <p className="resource-provenance__note">{view.review.sourceNote}</p>}
      {editable && view.canManage && api.reviewProvenance && !draft && <button type="button" onClick={() => setDraft({
        sourceId: view.sourceId, revision: view.review?.revision ?? 0, confidence: view.review?.confidence ?? "unreviewed",
        editionLabel: view.review?.editionLabel ?? "", sourceNote: view.review?.sourceNote ?? "",
      })}>{zh ? "审核来源" : "Review source"}</button>}
      {view.versionFamily.length > 0 && <><h4>{zh ? "同组版本" : "Version family"}</h4>
        <ul className="resource-relations-list">{view.versionFamily.map(({ holding, relation }) => {
          const upstream = relation.parentFileId === holding.fileId;
          const neighborId = upstream ? relation.childFileId : relation.parentFileId;
          const via = neighborId === fileId ? null : view.versionFamily.find(member => member.holding.fileId === neighborId)?.holding;
          const kind = kinds[relation.kind][locale];
          return <li key={holding.fileId}>
            <span className="resource-relation-kind">{upstream ? (zh ? "上游 · " : "Upstream · ") : ""}{kind}</span>
            <button className="resource-relation-open" type="button" disabled={!!draft || saving} onClick={event => onOpen(holding, event.currentTarget)}>
              <HoldingLabel holding={holding} />
              {via && <small className="resource-provenance__via">{zh ? "经 " : "Via "}<ResearchTitle value={via.displayName} workbench /></small>}
            </button>
          </li>;
        })}</ul></>}
      {view.versionFamilyLimited && <p className="muted">{zh ? "此处显示部分同组版本，可在关联原件中继续查看。" : "Open a related item to browse the remaining links."}</p>}
      {view.exactDuplicates.length > 0 && <><h4>{zh ? "同指纹原件" : "Matching file fingerprints"}</h4>
        <ul className="resource-relations-list">{view.exactDuplicates.map(item => <li key={item.fileId}>
          <button className="resource-relation-open" type="button" disabled={!!draft || saving} onClick={event => onOpen(item, event.currentTarget)}>
            <HoldingLabel holding={item} />
          </button>
        </li>)}</ul></>}
      {view.duplicateLimitReached && <p className="muted">{zh ? "同指纹结果已达显示上限。" : "Fingerprint results reached the display limit."}</p>}
    </>}
    {draft && <form className="resource-relations-form" onSubmit={event => void save(event)}>
      <label>{zh ? "审核状态" : "Review status"}<select value={draft.confidence} disabled={saving}
        onChange={event => setDraft({ ...draft, confidence: event.target.value as ProvenanceConfidence })}>
        {Object.entries(STATES).map(([value, labels]) => <option key={value} value={value}>{labels[locale]}</option>)}
      </select></label>
      <label>{zh ? "版本依据" : "Edition identified"}<input maxLength={240} required={draft.confidence === "verified_edition"} value={draft.editionLabel} disabled={saving}
        onChange={event => setDraft({ ...draft, editionLabel: event.target.value })} /></label>
      <label>{zh ? "馆藏共享审核说明" : "Shared review note"}<textarea maxLength={1000} required={draft.confidence === "verified_edition"} value={draft.sourceNote} disabled={saving}
        onChange={event => setDraft({ ...draft, sourceNote: event.target.value })} /></label>
      {retainingDraft && <p role="status">{zh ? "请先保存或取消审核。" : "Save or cancel the review first."}</p>}
      <div className="resource-relations-actions">
        <button type="submit" disabled={saving || !view || draft.sourceId !== view.sourceId}>{saving ? (zh ? "正在保存…" : "Saving…") : (zh ? "保存审核" : "Save review")}</button>
        <button type="button" disabled={saving} onClick={() => { setDraft(null); setRetainingDraft(false); setRetry(value => value + 1); }}>{zh ? "取消审核" : "Cancel review"}</button>
      </div>
    </form>}
  </section>;
}
