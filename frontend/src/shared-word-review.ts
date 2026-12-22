import {Extension,type Editor} from "@tiptap/core";
import {Fragment,type Node} from "@tiptap/pm/model";
import {Plugin,PluginKey,TextSelection} from "@tiptap/pm/state";
import {CellSelection} from "@tiptap/pm/tables";
import {Decoration,DecorationSet} from "@tiptap/pm/view";
import {manuscriptCellText,type ManuscriptBlockNode,type WordReview} from "@academiccloud/compute-contracts/manuscript-types";
import "./shared-word-review.css";
import {nativeReviewRange,sharedSpanReader,type ReviewRange,type SharedManuscriptBlock} from "../../backend/src/contracts/shared-manuscript-edits.ts";
import type {SharedManuscriptSuggestionView as Suggestion} from "./scholarly-v2-api.ts";
import {wordCommentTarget,wordRangeLocator} from "./manuscript-word-tracking.ts";
import {describeWordFormatChange} from "./manuscript-word-format.ts";

type ReviewMark=Pick<Suggestion,"id"|"authorLogin"|"fileAuthor"|"blockId"|"kind"|"proposedText"|"quoteText"|"status"|
  "baseRevision"|"anchor"|"detached"|"parentId"|"origin"|"paragraphBreak"|"moveFrom"|"formatChange">;

// Comments and revisions in a DOCX have independent ID spaces. The local
// rendering key never becomes a shared thread ID or proof of authorship.
export function privateWordMarks(review:WordReview,revision:number):ReviewMark[] {
  const rows=review.comments.filter(c=>c.parentId===undefined).map<ReviewMark>(c=>({
    id:"comment:"+c.id,authorLogin:"",fileAuthor:c.author,blockId:c.anchor.blockId,kind:"comment",origin:"document",
    proposedText:c.text,quoteText:"",status:c.done ? "accepted":"open",baseRevision:revision,
    anchor:nativeReviewRange(c.anchor,c.endAnchor),
  }));
  for (const r of review.revisions) rows.push({
    id:"revision:"+r.id,authorLogin:"",fileAuthor:r.author,blockId:r.anchor.blockId,kind:r.kind,origin:"document",
    proposedText:r.text,quoteText:"",status:"open",baseRevision:revision,anchor:nativeReviewRange(r.anchor),
    ...(r.paragraphBreak && {paragraphBreak:r.paragraphBreak}),...(r.formatChange && {formatChange:r.formatChange}),
    ...(r.moveFrom && {moveFrom:{...nativeReviewRange(r.moveFrom),blockId:r.moveFrom.blockId}}),
  });
  return rows;
}

type Blocks=readonly SharedManuscriptBlock[];
export interface SharedWordReviewOptions {
  blocks:Blocks;
  revision:number;
  suggestions:readonly ReviewMark[];
  activeId?:string|null|undefined;
  onSelect:(id:string)=>void;
  zh?:boolean;
}

// Word's standalone paragraph mapper also handles the single paragraph in
// a shared list item. Keep its index outside the native Word anchor format.
function listParagraph(doc:Node,list:Node,offset:number,item:number) {
  const entry=list.maybeChild(item),p=entry?.firstChild;
  if (!entry || entry.childCount!==1 || !p?.isTextblock) return;
  let base=offset+2;
  for (let i=0;i<item;i++) base+=list.child(i).nodeSize;
  const paragraph=p.type.create({...p.attrs,manuscriptBlockId:list.attrs.manuscriptBlockId},p.content);
  return {doc:doc.copy(Fragment.from(paragraph)),base};
}

