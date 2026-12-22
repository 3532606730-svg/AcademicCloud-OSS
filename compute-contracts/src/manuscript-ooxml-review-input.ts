import {reshapeWordParagraphs} from "./manuscript-word-paragraphs.js";
import {randomUUID} from "node:crypto";
import {wordFields} from "./manuscript-ooxml-noteref.js";
import {XMLParser,type XMLMetaData} from "fast-xml-parser";
import {wordLayoutFallbacks} from "./manuscript-page-layout.js";
import {wordFormatDifference,type WordRunFormat,wordReviewChecks, validWordReview, MAX_MANUSCRIPT_BYTES, MAX_MANUSCRIPT_RUNS, type ManuscriptBlockNode, type WordReview,
  type WordReviewAnchor, type WordReviewComment, type WordReviewRevision} from "./manuscript-types.js";

type Element = Record<string,Element[]> & {":@"?:Record<string,string>;"#text"?:string};
type Target = Pick<WordReviewAnchor,"blockId"|"row"|"column">;
const tag=(node:Element)=>Object.keys(node)[0]!;
const kids=(node:Element)=>node[tag(node)] ?? [];
const children=(node:Element,name:string)=>kids(node).filter(n=>tag(n)===name);
const paragraphs=/<w:p\b[^>]*?(?:\/>|>[\s\S]*?<\/w:p>)/gu;
const tracked=/<w:(?:ins|del|move(?:From|To)(?:RangeStart|RangeEnd)?|rPrChange|commentRangeStart|commentRangeEnd|commentReference)\b/u;

function unique<T>(map:Map<string,T>,key:string,value:T) {
  if (!key || map.has(key)) throw new Error("ambiguous_word_review");
  map.set(key,value);
}

/** Tag only reviewed paragraphs before currentReading removes deletions. The
 * token never leaves the importer and survives skipped paragraphs and TOCs. */
