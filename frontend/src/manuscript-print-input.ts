import { manuscriptBlockRuns } from "@academiccloud/compute-contracts/manuscript-types";
import type { AcademicCloudApi } from "./api.ts";
import type { DesktopExportReceipt, DesktopSaveManuscriptPdfInput } from "./desktop-host.ts";
import type { ManuscriptCitationStyle, ManuscriptDocumentV1 } from "./manuscript-api.ts";
import type { ManuscriptInlineNode } from "../../backend/src/contracts/manuscripts.ts";

export function pdfNoteLayoutNotice(doc: ManuscriptDocumentV1 | undefined, receipt: Pick<DesktopExportReceipt,"columnLayout" | "tocPagination" | "noteLayout" | "noteTableLayout" | "tableNotePagination" | "engine" | "footnoteCount">, zh: boolean) {
  const columns = receipt.columnLayout === "equalized" ? (zh
    ? " · 此 PDF 按等宽分栏。需要保留各栏宽度时，请用 Word 打开 DOCX 再导出 PDF。"
    : " · This PDF uses equal columns. Export the DOCX from Word to keep custom widths.")
    : receipt.columnLayout === "writer" ? (zh
      ? " · 请核对分栏处的栏宽、换行和分页，可能与 Word 不同。"
      : " · Check custom column widths and line and page breaks. They may differ from Word.") : "";
  const contents = columns + (receipt.tocPagination === "omitted" ? (zh
    ? " · 当前 PDF 未生成目录页码。可使用 Word 更新目录后导出。"
    : " · This PDF omits page numbers in the table of contents. Update the table in Word before exporting there.")
    : receipt.tocPagination === "unverified" ? (zh ? " · 目录页码未核实，请与正文核对。" : " · Check the table of contents against the actual pages.") : "");
  if (receipt.noteLayout === "collected") return contents + (zh ? " · 本次使用简化排版，注释集中在文末。" : " · Notes collected at the end in this simplified PDF.");
  if (receipt.engine !== "libreoffice_headless" || !receipt.footnoteCount) return contents;
  const pagination = contents + (receipt.tableNotePagination === "unverified" ? (zh
    ? " · 未能预先刷新分页，请核对表内注释及后续注号的跳转位置。"
    : " · Pagination could not be refreshed. Check links for notes in and after tables.") : "");
  if (receipt.noteTableLayout === "columnar") return pagination + (zh ? " · 注内表格按列排为可选择文本。" : " · Tables in notes printed as selectable text in columns.");
  if (receipt.noteTableLayout === "linear" || receipt.noteTableLayout === "mixed") return pagination + (zh
    ? " · 部分注内表格按单元格顺序排出。DOCX 保留表格结构。"
    : " · Some tables in notes print in cell order. The DOCX retains the table structure.");
  const tableInNote = (node: ManuscriptInlineNode) => node.type === "footnote" &&
    node.layout?.some(block => block.type === "table");
  const hasTable = doc?.blocks.some(block => manuscriptBlockRuns(block).some(tableInNote));
  if (!hasTable) return pagination;
  return pagination + (zh ? " · 请核对注内表格。LibreOffice 可能将各单元格逐行排出。" : " · Check tables in notes. LibreOffice may print their cells on separate lines.");
}

// Word 16 can discard an entire thread when rejecting a pending move.
export function movedCommentNotice(doc:ManuscriptDocumentV1, zh:boolean) {
  const review=doc.wordReview;
  if (!review?.comments.length) return "";
  const moves=review.revisions.filter(r=>r.kind==="move");
  if (!moves.length) return "";
  const affected=review.comments.some(c=>!c.parentId && !c.endAnchor && moves.some(({anchor:a})=>
    c.anchor.blockId===a.blockId && c.anchor.start>=a.start && c.anchor.end<=a.end));
  if (!affected) return "";
  return zh ? " 在 Word 中拒绝移动可能删除随文批注。建议在 AcademicCloud 中处理这处移动。" :
    " Rejecting a move in Word may delete comments on the moved text. Review the move in AcademicCloud to keep them.";
}

export function manuscriptSaveNotice(doc: ManuscriptDocumentV1, receipt: DesktopExportReceipt, zh: boolean) {
  const { format, outputFileName, pageCount, footnoteCount } = receipt;
  const notes = zh ? `${footnoteCount} 条注释` : `${footnoteCount} ${footnoteCount === 1 ? "note" : "notes"}`;
  if (format === "docx") return (zh ? `已保存 Word 文档：${outputFileName}（${notes}）` : `Saved Word document: ${outputFileName} (${notes})`) + movedCommentNotice(doc,zh);
  const pages = pageCount == null ? "" : zh ? `${pageCount} 页 · ` : `${pageCount} ${pageCount === 1 ? "page" : "pages"} · `;
  return (zh ? `已在本机保存 PDF：${outputFileName}（${pages}${notes}）` : `Saved PDF locally: ${outputFileName} (${pages}${notes})`)
    + pdfNoteLayoutNotice(doc, receipt, zh);
}

export async function manuscriptPrintInput(
  input: DesktopSaveManuscriptPdfInput & { manuscriptId: string; citationStyle: ManuscriptCitationStyle },
  api?: AcademicCloudApi["manuscripts"],
  bibliography: "allow-offline" | "require-current" = "allow-offline",
): Promise<DesktopSaveManuscriptPdfInput> {
  if (!api?.getBibliography) return input;
  try {
    const bib = await api.getBibliography(input.manuscriptId, input.citationStyle);
    if (bib.bibliographyEntries.length) return { ...input,
      bibliographyHeading: input.citationStyle === "chicago" ? "Bibliography" : "参考文献",
      bibliographyEntries: bib.bibliographyEntries.map(entry => entry.rendered) };
  } catch (error) {
    // Editors can still export an offline draft with its embedded citations.
    if (bibliography === "require-current") throw error;
  }
  return input;
}
