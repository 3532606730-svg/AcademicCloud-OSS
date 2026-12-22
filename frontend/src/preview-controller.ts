import { useEffect, useRef, useState } from "react";

import { ApiError, type AcademicCloudApi, type DownloadAuthorization, type FolderEntry, type LibraryHolding, type LibrarySummary } from "./api.ts";
import type { PreviewDocument } from "./preview-dialog.tsx";

interface PreviewState extends PreviewDocument {
  resourceId: string;
  sourceId: string | null;
  download: () => Promise<void>;
  resource?: ResourceDetailsRequest;
}

export interface ResourceDetailsRequest {
  library: LibrarySummary;
  holding: LibraryHolding;
  returnFocus: HTMLElement | null;
  presentation?: "dialog" | "panel";
  expectedSourceId?: string;
}

interface OpenDocument {
  resourceId: string;
  initialPage?: number | undefined;
  file: PreviewDocument["file"];
  returnFocus?: HTMLElement | null | undefined;
  expectedSourceId?: string | undefined;
  libraryHolding?: Pick<ResourceDetailsRequest, "library" | "holding">;
  authorize: () => Promise<DownloadAuthorization>;
  download: PreviewState["download"];
  retry: (focus: HTMLElement | null) => void;
}

export function usePreviewController(api: AcademicCloudApi, accountId: string, view: string, path: readonly FolderEntry[]) {
  const [preview, setPreview] = useState<PreviewState | null>(null);
  // Preview and its sibling navigation actions invalidate the same pending operation.
  const previewRequest = useRef(0);
  useEffect(() => () => { previewRequest.current++; }, [view, path, api, accountId]);

  async function openDocument({ resourceId, file, initialPage, returnFocus, expectedSourceId, libraryHolding, authorize, download, retry }: OpenDocument) {
    const requestId = ++previewRequest.current;
    const focus = returnFocus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setPreview({
      requestId, resourceId, sourceId: null, file, url: null, error: null, returnFocus: focus, download,
      ...(initialPage && { initialPage }),
      retry: () => retry(focus),
      ...(libraryHolding ? { resource: { ...libraryHolding, returnFocus: focus, ...(expectedSourceId ? { expectedSourceId } : {}) } } : {}),
    });
    try {
      const authorization = await authorize();
      if (requestId !== previewRequest.current) return;
      if ((authorization.source && authorization.source.resourceId !== resourceId) || (expectedSourceId && authorization.source?.sourceId !== expectedSourceId)) throw new ApiError(409, "concurrent_change");
      setPreview((current) => current?.requestId === requestId ? {
        ...current,
        url: authorization.url, expiresAt: authorization.expiresAt, sourceId: authorization.source?.sourceId ?? null,
        renew: async () => {
          const next = await authorize();
          if (!authorization.source || next.source?.resourceId !== resourceId || next.source.sourceId !== authorization.source.sourceId) throw new ApiError(409, "concurrent_change");
          return next;
        },
      } : current);
    } catch (caught: unknown) {
      if (requestId !== previewRequest.current) return;
      setPreview((current) => current?.requestId === requestId ? { ...current, error: caught } : current);
    }
  }

  return { preview, setPreview, previewRequest, openDocument };
}
