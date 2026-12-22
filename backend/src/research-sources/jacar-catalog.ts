import type {MofaCatalogue,ExhibitCatalogue} from "./data/optional.js";
import {ResearchSourceRequestError} from "./ports.js";
import {isDeepStrictEqual} from "node:util";
import {jacarExcerptUrl,jacarHolding,jacarKey,jacarRecord,jacarSeriesUrl} from "../directory/jacar-links.js";
import type {GlobalDatabaseCatalogEntry} from "./global-catalog.js";
import {validateSourceManifest,type SourceManifestV1,type SourceRecord} from "./manifest.js";

export const jacarCatalog:GlobalDatabaseCatalogEntry={
  key:jacarKey,name:"Japan Center for Asian Historical Records — published finding aids",nativeName:"日本亚洲历史资料中心 · 公开史料清册",
  officialPortalUrl:"https://www.jacar.go.jp",region:"classical_chinese",domain:"Archival descriptions in the Foreign Ministry’s two published JACAR lists and the JACAR Akiyama Yoshifuru exhibition. Search reference codes, Japanese titles, classification numbers and date ranges.",
  provenanceTier:"academic_database",authModel:"free",defaultFederated:false,wireFormat:"local_snapshot",
  authGuidance:"Ministry of Foreign Affairs of Japan (two postwar lists) and JACAR (exhibition citations). Offline lookup requires the optional jacar dataset. If unavailable, run node scripts/install-catalogue.mjs jacar and rebuild. Consult the holding institution for image reuse and the original reference.",
  capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",originalAccess:"partial",pageLocator:"partial",citationVerification:"partial"},
  manifest:validateSourceManifest({version:1,label:"JACAR public finding aids (Foreign Ministry lists and archive exhibition)",baseUrl:"https://www.mofa.go.jp",
    search:{method:"GET",path:new URL(jacarSeriesUrl).pathname,params:{},pageSize:20,maxPages:1,pagination:{kind:"none"},auth:{kind:"none"}},
    results:{items:"/rows",fields:{id:"/id",title:"/title"}},licence:{cache:"none",fulltext:"link",aiProcessing:"allowed"}}),
};
export function isJacarManifest(manifest:SourceManifestV1) {
  return manifest.baseUrl===jacarCatalog.manifest.baseUrl && isDeepStrictEqual(manifest,jacarCatalog.manifest);
}

const normalize=(s:string)=>s.normalize("NFKC").toLowerCase().trim();
export async function searchJacarCatalog(query:string,limit:number,account:string) {
  const onlyMinistry=query.startsWith("holding:mofa ");
  const terms=normalize(onlyMinistry ? query.slice("holding:mofa ".length) : query).split(/\s+/u).filter(Boolean);
  const records:SourceRecord[]=[];
  let total=0;
  if(!terms.length)return {total,records};
  function add(id:string,title:string,description:string,date:string|null,files?:{label:string;url:string}[]) {
    const holding=jacarHolding(id),url=jacarRecord(id);
    if(!holding||!url)throw Error("Unknown JACAR record identity");
    const container=[holding,id,description].filter(Boolean).join(" · ");
    const searchable=normalize([title,container,date].join(" "));
    if(!terms.every(t=>searchable.includes(t)))return;
    total++;
    if(records.length>=limit)return;
    records.push({nativeId:id,sourceAccountId:account,title,creators:[],container,date,doi:null,url,snippet:null,
      originalConditions:{viewing:[holding],rights:["JACAR · "+holding+"。影像利用条件由所藏馆逐件说明。"],...(files?.length && {files,fileCount:files.length})}});
  }
  const {default:books}:{default:MofaCatalogue}=await import("./data/jacar-mofa.json",{with:{type:"json"}});
  if(!books.rows.length)throw new ResearchSourceRequestError("unavailable");
  for(const row of books.rows){
    const series=row.series==="treaties" ? "戦後条約書" : "戦後外交記録";
    const range=[...new Set([row.start,row.end].filter(Boolean))].join(" – ");
    add(row.id,row.title,[series,row.shelf].filter(Boolean).join(" · "),range||null);
  }
  if(!onlyMinistry){
    const {default:exhibit}:{default:ExhibitCatalogue}=await import("./data/jacar-excerpts.json",{with:{type:"json"}});
    if(!exhibit.rows.length)throw new ResearchSourceRequestError("unavailable");
    for(const item of exhibit.rows) {
      const files=item.pages.map(page=>({label:"第 "+page.number+" 幅",url:jacarExcerptUrl(page.file)!}));
      add(item.id,item.title,"アジ歴トピックス · 秋山好古",null,files);
    }
  }
  return {total,records};
}
