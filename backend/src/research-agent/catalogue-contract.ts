import type { ExplicitScope, WorkspaceContext } from "./contracts.js";

export function operationLibrary(scope: ExplicitScope, workspace?: WorkspaceContext) {
  const navigation = workspace?.navigation;
  if (!navigation) return null;
  if (scope.kind === "library" && navigation.libraryId === scope.libraryId) return scope.libraryId;
  return scope.kind === "auto" ? navigation.libraryId ?? navigation.operationLibraryId ?? null : null;
}

export const CATALOGUE_DISCOVERY_REGISTRY = "research-catalogue-v2";
export const CATALOGUE_DISCOVERY_TOOL = "discover_uncatalogued_library_pdfs";
export const START_CATALOGUING = "start_library_cataloguing";
export const CATALOGUING_STATUS = "read_library_cataloguing_status";
/** Lists Library PDFs by shared full-text and OCR state (library-state-tool.ts). It reads the same Library-wide state, so scopes treat it alike. */
export const LIBRARY_PDF_STATES_TOOL = "list_library_pdfs";
export const START_LIBRARY_TEXT = "start_library_ocr";
export const READ_LIBRARY_TEXT = "read_library_ocr_status";
