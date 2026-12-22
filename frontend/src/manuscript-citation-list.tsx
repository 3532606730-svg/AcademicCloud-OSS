import { collectionImageUrl } from "./manuscript-project-citation.ts";
import { useEffect, useState } from "react";
import type { AcademicCloudApi } from "./api.ts";
import type { EvidenceCardView, ProjectSourceView } from "./manuscript-api.ts";
import { CompareEvidencePages } from "./manuscript-evidence-comparison.tsx";
import { canCitePage } from "./manuscript-evidence-insertion.ts";
import { writingSourceAction, writingSourceTarget, type OpenSourcePageTarget } from "./writing-source-navigation.ts";
import { groupProjectEvidence } from "./manuscript-editor-utils.ts";
import { CollectionEvidenceLink } from "./collection-evidence-link.tsx";
import { BibliographySourceLink } from "./bibliography-source-link.tsx";

export interface ProjectCitationActions {
  onInsertSourceFootnote: (source: ProjectSourceView) => void;
  onInsertEvidenceQuote: (ev: EvidenceCardView) => void;
  onCiteEvidencePages?: ((cards: EvidenceCardView[], wholeGroup?: boolean) => void) | undefined;
  citingEvidence?: boolean | undefined;
  onInsertEvidenceFootnote: (ev: EvidenceCardView) => void;
  onOpenSourcePage?: ((target: OpenSourcePageTarget) => void) | undefined;
}

