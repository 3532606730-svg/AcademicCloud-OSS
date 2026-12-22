import { useState } from "react";
import { closeHistory } from "@tiptap/pm/history";
import { getMarkRange, type Editor } from "@tiptap/core";
import type { Transaction } from "@tiptap/pm/state";
import type { Node, Mark } from "@tiptap/pm/model";
import type { ManuscriptInlineNode } from "@academiccloud/compute-contracts/manuscript-types";
import { noteSnapshot } from "./tiptap-manuscript-bridge.ts";
import { captionTitleText, captionTargets, renameManuscriptCaption, captionReferenceTarget, numberManuscriptCaption, refreshCaptionNumbers, type CaptionPart, type ManuscriptBlockNode } from "@academiccloud/compute-contracts/manuscript-types";

const newBookmark=()=>"_Ref"+crypto.randomUUID().replaceAll("-","");

type Target = Extract<ManuscriptBlockNode,{type:"table"|"figure"}>;
type Heading = Extract<ManuscriptBlockNode,{type:"heading"}>;
type RestartLevel = 0 | Heading["level"];

// Resolve in the live document. Ordinals and positions can change during collaboration.
export function followCaptionLink(editor:Editor, link:HTMLElement) {
  const key=link.dataset.captionReference?.toLowerCase();
  if (!key || !editor.view.dom.contains(link)) return;
  let target:HTMLElement | undefined;
  editor.state.doc.forEach((node,pos)=>{
    if (target) return;
    if (node.type.name==="paragraph") {
      node.forEach((child,start)=>{
        if (target || !child.isText) return;
        const bookmark=child.marks.find(m=>m.type.name==="textBookmark")?.attrs.bookmark;
        const caption=child.marks.find(m=>m.type.name==="captionSequence")?.attrs.number.captionBookmark;
        if (bookmark?.toLowerCase()===key) {
          target=editor.view.nodeDOM(pos+1+start)?.parentElement?.closest<HTMLElement>("[data-text-bookmark]") ?? undefined;
        } else if (caption?.toLowerCase()===key) {
          const element=editor.view.nodeDOM(pos);
          if (element instanceof HTMLElement) target=element;
        }
      });
      return;
    }
    if (node.type.name!=="image" && node.type.name!=="table") return;
    const figure=node.type.name==="image" ? node.attrs.figure as Target : undefined;
    const number=figure?.captionNumber ?? node.attrs.captionNumber;
    const caption=figure?.caption ?? node.attrs.manuscriptCaption;
    if (!number || !caption || !captionTargets(caption,number).some(([name])=>name.toLowerCase()===key)) return;
    const element=editor.view.nodeDOM(pos);
    if (element instanceof HTMLElement) target=element.querySelector<HTMLElement>(figure ? "figcaption" : "table") ?? element;
  });
  if (!target) return;
  target.scrollIntoView({block:target.tagName==="TABLE" ? "start" : "center",inline:"nearest"});
  target.animate?.([{outline:"2px solid currentColor"},{outline:"2px solid transparent"}],1200);
}

function updateCaption(tr:Transaction,pos:number,block:Target) {
  if (block.type==="figure") tr.setNodeAttribute(pos,"figure",Object.freeze(block));
  else tr.setNodeAttribute(pos,"manuscriptCaption",block.caption).setNodeAttribute(pos,"captionNumber",block.captionNumber);
}

