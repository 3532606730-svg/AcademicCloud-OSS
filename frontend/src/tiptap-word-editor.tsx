import { followCaptionLink, WordCaptions, syncCaptionFields } from "./word-caption.tsx";
import { wordBlockContext } from "./word-tool-dialog.tsx";
import type {Editor} from "@tiptap/core";
import type {Transaction} from "@tiptap/pm/state";
import {type AssistantContextData,useAssistantBroker,usePublishAssistantContext} from "./assistant-context.tsx";
import {AssistantButton} from "./assistant-button.tsx";
import {SharedWordReview,readSharedWordSelection,privateWordMarks,updateSharedWordReview} from "./shared-word-review.ts";
import { currentTable } from "./word-research-table.ts";
import { ResearchTableDialog } from "./research-table-dialog.tsx";
import { FigureDialog } from "./manuscript-figure.tsx";
import { FigureContext, ScholarlyFigureNode } from "./word-figure.tsx";
import { applyAtomicBlock } from "./word-atomic-block.ts";
import { TocDialog } from "./manuscript-toc.tsx";
import { applyToc, jumpToHeading, ScholarlyTocNode, TocContext } from "./word-toc.tsx";
import { WordFormatTools } from "./word-format-tools.tsx";
import { WordSections } from "./word-sections.tsx";
import { WordParagraphSettings } from "./word-paragraph-settings.tsx";
import { WordParagraphStyle } from "./word-academic-styles.tsx";
import { restoredPageSettings, WordPageHistory, updateWordPage } from "./word-page-history.ts";
import { isImeKey } from "./ime-key.ts";
import {formatNoteNumber, formatRunningNumber, noteNumberFormats, isNoteNumberFormat, fontFace, isPageMargins, pageGeometry, standardMargins, standardParagraphSpacing} from "@academiccloud/compute-contracts/manuscript-page-layout";
import { ManuscriptCommandMenu } from "./manuscript-command-menu.tsx";
import { allDocumentFootnotes, blockPlainText, MANUSCRIPT_STYLE_LABELS } from "./manuscript-editor-utils.ts";
import { WritingSourceOpen, writingSourceAction, writingSourceTarget, type NoteSourceAction, type OpenSourcePageTarget } from "./writing-source-navigation.ts";
import { useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useFootnoteSourceLink } from "./collection-evidence-link.tsx";
import { EditorContent, Extension, useEditor, useEditorState } from "@tiptap/react";
import { findNext, findPrev, getMatchHighlights, search, SearchQuery, setSearchState } from "prosemirror-search";
import { ensureBlockIds, mapWordReviewTransaction, trackWordText, type TrackingSession } from "./manuscript-word-tracking.ts";
import { ManuscriptWordReview } from "./manuscript-word-review.tsx";
import { replaceManuscriptNoteText, wordReviewSurroundings, showManuscriptTitle, countDocumentStats, validWordReview, bindReviewCells, manuscriptReplacement, remapWordReview, type WordReview } from "@academiccloud/compute-contracts/manuscript-types";
import { closeHistory, isHistoryTransaction } from "@tiptap/pm/history";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { Selection as RetainedSelection } from "@tiptap/extensions";
import StarterKit from "@tiptap/starter-kit";
import TextAlign from "@tiptap/extension-text-align";
import { Table } from "@tiptap/extension-table";
import TableRow from "@tiptap/extension-table-row";
import TableCell from "@tiptap/extension-table-cell";
import TableHeader from "@tiptap/extension-table-header";
import CharacterCount from "@tiptap/extension-character-count";
import { StructuredFootnote } from "./structured-footnote.tsx";
import { DraftTitle } from "./draft-title.tsx";
import { CitationReview, confirmedNoteTexts, linkedNoteChanges, type CitationChange } from "./linked-note-style.tsx";
import { WordCitationDrawer, insertCitation, type WordCitationContext } from "./word-citation-drawer.tsx";
import { prepareProjectCitation } from "./manuscript-project-citation.ts";
import { useProjectCitationCommand } from "./project-citation-command.ts";
import { MANUSCRIPT_CITATION_STYLES, type AuthoredReview, type ManuscriptCitationStyle, type ManuscriptDocumentV1, type ManuscriptFootnoteRun } from "../../backend/src/contracts/manuscripts.ts";
import {
  collectFootnotesMap,
  manuscriptGuard,
  noteReference,
  noteSnapshot,
  extractAutoToc,
  manuscriptToTiptapJson,
  ManuscriptBlockAttributes,
  ManuscriptTextStyle,
  academicEditorCss, readManuscriptFormat, applyManuscriptFormat,
  ScholarlyFootnoteNode,
  scholarlyFootnoteAttrs,
  ScholarlyPageBreakNode,
  tiptapJsonToManuscriptBlocks,
} from "./tiptap-manuscript-bridge.ts";
import type { V1WorkstationApi } from "./v1-workstation-api.ts";
import "./tiptap-word-editor.css";

export interface TiptapWordEditorProps {
  readonly assistantDocument?: {
    revision:number; saved:boolean; projectId?:string; projectTitle?:string; libraryId?:string|null|undefined;
    splitWriting?:boolean; sharedId?:string; reviewId?:string;
    restoreWordChange?:AssistantContextData["restoreWordChange"];
  };
  readonly collaboration?: {
    readonly noteSource?: NoteSourceAction;
    readonly saveReviewCopy?:()=>void;
    readonly mode:"read"|"edit"|"suggest";
    readonly toolbar:(editor:Editor)=>ReactNode;
    readonly panel:ReactNode;
    readonly bind:(editor:Editor|null)=>void;
    readonly propose:(tr:Transaction)=>boolean;
  };
  readonly manuscriptId: string;
  readonly title: string;
  readonly document: ManuscriptDocumentV1;
  readonly authoredReview?: AuthoredReview | undefined;
  readonly onChange: (next: ManuscriptDocumentV1, authoredReview?: AuthoredReview) => void;
  readonly onJumpToSource?: (target: OpenSourcePageTarget) => void;
  readonly v1Api?: V1WorkstationApi;
  readonly zh?: boolean;
  readonly documentCommands?: ReactNode;
  readonly revisionHistory?: ReactNode;
  readonly saveStatus?: ReactNode;
  readonly citationLabel?: string;
  readonly citationContext?: WordCitationContext;
  readonly onTitleChange?: ((title: string) => void) | undefined;
  /** A new draft starts with its name. */
  readonly titleFocus?: boolean;
  readonly onTitleFocused?: (() => void) | undefined;
  readonly onCitationStyleChange?: ((style: ManuscriptCitationStyle) => void) | undefined;
  readonly onShare?: ((trigger: HTMLElement) => void) | undefined;
}

const manuscriptSearch = Extension.create({
  name: "manuscriptSearch",
  addProseMirrorPlugins: () => [search()],
  dispatchTransaction({transaction, next}) {
    // Selection and history replay must not append an unrelated paragraph to
    // a manuscript ending in a table, heading or quote.
    if (!transaction.docChanged || isHistoryTransaction(transaction)) transaction.setMeta("skipTrailingNode", true);
    next(transaction);
  },
});

const marginPresets = {
  standard: standardMargins,
  narrow: {...standardMargins, top:720, right:720, bottom:720, left:720, header:360, footer:360},
  binding: {...standardMargins, gutter:540},
} as const;

function captionLink(target:EventTarget) {
  return target instanceof Element ? target.closest<HTMLElement>('[data-caption-reference][role="link"]') : null;
}

