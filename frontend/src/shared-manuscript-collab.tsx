import { formatNoteNumber } from "@academiccloud/compute-contracts/manuscript-page-layout";
import { ChatIcon, PencilIcon } from "./icons.tsx";
import {usePublishAssistantContext} from "./assistant-context.tsx";
import type {Editor} from "@tiptap/core";
import type {Transaction} from "@tiptap/pm/state";
import {ReplaceStep} from "@tiptap/pm/transform";
import {TiptapWordEditor} from "./tiptap-word-editor.tsx";
import {writingSourceAction,writingSourcePage,writingSourceTarget,type NoteSourceAction,type OpenSourcePageTarget} from "./writing-source-navigation.ts";
import {wordTextTarget} from "./manuscript-word-tracking.ts";
import {readSharedWordSelection,scrollSharedWordReview,updateSharedWordReview} from "./shared-word-review.ts";
import { movedCommentNotice } from "./manuscript-print-input.ts";
import { ReviewContext, WordReviewPosition } from "./word-review-position.tsx";
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  type ResearchCell, validResearchMetadata, researchTableEdit, validManuscriptTocSettings, type ManuscriptBlockNode, manuscriptCellText, validManuscriptTableGrid, type ManuscriptFootnoteRun, type ManuscriptInlineNode, type ManuscriptTableCell,
} from "@academiccloud/compute-contracts/manuscript-types";
import { desktopHost, type DesktopSharedDraft } from "./desktop-host.ts";
import { describeWordFormatChange } from "./manuscript-word-format.ts";
import { FigurePreview } from "./manuscript-figure.tsx";
import { tocDescription } from "./manuscript-toc.tsx";
import { allDocumentFootnotes, applyTextEditToInlineNodes, researchStatusLabels } from "./manuscript-editor-utils.ts";
import { ApiError, type AcademicCloudApi } from "./api.ts";
import { markDiscussionRead } from "./discussion-unread.ts";
import { sharedWordDocument, snapshotEdits, recoverEdits, useManuscriptEdits, useSharedProtection, type Pending } from "./shared-manuscript-edits.ts";
import type {
  ContributionLedgerEntry, SharedManuscriptEditionView,
  SharedManuscriptRevisionView, SharedManuscriptSuggestionView,
} from "./scholarly-v2-api.ts";

type Block = SharedManuscriptEditionView["document"]["blocks"][number];
type ReviewTarget = NonNullable<DesktopSharedDraft["reviewTarget"]>;
type TextField = { coordinate?: {item?:number;row?:number;column?:number;cellId?:string}; label: string; value: string; change: (value: string) => Block };
const inlineNodes = (value: unknown): value is readonly ManuscriptInlineNode[] =>
  Array.isArray(value) && value.every(node => node && (node.type === "text" || node.type === "footnote") && typeof node.text === "string");

function revisionLabel(revision: SharedManuscriptRevisionView, zh: boolean) {
  if (revision.restoredFromRevision) return (zh ? "恢复自 v" : "Restored from v") + revision.restoredFromRevision;
  if (revision.revision === 1 && revision.summary === "首次明确共享整篇协作稿") return zh ? "初稿" : "First edition";
  if (revision.summary === "协同修订") return zh ? "协同修订" : "Collaborative edit";
  const summary=revision.reviewOrigin==="agent" ? revision.summary.replace(/ · AI$/u,"") : revision.summary;
  if (summary==="采纳修改建议" || summary.startsWith("采纳修改建议 (")) return zh ? "采纳修改建议" : "Accepted suggestion";
  if (zh) return summary;
  const word=/^(接受|拒绝) Word (插入|删除|移动(?:修订)?|字符格式修订)(段落标记)?( · AI)?$/u.exec(summary);
  if (word) {
    const action=word[1]==="接受" ? "Accepted " : "Rejected ";
    const kind=word[2]==="插入" ? "insertion" : word[2]==="删除" ? "deletion" : word[2]?.startsWith("移动") ? "move" : "formatting change";
    return action+(word[3] ? "paragraph break " : "")+kind+(word[4] ?? "");
  }
  const thread=/^(解决|重新打开) Word 批注( · AI)?$/u.exec(summary);
  if (thread) return (thread[1]==="解决" ? "Resolved" : "Reopened")+" Word comment"+(thread[2] ?? "");
  return summary;
}

type SharedNote = { field: string; run: ManuscriptFootnoteRun };
type NoteIndex = ReadonlyMap<string, {number:string; text:string}>;

function noteLabel({field, run}: SharedNote, numbers: NoteIndex, zh: boolean, includeText=true) {
  const kind = run.placement === "endnote" ? (zh ? "尾注" : "Endnote") : (zh ? "脚注" : "Footnote");
  const number = run.lockedReferenceText ?? numbers.get(run.referenceTo ?? run.id)?.number ?? "?";
  const prefix = run.referenceTo ? (zh ? "交叉引用 · " : "Cross-reference · ") : "";
  return `${field} · ${prefix}${kind} ${number}${includeText && run.text ? " · " + run.text : ""}`;
}

function sharedToc(block: Block) {
  if (block.type !== "toc") return;
  const {minLevel, maxLevel, pageNumbers, hyperlinks} = block;
  const settings = {minLevel, maxLevel, pageNumbers, hyperlinks};
  return validManuscriptTocSettings(settings) ? settings : undefined;
}

type TableCell = {field: TextField; span: number; meta: ResearchCell | undefined; notes: SharedNote[]};
type SharedGrid = {caption:TextField | undefined; header:boolean; rows:TableCell[][]};
function TableFields({grid, numbers, zh, render}: {
  grid:SharedGrid; numbers:NoteIndex; zh:boolean; render:(field:TextField)=>React.ReactNode;
}) {
  const [expanded,setExpanded] = useState<string>();
  const row = (cells:TableCell[], index:number) => {
    const heading = grid.header && index===0;
    const Cell = heading ? "th" : "td";
    return <tr key={index}>{cells.map(({field,span,meta,notes}) => {
      const status = meta && meta.status!=="label" ? researchStatusLabels[meta.status][zh ? 0 : 1] : "";
      return <Cell key={meta?.id ?? field.label} colSpan={span} scope={heading ? "col" : undefined}>
        {render(field)}
        {(status || meta?.manual || notes.length>0) && <div className="shared-cell-source">
          {status && <span>{status}</span>}
          {meta?.manual && <span title={zh ? "已保护人工校订" : "Manual correction protected"}>{zh ? "已保护" : "Protected"}</span>}
          {notes.map(note=>{
            const {run}=note;
            const target=numbers.get(run.referenceTo ?? run.id);
            return <button type="button" key={run.id} aria-expanded={expanded===run.id}
              aria-label={noteLabel(note,numbers,zh,false)}
              onClick={()=>setExpanded(expanded===run.id ? undefined : run.id)}>
              [{run.lockedReferenceText ?? target?.number ?? "?"}]
            </button>;
          })}
        </div>}
        {notes.map(({run})=>run.id===expanded && <p key={run.id} className="shared-cell-quote">
          {numbers.get(run.referenceTo ?? run.id)?.text || (zh ? "未找到原注" : "Original note unavailable")}
        </p>)}
      </Cell>;
    })}</tr>;
  };
  return <div className="shared-table-scroll">
    <table aria-label={grid.caption?.value || (zh ? "文稿表格" : "Manuscript table")}>
      {grid.caption && <caption>{render(grid.caption)}</caption>}
      {grid.header && grid.rows[0] && <thead>{row(grid.rows[0],0)}</thead>}
      <tbody>{grid.rows.map((cells,index) => grid.header && index===0 ? null : row(cells,index))}</tbody>
    </table>
  </div>;
}

function BlockPreview({block, zh, numbers}: {block: Block; zh: boolean; numbers: NoteIndex}) {
  const toc = sharedToc(block);
  if (block.type === "figure") return <FigurePreview figure={block} zh={zh}/>;
  if (toc) return <p>{tocDescription(toc, zh)}</p>;
  const {fields, notes, grid} = blockEditor(block, zh);
  if (grid) return <TableFields grid={grid} numbers={numbers} zh={zh} render={field=>field.value}/>;
  return <>
    {fields.map(field => <p key={field.label}>{fields.length > 1 && <strong>{field.label} · </strong>}{field.value}</p>)}
    {notes.map((note, index) => <small key={index}>{noteLabel(note, numbers, zh)}</small>)}
  </>;
}

