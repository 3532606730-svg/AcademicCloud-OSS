import {matchesWordFormat,type WordFormatChange} from "./manuscript-word-format.js";
import {canSplitAt} from "./manuscript-word-paragraphs.js";
import {manuscriptCellText, type ManuscriptBlockNode} from "./manuscript-types.js";

/** UTF-16 offsets in the current reading. Deleted text occupies no space. */
export interface WordReviewAnchor {
  readonly blockId: string;
  readonly row?: number;
  readonly column?: number;
  /** Internal research cell identity. Never written to a Word file. */
  readonly cellId?: string;
  readonly start: number;
  readonly end: number;
  readonly context: string;
}

interface WordReviewEntry {
  readonly id:string;
  /** Display metadata from a file. Never a member identifier. */
  readonly author:string;
  readonly date?:string;
  readonly dateUtc?:string;
  readonly text:string;
  readonly anchor:WordReviewAnchor;
}

export interface WordReviewComment extends WordReviewEntry {
  /** For a range across paragraphs or cells of one table, anchor covers the
   * first suffix and endAnchor the last prefix. Revisions remain local. */
  readonly endAnchor?:WordReviewAnchor;
  readonly parentId?:string;
  readonly done:boolean;
}
export interface WordReviewRevision extends WordReviewEntry {
  readonly kind:"insert"|"delete"|"format"|"move";
  /** A move is one decision. The current reading contains only the destination. */
  readonly moveFrom?:WordReviewAnchor;
  readonly formatChange?:WordFormatChange;
  /** Stable ID of the paragraph on the right. A deleted break has no live right block. */
  readonly paragraphBreak?:string;
}
export interface WordReview {
  readonly comments: readonly WordReviewComment[];
  readonly revisions: readonly WordReviewRevision[];
}

/** Clip the surrounding text only. A clipped UTF-16 pair must never
 * contribute a broken character to the review or its approval preview. */
export function wordReviewSurroundings(left:string,right:string) {
  const before=left.slice(-48), after=right.slice(0,48);
  return {
    prefix:(left.length>48 ? "…" : "")+(before.isWellFormed() ? before : before.slice(1)),
    suffix:(after.isWellFormed() ? after : after.slice(0,-1))+(right.length>48 ? "…" : ""),
  };
}

/** Read the original location before applying the reviewer's decision. */
export function wordChangeLocation(blocks:readonly ManuscriptBlockNode[],change:WordReviewRevision) {
  const {blockId,context,start,end}=change.anchor;
  const index=blocks.findIndex(b=>b.id===blockId);
  if (index<0) return;
  let right=context.slice(end);
  if (change.paragraphBreak && change.kind==="insert") {
    const next=blocks[index+1];
    if (next?.id!==change.paragraphBreak || next.type!=="paragraph") return;
    right=manuscriptCellText(next.children);
  }
  let from;
  if (change.moveFrom) {
    const source=change.moveFrom;
    const at=blocks.findIndex(b=>b.id===source.blockId);
    if (at<0) return;
    from={blockIndex:at+1,...wordReviewSurroundings(source.context.slice(0,source.start),source.context.slice(source.end))};
  }
  return {blockIndex:index+1,...wordReviewSurroundings(context.slice(0,start),right),...(from && {from})};
}

export function wordReviewTime(at = new Date()) {
  // Word exposes the legacy w:date as a local wall clock (minute precision).
  // Keep UTC separately in w16du:dateUtc, as native Word does.
  const now=new Date(at);
  now.setUTCSeconds(0,0);
  const dateUtc=now.toISOString().replace(".000Z","Z");
  const date=new Date(now.getTime()-now.getTimezoneOffset()*60000).toISOString().replace(".000Z","Z");
  return {date,dateUtc};
}

export function addWordComment(review:WordReview,comment:WordReviewComment):WordReview|undefined {
  const comments=review.comments.slice();
  const {parentId}=comment;
  if (parentId===undefined) comments.push(comment);
  else {
    const root=comments.find(c=>c.id===parentId);
    if (!root || root.parentId!==undefined || root.done) return;
    const last=comments.findLastIndex(c=>c.id===parentId || c.parentId===parentId);
    comments.splice(last+1,0,comment);
  }
  return {...review,comments};
}

