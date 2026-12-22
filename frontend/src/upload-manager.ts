import { useCallback, useEffect, useRef, useState } from "react";

import { ApiError, type AcademicCloudApi, type FileEntry, type MultipartTransfer } from "./api.ts";
import type { uploadDirectly, uploadPartDirectly, UploadProgressMetrics } from "./direct-upload.ts";
import { forgetSourceHandle, forgetStaleHandle, originalUploadName, recoverRememberedSource, rememberSourceHandle, prefersNativeFileInput, type RecoverableFileHandle } from "./file-source-recovery.ts";
import { describeError } from "./i18n.ts";
import { useLanguage } from "./i18n-react.tsx";
import type { calculateFileMd5 } from "./md5.ts";
import { isSameRecoveredFile } from "./recovery-identity.ts";
import { uploadName, type UploadJob, type UploadPhase } from "./upload-job.ts";
import { displayFileBytes, UploadProgressTracker } from "./upload-metrics.ts";
import { UserFacingError } from "./user-facing-error.ts";

const ACTIVE_UPLOAD_PHASES: ReadonlySet<UploadPhase> = new Set(["checksum", "reserving", "uploading", "completing", "verifying"]);
const MAX_CONCURRENT_UPLOADS = 2;
const MAX_CONCURRENT_PARTS = 3;
const MAX_PART_RETRIES = 3;
const UPLOAD_METRICS_UPDATE_INTERVAL_MS = 500;

type FilePickerWindow = Window & {
  showOpenFilePicker?: (options?: { multiple?: boolean }) => Promise<RecoverableFileHandle[]>;
};

interface UploadManagerOptions {
  api: AcademicCloudApi;
  checksumFile: typeof calculateFileMd5;
  directUpload: typeof uploadDirectly;
  directPartUpload: typeof uploadPartDirectly;
  currentFolderId: string | null;
  setError: (error: unknown) => void;
  setNotice: (notice: string) => void;
  refresh: () => void;
  successDismissMs: number;
}

