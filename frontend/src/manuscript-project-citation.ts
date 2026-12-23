import type { AcademicCloudApi } from "./api.ts";
import { CITATION_STYLE_TO_CSL, manuscriptNoteText, type ManuscriptCitationStyle, type ManuscriptFootnoteRun, type ManuscriptBlockNode } from "../../backend/src/contracts/manuscripts.ts";
import { matchesCollectionImage } from "../../backend/src/directory/collection-image.ts";
import type { EvidenceCardView, ProjectDetailResponse, ProjectSourceView } from "./manuscript-api.ts";
import { makeBlockId } from "./manuscript-editor-utils.ts";
import { canCitePage, citedEvidenceBlocks } from "./manuscript-evidence-insertion.ts";

export function collectionImageUrl(card: EvidenceCardView, source: ProjectSourceView | undefined) {
  const image = card.collectionImage;
  if (!image || card.archivedAt || card.sourceStatus !== "fileless" || card.physicalPage !== null ||
    source?.kind !== "fileless_bibliography" || source.sourceStatus !== "fileless" ||
    source.id !== card.projectSourceId || source.projectId !== card.projectId ||
    !matchesCollectionImage(image, source.bibliography?.url ?? null, card.locator)) return null;
  return image.imageUrl;
}

async function resolveCanonicalCitation(
  api: AcademicCloudApi | undefined,
  citationStyle: ManuscriptCitationStyle,
  libraryId: string | null,
  fileId: string | null,
  sourceId: string | null,
  fallbackText: string,
  fullNote = false,
): Promise<string> {
  if (!libraryId && !fileId && !sourceId) return fallbackText;
  if (!libraryId || !fileId || !sourceId) throw new Error("source_changed");
  if (!api?.generateLibraryCitation) throw new Error("citation_unavailable");
  const rendered = await api.generateLibraryCitation(libraryId, fileId, {
    style: CITATION_STYLE_TO_CSL[citationStyle], locators: [], sourceId,
  });
  const note = (fullNote && rendered.outputs.fullNote?.trim()) || rendered.outputs.citation.trim();
  if (!note) throw new Error("missing_citation");
  return note;
}

export type LibraryCitationRequest = { libraryId: string; fileId: string; sourceId: string | null } & (
  | { action: "link" | "cite"; page?: number }
  | { action: "quote"; page: number; quotation: string; origin: string; requestId: string }
);

type ProjectRequest =
  | { source: ProjectSourceView; page?: number | undefined; linkOnly?: boolean }
  | { cards: EvidenceCardView[]; wholeGroup?: boolean; footnoteOnly?: boolean; origin?: string };
export type CitationRequest = ProjectRequest | LibraryCitationRequest;

async function collectLibrarySource(api: AcademicCloudApi, projectId: string, input: LibraryCitationRequest,
  accountId: string | undefined, signal: AbortSignal): Promise<ProjectRequest> {
  const { libraryId, fileId, sourceId } = input;
  if (!api.manuscripts || signal.aborted) throw new Error("cancelled");
  if (input.action === "quote") {
    if (!sourceId || !input.quotation.trim() || !Number.isSafeInteger(input.page) || input.page < 1) throw new Error("invalid_selection");
    const expectedAccountId = accountId ?? (await api.getSession(signal)).id;
    if (signal.aborted) throw new Error("cancelled");
    // The reader capture transaction reuses the holding, verifies the edition and deduplicates retries.
    const card = await api.manuscripts.createEvidence(projectId, {
      libraryId, fileId, sourceId, physicalPage: input.page, evidenceKind: "primary_quote",
      originalText: input.quotation, analysisNote: input.origin,
      readerCapture: { expectedAccountId, requestId: input.requestId },
    }).catch(() => { throw new Error("capture_failed"); });
    if (!canCitePage(card) || card.libraryId !== libraryId || card.fileId !== fileId || card.sourceId !== sourceId ||
      card.physicalPage !== input.page || card.originalText !== input.quotation || card.analysisNote !== input.origin ||
      card.projectId !== projectId || !card.projectSourceId) throw new Error("source_changed");
    return { cards: [card], origin: input.origin };
  }
  const source = await api.manuscripts.addLibrarySource(projectId, { libraryId, fileId, ...(sourceId && { expectedSourceId: sourceId }) });
  if (source.projectId !== projectId || source.libraryId !== libraryId || source.fileId !== fileId || !source.sourceId ||
    (sourceId && sourceId !== source.sourceId) || source.sourceStatus !== "current") throw new Error("source_changed");
  return { source, page: input.page, linkOnly: input.action === "link" };
}

export type CitationInsertion = { note: ManuscriptFootnoteRun } | { blocks: ManuscriptBlockNode[] };

