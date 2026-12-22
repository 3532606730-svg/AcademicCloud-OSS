import type {Transaction} from "@tiptap/pm/state";
import {closeHistory,isHistoryTransaction} from "@tiptap/pm/history";
import {AddMarkStep,RemoveMarkStep,ReplaceStep} from "@tiptap/pm/transform";
import type {Node} from "@tiptap/pm/model";
import {wordFormatDifference,wordReviewTime,mapWordCommentAnchors,wordReviewKey,orderedWordCells,type WordReview,type WordReviewAnchor,type WordReviewComment,type WordReviewRevision} from "@academiccloud/compute-contracts/manuscript-types";
import {manuscriptRunFormat} from "./tiptap-manuscript-bridge.ts";

export interface TrackingSession {
  login:string;
  // Only coalesce typing produced by this editor session. An imported author
  // may have the same display name as a member.
  created:Set<string>;
}

export function wordRangeLocator(doc:Node) {
  const byId=new Map<string,{block:Node;offset:number}|null>();
  doc.forEach((block,offset)=>{
    const id=block.attrs.manuscriptBlockId;
    if (id) byId.set(id,byId.has(id) ? null : {block,offset});
  });
  function locate(anchor:WordReviewAnchor) {
    const item=byId.get(anchor.blockId);
    if (!item) return;
    const {block,offset}=item;
    let node=block, pos=offset+1;
    function descend(index:number) {
      for (let i=0;i<index;i++) pos+=node.child(i).nodeSize;
      pos++;
      node=node.child(index);
    }
    if (anchor.row!==undefined && anchor.column!==undefined) {
      if (node.type.name!=="table" || !node.maybeChild(anchor.row)?.maybeChild(anchor.column)) return;
      descend(anchor.row);
      descend(anchor.column);
      if (node.childCount!==1 || (anchor.cellId && node.attrs.researchCell?.id!==anchor.cellId)) return;
      descend(0);
    } else if (node.type.name==="blockquote" && node.childCount===1) descend(0);
    if (!node.isTextblock) return;
    // Word offsets count only text. A footnote is one ProseMirror atom but
    // has no width in manuscriptCellText. Exclude atoms at both edges.
    let text="",from=pos+anchor.start,to=pos+anchor.end,containsNote=false;
    node.forEach(child=>{
      if (child.type.name==="scholarlyFootnote") {
        if (text.length<=anchor.start) from+=child.nodeSize;
        if (text.length<anchor.end) to+=child.nodeSize;
        if (text.length>anchor.start && text.length<anchor.end) containsNote=true;
      } else text+=child.text ?? (child.type.name==="hardBreak" ? "\n" : "\u0000");
    });
    if (text===anchor.context) return {from,to:Math.max(from,to),containsNote};
  }
  return {byId,locate};
}

// A split may copy an ID or leave it unset. Assign the new identity before
// reading the mapped endpoint and record it in the same undo event.
export function ensureBlockIds(tr:Transaction) {
  const seen=new Set<string>();
  tr.doc.forEach((block,pos)=>{
    const id=block.attrs.manuscriptBlockId;
    if (id && !seen.has(id)) {seen.add(id);return;}
    const fresh=`blk_${crypto.randomUUID().slice(0,12)}`;
    seen.add(fresh);
    tr.setNodeAttribute(pos,"manuscriptBlockId",fresh);
    if (block.type.name==="paragraph" && block.attrs.manuscriptIndent==null)
      tr.setNodeAttribute(pos,"manuscriptIndent",true);
  });
}

export function wordTextTarget(doc:Node,from:number,to:number,existing?:"comment"|"revision") {
  const start=doc.resolve(from),end=doc.resolve(to);
  if (!start.sameParent(end) || !start.parent.isTextblock) return;
  const block=start.node(1),blockId=block.attrs.manuscriptBlockId;
  if (typeof blockId!=="string" || !blockId) return;
  const table=block.type.name==="table";
  if (table ? start.depth!==4 || start.node(3).childCount!==1 :
      block.type.name==="blockquote" ? start.depth!==2 || block.childCount!==1 : start.depth!==1) return;
  let context="",left=start.parentOffset,right=end.parentOffset,safe=true;
  start.parent.forEach((child,offset)=>{
    if (existing!=="comment" && child.marks.some(m=>m.type.name==="link")) safe=false;
    if (child.isText) context+=child.text;
    else if (child.type.name==="hardBreak") context+="\n";
    else if (child.type.name==="scholarlyFootnote") {
      if (offset<start.parentOffset) {left--;right--;}
      else if (offset<end.parentOffset) {if (!existing) safe=false;right--;}
    } else safe=false;
  });
  if (!safe) return;
  const cellId=table && start.node(3).attrs.researchCell?.id;
  return {blockId,...(table && {row:start.index(1),column:start.index(2)}),...(cellId && {cellId}),context,start:left,end:right};
}

