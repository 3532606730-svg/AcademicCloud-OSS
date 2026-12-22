import { ResearchSourceRequestError } from "./ports.js";
import { bnfPelliotDataset, bnfPelliotKey, pelliotImage, pelliotRecord } from "../directory/bnf-pelliot-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceRecord } from "./manifest.js";

export const bnfPelliot:GlobalDatabaseCatalogEntry = {
  key:bnfPelliotKey, name:"Bibliothèque nationale de France · Pelliot chinois, Dunhuang manuscripts",
  nativeName:"法国国家图书馆 · 敦煌伯希和汉文写本",officialPortalUrl:"https://www.bnf.fr/fr/manuscrits-du-monde-asie-oceanie",
  region:"classical_chinese",domain:"Individual EAD finding aids for Dunhuang manuscripts from the numbered Pelliot chinois collection.",
  provenanceTier:"academic_database",authModel:"free",defaultFederated:false,wireFormat:"local_snapshot",
  authGuidance: "Requires a separate local index. Offline catalogue from Bibliothèque nationale de France, August 2026, Licence ouverte de l’État. Search the shelfmark or catalogue titles of individual manuscripts. Gallica applies its own conditions to page images.",
  capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",originalAccess:"partial",pageLocator:"unsupported",citationVerification:"partial"},
  manifest:validateSourceManifest({version:1,label:"BnF · Pelliot chinois (EAD)",baseUrl:"https://api.bnf.fr",
    search:{method:"GET",path:new URL(bnfPelliotDataset).pathname,params:{},auth:{kind:"none"},pageSize:20,maxPages:1,pagination:{kind:"none"}},
    results:{items:"/rows",fields:{id:"/ark",title:"/shelf"}},licence:{cache:"none",fulltext:"link",aiProcessing:"allowed"}}),
};

const normalize=(value:string)=>value.normalize("NFKC").toLowerCase()
  .replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu,"").trim();

export async function searchBnfPelliot(query:string,limit:number,account:string) {
  const {default:data}: {default:{rows:({ark:string;shelf:string;titles:string[];dates:string[];dimensions:string;images:string[]})[]}} =await import("./data/bnf-pelliot-20260801.json",{with:{type:"json"}});
  if (!data.rows.length) throw new ResearchSourceRequestError("unavailable");
  const terms=normalize(query).split(/\s+/u).filter(Boolean);
  const records:SourceRecord[]=[];
  let total=0;
  if (!terms.length) return {total,records};
  for (const item of data.rows) {
    const short=item.shelf.replace(/^Pelliot chinois /iu,"P.");
    const fields=[item.ark,item.shelf,short,...item.titles,...item.dates].map(normalize);
    if (!terms.every(term=>fields.some(field=>field.includes(term)))) continue;
    total++;
    if (records.length>=limit) continue;
    const matched=item.titles.filter(title=>terms.some(term=>normalize(title).includes(term)));
    const titles=[...new Set([...matched,...item.titles])].slice(0,3);
    const files=item.images.flatMap(ark=>{
      const url=pelliotImage(ark);
      return url ? [{label:"BnF · Gallica",url}] : [];
    });
    records.push({nativeId:item.ark,sourceAccountId:account,title:[short,...titles].join(" — "),creators:[],date:item.dates.join(" · ") || null,
      container:[item.shelf,item.dimensions].filter(Boolean).join(" · "),doi:null,snippet:null,url:pelliotRecord(item.ark),
      originalConditions:{viewing:files.length?["BnF finding aid links a digitization made from the original."]:[],rights:["BnF catalogue · Licence ouverte de l’État. Image reuse is subject to the library’s terms."],files}});
  }
  return {total,records};
}
