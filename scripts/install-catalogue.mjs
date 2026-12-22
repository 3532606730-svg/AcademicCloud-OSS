import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import {mkdtemp,readFile,rename,rm,writeFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {fileURLToPath} from "node:url";

const root=fileURLToPath(new URL("../",import.meta.url));
const target=join(root,"backend/src/research-sources/data");
const localOnly={
  "berlin": {
    "berlin-sinica-20261205.json": "4ef199b46f5826409116edbe8aca826715a1f12789a0fd606bd84b6e52fbe4a3"
  },
  "bnf": {
    "bnf-pelliot-20260801.json": "7ed8accc0f369716a14fbd6079843f9c098b29f5f705d1f1a5c58cb7569172b3"
  },
  "dila": {
    "dila-open-places-20261201.json": "7e199f86ce2933d6c115057db9f111950909e0f0ca190d4a624e6171ea5ec85f"
  },
  "frus": {
    "frus-toc-e971439b.json": "a87d44ee23d2592f3c0d9e9d063c74d92f004e178b7421e1a471fbdc3c9cfba9"
  },
  "kanripo": {
    "kanripo-78171192.json": "2733316e434fb6121ce90782b118abed6a3e14f8645823a213dae1e8258937b5"
  },
  "kyoto": {
    "kyoto-toho-20261205.json": "d583994b81c85504d3ce9489805a6f2717ce20a0d769eb2307185f30e1414355"
  },
  "ncl": {
    "ncl-rubbings-20250318.json": "4aa214a0c952f8772ce88684cfeffbdf7d72a2ed53893026448efd39d88c0a5a"
  }
};
const catalogues={
  ...localOnly,
  jacar:{
    "jacar-mofa.json":"3c4149bbe4800f78f5b80dd60e91543a32d1caa9b137d58f755b52fdcaa1368c",
    "jacar-excerpts.json":"41c3c4f5737bbb56b90eb050c2b3c9171f6b6ce981cfa25305fade3dec0f6046"
  },
  naoj:{"naoj-rare-books-20261206.json":"e6ba8f1e6ff0971777840fce71e97b0993abb6a0cf6826bf12b74e9fa3eb6bcc"}
};
const [key,source,...rest]=process.argv.slice(2);
if(!Object.hasOwn(catalogues,key)||rest.length)throw Error("Usage: node scripts/install-catalogue.mjs <key> [local-json-directory]");
if(Object.hasOwn(localOnly,key) && !source)throw Error("Provide a directory with an authorized local JSON file for "+key);
const digest=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const stage=await mkdtemp(join(target,".catalogue-"));
const pending=[];
try{
  for(const [file,hash] of Object.entries(catalogues[key])){
    const dest=join(target,file);
    const original=await readFile(dest,"utf8");
    const current=JSON.parse(original);
    if(digest(current)===hash)continue;
    const blank=file==="jacar-mofa.json"?{rows:[],datasets:[]}:{rows:[]};
    if(digest(current)!==digest(blank))throw Error("Preserving unrecognized local file "+file);
    pending.push({file,hash,dest,original});
  }
  if(!source && pending.length){
    const args=key==="jacar"?["scripts/research/build-jacar-finding-aids.mts","--output",stage]:
      ["scripts/database-directory/refresh-naoj-rare-books.mts",join(stage,pending[0].file)];
    execFileSync(process.execPath,args,{cwd:root,stdio:"inherit"});
  }
  for(const {file,hash} of pending){
    const bytes=await readFile(join(source?resolve(source):stage,file));
    if(digest(JSON.parse(bytes))!==hash)throw Error("Unexpected catalogue version. Review upstream changes before updating "+file);
    if(source)await writeFile(join(stage,file),bytes,{flag:"wx"});
  }
  for(const {file,dest,original} of pending){
    if(await readFile(dest,"utf8")!==original)throw Error("Local file changed during installation "+file);
    await rename(join(stage,file),dest);
  }
  console.log(key+" ready. Rebuild and restart. Keep local datasets and derived bundles out of public releases.");
}finally{
  await rm(stage,{recursive:true,force:true});
}
