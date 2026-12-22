/**
 * CONTRACT-CORE01: Shared browser-safe transfer, folder, and file lifecycle state enums.
 *
 * Pure zero-dependency TypeScript — contains no Node.js runtime imports.
 */
export const FOLDER_STATES = ["active", "deleted"] as const;
export type FolderState = (typeof FOLDER_STATES)[number];

export const STORED_FILE_STATES = [
  "pending_upload",
  "active",
  "deleted",
  "purging",
  "purged",
] as const;
export type StoredFileState = (typeof STORED_FILE_STATES)[number];

export const PUBLIC_MULTIPART_UPLOAD_STATES = [
  "uploading",
  "paused",
  "completing",
] as const;
export type PublicMultipartUploadState = (typeof PUBLIC_MULTIPART_UPLOAD_STATES)[number];

export const MULTIPART_UPLOAD_STATES = [
  ...PUBLIC_MULTIPART_UPLOAD_STATES,
  "abandoning",
] as const;
export type MultipartUploadState = (typeof MULTIPART_UPLOAD_STATES)[number];
