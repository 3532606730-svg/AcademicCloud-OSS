import { ApiError, type AcademicCloudApi } from "./api.ts";
import {createContext} from "react";
import type { ManuscriptFootnoteRun } from "@academiccloud/compute-contracts/manuscript-types";

// A portal outside the app shell must also yield focus while its source is open.
export const WritingSourceOpen=createContext(false);

export type NoteSourceAction = (note:ManuscriptFootnoteRun) => {label:string; open:()=>void} | undefined;
export interface OpenSourcePageTarget {
  readonly returnToManuscript?: boolean;
  readonly resourceId: string;
  readonly sourceId: string;
  readonly artifactVersionId?: string;
  readonly physicalPage?: number;
  readonly sharedQuotation?: import("../../backend/src/contracts/shared-projects.ts").NamedQuotation;
}

export function writingSourcePage(sourceId?: string | null, page?: number | null) {
  return sourceId?.trim() && typeof page === "number" && Number.isSafeInteger(page) && page > 0 ? page : undefined;
}

export function writingSourceAction(sourceId: string | null, page: number | null, zh: boolean) {
  const bound = writingSourcePage(sourceId,page);
  return bound ? (zh ? `跳至原件第 ${bound} 页` : `Open PDF p. ${bound}`) : (zh ? "打开资料" : "Open resource");
}

export function writingSourceTarget(resourceId: string, sourceId: string | null, page: number | null): OpenSourcePageTarget {
  const bound = writingSourcePage(sourceId,page);
  return {resourceId,sourceId:sourceId?.trim() ?? "",...(bound && {physicalPage:bound})};
}

export async function writingSourceLocation(api: Pick<AcademicCloudApi,"workspace" | "getLibraryHoldingDetails">, target: OpenSourcePageTarget) {
  let sourceId = target.sourceId.trim();
  if (!sourceId) {
    if (target.sharedQuotation || target.artifactVersionId) throw new ApiError(409,"concurrent_change");
    return {resourceId:target.resourceId};
  }
  // Some historical footnotes stored an artifact version in the source field.
  if (!sourceId.startsWith("src_") && !target.sharedQuotation && api.workspace) {
    const {resource} = await api.workspace.resource(target.resourceId);
    if (resource.resourceId !== target.resourceId) throw new ApiError(409,"concurrent_change");
    if (sourceId !== resource.sourceId) {
      if (!resource.libraryId) throw new ApiError(409,"concurrent_change");
      const {holding} = await api.getLibraryHoldingDetails(resource.libraryId,target.resourceId);
      if (holding?.file.id !== target.resourceId || holding.versionId !== sourceId || holding.sourceId !== resource.sourceId) {
        throw new ApiError(409,"concurrent_change");
      }
      sourceId = resource.sourceId;
    }
  }
  const readerPage = writingSourcePage(sourceId,target.physicalPage);
  return {resourceId:target.resourceId,sourceId,...(target.artifactVersionId && {artifactVersionId:target.artifactVersionId}),
    ...(readerPage && {readerPage})};
}