// Apply cached numbers before review mapping, in the same undo step as the edit.
export function syncCaptionFields(tr:Transaction) {
  const blocks:ManuscriptBlockNode[]=[];
  const positions:number[]=[];
  const fields:{node:Node;pos:number;mark:Mark;block:number;child:number}[]=[];
  const doc=tr.doc;
  doc.descendants((node,pos,parent)=>{
    if (parent===doc && node.type.name==="paragraph" && node.content.content.some(child=>
      child.marks.some(m=>m.type.name==="captionSequence" || m.type.name==="textBookmark" || m.type.name==="captionReference") ||
      (child.type.name==="scholarlyFootnote" && noteSnapshot(child.attrs)?.noteBookmark))) {
      const children:ManuscriptInlineNode[]=[];
      let offset=0;
      node.forEach((child,start)=>{
        const sequence=child.marks.find(m=>m.type.name==="captionSequence");
        const bookmark=child.marks.find(m=>m.type.name==="textBookmark");
        const ref=child.marks.find(m=>m.type.name==="captionReference");
        const href=child.marks.find(m=>m.type.name==="link")?.attrs.href;
        if ((sequence || bookmark || ref) && !child.isText) throw Error("invalid_caption_number");
        if (child.type.name==="scholarlyFootnote") {
          children.push(noteSnapshot(child.attrs) ?? {type:"footnote",id:child.attrs.footnoteId,text:""});
          return;
        }
        const text=child.text ?? "\n";
        if (ref && (bookmark || href || text!==ref.attrs.value)) throw Error("invalid_caption_number");
        const mark=sequence ?? ref;
        if (mark) fields.push({node:child,pos:pos+1+start,mark,block:blocks.length,child:children.length});
        children.push({type:"text",text,...(href && {href}),
          ...(bookmark && {textBookmark:bookmark.attrs.bookmark}),
          ...(sequence && {captionSequence:{...sequence.attrs.number,offset}}),
          ...(ref && {captionReference:ref.attrs.reference})});
        offset+=text.length;
      });
      blocks.push({id:node.attrs.manuscriptBlockId,type:"paragraph",styleRole:node.attrs.styleRole,children});
      positions.push(pos);
      return false;
    }
    if (parent===doc && node.type.name==="heading") {
      blocks.push({id:node.attrs.manuscriptBlockId,type:"heading",level:node.attrs.level,children:[]});
      positions.push(pos);
    } else if (parent===doc && node.type.name==="image" && node.attrs.figure?.captionNumber) {
      blocks.push(node.attrs.figure);
      positions.push(pos);
    } else if (parent===doc && node.type.name==="table" && node.attrs.captionNumber) {
      blocks.push({id:node.attrs.manuscriptBlockId,type:"table",rows:[],headerRow:false,
        caption:node.attrs.manuscriptCaption,captionNumber:node.attrs.captionNumber});
      positions.push(pos);
    }
    const note=node.type.name==="scholarlyFootnote" && noteSnapshot(node.attrs);
    if (note && note.noteBookmark) {
      blocks.push({id:"note-"+pos,type:"paragraph",children:[note]});
      positions.push(pos);
    }
    for (const mark of node.marks) {
      if (mark.type.name==="captionSequence" || mark.type.name==="textBookmark") throw Error("invalid_caption_number");
      if (mark.type.name!=="captionReference") continue;
      if (!node.text || node.text!==mark.attrs.value || node.marks.some(m=>m.type.name==="link")) throw Error("invalid_caption_number");
      fields.push({node,pos,mark,block:blocks.length,child:0});
      blocks.push({id:"reference-"+pos,type:"paragraph",children:[{type:"text",text:node.text,captionReference:mark.attrs.reference}]});
      positions.push(pos);
    }
  });
  if (!blocks.some(b=>b.type!=="heading")) return;
  const updated=refreshCaptionNumbers(blocks);
  blocks.forEach((block,i)=>{
    if (block.type!=="table" && block.type!=="figure") return;
    const next=updated[i] as Target;
    if (next.caption!==block.caption) updateCaption(tr,positions[i]!,next);
  });
  // Positions refer to tr.doc after the user's edit. Attribute steps don't move
  // them, and replacing from the end keeps earlier positions valid.
  for (const {node,pos,mark,block,child} of fields.reverse()) {
    const paragraph=updated[block]!;
    const run=paragraph.type==="paragraph" && paragraph.children[child];
    if (!run || run.type!=="text") throw Error("invalid_caption_number");
    const next=mark.type.create(run.captionSequence ? {number:run.captionSequence} : {...mark.attrs,value:run.text});
    if (node.text!==run.text) {
      tr.replaceWith(pos,pos+node.nodeSize,node.type.schema.text(run.text,node.marks.map(m=>m===mark ? next : m)));
    } else if (!mark.eq(next)) {
      tr.removeMark(pos,pos+node.nodeSize,mark).addMark(pos,pos+node.nodeSize,next);
    }
  }
}