export function readSharedWordSelection(editor:Editor,blocks:Blocks,purpose:"review"|"assistant"="review"):
  {blockId:string;anchor:ReviewRange;quoteText:string}|undefined {
  const {doc,selection}=editor.state;
  let {from,to}=selection;
  if (selection instanceof CellSelection) {
    // Shared spans are continuous in reading order. Never silently include
    // unselected cells in a rectangular, partial-width selection.
    from=Infinity;to=0;
    let count=0,covered=0;
    selection.forEachCell((cell,pos)=>{
      from=Math.min(from,pos+2);
      to=Math.max(to,pos+cell.nodeSize-2);
      count++;
    });
    doc.nodesBetween(from,to,node=>{
      if (node.type.name==="tableCell" || node.type.name==="tableHeader") covered++;
    });
    if (count!==covered) return;
  } else if (!(selection instanceof TextSelection)) return;
  const start=doc.resolve(from);
  const item=start.depth===3 && start.node(2).type.name==="listItem" ? start.index(1) : undefined;
  const list=item!==undefined ? listParagraph(doc,start.node(1),start.before(1),item) : undefined;
  // A list caret locates the assistant's context. Shared reviews still require selected list text.
  if (item!==undefined && (!list || !start.sameParent(doc.resolve(to)) || (purpose==="review" && from===to))) return;
  const target=list ? wordCommentTarget(list.doc,from-list.base,to-list.base,true) : wordCommentTarget(doc,from,to,true);
  if (!target) return;
  const {anchor:first,endAnchor:last}=target;
  const {blockId,context,...range}=first;
  if (!last) return {blockId,anchor:{...range,...(item!==undefined && {item})},quoteText:context.slice(range.start,range.end)};
  const anchor:ReviewRange={...range,end:last.end,endBlockId:last.blockId,
    ...(last.row!==undefined && last.column!==undefined && {endRow:last.row,endColumn:last.column}),
    ...(last.cellId && {endCellId:last.cellId})};
  const span=sharedSpanReader(blocks).read(blockId,anchor);
  if (span && span.firstText===context && span.lastText===last.context) return {blockId,anchor,quoteText:span.quote};
}

function sharedLocator(doc:Node,blocks:Blocks) {
  const positions=new Map(blocks.map((block,index)=>[block.id,index]));
  const spans=sharedSpanReader(blocks);
  const word=wordRangeLocator(doc);
  return (blockId:string,range?:ReviewRange,append=false)=>{
    const index=positions.get(blockId);
    const entry=word.byId.get(blockId);
    if (index===undefined || !entry) return;
    const block=blocks[index] as ManuscriptBlockNode;
    if (range?.endBlockId) {
      const span=spans.endpoints(blockId,range);
      if (!span || range.start<0 || range.start>=span.firstText.length || range.end<=0 || range.end>span.lastText.length) return;
      const a=word.locate({...range,blockId,context:span.firstText,end:span.firstText.length});
      const b=word.locate({blockId:range.endBlockId,start:0,end:range.end,context:span.lastText,
        ...(range.endRow!==undefined && range.endColumn!==undefined && {row:range.endRow,column:range.endColumn}),
        ...(range.endCellId && {cellId:range.endCellId})});
      if (a && b && a.from<b.to) return {from:a.from,to:b.to,text:""};
      return;
    }
    const {row,column,item}=range ?? {};
    const field=block.type==="table" && row!==undefined && column!==undefined ? block.rows[row]?.[column] :
      block.type==="list" && item!==undefined ? block.items[item] : undefined;
    const context=field===undefined ? spans.textAt(index) : manuscriptCellText(field);
    if (context===undefined) return;
    const start=range?.start ?? (append ? context.length : 0),end=range?.end ?? context.length;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start<0 || start>end || end>context.length) return;
    const list=item!==undefined && block.type==="list" ? listParagraph(doc,entry.block,entry.offset,item) : undefined;
    if (item!==undefined && !list) return;
    const pos=(list ? wordRangeLocator(list.doc) : word).locate({...range,blockId,start,end,context});
    const base=list?.base ?? 0;
    if (pos) return {from:pos.from+base,to:pos.to+base,text:context.slice(start,end)};
  };
}

