import {fieldFormat} from "./manuscript-ooxml-caption.js";
import {reshapeWordParagraphs,splitRuns} from "./manuscript-word-paragraphs.js";
import {validWordReview, wordReviewKey, type ManuscriptBlockNode, type ManuscriptTableCell, type ManuscriptInlineNode,
  type WordFormatChange, type WordReview, type WordReviewAnchor, type WordReviewComment, type WordReviewRevision} from "./manuscript-types.js";

const w="http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const office="http://schemas.microsoft.com/office/word/";
const reviewNamespaces=' xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:w16du="'+office+'2023/wordml/word16du" mc:Ignorable="w16du"';
const rel="http://schemas.microsoft.com/office/";
const hex=(id:number)=>id.toString(16).toUpperCase().padStart(8,"0");

export type FormatMark={attributes:string;change:WordFormatChange};
type Emit=(fragment:ManuscriptInlineNode,mark?:FormatMark)=>string;
type Events={format?:()=>FormatMark;stopFormat?:boolean;close:string;open:string;points:string;deletions:((emit:Emit)=>string)[];begin:string;end:string};

export function wordReviewWriter(review:WordReview|undefined,blocks:readonly ManuscriptBlockNode[],escape:(s:string)=>string,run:(s:string)=>string) {
  if (review!==undefined && !validWordReview(review,blocks)) throw new Error("invalid_word_review");
  const marks=review?.revisions.filter(r=>r.paragraphBreak) ?? [];
  const deleted=marks.filter(r=>r.kind==="delete");
  if (deleted.length && review) {
    const physical=reshapeWordParagraphs(blocks,{...review,revisions:review.revisions.filter(r=>!r.paragraphBreak)},deleted,true);
    if (!physical) throw new Error("invalid_word_review");
    blocks=physical.blocks;
    review={...physical.wordReview,revisions:[...physical.wordReview.revisions,...marks]};
  }
  const paragraphMarks=new Map<string,string>();
  const data:{name:string;data:Buffer}[]=[],types:string[]=[],rels:string[]=[];
  function part(name:string,relation:string,root:string,ns:string,body:string) {
    data.push({name:"word/"+name+".xml",data:Buffer.from('<'+root+' '+ns+'>'+body+'</'+root+'>')});
    types.push('<Override PartName="/word/'+name+'.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.'+name+'+xml"/>');
    rels.push('<Relationship Id="rIdReview'+data.length+'" Type="'+relation+name+'" Target="'+name+'.xml"/>');
  }
  const byTarget=new Map<string,Map<number,Events>>();
  function at(anchor:Pick<WordReviewAnchor,"blockId"|"row"|"column">,offset:number) {
    const key=wordReviewKey(anchor);
    let events=byTarget.get(key);
    if (!events) byTarget.set(key,events=new Map());
    let event=events.get(offset);
    if (!event) events.set(offset,event={close:"",open:"",points:"",deletions:[],begin:"",end:""});
    return event;
  }
  function attrs(item:WordReviewComment|WordReviewRevision,id:number) {
    // Word displays the legacy field as local wall time, even with the Z.
    // Preserve imported values. Generate it on the exporting device only.
    const utc=item.dateUtc && new Date(item.dateUtc);
    const date=item.date ?? (utc && new Date(utc.getTime()-utc.getTimezoneOffset()*60000).toISOString());
    return ' w:id="'+id+'" w:author="'+escape(item.author)+'"'+(date ? ' w:date="'+date+'"' : "");
  }
  if (review?.comments.length) {
    const comments:string[]=[],extended:string[]=[],ids:string[]=[],times:string[]=[];
    const paraIds=new Map<string,string>();
    // Word replaces the entire field result on update, deleting comments within it.
    // Keep the original editorial selection in the manuscript, expanding only the DOCX range.
    const byId=new Map(blocks.map(b=>[b.id,b]));
    const boundaries=new Map<string,Map<number,[number,number]>>();
    function edge(anchor:WordReviewAnchor,side:"start"|"end") {
      const key=wordReviewKey(anchor);
      let inside=boundaries.get(key);
      if (!inside) {
        inside=new Map();
        boundaries.set(key,inside);
        const block=byId.get(anchor.blockId);
        const nodes=block && "children" in block ? block.children :
          block?.type==="table" ? block.rows[anchor.row!]?.[anchor.column!] : undefined;
        let offset=0;
        if (nodes && typeof nodes!=="string") for (const n of nodes) {
          if (n.type!=="text") continue;
          const end=offset+n.text.length;
          if (n.captionReference || n.captionSequence) for (let i=offset+1;i<end;i++) inside.set(i,[offset,end]);
          offset=end;
        }
      }
      return inside.get(anchor[side])?.[side==="start" ? 0 : 1] ?? anchor[side];
    }
    // Word can open a non-adjacent reply as a new thread even with a
    // matching paraIdParent. Keep document markers and all parts in step.
    const threads=new Map<string,WordReviewComment[]>();
    for (const c of review.comments) {
      if (c.parentId===undefined) threads.set(c.id,[c]);
      else threads.get(c.parentId)!.push(c);
    }
    [...threads.values()].flat().forEach((c,i)=>{
      const para=hex(i+1),durable=hex(0x10000000+i);
      paraIds.set(c.id,para);
      const tail=c.endAnchor ?? c.anchor;
      const start=edge(c.anchor,"start"), end=edge(tail,"end");
      const head=at(c.anchor,start);
      const open='<w:commentRangeStart w:id="'+i+'"/>';
      const close='<w:commentRangeEnd w:id="'+i+'"/><w:r><w:commentReference w:id="'+i+'"/></w:r>';
      // Emit a collapsed pair together. Normal closes precede opens at the
      // same offset, which would reverse the two markers of a point.
      if (!c.endAnchor && start===end) head.points+=open+close;
      else {
        head.open+=open;
        at(tail,end).close+=close;
      }
      comments.push('<w:comment'+attrs(c,i)+'><w:p w14:paraId="'+para+'"><w:r><w:annotationRef/></w:r><w:r>'+run(c.text)+'</w:r></w:p></w:comment>');
      const parent=c.parentId ? ' w15:paraIdParent="'+paraIds.get(c.parentId)+'"' : "";
      extended.push('<w15:commentEx w15:paraId="'+para+'"'+parent+' w15:done="'+Number(c.done)+'"/>');
      ids.push('<w16cid:commentId w16cid:paraId="'+para+'" w16cid:durableId="'+durable+'"/>');
      times.push('<w16cex:commentExtensible w16cex:durableId="'+durable+'"'+(c.dateUtc ? ' w16cex:dateUtc="'+c.dateUtc+'"' : "")+'/>');
    });
    part("comments","http://schemas.openxmlformats.org/officeDocument/2006/relationships/","w:comments",
      'xmlns:w="'+w+'" xmlns:w14="'+office+'2010/wordml" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="w14"',comments.join(""));
    part("commentsExtended",rel+"2011/relationships/","w15:commentsEx",'xmlns:w15="'+office+'2012/wordml"',extended.join(""));
    part("commentsIds",rel+"2016/09/relationships/","w16cid:commentsIds",'xmlns:w16cid="'+office+'2016/wordml/cid"',ids.join(""));
    part("commentsExtensible",rel+"2018/08/relationships/","w16cex:commentsExtensible",'xmlns:w16cex="'+office+'2018/wordml/cex"',times.join(""));
  }
  let nextId=review?.comments.length ?? 0;
  const paragraphs=review?.revisions.some(r=>r.kind==="move")
    ? new Map(blocks.filter(b=>b.type==="paragraph").map(b=>[b.id,b])) : undefined;
  review?.revisions.forEach(r=>{
    const metadata=()=>attrs(r,nextId++)+(r.dateUtc ? ' w16du:dateUtc="'+r.dateUtc+'"' : "");
    if (r.kind==="move") {
      const name="move"+nextId;
      function side(tag:string) {
        const id=nextId++;
        return {open:"<w:"+tag+"RangeStart"+attrs(r,id)+' w:name="'+name+'"/><w:'+tag+metadata()+'>',
          close:"</w:"+tag+"><w:"+tag+'RangeEnd w:id="'+id+'"/>'};
      }
      const from=side("moveFrom"),to=side("moveTo");
      const {blockId,start,end}=r.anchor;
      const target=paragraphs?.get(blockId);
      if (!target || !r.moveFrom) throw new Error("invalid_word_review");
      // Word uses ordinary formatted runs on both sides, including moveFrom.
      at(r.moveFrom,r.moveFrom.start).deletions.push(emit=>{
        const {right}=splitRuns(target,start);
        const {left}=splitRuns({...target,children:right},end-start);
        return from.open+left.map(node=>emit(node)).join("")+from.close;
      });
      at(r.anchor,start).begin=to.open;
      at(r.anchor,end).end=to.close;
      return;
    }
    if (r.kind==="format") {
      // Each split run requires its own native Word revision ID.
      at(r.anchor,r.anchor.start).format=()=>({attributes:metadata(),change:r.formatChange!});
      at(r.anchor,r.anchor.end).stopFormat=true;
      return;
    }
    const attributes=metadata();
    if (r.paragraphBreak) {
      paragraphMarks.set(r.anchor.blockId,"<w:rPr><w:"+(r.kind==="insert" ? "ins" : "del")+attributes+"/></w:rPr>");
      return;
    }
    const start=at(r.anchor,r.anchor.start);
    if (r.kind==="insert") {
      start.begin='<w:ins'+attributes+'>';
      at(r.anchor,r.anchor.end).end="</w:ins>";
    } else {
      const text=run(r.text).replace(/<(\/?)w:t\b/gu,"<$1w:delText");
      start.deletions.push(()=>'<w:del'+attributes+'><w:r>'+text+'</w:r></w:del>');
    }
  });

  // Split only at annotation boundaries. Each fragment keeps its original formatting.
  function render(blockId:string,cell:ManuscriptTableCell,emit:Emit,row?:number,column?:number) {
    if (!byTarget.size) return;
    const events=byTarget.get(wordReviewKey({blockId,...(row!==undefined && column!==undefined && {row,column})}));
    if (!events) return;
    const offsets=[...events.keys()].sort((a,b)=>a-b);
    const parts:string[]=[];
    let index=0,base=0,opening="";
    let format:Events["format"];
    for (const node of typeof cell==="string" ? [{type:"text" as const,text:cell}] : cell) {
      // Footnote and NOTEREF markers have no offset in manuscriptCellText.
      // End ranges before a boundary marker, start new ones after it.
      if (node.type==="footnote") {
        parts.push(emit(node));
        continue;
      }
      if (!node.text.length) continue;
      if (opening) { parts.push(opening); opening=""; }
      let pos=0;
      let fieldStart=-1;
      const fragment=(text:string)=>{
        if (!node.captionReference || text===node.text) return emit({...node,text},format?.());
        // A review marker inside a multi-digit REF must split its result, never the field.
        if (fieldStart<0) fieldStart=parts.length;
        const {captionReference,...plain}=node;
        return emit({...plain,text},format?.());
      };
      while (index<offsets.length && offsets[index]!<=base+node.text.length) {
        const offset=offsets[index++]!;
        if (offset>base+pos) parts.push(fragment(node.text.slice(pos,offset-base)));
        const e=events.get(offset)!;
        if (e.stopFormat) format=undefined;
        if (e.format) format=e.format;
        parts.push(e.end,e.close,...e.deletions.map(write=>write(emit)),e.points);
        if (offset===base+node.text.length) opening=e.open+e.begin;
        else parts.push(e.open,e.begin);
        pos=offset-base;
      }
      if (pos<node.text.length) parts.push(fragment(node.text.slice(pos)));
      if (fieldStart>=0 && node.captionReference) {
        const ref=node.captionReference;
        const content=parts.splice(fieldStart).join("");
        parts.push('<w:fldSimple w:instr=" REF '+escape(ref.bookmark)+(ref.hyperlink ? " \\h" : "")+fieldFormat(ref)+' ">'+content+'</w:fldSimple>');
      }
      base+=node.text.length;
    }
    if (!index && !base) {
      const e=events.get(0);
      if (e) parts.push(...e.deletions.map(write=>write(emit)),e.points);
    }
    return parts.join("");
  }
  function bookmark(blockId:string,start:number,end:number,name:string,id:number) {
    at({blockId},start).open+='<w:bookmarkStart w:id="'+id+'" w:name="'+escape(name)+'"/>';
    const last=at({blockId},end);
    last.close='<w:bookmarkEnd w:id="'+id+'"/>'+last.close;
  }
  const namespaces=review?.revisions.some(r=>r.dateUtc) ? reviewNamespaces : "";
  return {render,bookmark,data,types,rels,namespaces,blocks,paragraphMarks};
}
