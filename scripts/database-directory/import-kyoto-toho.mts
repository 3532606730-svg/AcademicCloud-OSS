import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { tohoLinks, tohoTrial, tohoUnionRecord } from "../../backend/src/directory/kyoto-toho-links.ts";

const url=tohoTrial+"/books", licence="https://creativecommons.org/licenses/by/4.0/";
const res=await fetch(url,{redirect:"error",signal:AbortSignal.timeout(25000)});
assert.equal(res.status,200);
const {document}=parseHTML(await res.text());
assert.equal(document.title,"漢籍一覧 | 東方学IIIF図書館");
assert(document.querySelector('a[href="'+licence+'"]'));
assert(document.querySelector('a[href="https://www.ciih.zinbun.kyoto-u.ac.jp/"]'));
const seen=new Set<string>();
type Row={id:string;title:string;authors:string[];category:string;era:string|null;imprint:string|null;volumes:string|null;parts:string[];available:boolean;union:string|null};
const rows:Row[]=[];
const clean=(value:unknown):string|null=>typeof value==="string" && value.trim() && value!=="$undefined" ? value.trim() : null;
let total=0;
for(const script of document.querySelectorAll("script")) {
  const code=script.textContent??"";
  const match=code.match(/^self\.__next_f\.push\((\[.*\])\)$/su);
  if(!match) continue;
  const segment=JSON.parse(match[1]);
  if(segment[0]!==1 || typeof segment[1]!=="string" || !segment[1].includes('"totalBooks"')) continue;
  const payload=JSON.parse(segment[1].slice(segment[1].indexOf(":")+1).trim());
  const props=payload?.[3];
  if(!Array.isArray(props?.books))continue;
  assert.equal(total,0,"Multiple catalogue payloads");total=props.totalBooks;
  for(const book of props.books) {
    assert(tohoLinks(book.id));assert(!seen.has(book.id));seen.add(book.id);
    assert(clean(book.title));assert(clean(book.category));assert.equal(typeof book.available,"boolean");
    assert(Array.isArray(book.authors) && book.authors.every((s:unknown)=>typeof s==="string"));
    assert(Array.isArray(book.volumeTitles) && book.volumeTitles.every((s:unknown)=>typeof s==="string"));
    const union=clean(book.nuNumber);assert(!union || tohoUnionRecord(union));
    rows.push({id:book.id,title:book.title.trim(),authors:book.authors,category:book.category,era:clean(book.dynasty),imprint:clean(book.publicationInfo),
      volumes:clean(book.volumes),parts:book.volumeTitles,available:book.available,union});
  }
}
assert(total>0 && total===rows.length);
const catalogue={provider:"京都大学人文科学研究所附属人文情報学創新センター",source:url,licence,rows};
const text=JSON.stringify(catalogue)+"\n", output=new URL("../../backend/src/research-sources/data/kyoto-toho-20261205.json",import.meta.url);
if(process.argv.includes("--write")) writeFileSync(output,text);else assert.equal(text,readFileSync(output,"utf8"),"Upstream catalogue differs from the checked-in snapshot");
console.log(JSON.stringify({rows:rows.length,viewable:rows.filter(r=>r.available).length,linkedUnion:rows.filter(r=>r.union).length,bytes:Buffer.byteLength(text),sha256:createHash("sha256").update(text).digest("hex")}));
