import { Component, Suspense, lazy, useMemo, useState, type ComponentProps, type ComponentType, type ReactNode } from "react";
import { useLanguage } from "./i18n-react.tsx";
import { useModalDialog } from "./use-modal-dialog.ts";

type DialogControls = { onClose: () => void; returnFocus?: HTMLElement | null | undefined; presentation?: string };

function DeferredStatus(props: DialogControls & { onRetry?: () => void }) {
  const { t } = useLanguage();
  if (props.presentation !== "panel" && props.presentation !== "workbench") return <DialogStatus {...props} />;
  return <section className={props.presentation === "workbench" ? "workbench-page-loading" : "resource-details-panel document-panel--embedded"} aria-label={t("dialog.loadingTitle")}>
    <p role={props.onRetry ? "alert" : "status"}>{t(props.onRetry ? "dialog.loadFailed" : "dialog.loading")}</p>
    {props.onRetry && <button type="button" onClick={props.onRetry}>{t("preview.retry")}</button>}
    <button type="button" onClick={props.onClose}>{t("preview.close")}</button>
  </section>;
}

function DialogStatus({ onClose, returnFocus, onRetry }: DialogControls & { onRetry?: () => void }) {
  const { t } = useLanguage();
  const dialogRef = useModalDialog(onClose, false, returnFocus);
  return <dialog ref={dialogRef} className="deferred-dialog" aria-label={t("dialog.loadingTitle")}>
    <p role={onRetry ? "alert" : "status"}>{t(onRetry ? "dialog.loadFailed" : "dialog.loading")}</p>
    <div className="deferred-dialog-actions">
      {onRetry && <button className="button" type="button" onClick={onRetry}>{t("preview.retry")}</button>}
      <button className="button button--quiet" type="button" onClick={onClose}>{t("preview.close")}</button>
    </div>
  </dialog>;
}

class DialogBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

// Optional work surfaces do not belong to the Library/Preview startup path.
// A failed chunk can be retried with a fresh lazy instance without reloading
// the application or discarding the document session underneath it.
function deferDialog<P extends DialogControls>(load: () => Promise<{ default: ComponentType<P> }>) {
  let cachedDialog = lazy(load);
  return function DeferredDialog(props: P) {
    const [attempt, setAttempt] = useState(0);
    const LoadedDialog = useMemo(() => cachedDialog, [attempt]);
    const retry = () => {
      cachedDialog = lazy(load);
      setAttempt((value) => value + 1);
    };
    return <DialogBoundary key={attempt}
      fallback={<DeferredStatus {...props} onRetry={retry} />}>
      <Suspense fallback={<DeferredStatus {...props} />}>
        <LoadedDialog {...props} />
      </Suspense>
    </DialogBoundary>;
  };
}

export const ResourceDetailsDialog = deferDialog<ComponentProps<typeof import("./resource-details.tsx").ResourceDetailsDialog>>(
  () => import("./resource-details.tsx").then((module) => ({ default: module.ResourceDetailsDialog })),
);
export const CitationDialog = deferDialog<ComponentProps<typeof import("./citation.tsx").CitationDialog>>(
  () => import("./citation.tsx").then((module) => ({ default: module.CitationDialog })),
);
export const BatchCatalogDialog = deferDialog<ComponentProps<typeof import("./batch-catalog.tsx").BatchCatalogDialog>>(
  () => import("./batch-catalog.tsx").then((module) => ({ default: module.BatchCatalogDialog })),
);
export const MetadataRecoveryDialog = deferDialog<ComponentProps<typeof import("./metadata-recovery.tsx").MetadataRecoveryDialog>>(
  () => import("./metadata-recovery.tsx").then((module) => ({ default: module.MetadataRecoveryDialog })),
);
export const BatchNamingDialog = deferDialog<ComponentProps<typeof import("./batch-naming.tsx").BatchNamingDialog>>(
  () => import("./batch-naming.tsx").then((module) => ({ default: module.BatchNamingDialog })),
);
export const WorkspaceDialog = deferDialog<ComponentProps<typeof import("./workspace.tsx").WorkspaceDialog>>(
  () => import("./workspace.tsx").then((module) => ({ default: module.WorkspaceDialog })),
);
export const AiSettingsDialog = deferDialog<ComponentProps<typeof import("./ai-settings.tsx").AiSettingsDialog>>(
  () => import("./ai-settings.tsx").then((module) => ({ default: module.AiSettingsDialog })),
);
export const DatabaseDirectoryDialog = deferDialog<ComponentProps<typeof import("./database-directory.tsx").DatabaseDirectoryDialog>>(
  () => import("./database-directory.tsx").then((module) => ({ default: module.DatabaseDirectoryDialog })),
);
export const ResearchSourcesDialog = deferDialog<ComponentProps<typeof import("./research-sources.tsx").ResearchSourcesDialog>>(
  () => import("./research-sources.tsx").then((module) => ({ default: module.ResearchSourcesDialog })),
);
export const ResearchInboxDialog = deferDialog<ComponentProps<typeof import("./research-inbox-dialog.tsx").ResearchInboxDialog>>(
  () => import("./research-inbox-dialog.tsx").then((module) => ({ default: module.ResearchInboxDialog })),
);
export const ManuscriptWorkbenchDialog = deferDialog<ComponentProps<typeof import("./manuscript-workbench.tsx").ManuscriptWorkbenchDialog>>(
  () => import("./manuscript-workbench.tsx").then((module) => ({ default: module.ManuscriptWorkbenchDialog })),
);
const LazyManuscriptWorkbench = lazy(() =>
  import("./manuscript-workbench.tsx").then((module) => ({ default: module.ManuscriptWorkbench })),
);
export function ManuscriptWorkbench(props: ComponentProps<typeof import("./manuscript-workbench.tsx").ManuscriptWorkbench>) {
  const { language } = useLanguage();
  return (
    <Suspense fallback={<div className="ms-workbench-embedded"><p className="ms-muted" role="status">{language === "zh-CN" ? "正在加载写作工作台…" : "Loading writing workbench…"}</p></div>}>
      <LazyManuscriptWorkbench {...props} />
    </Suspense>
  );
}
