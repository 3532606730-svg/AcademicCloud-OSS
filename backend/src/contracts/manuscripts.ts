/**
 * Browser-safe shared contracts for Q2 (Research-to-Publication: Research Projects,
 * Fileless Bibliography Sources, Evidence Cards, Structured Manuscripts, and OOXML
 * DOCX Import/Export). Zero runtime dependencies.
 */

export const RESEARCH_PROJECT_STATUSES = ["active", "drafting", "completed", "archived"] as const;
export type ResearchProjectStatus = (typeof RESEARCH_PROJECT_STATUSES)[number];

export const PROJECT_SOURCE_KINDS = ["library_holding", "fileless_bibliography"] as const;
export type ProjectSourceKind = (typeof PROJECT_SOURCE_KINDS)[number];

export const EVIDENCE_KINDS = ["primary_quote", "translation", "secondary_argument", "data_point", "note"] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export const MANUSCRIPT_TYPES = ["article", "chapter", "report", "abstract", "outline", "notes"] as const;
export type ManuscriptType = (typeof MANUSCRIPT_TYPES)[number];

export const MANUSCRIPT_CITATION_STYLES = ["chicago", "lishi_yanjiu", "wenshizhe", "gbt7714"] as const;
export type ManuscriptCitationStyle = (typeof MANUSCRIPT_CITATION_STYLES)[number];
export const CITATION_STYLE_TO_CSL = {
  chicago: "chicago-notes-bibliography",
  lishi_yanjiu: "lishi-yanjiu",
  wenshizhe: "wenshizhe",
  gbt7714: "gb-t-7714-2025",
} as const satisfies Record<ManuscriptCitationStyle, string>;

/** The saved PDF position and the scholar's edition locator are independent. */
/** The printed page where it is known, with the page of the file behind it: 第 159 页（PDF 第 179 页）. */
export function manuscriptSourceLocation(physicalPage: number | null, locator: string | null, zh: boolean): string {
  const pdf = physicalPage ? pdfPageLabel(physicalPage, zh) : "", printed = locator?.trim();
  return !printed ? pdf : pdf ? printed + (zh ? `（${pdf}）` : ` (${pdf})`) : printed;
}

export function pdfPageLabel(physicalPage: number, zh: boolean): string {
  return zh ? `PDF 第 ${physicalPage} 页` : `PDF p. ${physicalPage}`;
}

/** A source note as one sentence, for example 《书名》，第 159 页（PDF 第 179 页）。 The basis says what kind of text was quoted. */
export function manuscriptNoteText(citation: string, physicalPage: number | null, locator: string | null, zh: boolean, basis = ""): string {
  const work = citation.trim().replace(zh ? /[。．.]$/u : /(?<!\bet al)(?<!\b\p{Lu})\.$/u, "");
  const pdf = physicalPage ? pdfPageLabel(physicalPage, zh) : "", printed = locator?.trim() ?? "";
  const main = [work, printed || pdf].filter(Boolean).join(zh ? "，" : ", ");
  if (!main) return "";
  const extra = [printed && pdf, basis.trim()].filter(Boolean).join(zh ? "；" : "; ");
  return main + (extra && (zh ? `（${extra}）` : ` (${extra})`)) + (zh ? "。" : /\.$/u.test(main) && !extra ? "" : ".");
}

export type SourceFreshnessStatus = "current" | "source_changed" | "unavailable" | "fileless";

export {
  DEFAULT_MANUSCRIPT_PAGE_SETTINGS,
  type DocxImportFidelityReport, type ManuscriptBlockNode, type ManuscriptDocumentV1,
  type ManuscriptFootnoteRun, type ManuscriptFootnoteSourceLink, type ManuscriptInlineNode,
  type ManuscriptTableCell, type ManuscriptPageSettings, type ManuscriptTextAlign, type ManuscriptTextRun,
} from "@academiccloud/compute-contracts/manuscript-types";
import type { ManuscriptDocumentV1 } from "@academiccloud/compute-contracts/manuscript-types";

