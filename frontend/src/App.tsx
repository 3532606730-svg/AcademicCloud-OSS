import { MAX_BULK_ITEMS } from "../../backend/src/drive/document-source.ts";
import { RecycledAttachmentNotice } from "./recycled-attachment.tsx";
import { isImeKey } from "./ime-key.ts";
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";

import {
  ApiError,
  type AcademicCloudApi,
  type Account,
  type BulkAction,
  type BulkItem,
  type DerivedMetadataJob,
  type LibraryHolding,
  type LibraryHoldingDetails,
  type LibrarySearchResult,
  type LibraryRecycleFile,
  type LibrarySummary,
  type MetadataCataloguingState,
  type EntriesResponse,
  type FileEntry,
  type FolderEntry,
  type FavoritesResponse,
  type RecycleResponse,
  type ScholarlyRecord,
  type ScholarlyRecordSummary,
} from "./api.ts";
import { uploadDirectly, uploadPartDirectly } from "./direct-upload.ts";
import { AnnouncementFeed } from "./announcements.tsx";
import { LibraryPageEnd } from "./library-page-end.tsx";
import { SharedLibraryPanel } from "./shared-library.tsx";
import { describeError, describePurgeError, formatCount, formatDate } from "./i18n.ts";
import { LanguageProvider, useLanguage, type Translator } from "./i18n-react.tsx";
import {
  ArrowLeftIcon,
  CloseIcon,
  FileIcon,
  FolderIcon,
  ImageIcon,
  LibraryIcon,
  MoreIcon,
  PanelRightIcon,
  PdfIcon,
  PlusIcon,
  StarIcon,
  TextIcon,
  UploadIcon,
} from "./icons.tsx";
import { calculateFileMd5 } from "./md5.ts";
import { formatBytes } from "./upload-metrics.ts";
import { ResourceDetailsDialog, BatchNamingDialog, BatchCatalogDialog, MetadataRecoveryDialog, CitationDialog, WorkspaceDialog, AiSettingsDialog, ResearchSourcesDialog, DatabaseDirectoryDialog, ResearchInboxDialog, ManuscriptWorkbench } from "./deferred-dialog.tsx";
import type { GlobalSearchDestinations } from "./global-search-dialog.tsx";
import { GlobalHybridSearchDialog } from "./global-search-dialog.tsx";
import { WorkstationHubDialog, type ActivityTab } from "./v1-workstation-hub.tsx";
import { LocalResearchDialog } from "./desktop-local-research.tsx";
import type { ManuscriptWorkbenchContext } from "./manuscript-workbench.tsx";
import { WritingProjectPicker } from "./writing-project-picker.tsx";
import { SharedOcrSelection } from "./catalogue-discovery-results.tsx";
import { catalogEdition, GlobalAssistantProvider, clearAssistantSession, useAssistantBroker, usePublishAssistantContext } from "./assistant-context.tsx";
import { ThemeProvider, useTheme } from "./theme.tsx";
import type { WorkspaceResource } from "./workspace-api.ts";
import { libraryHoldingDisplayTitle, libraryHoldingSecondaryLine } from "./library-display-title.ts";
import { canPreviewFile } from "../../backend/src/contracts/preview.ts";
import { LibrarySearchField, librarySearchResultToHolding, type LibrarySearchRequest } from "./library-search.tsx";
import type { TextPageTarget } from "./library-text-results.tsx";
import { clearCatalogReviewDrafts, type CatalogReviewSession } from "./catalog-review-draft.ts";
import { clearViewPreferences, readViewPreference, writeViewPreference, useWorkspaceLocation, type WorkspaceView } from "./view-context.ts";
import { PreviewDialog } from "./preview-dialog.tsx";
import { usePreviewController, type ResourceDetailsRequest } from "./preview-controller.ts";
import { AccountMenu, AppNavigation } from "./app-navigation.tsx";
import { useLibraryWorkspace, type WorkbenchLibraryContext } from "./library-workspace.ts";
import { LocalLibraryFolder } from "./local-library-folder.tsx";
import { loadLocalLibrary, saveDesktopAttachment, saveToLocalLibrary } from "./local-library.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import { LibraryWorkbenchView } from "./library-workbench-view.tsx";
import { LibraryResourceRelations } from "./library-resource-relations.tsx";
import type { RelatedHoldingSummary } from "./library-resource-relations-api.ts";
import { WorkbenchContextMenu, type WorkbenchMenuItem } from "./workbench-context-menu.tsx";
import { useResearchDocumentTabs } from "./research-tabs.ts";
import { authorizeResourceOriginal } from "./resource-original.ts";
import { WritingSourceOpen, writingSourceLocation, type OpenSourcePageTarget } from "./writing-source-navigation.ts";
import { readLiteratureDrop, type LiteratureSelection } from "./literature-files.ts";
import { PrivateResourceTags } from "./private-resource-tags.tsx";
import { RecentReadingShelf } from "./recent-reading-shelf.tsx";
import { WorkstationFrame } from "./workstation-shell.tsx";
import { holdingAttachment, ShareHoldingDialog, type ShareHoldingRequest } from "./share-holding.tsx";
import { WorkstationCommunication, WorkstationNotifications, type CommunicationTarget } from "./workstation-communication.tsx";
import { WorkbenchTopTabs } from "./workbench-top-tabs.tsx";
import { InTitleBar, WorkbenchTabsSlot } from "./workbench-tabs-slot.tsx";
import { RailList, useWorkbenchResearch } from "./workbench-research-nav.tsx";
import { ManuscriptTabStrip, useManuscriptTabList } from "./manuscript-tabs.tsx";
import { useWorkbenchCollections, WorkbenchCollectionsNavigation, WorkbenchCollectionPicker } from "./workbench-collections.tsx";
import type { ResearchRouteContext } from "./workspace.tsx";
import type { RecoverableFileHandle } from "./file-source-recovery.ts";
import { AuthShell } from "./auth-shell.tsx";
import { WorkstationReviewProvider } from "./workstation-review-provider.tsx";
import { OwnerAdministrationDialog, type OwnerAdministrationSection } from "./owner-administration.tsx";
import { LoadingRows } from "./workspace-feedback.tsx";
import { ActivityCenter, useActivityExpanded, type DownloadActivity, type DownloadTarget, type MetadataActivity } from "./activity-center.tsx";
import { PendingUploadSource } from "./pending-upload-source.tsx";
import { useUploadManager } from "./upload-manager.ts";
import { UserFacingError } from "./user-facing-error.ts";
import { desktopHost } from "./desktop-host.ts";
import { DeviceOriginalReader } from "./device-original-reader.tsx";
import { DesktopSyncControl } from "./desktop-sync.tsx";
import { DesktopSetupInvitation, useSetupInvitation } from "./desktop-setup-invitation.tsx";
import { DesktopWorkstationControl } from "./desktop-workstation-panel.tsx";

import { workstationCommands } from "../../desktop/src/workstation-commands.mjs";
import { desktopSettingsChanged, openDesktopPreferences, paletteShortcuts, useDesktopPreference } from "./desktop-preference-state.ts";
import { DesktopSplitter } from "./desktop-splitter.tsx";
import { CommandPalette, CommandPaletteTrigger } from "./command-palette.tsx";
import { workspacePaletteItems, workspaceTools, type WorkspaceCommandActions } from "./workspace-command-palette.ts";
import { ProjectCitationRegistration, type ProjectCitationCommand } from "./project-citation-command.ts";
import { withViewTransition } from "./motion.ts";
import { createWorkstationApi } from "./workstation-api-client.ts";
import { isWorkstationResearchRoute, readResearchLocation, researchLocation, validResearchId, workstationRoutes, type ResearchLocation } from "./workstation-routes.ts";

export { formatBytes } from "./upload-metrics.ts";

export interface AppProps {
  api?: AcademicCloudApi;
  workbench?: boolean;
  checksumFile?: typeof calculateFileMd5;
  directUpload?: typeof uploadDirectly;
  directPartUpload?: typeof uploadPartDirectly;
}

const LibraryIntake = lazy(() => import("./library-intake.tsx").then(module => ({ default: module.LibraryIntake })));
const AppearanceDialog = lazy(() => import("./desktop-preferences.tsx").then(module => ({ default: module.AppearanceDialog })));
const DesktopPreferences = lazy(() => import("./desktop-preferences.tsx").then(module => ({ default: module.DesktopPreferences })));
const ScholarlyStudioDialog = lazy(() => import("./scholarly-studio-dialog.tsx").then(module => ({ default: module.ScholarlyStudioDialog })));
const ResearchTaskHistoryDialog = lazy(() => import("./research-task-list.tsx").then(module => ({ default: module.ResearchTaskHistoryDialog })));
import type { ResearchTaskHistoryRequest } from "./research-task-list.tsx";
import type { ScholarlyStudioTab } from "./scholarly-studio-dialog.tsx";

export function App({
  api: injectedApi,
  workbench = false,
  checksumFile = calculateFileMd5,
  directUpload = uploadDirectly,
  directPartUpload = uploadPartDirectly,
}: AppProps) {
  const workstation = desktopHost()?.workstation;
  useSetupInvitation(workbench && workstation?.kind === "workspace" && workstation.firstRun === true);
  const motion = useDesktopPreference("motion", "system");
  const font = useDesktopPreference("font", "workbench");
  useLayoutEffect(() => {
    if (!workstation && !workbench) return;
    document.documentElement.dataset.desktopMotion = motion;
    document.documentElement.dataset.desktopFont = font;
    return () => {
      delete document.documentElement.dataset.desktopMotion;
      delete document.documentElement.dataset.desktopFont;
    };
  }, [workstation, workbench, motion, font]);
  return (
    <LanguageProvider>
      <ThemeProvider onModeChange={workstation?.kind === "workspace" ? workstation.setTheme : undefined}>
        {workstation?.kind === "preferences" ? <Suspense fallback={null}><DesktopPreferences injectedApi={injectedApi} /></Suspense> : <AuthShell api={injectedApi} createApi={createWorkstationApi}>
          {({ account, api, onSignedOut }) => (
            <GlobalAssistantProvider workspaceNavigation={workbench} key={account.id} accountId={account.id} api={api}>
              <WorkstationShell workbench={workbench} account={account} api={api} checksumFile={checksumFile}
                directUpload={directUpload} directPartUpload={directPartUpload}
                onSignedOut={(message) => { clearAssistantSession(account.id); onSignedOut(message); }} />
            </GlobalAssistantProvider>
          )}
        </AuthShell>}
      </ThemeProvider>
    </LanguageProvider>
  );
}

interface ResearchRouteRequest extends ResearchLocation {
  returnToManuscript?: boolean;
  sharedQuotation?: { accountId: string; selection: import("../../backend/src/contracts/shared-projects.ts").NamedQuotation };
  readerLinkId?: number;
  returnFocus: HTMLElement | null;
}

// Keep one-shot reader commands separate from the document currently displayed inside the research page.
function openResearchPage(request: ResearchRouteRequest | null) {
  return request ? { request, location: researchLocation(request) } : null;
}

function readResearchOverview(accountId: string): ResearchRouteContext {
  const saved = readViewPreference<Partial<ResearchRouteContext> | null>(accountId, "research-overview", null);
  const section = saved?.section === "collections" || saved?.section === "notes" ? saved.section : "reading";
  const collectionId = section === "collections" && validResearchId(saved?.collectionId) ? saved.collectionId : undefined;
  return { section, ...(collectionId ? { collectionId } : {}) };
}

const ACTIVITY_SUCCESS_DISMISS_MS = 8_000;
const METADATA_ACTIVITY_RELOAD_WINDOW_MS = 15 * 60_000;

type CitationRequest = {
  library: LibrarySummary;
  holding: LibraryHolding;
  returnFocus: HTMLElement | null;
} | {
  resource: WorkspaceResource & { libraryId: string };
  returnFocus: HTMLElement;
};

type ResourceScope = "account_folder" | "account_file" | "library_holding" | "library_recycle_holding";

type AccountSelectableEntry =
  | { scope: "account_folder"; item: FolderEntry }
  | { scope: "account_file"; item: FileEntry };

type SelectableEntry =
  | AccountSelectableEntry
  | { scope: "library_holding"; library: LibrarySummary; item: LibraryHolding }
  | { scope: "library_recycle_holding"; library: LibrarySummary; item: LibraryRecycleFile };

type MoveRequest =
  | { kind: "folder"; item: FolderEntry; returnFocus: HTMLElement | null }
  | { kind: "file"; item: FileEntry; returnFocus: HTMLElement | null }
  | { kind: "bulk"; items: AccountSelectableEntry[]; returnFocus: HTMLElement | null };

function selectionKey(scope: ResourceScope, id: string, libraryId?: string): string {
  return libraryId ? `${scope}:${libraryId}:${id}` : `${scope}:${id}`;
}

function keyForEntry(entry: SelectableEntry): string {
  switch (entry.scope) {
    case "account_folder": return selectionKey(entry.scope, entry.item.id);
    case "account_file": return selectionKey(entry.scope, entry.item.id);
    case "library_holding": return selectionKey(entry.scope, entry.item.file.id, entry.library.id);
    case "library_recycle_holding": return selectionKey(entry.scope, entry.item.file.id, entry.library.id);
  }
}

function isAccountEntry(entry: SelectableEntry): entry is AccountSelectableEntry {
  return entry.scope === "account_folder" || entry.scope === "account_file";
}

function toBulkItem(entry: AccountSelectableEntry): BulkItem {
  return entry.scope === "account_folder"
    ? { kind: "folder", id: entry.item.id, version: entry.item.version }
    : { kind: "file", id: entry.item.id, version: entry.item.version };
}

interface SelectionCapabilities {
  favoriteAdd: boolean;
  favoriteRemove: boolean;
  move: boolean;
  recycle: boolean;
  restore: boolean;
  permanentDelete: boolean;
  preview: boolean;
  download: boolean;
  rename: boolean;
}

function deriveSelectionCapabilities(
  entries: readonly SelectableEntry[],
  actorRole: Account["role"],
  favoriteFileIds: ReadonlySet<string>,
  favoriteFolderIds: ReadonlySet<string>,
): SelectionCapabilities {
  const none: SelectionCapabilities = {
    favoriteAdd: false,
    favoriteRemove: false,
    move: false,
    recycle: false,
    restore: false,
    permanentDelete: false,
    preview: false,
    download: false,
    rename: false,
  };
  if (entries.length === 0) return none;

  const favoriteState = entries.map((entry): boolean | null => {
    switch (entry.scope) {
      case "account_folder": return entry.item.state === "active" ? favoriteFolderIds.has(entry.item.id) : null;
      case "account_file": return entry.item.state === "active" ? favoriteFileIds.has(entry.item.id) : null;
      case "library_holding": return favoriteFileIds.has(entry.item.file.id);
      case "library_recycle_holding": return null;
    }
  });
  const allFavoriteEligible = favoriteState.every((state) => state !== null);
  const allAccountActive = entries.every((entry) => isAccountEntry(entry) && entry.item.state === "active");
  const allLibraryActive = entries.every((entry) => entry.scope === "library_holding");

  return {
    favoriteAdd: allFavoriteEligible && favoriteState.some((state) => state === false),
    favoriteRemove: allFavoriteEligible && favoriteState.every((state) => state === true),
    move: actorRole === "owner" && allAccountActive,
    recycle: actorRole === "owner" && (
      allAccountActive
      || (allLibraryActive && entries.every((entry) => entry.scope === "library_holding" && entry.library.role === "manager"))
    ),
    restore: entries.every((entry) => (
      (isAccountEntry(entry) && entry.item.state === "deleted")
      || (actorRole === "owner" && entry.scope === "library_recycle_holding" && entry.item.state !== "purging")
    )),
    permanentDelete: entries.every((entry) => (
      (isAccountEntry(entry) && entry.item.state === "deleted")
      || (actorRole === "owner" && entry.scope === "library_recycle_holding")
    )),
    preview: entries.every((entry) => entry.scope === "account_file" || entry.scope === "library_holding"),
    download: entries.every((entry) => entry.scope === "account_file" || entry.scope === "library_holding"),
    rename: actorRole === "owner" && allAccountActive,
  };
}

interface DropOverlayState {
  count: number | null;
}

const EMPTY_ENTRIES: EntriesResponse = { folder: null, folders: [], files: [] };
const EMPTY_RECYCLE: RecycleResponse = { folders: [], files: [] };
const EMPTY_LIBRARY_RECYCLE: { library: LibrarySummary | null; files: LibraryRecycleFile[] } = {
  library: null,
  files: [],
};

// Only genuine external FILE drags participate in the drop workflow. Text,
// link, and internal selection drags must pass through untouched.
function hasFileDrag(dataTransfer: DataTransfer | null): boolean {
  return dataTransfer !== null && Array.from(dataTransfer.types).includes("Files");
}

function countDirectoryItems(dataTransfer: DataTransfer): number {
  let directories = 0;
  for (const item of Array.from(dataTransfer.items ?? [])) {
    const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
    if (entry?.isDirectory) directories += 1;
  }
  return directories;
}

async function regularFileSourcesFrom(dataTransfer: DataTransfer): Promise<Array<{
  file: File;
  handle: RecoverableFileHandle | null;
}>> {
  const items = dataTransfer.items;
  if (!items || items.length === 0) {
    return Array.from(dataTransfer.files ?? []).map((file) => ({ file, handle: null }));
  }
  // Snapshot every item before the first await, while the drop is readable.
  const sources = await Promise.all(Array.from(items, async item => {
    if (item.kind !== "file") return null;
    const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
    if (entry && !entry.isFile) return null;
    const file = item.getAsFile?.();
    if (!file) return null;
    let handle: RecoverableFileHandle | null = null;
    const itemWithHandle = item as DataTransferItem & {
      getAsFileSystemHandle?: () => Promise<{ kind: string } & Partial<RecoverableFileHandle>>;
    };
    try {
      const candidate = await itemWithHandle.getAsFileSystemHandle?.();
      if (candidate?.kind === "file" && typeof candidate.getFile === "function") {
        handle = candidate as RecoverableFileHandle;
      }
    } catch {
      // Drag handle retention is optional; the in-memory File remains usable.
    }
    return { file, handle };
  }));
  return sources.filter(source => source !== null);
}

// During dragenter/dragover the browser's protected mode keeps
// DataTransfer.files empty until drop; only the item list may be enumerated.
// The overlay count therefore derives from file-kind items WITHOUT reading
// file contents. When no reliable count exists (no enumerable items, or no
// regular file among them) the count is omitted instead of lying "0 files".
function countFileDragItems(dataTransfer: DataTransfer): number | null {
  const items = dataTransfer.items;
  if (!items || items.length === 0) return null;
  let count = 0;
  for (const item of Array.from(items)) {
    if (item.kind !== "file") continue;
    const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
    if (entry && !entry.isFile) continue;
    count += 1;
  }
  return count > 0 ? count : null;
}

