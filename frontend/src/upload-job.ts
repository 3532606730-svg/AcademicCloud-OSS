import type { FileEntry, MultipartTransfer } from "./api.ts";
import type { RecoverableFileHandle } from "./file-source-recovery.ts";

// Only the synchronous handoff from duplicate checking can supply a digest.
// Neither a reselected file with the same name nor another queue inherits it.
const checked = new WeakMap<object, { file: File; checksum: string }>();
export function enqueueChecked<T extends { file: File }>(entries: T[], digests: string[], enqueue: (items: T[]) => void) {
  entries.forEach((entry, i) => checked.set(entry, { file: entry.file, checksum: digests[i]! }));
  try { enqueue(entries); }
  finally { for (const entry of entries) checked.delete(entry); }
}
export function checkedUploadDigest(entry: { file: File }) {
  const result = checked.get(entry);
  checked.delete(entry);
  return result?.file === entry.file ? result.checksum : undefined;
}

export type UploadPhase = "queued" | "checksum" | "reserving" | "uploading" | "paused" | "resumable" | "completing" | "verifying" | "complete" | "error" | "abandoned";

export interface UploadJob {
  id: string;
  file: File;
  displayName?: string;
  existing: FileEntry | null;
  originalVerified?: boolean;
  fileId: string | null;
  /** Immutable destination folder pinned at enqueue time. Later navigation
   *  must never move a queued upload; renewal jobs keep the folder identity
   *  already reserved server-side. */
  targetFolderId: string | null;
  destination?: "research_inbox";
  /** "upload" = fresh upload; "retry" = recovery workflow for a reserved id. */
  mode: "upload" | "retry";
  phase: UploadPhase;
  progress: number;
  uploaded: boolean;
  transfer: MultipartTransfer | null;
  error: string | null;
  controller: AbortController;
  bytesUploaded: number;
  totalBytes: number;
  speedBytesPerSecond: number | null;
  etaSeconds: number | null;
  sourceHandle: RecoverableFileHandle | null;
}

export function uploadName(job: UploadJob): string {
  return job.displayName ?? job.existing?.displayName ?? job.file.name;
}
