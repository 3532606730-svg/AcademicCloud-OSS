import { parseHTML } from "linkedom";
import { macauCollections,macauOrigin,macauRecord,type MacauKey } from "../directory/macau-digital-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest,type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

const rights="University of Macau Library. Public catalogue metadata. Consult each holding's terms for images, transcription and reproduction.";
export const macauEntries:GlobalDatabaseCatalogEntry[]=(Object.keys(macauCollections) as MacauKey[]).map(key=>{
  const c=macauCollections[key];
  return {key,name:"University of Macau Library · "+c.name,nativeName:"澳门大学伍宜孙图书馆 · "+c.title,region:"classical_chinese",
    domain:c.name,officialPortalUrl:macauOrigin+c.home,provenanceTier:"academic_database",authModel:"free",authGuidance:rights,
    wireFormat:"webpage_html",defaultFederated:false,
    capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",originalAccess:"partial",pageLocator:"unsupported",citationVerification:"partial"},
    manifest:validateSourceManifest({version:1,label:c.name,baseUrl:macauOrigin,
      search:{method:"GET",path:c.path,params:{q:"{query}",...(c.type?{from:c.home,type:c.type}:{})},auth:{kind:"none"},pageSize:8,maxPages:1,pagination:{kind:"none"}},
      results:{items:"/catalogue",fields:{id:"/id",title:"/title"}},licence:{cache:"none",fulltext:"link",aiProcessing:"allowed"}})};
});

const invalid=():never=>{throw new ResearchSourceRequestError("invalid_response");};
type Label = {textContent:string|null};
const clean=(s:string|null|undefined)=>(s??"").replace(/\s+/gu," ").trim();
export function searchMacau(body:Buffer,key:MacauKey,query:string,limit:number,account:string) {
  if(body.length>1024*1024) return invalid();
  const document=parseHTML(new TextDecoder("utf-8",{fatal:true}).decode(body)).document;
  const c=macauCollections[key],form=document.querySelector('form[action="'+macauOrigin+c.path+'"]');
  if(!form || clean(document.querySelector("h4.card-title")?.textContent)!==(c.type?c.title+" - Search":c.title)) return invalid();
  const records:SourceRecord[]=[],seen=new Set<string>();
  function add(link:string|null,title:string,creators:string[],date:string|null,container:string|null) {
    if(!link || !title || title.length>1200) return invalid();
    const url=new URL(link,macauOrigin), id=url.pathname.slice(c.records.length);
    if(url.origin!==macauOrigin || url.username || url.password || url.hash || macauRecord(key,id)!==url.origin+url.pathname || seen.has(id)) return invalid();
    seen.add(id);
    records.push({sourceAccountId:account,nativeId:id,title,creators,date,container,doi:null,url:macauRecord(key,id),snippet:null,
      originalConditions:{viewing:["Check the University of Macau holding for original access."],rights:[rights]}});
  }
  let total:number|null=null;
  if(c.type) {
    const heading=document.querySelector("h5.card-body"),phrase=clean(heading?.querySelector("span")?.textContent);
    const count=clean(heading?.textContent).match(/^Showing ([0-9,]+) results for /u);
    if(phrase!=='"'+clean(query)+'"' || !count) return invalid();
    total=Number(count[1]!.replaceAll(",",""));if(!Number.isSafeInteger(total)) return invalid();
    for(const node of document.querySelectorAll("a.card-body")) {
      if(clean(node.querySelector(".badge")?.textContent)!==c.title) return invalid();
      const fields=Array.from<Label>(node.querySelectorAll("p.search-result > span")).map(e=>clean(e.textContent));
      add(node.getAttribute("href"),clean(node.querySelector("h5")?.textContent),fields[0]?[fields[0]]:[],fields[1]||null,fields[2]||null);
    }
    if(records.length!==Math.min(total,10)) return invalid();
  } else {
    if(form.querySelector('input[name="q"]')?.getAttribute("value")!==query) return invalid();
    for(const link of document.querySelectorAll("span.font-weight-bolder > a")) {
      const card=link.parentElement?.parentElement;
      if(!card) return invalid();
      const fields=new Map<string,Label & {children:ArrayLike<Label>}>();
      for(const line of card.querySelectorAll("span.row")){
        const value=line.querySelector(".col-8");
        if(value) fields.set(clean(line.querySelector(".col-4")?.textContent),value);
      }
      const creators=Array.from(fields.get("Author:")?.children??[]).map(e=>clean(e.textContent)).filter(Boolean);
      const imprint=clean(fields.get("Publication Info:")?.textContent);
      const callNumber=clean(fields.get("Call No:")?.textContent);
      add(link.getAttribute("href"),clean(link.textContent),creators,null,[imprint,callNumber].filter(Boolean).join(" · ")||null);
    }
    if(!records.length && clean(document.querySelector(".panel-body")?.textContent)!=="沒有找到關鍵字為'"+query+"'的資料") return invalid();
    // This layout does not publish a hit count. Report only a verified empty result or an unknown total.
    if(!records.length) total=0;
  }
  return {records:records.slice(0,Math.min(limit,8)),total};
}
