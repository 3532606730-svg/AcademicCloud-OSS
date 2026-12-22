import { manuscriptSourceLocation } from "../../backend/src/contracts/manuscripts.ts";
import type { EvidenceCardView, ManuscriptBlockNode, ManuscriptFootnoteSourceLink } from "../../backend/src/contracts/manuscripts.ts";
import { makeBlockId } from "./manuscript-editor-utils.ts";
import type { ProjectDetailResponse } from "./manuscript-api.ts";

export function canCitePage(card: EvidenceCardView): boolean {
  return !card.archivedAt && card.evidenceKind === "primary_quote" && card.sourceStatus === "current" && !!card.fileId && !!card.sourceId &&
    Number.isSafeInteger(card.physicalPage) && (card.physicalPage ?? 0) > 0 && !!card.originalText.trim();
}

/** Resolve every reviewed card against one fresh project response before returning any text to the draft. */
export function currentEvidencePages(project: ProjectDetailResponse, selected: EvidenceCardView[], wholeGroup = false): EvidenceCardView[] {
  if (project.project.archivedAt || project.project.status === "archived" || !selected.length ||
      selected.length > 4) throw new Error("evidence_changed");
  if (new Set(selected.map(card => card.sourceId)).size !== selected.length) throw new Error("evidence_changed");
  if (wholeGroup) {
    const group = selected[0]?.comparisonId;
    if (!group || selected.length < 2 || selected.some(card => card.comparisonId !== group) ||
        project.evidence.filter(card => card.comparisonId === group).length !== selected.length) throw new Error("evidence_changed");
  }
  return selected.map(expected => {
    const current = project.evidence.find(card => card.id === expected.id);
    if (!current || !canCitePage(current) || current.archivedAt || current.projectId !== project.project.id ||
        expected.projectId !== project.project.id || current.revision !== expected.revision ||
        current.comparisonId !== expected.comparisonId || current.comparisonTextBasis !== expected.comparisonTextBasis ||
        current.projectSourceId !== expected.projectSourceId || current.libraryId !== expected.libraryId ||
        current.fileId !== expected.fileId || current.sourceId !== expected.sourceId || current.physicalPage !== expected.physicalPage ||
        current.locator !== expected.locator || current.originalText !== expected.originalText) throw new Error("evidence_changed");
    return current;
  });
}

export function citedEvidenceBlocks(project: ProjectDetailResponse, selected: EvidenceCardView[], citations: string[], zh: boolean, wholeGroup = false, origin = ""): ManuscriptBlockNode[] {
  if (selected.length !== citations.length) throw new Error("evidence_changed");
  return currentEvidencePages(project, selected, wholeGroup).map((current, index) => {
    const source = project.sources.find(item => item.id === current.projectSourceId);
    const title = current.sourceTitle?.trim() || source?.displayTitle || (current.libraryId === null
      ? (zh ? "私人 PDF" : "Private PDF") : (zh ? "馆藏原件" : "Library original"));
    const locator = current.locator ?? current.mappedLocator ?? null;
    const location = manuscriptSourceLocation(current.physicalPage, locator, zh);
    const basis = current.comparisonTextBasis === "ocr" ? "OCR" : origin;
    const text = [citations[index]?.trim() || title, location, basis].filter(Boolean).join(" · ");
    const sourceLink: ManuscriptFootnoteSourceLink = {
      projectSourceId:current.projectSourceId, evidenceCardId:current.id, libraryId:current.libraryId, fileId:current.fileId,
      sourceId:current.sourceId, physicalPage:current.physicalPage, locator, citationLabel:title,
    };
    return {type:"blockquote",id:makeBlockId("blk"),children:[{type:"text",text:current.originalText},
      {type:"footnote",id:makeBlockId("fn"),text,sourceLink}]};
  });
}
