import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { ApiError, type AcademicCloudApi, type LibraryContribution, type LibraryHolding, type LibraryHoldingSort, type LibrarySummary } from "./api.ts";
import { ContributionChecks, ReviewTools } from "./contribution-checks.tsx";
import "./shared-library.css";
import { describeError } from "./i18n.ts";
import { useLanguage } from "./i18n-react.tsx";
import { readViewPreference, writeViewPreference } from "./view-context.ts";

function preferredLibrary(libraries: LibrarySummary[]): LibrarySummary | null {
  return libraries.find((library) => library.isDefault) ?? libraries[0] ?? null;
}

/**
 * The normal Library surface. RF-SHAREDDEFAULT01 makes the default Library
 * the canonical corpus; this component therefore presents holdings directly
 * instead of exposing a second top-level "Shared Library" product chooser.
 * Sorting is server-authoritative with stable keyset pagination; the panel
 * never reorders a locally loaded page.
 */
export function SharedLibraryPanel({
  api,
  accountId,
  revision = 0,
  deviceSearch = false,
  searching = false,
  renderCatalogue,
  onCatalogueChange,
}: {
  api: AcademicCloudApi;
  accountId?: string;
  revision?: number;
  deviceSearch?: boolean;
  searching?: boolean;
  renderCatalogue: (state: {
    library: LibrarySummary | null;
    holdings: LibraryHolding[];
    loading: boolean;
    localOnly: boolean;
    nextCursor: string | null;
    loadingMore: boolean;
    pageError: unknown;
    sort: LibraryHoldingSort;
    onSortChange: (sort: LibraryHoldingSort) => void;
    onLoadMore: () => void;
  }) => ReactNode;
  onCatalogueChange?: (state: { library: LibrarySummary | null; holdings: LibraryHolding[]; ready: boolean }) => void;
}) {
  const { language, t } = useLanguage();
  const [library, setLibrary] = useState<LibrarySummary | null>(null);
  const [holdings, setHoldings] = useState<LibraryHolding[]>([]);
  const [sort, setSort] = useState<LibraryHoldingSort>(() => {
    const saved = readViewPreference(accountId, "sort", "newest");
    return ["newest", "oldest", "title_asc", "title_desc", "size_asc", "size_desc",
      "author_asc", "author_desc", "year_asc", "year_desc", "material_class_asc", "material_class_desc"].includes(saved)
      ? saved as LibraryHoldingSort : "newest";
  });
  useEffect(() => { writeViewPreference(accountId, "sort", sort); }, [accountId, sort]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [pageError, setPageError] = useState<unknown>(null);
  const [contributions, setContributions] = useState<LibraryContribution[]>([]);
  const [contributionsLoading, setContributionsLoading] = useState(false);
  const [contributionsError, setContributionsError] = useState<unknown>(null);
  const [contributionsRevision, setContributionsRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [retryPending, setRetryPending] = useState(false);
  const activeSearch = useRef(searching);
  activeSearch.current = searching;
  const [discoveryError, setDiscoveryError] = useState<unknown>(null);
  const localOnly = deviceSearch && !library && discoveryError instanceof ApiError
    && discoveryError.status === 0 && discoveryError.code === "service_unreachable";
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const catalogueRequestVersion = useRef(0);
  const [successfulCatalogue, setSuccessfulCatalogue] = useState<{ api: AcademicCloudApi; library: LibrarySummary; sort: LibraryHoldingSort; revision: number } | null>(null);
  const shown = useRef<{ library: LibrarySummary; sort: LibraryHoldingSort; count: number } | null>(null);
  shown.current = successfulCatalogue && { library: successfulCatalogue.library, sort: successfulCatalogue.sort, count: holdings.length };
  const catalogueReady = !loading && error === null && successfulCatalogue?.api === api
    && successfulCatalogue.library === library && successfulCatalogue.sort === sort && successfulCatalogue.revision === revision;

  useEffect(() => {
    onCatalogueChange?.({ library, holdings, ready: catalogueReady });
  }, [holdings, library, catalogueReady, onCatalogueChange]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    api.listLibraries(controller.signal).then((items) => {
      if (controller.signal.aborted) return;
      if (attempt && activeSearch.current) {
        setRetryPending(true);
        return;
      }
      setDiscoveryError(null);
      setLibrary(preferredLibrary(items));
    }, (caught) => {
      if (!controller.signal.aborted) setDiscoveryError(caught);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [api, accountId, attempt]);

  useEffect(() => {
    if (retryPending && !searching) {
      setRetryPending(false);
      setAttempt(n => n + 1);
    }
  }, [retryPending, searching]);

  useEffect(() => {
    // Do not replace a live device search, or submit its private query on reconnect.
    if (!localOnly || loading) return;
    const retry = (event: Event) => {
      if (event.type === "online" || (event as CustomEvent).detail === accountId) setRetryPending(true);
    };
    window.addEventListener("online", retry);
    window.addEventListener("ac-workspace-synced", retry);
    return () => {
      window.removeEventListener("online", retry);
      window.removeEventListener("ac-workspace-synced", retry);
    };
  }, [accountId, localOnly, loading]);

  useEffect(() => {
    catalogueRequestVersion.current += 1;
    setLoadingMore(false);
    setPageError(null);
    setNextCursor(null);
    if (!library) {
      setHoldings([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    // A refresh reads as many entries again as are shown, so a long list keeps its place.
    const wanted = shown.current?.library === library && shown.current.sort === sort ? shown.current.count : 0;
    const loadHoldings = async () => {
      if (!api.listLibraryHoldingsSorted) return { holdings: await api.listLibraryHoldings(library.id), nextCursor: null };
      let page = await api.listLibraryHoldingsSorted(library.id, sort, null);
      const rows = [...page.holdings];
      while (!cancelled && page.nextCursor && rows.length < wanted) {
        page = await api.listLibraryHoldingsSorted(library.id, sort, page.nextCursor);
        rows.push(...page.holdings);
      }
      return { holdings: rows, nextCursor: page.nextCursor };
    };
    loadHoldings().then((page) => {
      if (cancelled) return;
      setHoldings(page.holdings);
      setNextCursor(page.nextCursor);
      setSuccessfulCatalogue({ api, library, sort, revision });
    }, (caught) => {
      if (!cancelled) setError(caught);
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
      catalogueRequestVersion.current += 1;
    };
  }, [api, library, revision, sort]);

  useEffect(() => {
    setContributions([]);
    setContributionsError(null);
    if (!library || library.role === "manager") {
      setContributionsLoading(false);
      return;
    }
    let cancelled = false;
    setContributionsLoading(true);
    // Submission history is supplementary: it neither gates Library results
    // nor gets refetched when the researcher only changes catalogue sorting.
    api.listMyLibraryContributions(library.id).then((items) => {
      if (!cancelled) setContributions(items);
    }, (caught) => {
      if (!cancelled) setContributionsError(caught);
    }).finally(() => {
      if (!cancelled) setContributionsLoading(false);
    });
    return () => { cancelled = true; };
  }, [api, library, revision, contributionsRevision]);

  function loadMore() {
    if (!library || !nextCursor || loading || loadingMore) return;
    const requestVersion = catalogueRequestVersion.current;
    setLoadingMore(true);
    setPageError(null);
    const load = api.listLibraryHoldingsSorted
      ? api.listLibraryHoldingsSorted(library.id, sort, nextCursor)
      : Promise.resolve({ holdings: [], nextCursor: null });
    load.then((page) => {
      if (requestVersion !== catalogueRequestVersion.current) return;
      setHoldings((current) => {
        const known = new Set(current.map(item => item.file.id));
        return [...current, ...page.holdings.filter(item => !known.has(item.file.id))];
      });
      setNextCursor(page.nextCursor === nextCursor ? null : page.nextCursor);
    }, (caught) => {
      if (requestVersion !== catalogueRequestVersion.current) return;
      setPageError(caught);
    }).finally(() => {
      if (requestVersion === catalogueRequestVersion.current) setLoadingMore(false);
    });
  }

  async function withdrawContribution(contribution: LibraryContribution) {
    if (!library) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await api.withdrawLibraryContribution(library.id, contribution.id);
      setContributions((current) => current.map((item) => item.id === updated.id ? updated : item));
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="shared-library-panel">
      {localOnly ? <div role="status" className="library-device-notice">
        {language === "zh-CN" ? "暂时连不上共享馆藏，仍可检索本机文献和研究记录。" : "The shared catalogue is offline. You can still search documents and research on this device."}
        {!searching && <button type="button" className="button button--quiet button--small" disabled={loading}
          onClick={() => setAttempt(n => n + 1)}>{language === "zh-CN" ? "重新连接" : "Reconnect"}</button>}
      </div> : discoveryError !== null && <div className="alert alert--error" role="alert">{describeError(discoveryError, language)}{" "}
        <button type="button" disabled={loading} onClick={() => setAttempt(n => n + 1)}>{language === "zh-CN" ? "重试" : "Retry"}</button></div>}
      {error !== null && <div className="alert alert--error" role="alert">{describeError(error, language)} <button type="button" onClick={() => setError(null)}>{t("alert.dismiss")}</button></div>}
      {renderCatalogue({
        library,
        localOnly,
        holdings,
        loading,
        nextCursor,
        loadingMore,
        pageError,
        sort,
        onSortChange: (nextSort) => {
          setSort(nextSort);
          setHoldings([]);
          setNextCursor(null);
        },
        onLoadMore: loadMore,
      })}
      {library && library.role !== "manager" && (contributions.length > 0 || contributionsLoading || contributionsError !== null) && (
        <section className="shared-library-members" aria-labelledby="shared-library-my-contributions-title">
          <details className="library-submissions" open={contributions.length <= 1 || contributionsError !== null}>
            <summary id="shared-library-my-contributions-title">{t("sharedLibrary.myContributions")} · {contributions.length}
              {contributions.some(item => item.state === "submitted") && <span>{language === "zh-CN" ? "审核通过后加入馆藏" : "Added to the library after approval"}</span>}
            </summary>
          {contributionsLoading && <p className="muted" role="status">{t("sharedLibrary.loading")}</p>}
          {contributionsError !== null && <div className="alert alert--error" role="alert">{describeError(contributionsError, language)} <button type="button" onClick={() => setContributionsRevision((value) => value + 1)}>{t("sharedLibrary.retryContributions")}</button></div>}
          <div className="shared-library-member-list">
            {contributions.map((contribution) => (
              <article className="shared-library-member" key={contribution.id}>
                <span><strong>{contribution.file.displayName}</strong><small>
                  {contribution.recordLabel !== contribution.file.displayName && contribution.recordLabel + " · "}
                  {language === "zh-CN" ? { submitted:"待审核", approved:"已通过", rejected:"未通过", withdrawn:"已撤回" }[contribution.state]
                    : { submitted:"Pending review", approved:"Approved", rejected:"Rejected", withdrawn:"Withdrawn" }[contribution.state]}
                </small></span>
                {contribution.state === "submitted" && <button className="button button--small button--danger" type="button" disabled={busy} onClick={() => void withdrawContribution(contribution)}>{t("sharedLibrary.withdraw")}</button>}
              </article>
            ))}
          </div>
          </details>
        </section>
      )}
    </div>
  );
}

/** Owner-only contribution review, embedded in the unified administration dialog. */
export function ContributionReviewPanel({ api, onChanged }: { api: AcademicCloudApi; onChanged: () => void }) {
  const { language, t } = useLanguage();
  const [libraries, setLibraries] = useState<LibrarySummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [contributions, setContributions] = useState<LibraryContribution[]>([]);
  const reviewTools=useContext(ReviewTools);
  const [checked,setChecked]=useState<string>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const selected = useMemo(() => libraries.find((library) => library.id === selectedId) ?? null, [libraries, selectedId]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api.listLibraries().then((items) => {
      if (cancelled) return;
      const manageable = items.filter((library) => library.role === "manager");
      setLibraries(manageable);
      setSelectedId(preferredLibrary(manageable)?.id ?? null);
    }, (caught) => {
      if (!cancelled) setError(caught);
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [api]);

  useEffect(() => {
    if (!selectedId) {
      setContributions([]);
      return;
    }
    let cancelled = false;
    setContributions([]);
    setLoading(true);
    setError(null);
    api.listLibraryContributions(selectedId).then((items) => {
      if (!cancelled) setContributions(items);
    }, (caught) => {
      if (!cancelled) setError(caught);
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [api, selectedId]);

  async function openContribution(contribution: LibraryContribution, disposition: "attachment" | "inline") {
    if (!selectedId) return;
    setBusy(true);
    setError(null);
    try {
      const authorization = await api.createContributionDownload(selectedId, contribution.id, disposition);
      window.open(authorization.url, "_blank", "noopener,noreferrer");
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  }

  async function decideContribution(contribution: LibraryContribution, decision: "approve" | "reject") {
    if (!selectedId) return;
    setBusy(true);
    setError(null);
    try {
      await api.reviewLibraryContribution(selectedId, contribution.id, decision);
      setContributions((current) => current.filter((item) => item.id !== contribution.id));
      onChanged();
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="owner-administration-panel">
      {error !== null && <div className="alert alert--error" role="alert">{describeError(error, language)} <button type="button" onClick={() => setError(null)}>{t("alert.dismiss")}</button></div>}
      {libraries.length > 1 && (
        <div className="owner-library-selector" aria-label={t("sharedLibrary.listAria")}>
          {libraries.map((library) => (
            <button key={library.id} type="button" className={library.id === selectedId ? "button button--small" : "button button--small button--quiet"} disabled={busy} onClick={() => setSelectedId(library.id)}>{library.name}</button>
          ))}
        </div>
      )}
      {loading ? <p role="status">{t("sharedLibrary.loading")}</p> : !selected ? (
        <p className="shared-library-empty">{t("sharedLibrary.empty")}</p>
      ) : contributions.length === 0 ? (
        <p className="shared-library-empty">{t("sharedLibrary.noContributions")}</p>
      ) : (
        <div className="shared-library-member-list">
          {contributions.map((contribution) => (
            <div key={contribution.id}>
            <article className="shared-library-member">
              <span><strong>{contribution.file.displayName}</strong><small>{contribution.recordLabel} · {t("sharedLibrary.submitter", { name: contribution.submitterLoginName ?? "—" })}</small></span>
              <div className="shared-library-actions">
                <button className="button button--small button--quiet" type="button" disabled={busy} onClick={() => void openContribution(contribution, "inline")}>{t("menu.preview")}</button>
                <button className="button button--small button--quiet" type="button" disabled={busy} onClick={() => void openContribution(contribution, "attachment")}>{t("menu.download")}</button>
                {api.contributionEvidence && <button className="button button--small button--quiet" type="button" disabled={busy} aria-expanded={checked===contribution.id} onClick={()=>setChecked(checked===contribution.id ? undefined : contribution.id)}>{language==="zh-CN" ? "查重与核验" : "Check submission"}</button>}
                <button className="button button--small" type="button" disabled={busy} onClick={() => void decideContribution(contribution, "approve")}>{t("sharedLibrary.approve")}</button>
                <button className="button button--small button--danger" type="button" disabled={busy} onClick={() => void decideContribution(contribution, "reject")}>{t("sharedLibrary.reject")}</button>
              </div>
            </article>
            {checked===contribution.id && <ContributionChecks item={contribution} api={api} zh={language==="zh-CN"}/>}
            </div>
          ))}
        </div>
      )}
      {reviewTools?.host && <div ref={reviewTools.host}/>}
    </div>
  );
}