function WorkstationShell({
  workbench,
  account,
  api,
  checksumFile,
  directUpload,
  directPartUpload,
  onSignedOut,
}: {
  workbench: boolean;
  account: Account;
  api: AcademicCloudApi;
  checksumFile: typeof calculateFileMd5;
  directUpload: typeof uploadDirectly;
  directPartUpload: typeof uploadPartDirectly;
  onSignedOut: (message?: string) => void;
}) {
  const { language, t } = useLanguage();
  const desktop = desktopHost();
  const workstation = desktop?.workstation?.kind === "workspace" ? desktop.workstation : undefined;
  useEffect(() => {
    const manuscripts = desktop?.manuscripts;
    if (!manuscripts) return;
    const sync = () => { void manuscripts.sync().catch(() => {}); };
    sync();
    window.addEventListener("online", sync);
    return () => window.removeEventListener("online", sync);
  }, [account.id, desktop?.manuscripts]);
  const [pendingAnnotations, setPendingAnnotations] = useState<{ accountId: string; count: number } | null>(null);
  useEffect(() => {
    const offline = desktop?.offline;
    if (!offline?.syncSummary && !offline?.highlightSummary && !offline?.evidenceSummary) return;
    let active = true;
    const sync = () => {
      void Promise.all([
        offline.syncSummary?.().catch(() => null), offline.highlightSummary?.().catch(() => null),
        offline.evidenceSummary?.().catch(() => null),
      ]).then(([notes, highlights, evidence]) => {
        if (active) setPendingAnnotations({ accountId: account.id, count: (notes ?? 0) + (highlights ?? 0) + (evidence ?? 0) });
      });
    };
    sync();
    window.addEventListener("online", sync);
    return () => { active = false; window.removeEventListener("online", sync); };
  }, [account.id, desktop]);
  const catalogReviewSession = useMemo<CatalogReviewSession>(() => ({ accountId: account.id }), [account.id]);
  const workbenchHistoryGuard = useRef<() => boolean>(() => true);
  const writingGuardRef = useRef<() => boolean>(() => true);
  const registerWritingGuard = useCallback((guard: (() => boolean) | null) => {
    writingGuardRef.current = guard ?? (() => true);
  }, []);
  const { view, setView, path: savedPath, setPath } = useWorkspaceLocation(account.id, () => workbenchHistoryGuard.current());
  const projectWorkspace = view === "writing" || view === "projects";
  const path = workbench ? EMPTY_ENTRIES.folders : savedPath;
  const [entries, setEntries] = useState<EntriesResponse>(EMPTY_ENTRIES);
  const localDownloads = useRef(new Map<string, AbortController>());
  useEffect(() => () => { for (const controller of localDownloads.current.values()) controller.abort(); }, []);
  const [pending, setPending] = useState<FileEntry[]>([]);
  const [recycle, setRecycle] = useState<RecycleResponse>(EMPTY_RECYCLE);
  const [libraryRecycleRevision, setLibraryRecycleRevision] = useState(0);
  const [libraryRecycle, setLibraryRecycle] = useState(EMPTY_LIBRARY_RECYCLE);
  const [libraryRecycleLoading, setLibraryRecycleLoading] = useState(false);
  const [libraryRecycleError, setLibraryRecycleError] = useState<unknown>(null);
  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(new Set());
  const { libraryCatalogue, librarySearch, workbenchContextToRestore, reconcileLibraryCatalogue, reconcileLibrarySearch } =
    useLibraryWorkspace(account.id, setSelectedKeys);
  const librarySearchActive = librarySearch.active;
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | {thread:string;recipient:string}>("");
  useEffect(() => {
    if (!notice || error !== null) return;
    const timer = window.setTimeout(() => setNotice(""), 8_000);
    return () => window.clearTimeout(timer);
  }, [notice, error]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [metadataActivities, setMetadataActivities] = useState<MetadataActivity[]>([]);
  const [metadataDiscoveryUnavailable, setMetadataDiscoveryUnavailable] = useState(false);
  const [metadataPollingUnavailable, setMetadataPollingUnavailable] = useState(false);
  const [metadataStatusRevision, setMetadataStatusRevision] = useState(0);
  const [downloadActivities, setDownloadActivities] = useState<DownloadActivity[]>([]);
  const [activityExpanded, toggleActivityExpanded] = useActivityExpanded(account.id);
  const { preview, setPreview, previewRequest, openDocument } = usePreviewController(api, account.id, view, path);
  const [resourceDetailsRequest, setResourceDetailsRequest] = useState<ResourceDetailsRequest | null>(null);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [relationRevisions, setRelationRevisions] = useState<Record<string, number>>({});
  const [narrowWorkbench, setNarrowWorkbench] = useState(() => workbench && window.matchMedia("(max-width: 900px)").matches);
  const workbenchInspectorOpen = resourceDetailsRequest?.presentation === "panel";
  const [workbenchInspectorWidth, setWorkbenchInspectorWidth] = useState(() => {
    const saved = readViewPreference<unknown>(account.id, "inspector-width", 350);
    return typeof saved === "number" && Number.isFinite(saved) ? Math.max(290, Math.min(520, saved)) : 350;
  });
  const tagNavigationGuard = useRef<() => boolean>(() => true);
  const registerTagGuard = useCallback((guard: (() => boolean) | null) => { tagNavigationGuard.current = guard ?? (() => true); }, []);
  const inspectorGuard = useRef<() => boolean>(() => true);
  const registerInspectorGuard = useCallback((guard: (() => boolean) | null) => { inspectorGuard.current = guard ?? (() => true); }, []);
  const [workbenchMenu, setWorkbenchMenu] = useState<{ library: LibrarySummary; holding: LibraryHolding; x: number; y: number; trigger: HTMLElement } | null>(null);
  useEffect(() => {
    if (!workbench) return;
    const media = window.matchMedia("(max-width: 900px)");
    const change = (event: MediaQueryListEvent) => setNarrowWorkbench(event.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, [workbench]);
  useEffect(() => { if (workbench) writeViewPreference(account.id, "inspector-width", workbenchInspectorWidth); }, [account.id, workbench, workbenchInspectorWidth]);
  const workbenchLibrary = workbench && view === "library" && path.length === 0;
  // Keep an open editor in the same presentation across a viewport resize.
  // Moving it between the panel and modal trees would discard its draft.
  const inlineDetails = workbench && resourceDetailsRequest?.presentation === "panel";
  function leaveWorkbenchDetails(): boolean {
    if (!tagNavigationGuard.current()) return false;
    if (!workbench || !resourceDetailsRequest) return true;
    if (!inspectorGuard.current()) return false;
    setResourceDetailsRequest(null);
    setWorkbenchMenu(null);
    return true;
  }
  const [researchPage, setResearchPage] = useState(() => {
    const location = readResearchLocation(account.id, window.location.pathname, window.history.state);
    return openResearchPage(location && { ...location, returnFocus: null });
  });
  const researchRequest = researchPage?.request ?? null;
  const readerDocument = researchPage?.location.resourceId ? researchPage.location : null;
  const readerDocumentOpen = readerDocument !== null;
  const [writingTarget, setWritingTarget] = useState<{ projectId?: string | null; manuscriptId?: string | null } | null>(null);
  const [writingContext, setWritingContext] = useState<ManuscriptWorkbenchContext>({ projectId: null, projectTitle: null, manuscriptId: null, manuscriptTitle: null });
  const desktopSplit = !!desktop && readerDocumentOpen && view === "writing" && !researchRequest?.returnToManuscript &&
    !!(writingContext.manuscriptId ?? writingTarget?.manuscriptId);
  const lastDocument = useRef<string | null>(null);
  useEffect(() => { if (readerDocument) lastDocument.current = readerDocument.resourceId ?? null; }, [readerDocument]);
  const researchOverview = useMemo(() => readResearchOverview(account.id), [account.id, researchRequest]);
  const researchTabs = useResearchDocumentTabs(api.workspace, account.id, workbench);
  const workbenchCollections = useWorkbenchCollections(api.workspace, account.id, workbench, true);
  const [tabSlot, setTabSlot] = useState<HTMLElement | null>(null);
  const draftTabs = useManuscriptTabList(account.id);
  const [collectionPicker, setCollectionPicker] = useState<{ resourceIds: string[]; returnFocus: HTMLElement | null } | null>(null);
  useEffect(() => {
    const product = desktop ? "AcademicCloud Desktop" : "AcademicCloud";
    document.title = researchRequest ? `${t("workspace.title")} · ${product}` : product;
  }, [researchRequest, t, desktop]);
  const researchPageRef = useRef(researchPage);
  researchPageRef.current = researchPage;
  const researchGuardRef = useRef<() => boolean>(() => true);
  const registerResearchGuard = useCallback((guard: (() => boolean) | null) => {
    researchGuardRef.current = guard ?? (() => true);
  }, []);
  workbenchHistoryGuard.current = () => {
    const nextReader = readResearchLocation(account.id, window.location.pathname, window.history.state);
    const readerChanged = JSON.stringify(nextReader) !== JSON.stringify(researchPageRef.current?.location ?? null);
    const nextView = window.history.state?.academiccloudView?.view;
    const viewChanged = nextView !== view;
    if (readerChanged && researchPageRef.current && !researchGuardRef.current()) return false;
    if (!workbench || (!viewChanged && !readerChanged)) return true;
    const writingCovered = !!nextReader && (view === "projects" || (view === "writing" && (!desktop || !nextReader.resourceId)));
    if (projectWorkspace && (viewChanged || writingCovered) && !writingGuardRef.current()) return false;
    return collectionPicker !== null || leaveWorkbenchDetails();
  };
  useEffect(() => {
    const restore = () => {
      const next = readResearchLocation(account.id, window.location.pathname, window.history.state);
      const current = researchPageRef.current?.location ?? null;
      if (JSON.stringify(current) === JSON.stringify(next)) return;
      const apply = () => setResearchPage(openResearchPage(next && { ...next, returnFocus: null }));
      if (Boolean(current) !== Boolean(next) || current?.resourceId !== next?.resourceId) withViewTransition(apply, "view");
      else apply();
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [account.id]);
  function openResearch(request: ResearchRouteRequest): boolean {
    rememberWorkbenchScroll();
    if ((view === "projects" || (view === "writing" && (!desktop || !request.resourceId))) && !writingGuardRef.current()) return false;
    if (researchPageRef.current && !researchGuardRef.current()) return false;
    if (!leaveWorkbenchDetails()) return false;
    if (!researchPageRef.current) {
      const context = currentWorkbenchLibraryContext();
      workbenchContextToRestore.current = context;
      if (context) writeViewPreference(account.id, "workbench-library", context);
    }
    previewRequest.current++;
    if (!request.resourceId && !request.section && !request.collectionId) {
      const saved = readViewPreference<Record<string, unknown> | null>(account.id, "research-active", null);
      if (validResearchId(saved?.resourceId) && validResearchId(saved?.sourceId)) request = { ...request, resourceId: saved.resourceId, sourceId: saved.sourceId };
    }
    if (request.resourceId && request.sourceId) writeViewPreference(account.id, "research-active", { resourceId: request.resourceId, sourceId: request.sourceId });
    if (request.section) writeViewPreference(account.id, "research-overview", { section: request.section, ...(request.collectionId ? { collectionId: request.collectionId } : {}) });
    const current = window.history.state && typeof window.history.state === "object" ? window.history.state : {};
    const cleanState = { ...current };
    delete cleanState.academiccloudAssistant;
    delete cleanState.academiccloudDialog;
    delete cleanState.academiccloudDialogs;
    const fromDialog = Boolean(current.academiccloudDialog);
    const nextState = { ...cleanState, academiccloudResearch: { ...researchLocation(request), accountId: account.id, fromApp: true } };
    const apply = () => {
      assistantBroker?.leaveExpanded();
      const route = workstationRoutes(window.location.pathname).research;
      if (!current.academiccloudAssistant && (isWorkstationResearchRoute(window.location.pathname) || fromDialog)) window.history.replaceState(nextState, "", route);
      else window.history.pushState(nextState, "", route);
      setPreview(null);
      setResearchPage(openResearchPage(request));
    };
    if (!researchPageRef.current || researchPageRef.current.location.resourceId !== request.resourceId) withViewTransition(apply, "view");
    else apply();
    return true;
  }
  const lastDesktopReaderLink = useRef(0);
  const openDesktopReaderLink = useEffectEvent((link: { id: number; resourceId: string; sourceId: string; physicalPage: number | null }) => {
    openResearch({ resourceId: link.resourceId, sourceId: link.sourceId, ...(link.physicalPage ? { readerPage: link.physicalPage } : {}), readerLinkId: link.id, returnFocus: null });
  });
  useEffect(() => {
    const readerLink = desktop && api.workspace ? desktopHost()?.readerLink : undefined;
    if (!readerLink) return;
    let live = true;
    const receive = () => void readerLink.pending().then(link => {
      if (!live || !link || link.id <= lastDesktopReaderLink.current) return;
      lastDesktopReaderLink.current = link.id;
      readerLink.seen(link.id);
      openDesktopReaderLink(link);
    }).catch(() => {});
    const unsubscribe = readerLink.subscribe(receive);
    receive();
    return () => { live = false; unsubscribe(); };
  }, [api.workspace, desktop]);
  function closeResearch(): void {
    if (!isWorkstationResearchRoute(window.location.pathname)) { setResearchPage(null); return; }
    // Closing the source beside a manuscript leaves the manuscript where it is.
    if (!desktopSplit && window.history.state?.academiccloudResearch?.fromApp) {
      window.history.back();
      return;
    }
    withViewTransition(clearResearchRoute, "view");
  }
  function clearResearchRoute(): void {
    if (isWorkstationResearchRoute(window.location.pathname)) {
      const nextState = { ...(window.history.state ?? {}) };
      delete nextState.academiccloudResearch;
      window.history.replaceState(nextState, "", workstationRoutes(window.location.pathname).home);
    }
    setResearchPage(null);
  }
  const [citationRequest, setCitationRequest] = useState<CitationRequest | null>(null);
  const [batchNamingRequest, setBatchNamingRequest] = useState<{ library: LibrarySummary; holdings: LibraryHolding[] } | null>(null);
  const [batchCatalogRequest, setBatchCatalogRequest] = useState<{ library: LibrarySummary; holdings: LibraryHolding[]; historyOnly?: boolean } | null>(null);
  const [metadataRecoveryRequest, setMetadataRecoveryRequest] = useState<{
    library: LibrarySummary;
    holdings: LibraryHolding[];
    returnFocus: HTMLElement;
  } | null>(null);
  const [moveRequest, setMoveRequest] = useState<MoveRequest | null>(null);
  const [dropOverlay, setDropOverlay] = useState<DropOverlayState | null>(null);
  const [favorites, setFavorites] = useState<FavoritesResponse | null>(null);
  const [favoritesError, setFavoritesError] = useState<unknown>(null);
  const [favoriteFileIds, setFavoriteFileIds] = useState<ReadonlySet<string>>(new Set());
  const [favoriteFolderIds, setFavoriteFolderIds] = useState<ReadonlySet<string>>(new Set());
  const [administration, setAdministration] = useState<{ section: OwnerAdministrationSection; trigger: HTMLElement } | null>(null);
  const [aiSettingsTrigger, setAiSettingsTrigger] = useState<HTMLElement | null>(null);
  const [sourcesTrigger, setSourcesTrigger] = useState<HTMLElement | null>(null);
  const [submittedSearch, setSubmittedSearch] = useState<string | null>(null);
  const syncButton = useRef<HTMLButtonElement>(null);
  const [appearanceTrigger, setAppearanceTrigger] = useState<HTMLElement | null>(null);
  const [intake, setIntake] = useState<{ folderId: string | null; selection?: Promise<LiteratureSelection> } | null>(null);
  const [shareHolding, setShareHolding] = useState<ShareHoldingRequest | null>(null);
  const [discussionTarget, setDiscussionTarget] = useState<CommunicationTarget | null>(null);
  const [librarySearchRequest, setLibrarySearchRequest] = useState<LibrarySearchRequest>();
  const [globalSearchTrigger, setGlobalSearchTrigger] = useState<HTMLElement | null>(null);
  const [deviceRead,setDeviceRead]=useState<{accountId:string;key:string;page:number}|null>(null);
  const [activityTab, setActivityTab] = useState<ActivityTab | null>(null);
  const [researchToolTrigger, setResearchToolTrigger] = useState<HTMLElement | null>(null);
  const [studioTab, setStudioTab] = useState<{tab:ScholarlyStudioTab;projectId:string|null} | ResearchTaskHistoryRequest | null>(null);
  const [databasesTrigger, setDatabasesTrigger] = useState<HTMLElement | null>(null);
  const [inboxTrigger, setInboxTrigger] = useState<HTMLElement | null>(null);
  const [paletteTrigger, setPaletteTrigger] = useState<HTMLElement | null>(null);
  const { mode: themeMode, setMode: setThemeMode } = useTheme();
  const [newProjectRequest, requestNewProject] = useState(0);
  const [newDraftRequest, requestNewDraft] = useState(0);
  const [researchHomeRevision, setResearchHomeRevision] = useState(0);
  const [writingRevision, setWritingRevision] = useState(0);
  const [bibliographyRequest, setBibliographyRequest] = useState(0);
  const [researchRevision, setResearchRevision] = useState(0);
  const noteResearchChange = useCallback(() => setResearchRevision(value => value + 1), []);
  const ownResearch = useWorkbenchResearch(api, workbench, `${researchRevision}:${writingRevision}:${researchHomeRevision}`);
  const setDraftTabs = draftTabs.setTabs;
  useEffect(() => { // Tabs restored at start only know their identifiers.
    setDraftTabs(tabs => tabs.some(tab => !tab.title) ? tabs.map(tab => {
      const title = tab.title ?? ownResearch.drafts.find(draft => draft.id === tab.id)?.title;
      return title ? { ...tab, title } : tab;
    }) : tabs);
  }, [ownResearch.drafts, setDraftTabs]);
  const [citationCommand, setCitationCommand] = useState<ProjectCitationCommand | null>(null);
  const [writingPickerRequest, setWritingPickerRequest] = useState<{
    mode: "link_source" | "save_evidence";
    libraryId: string | null;
    fileId: string;
    sourceId?: string;
    sourceTitle: string;
    initialPage?: number | null;
    initialQuote?: string;
    initialNote?: string;
    initialLocator?: string | null;
    initialKind?: "primary_quote" | "note";
    returnFocus?: HTMLElement | null;
  } | null>(null);
  const assistantBroker = useAssistantBroker();

  const [pendingContributionCount, setPendingContributionCount] = useState(0);
  const [ocrRevision,setOcrRevision]=useState(0);
  const ocrInbox={ocrRevision,...(account.role==="owner" && {onReviewOcr:(trigger:HTMLElement)=>setAdministration({section:"ocr-retention",trigger})})};
  const [announcementRevision, setAnnouncementRevision] = useState(0);
  const dragDepthRef = useRef(0);
  const preservedSelectionRef = useRef<ReadonlySet<string> | null>(null);
  const newFolderTriggerRef = useRef<HTMLButtonElement>(null);
  const workspaceRef = useRef<HTMLElement>(null);
  const workbenchScroll = useRef<number | null>(null);
  function rememberWorkbenchScroll() {
    if (workbench && !researchPageRef.current && workspaceRef.current && workspaceRef.current.clientHeight > 0) workbenchScroll.current = workspaceRef.current.scrollTop;
  }
  useLayoutEffect(() => {
    const workspace = workspaceRef.current;
    if (!workbench || researchRequest || workbenchScroll.current === null || !workspace?.querySelector(".library-workbench-table")) return;
    workspace.scrollTop = workbenchScroll.current;
    workbenchScroll.current = null;
  }, [workbench, researchRequest, libraryCatalogue, librarySearch, loading]);
  const navigationRef = useRef<HTMLElement>(null);
  const activityCenterRef = useRef<HTMLElement>(null);
  const currentFolderId = path.at(-1)?.id ?? null;

  useEffect(() => {
    const library = libraryCatalogue.library;
    if (account.role !== "owner" || !library || library.role !== "manager") {
      setPendingContributionCount(0);
      return;
    }
    let cancelled = false;
    api.listLibraryContributions(library.id).then((contributions) => {
      if (!cancelled) setPendingContributionCount(contributions.filter((item) => item.state === "submitted").length);
    }, () => {
      if (!cancelled) setPendingContributionCount(0);
    });
    return () => { cancelled = true; };
  }, [account.role, api, libraryCatalogue.library?.id, revision]);

  const favoriteFolders = workbench ? [] : favorites?.folders ?? [];
  const favoriteFiles = workbench ? [] : favorites?.files ?? [];
  const favoriteLibraryHoldings = favorites?.libraryHoldings ?? [];
  const searchingLibrary = view === "library" && path.length === 0 && librarySearchActive;
  const visibleSelectableEntries: SelectableEntry[] = view === "library"
    ? [
        ...(!workbench && !searchingLibrary ? entries.folders.map((item): SelectableEntry => ({ scope: "account_folder", item })) : []),
        ...(!workbench && !searchingLibrary ? entries.files.map((item): SelectableEntry => ({ scope: "account_file", item })) : []),
        ...(path.length === 0 && libraryCatalogue.library
          ? (searchingLibrary ? librarySearch.holdings : libraryCatalogue.holdings).map((item): SelectableEntry => ({
              scope: "library_holding",
              library: libraryCatalogue.library!,
              item,
            }))
          : []),
      ]
    : view === "favorites" && favorites !== null
      ? [
          ...favoriteFolders.map((item): SelectableEntry => ({ scope: "account_folder", item })),
          ...favoriteFiles.map((item): SelectableEntry => ({ scope: "account_file", item })),
          ...favoriteLibraryHoldings.map(({ library, holding }): SelectableEntry => ({
            scope: "library_holding",
            library,
            item: holding,
          })),
        ]
      : view === "recycle"
        ? [
            ...recycle.folders.map((item): SelectableEntry => ({ scope: "account_folder", item })),
            ...recycle.files.map((item): SelectableEntry => ({ scope: "account_file", item })),
            ...(libraryRecycle.library
              ? libraryRecycle.files.map((item): SelectableEntry => ({
                  scope: "library_recycle_holding",
                  library: libraryRecycle.library!,
                  item,
                }))
              : []),
          ]
        : [];
  const selectedEntries = visibleSelectableEntries.filter((entry) =>
    selectedKeys.has(keyForEntry(entry)));
  const catalogueLibrary = libraryCatalogue.library;
  const canCatalogue = catalogueLibrary?.role === "manager" && (!catalogueLibrary.isDefault || account.role === "owner");
  const catalogueSelection = selectedEntries.flatMap(entry => entry.scope === "library_holding" &&
    entry.library.id === catalogueLibrary?.id && entry.item.file.mediaType?.toLowerCase() === "application/pdf" ? [entry.item] : []);
  const openBatchCatalog = view === "library" && account.role === "owner" && canCatalogue &&
    catalogueSelection.length === selectedEntries.length && (api.previewCatalogSuggestions || api.createCatalogBatchExportRequest) &&
    api.previewCatalogBatchResults && api.applyCatalogBatchResults
    ? () => setBatchCatalogRequest({library: catalogueLibrary, holdings: catalogueSelection}) : undefined;
  const selectionCapabilities = deriveSelectionCapabilities(
    selectedEntries,
    account.role,
    favoriteFileIds,
    favoriteFolderIds,
  );

  function currentWorkbenchLibraryContext(): WorkbenchLibraryContext | null {
    const library = libraryCatalogue.library;
    if (!workbenchLibrary || !library || !librarySearch.identity) return null;
    const prefix = selectionKey("library_holding", "", library.id);
    const selectedIds = [...selectedKeys].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
    const activeId = resourceDetailsRequest?.library.id === library.id && selectedIds.includes(resourceDetailsRequest.holding.file.id)
      ? resourceDetailsRequest.holding.file.id : null;
    return { libraryId: library.id, searchIdentity: librarySearch.identity, selectedIds, activeId };
  }

  useEffect(() => {
    const library = libraryCatalogue.library;
    if (!workbenchLibrary || researchRequest || !library || !librarySearch.identity || preview || citationRequest) return;
    const saved = workbenchContextToRestore.current;
    if (saved) {
      if (!(searchingLibrary ? librarySearch.ready : libraryCatalogue.ready)) return;
      if (saved.libraryId !== library.id || saved.searchIdentity !== librarySearch.identity) {
        workbenchContextToRestore.current = null;
        writeViewPreference(account.id, "workbench-library", null);
        return;
      }
      // Stored IDs are navigation intent only. Rebuild from this account's
      // fresh authorized browse/search response, never from saved row content.
      const holdings = searchingLibrary ? librarySearch.holdings : libraryCatalogue.holdings;
      const selected = holdings.filter((holding) => saved.selectedIds.includes(holding.file.id));
      workbenchContextToRestore.current = null;
      const prefix = selectionKey("library_holding", "", library.id);
      setSelectedKeys((current) => new Set([...current].filter((key) => !key.startsWith(prefix))
        .concat(selected.map((holding) => selectionKey("library_holding", holding.file.id, library.id)))));
      if (selected.length === 0) {
        writeViewPreference(account.id, "workbench-library", null);
        return;
      }
      const active = selected.find((holding) => holding.file.id === saved.activeId);
      if (active) setResourceDetailsRequest({ library, holding: active, returnFocus: null,
        presentation: narrowWorkbench ? "dialog" : "panel" });
      return;
    }
    writeViewPreference(account.id, "workbench-library", currentWorkbenchLibraryContext());
  }, [account.id, workbenchLibrary, researchRequest, libraryCatalogue, librarySearch, searchingLibrary, selectedKeys, resourceDetailsRequest, narrowWorkbench, preview, citationRequest]);

  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    // A change the researcher confirmed in the assistant is written. The open list and details may show older titles.
    const committed = () => { setCatalogRevision((value) => value + 1); refresh(); };
    window.addEventListener("academiccloud:operation-committed", committed);
    return () => window.removeEventListener("academiccloud:operation-committed", committed);
  }, [refresh]);
  const upload = useUploadManager({
    api, checksumFile, directUpload, directPartUpload, currentFolderId, setError, setNotice, refresh,
    successDismissMs: ACTIVITY_SUCCESS_DISMISS_MS,
  });
  const { jobs, uploadPickerFallbackAvailable, setUploadPickerFallbackAvailable, sourceRecoveryFallbacks,
    uploadInputRef, enqueueFile, chooseFreshFiles, abortUploads } = upload;
  const recordMetadataActivity = useCallback((
    library: LibrarySummary,
    holding: LibraryHolding,
    job: DerivedMetadataJob,
    authoritativeState?: MetadataCataloguingState,
  ) => {
    setMetadataActivities((current) => [
      {
        library,
        holding,
        job,
        state: authoritativeState ?? (job.state === "succeeded" ? "extraction_only" : job.state),
      },
      ...current.filter((activity) => activity.library.id !== library.id || activity.holding.file.id !== holding.file.id),
    ]);
  }, []);
  const handleResourceSuggestionJobChange = useCallback((
    job: DerivedMetadataJob,
    authoritativeState?: MetadataCataloguingState,
  ) => {
    if (!resourceDetailsRequest) return;
    recordMetadataActivity(resourceDetailsRequest.library, resourceDetailsRequest.holding, job, authoritativeState);
  }, [recordMetadataActivity, resourceDetailsRequest]);

  // Reload-safe Job Core discovery. The API client bounds each authorized batch.
  useEffect(() => {
    const library = libraryCatalogue.library;
    if (!library || !api.getLatestLibraryMetadataSuggestionStates || libraryCatalogue.holdings.length === 0) {
      setMetadataDiscoveryUnavailable(false);
      return;
    }
    const controller = new AbortController();
    const holdingsByFileId = new Map(libraryCatalogue.holdings.map((holding) => [holding.file.id, holding]));
    void api.getLatestLibraryMetadataSuggestionStates(
      library.id,
      libraryCatalogue.holdings.map((holding) => holding.file.id),
      controller.signal, "activity",
    ).then((states) => {
      if (controller.signal.aborted) return;
      setMetadataDiscoveryUnavailable(false);
      const visible = states.flatMap((summary) => {
        const job = summary.job;
        const holding = holdingsByFileId.get(summary.fileId);
        if (!job || !holding) return [];
        const terminalAt = job.finishedAt ? new Date(job.finishedAt).getTime() : 0;
        const recent = terminalAt > 0 && Date.now() - terminalAt <= METADATA_ACTIVITY_RELOAD_WINDOW_MS;
        return job.state === "queued" || job.state === "running" || recent
          ? [{ library, holding, job, state: summary.state }]
          : [];
      });
      setMetadataActivities((current) => {
        const discoveredResources = new Set(visible.map((activity) => `${activity.library.id}\u0000${activity.holding.file.id}`));
        return [
          ...visible,
          ...current.filter((activity) => !discoveredResources.has(`${activity.library.id}\u0000${activity.holding.file.id}`)),
        ];
      });
    }, (error) => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 404) {
        setMetadataActivities(current => current.filter(task => task.library.id !== library.id));
      }
      setMetadataDiscoveryUnavailable(true);
    });
    return () => controller.abort();
  }, [api, libraryCatalogue, metadataStatusRevision]);

  useEffect(() => {
    if (!api.getLatestLibraryMetadataSuggestionStates) return;
    const active = metadataActivities.filter(({ job }) => job.state === "queued" || job.state === "running");
    if (active.length === 0) {
      setMetadataPollingUnavailable(false);
      return;
    }
    const controller = new AbortController();
    let timer: number;
    const groups = Map.groupBy(active, activity => activity.library.id);
    const poll = async () => {
      const updates = new Map<MetadataActivity, MetadataActivity | null>();
      let unavailable = false;
      for (const [libraryId, tasks] of groups) {
        if (controller.signal.aborted) return;
        try {
          const states = await api.getLatestLibraryMetadataSuggestionStates!(
            libraryId, tasks.map(task => task.holding.file.id), controller.signal, "activity",
          );
          const byFileId = new Map(states.map(summary => [summary.fileId, summary]));
          for (const task of tasks) {
            const summary = byFileId.get(task.holding.file.id);
            updates.set(task, summary?.job ? { ...task, job: summary.job, state: summary.state } : null);
          }
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) {
            for (const task of metadataActivities) if (task.library.id === libraryId) updates.set(task, null);
          } else unavailable = true;
        }
      }
      if (controller.signal.aborted) return;
      setMetadataPollingUnavailable(unavailable);
      if (!updates.size) {
        timer = window.setTimeout(poll, 5_000);
        return;
      }
      // Never replace a new attempt with a response for an older task.
      setMetadataActivities(current => current.flatMap(task => {
        const update = updates.get(task);
        return update === null ? [] : [update ?? task];
      }));
    };
    timer = window.setTimeout(poll, 2_000);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [api, metadataActivities, metadataStatusRevision]);

  const completedUntil = useRef(new Map<string, number>());
  useEffect(() => {
    // A different job may keep polling for hours. Do not restart the display time of completed jobs.
    const now = Date.now();
    const deadlines = new Map<string, number>();
    let next = Infinity;
    for (const { job } of metadataActivities) {
      if (job.state !== "succeeded") continue;
      const until = completedUntil.current.get(job.id) ?? now + ACTIVITY_SUCCESS_DISMISS_MS;
      deadlines.set(job.id, until);
      next = Math.min(next, until);
    }
    completedUntil.current = deadlines;
    if (!deadlines.size) return;
    const timer = window.setTimeout(() => {
      const at = Date.now();
      setMetadataActivities(current => current.filter(({ job }) =>
        job.state !== "succeeded" || (deadlines.get(job.id) ?? Infinity) > at));
    }, Math.max(0, next - now));
    return () => window.clearTimeout(timer);
  }, [metadataActivities]);

  useEffect(() => {
    const startedIds = downloadActivities.filter(activity => activity.phase === "started" || activity.phase === "completed").map(activity => activity.id);
    if (startedIds.length === 0) return;
    const timer = window.setTimeout(() => {
      setDownloadActivities((current) => current.filter((activity) => !startedIds.includes(activity.id)));
    }, ACTIVITY_SUCCESS_DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [downloadActivities]);

  const selectionLocation = useRef({ currentFolderId, view });
  useEffect(() => {
    if (selectionLocation.current.currentFolderId !== currentFolderId || selectionLocation.current.view !== view) {
      workbenchContextToRestore.current = null;
      writeViewPreference(account.id, "workbench-library", null);
      selectionLocation.current = { currentFolderId, view };
    }
    if (preservedSelectionRef.current) {
      setSelectedKeys(preservedSelectionRef.current);
      preservedSelectionRef.current = null;
    } else {
      setSelectedKeys(new Set());
    }
  }, [account.id, currentFolderId, revision, view]);

  // Server-backed favorites: the API response is the single source of truth
  // (never localStorage). The lifecycle is VIEW-AWARE so entering Favorites
  // always gives a real opportunity to obtain current data — a previous
  // failure can never strand the Favorites page in permanent loading.
  //  - library:     load/refetch for star state (revision reconciles)
  //  - favorites:   load/refetch as the real Favorites view
  //  - pending/recycle: no Favorites fetch at all
  // Failures live in a dedicated state shown only inside the Favorites view
  // (no cross-view error leaks); aborted requests are silently discarded.
  useEffect(() => {
    if (view !== "library" && view !== "favorites") return;
    const controller = new AbortController();
    setFavoritesError(null);
    api.listFavorites(controller.signal).then(
      (response) => {
        setFavorites(response);
        setFavoriteFileIds(new Set([
          ...response.files.map((file) => file.id),
          ...(response.libraryHoldings ?? []).map(({ holding }) => holding.file.id),
        ]));
        setFavoriteFolderIds(new Set(response.folders.map((folder) => folder.id)));
      },
      (caught: unknown) => {
        if (!(caught instanceof DOMException && caught.name === "AbortError")) {
          setFavoritesError(caught);
        }
      },
    );
    return () => controller.abort();
  }, [api, revision, view]);

  // Global external-file-drop protection: ONLY the Library workspace (in
  // library view) may defer to the workspace upload handler. Every other
  // genuine external file drop anywhere in the app — including the workspace
  // while viewing Favorites/Pending/Recycle — is prevented from browser
  // navigation and never enqueues. Text/link/internal drags are untouched.
  useEffect(() => {
    const onDragOver = (event: DragEvent) => {
      if (!hasFileDrag(event.dataTransfer)) return;
      event.preventDefault();
    };
    const onDrop = (event: DragEvent) => {
      if (!hasFileDrag(event.dataTransfer)) return;
      if (view === "library" && workspaceRef.current?.contains(event.target as Node)) return; // workspace uploads
      // Silent: browser navigation is prevented, nothing enqueues, and no
      // descriptive notice renders (zero-copy policy).
      event.preventDefault();
    };
    document.addEventListener("dragover", onDragOver);
    document.addEventListener("drop", onDrop);
    return () => {
      document.removeEventListener("dragover", onDragOver);
      document.removeEventListener("drop", onDrop);
    };
  }, [view]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    // A partial batch refreshes its remaining selection. Keep the actionable
    // attachment conflict until the next action, dismissal or view change.
    setError((previous: unknown) => view === "recycle" && previous instanceof ApiError &&
      previous.recycledAttachment ? previous : null);

    // Explicit four-way request state machine: the Favorites view owns its
    // listFavorites lifecycle and must NEVER fall through to listRecycle.
    const request: Promise<void> = view === "library" && !workbench
      ? api.listEntries(currentFolderId, controller.signal).then((value) => { if (!controller.signal.aborted) setEntries(value); })
      : view === "pending"
        ? api.listPending(currentFolderId, controller.signal).then((value) => { if (!controller.signal.aborted) setPending(value); })
        : view === "recycle"
          ? api.listRecycle(controller.signal).then((value) => { if (!controller.signal.aborted) setRecycle(value); })
          : Promise.resolve();

    request.catch((caught: unknown) => {
      if (controller.signal.aborted) return;
      if (currentFolderId && caught instanceof ApiError && caught.code === "not_found") {
        setPath([]);
      }
      if (!(caught instanceof DOMException && caught.name === "AbortError")) {
        setError(caught);
      }
    }).finally(() => {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    });

    return () => controller.abort();
  }, [api, currentFolderId, revision, view, workbench]);

  useEffect(() => {
    if (view !== "recycle") {
      setLibraryRecycle(EMPTY_LIBRARY_RECYCLE);
      setLibraryRecycleLoading(false);
      setLibraryRecycleError(null);
      return;
    }

    const controller = new AbortController();
    setLibraryRecycleLoading(true);
    setLibraryRecycleError(null);

    void (async () => {
      try {
        const libraries = await api.listLibraries(controller.signal);
        const manageable = libraries.filter((library) => library.role === "manager");
        const library = manageable.find((item) => item.isDefault) ?? manageable[0] ?? null;
        if (!library) {
          if (!controller.signal.aborted) setLibraryRecycle(EMPTY_LIBRARY_RECYCLE);
          return;
        }
        const files = await api.listLibraryRecycle(library.id, controller.signal);
        if (!controller.signal.aborted) setLibraryRecycle({ library, files });
      } catch (caught: unknown) {
        if (!(caught instanceof DOMException && caught.name === "AbortError") && !controller.signal.aborted) {
          setLibraryRecycleError(caught);
          setLibraryRecycle(EMPTY_LIBRARY_RECYCLE);
        }
      } finally {
        if (!controller.signal.aborted) setLibraryRecycleLoading(false);
      }
    })();

    return () => controller.abort();
  }, [api, revision, view, libraryRecycleRevision]);

  async function signOut() {
    if (projectWorkspace && !writingGuardRef.current()) return;
    if (!leaveWorkbenchDetails()) return;
    // Sign-out is also reachable from the My research header; unsaved notes get the same guard as navigation.
    if (researchPageRef.current && !researchGuardRef.current()) return;
    setBusyId("logout");
    abortUploads();
    for (const controller of localDownloads.current.values()) controller.abort();
    try {
      const result = await api.logout();
      clearCatalogReviewDrafts(account.id);
      clearViewPreferences(account.id);
      onSignedOut(result?.deviceSignedOut && result.cloudSession === "unconfirmed" ? "device_signed_out" : undefined);
    } catch (caught: unknown) {
      setError(caught);
    } finally {
      setBusyId(null);
    }
  }

  async function runAction(id: string, successMessage: string, action: () => Promise<unknown>): Promise<boolean> {
    setBusyId(id);
    setError(null);
    setNotice("");
    try {
      await action();
      setNotice(successMessage);
      refresh();
      return true;
    } catch (caught: unknown) {
      setError(caught);
      return false;
    } finally {
      setBusyId(null);
    }
  }

  function toggleSelection(entry: SelectableEntry): void {
    workbenchContextToRestore.current = null;
    const key = keyForEntry(entry);
    setSelectedKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else if (next.size < MAX_BULK_ITEMS) next.add(key);
      return next;
    });
  }

  async function runBulk(action: BulkAction, destinationFolderId?: string | null): Promise<void> {
    if (selectedEntries.length === 0) return;
    const accountEntries = selectedEntries.filter(isAccountEntry);
    if (accountEntries.length !== selectedEntries.length) throw new Error("account bulk received a Library resource");
    setBusyId("bulk");
    setError(null);
    setNotice("");
    try {
      await api.bulkOperation({
        action,
        items: accountEntries.map(toBulkItem),
        ...(action === "move" ? { destinationFolderId: destinationFolderId ?? null } : {}),
      });
      setSelectedKeys(new Set());
      setNotice(t("bulk.completed", { count: selectedEntries.length }));
      refresh();
    } catch (caught: unknown) {
      // Every RF-BULK01 action is atomic. Keep the selection so the user can
      // inspect/retry it, and state explicitly that no selected item changed.
      setError(caught);
      setNotice(t("bulk.failedAtomic"));
      throw caught;
    } finally {
      setBusyId(null);
    }
  }

  function refreshPreservingSelection(keys: ReadonlySet<string>): void {
    rememberWorkbenchScroll();
    preservedSelectionRef.current = keys;
    refresh();
  }

  async function runFavoriteSelection(favorite: boolean): Promise<void> {
    if (selectedEntries.length === 0) return;
    setBusyId("bulk");
    setError(null);
    setNotice("");
    try {
      const changes = selectedEntries.flatMap((entry) => {
        if (entry.scope === "account_folder") return favoriteFolderIds.has(entry.item.id) === favorite ? [] : [() => api.setFolderFavorite(entry.item.id, favorite)];
        const fileId = entry.scope === "account_file" ? entry.item.id : entry.scope === "library_holding" ? entry.item.file.id : null;
        return fileId === null || favoriteFileIds.has(fileId) === favorite ? [] : [() => api.setFileFavorite(fileId, favorite)];
      });
      while (changes.length) await Promise.all(changes.splice(0, 6).map((change) => change()));
      setSelectedKeys(new Set());
      setNotice(t("bulk.completed", { count: selectedEntries.length }));
      refresh();
    } catch (caught: unknown) {
      setError(caught);
      refreshPreservingSelection(new Set(selectedEntries.map(keyForEntry)));
    } finally {
      setBusyId(null);
    }
  }

  async function recycleSelected(): Promise<void> {
    if (!leaveWorkbenchDetails()) return;
    if (!selectionCapabilities.recycle || selectedEntries.length === 0) return;
    if (!window.confirm(t(selectedEntries[0]?.scope === "library_holding" ? "bulk.sharedRecycle" : "bulk.recycleConfirm", { count: selectedEntries.length }))) return;
    const accountEntries = selectedEntries.filter(isAccountEntry);
    if (accountEntries.length === selectedEntries.length) {
      if (accountEntries.length === 1 && accountEntries[0]?.scope === "account_folder") {
        await runAction(accountEntries[0].item.id, t("folder.moved"), () => api.deleteFolder(accountEntries[0]!.item.id));
        return;
      }
      await runBulk("recycle");
      return;
    }

    setBusyId("bulk");
    setError(null);
    setNotice("");
    const completed = new Set<string>();
    try {
      for (const entry of selectedEntries) {
        if (entry.scope !== "library_holding") throw new Error("mixed recycle selection is not supported");
        await api.recycleLibraryHolding(entry.library.id, entry.item.file.id, entry.item.version);
        completed.add(keyForEntry(entry));
      }
      setSelectedKeys(new Set());
      setNotice(t("bulk.completed", { count: completed.size }));
      refresh();
    } catch (caught: unknown) {
      setError(caught);
      setNotice(t("bulk.partialCompleted", { completed: completed.size, total: selectedEntries.length }));
      refreshPreservingSelection(new Set(selectedEntries.map(keyForEntry).filter((key) => !completed.has(key))));
    } finally {
      setBusyId(null);
    }
  }

  async function restoreSelectedRecycle(): Promise<void> {
    if (!selectionCapabilities.restore || selectedEntries.length === 0) return;
    if (selectedEntries.every(isAccountEntry)) {
      await runBulk("restore");
      return;
    }
    setBusyId("bulk");
    setError(null);
    setNotice("");
    const completed = new Set<string>();
    try {
      for (const entry of selectedEntries) {
        if (entry.scope === "account_folder") await api.restoreFolder(entry.item.id);
        else if (entry.scope === "account_file") await api.restoreFile(entry.item.id);
        else if (entry.scope === "library_recycle_holding") {
          await api.restoreLibraryHolding(entry.library.id, entry.item.file.id, entry.item.version);
        }
        completed.add(keyForEntry(entry));
      }
      setSelectedKeys(new Set());
      setNotice(t("bulk.completed", { count: completed.size }));
      refresh();
    } catch (caught: unknown) {
      setError(caught);
      setNotice(t("bulk.partialCompleted", { completed: completed.size, total: selectedEntries.length }));
      refreshPreservingSelection(new Set(selectedEntries.map(keyForEntry).filter((key) => !completed.has(key))));
    } finally {
      setBusyId(null);
    }
  }

  async function purgeItem(action: Promise<void>, shared: boolean): Promise<void> {
    try {
      await action;
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        if (!shared && error.recycledAttachment) throw error;
        throw new UserFacingError(describePurgeError(error, language, shared), { cause: error });
      }
      throw error;
    }
  }

  async function permanentlyDeleteSelectedRecycle(): Promise<void> {
    if (!selectionCapabilities.permanentDelete || selectedEntries.length === 0) return;
    const sharedCount = selectedEntries.filter(entry => entry.scope === "library_recycle_holding").length;
    const warning = sharedCount ? "\n" + t("bulk.sharedPurge", { count: sharedCount }) : "";
    if (!window.confirm(t("bulk.permanentConfirm", { count: selectedEntries.length }) + warning)) return;
    setBusyId("bulk");
    setError(null);
    setNotice("");
    const completed = new Set<string>();
    try {
      for (const entry of selectedEntries) {
        if (entry.scope === "account_folder") {
          await purgeItem(api.permanentlyDeleteFolder(entry.item.id, entry.item.version), false);
        } else if (entry.scope === "account_file") {
          await purgeItem(api.permanentlyDeleteFile(entry.item.id, entry.item.version), false);
        } else if (entry.scope === "library_recycle_holding") {
          await purgeItem(api.permanentlyDeleteLibraryHolding(entry.library.id, entry.item.file.id, entry.item.version), true);
        } else {
          throw new Error("active Library holding cannot be permanently deleted");
        }
        completed.add(keyForEntry(entry));
      }
      setSelectedKeys(new Set());
      setNotice(t("bulk.permanentCompleted", { count: completed.size }));
      refresh();
    } catch (caught: unknown) {
      setError(caught);
      setNotice(t("bulk.permanentPartial", { completed: completed.size, total: selectedEntries.length }));
      refreshPreservingSelection(new Set(selectedEntries.map(keyForEntry).filter((key) => !completed.has(key))));
    } finally {
      setBusyId(null);
    }
  }

  function goToView(next: WorkspaceView, project?: NonNullable<typeof writingTarget>, beside = false): boolean {
    const besideReader = next === "writing" && desktop && readerDocumentOpen && !desktopSplit && (beside || (!project && !!writingContext.manuscriptId));
    const leaveResearch = researchRequest !== null && !besideReader;
    // 写作 always leads to the drafts. The open one stays within reach as a tab, or returns beside the source.
    const drafts = next === "writing" && !project && !besideReader;
    if (projectWorkspace && (next !== view || project || drafts) && !writingGuardRef.current()) return false;
    if (leaveResearch && !researchGuardRef.current()) return false;
    if (!leaveWorkbenchDetails()) return false;
    const apply = () => {
      assistantBroker?.leaveExpanded();
      previewRequest.current++;
      if (leaveResearch) setResearchPage(null);
      if (next === "projects") setWritingTarget(project ?? null);
      if (next === "writing") setWritingTarget(project ?? (drafts ? { projectId: null, manuscriptId: null }
        : { projectId: writingContext.projectId, manuscriptId: writingContext.manuscriptId }));
      if (next === "recycle" && view !== "recycle") {
        setLoading(true);
        setLibraryRecycleLoading(true);
      }
      setView(next, (leaveResearch || window.history.state?.academiccloudAssistant === account.id) ? workstationRoutes(window.location.pathname).home : undefined);
      setSelectedKeys(new Set());
      setError(null);
      setNotice("");
    };
    if (next !== view || leaveResearch || project) withViewTransition(apply, "view");
    else apply();
    return true;
  }

  function enterFolder(folder: FolderEntry) {
    if (!leaveWorkbenchDetails()) return;
    setPath((current) => [...current, folder]);
    setSelectedKeys(new Set());
    setError(null);
  }

  // A favorite folder opens the REAL folder in the Library — never a virtual
  // copy — using the server-provided ancestor chain.
  function enterFavoriteFolder(folder: FolderEntry) {
    if (!leaveWorkbenchDetails()) return;
    const entry = favorites?.folders.find((candidate) => candidate.id === folder.id);
    setPath(entry ? [...entry.ancestors, folder] : [folder]);
    setView("library");
    setError(null);
  }

  async function toggleFileFavorite(file: Pick<FileEntry, "id">) {
    const active = favoriteFileIds.has(file.id);
    const next = new Set(favoriteFileIds);
    if (active) next.delete(file.id);
    else next.add(file.id);
    setFavoriteFileIds(next);
    try {
      await api.setFileFavorite(file.id, !active);
    } catch (caught: unknown) {
      setError(caught);
    }
    // Refetch reconciles server truth (also covers failures that flipped
    // back optimistically).
    refresh();
  }

  async function toggleFolderFavorite(folder: FolderEntry) {
    const active = favoriteFolderIds.has(folder.id);
    const next = new Set(favoriteFolderIds);
    if (active) next.delete(folder.id);
    else next.add(folder.id);
    setFavoriteFolderIds(next);
    try {
      await api.setFolderFavorite(folder.id, !active);
    } catch (caught: unknown) {
      setError(caught);
    }
    refresh();
  }

  function goToCrumb(index: number) {
    if (!leaveWorkbenchDetails()) return;
    setPath(index < 0 ? [] : path.slice(0, index + 1));
  }

  function openNewFolderDialog() {
    newFolderTriggerRef.current = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
    setError(null);
    setNewFolderOpen(true);
  }

  async function createFolder(name: string) {
    const trimmed = name.trim();
    if (!trimmed) return;
    await runAction("new-folder", t("folder.created", { name: trimmed }), async () => {
      await api.createFolder(trimmed, currentFolderId);
      setNewFolderOpen(false);
    });
  }

  function renameFolder(folder: FolderEntry) {
    const name = window.prompt(t("folder.promptRename"), folder.name)?.trim();
    if (name && name !== folder.name) {
      void runAction(folder.id, t("folder.renamed"), () => api.updateFolder(folder.id, { name }));
    }
  }

  function moveFolder(folder: FolderEntry, returnFocus?: HTMLElement | null) {
    setMoveRequest({
      kind: "folder",
      item: folder,
      returnFocus: returnFocus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null),
    });
  }

  async function reconcileFolderConflict(): Promise<void> {
    if (view === "favorites") {
      const response = await api.listFavorites();
      setFavorites(response);
      setFavoriteFileIds(new Set([
        ...response.files.map((file) => file.id),
        ...(response.libraryHoldings ?? []).map(({ holding }) => holding.file.id),
      ]));
      setFavoriteFolderIds(new Set(response.folders.map((folder) => folder.id)));
      return;
    }
    const response = await api.listEntries(currentFolderId);
    setEntries(response);
  }

  function deleteFolder(folder: FolderEntry) {
    if (!window.confirm(t("folder.moveConfirm", { name: folder.name }))) return;
    void (async () => {
      setBusyId(folder.id);
      setError(null);
      setNotice("");
      try {
        await api.deleteFolder(folder.id);
        setNotice(t("folder.moved"));
        refresh();
      } catch (caught: unknown) {
        if (caught instanceof ApiError && (caught.code === "invalid_state" || caught.code === "concurrent_change")) {
          try {
            await reconcileFolderConflict();
            setNotice(t("folder.conflictRefreshed"));
          } catch (refreshError: unknown) {
            setError(refreshError);
          }
        } else {
          setError(caught);
        }
      } finally {
        setBusyId(null);
      }
    })();
  }

  function renameFile(file: FileEntry) {
    const displayName = window.prompt(t("file.promptRename"), file.displayName)?.trim();
    if (displayName && displayName !== file.displayName) {
      void runAction(file.id, t("file.renamed"), () => api.updateFile(file.id, { displayName }));
    }
  }

  function moveFile(file: FileEntry, returnFocus?: HTMLElement | null) {
    setMoveRequest({
      kind: "file",
      item: file,
      returnFocus: returnFocus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null),
    });
  }

  function deleteFile(file: FileEntry) {
    if (window.confirm(t("file.recycleConfirm", { name: file.displayName }))) {
      void runAction(file.id, t("file.recycled"), () => api.deleteFile(file.id));
    }
  }

  async function performDownload(target: DownloadTarget, retryId?: string) {
    const { fileId, name, libraryId, localFilename = name } = target;
    if (localDownloads.current.has(fileId)) return;
    const controller = new AbortController();
    localDownloads.current.set(fileId, controller);
    const activityId = retryId ?? `download-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const pending: DownloadActivity = { ...target, id: activityId, phase: "preparing", error: null, retryable: false };
    setDownloadActivities(current => retryId
      ? current.map(item => item.id === retryId ? pending : item)
      : [pending, ...current]);
    setBusyId(`download-${fileId}`);
    setError(null);
    setNotice("");
    let sourceId = target.sourceId;
    let checksum = target.checksum;
    let changed = false;
    try {
      const authorization = libraryId
        ? await api.createLibraryDownload(libraryId, fileId)
        : await api.createDownload(fileId);
      if (controller.signal.aborted) return;
      const source = authorization.source;
      if ((source && source.resourceId !== fileId) || (sourceId && source?.sourceId !== sourceId) ||
          (checksum && (authorization.checksum || retryId) && authorization.checksum?.value !== checksum)) {
        changed = true;
        throw new UserFacingError(t("activity.downloadChanged"));
      }
      // A local save may fail after authorization. Retain identity only, never the signed URL.
      sourceId = source?.sourceId ?? sourceId;
      checksum = authorization.checksum?.value ?? checksum;
      const directory = await loadLocalLibrary(account.id);
      if (controller.signal.aborted) return;
      if (directory) {
        const savedName = await saveToLocalLibrary({ accountId: account.id, directory, authorization, title: localFilename, signal: controller.signal });
        if (controller.signal.aborted) return;
        setDownloadActivities((current) => current.map((activity) => activity.id === activityId ? { ...activity, phase: "started" } : activity));
        setNotice(language === "zh-CN" ? `本地原件已就绪：${savedName}` : `Local original ready: ${savedName}`);
        return;
      }
      const anchor = document.createElement("a");
      anchor.href = authorization.url;
      anchor.download = name;
      anchor.rel = "noopener noreferrer";
      if (workstation?.subscribeDownload) {
        const outcome = await saveDesktopAttachment(anchor, workstation.subscribeDownload, controller.signal, () => {
          setBusyId(current => current === `download-${fileId}` ? null : current);
          setDownloadActivities(current => current.map(item => item.id === activityId ? {...item,phase:"transferring"} : item));
        });
        if (controller.signal.aborted) return;
        if (outcome === "interrupted" || outcome === "unconfirmed") {
          throw new UserFacingError(t(outcome === "interrupted" ? "activity.downloadInterrupted" : "activity.downloadUnconfirmed"));
        }
        setDownloadActivities(current => outcome === "cancelled"
          ? current.filter(item => item.id !== activityId)
          : current.map(item => item.id === activityId ? {...item,phase:"completed"} : item));
        return;
      }
      anchor.click();
      setDownloadActivities((current) => current.map((activity) => activity.id === activityId
        ? { ...activity, phase: "started" }
        : activity));
      setNotice(t("file.downloadOpened"));
    } catch (caught) {
      if (controller.signal.aborted) return;
      const retryable = !changed && !(caught instanceof ApiError && [401, 403, 404, 409, 410].includes(caught.status));
      const message = describeError(caught, language);
      setDownloadActivities((current) => current.map((activity) => activity.id === activityId
        ? { ...activity, phase: "failed", error: message, retryable, ...(sourceId && {sourceId}), ...(checksum && {checksum}) }
        : activity));
      setError(caught);
    } finally {
      if (localDownloads.current.get(fileId) === controller) localDownloads.current.delete(fileId);
      setBusyId(current => current === `download-${fileId}` ? null : current);
    }
  }

  function downloadResearchResource(resource: WorkspaceResource) {
    const localFilename = resource.mediaType === "application/pdf" && !/\.pdf$/i.test(resource.title) ? `${resource.title}.pdf` : resource.title;
    return performDownload({ fileId: resource.resourceId, name: resource.title, libraryId: resource.libraryId,
      sourceId: resource.sourceId, localFilename });
  }

  function downloadFile(file: FileEntry) {
    return performDownload({ fileId: file.id, name: file.displayName, checksum: file.checksum });
  }

  async function openPreview(file: FileEntry, returnFocus?: HTMLElement | null) {
    if (!leaveWorkbenchDetails()) return;
    setError(null);
    await openDocument({
      file, resourceId: file.id, returnFocus,
      authorize: () => api.createDownload(file.id, "inline"),
      download: () => downloadFile(file),
      retry: (focus) => { void openPreview(file, focus); },
    });
  }

  async function downloadLibraryHolding(library: LibrarySummary, holding: LibraryHolding, expectedSourceId?: string) {
    await performDownload({
      fileId: holding.file.id, name: libraryHoldingDisplayTitle(holding, language), libraryId: library.id,
      sourceId: expectedSourceId ?? holding.sourceId ?? null, localFilename: holding.file.displayName,
    });
  }

  async function addLibraryHoldingToResearch(
    holding: LibraryHolding,
    returnFocus?: HTMLElement,
  ) {
    if (!leaveWorkbenchDetails()) return;
    if (!api.workspace) return;
    const resourceId = holding.file.id;
    setBusyId(`research-${resourceId}`);
    setError(null);
    setNotice("");
    try {
      await addResourceToResearch(resourceId, returnFocus);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusyId(null);
    }
  }

  async function addResourceToResearch(resourceId: string, returnFocus?: HTMLElement, expectedSourceId?: string | null) {
      if (!leaveWorkbenchDetails()) return;
      if (!api.workspace) return;
      const current = await api.workspace.resource(resourceId);
      if (expectedSourceId && current.resource.sourceId !== expectedSourceId) throw new ApiError(409, "concurrent_change");
      const reading = current.reading;
      if (!reading || reading.status === null) {
        await api.workspace.saveReading(resourceId, {
          status: "queued",
          important: reading?.important ?? false,
          toCite: reading?.toCite ?? false,
          revision: reading?.revision ?? 0,
        });
      }
      setNotice(t("workspace.added"));
      openResearch({ resourceId, sourceId: current.resource.sourceId, returnFocus: returnFocus ?? null });
  }

  async function openLibraryPreview(
    library: LibrarySummary,
    holding: LibraryHolding,
    returnFocus?: HTMLElement | null,
    expectedSourceId?: string,
    initialPage?: number,
  ) {
    if (!leaveWorkbenchDetails()) return;
    if (!canPreviewFile(holding.file)) {
      openResourceDetails(library, holding, returnFocus, expectedSourceId);
      return;
    }
    setError(null);
    await openDocument({
      file: { displayName: libraryHoldingDisplayTitle(holding, language), mediaType: holding.file.mediaType ?? "application/octet-stream", sizeBytes: holding.file.sizeBytes },
      resourceId: holding.file.id, returnFocus, expectedSourceId, initialPage,
      libraryHolding: { library, holding },
      authorize: () => api.createLibraryDownload(library.id, holding.file.id, "inline"),
      download: () => downloadLibraryHolding(library, holding, expectedSourceId),
      retry: (focus) => { void openLibraryPreview(library, holding, focus, expectedSourceId, initialPage); },
    });
  }

  function readLibraryHolding(library: LibrarySummary, holding: LibraryHolding, trigger?: HTMLElement) {
    if (holding.file.mediaType === "application/pdf" && api.workspace) {
      openResearch({ resourceId: holding.file.id, returnFocus: trigger ?? null });
    } else void openLibraryPreview(library, holding, trigger);
  }

  async function openRelatedHolding(library: LibrarySummary, child: RelatedHoldingSummary, trigger: HTMLElement) {
    if (!inspectorGuard.current()) return;
    if (child.mediaType === "application/pdf" && api.workspace) {
      openResearch({ resourceId: child.fileId, sourceId: child.sourceId, returnFocus: trigger });
      return;
    }
    if (!leaveWorkbenchDetails()) return;
    const requestId = ++previewRequest.current;
    setError(null);
    try {
      if (!api.workspace) throw new ApiError(409, "concurrent_change");
      const [detail, current] = await Promise.all([
        api.getLibraryHoldingDetails(library.id, child.fileId), api.workspace.resource(child.fileId),
      ]);
      if (requestId !== previewRequest.current) return;
      if (current.resource.resourceId !== child.fileId || current.resource.libraryId !== library.id || current.resource.sourceId !== child.sourceId) throw new ApiError(409, "concurrent_change");
      if (!detail.holding) throw new ApiError(409, "concurrent_change");
      await openLibraryPreview(library, detail.holding, trigger, child.sourceId);
    } catch (caught) { if (requestId === previewRequest.current) setError(caught); }
  }

  async function openSearchResult(library: LibrarySummary, result: LibrarySearchResult) {
    const focus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const requestId = ++previewRequest.current;
    try {
      // A summary from an older page has no mutation identity. Hydrate only
      // the document being opened; current search rows need no extra request.
      const holding = librarySearchResultToHolding(result)
        ?? (await api.getLibraryHoldingDetails(library.id, result.fileId)).holding;
      if (requestId !== previewRequest.current) return;
      if (!holding) throw new UserFacingError(t("librarySearch.refreshRequired"));
      readLibraryHolding(library, holding, focus ?? undefined);
    } catch (caught) {
      if (requestId === previewRequest.current) setError(caught);
    }
  }

  function closeDocumentPreview() {
    previewRequest.current++;
    setPreview(null);
    setResourceDetailsRequest(null);
    setCitationRequest(null);
    setBusyId((current) => current?.startsWith("preview-") ? null : current);
  }

  function openResourceDetails(library: LibrarySummary, holding: LibraryHolding, returnFocus?: HTMLElement | null, expectedSourceId?: string) {
    if (workbench && resourceDetailsRequest) {
      if (resourceDetailsRequest.library.id === library.id && resourceDetailsRequest.holding.file.id === holding.file.id) return;
      if (!inspectorGuard.current()) return;
    }

    previewRequest.current++;
    setBusyId((current) => current?.startsWith("preview-") ? null : current);
    setResourceDetailsRequest({
      library,
      holding,
      ...(expectedSourceId ? { expectedSourceId } : {}),
      ...(workbench ? { presentation: workbenchLibrary && !narrowWorkbench ? "panel" as const : "dialog" as const } : {}),
      returnFocus: returnFocus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null),
    });
  }

  function recycleLibraryHolding(library: LibrarySummary, holding: LibraryHolding) {
    if (!leaveWorkbenchDetails()) return;
    const displayTitle = libraryHoldingDisplayTitle(holding, language);
    if (!window.confirm(t("library.recycleConfirm", { name: displayTitle, library: library.name }))) return;
    void (async () => {
      setBusyId(holding.file.id);
      setError(null);
      setNotice("");
      try {
        await api.recycleLibraryHolding(library.id, holding.file.id, holding.version);
        setNotice(t("file.recycled"));
        refresh();
      } catch (caught: unknown) {
        setError(caught);
        if (caught instanceof ApiError && (caught.code === "concurrent_change" || caught.code === "invalid_state")) {
          setNotice(t("file.conflictRefreshed"));
          refresh();
        }
      } finally {
        setBusyId(null);
      }
    })();
  }

  function restoreRecycledLibraryHolding(library: LibrarySummary, entry: LibraryRecycleFile) {
    const actionId = `library-restore:${entry.file.id}`;
    void (async () => {
      setBusyId(actionId);
      setError(null);
      setNotice("");
      try {
        await api.restoreLibraryHolding(library.id, entry.file.id, entry.version);
        setNotice(t("file.restored"));
        refresh();
      } catch (caught: unknown) {
        setError(caught);
        if (caught instanceof ApiError && (caught.code === "concurrent_change" || caught.code === "invalid_state")) {
          setNotice(t("file.conflictRefreshed"));
          refresh();
        }
      } finally {
        setBusyId(null);
      }
    })();
  }

  // Drag-and-drop (library view only). A depth counter prevents child-element
  // dragenter/dragleave pairs from flashing the overlay. Non-file drags are
  // never intercepted.
  function onWorkspaceDragEnter(event: React.DragEvent<HTMLElement>) {
    if (!hasFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    if (dragDepthRef.current === 1) {
      setDropOverlay({ count: countFileDragItems(event.dataTransfer) });
    }
  }

  function onWorkspaceDragOver(event: React.DragEvent<HTMLElement>) {
    if (!hasFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }

  function onWorkspaceDragLeave(event: React.DragEvent<HTMLElement>) {
    if (!hasFileDrag(event.dataTransfer)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDropOverlay(null);
  }

  function addLiterature() {
    if (workbench) setIntake({ folderId: currentFolderId });
    else void chooseFreshFiles();
  }

  async function onWorkspaceDrop(event: React.DragEvent<HTMLElement>) {
    if (!hasFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDropOverlay(null);
    const dataTransfer = event.dataTransfer;
    // Snapshot the destination EXACTLY once: later navigation must never
    // redirect these uploads.
    const pinnedFolderId = currentFolderId;
    if (workbench) {
      setIntake({ folderId: pinnedFolderId, selection: readLiteratureDrop(dataTransfer) });
      return;
    }
    const directoryCount = countDirectoryItems(dataTransfer);
    const sources = await regularFileSourcesFrom(dataTransfer);
    const files = sources.map(({ file }) => file);
    const validFiles = files.filter((file) => file.size >= 1);
    if (validFiles.length > 0) {
      upload.enqueueFiles(sources.filter(({file}) => file.size >= 1), pinnedFolderId);
      if (validFiles.length > 1) {
        setNotice(t("upload.enqueuedCount", { count: validFiles.length }));
      }
    } else if (files.length > 0) {
      setError(new UserFacingError(t("upload.emptyFile")));
    }
    if (directoryCount > 0) {
      setNotice(t("drop.directorySkipped", { count: directoryCount }));
    } else if (validFiles.length === 0 && files.length === 0) {
      setNotice(t("drop.notUploaded"));
    }
  }

  const hasActivity = jobs.some((job) => job.phase !== "abandoned") || metadataActivities.length > 0 || downloadActivities.length > 0;
  useLayoutEffect(() => {
    const workspace = workspaceRef.current;
    const navigation = navigationRef.current;
    const activity = activityCenterRef.current;
    if (!workspace || !navigation) return;
    const layout = workbench ? workspace.closest<HTMLElement>(".assistant-layout") ?? workspace : workspace;
    // The mobile fixed dock can grow with wrapping, failed-task summaries or
    // expansion. Reserve its measured height so every final row stays reachable.
    const measure = () => {
      if (!workbench) layout.style.setProperty("--mobile-navigation-height", `${navigation.getBoundingClientRect().height}px`);
      workspace.style.setProperty("--mobile-activity-height", `${activity?.getBoundingClientRect().height ?? 0}px`);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(navigation, { box: "border-box" });
    if (activity) observer?.observe(activity, { box: "border-box" });
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [workbench, hasActivity, activityExpanded]);
  const isLibraryEmpty = entries.folders.length === 0 && entries.files.length === 0;
  const workspaceTitle = view === "library"
    ? path.at(-1)?.name ?? t("nav.library")
    : view === "writing"
      ? writingContext.manuscriptTitle || writingContext.projectTitle || t("nav.writing")
      : view === "pending"
        ? t("nav.pending")
        : view === "recycle"
          ? t("nav.recycle")
          : view === "favorites"
            ? t("nav.favorites")
            : t("nav.library");
  const recycleLoading = loading || libraryRecycleLoading;
  const recycleCount = recycle.folders.length + recycle.files.length + libraryRecycle.files.length;
  const recycleLibrary = libraryRecycle.library;

  function resizeWorkbenchInspector(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    const initialX = event.clientX, initialWidth = workbenchInspectorWidth;
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    const move = (next: PointerEvent) => setWorkbenchInspectorWidth(Math.max(290, Math.min(520, initialWidth + initialX - next.clientX)));
    const end = () => { target.removeEventListener("pointermove", move); target.removeEventListener("pointerup", end); target.removeEventListener("pointercancel", end); target.removeEventListener("lostpointercapture", end); };
    target.addEventListener("pointermove", move); target.addEventListener("pointerup", end); target.addEventListener("pointercancel", end); target.addEventListener("lostpointercapture", end);
  }
  const canSendHolding = workbench && !!api.manuscripts?.shared;
  function sendLibraryHolding(library: LibrarySummary, holding: LibraryHolding, returnFocus: HTMLElement | null) {
    if (!canSendHolding || holding.file.mediaType !== "application/pdf") return;
    const version = ++previewRequest.current;
    void holdingAttachment(api,library.id,{fileId:holding.file.id,holding},language).then(attachment => {
      if (version === previewRequest.current) setShareHolding({...attachment,returnFocus});
    }).catch(error => { if (version === previewRequest.current) setError(error); });
  }
  const workbenchMenuItems: WorkbenchMenuItem[] = workbenchMenu ? [
    { label: language === "zh-CN" ? "阅读" : "Read", onSelect: () => readLibraryHolding(workbenchMenu.library, workbenchMenu.holding, workbenchMenu.trigger) },
    { label: t("metadata.details"), onSelect: () => openResourceDetails(workbenchMenu.library, workbenchMenu.holding, workbenchMenu.trigger) },
    ...(canSendHolding && workbenchMenu.holding.file.mediaType === "application/pdf" ? [{ label: language === "zh-CN" ? "发送文献…" : "Send literature…",
      onSelect: () => sendLibraryHolding(workbenchMenu.library,workbenchMenu.holding,workbenchMenu.trigger) }] : []),
    ...(api.workspace ? [{ label: t("workspace.add"), onSelect: () => { void addLibraryHoldingToResearch(workbenchMenu.holding, workbenchMenu.trigger); } }] : []),
    ...(workbench && api.workspace ? [{ label: language === "zh-CN" ? "加入收藏集…" : "Add to collection…", onSelect: () => setCollectionPicker({ resourceIds: [workbenchMenu.holding.file.id], returnFocus: workbenchMenu.trigger }) }] : []),
    ...(api.manuscripts ? [{ label: language === "zh-CN" ? "送入写作项目…" : "Add to writing project…", onSelect: () => setWritingPickerRequest({ mode: "link_source", libraryId: workbenchMenu.library.id, fileId: workbenchMenu.holding.file.id, sourceTitle: libraryHoldingDisplayTitle(workbenchMenu.holding, language), returnFocus: workbenchMenu.trigger }) }] : []),
    ...(api.generateLibraryCitation ? [{ label: t("citation.action"), onSelect: () => { if (leaveWorkbenchDetails()) setCitationRequest({ ...workbenchMenu, returnFocus: workbenchMenu.trigger }); } }] : []),
    { label: t("menu.download"), onSelect: () => { void downloadLibraryHolding(workbenchMenu.library, workbenchMenu.holding); } },
    // The menu itself is already named after the item; repeating the title here made it page-wide.
    { label: favoriteFileIds.has(workbenchMenu.holding.file.id) ? (language === "zh-CN" ? "取消收藏" : "Remove from favorites") : (language === "zh-CN" ? "收藏" : "Add to favorites"), onSelect: () => { void toggleFileFavorite(workbenchMenu.holding.file); } },
    ...(account.role === "owner" && workbenchMenu.library.role === "manager" ? [{ label: t("menu.trash"), danger: true, onSelect: () => recycleLibraryHolding(workbenchMenu.library, workbenchMenu.holding) }] : []),
  ] : [];

  const detailsSurface = <>
      {resourceDetailsRequest && (
        <ResourceDetailsDialog
          key={`${resourceDetailsRequest.library.id}:${resourceDetailsRequest.holding.file.id}`}
          api={api}
          owner={account.role === "owner"}
          autoLoadSuggestions={false}
          catalogRevision={catalogRevision}
          presentation={inlineDetails ? "panel" : "dialog"}
          onRegisterNavigationGuard={registerInspectorGuard}
          onOpenRelated={(child, trigger) => void openRelatedHolding(resourceDetailsRequest.library, child, trigger)}
          onRelationsChanged={() => { const id = resourceDetailsRequest.holding.file.id; setRelationRevisions((current) => ({ ...current, [id]: (current[id] ?? 0) + 1 })); }}
          library={resourceDetailsRequest.library}
          holding={resourceDetailsRequest.holding}
          returnFocus={resourceDetailsRequest.returnFocus}
          onClose={() => { setResourceDetailsRequest(null); }}
          onSaved={(detail: LibraryHoldingDetails) => {
            const holding = detail.holding;
            const library = resourceDetailsRequest.library;
            if (holding) {
              setResourceDetailsRequest((current) => current?.library.id === library.id && current.holding.file.id === holding.file.id
                ? { ...current, holding } : current);
              setPreview((current) => current?.resource?.library.id === library.id && current.resource.holding.file.id === holding.file.id
                ? { ...current, file: { ...current.file, displayName: libraryHoldingDisplayTitle(holding, language) },
                  resource: { ...current.resource, holding }, download: () => downloadLibraryHolding(library, holding, current.resource?.expectedSourceId) }
                : current);
            }
            if (workbench) refreshPreservingSelection(selectedKeys);
            else refresh();
          }}
          onPreview={(file) => {
            if (!inspectorGuard.current()) return;
            const request = resourceDetailsRequest;
            setResourceDetailsRequest(null);
            // The current source remains mounted while its details are open.
            // Metadata edits do not replace file bytes; return without signing
            // or recreating the native reader and losing its page/zoom.
            if (preview?.resource?.library.id === request.library.id
              && preview.resource.holding.file.id === request.holding.file.id) return;
            void openLibraryPreview(request.library, { ...request.holding, file: { ...request.holding.file, ...file } }, request.returnFocus, request.expectedSourceId);
          }}
          onDownload={() => void downloadLibraryHolding(resourceDetailsRequest.library, resourceDetailsRequest.holding, resourceDetailsRequest.expectedSourceId)}
          onCitation={() => {
            if (!inspectorGuard.current()) return;
            const request = resourceDetailsRequest;
            setResourceDetailsRequest(null);
            setCitationRequest(request);
          }}
          {...(api.workspace ? { onResearch: () => {
            if (!inspectorGuard.current()) return;
            const request = resourceDetailsRequest;
            setResourceDetailsRequest(null);
            openResearch({ resourceId: request.holding.file.id, returnFocus: request.returnFocus,
              ...(request.expectedSourceId ? { sourceId: request.expectedSourceId } : preview?.resourceId === request.holding.file.id && preview.sourceId ? { sourceId: preview.sourceId } : {}) });
          } } : {})}
          {...(canSendHolding && {onShare:(holding:LibraryHolding,trigger:HTMLElement)=>sendLibraryHolding(resourceDetailsRequest.library,holding,trigger)})}
          onSuggestionJobChange={handleResourceSuggestionJobChange}
        />
      )}
  </>;

  function openAiSettings(trigger: HTMLElement) {
    previewRequest.current++;
    openDesktopPreferences("ai", () => setAiSettingsTrigger(trigger));
  }
  function openResearchSources(trigger: HTMLElement) {
    previewRequest.current++;
    setSourcesTrigger(trigger);
  }
  function openInbox(trigger: HTMLElement) {
    if (inspectorGuard.current() && researchGuardRef.current()) setInboxTrigger(trigger);
  }
  function openOffline() {
    if (writingGuardRef.current() && inspectorGuard.current() && researchGuardRef.current()) void desktop?.offline?.show?.();
  }
  function openWorkspaceSearch(trigger: HTMLElement, query?: string) {
    if (workbench) {
      if (goToView("library")) setLibrarySearchRequest(query ? { query } : {});
      return;
    }
    setSubmittedSearch(query ?? null);
    setGlobalSearchTrigger(trigger);
  }
  const searchDestinations: GlobalSearchDestinations = {
    ...(desktop?.localCore && desktop.originals && {
      devicePage: (key, page) => setDeviceRead({accountId: account.id, key, page}),
    }),
    ...(api.workspace && {
      source: (resourceId, sourceId, readerPage) => openResearch({resourceId, ...(sourceId && {sourceId}), ...(readerPage && {readerPage}), returnFocus: null}),
    }),
    ...(api.manuscripts && {
      project: (projectId, manuscriptId) => goToView(manuscriptId ? "writing" : "projects", { projectId, manuscriptId: manuscriptId ?? null }),
    }),
  };

  const accountMenu = (
    <div className="account-menu">
      <AccountMenu
        accountName={account.loginName}
        nativeMenu={!!workstation}
        wide={workbench}
        owner={account.role === "owner"}
        busy={busyId === "logout"}
        {...(!workstation && workbench && { onAppearance: setAppearanceTrigger })}
        {...(!workstation && api.aiGateway && { onAiSettings: openAiSettings })}
        {...(!workstation && api.researchSources && { onResearchSources: openResearchSources })}
        {...(!workstation && api.v1Workstation && {
          onGlobalSearch: openWorkspaceSearch,
          onWorkstationHub: () => setActivityTab("tasks"),
        })}
        onManage={trigger => setAdministration({ section: "members", trigger })}
        onSignOut={() => void signOut()}
      />
    </div>
  );

  const savedShortcut = useDesktopPreference("palette-shortcut", "Ctrl+K");
  const shortcut = workstation && paletteShortcuts.some(item => item === savedShortcut) ? savedShortcut : "Ctrl+K";
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeKey(event) || event.defaultPrevented || event.repeat) return;
      const [key] = shortcut.split("+").slice(-1);
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.shiftKey === shortcut.includes("Shift") && event.key.toLowerCase() === key?.toLowerCase()) {
        event.preventDefault();
        const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : document.body;
        setPaletteTrigger(open => open ? null : trigger);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [shortcut]);

  const documentCanClose = Boolean(readerDocument || (!researchRequest && preview));
  const readerCommandReady = (readerDocumentOpen || !!preview) &&
    assistantBroker?.context.module === "reader" && assistantBroker.context.pageReady === true;
  function closeActiveDocument() {
    if (!readerDocument) { closeDocumentPreview(); return; }
    if (!researchGuardRef.current()) return;
    const tab = researchTabs.tabs.find(({ resource }) => resource.resourceId === readerDocument.resourceId &&
      (!readerDocument.sourceId || readerDocument.sourceId === resource.sourceId));
    if (tab) researchTabs.close(tab.resource.resourceId, tab.resource.sourceId);
    closeResearch();
  }
  // Opening the Inspector narrows the catalogue and can reflow the shelf by a full row.
  // Select immediately, but keep the table still during a pointer double-click.
  const [pendingInspector, setPendingInspector] = useState<HTMLTableRowElement | null>(null);
  const inspectSelectedRow = useEffectEvent((row: HTMLTableRowElement) => {
    setPendingInspector(null);
    if (document.activeElement !== row || !workbenchLibrary || researchRequest || resourceDetailsRequest) return;
    const entry = selectedEntries.find(item => item.scope === "library_holding" && item.item.file.id === row.dataset.fileId);
    if (entry?.scope === "library_holding") openResourceDetails(entry.library, entry.item, row);
  });
  useEffect(() => {
    if (!pendingInspector) return;
    const timer = window.setTimeout(() => inspectSelectedRow(pendingInspector), 500);
    return () => window.clearTimeout(timer);
  }, [pendingInspector]);

  function toggleDocumentDetails() {
    if (workbenchInspectorOpen) { leaveWorkbenchDetails(); return; }
    const entry = selectedEntries.find(item => item.scope === "library_holding");
    if (entry?.scope === "library_holding") openResourceDetails(entry.library, entry.item);
  }
  function openResearchHome(trigger: HTMLElement | null = null) {
    openResearch(workbench ? { ...readResearchOverview(account.id), returnFocus: trigger } : { returnFocus: trigger });
  }
  const commands: WorkspaceCommandActions = {
    "nav-library": () => goToView("library"),
    "nav-communication": workbench ? () => { if (goToView("communication")) setDiscussionTarget(null); } : undefined,
    "nav-writing": api.manuscripts ? () => goToView("writing") : undefined,
    "nav-research": workbench && api.manuscripts ? () => {
      if (view === "projects" && !writingGuardRef.current()) return;
      if (goToView("projects")) setResearchHomeRevision(value => value + 1);
    } : api.workspace ? openResearchHome : undefined,
    "new-project": workbench && api.manuscripts ? () => {
      if (view === "projects" && !writingGuardRef.current()) return;
      if (goToView("projects")) {
        setResearchHomeRevision(value => value + 1);
        requestNewProject(value => value + 1);
      }
    } : undefined,
    "new-draft": api.manuscripts ? () => {
      if (goToView("writing", { projectId: writingContext.projectId, manuscriptId: null })) requestNewDraft(value => value + 1);
    } : undefined,
    "cite-project-excerpt": view === "writing" && (!researchRequest || desktopSplit) && !preview &&
      citationCommand && citationCommand.manuscriptId === writingContext.manuscriptId ? citationCommand.open : undefined,
    "nav-inbox": api.researchInbox && api.manuscripts ? openInbox : undefined,
    "catalog-batch": workbench ? openBatchCatalog : undefined,
    "catalog-history": workbench && canCatalogue && api.catalogBatchHistory
      ? () => setBatchCatalogRequest({ library: catalogueLibrary, holdings: [], historyOnly: true }) : undefined,
    "nav-favorites": () => goToView("favorites"),
    "nav-pending": () => goToView("pending"),
    "nav-recycle": () => goToView("recycle"),
    "nav-recent": api.workspace ? trigger => { openResearch({ section: "reading", returnFocus: trigger }); } : undefined,
    "search-workspace": api.v1Workstation ? openWorkspaceSearch : undefined,
    "research-activity": api.v1Workstation ? () => setActivityTab("tasks") : undefined,
    "research-history": api.v1Workstation ? () => setActivityTab("history") : undefined,
    "research-subscriptions": api.v1Workstation ? () => setActivityTab("subscriptions") : undefined,
    "local-research": desktop?.localResearch ? setResearchToolTrigger : undefined,
    "tool-databases": api.databaseDirectory ? setDatabasesTrigger : undefined,
    "research-sources": api.researchSources ? openResearchSources : undefined,
    "tool-ai-settings": api.aiGateway ? openAiSettings : undefined,
    "tool-assistant-dock": api.aiGateway ? () => assistantBroker?.setPresentation("dock") : undefined,
    "tool-assistant-expand": api.aiGateway ? () => assistantBroker?.setPresentation("expanded") : undefined,
    "desktop-docx-to-pdf": desktop?.convertDocxToPdf ? () => {
      void desktop.convertDocxToPdf?.().then(result => {
        if (result?.status === "saved") setNotice(language === "zh-CN"
          ? "已本地转换 PDF：" + result.receipt.outputFileName : "Converted PDF locally: " + result.receipt.outputFileName);
      }).catch(setError);
    } : undefined,
    "sync-status": desktop?.localCore ? () => syncButton.current?.click() : undefined,
    "desktop-offline": desktop?.offline?.show ? openOffline : undefined,
    "nav-downloads": workstation ? () => openDesktopPreferences("storage") : desktop?.offline?.show ? openOffline : undefined,
    "theme-light": () => setThemeMode("light"),
    "theme-dark": () => setThemeMode("dark"),
    "theme-system": () => setThemeMode("system"),
    "command-palette": setPaletteTrigger,
    "import-files": () => { if (writingGuardRef.current() && inspectorGuard.current() && researchGuardRef.current()) addLiterature(); },
    "close-document": documentCanClose ? closeActiveDocument : undefined,
    "find-in-document": readerCommandReady ? () => { window.dispatchEvent(new Event("academiccloud-reader-find")); } : undefined,
    "focus-reading": readerDocumentOpen && readerCommandReady ? () => { window.dispatchEvent(new Event("academiccloud-reader-focus")); } : undefined,
    "bibliography": api.manuscripts ? () => {
      if (goToView("projects", { projectId: writingContext.projectId, manuscriptId: null })) setBibliographyRequest(value => value + 1);
    } : undefined,
    "toggle-assistant": assistantBroker?.available ? () => assistantBroker.setPresentation(assistantBroker.presentation === "closed" ? "dock" : "closed") : undefined,
    "toggle-details": workbenchLibrary && (!researchRequest || desktopSplit) ? toggleDocumentDetails : undefined,
    "reset-layout": workbench ? () => {
      if (!inspectorGuard.current()) return;
      setResourceDetailsRequest(null);
      setWorkbenchInspectorWidth(350);
      assistantBroker?.setPresentation("closed");
    } : undefined,
    "account-manage": account.role === "owner" ? trigger => setAdministration({ section: "members", trigger }) : undefined,
    "sign-out": () => { void signOut(); },
  };
  if (api.scholarlyV2) {
    for (const tab of ["deep_research", "glossary", "graph", "tei", "integrity", "index"] as const) {
      commands["studio-" + tab.replace("_", "-")] = () => setStudioTab({tab,projectId:assistantBroker?.context.projectId ?? null});
    }
  }
  const nativeCommandSignature = workstation ? workstationCommands.filter(id => commands[id]).join(" ") : "";
  const handleNativeCommand = useEffectEvent((id: string) => {
    if (!workstationCommands.includes(id)) return;
    commands[id]?.(document.activeElement instanceof HTMLElement ? document.activeElement : document.body);
  });
  useEffect(() => {
    if (!workstation) return;
    const stop = workstation.subscribeCommand(id => handleNativeCommand(id));
    const importFiles = () => handleNativeCommand("import-files");
    window.addEventListener("academiccloud-native-import", importFiles);
    return () => {
      stop();
      workstation.setAvailableCommands?.([]);
      window.removeEventListener("academiccloud-native-import", importFiles);
    };
  }, [workstation]);
  useEffect(() => {
    workstation?.setAvailableCommands?.(nativeCommandSignature ? nativeCommandSignature.split(" ") : [], shortcut, language);
  }, [workstation, nativeCommandSignature, shortcut, language]);
  useEffect(() => {
    if (!workstation || !assistantBroker) return;
    const changed = (event: StorageEvent) => { if (event.key === desktopSettingsChanged) assistantBroker.settingsChanged(); };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [workstation, assistantBroker]);

  usePublishAssistantContext({
    module: projectWorkspace ? "research" : view,
    ...(desktopSplit ? { splitWriting: true } : {}),
    ...(view === "library" && canCatalogue && account.role === "owner" &&
      catalogueSelection.length === selectedEntries.length && selectedEntries.length === selectedKeys.size &&
      { catalogueApplied: () => { setCatalogRevision(value => value + 1); refresh(); } }),
    ...(view === "library" && selectedEntries.length > 0 && { selectedHoldings: selectedEntries.flatMap(entry =>
      entry.scope === "library_holding" && entry.library.id === libraryCatalogue.library?.id
        ? [catalogEdition(entry.item)] : []) }),
    ...((view === "library" || projectWorkspace) && libraryCatalogue.library ? { libraryId: libraryCatalogue.library.id } : {}),
    ...(projectWorkspace && writingContext.projectId ? { projectId: writingContext.projectId } : {}),
    ...(projectWorkspace && writingContext.projectTitle ? { projectTitle: writingContext.projectTitle } : {}),
    ...(projectWorkspace && writingContext.manuscriptId ? { manuscriptId: writingContext.manuscriptId } : {}),
    ...(projectWorkspace && writingContext.manuscriptTitle ? { title: writingContext.manuscriptTitle } : {}),
    openSource: (resourceId, sourceId, page) => openResearch({ resourceId, sourceId, readerPage: page, returnFocus: document.activeElement as HTMLElement }),
    openSettings: () => openAiSettings(document.activeElement as HTMLElement),
    ...(api.scholarlyV2 ? { openResearchTasks: () => setStudioTab({
      projectId: assistantBroker?.context.projectId,
      returnFocus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    }) } : {}),
    ...(api.researchSources ? { openResearchSources: () => openResearchSources(document.activeElement as HTMLElement) } : {}),
    ...(api.v1Workstation ? { openChangeHistory: () => setActivityTab("history") } : {}),
  }, 0);
  async function openWritingSource(target: OpenSourcePageTarget) {
    const request = ++previewRequest.current;
    try {
      const location = await writingSourceLocation(api,target);
      if (request !== previewRequest.current) return;
      openResearch({ ...location,
        ...(target.returnToManuscript && {returnToManuscript:true}),
        ...(target.sharedQuotation && { sharedQuotation: { accountId: account.id, selection: target.sharedQuotation } }),
        returnFocus: null });
    } catch (error) { if (request === previewRequest.current) setError(error); }
  }
  const toggleTasks = () => {
    const frame = navigationRef.current?.closest(".workstation-frame");
    toggleActivityExpanded();
    if (frame) requestAnimationFrame(() => frame.querySelector<HTMLButtonElement>(
      activityExpanded ? ".rail-activity-toggle" : ".activity-toggle")?.focus());
  };
  const catalogueStatus = (metadataDiscoveryUnavailable || metadataPollingUnavailable) && <div className="alert" role="status">
    <span>{t("activity.metadataStatusUnavailable")}</span>{" "}
    <button type="button" className="button button--small button--quiet" onClick={() => setMetadataStatusRevision(value => value + 1)}>{t("activity.metadataStatusRetry")}</button>
  </div>;
  const showCatalogueStatus = !workbench || (workbenchLibrary && !researchRequest);
  const activities = <ActivityCenter inRail={workbench} activityRef={activityCenterRef} activityExpanded={activityExpanded} onToggle={toggleTasks}
          catalogueStatus={!showCatalogueStatus && metadataPollingUnavailable && catalogueStatus}
          upload={upload} metadataActivities={metadataActivities} downloadActivities={downloadActivities}
          reviewMetadata={({ library, holding }) => openResourceDetails(library, holding)}
          retryMetadata={api.generateLibraryMetadataSuggestions ? ({ library, holding }) => {
            void api.generateLibraryMetadataSuggestions!(library.id, holding.file.id).then((job) => {
              recordMetadataActivity(library, holding, job);
            }).catch((caught) => setError(caught));
          } : undefined}
          dismissMetadata={(id) => setMetadataActivities((current) => current.filter(({ job }) => job.id !== id))}
          retryDownload={activity => void performDownload(activity, activity.id)}
          dismissDownload={(id) => setDownloadActivities((current) => current.filter((item) => item.id !== id))}
        />;
  const bodyVisible = !researchRequest || desktopSplit;
  const openDrafts = draftTabs.tabs.filter((tab): tab is typeof tab & { title: string } => !!tab.title);
  // One button puts the document read last beside the draft written last, and takes it away again.
  const currentDraft = openDrafts.find(tab => tab.id === writingContext.manuscriptId) ?? openDrafts.at(-1);
  const currentDocument = researchTabs.tabs.find(tab => tab.resource.resourceId === lastDocument.current) ?? researchTabs.tabs.at(-1);
  const writingAlone = view === "writing" && !researchRequest && !!writingContext.manuscriptId;
  const toggleSplit = !desktop ? undefined
    : desktopSplit ? () => void goToView("writing", { projectId: writingContext.projectId, manuscriptId: writingContext.manuscriptId })
    : readerDocumentOpen && currentDraft ? () => void goToView("writing", { projectId: currentDraft.projectId, manuscriptId: currentDraft.id }, true)
    : writingAlone && currentDocument ? () => openResearch({ resourceId: currentDocument.resource.resourceId, sourceId: currentDocument.resource.sourceId, returnFocus: null })
    : undefined;
  const body = <>
    {workbench && api.manuscripts && (view !== "writing" || !bodyVisible) && <InTitleBar><ManuscriptTabStrip tabs={openDrafts} zh={language === "zh-CN"}
      open={tab => goToView("writing", { projectId: tab.projectId, manuscriptId: tab.id })} close={draftTabs.remove}/></InTitleBar>}
    <WritingSourceOpen value={!!researchRequest && !desktopSplit}>
    <div className={`app-shell${workbench ? " app-shell--workbench" : ""}${workbenchLibrary ? " workbench-library" : ""}${workbenchLibrary && workbenchInspectorOpen && !narrowWorkbench ? " has-workbench-inspector" : ""}${inlineDetails ? " has-inline-details" : ""}${desktop ? " desktop-workbench" : ""}${desktopSplit ? " desktop-writing-split" : ""}`} style={workbench ? { "--workbench-inspector-width": `${workbenchInspectorWidth}px` } as CSSProperties : undefined} hidden={researchRequest !== null && !desktopSplit} inert={preview !== null || (resourceDetailsRequest !== null && !inlineDetails) || (researchRequest !== null && !desktopSplit) || citationRequest !== null || batchNamingRequest !== null || batchCatalogRequest !== null || metadataRecoveryRequest !== null || moveRequest !== null || collectionPicker !== null || writingPickerRequest !== null || administration !== null || aiSettingsTrigger !== null || sourcesTrigger !== null || databasesTrigger !== null || paletteTrigger !== null}>
      {!workbench && <><a className="skip-link" href="#main-content">{t("nav.skip")}</a>
      <header className="topbar">
        <div className="brand topbar-brand"><span>AC</span> AcademicCloud</div>
        <div className="topbar-location"><LibraryIcon size={17} /><span>{workspaceTitle}</span></div>
        {desktop?.localCore && <DesktopSyncControl buttonRef={syncButton} key={account.id} accountId={account.id} bridge={desktop.localCore} zh={language==="zh-CN"}/>}
        {!workstation && <LocalLibraryFolder accountId={account.id} />}
        {desktop && !workstation && (
          <DesktopWorkstationControl
            retentionApi={api.localOcr?.desktopRetention}
            onOpenOffline={desktop.offline?.show ? openOffline : undefined}
            onOpenCachedPage={target => openResearch({
              resourceId: target.resourceId,
              sourceId: target.sourceId,
              ...(target.page ? { readerPage: target.page } : {}),
              returnFocus: null,
            })}
          />
        )}
        {desktop?.offline?.show && pendingAnnotations?.accountId === account.id && pendingAnnotations.count > 0 && <button
          className="button button--small" type="button" onClick={openOffline}>{language === "zh-CN" ? `待同步标注（${pendingAnnotations.count}）` : `Pending annotations (${pendingAnnotations.count})`}</button>}
        <CommandPaletteTrigger language={language} shortcut={shortcut} onOpen={setPaletteTrigger} />
        {accountMenu}
      </header>

      <aside ref={navigationRef} className="sidebar" aria-label={t("nav.primaryAria")}>
        <AppNavigation active={view} onLibrary={() => goToView("library")} onResearch={commands["nav-research"]}
          onWriting={commands["nav-writing"]}
          {...(!workstation && { onInbox: commands["nav-inbox"], onFavorites: commands["nav-favorites"], onPending: commands["nav-pending"],
            onRecycle: commands["nav-recycle"], onDatabases: commands["tool-databases"], onAssistant: commands["tool-assistant-dock"] })} />

          {account.role === "owner" && pendingContributionCount > 0 && (
            <button
              className="nav-item nav-item--attention"
              type="button"
              onClick={event => setAdministration({ section: "contributions", trigger: event.currentTarget })}
            >
              {t("nav.pendingContributions", { count: pendingContributionCount })}
            </button>
          )}
      </aside></>}

      <main
        id="main-content"
        className={`workspace${view === "writing" ? " workspace--writing" : ""}`}
        tabIndex={-1}
        ref={workspaceRef}
        onDragEnter={view === "library" ? onWorkspaceDragEnter : undefined}
        onDragOver={view === "library" ? onWorkspaceDragOver : undefined}
        onDragLeave={view === "library" ? onWorkspaceDragLeave : undefined}
        onDrop={view === "library" ? onWorkspaceDrop : undefined}
      >
        {workbench && !researchRequest && <InTitleBar><WorkbenchTopTabs documentTabs={researchTabs} fallbackFocus={() => navigationRef.current?.querySelector<HTMLElement>('[data-destination="library"]')?.focus()}
          onOpenDocument={(resource, returnFocus) => openResearch({ resourceId: resource.resourceId, sourceId: resource.sourceId, returnFocus })} /></InTitleBar>}
        {view === "communication" && <WorkstationCommunication {...ocrInbox} api={api} account={account.id} target={discussionTarget} onOpen={openWritingSource} />}
        {view === "notifications" && <WorkstationNotifications {...ocrInbox} api={api} revision={announcementRevision} account={account.id}
          onOpenDiscussion={target => { if (goToView("communication")) setDiscussionTarget(target); }} />}
        {!projectWorkspace && view !== "communication" && view !== "notifications" && (
        <header className="workspace-head">
          <div className={`workspace-title${view === "library" && path.length === 0 ? " workspace-title--catalogue" : ""}`}>
            {view === "library" && path.length > 0 && (
              <button
                className="back-button"
                type="button"
                aria-label={t("nav.backAria", { name: path.at(-2)?.name ?? t("nav.library") })}
                onClick={() => goToCrumb(path.length - 2)}
              >
                <ArrowLeftIcon size={20} />
              </button>
            )}
            {view === "library" && path.length > 0 && (
              <nav className="breadcrumbs" aria-label={t("breadcrumb.aria")}>
                <ol>
                  <li><button type="button" onClick={() => goToCrumb(-1)}>{t("nav.library")}</button></li>
                  {path.map((folder, index) => (
                    <li key={folder.id}>
                      <span aria-hidden="true">/</span>
                      <button type="button" onClick={() => goToCrumb(index)} aria-current={index === path.length - 1 ? "page" : undefined}>
                        {folder.name}
                      </button>
                    </li>
                  ))}
                </ol>
              </nav>
            )}
            <h1>{workspaceTitle}</h1>
            {!workbench && view === "library" && path.length === 0 && canCatalogue && api.catalogBatchHistory &&
              <button type="button" className="button button--quiet" onClick={() => setBatchCatalogRequest({ library: libraryCatalogue.library!, holdings: [] })}>
                {account.role === "owner" ? t("bulk.batchCatalog") : language === "zh-CN" ? "编目记录" : "Cataloguing history"}</button>}
            {!workbench && view === "library" && path.length === 0 && libraryCatalogue.holdings.length > 0 && (
              <p className="workspace-summary">{t("library.loadedCount", { count: libraryCatalogue.holdings.length })}</p>
            )}
            {!workbench && view === "library" && path.length > 0 && !loading && (
              <p className="workspace-summary">
                {t("workspace.itemSummary", {
                  files: formatCount(language, entries.files.length),
                  folders: formatCount(language, entries.folders.length),
                })}
              </p>
            )}
            {view === "favorites" && favorites !== null && (
              <p className="workspace-summary">
                {t("workspace.itemSummary", {
                  files: formatCount(language, favoriteFiles.length + favoriteLibraryHoldings.length),
                  folders: formatCount(language, favoriteFolders.length),
                })}
              </p>
            )}
          </div>
          {view === "library" && (
            <div className="command-bar">
              {workbench && path.length === 0 && <button className="button button--quiet workbench-inspector-toggle" type="button" disabled={!workbenchInspectorOpen && !selectedEntries.some(item => item.scope === "library_holding")} aria-label={language === "zh-CN" ? "显示或隐藏文献详情" : "Toggle document details"} aria-expanded={workbenchInspectorOpen} onClick={toggleDocumentDetails}><PanelRightIcon size={17} /></button>}
              {!workbench && account.role === "owner" && <button className="button button--quiet new-folder-command" type="button" aria-label={t("workspace.newFolder")} onClick={openNewFolderDialog}>
                <PlusIcon size={16} />
                <span>{t("workspace.newFolder")}</span>
              </button>}
              <button className="button button--primary upload-button" type="button" onClick={addLiterature}>
                <UploadIcon size={17} />
                {workbench ? language === "zh-CN" ? "添加文献" : "Add literature" : t("workspace.uploadResources")}
              </button>
              {uploadPickerFallbackAvailable && (
                <button
                  className="button button--quiet upload-fallback-command"
                  type="button"
                  onClick={() => {
                    setUploadPickerFallbackAvailable(false);
                    uploadInputRef.current?.click();
                  }}
                >
                  {t("workspace.uploadFallback")}
                </button>
              )}
              <input
                ref={uploadInputRef}
                className="visually-hidden"
                type="file"
                multiple
                aria-label={t("workspace.uploadFiles")}
                onChange={(event) => {
                  setUploadPickerFallbackAvailable(false);
                  upload.enqueueFiles(Array.from(event.target.files ?? [], file => ({ file })));
                  event.target.value = "";
                }}
              />
            </div>
          )}
        </header>
        )}


        {error !== null && <div className="alert alert--error" role="alert">
          {view === "recycle" && error instanceof ApiError && error.recycledAttachment
            ? <RecycledAttachmentNotice link={error.recycledAttachment} busy={busyId !== null}
                onDetach={link => void runAction(link.fileId, t("recycle.linkRemoved"), () => api.detachRecycledFile(link.fileId, link.version))} />
            : describeError(error, language)} <button type="button" onClick={() => setError(null)}>{t("alert.dismiss")}</button></div>}
        {workbench && workstation && <DesktopSetupInvitation />}
        {typeof notice === "string" && notice && <div className="alert alert--success app-notice" role="status"><span>{notice}</span><button type="button" onClick={() => setNotice("")}>{t("alert.dismiss")}</button></div>}

        {projectWorkspace && api.manuscripts && (
          <ProjectCitationRegistration value={setCitationCommand}>
          <ManuscriptWorkbench
            embedded
            compact={desktopSplit}
            researchHome={view === "projects"} researchHomeRevision={researchHomeRevision}
            onOpenWriting={target => goToView("writing", target)}
            onOpenReadingWorkspace={() => openResearch({ section: "reading", returnFocus: document.activeElement as HTMLElement })}
            key={`writing-workbench:${account.id}`}
            accountId={account.id}
            bibliographyRequest={bibliographyRequest} newProjectRequest={newProjectRequest} onNewProjectOpened={() => requestNewProject(0)}
            newDraftRequest={newDraftRequest} onNewDraftOpened={() => requestNewDraft(0)}
            tabList={draftTabs} tabsVisible={bodyVisible} onResearchChanged={noteResearchChange}
            api={api}
            {...(api.v1Workstation ? { v1Api: api.v1Workstation } : {})}
            language={language}
            defaultLibraryId={libraryCatalogue?.library?.id ?? null}
            availableHoldings={libraryCatalogue?.holdings ?? []}
            target={writingTarget}
            refreshRevision={writingRevision}
            onContextChange={setWritingContext}
            onRegisterNavigationGuard={registerWritingGuard}
            onOpenSourcePage={openWritingSource}
          />
          </ProjectCitationRegistration>
        )}

        {view === "library" && path.length === 0 && (
          <>
            {!workbench && <AnnouncementFeed api={api} revision={announcementRevision} />}
            {workbench && !researchRequest && !librarySearchActive && <div className="workstation-library-home">
              <RecentReadingShelf workspace={api.workspace} api={api} accountId={account.id} onOpen={(resource, readerPage, returnFocus) => openResearch({ resourceId: resource.resourceId, sourceId: resource.sourceId, readerPage, returnFocus })}
              />
              {api.workspace?.tags && libraryCatalogue.library && <PrivateResourceTags api={api.workspace} accountId={account.id}
                language={language} presentation="browse" refreshKey={revision} registerGuard={registerTagGuard}
                onFilterTag={tag => { if (leaveWorkbenchDetails()) setLibrarySearchRequest(tag ? { query: "", personalTag: { id: tag.id, name: tag.name } } : { query: "" }); }} />}
            </div>}
            <SharedLibraryPanel
              api={api}
              accountId={account.id}
              deviceSearch={workbench && !!desktop?.localCore && !!desktop.originals && !!api.v1Workstation?.globalSearch}
              searching={librarySearchActive}
              revision={revision}
              onCatalogueChange={reconcileLibraryCatalogue}
              renderCatalogue={({ library, holdings, localOnly, loading: holdingsLoading, nextCursor, loadingMore, pageError, sort, onSortChange, onLoadMore }) => {
                const rootFolders = !workbench && account.role === "owner" ? entries.folders : [];
                const rootFiles = !workbench && account.role === "owner" ? entries.files : [];
                // The canonical Library can open while Owner folder entries
                // are still loading. Empty-state certainty still waits for both.
                const catalogueLoading = holdingsLoading || (loading && holdings.length === 0);
                const catalogueEmpty = rootFolders.length + rootFiles.length + holdings.length === 0;
                const allSelectedAreHoldings = selectedEntries.length > 0
                  && selectedEntries.every((entry) => entry.scope === "library_holding")
                  && new Set(selectedEntries.map((entry) => entry.scope === "library_holding" ? entry.library.id : "")).size === 1;
                const managesSelection = allSelectedAreHoldings && library?.role === "manager" && (!library.isDefault || account.role === "owner");
                const batchNamingAvailable = managesSelection
                  && api.previewLibraryBatchNaming !== undefined
                  && api.applyLibraryBatchNaming !== undefined;
                const metadataRecoveryAvailable = managesSelection
                  && selectedEntries.some((entry) => entry.scope === "library_holding"
                    && entry.item.file.mediaType?.toLowerCase() === "application/pdf")
                  && api.getLibraryMetadataRecovery !== undefined
                  && api.recoverLibraryMetadata !== undefined;
                const renderEntries = (folders: FolderEntry[], files: FileEntry[], displayHoldings: LibraryHolding[], pageEnd: React.ReactNode, tableSort = sort, tableSortChange = onSortChange) => (
                  <>
                    {workbench && library && <LibraryWorkbenchView accountId={account.id} pageEnd={pageEnd}
                      library={library} holdings={displayHoldings} language={language}
                      selectedIds={displayHoldings.filter((holding) => selectedKeys.has(selectionKey("library_holding", holding.file.id, library.id))).map((holding) => holding.file.id)}
                      activeId={resourceDetailsRequest?.library.id === library.id ? resourceDetailsRequest.holding.file.id : null}
                      sort={tableSort} onSortChange={tableSortChange} disabled={busyId === "bulk"}
                      {...(api.resourceRelations ? { renderRelated: (holding: LibraryHolding) => <LibraryResourceRelations key={`${holding.file.id}:${relationRevisions[holding.file.id] ?? 0}`} api={api} libraryId={library.id} fileId={holding.file.id}
                        onOpen={(child, trigger) => void openRelatedHolding(library, child, trigger)} /> } : {})}
                      onSelect={(ids, activeId, intent) => {
                        // Bulk gestures must not switch the inspector or open its narrow-screen dialog.
                        const inspect = intent?.contextMenu || (!intent?.additive && ids.length === 1);
                        const active = inspect ? displayHoldings.find((holding) => holding.file.id === activeId) : undefined;
                        if (active && resourceDetailsRequest && resourceDetailsRequest.holding.file.id !== active.file.id && !inspectorGuard.current()) return;
                        workbenchContextToRestore.current = null;
                        const holdingKeys = ids.map((id) => selectionKey("library_holding", id, library.id));
                        setSelectedKeys((current) => {
                          const next = new Set(intent?.additive ? visibleSelectableEntries.filter(isAccountEntry).map(keyForEntry).filter((key) => current.has(key)) : []);
                          // At the shared limit, additions must not evict an already selected entry.
                          const orderedKeys = intent?.additive ? [...holdingKeys.filter((key) => current.has(key)), ...holdingKeys.filter((key) => !current.has(key))] : holdingKeys;
                          for (const key of orderedKeys) { if (next.size >= MAX_BULK_ITEMS) break; next.add(key); }
                          return next;
                        });
                        // At narrow widths the Inspector is modal and would block the context menu.
                        const pending = !resourceDetailsRequest && active && intent?.pointerRow || null;
                        setPendingInspector(pending);
                        if (!pending && active && !(narrowWorkbench && intent?.contextMenu)) openResourceDetails(library, active);
                      }}
                      onOpen={(holding, trigger) => { setPendingInspector(null); readLibraryHolding(library, holding, trigger); }}
                      onContextMenu={(holding, x, y, trigger) => {
                        if (resourceDetailsRequest && resourceDetailsRequest.holding.file.id !== holding.file.id && !inspectorGuard.current()) return;
                        setWorkbenchMenu({ library, holding, x, y, trigger });
                      }}
                    />}
                    {!workbench &&
                      <EntryTable
                        folders={folders}
                        files={files}
                        libraryHoldings={!workbench && library ? displayHoldings.map((holding) => ({ library, holding })) : []}
                        busyId={busyId}
                        onEnterFolder={enterFolder}
                        onRenameFolder={renameFolder}
                        onMoveFolder={moveFolder}
                        onDeleteFolder={deleteFolder}
                        onPreview={(file, trigger) => void openPreview(file, trigger)}
                        onDownload={(file) => void downloadFile(file)}
                        onRenameFile={renameFile}
                        onMoveFile={moveFile}
                        onDeleteFile={deleteFile}
                        onPreviewHolding={(holdingLibrary, holding, trigger) => void openLibraryPreview(holdingLibrary, holding, trigger)}
                        onReadHolding={readLibraryHolding}
                        onOpenHoldingDetails={(holdingLibrary, holding, trigger) => openResourceDetails(holdingLibrary, holding, trigger)}
                        {...(api.workspace ? { onAddToResearch: (_library: LibrarySummary, holding: LibraryHolding, trigger?: HTMLElement) => void addLibraryHoldingToResearch(holding, trigger) } : {})}
                        {...(api.manuscripts ? { onSendToWriting: (holdingLibrary: LibrarySummary, holding: LibraryHolding, trigger?: HTMLElement) => setWritingPickerRequest({ mode: "link_source", libraryId: holdingLibrary.id, fileId: holding.file.id, sourceTitle: libraryHoldingDisplayTitle(holding, language), returnFocus: trigger ?? null }) } : {})}
                        onDownloadHolding={(holdingLibrary, holding) => void downloadLibraryHolding(holdingLibrary, holding)}
                        {...(account.role === "owner" ? {
                          onRecycleHolding: (holdingLibrary: LibrarySummary, holding: LibraryHolding) => recycleLibraryHolding(holdingLibrary, holding),
                        } : {})}
                        starFileIds={favoriteFileIds}
                        starFolderIds={favoriteFolderIds}
                        onToggleFileFavorite={(file) => void toggleFileFavorite(file)}
                        onToggleFolderFavorite={(folder) => void toggleFolderFavorite(folder)}
                        selectedKeys={selectedKeys}
                        onToggleSelected={toggleSelection}
                        selectionDisabled={busyId === "bulk"}
                      />}
                    {!workbench && pageEnd}
                  </>
                );
                const selectionToolbar = selectedEntries.length > 0 ? (
                      <BulkToolbar
                        mode="library"
                        sharedOcr={workbench && !localOnly && library?.isDefault && library.id === catalogueLibrary?.id && catalogueSelection.length === selectedEntries.length &&
                          <SharedOcrSelection api={api} libraryId={library.id} editions={catalogueSelection.map(catalogEdition)} />}
                        selectedCount={selectedEntries.length}
                        busy={busyId === "bulk"}
                        onClear={() => setSelectedKeys(new Set())}
                        {...(workbench && api.workspace && selectedEntries.every((entry) => entry.scope === "library_holding") ? { onCollectionAdd: (trigger: HTMLElement) => setCollectionPicker({ resourceIds: selectedEntries.flatMap((entry) => entry.scope === "library_holding" ? [entry.item.file.id] : []), returnFocus: trigger }) } : {})}
                        {...(selectionCapabilities.move ? { onMove: (trigger: HTMLElement) => setMoveRequest({
                          kind: "bulk",
                          items: selectedEntries.filter(isAccountEntry),
                          returnFocus: trigger,
                        }) } : {})}
                        {...(selectionCapabilities.recycle ? { onRecycle: () => void recycleSelected().catch(() => undefined) } : {})}
                        {...(selectionCapabilities.favoriteAdd ? { onFavoriteAdd: () => void runFavoriteSelection(true) } : {})}
                        {...(selectionCapabilities.favoriteRemove ? { onFavoriteRemove: () => void runFavoriteSelection(false) } : {})}
                        {...(batchNamingAvailable ? { onBatchName: () => setBatchNamingRequest({
                          library: library!,
                          holdings: selectedEntries.map((entry) => (entry.scope === "library_holding" ? entry.item : entry.item)),
                        }) } : {})}
                        {...(openBatchCatalog && catalogueSelection.length ? { onBatchCatalog: openBatchCatalog } : {})}
                        {...(metadataRecoveryAvailable ? { onMetadataRecovery: (trigger: HTMLElement) => setMetadataRecoveryRequest({
                          library: library!,
                          holdings: selectedEntries.flatMap((entry) => entry.scope === "library_holding" ? [entry.item] : []),
                          returnFocus: trigger,
                        }) } : {})}
                      />
                ) : null;
                return (
                  <section aria-labelledby="contents-title">
                    {(library || (workbench && api.v1Workstation && (!holdingsLoading || localOnly))) && (
                      <LibrarySearchField
                        key={`${account.id}:${library?.id ?? "private"}`}
                        api={api}
                        accountId={account.id}
                        library={library}
                        localOnly={localOnly}
                        language={language}
                        t={t}
                        sort={sort}
                        onSortChange={onSortChange}
                        revision={revision}
                        {...(workbench && api.v1Workstation && { searchDestinations, hasSelectedHoldings: !!selectionToolbar })}
                        {...(workbench && librarySearchRequest && { searchRequest: librarySearchRequest, onSearchRequestHandled: () => setLibrarySearchRequest(undefined) })}
                        onStateChange={reconcileLibrarySearch}
                        onOpenResult={(result) => { if (library) void openSearchResult(library, result); }}
                        {...(api.workspace ? { onOpenTextPage: (target: TextPageTarget, trigger: HTMLElement) => openResearch({ resourceId: target.fileId,
                          sourceId: target.sourceId, readerPage: target.page, returnFocus: trigger }) } : {})}
                        renderResults={(results, controls) => (<>
                          {selectionToolbar}
                          {results.some((result) => result.holding) && renderEntries([], [], results.flatMap((result) => result.holding ? [result.holding] : []), controls.pageEnd, controls.sort === "relevance" ? "newest" : controls.sort, controls.onSortChange)}
                          {library && results.filter((result) => !result.holding).map((result) => (
                            <button key={result.fileId} className="library-search-result" type="button" onClick={() => void openSearchResult(library, result)}>
                              {result.catalogueDisplayTitle || result.canonicalTitle || result.displayName}
                            </button>
                          ))}
                          {!results.some(result => result.holding) && controls.pageEnd}
                        </>)}
                      />
                    )}
                    <h2 id="contents-title" className="catalogue-section-title">{t("library.catalogueTitle")}</h2>
                    {!librarySearchActive && selectionToolbar}
                    {librarySearchActive || localOnly ? null : catalogueLoading ? <LoadingRows /> : !library ? (
                      <EmptyState title={t("sharedLibrary.empty")} />
                    ) : catalogueEmpty ? (
                      <EmptyState title={t("sharedLibrary.noHoldings")} />
                    ) : (
                      renderEntries(rootFolders, rootFiles, holdings, nextCursor && (
                        <LibraryPageEnd cursor={nextCursor} loading={loadingMore} error={pageError} onNext={onLoadMore} language={language} />
                      ))
                    )}
                  </section>
                );
              }}
            />
          </>
        )}

        {showCatalogueStatus && catalogueStatus}
        {!workbench && activities}

        {view === "library" && account.role === "owner" && path.length > 0 && (
          <section aria-labelledby="contents-title">
            <h2 id="contents-title" className="visually-hidden">{t("folder.contentsTitle")}</h2>
            {selectedEntries.length > 0 && (
              <BulkToolbar
                mode="library"
                selectedCount={selectedEntries.length}
                busy={busyId === "bulk"}
                onClear={() => setSelectedKeys(new Set())}
                {...(selectionCapabilities.move ? { onMove: (trigger: HTMLElement) => setMoveRequest({ kind: "bulk", items: selectedEntries.filter(isAccountEntry), returnFocus: trigger }) } : {})}
                {...(selectionCapabilities.recycle ? { onRecycle: () => void recycleSelected().catch(() => undefined) } : {})}
                {...(selectionCapabilities.favoriteAdd ? { onFavoriteAdd: () => void runFavoriteSelection(true) } : {})}
                {...(selectionCapabilities.favoriteRemove ? { onFavoriteRemove: () => void runFavoriteSelection(false) } : {})}
              />
            )}
            {loading ? <LoadingRows /> : isLibraryEmpty ? (
              <EmptyState title={t("folder.emptyTitle")} />
            ) : (
              <EntryTable
                folders={entries.folders}
                files={entries.files}
                busyId={busyId}
                onEnterFolder={enterFolder}
                onRenameFolder={renameFolder}
                onMoveFolder={moveFolder}
                onDeleteFolder={deleteFolder}
                onPreview={(file, trigger) => void openPreview(file, trigger)}
                onDownload={(file) => void downloadFile(file)}
                onRenameFile={renameFile}
                onMoveFile={moveFile}
                onDeleteFile={deleteFile}
                starFileIds={favoriteFileIds}
                starFolderIds={favoriteFolderIds}
                onToggleFileFavorite={(file) => void toggleFileFavorite(file)}
                onToggleFolderFavorite={(folder) => void toggleFolderFavorite(folder)}
                selectedKeys={selectedKeys}
                onToggleSelected={toggleSelection}
                selectionDisabled={busyId === "bulk"}
              />
            )}
          </section>
        )}

        {view === "pending" && (
          <section aria-labelledby="pending-title">
            <div className="section-heading">
              <h2 id="pending-title">{t("pending.title")}</h2>
              <button className="button button--quiet" type="button" onClick={refresh}>{t("pending.refresh")}</button>
            </div>
            {loading ? <LoadingRows /> : pending.length === 0 ? (
              <EmptyState title={t("pending.emptyTitle")} />
            ) : (
              <div className="card-list">
                {pending.map((file) => {
                  const sameSessionJob = jobs.find((job) => job.fileId === file.id);
                  const fallback = sourceRecoveryFallbacks[file.id];
                  const sameSessionActive = sameSessionJob && !["paused", "resumable", "error"].includes(sameSessionJob.phase);
                  return <article className="pending-card" key={file.id}>
                    <FileBadge file={file} />
                    <div className="entry-primary">
                      <strong>{file.displayName}</strong>
                      <span>{formatBytes(file.sizeBytes)} · {sameSessionActive ? t("pending.inActivity") : t("pending.readyToContinue")}</span>
                      {fallback && <span className="pending-source-fallback" role="alert">{fallback}</span>}
                    </div>
                    <PendingUploadSource upload={upload} file={file} active={!!sameSessionActive} resumeLabel={t("upload.continue")}
                      buttonClass="button button--small" />
                    {!fallback && <span className="visually-hidden">{t("pending.chooseOriginal")}</span>}
                    <button className="button button--small button--danger" type="button" aria-label={t("upload.abandonAria", { name: file.displayName })} onClick={() => {
                      if (!window.confirm(t("upload.abandonConfirm", { name: file.displayName }))) return;
                      void runAction(file.id, t("upload.abandoned"), () => upload.abandonPending(file));
                    }}>{t("upload.abandon")}</button>
                  </article>;
                })}
              </div>
            )}
          </section>
        )}

        {view === "favorites" && (
          <section aria-labelledby="favorites-title">
            <h2 id="favorites-title" className="visually-hidden">{t("nav.favorites")}</h2>
            {selectedEntries.length > 0 && (
              <BulkToolbar
                mode="favorites"
                selectedCount={selectedEntries.length}
                busy={busyId === "bulk"}
                onClear={() => setSelectedKeys(new Set())}
                {...(selectionCapabilities.move ? { onMove: (trigger: HTMLElement) => setMoveRequest({ kind: "bulk", items: selectedEntries.filter(isAccountEntry), returnFocus: trigger }) } : {})}
                {...(selectionCapabilities.recycle ? { onRecycle: () => void recycleSelected().catch(() => undefined) } : {})}
                {...(selectionCapabilities.favoriteAdd ? { onFavoriteAdd: () => void runFavoriteSelection(true) } : {})}
                {...(selectionCapabilities.favoriteRemove ? { onFavoriteRemove: () => void runFavoriteSelection(false) } : {})}
              />
            )}
            {favoritesError !== null ? (
              <div className="alert alert--error" role="alert">
                {describeError(favoritesError, language)}
                <button type="button" onClick={refresh}>{t("pending.refresh")}</button>
              </div>
            ) : favorites === null ? <LoadingRows /> : favoriteFiles.length + favoriteFolders.length + favoriteLibraryHoldings.length === 0 ? (
              <EmptyState title={t("favorites.emptyTitle")} />
            ) : (
              <EntryTable
                folders={favoriteFolders}
                files={favoriteFiles}
                libraryHoldings={favoriteLibraryHoldings}
                busyId={busyId}
                onEnterFolder={enterFavoriteFolder}
                onRenameFolder={renameFolder}
                onMoveFolder={moveFolder}
                onDeleteFolder={deleteFolder}
                onPreview={(file, trigger) => void openPreview(file, trigger)}
                onDownload={(file) => void downloadFile(file)}
                onRenameFile={renameFile}
                onMoveFile={moveFile}
                onDeleteFile={deleteFile}
                onPreviewHolding={(library, holding, trigger) => void openLibraryPreview(library, holding, trigger)}
                onReadHolding={readLibraryHolding}
                onOpenHoldingDetails={(library, holding, trigger) => openResourceDetails(library, holding, trigger)}
                {...(api.workspace ? { onAddToResearch: (_library: LibrarySummary, holding: LibraryHolding, trigger?: HTMLElement) => void addLibraryHoldingToResearch(holding, trigger) } : {})}
                {...(api.manuscripts ? { onSendToWriting: (library: LibrarySummary, holding: LibraryHolding, trigger?: HTMLElement) => setWritingPickerRequest({ mode: "link_source", libraryId: library.id, fileId: holding.file.id, sourceTitle: libraryHoldingDisplayTitle(holding, language), returnFocus: trigger ?? null }) } : {})}
                onDownloadHolding={(library, holding) => void downloadLibraryHolding(library, holding)}
                starFileIds={favoriteFileIds}
                starFolderIds={favoriteFolderIds}
                onToggleFileFavorite={(file) => void toggleFileFavorite(file)}
                onToggleFolderFavorite={(folder) => void toggleFolderFavorite(folder)}
                selectedKeys={selectedKeys}
                onToggleSelected={toggleSelection}
                selectionDisabled={busyId === "bulk"}
              />
            )}
          </section>
        )}

        {view === "recycle" && (
          <section aria-labelledby="recycle-title">
            <div className="section-heading"><h2 id="recycle-title">{t("recycle.title")}</h2>{!recycleLoading && <span>{t(recycleCount === 1 ? "folder.singleItem" : "folder.items", { count: formatCount(language, recycleCount) })}</span>}</div>
            {libraryRecycleError !== null && <div className="alert alert--error" role="alert">{describeError(libraryRecycleError, language)} <button type="button" onClick={() => setLibraryRecycleError(null)}>{t("alert.dismiss")}</button></div>}
            {selectedEntries.length > 0 && (
              <BulkToolbar
                mode="recycle"
                selectedCount={selectedEntries.length}
                busy={busyId === "bulk"}
                onClear={() => setSelectedKeys(new Set())}
                {...(selectionCapabilities.restore ? { onRestore: () => void restoreSelectedRecycle().catch(() => undefined) } : {})}
                {...(selectionCapabilities.permanentDelete ? { onPermanentDelete: () => void permanentlyDeleteSelectedRecycle() } : {})}
              />
            )}
            {recycleLoading ? <LoadingRows /> : recycleCount === 0 && libraryRecycleError === null ? (
              <EmptyState title={t("recycle.emptyTitle")} />
            ) : recycleCount > 0 ? (
              <div className="card-list">
                {recycle.folders.map((folder) => (
                  <article className={selectedKeys.has(selectionKey("account_folder", folder.id)) ? "recycle-card is-selected" : "recycle-card"} key={folder.id}>
                    <label className="entry-select-control">
                      <input
                        className="entry-select"
                        type="checkbox"
                        aria-label={t("bulk.selectAria", { name: folder.name })}
                        checked={selectedKeys.has(selectionKey("account_folder", folder.id))}
                        disabled={busyId === "bulk" || (selectedKeys.size >= MAX_BULK_ITEMS && !selectedKeys.has(selectionKey("account_folder", folder.id)))}
                        onChange={() => toggleSelection({ scope: "account_folder", item: folder })}
                      />
                      <span className="entry-select-box" aria-hidden="true" />
                    </label>
                    <FolderBadge />
                    <div className="entry-primary"><strong>{folder.name}</strong><span>{t("recycle.folderDeleted", { date: formatDate(folder.deletedAt, language) })}</span></div>
                    <button className="button button--small" type="button" aria-label={t("recycle.restoreFolderAria", { name: folder.name })} disabled={busyId === folder.id} onClick={() => void runAction(folder.id, t("recycle.folderRestored"), () => api.restoreFolder(folder.id))}>{t("recycle.restore")}</button>
                    <button className="button button--small button--danger" type="button" aria-label={t("recycle.deleteForeverAria", { name: folder.name })} disabled={busyId === folder.id} onClick={() => {
                      if (window.confirm(t("folder.permanentConfirm", { name: folder.name }))) {
                        void runAction(folder.id, t("folder.permanentDeleted"), () => purgeItem(api.permanentlyDeleteFolder(folder.id, folder.version), false));
                      }
                    }}>{t("recycle.deleteForever")}</button>
                  </article>
                ))}
                {recycle.files.map((file) => (
                  <article className={selectedKeys.has(selectionKey("account_file", file.id)) ? "recycle-card is-selected" : "recycle-card"} key={file.id}>
                    <label className="entry-select-control">
                      <input
                        className="entry-select"
                        type="checkbox"
                        aria-label={t("bulk.selectAria", { name: file.displayName })}
                        checked={selectedKeys.has(selectionKey("account_file", file.id))}
                        disabled={busyId === "bulk" || (selectedKeys.size >= MAX_BULK_ITEMS && !selectedKeys.has(selectionKey("account_file", file.id)))}
                        onChange={() => toggleSelection({ scope: "account_file", item: file })}
                      />
                      <span className="entry-select-box" aria-hidden="true" />
                    </label>
                    <FileBadge file={file} />
                    <div className="entry-primary"><strong>{file.displayName}</strong><span>{formatBytes(file.sizeBytes)} · {t("recycle.fileDeleted", { date: formatDate(file.deletedAt, language) })}</span></div>
                    <button className="button button--small" type="button" aria-label={t("recycle.restoreFileAria", { name: file.displayName })} disabled={busyId === file.id} onClick={() => void runAction(file.id, t("file.restored"), () => api.restoreFile(file.id))}>{t("recycle.restore")}</button>
                    <button className="button button--small button--danger" type="button" aria-label={t("recycle.deleteForeverAria", { name: file.displayName })} disabled={busyId === file.id} onClick={() => {
                      if (window.confirm(t("file.permanentConfirm", { name: file.displayName }))) {
                        void runAction(file.id, t("file.permanentDeleted"), () => purgeItem(api.permanentlyDeleteFile(file.id, file.version), false));
                      }
                    }}>{t("recycle.deleteForever")}</button>
                  </article>
                ))}
                {recycleLibrary && libraryRecycle.files.map((entry) => {
                  const restoreActionId = `library-restore:${entry.file.id}`;
                  const deleteActionId = `library-delete:${entry.file.id}`;
                  const key = selectionKey("library_recycle_holding", entry.file.id, recycleLibrary.id);
                  const displayTitle = entry.canonicalTitle?.trim() || entry.file.displayName;
                  return (
                    <article
                      className={selectedKeys.has(key) ? "recycle-card is-selected" : "recycle-card"}
                      data-entry-kind="library-recycle-holding"
                      key={`${recycleLibrary.id}:${entry.file.id}`}
                    >
                      <label className="entry-select-control">
                        <input
                          className="entry-select"
                          type="checkbox"
                          aria-label={t("bulk.selectAria", { name: displayTitle })}
                          checked={selectedKeys.has(key)}
                          disabled={busyId === "bulk" || (selectedKeys.size >= MAX_BULK_ITEMS && !selectedKeys.has(key))}
                          onChange={() => toggleSelection({
                            scope: "library_recycle_holding",
                            library: recycleLibrary,
                            item: entry,
                          })}
                        />
                        <span className="entry-select-box" aria-hidden="true" />
                      </label>
                      <FileBadge file={entry.file} />
                      <div className="entry-primary"><strong>{displayTitle}</strong><span>{t("recycle.sharedSource", { library: recycleLibrary.name })} · {formatBytes(entry.file.sizeBytes)} · {t("recycle.fileDeleted", { date: formatDate(entry.file.deletedAt, language) })}
                        {entry.state === "purging" && <> · {t("recycle.purging")}</>}</span></div>
                      {account.role === "owner" && <button
                        className="button button--small"
                        type="button"
                        aria-label={t("recycle.restoreFileAria", { name: displayTitle })}
                        disabled={entry.state === "purging" || busyId === restoreActionId || busyId === deleteActionId}
                        onClick={() => restoreRecycledLibraryHolding(recycleLibrary, entry)}
                      >{t("recycle.restore")}</button>}
                      {account.role === "owner" && <button
                        className="button button--small button--danger"
                        type="button"
                        aria-label={t("recycle.deleteForeverAria", { name: displayTitle })}
                        disabled={busyId === restoreActionId || busyId === deleteActionId}
                        onClick={() => {
                          if (!window.confirm(t("library.permanentConfirm", { name: displayTitle, library: recycleLibrary.name }))) return;
                          void runAction(
                            deleteActionId,
                            t("file.permanentDeleted"),
                            () => purgeItem(api.permanentlyDeleteLibraryHolding(recycleLibrary.id, entry.file.id, entry.version), true),
                          ).then(ok => { if (!ok) setLibraryRecycleRevision(value => value + 1); });
                        }}
                      >{t("recycle.deleteForever")}</button>}
                    </article>
                  );
                })}
              </div>
            ) : null}
          </section>
        )}

        {dropOverlay !== null && view === "library" && (
          <div className="drop-overlay" role="status" aria-label={t("drop.aria")}>
            <div className="drop-panel">
              <UploadIcon size={30} className="drop-icon" />
              <strong>{t("drop.title", { folder: path.at(-1)?.name ?? t("nav.library") })}</strong>
              {dropOverlay.count !== null && <span>{t("drop.count", { count: dropOverlay.count })}</span>}
            </div>
          </div>
        )}
      </main>
      {workbenchLibrary && workbenchInspectorOpen && <>
        <div className="workbench-inspector-splitter" role="separator" aria-label={language === "zh-CN" ? "调整文献详情宽度" : "Resize document details"} aria-orientation="vertical" tabIndex={narrowWorkbench ? -1 : 0} onPointerDown={resizeWorkbenchInspector} onKeyDown={(event) => { if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); setWorkbenchInspectorWidth((width) => Math.max(290, Math.min(520, width + (event.key === "ArrowLeft" ? 10 : -10)))); } }} />
        <aside className={`workbench-inspector${inlineDetails ? " is-open" : ""}`} aria-label={language === "zh-CN" ? "文献详情面板" : "Document details panel"}>
          {detailsSurface}
        </aside>
      </>}

    </div>

    </WritingSourceOpen>
      {desktopSplit && <DesktopSplitter label={language === "zh-CN" ? "调整原件与文稿宽度" : "Resize source and manuscript"} />}
      {researchRequest && api.workspace && <WorkspaceDialog key={`research-workspace:${account.id}`} api={api.workspace} localOcr={api.localOcr} aiGateway={api.aiGateway} documentText={api.documentText} accountId={account.id} navigationRequest={researchRequest}
        v1Api={api.v1Workstation} sharedProjects={api.manuscripts?.shared} splitWriting={desktopSplit}
        {...(workbench ? { presentation: "workbench" as const, documentTabs: researchTabs, overviewContext: researchOverview } : {})}
        {...(researchRequest.sharedQuotation?.accountId===account.id && api.manuscripts?.shared && {
          quotationSource:{selection:researchRequest.sharedQuotation.selection,api:api.manuscripts.shared}})}
        {...(researchRequest.section ? { initialSection: researchRequest.section } : {})}
        {...(researchRequest.collectionId ? { initialCollectionId: researchRequest.collectionId } : {})}
        {...(researchRequest.resourceId ? { initialResourceId: researchRequest.resourceId } : {})}
        {...(researchRequest.sourceId ? { expectedSourceId: researchRequest.sourceId } : {})}
        {...(researchRequest.artifactVersionId && { expectedArtifactVersionId: researchRequest.artifactVersionId })}
        {...(researchRequest.physicalPage ? { initialPhysicalPage: researchRequest.physicalPage } : {})}
        {...(researchRequest.readerPage ? { initialReaderPage: researchRequest.readerPage } : {})}
        {...(researchRequest.readerLinkId ? { readerLinkId: researchRequest.readerLinkId } : {})}
        returnFocus={researchRequest.returnFocus} onClose={closeResearch}
        onWriting={!workbench && api.manuscripts ? () => goToView("writing") : undefined}
        onSendToEvidence={api.manuscripts ? (payload) => setWritingPickerRequest({ mode: "save_evidence", ...payload }) : undefined}
        onQuoteToDraft={desktopSplit && citationCommand?.manuscriptId === writingContext.manuscriptId ? citationCommand?.quote : undefined}
        {...(canSendHolding && {onShare: (resource: WorkspaceResource, physicalPage:number, trigger:HTMLElement) => {
          if (resource.libraryId) setShareHolding({title:resource.title,returnFocus:trigger,
            target:{libraryId:resource.libraryId,fileId:resource.resourceId,sourceId:resource.sourceId,physicalPage,
              ...(resource.artifactVersionId && {artifactVersionId:resource.artifactVersionId})}});
        }})}
        onRegisterNavigationGuard={registerResearchGuard} asPage
        onCitation={api.generateLibraryCitation ? async (resource, trigger) => {
          if (!resource.libraryId || !resource.sourceId) throw new ApiError(404, "not_found");
          ++previewRequest.current;
          // Physical PDF page is navigation evidence, never a printed locator.
          setCitationRequest({ resource: { ...resource, libraryId: resource.libraryId }, returnFocus: trigger });
        } : undefined}
        onRouteChange={(resource, context) => {
          if (!isWorkstationResearchRoute(window.location.pathname)) return;
          const location = researchLocation(resource ? { resourceId: resource.resourceId, sourceId: resource.sourceId } : context);
          writeViewPreference(account.id, "research-active", resource ? location : null);
          if (context) writeViewPreference(account.id, "research-overview", context);
          const currentState = window.history.state;
          window.history.replaceState({ ...currentState, academiccloudResearch: { ...location, accountId: account.id,
            ...(currentState?.academiccloudResearch?.fromApp ? { fromApp: true } : {}) } }, "", workstationRoutes(window.location.pathname).research);
          setResearchPage(current => current && JSON.stringify(current.location) !== JSON.stringify(location)
            ? { ...current, location } : current);
        }}
        onDownloadReader={downloadResearchResource}
        onAuthorizeReader={async (resource: WorkspaceResource) => {
          if (resource.mediaType !== "application/pdf") throw new ApiError(415, "unsupported_media_type");
          const authorization = await authorizeResourceOriginal(api, resource);
          return {
            url: authorization.url,
            expiresAt: authorization.expiresAt,
            sizeBytes: authorization.sizeBytes,
            checksum: authorization.checksum,
            download: () => downloadResearchResource(resource),
          };
        }}
        onOpenResource={async (resource: WorkspaceResource, physicalPage?: number) => {
          if (preview?.resourceId === resource.resourceId && preview.sourceId === resource.sourceId && physicalPage === undefined) return () => {};
          const requestId = ++previewRequest.current;
          let details: ResourceDetailsRequest | undefined;
          if (resource.libraryId) {
            const [libraries, detail] = await Promise.all([api.listLibraries(), api.getLibraryHoldingDetails(resource.libraryId, resource.resourceId)]);
            const library = libraries.find((entry) => entry.id === resource.libraryId);
            if (!library || !detail.holding) throw new ApiError(404, "not_found");
            details = { library, holding: detail.holding, returnFocus: researchRequest.returnFocus };
            if (!canPreviewFile(detail.holding.file)) {
              if (requestId !== previewRequest.current) throw new ApiError(409, "concurrent_change");
              return () => setResourceDetailsRequest(details!);
            }
          }
          const authorization = await authorizeResourceOriginal(api, resource);
          if (requestId !== previewRequest.current) throw new ApiError(409, "concurrent_change");
          const url = new URL(authorization.url, window.location.href);
          if (physicalPage !== undefined) url.hash = `page=${physicalPage}`;
          const focus = researchRequest.returnFocus;
          const download = () => downloadResearchResource(resource);
          return () => setPreview({ requestId, resourceId: resource.resourceId, sourceId: resource.sourceId,
            file: { displayName: resource.title, mediaType: resource.mediaType ?? "application/octet-stream" },
            url: url.toString(), expiresAt: authorization.expiresAt, error: null, returnFocus: focus, download,
            renew: async () => {
              const next = await authorizeResourceOriginal(api, resource);
              return next;
            },
            ...(details ? { resource: details } : {}),
            retry: () => openResearch({ resourceId: resource.resourceId, sourceId: resource.sourceId, returnFocus: focus }),
          });
        }} />}
    </>;
  const dialogs = <>
      {newFolderOpen && (
        <NewFolderDialog
          onClose={() => setNewFolderOpen(false)}
          onCreate={(name) => void createFolder(name)}
          busy={busyId === "new-folder"}
          returnFocus={newFolderTriggerRef.current}
        />
      )}
      {administration !== null && (
        <WorkstationReviewProvider><OwnerAdministrationDialog
          api={api}
          ownerId={account.id}
          onClose={() => {if(administration.section==="ocr-retention") setOcrRevision(n=>n+1);setAdministration(null);}}
          returnFocus={administration.trigger}
          initialSection={administration.section}
          onAnnouncementChanged={() => setAnnouncementRevision((value) => value + 1)}
          onLibraryChanged={refresh}
        /></WorkstationReviewProvider>
      )}
      {aiSettingsTrigger && api.aiGateway && <AiSettingsDialog key={`ai-settings:${account.id}`}
        api={api.aiGateway} accountId={account.id} returnFocus={aiSettingsTrigger}
        onConnected={() => assistantBroker?.setPresentation("dock")}
        onClose={() => { setAiSettingsTrigger(null); assistantBroker?.settingsChanged(); }} />}
      {databasesTrigger && api.databaseDirectory && <DatabaseDirectoryDialog key={`database-directory:${account.id}`} api={api.databaseDirectory} language={language}
        catalogSearch={api.researchSources?.federatedSearch}
        returnFocus={databasesTrigger} onClose={() => setDatabasesTrigger(null)} />}
      {appearanceTrigger && <Suspense fallback={null}><AppearanceDialog returnFocus={appearanceTrigger} onClose={() => setAppearanceTrigger(null)} /></Suspense>}
      {workbench && intake && <Suspense fallback={null}><LibraryIntake key={account.id + ":" + account.role} api={api} requiresReview={account.role !== "owner"}
        uploadQueue={upload}
        onUploadBatch={(entries, privateInbox) => upload.enqueueFiles(entries, privateInbox ? null : intake.folderId,
          privateInbox ? "research_inbox" : undefined)}
        {...(api.researchInbox && api.manuscripts && api.workspace && {
          onPrivateUpload: (file, handle, displayName) => enqueueFile(file, undefined, null, handle, "research_inbox", displayName)
        })}
        {...(intake.selection && { initialSelection: intake.selection })} onClose={() => setIntake(null)}
        onUpload={(file, handle, displayName) => enqueueFile(file, undefined, intake.folderId, handle, undefined, displayName)} /></Suspense>}
      {inboxTrigger && api.researchInbox && api.manuscripts && <ResearchInboxDialog api={api.researchInbox} manuscripts={api.manuscripts}
        language={language} returnFocus={inboxTrigger} onClose={() => setInboxTrigger(null)}
        owner={account.role === "owner"} uploadRevision={revision}
        uploading={jobs.some(job => job.destination === "research_inbox" && !["complete", "error", "paused", "resumable", "abandoned"].includes(job.phase))}
        onUpload={files => upload.enqueueFiles(files.map(file => ({ file })), null, "research_inbox")}
        onRead={source => {
          if (openResearch({ resourceId: source.fileId, sourceId: source.sourceId, returnFocus: inboxTrigger })) setInboxTrigger(null);
        }} />}
      {sourcesTrigger && api.researchSources && <ResearchSourcesDialog key={`research-sources:${account.id}`}
        api={api.researchSources} accountId={account.id} returnFocus={sourcesTrigger}
        onClose={() => { setSourcesTrigger(null); assistantBroker?.settingsChanged(); refresh(); }} />}
      {deviceRead?.accountId===account.id && desktop?.localCore && desktop.originals && <DeviceOriginalReader key={account.id+deviceRead.key}
        device={desktop.localCore} originals={desktop.originals} sourceKey={deviceRead.key} initialPage={deviceRead.page} api={api}
        onRead={target=>openResearch({...target,returnFocus:null})}
        {...(api.v1Workstation && {v1Api:api.v1Workstation})} zh={language==="zh-CN"} close={()=>setDeviceRead(null)}/>}
      {api.v1Workstation && <GlobalHybridSearchDialog key={`global-search:${account.id}`}
        api={api.v1Workstation} open={!!globalSearchTrigger} returnFocus={globalSearchTrigger}
        submittedQuery={submittedSearch} onClose={() => { setGlobalSearchTrigger(null); setSubmittedSearch(null); }} zh={language === "zh-CN"}
        destinations={searchDestinations} />}
      {desktop?.localResearch && researchToolTrigger && <LocalResearchDialog runtime={desktop.localResearch}
        trigger={researchToolTrigger} close={() => setResearchToolTrigger(null)} zh={language === "zh-CN"} />}
      {api.v1Workstation && activityTab && <WorkstationHubDialog key={account.id}
        api={api.v1Workstation} manuscripts={api.manuscripts} open direct={!!workstation} initialTab={activityTab} onClose={() => setActivityTab(null)}
        {...(assistantBroker?.available && api.agentSession && { onOpenConversation: (conversationId: string) => {
          setActivityTab(null);
          assistantBroker.ask({conversationId, send: false});
        } })}
        zh={language === "zh-CN"} />}
      {api.scholarlyV2 && studioTab && <Suspense fallback={null}>{"tab" in studioTab ? <ScholarlyStudioDialog
        api={api} open={true} initialTab={studioTab.tab} initialProjectId={studioTab.projectId}
        onOpenManuscript={(projectId, manuscriptId) => { goToView("writing", { projectId, manuscriptId }); }}
        onClose={() => setStudioTab(null)} zh={language === "zh-CN"} /> : <ResearchTaskHistoryDialog
          v2={api.scholarlyV2} scope={studioTab} onClose={() => setStudioTab(null)} zh={language === "zh-CN"}/>}</Suspense>}
      {!inlineDetails && detailsSurface}
      {shareHolding && api.manuscripts?.shared && <ShareHoldingDialog request={shareHolding} shared={api.manuscripts.shared}
        account={account.id} zh={language === "zh-CN"} close={() => setShareHolding(null)}
        onSent={(thread, recipient) => { setShareHolding(null); setNotice({thread,recipient}); }}/>}
      {typeof notice === "object" && <div className="alert alert--success app-notice discussion-sent" role="status">
        <span>{language === "zh-CN" ? "已发送给 " + notice.recipient : "Sent to " + notice.recipient}</span>
        <button type="button" onClick={() => {
          if (goToView("communication")) {
            setDiscussionTarget({kind:"direct",id:notice.thread});
            setNotice("");
          }
        }}>{language === "zh-CN" ? "查看会话" : "Open conversation"}</button>
        <button type="button" onClick={() => setNotice("")}>{t("alert.dismiss")}</button>
      </div>}
      {workbenchMenu && <WorkbenchContextMenu x={workbenchMenu.x} y={workbenchMenu.y} trigger={workbenchMenu.trigger} label={t("menu.aria", { name: libraryHoldingDisplayTitle(workbenchMenu.holding, language) })} items={workbenchMenuItems} disabled={busyId !== null} onClose={() => setWorkbenchMenu(null)} />}
      {collectionPicker && api.workspace && <WorkbenchCollectionPicker api={api.workspace} state={workbenchCollections} resourceIds={collectionPicker.resourceIds} language={language} returnFocus={collectionPicker.returnFocus} onClose={() => setCollectionPicker(null)} onSaved={(count) => setNotice(language === "zh-CN" ? `已将 ${count} 项资料加入收藏集` : `Added ${count} resources to collection`)} />}
      {citationRequest && <CitationDialog key={account.id} api={api} {...citationRequest} onClose={() => setCitationRequest(null)} />}
      {batchNamingRequest && (
        <BatchNamingDialog
          api={api}
          library={batchNamingRequest.library}
          holdings={batchNamingRequest.holdings}
          onClose={() => setBatchNamingRequest(null)}
          onApplied={() => {
            // Keep the modal open so the per-item result list stays visible;
            // the manager closes it explicitly after review.
            setSelectedKeys(new Set());
            refresh();
          }}
        />
      )}
      {batchCatalogRequest && (
        <BatchCatalogDialog
          api={api}
          library={batchCatalogRequest.library}
          initialHoldings={batchCatalogRequest.holdings}
          covered={preview !== null}
          onPreviewPage={(holding, page, trigger) => {
            if (holding.sourceId) void openLibraryPreview(batchCatalogRequest.library, holding, trigger, holding.sourceId, page);
          }}
          historyOnly={batchCatalogRequest.historyOnly || account.role !== "owner"}
          reviewSession={catalogReviewSession}
          onSubmitted={() => setMetadataStatusRevision(value => value + 1)}
          onClose={() => setBatchCatalogRequest(null)}
          onApplied={() => {
            setCatalogRevision(value => value + 1);
            setSelectedKeys(new Set());
            refresh();
          }}
        />
      )}
      {metadataRecoveryRequest && (
        <MetadataRecoveryDialog
          api={api}
          library={metadataRecoveryRequest.library}
          holdings={metadataRecoveryRequest.holdings}
          returnFocus={metadataRecoveryRequest.returnFocus}
          onClose={() => setMetadataRecoveryRequest(null)}
          onSettled={(results) => {
            const { library, holdings } = metadataRecoveryRequest;
            const byFileId = new Map(holdings.map(holding => [holding.file.id, holding]));
            const accepted = new Map<string, MetadataActivity>();
            for (const { fileId, job, status } of results ?? []) {
              const holding = byFileId.get(fileId);
              if (holding && job && ["queued", "retried", "active"].includes(status)) {
                accepted.set(fileId, { library, holding, job, state: job.state === "succeeded" ? "extraction_only" : job.state });
              }
            }
            if (accepted.size) setMetadataActivities(current => [...accepted.values(), ...current.filter(activity =>
              activity.library.id !== library.id || !accepted.has(activity.holding.file.id))]);
            setMetadataStatusRevision((value) => value + 1);
          }}
        />
      )}
      {preview && <PreviewDialog preview={preview} covered={resourceDetailsRequest !== null || citationRequest !== null}
        contextIdentity={preview.sourceId ? { resourceId: preview.resourceId, sourceId: preview.sourceId, libraryId: preview.resource?.library.id ?? null } : undefined}
        onClose={closeDocumentPreview} onDownload={() => void preview.download()}
        onDetails={preview.resource ? (trigger) => setResourceDetailsRequest({ ...preview.resource!, returnFocus: trigger }) : undefined}
        onCitation={preview.resource ? (trigger) => setCitationRequest({ ...preview.resource!, returnFocus: trigger }) : undefined}
        onAddToResearch={api.workspace && preview.sourceId ? (trigger) => addResourceToResearch(preview.resourceId, trigger, preview.sourceId) : undefined}
        onResearch={!batchCatalogRequest && api.workspace && preview.sourceId ? (trigger, physicalPage) => openResearch({ resourceId: preview.resourceId, sourceId: preview.sourceId!, ...(physicalPage ? { physicalPage } : {}), returnFocus: trigger }) : undefined} />}
      {writingPickerRequest && api.manuscripts && (
        <WritingProjectPicker
          api={api}
          language={language}
          mode={writingPickerRequest.mode}
          libraryId={writingPickerRequest.libraryId}
          fileId={writingPickerRequest.fileId}
          {...(writingPickerRequest.sourceId ? { capture: { sourceId: writingPickerRequest.sourceId, expectedAccountId: account.id } } : {})}
          sourceTitle={writingPickerRequest.sourceTitle}
          initialPage={writingPickerRequest.initialPage}
          initialQuote={writingPickerRequest.initialQuote}
          initialNote={writingPickerRequest.initialNote}
          initialLocator={writingPickerRequest.initialLocator}
          initialKind={writingPickerRequest.initialKind}
          returnFocus={writingPickerRequest.returnFocus}
          onClose={() => setWritingPickerRequest(null)}
          onCompleted={({ projectId, projectTitle, openWriting }) => {
            setWritingPickerRequest(null);
            setWritingRevision((value) => value + 1);
            setNotice(
              language === "zh-CN"
                ? writingPickerRequest.mode === "save_evidence"
                  ? `证据卡已存入课题「${projectTitle}」`
                  : `已加入课题「${projectTitle}」`
                : writingPickerRequest.mode === "save_evidence"
                  ? `Saved evidence card to "${projectTitle}"`
                  : `Linked to writing project "${projectTitle}"`,
            );
            if (openWriting) goToView("writing", { projectId, manuscriptId: null });
          }}
        />
      )}
      {moveRequest && (
        <MoveDialog
          api={api}
          request={moveRequest}
          onClose={() => setMoveRequest(null)}
          onMove={async (folderId) => {
            if (moveRequest.kind === "bulk") {
              await api.bulkOperation({
                action: "move",
                items: moveRequest.items.map(toBulkItem),
                destinationFolderId: folderId,
              });
              setSelectedKeys(new Set());
              setNotice(t("bulk.completed", { count: moveRequest.items.length }));
            } else if (moveRequest.kind === "folder") {
              await api.updateFolder(moveRequest.item.id, { parentId: folderId });
              setNotice(t("move.folderMoved"));
            } else {
              await api.updateFile(moveRequest.item.id, { folderId });
              setNotice(t("move.fileMoved"));
            }
            refresh();
            setMoveRequest(null);
          }}
        />
      )}
      {paletteTrigger !== null && (
        <CommandPalette
          {...(workbench && api.v1Workstation && { onSearch: (query: string, trigger: HTMLElement) => openWorkspaceSearch(trigger, query) })}
          items={workspacePaletteItems(commands, t, language === "zh-CN", researchRequest && !desktopSplit ? null : view, !!researchRequest, themeMode, !!workstation)}
          language={language}
          returnFocus={paletteTrigger}
          onClose={() => setPaletteTrigger(null)}
        />
      )}
    </>;
  if (!workbench) return <>{body}{dialogs}</>;
  const zh = language === "zh-CN";
  const activeCollection = researchRequest?.section === "collections" ? researchRequest.collectionId : undefined;
  const collections = api.workspace && <WorkbenchCollectionsNavigation rail key={account.id} api={api.workspace} state={workbenchCollections} accountId={account.id} language={language}
    activeId={activeCollection} onOpen={collection => openResearch({ section: "collections", collectionId: collection.id, returnFocus: null })}/>;
  const places = {
    library: collections,
    research: ownResearch.projects.length > 0 && <RailList label={zh ? "课题" : "Projects"} items={ownResearch.projects} more={zh ? "全部课题" : "All projects"}
      activeId={view === "projects" && bodyVisible ? writingContext.projectId : null}
      onOpen={project => goToView("projects", { projectId: project.id, manuscriptId: null })} onMore={trigger => commands["nav-research"]?.(trigger)}/>,
    writing: ownResearch.drafts.length > 0 && <RailList label={zh ? "文稿" : "Drafts"} items={ownResearch.drafts} more={zh ? "全部文稿" : "All drafts"}
      activeId={view === "writing" && bodyVisible ? writingContext.manuscriptId : null}
      onOpen={draft => goToView("writing", { projectId: draft.projectId, manuscriptId: draft.id })} onMore={trigger => commands["nav-writing"]?.(trigger)}/>,
  };
  const create = {
    library: commands["import-files"] && { label: zh ? "新增文献到资料库" : "Add to Library", run: commands["import-files"] },
    research: commands["new-project"] && { label: zh ? "新课题" : "Add project", run: commands["new-project"] },
    writing: commands["new-draft"] && { label: zh ? "写新文稿" : "Write a new draft", run: commands["new-draft"] },
  };
  return <WorkstationFrame tabsRef={setTabSlot} places={places} create={create} tools={workspaceTools(commands, t, zh)} inbox={commands["nav-inbox"]} recycle={commands["nav-recycle"]}
    crowded={desktopSplit && assistantBroker?.presentation === "dock"} split={toggleSplit && { on: desktopSplit, toggle: toggleSplit }}
    settings={workstation ? () => openDesktopPreferences("appearance") : undefined}
    nativeMenu={workstation?.menu && (trigger => { const at = trigger.getBoundingClientRect(); void workstation.menu!(at.left, at.bottom + 4); })}
    active={researchRequest && !desktopSplit ? readerDocumentOpen ? "library" : "research" : view === "projects" ? "research" : view === "notifications" ? null : view === "communication" || view === "writing" ? view : "library"}
    activities={!activityExpanded && activities} navigationRef={navigationRef} navigate={{
      library: commands["nav-library"], research: commands["nav-research"], writing: commands["nav-writing"],
      communication: commands["nav-communication"],
    }} toggleAssistant={commands["toggle-assistant"]} notifications={() => goToView("notifications")} search={setPaletteTrigger} shortcut={shortcut}
    sync={desktop?.localCore && <DesktopSyncControl buttonRef={syncButton} accountId={account.id} bridge={desktop.localCore} zh={language === "zh-CN"}/>}
    accountMenu={accountMenu} dialogs={<>{activityExpanded && activities}{dialogs}</>}><WorkbenchTabsSlot value={tabSlot}>{body}</WorkbenchTabsSlot></WorkstationFrame>;
}

export function ScholarlyRecordsDialog({
  api,
  availableFiles,
  onClose,
  returnFocus,
}: {
  api: AcademicCloudApi;
  availableFiles: FileEntry[];
  onClose: () => void;
  returnFocus: HTMLElement | null;
}) {
  const { language, t } = useLanguage();
  const [records, setRecords] = useState<ScholarlyRecordSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedRecord, setSelectedRecord] = useState<ScholarlyRecord | null>(null);
  const [nextBeforeId, setNextBeforeId] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [fileId, setFileId] = useState("");
  const [sharedLibraries, setSharedLibraries] = useState<Awaited<ReturnType<AcademicCloudApi["listLibraries"]>>>([]);
  const [submissionLibraryId, setSubmissionLibraryId] = useState("");
  const [submissionNotice, setSubmissionNotice] = useState("");
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const dialogRef = useModalDialog(onClose, busy !== null, returnFocus);
  const selected = selectedRecord?.id === selectedId ? selectedRecord : null;
  const attachableFiles = availableFiles.filter((file) => file.state === "active");

  function replaceRecord(record: ScholarlyRecord): void {
    const summary: ScholarlyRecordSummary = {
      id: record.id,
      label: record.label,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      artifactCount: record.artifactCount,
    };
    setRecords((current) => current.some((item) => item.id === record.id)
      ? current.map((item) => item.id === record.id ? summary : item)
      : [summary, ...current]);
    setSelectedRecord(record);
    setSelectedId(record.id);
  }

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    Promise.all([api.listScholarlyRecords(controller.signal), api.listLibraries(controller.signal)]).then(
      ([page, libraries]) => {
        setRecords(page.records);
        setSharedLibraries(libraries);
        setSubmissionLibraryId((current) => current && libraries.some((library) => library.id === current) ? current : libraries[0]?.id ?? "");
        setNextBeforeId(page.nextBeforeId);
        setSelectedId((current) => current && page.records.some((record) => record.id === current)
          ? current
          : page.records[0]?.id ?? null);
      },
      (caught: unknown) => {
        if (!(caught instanceof DOMException && caught.name === "AbortError")) setError(caught);
      },
    ).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [api]);

  useEffect(() => {
    if (!selectedId) {
      setSelectedRecord(null);
      return;
    }
    const controller = new AbortController();
    setDetailLoading(true);
    setError(null);
    api.getScholarlyRecord(selectedId, controller.signal).then(
      (record) => setSelectedRecord(record),
      (caught: unknown) => {
        if (!(caught instanceof DOMException && caught.name === "AbortError")) setError(caught);
      },
    ).finally(() => {
      if (!controller.signal.aborted) setDetailLoading(false);
    });
    return () => controller.abort();
  }, [api, selectedId]);

  async function loadMoreRecords(): Promise<void> {
    if (!nextBeforeId) return;
    setBusy("more-records");
    setError(null);
    try {
      const page = await api.listScholarlyRecords(undefined, nextBeforeId);
      setRecords((current) => [
        ...current,
        ...page.records.filter((record) => !current.some((existing) => existing.id === record.id)),
      ]);
      setNextBeforeId(page.nextBeforeId);
    } catch (caught: unknown) {
      setError(caught);
    } finally {
      setBusy(null);
    }
  }

  async function loadMoreArtifacts(): Promise<void> {
    if (!selected?.nextBeforeArtifactId) return;
    setBusy("more-artifacts");
    setError(null);
    try {
      const page = await api.getScholarlyRecord(selected.id, undefined, selected.nextBeforeArtifactId);
      setSelectedRecord((current) => current?.id === page.id ? {
        ...page,
        artifacts: [
          ...current.artifacts,
          ...page.artifacts.filter((artifact) => !current.artifacts.some((existing) => existing.id === artifact.id)),
        ],
      } : current);
    } catch (caught: unknown) {
      setError(caught);
    } finally {
      setBusy(null);
    }
  }

  async function createRecord(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setBusy("create");
    setError(null);
    try {
      const created = await api.createScholarlyRecord(label);
      replaceRecord(created);
      setLabel("");
    } catch (caught: unknown) {
      setError(caught);
    } finally {
      setBusy(null);
    }
  }

  async function attach(recordId: string, selectedFileId: string): Promise<void> {
    setBusy(`attach:${selectedFileId}`);
    setError(null);
    try {
      replaceRecord(await api.attachFileToScholarlyRecord(recordId, selectedFileId));
      setFileId("");
    } catch (caught: unknown) {
      setError(caught);
    } finally {
      setBusy(null);
    }
  }

  async function detach(recordId: string, artifactId: string): Promise<void> {
    setBusy(`detach:${artifactId}`);
    setError(null);
    try {
      replaceRecord(await api.detachScholarlyArtifact(recordId, artifactId));
    } catch (caught: unknown) {
      setError(caught);
    } finally {
      setBusy(null);
    }
  }

  async function submitArtifact(artifactId: string): Promise<void> {
    if (!submissionLibraryId) return;
    setBusy(`submit:${artifactId}`);
    setError(null);
    setSubmissionNotice("");
    try {
      await api.submitLibraryContribution(submissionLibraryId, artifactId);
      setSubmissionNotice(t("sharedLibrary.submitted"));
    } catch (caught: unknown) {
      setError(caught);
    } finally {
      setBusy(null);
    }
  }

  return (
    <dialog ref={dialogRef} className="scholarly-records-modal" aria-labelledby="scholarly-records-title">
      <header>
        <h2 id="scholarly-records-title">{t("records.title")}</h2>
        <button className="button button--quiet" type="button" onClick={onClose} disabled={busy !== null}>{t("preview.close")}</button>
      </header>
      <div className="scholarly-records-body">
        {error !== null && <div className="alert alert--error" role="alert">{describeError(error, language)}</div>}
        {submissionNotice && <div className="alert alert--success" role="status">{submissionNotice}</div>}
        <form className="scholarly-record-create" onSubmit={(event) => void createRecord(event)}>
          <label htmlFor="scholarly-record-label">{t("records.label")}</label>
          <input
            id="scholarly-record-label"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            minLength={1}
            maxLength={255}
            required
          />
          <button className="button button--primary" type="submit" disabled={busy !== null}>{t("records.create")}</button>
        </form>
        {loading ? <LoadingRows /> : records.length === 0 ? (
          <EmptyState title={t("records.empty")} />
        ) : (
          <div className="scholarly-records-layout">
            <nav className="scholarly-record-list" aria-label={t("records.listAria")}>
              {records.map((record) => (
                <button
                  key={record.id}
                  type="button"
                  className={record.id === selectedId ? "is-selected" : undefined}
                  aria-current={record.id === selectedId ? "page" : undefined}
                  onClick={() => setSelectedId(record.id)}
                >
                  <strong>{record.label}</strong>
                  <span>{t("records.artifactCount", { count: record.artifactCount })}</span>
                </button>
              ))}
              {nextBeforeId && (
                <button type="button" disabled={busy !== null} onClick={() => void loadMoreRecords()}>
                  {t("records.loadMore")}
                </button>
              )}
            </nav>
            {detailLoading && !selected && <LoadingRows />}
            {selected && (
              <section className="scholarly-record-detail" aria-labelledby="scholarly-record-detail-title">
                <div className="section-heading">
                  <h3 id="scholarly-record-detail-title">{selected.label}</h3>
                  <span>{formatDate(selected.updatedAt, language)}</span>
                </div>
                <form
                  className="scholarly-attach-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (fileId) void attach(selected.id, fileId);
                  }}
                >
                  <label htmlFor="scholarly-attach-file">{t("records.currentFolderFiles")}</label>
                  <select id="scholarly-attach-file" value={fileId} onChange={(event) => setFileId(event.target.value)} required>
                    <option value="">{t("records.chooseFile")}</option>
                    {attachableFiles.map((file) => <option key={file.id} value={file.id}>{file.displayName}</option>)}
                  </select>
                  <button className="button button--secondary" type="submit" disabled={busy !== null || !fileId}>{t("records.attach")}</button>
                </form>
                {selected.artifacts.length === 0 ? (
                  <p className="muted">{t("records.noArtifacts")}</p>
                ) : (
                  <div className="scholarly-artifact-list">
                    {sharedLibraries.length > 0 && (
                      <label className="scholarly-contribution-library" htmlFor="scholarly-contribution-library">
                        <span>{t("sharedLibrary.submitTo")}</span>
                        <select id="scholarly-contribution-library" value={submissionLibraryId} onChange={(event) => setSubmissionLibraryId(event.target.value)}>
                          <option value="">{t("sharedLibrary.chooseLibrary")}</option>
                          {sharedLibraries.map((library) => <option key={library.id} value={library.id}>{library.name}</option>)}
                        </select>
                      </label>
                    )}
                    {selected.artifacts.map((artifact) => {
                      const file = artifact.version?.file ?? null;
                      return (
                        <article key={artifact.id} className="scholarly-artifact-row">
                          <div>
                            <strong>{file?.displayName || t("records.tombstoned")}</strong>
                            <span>{t(`records.${artifact.attachmentState}`)}</span>
                            <span>{t(`records.${file?.availability ?? "tombstoned"}`)}</span>
                          </div>
                          {artifact.attachmentState === "attached" ? (
                            <div className="shared-library-actions">
                              {file?.availability === "available" && submissionLibraryId && (
                                <button className="button button--small button--secondary" type="button" disabled={busy !== null} onClick={() => void submitArtifact(artifact.id)}>{t("sharedLibrary.submitTo")}</button>
                              )}
                              <button className="button button--small" type="button" disabled={busy !== null} onClick={() => void detach(selected.id, artifact.id)}>{t("records.detach")}</button>
                            </div>
                          ) : file?.availability === "available" ? (
                            <button className="button button--small" type="button" disabled={busy !== null} onClick={() => void attach(selected.id, file.id)}>{t("records.reattach")}</button>
                          ) : null}
                        </article>
                      );
                    })}
                    {selected.nextBeforeArtifactId && (
                      <button className="button button--secondary" type="button" disabled={busy !== null} onClick={() => void loadMoreArtifacts()}>
                        {t("records.loadMore")}
                      </button>
                    )}
                  </div>
                )}
              </section>
            )}
          </div>
        )}
      </div>
    </dialog>
  );
}

function NewFolderDialog({
  onClose,
  onCreate,
  busy,
  returnFocus,
}: {
  onClose: () => void;
  onCreate: (name: string) => void;
  busy: boolean;
  returnFocus?: HTMLElement | null;
}) {
  const { t } = useLanguage();
  const [name, setName] = useState("");
  const dialogRef = useModalDialog(onClose, busy, returnFocus);

  return (
    <dialog ref={dialogRef} className="new-folder-modal" aria-labelledby="new-folder-title">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const trimmed = name.trim();
          if (!trimmed || busy) return;
          onCreate(trimmed);
        }}
      >
        <header>
          <h2 id="new-folder-title">{t("folder.dialogTitle")}</h2>
          <button className="button button--quiet" type="button" onClick={onClose} disabled={busy} aria-label={t("folder.closeAria")}>{t("preview.close")}</button>
        </header>
        <div className="new-folder-body">
          <label htmlFor="new-folder-name">{t("folder.newLabel")}</label>
          <input
            id="new-folder-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={255}
            autoFocus
          />
        </div>
        <footer>
          <button className="button button--quiet" type="button" onClick={onClose} disabled={busy}>{t("folder.cancel")}</button>
          <button className="button button--primary" type="submit" disabled={busy || !name.trim()}>{t("folder.create")}</button>
        </footer>
      </form>
    </dialog>
  );
}

interface RowMenuItem {
  key: string;
  label?: string;
  separator?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onSelect?: (trigger: HTMLElement) => void;
}

function RowMenu({
  triggerLabel,
  menuLabel,
  items,
}: {
  triggerLabel: string;
  menuLabel: string;
  items: RowMenuItem[];
}) {
  const [open, setOpen] = useState(false);
  // Production CSP is style-src 'self' (no unsafe-inline): the menu must
  // NEVER be positioned through runtime inline `style` attributes. Positioning
  // is pure CSS relative to the trigger; a flip CLASS handles viewport-bottom
  // menus instead of computed pixel coordinates.
  const [opensUp, setOpensUp] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  function openMenu() {
    const trigger = triggerRef.current;
    const rect = trigger?.getBoundingClientRect();
    const regularItems = items.filter((item) => !item.separator);
    const estimatedHeight = regularItems.length * 36 + (items.length - regularItems.length) * 9 + 12;
    setOpensUp(rect !== undefined && rect.bottom + estimatedHeight > window.innerHeight && rect.top > estimatedHeight);
    setOpen(true);
  }

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    // Viewport/layout movement invalidates the CSS-relative snapshot: the
    // simplest robust behavior is to close the menu. If keyboard focus is
    // inside the menu at that moment, the focused menuitem would detach from
    // the document — restore focus to the row trigger instead of leaving
    // focus stranded.
    const closeOnMove = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      const focusInside = menuRef.current?.contains(document.activeElement) ?? false;
      setOpen(false);
      if (focusInside) triggerRef.current?.focus();
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("resize", closeOnMove);
    window.addEventListener("scroll", closeOnMove, true);
    document.addEventListener("scroll", closeOnMove, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("resize", closeOnMove);
      window.removeEventListener("scroll", closeOnMove, true);
      document.removeEventListener("scroll", closeOnMove, true);
    };
  }, [open]);

  useEffect(() => {
    if (open) {
      menuRef.current?.querySelector<HTMLButtonElement>("button:not([disabled])")?.focus({ preventScroll: true });
    }
  }, [open]);

  function close(restoreFocus: boolean) {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key === "Tab") {
      close(false);
      return;
    }
    const buttons = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not([disabled])") ?? []);
    if (buttons.length === 0) return;
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      buttons[(index + 1) % buttons.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      buttons[(index - 1 + buttons.length) % buttons.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      buttons[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      buttons[buttons.length - 1]?.focus();
    }
  }

  return (
    <div className="row-menu-root" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="row-menu-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={triggerLabel}
        onClick={() => (open ? close(true) : openMenu())}
      >
        <MoreIcon size={16} />
      </button>
      {open && (
        <div
          ref={menuRef}
          className={opensUp ? "row-menu row-menu--up" : "row-menu"}
          role="menu"
          aria-label={menuLabel}
          onKeyDown={onKeyDown}
        >
          {items.map((item) => item.separator ? (
            <div key={item.key} className="row-menu-separator" role="separator" />
          ) : (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              className={item.danger ? "row-menu-item row-menu-item--danger" : "row-menu-item"}
              disabled={item.disabled}
              onClick={() => {
                item.onSelect?.(triggerRef.current ?? document.body);
                close(true);
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function BulkToolbar({
  mode,
  selectedCount,
  busy,
  onClear,
  onMove,
  onRecycle,
  onRestore,
  onPermanentDelete,
  onFavoriteAdd,
  onFavoriteRemove,
  onBatchName,
  onBatchCatalog,
  onMetadataRecovery,
  sharedOcr,
  onCollectionAdd,
}: {
  mode: "library" | "favorites" | "recycle";
  selectedCount: number;
  busy: boolean;
  onClear: () => void;
  onMove?: (trigger: HTMLElement) => void;
  onRecycle?: () => void;
  onRestore?: () => void;
  onPermanentDelete?: () => void;
  onFavoriteAdd?: () => void;
  onFavoriteRemove?: () => void;
  onBatchName?: () => void;
  onBatchCatalog?: () => void;
  onMetadataRecovery?: (trigger: HTMLElement) => void;
  sharedOcr?: React.ReactNode;
  onCollectionAdd?: (trigger: HTMLElement) => void;
}) {
  const { t, language } = useLanguage();
  const advanced: RowMenuItem[] = [];
  if (onBatchName) advanced.push({ key: "name", label: t("bulk.batchName"), disabled: busy, onSelect: onBatchName });
  if (onBatchCatalog) advanced.push({ key: "catalog", label: t("bulk.batchCatalog"), disabled: busy, onSelect: onBatchCatalog });
  if (onMetadataRecovery) advanced.push({ key: "recovery", label: t("bulk.metadataRecovery"), disabled: busy, onSelect: onMetadataRecovery });
  const moreLabel = language === "zh-CN" ? "更多批量操作" : "More selection actions";
  return (
    <div className="bulk-toolbar" data-mode={mode} role="toolbar" aria-label={t("bulk.toolbarAria")}>
      <strong>{t("bulk.selected", { count: selectedCount })}</strong>
      <div className="bulk-toolbar-actions">
        {onCollectionAdd && <button className="button button--small" type="button" disabled={busy} onClick={(event) => onCollectionAdd(event.currentTarget)}>{language === "zh-CN" ? "加入收藏集…" : "Add to collection…"}</button>}
        {onMove && (
          <button className="button button--small" type="button" disabled={busy} onClick={(event) => onMove(event.currentTarget)}>
            {t("bulk.move")}
          </button>
        )}
        {onFavoriteAdd && <button className="button button--small" type="button" disabled={busy} onClick={onFavoriteAdd}>{t("bulk.favoriteAdd")}</button>}
        {onFavoriteRemove && <button className="button button--small" type="button" disabled={busy} onClick={onFavoriteRemove}>{t("bulk.favoriteRemove")}</button>}
        {onRestore && <button className="button button--small" type="button" disabled={busy} onClick={onRestore}>{t("bulk.restore")}</button>}
        {onPermanentDelete && <button className="button button--small button--danger" type="button" disabled={busy} onClick={onPermanentDelete}>{t("bulk.permanentDelete")}</button>}
        {onRecycle && <button className="button button--small button--danger" type="button" disabled={busy} onClick={onRecycle}>{t("bulk.recycle")}</button>}
        {sharedOcr}
        {advanced.length > 0 && <RowMenu triggerLabel={moreLabel} menuLabel={moreLabel} items={advanced} />}
        <button className="button button--small button--quiet bulk-clear" type="button" disabled={busy} aria-label={t("bulk.clear")} title={t("bulk.clear")} onClick={onClear}><CloseIcon size={18} /></button>
      </div>
    </div>
  );
}

function EntryTable({
  folders,
  files,
  libraryHoldings = [],
  busyId,
  onEnterFolder,
  onRenameFolder,
  onMoveFolder,
  onDeleteFolder,
  onPreview,
  onDownload,
  onRenameFile,
  onMoveFile,
  onDeleteFile,
  onOpenHoldingDetails,
  onPreviewHolding,
  onReadHolding,
  onAddToResearch,
  onSendToWriting,
  onDownloadHolding,
  onRecycleHolding,
  starFileIds,
  starFolderIds,
  onToggleFileFavorite,
  onToggleFolderFavorite,
  selectedKeys,
  onToggleSelected,
  selectionDisabled,
}: {
  folders: FolderEntry[];
  files: FileEntry[];
  libraryHoldings?: Array<{ library: LibrarySummary; holding: LibraryHolding }>;
  busyId: string | null;
  onEnterFolder: (folder: FolderEntry) => void;
  onRenameFolder: (folder: FolderEntry) => void;
  onMoveFolder: (folder: FolderEntry, trigger?: HTMLElement) => void;
  onDeleteFolder: (folder: FolderEntry) => void;
  onPreview: (file: FileEntry, trigger?: HTMLElement) => void;
  onDownload: (file: FileEntry) => void;
  onRenameFile: (file: FileEntry) => void;
  onMoveFile: (file: FileEntry, trigger?: HTMLElement) => void;
  onDeleteFile: (file: FileEntry) => void;
  onOpenHoldingDetails?: (library: LibrarySummary, holding: LibraryHolding, trigger?: HTMLElement) => void;
  onPreviewHolding?: (library: LibrarySummary, holding: LibraryHolding, trigger?: HTMLElement) => void;
  onReadHolding?: (library: LibrarySummary, holding: LibraryHolding, trigger?: HTMLElement) => void;
  onAddToResearch?: (library: LibrarySummary, holding: LibraryHolding, trigger?: HTMLElement) => void;
  onSendToWriting?: (library: LibrarySummary, holding: LibraryHolding, trigger?: HTMLElement) => void;
  onDownloadHolding?: (library: LibrarySummary, holding: LibraryHolding) => void;
  onRecycleHolding?: (library: LibrarySummary, holding: LibraryHolding) => void;
  starFileIds?: ReadonlySet<string>;
  starFolderIds?: ReadonlySet<string>;
  onToggleFileFavorite?: (file: Pick<FileEntry, "id">) => void;
  onToggleFolderFavorite?: (folder: FolderEntry) => void;
  selectedKeys: ReadonlySet<string>;
  onToggleSelected: (entry: SelectableEntry) => void;
  selectionDisabled: boolean;
}) {
  const { language, t } = useLanguage();
  return (
    <div className="entry-table" role="table" aria-label={t("table.aria")}>
      <div className="entry-row entry-row--head" role="row">
        <span role="columnheader">{t("table.name")}</span>
        <span role="columnheader">{t("table.size")}</span>
        <span role="columnheader">{t("table.updated")}</span>
        <span role="columnheader" className="entry-actions-head"><span className="visually-hidden">{t("table.actions")}</span></span>
      </div>
      {folders.map((folder) => (
        <div className={selectedKeys.has(selectionKey("account_folder", folder.id)) ? "entry-row is-selected" : "entry-row"} role="row" key={folder.id}>
          <div className="entry-name" role="cell">
            <label className="entry-select-control">
              <input
                className="entry-select"
                type="checkbox"
                aria-label={t("bulk.selectAria", { name: folder.name })}
                checked={selectedKeys.has(selectionKey("account_folder", folder.id))}
                disabled={selectionDisabled || (selectedKeys.size >= MAX_BULK_ITEMS && !selectedKeys.has(selectionKey("account_folder", folder.id)))}
                onChange={() => onToggleSelected({ scope: "account_folder", item: folder })}
              />
              <span className="entry-select-box" aria-hidden="true" />
            </label>
            <FolderIcon size={20} className="file-badge file-badge--folder" />
            <div className="entry-name-body">
              <button className="entry-link" type="button" onClick={() => onEnterFolder(folder)}>{folder.name}</button>
              <span className="entry-mobile-meta">{t("folder.kind")}</span>
            </div>
          </div>
          <span role="cell" className="entry-meta">—</span>
          <span role="cell" className="entry-meta">{formatDate(folder.updatedAt, language)}</span>
          <div className="entry-actions" role="cell">
            {onToggleFolderFavorite && (
              <StarButton
                active={starFolderIds?.has(folder.id) ?? false}
                name={folder.name}
                onToggle={() => onToggleFolderFavorite(folder)}
              />
            )}
            <RowMenu
              triggerLabel={t("menu.openAria", { name: folder.name })}
              menuLabel={t("menu.aria", { name: folder.name })}
              items={[
                { key: "rename", label: t("menu.rename"), disabled: busyId === folder.id, onSelect: () => onRenameFolder(folder) },
                ...(onToggleFolderFavorite ? [{ key: "favorite", label: starFolderIds?.has(folder.id) ? t("fav.removeAria", { name: folder.name }) : t("fav.addAria", { name: folder.name }), onSelect: () => onToggleFolderFavorite(folder) }] : []),
                { key: "move", label: t("menu.move"), disabled: busyId === folder.id, onSelect: (trigger) => onMoveFolder(folder, trigger) },
                { key: "separator", separator: true },
                { key: "trash", label: t("menu.trash"), danger: true, disabled: busyId === folder.id, onSelect: () => onDeleteFolder(folder) },
              ]}
            />
          </div>
        </div>
      ))}
      {libraryHoldings.map(({ library, holding }) => {
        const displayTitle = libraryHoldingDisplayTitle(holding, language);
        const secondaryLine = libraryHoldingSecondaryLine(holding, t);
        const key = selectionKey("library_holding", holding.file.id, library.id);
        return (
        <div className={selectedKeys.has(key) ? "entry-row is-selected" : "entry-row"} role="row" key={`${library.id}:${holding.artifactId}`} data-entry-kind="library-holding">
          <div className="entry-name" role="cell">
            <label className="entry-select-control">
              <input
                className="entry-select"
                type="checkbox"
                aria-label={t("bulk.selectAria", { name: displayTitle })}
                checked={selectedKeys.has(key)}
                disabled={selectionDisabled || (selectedKeys.size >= MAX_BULK_ITEMS && !selectedKeys.has(key))}
                onChange={() => onToggleSelected({ scope: "library_holding", library, item: holding })}
              />
              <span className="entry-select-box" aria-hidden="true" />
            </label>
            <FileBadge file={holding.file} />
            <div className="entry-name-body">
              {isPreviewable(holding.file) && onPreviewHolding ? (
                <button className="entry-link entry-filename" type="button" title={displayTitle} onClick={(event) => (onReadHolding ?? onPreviewHolding)(library, holding, event.currentTarget)}>{displayTitle}</button>
              ) : onOpenHoldingDetails ? (
                <button className="entry-link entry-filename" type="button" title={displayTitle} onClick={(event) => onOpenHoldingDetails(library, holding, event.currentTarget)}>{displayTitle}</button>
              ) : <strong className="entry-filename" title={displayTitle}>{displayTitle}</strong>}
              {secondaryLine && <span className="entry-bibliography">{secondaryLine}</span>}
              <span className="entry-mobile-meta">{fileKindLabel(holding.file, t)} · {formatBytes(holding.file.sizeBytes)}</span>
            </div>
          </div>
          <span role="cell" className="entry-meta">{formatBytes(holding.file.sizeBytes)}</span>
          <span role="cell" className="entry-meta">{formatDate(holding.file.updatedAt, language)}</span>
          <div className="entry-actions" role="cell">
            {onOpenHoldingDetails && <button type="button" className="entry-details-button" aria-label={`${t("metadata.details")}: ${displayTitle}`} title={t("metadata.details")} onClick={(event) => onOpenHoldingDetails(library, holding, event.currentTarget)}><FileIcon size={17} /></button>}
            {onToggleFileFavorite && (
              <StarButton
                active={starFileIds?.has(holding.file.id) ?? false}
                name={displayTitle}
                onToggle={() => onToggleFileFavorite(holding.file)}
              />
            )}
            {onDownloadHolding && (
              <RowMenu
                triggerLabel={t("menu.openAria", { name: displayTitle })}
                menuLabel={t("menu.aria", { name: displayTitle })}
                items={[
                  ...(isPreviewable(holding.file) && onPreviewHolding ? [{
                    key: "preview",
                    label: t("menu.preview"),
                    disabled: busyId === `preview-${holding.file.id}`,
                    onSelect: (trigger: HTMLElement) => onPreviewHolding(library, holding, trigger),
                  }] : []),
                  ...(onOpenHoldingDetails ? [{
                    key: "details",
                    label: t("metadata.details"),
                    onSelect: (trigger: HTMLElement) => onOpenHoldingDetails(library, holding, trigger),
                  }] : []),
                  ...(onAddToResearch ? [{
                    key: "research",
                    label: t("workspace.add"),
                    disabled: busyId === `research-${holding.file.id}`,
                    onSelect: (trigger: HTMLElement) => onAddToResearch(library, holding, trigger),
                  }] : []),
                  ...(onSendToWriting ? [{
                    key: "writing",
                    label: language === "zh-CN" ? "送入写作项目…" : "Add to writing project…",
                    onSelect: (trigger: HTMLElement) => onSendToWriting(library, holding, trigger),
                  }] : []),
                  ...(onToggleFileFavorite ? [{ key: "favorite", label: starFileIds?.has(holding.file.id) ? t("fav.removeAria", { name: displayTitle }) : t("fav.addAria", { name: displayTitle }), onSelect: () => onToggleFileFavorite(holding.file) }] : []),
                  {
                    key: "download",
                    label: t("menu.download"),
                    disabled: busyId === `download-${holding.file.id}`,
                    onSelect: () => onDownloadHolding(library, holding),
                  },
                  ...(library.role === "manager" && onRecycleHolding ? [
                    { key: "separator", separator: true as const },
                    {
                      key: "trash",
                      label: t("menu.trash"),
                      danger: true,
                      disabled: busyId === holding.file.id,
                      onSelect: () => onRecycleHolding(library, holding),
                    },
                  ] : []),
                ]}
              />
            )}
          </div>
        </div>
        );
      })}
      {files.map((file) => (
        <div className={selectedKeys.has(selectionKey("account_file", file.id)) ? "entry-row is-selected" : "entry-row"} role="row" key={file.id}>
          <div className="entry-name" role="cell">
            <label className="entry-select-control">
              <input
                className="entry-select"
                type="checkbox"
                aria-label={t("bulk.selectAria", { name: file.displayName })}
                checked={selectedKeys.has(selectionKey("account_file", file.id))}
                disabled={selectionDisabled || (selectedKeys.size >= MAX_BULK_ITEMS && !selectedKeys.has(selectionKey("account_file", file.id)))}
                onChange={() => onToggleSelected({ scope: "account_file", item: file })}
              />
              <span className="entry-select-box" aria-hidden="true" />
            </label>
            <FileBadge file={file} />
            <div className="entry-name-body">
              <strong className="entry-filename" title={file.displayName}>{file.displayName}</strong>
              <span className="entry-mobile-meta">{fileKindLabel(file, t)} · {formatBytes(file.sizeBytes)}</span>
            </div>
          </div>
          <span role="cell" className="entry-meta">{formatBytes(file.sizeBytes)}</span>
          <span role="cell" className="entry-meta">{formatDate(file.updatedAt, language)}</span>
          <div className="entry-actions" role="cell">
            {onToggleFileFavorite && (
              <StarButton
                active={starFileIds?.has(file.id) ?? false}
                name={file.displayName}
                onToggle={() => onToggleFileFavorite(file)}
              />
            )}
            <RowMenu
              triggerLabel={t("menu.openAria", { name: file.displayName })}
              menuLabel={t("menu.aria", { name: file.displayName })}
              items={[
                ...(isPreviewable(file) ? [{ key: "preview", label: t("menu.preview"), disabled: busyId === `preview-${file.id}`, onSelect: (trigger: HTMLElement) => onPreview(file, trigger) }] : []),
                ...(onToggleFileFavorite ? [{ key: "favorite", label: starFileIds?.has(file.id) ? t("fav.removeAria", { name: file.displayName }) : t("fav.addAria", { name: file.displayName }), onSelect: () => onToggleFileFavorite(file) }] : []),
                { key: "download", label: t("menu.download"), disabled: busyId === `download-${file.id}`, onSelect: () => onDownload(file) },
                { key: "separator-1", separator: true },
                { key: "rename", label: t("menu.rename"), disabled: busyId === file.id, onSelect: () => onRenameFile(file) },
                { key: "move", label: t("menu.move"), disabled: busyId === file.id, onSelect: (trigger) => onMoveFile(file, trigger) },
                { key: "separator-2", separator: true },
                { key: "trash", label: t("menu.trash"), danger: true, disabled: busyId === file.id, onSelect: () => onDeleteFile(file) },
              ]}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

function StarButton({ active, name, onToggle }: { active: boolean; name: string; onToggle: () => void }) {
  const { t } = useLanguage();
  return (
    <button
      type="button"
      className={active ? "star-button is-active" : "star-button"}
      aria-pressed={active}
      aria-label={active ? t("fav.removeAria", { name }) : t("fav.addAria", { name })}
      onClick={onToggle}
    >
      <StarIcon size={16} />
    </button>
  );
}

function fileKindLabel(file: { mediaType: string | null }, t: Translator): string {
  if (file.mediaType === "application/pdf") return t("file.kindPdf");
  if (file.mediaType?.startsWith("image/")) return t("file.kindImage");
  if (file.mediaType?.startsWith("text/")) return t("file.kindText");
  return t("file.kindFile");
}

function FileBadge({ file }: { file: { mediaType: string | null } }) {
  if (file.mediaType === "application/pdf") return <PdfIcon size={19} className="file-badge file-badge--pdf" />;
  if (file.mediaType?.startsWith("image/")) return <ImageIcon size={19} className="file-badge file-badge--img" />;
  if (file.mediaType?.startsWith("text/")) return <TextIcon size={19} className="file-badge file-badge--txt" />;
  return <FileIcon size={19} className="file-badge file-badge--file" />;
}

function FolderBadge() {
  return <FolderIcon size={19} className="file-badge file-badge--folder" />;
}


function MoveDialog({
  api,
  request,
  onClose,
  onMove,
}: {
  api: AcademicCloudApi;
  request: MoveRequest;
  onClose: () => void;
  onMove: (folderId: string | null) => Promise<void>;
}) {
  const { language, t } = useLanguage();
  const [path, setPath] = useState<FolderEntry[]>([]);
  const [folders, setFolders] = useState<FolderEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [moving, setMoving] = useState(false);
  const dialogRef = useModalDialog(onClose, moving, request.returnFocus);
  const destinationId = path.at(-1)?.id ?? null;
  const currentParentIds = request.kind === "bulk"
    ? new Set(request.items.map((entry) => entry.scope === "account_folder" ? entry.item.parentId : entry.item.folderId))
    : new Set([request.kind === "folder" ? request.item.parentId : request.item.folderId]);
  const selectedFolderIds = new Set(
    request.kind === "bulk"
      ? request.items.filter((entry) => entry.scope === "account_folder").map((entry) => entry.item.id)
      : request.kind === "folder" ? [request.item.id] : [],
  );

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    api.listEntries(destinationId, controller.signal).then(
      (response) => setFolders(response.folders.filter((folder) => !selectedFolderIds.has(folder.id))),
      (caught: unknown) => {
        if (!(caught instanceof DOMException && caught.name === "AbortError")) setError(caught);
      },
    ).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [api, destinationId, request]);

  const itemName = request.kind === "bulk"
    ? t("bulk.selected", { count: request.items.length })
    : request.kind === "folder" ? request.item.name : request.item.displayName;

  return (
      <dialog ref={dialogRef} className="move-modal" aria-labelledby="move-title">
        <header>
          <h2 id="move-title">{t("move.title", { name: itemName })}</h2>
          <button className="button button--quiet" type="button" onClick={onClose} disabled={moving}>{t("preview.close")}</button>
        </header>
        <nav className="breadcrumbs" aria-label={t("move.destinationBreadcrumb")}>
          <ol>
            <li><button type="button" onClick={() => setPath([])} aria-current={path.length === 0 ? "page" : undefined}>{t("nav.library")}</button></li>
            {path.map((folder, index) => (
              <li key={folder.id}>
                <span aria-hidden="true">/</span>
                <button type="button" onClick={() => setPath(path.slice(0, index + 1))} aria-current={index === path.length - 1 ? "page" : undefined}>{folder.name}</button>
              </li>
            ))}
          </ol>
        </nav>
        {error !== null && <div className="alert alert--error" role="alert">{describeError(error, language)}</div>}
        <div className="destination-list" aria-busy={loading}>
          {loading ? <LoadingRows /> : folders.length === 0 ? (
            <p className="muted">{t("move.noSubfolders")}</p>
          ) : folders.map((folder) => (
            <button className="destination-folder" type="button" key={folder.id} onClick={() => setPath((current) => [...current, folder])}>
              <FolderIcon size={18} className="file-badge file-badge--folder" />
              <span>{folder.name}</span>
              <span aria-hidden="true">›</span>
            </button>
          ))}
        </div>
        <footer>
          <span>{t("move.destination", { name: path.at(-1)?.name ?? t("nav.library") })}</span>
          <button
            className="button button--primary"
            type="button"
            disabled={moving || loading || (currentParentIds.size === 1 && currentParentIds.has(destinationId))}
            onClick={() => {
              setMoving(true);
              setError(null);
              void onMove(destinationId).catch((caught: unknown) => {
                setError(caught);
              }).finally(() => setMoving(false));
            }}
          >
            {moving ? t("move.moving") : t("move.submit")}
          </button>
        </footer>
      </dialog>
  );
}


function EmptyState({ title }: { title: string }) {
  return <div className="empty-state"><span aria-hidden="true">◇</span><h3>{title}</h3></div>;
}

const isPreviewable = canPreviewFile;