export interface FilelessBibliographyInput {
  readonly title: string;
  readonly authors: readonly string[];
  readonly year?: string | null;
  readonly containerTitle?: string | null;
  readonly publisher?: string | null;
  readonly volume?: string | null;
  readonly issue?: string | null;
  readonly pages?: string | null;
  readonly doi?: string | null;
  readonly isbn?: string | null;
  readonly url?: string | null;
  readonly itemType?: "book" | "article-journal" | "chapter" | "thesis" | "manuscript" | "classic" | "webpage" | "document";
}

export interface ResearchProjectSummary {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly researchQuestion: string;
  readonly status: ResearchProjectStatus;
  readonly revision: number;
  readonly sourceCount: number;
  readonly evidenceCount: number;
  readonly manuscriptCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
}

export interface ProjectSourceView {
  readonly id: string;
  readonly projectId: string;
  readonly kind: ProjectSourceKind;
  readonly libraryId: string | null;
  readonly fileId: string | null;
  readonly sourceId: string | null;
  readonly sourceStatus: SourceFreshnessStatus;
  readonly displayTitle: string;
  readonly authors: readonly string[];
  readonly year: string | null;
  readonly bibliography: FilelessBibliographyInput | null;
  readonly note: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type ComparisonTextBasis = "native_text" | "ocr";

export interface EvidenceCardView {
  readonly id: string;
  readonly collectionImage?: import("../directory/collection-image.js").CollectionImage;
  readonly comparisonId?: string;
  readonly sourceTitle?: string;
  readonly comparisonTextBasis?: ComparisonTextBasis;
  readonly projectId: string;
  readonly projectSourceId: string | null;
  readonly libraryId: string | null;
  readonly fileId: string | null;
  readonly sourceId: string | null;
  readonly sourceStatus: SourceFreshnessStatus;
  readonly physicalPage: number | null;
  readonly locator: string | null;
  /** Current private page rule, resolved at read time and never written back to the card. */
  readonly mappedLocator?: string;
  readonly evidenceKind: EvidenceKind;
  readonly originalText: string;
  readonly translationText: string;
  readonly analysisNote: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
}

export interface ManuscriptSummaryView {
  readonly id: string;
  readonly projectId: string;
  readonly projectTitle: string;
  readonly title: string;
  readonly manuscriptType: ManuscriptType;
  readonly citationStyle: ManuscriptCitationStyle;
  readonly wordCount: number;
  readonly footnoteCount: number;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
}

export interface AuthoredReview {
  readonly comments: readonly string[];
  readonly revisions: readonly string[];
}

export interface ManuscriptDetailView extends ManuscriptSummaryView {
  readonly authoredReview?: AuthoredReview;
  readonly content: ManuscriptDocumentV1;
}

export interface ManuscriptRevisionView {
  readonly id: string;
  readonly manuscriptId: string;
  readonly revision: number;
  readonly title: string;
  readonly wordCount: number;
  readonly footnoteCount: number;
  readonly changeSummary: string;
  readonly createdAt: string;
}

export interface ManuscriptExportReceiptView {
  readonly id: string;
  readonly manuscriptId: string;
  readonly manuscriptRevision: number;
  readonly format: "docx" | "html_print" | "csl_json";
  readonly engineVersion: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly filename: string;
  readonly createdAt: string;
}

export interface ManuscriptBibliographyResponse {
  readonly style: ManuscriptCitationStyle;
  readonly footnotes: ReadonlyArray<{
    readonly number: number;
    readonly id: string;
    readonly text: string;
    readonly renderedCitation: string | null;
    readonly sourceStatus: SourceFreshnessStatus | null;
  }>;
  readonly bibliographyEntries: ReadonlyArray<{
    readonly sourceId: string;
    readonly displayTitle: string;
    readonly rendered: string;
  }>;
}