// Keep revisions confined to one textblock. Only a comment can span blocks.
export function wordCommentTarget(doc:Node,from:number,to:number,existing=false) {
  const mode=existing ? "comment" : undefined;
  const start=doc.resolve(from),end=doc.resolve(to);
  if (start.sameParent(end)) {
    const anchor=wordTextTarget(doc,from,to,mode);
    return anchor && (anchor.start<anchor.end || (existing && from===to)) ? {anchor} : undefined;
  }
  if (!start.parent.isTextblock || !end.parent.isTextblock || from>=to) return;
  const anchor=wordTextTarget(doc,from,start.end(),mode);
  const endAnchor=wordTextTarget(doc,end.start(),to,mode);
  if (!anchor || !endAnchor || anchor.start>=anchor.end || endAnchor.start>=endAnchor.end) return;
  if (anchor.row!==undefined || endAnchor.row!==undefined) {
    if (start.index(0)!==end.index(0) ||
        !orderedWordCells(anchor.row!,anchor.column!,endAnchor.row!,endAnchor.column!)) return;
  } else if (anchor.blockId===endAnchor.blockId) return;
  return {anchor,endAnchor};
}

// Map the endpoints through the actual ProseMirror steps. Text comparison
// alone cannot distinguish adjacent identical readings, or follow Enter.
export function mapWordReviewTransaction(tr:Transaction) {
  const review:WordReview|null=tr.before.attrs.wordReview;
  if (!review || (!review.comments.length && !review.revisions.length) || !tr.docChanged ||
      tr.before.content===tr.doc.content || isHistoryTransaction(tr) || tr.getMeta("addToHistory")===false ||
      tr.getMeta("wordReviewDecision") || tr.getMeta("researchTableEdit")) return;
  const marks=tr.storedMarks;
  ensureBlockIds(tr);
  const before=wordRangeLocator(tr.before);
  const after=wordRangeLocator(tr.doc);
  const comments:WordReviewComment[]=[];
  const revisions:WordReviewRevision[]=[];
  let changed=false;
  function span(anchor:WordReviewAnchor,endAnchor?:WordReviewAnchor) {
    const a=before.locate(anchor),b=endAnchor ? before.locate(endAnchor) : a;
    if (!a || !b) return;
    const left=tr.mapping.mapResult(a.from,1);
    const right=a.from===b.to ? left : tr.mapping.mapResult(b.to,-1);
    if (left.deletedAcross || right.deletedAcross) {
      // A whole block can move as a delete/insert pair. Require its exact
      // identity and contents, never a matching phrase elsewhere in the file.
      if (endAnchor && anchor.row!==undefined) {
        const table=after.byId.get(anchor.blockId)?.block;
        if (!table || !before.byId.get(anchor.blockId)?.block.eq(table)) return;
      }
      const first=after.locate(anchor),last=endAnchor ? after.locate(endAnchor) : first;
      if (!first || !last || (endAnchor && first.to>=last.from)) return;
      return {from:first.from,to:last.to};
    }
    if (left.pos>right.pos) return;
    if (left.pos===right.pos && a.from!==b.to) {
      // Only a step removing this exact selection may turn a thread into a point.
      // A larger replacement or a join has no unique surviving position.
      if (endAnchor) return;
      let from=a.from,to=b.to;
      for (const [i,step] of tr.steps.entries()) {
        const map=tr.mapping.maps[i]!;
        const start=map.map(from,1),end=map.map(to,-1);
        if (start===end) {
          if (!(step instanceof ReplaceStep) || step.slice.size || step.from!==from || step.to!==to ||
              !tr.docs[i]!.resolve(from).sameParent(tr.docs[i]!.resolve(to))) return;
          break;
        }
        if (start>end) return;
        from=start;to=end;
      }
    }
    return {from:left.pos,to:right.pos};
  }
  // Reuse unchanged ProseMirror nodes, including complex cells that do not
  // expose a single textblock. A moved thread must still run forwards.
  function unchanged(a:WordReviewAnchor,b?:WordReviewAnchor) {
    const first=after.byId.get(a.blockId);
    if (!first || first.block!==before.byId.get(a.blockId)?.block) return false;
    if (!b || a.blockId===b.blockId) return true;
    const last=after.byId.get(b.blockId);
    return last && first.offset<last.offset && last.block===before.byId.get(b.blockId)?.block;
  }
  for (const c of review.comments) {
    if (unchanged(c.anchor,c.endAnchor)) {comments.push(c);continue;}
    const range=span(c.anchor,c.endAnchor);
    const target=range && wordCommentTarget(tr.doc,range.from,range.to,true);
    if (!target || (c.anchor.cellId && c.anchor.cellId!==target.anchor.cellId) ||
        (c.endAnchor?.cellId && c.endAnchor.cellId!==target.endAnchor?.cellId)) return "overlap";
    if (c.endAnchor && c.anchor.row!==undefined &&
        (!target.endAnchor || target.anchor.blockId!==c.anchor.blockId || target.anchor.row===undefined)) return "overlap";
    if (sameLocation(c.anchor,target.anchor) && sameLocation(c.endAnchor,target.endAnchor)) comments.push(c);
    else {
      changed=true;
      const {endAnchor:_old,...rest}=c;
      comments.push({...rest,...target});
    }
  }
  for (let r of review.revisions) {
    if (r.moveFrom && !unchanged(r.moveFrom)) {
      const origin=span(r.moveFrom);
      const moveFrom=origin && wordTextTarget(tr.doc,origin.from,origin.to,"revision");
      if (!moveFrom || moveFrom.start!==moveFrom.end) return "overlap";
      if (!sameLocation(r.moveFrom,moveFrom)) {changed=true;r={...r,moveFrom};}
    }
    if (unchanged(r.anchor)) {revisions.push(r);continue;}
    const range=span(r.anchor);
    const anchor=range && wordTextTarget(tr.doc,range.from,range.to,"revision");
    if (!anchor || (r.paragraphBreak && anchor.blockId!==r.anchor.blockId) || (r.anchor.cellId && r.anchor.cellId!==anchor.cellId) ||
        anchor.context.slice(anchor.start,anchor.end)!==(r.kind!=="delete" && !r.paragraphBreak ? r.text : "")) return "overlap";
    if (sameLocation(r.anchor,anchor)) revisions.push(r);
    else {changed=true;revisions.push({...r,anchor});}
  }
  if (changed) tr.setDocAttribute("wordReview",{comments,revisions});
  if (marks) tr.setStoredMarks(marks);
}

