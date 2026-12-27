import { isImeKey } from "./ime-key.ts";
import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { AcademicCloudApi, LibraryHolding } from "./api.ts";
import type { AgentSourceLocator } from "./agent-context-api.ts";
import type { WorkspaceResource } from "./workspace-api.ts";
import { isSelectedHoldings, MAX_SELECTED_HOLDINGS, type SelectedHolding } from "../../backend/src/drive/document-source.ts";
import type { WorkspaceContext } from "../../backend/src/research-agent/contracts.ts";
import type { LocalOcrFrame } from "./local-ocr-frame.ts";
import "./global-assistant.css";

import type { VerifiedReaderPage } from "../../backend/src/research-agent/session-service.ts";

export interface AssistantContextData {
  module: string; title?: string; resourceId?: string; sourceId?: string; libraryId?: string | null;
  page?: number; pageReady?: boolean; collectionId?: string; collectionName?: string;
  catalogSelectionIssue?: string;
  catalogueApplied?: () => void;
  selectedHoldings?: WorkspaceContext["navigation"]["selectedHoldings"];
  search?: WorkspaceContext["navigation"]["search"];
  deviceOcrHandle?: string;
  projectId?: string; projectTitle?: string; manuscriptId?: string;
  splitWriting?: boolean;
  splitManuscriptTitle?: string;
  word?: WorkspaceContext["navigation"]["word"];
  focusWriting?: () => void;
  saveReviewCopy?: () => void;
  restoreWordChange?: (manuscriptId:string,revision:number) => void;
  /** Local-only approval hint for a one-based block of the open saved revision. */
  wordExcerpt?: (block:number) => string | undefined;
  wordPending?: boolean;
  wordSelectionUnavailable?: boolean;
  selection?: string; textReady?: boolean;
  capturePage?: (physicalPage: number, signal: AbortSignal) => Promise<LocalOcrFrame>;
  goToPage?: (page: number) => void;
  reviewDeviceText?: (page: VerifiedReaderPage, signal: AbortSignal) => boolean;
  openSource?: (resourceId: string, sourceId: string, page: number) => void;
  openSettings?: () => void;
  openResearchSources?: () => void;
  /** Recorded changes, where each one can be undone. */
  openChangeHistory?: () => void;
  openResearchTasks?: () => void;
}
type Presentation = "closed" | "dock" | "expanded";
/** A question handed to the dock by another page: the Reader's AI button, a Library search, a selection action. */
export interface AssistantRequest {
  reviewDraft?: { signal:AbortSignal; verify:()=>Promise<boolean> };
  focusOnly?: boolean;
  /** The question is about the passage marked in the open document. */
  aboutSelection?: boolean;
  conversationId?: string;
  savedSearch?: import("../../backend/src/research-agent/deep-research-service.ts").SavedSearchContext;
  id: number; message?: string; scope?: "task" | "discussion" | "auto" | "general" | "page" | "selection" | "library"; send: boolean;
  namedTask?: import("../../backend/src/contracts/shared-projects.ts").NamedTaskSelection;
  namedDiscussion?: { selection:import("../../backend/src/contracts/shared-projects.ts").NamedDiscussion; resourceId:string };
  retainedDesktopOcr?: { id: string; resourceId: string; sourceId: string; physicalPage: number };
  devicePageOcr?: { handle: string; resourceId: string; sourceId: string; physicalPage: number; correctionRevision?:number };
}
interface Broker {
  /** The visible source may still be attached to a TEI record while a dialog owns the assistant. */
  readerPage?:Pick<AssistantContextData,"resourceId"|"sourceId"|"page"|"pageReady"|"title"> | undefined;
  context: AssistantContextData; presentation: Presentation; setPresentation: (value: Presentation) => void;
  leaveExpanded: () => void;
  /** False when the account has no AI gateway, so pages hide their assistant entry points. */
  available: boolean;
  setDialogHost: (host: HTMLElement | null) => void | (() => void);
  request: AssistantRequest | null; ask: (request: Omit<AssistantRequest, "id">) => void;
  /** Advisory locator, not a source grant; Core rechecks on use. */
  sourceLocator: AgentSourceLocator | null;
  resolveSource: () => Promise<AgentSourceLocator | null>;
  publish: (id: symbol, priority: number, value: AssistantContextData) => () => void;
  settingsRevision: number; settingsChanged: () => void;
}
const Context = createContext<Broker | null>(null);
const Panel = lazy(() => import("./global-assistant.tsx"));
export function useAssistantBroker() { return useContext(Context); }

