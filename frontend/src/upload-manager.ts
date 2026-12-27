import { useEffect, useRef, useState } from "react";

import { ApiError, type AcademicCloudApi, type FileEntry, type MultipartTransfer } from "./api.ts";
import { DirectUploadError, type uploadDirectly, type uploadPartDirectly, type UploadProgressMetrics } from "./direct-upload.ts";
import { forgetSourceHandle, forgetStaleHandle, originalUploadName, recoverRememberedSource, rememberSourceHandle, prefersNativeFileInput, type RecoverableFileHandle } from "./file-source-recovery.ts";
import { describeError } from "./i18n.ts";
import { useLanguage } from "./i18n-react.tsx";
import type { calculateFileMd5 } from "./md5.ts";
import { isSameRecoveredFile } from "./recovery-identity.ts";
import { checkedUploadDigest, uploadName, type UploadJob } from "./upload-job.ts";
import { displayFileBytes, UploadProgressTracker } from "./upload-metrics.ts";
import { UserFacingError } from "./user-facing-error.ts";

interface UploadSelection {
  file: File;
  handle?: RecoverableFileHandle | null;
  displayName?: string;
}

const MAX_CONCURRENT_UPLOADS = 2;
const SMALL_FILE_BYTES = 2 * 1024 * 1024;
const BATCH_SLOTS = 12;