type MarkKind="insert"|"delete"|"comment"|"move"|"format";
function decorations(doc:Node,{suggestions,blocks,revision,activeId,zh=false}:SharedWordReviewOptions) {
  if (!suggestions.length) return DecorationSet.empty;
  const locate=sharedLocator(doc,blocks);
  const marks:Decoration[]=[];
  for (const s of suggestions) {
    const active=s.id===activeId;
    if (s.detached || s.parentId || s.status==="withdrawn" || (!active && s.status!=="open")) continue;
    const native=s.origin==="document";
    if ((native || (!s.anchor && s.kind!=="comment")) && s.baseRevision!==revision) continue;
    const range=locate(s.blockId,s.anchor,s.kind==="insert");
    if (!range) continue;
    const {from,to,text}=range;
    function mark(kind:MarkKind,left:number,right:number,content?:string) {
      const cls="shared-word-mark shared-word-"+kind+(active ? " is-active" : "");
      const title=kind==="format" ? describeWordFormatChange(s.formatChange,zh) : s.authorLogin || s.fileAuthor || "";
      if (left<right) {
        marks.push(Decoration.inline(left,right,{nodeName:"span",class:cls,title,"data-shared-review":s.id}));
      } else if (content) {
        marks.push(Decoration.widget(left,view=>{
          const el=view.dom.ownerDocument.createElement("span");
          el.className=cls+" shared-word-widget";
          el.dataset.sharedReview=s.id;
          el.title=title;
          el.textContent=content;
          return el;
        },{side:kind==="delete" ? -1 : 1,ignoreSelection:true}));
      }
    }
    if (s.kind==="comment" || s.status!=="open") {
      mark("comment",from,to,"⁕");
    } else if (native) {
      // The shared document is the current Word reading. Deleted text and
      // move origins have zero width. Existing insertions must appear once.
      if (s.paragraphBreak) mark(s.kind==="insert" ? "insert" : "delete",from,from,"¶");
      else if (s.kind==="delete" && from===to) mark("delete",from,to,s.proposedText);
      else if ((s.kind==="insert" || s.kind==="format" || s.kind==="move") && text===s.proposedText) {
        mark(s.kind,from,to);
        const old=s.moveFrom && locate(s.moveFrom.blockId,s.moveFrom);
        if (old && old.from===old.to) mark("delete",old.from,old.to,text);
      }
    } else if (!s.anchor || text===s.quoteText) {
      if (s.kind==="replace" || s.kind==="delete") mark("delete",from,to);
      if (s.kind==="replace" || s.kind==="insert") mark("insert",to,to,s.proposedText);
    }
  }
  return DecorationSet.create(doc,marks);
}

const key=new PluginKey<{marks:DecorationSet;onSelect?:(id:string)=>void}>("sharedWordReview");
const empty={marks:DecorationSet.empty};
export const SharedWordReview=Extension.create({
  name:"sharedWordReview",
  addProseMirrorPlugins() {
    return [new Plugin({
      key,
      state:{
        init:()=>empty,
        apply(tr,prev) {
          const options:SharedWordReviewOptions|undefined=tr.getMeta(key);
          if (options) return {marks:decorations(tr.doc,options),onSelect:options.onSelect};
          return tr.docChanged ? empty : prev;
        },
      },
      props:{
        decorations:state=>key.getState(state)?.marks,
        handleDOMEvents:{
          click(view,event) {
            // Chromium fires click at the end of a drag even in a read-only
            // manuscript. A fresh passage selection takes precedence.
            const selection=view.dom.ownerDocument.getSelection();
            if (selection && !selection.isCollapsed && view.dom.contains(selection.anchorNode)) return false;
            const id=event.target instanceof Element && event.target.closest<HTMLElement>("[data-shared-review]")?.dataset.sharedReview;
            if (id) key.getState(view.state)?.onSelect?.(id);
            return false;
          },
        },
      },
    })];
  },
});

export function updateSharedWordReview(editor:Editor,options:SharedWordReviewOptions) {
  if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(key,options).setMeta("addToHistory",false).setMeta("skipTrailingNode",true));
}

export function scrollSharedWordReview(editor:Editor,id:string):boolean {
  if (editor.isDestroyed) return false;
  const marks=Array.from(editor.view.dom.querySelectorAll<HTMLElement>("[data-shared-review]")).filter(el=>el.dataset.sharedReview===id);
  const mark=marks.find(el=>!el.classList.contains("shared-word-delete")) ?? marks[0];
  mark?.scrollIntoView?.({block:"center",inline:"nearest"});
  return !!mark;
}
