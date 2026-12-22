import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseHTML } from "linkedom";
import { frusEdition,frusSection } from "../../backend/src/directory/frus-links.ts";

// The Office publishes all edition files as public domain. A sparse checkout of frus-toc suffices.
const checkout=process.argv[2];
assert(checkout,"Pass the source checkout containing frus-toc.");
const git=(...args:string[])=>execFileSync("git",["-C",checkout,...args],{encoding:"utf8",maxBuffer:4*1024*1024}).trim();
const tree=git("rev-parse",frusEdition+":frus-toc");
assert.equal(tree,"f2be08d2e300f9a0a51c18af3d8865ba59e410aa");
const files=git("ls-tree",tree).split("\n");
const clean=(text:string)=>text.replace(/\s+/gu," ").trim();
type Row=[volume:string,section:string,heading:string,documents:number,first:string,last:string];
const rows:Row[]=[],seen=new Set<string>();
let empty=0,sourceBytes=0;
for(const line of files){
  const match=/^100644 blob ([0-9a-f]{40})\t(frus[A-Za-z0-9_-]+)-toc\.xml$/u.exec(line);
  assert(match);
  const [,blob,volume]=match as [string,string,string];
  const disk=await readFile(join(checkout,"frus-toc",volume+"-toc.xml"));
  const hash=(buffer:Buffer)=>createHash("sha1").update("blob "+buffer.length+"\0").update(buffer).digest("hex");
  const bytes=hash(disk)===blob ? disk : Buffer.from(disk.toString("utf8").replace(/\r\n/gu,"\n"));
  assert.equal(hash(bytes),blob);
  sourceBytes+=bytes.length;
  const nav=parseHTML(bytes.toString("utf8")).document.querySelector("nav[aria-label='Side navigation'] ul.hsg-toc__chapters");assert(nav);
  const links=nav.querySelectorAll("a[href]");
  if (!links.length) empty++;
  for(const link of links){
    const href=link.getAttribute("href")!,id=href.slice("/historicaldocuments/".length);
    assert.equal(frusSection(id),"https://history.state.gov"+href);assert(id.startsWith(volume+"/") && !seen.has(id));
    seen.add(id);
    const title=clean(link.textContent??"");assert(title);
    const docs=(link.getAttribute("data-template-current-ids")??"").split(/\s+/u).filter(d=>/^d\d+[a-z]?$/u.test(d));
    rows.push([volume,id.slice(volume.length+1),title,docs.length,docs[0]??"",docs.at(-1)??""]);
  }
}
assert.deepEqual([files.length,empty,rows.length,sourceBytes],[744,190,23616,12861411]);
const header={edition:frusEdition,tree,publisher:"Office of the Historian, U.S. Department of State",files:files.length,empty,sourceBytes};
const json=JSON.stringify(header).slice(0,-1)+',\n"rows":[\n'+rows.map(r=>JSON.stringify(r)).join(",\n")+"\n]}\n";
await writeFile(new URL("../../backend/src/research-sources/data/frus-toc-e971439b.json",import.meta.url),json);
console.log(JSON.stringify({...header,rows:rows.length,bytes:Buffer.byteLength(json)}));
