import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile,writeFile } from "node:fs/promises";
import { XMLParser } from "fast-xml-parser";
import { readZipArchiveSafe } from "../../compute-contracts/src/manuscript-zip.ts";

const source = "https://authority.dila.edu.tw/downloads/authority_place.2026-12.zip";
const sha256 = "a35f52d25351c5ff94a0eef10f23c4040a31b1f8aecfbce900279007d228a4ea";
const digest = (bytes:Buffer) => createHash("sha256").update(bytes).digest("hex");
async function download() {
  const response = await fetch(source,{redirect:"error",signal:AbortSignal.timeout(240000)});
  assert.equal(response.status,200);
  const chunks:Uint8Array[]=[];
  let length=0;
  for await(const chunk of response.body!) {
    length+=chunk.length;
    assert(length<=4_000_000);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
const bytes=process.argv[2] ? await readFile(process.argv[2]) : await download();
assert.equal(digest(bytes),sha256,"Review the new edition and its licence before refreshing.");
const xml=readZipArchiveSafe(bytes,{maxUncompressedBytes:64*1024*1024}).get("Buddhist_Studies_Place_Authority.xml")!;
assert.equal(digest(xml),"9afbb37937635452081f18197dba071378f7ba0e0df6e16faf3d02454f518275");
const data=new XMLParser({ignoreAttributes:false,parseTagValue:false,trimValues:true}).parse(xml.toString("utf8")).TEI;
const publication=data.teiHeader.fileDesc.publicationStmt;
assert.equal(publication.availability.p.ref["@_target"],"http://creativecommons.org/licenses/by-sa/3.0/");
const asList=(v:any):any[]=>v===undefined?[]:Array.isArray(v)?v:[v];
const value=(v:any):string=>typeof v==="string"?v:v?.["#text"]??"";
const rows:{id:string;names:string[];category:string;district:string;citation:string}[]=[];
const ids=new Set<string>();
let partner=0,unclassified=0,unnamed=0;
for(const place of data.text.body.listPlace.place) {
  const category=value(asList(place.note).find(n=>n?.["@_type"]==="category"));
  if(!category) {unclassified++;continue;}
  // The public TEI also contains partner records excluded by the institute's API terms.
  if(category.includes("中研院")) {partner++;continue;}
  const names=Array.from(new Set(asList(place.placeName).map(value).filter(Boolean)));
  if(!names.length) {unnamed++;continue;}
  const id=place["@_xml:id"];
  assert(/^PL\d{12}$/u.test(id) && !ids.has(id));ids.add(id);
  const refs=asList(place.listBibl?.bibl).map(value);
  const citation=refs.flatMap(ref=>[...ref.matchAll(/\bCBETA ([A-Z]{1,3}\d{2,3}n\d{4}[a-z]?_p\d{4}[abc]\d{2})\b/gu)].map(m=>m[1]!))[0]??"";
  rows.push({id,names,category,district:value(place.district),citation});
}
assert.equal(rows.length+partner+unclassified+unnamed,59490);
assert.deepEqual([rows.length,partner,unclassified,unnamed],[20377,39107,1,5]);
const header={source,sha256,licence:"CC BY-SA 3.0",publisher:publication.publisher,edition:publication.date,partner,unclassified,unnamed};
const output=JSON.stringify(header).slice(0,-1)+',\n"rows":[\n'+rows.map(row=>JSON.stringify(row)).join(",\n")+"\n]}\n";
await writeFile(new URL("../../backend/src/research-sources/data/dila-open-places-20261201.json",import.meta.url),output);
console.log(JSON.stringify({rows:rows.length,partner,unclassified,unnamed,bytes:Buffer.byteLength(output)}));
