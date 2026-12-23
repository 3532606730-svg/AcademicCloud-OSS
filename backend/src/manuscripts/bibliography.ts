import { manuscriptBlockRuns } from "@academiccloud/compute-contracts/manuscript-types";
import { manuscriptNoteText } from "../contracts/manuscripts.js";
import type { AuthenticatedAccount } from "../auth/auth-service.js";
import type { CanonicalMetadataService, MetadataDetail } from "../metadata/metadata-service.js";
import { metadataDetailToCsl } from "../citation/csl-mapping.js";
import { renderCitation } from "../citation/processor.js";
import type {
  FilelessBibliographyInput,
  ManuscriptBibliographyResponse,
  ManuscriptCitationStyle,
  ManuscriptDocumentV1,
  ManuscriptFootnoteRun,
  SourceFreshnessStatus,
} from "../contracts/manuscripts.js";
import { CITATION_STYLE_TO_CSL, filelessToCslItem } from "./validation.js";

export interface ResolvedHoldingInfo {
  readonly status: SourceFreshnessStatus;
  readonly detail: MetadataDetail | null;
  readonly displayTitle: string;
  readonly authors: readonly string[];
  readonly year: string | null;
  readonly currentSourceId: string | null;
  readonly legacyVersionId: string | null;
}

/** Stands in for the title of a holding nobody could name. */
export const UNAVAILABLE_SOURCE_TITLE = "(Unavailable source)";

export function resolveHoldingInfo(
  metadata: Pick<CanonicalMetadataService, "getHoldingSource">,
  actor: AuthenticatedAccount,
  libraryId: string | null,
  fileId: string | null,
  expectedSourceId: string | null,
): ResolvedHoldingInfo {
  if (!libraryId || !fileId) {
    return {
      status: "unavailable",
      detail: null,
      displayTitle: UNAVAILABLE_SOURCE_TITLE,
      authors: [],
      year: null,
      currentSourceId: null,
      legacyVersionId: null,
    };
  }
  try {
    const { detail, documentSourceId, legacyVersionId } = metadata.getHoldingSource(actor, libraryId, fileId);
    const status: SourceFreshnessStatus = !documentSourceId ? "unavailable"
      : expectedSourceId && expectedSourceId !== documentSourceId && expectedSourceId !== legacyVersionId ? "source_changed" : "current";
    return {
      status,
      detail,
      displayTitle: detail.holding.catalogueDisplayTitle || detail.displayTitle,
      authors:
        detail.holding.contributorLabels.length > 0
          ? detail.holding.contributorLabels
          : detail.holding.authorLabels,
      year: detail.holding.date,
      currentSourceId: documentSourceId,
      legacyVersionId,
    };
  } catch {
    return {
      status: "unavailable",
      detail: null,
      displayTitle: "(Source unavailable or access revoked)",
      authors: [],
      year: null,
      currentSourceId: null,
      legacyVersionId: null,
    };
  }
}

export function* blockFootnotes(block: ManuscriptDocumentV1["blocks"][number]): Iterable<ManuscriptFootnoteRun> {
  for (const node of manuscriptBlockRuns(block)) {
    if (node.type === "footnote" && !node.referenceTo) yield node;
  }
}

/** Approval numbers follow the original edition, separately for each series.
 * Legacy placement previews keep the original combined ordinal for receipt replay. */
export function* notePreviews(blocks:ManuscriptDocumentV1["blocks"], placements:ReadonlySet<unknown>, texts:ReadonlySet<unknown>) {
  if (!placements.size && !texts.size) return;
  const counts={footnote:0,endnote:0};
  let ordinal=0;
  for (const block of blocks) for (const note of blockFootnotes(block)) {
    ordinal++;
    const placement=note.placement ?? "footnote";
    const number=++counts[placement];
    if (!placements.has(note.id) && !texts.has(note.id)) continue;
    const position=texts.has(note.id) ? {number,placement} : {number:ordinal};
    yield {note, preview:{id:note.id,...position,excerpt:note.text.slice(0,120).toWellFormed()}};
  }
}

export function collectFootnotesFromDocument(doc: ManuscriptDocumentV1): ManuscriptFootnoteRun[] {
  const notes: ManuscriptFootnoteRun[] = [];
  for (const block of doc.blocks) {
    for (const note of blockFootnotes(block)) notes.push(note);
  }
  return notes;
}

export interface ProjectSourceLookupRow {
  readonly id: string;
  readonly kind: "library_holding" | "fileless_bibliography";
  readonly libraryId: string | null;
  readonly fileId: string | null;
  readonly sourceId: string | null;
  readonly legacySourceId?: string | null;
  readonly bibliography: FilelessBibliographyInput | null;
}

