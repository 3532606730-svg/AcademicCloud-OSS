import { useCallback, useEffect, useRef, useState } from "react";
import { readViewPreference, writeViewPreference } from "./view-context.ts";
import type { WorkspaceApi, WorkspaceResource } from "./workspace-api.ts";

/** A zero page has not rendered yet and defers to normal saved progress. */
export interface ResearchDocumentTab { resource: WorkspaceResource; page: number }
export interface ResearchDocumentTabs {
  tabs: ResearchDocumentTab[];
  ready: boolean;
  isReady(resourceId: string): boolean;
  open(resource: WorkspaceResource, page?: number): boolean;
  updatePage(resourceId: string, sourceId: string, page: number): void;
  close(resourceId: string, sourceId: string): void;
}
interface SavedTab { resourceId: string; sourceId: string; page: number }
interface TabScope {
  api: WorkspaceApi | undefined;
  accountId: string | undefined;
  enabled: boolean;
  tabs: ResearchDocumentTab[];
  pending: Map<string, SavedTab>;
  order: string[];
}
// A tab keeps two IDs and a page. Only the visible document is loaded.
export const MAX_DOCUMENT_TABS = 50;
const validPage = (page: unknown): page is number => Number.isSafeInteger(page) && Number(page) >= 0 && Number(page) <= 1_000_000;
function savedTabs(accountId: string | undefined): SavedTab[] {
  const saved = readViewPreference<unknown>(accountId, "research-tabs", []);
  if (!Array.isArray(saved) || saved.length > MAX_DOCUMENT_TABS) return [];
  const ids = new Set<string>();
  return saved.filter((entry): entry is SavedTab => {
    if (!entry || typeof entry !== "object" || typeof entry.resourceId !== "string" || !entry.resourceId || entry.resourceId.length > 128
      || typeof entry.sourceId !== "string" || !entry.sourceId || entry.sourceId.length > 128 || !validPage(entry.page) || ids.has(entry.resourceId)) return false;
    ids.add(entry.resourceId);
    return true;
  });
}

/** Keeps tab navigation alive in the application shell without mounting readers.
 * Only IDs, the exact source generation and rendered page enter session storage;
 * titles and current access are always resolved through the normal resource API.
 */
export function useResearchDocumentTabs(api: WorkspaceApi | undefined, accountId?: string, enabled = true): ResearchDocumentTabs {
  const scope = useRef<TabScope | null>(null);
  const [state, setState] = useState<TabScope | null>(null);
  const publish = useCallback((current: TabScope) => {
    if (scope.current !== current) return;
    // Keep network completion order out of the tab order, and retain unresolved
    // IDs in storage without allowing them to hold up validated local changes.
    const order = (resourceId: string) => current.order.indexOf(resourceId);
    current.tabs = [...current.tabs].sort((a, b) => order(a.resource.resourceId) - order(b.resource.resourceId));
    if (current.enabled) writeViewPreference(current.accountId, "research-tabs", [
      ...current.tabs.map(({ resource, page }) => ({ resourceId: resource.resourceId, sourceId: resource.sourceId, page })),
      ...[...current.pending.values()].slice(0, MAX_DOCUMENT_TABS - current.tabs.length),
    ].sort((a, b) => order(a.resourceId) - order(b.resourceId)));
    setState({ ...current });
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const saved = enabled && api ? savedTabs(accountId) : [];
    const current: TabScope = { api, accountId, enabled, tabs: [], pending: new Map(saved.map((entry) => [entry.resourceId, entry])), order: saved.map((entry) => entry.resourceId) };
    scope.current = current;
    setState({ ...current });
    if (enabled && api) {
      for (const entry of saved) void (async () => {
        let restored: ResearchDocumentTab | null = null;
        try {
          const { resource } = await api.resource(entry.resourceId, controller.signal);
          if (resource.resourceId === entry.resourceId && resource.sourceId === entry.sourceId) restored = { resource, page: entry.page };
        } catch { /* An unavailable tab does not block other documents. */ }
        if (controller.signal.aborted || scope.current !== current || current.pending.get(entry.resourceId) !== entry) return;
        current.pending.delete(entry.resourceId);
        if (restored && current.tabs.length < MAX_DOCUMENT_TABS) current.tabs = [...current.tabs, restored];
        publish(current);
      })();
    }
    return () => { controller.abort(); if (scope.current === current) scope.current = null; };
  }, [api, accountId, enabled, publish]);
  const matchingScope = useCallback(() => {
    const current = scope.current;
    return current && current.api === api && current.accountId === accountId && current.enabled === enabled && enabled ? current : null;
  }, [api, accountId, enabled]);
  const isReady = useCallback((resourceId: string) => {
    const current = matchingScope();
    return Boolean(current && !current.pending.has(resourceId));
  }, [matchingScope]);
  const open = useCallback((resource: WorkspaceResource, page?: number) => {
    const current = matchingScope();
    if (!current || (page !== undefined && !validPage(page))) return false;
    const existing = current.tabs.find((entry) => entry.resource.resourceId === resource.resourceId);
    if (!existing && current.tabs.length >= MAX_DOCUMENT_TABS) return false;
    const pending = current.pending.get(resource.resourceId);
    const next = { resource, page: page ?? (existing?.resource.sourceId === resource.sourceId ? existing.page : pending?.sourceId === resource.sourceId ? pending.page : 0) };
    if (existing && existing.resource === next.resource && existing.page === next.page && !pending) return true;
    current.pending.delete(resource.resourceId);
    if (!current.order.includes(resource.resourceId)) current.order.push(resource.resourceId);
    current.tabs = existing ? current.tabs.map((entry) => entry === existing ? next : entry) : [...current.tabs, next];
    publish(current);
    return true;
  }, [matchingScope, publish]);
  const updatePage = useCallback((resourceId: string, sourceId: string, page: number) => {
    const current = matchingScope();
    if (!current || !validPage(page) || page === 0) return;
    const existing = current.tabs.find((entry) => entry.resource.resourceId === resourceId && entry.resource.sourceId === sourceId);
    if (!existing || existing.page === page) return;
    current.tabs = current.tabs.map((entry) => entry === existing ? { ...entry, page } : entry);
    publish(current);
  }, [matchingScope, publish]);
  const close = useCallback((resourceId: string, sourceId: string) => {
    const current = matchingScope();
    if (!current) return;
    if (current.pending.get(resourceId)?.sourceId === sourceId) current.pending.delete(resourceId);
    current.tabs = current.tabs.filter((entry) => entry.resource.resourceId !== resourceId || entry.resource.sourceId !== sourceId);
    if (!current.pending.has(resourceId) && !current.tabs.some((entry) => entry.resource.resourceId === resourceId)) current.order = current.order.filter((id) => id !== resourceId);
    publish(current);
  }, [matchingScope, publish]);
  const active = state && state.api === api && state.accountId === accountId && state.enabled === enabled ? state : null;
  return { tabs: active?.tabs ?? [], ready: active ? active.pending.size === 0 : false, isReady, open, updatePage, close };
}
