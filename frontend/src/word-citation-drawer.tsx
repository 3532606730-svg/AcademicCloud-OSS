import { useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { Selection } from "@tiptap/pm/state";
import type { AcademicCloudApi } from "./api.ts";
import type { ManuscriptCitationStyle, ManuscriptDocumentV1, ProjectDetailResponse } from "./manuscript-api.ts";
import { ManuscriptLibrarySearch } from "./manuscript-library-search.tsx";
import { ManuscriptCitationList } from "./manuscript-citation-list.tsx";
import { prepareProjectCitation, type CitationRequest, type CitationInsertion } from "./manuscript-project-citation.ts";
import { manuscriptToTiptapJson, scholarlyFootnoteAttrs } from "./tiptap-manuscript-bridge.ts";
import type { OpenSourcePageTarget } from "./writing-source-navigation.ts";

export interface WordCitationContext {
  api: AcademicCloudApi;
  accountId: string | undefined;
  project: ProjectDetailResponse;
  defaultLibraryId: string | null;
  updateProject: (project: ProjectDetailResponse) => void;
  reloadProject: (id: string) => Promise<void>;
  style: ManuscriptCitationStyle;
}

/** Insert the complete citation in one undo step. A text selection is never overwritten. */
export function insertCitation(editor: Editor, doc: ManuscriptDocumentV1, result: CitationInsertion) {
  const { state, view, schema } = editor;
  const { $to } = state.selection;
  const tr = closeHistory(state.tr);
  if ("note" in result) {
    if (!$to.parent.inlineContent) throw new Error("invalid_anchor");
    tr.insert($to.pos, schema.node("scholarlyFootnote", scholarlyFootnoteAttrs(result.note, "?")));
    tr.setSelection(Selection.near(tr.doc.resolve($to.pos + 1)));
  } else {
    const nodes = manuscriptToTiptapJson({ ...doc, blocks: result.blocks }).content!.map(node => schema.nodeFromJSON(node));
    const position = $to.depth ? $to.after(1) : $to.pos;
    const empty = $to.depth === 1 && $to.parent.type.name === "paragraph" && !$to.parent.content.size;
    tr.replaceWith(empty ? $to.before(1) : position, position, nodes);
    tr.setSelection(Selection.near(tr.doc.resolve(tr.mapping.map(position)), -1));
  }
  if (!tr.docChanged) throw new Error("invalid_anchor");
  view.dispatch(tr.scrollIntoView());
  view.focus();
}

export function WordCitationDrawer({ api, accountId, project, defaultLibraryId, updateProject, reloadProject,
  manuscriptId, style, editor, doc, zh, onClose, onResearchTable, onOpenSourcePage }:
  WordCitationContext & {
    manuscriptId: string;
    editor: Editor;
    doc: ManuscriptDocumentV1;
    zh: boolean;
    onClose: () => void;
    onResearchTable?: () => void;
    onOpenSourcePage?: ((target: OpenSourcePageTarget) => void) | undefined;
  }) {
  const t = (cn: string, en: string) => zh ? cn : en;
  const projectId = project.project.id;
  const [tab, setTab] = useState<"sources" | "evidence" | "library">(() =>
    project.evidence.length ? "evidence" : project.sources.length || !defaultLibraryId ? "sources" : "library");
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const [linked, setLinked] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    setPending(false);
    setError(undefined);
    return () => { active.current?.abort(); active.current = null; };
  }, [api.manuscripts, projectId, manuscriptId, style]);

  async function cite(request: CitationRequest) {
    if (active.current || editor.isDestroyed) return;
    const controller = new AbortController();
    active.current = controller;
    setLinked(false);
    const before = editor.state;
    setPending(true);
    setError(undefined);
    try {
      const result = await prepareProjectCitation(api, projectId, style, request, zh, controller.signal, accountId, updateProject);
      if (controller.signal.aborted || editor.isDestroyed) return;
      if (!result) { setLinked(true); return; }
      if (editor.state.doc !== before.doc || !editor.state.selection.eq(before.selection) || editor.view.composing) {
        setError("moved");
        return;
      }
      insertCitation(editor, doc, result);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error && cause.message === "capture_failed" ? "capture" : "changed");
    } finally {
      if (active.current === controller) { active.current = null; setPending(false); }
    }
  }

  return <aside className="tt-review-drawer tt-citations" aria-label={t("引用资料", "Cite sources")}>
    <header><strong>{t("引用资料", "Cite sources")}</strong>
      <button type="button" className="tt-btn" onClick={onClose}>{t("关闭", "Close")}</button>
    </header>
    {error && <div role="alert">
      {error === "moved" ? t("插入位置已变，请在当前光标处重新插入。", "The cursor moved. Insert again at the new position.")
        : error === "capture" ? t("证据保存失败，请重试。", "Could not save the excerpt. Try again.")
        : t("未能核实原文或出处，文稿未改动。", "Could not verify the source. The draft is unchanged.")}
      {error === "changed" && <button type="button" className="tt-btn" onClick={() => { setError(undefined); void reloadProject(projectId); }}>
        {t("重新读取", "Reload")}</button>}
    </div>}
    {pending && <span role="status">{t("正在核对出处…", "Checking sources…")}</span>}
    {linked && <span role="status">{t("已加入课题。", "Added to project.")}</span>}
    <div className="tt-source-switch">
      <button type="button" className="tt-btn" aria-pressed={tab === "evidence"} onClick={() => setTab("evidence")}>
        {t("摘录与笔记", "Excerpts and notes")} ({project.evidence.length})</button>
      <button type="button" className="tt-btn" aria-pressed={tab === "sources"} onClick={() => setTab("sources")}>
        {t("文献", "Sources")} ({project.sources.length})</button>
      {defaultLibraryId && <button type="button" className="tt-btn" aria-pressed={tab === "library"} onClick={() => setTab("library")}>
        {t("资料库", "Library")}</button>}
    </div>
    {tab === "evidence" && onResearchTable && project.evidence.length > 0 &&
      <button type="button" className="tt-btn" disabled={pending} onClick={onResearchTable}>{t("证据制表","Tabulate evidence")}</button>}
    {tab === "library" ? defaultLibraryId && <ManuscriptLibrarySearch api={api} libraryId={defaultLibraryId} zh={zh}
      sources={project.sources} busy={pending} onCite={request => void cite(request)} onOpenSourcePage={onOpenSourcePage} />
      : <ManuscriptCitationList {...{ tab, api, zh, projectId, manuscriptId, onOpenSourcePage, defaultLibraryId }}
      evidence={project.evidence} sources={project.sources} citingEvidence={pending}
      onInsertSourceFootnote={source => void cite({ source })}
      onCiteEvidencePages={(cards, wholeGroup = false) => void cite({ cards, wholeGroup })}
      onInsertEvidenceQuote={card => void cite({ cards: [card] })}
      onInsertEvidenceFootnote={card => void cite({ cards: [card], footnoteOnly: true })} />}
  </aside>;
}
