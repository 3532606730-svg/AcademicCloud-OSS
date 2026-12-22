import {wordFields} from "./manuscript-ooxml-noteref.js";
import {manuscriptTocEntries, validManuscriptTocSettings, type ManuscriptBlockNode, type ManuscriptTocSettings} from "./manuscript-types.js";

// Assign links by position in the output copy. Older manuscripts can contain
// duplicate block IDs. Never change their stored IDs or note targets.
export function printHeadingIds(blocks:readonly ManuscriptBlockNode[]) {
  if (!blocks.some(block=>block.type==="toc")) return blocks;
  return blocks.map((block,index)=>block.type==="heading" ? {...block,id:String(index)} : block);
}

type Heading = Extract<ManuscriptBlockNode,{type:"heading"}>;

/** Entries are a display cache only. Word/Writer own field evaluation and pagination.
 * Reserve bookmark IDs after native NOTEREF targets without exposing document IDs. */
export function wordContents(blocks:readonly ManuscriptBlockNode[], firstId:number, escape:(text:string)=>string,
  writer:{style:(level:1|2|3)=>string;links:boolean[]} | undefined, bibliographyHeading?:string) {
  if (!blocks.some(b=>b.type==="toc")) return;
  const headings:Heading[] = blocks.filter((b):b is Heading=>b.type==="heading");
  if (bibliographyHeading) headings.push({id:"",type:"heading",level:1,children:[{type:"text",text:bibliographyHeading}]});
  const ids = new Map(headings.map(({id},i)=>[id,firstId+i]));
  const bookmark = (id:string) => "_TocAC"+ids.get(id);
  function wrap(id:string, runs:string) {
    const index = ids.get(id);
    return '<w:bookmarkStart w:id="'+index+'" w:name="'+bookmark(id)+'"/>'+runs+'<w:bookmarkEnd w:id="'+index+'"/>';
  }

  // Use a native field across paragraphs, with nested PAGEREF targets. Dirty
  // fields permit Word to fill the numbers when it lays out the new document.
  const begin = (code:string) => '<w:r><w:fldChar w:fldCharType="begin" w:dirty="true"/></w:r>'+
    '<w:r><w:instrText xml:space="preserve"> '+code+' </w:instrText></w:r>'+
    '<w:r><w:fldChar w:fldCharType="separate"/></w:r>';
  const end = '<w:r><w:fldChar w:fldCharType="end"/></w:r>';
  function render(settings:ManuscriptTocSettings,width:number,followingParagraph:boolean) {
    const entries=manuscriptTocEntries(headings,settings);
    const {minLevel,maxLevel,pageNumbers,hyperlinks}=settings;
    // Writer ignores the lower bound of \o. For a restricted range use
    // the exact names of the styles in this print copy instead.
    const byStyle = writer && minLevel>1;
    const range = byStyle ? '\\t "'+([1,2,3] as const).filter(n=>n>=minLevel && n<=maxLevel)
      .map(n=>writer.style(n)+','+n).join(",")+'"' : '\\o "'+minLevel+'-'+maxLevel+'"';
    const open = begin('TOC '+range+(hyperlinks?' \\h':'')+(pageNumbers?'':' \\n')+' \\z'+(byStyle?'':' \\u'));
    if (!entries.length && writer) return {xml:"",tail:""};
    if (!entries.length) return {xml:'<w:p>'+open+end+'</w:p>',tail:''};
    writer?.links.push(hyperlinks);
    // Word adds a paragraph break after its last entry on refresh.
    // End at the following paragraph's start to avoid an extra blank line.
    const tail = !writer && followingParagraph ? end : "";
    const xml = entries.map(({id,level,text},i)=>{
      const target=bookmark(id);
      const tabs = pageNumbers ? '<w:tabs><w:tab w:val="right" w:leader="dot" w:pos="'+width+'"/></w:tabs>' : "";
      const props='<w:pPr><w:pStyle w:val="TOC'+level+'"/>'+tabs+'<w:ind w:left="'+(level-1)*440+'"/></w:pPr>';
      const page=pageNumbers ? '<w:r><w:tab/></w:r>'+begin('PAGEREF '+target+(hyperlinks?' \\h':''))+end : "";
      const runs='<w:r><w:t xml:space="preserve">'+escape(text)+'</w:t></w:r>'+page;
      return '<w:p>'+props+(i===0?open:"")+
        (hyperlinks?'<w:hyperlink w:anchor="'+target+'">'+runs+'</w:hyperlink>':runs)+
        (!tail && i===entries.length-1?end:"")+'</w:p>';
    }).join("");
    return {xml,tail};
  }
  return {wrap,render};
}

export const contentsStyles = [1,2,3].map(level=>
  '<w:style w:type="paragraph" w:styleId="TOC'+level+'"><w:name w:val="toc '+level+'"/>'+
  '<w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:semiHidden/><w:unhideWhenUsed/></w:style>').join("");

