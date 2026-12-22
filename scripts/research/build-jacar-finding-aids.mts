import assert from "node:assert/strict";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {resolve} from "node:path";
import {parseArgs} from "node:util";
import {parseHTML} from "linkedom";
import {XMLParser} from "fast-xml-parser";
import {readZipArchiveSafe} from "../../compute-contracts/src/manuscript-zip.ts";

const {values}=parseArgs({options:{cache:{type:"string"},output:{type:"string"}}});
assert(values.output,"Supply an output directory");
const output=resolve(values.output);
await mkdir(output,{recursive:true});
if(values.cache)await mkdir(values.cache,{recursive:true});
const many=<T,>(x:T|T[]|undefined):T[]=>x===undefined ? [] : Array.isArray(x) ? x : [x];
const opts={ignoreAttributes:false,parseTagValue:false,trimValues:false};
const parser=new XMLParser(opts);
const landing="https://www.mofa.go.jp/mofaj/annai/honsho/shiryo/info_03.html";
const exhibit="https://www.jacar.go.jp/topicsfromjacar/02_persons/index02_012.html";
async function official(url:string) {
  const cache=values.cache && resolve(values.cache,new URL(url).pathname.split("/").at(-1)!);
  if(cache)try{return await readFile(cache);}catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e;}
  const res=await fetch(url,{signal:AbortSignal.timeout(45000),redirect:"error"});
  assert.equal(res.status,200);
  const bytes=Buffer.from(await res.arrayBuffer());assert(bytes.length>0 && bytes.length<2_000_000);
  if(cache)await writeFile(cache,bytes);
  return bytes;
}
const directory=parseHTML((await official(landing)).toString("utf8")).document;
const rows:{id:string;title:string;shelf:string;start:string;end:string;series:string}[]=[];
const ids=new Set<string>();
const datasets:{series:string;url:string;count:number}[]=[];
for (const [series,publishedLabel] of [["records","戦後外交記録リスト"],["treaties","戦後条約書（多数国間・二国間）リスト"]] as const) {
  const anchors=Array.from(directory.querySelectorAll("a[href]")).filter(a=>a.textContent.includes(publishedLabel));
  assert.equal(anchors.length,1);
  const url=new URL(anchors[0]!.getAttribute("href")!,landing).href;
  assert(/^https:\/\/www\.mofa\.go\.jp\/mofaj\/files\/[0-9]+\.xlsx$/u.test(url));
  const zip=readZipArchiveSafe(await official(url));
  function xml(path:string) {
    const contents=zip.get(path)?.toString("utf8");assert(contents && !/<!DOCTYPE|<!ENTITY/iu.test(contents));
    return parser.parse(contents);
  }
  type TextNode=string|{"#text":string};
  const cellText=(v:TextNode)=>typeof v==="string" ? v : v["#text"];
  const ss=xml("xl/sharedStrings.xml").sst.si.map((item:{t?:TextNode;r?:{t:TextNode}[]})=>(item.t!==undefined ? cellText(item.t) : many(item.r).map(r=>cellText(r.t)).join("")).trim());
  const sheet=xml("xl/worksheets/sheet1.xml").worksheet.sheetData.row;
  const before=rows.length;
  for(const row of sheet) {
    const vals:Record<string,string>={};
    for(const cell of many(row.c) as {v?:string;"@_r":string;"@_t"?:string}[]) {
      if(cell.v!==undefined)vals[cell["@_r"].replace(/\d+$/u,"")]=cell["@_t"]==="s" ? ss[Number(cell.v)] : cell.v;
    }
    const {A:shelf,B:title,C:id,E:start="",F:end=""}=vals;
    if(row["@_r"]==="1"){assert(shelf==="分類番号" && title==="史料件名" && id?.includes("レファレンスコード"));continue;}
    assert(id && /^B\d{11}$/u.test(id) && title && !ids.has(id),JSON.stringify({row:row["@_r"],id,title,shelf}));
    assert([start,end].every(d=>d==="" || /^\d{8}$/u.test(d)),JSON.stringify({id,start,end}));
    ids.add(id);rows.push({id,title,shelf:shelf??"",start,end,series});
  }
  datasets.push({series,url,count:rows.length-before});
}

const bytes=await official(exhibit);
const html=new TextDecoder(bytes[0]===0xff && bytes[1]===0xfe ? "utf-16le" : "utf-8",{fatal:true}).decode(bytes);
const doc=parseHTML(html).document;
const excerpts:{id:string;title:string;pages:{number:number;file:string}[]}[]=[];
for(const panel of doc.querySelectorAll(".list_documentdata")) {
  const label=panel.textContent.trim().replace(/\s+/gu," ");
  const match=/^レファレンスコード：([AC]\d{11}) 件\s*名：(.+)$/u.exec(label);
  if(!match){assert(!label.includes("レファレンスコード"),label);continue;}
  const [,id,title]=match;
  const links=Array.from(panel.parentElement!.querySelectorAll("a[href]"));
  assert(links.some(a=>a.getAttribute("href")==="https://www.jacar.archives.go.jp/das/meta/"+id));
  assert(id && title && !ids.has(id));ids.add(id);
  const pages=links.filter(a=>a.getAttribute("href")!.endsWith(".pdf")).map(a=>{
    const href=new URL(a.getAttribute("href")!,exhibit);
    const file=href.pathname.split("/").at(-1)!;
    assert(href.origin==="https://www.jacar.go.jp" && href.pathname==="/topicsfromjacar/pdf/"+file && /^02_012_\d\d_\d\d_\d{4}\.pdf$/u.test(file));
    const match=/^(\d+)枚目/u.exec(a.textContent.normalize("NFKC").trim());
    assert(match && Number(match[1])===Number(file.slice(-8,-4)));
    return {number:Number(match[1]),file};
  });
  assert(pages.length);
  excerpts.push({id,title,pages});
}
assert(excerpts.length && datasets.every(set=>set.count>0));
await writeFile(resolve(output,"jacar-mofa.json"),JSON.stringify({source:landing,datasets}).slice(0,-1)+',"rows":[\n'+rows.map(r=>JSON.stringify(r)).join(",\n")+'\n]}\n');
await writeFile(resolve(output,"jacar-excerpts.json"),JSON.stringify({source:exhibit,rows:excerpts},null,1)+"\n");
console.log(JSON.stringify({datasets,excerpts:excerpts.length,total:ids.size}));