function sameLocation(a?:WordReviewAnchor,b?:WordReviewAnchor) {
  return !a || !b ? a===b : a.blockId===b.blockId && a.row===b.row && a.column===b.column &&
    a.cellId===b.cellId && a.context===b.context && a.start===b.start && a.end===b.end;
}

function record(review:WordReview,before:WordReviewAnchor,after:WordReviewAnchor,session:TrackingSession,created:string[]) {
  const {start,end,context}=before;
  const key=wordReviewKey(before);
  const same=(a:WordReviewAnchor)=>wordReviewKey(a)===key;
  const delta=after.context.length-context.length;
  const inserted=after.context.slice(start,after.end),removed=context.slice(start,end);
  if (inserted===removed) return review;
  const stale=(a:WordReviewAnchor)=>same(a) && a.context!==context;
  if (review.comments.some(c=>stale(c.anchor) || (c.endAnchor && stale(c.endAnchor))) ||
      review.revisions.some(r=>stale(r.anchor) || (r.moveFrom && stale(r.moveFrom)))) return;
  const revisions:WordReviewRevision[]=[];
  // A second input event (including IME preedit) may replace some or all of
  // our own pending insertion. Never treat its old value as a fresh deletion.
  const typing=review.revisions.find(r=>same(r.anchor) && !r.paragraphBreak && r.kind==="insert" && session.created.has(r.id) &&
    start>=r.anchor.start && end<=r.anchor.end);
  function shift(a:WordReviewAnchor) {
    if (!same(a)) return a;
    let left=a.start,right=a.end;
    if (a.end<=start) { /* before the edit */ }
    else if (a.start>=end) { left+=delta;right+=delta; }
    else {
      left=Math.min(left,start);
      right=Math.max(after.end,right+delta);
    }
    return {...a,context:after.context,start:left,end:right};
  }
  const comments:WordReviewComment[]=[];
  for (const c of review.comments) {
    const a=c.anchor;
    if (!c.endAnchor && a.start===a.end) {
      if (!same(a)) {comments.push(c);continue;}
      // Match the right affinity of mapResult(pos, 1) outside tracking.
      if (start<a.start && a.start<end) return;
      const pos=a.start>=end ? a.start+delta : a.start;
      comments.push({...c,anchor:{...a,start:pos,end:pos,context:after.context}});
      continue;
    }
    const next=mapWordCommentAnchors(c,shift);
    if (next.endAnchor && next.endAnchor.start>=next.endAnchor.end) return;
    if (next.anchor.start>=next.anchor.end &&
        (next.endAnchor || a.start!==start || a.end!==end)) return;
    comments.push(next);
  }
  let merged=false;
  for (let r of review.revisions) {
    if (r.moveFrom && same(r.moveFrom)) {
      const point=r.moveFrom.start;
      if (start<point && point<end) return;
      const pos=point>=end ? point+delta : point;
      r={...r,moveFrom:{...r.moveFrom,context:after.context,start:pos,end:pos}};
    }
    const a=r.anchor;
    if (!same(a)) {revisions.push(r);continue;}
    if (r.paragraphBreak && r.kind==="insert") {
      const pos=after.context.length;
      revisions.push({...r,anchor:{...after,start:pos,end:pos}});
      continue;
    }
    if (r===typing) {
      const anchor={...a,end:a.end+delta,context:after.context};
      if (anchor.end>anchor.start) revisions.push({...r,anchor,text:after.context.slice(anchor.start,anchor.end)});
      continue;
    }
    if (a.start<end && a.end>start) return;
    if (typing && start===end && start===typing.anchor.end && a.start===start && a.end===start) {
      revisions.push({...r,anchor:{...after,start:after.end}});
      continue;
    }
    if (!r.paragraphBreak && r.kind==="delete" && !typing && !inserted && !merged && session.created.has(r.id) && (a.start===start || a.start===end)) {
      revisions.push({...r,anchor:{...after,end:start},text:a.start===end ? removed+r.text : r.text+removed});
      merged=true;
    } else {
      revisions.push({...r,anchor:shift(a)});
    }
  }
  function add(kind:"insert"|"delete",text:string) {
    const id=crypto.randomUUID();
    created.push(id);
    session.created.add(id);
    revisions.push({id,author:session.login,kind,text,...wordReviewTime(),anchor:kind==="insert" ? after : {...after,end:start}});
  }
  if (!typing) {
    if (removed && !merged) add("delete",removed);
    if (inserted) add("insert",inserted);
  }
  return {comments,revisions};
}

