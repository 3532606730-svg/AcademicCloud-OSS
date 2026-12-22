import { parseHTML } from "linkedom";
import { cuhkArchiveOrigin, cuhkArchiveRecord, cuhkFonds, cuhkResourcePath, type CuhkFondsKey } from "../directory/cuhk-archive-links.js";
import { validateSourceManifest, type SourceRecord } from "./manifest.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { ResearchSourceRequestError } from "./ports.js";

const access = "Public finding-aid metadata from The Chinese University of Hong Kong Library. Application required for original archival materials. Records containing restricted personal data are unavailable.";
const rights = "Publication requires written permission from the rights holder and the Librarian. Reproduction requests go to the Library.";
export const cuhkEntries:GlobalDatabaseCatalogEntry[] = (Object.keys(cuhkFonds) as CuhkFondsKey[]).map(key=>{
  const fonds=cuhkFonds[key], path=cuhkResourcePath(key);
  return { key, name: fonds.name, nativeName: fonds.native, region:"classical_chinese", domain:"Archival finding aid for "+fonds.name,
    officialPortalUrl:cuhkArchiveOrigin+path, authModel:"free", provenanceTier:"academic_database", defaultFederated:false, wireFormat:"webpage_html",
    authGuidance:access+" "+rights,
    capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",
      originalAccess:"unsupported",pageLocator:"unsupported",citationVerification:"partial"},
    manifest:validateSourceManifest({version:1,label:fonds.name,baseUrl:cuhkArchiveOrigin,
      search:{method:"GET",path:path+"/search",params:{},pageSize:8,maxPages:1,pagination:{kind:"none"},auth:{kind:"none"}},
      results:{items:"/archival_objects",fields:{id:"/id",title:"/title"}},licence:{cache:"none",fulltext:"none",aiProcessing:"allowed"}})};
});

function invalid():never { throw new ResearchSourceRequestError("invalid_response"); }
function compact(value:string) { return value.normalize("NFKC").replace(/\s+/gu," ").trim(); }

export function searchCuhkFindingAid(body:Buffer,key:CuhkFondsKey,query:string,limit:number,account:string) {
  const {document}=parseHTML(body.toString("utf8"));
  const fonds=cuhkFonds[key], parent=cuhkResourcePath(key);
  if(document.title.trim()!=="Search this Collection | CUHK Library Archival Collections") return invalid();
  const heading=Array.from<{textContent:string|null}>(document.querySelectorAll("h2")).map(h=>compact(h.textContent??"")).find(v=>v.startsWith("Showing Results:"));
  const range=heading?.match(/^Showing Results: 1 - ([1-9]\d*) of ([1-9]\d*)$/u);
  const rows=document.querySelectorAll(".recordrow");
  if(!range || range[1]!==range[2] || Number(range[2])!==rows.length || rows.length>25) return invalid();

  const records:SourceRecord[]=[], seen=new Set<string>();
  const terms=compact(query).toLowerCase().split(" ").filter(Boolean);
  let total=0;
  for(const row of rows) {
    const link=row.querySelector("h3 a.record-title");
    const path=link?.getAttribute("href")??"";
    const id=path.match(/^\/repositories\/5\/archival_objects\/([1-9]\d{0,9})$/u)?.[1];
    const title=compact(link?.textContent??"");
    const component=compact(row.querySelector(".identifier .component")?.textContent??"");
    const level=compact(row.querySelector(".record-type-badge.archival_object")?.textContent??"");
    const ancestry=Array.from<{getAttribute:(name:string)=>string|null}>(row.querySelectorAll(".result_context .ancestor a")).map(node=>node.getAttribute("href"));
    if(!id || seen.has(id) || path!==row.getAttribute("data-uri") || !title || title.length>1200 ||
       !component.startsWith(fonds.identifier) || component.length>240 || !ancestry.includes(parent) ||
       ancestry.some(href=>href?.includes("/resources/") && href!==parent)) return invalid();
    seen.add(id);
    if(!/^(?:Series|Sub-Series|File)(?:$|\s+—)/u.test(level)) continue;
    if(!terms.length || !terms.every(t=>[title,component,level,id].some(v=>v.toLowerCase().includes(t)))) continue;
    total++;
    if(records.length<limit) records.push({sourceAccountId:account,nativeId:id,title,creators:[],date:null,container:component+" · "+level,
      doi:null,url:cuhkArchiveRecord(id),snippet:null,originalConditions:{viewing:[access],rights:[rights]}});
  }
  return {records,total};
}
