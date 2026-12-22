import type { FileEntry } from "./api.ts";

export type DrivePreviewFile = Pick<FileEntry, "id" | "displayName" | "sizeBytes"> & { mediaType: string | null; version?: string };
export type DrivePreviewKind = "pdf" | "image" | "text" | "docx" | "legacy-word" | "unsupported";

export function drivePreviewKind(file: Pick<DrivePreviewFile, "displayName" | "mediaType">): DrivePreviewKind {
  const mediaType = file.mediaType?.toLowerCase().split(";")[0]?.trim();
  if (mediaType === "application/pdf") return "pdf";
  if (["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mediaType ?? "")) return "image";
  if (mediaType === "text/plain") return "text";
  if (mediaType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" || /\.docx$/i.test(file.displayName)) return "docx";
  if (mediaType === "application/msword" || /\.doc$/i.test(file.displayName)) return "legacy-word";
  return "unsupported";
}

export function isDrivePreviewable(file: Pick<DrivePreviewFile, "displayName" | "mediaType">): boolean {
  return drivePreviewKind(file) !== "unsupported";
}
