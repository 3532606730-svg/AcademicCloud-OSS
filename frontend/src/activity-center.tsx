import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";

import type { DerivedMetadataJob, LibraryHolding, LibrarySummary, MetadataCataloguingState } from "./api.ts";
import { useUploadPage } from "./upload-page.tsx";
import { useLanguage } from "./i18n-react.tsx";
import { libraryHoldingDisplayTitle } from "./library-display-title.ts";
import { RetryUpload } from "./pending-upload-source.tsx";
import type { useUploadManager } from "./upload-manager.ts";
import { uploadName, type UploadPhase } from "./upload-job.ts";
import { formatBytes, formatSpeed } from "./upload-metrics.ts";

export interface MetadataActivity {
  library: LibrarySummary;
  holding: LibraryHolding;
  job: DerivedMetadataJob;
  state: MetadataCataloguingState;
}

export interface DownloadTarget {
  fileId: string;
  name: string;
  localFilename?: string;
  libraryId?: string | null;
  sourceId?: string | null;
  checksum?: string;
}

export interface DownloadActivity extends DownloadTarget {
  id: string;
  retryable?: boolean;
  phase: "preparing" | "started" | "transferring" | "completed" | "failed";
  error: string | null;
}

const ACTIVITY_PREFERENCE_PREFIX = "academiccloud.activity-center.expanded.v1";

function activityPreferenceKey(accountId: string): string {
  return `${ACTIVITY_PREFERENCE_PREFIX}:${accountId}`;
}

function readActivityExpanded(accountId: string): boolean {
  try {
    return window.localStorage.getItem(activityPreferenceKey(accountId)) === "1";
  } catch {
    return false;
  }
}

function writeActivityExpanded(accountId: string, expanded: boolean): void {
  try {
    window.localStorage.setItem(activityPreferenceKey(accountId), expanded ? "1" : "0");
  } catch {
    // Browser-local preference is optional; activity behavior remains usable.
  }
}

export function useActivityExpanded(accountId: string) {
  const [expanded, setExpanded] = useState(() => readActivityExpanded(accountId));
  const toggle = () => setExpanded((current) => {
    const next = !current;
    writeActivityExpanded(accountId, next);
    return next;
  });
  return [expanded, toggle] as const;
}

interface ActivityCenterProps {
  catalogueStatus?: ReactNode;
  inRail?: boolean;
  activityRef: Ref<HTMLElement>;
  activityExpanded: boolean;
  onToggle: () => void;
  upload: ReturnType<typeof useUploadManager>;
  metadataActivities: readonly MetadataActivity[];
  downloadActivities: readonly DownloadActivity[];
  reviewMetadata: (activity: MetadataActivity) => void;
  retryMetadata: ((activity: MetadataActivity) => void) | undefined;
  dismissMetadata: (id: string) => void;
  retryDownload: (activity: DownloadActivity) => void;
  dismissDownload: (id: string) => void;
}

