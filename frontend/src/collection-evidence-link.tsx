import { useMemo } from "react";
import { manuscriptSourceLocation, pdfPageLabel, type ManuscriptFootnoteSourceLink } from "../../backend/src/contracts/manuscripts.ts";
import { matchesImageCitation } from "../../backend/src/directory/collection-image.ts";
import type { EvidenceCardView, ProjectSourceView } from "./manuscript-api.ts";
import { BibliographySourceLink } from "./bibliography-source-link.tsx";
import { collectionImageUrl } from "./manuscript-project-citation.ts";

function imageLabel(zh: boolean) {
  return zh ? "在馆方打开本幅影像" : "Open this image at the library";
}

export function CollectionEvidenceLink({ evidence, source, zh, preview }: {
  evidence: EvidenceCardView; source: ProjectSourceView | undefined; zh: boolean; preview?: boolean;
}) {
  const note = evidence.analysisNote;
  const url = collectionImageUrl(evidence, source);
  return <>
    {note && (preview ? <p className="ms-mini-meta">{note.length > 120 ? note.slice(0, 120) + "…" : note}</p>
      : <div className="ms-evidence-note">
          <strong>{zh ? "研究笔记" : "Research note"}</strong>
          <p>{note}</p>
        </div>)}
    {url && <div className="ms-mini-actions">
      <BibliographySourceLink url={url} zh={zh} label={imageLabel(zh)} />
      <BibliographySourceLink url={source?.bibliography?.url} zh={zh} />
    </div>}
  </>;
}

function missingSourceText(link: ManuscriptFootnoteSourceLink, text: string, zh: boolean) {
  const parts: string[] = [];
  const contains = (value: string) => {
    const existing = [text, ...parts].join(" · ").replace(/\s+/gu, " ");
    const token = value.replace(/\s+/gu, " ");
    // A page or volume number may be part of a different number.
    const digit = /[\d〇零一二三四五六七八九十百千万]/u;
    let start = existing.indexOf(token);
    while (start >= 0) {
      const left = digit.test(token.charAt(0)) && digit.test(existing.charAt(start - 1));
      const right = digit.test(token.charAt(token.length - 1)) && digit.test(existing.charAt(start + token.length));
      if (!left && !right) return true;
      start = existing.indexOf(token, start + 1);
    }
    return false;
  };
  const label = link.citationLabel?.trim();
  const locator = link.locator?.trim();
  if (label && !contains(label)) parts.push(label);
  if (locator && !contains(locator)) parts.push(locator);
  const page = manuscriptSourceLocation(link.physicalPage, null, zh);
  // Notes written before 0.5.3 say "PDF 物理第 9 页" or "PDF physical page 9".
  const known = link.physicalPage ? [page, pdfPageLabel(link.physicalPage, !zh), `PDF 物理第 ${link.physicalPage} 页`, `PDF physical page ${link.physicalPage}`] : [];
  if (page && !known.some(contains)) parts.push(page);
  return parts.join(" · ");
}

export function useFootnoteSourceLink(projectId: string | undefined, sources: ProjectSourceView[] | undefined,
  evidence: EvidenceCardView[] | undefined, zh: boolean) {
  const bySource = useMemo(() => new Map(sources?.map(source => [source.id, source])), [sources]);
  const byCard = useMemo(() => new Map(evidence?.map(card => [card.id, card])), [evidence]);
  const externalLink = (link: ManuscriptFootnoteSourceLink) => {
    if (link.fileId || link.libraryId || link.sourceId) return null;
    const card = link.evidenceCardId ? byCard.get(link.evidenceCardId) : undefined;
    const sourceId = link.projectSourceId ?? (card?.collectionImage && card.projectSourceId);
    if (!sourceId) return null;
    const source = bySource.get(sourceId);
    if (source?.projectId !== projectId || source?.kind !== "fileless_bibliography" || source.sourceStatus !== "fileless") return null;
    if (!link.evidenceCardId) return <BibliographySourceLink url={source.bibliography?.url} zh={zh} className="no-print" />;
    if (!card || card.archivedAt || card.projectSourceId !== source.id || card.projectId !== projectId ||
      card.sourceStatus !== "fileless") return null;
    if (!card.collectionImage) return link.locator === card.locator && link.physicalPage === card.physicalPage
      ? <BibliographySourceLink url={source.bibliography?.url} zh={zh} className="no-print" /> : null;
    if (!matchesImageCitation(link, card.projectSourceId, card.locator)) return null;
    const url = collectionImageUrl(card, source);
    return url && <BibliographySourceLink url={url} zh={zh} label={imageLabel(zh)} className="no-print" />;
  };
  return (link: ManuscriptFootnoteSourceLink | null | undefined, noteText?: string, canJump = true) => {
    if (!link || (link.fileId && canJump)) return null;
    const extra = noteText === undefined ? "" : missingSourceText(canJump ? {...link,physicalPage:null} : link, noteText, zh);
    const external = externalLink(link);
    return extra ? <><small className="no-print" style={{overflowWrap:"anywhere",maxWidth:"50%"}}>{extra}</small> {external}</> : external;
  };
}