export function ManuscriptCitationList({
  tab, api, zh, sources, evidence, defaultLibraryId, projectId, manuscriptId,
  onInsertSourceFootnote, onInsertEvidenceQuote, onCiteEvidencePages, citingEvidence, onInsertEvidenceFootnote, onOpenSourcePage,
}: ProjectCitationActions & {
  tab: "sources" | "evidence";
  api: AcademicCloudApi;
  zh: boolean;
  sources: ProjectSourceView[];
  evidence: EvidenceCardView[];
  defaultLibraryId?: string | null;
  projectId: string | undefined;
  manuscriptId: string | undefined;
}) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const pairCandidates = onCiteEvidencePages && tab === "evidence"
    ? evidence.filter(card => !card.comparisonId && canCitePage(card)) : [];
  const canPair = new Set(pairCandidates.map(card => card.sourceId)).size > 1;
  const selectedCards = canPair ? selectedIds.map(id => pairCandidates.find(card => card.id === id))
    .filter((card): card is EvidenceCardView => !!card) : [];
  useEffect(() => setSelectedIds([]), [projectId, manuscriptId]);
  const byId = new Map(sources.map(source => [source.id, source]));
  return tab === "sources" ? (
    <div className="ms-card-list">
      {sources.length === 0 ? (
        <p className="ms-muted-note">
          {defaultLibraryId
            ? zh ? "可在「资料库」中搜索并引用文献。" : "Search and cite sources in the Library tab."
            : zh ? "当前研究项目尚未添加文献来源。返回项目页可关联资料库馆藏或录入无文件书目。" : "No sources in this project yet. Return to the project view to link Library holdings or add fileless bibliography entries."}
        </p>
      ) : (
        sources.map((src) => (
          <article key={src.id} className="ms-mini-card">
            <div className="ms-mini-card-head">
              <strong>{src.displayTitle}</strong>
              <span className={`ms-badge ms-badge--${src.sourceStatus}`}>
                {src.sourceStatus === "current"
                  ? zh ? "馆藏正常" : "Current"
                  : src.sourceStatus === "fileless"
                    ? zh ? "书目" : "Bibliography"
                    : src.sourceStatus === "source_changed"
                      ? zh ? "源文件已更新" : "Changed"
                      : zh ? "源不可用" : "Unavailable"}
              </span>
            </div>
            {(src.authors.length > 0 || src.year) && (
              <p className="ms-mini-meta">{[src.authors.join("、"), src.year].filter(Boolean).join(" · ")}</p>
            )}
            <div className="ms-mini-actions">
              <button
                type="button"
                className="button button--quiet ms-mini-btn"
                disabled={citingEvidence || !["current", "fileless"].includes(src.sourceStatus)}
                onClick={() => onInsertSourceFootnote(src)}
              >
                {zh ? "+ 插入为当前段脚注" : "+ Cite as footnote"}
              </button>
              {src.kind === "fileless_bibliography" && src.sourceStatus === "fileless" &&
                <BibliographySourceLink url={src.bibliography?.url} zh={zh} className="button button--quiet ms-mini-btn" />}
              {onOpenSourcePage && src.fileId && src.sourceStatus !== "unavailable" && (
                <button
                  type="button"
                  className="button button--quiet ms-mini-btn"
                  onClick={() => onOpenSourcePage({ resourceId: src.fileId!, sourceId: src.sourceId ?? "" })}
                >
                  {zh ? "打开原件" : "Open PDF"}
                </button>
              )}
            </div>
          </article>
        ))
      )}
    </div>
  ) : (
    <div className="ms-card-list">
      {api.manuscripts && selectedCards.length === 2 && <CompareEvidencePages api={api.manuscripts} cards={selectedCards} zh={zh}/>}
      {onCiteEvidencePages && selectedCards.length > 0 && <button type="button" className="button"
        disabled={citingEvidence || selectedCards.length < 2} onClick={() => onCiteEvidencePages(selectedCards)}>
        {zh ? `插入所选原引与出处（${selectedCards.length}/2）` : `Insert selected quotations with sources (${selectedCards.length}/2)`}</button>}
      {evidence.length === 0 ? (
        <p className="ms-muted-note">
          {zh ? "尚无摘录。可在阅读器选中文字，保存到这个课题。" : "Select text in the reader and save it to this project to cite it here."}
        </p>
      ) : (
        groupProjectEvidence(evidence).map(({ comparisonId, cards }) => (
          <div key={comparisonId ?? cards[0]?.id} className={comparisonId ? "ms-evidence-comparison" : undefined}>
            {comparisonId && <h4>{zh ? "版本对勘" : "Version comparison"}</h4>}
            {comparisonId && api.manuscripts && cards.every(canCitePage) && <CompareEvidencePages api={api.manuscripts} cards={cards} zh={zh} wholeGroup/>}
            {comparisonId && onCiteEvidencePages && cards.length > 1 && <button type="button" className="button button--small"
              disabled={citingEvidence || !cards.every(canCitePage)} onClick={() => onCiteEvidencePages(cards, true)}>
              {zh ? "插入本组原引与出处" : "Insert quotations with sources"}</button>}
            {cards.map(ev => {
              const source = byId.get(ev.projectSourceId ?? "");
              const title = ev.sourceTitle || source?.displayTitle;
              const image = ev.collectionImage;
              const pageQuote = ev.evidenceKind === "primary_quote" && !!ev.physicalPage;
              const unavailable = image ? !collectionImageUrl(ev, source)
                : !!ev.fileId && (ev.sourceStatus !== "current" || (pageQuote && !canCitePage(ev)));
              return <article key={ev.id} className="ms-mini-card">
                {canPair && !comparisonId && canCitePage(ev) && <label className="ms-pair-quote"><input type="checkbox"
                  aria-label={zh ? `选作双版本引文，PDF 第 ${ev.physicalPage} 页` : `Select for paired quotation, PDF page ${ev.physicalPage}`}
                  checked={selectedIds.includes(ev.id)}
                  disabled={!!citingEvidence || (!selectedIds.includes(ev.id) && (selectedCards.length >= 2 || selectedCards.some(card => card.sourceId === ev.sourceId)))}
                  onChange={event => setSelectedIds(event.target.checked ? [...selectedCards.map(card => card.id), ev.id] : selectedIds.filter(id => id !== ev.id))}/>
                  {zh ? "选作双版本引文" : "Select for paired quotation"}</label>}
                <div className="ms-mini-card-head">
                  <span className="ms-badge">{ev.locator || ev.mappedLocator || (ev.physicalPage ? `PDF ${ev.physicalPage}` : zh ? "证据" : "Evidence")}</span>
                  {ev.comparisonTextBasis === "ocr" && <span className="ms-badge">{zh ? "OCR 文本" : "OCR text"}</span>}
                  {ev.sourceStatus === "source_changed" || ev.sourceStatus === "unavailable" ? (
                    <span className={`ms-badge ms-badge--${ev.sourceStatus}`}>
                      {ev.sourceStatus === "source_changed" ? (zh ? "版本已变" : "Changed") : (zh ? "不可用" : "Unavailable")}
                    </span>
                  ) : null}
                </div>
                {title && <p className="ms-mini-meta">{title}</p>}
                {ev.originalText && <p className="ms-mini-quote">“{ev.originalText.slice(0, 140)}{ev.originalText.length > 140 ? "…" : ""}”</p>}
                <CollectionEvidenceLink evidence={ev} source={source} zh={zh} preview />
                <div className="ms-mini-actions">
                  {!image && <button type="button" className="button button--quiet ms-mini-btn" disabled={citingEvidence || unavailable} onClick={() =>
                    onCiteEvidencePages && canCitePage(ev) ? onCiteEvidencePages([ev]) : onInsertEvidenceQuote(ev)}>
                    {onCiteEvidencePages && canCitePage(ev) ? (zh ? "插入原引与出处" : "Insert quotation with source") : (zh ? "+ 插入引文" : "+ Insert quote")}
                  </button>}
                  <button type="button" className="button button--quiet ms-mini-btn" disabled={citingEvidence || unavailable} onClick={() => onInsertEvidenceFootnote(ev)}>
                    {zh ? "+ 插入脚注" : "+ Cite"}
                  </button>
                  {onOpenSourcePage && ev.fileId && ev.sourceStatus !== "unavailable" && (!comparisonId || ev.sourceStatus === "current") && (
                    <button
                      type="button"
                      className="button button--quiet ms-mini-btn"
                      onClick={() =>
                        onOpenSourcePage(writingSourceTarget(ev.fileId!,ev.sourceId,ev.physicalPage))
                      }
                    >
                      {writingSourceAction(ev.sourceId,ev.physicalPage,zh)}
                    </button>
                  )}
                </div>
              </article>;
            })}
          </div>
        ))
      )}
    </div>
  );
}