function blockEditor(block: Block, zh: boolean) {
  const fields: TextField[] = [];
  const notes: SharedNote[] = [];
  let grid: SharedGrid | undefined;
  const term = (cn: string, en: string) => zh ? cn : en;
  function paragraph(label: string, runs: readonly ManuscriptInlineNode[], update: (runs: readonly ManuscriptInlineNode[]) => Block) {
    fields.push({label, value: manuscriptCellText(runs),
      change: value => update(applyTextEditToInlineNodes(runs, value))});
    for (const run of runs) if (run.type === "footnote") notes.push({field: label, run});
  }

  if (["paragraph", "heading", "blockquote"].includes(block.type ?? "") && inlineNodes(block.children)) {
    const label = block.type === "heading" ? term("标题", "Heading") :
      block.type === "blockquote" ? term("引文", "Quotation") : term("段落", "Paragraph");
    paragraph(label, block.children, children => ({...block, children}));
    return {fields, notes, replaceable: true};
  }
  if (block.type === "list" && Array.isArray(block.items) && block.items.every(inlineNodes)) {
    const items = block.items;
    items.forEach((item, index) => { paragraph(term("列表项", "List item") + " " + (index + 1), item,
      runs => ({...block, items: items.map((prev, i) => i === index ? runs : prev)})); fields.at(-1)!.coordinate={item:index}; });
  } else if (block.type === "table" && Array.isArray(block.rows) &&
      block.rows.every(row => Array.isArray(row) && row.every(cell => typeof cell === "string" || inlineNodes(cell)))) {
    const rows: ManuscriptTableCell[][] = block.rows;
    const {columnWidthsTwips, columnSpans} = block;
    const spans = Array.isArray(columnSpans) && validManuscriptTableGrid({rows, columnWidthsTwips, columnSpans})
      ? columnSpans : undefined;
    if (typeof block.caption === "string") fields.push({label: term("表题", "Caption"), value: block.caption, change: caption => ({...block, caption})});
    const research = validResearchMetadata(block.research,rows) ? block.research : undefined;
    const caption=fields[0];
    const gridRows=rows.map((row, r) => {
      let column = 1;
      return row.map((cell, c):TableCell => {
        const label = zh ? `第 ${r + 1} 行第 ${column} 列` : `Row ${r + 1}, column ${column}`;
        const span=spans?.[r]?.[c] ?? 1;
        column += span;
        const firstNote=notes.length;
        const change = (value: ManuscriptTableCell) => {
          const changed = rows.map((cells, i) => i === r ? cells.map((old, j) => j === c ? value : old) : cells);
          if (research) {
            const next = researchTableEdit({type:"table",id:block.id,headerRow:block.headerRow === true,rows:changed,research},
              {op:"cell",row:r,column:c,manual:true},"human",() => crypto.randomUUID());
            return {...block,rows:changed,research:next.research};
          }
          return {...block,rows:changed};
        };
        if (typeof cell === "string") fields.push({label, value: cell, change});
        else paragraph(label, cell, change);
        const meta=research?.cells[r]?.[c];
        fields.at(-1)!.coordinate={row:r,column:c,...(meta && {cellId:meta.id})};
        return {field:fields.at(-1)!,span,meta,notes:notes.slice(firstNote)};
      });
    });
    grid={caption,header:block.headerRow===true,rows:gridRows};
  } else if (typeof block.text === "string" && !block.children && !block.items && !block.rows && block.type !== "figure" && block.type !== "page_break" && block.type !== "toc") {
    fields.push({label: term("段落", "Paragraph"), value: block.text, change: text => ({...block, text})});
    return {fields, notes, replaceable: true};
  }
  return {fields, notes, grid, replaceable: false};
}

// Clip only the surrounding text, keeping the entire review range intact.
function passageContext(left:string,right:string,content:React.ReactNode) {
  return <blockquote><ReviewContext left={left} right={right}>{content}</ReviewContext></blockquote>;
}

type TrackedTarget = ReviewTarget & {trackedSource:string;anchor:NonNullable<ReviewTarget["anchor"]>;quoteText:string};
function trackedTarget(target:ReviewTarget|undefined):target is TrackedTarget {
  return target?.trackedSource!==undefined && !!target.anchor && target.quoteText!==undefined;
}
function trackedField(field:TextField, target:TrackedTarget) {
  const c=field.coordinate,a=target.anchor;
  return c?.item===a.item && c?.row===a.row && c?.column===a.column && c?.cellId===a.cellId;
}
function proposedReading(target:TrackedTarget, text:string) {
  const {trackedSource,anchor}=target;
  return trackedSource.slice(0,anchor.start)+text+trackedSource.slice(anchor.end);
}

function changeKind(target:TrackedTarget, text:string) {
  return !target.quoteText ? "insert" : !text ? "delete" : "replace";
}

function changeLabel(kind:"insert"|"delete"|"replace",zh:boolean) {
  if (kind==="insert") return zh?"建议插入":"Proposed insertion";
  if (kind==="delete") return zh?"建议删除":"Proposed deletion";
  return zh?"建议替换":"Proposed replacement";
}

function trackedPreview(target:TrackedTarget,text:string,zh:boolean) {
  const {trackedSource,anchor:{start,end},quoteText}=target;
  return <div data-span-preview="">
    {changeLabel(changeKind(target,text),zh)}
    {passageContext(trackedSource.slice(0,start),trackedSource.slice(end),<><del>{quoteText}</del><ins>{text}</ins></>)}
  </div>;
}

function reviewPoint(s:SharedManuscriptSuggestionView) {
  return !s.detached && !s.parentId && s.status!=="withdrawn" && s.anchor && !s.anchor.endBlockId &&
    s.anchor.start===s.anchor.end && (s.kind==="comment" || (s.kind==="delete" && s.status==="accepted"));
}

export function SharedManuscriptCollabPanel(props: PanelProps) {
  return <SharedEditor key={JSON.stringify([props.accountId, props.sharedId, props.directEditionId])} {...props} />;
}

// The project directory can unmount the editor while revalidating. Only its
// current account's mounted parent holds this draft, never browser storage.
export type ProjectManuscriptDraft = {
  reopen: boolean;
  reviewTarget: ReviewTarget | undefined;
  accountId: string; sharedId: string; editionId: string; scope: string;
  draft: Pending | null; editSummary: string; page: number;
  sugBlockId: string; sugText: string; sugRationale: string; commentOnly: boolean;
};
type PanelProps = {
  renderWorkspace?: (content:React.ReactNode,leave:()=>void)=>React.ReactNode;
  visible?: boolean;
  recovery?: React.RefObject<ProjectManuscriptDraft | null>;
  retainProject?: (sharedId:string) => void;
  onSuspendedChange?: (suspended: boolean) => void;
  api: AcademicCloudApi;
  accountId: string;
  sharedId: string | null;
  sharedProjectTitle?: string;
  material?: {fileId:string;sourceId:string};
  onOpen?: (target:OpenSourcePageTarget)=>void;
  directEditionId?: string;
  initialEditionId?: string | undefined;
  onAccessLost?: (offline: boolean) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onProtectionChange?: (sealed:boolean) => void;
  privateManuscripts?: ReadonlyArray<{ id: string; title: string }>;
  visibleManuscriptIds?: readonly string[];
  zh?: boolean;
};