export function wordReviewReader(raw:string, entries:Map<string,Buffer>,decode:(s:string)=>string,check:(xml:string,name:string)=>void,
  readFormat:(xml:string)=>WordRunFormat,normalizeCharacters:(xml:string)=>string) {
  const originals:string[]=[];
  const token="ac"+randomUUID();
  const marker=new RegExp(token+'="(\\d+)"',"u");
  // Identify the literal next paragraph too. Reading just the next imported
  // block can jump over an omitted object, a section or a title.
  const following=new Map<number,number>(), targets=new Map<number,string>();
  const marked=new Map<number,number>();
  let pending=-1, priorEnd=0, paragraphMarks=0;
  const xml=tracked.test(raw) ? raw.replace(paragraphs,(p:string,offset:number)=>{
    if (pending!==-1 && !raw.slice(priorEnd,offset).trim()) following.set(pending,originals.length);
    const needed=pending!==-1;
    pending=-1;
    if (!tracked.test(p) && !needed) return p;
    const propEnd=p.indexOf("</w:pPr>");
    const count=propEnd<0 ? 0 : p.slice(0,propEnd).match(/<w:(?:ins|del)\b/gu)?.length ?? 0;
    if (count) {
      pending=originals.length;
      priorEnd=offset+p.length;
      marked.set(pending,count);
      paragraphMarks+=count;
    }
    const i=originals.push(p)-1;
    return '<w:p '+token+'="'+i+'"'+p.slice(4);
  }) : raw;
  const parser=new XMLParser({preserveOrder:true,captureMetaData:true,processEntities:false,ignoreAttributes:false,trimValues:false,parseTagValue:false,maxNestedTags:48});
  function root(xml:string,name:string):Element {
    const e=(parser.parse(xml,true) as Element[]).find(el=>tag(el)===name);
    if (!e) throw new Error("missing_word_review_root");
    return e;
  }
  function part(name:string,container:string,child:string) {
    const path="word/"+name+".xml";
    const str=entries.get(path)?.toString("utf8");
    if (!str) return [];
    check(str,path);
    return children(root(name==="comments" ? normalizeCharacters(str) : str,container),child);
  }
  const attr=(node:Element|undefined,key:string)=>decode(node?.[":@"]?.["@_"+key] ?? "");
  function meta(node:Element,utc=attr(node,"w16du:dateUtc")) {
    const date=attr(node,"w:date");
    return {id:attr(node,"w:id"),author:attr(node,"w:author"),...(date && {date}),...(utc && {dateUtc:utc})};
  }
  function run(node:Element,deleted=false,body=false) {
    let text="";
    for (const el of kids(node)) {
      switch (tag(el)) {
        case "w:footnoteReference": case "w:endnoteReference":
          if (!body) throw new Error("unsupported_review_run");
          break;
        case "w:rPr": case "w:annotationRef": case "w:commentReference": case "w:lastRenderedPageBreak": case "#text": break;
        case "w:br": case "w:cr": text+="\n"; break;
        case "w:tab": text+="\t"; break;
        case deleted ? "w:delText" : "w:t": text+=decode(kids(el)[0]?.["#text"] ?? ""); break;
        default: throw new Error("unsupported_review_run");
      }
    }
    return text;
  }
  type Span=Pick<WordReviewComment,"anchor"|"endAnchor">;
  const starts=new Map<string,WordReviewAnchor>();
  const anchors=new Map<string,Span>();
  const invalid=new Set<string>();
  const revisions:WordReviewRevision[]=[];
  const breaks=new Map<WordReviewRevision,number>();
  const refs=new Set<string>();
  // A bare commentReference is a point only if this ID has no range
  // markers anywhere, including paragraphs the importer could not read.
  let ranged:Set<string>|undefined;
  function hasRange(id:string) {
    if (!ranged) {
      ranged=new Set();
      for (const m of raw.matchAll(/<w:commentRange(?:Start|End)\b[^>]*?\bw:id=["']([^"']+)["']/gu)) ranged.add(decode(m[1]!));
    }
    return ranged.has(id);
  }
  let partial=false;
  let budget=MAX_MANUSCRIPT_BYTES;
  // Word stores a complete previous rPr. Never infer a change from an
  // incomplete pair (e.g. theme slots, colour, a style or a double underline).
  const bounds=XMLParser.getMetaDataSymbol() as symbol;
  function direct(props:Element,source:string,change?:Element) {
    const tags=new Set<string>(),parts:string[]=[];
    let expected=0;
    for (const item of kids(props)) {
      const name=tag(item);
      if (item===change || name==="#text" && !item["#text"]?.trim()) continue;
      if (tags.has(name) || kids(item).length) return;
      tags.add(name);
      const attributes=Object.keys(item[":@"] ?? {});
      const val=attr(item,"w:val");
      const allowed=name==="w:rFonts" ? ["ascii","hAnsi","eastAsia","cs"] :
        name==="w:lang" ? ["val","eastAsia","bidi"] : ["val"];
      if (attributes.some(key=>!allowed.some(a=>key==="@_w:"+a))) return;
      switch (name) {
        case "w:b": case "w:i": case "w:bCs": case "w:iCs": case "w:strike":
          if (attributes.length && !["true","on","1","false","off","0"].includes(val)) return;
          if (name==="w:strike") expected++;
          break;
        case "w:u": if (!["single","none"].includes(val)) return; break;
        case "w:sz": case "w:szCs": case "w:spacing": case "w:vertAlign":
        case "w:lang": case "w:rFonts":
          if (!attributes.length) return;
          expected+=attributes.length;
          break;
        default: return;
      }
      const {startIndex,endIndex}=(item as Element & Record<symbol,XMLMetaData>)[bounds] ?? {};
      if (startIndex===undefined || endIndex===undefined) return;
      parts.push(source.slice(startIndex,endIndex));
    }
    const format=readFormat(parts.join(""));
    if (Object.keys(format.typography ?? {}).length!==expected) return;
    for (const key of ["b","i"] as const) {
      const cs=children(props,"w:"+key+"Cs")[0];
      if (!cs) continue;
      const enabled=!["false","0","off"].includes(attr(cs,"w:val"));
      if (!tags.has("w:"+key) || enabled!==!!format[key==="b" ? "bold":"italic"]) return;
    }
    return format;
  }
  // Range IDs close one side. Only the range name connects the two sides.
  // Count skipped paragraphs too, so a duplicate cannot become a unique pair.
  const moveNames=new Map<string,number>(), moveIds=new Map<string,number>();
  const openRanges=new Set<string>(),nestedRanges=new Set<string>();
  let moveTags=0;
  for (const m of raw.matchAll(/<w:move(?:From|To)(RangeStart|RangeEnd)?\b[^>]*>/gu)) {
    moveTags++;
    const id=decode(/\sw:id=["']([^"']+)["']/u.exec(m[0])?.[1] ?? "");
    moveIds.set(id,(moveIds.get(id) ?? 0)+1);
    if (m[1]==="RangeStart") {
      const name=decode(/\sw:name=["']([^"']+)["']/u.exec(m[0])?.[1] ?? "");
      moveNames.set(name,(moveNames.get(name) ?? 0)+1);
      if (openRanges.size) nestedRanges.add(id);
      openRanges.add(id);
    } else if (m[1]==="RangeEnd") openRanges.delete(id);
  }
  const fromNames=new Map<string,string>();
  const destinations=new Map<string,WordReviewRevision>();
  const formats=new Map<string,string>();
  function moveSide(start:Element,wrapper:Element,end:Element,source:string) {
    const side=tag(wrapper),name=attr(start,"w:name"),range=meta(start),change=meta(wrapper);
    if (!name || moveNames.get(name)!==2 || tag(start)!==side+"RangeStart" || tag(end)!==side+"RangeEnd" ||
        !range.id || range.id!==attr(end,"w:id") || moveIds.get(range.id)!==2 || nestedRanges.has(range.id) ||
        !change.id || moveIds.get(change.id)!==1 || range.author!==change.author ||
        (range.date && range.date!==change.date) || kids(start).length || kids(end).length) return;
    const spans:{at:number;format:WordRunFormat}[]=[];
    let text="";
    for (const child of kids(wrapper)) {
      if (tag(child)==="#text" && !child["#text"]?.trim()) continue;
      // A comment inside the current reading may split a run without
      // changing the text or formatting of the moved passage.
      if (side==="w:moveTo" && (tag(child)==="w:commentRangeStart" || tag(child)==="w:commentRangeEnd" ||
          tag(child)==="w:r" && children(child,"w:commentReference").length &&
          kids(child).every(k=>["w:rPr","w:commentReference","#text"].includes(tag(k))))) continue;
      if (tag(child)!=="w:r" || kids(child).some(n=>!["w:t","w:rPr","w:tab","w:br","w:cr","w:lastRenderedPageBreak","#text"].includes(tag(n)))) return;
      const props=children(child,"w:rPr");
      const format=props.length ? direct(props[0]!,source) : {};
      if (!format || props.length>1) return;
      const previous=spans.at(-1);
      if (!previous || wordFormatDifference(previous.format,format)) spans.push({at:text.length,format});
      text+=run(child);
    }
    if (!text) return;
    return {name,change,text,format:JSON.stringify(spans)};
  }
  function collect(p:Element,target:Target,index:number,source:string) {
    // Commit markers only after parsing the whole paragraph. A failed run
    // must not leave a plausible start offset for a later paragraph.
    const markers:{id:string;kind:"open"|"close"|"ref";at:number}[]=[];
    const changes:WordReviewRevision[]=[];
    let text="";
    let linked=false;
    function visit(el:Element,insideInsertion=false,insideLink=false) {
      const id=attr(el,"w:id");
      switch(tag(el)) {
        case "w:hyperlink":
          if (insideInsertion || insideLink || !attr(el,"r:id") || attr(el,"w:anchor")) throw new Error("unsupported_review_link");
          linked=true;
          for (const child of kids(el)) visit(child,false,true);
          break;
        case "w:r": {
          const value=run(el,false,true),start=text.length;
          for (const ref of children(el,"w:commentReference")) {
            // A standalone reference mixed with text in the same run has
            // no reliable offset in the flattened run.
            markers.push({id:attr(ref,"w:id"),kind:"ref",at:value ? -1 : start});
          }
          text+=value;
          const props=children(el,"w:rPr");
          const change=props.length===1 && children(props[0]!,"w:rPrChange")[0];
          if (!change || insideInsertion || insideLink || !value || children(el,"w:footnoteReference").length ||
              children(el,"w:endnoteReference").length) break;
          const old=children(change,"w:rPr");
          if (old.length!==1 || kids(change).some(k=>k!==old[0] && tag(k)!=="#text")) break;
          const before=direct(old[0]!,source),after=direct(props[0]!,source,change);
          const formatChange=before && after && wordFormatDifference(before,after);
          if (formatChange) changes.push({...meta(change),kind:"format",formatChange,text:value,
            anchor:{...target,start,end:text.length,context:""}});
          break;
        }
        case "w:commentRangeStart": markers.push({id,kind:"open",at:text.length}); break;
        case "w:commentRangeEnd": markers.push({id,kind:"close",at:text.length}); break;
        case "w:ins": case "w:del": {
          const insert=tag(el)==="w:ins";
          if (insideInsertion || insideLink) throw new Error("nested_revision");
          const start=text.length;
          let value="";
          if (insert) {
            for (const child of kids(el)) visit(child,true);
            value=text.slice(start);
          } else {
            if (kids(el).some(k=>!["w:r","#text"].includes(tag(k)))) throw new Error("unsupported_deletion");
            value=children(el,"w:r").map(r=>run(r,true)).join("");
          }
          changes.push({...meta(el),text:value,kind:insert ? "insert":"delete",anchor:{...target,start,end:text.length,context:""}});
          break;
        }
        case "w:pPr": case "w:bookmarkStart": case "w:bookmarkEnd": case "w:proofErr": case "#text": break;
        default: throw new Error("unsupported_review_paragraph");
      }
    }
    const elements=kids(p).filter(el=>tag(el)!=="#text");
    const moves:{name:string;change:WordReviewRevision;format:string;from:boolean}[]=[];
    for (const [i,el] of elements.entries()) {
      if (/^w:move(?:From|To)Range(?:Start|End)$/u.test(tag(el))) continue;
      if (tag(el)!=="w:moveFrom" && tag(el)!=="w:moveTo") { visit(el); continue; }
      const from=tag(el)==="w:moveFrom",start=text.length;
      if (!from) for (const child of kids(el)) visit(child,true);
      if (!i || i+1===elements.length || target.row!==undefined) continue;
      const side=moveSide(elements[i-1]!,el,elements[i+1]!,source);
      if (!side) continue;
      const change:WordReviewRevision={...side.change,kind:"move",text:side.text,
        anchor:{...target,start,end:text.length,context:""}};
      moves.push({name:side.name,change,format:side.format,from});
      // Preserve the source's order relative to deletions at the same offset.
      changes.push(change);
    }
    for (const props of children(p,"w:pPr")) for (const run of children(props,"w:rPr")) for (const el of kids(run)) {
      if (tag(el)!=="w:ins" && tag(el)!=="w:del") continue;
      const next=following.get(index);
      if (target.row!==undefined || next===undefined || kids(el).length) continue;
      const mark:WordReviewRevision={...meta(el),text:"¶",kind:tag(el)==="w:ins" ? "insert":"delete",
        anchor:{...target,start:text.length,end:text.length,context:text}};
      breaks.set(mark,index);
      changes.push(mark);
    }
    const bytes=Buffer.byteLength(text);
    budget-=bytes*changes.length;
    if (budget<0) throw new Error("oversized_word_review");
    for (const {id,kind,at} of markers) {
      const first=starts.get(id);
      if (!id || invalid.has(id)) continue;
      if (kind==="ref") {
        if (refs.has(id)) invalid.add(id);
        else if (!anchors.has(id)) {
          if (first || at<0 || hasRange(id)) invalid.add(id);
          else {
            budget-=bytes;
            anchors.set(id,{anchor:{...target,start:at,end:at,context:text}});
          }
        }
        refs.add(id);
      } else if (kind==="open") {
        if (first || anchors.has(id)) invalid.add(id);
        else {
          budget-=bytes;
          starts.set(id,{...target,start:at,end:text.length,context:text});
        }
      } else if (!first || anchors.has(id)) invalid.add(id);
      else if (first.blockId===target.blockId && first.row===target.row && first.column===target.column) {
        anchors.set(id,{anchor:{...first,end:at}});
      } else {
        budget-=bytes;
        anchors.set(id,{anchor:first,endAnchor:{...target,start:0,end:at,context:text}});
      }
      if (budget<0) throw new Error("oversized_word_review");
    }
    // Even if a relationship cannot be resolved, keep linked paragraphs
    // outside native revision handling. finish() detects the missing changes.
    if (linked) return;
    for (const {name,change,format,from} of moves) {
      formats.set(change.id,format);
      if (from) fromNames.set(change.id,name);
      else destinations.set(name,{...change,anchor:{...change.anchor,context:text}});
    }
    for (const r of changes) if (r.kind!=="move" || fromNames.has(r.id))
      revisions.push(breaks.has(r) ? r : {...r,anchor:{...r.anchor,context:text}});
  }
  // The main importer resolves the bookmark across cells. Here only the
  // field's width matters: a live reference and its cached number count as zero.
  function reviewSource(original:string) {
    const pieces:string[]=[];
    let copied=0;
    for (const field of wordFields(original,decode)) {
      if (!field.depth && !field.invalid && !field.nested && /^\s*REF\s/iu.test(field.code)) {
        const result=original.slice(field.start,field.end);
        pieces.push(original.slice(copied,field.start),field.simple ? result.replace(/^<w:fldSimple\b[^>]*>|<\/w:fldSimple>$/gu,"") : result.replace(/<w:fldChar\b[^>]*\/>|<w:instrText\b[^>]*>[^<]*<\/w:instrText>/gu,""));
        copied=field.end;
        continue;
      }
      if (!/^\s*NOTEREF\b/iu.test(field.code)) continue;
      if (field.depth || field.invalid || field.nested || tracked.test(original.slice(field.start,field.end)))
        throw new Error("unsupported_review_field");
      pieces.push(original.slice(copied,field.start));
      copied=field.end;
    }
    return copied ? pieces.join("")+original.slice(copied) : original;
  }
  function paragraph(source:string,target:Target) {
    if (!originals.length || budget<0) return;
    const match=marker.exec(source);
    if (!match) return;
    try {
      const index=Number(match[1]);
      const original=reviewSource(originals[index]!);
      collect(root(original,"w:p"),target,index,original);
      if (target.row===undefined) targets.set(index,target.blockId);
    } catch {
      if (/<w:comment(?:RangeStart|RangeEnd|Reference)\b/u.test(source)) partial=true;
    }
  }
  function hasRunChanges(inner:string) {
    if (!originals.length || !marker.test(inner)) return false;
    for (const match of inner.matchAll(new RegExp(marker.source,"gu"))) {
      if (/<w:rPrChange\b/u.test(originals[Number(match[1])]!)) return true;
    }
    return false;
  }
  function table(inner:string,blockId:string) {
    if (!originals.length || !marker.test(inner)) return;
    let row=0;
    for (const tr of inner.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/gu)) {
      let column=0;
      for (const tc of tr[1]!.matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/gu)) {
        const ps=[...tc[1]!.matchAll(paragraphs)];
        if (ps.length===1) paragraph(ps[0]![0],{blockId,row,column});
        column++;
      }
      if (column) row++;
    }
  }
  function readComments(blocks:readonly ManuscriptBlockNode[]) {
    const check=wordReviewChecks(blocks);
    const excluded=new Set<string>();
    const byPara=new Map<string,string>(),extended=new Map<string,Element>(),ids=new Map<string,string>(),dates=new Map<string,string>();
    for (const e of part("commentsExtended","w15:commentsEx","w15:commentEx")) unique(extended,attr(e,"w15:paraId"),e);
    for (const e of part("commentsIds","w16cid:commentsIds","w16cid:commentId")) unique(ids,attr(e,"w16cid:paraId"),attr(e,"w16cid:durableId"));
    for (const e of part("commentsExtensible","w16cex:commentsExtensible","w16cex:commentExtensible"))
      unique(dates,attr(e,"w16cex:durableId"),attr(e,"w16cex:dateUtc"));
    const comments:WordReviewComment[]=[];
    for (const e of part("comments","w:comments","w:comment")) {
      if (comments.length>=10000) throw new Error("oversized_word_review");
      const id=attr(e,"w:id"),span=anchors.get(id);
      const ps=children(e,"w:p");
      const para=attr(ps.at(-1),"w14:paraId");
      const ex=extended.get(para);
      if (extended.size && !ex) throw new Error("unmatched_comment_metadata");
      const parent=attr(ex,"w15:paraIdParent");
      const parentId=byPara.get(parent);
      if (parent && !parentId) throw new Error("missing_comment_parent");
      if (para) unique(byPara,para,id);
      const thread=parentId ?? id;
      if (!span || invalid.has(id) || !refs.has(id)) { excluded.add(thread); continue; }
      try {
        if (kids(e).some(k=>!["w:p","#text"].includes(tag(k))) ||
            ps.some(p=>kids(p).some(k=>!["w:pPr","w:r","w:proofErr","#text"].includes(tag(k))))) throw new Error("unsupported_comment_body");
        const text=ps.map(p=>children(p,"w:r").map(r=>run(r)).join("")).join("\n");
        const comment={...meta(e,dates.get(ids.get(para) ?? "")),text,...span,done:["true","1","on"].includes(attr(ex,"w15:done")),...(parentId && {parentId})};
        if (check.comment(comment)) comments.push(comment);
        else excluded.add(thread);
      } catch { excluded.add(thread); }
    }
    // Keep intact, unrelated threads. Never promote an orphan reply to a root.
    if (excluded.size || invalid.size || comments.length!==anchors.size ||
        starts.size!==(raw.match(/<w:commentRangeStart\b/gu)?.length ?? 0) ||
        refs.size!==(raw.match(/<w:commentReference\b/gu)?.length ?? 0)) partial=true;
    return comments.filter(c=>!excluded.has(c.parentId ?? c.id));
  }
  function finish(blocks:ManuscriptBlockNode[],warnings:string[],bodyWarnings:string[]):WordReview|undefined {
    let comments:WordReviewComment[]=[];
    if (entries.has("word/comments.xml") || raw.includes("<w:commentReference")) {
      try {
        if (budget>=0) comments=readComments(blocks);
      } catch (error) {
        if (error instanceof Error && error.name==="DocxImportError") throw error;
      }
      if (!comments.length) warnings.push(wordLayoutFallbacks.comments.en);
      else if (partial) warnings.push(wordLayoutFallbacks.partialComments.en);
    }
    if (!comments.length && !revisions.length && !bodyWarnings.length) return;
    // A bad ID or target must not remove unrelated changes. Check text
    // against the physical blocks first, before any join moves its anchors.
    const positions=new Map(blocks.map((b,i)=>[b.id,i]));
    for (const [i,r] of revisions.entries()) {
      if (r.kind!=="move") continue;
      const to=destinations.get(fromNames.get(r.id)!);
      if (!to || to.author!==r.author || to.text!==r.text || to.date!==r.date || to.dateUtc!==r.dateUtc ||
          formats.get(r.id)!==formats.get(to.id)) continue;
      revisions[i]={...r,moveFrom:r.anchor,anchor:to.anchor};
    }
    const ids=new Set<string>(), duplicates=new Set<string>();
    for (const r of revisions) {
      if (ids.has(r.id)) duplicates.add(r.id);
      ids.add(r.id);
    }
    const checks=wordReviewChecks(blocks);
    const byBlock=new Map<string,WordReviewRevision[]>();
    const retained=new Map<WordReviewRevision,WordReviewRevision>();
    for (const r of revisions) {
      if (breaks.has(r) || duplicates.has(r.id) ||
          !(r.kind==="move" ? checks.move(r) : r.kind==="format" ? checks.format(r) : checks.entry(r,["kind"]))) continue;
      const group=byBlock.get(r.anchor.blockId) ?? [];
      group.push(r);
      byBlock.set(r.anchor.blockId,group);
      retained.set(r,r);
    }

    // Test only disjoint physical pairs. If a join is ambiguous (e.g.
    // deleted text at the boundary), keep both paragraphs and their text
    // revisions intact. Apply all proven joins once to the full review.
    const occupied=new Set(following.values());
    const deleted:WordReviewRevision[]=[];
    for (const r of revisions) {
      const index=breaks.get(r);
      if (index===undefined || duplicates.has(r.id) || marked.get(index)!==1 || occupied.has(index)) continue;
      const next=following.get(index);
      if (next===undefined || marked.has(next)) continue;
      const left=r.anchor.blockId, right=targets.get(next), i=positions.get(left);
      if (i===undefined || !right || blocks[i+1]?.id!==right) continue;
      const a=blocks[i]!, b=blocks[i+1]!;
      if (a.type!=="paragraph" || b.type!=="paragraph" || a.children.length+b.children.length>MAX_MANUSCRIPT_RUNS) continue;
      const mark={...r,paragraphBreak:right};
      if (mark.kind==="delete") {
        const pair={comments:[],revisions:[...(byBlock.get(left) ?? []),...(byBlock.get(right) ?? []),mark]};
        if (!reshapeWordParagraphs([a,b],pair,[mark],false)) continue;
        deleted.push(mark);
      } else if (!validWordReview({comments:[],revisions:[mark]},[a,b])) continue;
      retained.set(r,mark);
    }
    const kept=revisions.flatMap(r=>retained.get(r) ?? []);
    const merged=deleted.length ? reshapeWordParagraphs(blocks,{comments,revisions:kept},deleted,false) : undefined;
    const result=merged?.blocks ?? blocks;
    let review:WordReview=merged?.wordReview ?? {comments,revisions:deleted.length ? kept.filter(r=>!r.paragraphBreak || r.kind==="insert") : kept};
    if (!validWordReview(review,result)) review={comments,revisions:[]};
    if ((review.comments.length || review.revisions.length) &&
        Buffer.byteLength(JSON.stringify({...review,blocks:result}))>MAX_MANUSCRIPT_BYTES) {
      if (comments.length) {
        const i=warnings.indexOf(wordLayoutFallbacks.partialComments.en);
        if (i>=0) warnings.splice(i,1);
        warnings.push(wordLayoutFallbacks.comments.en);
      }
      review={comments:[],revisions:[]};
    }
    if (merged && review.revisions.length) blocks.splice(0,blocks.length,...result);

    const missingBreak=review.revisions.filter(r=>r.paragraphBreak).length<paragraphMarks;
    const moves=review.revisions.filter(r=>r.kind==="move").length;
    const incomplete=moveTags!==moves*6 || review.revisions.length-moves!==(raw.match(/<w:(?:ins|del|rPrChange)\b/gu)?.length ?? 0) ||
      /<w:(?:cellDel|cellIns|cellMerge|(?!rPrChange)[a-zA-Z]+PrChange|tblGridChange|numberingChange)\b/u.test(raw);
    // Notes and headers can have their own unimported revisions.
    const prior=warnings.indexOf(wordLayoutFallbacks.revisions.en);
    if (prior>=0) warnings.splice(prior,1);
    if (missingBreak) warnings.push(wordLayoutFallbacks.paragraphRevisions.en);
    if (prior>=0 || (incomplete && bodyWarnings.length && (!missingBreak || review.revisions.length))) {
      warnings.push(review.revisions.length ? wordLayoutFallbacks.partialRevisions.en : wordLayoutFallbacks.revisions.en);
    }
    if (review.comments.length || review.revisions.length) return review;
  }
  // The original, not the accepted reading, knows where deleted text was anchored.
  const needsParagraph = (source:string) => originals.length > 0 && marker.test(source);
  return {xml,paragraph,table,hasRunChanges,needsParagraph,finish};
}