export async function prepareProjectCitation(api: AcademicCloudApi, projectId: string, style: ManuscriptCitationStyle,
  input: CitationRequest, zh: boolean, signal: AbortSignal, accountId?: string,
  updateProject?: (project: ProjectDetailResponse) => void): Promise<CitationInsertion | null> {
  const request = "action" in input ? await collectLibrarySource(api, projectId, input, accountId, signal) : input;
  if (signal.aborted) throw new Error("cancelled");
  const read = async () => {
    if (!api.manuscripts || signal.aborted) throw new Error("cancelled");
    const detail = await api.manuscripts.getProjectDetail(projectId, signal);
    if (signal.aborted || detail.project.id !== projectId || detail.project.archivedAt || detail.project.status === "archived") {
      throw new Error("project_changed");
    }
    if ("action" in input) updateProject?.(detail);
    return detail;
  };
  if ("source" in request) {
    const src = request.source;
    const fallback = [src.authors.join("、"), src.displayTitle, src.year].filter(Boolean).join("，");
    const physicalPage = request.page ?? null;
    const [citation, page] = await Promise.all([
      request.linkOnly ? "" : resolveCanonicalCitation(api, style, src.libraryId, src.fileId, src.sourceId, fallback),
      !request.linkOnly && physicalPage && src.libraryId && src.fileId && src.sourceId
        ? api.v1Workstation?.resolvePhysicalPage(src.libraryId, src.fileId, src.sourceId, physicalPage) : null,
    ]);
    const current = (await read()).sources.find(row => row.id === src.id);
    if (!current || current.projectId !== projectId || src.projectId !== projectId ||
      current.kind !== src.kind || current.sourceStatus !== src.sourceStatus || current.updatedAt !== src.updatedAt ||
      current.libraryId !== src.libraryId || current.fileId !== src.fileId || current.sourceId !== src.sourceId ||
      (current.kind === "library_holding" ? current.sourceStatus !== "current" : current.sourceStatus !== "fileless")) {
      throw new Error("source_changed");
    }
    if (request.linkOnly) return null;
    if (page && page.physicalPage !== physicalPage) throw new Error("source_changed");
    const locator = page?.mapped ? page.citationLabel : null;
    const text = physicalPage || locator ? manuscriptNoteText(citation, physicalPage, locator, zh) : citation;
    return { note: { type: "footnote", id: makeBlockId("fn"), text, sourceLink: {
      projectSourceId: src.id, evidenceCardId: null, libraryId: src.libraryId, fileId: src.fileId,
      sourceId: src.sourceId, physicalPage, locator, citationLabel: src.displayTitle,
    } } };
  }

  const { cards, wholeGroup, footnoteOnly } = request;
  const first = cards[0];
  if (!first || cards.length > 4 || (footnoteOnly && cards.length !== 1)) throw new Error("invalid_selection");
  // Resolve metadata first. Recheck the actual edition, access and card revision after the last network round trip.
  const plainEntry = cards.length === 1 && !wholeGroup && !canCitePage(first);
  const citations = plainEntry && !footnoteOnly ? [] : await Promise.all(cards.map(card => {
    // A personal PDF has no catalogue record. Its label comes only from the
    // freshly authorized evidence below, never the caller's cached title.
    if (card.libraryId === null && card.projectSourceId === null && canCitePage(card)) return "";
    return resolveCanonicalCitation(api, style, card.libraryId, card.fileId, card.sourceId, "", true);
  }));
  const project = await read();
  if (plainEntry) {
    const card = project.evidence.find(row => row.id === first.id);
    if (!card || card.archivedAt || card.projectId !== projectId || first.projectId !== projectId ||
      card.revision !== first.revision || card.projectSourceId !== first.projectSourceId ||
      card.fileId !== first.fileId || card.libraryId !== first.libraryId || card.sourceId !== first.sourceId ||
      card.physicalPage !== first.physicalPage || card.locator !== first.locator || card.evidenceKind !== first.evidenceKind ||
      card.sourceStatus !== first.sourceStatus || (card.sourceStatus === "current" && (!card.fileId || !card.sourceId)) ||
      (card.fileId && (card.sourceStatus !== "current" ||
        (card.evidenceKind === "primary_quote" && card.physicalPage))) ||
      card.originalText !== first.originalText || card.translationText !== first.translationText || card.analysisNote !== first.analysisNote) {
      throw new Error("evidence_changed");
    }
    const source = project.sources.find(row => row.id === card.projectSourceId);
    if (card.projectSourceId && !source) throw new Error("source_removed");
    const image = card.collectionImage;
    if (image?.imageUrl !== first.collectionImage?.imageUrl || (image && !collectionImageUrl(card, source))) {
      throw new Error("evidence_changed");
    }
    if (!footnoteOnly) {
      if (image) throw new Error("missing_quotation");
      const text = card.originalText || card.translationText || card.analysisNote;
      if (!text.trim()) throw new Error("empty_note");
      return { blocks: [{ type: "blockquote", id: makeBlockId("blk"), children: [{ type: "text", text }] }] };
    }
    const title = source?.displayTitle ?? card.sourceTitle ?? null;
    const excerpt = image ? "" : card.originalText || card.translationText || card.analysisNote;
    const fallback = [title, excerpt.slice(0, 40)].filter(Boolean).join("，");
    const locator = card.locator ?? card.mappedLocator ?? null;
    const text = card.physicalPage || locator ? manuscriptNoteText(citations[0] || fallback, card.physicalPage, locator, zh) : citations[0] || fallback;
    if (!text) throw new Error("missing_citation");
    return { note: { type: "footnote", id: makeBlockId("fn"), text, sourceLink: {
      projectSourceId: card.projectSourceId, evidenceCardId: card.id, libraryId: card.libraryId, fileId: card.fileId,
      sourceId: card.sourceId, physicalPage: card.physicalPage, locator, citationLabel: title,
    } } };
  }
  const blocks = citedEvidenceBlocks(project, cards, citations, zh, wholeGroup, request.origin);
  if (!footnoteOnly) return { blocks };
  const block = blocks[0];
  const note = block?.type === "blockquote" ? block.children.find(node => node.type === "footnote") : undefined;
  if (!note?.sourceLink) throw new Error("missing_evidence_footnote");
  return { note };
}
