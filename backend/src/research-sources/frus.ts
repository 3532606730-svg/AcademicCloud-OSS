import { ResearchSourceRequestError } from "./ports.js";
import { frusKey, frusOrigin, frusRepository, frusSection } from "../directory/frus-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest,type SourceRecord } from "./manifest.js";

export const frusEntry: GlobalDatabaseCatalogEntry = {
  key: frusKey, name:"Foreign Relations of the United States", nativeName:"美国国务院 · 美国对外关系文件集（FRUS）",
  domain:"Published FRUS volume tables of contents, editorial subject headings and document ranges",region:"global",
  officialPortalUrl:frusOrigin+"/historicaldocuments/about-frus",authModel:"free",wireFormat:"local_snapshot",provenanceTier:"academic_database",defaultFederated:false,
  authGuidance: "Requires a separate local index. Search the Office of the Historian's published English section headings or a volume/section ID. The edition has 23,616 entries in 554 nonempty tables of contents. Open a section for its documents and the department's editorial apparatus.",
  capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",originalAccess:"partial",pageLocator:"unsupported",citationVerification:"partial"},
  manifest:validateSourceManifest({version:1,label:"Foreign Relations of the United States · subject catalog",baseUrl:frusOrigin,
    search:{method:"GET",path:"/historicaldocuments",params:{},pageSize:8,maxPages:1,pagination:{kind:"none"},auth:{kind:"none"}},
    results:{items:"/sections",fields:{id:"/id",title:"/heading"}},licence:{cache:"none",aiProcessing:"allowed",fulltext:"link"}})
};
type Row=[volume:string,section:string,heading:string,documents:number,first:string,last:string];
const normalize=(s:string)=>s.normalize("NFKC").toLowerCase().trim();
export async function searchFrus(query:string,limit:number,account:string) {
  const {default:catalogue}: {default:{rows:((string|number)[])[]}} =await import("./data/frus-toc-e971439b.json",{with:{type:"json"}});
  if (!catalogue.rows.length) throw new ResearchSourceRequestError("unavailable");
  const normalized=normalize(query),terms=normalized.split(/\s+/u);
  const records:SourceRecord[]=[];let count=0;
  if (!normalized) return {records,total:0};
  for (const [volume,section,heading,documents,first,last] of catalogue.rows as Row[]) {
    const id=volume+"/"+section,fields=normalize(id+" "+heading);
    if (normalized.includes("/") ? normalize(id)!==normalized : !terms.every(term=>fields.includes(term))) continue;
    count++;if(records.length>=limit)continue;
    const files=Array.from(new Set([first,last].filter(Boolean))).map(doc=>({label:volume+"/"+doc,url:frusSection(volume+"/"+doc)!}));
    const viewing=["Section in the official volume table of contents."];
    if(documents)viewing.push("Documents listed under this heading · "+documents);
    records.push({sourceAccountId:account,nativeId:id,title:heading,creators:[],date:null,container:volume,doi:null,snippet:null,
      url:frusSection(id),originalConditions:{viewing,rights:["Office of the Historian, U.S. Department of State · public-domain edition · "+frusRepository],files}});
  }
  return {records,total:count};
}