export function ActivityCenter({ inRail, activityRef, activityExpanded, onToggle, upload, metadataActivities, downloadActivities, catalogueStatus,
  reviewMetadata, retryMetadata, dismissMetadata, retryDownload, dismissDownload }: ActivityCenterProps) {
  const { t, language } = useLanguage();
  // Above the sidebar the list floats over the page, so a click elsewhere puts it away like any other menu.
  const toggle = useRef(onToggle);
  useEffect(() => { toggle.current = onToggle; }, [onToggle]);
  const floating = !!inRail && activityExpanded;
  useEffect(() => {
    if (!floating) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest(".activity-center, dialog, [role=dialog]")) toggle.current();
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [floating]);
  const activityJobs = upload.jobs.filter((job) => job.phase !== "abandoned");
  const page = useUploadPage(activityJobs.length);
  const activityCount = activityJobs.length + metadataActivities.length + downloadActivities.length;
  if (activityCount === 0) return null;
  const activityFailureCount = activityJobs.filter((job) => job.phase === "error").length
    + metadataActivities.filter((activity) => activity.state === "failed").length
    + downloadActivities.filter((activity) => activity.phase === "failed").length;

  const summary = t("activity.summary", { count: activityCount });
  const failed = activityFailureCount ? t("activity.failedSummary", { count: activityFailureCount }) : "";
  const expand = [t("activity.expand"), summary, failed].filter(Boolean).join(" · ");
  if (inRail && !activityExpanded) return <button type="button" className="rail-activity-toggle" aria-live="polite"
    aria-expanded="false" aria-label={expand} title={expand} onClick={onToggle}>
    <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
      <path d="M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1"/>
    </svg><span>{t("activity.title")}</span><b data-failed={!!failed}>{activityCount}</b>
  </button>;

  return (
    <section ref={activityRef} className={`activity-center${activityExpanded ? " is-expanded" : " is-collapsed"}`} aria-labelledby="activity-center-title" aria-live="polite"
      onKeyDown={event => {
        if (!inRail || event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        onToggle();
      }}>
      <div className="activity-center-heading">
        <div><h2 id="activity-center-title">{t("activity.title")}</h2><span>{t("activity.summary", { count: activityCount })}</span>{activityFailureCount > 0 && <span className="activity-failed-summary">{t("activity.failedSummary", { count: activityFailureCount })}</span>}</div>
        <button
          className="button button--small button--quiet activity-toggle"
          type="button"
          aria-expanded={activityExpanded}
          aria-controls="activity-center-entries"
          onClick={onToggle}
        >{activityExpanded ? t("activity.collapse") : t("activity.expand")}</button>
        {activityJobs.length > 0 && <span className="visually-hidden">{t("upload.queueSummary", { count: activityJobs.length })}</span>}
      </div>
      {activityExpanded && <div id="activity-center-entries" className="activity-center-entries">
        {catalogueStatus}
        {page.controls}
        {activityJobs.slice(page.start, page.end).map((job) => (
          <div className="activity-item upload-job" key={job.id}>
            <div>
              <strong>{uploadName(job)}</strong>
              <span><span>{t("activity.upload")}</span><span aria-hidden="true"> · </span><span>{t(uploadPhaseKey(job.phase))}</span></span>
            </div>
            <progress value={job.progress} max={1} aria-label={t("upload.progressAria", { name: uploadName(job) })} />
            <span className="upload-percent">{Math.round(job.progress * 100)}%</span>
            {job.phase === "uploading" && (
              <span className="upload-metrics">
                {formatBytes(job.bytesUploaded)} / {formatBytes(job.totalBytes)}
                {job.speedBytesPerSecond !== null && (
                  <>
                    {" · "}{formatSpeed(job.speedBytesPerSecond)}
                    {job.etaSeconds !== null && job.etaSeconds > 0 && <>{" · "}{t("upload.etaSeconds", { seconds: job.etaSeconds })}</>}
                  </>
                )}
              </span>
            )}
            {job.phase === "complete" ? (
              <div className="job-actions">
                <button className="button button--small button--quiet" type="button" aria-label={t("upload.dismissAria", { name: uploadName(job) })} onClick={() => upload.dismissJob(job.id)}>{t("alert.dismiss")}</button>
              </div>
            ) : job.phase === "error" || job.phase === "paused" || job.phase === "resumable" ? (
              <div className="job-error">
                {job.phase === "error" && <span role="alert">{job.error}</span>}
                <RetryUpload upload={upload} job={job} />
                <button className="button button--small button--danger" type="button" aria-label={t("upload.abandonAria", { name: uploadName(job) })} onClick={() => void upload.abandonJob(job)}>{t("upload.abandon")}</button>
                <button className="button button--small button--quiet" type="button" aria-label={t("upload.dismissAria", { name: uploadName(job) })} onClick={() => upload.dismissJob(job.id)}>{t("alert.dismiss")}</button>
              </div>
            ) : (
              <div className="job-actions">
                <button className="button button--small button--quiet" type="button" aria-label={t("upload.pauseAria", { name: uploadName(job) })} onClick={() => upload.pauseJob(job.id)}>{t("upload.pause")}</button>
                <button className="button button--small button--danger" type="button" aria-label={t("upload.abandonAria", { name: uploadName(job) })} onClick={() => void upload.abandonJob(job)}>{t("upload.abandon")}</button>
              </div>
            )}
          </div>
        ))}
        {metadataActivities.map((activity) => (
          <div className="activity-item activity-item--compact" key={activity.job.id}>
            <div className="activity-copy">
              <strong>{libraryHoldingDisplayTitle(activity.holding, language)}</strong>
              <span><span>{t("activity.metadata")}</span><span aria-hidden="true"> · </span><span>{t(metadataActivityStateKey(activity.state))}</span></span>
              {activity.job.state === "failed" && activity.job.errorCode && <span className="activity-error" role="alert">{t(metadataFailureCategoryKey(activity.job.errorCode))}</span>}
            </div>
            <div className="job-actions">
              <button className="button button--small button--quiet" type="button" onClick={() => reviewMetadata(activity)}>{t("activity.review")}</button>
              {activity.job.state === "failed" && retryMetadata && (
                <button className="button button--small" type="button" onClick={() => retryMetadata(activity)}>{t("activity.metadataRetry")}</button>
              )}
              {(activity.job.state === "succeeded" || activity.job.state === "failed") && (
                <button className="button button--small button--quiet" type="button" onClick={() => dismissMetadata(activity.job.id)}>{t("alert.dismiss")}</button>
              )}
            </div>
          </div>
        ))}
        {downloadActivities.map((activity) => (
          <div className="activity-item activity-item--compact" key={activity.id}>
            <div className="activity-copy">
              <strong>{activity.name}</strong>
              <span><span>{t("activity.download")}</span><span aria-hidden="true"> · </span><span>{t(downloadActivityStateKey(activity.phase))}</span></span>
              {activity.error && <span className="activity-error" role="alert">{activity.error}</span>}
            </div>
            {activity.phase === "failed" && (
              <div className="job-actions">
                {activity.retryable && <button className="button button--small" type="button"
                  aria-label={t("activity.retryDownloadAria", { name: activity.name })} onClick={() => retryDownload(activity)}>
                  {t("activity.retryDownload")}
                </button>}
                <button className="button button--small button--quiet" type="button" onClick={() => dismissDownload(activity.id)}>{t("alert.dismiss")}</button>
              </div>
            )}
          </div>
        ))}
      </div>}
    </section>
  );
}

function uploadPhaseKey(phase: UploadPhase) {
  switch (phase) {
    case "queued": return "phase.queued" as const;
    case "checksum": return "phase.checksum" as const;
    case "reserving": return "phase.reserving" as const;
    case "uploading": return "phase.uploading" as const;
    case "paused": return "phase.paused" as const;
    case "resumable": return "phase.resumable" as const;
    case "completing": return "phase.completing" as const;
    case "verifying": return "phase.verifying" as const;
    case "complete": return "phase.complete" as const;
    case "error": return "phase.error" as const;
    case "abandoned": return "phase.abandoned" as const;
  }
}

function metadataActivityStateKey(state: MetadataCataloguingState) {
  switch (state) {
    case "stopped": return "metadata.suggestions.state.stopped" as const;
    case "queued": return "activity.metadataQueued" as const;
    case "running": return "activity.metadataProcessing" as const;
    case "failed": return "activity.metadataFailed" as const;
    case "not_run": return "metadata.suggestions.state.notRun" as const;
    case "filename_inference_only": return "metadata.suggestions.state.filenameOnly" as const;
    case "extraction_only": return "metadata.suggestions.state.extractionOnly" as const;
    case "ai_succeeded_reviewable": return "metadata.suggestions.state.reviewable" as const;
    case "applied": return "metadata.suggestions.state.applied" as const;
  }
}

function metadataFailureCategoryKey(errorCode: NonNullable<DerivedMetadataJob["errorCode"]>) {
  if (errorCode === "compute_dispatch_failed") return "activity.metadataDispatchFailed" as const;
  if (errorCode === "compute_source_stale" || errorCode === "compute_source_unavailable") return "activity.metadataSourceFailed" as const;
  if (errorCode === "compute_invalid_pdf" || errorCode === "compute_limit_exceeded") return "activity.metadataPdfFailed" as const;
  if (errorCode === "compute_ocr_unavailable") return "activity.metadataOcrFailed" as const;
  if (errorCode === "compute_invalid_result") return "activity.metadataValidationFailed" as const;
  if (errorCode === "compute_authorization_changed") return "activity.metadataWritebackFailed" as const;
  return "activity.metadataTransientFailed" as const;
}

function downloadActivityStateKey(state: DownloadActivity["phase"]) {
  switch (state) {
    case "preparing": return "activity.downloadPreparing" as const;
    case "started": return "activity.downloadStarted" as const;
    case "transferring": return "activity.downloading" as const;
    case "completed": return "activity.downloadCompleted" as const;
    case "failed": return "activity.downloadFailed" as const;
  }
}
