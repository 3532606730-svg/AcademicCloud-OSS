import { isImeKey } from "./ime-key.ts";
import { MATERIAL_CLASSES } from "../../backend/src/bibliography/bibliography.ts";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";

import type {
  AcademicCloudApi,
  ContributorRole,
  EditionType,
  LibraryHolding,
  LibraryHoldingSort,
  LibrarySearchFilters,
  LibrarySearchSort,
  LibrarySearchResult,
  LibrarySummary,
  MaterialClass,
} from "./api.ts";
import { composeLibraryDisplayTitle, libraryMaterialKey } from "./library-display-title.ts";
import { AssistantButton } from "./assistant-button.tsx";
import { useAssistantBroker, usePublishAssistantContext } from "./assistant-context.tsx";
import { describeError, type Language, type MessageKey } from "./i18n.ts";
import type { Translator } from "./i18n-react.tsx";
import { readViewPreference, writeViewPreference } from "./view-context.ts";
import { CloseIcon, SearchIcon } from "./icons.tsx";
import { useModalDialog } from "./use-modal-dialog.ts";
import "./library-search.css";
import { HybridSearchMatches, kindNames, researchKinds, type GlobalSearchDestinations, type SearchMode } from "./global-search-dialog.tsx";
import type { GlobalHybridSearchInput, GlobalSearchEntityKind } from "./v1-workstation-api.ts";
import { ExternalSourceResults } from "./external-source-results.tsx";
import { federatedDefaults, isCjkQuery } from "../../backend/src/research-sources/federated-defaults.ts";
import type { DatabaseChoice, GlobalDatabaseCatalogEntry, ResearchSourcesApi } from "./research-sources-api.ts";
import { canSearchLibraryText, LibraryTextResults, type TextPageTarget } from "./library-text-results.tsx";
import type { SavedLibraryView } from "./saved-library-views-api.ts";
import { SavedLibraryViewsDialog } from "./saved-library-views-dialog.tsx";
import { useNetworkStatus } from "./use-network-status.ts";
import type { ResourceTag, WorkspaceApi } from "./workspace-api.ts";

const SEARCH_DEBOUNCE_MS = 280;
const EMPTY_HOLDINGS: LibraryHolding[] = [];

export interface LibrarySearchRequest {
  query?: string;
  personalTag?: Pick<ResourceTag, "id" | "name">;
}

export interface LibrarySearchState {
  identity: string;
  active: boolean;
  holdings: LibraryHolding[];
  ready: boolean;
}

const SORT_OPTIONS: ReadonlyArray<{ value: LibraryHoldingSort; key: MessageKey }> = [
  { value: "newest", key: "library.sortNewest" },
  { value: "oldest", key: "library.sortOldest" },
  { value: "title_asc", key: "library.sortTitleAsc" },
  { value: "title_desc", key: "library.sortTitleDesc" },
  { value: "author_asc", key: "library.sortAuthorAsc" },
  { value: "author_desc", key: "library.sortAuthorDesc" },
  { value: "year_asc", key: "library.sortYearAsc" },
  { value: "year_desc", key: "library.sortYearDesc" },
  { value: "material_class_asc", key: "library.sortMaterialClassAsc" },
  { value: "material_class_desc", key: "library.sortMaterialClassDesc" },
  { value: "size_asc", key: "library.sortSizeAsc" },
  { value: "size_desc", key: "library.sortSizeDesc" },
];


const EDITION_OPTIONS: readonly EditionType[] = [
  "critical_edition", "annotated_edition", "collated_edition", "punctuated_edition",
  "translated_edition", "facsimile", "engraved", "recut", "other",
];

const EDITORIAL_ROLE_OPTIONS: readonly ContributorRole[] = [
  "editor", "compiler", "translator", "annotator", "collator", "punctuator",
  "commentator", "reviser", "selector", "organizer",
];

function materialClassKey(value: MaterialClass): MessageKey {
  return `materialClass.${value}` as MessageKey;
}

function editionTypeKey(value: EditionType): MessageKey {
  return `editionType.${value}` as MessageKey;
}

function contributorRoleKey(value: ContributorRole): MessageKey {
  return `contributorRole.${value}` as MessageKey;
}

export function librarySearchResultToHolding(result: LibrarySearchResult): LibraryHolding | null {
  if (!result.holding) return null;
  return result.holding.materialType || !result.materialType ? result.holding : { ...result.holding, materialType: result.materialType };
}

function secondaryLine(result: LibrarySearchResult, t: Translator): string | null {
  const parts: string[] = [];
  if (result.date) parts.push(result.date);
  if (result.publisher) parts.push(result.publisher);
  const typeKey = libraryMaterialKey(result.materialClass, result.materialType ?? result.holding?.materialType);
  if (typeKey) parts.push(t(typeKey));
  return parts.join(" · ") || null;
}

function textFilter(value: string): string | undefined {
  return value.trim() || undefined;
}

const READING_FILTERS = {
  queued: { zh: "待读", en: "To read" },
  reading: { zh: "阅读中", en: "Reading" },
  finished: { zh: "已读完", en: "Finished" },
} as const;
interface PersonalFilters {
  favoriteOnly: boolean;
  personalTagId: string;
  readingStatus: keyof typeof READING_FILTERS | "";
}
const EMPTY_PERSONAL: PersonalFilters = { favoriteOnly: false, personalTagId: "", readingStatus: "" };

type ResultScope = "all" | "external" | GlobalSearchEntityKind;
interface AdvancedFilters extends PersonalFilters {
  scope: ResultScope;
  database: string;
  mode: SearchMode;
  contributor: string;
  publisher: string;
  filterLanguage: string;
  year: string;
  editionType: EditionType | "";
  dynasty: string;
  reignTitle: string;
  editorialRole: ContributorRole | "";
  series: string;
  volume: string;
}

const EMPTY_ADVANCED: AdvancedFilters = { scope: "all", database: "", mode: "hybrid", contributor: "", publisher: "", filterLanguage: "", year: "", editionType: "", dynasty: "", reignTitle: "", editorialRole: "", series: "", volume: "", ...EMPTY_PERSONAL };