export function setWordThreadDone(review:WordReview,id:string,done:boolean):WordReview|undefined {
  const root=review.comments.find(c=>c.id===id && c.parentId===undefined);
  if (!root || root.done===done) return;
  return {...review,comments:review.comments.map(c=>c.id===id || c.parentId===id ? {...c,done} : c)};
}

export function wordReviewKey(anchor: Pick<WordReviewAnchor,"blockId"|"row"|"column">) {
  return JSON.stringify([anchor.blockId,anchor.row,anchor.column]);
}

export function mapWordCommentAnchors(c:WordReviewComment,map:(a:WordReviewAnchor)=>WordReviewAnchor):WordReviewComment {
  const anchor=map(c.anchor);
  if (!c.endAnchor) return anchor===c.anchor ? c : {...c,anchor};
  const endAnchor=map(c.endAnchor);
  if (anchor===c.anchor && endAnchor===c.endAnchor) return c;
  return {...c,anchor:{...anchor,end:anchor.context.length},endAnchor:{...endAnchor,start:0}};
}

function sameRange(a?:WordReviewAnchor,b?:WordReviewAnchor) {
  return !a || !b ? a===b : wordReviewKey(a)===wordReviewKey(b) && a.start===b.start && a.end===b.end;
}

function record(v:unknown):v is Record<string,unknown> {
  return !!v && typeof v==="object" && !Array.isArray(v);
}
function clean(v:unknown):v is string {
  return typeof v==="string" && !/[\u0000-\u0008\u000b-\u001f\ufffe\uffff\ud800-\udfff]/u.test(v);
}
function validDate(v:unknown) {
  return v===undefined || (typeof v==="string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/u.test(v) && Number.isFinite(Date.parse(v)));
}
function offset(value:unknown,context:string):value is number {
  return typeof value==="number" && Number.isInteger(value) && value>=0 && value<=context.length && !/[\udc00-\udfff]/u.test(context.charAt(value));
}

/** Native Word comments follow document order, including physical cells in a merged row. */
export function orderedWordCells(row:number,column:number,endRow:number,endColumn:number) {
  return [row,column,endRow,endColumn].every(n=>Number.isSafeInteger(n) && n>=0) &&
    (row<endRow || (row===endRow && column<endColumn));
}

/** Use the same exact target checks for incremental import and whole-document validation. */
export function wordReviewChecks(blocks:readonly ManuscriptBlockNode[]) {
  const order=new Map(blocks.map((b,i)=>[b.id,i]));
  const byId=new Map<string,ManuscriptBlockNode|null>();
  for (const block of blocks) byId.set(block.id,byId.has(block.id) ? null : block);
  const contexts=new Map<string,{text:string;linked:boolean}>();
  const comments=new Map<string,WordReviewComment>();
  function entry(item:unknown, extra:string[],allowLinks=false):boolean {
    if (!record(item) || Object.keys(item).some(k=>!["id","author","date","dateUtc","text","anchor",...extra].includes(k)) ||
        !clean(item.id) || !item.id || item.id.length>256 || !clean(item.author) || item.author.length>255 ||
        !clean(item.text) || !item.text || !validDate(item.date) || !validDate(item.dateUtc)) return false;
    return validAnchor(item.anchor,allowLinks);
  }
  function validAnchor(a:unknown,allowLinks:boolean):a is WordReviewAnchor {
    if (!record(a) || Object.keys(a).some(k=>!["blockId","row","column","cellId","start","end","context"].includes(k)) ||
        typeof a.blockId!=="string" || !clean(a.context) || !offset(a.start,a.context) || !offset(a.end,a.context) || a.end<a.start) return false;
    const block=byId.get(a.blockId);
    if (!block) return false;
    const {row,column}=a;
    const cell="children" in block && row===undefined && column===undefined ? block.children :
      block.type==="table" && typeof row==="number" && Number.isInteger(row) && typeof column==="number" && Number.isInteger(column)
        ? block.rows[row]?.[column] : undefined;
    if (cell===undefined) return false;
    if (a.cellId!==undefined && (typeof a.cellId!=="string" || block.type!=="table" ||
        typeof row!=="number" || typeof column!=="number" || block.research?.cells[row]?.[column]?.id!==a.cellId)) return false;
    const key=wordReviewKey(a as unknown as WordReviewAnchor);
    let context=contexts.get(key);
    if (!context) {
      let linked=false;
      if (typeof cell!=="string") for (const r of cell) {
        if (r.type==="footnote") continue;
        if (r.type!=="text") return false;
        if (r.href!==undefined) {
          if (typeof r.href!=="string" || !/^https?:\/\/[^\s"'<>]+$/iu.test(r.href)) return false;
          linked=true;
        }
      }
      context={text:manuscriptCellText(cell),linked};
      contexts.set(key,context);
    }
    // A previous comment may have populated the cache before a revision.
    return (allowLinks || !context.linked) && a.context===context.text;
  }
  function comment(c:WordReviewComment) {
    if (!entry(c,["done","parentId","endAnchor"],true) || typeof c.done!=="boolean" || comments.has(c.id)) return false;
    const tail=c.endAnchor;
    // Word permits a point comment in a single paragraph or cell, even when empty.
    if (tail!==undefined) {
      const a=c.anchor;
      if (!validAnchor(tail,true) || a.start===a.end || a.end!==a.context.length || tail.start!==0 || !tail.end) return false;
      if (a.row===undefined && tail.row===undefined) {
        if (order.get(a.blockId)! >= order.get(tail.blockId)!) return false;
      } else if (a.blockId!==tail.blockId || a.row===undefined || tail.row===undefined ||
          !orderedWordCells(a.row,a.column!,tail.row,tail.column!)) return false;
    }
    if (c.parentId!==undefined) {
      const parent=comments.get(c.parentId);
      if (!parent || parent.parentId!==undefined || parent.done!==c.done || !sameRange(parent.anchor,c.anchor) ||
          !sameRange(parent.endAnchor,tail)) return false;
    }
    comments.set(c.id,c);
    return true;
  }
  function format(r:WordReviewRevision) {
    return r.kind==="format" && entry(r,["kind","formatChange"]) &&
      r.anchor.context.slice(r.anchor.start,r.anchor.end)===r.text &&
      matchesWordFormat(byId.get(r.anchor.blockId)!,r);
  }
  function move(r:WordReviewRevision) {
    if (r.kind!=="move" || !entry(r,["kind","moveFrom"]) || !validAnchor(r.moveFrom,false)) return false;
    const {anchor:a,moveFrom:f}=r;
    const source=byId.get(f.blockId),target=byId.get(a.blockId);
    if (source?.type!=="paragraph" || target?.type!=="paragraph" || f.start!==f.end ||
        (a.blockId===f.blockId && f.start>=a.start && f.start<=a.end) ||
        a.context.slice(a.start,a.end)!==r.text || !canSplitAt(source,f.start)) return false;
    // The offsets omit note references, so even a boundary note would have
    // two possible owners. Do not move a note based on a text offset alone.
    let offset=0;
    for (const node of target.children) {
      if (node.type==="footnote") {
        if (offset>=a.start && offset<=a.end) return false;
      } else offset+=node.text.length;
      if (offset>a.end) break;
    }
    return true;
  }
  return {entry,comment,format,move};
}

export function validWordReview(value:unknown, blocks:readonly ManuscriptBlockNode[]):value is WordReview {
  if (!record(value) || !Array.isArray(value.comments) || !Array.isArray(value.revisions) ||
      Object.keys(value).some(k=>k!=="comments" && k!=="revisions") || value.comments.length+value.revisions.length>10000) return false;
  const {entry,comment,format,move}=wordReviewChecks(blocks);
  for (const c of value.comments) if (!comment(c)) return false;
  const revisions=new Set<string>();
  const ordered=new Map<string,WordReviewRevision[]>();
  const breaks=new Set<string>();
  const positions=new Map(blocks.map((b,i)=>[b.id,i]));
  for (const r of value.revisions) {
    if (!r || (r.kind==="move" ? !move(r) : r.kind==="format" ? !format(r) : !entry(r,["kind","paragraphBreak"])) || revisions.has(r.id)) return false;
    revisions.add(r.id);
    const {start,end,context}=r.anchor;
    if (r.paragraphBreak!==undefined) {
      const right=r.paragraphBreak, left=r.anchor.blockId, i=positions.get(left)!;
      if (!clean(right) || !right || right.normalize("NFC").trim()!==right || /[\t\n\u007f]/u.test(right) || right.length>64 || left===right || breaks.has(left) || breaks.has(right) ||
          blocks[i]?.type!=="paragraph" || r.text!=="¶" || start!==end ||
          (r.kind==="insert" ? start!==context.length || positions.get(right)!==i+1 || blocks[i+1]?.type!=="paragraph" :
            r.kind!=="delete" || positions.has(right) || !canSplitAt(blocks[i]!,start))) return false;
      breaks.add(left);
      breaks.add(right);
    } else if (r.kind==="move") {
      // Source positions share the same exclusion rules as deletion marks.
      const key=wordReviewKey(r.moveFrom);
      const group=ordered.get(key) ?? [];
      group.push({...r,anchor:r.moveFrom});
      ordered.set(key,group);
    } else if (r.kind!=="format" && (r.kind==="insert" ? context.slice(start,end)!==r.text : r.kind!=="delete" || start!==end)) return false;
    const key=wordReviewKey(r.anchor);
    const group=ordered.get(key) ?? [];
    group.push(r);
    ordered.set(key,group);
  }
  for (const group of ordered.values()) {
    const join=group.find(r=>r.kind==="delete" && r.paragraphBreak);
    if (join && group.some(r=>r!==join && r.kind==="delete" && r.anchor.start===join.anchor.start)) return false;
    let end=0;
    for (const r of group.sort((x,y)=>x.anchor.start-y.anchor.start || x.anchor.end-y.anchor.end)) {
      if (r.anchor.start<end) return false;
      end=r.anchor.end;
    }
  }
  return true;
}

/** Rebase one range in the same field as a rejected text change. An
 * entirely removed selection must not jump to another copy of its text. */
export function mapRejectedWordRange(change:WordReviewRevision,a:number,b:number,earlier=false,keepPoint=false) {
  const {start,end}=change.anchor;
  const delta=change.kind==="delete" ? change.text.length : start-end;
  // Deleted fragments at the same position retain their Word order.
  if (a===b && a===start && start===end && earlier) return {start:a,end:b};
  if (a>=end) return {start:a+delta,end:b+delta};
  if (b<=start) return {start:a,end:b};
  const left=Math.min(a,start), right=Math.max(start,b+delta);
  if (left!==right || a===b || keepPoint) return {start:left,end:right};
}

/** Rejecting a native revision changes the current reading at an exact offset.
 * Map the remaining ranges by this edit, never by searching for matching words. */
export function decideWordRevision(review:WordReview, id:string, accept:boolean):WordReview | undefined {
  const index=review.revisions.findIndex(r=>r.id===id);
  const change=review.revisions[index];
  if (!change || change.kind==="format" || change.kind==="move" || change.paragraphBreak!==undefined) return;
  const revisions=review.revisions.filter(r=>r!==change);
  if (accept) return {comments:review.comments,revisions};
  const {context,start,end}=change.anchor;
  const insert=change.kind==="delete" ? change.text : "";
  const updated=context.slice(0,start)+insert+context.slice(end);
  const target=wordReviewKey(change.anchor);
  let detached=false;
  const map=(anchor:WordReviewAnchor,earlier=false,keepPoint=false):WordReviewAnchor=>{
    if (wordReviewKey(anchor)!==target) return anchor;
    const range=mapRejectedWordRange(change,anchor.start,anchor.end,earlier,keepPoint);
    if (!range) { detached=true; return anchor; }
    return {...anchor,...range,context:updated};
  };
  const next={
    comments:review.comments.map(c=>mapWordCommentAnchors(c,a=>map(a,false,!c.endAnchor))),
    revisions:revisions.map((r,i)=>({...r,anchor:map(r.anchor,i<index && !(r.paragraphBreak && r.kind==="insert")),
      ...(r.moveFrom && {moveFrom:map(r.moveFrom,i<index)})})),
  };
  return detached ? undefined : next;
}
