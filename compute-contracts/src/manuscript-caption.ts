import type { ManuscriptBlockNode, ManuscriptInlineNode } from "./manuscript-types.js";
import {validNoteBookmark} from "./manuscript-footnote-layout.js";

export interface ManuscriptCaptionNumber {
  readonly mergeFormat?: boolean;
  readonly sequence: string;
  readonly restartLevel?: 1|2|3;
  readonly offset: number;
  readonly value: string;
  readonly bookmark?: string;
  readonly labelBookmark?: string;
  readonly captionBookmark?: string;
  readonly titleBookmark?: string;
}
export interface ManuscriptCaptionReference {
  readonly mergeFormat?: boolean;
  readonly bookmark: string;
  readonly hyperlink?: boolean;
}
type CaptionBlock = Extract<ManuscriptBlockNode,{type:"table"|"figure"}>;
const fail = ():never => { throw new Error("invalid_caption_number"); };
const validBookmark = (name:string) => typeof name === "string" && /^[a-zA-Z_][a-zA-Z_0-9]{0,39}$/u.test(name)
  && validNoteBookmark(name);
const decimal = (s:string) => typeof s === "string" && /^[1-9][0-9]{0,8}$/u.test(s);

export function readCaptionNumber(input:unknown):ManuscriptCaptionNumber {
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail();
  const {sequence,restartLevel,offset,value,bookmark,labelBookmark,captionBookmark,titleBookmark,mergeFormat}=input as ManuscriptCaptionNumber;
  if (mergeFormat!==undefined && typeof mergeFormat!=="boolean") return fail();
  if (typeof sequence!=="string" || !/^\p{L}[\p{L}\p{N}_]{0,39}$/u.test(sequence) ||
      (restartLevel!==undefined && ![1,2,3].includes(restartLevel)) ||
      !Number.isSafeInteger(offset) || offset<0 || offset>1000 || !decimal(value) ||
      [bookmark,labelBookmark,captionBookmark,titleBookmark].some(b=>b!==undefined && !validBookmark(b))) return fail();
  return {sequence,offset,value,...(mergeFormat && {mergeFormat}),...(restartLevel && {restartLevel}),...(bookmark && {bookmark}),...(labelBookmark && {labelBookmark}),...(captionBookmark && {captionBookmark}),...(titleBookmark && {titleBookmark})};
}

export function readCaptionReference(input:unknown):ManuscriptCaptionReference {
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail();
  const {bookmark,hyperlink,mergeFormat}=input as ManuscriptCaptionReference;
  if (mergeFormat!==undefined && typeof mergeFormat!=="boolean") return fail();
  if (!validBookmark(bookmark) || (hyperlink!==undefined && typeof hyperlink!=="boolean")) return fail();
  return {bookmark,...(mergeFormat && {mergeFormat}),...(hyperlink!==undefined && {hyperlink})};
}

/** The generated prefix belongs to SEQ, even when only the title is being edited. */
export function renameManuscriptCaption<T extends CaptionBlock>(block:T,caption:string) {
  if (!caption.trim() || caption.length>(block.type==="figure"?1000:400) || /[\r\n]/u.test(caption)) return fail();
  if (block.captionNumber) {
    const {offset,value}=readCaptionNumber(block.captionNumber);
    const end=offset+value.length;
    if (!block.caption || block.caption.slice(offset,end)!==value ||
        !caption.startsWith(block.caption.slice(0,end)) || /^\d/u.test(caption.slice(end))) return fail();
  }
  if (block.captionNumber?.titleBookmark && !captionTitleText(caption,block.captionNumber)) return fail();
  return {...block,caption};
}

export function numberManuscriptCaption<T extends CaptionBlock>(block:T,bookmark:string,sequence:string,restartLevel?:0|1|2|3) {
  const captionNumber=readCaptionNumber({
    ...(block.captionNumber ?? {offset:sequence.length+1,value:"1"}),bookmark,sequence,
    ...(restartLevel!==undefined && {restartLevel:restartLevel===0 ? undefined : restartLevel}),
  });
  if (block.captionNumber && block.captionNumber.sequence!==sequence) return fail();
  const caption=block.captionNumber ? block.caption : sequence+" 1"+(block.caption ? "  "+block.caption : "");
  if (!caption || caption.length>(block.type==="figure"?1000:400)) return fail();
  return {...block,caption,captionNumber};
}