const SPECIAL_CHARS = ["《", "》", "「", "」", "『", "』", "〔", "〕", "【", "】", "·", "—", "□", "※", "†", "§", "ā", "ī", "ū", "ē", "ō"];
// The original review ledger is account-scoped. Never carry a late response
// into another open document or turn a historical decision into a text edit.
export function TiptapWordEditor({ assistantDocument, collaboration, manuscriptId, title, document: doc, authoredReview, onChange, onJumpToSource, v1Api, zh = true, documentCommands, revisionHistory, saveStatus, citationLabel, citationContext,
  onTitleChange, titleFocus = false, onTitleFocused, onCitationStyleChange, onShare }: TiptapWordEditorProps) {
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [showToc, setShowToc] = useState(() => doc.blocks.some(block => block.type === "heading"));
  const [tablePanel,setTablePanel] = useState<{manuscriptId:string; initial:ReturnType<typeof currentTable>} | null>(null);
  const [captionPanel,setCaptionPanel]=useState(false);
  const captionError=()=>setEditError(t("请保留题注编号和引用目标，检查编号标签及题注长度。","Keep caption numbers and their targets intact. Check the label and caption length."));
  const [figurePanel, setFigurePanel] = useState<{id:string | null; manuscriptId:string} | null>(null);
  const currentFigure = doc.blocks.find(block => block.id === figurePanel?.id && block.type === "figure");
  const [tocPanel, setTocPanel] = useState<{id: string | null; manuscriptId: string} | null>(null);
  const currentToc = doc.blocks.find(block => block.type === "toc" && block.id === tocPanel?.id);
  const [showFind, setShowFind] = useState(false);
  const [sectionPanel, setSectionPanel] = useState<"insert" | "current" | null>(null);
  const [paragraphPanel, setParagraphPanel] = useState(false);
  const [drawer, setDrawer] = useState<"review" | "cite" | null>(null);
  const showReview = drawer === "review";
  const [showSymbols, setShowSymbols] = useState(false);
  const [notePlacement, setNotePlacement] = useState<"footnote" | "endnote">("footnote");
  const [footnoteDraft, setFootnoteDraft] = useState<string|null>(null);
  const [verticalMode, setVerticalMode] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [replaceText, setReplaceText] = useState("");
  const [unsafeMatch,setUnsafeMatch] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [reviewer,setReviewer]=useState<string|null>(null);
  const [identifying,setIdentifying]=useState(false);
  const shared=useRef(collaboration);
  shared.current=collaboration;
  const writable=!collaboration || collaboration.mode==="edit";
  const tracking=useRef<TrackingSession|null>(null);
  const reviewRequest=useRef(0);
  const accountId=citationContext?.accountId;
  // History may remove and restore an entry. Keep its origin for the lifetime
  // of this editor, but only send IDs still present in the outgoing snapshot.
  const created=useMemo(()=>({comments:new Set<string>(),revisions:new Set<string>()}),[accountId,manuscriptId]);
  function emit(next:ManuscriptDocumentV1) {
    const review=next.wordReview;
    if (review && (created.comments.size || created.revisions.size)) {
      const comments=review.comments.filter(c=>created.comments.has(c.id)).map(c=>c.id);
      const revisions=review.revisions.filter(r=>created.revisions.has(r.id)).map(r=>r.id);
      if (comments.length || revisions.length) return onChange(next,{comments,revisions});
    }
    onChange(next);
  }
  useEffect(()=>{
    tracking.current=null;
    setReviewer(null);
    setReviewError(null);
    setIdentifying(false);
    return ()=>{reviewRequest.current++;tracking.current=null;};
  },[manuscriptId,accountId]);
  const [editError, setEditError] = useState<string | null>(null);

  const notesById = useMemo(() => collectFootnotesMap(doc), [doc.blocks]);
  const footnotesRef = useRef(notesById);
  footnotesRef.current = notesById;
  const [initialContent] = useState(() => ({ ...manuscriptToTiptapJson(doc), attrs: { pageSettings: doc.pageSettings, wordReview: doc.wordReview ?? null } }));
  // The initial editor content already came from these blocks. Replacing it on
  // mount would move the caret to the end when optional fields are normalized.
  const emittedBlocks = useRef<typeof doc.blocks | null>(doc.blocks);
  const blocksRef = useRef(doc.blocks);
  blocksRef.current = doc.blocks;
  const docRef = useRef(doc);
  docRef.current = doc;
  const syncingRef = useRef(false);
  const noteRows = useRef(new Map<string, HTMLDivElement>());

  function openNote(id: string) {
    const row = noteRows.current.get(footnotesRef.current.get(id)?.referenceTo ?? id);
    if (!row) return false;
    const details = row.querySelector("details");
    if (details) details.open = true;
    row.querySelector<HTMLElement>("textarea, summary")?.focus({ preventScroll: true });
    row.scrollIntoView({ block: "center" });
    return true;
  }

  const editor = useEditor({
    editable:collaboration?.mode!=="read",
    extensions: [
      SharedWordReview,
      RetainedSelection.configure({className:"tt-retained-selection"}),
      StarterKit.configure({ ...(collaboration && {trailingNode:false}), heading: { levels: [1, 2, 3] }, link: { openOnClick: false }, codeBlock: false, code: false, strike: false, horizontalRule: false }),
      TextAlign.configure({ types: ["heading", "paragraph"] }),
      Table.configure({ resizable: false }),
      TableRow,
      TableHeader,
      TableCell,
      CharacterCount,
      manuscriptSearch,
      Extension.create({
        name:"trackManuscriptText",
        dispatchTransaction({transaction,next}) {
          // All editing surfaces, including keyboard shortcuts and node views,
          // must honor the same grant. Remote refreshes run under syncingRef.
          if (!syncingRef.current && shared.current && transaction.docChanged) {
            if (shared.current.mode==="read") return;
            if (shared.current.mode==="suggest") {
              if (!shared.current.propose(transaction)) return;
              // Cancelling a proposal can restore the same blocks object as
              // the last save, while the live view still shows local typing.
              emittedBlocks.current=null;
              transaction.setMeta("addToHistory",false).setMeta("skipTrailingNode",true);
              next(transaction);
              return;
            }
          }
          if (!syncingRef.current && transaction.docChanged && !isHistoryTransaction(transaction)) {
            try { syncCaptionFields(transaction); }
            catch { captionError(); return; }
          }
          const session=tracking.current;
          let issue=session ? trackWordText(transaction,session) : mapWordReviewTransaction(transaction);
          // Marks can change without moving an anchor. Also check both sides of a pending break.
          const review:WordReview|null=transaction.doc.attrs.wordReview;
          if (!issue && transaction.docChanged && transaction.getMeta("addToHistory")!==false &&
              !isHistoryTransaction(transaction) && review?.revisions.some(r=>r.paragraphBreak || r.kind==="format" || r.kind==="move") &&
              !validWordReview(review,tiptapJsonToManuscriptBlocks(transaction.doc.toJSON(),blocksRef.current,footnotesRef.current)))
            issue="overlap";
          if (issue) {
            setEditError(issue==="overlap"
              ? t("此次编辑会覆盖未处理的修订或移除批注选区。请先审阅原文。","This edit would overwrite a pending change or remove a comment range. Review it first.")
              : issue==="limit" ? t("请先处理部分修订再继续。","Review some changes before continuing.")
              : t("修订模式支持字符格式、段内或单个单元格内的文字编辑，以及同样式普通段落的分段和合并。其他结构、注释和链接编辑未应用。","Tracking supports character formatting, text edits in one paragraph or table cell and splitting or joining matching paragraphs. Other structure, note and link edits were blocked."));
            return;
          }
          next(transaction);
        },
      }),
      Extension.create({
        name: "manuscriptGuard",
        addProseMirrorPlugins: () => [manuscriptGuard(reason => setEditError(reason === "figure"
          ? t("图片须为独立的本机 PNG 或 JPEG。", "Use a standalone local PNG or JPEG picture.")
          : reason === "toc"
          ? t("目录须独立成块。", "Keep the table of contents at the top level.")
          : reason === "section"
          ? t("纸张、页边距和分栏不相容，请检查本节和后续各节。", "Check paper, margins and columns in this and subsequent sections.")
          : reason === "note"
          ? t("请先移除交叉引用，或将原注保留在引用之前。", "Remove cross-references first or keep the original note before them.")
          : t("不支持嵌套表格、跨行合并或无效列宽，未应用此次编辑。", "Nested tables, row spans or invalid widths cannot be saved. Edit rejected.")))],
      }),
      ScholarlyFootnoteNode,
      ScholarlyPageBreakNode,
      ScholarlyFigureNode,
      ScholarlyTocNode,
      ManuscriptBlockAttributes.configure({
        captionLinkHint: t("编辑时按住 Ctrl 单击，或聚焦引用后按回车查看题注","Ctrl+click while editing, or focus the link and press Enter to go to the caption"),
      }),
      ManuscriptTextStyle,
      WordPageHistory,
    ],
    content: initialContent,
    editorProps: {
      // Let the IME consume the final candidate key before the editor keymap sees Enter.
      handleDOMEvents: {
        keydown: (_view, event) => isImeKey(event),
        paste: (_view, event) => {
          if (!event.clipboardData?.files.length || event.clipboardData.getData("text/plain")) return false;
          event.preventDefault();
          setEditError(t("请从“插入”菜单选择本机图片。", "Use Insert → Picture to choose a local image."));
          return true;
        },
        drop: (_view, event) => {
          if (!event.dataTransfer?.files.length) return false;
          event.preventDefault();
          setEditError(t("请从“插入”菜单选择本机图片。", "Use Insert → Picture to choose a local image."));
          return true;
        },
      },
      handleClickOn(_view, _pos, node, _nodePos, _event, direct) {
        return direct && node.type.name === "scholarlyFootnote" && openNote(node.attrs.footnoteId);
      },
      handleDoubleClickOn(view, _pos, node, pos, _event, direct) {
        if (!direct || node.type.name !== "scholarlyPageBreak") return false;
        view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)));
        setSectionPanel("current");
        return true;
      },
      handleKeyDown(view, event) {
        const { selection } = view.state;
        if (event.key === "Enter" && selection instanceof NodeSelection && selection.node.type.name === "image") {
          setFigurePanel({id:selection.node.attrs.manuscriptBlockId, manuscriptId:lastIdRef.current});
          return true;
        }
        if (event.key === "Enter" && selection instanceof NodeSelection && selection.node.type.name === "scholarlyToc") {
          setTocPanel({id:selection.node.attrs.manuscriptBlockId, manuscriptId:lastIdRef.current});
          return true;
        }
        if (event.key === "Enter" && selection instanceof NodeSelection && selection.node.type.name === "scholarlyPageBreak") {
          setSectionPanel("current");
          return true;
        }
        return event.key === "Enter" && selection instanceof NodeSelection &&
          selection.node.type.name === "scholarlyFootnote" && openNote(selection.node.attrs.footnoteId);
      },
    },
    onUpdate({ editor: ed, transaction }) {
      if (syncingRef.current || (shared.current && shared.current.mode!=="edit")) return;
      setEditError(null);
      const comment=transaction.getMeta("authoredComment");
      if (comment) created.comments.add(comment);
      for (const id of transaction.getMeta("authoredRevisions") ?? []) created.revisions.add(id);
      const pageSettings = restoredPageSettings(ed.state.doc.attrs.pageSettings, docRef.current.pageSettings);
      // Undo of the first tracked edit restores a null attribute. Send an
      // explicit empty review so a save cannot reinstate the previous change.
      const review:WordReview|null=ed.state.doc.attrs.wordReview ?? (docRef.current.wordReview ? {comments:[],revisions:[]} : null);
      const layoutOnly = transaction.before.content === ed.state.doc.content;
      const previous = docRef.current.pageSettings;
      const numberingChanged = previous.footnoteNumberFormat !== pageSettings.footnoteNumberFormat ||
        previous.endnoteNumberFormat !== pageSettings.endnoteNumberFormat;
      // Persist IDs on the actual nodes, so inserting/splitting blocks cannot move
      // existing comments, citations, or Agent patch targets to another paragraph.
      const tr = ed.state.tr;
      if (!layoutOnly) ensureBlockIds(tr);
      const originals = new Map<string, string>();
      const noteNumbers = {footnote: 0, endnote: 0};
      if (!layoutOnly || numberingChanged) ed.state.doc.descendants((node, pos) => {
        if (node.type.name === "scholarlyFootnote") {
          const note = noteSnapshot(node.attrs);
          const target = note?.referenceTo;
          const kind = node.attrs.placement === "endnote" ? "endnote" : "footnote";
          const footnoteNumber = target ? note.lockedReferenceText ?? originals.get(target) ?? "?" : formatNoteNumber(++noteNumbers[kind],kind,pageSettings);
          if (!target) originals.set(node.attrs.footnoteId, footnoteNumber);
          if (node.attrs.footnoteNum !== footnoteNumber) tr.setNodeMarkup(pos, undefined, { ...node.attrs, footnoteNum: footnoteNumber });
        }
      });
      if (tr.docChanged) {
        syncingRef.current = true;
        ed.view.dispatch(tr.setMeta("addToHistory", false).setMeta("skipTrailingNode",true));
        syncingRef.current = false;
      }
      if (layoutOnly) {
        // No body conversion for layout commands, including undo and redo.
        emittedBlocks.current = blocksRef.current;
        emit({ ...docRef.current, pageSettings, ...(review && {wordReview:review}) });
        return;
      }
      const nextBlocks = tiptapJsonToManuscriptBlocks(ed.getJSON(), blocksRef.current, footnotesRef.current);
      // Unchanged nodes must not become shared edits merely because a
      // round trip supplied optional defaults or normalized inline runs.
      if (shared.current) {
        const prior=new Map(blocksRef.current.map(block=>[block.id,block]));
        const unchanged=new Set(transaction.before.content.content);
        ed.state.doc.forEach((node,_pos,index)=>{
          const old=prior.get(node.attrs.manuscriptBlockId);
          if (old && unchanged.has(node) && nextBlocks[index]?.id===old.id) nextBlocks[index]=old;
        });
      }
      emittedBlocks.current = nextBlocks;
      // The transaction (including undo) describes the resulting grid. Binding
      // a restored legacy coordinate against the outgoing grid picks the wrong twin.
      const wordReview = review && remapWordReview(bindReviewCells(review,nextBlocks),nextBlocks);
      emit({ ...docRef.current, pageSettings, blocks: nextBlocks, ...(wordReview && {wordReview}) });
    },
  });

  useEffect(()=>{
    if (!editor || !collaboration) return;
    editor.setEditable(collaboration.mode!=="read",false);
  },[editor,collaboration?.mode]);
  const bind=collaboration?.bind;
  useEffect(()=>{
    if (!bind || !editor) return;
    bind(editor);
    return ()=>bind(null);
  },[editor,bind]);

  // Sync external changes (e.g., Agent footnote insertion or manuscript switch) without resetting cursor during normal typing
  const lastIdRef = useRef(manuscriptId);
  useEffect(() => {
    if (!editor) return;
    if (lastIdRef.current === manuscriptId && doc.blocks === emittedBlocks.current && doc.pageSettings === editor.state.doc.attrs.pageSettings) {
      // Remapping ordinary typing updates only the document attribute. Rebuilding
      // the body here could change selection and discard the editor's history.
      if ((doc.wordReview ?? null)!==editor.state.doc.attrs.wordReview) {
        syncingRef.current=true;
        try {
          editor.view.dispatch(editor.state.tr.setDocAttribute("wordReview",doc.wordReview ?? null)
            .setMeta("addToHistory",false).setMeta("skipTrailingNode",true));
        } finally { syncingRef.current=false; }
      }
      return;
    }
    const switched = lastIdRef.current !== manuscriptId;
    // A save acknowledgement can reorder JSON properties without changing a
    // single node. Replacing the whole document would map every undo step away.
    const incoming = editor.schema.nodeFromJSON({ ...manuscriptToTiptapJson(doc, switched ? undefined : editor.state.doc), attrs: { pageSettings: doc.pageSettings, wordReview: doc.wordReview ?? null } });
    if (!switched && editor.state.doc.eq(incoming)) return;
    if (switched) { setCaptionPanel(false); setTablePanel(null); setFigurePanel(null); setTocPanel(null); }
    lastIdRef.current = manuscriptId;
    emittedBlocks.current=null;
    syncingRef.current = true;
    try {
      const tr = editor.state.tr.setMeta("addToHistory", false).setMeta("skipTrailingNode", true);
      if (switched || !editor.state.doc.content.eq(incoming.content)) tr.replaceWith(0, tr.doc.content.size, incoming.content);
      tr.setDocAttribute("pageSettings", doc.pageSettings);
      tr.setDocAttribute("wordReview",doc.wordReview ?? null);
      editor.view.dispatch(tr);
    } finally { syncingRef.current = false; }
  }, [editor, manuscriptId, doc, notesById]);

  const toc = useMemo(() => extractAutoToc(doc), [doc]);
  const stats = useMemo(() => countDocumentStats(doc), [doc.blocks]);
  const footnotesList = useMemo(() => allDocumentFootnotes(doc), [doc]);
  const noteSource: NoteSourceAction | undefined = collaboration ? collaboration.noteSource : note => {
    const link=note.sourceLink;
    if (!link?.fileId || !onJumpToSource) return;
    const target=writingSourceTarget(link.fileId,link.sourceId,link.physicalPage);
    return {label:writingSourceAction(link.sourceId,link.physicalPage,zh),open:()=>onJumpToSource(target)};
  };
  const project = citationContext?.project;
  const externalSourceLink = useFootnoteSourceLink(project?.project.id, project?.sources, project?.evidence, zh);
  const {sheet, margins} = pageGeometry(doc.pageSettings);
  const spacing = doc.pageSettings.paragraphSpacing ?? standardParagraphSpacing;
  const fontStack = [fontFace(doc.pageSettings.latinFontFamily) ?? "Times New Roman", fontFace(doc.pageSettings.fontFamily)]
    .filter(Boolean).map(name => `"${name}"`).join(", ");
  const size = doc.pageSettings.pageSize;
  const paperLabel = typeof size === "string" ? size : `${Math.round(sheet.width * 25.4 / 1440)} × ${Math.round(sheet.height * 25.4 / 1440)} mm`;
  const preset = (Object.keys(marginPresets) as (keyof typeof marginPresets)[]).find(key =>
    (Object.keys(margins) as (keyof typeof margins)[]).every(side => marginPresets[key][side] === margins[side]));
  const marginPadding = [margins.top, margins.right, margins.bottom, margins.left + margins.gutter]
    .map(value => `min(${value / 20}pt, 12%)`).join(" ");

  function insertFootnote(referenceTo?: string) {
    if (!editor) return;
    const text = referenceTo ? "" : footnoteDraft?.trim() ?? "";
    if (!referenceTo && !text) return;
    const id = `fn_${crypto.randomUUID().slice(0, 8)}`;
    const fn: ManuscriptFootnoteRun = { type: "footnote", id, ...(notePlacement === "endnote" ? {placement: notePlacement} : {}), text, ...(referenceTo && {referenceTo}) };
    const before = editor.state.doc;
    editor.chain().focus().insertContentAt(editor.state.selection.to, { type: "scholarlyFootnote", attrs: scholarlyFootnoteAttrs(fn, "?") }).run();
    if (editor.state.doc !== before) setFootnoteDraft(null);
  }

  function returnToReference(id: string) {
    if (!editor) return;
    let anchor: number | undefined;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "scholarlyFootnote" && node.attrs.footnoteId === id) anchor = pos + node.nodeSize;
      return anchor === undefined;
    });
    if (anchor !== undefined) editor.chain().focus(anchor).scrollIntoView().run();
  }

  function updateFootnoteText(id: string, nextText: string, layout?: ManuscriptFootnoteRun["layout"]) {
    updateFootnotes(new Map([[id, nextText]]), layout);
  }

  function updateFootnotes(texts: ReadonlyMap<string, string>, layout?: ManuscriptFootnoteRun["layout"]) {
    if (!editor) return;
    const tr = texts.size > 1 ? closeHistory(editor.state.tr) : editor.state.tr;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name !== "scholarlyFootnote") return;
      const nextText = texts.get(node.attrs.footnoteId), existing = footnotesRef.current.get(node.attrs.footnoteId);
      const updated = existing && nextText !== undefined && replaceManuscriptNoteText(existing, nextText, layout);
      if (updated) tr.setNodeMarkup(pos, undefined, scholarlyFootnoteAttrs(updated, node.attrs.footnoteNum));
    });
    if (tr.docChanged) editor.view.dispatch(tr);
  }

  // Changing the citation style leaves existing notes alone until the researcher has seen what would change.
  const [noteStyle, setNoteStyle] = useState<{ manuscriptId: string; offered?: boolean; busy?: boolean; message?: string; changes?: CitationChange[] } | null>(null);
  const numberedNotes = useRef<ReturnType<typeof allDocumentFootnotes>>([]);
  numberedNotes.current = footnotesList;
  const linkedNotes = numberedNotes.current.filter(note => note.sourceLink?.fileId || note.sourceLink?.projectSourceId).length;
  async function restyleNotes(selection?: CitationChange[]) {
    const manuscripts = citationContext?.api.manuscripts;
    if (!manuscripts || !editor || noteStyle?.busy) return;
    setNoteStyle(current => ({ manuscriptId, busy: true, ...(selection && current?.changes && { changes: current.changes }) }));
    try {
      const bibliography = await manuscripts.getBibliography(manuscriptId, citationContext.style);
      if (editor.isDestroyed) return;
      if (bibliography.style !== citationContext.style) throw new Error("draft_changed");
      const { changes, skipped } = linkedNoteChanges(numberedNotes.current, bibliography, doc.pageSettings);
      if (selection) {
        updateFootnotes(confirmedNoteTexts(selection, changes));
        setNoteStyle({ manuscriptId, message: t(`已更新 ${selection.length} 条注释，可以撤销。`, `Updated ${selection.length} notes. This can be undone.`) });
      } else setNoteStyle(changes.length ? { manuscriptId, changes } : { manuscriptId, message: skipped
        ? t(`没有可以直接更换的注释。${skipped} 条排版复杂、出处有变或手工改写过，已原样保留，可以交给 AI 助手逐条改。`, `No note can be replaced directly. ${skipped} structured, changed or hand-written notes were kept; the assistant can rewrite them one by one.`)
        : t("有出处的注释都已符合当前引文格式。", "Linked notes already match the citation style.") });
    } catch {
      if (!editor.isDestroyed) setNoteStyle({ manuscriptId, message: t("暂时无法核对出处，注释没有改动，请稍后重试。", "Could not check the sources. No notes were changed. Try again.") });
    }
  }

  const findInput = useRef<HTMLInputElement>(null);
  // Selection-only transactions do not trigger onUpdate.
  useEditorState({ editor, selector: ({editor}) => editor && [
    editor.state.selection.from, editor.state.selection.to, editor.state.storedMarks?.map(mark => mark.toJSON()),
    editor.can().undo(), editor.can().redo(),
  ] });
  const matchCount = useEditorState({ editor, selector: ({editor}) =>
    editor ? getMatchHighlights(editor.state).find().length : 0 });
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    setUnsafeMatch(false);
    // The object replacement character stands for a citation or another non-text node.
    const query = new SearchQuery({ search: showFind && !findQuery.includes("\uFFFC") ? findQuery : "",
      literal: true, caseSensitive: true });
    editor.view.dispatch(setSearchState(editor.state.tr, query));
  }, [editor, findQuery, showFind]);

  function runReplace(all:boolean) {
    if (!editor || !findQuery || findQuery===replaceText) return;
    const {state,view}=editor;
    const matches=getMatchHighlights(state).find().sort((a,b)=>a.from-b.from);
    if (!matches.length) return;
    // Only an explicit selection or the next visible match can be changed.
    const active=matches.find(m=>m.to>state.selection.from) ?? matches[0]!;
    const ranges=all ? matches : [active];
    const tr=closeHistory(state.tr).setMeta("skipTrailingNode",true);
    for (const {from,to} of ranges.slice().reverse()) {
      const nodes=state.doc.slice(from,to).content.content;
      const spans=nodes.map(node=>({text:node.text ?? "",href:node.marks.find(mark=>mark.type.name==="link")?.attrs.href}));
      const replacement=manuscriptReplacement(spans,replaceText);
      // A match that runs across a link must not make the link disappear unseen.
      const losesLink=spans.length>1 && replacement?.some((text,i)=>!text && spans[i]!.href);
      if (!replacement || losesLink || spans.map(s=>s.text).join("")!==findQuery) {
        // No changes have been dispatched. Select the unsafe match for review.
        view.dispatch(state.tr.setSelection(TextSelection.create(state.doc,from,to)).scrollIntoView());
        setUnsafeMatch(true);
        return;
      }
      const insert=replacement.flatMap((text,i)=>text ? [state.schema.text(text,nodes[i]!.marks)] : []);
      tr.replaceWith(from,to,insert);
    }
    if (!all) {
      const next=matches.find(m=>m.from>=active.to) ?? matches.find(m=>m.from<active.from);
      const from=tr.mapping.map(next?.from ?? active.to,1);
      const to=next ? tr.mapping.map(next.to,-1) : from;
      tr.setSelection(TextSelection.create(tr.doc,from,to)).scrollIntoView();
    }
    setUnsafeMatch(false);
    view.dispatch(tr);
  }

  async function verifiedReviewer() {
    const identity=await v1Api?.getManuscriptReviewer(manuscriptId);
    if (!accountId || accountId!==identity?.accountId ||
        !identity.login.trim() || identity.login.length>255 || /[\u0000-\u001f]/u.test(identity.login)) throw new Error("reviewer_mismatch");
    return identity.login;
  }

  async function toggleTracking() {
    if (!editor || !v1Api || identifying) return;
    setEditError(null);
    if (tracking.current) {
      tracking.current=null;
      setReviewer(null);
      editor.view.dispatch(closeHistory(editor.state.tr));
      return;
    }
    const request=++reviewRequest.current;
    setIdentifying(true);
    try {
      const login=await verifiedReviewer();
      if (request!==reviewRequest.current || editor.isDestroyed) return;
      editor.view.dispatch(closeHistory(editor.state.tr));
      tracking.current={login,created:new Set()};
      setReviewer(login);
      setReviewError(null);
    } catch {
      if (request===reviewRequest.current) setReviewError(t("未能核对当前账号的登录名，未开启修订。请重新联网并检查登录状态。仍可正常编辑。","Could not verify this account’s login name. Tracking is off. Reconnect and check your sign-in. You can still edit."));
    } finally {
      if (request===reviewRequest.current) setIdentifying(false);
    }
  }

  const broker=useAssistantBroker();
  // Docking can change both the page margins and the available writing
  // height. Keep the citation's insertion point in view without taking focus.
  useEffect(() => {
    if (!editor || drawer !== "cite") return;
    const frame = requestAnimationFrame(() => {
      if (editor.isDestroyed || !editor.view.dom.isConnected) return;
      const canvas = editor.view.dom.closest(".tt-canvas-scroll");
      if (!canvas?.clientHeight) return;
      const bounds = canvas.getBoundingClientRect();
      const caret = editor.view.coordsAtPos(editor.state.selection.head);
      if (caret.top < bounds.top || caret.bottom > bounds.bottom)
        canvas.scrollTop += caret.top - bounds.top - bounds.height / 3;
    });
    return () => cancelAnimationFrame(frame);
  }, [editor, drawer, broker?.presentation]);
  const [privateReview,setPrivateReview]=useState<string>();
  const personal=!collaboration;
  const activeMark=personal && showReview ? privateReview : undefined;
  const revision=assistantDocument?.revision ?? 0;
  const reviewMarks=useMemo(()=>personal && doc.wordReview ? privateWordMarks(doc.wordReview,revision) : [],
    [personal,doc.wordReview,revision]);
  useEffect(()=>{
    if (!personal || !editor) return;
    const clear=()=>setPrivateReview(undefined);
    clear();
    editor.on("selectionUpdate",clear);
    return ()=>{editor.off("selectionUpdate",clear);};
  },[personal,editor,manuscriptId,revision]);
  useEffect(()=>{if (!showReview) setPrivateReview(undefined);},[showReview]);
  useEffect(()=>{
    if (!personal || !editor || editor.isDestroyed) return;
    updateSharedWordReview(editor,{blocks:doc.blocks,revision,zh,suggestions:reviewMarks,activeId:activeMark,
      onSelect:id=>{setPrivateReview(id);setDrawer("review");}});
  },[personal,editor,doc.blocks,revision,zh,reviewMarks,activeMark]);
  const reviewKind=activeMark?.startsWith("comment:") ? "comment" as const : "revision" as const;
  const focusedReview=collaboration ? assistantDocument?.reviewId :
    activeMark && reviewMarks.some(m=>m.id===activeMark) ? activeMark.slice(reviewKind.length+1) : undefined;
  // A locator alone is handed to Core. No pasted text, draft notes, access
  // tokens or editor HTML become part of the question or the chat history.
  const position=useMemo(()=>{
    if (!editor || editor.isDestroyed || !assistantDocument?.saved || !broker?.available) return;
    const selection=readSharedWordSelection(editor,doc.blocks as unknown as Parameters<typeof readSharedWordSelection>[1],"assistant");
    if (!selection) return;
    const blockIndex=doc.blocks.findIndex(b=>b.id===selection.blockId);
    if (blockIndex<0 || editor.state.selection.$from.index(0)!==blockIndex) return;
    return {blockIndex,blockId:selection.blockId,anchor:selection.anchor};
  },[editor,editor?.state.selection,doc.blocks,assistantDocument?.saved,broker?.available]);
  const aiReady=!!assistantDocument?.saved && !!editor && !editor.isDestroyed;
  const unsupportedSelection=aiReady && (focusedReview ? !/^[A-Za-z0-9_-]{1,128}$/u.test(focusedReview) :
    !editor.state.selection.empty && !position);
  const writingContext:AssistantContextData={
    ...(aiReady && collaboration?.saveReviewCopy && {saveReviewCopy:collaboration.saveReviewCopy}),
    ...(aiReady && !collaboration && assistantDocument.restoreWordChange && {restoreWordChange:assistantDocument.restoreWordChange}),
    module:"research",title,wordPending:!aiReady,wordSelectionUnavailable:unsupportedSelection,
    focusWriting:()=>{if (editor && !editor.isDestroyed && editor.view.dom.isConnected) editor.view.focus();},
    ...(aiReady && collaboration && assistantDocument.sharedId && assistantDocument.projectTitle &&
      {projectTitle:assistantDocument.projectTitle}),
    ...(!collaboration && assistantDocument?.projectId && {manuscriptId,projectId:assistantDocument.projectId,
      ...(assistantDocument.projectTitle && {projectTitle:assistantDocument.projectTitle}),
      libraryId:assistantDocument.libraryId ?? null,splitWriting:!!assistantDocument.splitWriting}),
    ...(aiReady && {wordExcerpt:(number:number)=>{
      const block=doc.blocks[number-1];
      if (!block) return;
      const text=(block.type==="table" ? block.caption : blockPlainText(block))?.replace(/\s+/gu," ").trim();
      return text ? wordReviewSurroundings("",text).suffix : undefined;
    },word:{revision:assistantDocument.revision,
      ...(collaboration && {editionId:manuscriptId,...(assistantDocument.sharedId && {sharedId:assistantDocument.sharedId})}),
      ...(focusedReview ? {reviewId:focusedReview,...(personal && {reviewKind})} : position)}})
  };
  const reading=useContext(WritingSourceOpen);
  const assistantEnabled=!!broker?.available && !!assistantDocument && !(collaboration && reading);
  const writing=assistantEnabled ? writingContext : undefined;
  usePublishAssistantContext(writingContext,collaboration ? 60 : 20,assistantEnabled);
  // A draft that nobody has clicked into keeps its cursor before the title. A quotation then belongs at the end.
  const cursorPlaced = useRef(false);
  useEffect(() => {
    cursorPlaced.current = false;
    if (!editor) return;
    const placed = () => { cursorPlaced.current = true; };
    editor.on("focus", placed);
    return () => { editor.off("focus", placed); };
  }, [editor, manuscriptId]);
  useProjectCitationCommand(manuscriptId, editor && citationContext ? () => setDrawer("cite") : null,
    editor && citationContext && writable && !reviewer ? async quotation => {
      const { api, project, style, accountId: owner, updateProject } = citationContext;
      const result = await prepareProjectCitation(api, project.project.id, style, { action: "quote", ...quotation }, zh,
        AbortSignal.timeout(60_000), owner, updateProject);
      if (!result || editor.isDestroyed || !editor.isEditable || editor.view.composing) throw new Error("draft_changed");
      if (!cursorPlaced.current) editor.commands.setTextSelection(editor.state.doc.content.size);
      insertCitation(editor, doc, result);
    } : null);
  if (!editor) return null;
  const table = currentTable(editor);
  const selectionFormat = readManuscriptFormat(editor,doc.pageSettings);
  const preceding = new Set<string>();
  if (footnoteDraft !== null) {
    editor.state.doc.nodesBetween(0, editor.state.selection.to, node => {
      if (node.type.name === "scholarlyFootnote" && node.attrs.placement === notePlacement && !noteReference(node.attrs)) {
        preceding.add(node.attrs.footnoteId);
      }
    });
  }

  return (
    <div className="tt-word-shell" role="region" aria-label={title} data-testid="tiptap-word-editor" onKeyDown={(event) => {
      if (isImeKey(event.nativeEvent) || event.defaultPrevented) return;
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setShowFind(true);
        findInput.current?.select();
      } else if (showFind && event.key === "Escape" && (event.target as HTMLElement).closest('.tt-find-bar[role="search"]')) {
        event.preventDefault();
        setShowFind(false);
        editor.commands.focus();
      }
    }}>
      {editError && <p role="alert" className="tt-editor-error">{editError}</p>}
      {reviewError && <p role="alert" className="tt-editor-error">{reviewError}</p>}
      {identifying && <div role="status">{t("正在核对账号，修订尚未开启…","Checking account. Tracking has not started yet…")}</div>}
      {!collaboration && doc.pageSettings.wordTrackRevisions && !reviewer && !identifying && <div className="tt-find-bar" role="status">
        <small>{t("导出到 Word 后会继续跟踪修订。要记录此处的编辑，请在“审阅”中开启修订。","Tracking stays on in the exported Word file. To track edits here, choose Review → Track changes.")}</small>
      </div>}
      {noteStyle?.manuscriptId === manuscriptId && !noteStyle.changes && <div className="tt-find-bar" role="status">
        <span>{noteStyle.busy ? t("正在核对注释的出处…", "Checking the sources of the notes…") : noteStyle.message ??
          t(`引文格式已改为${citationLabel ?? ""}。已有的 ${linkedNotes} 条有出处的注释要一起换吗？`, `The citation style is now ${citationLabel ?? ""}. Change the ${linkedNotes} linked notes as well?`)}</span>
        {noteStyle.offered && <button type="button" className="tt-btn" disabled={assistantDocument?.saved === false} onClick={() => void restyleNotes()}>{t("核对并更换", "Review changes")}</button>}
        {!noteStyle.busy && <button type="button" className="tt-btn" onClick={() => setNoteStyle(null)}>{noteStyle.offered ? t("保持原样", "Keep them") : t("知道了", "Dismiss")}</button>}
      </div>}
      {noteStyle?.manuscriptId === manuscriptId && noteStyle.changes && <CitationReview changes={noteStyle.changes} zh={zh} busy={!!noteStyle.busy}
        onClose={() => setNoteStyle(null)} onApply={items => void restyleNotes(items)}/>}
      {reviewer && <div className="tt-find-bar" role="status">
        <span>{t("正在修订","Tracking")} · <bdi>{reviewer}</bdi></span>
        <small>{t("记录段落和单元格内的文字与字符格式修改，以及同样式普通段落的拆分与合并。编辑注释、链接或插入表格等结构需先停止修订。","Tracks text and character formatting in paragraphs and cells, and splits or joins of matching paragraphs. Stop tracking to edit notes or links or insert structures such as tables.")}</small>
        <button type="button" className="tt-btn" onClick={()=>void toggleTracking()}>{t("停止修订","Stop tracking")}</button>
      </div>}
      <div className="tt-ribbon" role="toolbar" aria-label={t("文稿编辑", "Manuscript editing")}>
        {assistantDocument && <AssistantButton zh={zh} selected={!editor.state.selection.empty}/>}
        {documentCommands && <ManuscriptCommandMenu label={t("文件", "File")}>
          {onTitleChange && !showManuscriptTitle(doc) && <label><span>{t("文稿名称", "Draft name")}</span><DraftTitle title={title} label={t("文稿名称", "Draft name")} onChange={onTitleChange}/></label>}
          {documentCommands}
        </ManuscriptCommandMenu>}
        {writable && <>
        <span className="tt-ribbon-group">
          <button type="button" className="tt-btn" onClick={() => editor.chain().focus().undo().run()} disabled={!editor.can().undo()} aria-label={t("撤销", "Undo")} title="Ctrl+Z">↶</button>
          <button type="button" className="tt-btn" onClick={() => editor.chain().focus().redo().run()} disabled={!editor.can().redo()} aria-label={t("重做", "Redo")} title="Ctrl+Y">↷</button>
        </span>
        <WordFormatTools writing={writing} selectionFormat={selectionFormat} title={title} notes={notesById} editor={editor} settings={doc.pageSettings} zh={zh} />
        <span className="tt-ribbon-group">
          <WordParagraphStyle editor={editor} zh={zh} />
        </span>
        <span className="tt-ribbon-group">
          <button type="button" className="tt-btn" aria-label={t("加粗", "Bold")} title={t("加粗", "Bold")} aria-pressed={selectionFormat.bold} onClick={() => {
            applyManuscriptFormat(editor,"selection",{bold:selectionFormat.bold !== true});
            editor.commands.focus();
          }}><strong>B</strong></button>
          <button type="button" className="tt-btn" aria-label={t("斜体", "Italic")} title={t("斜体", "Italic")} aria-pressed={selectionFormat.italic} onClick={() => editor.chain().focus().toggleItalic().run()}><em>I</em></button>
          <button type="button" className="tt-btn" aria-label={t("下划线", "Underline")} title={t("下划线", "Underline")} aria-pressed={selectionFormat.underline} onClick={() => editor.chain().focus().toggleUnderline().run()}><u>U</u></button>
        </span>
        <ManuscriptCommandMenu label={t("段落", "Paragraph")}>
          <button type="button" className="tt-btn" onClick={() => setParagraphPanel(true)}>{t("段落设置", "Paragraph settings")}</button>
          <button type="button" className="tt-btn" aria-pressed={editor.isActive({ textAlign: "left" })} onClick={() => editor.chain().focus().setTextAlign("left").run()}>{t("左对齐", "Align left")}</button>
          <button type="button" className="tt-btn" aria-pressed={editor.isActive({ textAlign: "center" })} onClick={() => editor.chain().focus().setTextAlign("center").run()}>{t("居中", "Center")}</button>
          <button type="button" className="tt-btn" aria-pressed={editor.isActive({ textAlign: "right" })} onClick={() => editor.chain().focus().setTextAlign("right").run()}>{t("右对齐", "Align right")}</button>
          <button type="button" className="tt-btn" aria-pressed={editor.isActive({ textAlign: "justify" })} onClick={() => editor.chain().focus().setTextAlign("justify").run()}>{t("两端对齐", "Justify")}</button>
          <button type="button" className="tt-btn" disabled={!!reviewer} aria-pressed={editor.isActive("bulletList")} onClick={() => editor.chain().focus().toggleBulletList().run()}>{t("项目符号", "Bulleted list")}</button>
          <button type="button" className="tt-btn" disabled={!!reviewer} aria-pressed={editor.isActive("orderedList")} onClick={() => editor.chain().focus().toggleOrderedList().run()}>{t("编号列表", "Numbered list")}</button>
          <button type="button" className="tt-btn" disabled={!!reviewer} aria-pressed={editor.isActive("blockquote")} onClick={() => editor.chain().focus().toggleBlockquote().run()}>{t("块引文", "Block quote")}</button>
        </ManuscriptCommandMenu>
        <ManuscriptCommandMenu label={t("插入", "Insert")}>
          <button type="button" className="tt-btn" onClick={() => setCaptionPanel(true)}>{t("题注与交叉引用","Captions")}</button>
          <button type="button" className="tt-btn" disabled={!!reviewer} onClick={() => setFigurePanel({id:null, manuscriptId})}>{t("图片","Picture")}</button>
          <button type="button" className="tt-btn" disabled={!!reviewer} aria-expanded={footnoteDraft !== null} onClick={()=>setFootnoteDraft(value=>value ?? "")}>{t("插入注释", "Insert note")}</button>
          <button type="button" className="tt-btn" disabled={!!reviewer} onClick={() => setTablePanel({manuscriptId,initial:undefined})}>{t("研究表格","Research table")}</button>
          <button type="button" className="tt-btn" disabled={!!reviewer || editor.isActive("table")} onClick={() => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}>{t("表格", "Table")}</button>
          <button type="button" className="tt-btn" disabled={!!reviewer} onClick={() => editor.chain().focus().insertContent({ type: "scholarlyPageBreak" }).run()}>{t("分页符", "Break")}</button>
          <button type="button" className="tt-btn" disabled={!!reviewer} onClick={() => setTocPanel({id:null, manuscriptId})}>{t("目录", "Table of contents")}</button>
          <button type="button" className="tt-btn" disabled={!!reviewer} onClick={() => setSectionPanel("insert")}>{t("分节符", "Section break")}</button>
          <button type="button" className="tt-btn" aria-pressed={showSymbols} onClick={() => setShowSymbols((v) => !v)}>{t("特殊符号", "Ω")}</button>
        </ManuscriptCommandMenu>
        <ManuscriptCommandMenu label={t("版式", "Layout")}>
          {citationContext && onCitationStyleChange && <label><span>{t("引文格式", "Citation style")}</span>
            <select className="tt-select" aria-label={t("引文格式", "Citation style")} value={citationContext.style} onChange={event => {
              const style = MANUSCRIPT_CITATION_STYLES.find(item => item === event.target.value);
              if (!style) return;
              onCitationStyleChange(style);
              setNoteStyle(linkedNotes ? { manuscriptId, offered: true } : null);
            }}>{MANUSCRIPT_CITATION_STYLES.map(style => <option key={style} value={style}>{MANUSCRIPT_STYLE_LABELS[style][zh ? "zh" : "en"]}</option>)}</select></label>}
          {citationContext && linkedNotes > 0 && <button type="button" className="tt-btn" onClick={() => void restyleNotes()}>{t("按引文格式更新注释…", "Match notes to the citation style…")}</button>}
          <button type="button" className="tt-btn" onClick={() => setSectionPanel("current")}>{t("分节与分栏", "Sections and columns")}</button>
          <label><span>{t("行距", "Line spacing")}</span><select className="tt-select" aria-label={t("行距", "Line spacing")} value={String(doc.pageSettings.lineSpacing)}
            onChange={(e) => updateWordPage(editor, { lineSpacing: Number(e.target.value) })}>
            {[...new Set([1, 1.25, 1.5, 1.75, 2, doc.pageSettings.lineSpacing])].sort((a,b) => a-b).map((ls) => <option key={ls} value={ls}>{Number(ls.toFixed(3))}×</option>)}
          </select></label>
          <label><span>{t("注释行距", "Note line spacing")}</span><select className="tt-select" aria-label={t("注释行距", "Note line spacing")} value={doc.pageSettings.noteLineSpacing ?? "inherit"}
            onChange={e => updateWordPage(editor, { noteLineSpacing:e.target.value === "inherit" ? "inherit" : Number(e.target.value) })}>
            <option value="inherit">{t("沿用样式", "Use note styles")}</option>
            {[...new Set([1, 1.25, 1.5, 1.75, 2, 3, ...(typeof doc.pageSettings.noteLineSpacing === "number" ? [doc.pageSettings.noteLineSpacing] : [])])].sort((a,b) => a-b).map(ls => <option key={ls} value={ls}>{Number(ls.toFixed(3))}×</option>)}
          </select></label>
          {(["footnoteNumberFormat","endnoteNumberFormat"] as const).map(key => {
            const label = key === "footnoteNumberFormat" ? t("脚注编号","Footnote numbering") : t("尾注编号","Endnote numbering");
            return <label key={key}><span>{label}</span>
              <select className="tt-select" aria-label={label} value={doc.pageSettings[key] ?? "decimal"}
                onChange={e => { if (isNoteNumberFormat(e.target.value)) updateWordPage(editor,{[key]:e.target.value}); }}>
                {noteNumberFormats.map(format => <option key={format} value={format}>{[1,2,3].map(n => formatRunningNumber(n,format)).join(", ")}</option>)}
              </select>
            </label>;
          })}
          <label><span>{t("纸型", "Paper size")}</span><select className="tt-select" aria-label={t("纸型", "Paper size")} value={typeof size === "string" ? size : "custom"}
            onChange={e => updateWordPage(editor, { pageSize:e.target.value === "Letter" ? "Letter" : "A4" })}>
            {typeof size !== "string" && <option value="custom">{paperLabel}</option>}
            <option disabled={!isPageMargins(margins,"A4")}>A4</option><option value="Letter" disabled={!isPageMargins(margins,"Letter")}>{t("美式信纸", "Letter")}</option>
          </select></label>
          <label><span>{t("页边距", "Page margins")}</span><select className="tt-select" aria-label={t("页边距", "Page margins")} value={preset ?? "custom"}
            onChange={e => updateWordPage(editor, { margins:marginPresets[e.target.value as keyof typeof marginPresets] })}>
            {!preset && <option value="custom">{t("原稿边距", "Original margins")}</option>}
            <option value="standard" disabled={!isPageMargins(marginPresets.standard,size)}>{t("标准边距", "Standard")}</option>
            <option value="narrow" disabled={!isPageMargins(marginPresets.narrow,size)}>{t("窄边距", "Narrow")}</option>
            <option value="binding" disabled={!isPageMargins(marginPresets.binding,size)}>{t("装订边距", "Binding")}</option>
          </select></label>
          <button type="button" className="tt-btn" aria-pressed={verticalMode} onClick={() => setVerticalMode((v) => !v)}>{t("竖排预览", "Vertical preview")}</button>
        </ManuscriptCommandMenu>
        {table && <button type="button" className="tt-btn" onClick={() => setTablePanel({manuscriptId,initial:table})}>{t("表格工具","Table tools")}</button>}
        {citationContext && <button type="button" className="tt-btn" aria-pressed={drawer === "cite"}
          onClick={() => setDrawer(drawer === "cite" ? null : "cite")}>{t("引用资料", "Cite sources")}</button>}
        </>}
        {collaboration ? <>
          <button type="button" className="tt-btn" aria-pressed={showFind} onClick={()=>setShowFind(v=>!v)}>{t("查找","Find")}</button>
          {collaboration.toolbar(editor)}
        </> : <ManuscriptCommandMenu label={t("审阅", "Review")}>
          <button type="button" className="tt-btn" aria-pressed={showFind} onClick={() => setShowFind((v) => !v)}>{t("查找替换", "Find")}</button>
          <button type="button" className="tt-btn" disabled={!v1Api?.getManuscriptReviewer || identifying} aria-pressed={!!reviewer}
            onClick={()=>void toggleTracking()}>{t("修订文字", "Track changes")}</button>
          <button type="button" className="tt-btn" aria-pressed={showReview} onClick={() => setDrawer(showReview ? null : "review")}>{t("批注与修订", "Review")}</button>
        </ManuscriptCommandMenu>}
        {onShare && <button type="button" className="tt-btn tt-share" onClick={event => onShare(event.currentTarget)}>{t("共享", "Share")}</button>}
        <button type="button" className="tt-btn tt-outline-toggle" aria-pressed={showToc} onClick={() => setShowToc(value => !value)}>{t("大纲", "Outline")}</button>
      </div>

      {writable && tablePanel?.manuscriptId === manuscriptId &&
        <ResearchTableDialog {...{editor,doc,title,zh}} writing={writing} notes={notesById} citations={citationContext} initial={tablePanel.initial}
          noteSource={noteSource} close={() => { setTablePanel(null); editor.commands.focus(); }}/>}
      {writable && captionPanel && <WordCaptions
        key={JSON.stringify([manuscriptId,editor.state.selection.from,editor.state.selection.to])}
        editor={editor} blocks={doc.blocks} zh={zh} fail={captionError}
        close={()=>{setCaptionPanel(false);editor.commands.focus();}}/>}
      {writable && figurePanel?.manuscriptId === manuscriptId && (figurePanel.id === null || currentFigure?.type === "figure") &&
        <FigureDialog writing={currentFigure ? wordBlockContext(writing,doc.blocks.indexOf(currentFigure),currentFigure.id) : writing}
          doc={doc} zh={zh} current={currentFigure?.type === "figure" ? currentFigure : undefined}
          close={() => setFigurePanel(null)} apply={value => {
            applyAtomicBlock(editor, figurePanel.id, "image", "figure", value && Object.freeze({...value}), value?.id);
            setFigurePanel(null);
            editor.commands.focus();
          }}/>}
      {writable && tocPanel?.manuscriptId === manuscriptId && (tocPanel.id === null || currentToc?.type === "toc") &&
        <TocDialog writing={currentToc ? wordBlockContext(writing,doc.blocks.indexOf(currentToc),currentToc.id) : writing}
          blocks={doc.blocks} current={currentToc?.type === "toc" ? currentToc : undefined} zh={zh}
          close={() => { setTocPanel(null); editor.commands.focus(); }}
          apply={settings => { applyToc(editor, tocPanel.id, settings); setTocPanel(null); editor.commands.focus(); }} />}
      {writable && paragraphPanel && <WordParagraphSettings writing={writing} editor={editor} zh={zh}
        onClose={() => { setParagraphPanel(false); editor.commands.focus(); }} />}
      {writable && sectionPanel && <WordSections writing={writing} editor={editor} title={title} zh={zh} insert={sectionPanel === "insert"}
        onClose={() => { setSectionPanel(null); editor.commands.focus(); }} />}
      {writable && !reviewer && footnoteDraft !== null && <form className="tt-find-bar" onSubmit={event=>{event.preventDefault();insertFootnote();}}>
        <select aria-label={t("注释位置","Note placement")} value={notePlacement} onChange={e=>setNotePlacement(e.target.value === "endnote" ? "endnote" : "footnote")}>
          <option value="footnote">{t("脚注","Footnote")}</option><option value="endnote">{t("尾注","Endnote")}</option>
        </select>
        {preceding.size > 0 && !footnoteDraft &&
          <select aria-label={t("交叉引用", "Cross-reference")} value="" onChange={event => insertFootnote(event.target.value)}>
            <option value="" disabled>{t("引用前文注释", "Refer to an earlier note")}</option>
            {footnotesList.filter(note => preceding.has(note.id)).map(note =>
              <option key={note.id} value={note.id}>[{formatNoteNumber(note.number,note.placement,doc.pageSettings)}] {note.text.slice(0, 24)}</option>)}
          </select>}
        <label>{notePlacement === "endnote" ? t("尾注内容","Endnote text") : t("脚注内容","Footnote text")} <input autoFocus maxLength={20000} value={footnoteDraft} onChange={event=>setFootnoteDraft(event.target.value)} /></label>
        <button type="submit" className="tt-btn" disabled={!footnoteDraft.trim()}>{notePlacement === "endnote" ? t("插入尾注","Insert endnote") : t("插入脚注","Insert footnote")}</button>
        <button type="button" className="tt-btn" onClick={()=>{setFootnoteDraft(null);editor.commands.focus();}}>{t("取消","Cancel")}</button>
      </form>}

      {writable && showSymbols && (
        <div className="tt-find-bar">
          <span>{t("学术符号：", "Symbols:")}</span>
          {SPECIAL_CHARS.map((ch) => (
            <button key={ch} type="button" className="tt-btn" onClick={() => editor.chain().focus().insertContent(ch).run()}>{ch}</button>
          ))}
        </div>
      )}

      {showFind && (
        <div className="tt-find-bar" role="search" aria-label={t("查找正文", "Find in manuscript")}>
          <input ref={findInput} autoFocus dir="auto" aria-label={t("查找内容", "Find text")} placeholder={t("查找内容…", "Find…")}
            value={findQuery} onChange={(e) => setFindQuery(e.target.value)} onKeyDown={(event) => {
              if (event.key !== "Enter" || isImeKey(event.nativeEvent)) return;
              event.preventDefault();
              (event.shiftKey ? findPrev : findNext)(editor.state, editor.view.dispatch);
            }} />
          <output>{findQuery && t(String(matchCount) + " 处匹配", matchCount === 1 ? "1 match" : matchCount + " matches")}</output>
          <button type="button" className="tt-btn" disabled={!matchCount} onClick={() => findPrev(editor.state, editor.view.dispatch)}>{t("上一处", "Previous")}</button>
          <button type="button" className="tt-btn" disabled={!matchCount} onClick={() => findNext(editor.state, editor.view.dispatch)}>{t("下一处", "Next")}</button>
          {writable && <><input dir="auto" aria-label={t("替换为", "Replace with")} placeholder={t("替换为…", "Replace with…")} value={replaceText} onChange={(e) => {setReplaceText(e.target.value);setUnsafeMatch(false);}} />
          <button type="button" className="tt-btn" disabled={!matchCount || findQuery===replaceText} onClick={() => runReplace(false)}>{t("替换", "Replace")}</button>
          <button type="button" className="tt-btn" disabled={!matchCount || findQuery===replaceText} onClick={() => runReplace(true)}>{t("全部替换", "Replace all")}</button></>}
          {unsafeMatch && <span role="alert">{t("未替换。所选文字跨越链接或格式不明确，请缩小查找范围。",
            "No changes made. The selection crosses a link or has ambiguous formatting. Try a shorter phrase.")}</span>}
          <button type="button" className="tt-btn" aria-label={t("关闭查找", "Close find")} onClick={() => { setShowFind(false); editor.commands.focus(); }}>×</button>
        </div>
      )}

      <div className="tt-workspace-body">
        {showToc && (
          <aside className="tt-toc-sidebar" aria-label={t("自动目录", "Auto Table of Contents")}>
            <strong>{t("文稿大纲", "Outline")}</strong>
            {toc.length === 0 ? <p style={{ opacity: 0.65 }}>{t("添加 H1/H2/H3 标题即可自动生成目录。", "Add H1/H2/H3 headings to generate TOC.")}</p> : (
              <ul style={{ listStyle: "none", padding: 0, margin: "8px 0 0" }}>
                {toc.map((h) => (
                  <li key={h.id} style={{ paddingLeft: (h.level - 1) * 12, marginBottom: 4 }}>
                    <button type="button" className="tt-btn" onClick={() => jumpToHeading(editor, h.id)}>{h.text}</button>
                  </li>
                ))}
              </ul>
            )}
          </aside>
        )}

        <div className="tt-canvas-scroll">
          <div
            className={`tt-a4-page${verticalMode ? " is-vertical" : ""}`}
            style={{
              width: `min(${sheet.width / 20}pt, 100%)`,
              minHeight: `${sheet.height / 20}pt`,
              padding: marginPadding,
              fontFamily: fontStack ? fontStack + ", serif" : undefined,
              "--manuscript-indent": `${doc.pageSettings.firstLineIndentChars}em`,
              "--manuscript-space-before": `${spacing.before / 20}pt`,
              "--manuscript-space-after": `${spacing.after / 20}pt`,
              fontSize: `${doc.pageSettings.fontSizePt}pt`,
              lineHeight: doc.pageSettings.lineSpacing,
            } as CSSProperties}
          >
            <style>{academicEditorCss(doc.pageSettings)}</style>
            {showManuscriptTitle(doc) && title.trim() && <h1 className="tt-page-header">{onTitleChange
              ? <DraftTitle title={title} label={t("文稿名称", "Draft name")} focus={titleFocus} onFocused={onTitleFocused} onChange={onTitleChange}
                onDone={() => editor.commands.focus("start")}/> : title}</h1>}

            <div className="tt-prosemirror-host"
              onMouseDownCapture={event=>{
                if (event.button===0 && (!editor.isEditable || event.ctrlKey || event.metaKey) &&
                    captionLink(event.target)) {
                  event.preventDefault();
                  event.stopPropagation();
                }
              }}
              onClickCapture={event=>{
                const link=captionLink(event.target);
                if (!link || (editor.isEditable && !event.ctrlKey && !event.metaKey && event.detail!==0)) return;
                event.preventDefault();
                event.stopPropagation();
                followCaptionLink(editor,link);
              }}
              onKeyDownCapture={event=>{
                if (event.key!=="Enter" || isImeKey(event.nativeEvent)) return;
                const link=captionLink(event.target);
                if (!link) return;
                event.preventDefault();
                event.stopPropagation();
                followCaptionLink(editor,link);
              }}
            >
              <TocContext.Provider value={{blocks:doc.blocks, zh, edit:id => setTocPanel({id, manuscriptId})}}>
                <FigureContext.Provider value={{zh, edit:id => setFigurePanel({id, manuscriptId})}}>
                  <EditorContent editor={editor} />
                </FigureContext.Provider>
              </TocContext.Provider>
            </div>

            {footnotesList.length > 0 && (
              <section className="tt-footnotes-box" aria-label={t("文稿注释", "Manuscript notes")}>
                {footnotesList.map(fn => {
                  const source=noteSource?.(fn);
                  const label = formatNoteNumber(fn.number,fn.placement,doc.pageSettings);
                  return <div key={fn.id} className="tt-note-row" data-note-kind={fn.placement ?? "footnote"}
                    style={{fontSize: fn.noteFormat?.fontSizePt ? `${fn.noteFormat.fontSizePt}pt` : undefined}} ref={row => {
                    if (row) noteRows.current.set(fn.id, row);
                    else noteRows.current.delete(fn.id);
                  }}>
                    <button type="button" className="tt-note-return" onClick={() => returnToReference(fn.id)}
                      title={t("返回正文", "Back to text")}
                      aria-label={fn.placement === "endnote" ? t(`返回正文尾注 ${label}`, `Back to endnote ${label} in text`) : t(`返回正文脚注 ${label}`, `Back to footnote ${label} in text`)}>
                      {fn.placement === "endnote" ? t("尾注 ", "Endnote ") : ""}[{label}]</button>
                    {!writable || reviewer ? <span>{fn.text}</span> : fn.layout ? <StructuredFootnote layout={fn.layout} zh={zh} onChange={(text, layout) => updateFootnoteText(fn.id, text, layout)} /> :
                    <textarea className="tt-note-text" rows={1} value={fn.text} onChange={(e) => updateFootnoteText(fn.id, e.target.value)}
                      aria-label={fn.placement === "endnote" ? t(`尾注 ${label}`, `Endnote ${label}`) : t(`脚注 ${label}`, `Footnote ${label}`)} />}
                    {externalSourceLink(fn.sourceLink,fn.text,!!source)}
                    {source && <button type="button" className="tt-note-source" onClick={source.open}>{source.label}</button>}
                  </div>;
                })}
              </section>
            )}

          </div>
        </div>

        {drawer === "cite" && citationContext && <WordCitationDrawer {...citationContext} {...{ editor, doc, zh, manuscriptId }}
          onResearchTable={() => setTablePanel({manuscriptId,initial:table})}
          onOpenSourcePage={onJumpToSource} onClose={() => { setDrawer(null); editor.commands.focus(); }} />}
        {collaboration?.panel}
        {!collaboration && showReview && (
          <aside className="tt-review-drawer" aria-label={t("批注与修订", "Comments & Track Changes")}>
            {revisionHistory}
            <ManuscriptWordReview activeMark={activeMark} onLocate={setPrivateReview} key={JSON.stringify([accountId,manuscriptId])} editor={editor}
              mine={{comments:new Set([...(authoredReview?.comments ?? []),...created.comments]),
                revisions:new Set([...(authoredReview?.revisions ?? []),...created.revisions])}}
              review={doc.wordReview ?? {comments:[],revisions:[]}} blocks={doc.blocks} zh={zh}
              {...(v1Api?.getManuscriptReviewer && {verifiedReviewer})}
              {...(v1Api && manuscriptId && {history:{api:v1Api,manuscriptId}})} />
          </aside>
        )}
      </div>

      <footer className="tt-statusbar">
        <span>{editor.storage.characterCount.characters().toLocaleString()} {t("字符", "characters")} · {stats.wordCount.toLocaleString()} {t("字", "words")} · {stats.footnoteCount} {t("条注释", "notes")}</span>
        <span>{paperLabel} · {t("连续编辑", "Continuous editing")}{citationLabel && ` · ${citationLabel}`}</span>
        {saveStatus}
      </footer>
    </div>
  );
}