export function catalogEdition(holding: LibraryHolding): SelectedHolding {
  return { resourceId: holding.file.id, artifactId: holding.artifactId, artifactVersionId: holding.versionId, sourceId: holding.sourceId ?? null };
}

// An explicit empty selection must mask any selection in the covered Library.
export function useCatalogAssistant(libraryId:string, holdings:readonly LibraryHolding[], ids:ReadonlySet<string>, zh:boolean, history=false, covered=false) {
  const assistant = useAssistantBroker();
  const editions = assistant?.available && !history && ids.size <= MAX_SELECTED_HOLDINGS
    ? holdings.filter(item => ids.has(item.file.id)).map(catalogEdition) : [];
  const issue = history
    ? (zh ? "查看编目记录时，请手动选择提问范围。" : "Choose a scope to ask while viewing cataloguing history.")
    : !ids.size ? (zh ? "请勾选文献或切换提问范围。" : "Select documents or choose another scope.")
    : ids.size > MAX_SELECTED_HOLDINGS
      ? (zh ? `请将提问范围缩小到 ${MAX_SELECTED_HOLDINGS} 份以内。` : `Select up to ${MAX_SELECTED_HOLDINGS} documents to ask about.`)
    : ids.size !== editions.length || !isSelectedHoldings(editions)
      ? (zh ? "无法核对所选文献的版本，请重新选择。" : "Could not verify the selected editions. Select them again.")
    : undefined;
  usePublishAssistantContext({ module: "library", libraryId, selectedHoldings: issue ? [] : editions,
    ...(issue && { catalogSelectionIssue: issue }) }, 55, !!assistant?.available && !covered);
  return assistant?.available ? assistant : undefined;
}

/** A document without a rendered page can identify one edition, never a reader page. */
export function resourceAssistantContext(resource: Omit<WorkspaceResource,"mediaType"> | undefined, zh:boolean):AssistantContextData {
  if (resource?.libraryId && resource.sourceId && resource.artifactId && resource.artifactVersionId) {
    const {libraryId,resourceId,sourceId,artifactId,artifactVersionId,title}=resource;
    const selectedHoldings=[{resourceId,sourceId,artifactId,artifactVersionId}];
    if (isSelectedHoldings(selectedHoldings)) return {module:"library",libraryId,resourceId,sourceId,title,selectedHoldings};
  }
  return {module:"preview",selectedHoldings:[],catalogSelectionIssue:zh
    ? "暂时无法核对引用版本，请重新打开文献或选择提问范围。"
    : "This edition could not be verified. Reopen the document or select a scope."};
}

/** A preview without a holding must not inherit a selection, reader page
 * or manuscript from behind it. */
export function documentDialogContext(libraryId?: string, holding?: LibraryHolding): AssistantContextData {
  if (!libraryId || !holding) return { module: "preview" };
  return {
    module: "library", libraryId, title: holding.canonicalTitle ?? holding.file.displayName,
    resourceId: holding.file.id,
    selectedHoldings: [catalogEdition(holding)],
  };
}