/** Word's caption text range starts after the sequence and its separator. */
export function captionTitleText(caption:string,number:Pick<ManuscriptCaptionNumber,"offset"|"value">) {
  return caption.slice(number.offset+number.value.length).replace(/^\s*(?:[.:：．、–—-]\s*)?/u,"");
}

export type CaptionPart="number"|"label"|"caption"|"title";
const keys={number:"bookmark",label:"labelBookmark",caption:"captionBookmark",title:"titleBookmark"} as const;
export function captionReferenceTarget<T extends CaptionBlock>(block:T,part:CaptionPart,fallbackBookmark:string) {
  if (!block.captionNumber || !block.caption || !Object.hasOwn(keys,part)) return fail();
  const key=keys[part];
  const number=readCaptionNumber({...block.captionNumber,[key]:block.captionNumber[key] ?? fallbackBookmark});
  const {offset,value}=number;
  if (block.caption.slice(offset,offset+value.length)!==value) return fail();
  const text=captionTargets(block.caption,number).find(([, , scope])=>scope===part)?.[1];
  if (!text) return fail();
  return {block:{...block,captionNumber:number},bookmark:number[key]!,text};
}

export function captionTargets(caption:string,number:ManuscriptCaptionNumber) {
  const targets:[string,string,CaptionPart][]=[];
  if (number.bookmark) targets.push([number.bookmark,number.value,"number"]);
  if (number.labelBookmark) targets.push([number.labelBookmark,caption.slice(0,number.offset+number.value.length),"label"]);
  if (number.captionBookmark) targets.push([number.captionBookmark,caption,"caption"]);
  if (number.titleBookmark) {
    const title=captionTitleText(caption,number);
    if (!title) return fail();
    targets.push([number.titleBookmark,title,"title"]);
  }
  return targets;
}

/** PDF keeps the already refreshed text. Split only at linked range boundaries. */
export function printCaption(text:string, number:ManuscriptCaptionNumber|undefined, links:ReadonlyMap<string,string>,
  run:(part:string)=>string, anchor:(id:string,content:string)=>string) {
  if (!number || !links.size) return run(text);
  const ids:Partial<Record<CaptionPart,string>>={};
  for (const [name,,part] of captionTargets(text,number)) {
    const id=links.get(name.toLowerCase());
    if (id) ids[part]=id;
  }
  const {offset,value}=number;
  const end=offset+value.length;
  const wrap=(id:string|undefined,content:string)=>id ? anchor(id,content) : content;
  let content:string;
  if (!ids.label && !ids.number && !ids.title) content=run(text);
  else {
    const label=ids.number ? (offset ? run(text.slice(0,offset)) : "")+anchor(ids.number,run(value)) : run(text.slice(0,end));
    const title=ids.title ? captionTitleText(text,number) : "";
    const separator=text.slice(end,text.length-title.length);
    content=wrap(ids.label,label)+(separator ? run(separator) : "")+(ids.title ? anchor(ids.title,run(title)) : "");
  }
  return wrap(ids.caption,content);
}

/** A Word SEQ with a heading switch restarts if a heading at that level
 * or higher occurred since the preceding field in this particular sequence. */
export function captionCounter() {
  const counts=new Map<string,{value:number;position:number}>();
  const headings=[0,0,0,0];
  let position=0;
  return {
    heading(level:1|2|3) {
      position++;
      for (let i=level;i<=3;i++) headings[i]=position;
    },
    next({sequence,restartLevel}:ManuscriptCaptionNumber) {
      const key=sequence.toLowerCase(), previous=counts.get(key);
      const value=!previous || (restartLevel && headings[restartLevel]!>previous.position) ? 1 : previous.value+1;
      counts.set(key,{position,value});
      return value;
    },
  };
}

/** The number is a display cache. Only the exact bookmarked range identifies a target.
 * Validate first, so a deleted target or edited number can never silently redirect a citation. */
