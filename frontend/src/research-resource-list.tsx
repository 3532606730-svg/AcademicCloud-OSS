import { isImeKey } from "./ime-key.ts";
import { useLayoutEffect, useRef, type KeyboardEvent } from "react";
import type { ReadingState, ReaderProgress, WorkspaceResource } from "./workspace-api.ts";
import { ResearchTitle } from "./research-title.tsx";
import type { Language } from "./i18n.ts";
import { translate } from "./i18n.ts";

export interface ResearchListRow { resourceId: string; resource?: WorkspaceResource | undefined; reading?: ReadingState | undefined; progress?: ReaderProgress | undefined }
const MEDIA_TYPE_LABELS: Record<string, string> = {
  "application/pdf": "PDF", "application/epub+zip": "EPUB", "application/msword": "DOC",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "DOCX",
  "text/plain": "TXT", "text/html": "HTML", "image/jpeg": "JPEG", "image/png": "PNG", "image/tiff": "TIFF", "application/zip": "ZIP",
};
/** Short format name for display; an unfamiliar media type is shown verbatim rather than guessed. */
export function mediaTypeLabel(mediaType: string | null | undefined): string | null {
  return mediaType ? MEDIA_TYPE_LABELS[mediaType.toLowerCase()] ?? mediaType : null;
}
export function researchCatalogueSummary(resource: WorkspaceResource | undefined, language: Language) {
  return {
    contributors: (resource?.contributorLabels?.length ? resource.contributorLabels : resource?.authorLabels ?? []).join("、"),
    date: resource?.date ?? "",
    materialType: resource?.materialClass ? translate(language, `materialClass.${resource.materialClass}`) : "",
  };
}

/** Selection inspects private state; opening is always a separate gesture. */
export function ResearchResourceList({ rows, activeId, language, onSelect, onOpen, focusId, onFocused }: {
  rows: ResearchListRow[]; activeId: string | null; language: Language;
  onSelect: (row: ResearchListRow) => boolean; onOpen: (row: ResearchListRow) => void;
  focusId?: string | null; onFocused?: () => void;
}) {
  const elements = useRef(new Map<string, HTMLTableRowElement>());
  const zh = language === "zh-CN";
  const tabStop = rows.some((row) => row.resourceId === activeId) ? activeId : rows[0]?.resourceId;
  const focus = (row: ResearchListRow) => {
    const element = elements.current.get(row.resourceId);
    element?.focus({ preventScroll: true });
    element?.scrollIntoView?.({ block: "nearest" });
  };
  useLayoutEffect(() => {
    if (!focusId) return;
    const element = elements.current.get(focusId);
    if (element) { element.focus({ preventScroll: true }); onFocused?.(); }
  }, [focusId, onFocused]);
  const keyDown = (event: KeyboardEvent<HTMLTableElement>) => {
    if (event.defaultPrevented || isImeKey(event.nativeEvent) || !rows.length) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("button,input,select,textarea")) return;
    const id = target?.closest<HTMLTableRowElement>("[data-resource-id]")?.dataset.resourceId ?? tabStop;
    const index = Math.max(0, rows.findIndex((row) => row.resourceId === id));
    const next = event.key === "ArrowDown" ? Math.min(rows.length - 1, index + 1) : event.key === "ArrowUp" ? Math.max(0, index - 1) : event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : null;
    if (next !== null) { event.preventDefault(); if (onSelect(rows[next]!)) focus(rows[next]!); }
    else if (event.key === "Enter") { event.preventDefault(); onOpen(rows[index]!); }
    else if (event.key === " ") { event.preventDefault(); onSelect(rows[index]!); }
  };
  return <table className="research-compact-list" aria-label={zh ? "研究资料" : "Research resources"} onKeyDown={keyDown}>
    <thead><tr><th className="research-list-title-cell">{zh ? "题名" : "Title"}</th><th className="research-list-authors">{zh ? "作者 / 责任者" : "Authors / contributors"}</th><th className="research-list-date">{zh ? "日期" : "Date"}</th><th className="research-list-type">{zh ? "资料类型" : "Material type"}</th><th className="research-list-reading">{zh ? "阅读状态" : "Reading status"}</th><th className="research-list-page">{zh ? "已知阅读位置" : "Known reading position"}</th></tr></thead>
    <tbody>{rows.map((row) => {
      const summary = researchCatalogueSummary(row.resource, language);
      const mongolian = /\p{Script=Mongolian}/u.test(`${row.resource?.title ?? ""}${summary.contributors}`);
      return <tr key={row.resourceId} className={mongolian ? "research-list-row--mongolian" : undefined} data-resource-id={row.resourceId} tabIndex={tabStop === row.resourceId ? 0 : -1} aria-selected={activeId === row.resourceId}
      ref={(element) => { if (element) elements.current.set(row.resourceId, element); else elements.current.delete(row.resourceId); }}
      onClick={(event) => { if (onSelect(row)) event.currentTarget.focus({ preventScroll: true }); }}
      onDoubleClick={() => onOpen(row)}>
      <td className="research-list-title-cell"><div className="research-list-title-content"><span className="research-resource-title" title={row.resource?.title}><ResearchTitle value={row.resource?.title ?? (zh ? "资料暂不可用" : "Resource unavailable")} workbench /></span>{summary.contributors && <span className="research-list-mobile-authors"><ResearchTitle value={summary.contributors} workbench /></span>}<small className="research-list-format">{mediaTypeLabel(row.resource?.mediaType) ?? "—"}<span className="research-list-mobile-facts">{[summary.date, summary.materialType].filter(Boolean).map((value) => ` · ${value}`).join("")}</span></small></div></td>
      <td className="research-list-authors" title={summary.contributors}>{summary.contributors ? <ResearchTitle value={summary.contributors} workbench /> : "—"}</td>
      <td className="research-list-date" title={summary.date}>{summary.date || "—"}</td><td className="research-list-type" title={summary.materialType}>{summary.materialType || "—"}</td>
      <td className="research-list-reading"><span>{row.reading?.status === "reading" ? (zh ? "在读" : "Reading") : row.reading?.status === "queued" ? (zh ? "待读" : "To read") : row.reading?.status === "finished" ? (zh ? "已读" : "Finished") : "—"}</span>{row.reading?.important && <span className="research-list-flag">{zh ? "重要" : "Important"}</span>}{row.reading?.toCite && <span className="research-list-flag">{zh ? "待引用" : "To cite"}</span>}</td>
      <td className="research-list-page">{row.progress ? (zh ? `PDF 第 ${row.progress.physicalPage} 页` : `PDF page ${row.progress.physicalPage}`) : "—"}</td>
    </tr>; })}</tbody>
  </table>;
}
