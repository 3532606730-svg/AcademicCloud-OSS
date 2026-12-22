import { wordFields } from "./manuscript-ooxml-noteref.js";
import { captionCounter, printCaption, captionTitleText, captionTargets, readCaptionNumber, readCaptionReference, type ManuscriptCaptionNumber, type ManuscriptCaptionReference } from "./manuscript-caption.js";
import type { ManuscriptBlockNode, ManuscriptInlineNode, ManuscriptTextRun } from "./manuscript-types.js";

const seq = /^\s*SEQ\s+([\p{L}\p{N}_]+)(?:\s+\\\*\s+ARABIC(?:\s+\\s\s+([123]))?|\s+\\s\s+([123])(?:\s+\\\*\s+ARABIC)?)?\s*$/iu;
const ref = /^\s*REF\s+([a-zA-Z_][a-zA-Z_0-9]*)(?:\s+(\\h))?\s*$/iu;
const tags = /<w:(?:fldSimple|fldChar|instrText)\b/gu;
const noteMarker = /<w:(?:footnote|endnote)Reference\b/u;
const preserveFormat = /\s+\\\*\s+MERGEFORMAT\s*$/iu;
export function fieldFormat(field:{mergeFormat?:boolean}) { return field.mergeFormat ? " \\* MERGEFORMAT" : ""; }
export function sequenceCode(number:ManuscriptCaptionNumber) {
  return " SEQ "+number.sequence+" \\* ARABIC"+(number.restartLevel ? " \\s "+number.restartLevel : "")+fieldFormat(number)+" ";
}
type Caption = {type:"figure"|"table";caption?:string|null;captionNumber?:ManuscriptCaptionNumber};

/** Associate field results by XML position, never by a number search. The input
 * paragraph and run reader must agree on all visible text before binding. */
