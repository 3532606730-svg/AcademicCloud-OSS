import { useEffect, useImperativeHandle, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { ApiError } from "./api.ts";
import { resourceAssistantContext, usePublishAssistantContext } from "./assistant-context.tsx";
import type { CollectionItem, PageNote, ReadingState, ResearchCollection, ResourceWorkspace, WorkspaceApi, WorkspacePage, WorkspaceResource, ReaderProgress, TextHighlight } from "./workspace-api.ts";
import { useLanguage } from "./i18n-react.tsx";
import { describeError, formatDate } from "./i18n.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import { useHistoryDialog } from "./view-context.ts";
import { useCollectionSyncRevision } from "./workbench-collections.tsx";
import { withViewTransition } from "./motion.ts";
import { MAX_DOCUMENT_TABS, useResearchDocumentTabs, type ResearchDocumentTab, type ResearchDocumentTabs } from "./research-tabs.ts";
import { WorkbenchTopTabs } from "./workbench-top-tabs.tsx";
import { InTitleBar } from "./workbench-tabs-slot.tsx";
import { ResearchTitle } from "./research-title.tsx";
import { AppNavigation } from "./app-navigation.tsx";
import { ArrowLeftIcon, CloseIcon, PdfIcon, PencilIcon, QuoteIcon } from "./icons.tsx";
import { PdfReader, type PdfHighlight, type PdfReaderProps } from "./pdf-reader.tsx";
import { loadPdfEngine } from "./pdf-engine.ts";
import type { DocumentTextApi } from "./document-text-api.ts";
import type { AiGatewayApi } from "./ai-gateway-api.ts";
import type { LocalOcrApi } from "./local-ocr-api.ts";
import type { V1WorkstationApi } from "./v1-workstation-api.ts";
import { readerLocalKey, rememberReaderFile, restoreReaderFile, verifyReaderFile, type ReaderFilePicker, type ReaderSourceIdentity } from "./reader-local-source.ts";
import type { RecoverableFileHandle } from "./file-source-recovery.ts";
import { LocalLibraryFolder } from "./local-library-folder.tsx";
import { LOCAL_LIBRARY_EVENT } from "./local-library.ts";
import { COPY } from "./research-copy.ts";
import { NoteEditor, type Editor } from "./research-note-editor.tsx";
import { ResearchOverview } from "./research-overview.tsx";
import { QuotationComparison, type QuotationSource } from "./shared-quotation-comparison.tsx";
import { ReaderPageAnnotations } from "./shared-page-annotations.tsx";
import type { SharedProjectsApi } from "./shared-projects-api.ts";
import "./workspace.css";
import { UserFacingError } from "./user-facing-error.ts";
import { requestDeviceOriginal, watchDeviceOriginal, watchVisibleOriginal, SHARED_ORIGINAL_CHECK_MS, type OpenedDeviceOriginal } from "./device-original-access.ts";
import { desktopHost, desktopLocalPdf, type DesktopOriginal } from "./desktop-host.ts";
import type { DraftQuotation } from "./project-citation-command.ts";

type ReaderAuthorization = ReaderSourceIdentity & { url: string; expiresAt?: string; download: () => Promise<void> };
export type ResearchSection = NonNullable<import("./workstation-routes.ts").ResearchLocation["section"]>;
export interface ResearchRouteContext { section: ResearchSection; collectionId?: string }

const workspaceApiIds = new WeakMap<WorkspaceApi, number>();
let nextWorkspaceApiId = 0;
export function WorkspaceDialog(props: Parameters<typeof WorkspaceContents>[0]) {
  if (!workspaceApiIds.has(props.api)) workspaceApiIds.set(props.api, ++nextWorkspaceApiId);
  // Account/API replacement must remove private state before another paint.
  return <WorkspaceContents key={`${props.accountId ?? ""}:${workspaceApiIds.get(props.api)}`} {...props} />;
}

function WorkspaceContents({ api, sharedProjects, quotationSource, localOcr, v1Api, accountId, initialResourceId, expectedSourceId, expectedArtifactVersionId, initialPhysicalPage, initialReaderPage, readerLinkId, initialCollectionId, initialSection, overviewContext, documentTabs: sharedDocumentTabs, returnFocus, onClose, onWriting, onSendToEvidence, onQuoteToDraft, onOpenResource, onAuthorizeReader, onDownloadReader, onRouteChange, onRegisterNavigationGuard, onCitation, onShare, asPage = false, presentation, navigationRequest, aiGateway, documentText, splitWriting = false }: {
  api: WorkspaceApi;
  sharedProjects?: SharedProjectsApi | undefined;
  quotationSource?:QuotationSource;
  localOcr?: LocalOcrApi | undefined;
  v1Api?: V1WorkstationApi | undefined;
  accountId?: string;
  initialResourceId?: string;
  expectedSourceId?: string;
  expectedArtifactVersionId?: string;
  initialPhysicalPage?: number;
  /** Opens the Reader at this page without starting a page note (full-text hits, ADR-059 §9). */
  initialReaderPage?: number;
  readerLinkId?: number;
  initialCollectionId?: string;
  initialSection?: ResearchSection;
  overviewContext?: ResearchRouteContext;
  documentTabs?: ResearchDocumentTabs;
  returnFocus?: HTMLElement | null;
  onClose: () => void;
  onWriting?: (() => void) | undefined;
  /** Quotes a passage with its source in the draft that is open beside the document. */
  onQuoteToDraft?: ((quotation: DraftQuotation) => Promise<void>) | undefined;
  onSendToEvidence?: ((payload: { libraryId: string | null; fileId: string; sourceId: string; sourceTitle: string; initialPage: number; initialQuote: string; initialNote?: string; initialLocator?: string | null; initialKind?: "primary_quote" | "note" }) => void) | undefined;
  onOpenResource: (resource: WorkspaceResource, physicalPage?: number) => Promise<() => void>;
  onAuthorizeReader?: (resource: WorkspaceResource) => Promise<ReaderAuthorization>;
  onDownloadReader?: (resource: WorkspaceResource) => Promise<void>;
  onRouteChange?: (resource: WorkspaceResource | null, context?: ResearchRouteContext) => void;
  onRegisterNavigationGuard?: (guard: (() => boolean) | null) => void;
  onShare?: (resource: WorkspaceResource, physicalPage: number, trigger: HTMLElement) => void;
  onCitation?: ((resource: WorkspaceResource, trigger: HTMLElement) => Promise<void>) | undefined;
  asPage?: boolean;
  presentation?: "workbench";
  splitWriting?: boolean;
  /** A fresh shell navigation can revisit the same incoming route after an internal tab change. */
  navigationRequest?: object & {returnToManuscript?:boolean};
  /** Enables the reader's AI assistant when the runtime offers typed actions. */
  aiGateway?: AiGatewayApi | undefined;
  documentText?: DocumentTextApi | undefined;
}) {
  const { language, t } = useLanguage();
  const c = COPY[language];
  const workbench = asPage && presentation === "workbench";
  const readingStatusLabel = (status: ReadingState["status"] | null | undefined) => status === "finished" ? c.finished : status === "reading" ? c.inProgress : status === "queued" ? c.queued : c.none;
  const [resourceId, setResourceId] = useState(initialCollectionId || initialSection ? undefined : initialResourceId);
  const [selectedSourceId, setSelectedSourceId] = useState(expectedSourceId);
  const localDocumentTabs = useResearchDocumentTabs(api, accountId, !sharedDocumentTabs);
  const documentTabState = sharedDocumentTabs ?? localDocumentTabs;
  const documentTabs = documentTabState.tabs;
  const tabsRef = useRef(documentTabs); tabsRef.current = documentTabs;
  const overviewHeadingRef = useRef<HTMLHeadingElement>(null);
  const contentHeadingRef = useRef<HTMLHeadingElement>(null);
  const [recent, setRecent] = useState<WorkspacePage<ReaderProgress> | null>(null);
  const [recentVisible, setRecentVisible] = useState(12);
  const [recentExpanded, setRecentExpanded] = useState(false);
  const [recentBusy, setRecentBusy] = useState(false);
  const recentRequest = useRef<AbortController | null>(null);
  const [noteFontSize, setNoteFontSize] = useState(15);
  const [highlights, setHighlights] = useState<TextHighlight[]>([]);
  const [highlightCursor, setHighlightCursor] = useState<string | null>(null);
  const [highlightBusy, setHighlightBusy] = useState(false);
  // Keep late initial/paginated reads from resurrecting or hiding local writes.
  const highlightChanges = useRef(new Map<string, TextHighlight>());
  const [progressReady, setProgressReady] = useState<string | null>(null);
  const [progressRetry, setProgressRetry] = useState(0);
  const [progressIssue, setProgressIssue] = useState<{ key: string; latest: ReaderProgress | null; conflict: boolean } | null>(null);
  const [readerFocus, setReaderFocus] = useState(false);
  const focusReading = splitWriting || readerFocus;
  const [readingFilter, setReadingFilter] = useState<"all" | "reading" | "queued" | "finished" | "important" | "toCite">("all");
  const [mobileRecentExpanded, setMobileRecentExpanded] = useState(false);
  const progressContext = useRef<{ key: string; resource: WorkspaceResource; revision: number; savedPage: number | null; pendingPage: number | null; failed: boolean } | null>(null);
  const progressWrite = useRef<Promise<unknown>>(Promise.resolve());
  const progressTimer = useRef<number | null>(null);
  const requestedPage = useRef(initialPhysicalPage ?? initialReaderPage);
  const activeSource = useRef<string | null>(null);

  const membershipWrites = useRef(0);
  const [loadedResource, setResource] = useState<ResourceWorkspace | null>(null);
  const resource = loadedResource?.resource.resourceId === resourceId ? loadedResource : null;
  const [collectionState, setCollectionState] = useState({ api, accountId, items: [] as ResearchCollection[], loading: true, error: null as unknown });
  const collectionScope = useRef({ api, accountId }); collectionScope.current = { api, accountId };
  const collectionScopeMatches = collectionState.api === api && collectionState.accountId === accountId;
  const collections = collectionScopeMatches ? collectionState.items : [];
  const collectionsLoading = !collectionScopeMatches || collectionState.loading;
  const collectionsError = collectionScopeMatches ? collectionState.error : null;
  const setCollections = (next: ResearchCollection[] | ((current: ResearchCollection[]) => ResearchCollection[])) => {
    if (collectionScope.current.api !== api || collectionScope.current.accountId !== accountId) return;
    setCollectionState((current) => {
      if (collectionScope.current.api !== api || collectionScope.current.accountId !== accountId) return current;
      const items = current.api === api && current.accountId === accountId ? current.items : [];
      return { ...current, api, accountId, items: typeof next === "function" ? next(items) : next };
    });
  };
  const [notes, setNotes] = useState<WorkspacePage<PageNote> | null>(null);
  const [reading, setReading] = useState<WorkspacePage<ReadingState> | null>(null);
  const [items, setItems] = useState<WorkspacePage<CollectionItem> | null>(null);
  const [collectionId, setCollectionId] = useState<string | null>(initialCollectionId ?? overviewContext?.collectionId ?? null);
  const [tab, setTab] = useState<ResearchSection>(initialCollectionId ? "collections" : initialSection ?? overviewContext?.section ?? "reading");
  const [deleted, setDeleted] = useState(false);
  const [reload, setReload] = useState(0);
  const collectionRevision = useCollectionSyncRevision(accountId);
  const activeCollectionRevision = tab === "collections" ? collectionRevision : 0;
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  // A new route must not paint the previous document's notes before effects run.
  const [settledResourceId, setSettledResourceId] = useState<string | undefined | null>(null);
  const loading = settledResourceId !== resourceId;
  const [editor, setEditor] = useState<Editor | null>(null);
  const [readerPage, setReaderPage] = useState(initialPhysicalPage ?? initialReaderPage ?? 1);
  const [renderedPage, setRenderedPage] = useState<number | null>(null);
  const scholarGuard = useRef<(() => boolean) | null>(null);
  const checkReaderAccess = useRef<(() => Promise<void>) | null>(null);
  const readerNavigation = useRef<((page: number, revalidate?: boolean) => Promise<boolean>) | null>(null);
  const [readerView, setReaderView] = useState<"source" | "notes" | "shared">("source");
  const focusedSource = focusReading && readerView === "source";
  const pendingInitialNote = useRef(initialPhysicalPage !== undefined);
  const [noteDirty, setNoteDirty] = useState(false);
  const [collectionName, setCollectionName] = useState("");
  const [editingCollection, setEditingCollection] = useState<ResearchCollection | null>(null);
  const collectionDirty = Boolean(collectionName) || Boolean(editingCollection && editingCollection.name !== collections.find((entry) => entry.id === editingCollection.id)?.name);
  const dirty = noteDirty || collectionDirty;
  const mounted = useRef(true);
  // Stable across renders so the reader's assistant does not reload its actions each time.
  const readerSharedTextApi = useMemo(() => documentText?.sharedPage && documentText.sharedPassages ? { sharedPage: documentText.sharedPage, sharedPassages: documentText.sharedPassages } : undefined, [documentText]);
  const overviewGuard = useRef<(() => boolean) | null>(null);
  const registerOverviewGuard = useRef((guard: (() => boolean) | null) => { overviewGuard.current = guard; }).current;
  const canLeave = () => {
    if (scholarGuard.current?.() === false) return false;
    if (workbench && overviewGuard.current && !overviewGuard.current()) return false;
    if (dirty || busy || highlightBusy) { setNotice(collectionDirty ? c.unsavedCollection : c.unsaved); return false; }
    return true;
  };
  const canLeaveRef = useRef(canLeave);
  canLeaveRef.current = canLeave;
  useEffect(() => {
    if (!asPage || !onRegisterNavigationGuard) return;
    onRegisterNavigationGuard(() => canLeaveRef.current());
    return () => onRegisterNavigationGuard(null);
  }, [asPage, onRegisterNavigationGuard]);
  const close = useHistoryDialog(onClose, { enabled: !asPage, canClose: canLeave });
  const dialog = useModalDialog(close, false, returnFocus);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!dirty && !busy && !highlightBusy) return;
    const prevent = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", prevent);
    return () => window.removeEventListener("beforeunload", prevent);
  }, [dirty, busy, highlightBusy]);
  useEffect(() => {
    if (workbench && !resourceId) return;
    const controller = new AbortController();
    // Collections belong to the account, so changing the document or its
    // notes filter does not reload them or delay independent research content.
    setCollectionState((current) => ({ api, accountId, items: current.api === api && current.accountId === accountId ? current.items : [], loading: true, error: null }));
    void api.collections(controller.signal).then((next) => {
      if (!controller.signal.aborted) setCollectionState({ api, accountId, items: next, loading: false, error: null });
    }, (caught) => {
      if (!controller.signal.aborted) setCollectionState((current) => ({ ...current, loading: false, error: caught }));
    });
    return () => controller.abort();
  }, [api, accountId, reload, workbench, workbench && Boolean(resourceId), collectionRevision]);
  useEffect(() => {
    if (workbench && !resourceId) { setSettledResourceId(undefined); return; }
    const controller = new AbortController();
    setSettledResourceId(null); setError(null); setNotes(null); setReading(null); setItems(null);
    // Revalidate the resource independently. Side-panel refreshes keep the
    // same reader mounted, while lost access or a changed source removes it.
    if (!resourceId) setResource(null);
    let validation = 0;
    // Only a definitive answer supersedes earlier checks. A later offline
    // check must not hide a pending denial or the initial resource load.
    let lastDecision = 0;
    const validate = async (id: string, afterSync = false) => {
      const ticket = ++validation;
      const membershipAtStart = membershipWrites.current;
      try {
        const next = await api.resource(id, controller.signal);
        if (controller.signal.aborted || ticket < lastDecision) return;
        lastDecision = ticket;
        const membershipChanged = membershipWrites.current !== membershipAtStart;
        setResource(current => {
          if (!current || current.resource.resourceId !== next.resource.resourceId ||
            current.resource.sourceId !== next.resource.sourceId || current.resource.artifactVersionId !== next.resource.artifactVersionId) return next;
          return {
            ...next,
            resource: afterSync ? current.resource : next.resource,
            reading: (current.reading?.revision ?? 0) > (next.reading?.revision ?? 0) ? current.reading : next.reading,
            collectionIds: membershipChanged ? current.collectionIds : next.collectionIds,
          };
        });
      } catch (caught) {
        if (controller.signal.aborted || ticket < lastDecision) return;
        // A temporary network failure is not a revocation of an offline grant.
        if (afterSync && !(caught instanceof ApiError && [401, 403, 404, 410].includes(caught.status))) return;
        lastDecision = ticket;
        setResource(null);
        if (!(caught instanceof ApiError && caught.status === 404)) setError(caught);
      }
    };
    const resourceLoad = resourceId ? validate(resourceId) : Promise.resolve();
    const recheck = (event: Event) => {
      if (resourceId && accountId && (event as CustomEvent).detail === accountId) void validate(resourceId, true);
    };
    if (resourceId && accountId) {
      const options = { signal: controller.signal };
      checkReaderAccess.current = () => validate(resourceId, true);
      controller.signal.addEventListener("abort", () => { checkReaderAccess.current = null; });
      window.addEventListener("ac-workspace-synced", recheck, options);
      window.addEventListener("focus", () => {
        if (document.visibilityState !== "hidden") void validate(resourceId, true);
      }, options);
    }
    const load = async () => {
      const [nextNotes, nextReading, nextItems] = await Promise.all([
        tab === "notes" || resourceId ? api.notes({ ...(resourceId ? { resourceId } : {}), deleted }, controller.signal) : Promise.resolve(null),
        !resourceId && tab === "reading" ? api.reading(undefined, controller.signal) : Promise.resolve(null),
        !resourceId && tab === "collections" && collectionId ? api.collectionItems(collectionId, undefined, controller.signal) : Promise.resolve(null),
      ]);
      if (controller.signal.aborted) return;
      setNotes(nextNotes); setReading(nextReading); setItems(nextItems);
      await resourceLoad;
      if (!controller.signal.aborted) setSettledResourceId(resourceId);
    };
    void load().catch((caught) => { if (!controller.signal.aborted) { setError(caught); setSettledResourceId(resourceId); } });
    return () => controller.abort();
  }, [api, accountId, resourceId, tab, collectionId, deleted, reload, workbench, activeCollectionRevision]);
  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(null); setNotice("");
    try { await work(); }
    catch (caught) { if (mounted.current) setError(caught); }
    finally { if (mounted.current) setBusy(false); }
  };
  useEffect(() => {
    if (notice !== c.saved) return;
    const timer = window.setTimeout(() => setNotice(""), 2400);
    return () => window.clearTimeout(timer);
  }, [notice, c.saved]);
  const versionMatches = !expectedArtifactVersionId || resourceId !== initialResourceId ||
    resource?.resource.artifactVersionId === expectedArtifactVersionId;
  const routeCallback = useRef(onRouteChange); routeCallback.current = onRouteChange;
  useEffect(() => {
    if (resource && versionMatches && resource.resource.resourceId === initialResourceId && (!expectedSourceId || resource.resource.sourceId === expectedSourceId)) routeCallback.current?.(resource.resource);
  }, [resource?.resource.resourceId, resource?.resource.sourceId, initialResourceId, expectedSourceId, versionMatches]);
  const refresh = () => { setReload((n) => n + 1); if (progressContext.current?.failed) setProgressRetry((value) => value + 1); };
  const finishEditor = () => { setEditor(null); setNoteDirty(false); setNotice(""); };
  const tabSource = documentTabs.find((entry) => entry.resource.resourceId === resourceId)?.resource.sourceId;
  const expected = selectedSourceId ?? tabSource;
  const sourceMatches = versionMatches && (!expected || resource?.resource.sourceId === expected);
  const documentReady = resourceId !== undefined && documentTabState.isReady(resourceId);
  const readerResource = asPage && onAuthorizeReader && documentReady && resource?.resource.mediaType === "application/pdf" && sourceMatches ? resource.resource : null;
  const openingReader = Boolean(workbench && onAuthorizeReader && resourceId &&
    ((!resource && loading && !error) || (resource?.resource.mediaType === "application/pdf" && sourceMatches && !documentReady)));
  const readerLayout = openingReader || !!readerResource;
  useEffect(() => {
    // Warm only the bundled module. PdfReader retries failures after authorization.
    if (openingReader) void loadPdfEngine().catch(() => {});
  }, [openingReader]);
  useEffect(() => {
    if (!canLeaveRef.current()) return;
    const overview = Boolean(initialCollectionId || initialSection);
    if (!overview && initialReaderPage !== undefined && initialPhysicalPage === undefined && expectedSourceId &&
      readerResource && readerResource.resourceId === initialResourceId && readerResource.sourceId === expectedSourceId && readerNavigation.current) {
      setReaderView("source");
      void readerNavigation.current(initialReaderPage, readerLinkId !== undefined);
      return;
    }
    setResourceId(overview ? undefined : initialResourceId); setSelectedSourceId(overview ? undefined : expectedSourceId);
    if (overview) {
      setTab(initialCollectionId ? "collections" : initialSection ?? "reading");
      setCollectionId(initialCollectionId ?? null);
    }
    requestedPage.current = overview ? undefined : initialPhysicalPage ?? initialReaderPage;
    pendingInitialNote.current = !overview && initialPhysicalPage !== undefined;
    setEditor(null); setNoteDirty(false); setDeleted(false); setReaderView("source"); setNotice(""); setRenderedPage(null);
  }, [initialResourceId, initialPhysicalPage, initialReaderPage, readerLinkId, expectedSourceId, initialCollectionId, initialSection, navigationRequest]);
  useEffect(() => {
    const controller = new AbortController();
    setRecentVisible(12);
    setRecent(null);
    setRecentBusy(false);
    void api.recent(undefined, controller.signal).then(next => {
      if (controller.signal.aborted) return;
      setRecent(current => {
        if (!current) return next;
        // Only a completed save can have populated this list since the request started.
        const saved = new Map(current.items.map(item => [item.resourceId, item]));
        return { ...next, items: next.items.map(entry => {
          const newer = saved.get(entry.resourceId);
          return newer?.sourceId === entry.sourceId && newer.revision > entry.revision ? newer : entry;
        }) };
      });
    }).catch((caught) => { if (!controller.signal.aborted) setError(caught); });
    return () => { controller.abort(); recentRequest.current?.abort(); recentRequest.current = null; };
  }, [api, accountId, reload]);
  useEffect(() => {
    if (!resource || !sourceMatches || !documentReady) return;
    documentTabState.open(resource.resource);
  }, [resource, sourceMatches, documentReady, documentTabState.open]);
  const sourceKey = documentReady && resource?.resource.mediaType === "application/pdf" && sourceMatches ? resource.resource.resourceId + ":" + resource.resource.sourceId : null;
  const flushProgress = (context = progressContext.current) => {
    if (!context || context.failed || context.pendingPage === null) return;
    const nextPage = context.pendingPage; context.pendingPage = null;
    progressWrite.current = progressWrite.current.catch(() => {}).then(async () => {
      if (context.failed || context.savedPage === nextPage) return;
      const saved = await api.saveProgress(context.resource.resourceId, { sourceId: context.resource.sourceId, physicalPage: nextPage, revision: context.revision });
      context.revision = saved.revision; context.savedPage = nextPage;
      if (!mounted.current || collectionScope.current.accountId !== accountId || collectionScope.current.api !== api) return;
      setRecent(previous => {
        if (activeSource.current !== context.key && !previous?.resources.some(item =>
          item.resourceId === saved.resourceId && item.sourceId === saved.sourceId)) return previous;
        return { ...previous, items: [saved, ...(previous?.items ?? []).filter(entry => entry.resourceId !== saved.resourceId)],
          resources: [context.resource, ...(previous?.resources ?? []).filter(entry => entry.resourceId !== saved.resourceId)],
          nextBeforeId: previous?.nextBeforeId ?? null };
      });
    }).catch(async (caught) => {
      context.failed = true;
      const conflict = caught instanceof ApiError && caught.code === "concurrent_change";
      let latest: ReaderProgress | null = null;
      if (conflict) { try { latest = await api.progress(context.resource.resourceId); } catch { /* Keep the explicit retry action. */ } }
      if (mounted.current && activeSource.current === context.key) setProgressIssue({ key: context.key, latest, conflict });
    });
  };
  useEffect(() => {
    setProgressIssue(null); setProgressReady(null); setRenderedPage(null); setHighlights([]); setHighlightCursor(null);
    highlightChanges.current = new Map();
    progressContext.current = null; activeSource.current = sourceKey;
    if (!resource || !sourceKey) return;
    const current = resource.resource;
    const explicitPage = requestedPage.current; requestedPage.current = undefined;
    const tabPage = tabsRef.current.find((entry) => entry.resource.resourceId === current.resourceId && entry.resource.sourceId === current.sourceId)?.page || undefined;
    const controller = new AbortController();
    const context = { key: sourceKey, resource: current, revision: 0, savedPage: null as number | null, pendingPage: null as number | null, failed: false };
    void progressWrite.current.catch(() => {}).then(() => api.progress(current.resourceId, controller.signal)).then((saved) => {
      if (controller.signal.aborted) return;
      const currentProgress = saved?.sourceId === current.sourceId ? saved : null;
      context.revision = currentProgress?.revision ?? 0; context.savedPage = currentProgress?.physicalPage ?? null;
      progressContext.current = context;
      setReaderPage(explicitPage ?? tabPage ?? currentProgress?.physicalPage ?? 1);
      setProgressReady(sourceKey);
    }).catch((caught) => { if (!controller.signal.aborted) { setError(caught); setReaderPage(explicitPage ?? tabPage ?? 1); setProgressReady(sourceKey); context.failed = true; progressContext.current = context; } });
    void api.highlights({ resourceId: current.resourceId, sourceId: current.sourceId }, controller.signal).then((page) => {
      if (!controller.signal.aborted) {
        const merged = new Map(page.items.map((item) => [item.id, item]));
        for (const [id, item] of highlightChanges.current) { if (item.deletedAt) merged.delete(id); else merged.set(id, item); }
        setHighlights([...merged.values()]); setHighlightCursor(page.nextBeforeId);
      }
    }).catch((caught) => { if (!controller.signal.aborted) setError(caught); });
    return () => { controller.abort(); if (progressTimer.current !== null) window.clearTimeout(progressTimer.current); flushProgress(context); };
  }, [api, sourceKey, progressRetry]);
  const resolveProgress = async (useLatest: boolean) => {
    const context = progressContext.current;
    if (!context || context.key !== sourceKey) return;
    try {
      const latest = await api.progress(context.resource.resourceId);
      if (!mounted.current || progressContext.current !== context) return;
      if (latest && latest.sourceId !== context.resource.sourceId) { setError(new ApiError(409, "concurrent_change")); return; }
      context.revision = latest?.revision ?? 0; context.savedPage = latest?.physicalPage ?? null;
      if (useLatest && latest) {
        const moved = await readerNavigation.current?.(latest.physicalPage);
        if (!moved || !mounted.current || progressContext.current !== context) return;
        // Do not persist until the target page has actually rendered.
        context.failed = false; context.pendingPage = null;
      } else {
        context.failed = false; context.pendingPage = renderedPage;
        flushProgress(context);
      }
      setProgressIssue(null);
    } catch (caught) { if (mounted.current) setError(caught); }
  };
  const rendered = (page: number) => {
    setRenderedPage(page);
    if (!resource || !sourceKey || progressReady !== sourceKey) return;
    const current = resource.resource; const key = sourceKey;
    documentTabState.updatePage(current.resourceId, current.sourceId, page);
    if (progressTimer.current !== null) window.clearTimeout(progressTimer.current);
    const context = progressContext.current;
    if (!context || context.key !== key) return;
    context.pendingPage = page;
    progressTimer.current = window.setTimeout(() => flushProgress(context), 600);
  };
  const selectDocument = (entry: WorkspaceResource, page?: number) => {
    if (!canLeave()) return;
    if (!tabsRef.current.some((item) => item.resource.resourceId === entry.resourceId) && tabsRef.current.length >= MAX_DOCUMENT_TABS) {
      setNotice(language === "zh-CN" ? `已打开 ${MAX_DOCUMENT_TABS} 份资料，请先关闭一个标签。` : `Close a document tab before opening another (${MAX_DOCUMENT_TABS} maximum).`); return;
    }
    if (resourceId === entry.resourceId && resource?.resource.sourceId === entry.sourceId) {
      if (page !== undefined) void readerNavigation.current?.(page);
      return;
    }
    const apply = () => {
      requestedPage.current = page; pendingInitialNote.current = false;
      setEditor(null); setNoteDirty(false); setDeleted(false); setNotice(""); setReaderView("source"); setRenderedPage(null);
      documentTabState.open(entry, page);
      setSelectedSourceId(entry.sourceId); setResourceId(entry.resourceId); onRouteChange?.(entry);
    };
    if (asPage) withViewTransition(apply, "view");
    else apply();
  };
  const showOverview = (nextTab = tab) => {
    if (!canLeave()) return;
    const nextCollection = nextTab === "collections" ? collectionId : null;
    const apply = () => {
      setEditor(null); setNoteDirty(false); setResourceId(undefined); setSelectedSourceId(undefined); setTab(nextTab); setCollectionId(nextCollection); setNotice("");
      onRouteChange?.(null, { section: nextTab, ...(nextCollection ? { collectionId: nextCollection } : {}) });
    };
    if (asPage && resourceId) withViewTransition(apply, "view");
    else apply();
  };
  const closeDocument = (entry: WorkspaceResource, next: ResearchDocumentTab | undefined) => {
    const id = entry.resourceId;
    if (id === resourceId && !canLeave()) return false;
    const apply = () => {
      documentTabState.close(id, entry.sourceId);
      if (id !== resourceId) return;
      setEditor(null); setNoteDirty(false);
      if (navigationRequest?.returnToManuscript &&
          id===initialResourceId && entry.sourceId===expectedSourceId) { onClose(); return; }
      if (next) { requestedPage.current = next.page || undefined; setSelectedSourceId(next.resource.sourceId); setResourceId(next.resource.resourceId); onRouteChange?.(next.resource); }
      else {
        setResourceId(undefined); setSelectedSourceId(undefined); onRouteChange?.(null, { section: tab, ...(collectionId ? { collectionId } : {}) });
        if (splitWriting) onClose();
      }
    };
    if (asPage && id === resourceId) withViewTransition(apply, "view");
    else apply();
    return true;
  };
  useEffect(() => {
    if (!pendingInitialNote.current || !initialPhysicalPage || !resource || resourceId !== initialResourceId || !sourceMatches || resource.resource.mediaType !== "application/pdf") return;
    if (readerResource && renderedPage !== initialPhysicalPage) return;
    pendingInitialNote.current = false;
    setEditor({ note: null, resource: resource.resource, initialPhysicalPage, lockPage: Boolean(readerResource) });
    setReaderView("notes");
  }, [initialPhysicalPage, initialResourceId, resource, resourceId, sourceMatches, readerResource, renderedPage]);
  const selectedCollection = collections.find((entry) => entry.id === collectionId);
  const readerCollectionId = readerResource && tab === "collections" && selectedCollection && !selectedCollection.archivedAt &&
    resource?.collectionIds.includes(selectedCollection.id) ? selectedCollection.id : undefined;
  const latestCollection = editingCollection ? collections.find((entry) => entry.id === editingCollection.id) : undefined;
  const collectionConflict = latestCollection && latestCollection.revision !== editingCollection?.revision ? latestCollection : null;
  const formLocked = busy || editor !== null || editingCollection !== null;
  const locked = formLocked || Boolean(collectionName);
  useEffect(() => {
    if (workbench || !readerResource || locked) return; // In the workbench the shell folds its sidebar away.
    const focusReader = () => { setReaderFocus(!focusedSource); setReaderView("source"); };
    window.addEventListener("academiccloud-reader-focus", focusReader);
    return () => window.removeEventListener("academiccloud-reader-focus", focusReader);
  }, [workbench, readerResource, locked, focusedSource]);
  const changeMembership = async (collection: ResearchCollection, fileId: string, included: boolean) => {
    const next = await api.setCollectionItem(collection, fileId, included);
    membershipWrites.current++;
    setCollections((current) => current.map((entry) => entry.id === next.id ? next : entry));
  };
  const open = (entry: WorkspaceResource, physicalPage?: number) => {
    if (asPage && entry.mediaType === "application/pdf") { selectDocument(entry, physicalPage); return Promise.resolve(); }
    return run(async () => {
    const commit = await onOpenResource(entry, physicalPage);
    if (asPage) commit();
    else close.replaceWith(commit);
    });
  };
  const moreNotes = () => run(async () => {
    const next = await api.notes({ ...(resourceId ? { resourceId } : {}), deleted, beforeId: notes!.nextBeforeId! });
    if (mounted.current) setNotes((current) => current ? { ...next, items: [...current.items, ...next.items], resources: [...current.resources, ...next.resources] } : current);
  });
  const moreRecent = async () => {
    if (!recent || recentRequest.current) return;
    if (recentVisible < recent.items.length) { setRecentVisible((count) => count + 12); return; }
    const cursor = recent.nextBeforeId;
    if (!cursor) return;
    const controller = new AbortController();
    recentRequest.current = controller;
    setRecentBusy(true);
    try {
      const next = await api.recent(cursor, controller.signal);
      if (controller.signal.aborted || !mounted.current) return;
      setRecent((current) => current?.nextBeforeId === cursor ? {
        ...next,
        items: [...current.items, ...next.items.filter((entry) => !current.items.some((existing) => existing.resourceId === entry.resourceId))],
        resources: [...current.resources, ...next.resources.filter((entry) => !current.resources.some((existing) => existing.resourceId === entry.resourceId))],
      } : current);
      setRecentVisible((count) => count + 12);
    } catch (caught) {
      if (!controller.signal.aborted && mounted.current) setError(caught);
    } finally {
      if (recentRequest.current === controller) { recentRequest.current = null; if (mounted.current) setRecentBusy(false); }
    }
  };
  const recentById = useMemo(() => new Map(recent?.resources.map(item => [item.resourceId, item])), [recent]);
  const progressById = useMemo(() => new Map(recent?.items.map(item => [item.resourceId, item])), [recent]);
  // A rendered page is already a valid navigation target while the debounced progress write is pending.
  const readingPosition = (entry: WorkspaceResource) => {
    if (renderedPage && readerResource?.resourceId === entry.resourceId && readerResource.sourceId === entry.sourceId) return renderedPage;
    const saved = progressById.get(entry.resourceId);
    return saved?.sourceId === entry.sourceId ? saved.physicalPage : undefined;
  };
  const resourceCards = (entries: Array<{ resourceId: string }>, resources: WorkspaceResource[]) => entries.length ? <div className="research-resources">{entries.map((entry) => {
    const current = resources.find((r) => r.resourceId === entry.resourceId);
    const position = current && readingPosition(current);
    const state = "status" in entry ? entry as ReadingState : undefined;
    return <article className="research-resource" key={entry.resourceId}>
      <div className="research-resource-identity"><PdfIcon size={21} /><div><button className="research-resource-title" type="button" disabled={locked || !current} onClick={() => { if (!current) return; selectDocument(current); }}><ResearchTitle value={current?.title ?? c.unavailable} workbench={workbench} /></button><small>{position ? c.atPage.replace("{page}", String(position)) : (language === "zh-CN" ? "尚未开始阅读" : "Not started")}</small></div></div>
      {state && <div className="research-badges">{state.status && <span>{state.status === "reading" ? c.inProgress : state.status === "finished" ? c.finished : c.queued}</span>}{state.important && <span>{c.important}</span>}{state.toCite && <span>{c.toCite}</span>}</div>}
      <div className="research-row-actions">
        {tab === "collections" && selectedCollection && <button className="button button--small button--quiet" type="button" disabled={locked} onClick={() => void run(async () => { await changeMembership(selectedCollection, entry.resourceId, false); refresh(); })}>{c.removeItem}</button>}</div>
    </article>;
  })}</div> : <p className="research-empty">{c.empty}</p>;
  const visibleReading = reading?.items.filter((entry) => {
    if (!entry.status && !entry.important && !entry.toCite) return false;
    if (readingFilter === "all") return true;
    if (readingFilter === "important" || readingFilter === "toCite") return entry[readingFilter];
    return entry.status === readingFilter;
  }) ?? [];
  const recentRows = () => <>
    {recent?.items.length ? recent.items.slice(0, recentVisible).map((entry) => {
      const item = recentById.get(entry.resourceId);
      const position = item?.sourceId === entry.sourceId && readingPosition(item);
      return item && position ? <button type="button" key={entry.resourceId} aria-current={resourceId === entry.resourceId ? "page" : undefined} onClick={() => selectDocument(item, position)}><span><ResearchTitle value={item.title} workbench={workbench} /></span><small>{c.atPage.replace("{page}", String(position))}</small></button> : null;
    }) : <p>{language === "zh-CN" ? "阅读资料后，会在这里继续上次阅读。" : "Return to your recent documents here."}</p>}
    {(recentVisible < (recent?.items.length ?? 0) || recent?.nextBeforeId) && <button type="button" disabled={recentBusy} onClick={() => void moreRecent()}>{recentBusy ? c.loading : c.more}</button>}
  </>;
  const assistantResource = resourceId && resource && sourceMatches && documentReady ? resource.resource : undefined;
  const openCollectionName = collectionId ? collections.find((item) => item.id === collectionId)?.name : undefined;
  usePublishAssistantContext({ ...(resourceId ? resourceAssistantContext(assistantResource,language==="zh-CN") : {module:"research"}),
    ...(collectionId ? { collectionId, ...(openCollectionName ? { collectionName: openCollectionName } : {}) } : {}) }, 10);
  const actionsInReader = workbench && !!readerResource && !!onAuthorizeReader && progressReady === sourceKey;
  const backToList = <button className="button button--small button--quiet research-back-to-list" type="button" disabled={locked}
    onClick={() => showOverview()} aria-label={c.all}><ArrowLeftIcon size={17}/></button>;
  const documentActions = <div className="research-document-actions">
      {actionsInReader && backToList}
      {sourceMatches && resource?.resource.libraryId && onCitation && <button className="button button--small button--quiet"
        type="button" disabled={locked} title={t("citation.action")} aria-label={t("citation.action")} onClick={event => {
          const trigger = event.currentTarget;
          const target = resource.resource;
          void run(() => onCitation(target, trigger));
        }}><QuoteIcon size={16}/><span>{t("citation.action")}</span></button>}
      {readerResource && <>
        {readerResource.libraryId && onShare && <button type="button" className="button button--small button--quiet" disabled={locked || renderedPage !== readerPage}
          onClick={event => onShare(readerResource, readerPage, event.currentTarget)}>{language === "zh-CN" ? "发送文献…" : "Send literature…"}</button>}
        <button className="button button--small button--quiet" type="button" disabled={locked} aria-pressed={readerView !== "source"}
          onClick={() => setReaderView(value => value === "source" ? "notes" : "source")}>
          {workbench && <PencilIcon size={15}/>}<span>{language === "zh-CN" ? "笔记" : "Notes"}</span>
        </button>
        {!workbench && <button type="button" className="button button--small button--quiet" aria-pressed={focusedSource} disabled={locked}
          onClick={() => { setReaderFocus(!focusedSource); setReaderView("source"); }}>
          {language === "zh-CN" ? (focusedSource ? "显示侧栏" : "专注阅读") : (focusedSource ? "Show sidebars" : "Focus reading")}
        </button>}
      </>}
      {resource && sourceMatches && !readerResource && <button className="button button--small button--primary" type="button"
        disabled={locked} onClick={() => void open(resource.resource)}>{c.open}</button>}
      {splitWriting && <button type="button" className="button button--small button--quiet" disabled={locked} onClick={close}
        title={language === "zh-CN" ? "关闭原件，只看文稿" : "Close the source and keep the draft"} aria-label={language === "zh-CN" ? "关闭原件" : "Close source"}><CloseIcon size={16}/></button>}
    </div>;
  const documentHeading = resourceId && <div className={`research-document-heading${actionsInReader ? " visually-hidden" : ""}`} aria-busy={openingReader}>
    {!actionsInReader && backToList}
    <h3 ref={contentHeadingRef} tabIndex={-1} title={resource?.resource.title}>
      <ResearchTitle value={resource?.resource.title ?? (openingReader ? c.readerView : loading ? c.loading : c.unavailable)} workbench={workbench}/>
    </h3>
    {!actionsInReader && documentActions}
  </div>;
  const documentTabsRow = asPage && (<WorkbenchTopTabs reader={!workbench} documentTabs={documentTabState} activeResourceId={resourceId} activeSourceId={selectedSourceId ?? tabSource}
      overview={workbench ? undefined : { label: c.overview, selected: !resourceId, open: () => showOverview() }}
      onOpenDocument={(entry, _trigger, page) => selectDocument(entry, page || undefined)} onCloseDocument={closeDocument}
      fallbackFocus={() => (resourceId ? contentHeadingRef.current : overviewHeadingRef.current ?? contentHeadingRef.current)?.focus()} />);
  const readerTabRow = workbench && readerLayout;
  return <ResearchFrame asPage={asPage} workbench={workbench} dialogRef={dialog}>
    {workbench ? <h2 id="research-title" className="visually-hidden">{t("workspace.title")}</h2> :
      <header className="research-header">{asPage ? <><button type="button" className="button button--quiet research-back" onClick={close} aria-label={language === "zh-CN" ? "返回资料库" : "Back to Library"}><ArrowLeftIcon size={17} /><span>{t("nav.library")}</span></button><h2 id="research-title">{t("workspace.title")}</h2><span className="research-private-label">{language === "zh-CN" ? "仅自己可见" : "Private"}</span>{accountId && <LocalLibraryFolder accountId={accountId} />}</> : <><h2 id="research-title">{t("workspace.title")}</h2><button className="button button--quiet" type="button" onClick={close} aria-label={c.close}>{t("preview.close")}</button></>}</header>}
    {workbench
      ? <><InTitleBar>{documentTabsRow}</InTitleBar>{readerTabRow && <div className="research-reader-document-bar">{documentHeading}</div>}</>
      : documentTabsRow}
    <div className="research-body">
      {workbench && <ResearchOverview api={api} accountId={accountId} hidden={Boolean(resourceId)} context={{ section: tab, ...(collectionId ? { collectionId } : {}) }}
        recent={recent} registerGuard={registerOverviewGuard} headingRef={overviewHeadingRef}
        onCollections={(items) => setCollectionState({ api, accountId, items, loading: false, error: null })}
        onContextChange={(context) => {
          if (!canLeave()) return;
          setTab(context.section); setCollectionId(context.collectionId ?? null);
          onRouteChange?.(null, context);
        }} onOpen={(entry, page) => void open(entry, page)} />}
      {(!workbench || resourceId) &&
      <div className={`research-workbench${resourceId ? " research-workbench--resource" : ""}${readerLayout ? " research-workbench--reader" : ""}${readerResource && focusedSource ? " research-workbench--focused" : ""}`}>
        {!workbench && (asPage || !resourceId) && <aside className="research-rail" aria-label={language === "zh-CN" ? "研究导航" : "Research navigation"}>
          {asPage && !workbench && <AppNavigation active="research" onLibrary={close} onResearch={() => showOverview()} onWriting={onWriting} />}
          <nav className="research-tabs" aria-label={language === "zh-CN" ? "研究功能" : "Research sections"}>{(["reading", "collections", "notes"] as const).map((value) => <button type="button" key={value} aria-current={!resourceId && tab === value ? "page" : undefined} onClick={() => showOverview(value)}>{c[value]}</button>)}</nav>
          {asPage && <section className={`research-recents${recentExpanded ? " research-recents--expanded" : ""}`}><h3>{language === "zh-CN" ? "最近阅读" : "Recently read"}</h3>
            <button className="research-recents-toggle" type="button" aria-expanded={recentExpanded} aria-controls="research-recents-list" onClick={() => setRecentExpanded((expanded) => !expanded)}>{language === "zh-CN" ? "最近阅读" : "Recently read"}{recent?.items.length ? ` (${recent.items.length})` : ""} <span aria-hidden="true">{recentExpanded ? "▴" : "▾"}</span></button>
            <div className="research-recents-list" id="research-recents-list">
              {recentRows()}
            </div>
          </section>}
        </aside>}
        <main className={`research-main${readerLayout ? " research-main--reader" : ""}`}>
          {!resourceId && <header className="research-overview-heading"><div><span>{language === "zh-CN" ? "个人工作空间" : "PERSONAL WORKSPACE"}</span><h1 ref={contentHeadingRef} tabIndex={-1}>{t("workspace.title")}</h1></div><a className="button button--quiet" href="/api/workspace/export" download="academiccloud-personal-workspace.ndjson">{c.export}</a></header>}
          {asPage && !resourceId && <details className="research-mobile-recents" open={mobileRecentExpanded} onToggle={(event) => setMobileRecentExpanded(event.currentTarget.open)}><summary>{language === "zh-CN" ? "最近阅读" : "Recently read"}</summary>{mobileRecentExpanded && <div className="research-recents-list">{recentRows()}</div>}</details>}
          {!readerTabRow && documentHeading}
          {!!error && <div className="research-error" role="alert"><p>{error instanceof ApiError && error.code === "concurrent_change" ? c.conflict : describeError(error, language)}</p><button className="button button--small" type="button" disabled={busy} onClick={refresh}>{c.retry}</button></div>}
          {!!collectionsError && <div className="research-error" role="alert"><p>{describeError(collectionsError, language)}</p><button className="button button--small" type="button" disabled={busy} onClick={refresh}>{c.retry}</button></div>}
          {progressIssue && progressIssue.key === sourceKey && <div className="research-progress-issue" role="status"><span>{progressIssue.conflict ? (language === "zh-CN" ? "另一窗口已更新阅读位置。" : "Another window updated the reading position.") : (language === "zh-CN" ? "阅读位置暂未保存，可继续阅读后重试。" : "Reading position could not be saved. You can keep reading and retry.")}</span><button type="button" className="button button--small button--quiet" onClick={() => void resolveProgress(false)}>{language === "zh-CN" ? "继续当前页" : "Keep current page"}</button>{progressIssue.latest?.sourceId === resource?.resource.sourceId && <button type="button" className="button button--small button--quiet" onClick={() => void resolveProgress(true)}>{language === "zh-CN" ? "转到最新位置" : "Go to latest position"}</button>}</div>}
          {notice && <p role="status" className="research-notice">{notice}</p>}
          {loading && !readerLayout && <p role="status" className="research-empty">{c.loading}</p>}
          <div className={readerLayout ? `research-resource-layout research-resource-layout--${openingReader || readerView === "source" ? "source" : "notes"}` : "research-resource-content"}>
          {openingReader && <div className="research-reader"><p className="research-reader-message" role="status">{c.readerLoading}</p></div>}
          {readerResource && onAuthorizeReader && <ResearchReader progressLoaded={progressReady === sourceKey} key={`${readerResource.resourceId}:${readerResource.sourceId}`} resource={readerResource}
            toolbarActions={actionsInReader ? documentActions : undefined}
            onDownloadReader={onDownloadReader}
            accountId={accountId} collectionId={readerCollectionId} localOcr={localOcr} v1Api={v1Api} sharedText={readerSharedTextApi ? { api: readerSharedTextApi, resourceId: readerResource.resourceId, sourceId: readerResource.sourceId } : undefined} focusReading={focusedSource} sourceControlsLocked={highlightBusy} onAuthorize={onAuthorizeReader} page={readerPage} onPageChange={(page) => { setRenderedPage(null); setReaderPage(page); }}
            onPageRendered={rendered} onPageUnavailable={() => setRenderedPage(null)} checkReaderAccess={checkReaderAccess} navigationRef={readerNavigation} scholarGuard={scholarGuard}
            highlights={highlights} onCreateHighlight={async (draft) => {
              if (highlightBusy || !readerResource || draft.physicalPage !== renderedPage) throw new UserFacingError(c.readerLoading);
              const key = sourceKey; setHighlightBusy(true);
              try { const saved = await api.createHighlight({ ...draft, resourceId: readerResource.resourceId, sourceId: readerResource.sourceId }); if (mounted.current && activeSource.current === key) { highlightChanges.current.set(saved.id, saved); setHighlights((previous) => [...previous.filter((item) => item.id !== saved.id), saved]); setNotice(c.saved); } }
              finally { if (mounted.current) setHighlightBusy(false); }
            }} onDeleteHighlight={async (highlight) => {
              const stored = highlights.find((entry) => entry.id === highlight.id); if (!stored) throw new UserFacingError(c.unavailable);
              const key = sourceKey; setHighlightBusy(true);
              try { const saved = await api.updateHighlight(stored, { color: stored.color, deleted: true }); if (mounted.current && activeSource.current === key) { highlightChanges.current.set(saved.id, saved); setHighlights((previous) => previous.filter((entry) => entry.id !== stored.id)); setNotice(c.saved); } }
              finally { if (mounted.current) setHighlightBusy(false); }
            }} onNewNote={selected => { if (renderedPage !== readerPage || locked || (selected && selected.physicalPage !== renderedPage)) return; setEditor({ note: null, resource: readerResource, initialPhysicalPage: readerPage, lockPage: true, ...(selected && { initialBody: selected.quote }) }); setReaderView("notes"); }} onSaveEvidence={onSendToEvidence ? ({ physicalPage, quote }) => {
              if (locked || !Number.isSafeInteger(physicalPage) || physicalPage < 1) return;
              onSendToEvidence({
                libraryId: readerResource.libraryId,
                fileId: readerResource.resourceId,
                sourceId: readerResource.sourceId,
                sourceTitle: readerResource.title,
                initialPage: physicalPage,
                initialQuote: quote,
              });
            } : undefined}
            onQuoteToDraft={onQuoteToDraft && readerResource.libraryId ? async ({ physicalPage, quote, origin, requestId }) => {
              if (locked || renderedPage !== physicalPage) throw new UserFacingError(c.readerLoading);
              await onQuoteToDraft({ libraryId: readerResource.libraryId!, fileId: readerResource.resourceId, sourceId: readerResource.sourceId,
                page: physicalPage, quotation: quote, origin, requestId });
            } : undefined} />}
          {!openingReader && <div className={readerResource ? "research-resource-details" : undefined} style={{ "--note-font-size": `${noteFontSize}px` } as CSSProperties}>
          {readerResource?.libraryId && sharedProjects?.pagePeers && accountId && <div className="research-note-switch">
            <button type="button" aria-pressed={readerView!=="shared"} onClick={()=>setReaderView("notes")}>{language==="zh-CN"?"个人笔记":"My notes"}</button>
            <button type="button" aria-pressed={readerView==="shared"} disabled={locked} onClick={()=>setReaderView("shared")}>{language==="zh-CN"?"共享批注":"Shared annotations"}</button>
          </div>}
          {readerView==="shared" && readerResource?.libraryId && sharedProjects && accountId ?
            <ReaderPageAnnotations key={sourceKey} api={sharedProjects} account={accountId} zh={language==="zh-CN"} fileId={readerResource.resourceId}
              sourceId={readerResource.sourceId} page={renderedPage===readerPage ? renderedPage : null}/> : <>
          {readerResource && <div className="research-note-tools"><span>{c.notes}</span><button type="button" className="button button--small button--quiet" disabled={noteFontSize <= 12} aria-label={language === "zh-CN" ? "减小笔记字号" : "Smaller note text"} onClick={() => setNoteFontSize((value) => Math.max(12, value - 1))}>A−</button><button type="button" className="button button--small button--quiet" disabled={noteFontSize >= 24} aria-label={language === "zh-CN" ? "增大笔记字号" : "Larger note text"} onClick={() => setNoteFontSize((value) => Math.min(24, value + 1))}>A+</button></div>}
          {readerResource && highlightCursor && <button type="button" className="button button--small" onClick={() => void run(async () => {
            const key = sourceKey;
            const next = await api.highlights({ resourceId: readerResource.resourceId, sourceId: readerResource.sourceId, beforeId: highlightCursor });
            if (!mounted.current || activeSource.current !== key) return;
            setHighlights((previous) => {
              const merged = new Map([...previous, ...next.items].map((item) => [item.id, item]));
              for (const [id, item] of highlightChanges.current) { if (item.deletedAt) merged.delete(id); else merged.set(id, item); }
              return [...merged.values()];
            });
            setHighlightCursor(next.nextBeforeId);
          })}>{language === "zh-CN" ? "加载更多高亮" : "Load more highlights"}</button>}
          {resource && <details className="research-settings-disclosure" open={readerResource ? undefined : true}><summary>{language === "zh-CN" ? "阅读状态与收藏集" : "Reading status & collections"}</summary>
          {resource && <section className="research-resource-settings" aria-label={c.status}>
        <div className="research-reading-controls"><label>{c.status}<select disabled={locked} value={resource.reading?.status ?? ""} onChange={(e) => {
          const status = (e.target.value || null) as ReadingState["status"];
          void run(async () => { const next = await api.saveReading(resourceId!, { status, important: resource.reading?.important ?? false, toCite: resource.reading?.toCite ?? false, revision: resource.reading?.revision ?? 0 }); setResource((r) => r && r.resource.resourceId === next.resourceId && (r.reading?.revision ?? 0) <= next.revision ? { ...r, reading: next } : r); setNotice(c.saved); });
        }}><option value="">{c.none}</option><option value="queued">{c.queued}</option><option value="reading">{c.inProgress}</option><option value="finished">{c.finished}</option></select></label>
          {(["important", "toCite"] as const).map((flag) => <label className="research-check" key={flag}><input type="checkbox" disabled={locked} checked={resource.reading?.[flag] ?? false} onChange={(e) => {
            const checked = e.target.checked;
            void run(async () => { const next = await api.saveReading(resourceId!, { status: resource.reading?.status ?? null, important: resource.reading?.important ?? false, toCite: resource.reading?.toCite ?? false, revision: resource.reading?.revision ?? 0, [flag]: checked }); setResource((r) => r && r.resource.resourceId === next.resourceId && (r.reading?.revision ?? 0) <= next.revision ? { ...r, reading: next } : r); setNotice(c.saved); });
          }} />{c[flag]}</label>)}
        </div>
        <fieldset className="research-collection-picks" disabled={locked || collectionsLoading || !!collectionsError}><legend>{c.collections}</legend>{collectionsLoading && <p role="status">{c.loading}</p>}{collections.filter((entry) => !entry.archivedAt).map((collection) => <label className="research-check" key={collection.id}><input type="checkbox" checked={resource.collectionIds.includes(collection.id)} onChange={(e) => {
          const included = e.target.checked;
          void run(async () => { await changeMembership(collection, resourceId!, included); setResource((r) => r && r.resource.resourceId === resourceId ? { ...r, collectionIds: included ? [...new Set([...r.collectionIds, collection.id])] : r.collectionIds.filter((id) => id !== collection.id) } : r); setNotice(included ? c.added : c.removed); });
        }} />{collection.name}</label>)}</fieldset>
      </section>}
      {(resourceId || tab === "collections") && <form className="research-collection-form" onSubmit={(event) => {
        event.preventDefault(); void run(async () => { await api.createCollection(collectionName); setCollectionName(""); refresh(); });
      }}><input aria-label={c.collectionName} value={collectionName} maxLength={120} disabled={formLocked} onChange={(e) => setCollectionName(e.target.value)} placeholder={c.collectionName} /><button className="button button--small" type="submit" disabled={formLocked || !collectionName.trim()}>{c.createCollection}</button>{collectionName && <button className="button button--small button--quiet" type="button" disabled={busy} onClick={() => { setCollectionName(""); setNotice(""); }}>{c.discard}</button>}</form>}
          </details>}
          {!resourceId && tab === "collections" && <form className="research-collection-form" onSubmit={(event) => {
            event.preventDefault(); void run(async () => { await api.createCollection(collectionName); setCollectionName(""); refresh(); });
          }}><input aria-label={c.collectionName} value={collectionName} maxLength={120} disabled={formLocked} onChange={(e) => setCollectionName(e.target.value)} placeholder={c.collectionName} /><button className="button button--small" type="submit" disabled={formLocked || !collectionName.trim()}>{c.createCollection}</button>{collectionName && <button className="button button--small button--quiet" type="button" disabled={busy} onClick={() => { setCollectionName(""); setNotice(""); }}>{c.discard}</button>}</form>}
      {(resourceId || tab === "notes") && <>
        <div className="research-section-heading"><h3 className={resourceId ? undefined : "visually-hidden"}>{c.notes}</h3><div><button className="button button--small button--quiet" type="button" disabled={locked} onClick={() => setDeleted((value) => !value)}>{deleted ? c.active : c.deleted}</button>
          {resource && !deleted && <button className="button button--small button--primary" type="button" disabled={locked || resource.resource.mediaType !== "application/pdf" || !sourceMatches || Boolean(readerResource && renderedPage !== readerPage)} onClick={() => { const notePage = readerResource ? renderedPage : resourceId === initialResourceId ? initialPhysicalPage : undefined; setEditor({ note: null, resource: resource.resource, ...(notePage ? { initialPhysicalPage: notePage } : {}), lockPage: Boolean(readerResource) }); if (readerResource) setReaderView("notes"); }}>{c.newNote}</button>}</div></div>
        {readerResource && <p className="research-current-page">{renderedPage === readerPage ? c.atPage.replace("{page}", String(readerPage)) : c.readerLoading}</p>}
        {resource && !sourceMatches && <p role="status">{c.changedSource}</p>}
        {resource && resource.resource.mediaType !== "application/pdf" && <p className="research-muted">{c.noPdf}</p>}
        {editor && <NoteEditor key={`${editor.note?.id ?? "new"}:${editor.draft ?? 0}`} editor={editor} api={api} busy={busy} run={run} onDirty={setNoteDirty}
          onCancel={finishEditor} onSaved={() => { finishEditor(); refresh(); setNotice(c.saved); }} />}
        {!resourceId && notes?.coverage === "authorized_device_sources" && <p className="research-muted">{language === "zh-CN"
          ? "这里显示本机已保存、且你仍可阅读原件的页注。此前的离线草稿可在「离线文献」中查看。"
          : "These notes are saved on this device for originals you can still read. Earlier offline drafts are available in Offline documents."}</p>}
        {notes && (notes.items.length ? <div className="research-notes">{notes.items.map((note) => {
          const current = notes.resources.find((r) => r.resourceId === note.resourceId);
          const matches = current?.sourceId === note.sourceId;
          return <article className="research-note" key={note.id}><div className="research-note-meta"><span>{c.atPage.replace("{page}", String(note.physicalPage))}{note.locator ? ` · ${note.locator}` : ""}</span><time dateTime={note.updatedAt}>{formatDate(note.updatedAt, language)}</time></div>
            {!resourceId && <h4><ResearchTitle value={current?.title ?? c.unavailable} workbench={workbench} /></h4>}
            <p className="research-note-body">{note.body}</p>
            {!current ? <p className="research-muted">{c.unavailable}</p> : !matches ? <p className="research-muted">{c.oldSource}</p> : null}
            <div className="research-row-actions"><button className="button button--small button--quiet" type="button" disabled={locked} onClick={() => setEditor({ note, resource: current ?? { resourceId: note.resourceId, sourceId: note.sourceId, title: c.unavailable, mediaType: "application/pdf", libraryId: null } })}>{c.edit}</button>
              <button className="button button--small button--quiet" type="button" disabled={locked} onClick={() => void run(async () => { await api.updateNote(note, { body: note.body, locator: note.locator, deleted: !note.deletedAt }); refresh(); })}>{note.deletedAt ? c.restore : c.remove}</button>
              {!note.deletedAt && onSendToEvidence && current && matches && <button className="button button--small button--quiet" type="button" disabled={locked} onClick={() => onSendToEvidence({ libraryId: current.libraryId, fileId: current.resourceId, sourceId: current.sourceId, sourceTitle: current.title, initialPage: note.physicalPage, initialQuote: "", initialNote: note.body, initialLocator: note.locator, initialKind: "note" })}>{language === "zh-CN" ? "转为证据卡" : "Save as evidence"}</button>}
              {current && matches && <button className="button button--small button--quiet" type="button" disabled={locked} onClick={() => { if (readerResource && current.resourceId === readerResource.resourceId && current.sourceId === readerResource.sourceId) { void readerNavigation.current?.(note.physicalPage); setReaderView("source"); } else void open(current, note.physicalPage); }}>{readerResource && current.resourceId === readerResource.resourceId ? c.goToPage : c.open}</button>}</div>
          </article>;
        })}</div> : !loading && <p className="research-empty">{c.empty}</p>)}
        {notes?.nextBeforeId && <button className="button" type="button" disabled={locked} onClick={() => void moreNotes()}>{c.more}</button>}
      </>}
          {readerResource && <a className="research-inspector-export research-reader-export" href="/api/workspace/export" download="academiccloud-personal-workspace.ndjson">{c.export}<span aria-hidden="true">↗</span></a>}
          </>}
          </div>}
          </div>
      {!resourceId && tab === "reading" && reading && <><div className="research-reading-filters" role="group" aria-label={language === "zh-CN" ? "筛选已载入的研究资料" : "Filter loaded research resources"}>{(["all", "reading", "queued", "finished", "important", "toCite"] as const).map((value) => <button type="button" key={value} aria-pressed={readingFilter === value} onClick={() => setReadingFilter(value)}>{value === "all" ? (language === "zh-CN" ? "全部" : "All") : value === "reading" ? c.inProgress : value === "queued" ? c.queued : value === "finished" ? c.finished : c[value]}</button>)}</div>{reading.items.length === 0 ? <div className="research-empty-state"><PdfIcon size={30} /><h3>{language === "zh-CN" ? "从一份文献开始" : "Start with a document"}</h3><p>{language === "zh-CN" ? "在资料库打开文献，或将资料放入我的研究。" : "Open a document in the Library, or add it to your research."}</p><button type="button" className="button button--primary" onClick={close}>{t("nav.library")}</button></div> : resourceCards(visibleReading, reading.resources)}{reading.nextBeforeId && <button className="button" disabled={locked} type="button" onClick={() => void run(async () => { const next = await api.reading(reading.nextBeforeId!); setReading({ ...next, items: [...reading.items, ...next.items], resources: [...reading.resources, ...next.resources] }); })}>{c.more}</button>}</>}
          {!resourceId && tab === "collections" && <>
        {collectionsLoading && <p role="status" className="research-empty">{c.loading}</p>}
        <div className="research-collections">{collections.map((collection) => <div className="research-collection" key={collection.id}><button className="research-collection-name" type="button" disabled={locked || collectionsLoading || !!collectionsError} aria-pressed={collectionId === collection.id} onClick={() => { if (!canLeave()) return; setCollectionId(collection.id); onRouteChange?.(null, { section: "collections", collectionId: collection.id }); }}>{collection.name}<span>{collection.itemCount}{collection.archivedAt ? ` · ${c.archived}` : ""}</span></button>
          <button className="button button--small button--quiet" type="button" disabled={locked || collectionsLoading || !!collectionsError} onClick={() => setEditingCollection(collection)} aria-label={`${c.editCollection}: ${collection.name}`}>{c.rename}</button><button className="button button--small button--quiet" type="button" disabled={locked || collectionsLoading || !!collectionsError} onClick={() => void run(async () => { await api.updateCollection(collection, collection.name, !collection.archivedAt); refresh(); })}>{collection.archivedAt ? c.restore : c.archive}</button></div>)}</div>
        {editingCollection && <form className="research-collection-form" onSubmit={(event) => { event.preventDefault(); void run(async () => {
          try { await api.updateCollection(editingCollection, editingCollection.name, !!editingCollection.archivedAt); }
          catch (caught) { if (caught instanceof ApiError && caught.code === "concurrent_change") setCollections(await api.collections()); throw caught; }
          setEditingCollection(null); refresh();
        }); }}><input aria-label={c.rename} value={editingCollection.name} maxLength={120} disabled={busy} onChange={(e) => setEditingCollection({ ...editingCollection, name: e.target.value })} /><button className="button" type="submit" disabled={busy || !editingCollection.name.trim() || collectionConflict !== null}>{c.save}</button><button className="button button--quiet" type="button" disabled={busy} onClick={() => setEditingCollection(null)}>{c.cancel}</button></form>}
        {editingCollection && collectionConflict && <div className="research-conflict"><p>{collectionConflict.name}</p><button className="button" type="button" disabled={busy} onClick={() => setEditingCollection({ ...collectionConflict, name: editingCollection.name })}>{c.useDraft}</button></div>}
        {selectedCollection && <h3 className="research-section-heading">{selectedCollection.name}</h3>}{items && resourceCards(items.items, items.resources)}
        {items?.nextBeforeId && <button className="button" type="button" disabled={locked} onClick={() => void run(async () => { const next = await api.collectionItems(collectionId!, items.nextBeforeId!); setItems({ ...next, items: [...items.items, ...next.items], resources: [...items.resources, ...next.resources] }); })}>{c.more}</button>}
          </>}
          {readerResource && accountId && quotationSource?.selection.resourceId===readerResource.resourceId && quotationSource.selection.sourceId===readerResource.sourceId &&
            <QuotationComparison source={quotationSource} account={accountId} language={language} page={renderedPage}
              goToPage={page=>readerNavigation.current?.(page,true) ?? Promise.resolve(false)}/>}
        </main>
        <aside className="research-inspector" aria-label={c.overview}>
          <div className="research-inspector-heading"><strong>{c.overview}</strong></div>
          <dl className="research-inspector-facts">
            <div><dt>{c.notes}</dt><dd>{notes?.items.length ?? 0}</dd></div>
            <div><dt>{c.collections}</dt><dd>{collections.length}</dd></div>
            <div><dt>{c.status}</dt><dd>{resourceId ? readingStatusLabel(resource?.reading?.status) : c.all}</dd></div>
          </dl>
          <a className="research-inspector-export" href="/api/workspace/export" download="academiccloud-personal-workspace.ndjson">{c.export}<span aria-hidden="true">↗</span></a>
        </aside>
      </div>
      }
    </div>
  </ResearchFrame>;
}