/** Publish the current UI locator and fence actions that capture an OCR frame from it. */
export function usePublishAssistantContext(value: AssistantContextData, priority: number, enabled = true) {
  const broker = useAssistantBroker(), publish = enabled ? broker?.publish : undefined;
  const latest = useRef(value); latest.current = value;
  const id = useRef(Symbol("assistant-context"));
  const stamp = JSON.stringify({ ...value, capturePage: undefined, captureAvailable: !!value.capturePage, reviewCopyAvailable:!!value.saveReviewCopy,
    catalogueAvailable: !!value.catalogueApplied,
    restoreWordAvailable: !!value.restoreWordChange,
    pageNavigationAvailable: !!value.goToPage, sourceNavigationAvailable: !!value.openSource,
    reviewAvailable: !!value.reviewDeviceText, settingsAvailable: !!value.openSettings, researchSourcesAvailable: !!value.openResearchSources,
    researchTasksAvailable: !!value.openResearchTasks, changeHistoryAvailable: !!value.openChangeHistory });
  const latestStamp = useRef(stamp); latestStamp.current = stamp;
  useLayoutEffect(() => {
    if (!publish) return;
    let active = true;
    const isCurrent = () => active && latestStamp.current === stamp;
    const current = (signal: AbortSignal) => isCurrent() && !signal.aborted;
    const unpublish = publish(id.current, priority, { ...latest.current,
      ...(latest.current.catalogueApplied && { catalogueApplied: () => { if (isCurrent()) latest.current.catalogueApplied?.(); } }),
      ...(latest.current.capturePage ? { capturePage: async (page: number, signal: AbortSignal) => {
        const capture = latest.current.capturePage;
        if (!current(signal) || !capture) throw new Error("ocr_frame_changed");
        const frame = await capture(page, signal);
        if (!current(signal)) throw new Error("ocr_frame_changed");
        return frame;
      } } : {}),
      ...(latest.current.wordExcerpt && {wordExcerpt:(block:number)=>
        isCurrent() ? latest.current.wordExcerpt?.(block) : undefined}),
      ...(latest.current.focusWriting && {focusWriting:()=>{
        if (isCurrent()) latest.current.focusWriting?.();
      }}),
      ...(latest.current.restoreWordChange && {restoreWordChange:(manuscriptId:string,revision:number)=>{
        if (isCurrent()) latest.current.restoreWordChange?.(manuscriptId,revision);
      }}),
      ...(latest.current.saveReviewCopy && {saveReviewCopy:()=>{
        if (isCurrent()) latest.current.saveReviewCopy?.();
      }}),
      ...(latest.current.goToPage && { goToPage: (page: number) => {
        if (isCurrent()) latest.current.goToPage?.(page);
      } }),
      ...(latest.current.reviewDeviceText && { reviewDeviceText: (page: VerifiedReaderPage, signal: AbortSignal) =>
        current(signal) && latest.current.reviewDeviceText?.(page, signal) === true }),
      ...(latest.current.openSource && { openSource: (resourceId: string, sourceId: string, page: number) => {
        if (isCurrent()) latest.current.openSource?.(resourceId, sourceId, page);
      } }),
      ...(latest.current.openSettings ? { openSettings: () => latest.current.openSettings?.() } : {}),
      ...(latest.current.openResearchSources ? { openResearchSources: () => latest.current.openResearchSources?.() } : {}),
      ...(latest.current.openResearchTasks ? { openResearchTasks: () => latest.current.openResearchTasks?.() } : {}),
      ...(latest.current.openChangeHistory ? { openChangeHistory: () => latest.current.openChangeHistory?.() } : {}) });
    return () => { active = false; unpublish(); };
  }, [publish, priority, stamp]);
}

