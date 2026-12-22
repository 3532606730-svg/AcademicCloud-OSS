import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {rename,rm,writeFile} from "node:fs/promises";
import {parseArgs} from "node:util";
import {harvestDublinCoreSet} from "../database-directory/oai-dublin-core.mts";

const {values}=parseArgs({options:{output:{type:"string"},cache:{type:"string"}}});
if(!values.output)throw Error("Supply --output <JSON file> and optionally --cache <directory>.");
const endpoint="https://oai.sbb.berlin/";
const rows=new Map<string,{id:string;titles:string[];creators:string[];dates:string[];publishers:string[];places:string[];languages:string[];rights:string[];types:string[];imageJpeg:boolean;resolverId:string|null}>();
const summary = await harvestDublinCoreSet({
  endpoint, set: "sinica", cache: values.cache, requireDeclaredSize: true, tokenEncoding: "percent-encoded",
}, record => {
  const id = record.identifier.split(":").at(-1);
  assert(id && /^PPN[0-9]{7,10}[0-9X]$/u.test(id) && !rows.has(id));
  const valuesOf = (field: string) => record.fields[field] ?? [];
  const identifiers = valuesOf("identifier"), titles = valuesOf("title");
  assert(identifiers.includes(id) && titles.length > 0);
  const resolver = identifiers.find(link => /^https?:\/\/resolver\.staatsbibliothek-berlin\.de\/SBB[0-9A-F]+$/iu.test(link));
  rows.set(id, {id, titles, creators:valuesOf("creator"), dates:valuesOf("date"), publishers:valuesOf("publisher"),
    places:valuesOf("coverage"), languages:valuesOf("language"), rights:valuesOf("rights"), types:valuesOf("type"),
    imageJpeg:valuesOf("format").includes("image/jpeg"), resolverId:resolver?.split("/").at(-1)??null});
});
assert.equal(summary.count,rows.size);
assert.equal(summary.deleted,0);
const {source,set,metadataPrefix,from,to,pages,count}=summary;
const sorted=Array.from(rows.values()).sort((a,b)=>a.id.localeCompare(b.id,"en"));
const out=JSON.stringify({source,set,metadataPrefix,from,to,pages,count});
const tmp=values.output+"."+randomUUID()+".tmp";
try {
  await writeFile(tmp,out.slice(0,-1)+',"rows":[\n'+sorted.map(row=>JSON.stringify(row)).join(",\n")+'\n]}\n',"utf8");
  await rename(tmp,values.output);
} finally {
  await rm(tmp,{force:true});
}