export function wordCaptionReader(body:string,decode:(s:string)=>string) {
  const names=new Map<string,number>(), starts=new Map<string,number>(), ends=new Map<string,number>();
  const expected=new Map<string,number>();
  const inc=(map:Map<string,number>,key:string)=>map.set(key,(map.get(key)??0)+1);
  let remaining=body.match(tags)?.length ?? 0;
  if (remaining || body.includes("<w:bookmarkStart")) {
    for (const mark of body.matchAll(/<w:bookmark(Start|End)\b([^>]*)>/gu)) {
      const id=/\bw:id=["'](\d+)["']/u.exec(mark[2]!)?.[1];
      if (id) inc(mark[1]==="Start" ? starts : ends,id);
      const name=/\bw:name=["']([^"']+)["']/u.exec(mark[2]!)?.[1];
      if (name) inc(names,decode(name).toLowerCase());
    }
    for (const field of wordFields(body,decode)) {
      const key=/^\s*SEQ\s+"?([\p{L}\p{N}_]+)/iu.exec(field.code)?.[1];
      if (key) inc(expected,key.toLowerCase());
    }
  }
  const refs:{node:ManuscriptTextRun;reference:ManuscriptCaptionReference;cost:number}[]=[];
  const pending=new WeakMap<ManuscriptTextRun,typeof refs[number]>();
  function transfer(previous:ManuscriptTextRun,next:ManuscriptTextRun) {
    const target=pending.get(previous);
    if (target) { target.node=next; pending.set(next,target); }
    return next;
  }
  type Candidate={number:ManuscriptCaptionNumber;cost:number};
  const captions=new Map<string,({block:Caption;candidate:Candidate}|{node:ManuscriptTextRun;caption:string;candidate:Candidate})[]>();
  const inline=new Map<ManuscriptBlockNode,{candidate:Candidate;node:ManuscriptTextRun;caption:string}>();
  const targets=new Map<string,string>();
  // Bind only complete runs in a single paragraph. Word splits runs at bookmark
  // boundaries, even if the range is also a comment or contains mixed styles.
  function bindParagraph(block:ManuscriptBlockNode,xml:string,candidate?:Candidate) {
    if (block.type!=="paragraph") return;
    if (candidate) {
      const {number}=candidate;
      if (number.bookmark || number.labelBookmark || number.titleBookmark) return;
      let caption="", digit:ManuscriptTextRun|undefined;
      for (const node of block.children) if (node.type==="text") {
        if (caption.length===number.offset && node.text===number.value) digit=node;
        caption+=node.text;
      }
      if (digit && caption.length<=1000) inline.set(block,{candidate,node:digit,caption});
      return;
    }
    if (!xml.includes("<w:bookmarkStart") || /<w:(?:fldSimple|fldChar|drawing|object|pict|br|tab|cr|sym|del|ins|sdt|hyperlink)\b/u.test(xml)) return;
    let index=0,plain="";
    const ranges:{name:string;from:number;to:number}[]=[];
    let mark:{name:string;id:string;from:number}|undefined;
    for (const t of xml.matchAll(/<w:t\b[^>]*?(?:\/>|>([^<]*)<\/w:t>)|<w:(bookmarkStart|bookmarkEnd|footnoteReference|endnoteReference)\b([^>]*)>/gu)) {
      if (!t[2]) { plain+=decode(t[1]??""); continue; }
      while (plain.length) {
        const run=block.children[index++];
        if (run?.type!=="text" || !run.text || !plain.startsWith(run.text)) return;
        plain=plain.slice(run.text.length);
      }
      if (t[2].endsWith("Reference")) {
        if (mark || block.children[index++]?.type!=="footnote") return;
        continue;
      }
      const id=/\bw:id=["'](\d+)["']/u.exec(t[3]!)?.[1];
      if (!id || starts.get(id)!==1 || ends.get(id)!==1) return;
      if (t[2]==="bookmarkStart") {
        const name=/\bw:name=["']([^"']+)["']/u.exec(t[3]!)?.[1];
        if (mark || !name || names.get(name.toLowerCase())!==1) return;
        mark={name,id,from:index};
      } else {
        if (!mark || mark.id!==id) return;
        if (index>mark.from && !/^_(?:Toc|GoBack)/iu.test(mark.name)) ranges.push({...mark,to:index});
        mark=undefined;
      }
    }
    if (mark) return;
    for (const {name,from,to} of ranges) {
      try { readCaptionReference({bookmark:name}); } catch { continue; }
      const runs=block.children.slice(from,to);
      for (const run of runs) Object.assign(run,{textBookmark:name});
      targets.set(name.toLowerCase(),runs.map(n=>n.text).join(""));
    }
  }
  function paragraph(xml:string,nodes:ManuscriptInlineNode[],caption=false):Candidate|undefined {
    if (!remaining || !/<w:(?:fldSimple|fldChar)\b/u.test(xml) ||
        /<w:(?:drawing|object|pict|br|tab|cr|sym|del|ins|sdt)\b/u.test(xml) ||
        (caption && /<w:hyperlink\b/u.test(xml))) return;
    // Note bodies live in separate parts. The marker contributes no w:t to the paragraph.
    const text=nodes.map(n=>n.type==="text" ? n.text : "").join("");
    const ranges=new Map<number,number>();
    let raw="", linkDepth=0;
    // Keep linked text in the offset calculation, but never bind a field
    // inside a link (even an internal bookmark with no external href).
    for (const token of xml.matchAll(/<w:t\b[^>]*?(?:\/>|>([^<]*)<\/w:t>)|<(\/?)w:hyperlink\b[^>]*>/gu)) {
      if (token[2] !== undefined) {
        if (!token[0].endsWith("/>")) linkDepth += token[2] ? -1 : 1;
        if (linkDepth < 0) return;
        continue;
      }
      if (!linkDepth) ranges.set(token.index,raw.length);
      raw+=decode(token[1]??"");
    }
    if (linkDepth || raw!==text) return;
    const byOffset=new Map<number,ManuscriptTextRun>();
    let offset=0;
    for (const node of nodes) {
      if (node.type==="footnote") continue;
      if (caption && node.href) return;
      byOffset.set(offset,node);
      offset+=node.text.length;
    }
    let candidate:Candidate|undefined;
    for (const field of wordFields(xml,decode)) {
      if (field.depth || field.nested || field.locked || field.invalid || (!field.simple && !field.separated) || field.code.length>=512) continue;
      const fragment=xml.slice(field.start,field.end);
      if (noteMarker.test(fragment) || /<\/?w:hyperlink\b/u.test(fragment)) continue;
      const results=[...fragment.matchAll(/<w:t\b[^>]*>([^<]*)<\/w:t>/gu)];
      const part=results[0];
      const value=results.map(t=>decode(t[1]!)).join("");
      if (!part || !value || value.length>1000 || (caption && (results.length!==1 || !/^[1-9]\d{0,8}$/u.test(value)))) continue;
      const start=ranges.get(field.start+part.index);
      if (start===undefined) continue;
      const cost=fragment.match(tags)?.length ?? 0;
      const code=field.code.replace(preserveFormat,"");
      const format=code===field.code ? {} : {mergeFormat:true};
      try {
        if (caption) {
          const match=seq.exec(code);
          if (!match || candidate || cost!==xml.match(tags)?.length) return;
          const bookmarks:Partial<Record<"bookmark"|"labelBookmark"|"captionBookmark"|"titleBookmark",string>>={};
          const open=new Map<string,{name:string;offset:number}>();
          let offset=0;
          for (const token of xml.matchAll(/<w:t\b[^>]*?(?:\/>|>([^<]*)<\/w:t>)|<w:bookmark(Start|End)\b([^>]*)>/gu)) {
            if (!token[2]) { offset+=decode(token[1]??"").length; continue; }
            const id=/\bw:id=["'](\d+)["']/u.exec(token[3]!)?.[1];
            if (!id || starts.get(id)!==1 || ends.get(id)!==1) return;
            if (token[2]==="Start") {
              const name=/\bw:name=["']([^"']+)["']/u.exec(token[3]!)?.[1];
              if (!name || names.get(name.toLowerCase())!==1) return;
              open.set(id,{name,offset});
            } else {
              const mark=open.get(id);
              if (!mark) return;
              open.delete(id);
              const end=start+value.length;
              // With no title the two visible ranges coincide. The label ends inside SEQ, the full caption outside.
              const key=mark.offset===start && offset===end ? "bookmark" :
                mark.offset===0 && offset===end && end===text.length && token.index>=field.end ? "captionBookmark" :
                mark.offset===0 && offset===end ? "labelBookmark" :
                mark.offset===0 && offset===text.length ? "captionBookmark" :
                mark.offset>=end && mark.offset<offset && offset===text.length &&
                  text.slice(mark.offset)===captionTitleText(text,{offset:start,value}) ? "titleBookmark" : undefined;
              if (!key || bookmarks[key]) return;
              bookmarks[key]=mark.name;
            }
          }
          if (open.size) return;
          const level=match[2] ?? match[3];
          candidate={number:readCaptionNumber({sequence:match[1],value,offset:start,...format,...(level && {restartLevel:Number(level)}),...bookmarks}),cost};
        } else {
          const match=ref.exec(code), node=byOffset.get(start);
          if (!match || !node || node.href) continue;
          if (node.text!==value) {
            const parts=results.map(t=>byOffset.get(ranges.get(field.start+t.index)??-1));
            const style=({text,...rest}:ManuscriptTextRun)=>JSON.stringify(rest);
            if (parts.some((n,i)=>!n || n.text!==decode(results[i]![1]!) || style(n)!==style(node))) continue;
            const index=nodes.indexOf(node);
            if (index<0 || parts.some((n,i)=>nodes[index+i]!==n)) continue;
            Object.assign(node,{text:value});
            nodes.splice(index+1,parts.length-1);
          }
          const reference=readCaptionReference({bookmark:match[1],...format,...(match[2] && {hyperlink:true})});
          const target={node,reference,cost};
          refs.push(target);
          pending.set(node,target);
        }
      } catch { /* Unsupported field stays visible as cached text, with the import warning. */ }
    }
    return candidate;
  }
  function attach(block:Caption,candidate?:Candidate) {
    if (!candidate) return;
    const key=candidate.number.sequence.toLowerCase();
    const list=captions.get(key)??[];
    list.push({block,candidate});
    captions.set(key,list);
  }
  function finish(blocks:readonly ManuscriptBlockNode[]) {
    const counter=captionCounter();
    const pendingNumbers=new Map<Caption,ManuscriptCaptionNumber>();
    for (const list of captions.values()) for (const item of list) if ("block" in item) pendingNumbers.set(item.block,item.candidate.number);
    const verified=new Set<ManuscriptCaptionNumber>();
    for (const block of blocks) {
      if (block.type==="heading") counter.heading(block.level);
      const number=block.type==="figure" || block.type==="table" ? pendingNumbers.get(block) : inline.get(block)?.candidate.number;
      if (number && number.value===String(counter.next(number))) verified.add(number);
    }
    for (const item of inline.values()) {
      const {candidate}=item;
      const key=candidate.number.sequence.toLowerCase();
      const list=captions.get(key)??[];
      list.push(item);
      captions.set(key,list);
    }
    for (const [key,list] of captions) {
      if (list.length!==expected.get(key) || list.some(({candidate})=>!verified.has(candidate.number))) continue;
      for (const item of list) {
        const {number,cost}=item.candidate;
        if ("block" in item) item.block.captionNumber=number;
        else Object.assign(item.node,{captionSequence:number});
        const caption="block" in item ? item.block.caption! : item.caption;
        for (const [name,text] of captionTargets(caption,number)) targets.set(name.toLowerCase(),text);
        remaining-=cost;
      }
    }
    for (const {node,reference,cost} of refs) {
      if (targets.get(reference.bookmark.toLowerCase())!==node.text) continue;
      Object.assign(node,{captionReference:reference});
      remaining-=cost;
    }
    return remaining!==0;
  }
  const lostBookmarks=(notes:Iterable<{name:string}>)=>{
    const kept=new Set([...notes].map(n=>n.name.toLowerCase()));
    return [...names].some(([key,count])=>!/^_(?:toc|goback|accell_)|^noteref\d+$/iu.test(key) &&
      (count!==1 || (!targets.has(key) && !kept.has(key))));
  };
  return {paragraph,bindParagraph,attach,finish,transfer,lostBookmarks,isReference:(node:ManuscriptTextRun)=>pending.has(node)};
}

export function wordCaptionRuns(text:string,number:ManuscriptCaptionNumber|undefined,properties:string,escape:(s:string)=>string,next:()=>number,
  printLinks?:ReadonlyMap<string,string>) {
  const run=(s:string)=>'<w:r>'+properties+'<w:t xml:space="preserve">'+escape(s)+'</w:t></w:r>';
  if (printLinks) return printCaption(text,number,printLinks,run,(name,content)=>{
    const mark=range(name);
    return mark.open+content+mark.close;
  });
  if (!number) return run(text);
  const {offset,value,bookmark,labelBookmark,captionBookmark,titleBookmark}=number;
  function range(name?:string) {
    if (!name) return {open:"",close:""};
    const id=next();
    return {open:'<w:bookmarkStart w:id="'+id+'" w:name="'+escape(name)+'"/>',close:'<w:bookmarkEnd w:id="'+id+'"/>'};
  }
  const full=range(captionBookmark),label=range(labelBookmark),digit=range(bookmark);
  const before=text.slice(0,offset),after=text.slice(offset+value.length);
  const title=titleBookmark && captionTitleText(text,number);
  const mark=range(titleBookmark);
  const suffix=title ? (after===title ? "" : run(after.slice(0,-title.length)))+mark.open+run(title)+mark.close : run(after);
  return full.open+label.open+(before && run(before))+'<w:fldSimple w:instr="'+escape(sequenceCode(number))+'">'+
    digit.open+run(value)+digit.close+(!after ? label.close : '')+'</w:fldSimple>'+(after ? label.close+suffix : '')+full.close;
}
