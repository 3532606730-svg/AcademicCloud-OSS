import { parseHTML } from "linkedom";
import { columbiaIssue,columbiaSite,linglongIndex,linglongKey,womagHome,womagIssue,womagKey,womagListPath,womagQuery,womagSite } from "../directory/womens-periodicals-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest,type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

function catalogue(key:string,name:string,english:string,origin:string,path:string,guidance:string):GlobalDatabaseCatalogEntry {
  return {key,nativeName:name,name:english,region:"chinese",domain:english,officialPortalUrl:key===womagKey?womagHome:origin+path,
    authModel:"free",authGuidance:guidance,provenanceTier:"academic_database",defaultFederated:false,wireFormat:"webpage_html",
    capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",originalAccess:"partial",pageLocator:"unsupported",citationVerification:"partial"},
    manifest:validateSourceManifest({version:1,label:english,baseUrl:origin,search:{method:"GET",path,params:{},pageSize:8,maxPages:1,pagination:{kind:"none"},auth:{kind:"none"}},
      results:{items:"/issues",fields:{id:"/id",title:"/issue"}},licence:{cache:"none",aiProcessing:"allowed",fulltext:"link"}})};
}
const columbiaTerms="Columbia University Libraries. Educational and research use. Check reproduction permission with the holding institution.";
const hdTerms="Heidelberg University, Chinese Women's Magazines. Original images have item-specific institutional credits. Catalogue facts only.";
export const columbiaLinglong=catalogue(linglongKey,"哥伦比亚大学 · 玲珑杂志","Columbia University Libraries · Ling long magazine",columbiaSite,linglongIndex,columbiaTerms+" Search issue number or year, including 253A and 253B.");
export const heidelbergWomag=catalogue(womagKey,"海德堡大学 · 清末民初女刊","Heidelberg Chinese Women's Magazines · issue catalogues",womagSite,"/frauenzeitschriften/public/magazine/issue.php",hdTerms+" Enter a journal title, year, and optional issue, for example 女子世界 1904 1 or 玲瓏 1936 253.");
const invalid=():never=>{throw new ResearchSourceRequestError("invalid_response");};
const clean=(s:string|null|undefined)=>(s??"").replace(/\s+/gu," ").trim();
function documentFor(body:Buffer) {
  if(body.length>1024*1024)return invalid();
  return parseHTML(new TextDecoder("utf8",{fatal:true}).decode(body)).document;
}
function issue(account:string,id:string,title:string,year:string,container:string,url:string,rights:string):SourceRecord {
  return {sourceAccountId:account,nativeId:id,title,date:year,container,url,creators:[],doi:null,snippet:null,originalConditions:{rights:[rights],viewing:["Consult the issue record for individual page availability."]}};
}
export function columbiaSearch(body:Buffer,query:string,limit:number,account:string){
  const doc=documentFor(body);
  if(!doc.title.includes("Columbia University Libraries") || !doc.title.includes("Ling long"))return invalid();
  const table=doc.querySelector('#content a[href$="/details/linglong_1931_001"]')?.closest("table");
  if(!table) return invalid();
  const headings=Array.from<{textContent:string|null}>(table.querySelector("tr")?.querySelectorAll("td a")??[]);
  if(headings.length!==7 || headings.some((h,i)=>clean(h.textContent)!==String(1931+i)))return invalid();
  const terms=query.normalize("NFKC").trim().toLowerCase().replace(/[年第期]/gu," ").split(/\s+/u).filter(Boolean);
  const records:SourceRecord[]=[],seen=new Set<string>();let total=0;
  for (const a of table.querySelectorAll('a[href*="/details/"]')) {
    const raw=a.getAttribute("href")??"",id=raw.split("/").at(-1)??"",url=columbiaIssue(id);
    const [,year,number]=id.split("_");
    const label=clean(a.textContent).toUpperCase(),ordinal=number?.replace(/^0+(?=\d)/u,"");
    if(!year||!number||label!==ordinal||!url||url!==raw||seen.has(id))return invalid();
    seen.add(id);
    const cells=Array.from(a.closest("tr")?.querySelectorAll("td")??[]);
    if(clean(headings[cells.indexOf(a.closest("td")!)-1]?.textContent)!==year)return invalid();
    const fields=[year,number.toLowerCase(),label.toLowerCase(),"玲瓏","玲珑","ling","long","linglong","issue",id];
    if(!terms.length || !terms.every(term=>fields.includes(term)||(term===String(Number.parseInt(number,10)))))continue;
    total++;
    if(records.length<limit) records.push(issue(account,id,"玲瓏 · "+label,year,"Vol. "+(Number(year)-1930),url,columbiaTerms));
  }
  return {records,total};
}
export function womagPath(query:string){
  const q=womagQuery(query);
  return q?womagListPath(q.journal.id,q.year):invalid();
}
export function womagSearch(body:Buffer,query:string,limit:number,account:string){
  const q=womagQuery(query);if(!q)return invalid();
  const doc=documentFor(body),path=womagListPath(q.journal.id,q.year);
  const crumb=doc.querySelector("span.last_point a");
  if(!crumb || clean(crumb.textContent)!==q.year || new URL(crumb.getAttribute("href")??"",womagSite+path).href!==womagSite+path) return invalid();
  const links=doc.querySelectorAll("td.edition a.link");
  if(!links.length) return invalid();
  const records:SourceRecord[]=[],seen=new Set<string>();let total=0;
  for (const a of links){
    const ref=new URL(a.getAttribute("href")??"",womagSite+path),n=ref.searchParams.get("issue_number")??"";
    const id=[q.journal.id,q.year,ref.searchParams.get("issue_id"),n].join(":"),url=womagIssue(id);
    if(!url || ref.href!==url || clean(a.textContent)!=="> "+n || seen.has(id))return invalid();
    seen.add(id);
    if(q.number!==null && Number(n)!==q.number)continue;
    total++;
    if(records.length<limit) records.push(issue(account,id,q.journal.title+" · "+n,q.year,"WoMag "+ref.searchParams.get("issue_id"),url,hdTerms));
  }
  return {records,total};
}
