import { useRef } from "react";
import { uploadName, type UploadJob } from "./upload-job.ts";
import type { FileEntry } from "./api.ts";
import { useLanguage } from "./i18n-react.tsx";
import type { useUploadManager } from "./upload-manager.ts";

export function PendingUploadSource({ upload, file, active, resumeLabel, buttonClass }: {
  upload: ReturnType<typeof useUploadManager>;
  file: FileEntry;
  active?: boolean;
  resumeLabel: string;
  buttonClass?: string;
}) {
  const { t } = useLanguage();
  const input = useRef<HTMLInputElement>(null);
  const fallback = upload.sourceRecoveryFallbacks[file.id];
  const recovering = upload.recoveringSourceId === file.id;
  const chooseLabel = t("pending.chooseOriginalAria", { name: file.displayName });
  return <>
    {!active && (fallback
      ? <button className={buttonClass} type="button" aria-label={chooseLabel} onClick={() => void upload.chooseOriginalForPending(file, input.current)}>
          {t("pending.chooseOriginal")}
        </button>
      : <button className={buttonClass} type="button" disabled={recovering} onClick={() => void upload.resumePendingSource(file)}>
          {recovering ? t("pending.recoveringSource") : resumeLabel}
        </button>)}
    <input type="file" hidden aria-label={chooseLabel}
      ref={input}
      onChange={event => {
        const selected = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (selected) upload.enqueueFile(selected, file);
      }}
    />
  </>;
}

export function RetryUpload({ upload, job, compact = false }: {
  upload: ReturnType<typeof useUploadManager>;
  job: UploadJob;
  compact?: boolean;
}) {
  const { t, language } = useLanguage();
  const buttonClass = compact ? "" : "button button--small";
  const resumeLabel = compact ? (language === "zh-CN" ? "继续" : "Resume") : t("upload.continue");
  if (job.existing && upload.sourceRecoveryFallbacks[job.existing.id]) {
    return <PendingUploadSource upload={upload} file={job.existing} resumeLabel={resumeLabel} buttonClass={buttonClass} />;
  }
  return <button type="button" className={buttonClass}
    aria-label={compact ? undefined : t("upload.continueAria", { name: uploadName(job) })}
    onClick={() => upload.retryJob(job)}>{resumeLabel}</button>;
}