function selectedReference(editor:Editor,targets:readonly Target[]) {
  const {selection,doc,schema}=editor.state;
  const range=getMarkRange(selection.$from,schema.marks.captionReference!);
  if (!range || (selection.empty
    ? selection.from<=range.from || selection.from>=range.to
    : selection.from!==range.from || selection.to!==range.to)) return;
  const marks=doc.nodeAt(range.from)?.marks;
  const reference=marks?.find(m=>m.type.name==="captionReference")?.attrs.reference;
  if (!reference || !marks) return;
  for (const target of targets) {
    if (!target.captionNumber || !target.caption) continue;
    const match=captionTargets(target.caption,target.captionNumber)
      .find(([key])=>key.toLowerCase()===reference.bookmark.toLowerCase());
    if (match) return {range,marks,reference,id:target.id,part:match[2]};
  }
}

export function WordCaptions({editor,blocks,zh,close,fail}:{
  editor:Editor; blocks:readonly ManuscriptBlockNode[]; zh:boolean; close:()=>void; fail:()=>void;
}) {
  const t=(cn:string,en:string)=>zh?cn:en;
  const targets=blocks.filter((b):b is Target=>b.type==="table" || b.type==="figure");
  const field=selectedReference(editor,targets);
  const [id,setId]=useState<string>(field?.id ?? editor.state.doc.maybeChild(editor.state.selection.$from.index(0))?.attrs.manuscriptBlockId);
  const target=targets.find(b=>b.id===id) ?? targets[0];
  const [part,setPart]=useState<CaptionPart>(field?.part ?? "number");
  const [sequence,setSequence]=useState("");
  const [restart,setRestart]=useState<RestartLevel>();
  const [caption,setCaption]=useState<string>();
  const currentLevel=target?.captionNumber?.restartLevel ?? 0;
  const changed=caption!==undefined || (restart!==undefined && restart!==currentLevel);
  const label=target?.captionNumber?.sequence || sequence || (target?.type==="table"?t("表","Table"):t("图","Figure"));
  const draft=caption ?? target?.caption ?? "";
  const hasTitle=!!captionTitleText(draft,target?.captionNumber ?? {offset:0,value:""});
  const selection=editor.state.selection;
  const current=selection.$from.parent;
  let protectedSelection=current.content.content.some(child=>child.marks.some(mark=>mark.type.name==="captionSequence")) ||
    (selection.empty && selection.$from.marks().some(mark=>mark.type.name==="textBookmark"));
  if (!selection.empty) editor.state.doc.nodesBetween(selection.from,selection.to,node=>{
    if (node.isInline && (!node.isText || node.marks.some(mark=>mark.type.name==="link" || mark.type.name==="textBookmark" || (!field && mark.type.name==="captionReference")))) protectedSelection=true;
  });
  const canReference=!protectedSelection && selection.$from.sameParent(selection.$to) && selection.$from.depth===1 &&
    selection.$from.parent.type.name==="paragraph";
  function apply(reference:boolean) {
    if (!target || (reference && !canReference)) return;
    const tr=closeHistory(editor.state.tr).setMeta("skipTrailingNode",true);
    let offset=-1;
    tr.doc.forEach((n,p)=>{if (n.attrs.manuscriptBlockId===target.id) offset=p;});
    if (offset<0) return fail();
    try {
      const next=numberManuscriptCaption(caption===undefined ? target : target.captionNumber ? renameManuscriptCaption(target,caption) : {...target,caption},
        target.captionNumber?.bookmark ?? newBookmark(),label,restart);
      if (reference) {
        const {block,bookmark,text:value}=captionReferenceTarget(next,part,newBookmark());
        if (changed || !target.captionNumber?.bookmark ||
            ![target.captionNumber.bookmark,target.captionNumber.labelBookmark,target.captionNumber.captionBookmark,target.captionNumber.titleBookmark].includes(bookmark))
          updateCaption(tr,offset,block);
        const marks=(field?.marks ?? editor.state.storedMarks ?? selection.$from.marks()).filter(m=>!["captionReference","link","captionSequence","textBookmark"].includes(m.type.name));
        const {from,to}=field?.range ?? selection;
        const instance=field?.marks.find(m=>m.type.name==="captionReference")?.attrs.instance ?? crypto.randomUUID();
        marks.push(editor.schema.mark("captionReference",{reference:{...(field?.reference ?? {hyperlink:true}),bookmark},value,instance}));
        if (field) tr.replaceWith(from,to,editor.schema.text(value,marks));
        else tr.replaceSelectionWith(editor.schema.text(value,marks),false);
      } else updateCaption(tr,offset,next);
    } catch { return fail(); }
    const before=editor.state.doc;
    editor.view.dispatch(tr);
    if (before!==editor.state.doc) close();
  }
  return <div className="tt-find-bar tt-caption-bar">
    {target ? <>
      <select aria-label={t("题注对象","Caption target")} value={target.id} onChange={e=>{setId(e.target.value);setSequence("");setCaption(undefined);setRestart(undefined);}}>
        {targets.map((b,i)=><option key={b.id} value={b.id}>{i+1} · {b.caption || (b.type==="table"?t("表格","Table"):t("图片","Picture"))}</option>)}
      </select>
      <input aria-label={t("题注文字","Caption text")} value={caption ?? target.caption ?? ""} maxLength={target.type==="table"?400:1000}
        placeholder={t("题注文字","Caption text")} onChange={e=>setCaption(e.target.value)}/>
      {!target.captionNumber && <input className="tt-sequence" aria-label={t("编号标签","Sequence label")} value={sequence} placeholder={label} maxLength={40} onChange={e=>setSequence(e.target.value)}/>}
      <select className="tt-caption-restart" aria-label={t("题注编号","Caption numbering")} value={restart ?? currentLevel}
        onChange={e=>setRestart(Number(e.target.value) as RestartLevel)}>
        <option value="0">{t("连续编号","Continuous")}</option>
        <option value="1">{t("按一级标题重编","Restart at Heading 1")}</option>
        <option value="2">{t("按二级标题重编","Restart at Heading 2")}</option>
        <option value="3">{t("按三级标题重编","Restart at Heading 3")}</option>
      </select>
      {target.captionNumber && changed && <button type="button" className="tt-btn" onClick={()=>apply(false)}>{t("更新题注","Update caption")}</button>}
      {!target.captionNumber && <button type="button" className="tt-btn" onClick={()=>apply(false)}>{t("自动编号","Number caption")}</button>}
      <select className="tt-reference-part" aria-label={t("引用内容","Reference to")} value={part}
        onChange={e=>setPart(e.target.value as CaptionPart)}>
        <option value="number">{t("仅编号","Number only")}</option>
        <option value="label">{t("标签和编号","Label and number")}</option>
        <option value="title" disabled={!hasTitle}>{t("仅题注文字","Caption text only")}</option>
        <option value="caption">{t("整项题注","Entire caption")}</option>
      </select>
      <button type="button" className="tt-btn" disabled={!canReference || (part==="title" && !hasTitle)} onClick={()=>apply(true)}>{field ? t("更新引用","Update reference") : t("插入题注引用","Insert caption reference")}</button>
    </> : t("请先插入表格或图片。","Insert a table or picture first.")}
    <button type="button" className="tt-btn" onClick={close}>{t("关闭","Close")}</button>
  </div>;
}