function ResearchFrame({ asPage, workbench, dialogRef, children }: {
  asPage: boolean;
  workbench: boolean;
  dialogRef: ReturnType<typeof useModalDialog>;
  children: ReactNode;
}) {
  if (asPage) return <section className={`research-dialog research-page${workbench ? " research-page--workbench research-page--embedded" : ""}`} aria-labelledby="research-title">{children}</section>;
  return <dialog ref={dialogRef} className="research-dialog" aria-labelledby="research-title">{children}</dialog>;
}

function ResearchReader({ progressLoaded, resource, toolbarActions, checkReaderAccess, accountId, collectionId, localOcr, v1Api, focusReading, sourceControlsLocked, onAuthorize, onDownloadReader, page, onPageChange, onPageRendered, onPageUnavailable, navigationRef, scholarGuard, highlights, onCreateHighlight, onDeleteHighlight, onNewNote, onSaveEvidence, onQuoteToDraft, sharedText }: {
  progressLoaded: boolean;
  /** What can be done with the document, shown at the end of the reading tools. */
  toolbarActions?: ReactNode;
  accountId?: string | undefined;
  collectionId?: string | undefined;
  localOcr?: LocalOcrApi | undefined;
  v1Api?: V1WorkstationApi | undefined;
  focusReading: boolean;
  sourceControlsLocked: boolean;
  highlights: TextHighlight[];
  onCreateHighlight: (highlight: Omit<PdfHighlight, "id">) => Promise<void>;
  onDeleteHighlight: (highlight: PdfHighlight) => Promise<void>;
  onNewNote: (selected?: { physicalPage: number; quote: string }) => void;
  onSaveEvidence?: ((payload: { physicalPage: number; quote: string }) => void) | undefined;
  onQuoteToDraft?: PdfReaderProps["onQuoteToDraft"];
  sharedText?: PdfReaderProps["sharedText"];
  resource: WorkspaceResource;
  onAuthorize: (resource: WorkspaceResource) => Promise<ReaderAuthorization>;
  onDownloadReader: ((resource: WorkspaceResource) => Promise<void>) | undefined;
  page: number;
  onPageChange: (page: number) => void;
  onPageRendered: (page: number) => void;
  onPageUnavailable: () => void;
  scholarGuard: RefObject<(() => boolean) | null>;
  checkReaderAccess: RefObject<(() => Promise<void>) | null>;
  navigationRef: RefObject<((page: number, revalidate?: boolean) => Promise<boolean>) | null>;
}) {
  const { language } = useLanguage();
  const c = COPY[language];
  const [authorization, setAuthorization] = useState<ReaderAuthorization | null>(null);
  const [authorizing, setAuthorizing] = useState(true);
  const [linkStale, setLinkStale] = useState(false);
  const [documentEpoch, setDocumentEpoch] = useState(0);
  const currentAuthorization = useRef<ReaderAuthorization | null>(null);
  const renewal = useRef<Promise<boolean> | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [localFile, setLocalFile] = useState<File | undefined>();
  const [cachedOriginal, setCachedOriginal] = useState<DesktopOriginal | undefined>();
  const [cacheBusy, setCacheBusy] = useState(false);
  const cache = desktopHost()?.originals;
  const device = desktopHost()?.localCore;
  const cachedSource = useMemo(() => cache && cachedOriginal ? desktopLocalPdf(cachedOriginal, cache) : undefined, [cache, cachedOriginal]);
  useEffect(() => () => {
    if (cache && cachedOriginal) void cache.release(cachedOriginal.handle).catch(() => {});
  }, [cache, cachedOriginal]);
  const [localBusy, setLocalBusy] = useState(false);
  const [localMessage, setLocalMessage] = useState("");
  const [localRevision, setLocalRevision] = useState(0);
  // The workbench docks the original-file menu as a popover; dismiss it like one.
  const sourceMenu = useRef<HTMLDetailsElement>(null);
  const [sourceMenuOpen, setSourceMenuOpen] = useState(false);
  useEffect(() => {
    if (!sourceMenuOpen) return;
    const dismiss = (event: PointerEvent) => { const menu = sourceMenu.current; if (menu && !menu.contains(event.target as Node)) menu.open = false; };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [sourceMenuOpen]);
  const localInput = useRef<HTMLInputElement>(null);
  const localOperation = useRef<AbortController | null>(null);
  const localPreferred = useRef(true);
  const localKey = accountId ? readerLocalKey(accountId, resource.resourceId, resource.sourceId) : null;
  const zh = language === "zh-CN";
  const pageCount = useRef<number | null>(null);
  const callbacks = useRef({ onPageRendered, onPageUnavailable });
  callbacks.current = { onPageRendered, onPageUnavailable };
  const request = useRef(0);
  const mounted = useRef(false);
  const authorizeRef = useRef(onAuthorize);
  authorizeRef.current = onAuthorize;
  const originalIdentity = { resourceId: resource.resourceId, sourceId: resource.sourceId, libraryId: resource.libraryId };
  useEffect(() => {
    if (!cachedOriginal || !device) {
      // Workspace focus and sync already recheck this resource. No fresh download URL is needed.
      if (!authorization || !accountId || !resource.libraryId) return;
      return watchVisibleOriginal(async () => { await checkReaderAccess.current?.(); }, SHARED_ORIGINAL_CHECK_MS, false);
    }
    return watchDeviceOriginal(device, cachedOriginal.handle, () => {
      request.current++;
      localOperation.current?.abort();
      currentAuthorization.current = null;
      setAuthorization(null);
      setCachedOriginal(undefined);
      setLocalFile(undefined);
      setAuthorizing(false);
      setError(new ApiError(404, "source_unavailable"));
      callbacks.current.onPageUnavailable();
      void checkReaderAccess.current?.();
    }, Boolean(resource.libraryId));
  }, [cachedOriginal, device, authorization, accountId, resource.libraryId, checkReaderAccess]);
  const authorizeSource = async (): Promise<boolean> => {
    const current = ++request.current;
    localOperation.current?.abort();
    const controller = new AbortController(); localOperation.current = controller;
    if (!currentAuthorization.current) callbacks.current.onPageUnavailable();
    setError(null); setAuthorizing(true);
    try {
      if (cache && device && !localFile && localPreferred.current) {
        const opened = await requestDeviceOriginal<OpenedDeviceOriginal>(device, "open", { source: originalIdentity }).catch(() => null);
        if (!mounted.current || current !== request.current || controller.signal.aborted) {
          if (opened) void cache.release(opened.original.handle).catch(() => {});
          return false;
        }
        if (opened) {
          currentAuthorization.current = null;
          setAuthorization(null);
          setCachedOriginal(opened.original);
          setLinkStale(false);
          return true;
        }
        setCachedOriginal(undefined);
      }
      const next = await authorizeRef.current(resource);
      if (!mounted.current || current !== request.current) return false;
      let hasNativeOriginal = false;
      if (cache && !device && !localFile && localPreferred.current) {
        const candidate = await cache.prepare(originalIdentity).catch(() => null);
        if (!mounted.current || current !== request.current || controller.signal.aborted) {
          if (candidate?.kind === "ready") void cache.release(candidate.handle).catch(() => {});
          return false;
        }
        if (candidate?.kind === "ready" && next.sizeBytes === candidate.size) {
          setCachedOriginal(candidate);
          hasNativeOriginal = true;
        } else {
          if (candidate?.kind === "ready") void cache.release(candidate.handle).catch(() => {});
          setCachedOriginal(undefined);
        }
      }
      if (!hasNativeOriginal && !localFile && localPreferred.current && localKey && !currentAuthorization.current) {
        const restored = await restoreReaderFile(localKey, next, controller.signal);
        if (!mounted.current || current !== request.current || controller.signal.aborted) return false;
        setLocalFile(restored.file);
        if (restored.needsSelection) setLocalMessage(zh ? "本地文件已移动、改变或需要重新授权，请重新选择。" : "Reselect the local file: it moved, changed, or needs permission.");
      }
      currentAuthorization.current = next;
      setAuthorization(next); setLinkStale(false);
      return true;
    } catch (caught) {
      if (mounted.current && current === request.current) {
        if (caught instanceof ApiError && [401,403,404,409].includes(caught.status)) {
          currentAuthorization.current = null; setAuthorization(null); setLocalFile(undefined); setCachedOriginal(undefined);
          callbacks.current.onPageUnavailable();
        }
        setError(caught);
      }
      return false;
    } finally {
      if (mounted.current && current === request.current) setAuthorizing(false);
    }
  };
  const authorize = (): Promise<boolean> => {
    if (renewal.current) return renewal.current;
    const pending = authorizeSource().finally(() => { if (renewal.current === pending) renewal.current = null; });
    renewal.current = pending; return pending;
  };
  const getRangeUrl = async (): Promise<string> => {
    const active = currentAuthorization.current;
    if (!active || (active.expiresAt && Date.parse(active.expiresAt) - 10_000 <= Date.now())) {
      if (!await authorize()) throw new Error("Reader authorization unavailable");
    }
    const next = currentAuthorization.current;
    if (!mounted.current || !next) throw new Error("Reader closed");
    return next.url;
  };
  useEffect(() => {
    mounted.current = true;
    void authorize();
    return () => { mounted.current = false; request.current++; localOperation.current?.abort(); };
  }, [resource.resourceId, resource.sourceId]);
  useEffect(() => {
    const refresh = () => setLocalRevision((value) => value + 1);
    window.addEventListener(LOCAL_LIBRARY_EVENT, refresh);
    return () => window.removeEventListener(LOCAL_LIBRARY_EVENT, refresh);
  }, []);
  useEffect(() => {
    if (!localPreferred.current || !localRevision || !authorization || !localKey || sourceControlsLocked || localBusy || localFile || cachedOriginal) return;
    const controller = new AbortController();
    void restoreReaderFile(localKey, authorization, controller.signal).then((restored) => {
      if (!mounted.current || controller.signal.aborted || !restored.file) return;
      localPreferred.current = true; setLocalFile(restored.file);
      setLocalMessage(zh ? "已自动关联本地原件。" : "Local original linked.");
    });
    return () => controller.abort();
  }, [localRevision, authorization, localKey, sourceControlsLocked, localBusy, localFile, cachedOriginal, zh]);
  useEffect(() => {
    if (!authorization?.expiresAt) return;
    const refreshAt = Date.parse(authorization.expiresAt) - 10_000;
    if (!Number.isFinite(refreshAt) || refreshAt <= Date.now()) { setLinkStale(true); return; }
    const timer = window.setTimeout(() => setLinkStale(true), refreshAt - Date.now());
    return () => window.clearTimeout(timer);
  }, [authorization]);
  const readerUrl = authorization ? (() => {
    const url = new URL(authorization.url, window.location.href);
    const hash = new URLSearchParams(url.hash.slice(1));
    hash.set("page", String(page));
    url.hash = hash.toString();
    return url.toString();
  })() : null;
  const navigationSequence = useRef(0);
  const goToPage = async (next: number, revalidate = false) => {
    if (next !== page && scholarGuard.current?.() === false) return false;
    if (!progressLoaded || (!revalidate && authorizing) || localBusy || !Number.isSafeInteger(next) || next < 1 || next > (pageCount.current ?? 1_000_000)) return false;
    const sequence = ++navigationSequence.current;
    if ((revalidate || (!cachedSource && !authorization) || linkStale || (authorization?.expiresAt && Date.parse(authorization.expiresAt) - 10_000 <= Date.now())) &&
      !await authorize()) return false;
    if (!mounted.current || sequence !== navigationSequence.current || (page !== next && scholarGuard.current?.() === false)) return false;
    if (page !== next) onPageChange(next);
    return true;
  };
  const useLocalFile = async (file: File, handle: RecoverableFileHandle | null) => {
    if (sourceControlsLocked || localBusy || authorizing) return;
    localOperation.current?.abort();
    const controller = new AbortController(); localOperation.current = controller;
    const current = ++request.current;
    setLocalBusy(true); setLocalMessage(zh ? "正在核对本地原件…" : "Checking local original…");
    try {
      const next = await authorizeRef.current(resource);
      await verifyReaderFile(file, next, controller.signal);
      if (!mounted.current || current !== request.current || controller.signal.aborted) return;
      const remembered = localKey ? await rememberReaderFile(localKey, handle) : false;
      if (!mounted.current || current !== request.current || controller.signal.aborted) return;
      localPreferred.current = true;
      currentAuthorization.current = next;
      setLocalFile(file); setCachedOriginal(undefined); setAuthorization(next); setError(null); setLinkStale(false);
      setLocalMessage(remembered
        ? (zh ? "已记住本地原件；下次授权有效时自动读取。" : "Local original remembered; reused while permission remains valid.")
        : (zh ? "已从本地读取；此浏览器重新打开后需再次选择文件。" : "Reading locally; select the file again after reopening this browser."));
    } catch (caught) {
      if (!mounted.current || controller.signal.aborted) return;
      setLocalMessage(caught instanceof Error && caught.message === "reader_file_mismatch"
        ? (zh ? "文件与此资料的原件不一致，请选择下载的同一版本 PDF。" : "This file does not match the original. Select the same PDF version.")
        : caught instanceof Error && caught.message === "reader_identity_unavailable"
          ? (zh ? "暂时无法核对原件，请刷新后重试。" : "Original identity unavailable. Refresh and retry.")
          : describeError(caught, language));
    } finally { if (mounted.current && current === request.current) setLocalBusy(false); }
  };
  const selectLocal = async () => {
    const picker = (window as Window & { showOpenFilePicker?: ReaderFilePicker }).showOpenFilePicker;
    if (!picker) { localInput.current?.click(); return; }
    try {
      const [handle] = await picker({ multiple: false, types: [{ description: "PDF", accept: { "application/pdf": [".pdf"] } }] });
      if (handle) await useLocalFile(await handle.getFile(), handle);
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === "AbortError") return;
      // Embedded/older browsers can expose the picker but disallow it.
      localInput.current?.click();
    }
  };
  const useOnline = async () => {
    if (sourceControlsLocked || localBusy) return;
    localOperation.current?.abort(); localPreferred.current = false;
    // The reading preference is session-local; retain the stable file association
    // so downloading again after an online rename reuses the same local original.
    if (!mounted.current) return;
    setLocalFile(undefined); setCachedOriginal(undefined); setLocalMessage("");
    await authorize();
  };
  async function cacheOriginal(scan?: (handle:string)=>Promise<void>) {
    if (!cache || cacheBusy || !authorization || sourceControlsLocked) return;
    setCacheBusy(true);
    setLocalMessage(zh ? "正在下载并核对原件…" : "Downloading and verifying the original…");
    try {
      const result = await cache.prepare(originalIdentity, true, resource.title);
      if (result.kind === "ready") {
        try {
          if (mounted.current && scan) await scan(result.handle);
        } finally {
          await cache.release(result.handle);
        }
      }
      if (!mounted.current) return;
      if (scan && result.kind === "ready") { localPreferred.current = true; await authorize(); }
      setLocalMessage(result.kind === "ready"
        ? result.offlineSaved
          ? (zh ? "已下载。断网也能阅读，最长 24 小时，之后联网一次即可续上。" : "Original cached for offline reading for up to 24 hours in this session. Reconnect to renew access when it expires.")
          : (zh ? "已下载，下次打开时直接使用。" : "Original cached. It will be used the next time you open it online.")
        : result.kind === "limit" && result.reason === "space"
          ? (zh ? "磁盘空间不足。缓存需要容纳完整原件并保留 512 MiB 可用空间。可继续在线阅读。" : "Not enough disk space. Caching needs room for the entire PDF plus 512 MiB of free space. You can keep reading online.")
        : result.kind === "limit" ? (zh ? "磁盘空间不够，或这份 PDF 超过 512 MB。" : "Check free disk space. Each cached PDF can be up to 512 MiB.")
          : result.kind === "busy" ? (zh ? "本机正在缓存另一份原件，请稍后重试。" : "Another original is being cached. Try again shortly.")
            : (zh ? "原件缓存失败，请重试。" : "The original could not be cached. Try again."));
    } catch {
      if (mounted.current) setLocalMessage(zh ? "原件缓存失败，请重试。" : "The original could not be cached. Try again.");
    } finally {
      if (mounted.current) setCacheBusy(false);
    }
  }
  async function copyDesktopPageLink() {
    const link = `ac://reader/v1/${resource.resourceId}/${resource.sourceId}/${page}`;
    try {
      await navigator.clipboard.writeText(link);
      if (mounted.current) setLocalMessage(zh ? "已复制当前 PDF 页的桌面链接。" : "Desktop link for this PDF page copied.");
    } catch {
      if (mounted.current) setLocalMessage(zh ? "未能复制桌面链接。" : "The desktop link could not be copied.");
    }
  }
  const sourceLabel = cachedSource ? (zh ? "本机缓存" : "Device cache") :
    localFile ? (zh ? "本地原件" : "Local original") : (zh ? "在线原件" : "Online original");
  useImperativeHandle(navigationRef, () => goToPage);
  // Start device lookup/authorization alongside reading progress. The saved
  // position must settle before any page can render or write back progress.
  if (!progressLoaded) return <div className="research-reader"><p className="research-reader-message" role="status">{c.readerLoading}</p></div>;
  return <section className="research-reader" aria-label={c.sourceView}>
    <div className="research-reader-content">
      {authorizing && !authorization && !cachedSource && <p role="status" className="research-reader-message">{c.readerLoading}</p>}
      {error !== null && <div className="research-reader-message" role="alert">
        {error instanceof ApiError && error.code === "preview_too_large" ? <>
          <p>{zh ? "这份 PDF 超过 512 MiB，无法在阅读器预览或保存离线缓存。可下载原件后用本地 PDF 软件打开。"
            : "This PDF exceeds the 512 MiB limit for preview and offline caching. Download the original to open it in a local PDF reader."}</p>
          {onDownloadReader && <button className="button button--small" type="button" onClick={() => void onDownloadReader(resource)
            .catch(caught => { if (mounted.current) setError(caught); })}>{c.downloadSource}</button>}
        </> : <>
          <p>{error instanceof ApiError && error.code === "concurrent_change" ? c.readerSourceChanged : describeError(error, language)}</p>
          <button className="button button--small" type="button" onClick={() => void authorize()}>{c.retryReader}</button>
        </>}
      </div>}
      {!authorization && !cachedSource && toolbarActions && <div className="research-reader-actions">{toolbarActions}</div>}
      {(authorization || cachedSource) && <PdfReader toolbarActions={toolbarActions} url={cachedSource || authorization?.sizeBytes ? `${resource.resourceId}:${resource.sourceId}:${documentEpoch}` : authorization!.url} remoteSource={!cachedSource && authorization?.sizeBytes ? { size: authorization.sizeBytes, getUrl: getRangeUrl } : undefined} localFile={cachedSource ?? localFile} title={resource.title} page={page} onPageChange={(next) => void goToPage(next)}
        contextIdentity={{ resourceId: resource.resourceId, sourceId: resource.sourceId, libraryId: resource.libraryId, ...(collectionId ? { collectionId } : {}) }}
        {...(v1Api ? { v1Api } : {})}
        deviceOcrHandle={cachedOriginal?.handle}
        {...(cache && !localFile && authorization && !sourceControlsLocked && { cacheForPageOcr: cacheOriginal, cachingForOcr: cacheBusy })}
        scholarGuard={scholarGuard} focusReading={focusReading} localOcr={localOcr && accountId ? { api: localOcr, accountId, libraryId: resource.libraryId, resourceId: resource.resourceId, sourceId: resource.sourceId } : undefined}
        highlights={highlights} onCreateHighlight={onCreateHighlight} onDeleteHighlight={onDeleteHighlight} onNewNote={onNewNote} onSaveEvidence={onSaveEvidence} onQuoteToDraft={onQuoteToDraft} sharedText={sharedText}
        navigationPending={authorizing || localBusy} onRetry={() => { void authorize().then((ok) => { if (ok) setDocumentEpoch((value) => value + 1); }); }} onDocumentLoaded={(count) => { pageCount.current = count; }}
        onPageRendered={(next) => callbacks.current.onPageRendered(next)} onPageUnavailable={() => callbacks.current.onPageUnavailable()} />}
    </div>
    <details ref={sourceMenu} className="research-reader-source-menu" onToggle={(event) => setSourceMenuOpen(event.currentTarget.open)}
      onKeyDown={(event) => { if (event.key === "Escape" && event.currentTarget.open) { event.preventDefault(); event.stopPropagation(); event.currentTarget.open = false; event.currentTarget.querySelector("summary")?.focus(); } }}><summary>{sourceLabel}<span>{zh ? "原件与下载" : "Source & download"}</span></summary><div className="research-reader-toolbar research-reader-file-actions">
      <input ref={localInput} type="file" accept="application/pdf,.pdf" hidden aria-label={zh ? "选择本地原件" : "Select local original"} onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void useLocalFile(file, null); }} />
      <span className="research-reader-source-kind">{sourceLabel}</span>
      {desktopHost()?.readerLink && <button className="button button--small button--quiet" type="button"
        disabled={(!authorization && !cachedSource) || page > (pageCount.current ?? 0)} onClick={() => void copyDesktopPageLink()}>
        {zh ? "复制当前页桌面链接" : "Copy desktop link for this page"}
      </button>}
      {cache && !cachedSource && <button className="button button--small button--quiet" type="button" disabled={cacheBusy || !authorization || sourceControlsLocked}
        onClick={() => void cacheOriginal()}>{zh ? "缓存到本机" : "Cache on this device"}</button>}
      <button className="button button--small button--quiet" type="button" disabled={authorizing || localBusy || sourceControlsLocked} onClick={() => localInput.current?.click()}>{zh ? "使用本地原件" : "Use local original"}</button>
      {typeof (window as Window & { showOpenFilePicker?: ReaderFilePicker }).showOpenFilePicker === "function" && <button className="button button--small button--quiet" type="button" disabled={authorizing || localBusy || sourceControlsLocked} onClick={() => void selectLocal()} title={zh ? "选择文件并记住读取授权，下次优先使用" : "Remember read access and prefer this file next time"}>{zh ? "关联并记住" : "Link and remember"}</button>}
      {(localFile || cachedSource) && <button className="button button--small button--quiet" type="button" disabled={authorizing || localBusy || sourceControlsLocked} onClick={() => void useOnline()}>{zh ? "切回在线原件" : "Use online original"}</button>}
      {linkStale && <span className="research-reader-expired" role="status">{c.readerExpired}</span>}
      {readerUrl && !linkStale && <a className="button button--small button--quiet" href={readerUrl} target="_blank" rel="noreferrer">{c.openNewTab}</a>}
      <button className="button button--small button--quiet" type="button" disabled={!authorization && !cachedSource} onClick={() => {
        const download = async () => { const source = authorization ?? await authorizeRef.current(resource); if (mounted.current) await source.download(); };
        void download().catch(caught => { if (mounted.current) setError(caught); });
      }}>{c.downloadSource}</button>
    </div></details>
    {localMessage && <p className="research-local-message" role="status">{localMessage}</p>}
  </section>;
}
