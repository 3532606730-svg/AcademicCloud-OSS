import { ResearchSourceRequestError } from "./ports.js";
import { tohoBooksKey, tohoLinks, tohoTrial } from "../directory/kyoto-toho-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceRecord } from "./manifest.js";

export const tohoBooks:GlobalDatabaseCatalogEntry = {
  key:tohoBooksKey,name:"Kyoto University Institute for Research in Humanities · Tōhō digital library",nativeName:"京都大学人文研 · 東方學デジタル圖書館",
  officialPortalUrl:tohoTrial+"/books",region:"classical_chinese",domain:"East Asian classical editions in the Institute's Tōhō collection, with National Kanseki union-catalogue references where supplied.",
  provenanceTier:"academic_database",authModel:"free",defaultFederated:false,wireFormat:"local_snapshot",
  authGuidance: "Requires a separate local index. 京都大学人文科学研究所 · 東方学IIIF図書館, CC BY 4.0. The 714 catalogue records are searchable offline. 164 explicitly identify a National Kanseki catalogue record. The IIIF service is provisional. Use the legacy catalogue address for scholarly citation.",
  capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",originalAccess:"partial",pageLocator:"unsupported",citationVerification:"partial"},
  manifest:validateSourceManifest({version:1,label:"Kyoto Institute for Research in Humanities · Tōhō books",baseUrl:tohoTrial,
    search:{method:"GET",path:"/books",params:{},auth:{kind:"none"},pageSize:20,maxPages:1,pagination:{kind:"none"}},
    results:{items:"/rows",fields:{id:"/id",title:"/title"}},licence:{cache:"none",fulltext:"link",aiProcessing:"allowed"}}),
};
const normalize=(s:string)=>s.normalize("NFKC").trim().toLowerCase();

export async function searchTohoBooks(query:string,limit:number,account:string) {
  const {default:catalogue}: {default:{rows:({id:string;title:string;authors:string[];category:string;era:string|null;imprint:string|null;volumes:string|null;parts:string[];available:boolean;union:string|null})[]}} =await import("./data/kyoto-toho-20261205.json",{with:{type:"json"}});
  if (!catalogue.rows.length) throw new ResearchSourceRequestError("unavailable");
  const union=query.startsWith("holding:kyoto-kanseki ");
  const terms=normalize(union?query.slice("holding:kyoto-kanseki ".length):query).split(/\s+/u).filter(Boolean);
  const records:SourceRecord[]=[];
  let total=0;
  if(!terms.length)return {records,total};
  for(const book of catalogue.rows) {
    if(union && !book.union)continue;
    const fields=[book.id,book.title,...book.authors,book.category,book.era,book.imprint,book.union,...book.parts].filter((v):v is string=>!!v).map(normalize);
    if(!terms.every(t=>fields.some(v=>v.includes(t)))) continue;
    total++;
    if(records.length>=limit) continue;
    const links=tohoLinks(book.id)!;
    const parts=book.parts.length<=8?book.parts.join("、"):null;
    const imprint=[book.category,book.imprint,book.volumes,parts,book.union && "全國漢籍 "+book.union].filter(Boolean).join(" · ");
    records.push({sourceAccountId:account,nativeId:union?book.id+":"+book.union:book.id,title:book.title,creators:book.authors,date:book.era,
      container:imprint||null,doi:null,snippet:null,url:links.viewer,originalConditions:{rights:["東方学IIIF図書館（京都大学人文科学研究所）CC BY 4.0"],
        viewing:[book.available?"Images listed in the provisional Tōhō IIIF service.":"Image viewing is unavailable for this catalogue record."],
        ...(book.available?{iiifManifestUrl:links.manifest}:{})}});
  }
  return {records,total};
}
