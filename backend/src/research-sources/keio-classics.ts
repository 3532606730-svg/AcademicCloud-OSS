import { keioCollectionPath,keioCopy,keioHub,keioKey,keioLibrary } from "../directory/keio-classics-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest,type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

export const keioEntry:GlobalDatabaseCatalogEntry={
  key:keioKey,nativeName:"庆应义塾大学 · 汉籍馆藏",name:"Keio University Libraries · Chinese Classics Collection",
  region:"classical_chinese",domain:"The Chinese Classics Collection dataset published by the Mita Media Center via Keio Object Hub",
  officialPortalUrl:keioLibrary+"/en/kanseki",authModel:"free",authGuidance:"Search the named Object Hub collection 18 export by title, author, edition or call number. Volumes have separate identifiers. Visit the library viewer for the original and its usage conditions.",
  provenanceTier:"academic_database",defaultFederated:false,wireFormat:"json",
  capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",originalAccess:"partial",pageLocator:"unsupported",citationVerification:"partial"},
  manifest:validateSourceManifest({version:1,label:"Keio Chinese Classics Collection",baseUrl:keioHub,search:{method:"GET",path:"/en/koh_dl/dataset",params:{id:"18",langcode:"en",type:"json"},pageSize:8,maxPages:1,pagination:{kind:"none"},auth:{kind:"none"}},
    results:{items:"/objects",fields:{id:"/object_id",title:"/title"}},licence:{cache:"none",aiProcessing:"allowed",fulltext:"link"}})
};
const invalid=():never=>{throw new ResearchSourceRequestError("invalid_response");};
const clean=(v:unknown)=>typeof v==="string"?v.replace(/\s+/gu," ").trim():"";
export function searchKeio(body:Buffer,query:string,limit:number,account:string){
  let items:unknown;try{items=JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(body));}catch{return invalid();}
  if(!Array.isArray(items)||!items.length||items.length>1000)return invalid();
  const terms=query.normalize("NFKC").toLowerCase().trim().split(/\s+/u).filter(Boolean),records:SourceRecord[]=[],seen=new Set<string>();
  let total=0;
  for(const row of items){
    if(!row || !Array.isArray(row.collection_id) || !row.collection_id.includes("18") || !Array.isArray(row.collection_name) ||
       !row.collection_name.includes("Chinese Classics Collection") || !Number.isSafeInteger(row.object_id))return invalid();
    const canonical=(v:unknown)=>clean(v).replace(/^http:\/\//u,"https://");
    const url=canonical(row.belong_url),code=url.split("/").at(-1)??"",id="keio:"+row.object_id+":"+code,copy=keioCopy(id);
    const title=clean(row.title),agent=clean(row.object_creator);
    if(!copy || !title || canonical(row.koh_url)!==copy.hub || url!==copy.record || (row.manifest_21&&row.manifest_21!==copy.manifest) || seen.has(String(row.object_id)))return invalid();
    seen.add(String(row.object_id));
    const edition=Array.isArray(row.object_create_era)?row.object_create_era.map(clean).filter(Boolean).join(" · "):"";
    const fields=[title,clean(row.title_original),clean(row.title_yomi),agent,edition,String(row.object_id),code].map(x=>x.normalize("NFKC").toLowerCase());
    if(!terms.length || !terms.every(term=>fields.some(field=>field.includes(term))))continue;
    total++;
    if(records.length<limit)records.push({sourceAccountId:account,nativeId:id,title,date:edition||null,creators:agent?[agent]:[],container:code.toUpperCase(),doi:null,snippet:null,url:copy.record,
      originalConditions:{viewing:["Keio University Libraries, Mita Media Center."],rights:["See the library’s 2026 image terms and the individual record."],...(row.manifest_21?{iiifManifestUrl:copy.manifest}:{})}});
  }
  return {records,total};
}
export const keioList={namespace:"keio-chinese-classics",path:()=>keioCollectionPath,transport:()=>({baseUrl:keioHub,responseFormat:"json" as const}),search:searchKeio};