export function useUploadManager({ api, checksumFile, directUpload, directPartUpload, currentFolderId,
  setError, setNotice, refresh, successDismissMs }: UploadManagerOptions) {
  const { t, language } = useLanguage();
  const [jobs, setJobs] = useState<UploadJob[]>([]);
  const [uploadPickerFallbackAvailable, setUploadPickerFallbackAvailable] = useState(false);
  const [sourceRecoveryFallbacks, setSourceRecoveryFallbacks] = useState<Record<string, string>>({});
  const [recoveringSourceId, setRecoveringSourceId] = useState<string | null>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const completedIds = jobs.filter((job) => job.phase === "complete").map((job) => job.id);
    if (completedIds.length === 0) return;
    const timer = window.setTimeout(() => {
      setJobs((current) => current.filter((job) => !completedIds.includes(job.id)));
    }, successDismissMs);
    return () => window.clearTimeout(timer);
  }, [jobs, successDismissMs]);

  function patchJob(jobId: string, patch: Partial<UploadJob>) {
    setJobs((current) => current.map((job) => job.id === jobId ? { ...job, ...patch } : job));
  }

  // Shared XHR-metrics wiring for both fresh uploads and retry re-uploads:
  // raw fraction/speed/ETA come from the actual multipart XHR transfer, and
  // the displayed file bytes map the network fraction onto file.size (capped
  // so the UI never exceeds 100% of the selected file).
  function attachUploadMetrics(jobId: string, fileSize: number) {
    const tracker = new UploadProgressTracker();
    const lastMetricUpdate = { at: 0 };
    return {
      onProgress: (fraction: number) => patchJob(jobId, { progress: 0.15 + fraction * 0.75 }),
      onMetrics: (metrics: UploadProgressMetrics) => {
        const now = Date.now();
        const snapshot = tracker.record(metrics.loaded, metrics.total, now);
        if (now - lastMetricUpdate.at >= UPLOAD_METRICS_UPDATE_INTERVAL_MS || snapshot.fraction >= 1) {
          lastMetricUpdate.at = now;
          patchJob(jobId, {
            progress: 0.15 + snapshot.fraction * 0.75,
            bytesUploaded: displayFileBytes(fileSize, snapshot.fraction),
            speedBytesPerSecond: snapshot.speedBytesPerSecond,
            etaSeconds: snapshot.etaSeconds,
          });
        }
      },
    };
  }

  async function delayForPartRetry(milliseconds: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new DOMException("The upload was paused.", "AbortError");
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(resolve, milliseconds);
      signal.addEventListener("abort", () => {
        window.clearTimeout(timer);
        reject(new DOMException("The upload was paused.", "AbortError"));
      }, { once: true });
    });
  }

  async function runMultipartWorkflow(
    job: UploadJob,
    file: File,
    initialTransfer: MultipartTransfer,
    controller: AbortController,
  ): Promise<void> {
    if (!api.getUploadStatus || !api.authorizeUploadPart || !api.resumeUpload || !api.completeMultipartUpload) {
      throw new UserFacingError(t("upload.unavailable"));
    }
    let transfer: MultipartTransfer;
    if (initialTransfer.state === "paused") {
      const resumed = await api.resumeUpload(initialTransfer.file.id, initialTransfer.version);
      // Pause/resume advances the server CAS token; the provider-authoritative
      // completed-part snapshot was reconciled immediately before this call.
      // Preserve it so a version transition never turns valid remote parts
      // back into "missing" work.
      transfer = {
        ...resumed,
        completedParts: initialTransfer.completedParts,
        completedBytes: initialTransfer.completedBytes,
      };
    } else {
      transfer = initialTransfer;
    }
    patchJob(job.id, {
      fileId: transfer.file.id,
      transfer,
      phase: transfer.state === "completing" ? "completing" : "uploading",
      uploaded: false,
      totalBytes: file.size,
      bytesUploaded: transfer.completedBytes,
      progress: file.size > 0 ? Math.min(0.97, transfer.completedBytes / file.size) : 0,
    });

    if (transfer.state !== "completing") {
      const completed = new Set(transfer.completedParts.map((part) => part.partNumber));
      const missing = Array.from({ length: transfer.totalParts }, (_, index) => index + 1)
        .filter((partNumber) => !completed.has(partNumber));
      let nextIndex = 0;
      let completedBytes = transfer.completedBytes;
      const inFlight = new Map<number, number>();
      const reportProgress = () => {
        const loaded = completedBytes + [...inFlight.values()].reduce((sum, value) => sum + value, 0);
        patchJob(job.id, {
          bytesUploaded: Math.min(file.size, loaded),
          progress: file.size > 0 ? Math.min(0.97, loaded / file.size) : 0,
        });
      };
      const uploadOne = async (partNumber: number) => {
        const start = (partNumber - 1) * transfer.partSizeBytes;
        const end = Math.min(file.size, start + transfer.partSizeBytes);
        const blob = file.slice(start, end);
        const contentMd5 = await checksumFile(blob, { signal: controller.signal });
        let lastError: unknown;
        for (let attempt = 0; attempt < MAX_PART_RETRIES; attempt += 1) {
          try {
            const authorization = await api.authorizeUploadPart!(transfer.file.id, partNumber, {
              version: transfer.version,
              sizeBytes: blob.size,
              contentMd5,
            });
            await directPartUpload(authorization, blob, {
              signal: controller.signal,
              onMetrics: ({ loaded }) => {
                inFlight.set(partNumber, loaded);
                reportProgress();
              },
            });
            inFlight.delete(partNumber);
            completedBytes += blob.size;
            reportProgress();
            return;
          } catch (caught: unknown) {
            inFlight.delete(partNumber);
            lastError = caught;
            if (caught instanceof DOMException && caught.name === "AbortError") throw caught;
            if (attempt + 1 < MAX_PART_RETRIES) {
              await delayForPartRetry(250 * (2 ** attempt), controller.signal);
            }
          }
        }
        throw lastError;
      };
      const worker = async () => {
        while (nextIndex < missing.length) {
          const partNumber = missing[nextIndex++]!;
          await uploadOne(partNumber);
        }
      };
      await Promise.all(Array.from(
        { length: Math.min(MAX_CONCURRENT_PARTS, Math.max(1, missing.length)) },
        () => worker(),
      ));
      const reconciled = await api.getUploadStatus(transfer.file.id);
      if (reconciled.kind === "complete") {
        patchJob(job.id, { phase: "complete", progress: 1, uploaded: true, bytesUploaded: file.size });
        await forgetSourceHandle(transfer.file.id);
        setNotice(t("upload.uploaded", { name: uploadName(job) }));
        refresh();
        return;
      }
      if (reconciled.kind !== "multipart") throw new UserFacingError(t("upload.sameFileMismatch"));
      transfer = reconciled;
      patchJob(job.id, { transfer, phase: "completing", progress: 0.98, bytesUploaded: file.size });
    }

    try {
      await api.completeMultipartUpload(transfer.file.id, transfer.version);
    } catch (caught: unknown) {
      // The provider may have committed every byte while the final HTTP
      // response was lost. Reconcile once before surfacing a recoverable
      // error so the normal path never asks the user to "verify again".
      const recovered = await api.getUploadStatus(transfer.file.id);
      if (recovered.kind !== "complete") throw caught;
    }
    patchJob(job.id, { phase: "complete", progress: 1, uploaded: true, bytesUploaded: file.size });
    await forgetSourceHandle(transfer.file.id);
    setNotice(t("upload.uploaded", { name: uploadName(job) }));
    refresh();
  }

  async function runUploadWorkflow(job: UploadJob) {
    const controller = new AbortController();
    patchJob(job.id, { controller });

    try {
      if (job.mode === "retry" && job.fileId) {
        await runRetryWorkflow(job, controller);
        return;
      }

      const file = job.file;
      const existing = job.existing;
      patchJob(job.id, { phase: "checksum", progress: 0, speedBytesPerSecond: null, etaSeconds: null });
      const checksum = await checksumFile(file, {
        signal: controller.signal,
        onProgress: (fraction) => patchJob(job.id, { progress: fraction * 0.15 }),
      });
      const mediaType = job.destination === "research_inbox" ? "application/pdf" : file.type || "application/octet-stream";

      const names = { sourceName: file.name, displayName: uploadName(job) };
      if (existing) {
        const displayName = await originalUploadName(existing.id, existing.displayName);
        if (!isSameRecoveredFile({ ...existing, displayName }, file.name, file.size, checksum)) {
          await forgetStaleHandle(existing.id);
          setSourceRecoveryFallbacks(current => ({ ...current, [existing.id]: t("pending.sourceStale") }));
          throw new UserFacingError(t("upload.sameFileMismatch"));
        }
        patchJob(job.id, { originalVerified: true });
        await rememberSourceHandle(existing.id, job.sourceHandle, names);
      }

      if (existing?.uploadKind === "multipart") {
        if (!api.getUploadStatus) throw new UserFacingError(t("upload.unavailable"));
        const status = await api.getUploadStatus(existing.id);
        if (status.kind === "complete") {
          patchJob(job.id, { phase: "complete", uploaded: true, progress: 1 });
          await forgetSourceHandle(existing.id);
          refresh();
          return;
        }
        if (status.kind !== "multipart") throw new UserFacingError(t("upload.sameFileMismatch"));
        await runMultipartWorkflow(job, file, status, controller);
        return;
      }

      patchJob(job.id, { phase: "reserving", progress: 0.15 });
      const reserved = existing
        ? { file: existing, upload: await api.renewUpload(existing.id) }
        : await api.createUpload({
            // The destination is the folder pinned at enqueue time: later
            // navigation must never move queued uploads.
            folderId: job.targetFolderId,
            displayName: names.displayName,
            mediaType,
            sizeBytes: file.size,
            checksum: { algorithm: "md5", value: checksum },
            ...(job.destination ? { destination: job.destination } : {}),
          });
      if (!existing) await rememberSourceHandle(reserved.file.id, job.sourceHandle, names);
      if ("transfer" in reserved) {
        await runMultipartWorkflow(job, file, reserved.transfer, controller);
        return;
      }
      patchJob(job.id, { fileId: reserved.file.id, phase: "uploading", totalBytes: file.size });
      await directUpload(reserved.upload, file, {
        signal: controller.signal,
        ...attachUploadMetrics(job.id, file.size),
      });
      patchJob(job.id, { phase: "verifying", uploaded: true, progress: 0.92, speedBytesPerSecond: null, etaSeconds: null });
      await api.completeUpload(reserved.file.id);
      patchJob(job.id, { phase: "complete", progress: 1 });
      await forgetSourceHandle(reserved.file.id);
      setNotice(t("upload.uploaded", { name: uploadName(job) }));
      refresh();
    } catch (caught: unknown) {
      if (caught instanceof DOMException && caught.name === "AbortError") {
        patchJob(job.id, { phase: "paused" });
      } else {
        const message = caught instanceof ApiError && caught.code === "name_conflict"
          ? t("upload.nameConflict", { name: uploadName(job) })
          : describeError(caught, language);
        patchJob(job.id, { phase: "error", error: message });
      }
    }
  }

  async function runRetryWorkflow(job: UploadJob, controller: AbortController) {
    const fileId = job.fileId!;
    try {
      if (job.transfer !== null) {
        // Scheduler invariant: multipart retries must claim an ACTIVE phase
        // before the first authoritative status request. Leaving the job in
        // `queued` while that request is pending lets the React pump start the
        // same retry again on every intervening render, multiplying signed
        // part authorizations and direct PUTs for one user action.
        patchJob(job.id, { phase: "reserving" });
        if (!api.getUploadStatus) throw new UserFacingError(t("upload.unavailable"));
        const status = await api.getUploadStatus(fileId);
        if (status.kind === "complete") {
          patchJob(job.id, { phase: "complete", uploaded: true, progress: 1 });
          await forgetSourceHandle(fileId);
          refresh();
          return;
        }
        if (status.kind !== "multipart") throw new UserFacingError(t("upload.sameFileMismatch"));
        await runMultipartWorkflow(job, job.file, status, controller);
        return;
      }
      // Scheduler invariant: a selected job claims an ACTIVE phase BEFORE any
      // async workflow I/O can remain pending. Without this, an uploaded=true
      // retry would still read as "queued" while completeUpload is in flight
      // and the pump could select the same job again.
      patchJob(job.id, { phase: "verifying", progress: Math.max(job.progress, 0.92) });
      if (!job.uploaded) {
        // Verify-first: the stored copy may already be complete.
        try {
          await api.completeUpload(fileId);
          patchJob(job.id, { phase: "complete", uploaded: true, progress: 1 });
          await forgetSourceHandle(fileId);
          setNotice(t("upload.uploaded", { name: uploadName(job) }));
          refresh();
          return;
        } catch (caught: unknown) {
          if (!(caught instanceof ApiError && caught.code === "upload_incomplete")) throw caught;
        }
        const authorization = await api.renewUpload(fileId);
        patchJob(job.id, { phase: "uploading", progress: 0.15, totalBytes: job.file.size });
        await directUpload(authorization, job.file, {
          signal: controller.signal,
          ...attachUploadMetrics(job.id, job.file.size),
        });
        patchJob(job.id, { uploaded: true, phase: "verifying", progress: 0.92, speedBytesPerSecond: null, etaSeconds: null });
      }
      await api.completeUpload(fileId);
      patchJob(job.id, { phase: "complete", progress: 1 });
      await forgetSourceHandle(fileId);
      setNotice(t("upload.uploaded", { name: uploadName(job) }));
      refresh();
    } catch (caught: unknown) {
      if (caught instanceof DOMException && caught.name === "AbortError") {
        patchJob(job.id, { phase: "paused" });
      } else {
        patchJob(job.id, { phase: "error", error: describeError(caught, language) });
      }
    }
  }

  const startJob = useCallback(
    (job: UploadJob) => {
      if (job.phase !== "queued") return;
      void runUploadWorkflow(job);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [api, checksumFile, directUpload, language, refresh, t],
  );

  // Bounded concurrency pump: at most MAX_CONCURRENT_UPLOADS workflows run at
  // once — fresh uploads AND retries alike; queued items wait (checksum
  // computation included) until a slot opens.
  useEffect(() => {
    const active = jobs.filter((job) => ACTIVE_UPLOAD_PHASES.has(job.phase)).length;
    if (active >= MAX_CONCURRENT_UPLOADS) return;
    const next = jobs.find((job) => job.phase === "queued");
    if (next) startJob(next);
  }, [jobs, startJob]);

  function enqueueFile(
    file: File,
    existing?: FileEntry,
    pinnedTargetFolderId?: string | null,
    sourceHandle: RecoverableFileHandle | null = null,
    destination?: "research_inbox",
    displayName?: string,
  ) {
    if (file.size < 1) {
      setError(new UserFacingError(t("upload.emptyFile")));
      return;
    }
    if (existing) clearSourceRecoveryFallback(existing.id);
    const job: UploadJob = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      file,
      existing: existing ?? null,
      fileId: existing?.id ?? null,
      // Pin the destination NOW. New uploads capture the folder visible at
      // selection time; pending-upload renewals keep the folder identity
      // already reserved server-side; retries re-queue with the original pin.
      targetFolderId: pinnedTargetFolderId !== undefined
        ? pinnedTargetFolderId
        : existing?.folderId ?? currentFolderId,
      mode: "upload",
      phase: "queued",
      progress: 0,
      uploaded: false,
      transfer: null,
      error: null,
      controller: new AbortController(),
      bytesUploaded: 0,
      totalBytes: file.size,
      speedBytesPerSecond: null,
      etaSeconds: null,
      sourceHandle,
      ...(displayName ? { displayName } : {}),
      ...(destination ? { destination } : {}),
    };
    setJobs((current) => [job, ...current.filter((item) => item.fileId !== existing?.id)]);
    setError(null);
    return job.id;
  }

  async function chooseFreshFiles() {
    const picker = prefersNativeFileInput() ? undefined : (window as FilePickerWindow).showOpenFilePicker;
    if (!picker) {
      setUploadPickerFallbackAvailable(false);
      uploadInputRef.current?.click();
      return;
    }
    setUploadPickerFallbackAvailable(true);
    try {
      const handles = await picker({ multiple: true });
      setUploadPickerFallbackAvailable(false);
      for (const handle of handles) {
        const file = await handle.getFile();
        enqueueFile(file, undefined, undefined, handle);
      }
    } catch (caught) {
      if (!(caught instanceof DOMException && caught.name === "AbortError")) setError(caught);
    }
  }

  function clearSourceRecoveryFallback(fileId: string) {
    setSourceRecoveryFallbacks((current) => {
      const next = { ...current };
      delete next[fileId];
      return next;
    });
  }

  async function chooseOriginalForPending(file: FileEntry, input: HTMLInputElement | null) {
    const picker = prefersNativeFileInput() ? undefined : (window as FilePickerWindow).showOpenFilePicker;
    if (!picker) {
      input?.click();
      return;
    }
    try {
      const [handle] = await picker({ multiple: false });
      if (!handle) return;
      const selected = await handle.getFile();
      enqueueFile(selected, file, undefined, handle);
    } catch (caught) {
      if (!(caught instanceof DOMException && caught.name === "AbortError")) {
        setSourceRecoveryFallbacks((current) => ({ ...current, [file.id]: t("pending.sourceUnavailable") }));
      }
    }
  }

  async function resumePendingSource(file: FileEntry) {
    const sameSessionJob = jobs.find((job) => job.fileId === file.id);
    if (sameSessionJob) {
      if (sameSessionJob.phase === "paused" || sameSessionJob.phase === "resumable" || sameSessionJob.phase === "error") {
        retryJob(sameSessionJob);
      }
      return;
    }
    setRecoveringSourceId(file.id);
    clearSourceRecoveryFallback(file.id);
    try {
      const recovered = await recoverRememberedSource(file.id);
      if (recovered.status === "available") {
        enqueueFile(recovered.file, file, undefined, recovered.handle);
        return;
      }
      const message = recovered.reason === "permission"
        ? t("pending.sourcePermissionLost")
        : recovered.reason === "stale"
          ? t("pending.sourceStale")
          : t("pending.sourceUnavailable");
      setSourceRecoveryFallbacks((current) => ({ ...current, [file.id]: message }));
    } finally {
      setRecoveringSourceId(null);
    }
  }

  function pauseJob(jobId: string) {
    const job = jobs.find((candidate) => candidate.id === jobId);
    if (!job) return;
    if (job.phase === "queued") {
      patchJob(jobId, { phase: "paused" });
    } else {
      patchJob(jobId, { phase: "paused" });
      job.controller.abort();
      if (job.fileId && job.transfer && api.pauseUpload) {
        void api.pauseUpload(job.fileId, job.transfer.version).then(
          (transfer) => patchJob(jobId, { transfer, phase: "paused" }),
          (caught: unknown) => patchJob(jobId, { phase: "error", error: describeError(caught, language) }),
        );
      }
    }
  }

  async function abandonPending(file: Pick<FileEntry, "id" | "uploadKind" | "uploadVersion">) {
    // The resume endpoint can activate an object and refuses expired sessions.
    // Cancel only the exact pending reservation the user confirmed.
    if (file.uploadKind === "multipart" && file.uploadVersion && api.abandonMultipartUpload) {
      await api.abandonMultipartUpload(file.id, file.uploadVersion);
    } else if (file.uploadKind === "legacy" && api.abandonLegacyUpload) {
      await api.abandonLegacyUpload(file.id);
    } else {
      throw new UserFacingError(t("upload.abandonUnavailable"));
    }
    await forgetSourceHandle(file.id);
    clearSourceRecoveryFallback(file.id);
    setJobs(current => current.filter(job => job.fileId !== file.id));
  }

  async function abandonJob(job: UploadJob) {
    if (!window.confirm(t("upload.abandonConfirm", { name: uploadName(job) }))) return;
    job.controller.abort();
    try {
      if (!job.fileId) throw new UserFacingError(t("upload.abandonUnavailable"));
      const version = job.transfer?.version ?? job.existing?.uploadVersion;
      await abandonPending({
        id: job.fileId,
        uploadKind: job.transfer ? "multipart" : job.existing?.uploadKind ?? "legacy",
        ...(version ? { uploadVersion: version } : {}),
      });
      refresh();
    } catch (caught: unknown) {
      patchJob(job.id, { phase: "error", error: describeError(caught, language) });
    }
  }

  function retryJob(job: UploadJob) {
    // A retry enters the SAME bounded scheduler as fresh uploads: it waits
    // for a free slot instead of bypassing MAX_CONCURRENT_UPLOADS. The job's
    // pinned target folder and reserved file identity are preserved.
    patchJob(job.id, {
      phase: "queued",
      // A pending reservation already has an id before the reselected file is verified.
      mode: job.fileId && (!job.existing || job.originalVerified) ? "retry" : "upload",
      error: null,
      progress: job.transfer ? job.progress : 0,
      speedBytesPerSecond: null,
      etaSeconds: null,
      controller: new AbortController(),
    });
  }

  function dismissJob(id: string) {
    setJobs((current) => current.filter((job) => job.id !== id));
  }

  function abortUploads() {
    for (const job of jobs) job.controller.abort();
  }

  return { jobs, uploadPickerFallbackAvailable, setUploadPickerFallbackAvailable, sourceRecoveryFallbacks, recoveringSourceId,
    uploadInputRef, enqueueFile, chooseFreshFiles, chooseOriginalForPending, resumePendingSource,
    pauseJob, abandonJob, abandonPending, retryJob, dismissJob, abortUploads };
}
