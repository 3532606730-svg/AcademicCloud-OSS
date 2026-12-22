import {readFileSync,readdirSync} from "node:fs";
import assert from "node:assert/strict";
const dir=new URL("../backend/src/research-sources/data/",import.meta.url);
const files=["berlin-sinica-20261205.json","bnf-pelliot-20260801.json","dila-open-places-20261201.json","frus-toc-e971439b.json","jacar-excerpts.json","jacar-mofa.json","kanripo-78171192.json","kyoto-toho-20261205.json","naoj-rare-books-20261206.json","ncl-rubbings-20250318.json"];
assert.deepEqual(readdirSync(dir).filter(f=>f.endsWith(".json")).sort(),files.slice().sort());
for(const f of files){
  const data=JSON.parse(readFileSync(new URL(f,dir),"utf8"));
  if (!Array.isArray(data?.rows)||data.rows.length) throw Error(f+" must be empty for distribution");
  assert.deepEqual(data,f==="jacar-mofa.json"?{rows:[],datasets:[]}:{rows:[]},f+" must be empty for distribution");
}
console.log("All ten source catalogue placeholders are empty.");
