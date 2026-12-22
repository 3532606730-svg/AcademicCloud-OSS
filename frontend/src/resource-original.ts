import { ApiError, type AcademicCloudApi } from "./api.ts";
import type { WorkspaceResource } from "./workspace-api.ts";

export async function authorizeResourceOriginal(api: AcademicCloudApi, resource: WorkspaceResource) {
  const authorization = resource.libraryId
    ? await api.createLibraryDownload(resource.libraryId, resource.resourceId, "inline")
    : await api.createDownload(resource.resourceId, "inline");
  if (authorization.source?.resourceId !== resource.resourceId || authorization.source.sourceId !== resource.sourceId) {
    throw new ApiError(409, "concurrent_change");
  }
  return authorization;
}
