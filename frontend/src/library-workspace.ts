import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from "react";

import type { LibraryHolding, LibrarySummary } from "./api.ts";
import { readViewPreference } from "./view-context.ts";

export interface WorkbenchLibraryContext {
  libraryId: string;
  searchIdentity: string;
  selectedIds: string[];
  activeId: string | null;
}

function readWorkbenchLibraryContext(accountId: string): WorkbenchLibraryContext | null {
  const saved = readViewPreference<Partial<WorkbenchLibraryContext> | null>(accountId, "workbench-library", null);
  const validId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
  if (!saved || !validId(saved.libraryId) || typeof saved.searchIdentity !== "string" || saved.searchIdentity.length > 4_096
    || !Array.isArray(saved.selectedIds) || saved.selectedIds.length > 100 || !saved.selectedIds.every(validId)
    || (saved.activeId !== null && (!validId(saved.activeId) || !saved.selectedIds.includes(saved.activeId)))) return null;
  return { libraryId: saved.libraryId, searchIdentity: saved.searchIdentity, selectedIds: saved.selectedIds, activeId: saved.activeId };
}

export function useLibraryWorkspace(accountId: string, setSelectedKeys: Dispatch<SetStateAction<ReadonlySet<string>>>) {
  const [libraryCatalogue, setLibraryCatalogue] = useState<{
    library: LibrarySummary | null;
    holdings: LibraryHolding[];
    ready: boolean;
  }>({ library: null, holdings: [], ready: false });
  const [librarySearch, setLibrarySearch] = useState<{ identity: string; active: boolean; holdings: LibraryHolding[]; ready: boolean }>({
    identity: "", active: false, holdings: [], ready: false,
  });
  const searchSelectionIdentity = useRef<string | null>(null);
  const [initialWorkbenchContext] = useState(() => readWorkbenchLibraryContext(accountId));
  const workbenchContextToRestore = useRef(initialWorkbenchContext);

  const reconcileLibraryCatalogue = useCallback((state: {
    library: LibrarySummary | null;
    holdings: LibraryHolding[];
    ready: boolean;
  }) => setLibraryCatalogue(state), []);
  const reconcileLibrarySearch = useCallback((state: { identity: string; active: boolean; holdings: LibraryHolding[]; ready: boolean }) => {
    if (searchSelectionIdentity.current !== null && searchSelectionIdentity.current !== state.identity) {
      workbenchContextToRestore.current = null;
      setSelectedKeys(new Set());
    }
    searchSelectionIdentity.current = state.identity;
    setLibrarySearch(state);
  }, [setSelectedKeys]);

  return { libraryCatalogue, librarySearch, workbenchContextToRestore, reconcileLibraryCatalogue, reconcileLibrarySearch };
}