// Only accept a naked top-level split/join. A paste or replacement may
// change the paragraph count while also replacing text or its formatting.
function trackParagraphBreak(tr:Transaction,step:ReplaceStep,review:WordReview,session:TrackingSession) {
  const split=step.from===step.to && step.slice.openStart===1 && step.slice.openEnd===1 && step.slice.size===2;
  const join=step.to===step.from+2 && !step.slice.size && !step.slice.openStart && !step.slice.openEnd;
  if (!split && !join) return "structure";
  const marks=tr.storedMarks;
  ensureBlockIds(tr);
  const pair=split ? tr.doc : tr.before;
  const start=pair.resolve(step.from),end=pair.resolve(step.from+2);
  if (start.depth!==1 || end.depth!==1 || start.end()!==step.from || end.parentOffset!==0) return "structure";
  const left=start.parent,right=end.parent;
  const paragraphBreak=right.attrs.manuscriptBlockId;
  const single=(split ? tr.before : tr.doc).resolve(step.from).parent;
  if (!paragraphBreak || left.type.name!=="paragraph" || !single.sameMarkup(left) ||
      !right.hasMarkup(left.type,{...left.attrs,manuscriptBlockId:paragraphBreak},left.marks) ||
      !single.content.eq(left.content.append(right.content))) return "structure";
  const anchor=wordTextTarget(tr.doc,step.from,step.from);
  if (!anchor) return "structure";
  const involved=new Set([anchor.blockId,paragraphBreak]);
  if (review.revisions.some(r=>r.paragraphBreak && (involved.has(r.anchor.blockId) || involved.has(r.paragraphBreak)))) return "overlap";
  if (review.revisions.length+review.comments.length>=10000) return "limit";
  if (mapWordReviewTransaction(tr)) return "overlap";
  const mapped:WordReview=tr.doc.attrs.wordReview ?? review;
  const id=crypto.randomUUID();
  const revision:WordReviewRevision={id,author:session.login,...wordReviewTime(),anchor,
    kind:split ? "insert" : "delete",text:"¶",paragraphBreak};
  closeHistory(tr).setDocAttribute("wordReview",{...mapped,revisions:[...mapped.revisions,revision]})
    .setMeta("authoredRevisions",[id]).setMeta("skipTrailingNode",true);
  if (marks) tr.setStoredMarks(marks);
}