// Each 2 MiB of potential payload consumes a slot. Large files have a
// bounded three-part window, so at most two of those windows can overlap.
function payloadSlots(bytes: number): number {
  return Math.min(BATCH_SLOTS / MAX_CONCURRENT_UPLOADS, Math.ceil(bytes / SMALL_FILE_BYTES));
}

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

  // The scheduler owns the live queue. React receives immutable snapshots,
  // so XHR progress and slot turnover never wait for a large list to render.
  const [queue] = useState(() => ({
    items: new Map<string, UploadJob>(),
    checked: new Map<string, string>(),
    waiting: [] as string[], head: 0,
    running: new Map<string, Promise<void>>(),
    abandoning: new Set<string>(),
    stopping: new Map<string, Promise<void>>(),
    completed: new Map<string, number>(),
    publishTimer: 0, dismissTimer: 0, refreshTimer: 0, cooldownUntil: 0, reducedUntil: 0,
    notice: "", dirty: false, closed: false, scheduled: false,
  }));

  function publish(immediate = false) {
    if (queue.closed) return;
    if (!immediate && queue.items.size > 16) {
      if (!queue.publishTimer) queue.publishTimer = window.setTimeout(() => publish(true), 100);
      return;
    }
    window.clearTimeout(queue.publishTimer);
    queue.publishTimer = 0;
    setJobs(Array.from(queue.items.values()).reverse());
  }

  function scheduleDismiss() {
    if (queue.dismissTimer || queue.closed) return;
    const first = queue.completed.values().next();
    if (first.done) return;
    queue.dismissTimer = window.setTimeout(() => {
      queue.dismissTimer = 0;
      const now = Date.now();
      for (const [id, deadline] of queue.completed) {
        if (deadline > now) break;
        queue.completed.delete(id);
        if (queue.items.get(id)?.phase === "complete") queue.items.delete(id);
      }
      publish();
      scheduleDismiss();
    }, Math.max(0, first.value - Date.now()));
  }

  function flushRefresh() {
    window.clearTimeout(queue.refreshTimer);
    queue.refreshTimer = 0;
    if (queue.closed || !queue.dirty) return;
    queue.dirty = false;
    if (queue.notice) setNotice(queue.notice);
    queue.notice = "";
    refresh();
  }

  function patchJob(jobId: string, patch: Partial<UploadJob>) {
    const job = queue.items.get(jobId);
    if (!job || queue.closed) return;
    queue.items.set(jobId, { ...job, ...patch });
    if (queue.head < queue.waiting.length && (
      (job.phase === "checksum" && patch.phase === "reserving" && job.file.size > SMALL_FILE_BYTES) ||
      patch.phase === "completing" || (patch.phase === "verifying" && patch.uploaded)
    )) queueMicrotask(pump);
    if (patch.phase === "complete") {
      queue.completed.set(jobId, Date.now() + successDismissMs);
      scheduleDismiss();
      queue.dirty = true;
      queue.notice = t("upload.uploaded", { name: uploadName(job) });
      if (!queue.refreshTimer) queue.refreshTimer = window.setTimeout(flushRefresh, 1500);
    }
    publish();
  }

  useEffect(() => {
    queue.closed = false;
    return abortUploads;
  }, [queue]);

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

  async function delayForRetry(milliseconds: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new DOMException("The upload was paused.", "AbortError");
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        signal.removeEventListener("abort", cancel);
        resolve();
      }, milliseconds);
      const cancel = () => {
        window.clearTimeout(timer);
        reject(new DOMException("The upload was paused.", "AbortError"));
      };
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  // A 429 rejects a request before it runs. Share its cooldown across slots.
  // Never automatically replay a reservation after an ambiguous network error.
  async function request<T>(signal: AbortSignal, send: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      while (queue.cooldownUntil > Date.now()) {
        await delayForRetry(queue.cooldownUntil - Date.now(), signal);
      }
      try {
        return await send();
      } catch (error) {
        if (!((error instanceof ApiError || error instanceof DirectUploadError) && error.status === 429)) throw error;
        queue.reducedUntil = Date.now() + 60_000;
        queue.cooldownUntil = Math.max(queue.cooldownUntil, Date.now() + Math.min(30_000, 1000 * 2 ** attempt));
        if (attempt >= 6) throw error;
      }
    }
  }

  async function runMultipartWorkflow(
    job: UploadJob,
    file: File,
    initialTransfer: MultipartTransfer,
    controller: AbortController,
    fullChecksum?: string,
  ): Promise<void> {
    if (!api.getUploadStatus || !api.authorizeUploadPart || !api.resumeUpload || !api.completeMultipartUpload) {
      throw new UserFacingError(t("upload.unavailable"));
    }
    let transfer: MultipartTransfer;
    if (initialTransfer.state === "paused") {
      const resumed = await request(controller.signal, () => api.resumeUpload!(initialTransfer.file.id, initialTransfer.version));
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
        const contentMd5 = fullChecksum && transfer.totalParts === 1 && blob.size === file.size
          ? fullChecksum : await checksumFile(blob, { signal: controller.signal });
        let lastError: unknown;
        for (let attempt = 0; attempt < MAX_PART_RETRIES; attempt += 1) {
          try {
            const authorization = await request(controller.signal, () => api.authorizeUploadPart!(transfer.file.id, partNumber, {
              version: transfer.version,
              sizeBytes: blob.size,
              contentMd5,
            }));
            await request(controller.signal, () => directPartUpload(authorization, blob, {
              signal: controller.signal,
              onMetrics: ({ loaded }) => {
                inFlight.set(partNumber, loaded);
                reportProgress();
              },
            }));
            inFlight.delete(partNumber);
            completedBytes += blob.size;
            reportProgress();
            return;
          } catch (caught: unknown) {
            inFlight.delete(partNumber);
            lastError = caught;
            if (caught instanceof DOMException && caught.name === "AbortError") throw caught;
            if ((caught instanceof ApiError || caught instanceof DirectUploadError) && caught.status === 429) throw caught;
            if (attempt + 1 < MAX_PART_RETRIES) {
              await delayForRetry(250 * (2 ** attempt), controller.signal);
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
      const workers = Array.from(
        { length: Math.min(MAX_CONCURRENT_PARTS, Math.max(1, missing.length)) },
        () => worker(),
      );
      try {
        await Promise.all(workers);
      } catch (error) {
        controller.abort();
        await Promise.allSettled(workers);
        throw error;
      }
      controller.signal.throwIfAborted();
      // Completion already checks the provider's exact parts and byte count. For
      // a fresh single PUT, reconcile only on an ambiguous completion response.
      if (transfer.totalParts !== 1 || !fullChecksum || job.fileId || job.existing || initialTransfer.completedParts.length) {
        const reconciled = await request(controller.signal, () => api.getUploadStatus!(transfer.file.id));
        if (reconciled.kind === "complete") {
          patchJob(job.id, { phase: "complete", progress: 1, uploaded: true, bytesUploaded: file.size });
          await forgetSourceHandle(transfer.file.id);
          return;
        }
        if (reconciled.kind !== "multipart") throw new UserFacingError(t("upload.sameFileMismatch"));
        transfer = reconciled;
      }
      patchJob(job.id, { transfer, phase: "completing", progress: 0.98, bytesUploaded: file.size });
    }

    controller.signal.throwIfAborted();
    try {
      await request(controller.signal, () => api.completeMultipartUpload!(transfer.file.id, transfer.version));
    } catch (caught: unknown) {
      // The provider may have committed every byte while the final HTTP
      // response was lost. Reconcile once before surfacing a recoverable
      // error so the normal path never asks the user to "verify again".
      const recovered = await request(controller.signal, () => api.getUploadStatus!(transfer.file.id));
      if (recovered.kind !== "complete") throw caught;
    }
    patchJob(job.id, { phase: "complete", progress: 1, uploaded: true, bytesUploaded: file.size });
    if (job.fileId || job.sourceHandle || uploadName(job) !== file.name) {
      await forgetSourceHandle(transfer.file.id);
    }
  }

  async function runUploadWorkflow(job: UploadJob) {
    const controller = job.controller;

    try {
      if (job.mode === "retry" && job.fileId) {
        await runRetryWorkflow(job, controller);
        return;
      }

      const file = job.file;
      const existing = job.existing;
      patchJob(job.id, { phase: "checksum", progress: 0, speedBytesPerSecond: null, etaSeconds: null });
      const digest = queue.checked.get(job.id);
      queue.checked.delete(job.id);
      const checksum = digest ?? await checksumFile(file, {
        signal: controller.signal,
        onProgress: (fraction) => patchJob(job.id, { progress: fraction * 0.15 }),
      });
      controller.signal.throwIfAborted();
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
        const status = await request(controller.signal, () => api.getUploadStatus!(existing.id));
        if (status.kind === "complete") {
          patchJob(job.id, { phase: "complete", uploaded: true, progress: 1 });
          await forgetSourceHandle(existing.id);
          return;
        }
        if (status.kind !== "multipart") throw new UserFacingError(t("upload.sameFileMismatch"));
        await runMultipartWorkflow(job, file, status, controller, checksum);
        return;
      }

      patchJob(job.id, { phase: "reserving", progress: 0.15 });
      const reserved = existing
        ? { file: existing, upload: await request(controller.signal, () => api.renewUpload(existing.id)) }
        : await request(controller.signal, () => api.createUpload({
            // The destination is the folder pinned at enqueue time: later
            // navigation must never move queued uploads.
            folderId: job.targetFolderId,
            displayName: names.displayName,
            mediaType,
            sizeBytes: file.size,
            checksum: { algorithm: "md5", value: checksum },
            ...(job.destination ? { destination: job.destination } : {}),
          }));
      patchJob(job.id, { fileId: reserved.file.id, transfer: "transfer" in reserved ? reserved.transfer : null });
      if (!existing && !queue.closed) await rememberSourceHandle(reserved.file.id, job.sourceHandle, names);
      controller.signal.throwIfAborted();
      if ("transfer" in reserved) {
        await runMultipartWorkflow(job, file, reserved.transfer, controller, checksum);
        return;
      }
      patchJob(job.id, { fileId: reserved.file.id, phase: "uploading", totalBytes: file.size });
      await request(controller.signal, () => directUpload(reserved.upload, file, {
        signal: controller.signal,
        ...attachUploadMetrics(job.id, file.size),
      }));
      patchJob(job.id, { phase: "verifying", uploaded: true, progress: 0.92, speedBytesPerSecond: null, etaSeconds: null });
      await request(controller.signal, () => api.completeUpload(reserved.file.id));
      patchJob(job.id, { phase: "complete", progress: 1 });
      if (existing || job.sourceHandle || names.sourceName !== names.displayName) {
        await forgetSourceHandle(reserved.file.id);
      }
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
      if (job.transfer !== null || job.existing?.uploadKind === "multipart") {
        patchJob(job.id, { phase: "reserving" });
        if (!api.getUploadStatus) throw new UserFacingError(t("upload.unavailable"));
        const status = await request(controller.signal, () => api.getUploadStatus!(fileId));
        if (status.kind === "complete") {
          patchJob(job.id, { phase: "complete", uploaded: true, progress: 1 });
          await forgetSourceHandle(fileId);
          return;
        }
        if (status.kind !== "multipart") throw new UserFacingError(t("upload.sameFileMismatch"));
        await runMultipartWorkflow(job, job.file, status, controller);
        return;
      }
      patchJob(job.id, { phase: "verifying", progress: Math.max(job.progress, 0.92) });
      if (!job.uploaded) {
        // Verify-first: the stored copy may already be complete.
        try {
          await request(controller.signal, () => api.completeUpload(fileId));
          patchJob(job.id, { phase: "complete", uploaded: true, progress: 1 });
          await forgetSourceHandle(fileId);
          return;
        } catch (caught: unknown) {
          if (!(caught instanceof ApiError && caught.code === "upload_incomplete")) throw caught;
        }
        const authorization = await request(controller.signal, () => api.renewUpload(fileId));
        patchJob(job.id, { phase: "uploading", progress: 0.15, totalBytes: job.file.size });
        await request(controller.signal, () => directUpload(authorization, job.file, {
          signal: controller.signal,
          ...attachUploadMetrics(job.id, job.file.size),
        }));
        patchJob(job.id, { uploaded: true, phase: "verifying", progress: 0.92, speedBytesPerSecond: null, etaSeconds: null });
      }
      await request(controller.signal, () => api.completeUpload(fileId));
      patchJob(job.id, { phase: "complete", progress: 1 });
      await forgetSourceHandle(fileId);
    } catch (caught: unknown) {
      if (caught instanceof DOMException && caught.name === "AbortError") {
        patchJob(job.id, { phase: "paused" });
      } else {
        patchJob(job.id, { phase: "error", error: describeError(caught, language) });
      }
    }
  }

  function pump() {
    // A slow storage confirmation still counts toward the request cap, but
    // no longer occupies the bandwidth that the next file could use.
    const batch = queue.waiting.length - queue.head + queue.running.size > 4 && Date.now() >= queue.reducedUntil;
    const limit = batch ? BATCH_SLOTS : MAX_CONCURRENT_UPLOADS;
    let slots = BATCH_SLOTS, largeChecks = 0;
    for (const id of queue.running.keys()) {
      const job = queue.items.get(id);
      if (!job || job.phase === "completing" || (job.phase === "verifying" && job.uploaded)) continue;
      slots -= payloadSlots(job.file.size);
      if (job.phase === "checksum" && job.file.size > SMALL_FILE_BYTES) largeChecks++;
    }
    while (!queue.closed && queue.running.size < limit && queue.head < queue.waiting.length) {
      const next = queue.items.get(queue.waiting[queue.head]!);
      if (next?.phase === "queued") {
        const cost = payloadSlots(next.file.size);
        if (cost > slots || (cost > 1 && largeChecks >= MAX_CONCURRENT_UPLOADS)) break;
        slots -= cost;
        if (cost > 1 && next.mode === "upload") largeChecks++;
      }
      const id = queue.waiting[queue.head++]!;
      if (queue.head === queue.waiting.length || (queue.head >= 1024 && queue.head * 2 >= queue.waiting.length)) {
        queue.waiting = queue.waiting.slice(queue.head);
        queue.head = 0;
      }
      const job = queue.items.get(id);
      if (job?.phase !== "queued") continue;
      const running = runUploadWorkflow(job).finally(() => {
        queue.running.delete(id);
        pump();
        if (!queue.running.size) {
          publish(true);
          flushRefresh();
        }
      });
      queue.running.set(id, running);
    }
  }

  function enqueueFiles(entries: readonly UploadSelection[], targetFolderId?: string | null,
    destination?: "research_inbox") {
    if (queue.closed || !entries.length) return entries.map(() => undefined);
    const ids: (string | undefined)[] = [];
    let empty = false;
    for (const entry of entries) {
      const { file, handle, displayName } = entry;
      if (!file.size) { empty = true; ids.push(undefined); continue; }
      const id = addJob(file, undefined, targetFolderId, handle, destination, displayName);
      const digest = checkedUploadDigest(entry);
      if (id && digest) queue.checked.set(id, digest);
      ids.push(id);
    }
    setError(empty ? new UserFacingError(t("upload.emptyFile")) : null);
    pump();
    publish(true);
    return ids;
  }

  function enqueueFile(...args: Parameters<typeof addJob>) {
    if (queue.closed) return;
    const id = addJob(...args);
    if (id) {
      setError(null);
      if (!queue.scheduled) {
        queue.scheduled = true;
        queueMicrotask(() => {
          queue.scheduled = false;
          pump();
          publish(true);
        });
      }
    }
    return id;
  }

  function addJob(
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
    if (existing) {
      for (const item of queue.items.values()) {
        if (item.fileId !== existing.id) continue;
        if (queue.running.has(item.id) || queue.stopping.has(item.id) || queue.abandoning.has(item.id)) return;
        queue.items.delete(item.id);
      }
    }
    queue.items.set(job.id, job);
    queue.waiting.push(job.id);
    return job.id;
  }

  async function chooseFreshFiles(onSelection?: (entries: { file: File; handle: RecoverableFileHandle }[]) => Promise<void>) {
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
      let failed: unknown;
      const selected: { file: File; handle: RecoverableFileHandle }[] = [];
      for (let i = 0; i < handles.length && !queue.closed; i += 16) {
        const results = await Promise.allSettled(handles.slice(i, i + 16)
          .map(async handle => ({ file: await handle.getFile(), handle })));
        const entries: typeof selected = [];
        for (const result of results) {
          if (result.status === "fulfilled") entries.push(result.value);
          else failed = result.reason;
        }
        if (onSelection) selected.push(...entries);
        else enqueueFiles(entries);
      }
      if (!queue.closed && selected.length) await onSelection?.(selected);
      if (failed && !queue.closed) setError(failed);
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
    const sameSessionJob = Array.from(queue.items.values()).find((job) => job.fileId === file.id);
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
    const job = queue.items.get(jobId);
    if (!job || queue.abandoning.has(jobId) || queue.stopping.has(jobId) || job.phase === "complete") return;
    if (job.phase === "queued") {
      patchJob(jobId, { phase: "paused" });
      publish(true);
      return;
    }
    job.controller.abort();
    const stop = async () => {
      await queue.running.get(jobId);
      const latest = queue.items.get(jobId);
      if (!latest || queue.closed || latest.phase === "complete") return;
      if (latest.fileId && latest.transfer && api.pauseUpload) {
        const transfer = await api.pauseUpload(latest.fileId, latest.transfer.version);
        patchJob(jobId, { transfer, phase: "paused" });
      } else {
        patchJob(jobId, { phase: "paused" });
      }
    };
    queue.stopping.set(jobId, stop().catch(caught => {
      patchJob(jobId, { phase: "error", error: describeError(caught, language) });
    }).finally(() => {
      queue.stopping.delete(jobId);
      publish(true);
    }));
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
    for (const job of queue.items.values()) {
      if (job.fileId !== file.id) continue;
      job.controller.abort();
      queue.items.delete(job.id);
    }
    publish(true);
  }

  function cancelSelection(job: UploadJob) {
    const current = queue.items.get(job.id);
    if (!current || current.phase === "complete") return;
    if (current.fileId || queue.running.has(job.id)) return abandonJob(current);
    dismissJob(job.id);
  }

  async function abandonJob(job: UploadJob) {
    if (!window.confirm(t("upload.abandonConfirm", { name: uploadName(job) }))) return;
    const current = queue.items.get(job.id);
    if (!current || queue.abandoning.has(job.id) || current.phase === "complete") return;
    queue.abandoning.add(job.id);
    current.controller.abort();
    if (current.phase === "queued") patchJob(job.id, { phase: "abandoned" });
    try {
      await queue.running.get(job.id);
      await queue.stopping.get(job.id);
      const latest = queue.items.get(job.id);
      if (!latest || queue.closed || latest.phase === "complete") return;
      job = latest;
      if (!job.fileId) return dismissJob(job.id);
      const version = job.transfer?.version ?? job.existing?.uploadVersion;
      await abandonPending({
        id: job.fileId,
        uploadKind: job.transfer ? "multipart" : job.existing?.uploadKind ?? "legacy",
        ...(version ? { uploadVersion: version } : {}),
      });
      refresh();
    } catch (caught: unknown) {
      patchJob(job.id, { phase: "error", error: describeError(caught, language) });
    } finally {
      queue.abandoning.delete(job.id);
    }
  }

  function retryJob(job: UploadJob) {
    if (queue.abandoning.has(job.id)) return;
    const stopping = queue.stopping.get(job.id) ?? queue.running.get(job.id);
    if (stopping) {
      void stopping.then(() => retryJob(job));
      return;
    }
    const current = queue.items.get(job.id);
    if (!current || !["paused", "error", "resumable"].includes(current.phase)) return;
    job = current;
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
    queue.waiting.push(job.id);
    pump();
    publish(true);
  }

  function dismissJob(id: string) {
    if (queue.running.has(id) && !queue.abandoning.has(id)) return;
    queue.items.delete(id);
    queue.checked.delete(id);
    queue.completed.delete(id);
    publish(true);
  }

  function abortUploads() {
    queue.closed = true;
    window.clearTimeout(queue.publishTimer);
    window.clearTimeout(queue.dismissTimer);
    window.clearTimeout(queue.refreshTimer);
    queue.head = 0;
    queue.waiting.length = 0;
    for (const id of queue.running.keys()) queue.items.get(id)?.controller.abort();
    queue.items.clear();
    queue.checked.clear();
    queue.completed.clear();
  }

  return { jobs, uploadPickerFallbackAvailable, setUploadPickerFallbackAvailable, sourceRecoveryFallbacks, recoveringSourceId,
    uploadInputRef, enqueueFile, enqueueFiles, chooseFreshFiles, chooseOriginalForPending, resumePendingSource,
    pauseJob, cancelSelection, abandonJob, abandonPending, retryJob, dismissJob, abortUploads };
}