function SharedEditor({
  api,
  accountId,
  sharedId,
  directEditionId, initialEditionId, sharedProjectTitle, material, onOpen, visible = true,
  recovery, retainProject, renderWorkspace,
  onSuspendedChange,
  onDirtyChange,
  onProtectionChange,
  onAccessLost,
  privateManuscripts = [],
  visibleManuscriptIds,
  zh = true,
}: PanelProps) {
  const t = (cn: string, en: string) => (zh ? cn : en);
  const v2 = api.scholarlyV2;
  const [loadedEditions, setEditions] = useState<SharedManuscriptEditionView[]>([]);
  const editions = visibleManuscriptIds ? loadedEditions.filter(edition => visibleManuscriptIds.includes(edition.id)) : loadedEditions;
  const accessKey = visibleManuscriptIds && [...visibleManuscriptIds].sort().join(",");
  const [activeId, setActiveId] = useState<string>("");
  const [revisions, setRevisions] = useState<SharedManuscriptRevisionView[]>([]);
  const [contributions, setContributions] = useState<ContributionLedgerEntry[]>([]);
  const reviewHead = useRef("");
  const [suspended, setSuspended] = useState(false);
  const editor = useRef<HTMLElement>(null);
  const [word,setWord]=useState<Editor|null>(null);
  const cursor=useRef<{from:number;to:number}|null>(null);
  const initial=useRef(initialEditionId);
  const threadNodes=useRef(new Map<string,HTMLElement>());
  const [jump,setJump]=useState<{id:string;to:"thread"|"text"}>();
  const [offlineDraft,setOfflineDraft] = useState(false);
  const [restored,setRestored] = useState(false);
  const [suggestions, setSuggestions] = useState<SharedManuscriptSuggestionView[]>([]);
  const publication = useRef<{source: string; revision: number; id: string} | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [publishSelection, setPublishSourceId] = useState("");
  const publishSourceId = privateManuscripts.find(ms => ms.id === publishSelection)?.id ?? privateManuscripts[0]?.id ?? "";
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyDepth, setHistoryDepth] = useState(8);
  const [page, setPage] = useState(0);
  const reads = useRef(0);
  const [reviewOpen,setReviewOpen]=useState(!!initialEditionId);
  const reviewInput=useRef<HTMLInputElement>(null);
  const [submitting,setSubmitting]=useState(false);
  const [reviewTarget,setReviewTarget] = useState<ReviewTarget>();
  const [trackingEdition,setTrackingEdition]=useState("");
  const tracked=trackedTarget(reviewTarget) ? reviewTarget : undefined;
  const [locatedThread,setLocatedThread] = useState<string>();
  const [sugBlockId, setSugBlockId] = useState("");
  const [sugText, setSugText] = useState("");
  const [commentOnly, setCommentOnly] = useState(false);
  const [sugRationale, setSugRationale] = useState("");
  const [notice, setNotice] = useState("");
  const [comparison,setComparison]=useState<{edition:string;revision:number;version:number;message:string}>();
  const [error, setError] = useState("");

  const active = editions.find((e) => e.id === activeId);
  const refreshReview=useRef(false);
  function replaceEdition(edition: SharedManuscriptEditionView,withReviews=false) {
    if (active?.id===edition.id && edition.revision>active.revision) {
      setLocatedThread(undefined);
      refreshReview.current=!withReviews;
    }
    setNotice("");
    setEditions(list => list.map(item => item.id === edition.id && item.revision <= edition.revision ? edition : item));
  }

  function suspend() {
    setOfflineDraft(false);
    ++reads.current;
    edits.pause();
    if (!tracked && (sugText || sugRationale)) setReviewOpen(true);
    setSuspended(true);
  }
  function loseAccess(offline: boolean) {
    if (offline && active) return suspend();
    ++reads.current;
    setOfflineDraft(false);
    if (recovery && !offline) recovery.current = null;
    if (!offline) protection.discard();
    setSuspended(false);
    reviewHead.current = "";
    edits.reset();
    setTrackingEdition("");
    setReviewTarget(undefined);
    setLoadedReviews(undefined); setComparison(undefined);
    setEditions([]); setActiveId(""); setSuggestions([]); setRevisions([]); setContributions([]);
    setSugText(""); setSugRationale(""); setNotice("");
    if (onAccessLost) onAccessLost(offline);
    else setError(offline ? t("请重新连接后打开协作稿。", "Reconnect to open the manuscript.") :
      t("协作稿的访问权限已变更。", "Your access to this manuscript has changed."));
  }

  const edits = useManuscriptEdits(v2, accountId, active, edition=>replaceEdition(edition), loseAccess, suspended, restored);
  const { draft, saving, summary: editSummary, setSummary: setEditSummary } = edits;
  useLayoutEffect(() => { onSuspendedChange?.(suspended && !offlineDraft); }, [suspended, offlineDraft, onSuspendedChange]);
  const [loadedReviews, setLoadedReviews] = useState<Pick<SharedManuscriptEditionView,"id"|"activity">>();
  const canEdit = active?.permission==="edit" || (sharedId!==null && !active?.permission);
  const canComment = canEdit || active?.permission === "comment";
  const tracking=canComment && !!active && (!!tracked || trackingEdition===active.id);
  const dirty = Boolean(draft || saving || tracked || sugText.trim() || sugRationale.trim() || editSummary.trim());
  const snapshot = useMemo<DesktopSharedDraft|null>(() => {
    if (!dirty || !active || !desktopHost()?.manuscripts?.beginShared) return null;
    return {
      ...snapshotEdits(draft,active),
      editSummary,page,sugBlockId,sugText,sugRationale,commentOnly,...(reviewTarget && {reviewTarget}),
    };
  },[dirty,active,draft,editSummary,page,sugBlockId,sugText,sugRationale,commentOnly,reviewTarget]);
  const protection = useSharedProtection(accountId,active,snapshot,saved=>{
    if (!active || dirty) return;
    const pending = recoverEdits(saved, active);
    edits.resume(active,pending);
    setEditSummary((saved.document || saved.changes.length) && !pending ? "" : saved.editSummary);
    setReviewTarget(saved.reviewTarget); setPage(saved.page); setSugBlockId(saved.sugBlockId);
    setCommentOnly(saved.commentOnly); setSugText(saved.sugText); setSugRationale(saved.sugRationale);
    if (trackedTarget(saved.reviewTarget)) { setTrackingEdition(active.id); setReviewOpen(true); }
    else if (saved.sugText || saved.sugRationale) setReviewOpen(true);
    setRestored(true);
  },()=>loseAccess(false));
  // While the grant is checked the private tab underneath must not be the assistant target.
  usePublishAssistantContext({module:"research",wordPending:true},55,visible && (!!directEditionId || !!active));
  const read = api.manuscripts?.shared?.discussions?.read;
  const reviewsVisible = reviewOpen;
  // Keep the current row in place after a decision. Regroup on the next visit.
  const [reviewGroups,setReviewGroups]=useState<Map<string,boolean>>();
  useLayoutEffect(()=>{
    setReviewGroups(undefined);
  },[reviewsVisible,active?.id,accessKey,suspended]);
  const {threads,pendingCount}=useMemo(()=>{
    const first:SharedManuscriptSuggestionView[]=[], history:SharedManuscriptSuggestionView[]=[];
    let pendingCount=0;
    for (const row of suggestions) {
      if (row.parentId && !row.detached) continue;
      const pending=!row.parentId && row.status==="open";
      if (pending) pendingCount++;
      ((reviewGroups?.get(row.id) ?? pending) ? first : history).push(row);
    }
    return {threads:first.concat(history),pendingCount};
  },[suggestions,reviewGroups]);
  const markVisibleRead = useEffectEvent(() => {
    if (!visible || !active || suspended || protection.status === "checking") return;
    if (active.invitation) markDiscussionRead(accountId, active.invitation, "invitation", active.id, read);
    if (reviewsVisible && loadedReviews?.id === active.id && loadedReviews.activity)
      markDiscussionRead(accountId, loadedReviews.activity, "manuscript", active.id, read);
  });
  useEffect(() => { markVisibleRead(); }, [visible, active, suspended, protection.status, accountId, read, reviewsVisible, loadedReviews]);
  useLayoutEffect(()=>{onProtectionChange?.(protection.status==="sealed");},[protection.status,onProtectionChange]);
  useLayoutEffect(()=>{
    if (!dirty) setRestored(false);
    else if (offlineDraft) setRestored(true);
  },[dirty,offlineDraft]);
  useLayoutEffect(()=>{
    if (offlineDraft && protection.status==="failed") suspend();
  },[offlineDraft,protection.status]);
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  useLayoutEffect(() => {
    if (!recovery || !active || !sharedId) return;
    const saved = recovery.current;
    if (saved && !dirty && saved.accountId === accountId && saved.sharedId === sharedId &&
        saved.editionId === active.id && saved.scope === active.accessScope) {
      recovery.current = null;
      edits.resume(active, saved.draft);
      setRestored(true);
      setReviewTarget(saved.reviewTarget);
      if (trackedTarget(saved.reviewTarget)) { setTrackingEdition(active.id); setReviewOpen(true); }
      else if (saved.sugText || saved.sugRationale) setReviewOpen(true);
      setEditSummary(saved.editSummary);
      setPage(saved.page); setSugBlockId(saved.sugBlockId); setCommentOnly(saved.commentOnly);
      setSugText(saved.sugText); setSugRationale(saved.sugRationale);
    }
  }, [active?.id, recovery]);
  useLayoutEffect(() => {
    if (!recovery || !active || !sharedId) return;
    // Focus may observe connectivity before the online event. Mask the text
    // immediately, but keep the open pane until fresh project data arrives.
    const reopen=offlineDraft || (suspended && recovery.current?.reopen === true);
    recovery.current = (dirty || reopen) && active.accessScope ? {
      reopen, accountId, sharedId, editionId:active.id, scope:active.accessScope,
      draft, editSummary, page, sugBlockId, sugText, sugRationale, commentOnly, reviewTarget,
    } : null;
  });

  async function refresh(preferredId = activeId || recovery?.current?.editionId || initial.current || "") {
    if (!v2) return;
    setError("");
    const generation = ++reads.current;
    const fetched = sharedId !== null ? await v2.listSharedManuscripts(sharedId, accountId) :
      directEditionId ? [await v2.getSharedEdition(accountId, null, directEditionId)] : [];
    if (generation !== reads.current) return;
    const list = visibleManuscriptIds ? fetched.filter(edition => visibleManuscriptIds.includes(edition.id)) : fetched;
    // A pending edition may have moved beyond the first page during disconnection.
    const stillListed = visibleManuscriptIds?.includes(preferredId) ?? (recovery?.current?.editionId === preferredId);
    if (preferredId && stillListed && !list.some(edition => edition.id === preferredId)) {
      const restored = await v2.getSharedEdition(accountId, sharedId, preferredId);
      if (generation !== reads.current) return;
      list.push(restored);
    }
    const same = list.find(item => item.id === active?.id);
    if (active && same && (active.accessScope !== same.accessScope || active.permission !== same.permission)) {
      loseAccess(false);
      return;
    }
    setEditions(list);
    const chosen = list.find((e) => e.id === preferredId) ?? (renderWorkspace ? null : list[0]);
    if (renderWorkspace && !chosen && active) { loseAccess(false); return; }
    if (chosen) {
      if (chosen.id!==active?.id) setReviewTarget(undefined);
      setActiveId(chosen.id);
      try {
        const reviews = await v2.listSharedManuscriptSuggestions(sharedId, chosen.id, accountId);
        if (generation === reads.current) {
          setSuggestions(reviews);
          setLoadedReviews(chosen.activity && {id:chosen.id, activity:chosen.activity});
        }
      } catch (error) {
        if (generation !== reads.current) return;
        if (error instanceof ApiError && [401,403,404].includes(error.status)) loseAccess(false);
        else suspend();
      }
    }
  }

  useEffect(() => {
    if (suspended || !active || !v2 || !historyOpen) return;
    let live = true;
    void Promise.all([
      v2.listSharedManuscriptRevisions(sharedId, active.id, accountId),
      v2.listSharedManuscriptContributions(sharedId, active.id, accountId),
    ]).then(([history, authors]) => {
      if (live) { setRevisions(history); setContributions(authors); }
    }).catch(() => {
      if (live) setError(t("无法加载版本记录。", "Could not load version history."));
    });
    return () => { live = false; };
  }, [active?.id, active?.revision, historyOpen, suggestions, v2, sharedId, accountId, suspended]);

  const checkForChanges = useEffectEvent(async (signal: AbortSignal) => {
    if (!active || !v2) return;
    const generation = reads.current;
    const stale = () => signal.aborted || generation !== reads.current;
    try {
      const head = await v2.manuscriptEditionAccess(accountId, active.id, sharedId);
      if (stale()) return;
      if (head.id !== active.id || head.accessScope !== active.accessScope ||
          (sharedId === null && (head.permission !== active.permission || head.invitation?.scope !== active.invitation?.scope))) {
        loseAccess(false);
        return;
      }
      const changed = suspended || head.revision > active.revision;
      const reviewKey = [active.id, head.revision, head.reviews, head.openReviews, head.reviewVersion].join("/");
      const reviewChanged = changed || (reviewHead.current ? reviewHead.current !== reviewKey :
        head.reviewVersion !== undefined || head.reviews !== suggestions.length ||
        head.openReviews !== suggestions.filter(s => s.status === "open").length);
      const [edition, reviews] = await Promise.all([
        changed ? v2.getSharedEdition(accountId, sharedId, active.id) : undefined,
        reviewChanged ? v2.listSharedManuscriptSuggestions(sharedId, active.id, accountId) : undefined,
      ]);
      if (stale()) return;
      if (edition) {
        if (edition.id !== active.id || edition.sharedId !== sharedId || edition.permission !== active.permission ||
            edition.accessScope !== active.accessScope || edition.invitation?.scope !== active.invitation?.scope) {
          loseAccess(false);
          return;
        }
        if (edition.revision < Math.max(active.revision, head.revision)) return;
        replaceEdition(edition,true);
        if (suspended) {
          edits.resume(edition);
          setSuspended(false);
        }
      }
      reviewHead.current = reviewKey;
      setComparison(previous=>previous?.version===head.reviewVersion ? previous : undefined);
      if (reviews) {
        setSuggestions(reviews);
        setLoadedReviews(head.activity && {id:head.id, activity:head.activity});
      } else {
        // Retry unconfirmed receipts on the existing access check, with the displayed review cursor.
        markVisibleRead();
      }
    } catch (error) {
      if (!stale()) loseAccess(!(error instanceof ApiError && [401,403,404].includes(error.status)));
    }
  });
  // Only an explicit disconnect may start local editing. A failed server
  // check stays locked until the next successful online verification.
  const lock = useEffectEvent(suspend);
  const closeSession = useEffectEvent(() => {
    // A local binding failure does not establish that a grant was revoked.
    // Release the handle on unmount without deleting the encrypted draft.
    suspend();
    onAccessLost?.(true);
  });
  useLayoutEffect(()=>{
    if (!offlineDraft || !word || word.isDestroyed || !cursor.current) return;
    const saved=cursor.current;
    cursor.current=null;
    if (saved.to<=word.state.doc.content.size) word.chain().setTextSelection(saved).focus().run();
  },[offlineDraft,word]);
  const startLocal = useEffectEvent(() => {
    const foreground = sharedId === null ? active?.id === directEditionId :
      retainProject && !window.document.hidden && editor.current && !editor.current.closest("[hidden], [inert]");
    const check = !suspended && !publishing && navigator.onLine === false && foreground && active?.sharedId === sharedId
      ? protection.checkSession() : null;
    if (check && sharedId && active) {
      retainProject?.(sharedId);
      setEditions([active]);
      setRevisions([]); setSuggestions([]); setContributions([]); setNotice(""); setError("");
    }
    cursor.current=check && word && !word.isDestroyed && word.isFocused ?
      {from:word.state.selection.from,to:word.state.selection.to} : null;
    suspend();
    return check;
  });
  const checkLocal = useEffectEvent(() => offlineDraft ? protection.checkSession() : null);
  useEffect(() => {
    if (!active || !v2?.manuscriptEditionAccess) return;
    let request: AbortController | undefined;
    let deadline: number | undefined;
    function cancel() {
      window.clearTimeout(deadline);
      request?.abort();
      request = undefined;
    }
    async function check() {
      if (request) return;
      if (!navigator.onLine) {
        const local = checkLocal();
        if (local) await verifyLocal(local);
        return;
      }
      setOfflineDraft(false);
      if (window.document.hidden || recovery?.current?.reopen) return;
      const current = request = new AbortController();
      deadline = window.setTimeout(expire, 12000);
      try { await checkForChanges(current.signal); }
      finally { if (request === current) cancel(); }
    }
    function expire() { cancel(); lock(); }
    async function verifyLocal(check: Promise<boolean>) {
      const current = request = new AbortController();
      deadline = window.setTimeout(expire, 4000);
      const valid = await check;
      if (current.signal.aborted) return;
      cancel();
      if (!valid) { closeSession(); return; }
      setOfflineDraft(navigator.onLine === false);
    }
    function disconnect() {
      if (request) { expire(); return; }
      const local = startLocal();
      if (local) void verifyLocal(local);
    }
    function online() {
      cancel();
      setOfflineDraft(false);
      void check();
    }
    // A decision, restore or local save can remap several other anchors.
    // Reuse the access poll immediately instead of leaving stale marks until the next tick.
    if (refreshReview.current) {
      refreshReview.current=false;
      reviewHead.current="";
      void check();
    }
    const timer = window.setInterval(check, 4000);
    window.addEventListener("offline", disconnect);
    window.addEventListener("online", online);
    window.addEventListener("focus", check);
    window.document.addEventListener("visibilitychange", check);
    return () => {
      cancel();
      window.clearInterval(timer);
      window.removeEventListener("offline", disconnect);
      window.removeEventListener("online", online);
      window.removeEventListener("focus", check);
      window.document.removeEventListener("visibilitychange", check);
    };
  }, [active?.id, active?.revision, v2]);

  useEffect(() => {
    if (!navigator.onLine && sharedId !== null) return;
    let current = true;
    if (visibleManuscriptIds && !visibleManuscriptIds.includes(activeId)) {
      setTrackingEdition("");
      setSuspended(false); setReviewTarget(undefined);
      edits.reset(); setSugText(""); setSugRationale(""); setSugBlockId(""); setPage(0);
      setRevisions([]); setSuggestions([]); setContributions([]); setNotice(""); setError("");
    }
    if (visibleManuscriptIds?.length === 0) { setEditions([]); setActiveId(""); }
    else void refresh().catch(error => {
      if (current) loseAccess(!(error instanceof ApiError && [401,403,404].includes(error.status)));
    });
    return () => {current = false; reads.current++;};
  }, [v2, accessKey]);

  const document = edits.document;
  const prepared=useMemo(()=>document && sharedWordDocument(document,zh),[document,zh]);
  const grant=active?.citationMaterial;
  const canOpen=visible && !!onOpen && active?.status==="active" && !suspended && !offlineDraft && !dirty &&
    !submitting && !edits.composing && !prepared?.legacy;
  const openRequest=useRef(0);
  useLayoutEffect(()=>()=>{openRequest.current++;},[active,canOpen,material?.fileId,material?.sourceId,v2]);
  const allowed=useMemo(()=>new Set(grant?.noteIds),[grant]);
  const noteSource:NoteSourceAction=note=>{
    const link=note.sourceLink;
    if (!canOpen || !sharedId || directEditionId || !active?.accessScope || active.sharedId!==sharedId ||
      !v2 || !onOpen || !material || !grant?.fileId || grant.fileId!==material.fileId || grant.sourceId!==material.sourceId ||
      !navigator.onLine || !allowed.has(note.id) || note.referenceTo || !link || link.fileId || link.sourceId) return;
    const {fileId,sourceId}=grant;
    const page=writingSourcePage(sourceId,link.physicalPage);
    if (!page) return;
    return {label:writingSourceAction(sourceId,page,zh),open:async()=>{
      const request=++openRequest.current;
      try {
        const latest=await v2.getSharedEdition(accountId,sharedId,active.id);
        if (request!==openRequest.current) return;
        const next=latest.citationMaterial;
        if (navigator.onLine && latest.id===active.id && latest.sharedId===sharedId && latest.revision===active.revision &&
          latest.accessScope===active.accessScope && latest.permission===active.permission && latest.status==="active" &&
          next?.fileId===fileId && next.sourceId===sourceId && next.noteIds.includes(note.id)) {
          const fresh=sharedWordDocument(latest.document,zh);
          const match=allDocumentFootnotes(fresh.doc).filter(item=>item.id===note.id);
          const current=match[0]?.sourceLink;
          if (!fresh.legacy && match.length===1 && current?.physicalPage===page && !current.fileId && !current.sourceId &&
            current.locator===link.locator && current.citationLabel===link.citationLabel && match[0]?.text===note.text) {
            onOpen({...writingSourceTarget(fileId,sourceId,page),returnToManuscript:true});
            return;
          }
        }
      } catch (error) {
        if (request!==openRequest.current) return;
        setNotice(error instanceof ApiError && [401,403,404].includes(error.status)
          ? t("无法访问这份原件，请重新打开共享课题。","Source unavailable. Reopen the shared project.")
          : t("暂时无法核对原件，请稍后重试。","Could not verify the source. Try again later."));
        return;
      }
      setNotice(t("协作稿或共享资料已变更，请重新打开协作稿。","The manuscript or shared material changed. Reopen the manuscript."));
    }};
  };
  const numbers = useMemo(() => {
    const index = new Map<string, {number:string; text:string}>();
    if (prepared && draft?.conflicts.length) {
      for (const note of allDocumentFootnotes(prepared.doc)) {
        index.set(note.id, {number:formatNoteNumber(note.number,note.placement,prepared.doc.pageSettings), text:note.text});
      }
    }
    return index;
  }, [prepared, draft?.conflicts.length]);
  useEffect(()=>{
    if (!word || word.isDestroyed) return;
    const clearThread=()=>setLocatedThread(undefined);
    word.on("selectionUpdate",clearThread);
    return ()=>{word.off("selectionUpdate",clearThread);};
  },[word]);
  const tail=reviewTarget?.anchor?.endBlockId;
  const staleSpan=!!reviewTarget && !tracked && reviewTarget.revision!==active?.revision;
  const selectedBlock=document?.blocks.find(block=>block.id===(reviewTarget?.blockId ?? sugBlockId));
  const canReplace=!!selectedBlock && !reviewTarget?.parentId && !tail && !!reviewTarget?.anchor &&
    reviewTarget.anchor.start<reviewTarget.anchor.end;
  useEffect(()=>{
    if (!word || !document || !active || word.isDestroyed) return;
    updateSharedWordReview(word,{blocks:document.blocks,revision:active.revision,zh,
      suggestions:draft || suspended || tracked ? [] : suggestions,
      activeId:reviewsVisible ? locatedThread : undefined,onSelect:id=>{
        setLocatedThread(id);setReviewOpen(true);setJump({id,to:"thread"});
      }});
  },[word,document,active,draft,suspended,tracked,suggestions,locatedThread,reviewsVisible,zh]);
  useEffect(()=>{
    if (!jump || !word || word.isDestroyed || suspended) return;
    if (jump.to==="thread") threadNodes.current.get(jump.id)?.scrollIntoView?.({block:"nearest"});
    else if (!scrollSharedWordReview(word,jump.id))
      setError(t("原文已改动，位置待核对","Passage changed. Check the original wording."));
    setJump(undefined);
  },[word,jump,suspended]);
  function commentSelection(ed:Editor) {
    if (!active || !document || !canComment || draft || saving || tracking || submitting) return;
    const target=readSharedWordSelection(ed,document.blocks);
    if (!target || !target.quoteText || target.quoteText.length>4000) {
      setError(t("请在正文中选择连续文字，最多 4000 字符。","Select a continuous passage of up to 4,000 characters."));return;
    }
    setError("");setNotice("");
    startReview({...target,revision:active.revision});
  }
  function nativeChange(item:SharedManuscriptSuggestionView) {
    return item.origin==="document" && item.kind!=="comment";
  }
  function byline(item:SharedManuscriptSuggestionView) {
    if (item.origin==="document" && !item.authorLogin) return t("文件署名 · ","File author · ")+(item.fileAuthor || t("未署名","Unnamed"));
    return item.authorLogin+(item.origin==="agent" ? " · AI" : "");
  }
  // A historical quote may occur elsewhere. Always show the actual neighbours of a point.
  const pointContext=useMemo(()=>{
    const previews=new Map<string,React.ReactNode>();
    if (!reviewsVisible || suspended || !document) return previews;
    const points=suggestions.filter(s=>reviewPoint(s) ||
      (s.kind==="move" && !s.detached && s.moveFrom && s.moveFrom.start===s.moveFrom.end && s.baseRevision===active?.revision) || (s.kind==="insert" && s.origin!=="document" && s.status==="open" &&
      !s.detached && s.anchor && !s.anchor.endBlockId && s.anchor.start===s.anchor.end));
    if (!points.length) return previews;
    const blocks=new Map(document.blocks.map((block,index)=>[block.id,{block,index}]));
    for (const s of points) {
      const a=s.moveFrom ?? s.anchor!,entry=blocks.get(s.moveFrom?.blockId ?? s.blockId);
      if (!entry) continue;
      const {block,index}=entry;
      const field=blockEditor(block,zh).fields.find(({coordinate:c})=>c?.row===a.row && c?.column===a.column && c?.item===a.item &&
        (!a.cellId || a.cellId===c?.cellId));
      if (!field || !Number.isInteger(a.start) || a.start<0 || a.start>field.value.length) continue;
      previews.set(s.id,s.kind!=="insert" ? <blockquote>
        {s.kind==="move" && <small>{zh ? "原位 · 第 "+(index+1)+" 段" : "Original position · Paragraph "+(index+1)}<br/></small>}
        <WordReviewPosition value={field.value} start={a.start} zh={zh}/></blockquote> :
        passageContext(field.value.slice(0,a.start),field.value.slice(a.start),<ins>{s.proposedText}</ins>));
    }
    return previews;
  },[document,reviewsVisible,suspended,suggestions,zh,active?.revision]);
  const replyTarget=reviewTarget?.parentId ? suggestions.find(s=>s.id===reviewTarget.parentId) : undefined;
  const replies=useMemo(()=>{
    const map=new Map<string,SharedManuscriptSuggestionView[]>();
    for (const item of [...suggestions].reverse()) {
      if (!item.parentId || item.detached) continue;
      const list=map.get(item.parentId) ?? [];
      list.push(item);
      map.set(item.parentId,list);
    }
    return map;
  },[suggestions]);
  function startReview(target:ReviewTarget) {
    if (tracked || ((sugText || sugRationale) && !(staleSpan && !target.parentId && !reviewTarget?.parentId))) return;
    setTrackingEdition("");
    setLocatedThread(undefined);
    setReviewTarget(target);
    setSugBlockId(target.blockId);
    if (!staleSpan) setCommentOnly(true);
    setReviewOpen(true);
    requestAnimationFrame(()=>reviewInput.current?.focus());
  }
  function leave() {
    ++reads.current;
    initial.current=undefined;
    if (recovery) recovery.current=null;
    reviewHead.current="";
    setActiveId("");setSuspended(false);setOfflineDraft(false);setHistoryOpen(false);setHistoryDepth(8);
    setLocatedThread(undefined);setReviewOpen(false);setTrackingEdition("");setJump(undefined);
    edits.reset();clearChange();setSugBlockId("");setPage(0);setLoadedReviews(undefined);setComparison(undefined);
    setSuggestions([]);setRevisions([]);setContributions([]);
  }
  function wrap(content:React.ReactNode) {
    return renderWorkspace && active ? renderWorkspace(content,leave) : content;
  }
  function chooseEdition(id: string) {
    if (dirty || id === active?.id) return;
    setLocatedThread(undefined); setReviewOpen(false); setHistoryOpen(false);
    setTrackingEdition(""); edits.reset(); setReviewTarget(undefined); setHistoryDepth(8); setPage(0); setSugBlockId(""); setSugText(""); setSugRationale(""); setEditSummary("");
    setLoadedReviews(undefined);
    setComparison(undefined); setNotice(""); setActiveId(id); setRevisions([]); setSuggestions([]); setContributions([]);
    void refresh(id).catch(() => setError(t("无法加载修订记录。", "Could not load revision history.")));
  }

  async function publish() {
    if (sharedId === null || !api.manuscripts || !v2 || !publishSourceId || publishing) return;
    setPublishing(true);
    setError("");
    try {
      const source = await api.manuscripts.getManuscript(publishSourceId);
      if (source.id !== publishSourceId || source.archivedAt) throw new Error("source_changed");
      const prior = publication.current;
      const request = prior?.source === source.id && prior.revision === source.revision ? prior :
        {source: source.id, revision: source.revision, id: "sme_" + crypto.randomUUID().replaceAll("-", "")};
      publication.current = request;
      const edition = await v2.publishSharedManuscript(sharedId, accountId, {
        sourceManuscriptId: source.id, requestId: request.id,
        snapshot: { title: source.title, document: source.content, ...(source.authoredReview && {authoredReview:source.authoredReview}) },
      });
      setEditions(list => [edition, ...list.filter(item => item.id !== edition.id)]);
      setActiveId(edition.id);
      setReviewTarget(undefined); setLocatedThread(undefined);
      setPage(0); setSugBlockId(""); setSuggestions([]); setRevisions([]); setContributions([]);
      void refresh(edition.id).catch(()=>setError(t("请刷新协作稿。","Refresh the shared manuscript.")));
      setNotice(t("已共享此文稿。", "Manuscript shared."));
    } catch {
      setError(t("未能确认共享，请重试。", "Could not confirm sharing. Please try again."));
    } finally { setPublishing(false); }
  }

  async function wordCopy(check=false) {
    const host=desktopHost();
    if (!active?.accessScope || !host?.saveManuscriptDocx || !v2 || dirty || submitting || suspended) return;
    setComparison(undefined); setNotice(""); setError("");
    const ticket=++reads.current;
    setSubmitting(true);
    try {
      const copy=await v2.manuscriptReviewCopy(sharedId,active.id,accountId,{accessScope:active.accessScope,expectedRevision:active.revision});
      if (ticket!==reads.current) return;
      if (check) {
        if (!host.checkReviewCopy || copy.reviewVersion===undefined) {
          setError(t("请更新工作站和共享服务后核对回传稿。","Update the workstation and sharing service to check returned files."));
          return;
        }
        const result=await host.checkReviewCopy(copy);
        if (ticket!==reads.current || result.status==="cancelled") return;
        // Reading a local file can outlast a grant or a reply-only update.
        const head=await v2.manuscriptEditionAccess(accountId,active.id,sharedId);
        if (ticket!==reads.current) return;
        if (head.id!==active.id || head.accessScope!==active.accessScope) return loseAccess(false);
        if (head.revision!==copy.manuscriptRevision || head.reviewVersion!==copy.reviewVersion) {
          setError(t("核对期间正文或讨论有更新，请再核对一次。","The text or discussion changed. Check the file again."));
          return;
        }
        setError("");
        const message=result.status==="matched" ?
          t(`正文与审阅记录相符。可在原讨论继续处理 ${result.comments} 条批注及回复、${result.changes} 处修订。`,
            `Text and review records match. Continue in the original discussion. Comments and replies ${result.comments} · Changes ${result.changes}`) :
          result.status==="different" && result.reason==="caption_fields" ?
            t("题注编号或交叉引用有差异。请在 Word 中核对编号和引用位置，当前协作稿未改动。",
              "Caption numbering or cross-references differ. Check the numbers and references in Word. The shared draft is unchanged.") :
          result.status==="different" ? t("正文或审阅记录有差异。可在写作中单独导入对照，当前协作稿未改动。",
            "Text or review records differ. Import separately in Writing to compare. The shared draft is unchanged.") :
          t("无法完整核对批注或修订，请用 Word 查看原件。协作稿未改动。","Could not verify all review records. Check the original in Word. The shared draft is unchanged.");
        setComparison({edition:head.id,revision:head.revision,version:head.reviewVersion,message});
        return;
      }
      const result=await host.saveManuscriptDocx(copy);
      if (ticket!==reads.current) return;
      const status=typeof result==="string" ? result : result.status;
      if (status==="saved") {setNotice(t("已保存 Word 审阅副本。","Saved a Word review copy.")+movedCommentNotice(copy.document,zh));setError("");}
      else if (status!=="cancelled") setError(t("保存失败，请检查文件名或稍后重试。","Check the file name or try again."));
    } catch (error) {
      if (ticket!==reads.current) return;
      if (error instanceof ApiError && [401,403,404].includes(error.status)) return loseAccess(false);
      if (error instanceof ApiError && error.code==="review_overlapping_changes")
        setError(t("有多条修订改动了同一处文字，请先处理重叠的部分再导出。","Resolve overlapping changes before exporting."));
      else if (error instanceof ApiError && error.code==="review_stale_change")
        setError(t("有整段修改建议基于旧版正文，请先核对并处理该建议。","Review the whole-passage suggestion based on an earlier revision first."));
      else setError(t("未能生成审阅副本，请核对权限、版本、批注位置和未决修订。","Check access, revision, comment anchors and pending changes before exporting."));
    } finally {setSubmitting(false);}
  }
  const trackedBlock=tracked && document?.blocks.find(b=>b.id===tracked.blockId);
  const trackedEntry=trackedBlock && tracked && blockEditor(trackedBlock,zh).fields.find(f=>trackedField(f,tracked));
  const staleTracking=!!tracked && trackedEntry?.value!==tracked.trackedSource;
  const overLimit=!!tracked && (tracked.quoteText.length>4000 || sugText.length>8000);
  // A pending change is a local reading only, including after encrypted draft recovery.
  // It never enters the shared document save path.
  const reading=useMemo(()=>{
    const doc=prepared?.doc;
    if (!doc || !tracked || staleTracking || !trackedEntry) return doc;
    const preview=trackedEntry.change(proposedReading(tracked,sugText)) as ManuscriptBlockNode;
    return {...doc,blocks:doc.blocks.map(b=>b.id===tracked.blockId ? preview : b)};
  },[prepared,tracked,staleTracking,sugText]);
  function clearChange() {
    setReviewTarget(undefined); setSugText(""); setSugRationale(""); setNotice(""); setError("");
  }
  function propose(tr:Transaction):boolean {
    if (!active || submitting || staleTracking || !tracking || draft) return false;
    const step=tr.steps.length===1 && tr.steps[0];
    const before=step instanceof ReplaceStep && wordTextTarget(tr.before,step.from,step.to);
    const after=step instanceof ReplaceStep && wordTextTarget(tr.doc,step.from,step.from+step.slice.size);
    if (!before || !after || before.blockId!==after.blockId || before.row!==after.row || before.column!==after.column ||
        (tracked && (tracked.blockId!==before.blockId || tracked.anchor.row!==before.row || tracked.anchor.column!==before.column ||
          before.context!==proposedReading(tracked,sugText)))) {
      setError(tracked ? t("请先提交或放弃上一处修订。","Submit or discard the current change first.") :
        t("请仅修订同一段或单元格中的文字，保留注释和链接。","Revise text within one passage or cell, keeping notes and links."));
      return false;
    }
    const {blockId,context,start:editStart,end:editEndOld,...coordinate}=before;
    const source=tracked?.trackedSource ?? context, next=after.context;
    if (next===context) return false;
    if (next===source) {clearChange();return true;}
    let start=editStart,end=editEndOld;
    if (tracked) {
      const prior=tracked.anchor;
      if (editStart>prior.start+sugText.length || editEndOld<prior.start) {
        setError(t("请先提交或放弃上一处修订。","Submit or discard the current change first."));return false;
      }
      start=Math.min(editStart,prior.start);
      end=Math.max(editEndOld+source.length-context.length,prior.end);
    }
    setError("");setNotice("");setLocatedThread(undefined);
    setSugText(next.slice(start,next.length-source.length+end));setSugBlockId(blockId);setCommentOnly(false);
    setReviewTarget({blockId,revision:tracked?.revision ?? active.revision,trackedSource:source,
      anchor:{...coordinate,start,end},quoteText:source.slice(start,end)});
    if (!tracked) setReviewOpen(true);
    return true;
  }
  async function submitReview() {
    if (suspended || !canComment || !active || !v2 || !selectedBlock || (tracked ? staleTracking || overLimit || edits.composing : !sugText.trim()) || draft || saving || submitting || staleSpan) return;
    const ticket=++reads.current;
    setSubmitting(true);
    try {
      const replace=canReplace && !commentOnly;
      const kind=tracked ? changeKind(tracked,sugText) : replace ? "replace" : "comment";
      const suggestion=await v2.addSharedManuscriptSuggestion(sharedId,active.id,accountId,{
        blockId:reviewTarget?.blockId ?? selectedBlock.id, kind,
        ...(kind!=="delete" && {proposedText:kind==="comment"?sugText.trim():sugText}), rationale:replace?sugRationale.trim():"",
        expectedRevision:tracked ? active.revision : reviewTarget?.revision ?? active.revision, ...(active.accessScope && {accessScope:active.accessScope}),
        ...(reviewTarget?.anchor && {anchor:reviewTarget.anchor,quoteText:reviewTarget.quoteText!}),
        ...(reviewTarget?.parentId && {parentId:reviewTarget.parentId}),
      });
      if (ticket!==reads.current) return;
      reviewHead.current="";
      setSuggestions(rows=>[suggestion,...rows.filter(row=>row.id!==suggestion.id)]);
      setSugText(current=>current===sugText?"":current);
      setSugRationale(current=>current===sugRationale?"":current);
      setReviewTarget(undefined);
      setNotice(kind==="comment" ? t("已发送批注。","Comment posted.") : t("已提交建议。","Suggestion submitted."));
      if (tracked) setReviewOpen(true);
      setError("");
    } catch {
      if (ticket===reads.current) setError(t("未能提交，请核对选区、版本和提及的成员。","Check the selection, revision and mentioned members."));
    } finally {setSubmitting(false);}
  }

  async function reviewSuggestion(suggestion: SharedManuscriptSuggestionView, decision: "accepted" | "rejected" | "withdrawn" | "open") {
    if (!v2 || !active || submitting) return;
    setSubmitting(true);
    const ticket = ++reads.current;
    try {
      const result = await v2.resolveSharedManuscriptSuggestion(sharedId, active.id, suggestion.id, accountId, decision, active.accessScope,
        suggestion.origin==="document" ? suggestion.baseRevision : suggestion.kind==="insert" && suggestion.anchor ? active.revision : undefined);
      if (ticket !== reads.current) return;
      replaceEdition(result.edition);
      if (!suggestion.parentId && !nativeChange(suggestion)) {
        setReviewGroups(groups=>groups?.has(suggestion.id) ? groups : new Map(groups).set(suggestion.id,suggestion.status==="open"));
      }
      setSuggestions(rows => nativeChange(suggestion) ? rows.filter(row=>row.id!==suggestion.id) :
        rows.map(row => row.id === suggestion.id ? result.suggestion : row));
      reviewHead.current = "";
      setError("");
    } catch {
      if (ticket === reads.current) setError(t("这条建议可能已经更新，请核对当前内容。", "Check the latest wording and review status."));
    } finally {setSubmitting(false);}
  }

  const pendingChange=tracked && <div className="studio-row-meta">
    {trackedPreview(tracked,sugText,zh)}
    {staleTracking && <p role="alert">{t("原文已更新。请复制需要保留的内容，核对新稿后重新修订。","The passage changed. Copy what you need and revise the current text.")}</p>}
    {overLimit && <p role="alert">{t("修订过长，请缩小范围。原文最多 4000 字符，修改后最多 8000 字符。","Shorten this edit to 4,000 original and 8,000 proposed characters.")}</p>}
    <div className="shared-review-controls">
      <button type="button" className="button" disabled={suspended || staleTracking || overLimit || submitting || edits.composing}
        onClick={()=>void submitReview()}>{t("提交修订","Submit change")}</button>
      <button type="button" className="button button--quiet" disabled={submitting || edits.composing}
        onClick={clearChange}>{t("放弃本处修订","Discard change")}</button>
    </div>
  </div>;
  if (!v2) return null;
  if (protection.status==="checking" && !suspended) return wrap(<p role="status">{t("正在核对本机草稿权限…","Checking access to the device draft…")}</p>);
  if (suspended && !offlineDraft && protection.status==="sealed") return wrap(<p role="status">{t(
    "连接中断，已隐藏协作稿。未发修改已在本机加密保存，联网核对权限后可恢复。",
    "Manuscript hidden. Your edits are encrypted on this device and can be recovered after access is verified."
  )}</p>);
  if (suspended && !offlineDraft) return wrap(<p role="status">{t(
    "连接中断，已隐藏协作稿。请保持窗口打开，重新联网核对权限后将恢复编辑。",
    "Manuscript hidden. Keep this window open to resume after access is verified."
  )}</p>);

  const reviewsLabel=t("批注与修订","Comments and changes");
  const pendingLabel=!suspended && pendingCount ? t(`待处理 ${pendingCount}`,`${pendingCount} pending`) : "";
  const commentLabel=t("批注所选文字","Comment on selection");
  const trackingLabel=tracking ? t("停止跟踪","Stop tracking") : t("跟踪修订","Track changes");
  const blocked=!!draft?.documentConflict || !!draft?.conflicts.length;
  const mode=blocked || prepared?.legacy ? "read" : tracking ? "suggest" : canEdit ? "edit" : "read";
  const panel=active && reviewsVisible && <aside className="tt-review-drawer shared-review" aria-label={reviewsLabel}>
    <div className="shared-review-title">
      <strong>{reviewsLabel}</strong>
      <button type="button" className="tt-btn" aria-label={t("收起审阅","Close review")} onClick={()=>setReviewOpen(false)}>×</button>
    </div>
    {pendingChange}
            {canComment && !tracking && (reviewTarget || sugText || sugRationale) && <>
              {reviewTarget && <div className="shared-review-context">
                <span className={tail ? "shared-review-quote" : undefined}>{reviewTarget.parentId ? suspended ? t("回复","Reply") : replyTarget ? t("回复","Reply to")+" "+byline(replyTarget) : t("原批注已变更","Original comment changed") :
                  "“"+reviewTarget.quoteText+"”"}</span>
                <button type="button" className="button button--quiet" disabled={submitting} onClick={()=>{if (!(sugText || sugRationale) || window.confirm(t("放弃未发评语？","Discard the unsent comment?"))) clearChange();}}>{t("取消定位","Clear target")}</button>
              </div>}
              {staleSpan && <p role="alert">{t("正文已更新，请核对原文并重新选择批注范围。","The passage changed. Check the text and select the range again.")}</p>}
              <div className="studio-form">
                {canReplace && <label><input type="checkbox" checked={commentOnly} onChange={event=>setCommentOnly(event.target.checked)}/>{t("仅评论","Comment only")}</label>}
                <input ref={reviewInput} style={{flex:1,minWidth:160}} placeholder={reviewTarget?.parentId ? t("回复讨论…","Write a reply…") :
                  canReplace && !commentOnly ? t("建议替换为…","Proposed replacement text…") : t("区块评语…","Block comment…")}
                  disabled={submitting} value={sugText} onChange={e=>setSugText(e.target.value)}/>
                {canReplace && !commentOnly && <input placeholder={t("理由","Rationale")} value={sugRationale} onChange={e=>setSugRationale(e.target.value)}/>}
                <button type="button" className="button" disabled={suspended || staleSpan || !selectedBlock || !sugText.trim() || !!draft || saving || submitting}
                  onClick={()=>void submitReview()}>{reviewTarget?.parentId ? t("发送回复","Send reply") : t("提交建议","Suggest")}</button>
              </div>
              <span className="studio-row-meta">{t("选中文字可定位批注。输入 @成员登录名 提及协作者。","Select text to anchor a comment. Mention collaborators with @login.")}</span>
            </>}
          {!suspended && <details className="studio-section shared-edition-history" open={historyOpen} onToggle={event => setHistoryOpen(event.currentTarget.open)}>
            <summary>{t("版本历史", "Version history")}</summary>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {contributions.map((c) => (
                <span key={c.authorLogin} className="studio-pill">{c.authorLogin}: {c.revisionsAuthored} {t("版", c.revisionsAuthored === 1 ? "revision" : "revisions")}{c.suggestionsSubmitted > 0 && <> · {c.suggestionsAccepted}/{c.suggestionsSubmitted} {t("采纳", "accepted")}</>}</span>
              ))}
            </div>
            <div className="studio-list">
              {revisions.slice(0, historyDepth).map((r) => (
                <div key={r.id} className="studio-row">
                  <div>
                    <div className="studio-row-title">v{r.revision} · {r.authorLogin}{r.reviewOrigin==="agent" && " · AI"} — {revisionLabel(r, zh)}</div>
                    <div className="studio-row-meta">{new Date(r.createdAt).toLocaleString(zh ? "zh-CN" : "en-US")}
                      {r.diffSummary.modifiedBlocks > 0 && (zh ? " · 修改 " : " · Edited ") + r.diffSummary.modifiedBlocks + (zh ? " 段" : r.diffSummary.modifiedBlocks === 1 ? " passage" : " passages")}
                      {r.diffSummary.addedBlocks > 0 && (zh ? " · 新增 " : " · Added ") + r.diffSummary.addedBlocks}
                      {r.diffSummary.removedBlocks > 0 && (zh ? " · 移除 " : " · Removed ") + r.diffSummary.removedBlocks}
                    </div>
                  </div>
                  {canEdit && r.revision !== active.revision && (
                    <button type="button" className="button button--quiet" disabled={dirty || submitting} onClick={() => {
                      const ticket=++reads.current;
                      void v2.restoreSharedManuscript(sharedId,active.id,accountId,{targetRevision:r.revision,expectedRevision:active.revision,...(active.accessScope && {accessScope:active.accessScope})})
                        .then(edition=>{ if (ticket===reads.current) { reviewHead.current=""; replaceEdition(edition); setNotice(t(`已恢复 v${r.revision} 的正文`,`Restored v${r.revision}`)); } })
                        .catch(()=>{ if (ticket===reads.current) setError(t("恢复失败，请核对当前版本。","Could not restore. Check the current revision.")); });
                    }}>{t("恢复此版", "Restore")}</button>
                  )}
                </div>
              ))}
            </div>
            {revisions.length >= 200 && <p>{t("仅载入最近 200 个版本。","Only the most recent 200 versions are loaded.")}</p>}
            {revisions.length > historyDepth && <button type="button" className="button" onClick={() => setHistoryDepth(n => n + 20)}>{t("更早的版本", "Earlier versions")}</button>}
          </details>}
            {!suspended && threads.map(s=>
              <article className="shared-review-thread" key={s.id} data-selected={s.id===locatedThread}
                ref={el=>{if(el) threadNodes.current.set(s.id,el);else threadNodes.current.delete(s.id);}}>
                <div className="shared-review-meta">
                  <strong>{byline(s)}</strong>
                  {s.createdAt && <time dateTime={s.createdAt}>{new Date(s.createdAt).toLocaleString(zh?"zh-CN":"en-US")}</time>}
                  {s.status!=="open" && <span style={{fontWeight:600}}>{s.status==="accepted" && s.kind==="comment" ? t("已解决","Resolved") :
                    zh ? ({accepted:"已采纳",rejected:"未采纳",withdrawn:"已撤回"})[s.status] : ({accepted:"Accepted",rejected:"Rejected",withdrawn:"Withdrawn"})[s.status]}
                    {s.resolvedByLogin && " · "+s.resolvedByLogin}{s.resolvedOrigin==="agent" && " · AI"}</span>}
                </div>
                {s.anchor?.endRow!==undefined && <small>{t("跨单元格批注","Comment across cells")}</small>}
                {s.quoteText && <blockquote>
                  {(s.anchor?.endBlockId || reviewPoint(s)) && <small>{t("原始引文","Original quote")}<br/></small>}
                  {s.quoteText}
                </blockquote>}
                {nativeChange(s) ? <p style={{whiteSpace:"pre-wrap"}}>{s.kind==="move" ?
                    <>{t("移动","Moved")} <q>{s.proposedText}</q><br/>
                      <small>{t("采纳保留现位，拒绝移回原位。","Accept to keep the text here. Reject to move it back.")}</small></> :
                    s.kind==="format" ?
                    <>{describeWordFormatChange(s.formatChange,zh)} · <q>{s.proposedText}</q></> :
                    s.paragraphBreak ? (s.kind==="insert" ? t("插入分段符","Inserted paragraph break") : t("删除分段符","Deleted paragraph break")) : s.kind==="insert" ? <>{t("插入","Inserted")} <ins>{s.proposedText}</ins></> : <>{t("删除","Deleted")} <del>{s.proposedText}</del></>}</p> : s.status!=="withdrawn" && <>
                    <p>{(s.kind==="replace" || s.kind==="delete" || s.kind==="insert") &&
                      <span className="studio-row-meta">{changeLabel(s.kind,zh)} </span>}
                      {(s.kind!=="insert" || !pointContext.has(s.id)) && s.proposedText}{s.rationale ? " — "+s.rationale : ""}</p>
                  </>}
                {pointContext.get(s.id)}
                {replies.get(s.id)?.map(reply=><p className="shared-review-reply" key={reply.id}>
                  <strong>{byline(reply)}</strong>{" "}
                  {reply.status==="withdrawn" ? t("已撤回","Withdrawn") : reply.proposedText}
                  {reply.isOwn && reply.status==="open" && canComment &&
                    <button type="button" className="button button--quiet" disabled={dirty || submitting} onClick={()=>void reviewSuggestion(reply,"withdrawn")}>{t("撤回","Withdraw")}</button>}
                </p>)}
                <div className="shared-review-controls">
                  {s.status!=="withdrawn" && (s.parentId ? <span>{t("原 Word 批注已变更，回复保留在这里。","The original Word comment changed. This reply is preserved.")}</span> : s.detached || ((reviewPoint(s) || s.kind==="move") && !pointContext.has(s.id)) ? <span>{t("原文已改动，位置待核对","Passage changed. Check the original wording.")}</span> :
                    document?.blocks.some(b=>b.id===s.blockId) && <button type="button" className="button button--quiet" disabled={dirty} onClick={()=>{
                      setError("");setLocatedThread(s.id);setJump({id:s.id,to:"text"});
                    }}>{reviewPoint(s) ? t("定位到此处","Show position") : t("定位原文","Show passage")}</button>)}
                  {!s.parentId && !nativeChange(s) && !tracked && s.status==="open" && canComment && <button type="button" className="button button--quiet" disabled={dirty}
                    onClick={()=>startReview({blockId:s.blockId,parentId:s.id,revision:active.revision})}>{t("回复","Reply")}</button>}
                  {s.status==="open" && s.isOwn && canComment &&
                    <button type="button" className="button button--quiet" disabled={dirty || submitting} onClick={()=>void reviewSuggestion(s,"withdrawn")}>{t("撤回","Withdraw")}</button>}
                  {!s.parentId && s.status==="open" && canEdit && <>
                    <button type="button" className="button button--quiet" disabled={dirty || submitting || (s.detached && s.kind!=="comment") || (nativeChange(s) && s.baseRevision!==active.revision) || (s.kind==="move" && !pointContext.has(s.id))}
                      onClick={()=>void reviewSuggestion(s,"accepted")}>{s.kind==="comment" ? t("解决","Resolve") : t("采纳","Accept")}</button>
                    {s.kind!=="comment" && <button type="button" className="button button--quiet" disabled={dirty || submitting || (nativeChange(s) && s.baseRevision!==active.revision) || (s.kind==="move" && !pointContext.has(s.id))}
                      onClick={()=>void reviewSuggestion(s,"rejected")}>{t("拒绝","Reject")}</button>}
                  </>}
                  {!s.parentId && s.status==="accepted" && s.kind==="comment" && canEdit &&
                    <button type="button" className="button button--quiet" disabled={dirty || submitting} onClick={()=>void reviewSuggestion(s,"open")}>{t("重新打开","Reopen")}</button>}
                </div>
              </article>)}
    {!suggestions.length && !tracking && !reviewTarget && <p>{canComment ?
      t("选择正文中的文字，再点“批注所选文字”。","Select text in the manuscript, then choose Comment on selection.") :
      t("还没有讨论。","No discussions yet.")}</p>}
  </aside>;
  if (!active || !reading) return <section className="shared-edition shared-edition-list">
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        {sharedId !== null && <strong>{t("协作文稿", "Shared Collaborative Manuscripts")}</strong>}
        {!suspended && sharedId !== null && privateManuscripts.length > 0 && (
          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            <select aria-label={t("要共享的文稿","Manuscript to share")} disabled={publishing} value={publishSourceId} onChange={(e) => setPublishSourceId(e.target.value)}>
              {privateManuscripts.map((m) => <option key={m.id} value={m.id}>{m.title}</option>)}
            </select>
            <button type="button" className="button" disabled={dirty || publishing} onClick={() => void publish()}>{t("共享文稿", "Share Manuscript")}</button>
            <small style={{flexBasis:"100%"}}>{t("共享时，只有关联课题所附文献的引注可回查原页。其他引注保留出处。","Only citations linked to the project attachment when you share the manuscript can open the original page. Other citations retain their source details.")}</small>
          </div>
        )}
      </header>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
      {!suspended && editions.length > 0 && (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {editions.map((ed) => (
            <button key={ed.id} type="button" className="button" aria-pressed={active?.id === ed.id} disabled={dirty} onClick={() => chooseEdition(ed.id)}>
              {ed.title} (v{ed.revision})
            </button>
          ))}
        </div>
      )}

    </section>;

  return wrap(
    <section ref={editor} className="shared-edition shared-word-workspace" aria-label={t("整篇协同写作与修订","Whole-Manuscript Collaborative Editing")}
      onCompositionStartCapture={()=>edits.setComposing(true)} onCompositionEndCapture={()=>edits.setComposing(false)}>
      <div className="shared-word-messages">
      {notice && <p className="studio-notice" role="status">{notice}</p>}
      {dirty && protection.status==="failed" && <p role="alert">{t("未能在本机加密保存。请先联网提交，关闭后修改可能丢失。","Could not protect this draft on the device. Submit before closing to avoid losing changes.")}</p>}
      {offlineDraft && <p role="status">{t(
        "正在离线编辑，仅保留本机修改。离线时无法获知撤权，联网核对权限后请手动提交。",
        "Editing offline on this device. Access changes cannot be checked until you reconnect. Review and submit manually after verification."
      )}</p>}
      {restored && dirty && !suspended && <p role="status">{t("已恢复未发修改，请核对后手动保存或提交。","Unsent work recovered. Review it before saving or submitting.")}
        <button type="button" className="button" disabled={saving || submitting} onClick={()=>{
          if (!window.confirm(t("放弃恢复的修改和未发批注？","Discard recovered edits and unsent comments?"))) return;
          edits.reset();setSugText("");setSugRationale("");setReviewTarget(undefined);setRestored(false);
        }}>{t("放弃修改","Discard edits")}</button>
      </p>}
      {error && <p className="studio-error" role="alert">{error}</p>}

        {prepared?.legacy && <p role="status">{t("旧稿含有无法安全编辑的内容，已按只读方式打开。","This older manuscript contains unsupported content and opens read-only.")}</p>}
        {!suspended && !dirty && comparison?.edition===active.id && comparison.revision===active.revision &&
          <p role="status">{comparison.message}</p>}
        {draft?.documentConflict && <div role="alert">
          {t("协作者已更新文稿结构，请先复制需要保留的本机内容，再打开新版。","The shared manuscript changed. Copy the local work you need before opening the latest version.")}
          <button className="button" type="button" onClick={()=>{
            if (window.confirm(t("放弃本机冲突稿并打开新版？","Discard the conflicting local copy and open the latest version?"))) edits.reset();
          }}>{t("采用新版","Use latest version")}</button>
        </div>}
            {draft?.conflicts.map(({mine, theirs}) => (
              <section className="manuscript-conflict" role="group" key={mine.id} aria-label={t("比较修改", "Compare edits")}>
                <strong>{theirs ? t("你和协作者修改了同一处，请选择要保留的内容。", "Both of you edited this passage. Choose which wording to keep.") :
                  t("协作者移除了这一段，可先复制你的修改。", "This passage was removed. You can copy your changes before continuing.")}</strong>
                <div>
                  <div><b>{t("我的修改","My edit")}</b>
                    <BlockPreview block={mine} zh={zh} numbers={numbers}/>
                    {theirs && mine.type === theirs.type && <button type="button" className="button" onClick={() => edits.decide(mine.id, true)}>
                      {t("保留我的修改","Keep my edit")}
                    </button>}
                  </div>
                  <div><b>{t("当前文稿","Current manuscript")}</b>
                    {theirs && <BlockPreview block={theirs} zh={zh} numbers={numbers}/>}
                    <button type="button" className="button" onClick={() => edits.decide(mine.id, false)}>
                      {theirs ? t("保留对方的修改","Keep their edit") : t("保留删除","Keep deletion")}
                    </button>
                  </div>
                </div>
              </section>
            ))}
      </div>
      <TiptapWordEditor key={JSON.stringify([active.id,active.permission,active.accessScope])}
        assistantDocument={{revision:active.revision,saved:!draft && !saving && !suspended && !tracked && !prepared?.legacy,
          ...(sharedId && sharedProjectTitle && !suspended && {projectTitle:sharedProjectTitle}),
          ...(sharedId && {sharedId}),...(reviewsVisible && locatedThread && suggestions.some(s=>s.id===locatedThread && !s.detached && s.status!=="withdrawn") && {reviewId:locatedThread})}}
        manuscriptId={active.id} title={active.title} document={reading} zh={zh}
        onChange={next=>{
          if (mode!=="edit") return;
          setNotice("");setLocatedThread(undefined);
          if (!sugText && !sugRationale) setReviewTarget(undefined);
          edits.editDocument(next);
        }}
        documentCommands={!suspended && (sharedId && active.isOwner || (active.accessScope && desktopHost()?.saveManuscriptDocx)) ? <>
            {!suspended && active.accessScope && desktopHost()?.saveManuscriptDocx && <button type="button" className="button button--quiet"
              disabled={dirty || submitting} onClick={()=>void wordCopy()}>{t("导出 Word 审阅副本","Export Word review copy")}</button>}
            {!suspended && active.accessScope && desktopHost()?.checkReviewCopy && <button type="button" className="button button--quiet"
              disabled={dirty || submitting} onClick={()=>void wordCopy(true)}>{t("核对 Word 回传稿","Check returned Word copy")}</button>}
            {!suspended && sharedId !== null && active.isOwner && (
              <button type="button" className="button button--danger" disabled={dirty || submitting} onClick={() => {
                const ticket = ++reads.current;
                setSubmitting(true);
                setError("");
                void v2.revokeSharedManuscript(sharedId, active.id, accountId)
                  .then(() => {
                    // The server confirmed withdrawal. A refresh from this render
                    // would still expect the withdrawn edition to be active.
                    setEditions(list => list.filter(item => item.id !== active.id));
                    if (ticket !== reads.current) return;
                    publication.current = null;
                    protection.discard();
                    leave();
                    setNotice(t("已撤回此协作稿共享权限。", "Shared manuscript access revoked."));
                  })
                  .catch(() => { if (ticket === reads.current) setError(t("撤回失败。", "Revoke failed.")); })
                  .finally(() => setSubmitting(false));
              }}>{t("撤回共享", "Revoke")}</button>
            )}
        </> : null}
        saveStatus={<>
          {(!canEdit || tracking) && <span>{active.ownerLogin} · v{active.revision}</span>}
            {canEdit && !tracking && <div className="shared-edition-save">
              <span role="status">{saving ? t("正在保存…","Saving…") : draft?.conflicts.length ? t("待选择","Review changes") :
                edits.failed ? t("保存失败，修改仍在此处。","Could not save. Your edits are still here.") :
                draft ? t("待保存","Unsaved edits") : t("已保存 · v","Saved · v") + active.revision}</span>
              {(draft || editSummary) && <><input placeholder={t("修订说明（可选）", "Revision summary")} value={editSummary} maxLength={500}
                onChange={event => setEditSummary(event.target.value)}/>
              <button type="button" className="button" disabled={suspended || !draft || saving || edits.composing || !!draft.conflicts.length || !!draft.documentConflict}
                onClick={() => void edits.save()}>{edits.failed ? t("重试保存","Retry save") : t("立即保存","Save now")}</button></>}
            </div>}
        </>}
        collaboration={{
          noteSource,
          ...(!suspended && !dirty && !submitting && active.accessScope && desktopHost()?.saveManuscriptDocx &&
            {saveReviewCopy:()=>void wordCopy()}),
          bind:setWord,mode,propose,panel,toolbar:ed=><>
          {canComment && !tracking && !prepared?.legacy && <button type="button" className="tt-btn tt-review-action" aria-label={commentLabel} title={commentLabel}
            disabled={!!draft || submitting || saving || !!tracked || !!reviewTarget?.parentId || (!staleSpan && !!(sugText || sugRationale))}
            onMouseDown={event=>event.preventDefault()} onClick={()=>commentSelection(ed)}><ChatIcon size={16}/><span>{commentLabel}</span></button>}
          {canComment && !prepared?.legacy && active.accessScope && <button type="button" className="tt-btn tt-review-action" aria-pressed={tracking} aria-label={trackingLabel} title={trackingLabel}
            disabled={dirty || submitting || edits.composing} onClick={()=>{
              clearChange();setTrackingEdition(tracking ? "" : active.id);setLocatedThread(undefined);
            }}><PencilIcon size={16}/><span>{trackingLabel}</span></button>}
          <button type="button" className="tt-btn" aria-label={reviewsLabel} aria-description={pendingLabel || undefined} aria-expanded={reviewsVisible}
            aria-pressed={reviewsVisible} onClick={()=>setReviewOpen(v=>!v)} title={reviewsLabel}><span className="tt-wide-label">{reviewsLabel}</span><span className="tt-short-label">{t("审阅","Review")}</span>
            {pendingLabel && " · "+pendingLabel}
            {!reviewsVisible && (tracked || sugText || sugRationale) && " •"}</button>
        </>}}
      />
    </section>
  );
}
