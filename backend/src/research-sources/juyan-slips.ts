import { parseHTML } from "linkedom";
import { characterPrefix,juyanKey,juyanOrigin,juyanRecord,juyanSearchPath,juyanSite } from "../directory/juyan-slips-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest,type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

const rights="Institute of History and Philology, Academia Sinica. General catalogue metadata: CC0 unless individually marked. Transcriptions, related metadata and images have separate CC BY-NC-ND 3.0 TW conditions unless marked otherwise.";
export const juyanEntry:GlobalDatabaseCatalogEntry={
  key:juyanKey,name:"Academia Sinica · Han Wooden Slips Character Dictionary",nativeName:"史语所藏居延汉简 · 简牍字典",region:"classical_chinese",
  domain:"Juyan Han-period wooden slips held by the Institute of History and Philology",officialPortalUrl:juyanSite,provenanceTier:"academic_database",
  authModel:"free",authGuidance:rights,wireFormat:"webpage_html",defaultFederated:false,
  capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",originalAccess:"partial",pageLocator:"unsupported",citationVerification:"partial"},
  manifest:validateSourceManifest({version:1,label:"IHP Han Wooden Slips Character Dictionary",baseUrl:juyanOrigin,
    search:{method:"GET",path:"/woodslip/result.php",params:{search:"{query}"},auth:{kind:"none"},pageSize:8,maxPages:1,pagination:{kind:"none"}},
    results:{items:"/catalogue",fields:{id:"/id",title:"/shelfmark"}},licence:{cache:"none",aiProcessing:"allowed",fulltext:"link"}}),
};

const invalid=():never=>{throw new ResearchSourceRequestError("invalid_response");};
export const juyanRequest=(query:string)=>juyanSearchPath(query)??invalid();
const clean=(value:string|null|undefined)=>(value??"").replace(/\s+/gu," ").trim();
function numericShelfmark(term:string) {
  const match=/^(\d{1,3})\.(\d{1,3})$/u.exec(term);
  return match ? match[1]!.padStart(3,"0")+"."+match[2]!.padStart(3,"0") : term;
}

export function parseJuyan(body:Buffer,query:string,limit:number,account:string) {
  if(body.length>1024*1024) return invalid();
  const character=query.startsWith(characterPrefix),term=character?query.slice(characterPrefix.length):query;
  const {document}=parseHTML(new TextDecoder("utf-8",{fatal:true}).decode(body));
  const labels=Array.from<{textContent:string|null}>(document.querySelectorAll("main #result-status > span")).map(s=>clean(s.textContent));
  const count=/^([0-9]+)個符合的項目$/u.exec(labels[2]??"");
  if(labels[0]!== (character?"單字檢索":"簡牘檢索") || (labels[1]!=="查詢詞 : "+term && labels[1]!=="查詢詞 : "+numericShelfmark(term)) || !count) return invalid();
  const officialTotal=Number(count[1]),rows=document.querySelectorAll("main ul.item-list > li");
  if(!Number.isSafeInteger(officialTotal) || rows.length!==Math.min(10,officialTotal)) return invalid();
  const records:SourceRecord[]=[],ids=new Set<string>();
  for(const row of rows){
    const link=row.querySelector(".thumb a");
    if(!link) return invalid();
    const item=new URL(link.getAttribute("href")??"",juyanSite),id=item.searchParams.get("id1")??"",url=juyanRecord(id);
    if(!url || item.origin!==juyanOrigin || item.pathname!=="/woodslip/item.php" || item.username || item.password || item.hash ||
        item.searchParams.size!==(character?2:1) || (character && item.searchParams.get("searchWord")!==term)) return invalid();
    const slip=clean(row.querySelector(".info dd")?.firstChild?.textContent);
    if(!slip || slip.length>90 || clean(row.querySelector(".info dt")?.textContent)!=="簡號") return invalid();
    // Only the shelfmark, archaeological site and material facts leave this adapter. The same slip can match several glyph occurrences.
    const fields=new Map<string,string>();
    for(const field of row.querySelectorAll(".detail dl dt")) {
      const key=clean(field.textContent);
      if(["遺址","朝代","形制","材質"].includes(key)) fields.set(key,clean(field.nextElementSibling?.textContent));
    }
    if(!fields.size || [...fields.values()].some(v=>v.length>220)) return invalid();
    if(ids.has(id)) {if(!character) return invalid();continue;}
    ids.add(id);
    const details=[fields.get("遺址"),fields.get("形制"),fields.get("材質")].filter(Boolean).join(" · ");
    records.push({sourceAccountId:account,nativeId:id,title:"簡號 "+slip,creators:[],date:fields.get("朝代")||null,container:details||null,
      doi:null,url,snippet:null,originalConditions:{viewing:character?["字例数 / Character occurrences · "+officialTotal]:["Open the holding to inspect available image versions."],rights:[rights]}});
  }
  return {records:records.slice(0,Math.min(8,limit)),total:character && officialTotal>0 ? null : officialTotal};
}