export function refreshCaptionNumbers(blocks:readonly ManuscriptBlockNode[]):readonly ManuscriptBlockNode[] {
  const counter=captionCounter();
  const targets=new Map<string,{text:string;part:CaptionPart}>();
  const replacements=new Map<CaptionBlock,CaptionBlock>();
  const sequences=new Map<ManuscriptInlineNode,ManuscriptInlineNode>();
  const reserved=new Set<string>();
  function reserve(name:string) {
    const key=name.toLowerCase();
    if (reserved.has(key)) return fail();
    reserved.add(key);
    return key;
  }
  function reserveNote(node:Extract<ManuscriptInlineNode,{type:"footnote"}>) {
    if (node.noteBookmark) reserve(node.noteBookmark);
    for (const block of node.layout ?? []) for (const link of block.links ?? [])
      if (link.bookmark) reserve(link.bookmark);
  }
  for (const block of blocks) {
    if (block.type==="heading") counter.heading(block.level);
    if ("children" in block) {
      let previous:string|undefined;
      let offset=0;
      for (const node of block.children) {
        if (node.type==="footnote") {
          reserveNote(node);
          previous=undefined;
          continue;
        }
        if (node.textBookmark!==undefined) {
          const name=node.textBookmark;
          if (block.type!=="paragraph" || !validBookmark(name) || node.captionReference || node.href || !node.text) return fail();
          const key=name===previous ? name.toLowerCase() : reserve(name);
          const text=(targets.get(key)?.text ?? "")+node.text;
          targets.set(key,{text,part:"caption"});
        }
        previous=node.textBookmark;
        if (node.captionSequence!==undefined) {
          const number=readCaptionNumber(node.captionSequence);
          if (block.type!=="paragraph" || block.styleRole!=="caption" || node.text!==number.value || offset!==number.offset ||
              number.bookmark || number.titleBookmark || number.labelBookmark ||
              block.children.some(n=>n.type==="text" && (n.href || n.textBookmark || n.captionReference || (n!==node && n.captionSequence)))) return fail();
          const value=String(counter.next(number));
          if (value!==node.text) sequences.set(node,{...node,text:value,captionSequence:{...number,value}});
          const text=block.children.map(n=>n.type==="text" ? n===node ? value : n.text : "").join("");
          if (text.length>1000) return fail();
          if (number.captionBookmark) targets.set(reserve(number.captionBookmark),{text,part:"caption"});
        }
        offset+=node.text.length;
      }
    }
    if ((block.type!=="table" && block.type!=="figure") || block.captionNumber===undefined) continue;
    const number=readCaptionNumber(block.captionNumber);
    const {offset,value}=number;
    if (!block.caption || block.caption.slice(offset,offset+value.length)!==value) return fail();
    const next=counter.next(number);
    const caption=block.caption.slice(0,offset)+next+block.caption.slice(offset+value.length);
    if (caption.length>(block.type==="figure"?1000:400)) return fail();
    const captionNumber={...number,value:String(next)};
    for (const [name,text,part] of captionTargets(caption,captionNumber)) {
      targets.set(reserve(name),{text,part});
    }
    if (String(next)!==value) replacements.set(block,{...block,caption,captionNumber});
  }
  const refresh = (nodes:readonly ManuscriptInlineNode[],paragraph=false) => {
    if (!paragraph) for (const node of nodes) {
      if (node.type==="text" && (node.textBookmark!==undefined || node.captionSequence!==undefined)) return fail();
      if (node.type==="footnote") reserveNote(node);
    }
    if (!nodes.some(node=>node.type==="text" && (node.captionReference!==undefined || sequences.has(node)))) return nodes;
    return nodes.map(node=>{
      if (sequences.has(node)) return sequences.get(node)!;
      if (node.type!=="text" || node.captionReference===undefined) return node;
      const ref=readCaptionReference(node.captionReference);
      const target=targets.get(ref.bookmark.toLowerCase());
      if (!target || target.text.length>1000 || node.href || !node.text || node.text.length>1000 || (target.part==="number" && !decimal(node.text))) return fail();
      const {text}=target;
      return text===node.text ? node : {...node,text};
    });
  };
  return blocks.map(original=>{
    const block=(original.type==="table" || original.type==="figure") ? replacements.get(original) ?? original : original;
    if ("children" in block) {
      const children=refresh(block.children,true);
      return children===block.children ? block : {...block,children};
    }
    if (block.type==="list") return {...block,items:block.items.map(item=>refresh(item))};
    if (block.type==="table" && block.rows.some(row=>row.some(cell=>typeof cell!=="string")))
      return {...block,rows:block.rows.map(row=>row.map(cell=>typeof cell==="string" ? cell : refresh(cell)))};
    return block;
  });
}
