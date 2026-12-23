import type { DesktopOcrAnalysis, DesktopOcrStrategy } from "@academiccloud/compute-contracts";
import type { DesktopLocalBookCoverage } from "./desktop-host.ts";
import { ocrServiceMessage } from "./ocr-service-text.ts";

export function readerOcrProgress(book: DesktopLocalBookCoverage | null | undefined, strategy: DesktopOcrStrategy) {
  const saved = book?.readerBookStrategy;
  const resumed = saved?.scope === strategy.scope && saved.language === strategy.language && saved.layout === strategy.layout &&
    saved.direction === strategy.direction && saved.engine === strategy.engine;
  if (!book || book.nativeScanPending || book.layoutReviewPending || book.processedPages !== book.pageCount) return { resumed };
  if (resumed && book.remainingPages !== undefined) return { resumed, remaining: book.remainingPages };
  return { resumed, remaining: strategy.scope === "missing" ? remainingOcrPages(book, strategy.language) : undefined };
}

export function ocrReviewMessage(analysis: DesktopOcrAnalysis, zh: boolean) {
  if (analysis.reasons.includes("engine_failed")) return zh ? "部分识别工具未能完成，请对照原页核对。" : "Some OCR tools failed. Check the result against the original.";
  if (analysis.reasons.includes("cell_count_mismatch")) return zh ? "录文字数与竖列格数不一致，请核对缺字或多字。" : "The reading does not match the column’s cell count. Check for missing or extra characters.";
  if (analysis.reasons.includes("layout_uncertain")) return zh ? "排版或阅读顺序存疑，请对照原页核对。" : "Check the layout and reading order against the original.";
  if (analysis.reasons.includes("conflicting_readings")) return zh ? "同一区域有多种识别结果，请对照原页核对。" : "Readings disagree. Check the text against the original.";
  if (analysis.reasons.includes("uncovered_ink")) return zh ? "部分图像没有对应录文，可框选缺漏处补识别。" : "Some marks have no matching text. Select missing areas for OCR.";
  if (analysis.reasons.every(reason => reason === "language_uncertain") && analysis.reasons.length) return zh ? "部分区域语种未定，录文可继续使用。" : "Some regions have an uncertain language. The text is still available.";
  return zh ? "识别结果存疑，请对照原页校订。" : "This reading is uncertain. Check it against the original.";
}

export function remainingOcrPages(book: DesktopLocalBookCoverage, language: string) {
  const recognized = book.recognizedMissingPages ?? book.ocrTextPages ?? 0;
  const empty = book.ocrEmptyPagesByLanguage?.[language] ?? 0;
  return Math.max(0, book.missingTextPagesCount - recognized - empty);
}

export function ocrRecoveryMessage(code: string | null, zh: boolean) {
  const online = code !== "invalid_input" && ocrServiceMessage(code, zh);
  if (online) return online;
  switch (code) {
    case "aborted":
    case null:
      return zh ? "下次会从未处理的页面继续。" : "Resume to process the remaining pages.";
    case "busy":
      return zh ? "本机正在处理其他文献，请稍后继续。" : "Another document is being processed. Resume shortly.";
    case "language_unavailable":
      return zh ? "所选语言不可用，请切换识别语言或在 Windows 中安装该语言。" : "Choose another OCR language or install the selected language in Windows.";
    case "engine_unavailable":
      return zh ? "这台电脑还没有可用的识别语言。可以在 Windows 设置里安装语言包，或添加在线识别服务。" : "This computer has no recognition language yet. Install a language pack in Windows, or add an online service.";
    case "session_changed":
      return zh ? "登录状态已变化，请重新登录后继续。" : "Your session changed. Sign in again to continue.";
    case "original_not_cached":
    case "source_unavailable":
      return zh ? "无法读取原件，请联网重新打开文献后继续。" : "The original is unavailable. Reopen it online before resuming.";
    case "text_store_full":
    case "storage_unavailable":
      return zh ? "文字未能保存到本机。请检查磁盘空间和写入权限后重试。" : "Text was not saved. Check free disk space and write permissions, then retry.";
    case "limit_exceeded":
      return zh ? "本次处理已达上限，请缩小范围后继续。" : "This request reached its limit. Try a smaller selection.";
    default:
      return zh ? "部分页面未处理完，继续识别时会跳过已保存的结果。" : "Some pages are unfinished. Resume to process only the remaining pages.";
  }
}