export function renderManuscriptBibliography(options: {
  style: ManuscriptCitationStyle;
  document: ManuscriptDocumentV1;
  projectSources: readonly ProjectSourceLookupRow[];
  resolveHolding(libraryId:string | null,fileId:string | null,sourceId:string | null): ResolvedHoldingInfo;
}): ManuscriptBibliographyResponse {
  const { style, document, projectSources, resolveHolding } = options;
  // A verified device holding can supply only its authorized catalogue fields.
  const holdingItem = (id: string, resolved: ResolvedHoldingInfo) => resolved.detail ? metadataDetailToCsl(resolved.detail).item :
    filelessToCslItem(id,{itemType:"document",title:resolved.displayTitle,authors:resolved.authors,year:resolved.year});
  const cslStyle = CITATION_STYLE_TO_CSL[style];
  const sourceById = new Map(projectSources.map((s) => [s.id, s]));

  const renderedFootnotes: Array<{
    readonly number: number;
    readonly id: string;
    readonly text: string;
    readonly renderedCitation: string | null;
    readonly sourceStatus: SourceFreshnessStatus | null;
  }> = [];

  const citedSourceIds = new Set<string>();
  const directSources = new Map<string, ProjectSourceLookupRow>();
  const footnotes = collectFootnotesFromDocument(document);

  footnotes.forEach((fn, idx) => {
    const link = fn.sourceLink ?? null;
    const src = link?.projectSourceId ? sourceById.get(link.projectSourceId) : undefined;
    let renderedCitation: string | null = null;
    let sourceStatus: SourceFreshnessStatus | null = null;

    if (link?.projectSourceId && (!src || (link.libraryId && link.libraryId!==src.libraryId) ||
        (link.fileId && link.fileId!==src.fileId))) {
      sourceStatus = "unavailable";
    } else if (src) {
      citedSourceIds.add(src.id);
      if (src.kind === "fileless_bibliography" && src.bibliography) {
        sourceStatus = "fileless";
        try {
          const item = filelessToCslItem(src.id, src.bibliography);
          renderedCitation = renderCitation(cslStyle, item, []).outputs.citation;
        } catch {
          renderedCitation = src.bibliography.title;
        }
      } else if (src.kind === "library_holding") {
        const expected = link?.sourceId && link.sourceId !== src.legacySourceId ? link.sourceId : src.sourceId;
        const resolved = resolveHolding(src.libraryId, src.fileId, src.sourceId);
        const matches = !expected || expected === resolved.currentSourceId || expected === resolved.legacyVersionId;
        sourceStatus = resolved.status === "current" && !matches ? "source_changed" : resolved.status;
        if (sourceStatus === "current") {
          try {
            renderedCitation = renderCitation(cslStyle, holdingItem(src.id,resolved), []).outputs.citation;
          } catch {
            renderedCitation = resolved.displayTitle;
          }
        }
      }
    } else if (link?.libraryId && link?.fileId) {
      const resolved = resolveHolding(link.libraryId, link.fileId, link.sourceId);
      sourceStatus = resolved.status;
      if (resolved.status === "current") {
        const existing = projectSources.find(row => row.libraryId === link.libraryId && row.fileId === link.fileId && row.sourceId === resolved.currentSourceId);
        if (existing) citedSourceIds.add(existing.id);
        else directSources.set(link.fileId, {id:link.fileId, kind:"library_holding", libraryId:link.libraryId,
          fileId:link.fileId, sourceId:resolved.currentSourceId, bibliography:null});
        try {
          renderedCitation = renderCitation(cslStyle, holdingItem(link.fileId,resolved), []).outputs.citation;
        } catch {
          renderedCitation = resolved.displayTitle;
        }
      }
    }

    if (renderedCitation && link && (link.physicalPage || link.locator?.trim()))
      renderedCitation = manuscriptNoteText(renderedCitation, link.physicalPage, link.locator, style !== "chicago");
    renderedFootnotes.push({
      number: idx + 1,
      id: fn.id,
      text: fn.text,
      renderedCitation,
      sourceStatus,
    });
  });

  // Include all cited project sources; if none cited yet, include all active project sources for bibliography preview
  const targetSources =
    citedSourceIds.size > 0 || directSources.size > 0
      ? [...projectSources.filter((s) => citedSourceIds.has(s.id)), ...directSources.values()]
      : projectSources;

  const bibliographyEntries: Array<{ sourceId: string; displayTitle: string; rendered: string }> = [];
  for (const src of targetSources) {
    if (src.kind === "fileless_bibliography" && src.bibliography) {
      try {
        const item = filelessToCslItem(src.id, src.bibliography);
        const rendered = renderCitation(cslStyle, item, []).outputs.bibliography;
        bibliographyEntries.push({ sourceId: src.id, displayTitle: src.bibliography.title, rendered });
      } catch {
        bibliographyEntries.push({
          sourceId: src.id,
          displayTitle: src.bibliography.title,
          rendered: [src.bibliography.authors.join(", "), src.bibliography.title, src.bibliography.year].filter(Boolean).join(". "),
        });
      }
    } else if (src.kind === "library_holding") {
      const resolved = resolveHolding(src.libraryId, src.fileId, src.sourceId);
      if (resolved.status === "current") {
        try {
          const rendered = renderCitation(cslStyle, holdingItem(src.id,resolved), []).outputs.bibliography;
          bibliographyEntries.push({ sourceId: src.id, displayTitle: resolved.displayTitle, rendered });
        } catch {
          bibliographyEntries.push({ sourceId: src.id, displayTitle: resolved.displayTitle, rendered: resolved.displayTitle });
        }
      } else {
        bibliographyEntries.push({ sourceId: src.id, displayTitle: resolved.displayTitle, rendered: resolved.displayTitle });
      }
    }
  }

  return {
    style,
    footnotes: renderedFootnotes,
    bibliographyEntries,
  };
}