// Marks do not move text, but a single toolbar command can split or merge
// runs and remove several marks before adding their replacements. Compare
// the two final readings at the union of their text boundaries.
function trackFormatting(tr:Transaction,steps:(AddMarkStep|RemoveMarkStep)[],review:WordReview,session:TrackingSession) {
  let from=tr.doc.content.size,to=0;
  for (const step of steps) {
    if (step.mark.type.name==="link") return "structure";
    from=Math.min(from,step.from);
    to=Math.max(to,step.to);
  }
  const old:{node:Node;end:number}[]=[];
  tr.before.nodesBetween(from,to,(node,pos)=>{
    if (node.isText) old.push({node,end:pos+node.nodeSize});
  });
  const added:WordReviewRevision[]=[];
  let i=0,issue:"structure"|"limit"|undefined;
  tr.doc.nodesBetween(from,to,(node,pos)=>{
    if (issue || !node.isText) return;
    const end=Math.min(pos+node.nodeSize,to);
    const after=manuscriptRunFormat(node.toJSON().marks);
    for (let start=Math.max(pos,from);start<end;) {
      while (old[i]!.end<=start) i++;
      const prior=old[i]!,stop=Math.min(end,prior.end);
      const formatChange=wordFormatDifference(manuscriptRunFormat(prior.node.toJSON().marks),after);
      if (formatChange) {
        if (review.revisions.length+review.comments.length+added.length>=10000) {issue="limit";return;}
        const anchor=wordTextTarget(tr.doc,start,stop);
        if (!anchor) {issue="structure";return;}
        added.push({id:crypto.randomUUID(),author:session.login,kind:"format",formatChange,anchor,
          text:anchor.context.slice(anchor.start,anchor.end),...wordReviewTime()});
      }
      start=stop;
    }
  });
  if (issue || !added.length) return issue;
  const marks=tr.storedMarks;
  closeHistory(tr).setDocAttribute("wordReview",{...review,revisions:[...review.revisions,...added]})
    .setMeta("authoredRevisions",added.map(r=>r.id)).setMeta("skipTrailingNode",true);
  if (marks) tr.setStoredMarks(marks);
}

// Store review changes on the very transaction that edited the body. History
// then replays both together. Multi-match replacement either tracks every
// match (using each step's own pre-image) or applies none.
export function trackWordText(tr:Transaction,session:TrackingSession) {
  if (!tr.docChanged || isHistoryTransaction(tr) || tr.getMeta("addToHistory")===false ||
      tr.getMeta("wordReviewDecision") || tr.before.content===tr.doc.content) return;
  const created:string[]=[];
  const previous:WordReview|null=tr.before.attrs.wordReview;
  let review:WordReview=previous ?? {comments:[],revisions:[]};
  if (tr.steps.every(step=>step instanceof AddMarkStep || step instanceof RemoveMarkStep))
    return trackFormatting(tr,tr.steps,review,session);
  const first=tr.steps[0];
  if (tr.steps.length===1 && first instanceof ReplaceStep && tr.doc.childCount!==tr.before.childCount)
    return trackParagraphBreak(tr,first,review,session);
  for (const [i,step] of tr.steps.entries()) {
    if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) {
      if (step.mark.type.name==="link") return "structure";
      continue;
    }
    if (!(step instanceof ReplaceStep) || step.slice.openStart || step.slice.openEnd) return "structure";
    const before=wordTextTarget(tr.docs[i]!,step.from,step.to);
    const after=wordTextTarget(tr.docs[i+1] ?? tr.doc,step.from,step.from+step.slice.size);
    if (!before || !after || wordReviewKey(before)!==wordReviewKey(after) || before.start!==after.start) return "structure";
    const next=record(review,before,after,session,created);
    if (!next) return "overlap";
    review=next;
  }
  if (review.revisions.length+review.comments.length>10000) return "limit";
  if (review!==previous && (previous || review.revisions.length)) {
    if (created.length) tr.setMeta("authoredRevisions",created);
    const marks=tr.storedMarks;
    tr.setDocAttribute("wordReview",review).setMeta("skipTrailingNode",true);
    if (marks) tr.setStoredMarks(marks);
  }
}