function AdvancedFilterDialog({ value, language, t, returnFocus, personal, loadTags, unified, localOnly, external, databasePicker, onClose, onApply }: {
  value: AdvancedFilters;
  language: Language;
  t: Translator;
  returnFocus: HTMLElement | null;
  personal: boolean;
  unified: boolean;
  localOnly: boolean;
  external: boolean;
  databasePicker: (key: string, select: (key: string) => void) => { ready: boolean; content: ReactNode } | undefined;
  loadTags?: WorkspaceApi["tags"];
  onClose: () => void;
  onApply: (value: AdvancedFilters, tag?: ResourceTag) => void;
}) {
  const [draft, setDraft] = useState(value);
  const [tags, setTags] = useState<ResourceTag[]>([]);
  const [tagError, setTagError] = useState<unknown>(null);
  const online = useNetworkStatus();
  const composing = useRef(false);
  const titleId = useId();
  const dialog = useModalDialog(() => { if (!composing.current) onClose(); }, false, returnFocus);
  const assistant = useAssistantBroker();
  const zh = language === "zh-CN";
  const update = <K extends keyof AdvancedFilters>(key: K, next: AdvancedFilters[K]) => setDraft((current) => ({ ...current, [key]: next }));
  const databaseNotice = draft.scope === "external" ? databasePicker(draft.database, key => update("database", key)) : undefined;
  useEffect(() => { dialog.current?.querySelector<HTMLInputElement>("input")?.focus(); }, [dialog]);
  useEffect(() => {
    if (!personal || !loadTags || !online) return;
    setTagError(null);
    setTags([]);
    const controller = new AbortController();
    void loadTags(controller.signal).then(items => {
      if (!controller.signal.aborted) setTags(items.filter(tag => tag.archivedAt === null));
    }, caught => { if (!controller.signal.aborted) setTagError(caught); });
    return () => controller.abort();
  }, [personal, loadTags, online]);
  return <dialog ref={dialog} className="assistant-dialog library-filter-modal" data-assistant={assistant?.presentation}
    aria-modal="true" aria-labelledby={titleId}>
    <div className="assistant-dialog-body library-search-filter-dialog"
    onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
    onKeyDown={(event) => {
      if (event.key === "Escape" && !isImeKey(event.nativeEvent) && !composing.current) {
        event.preventDefault(); event.stopPropagation(); onClose();
      }
    }}>
    <form onSubmit={(event) => { event.preventDefault(); if (!composing.current) onApply(draft, tags.find(tag => tag.id === draft.personalTagId)); }}>
      <header className="library-search-filter-header"><h2 id={titleId}>{t("librarySearch.advanced")}</h2>
        <AssistantButton zh={zh} className="button button--quiet"/>
        <button type="button" className="library-search-filter-close" aria-label={t("preview.close")} onClick={onClose}><CloseIcon size={18} /></button>
      </header>
      <div className="library-search-filter-grid">
        {unified && <><label>{zh ? "检索范围" : "Search in"}<select value={draft.scope} onChange={event => update("scope", event.target.value as ResultScope)}>
          <option value="all">{zh ? "全部资料与研究记录" : "All materials and research"}</option>
          {Object.entries(kindNames).map(([kind, names]) => <option key={kind} value={kind}>{names[zh ? 0 : 1]}</option>)}
          {external && <option value="external">{zh ? "学术数据库" : "Academic databases"}</option>}
        </select></label>
        {draft.scope === "external" && databaseNotice?.content}
        {draft.scope !== "external" && <label>{zh ? "匹配方式" : "Matching"}<select value={draft.mode} onChange={event => update("mode", event.target.value as SearchMode)}>
          <option value="hybrid">{zh ? "相关性与繁简异体" : "Relevance and variant spellings"}</option><option value="exact">{zh ? "精确匹配" : "Exact wording"}</option>
        </select></label>}</>}
        {!localOnly && (!unified || draft.scope === "all" || draft.scope === "library_holding") && <><label>{t("librarySearch.contributor")}<input value={draft.contributor} maxLength={128} onChange={(event) => update("contributor", event.target.value)} /></label>
        <label>{t("librarySearch.publisher")}<input value={draft.publisher} maxLength={128} onChange={(event) => update("publisher", event.target.value)} /></label>
        <label>{t("librarySearch.language")}<input value={draft.filterLanguage} maxLength={128} onChange={(event) => update("filterLanguage", event.target.value)} /></label>
        <label>{t("librarySearch.year")}<input value={draft.year} maxLength={128} inputMode="numeric" onChange={(event) => update("year", event.target.value)} /></label>
        <label>{t("librarySearch.editionType")}<select value={draft.editionType} onChange={(event) => update("editionType", event.target.value as EditionType | "")}><option value="">{t("librarySearch.any")}</option>{EDITION_OPTIONS.map((next) => <option key={next} value={next}>{t(editionTypeKey(next))}</option>)}</select></label>
        <label>{t("librarySearch.dynasty")}<input value={draft.dynasty} maxLength={128} onChange={(event) => update("dynasty", event.target.value)} /></label>
        <label>{t("librarySearch.reignTitle")}<input value={draft.reignTitle} maxLength={128} onChange={(event) => update("reignTitle", event.target.value)} /></label>
        <label>{t("librarySearch.editorialRole")}<select value={draft.editorialRole} onChange={(event) => update("editorialRole", event.target.value as ContributorRole | "")}><option value="">{t("librarySearch.any")}</option>{EDITORIAL_ROLE_OPTIONS.map((next) => <option key={next} value={next}>{t(contributorRoleKey(next))}</option>)}</select></label>
        <label>{t("librarySearch.series")}<input value={draft.series} maxLength={128} onChange={(event) => update("series", event.target.value)} /></label>
        <label>{t("librarySearch.volume")}<input value={draft.volume} maxLength={128} onChange={(event) => update("volume", event.target.value)} /></label>
        {personal && <>
          <label><span id={`${titleId}-favorites`}>{zh ? "收藏范围" : "Favorites"}</span>
            <select aria-labelledby={`${titleId}-favorites`} value={draft.favoriteOnly ? "only" : ""} onChange={event => update("favoriteOnly", event.target.value === "only")}>
              <option value="">{t("librarySearch.any")}</option><option value="only">{zh ? "仅收藏" : "Favorites only"}</option>
            </select>
          </label>
          {(loadTags || draft.personalTagId) && <label><span id={`${titleId}-tags`}>{zh ? "私人标签" : "Private tag"}</span>
            <select aria-labelledby={`${titleId}-tags`} disabled={!online} value={draft.personalTagId} onChange={event => update("personalTagId", event.target.value)}>
              <option value="">{t("librarySearch.any")}</option>
              {draft.personalTagId && !tags.some(tag => tag.id === draft.personalTagId) &&
                <option value={draft.personalTagId}>{zh ? "保留当前标签" : "Keep current tag"}</option>}
              {tags.map(tag => <option key={tag.id} value={tag.id}>{tag.name}</option>)}
            </select>
            {!online ? <small role="status">{zh ? "联网后可按私人标签筛选。" : "Reconnect to filter by private tag."}</small>
              : tagError !== null && <small role="alert">{describeError(tagError, language)}</small>}
          </label>}
          <label><span id={`${titleId}-reading`}>{zh ? "阅读状态" : "Reading status"}</span>
            <select aria-labelledby={`${titleId}-reading`} value={draft.readingStatus} onChange={event => update("readingStatus", event.target.value as PersonalFilters["readingStatus"])}>
              <option value="">{t("librarySearch.any")}</option>
              {Object.entries(READING_FILTERS).map(([key, label]) => <option key={key} value={key}>{zh ? label.zh : label.en}</option>)}
            </select>
          </label>
        </>}</>}
      </div>
      <footer className="library-search-filter-actions">
        <button type="button" className="library-search-filter-reset" onClick={() => setDraft({ ...EMPTY_ADVANCED })}>{zh ? "重置条件" : "Reset conditions"}</button>
        <button type="button" className="button button--quiet" onClick={onClose}>{zh ? "取消" : "Cancel"}</button>
        <button type="submit" className="button button--primary" disabled={(!online && !!draft.personalTagId) || (draft.scope === "external" && databaseNotice?.ready === false)}>
          {draft.scope === "external" && databaseNotice ? (zh ? "检索学术数据库" : "Search academic databases") : (zh ? "应用筛选" : "Apply filters")}</button>
      </footer>
    </form>
    </div>
    {assistant?.available && <div ref={assistant.setDialogHost}/>}
  </dialog>;
}

