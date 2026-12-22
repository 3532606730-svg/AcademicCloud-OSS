import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { parseHTML } from "linkedom";
import { kokusho,naojList } from "../../backend/src/directory/naoj-rare-books-links.ts";

const source=kokusho+naojList,sha256="5363a7431b608d179640290d1191c411d0d035cc3fd29d850f3adaa9bb50f06c";
const r=await fetch(source,{redirect:"error",signal:AbortSignal.timeout(30000)});
assert.equal(r.status,200);const bytes=Buffer.from(await r.arrayBuffer());
assert.equal(createHash("sha256").update(bytes).digest("hex"),sha256,"Review the institution's new data file before updating.");
const d=parseHTML(new TextDecoder("utf8",{fatal:true}).decode(bytes)).document;
assert.match(d.querySelector(".nx-page-title")?.textContent??"",/国立天文台図書室 画像一覧/u);
const rows=[...d.querySelectorAll("table tbody tr")].map(tr=>{
  const cells=[...tr.querySelectorAll("td")],read=(i:number)=>cells[i]!.textContent.trim();
  assert.equal(cells.length,7);
  const id=read(0),title=read(1),kana=read(2),holder=read(3).normalize("NFKC"),digital=read(4).normalize("NFKC");
  assert(/^\d{9}$/u.test(id)&&title&&/^DIGNAOJ[A-Z0-9]+$/u.test(digital));
  assert.equal(cells[5]?.querySelector("a")?.getAttribute("href"),"/biblio/"+id);
  return {id,title,kana,holder,digital};
});
assert.equal(rows.length,399);assert.equal(new Set(rows.map(v=>v.id)).size,rows.length);
const data={source,sha256,rows};
assert(process.argv[2],"Supply output file");
await writeFile(process.argv[2],JSON.stringify(data,null,1)+"\n");
console.log(JSON.stringify({rows:rows.length,sha256}));