/** Accept only heading-based tables. Scoped, locked or custom fields keep
 * their visible results and the normal field-loss warning on import. */
function parseToc(code:string) {
  if (code.length>=512 || !/^\s*TOC\b/iu.test(code)) return;
  const parts=code.trim().split(/\s*\\/u);
  if (parts.shift()?.toUpperCase()!=="TOC") return;
  let minLevel = 1, maxLevel = 3, hyperlinks = false, pageNumbers = true;
  let omitted:number[]|undefined;
  const seen = new Set<string>();
  for (const part of parts) {
    const match = /^([ohnzu])(?:\s+(?:"([1-9])-([1-9])"|([1-9])-([1-9])))?$/iu.exec(part);
    if (!match) return;
    const key = match[1]!.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const low=Number(match[2] ?? match[4]), high=Number(match[3] ?? match[5]);
    if (key==="o" && low) {
      minLevel=low; maxLevel=high;
    } else if (key==="n") {
      pageNumbers=false;
      if (low) omitted=[low,high];
    } else if (low) return;
    if (key==="h") hyperlinks=true;
  }
  if (omitted && (omitted[0]!>minLevel || omitted[1]!<maxLevel)) return;
  const result={minLevel,maxLevel,hyperlinks,pageNumbers};
  return validManuscriptTocSettings(result) ? result : undefined;
}

// Use the same top-level walk as the body reader. A genuine Word TOC may end
// in the first *heading*, before its bookmark. Never discard the rest of that
// paragraph or treat a table cell's nested field as a document block.
export const wordBodyBlocks = /<w:tbl\b[^>]*>([\s\S]*?)<\/w:tbl>|<w:p\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:p>)/gu;
export function readWordContents(xml:string,decode:(s:string)=>string, keepStatic?:ReadonlySet<number>) {
  const cached = new Map<number,{offset:number;rows:number}>();
  const contents = new Map<number, ManuscriptTocSettings>();
  if (!/<w:(?:fldChar|fldSimple)\b/u.test(xml)) return {body:xml,contents,cached};
  const paragraphs = xml.matchAll(wordBodyBlocks);
  let current:RegExpExecArray|undefined;
  function at(offset:number) {
    while (!current || current.index+current[0].length<=offset) {
      const next=paragraphs.next();
      if (next.done) return;
      current=next.value;
    }
    return current.index<=offset && current[2]!==undefined ? current : undefined;
  }
  const ordinary = /<w:(?:t|br|cr|footnoteReference|endnoteReference|drawing|object|pict|fldChar|fldSimple|sym)\b/u;
  let copied=0, size=0;
  const output:string[]=[];
  let customResult=false;
  for (const field of wordFields(xml,decode)) {
    if (field.depth) {
      if (field.depth!==1 || field.invalid || field.locked || !/^\s*PAGEREF\b/iu.test(field.code)) customResult=true;
      continue;
    }
    const unsupported=customResult || field.invalid || field.locked;
    customResult=false;
    if (unsupported || keepStatic?.has(field.start)) continue;
    const settings=parseToc(field.code);
    if (!settings) continue;
    const first=at(field.start), last=at(field.end-1);
    if (!first || !last || first.index<copied) continue;
    const prefix=xml.slice(first.index,field.start);
    if (ordinary.test(prefix)) continue;
    const after=field.end-last.index, suffix=last[0].slice(after);
    const keepLast=ordinary.test(suffix);
    const fragment=xml.slice(first.index,keepLast ? last.index : last.index+last[0].length);
    if (/<w:(?:tbl|sectPr|footnoteReference|endnoteReference|drawing|object|pict|br|altChunk)\b/u.test(fragment)) continue;
    let retained="";
    if (keepLast) {
      // Remove only the field terminator, leaving its enclosing run intact.
      const endTag=last[0].lastIndexOf("<w:fldChar",after);
      if (first===last || endTag<0 || ordinary.test(last[0].slice(0,endTag))) continue;
      retained=last[0].slice(0,endTag)+suffix.replace(/^\s*<\/w:fldChar>/u,"");
    }
    const before=xml.slice(copied,first.index);
    const position=size+before.length;
    contents.set(position,settings);
    let rows=0;
    for (const p of fragment.matchAll(wordBodyBlocks)) if (/<w:t\b[^>]*>[^<]+<\/w:t>/u.test(p[0])) rows++;
    if (rows) cached.set(position,{offset:field.start,rows});
    const placeholder="<w:p/>";
    output.push(before,placeholder,retained);
    size+=before.length+placeholder.length+retained.length;
    copied=last.index+last[0].length;
  }
  return {body:copied ? output.join("")+xml.slice(copied) : xml, contents, cached};
}