export function LibrarySearchField({
  api,
  accountId,
  library,
  localOnly = false,
  language,
  t,
  onOpenResult,
  onOpenTextPage,
  searchRequest, searchDestinations, hasSelectedHoldings, onSearchRequestHandled,
  onActiveChange,
  onStateChange,
  renderResults,
  revision = 0,
  sort,
  onSortChange,
}: {
  api: AcademicCloudApi;
  accountId?: string;
  library: LibrarySummary | null;
  localOnly?: boolean;
  language: Language;
  t: Translator;
  onOpenResult: (result: LibrarySearchResult) => void;
  /** Opens the Reader at a full-text hit; without it the 正文 section is not shown. */
  onOpenTextPage?: (target: TextPageTarget, trigger: HTMLElement) => void;
  searchRequest?: LibrarySearchRequest;
  searchDestinations?: GlobalSearchDestinations;
  hasSelectedHoldings?: boolean;
  onSearchRequestHandled?: () => void;
  onActiveChange?: (active: boolean) => void;
  onStateChange?: (state: LibrarySearchState) => void;
  renderResults?: (results: LibrarySearchResult[], controls: { sort: LibrarySearchSort; onSortChange: (sort: LibrarySearchSort) => void }) => ReactNode;
  revision?: number;
  sort?: LibraryHoldingSort;
  onSortChange?: (sort: LibraryHoldingSort) => void;
}) {
  const unified = !!searchDestinations && typeof api.v1Workstation?.globalSearch === "function";
  const [saved] = useState(() => {
    const input = localOnly ? {} : readViewPreference<unknown>(accountId, `search:${library?.id}`, {});
    const values: Record<string, string> = {};
    if (input && typeof input === "object") for (const [key, value] of Object.entries(input)) {
      if (typeof value === "string" && value.length <= (key === "query" ? unified ? 300 : 100 : 128)) values[key] = value;
    }
    return values;
  });
  const [query, setQuery] = useState(saved.query ?? "");
  const [committedQuery, setCommittedQuery] = useState(saved.query ?? "");
  const [scope, setScope] = useState<ResultScope>(unified && Object.hasOwn(kindNames, saved.scope ?? "") ? saved.scope as ResultScope : "all");
  const [mode, setMode] = useState<SearchMode>(unified && saved.mode === "exact" ? "exact" : "hybrid");
  const [externalSession, setExternalSession] = useState(0);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [submitted, setSubmitted] = useState<{ query: string; keys: string[]; api: ResearchSourcesApi; accountId: string | undefined }>();
  const [catalog, setCatalog] = useState<{ api: ResearchSourcesApi; entries: GlobalDatabaseCatalogEntry[]; choices: DatabaseChoice[] }>();
  const [database, setDatabase] = useState("");
  const [viewsOpen, setViewsOpen] = useState(false);
  const [selectedView, setSelectedView] = useState<SavedLibraryView | null>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const filterTrigger = useRef<HTMLButtonElement>(null);
  const viewsTrigger = useRef<HTMLButtonElement>(null);
  const composing = useRef(false);
  const searchInputId = useId();
  const [searchSort, setSearchSort] = useState<LibrarySearchSort>(() =>
    SORT_OPTIONS.some((option) => option.value === saved.searchSort) ? saved.searchSort as LibraryHoldingSort : "relevance");
  const [materialClass, setMaterialClass] = useState<MaterialClass | "">(MATERIAL_CLASSES.includes(saved.materialClass as MaterialClass) ? saved.materialClass as MaterialClass : "");
  const [contributor, setContributor] = useState(saved.contributor ?? "");
  const [filterLanguage, setFilterLanguage] = useState(saved.filterLanguage ?? "");
  const [publisher, setPublisher] = useState(saved.publisher ?? "");
  const [year, setYear] = useState(saved.year ?? "");
  const [editionType, setEditionType] = useState<EditionType | "">(EDITION_OPTIONS.includes(saved.editionType as EditionType) ? saved.editionType as EditionType : "");
  const [dynasty, setDynasty] = useState(saved.dynasty ?? "");
  const [reignTitle, setReignTitle] = useState(saved.reignTitle ?? "");
  const [editorialRole, setEditorialRole] = useState<ContributorRole | "">(EDITORIAL_ROLE_OPTIONS.includes(saved.editorialRole as ContributorRole) ? saved.editorialRole as ContributorRole : "");
  const [series, setSeries] = useState(saved.series ?? "");
  const [volume, setVolume] = useState(saved.volume ?? "");
  const [selectedTag, setSelectedTag] = useState<LibrarySearchRequest["personalTag"]>();
  const [personalFilters, setPersonalFilters] = useState<PersonalFilters>(() => ({
    favoriteOnly: saved.favoriteOnly === "true",
    personalTagId: saved.personalTagId && /^[A-Za-z0-9_-]{1,128}$/u.test(saved.personalTagId) ? saved.personalTagId : "",
    readingStatus: saved.readingStatus && Object.hasOwn(READING_FILTERS, saved.readingStatus) ? saved.readingStatus as keyof typeof READING_FILTERS : "",
  }));
  const tagId = personalFilters.personalTagId;
  const online = useNetworkStatus();
  const loadTags = api.workspace?.tags;
  useEffect(() => {
    if (!online || !tagId || selectedTag?.id === tagId || !loadTags) return;
    const controller = new AbortController();
    void loadTags(controller.signal).then(tags => {
      const tag = tags.find(item => item.id === tagId && !item.archivedAt);
      if (!controller.signal.aborted && tag) setSelectedTag({ id: tag.id, name: tag.name });
    }).catch(() => {});
    return () => controller.abort();
  }, [tagId, selectedTag?.id, loadTags, accountId, online]);

  useEffect(() => {
    if (localOnly) return;
    writeViewPreference(accountId, `search:${library?.id}`, { query: committedQuery, scope, mode, materialClass, contributor, filterLanguage,
      publisher, year, editionType, dynasty, reignTitle, editorialRole, series, volume, searchSort,
      ...personalFilters, favoriteOnly: personalFilters.favoriteOnly ? "true" : "" });
  }, [accountId, library?.id, localOnly, committedQuery, scope, mode, materialClass, contributor, filterLanguage, publisher, year, editionType, dynasty, reignTitle, editorialRole, series, volume, searchSort, personalFilters]);
  const [status, setStatus] = useState<"idle" | "loading" | "success" | "error">("idle");
  const [results, setResults] = useState<LibrarySearchResult[]>([]);
  const [resultRequestKey, setResultRequestKey] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<unknown>(null);

  const catalogueFilters = useMemo(() => ({
    ...(materialClass ? { materialClass } : {}),
    ...(textFilter(contributor) ? { contributor: textFilter(contributor)! } : {}),
    ...(textFilter(filterLanguage) ? { language: textFilter(filterLanguage)! } : {}),
    ...(textFilter(publisher) ? { publisher: textFilter(publisher)! } : {}),
    ...(textFilter(year) ? { year: textFilter(year)! } : {}),
    ...(editionType ? { editionType } : {}),
    ...(textFilter(dynasty) ? { dynasty: textFilter(dynasty)! } : {}),
    ...(textFilter(reignTitle) ? { reignTitle: textFilter(reignTitle)! } : {}),
    ...(editorialRole ? { editorialRole } : {}),
    ...(textFilter(series) ? { series: textFilter(series)! } : {}),
    ...(textFilter(volume) ? { volume: textFilter(volume)! } : {}),
  }), [materialClass, contributor, filterLanguage, publisher, year, editionType, dynasty, reignTitle, editorialRole, series, volume]);
  const filters = useMemo<LibrarySearchFilters>(() => ({
    ...catalogueFilters,
    ...(personalFilters.favoriteOnly ? { favoriteOnly: true } : {}),
    ...(personalFilters.personalTagId ? { personalTagId: personalFilters.personalTagId } : {}),
    ...(personalFilters.readingStatus ? { readingStatus: personalFilters.readingStatus } : {}),
  }), [catalogueFilters, personalFilters]);
  const trimmedQuery = committedQuery.trim();
  const databaseApi = unified && api.researchSources?.catalog && api.researchSources.federatedSearch ? api.researchSources : undefined;
  const previewApi = filtersOpen || scope === "external" ? databaseApi : undefined;
  useEffect(() => {
    if (!previewApi || catalog?.api === previewApi) return;
    const controller = new AbortController();
    // The query stays local until the user submits the named destinations.
    void previewApi.catalog!({ federated: true }, controller.signal).then(({ catalog: entries, choices = entries }) => {
      if (!controller.signal.aborted) setCatalog({ api: previewApi, entries, choices });
    }, () => { if (!controller.signal.aborted) setCatalog({ api: previewApi, entries: [], choices: [] }); });
    return () => controller.abort();
  }, [previewApi, catalog]);
  const zh = language === "zh-CN";
  const preview = catalog?.api === previewApi ? catalog : undefined;
  function databaseTargets(key: string) {
    if (!preview) return null;
    return key ? preview.choices.filter(entry => entry.key === key)
      : federatedDefaults(preview.entries, isCjkQuery(trimmedQuery));
  }
  function databasePicker(key: string, select: (key: string) => void) {
    if (!databaseApi || !trimmedQuery) return undefined;
    const targets = databaseTargets(key);
    const label = (entry: DatabaseChoice) => zh ? entry.nativeName || entry.name : entry.name;
    return { ready: !!targets?.length, content: <>
      {!!preview?.choices.length && <label className="library-database-choice">{zh ? "数据库" : "Database"}
        <select value={key} onChange={event => select(event.target.value)}>
          <option value="">{zh ? "自动选择" : "Automatic"}</option>
          {preview.choices.map(entry => <option key={entry.key} value={entry.key}>{label(entry)}</option>)}
        </select>
      </label>}
      {(!key || !targets?.length) && <span className="library-database-targets">{targets === null ? (zh ? "正在读取可用数据库…" : "Loading available databases…")
        : targets.length ? (zh ? "仅将检索词发送至 " : "Send only the search terms to ") + targets.map(label).join(zh ? "、" : ", ")
          : <>{zh ? "无法读取可用数据库。" : "Could not load available databases."} <button type="button"
            onClick={() => setCatalog(undefined)}>{zh ? "重试" : "Retry"}</button></>}</span>}
    </> };
  }
  const databaseNotice = scope === "external" && !filtersOpen ? databasePicker(database, key => {
    setSubmitted(undefined);
    setDatabase(key);
  }) : undefined;
  const currentSubmission = submitted && submitted.query === trimmedQuery && submitted.api === databaseApi && submitted.accountId === accountId ? submitted : undefined;
  function searchDatabases(key: string) {
    const targets = databaseTargets(key);
    if (!databaseApi || !targets?.length || !trimmedQuery) return;
    setSubmitted({ api: databaseApi, accountId, query: trimmedQuery, keys: targets.map(entry => entry.key) });
  }
  const catalogue = !localOnly && (!unified || (scope === "all" || scope === "library_holding") && trimmedQuery.length <= 100);
  const personalSearch = catalogue && !!(filters.favoriteOnly || filters.personalTagId || filters.readingStatus);
  const filterIdentity = JSON.stringify(filters);
  const hasFilters = catalogue && Object.keys(filters).length > 0;
  const active = committedQuery.trim().length > 0 || hasFilters;
  // Browsing order is independent from ranked search. An explicit choice in
  // search applies to that query and its pages without reordering the Library.
  const requestedSort = searchSort === "relevance" ? undefined : searchSort;
  const libraryId = library?.id;
  const selectedFilters = selectedView?.definition.filters;
  const savedView = catalogue && mode === "hybrid" && selectedView && selectedView.libraryId === libraryId && selectedFilters &&
    trimmedQuery === selectedView.definition.query && searchSort === selectedView.definition.sort &&
    Object.keys(selectedFilters).length === Object.keys(filters).length &&
    Object.entries(selectedFilters).every(([key, value]) => filters[key as keyof LibrarySearchFilters] === value)
    ? selectedView : null;
  useEffect(() => { if (selectedView && !savedView) setSelectedView(null); }, [selectedView, savedView]);
  const supplemental = !savedView && !personalSearch && (!unified || !hasFilters);
  const nativePages = !!(api.documentText && libraryId && onOpenTextPage && trimmedQuery.length <= 300 && canSearchLibraryText(trimmedQuery));
  const defaultSearch = scope === "all" && mode === "hybrid";
  const hybridInput = useMemo<GlobalHybridSearchInput | null>(() => {
    if (!unified || !supplemental || !trimmedQuery || trimmedQuery.length > 300 || scope === "external") return null;
    if (scope === "library_holding" && catalogue || scope === "library_page" && nativePages) return null;
    const kinds: GlobalSearchEntityKind[] = scope !== "all" ? [scope] : [
      ...(!catalogue ? ["library_holding" as const] : []), ...(!nativePages ? ["library_page" as const] : []), ...researchKinds,
    ];
    return { query: trimmedQuery, mode, kinds, limit: 40, ...(libraryId && scope.startsWith("library_") ? { libraryId } : {}) };
  }, [unified, supplemental, trimmedQuery, scope, catalogue, nativePages, mode, libraryId, revision]);
  // A plain All search spans the catalogue, pages and research records.
  // Explicit catalogue choices retain their selection and pagination context.
  const workspaceSearch = !!hybridInput && (!catalogue || (scope==="all" && !hasSelectedHoldings && !requestedSort));
  const identity = JSON.stringify([libraryId ?? null, trimmedQuery, catalogue ? filters : {}, searchSort,
    ...(!defaultSearch ? [scope, mode] : []),
    ...(savedView ? [savedView.id, savedView.revision] : [])]);
  const requestKey = JSON.stringify([identity, revision]);
  const currentRequestKeyRef = useRef(requestKey);
  currentRequestKeyRef.current = requestKey;
  // A query can change before the fetching effect runs. Never render or report
  // results from that previous request under the new selection identity.
  const visibleStatus = !libraryId || !active || !catalogue ? "idle"
    : resultRequestKey !== requestKey ? "loading" : status;
  const ready = visibleStatus === "success";
  usePublishAssistantContext({ module: "library", libraryId: libraryId ?? null,
    search: { query: trimmedQuery, filters: {
      ...Object.fromEntries(Object.entries(catalogueFilters).map(([field, value]) => [field, [value]])),
      ...(requestedSort ? { sort: [requestedSort] } : {}),
      ...(mode === "exact" && { mode: [mode] }),
    } },
  }, 1, ready && !personalSearch && !workspaceSearch);
  const holdings = useMemo(() => visibleStatus === "success"
    ? results.map(librarySearchResultToHolding).filter((holding) => holding !== null)
    : EMPTY_HOLDINGS, [visibleStatus, results]);

  const abortRef = useRef<AbortController | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestIdRef = useRef(0);
  const onActiveChangeRef = useRef(onActiveChange);
  onActiveChangeRef.current = onActiveChange;
  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;
  const identityRef = useRef(identity);
  identityRef.current = identity;

  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.defaultPrevented || isImeKey(event) || composing.current
        || event.ctrlKey || event.metaKey || event.altKey || filtersOpen || (!libraryId && !unified)) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox']")
        || document.querySelector("dialog[open]") || fieldRef.current?.closest("[hidden], [inert]")) return;
      event.preventDefault(); searchRef.current?.focus();
    };
    document.addEventListener("keydown", focusSearch);
    return () => document.removeEventListener("keydown", focusSearch);
  }, [filtersOpen, libraryId, unified]);

  useEffect(() => { onActiveChangeRef.current?.(active); }, [active]);
  useEffect(() => {
    onStateChangeRef.current?.({ identity, active, holdings, ready });
  }, [identity, active, holdings, ready]);

  useEffect(() => () => {
    onActiveChangeRef.current?.(false);
    onStateChangeRef.current?.({ identity: identityRef.current, active: false, holdings: EMPTY_HOLDINGS, ready: false });
    abortRef.current?.abort();
    loadMoreAbortRef.current?.abort();
    if (debounceRef.current) clearTimeout(debounceRef.current);
  }, []);

  function cataloguePage(id: string, signal: AbortSignal, cursor?: string) {
    if (savedView && api.savedLibraryViews) return api.savedLibraryViews.results(savedView, signal, cursor);
    if (mode === "exact") return api.searchLibraryHoldings(id, trimmedQuery, signal, cursor, undefined, hasFilters ? filters : undefined, requestedSort, mode);
    if (requestedSort) return api.searchLibraryHoldings(id, trimmedQuery, signal, cursor, undefined, hasFilters ? filters : undefined, requestedSort);
    if (hasFilters) return api.searchLibraryHoldings(id, trimmedQuery, signal, cursor, undefined, filters);
    return cursor ? api.searchLibraryHoldings(id, trimmedQuery, signal, cursor) : api.searchLibraryHoldings(id, trimmedQuery, signal);
  }

  useEffect(() => {
    if (!libraryId || !active || !catalogue) {
      abortRef.current?.abort();
      abortRef.current = null;
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
      if (debounceRef.current) clearTimeout(debounceRef.current);
      requestIdRef.current += 1;
      setStatus("idle");
      setResults([]);
      setError(null);
      setNextCursor(null);
      setLoadingMore(false);
      setLoadMoreError(null);
      return;
    }

    setStatus("loading");
    setResultRequestKey(requestKey);
    setResults([]);
    setError(null);
    setNextCursor(null);
    setLoadingMore(false);
    setLoadMoreError(null);
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;

    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const request = cataloguePage(libraryId, controller.signal);
      request.then((page) => {
        if (requestIdRef.current !== requestId || currentRequestKeyRef.current !== requestKey || controller.signal.aborted) return;
        setResults(page.results);
        setNextCursor(page.nextCursor);
        setStatus("success");
      }, (caught: unknown) => {
        if (requestIdRef.current !== requestId || currentRequestKeyRef.current !== requestKey || controller.signal.aborted) return;
        setError(caught);
        setStatus("error");
      });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      abortRef.current?.abort();
      loadMoreAbortRef.current?.abort();
    };
  }, [active, api, filterIdentity, hasFilters, catalogue, libraryId, trimmedQuery, requestedSort, requestKey, savedView]);

  function loadMore() {
    if (!libraryId || visibleStatus !== "success" || !nextCursor || loadingMore || loadMoreAbortRef.current) return;
    const requestId = requestIdRef.current;
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    setLoadingMore(true);
    setLoadMoreError(null);
    const request = cataloguePage(libraryId, controller.signal, nextCursor);
    request.then((page) => {
      if (requestIdRef.current !== requestId || currentRequestKeyRef.current !== requestKey || controller.signal.aborted) return;
      setResults((current) => {
        const seen = new Set(current.map((item) => item.fileId));
        return [...current, ...page.results.filter((item) => !seen.has(item.fileId))];
      });
      setNextCursor(page.nextCursor);
    }, (caught: unknown) => {
      if (requestIdRef.current !== requestId || currentRequestKeyRef.current !== requestKey || controller.signal.aborted) return;
      setLoadMoreError(caught);
    }).finally(() => {
      if (loadMoreAbortRef.current === controller) loadMoreAbortRef.current = null;
      if (requestIdRef.current === requestId && currentRequestKeyRef.current === requestKey && !controller.signal.aborted) setLoadingMore(false);
    });
  }

  function clearFilters(): void {
    setSubmitted(undefined);
    setDatabase("");
    setScope("all"); setMode("hybrid");
    setMaterialClass("");
    setContributor("");
    setFilterLanguage("");
    setPublisher("");
    setYear("");
    setEditionType("");
    setDynasty("");
    setReignTitle("");
    setEditorialRole("");
    setSeries("");
    setVolume("");
    setPersonalFilters(EMPTY_PERSONAL);
  }

  function clearSearch(): void {
    setQuery("");
    setCommittedQuery("");
    clearFilters();
  }

  function applyAdvanced(value: AdvancedFilters, tag?: ResourceTag): void {
    if (value.scope === "external" && trimmedQuery) {
      if (!databaseTargets(value.database)?.length) return;
      searchDatabases(value.database);
    } else setSubmitted(undefined);
    setDatabase(value.database);
    if (tag) setSelectedTag({ id: tag.id, name: tag.name });
    setScope(value.scope); setMode(value.scope === "external" ? "hybrid" : value.mode);
    setContributor(value.contributor); setPublisher(value.publisher); setFilterLanguage(value.filterLanguage);
    setYear(value.year); setEditionType(value.editionType); setDynasty(value.dynasty); setReignTitle(value.reignTitle);
    setEditorialRole(value.editorialRole); setSeries(value.series); setVolume(value.volume); setFiltersOpen(false);
    setPersonalFilters({ favoriteOnly: value.favoriteOnly, personalTagId: value.personalTagId, readingStatus: value.readingStatus });
  }

  function openSavedView(view: SavedLibraryView): void {
    const { query: savedQuery, filters: savedFilters, sort: savedSort } = view.definition;
    setQuery(savedQuery);
    setCommittedQuery(savedQuery);
    setSearchSort(savedSort);
    setMaterialClass(savedFilters.materialClass ?? "");
    applyAdvanced({ ...EMPTY_ADVANCED, contributor: savedFilters.contributor ?? "", publisher: savedFilters.publisher ?? "",
      filterLanguage: savedFilters.language ?? "", year: savedFilters.year ?? "", editionType: savedFilters.editionType ?? "",
      dynasty: savedFilters.dynasty ?? "", reignTitle: savedFilters.reignTitle ?? "", editorialRole: savedFilters.editorialRole ?? "",
      series: savedFilters.series ?? "", volume: savedFilters.volume ?? "",
      favoriteOnly: savedFilters.favoriteOnly === true,
      personalTagId: savedFilters.personalTagId ?? "",
      readingStatus: savedFilters.readingStatus ?? "",
    });
    setSelectedView(view);
    setViewsOpen(false);
  }

  const consumeSearch = useRef(onSearchRequestHandled);
  consumeSearch.current = onSearchRequestHandled;
  useEffect(() => {
    if (!searchRequest) return;
    if (searchRequest.query !== undefined) {
      clearFilters(); setSelectedView(null);
      setQuery(searchRequest.query); setCommittedQuery(searchRequest.query);
      if (searchRequest.personalTag) {
        setSelectedTag(searchRequest.personalTag);
        setPersonalFilters({ ...EMPTY_PERSONAL, personalTagId: searchRequest.personalTag.id });
      }
      setExternalSession(current => current + 1);
    }
    searchRef.current?.focus();
    consumeSearch.current?.();
  }, [searchRequest]);

  const activeFilters = [
    { key: "materialClass", label: t("librarySearch.materialClass"), value: materialClass ? t(materialClassKey(materialClass)) : "", clear: () => setMaterialClass("") },
    { key: "contributor", label: t("librarySearch.contributor"), value: contributor.trim(), clear: () => setContributor("") },
    { key: "publisher", label: t("librarySearch.publisher"), value: publisher.trim(), clear: () => setPublisher("") },
    { key: "language", label: t("librarySearch.language"), value: filterLanguage.trim(), clear: () => setFilterLanguage("") },
    { key: "year", label: t("librarySearch.year"), value: year.trim(), clear: () => setYear("") },
    { key: "editionType", label: t("librarySearch.editionType"), value: editionType ? t(editionTypeKey(editionType)) : "", clear: () => setEditionType("") },
    { key: "dynasty", label: t("librarySearch.dynasty"), value: dynasty.trim(), clear: () => setDynasty("") },
    { key: "reignTitle", label: t("librarySearch.reignTitle"), value: reignTitle.trim(), clear: () => setReignTitle("") },
    { key: "editorialRole", label: t("librarySearch.editorialRole"), value: editorialRole ? t(contributorRoleKey(editorialRole)) : "", clear: () => setEditorialRole("") },
    { key: "series", label: t("librarySearch.series"), value: series.trim(), clear: () => setSeries("") },
    { key: "volume", label: t("librarySearch.volume"), value: volume.trim(), clear: () => setVolume("") },
    { key: "favoriteOnly", label: language === "zh-CN" ? "收藏" : "Favorites",
      value: personalFilters.favoriteOnly ? (language === "zh-CN" ? "仅收藏" : "Favorites only") : "",
      clear: () => setPersonalFilters(current => ({ ...current, favoriteOnly: false })) },
    { key: "personalTagId", label: language === "zh-CN" ? "私人标签" : "Private tag",
      value: tagId ? (selectedTag?.id === tagId ? selectedTag.name : language === "zh-CN" ? "已选" : "Selected") : "",
      clear: () => setPersonalFilters(current => ({ ...current, personalTagId: "" })) },
    { key: "readingStatus", label: language === "zh-CN" ? "阅读状态" : "Reading status",
      value: personalFilters.readingStatus ? READING_FILTERS[personalFilters.readingStatus][language === "zh-CN" ? "zh" : "en"] : "",
      clear: () => setPersonalFilters(current => ({ ...current, readingStatus: "" })) },
  ].filter((filter) => catalogue && filter.value);
  if (scope !== "all") activeFilters.unshift({ key: "scope", label: language === "zh-CN" ? "检索范围" : "Search in", value: scope === "external" ? (language === "zh-CN" ? "学术数据库" : "Academic databases") : kindNames[scope][language === "zh-CN" ? 0 : 1], clear: () => setScope("all") });
  if (mode === "exact") activeFilters.push({ key: "mode", label: language === "zh-CN" ? "匹配方式" : "Matching", value: language === "zh-CN" ? "精确匹配" : "Exact wording", clear: () => setMode("hybrid") });
  const advancedFilterCount = activeFilters.filter((filter) => filter.key !== "materialClass").length;

  return (
    <div className="library-search" ref={fieldRef}>
      <div className="library-search-toolbar">
        <div className="library-search-field">
          <label className="visually-hidden" htmlFor={searchInputId}>{t("librarySearch.label")}</label>
          <SearchIcon className="library-search-icon" size={18} />
          <input
            ref={searchRef}
            id={searchInputId}
            type="search"
            className="library-search-input"
            aria-label={t("librarySearch.label")}
            placeholder={t("librarySearch.placeholder")}
            value={query}
            maxLength={unified ? 300 : 100}
            onChange={(event) => { setSubmitted(undefined); setQuery(event.target.value); if (!composing.current) setCommittedQuery(event.target.value); }}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={(event) => { composing.current = false; setSubmitted(undefined); setQuery(event.currentTarget.value); setCommittedQuery(event.currentTarget.value); }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.repeat && !isImeKey(event.nativeEvent) && !composing.current && !event.defaultPrevented
                && scope === "external" && !currentSubmission && databaseNotice?.ready) {
                event.preventDefault(); searchDatabases(database);
              }
              if (event.key === "Escape" && !isImeKey(event.nativeEvent) && !composing.current && !event.defaultPrevented) {
                event.preventDefault();
                clearSearch();
              }
            }}
          />
          {query || hasFilters ? <button type="button" className="library-search-clear" aria-label={t("librarySearch.clear")} onClick={clearSearch}><CloseIcon size={16} /></button> : <kbd className="library-search-shortcut" aria-hidden="true">/</kbd>}
        </div>
        <label className="library-search-material">
          <span className="visually-hidden">{t("librarySearch.materialClass")}</span>
          <select disabled={!catalogue} value={materialClass} onChange={(event) => setMaterialClass(event.target.value as MaterialClass | "")}>
            <option value="">{t("librarySearch.allMaterials")}</option>
            {MATERIAL_CLASSES.map((value) => <option key={value} value={value}>{t(materialClassKey(value))}</option>)}
          </select>
        </label>
        <label className="library-search-sort">
          <span className="visually-hidden">{t("library.sortLabel")}</span>
          <select disabled={!catalogue} aria-label={t("library.sortLabel")} value={active ? searchSort : sort ?? "newest"} onChange={(event) => {
            if (active) setSearchSort(event.target.value as LibrarySearchSort);
            else onSortChange?.(event.target.value as LibraryHoldingSort);
          }}>
            {active && <option value="relevance">{t("librarySearch.sortRelevance")}</option>}
            {SORT_OPTIONS.map((option) => <option key={option.value} value={option.value}>{t(option.key)}</option>)}
          </select>
        </label>
        <div className="library-search-actions">
          <button ref={filterTrigger} type="button" className="library-search-advanced-trigger" aria-haspopup="dialog" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(true)}>
            <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M3 5h14M3 10h14M3 15h14" /><circle cx="7" cy="5" r="2" fill="var(--paper)" /><circle cx="13" cy="10" r="2" fill="var(--paper)" /><circle cx="8" cy="15" r="2" fill="var(--paper)" /></svg>
            {t("librarySearch.advanced")}{advancedFilterCount > 0 && <span className="library-search-filter-count">{advancedFilterCount}</span>}
          </button>
          {api.savedLibraryViews && libraryId && <button ref={viewsTrigger} type="button" className="library-search-advanced-trigger library-search-views-trigger"
            aria-haspopup="dialog" aria-expanded={viewsOpen} onClick={() => setViewsOpen(true)}>{language === "zh-CN" ? "检索视图" : "Search views"}</button>}
        </div>
      </div>
      {filtersOpen && <AdvancedFilterDialog unified={unified} localOnly={localOnly} external={!!databaseApi} databasePicker={databasePicker} value={{ scope, database, mode, contributor, publisher, filterLanguage, year, editionType, dynasty, reignTitle, editorialRole, series, volume, ...personalFilters }}
        language={language} t={t} returnFocus={filterTrigger.current} personal={!localOnly && !!api.savedLibraryViews} loadTags={api.workspace?.tags}
        onClose={() => setFiltersOpen(false)} onApply={applyAdvanced} />}
      {viewsOpen && api.savedLibraryViews && libraryId && <SavedLibraryViewsDialog key={libraryId} api={api.savedLibraryViews} libraryId={libraryId} language={language}
        definition={active && catalogue && mode === "hybrid" && !composing.current ? { version: 1, query: trimmedQuery, filters, sort: searchSort } : null} returnFocus={viewsTrigger.current}
        onOpen={openSavedView} onArchive={view => { if (selectedView?.id === view.id) setSelectedView(null); }} onClose={() => setViewsOpen(false)} />}
      {savedView && <p className="library-search-active-filters"><button className="library-search-filter-chip" type="button"
        onClick={() => setSelectedView(null)} aria-label={language === "zh-CN" ? "退出已保存视图" : "Exit saved view"}>
        <span>{savedView.name}</span><span aria-hidden="true">×</span></button></p>}
      <p className="visually-hidden" aria-live="polite">{activeFilters.length > 0 ? (language === "zh-CN" ? `已应用 ${activeFilters.length} 项筛选` : `${activeFilters.length} filters applied`) : ""}</p>
      {activeFilters.length > 0 && <div className="library-search-active-filters">
        {activeFilters.map((filter) => {
          const label = `${filter.label}: ${filter.value}`;
          return <button key={filter.key} type="button" className="library-search-filter-chip" aria-label={t("librarySearch.removeFilter", { filter: label })} onClick={filter.clear}>
            <span>{label}</span><span aria-hidden="true">×</span>
          </button>;
        })}
        <button type="button" className="button button--small button--quiet" onClick={clearFilters}>{t("librarySearch.clearFilters")}</button>
      </div>}
      {active && catalogue && (
        <div className="library-search-results">
          {unified && <h2 className="library-result-heading">{language === "zh-CN" ? "馆藏书目" : "Library catalogue"}</h2>}
          {visibleStatus === "loading" && <p className="muted" role="status">{t("librarySearch.loading")}</p>}
          {visibleStatus === "error" && <div className="alert alert--error" role="alert">{describeError(error, language)}</div>}
          {visibleStatus === "success" && results.length === 0 && <p className="muted">{t("librarySearch.noResults")}</p>}
          {visibleStatus === "success" && results.length > 0 && (
            <>
              {renderResults ? <section aria-label={t("librarySearch.resultsAria")}>{renderResults(results, { sort: searchSort, onSortChange: setSearchSort })}</section> : <ul className="library-search-list" aria-label={t("librarySearch.resultsAria")}>
                {results.map((result) => {
                  const title = composeLibraryDisplayTitle({
                    canonicalTitle: result.canonicalTitle,
                    authorLabels: result.authorLabels,
                    catalogueDisplayTitle: result.catalogueDisplayTitle,
                    editionStatement: result.editionStatement,
                    fallbackDisplayName: result.displayName,
                  }, language);
                  const meta = secondaryLine(result, t);
                  return <li key={result.fileId}><button type="button" className="library-search-result" onClick={() => onOpenResult(result)}><span className="library-search-result-title">{title}</span>{meta && <span className="library-search-result-meta">{meta}</span>}</button></li>;
                })}
              </ul>}
              {nextCursor !== null && (
                <div className="library-search-more">
                  <button type="button" className="button button--small" disabled={loadingMore} onClick={loadMore}>{loadingMore ? t("librarySearch.loading") : t("librarySearch.loadMore")}</button>
                  {loadMoreError !== null && <span className="library-search-more-error" role="alert">{describeError(loadMoreError, language)}</span>}
                </div>
              )}
            </>
          )}
        </div>
      )}
      {supplemental && (!unified || (scope === "all" || scope === "library_page") && nativePages) && api.documentText && library && onOpenTextPage && <LibraryTextResults api={api.documentText} libraryId={library.id} query={committedQuery}
        language={language} revision={revision} exact={mode === "exact"} currentSearch={scope==="library_page"} onOpenPage={onOpenTextPage} />}
      {hybridInput && api.v1Workstation && <section className="library-workspace-results" aria-label={language === "zh-CN" ? "研究检索结果" : "Workspace matches"}>
        <h2 className="library-result-heading">{scope !== "all" && scope !== "external" ? kindNames[scope][language === "zh-CN" ? 0 : 1] : defaultSearch && catalogue && nativePages
          ? (language === "zh-CN" ? "研究记录" : "Research records") : (language === "zh-CN" ? "资料与研究记录" : "Materials and research records")}
          {workspaceSearch && <AssistantButton zh={zh} className="button button--quiet"/>}
        </h2>
        <HybridSearchMatches api={api.v1Workstation} input={hybridInput}
          {...(workspaceSearch && scope!=="external" && {currentSearch:{libraryId,priority:1,kind:scope==="all" ? undefined : scope}})} delay={SEARCH_DEBOUNCE_MS} destinations={searchDestinations} zh={language === "zh-CN"} />
      </section>}
      {unified && trimmedQuery.length > 300 && <p role="alert">{language === "zh-CN" ? "检索词最多 300 个字符。" : "Search terms can contain up to 300 characters."}</p>}
      {databaseNotice && <div className="library-database-submit">
        {databaseNotice.content}
        {!currentSubmission && <button type="button" className="button button--small" disabled={!databaseNotice.ready} onClick={() => searchDatabases(database)}>{zh ? "检索学术数据库" : "Search academic databases"}</button>}
      </div>}
      {supplemental && (!unified || (defaultSearch && !!trimmedQuery) || scope === "external") && api.researchSources &&
        <ExternalSourceResults key={externalSession} api={api.researchSources} accountId={accountId ?? ""} query={committedQuery} language={language}
          revision={scope === "external" ? 0 : revision}
          {...(databaseApi && scope === "external" ? { databaseKeys: currentSubmission?.keys ?? null } : {})}
          {...(databaseApi && defaultSearch && trimmedQuery ? { chooseDatabases: () => { setSubmitted(undefined); setScope("external"); searchRef.current?.focus(); } } : {})}
          {...(unified && api.manuscripts && api.v1Workstation?.importBibliography ? { projects: api.manuscripts, save: api.v1Workstation.importBibliography, openProject: searchDestinations?.project } : {})} />}
    </div>
  );
}
