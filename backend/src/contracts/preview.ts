const inlineBytes = new Map([
  ["application/pdf", 512 * 1024 * 1024],
  ["image/png", 128 * 1024 * 1024],
  ["image/jpeg", 128 * 1024 * 1024],
  ["image/gif", 128 * 1024 * 1024],
  ["image/webp", 128 * 1024 * 1024],
  ["text/plain", 16 * 1024 * 1024],
]);

type PreviewFile = { mediaType: string | null; sizeBytes: number };

export function previewError(file: PreviewFile): "invalid_state" | "preview_too_large" | null {
  const limit = inlineBytes.get(file.mediaType ?? "");
  if (limit === undefined || !Number.isFinite(file.sizeBytes) || file.sizeBytes < 0) return "invalid_state";
  return file.sizeBytes > limit ? "preview_too_large" : null;
}

export function canPreviewFile(file: PreviewFile): boolean {
  return previewError(file) === null;
}