export function GlobalAssistantProvider({ accountId, api, children, workspaceNavigation = false }: { workspaceNavigation?: boolean; accountId: string; api: AcademicCloudApi; children: ReactNode }) {
  const restoreExpanded = workspaceNavigation && !!api.aiGateway && window.history.state?.academiccloudAssistant === accountId;
  const [presentation, setPresentation] = useState<Presentation>(() => restoreExpanded ? "expanded" : "closed");
  const [started, setStarted] = useState(restoreExpanded);
  const leaveExpanded = useCallback(() => setPresentation(current => current === "expanded" ? "closed" : current), []);
  useEffect(() => {
    if (!workspaceNavigation || !api.aiGateway) return;
    const restore = () => {
      if (window.history.state?.academiccloudAssistant === accountId) { setStarted(true); setPresentation("expanded"); }
      else leaveExpanded();
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [accountId, api.aiGateway, leaveExpanded, workspaceNavigation]);
  // Keep the panel mounted when a native modal becomes the active reading surface.
  const shellHost = useRef<HTMLDivElement>(null);
  // React 19 cleans up each callback ref separately, even when a covered
  // dialog closes before the one currently hosting the composer.
  const [hosts, setHosts] = useState<HTMLElement[]>([]);
  const setDialogHost = useCallback((host: HTMLElement | null) => {
    if (!host) return;
    setHosts(previous => [...previous, host]);
    return () => setHosts(previous => previous.filter(node => node !== host));
  }, []);
  const dialogHost = hosts.at(-1);
  const layout = useRef<HTMLDivElement>(null);
  const applyWidth = useCallback((width: number) => {
    // Modal padding and the nested panel must inherit the same live width.
    const target = dialogHost?.closest("dialog") ?? dialogHost ?? layout.current;
    target?.style.setProperty("--assistant-width", `${width}px`);
    return () => { target?.style.removeProperty("--assistant-width"); };
  }, [dialogHost]);
  const [panelHost] = useState(() => document.createElement("div"));
  useLayoutEffect(() => {
    (dialogHost ?? shellHost.current)?.appendChild(panelHost);
    return () => panelHost.remove();
  }, [dialogHost, panelHost]);
  const [settingsRevision, setSettingsRevision] = useState(0);
  const settingsChanged = useCallback(() => setSettingsRevision((revision) => revision + 1), []);
  const [entries, setEntries] = useState(new Map<symbol, { priority: number; value: AssistantContextData }>());
  const publish = useCallback((id: symbol, priority: number, value: AssistantContextData) => {
    setEntries((old) => new Map(old).set(id, { priority, value }));
    return () => setEntries((old) => { const next = new Map(old); next.delete(id); return next; });
  }, []);
  const readerPage=useMemo(()=>{
    // A studio can reference its underlying reader, unless another document covers it.
    const reader = [...entries.values()].filter(({ value }) => value.module === "reader" || value.module === "preview"
      || (value.module === "library" && value.resourceId)).sort((a, b) => b.priority - a.priority)[0]?.value;
    if (!reader?.pageReady || !reader.resourceId || !reader.sourceId || !reader.page) return;
    const {resourceId,sourceId,page,title}=reader;
    return {resourceId,sourceId,page,pageReady:true,...(title && {title})};
  },[entries]);
  const pageContext = useMemo(() => {
    const values = [...entries.values()].sort((a, b) => b.priority - a.priority);
    const current = values[0]?.value ?? { module: "library" };
    const opener = values.at(-1)?.value.openSource;
    const openSettings = values.at(-1)?.value.openSettings;
    const openResearchSources = values.at(-1)?.value.openResearchSources;
    const openChangeHistory = values.at(-1)?.value.openChangeHistory;
    const catalogueApplied = current.module === "library" && current.libraryId
      ? values.find(({value}) => value.module === "library" && value.libraryId === current.libraryId && value.catalogueApplied)?.value.catalogueApplied
      : undefined;
    const openResearchTasks = values.at(-1)?.value.openResearchTasks;
    const writing = current.module === "reader" ? values.find(entry => entry.value.splitWriting)?.value : undefined;
    const selected = current.module === "library" && current.libraryId
      ? values.find(({ value }) => value.module === "library" && value.libraryId === current.libraryId && value.selectedHoldings !== undefined)?.value.selectedHoldings
      : undefined;
    return { ...current, ...(catalogueApplied && { catalogueApplied }), ...(selected && { selectedHoldings: selected }), ...(writing?.projectId ? { projectId: writing.projectId } : {}),
      ...(writing?.projectTitle ? { projectTitle: writing.projectTitle } : {}),
      ...(writing?.manuscriptId ? { manuscriptId: writing.manuscriptId, word:writing.word,
        ...(writing.title && {splitManuscriptTitle:writing.title}),
        ...(writing.focusWriting && {focusWriting:writing.focusWriting}),
        ...(writing.wordExcerpt && {wordExcerpt:writing.wordExcerpt}),
        ...(writing.restoreWordChange && {restoreWordChange:writing.restoreWordChange}),
        wordPending:!!writing.wordPending, wordSelectionUnavailable:!!writing.wordSelectionUnavailable } : {}),
      ...(opener ? { openSource: opener } : {}), ...(openSettings ? { openSettings } : {}),
      ...(openResearchSources ? { openResearchSources } : {}), ...(openChangeHistory ? { openChangeHistory } : {}), ...(openResearchTasks ? { openResearchTasks } : {}) };
  }, [entries]);
  const [selectionHandoff, setSelectionHandoff] = useState<{ anchor: string; text: string } | null>(null);
  const selectionAnchor = pageContext.module === "reader" && pageContext.resourceId && pageContext.sourceId && pageContext.page
    ? JSON.stringify([accountId, pageContext.resourceId, pageContext.sourceId, pageContext.page, pageContext.deviceOcrHandle]) : null;
  const nativeSelection = pageContext.selection;
  const carried = presentation !== "closed" && selectionAnchor === selectionHandoff?.anchor ? selectionHandoff : null;
  // Focusing the composer or resizing the Reader can collapse the browser range.
  // Keep only the selection the user brought into the assistant from this exact page.
  const context = carried && !nativeSelection ? { ...pageContext, selection: carried.text } : pageContext;
  const change = useCallback((value: Presentation) => {
    if (workspaceNavigation && !dialogHost) {
      const current = window.history.state ?? {};
      if (value === "expanded" && current.academiccloudAssistant !== accountId) {
        window.history.pushState({ ...current, academiccloudAssistant: accountId }, "");
      } else if (value !== "expanded" && current.academiccloudAssistant === accountId) {
        window.history.back();
      }
    }
    setPresentation(value);
    if (value === "closed") setSelectionHandoff(null);
    else {
      setStarted(true);
      if (presentation === "closed" && selectionAnchor && nativeSelection) {
        setSelectionHandoff({ anchor: selectionAnchor, text: nativeSelection });
      }
    }
  }, [accountId, dialogHost, presentation, selectionAnchor, nativeSelection, workspaceNavigation]);
  useLayoutEffect(() => {
    if (selectionHandoff && (!carried || (nativeSelection && nativeSelection !== carried.text))) setSelectionHandoff(null);
  }, [selectionHandoff, carried, nativeSelection]);
  useLayoutEffect(() => {
    if (presentation === "closed") return;
    const transferSelection = (event: Event) => {
      if (!(event.target instanceof Element)) return;
      if (!event.target.closest(".global-assistant, .ga-loading, .ga-launcher, [data-destination=assistant]")) {
        setSelectionHandoff(null);
      } else if (selectionAnchor && nativeSelection) {
        setSelectionHandoff(previous => previous?.anchor === selectionAnchor && previous?.text === nativeSelection
          ? previous : { anchor: selectionAnchor, text: nativeSelection });
      }
    };
    document.addEventListener("pointerdown", transferSelection, true);
    document.addEventListener("focusin", transferSelection, true);
    return () => {
      document.removeEventListener("pointerdown", transferSelection, true);
      document.removeEventListener("focusin", transferSelection, true);
    };
  }, [presentation, selectionAnchor, nativeSelection]);
  const [request, setRequest] = useState<AssistantRequest | null>(null);
  const ask = useCallback((next: Omit<AssistantRequest, "id">) => {
    if (next.conversationId || next.savedSearch) change("expanded");
    else if (presentation === "closed") change("dock");
    setRequest((previous) => ({ ...next, id: (previous?.id ?? 0) + 1 }));
  }, [change, presentation]);
  useEffect(() => {
    if (!api.aiGateway) return;
    const shortcut = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !isImeKey(event) &&
          presentation === "dock" && event.target instanceof Element &&
          event.target.closest(".workstation-titlebar") && !event.target.closest("dialog, [role=menu], [aria-expanded=true]") &&
          layout.current?.querySelector(":scope > .ga-dock-backdrop")?.getClientRects().length) {
        event.preventDefault();
        change("closed");
        return;
      }
      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.repeat && !event.defaultPrevented && !isImeKey(event) && event.code === "KeyJ") {
        // A confirmation or a nested picker can cover the current assistant host.
        const origin = event.target instanceof Element ? event.target : document.activeElement;
        const dialog = origin?.closest("dialog[open]");
        if (dialog && dialog !== panelHost.closest("dialog[open]")) return;
        event.preventDefault();
        change(presentation === "closed" ? "dock" : "closed");
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [api.aiGateway, change, presentation, panelHost]);
  const { resourceId, sourceId, libraryId } = context;
  const dockOpen = presentation !== "closed";
  const sourceRequest = useMemo(() => ({
    accountId, api, resourceId, sourceId, libraryId, dockOpen,
    pending: null as Promise<AgentSourceLocator | null> | null,
    controller: null as AbortController | null,
  }), [accountId, api, resourceId, sourceId, libraryId, dockOpen]);
  const [located, setLocated] = useState<{ request: typeof sourceRequest; locator: AgentSourceLocator | null } | null>(null);
  const resolveSource = useCallback((): Promise<AgentSourceLocator | null> => {
    const request = sourceRequest;
    if (request.pending) return request.pending;
    if (!request.dockOpen || !request.resourceId || !request.sourceId || !request.api.agentContext) return Promise.resolve(null);
    const controller = new AbortController();
    request.controller = controller;
    request.pending = request.api.agentContext.source(request.resourceId, request.sourceId, controller.signal)
      .then(locator => locator.source.resourceId === request.resourceId && locator.source.sourceId === request.sourceId &&
        (request.libraryId === undefined || locator.libraryId === request.libraryId) ? locator : null)
      .catch(() => null)
      .then(locator => {
        if (controller.signal.aborted) return null;
        setLocated({ request, locator });
        return locator;
      }).finally(() => {
        if (request.controller === controller) { request.pending = null; request.controller = null; }
      });
    return request.pending;
  }, [sourceRequest]);
  useLayoutEffect(() => {
    void resolveSource();
    return () => { sourceRequest.controller?.abort(); sourceRequest.controller = null; sourceRequest.pending = null; };
  }, [sourceRequest, resolveSource]);
  const sourceLocator = located?.request === sourceRequest ? located.locator : null;
  const available = !!api.aiGateway;
  const broker = useMemo(() => ({ context, readerPage, sourceLocator, resolveSource, presentation, setPresentation: change, leaveExpanded, publish, settingsRevision, settingsChanged, available, setDialogHost, request, ask }),
    [context, readerPage, sourceLocator, resolveSource, presentation, change, leaveExpanded, publish, settingsRevision, settingsChanged, available, request, ask]);
  return <Context.Provider value={broker}><div ref={layout} className="assistant-layout" data-assistant={presentation}>
    {children}
    {api.aiGateway && <>
      {!workspaceNavigation && presentation === "closed" && <button type="button" className="ga-launcher" aria-label="研究助手 / Research assistant" title="Alt+J" onMouseDown={(event) => { if (context.module === "reader" && context.selection) event.preventDefault(); }} onClick={() => change("dock")}><span aria-hidden="true">✦</span></button>}
      {presentation === "dock" && !dialogHost &&
        <div className="ga-dock-backdrop" aria-hidden="true" onMouseDown={event=>event.preventDefault()} onClick={()=>change("closed")} />}
      <div ref={shellHost} />
      {started && createPortal(<Suspense fallback={<aside className="ga-loading" role="status">正在打开研究助手…</aside>}><Panel applyWidth={applyWidth} accountId={accountId} api={api} /></Suspense>, panelHost)}
    </>}
  </div></Context.Provider>;
}

export const assistantSessionKey = (accountId: string) => `academiccloud.assistant.v1:${encodeURIComponent(accountId)}`;
export function clearAssistantSession(accountId: string) { try { sessionStorage.removeItem(assistantSessionKey(accountId)); } catch { /* Storage may be disabled. */ } }
