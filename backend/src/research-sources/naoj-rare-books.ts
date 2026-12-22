import type {NaojCatalogue} from "./data/optional.js";
import { kokusho,naojCopy,naojKey,naojList,naojPortal,naojSelection } from "../directory/naoj-rare-books-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest,type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";
import dataset from "./data/naoj-rare-books-20261206.json" with {type:"json"};

export const naojEntry:GlobalDatabaseCatalogEntry={
  key:naojKey,name:"National Astronomical Observatory of Japan · digitized rare books",nativeName:"日本国立天文台 · 珍贵古籍",
  region:"classical_chinese",domain:"The Observatory Library's digitized rare books contributed to NIJL, including Chinese and Japanese calendar manuscripts and editions.",
  officialPortalUrl:naojPortal,authModel:"free",provenanceTier:"academic_database",defaultFederated:false,wireFormat:"local_snapshot",
  authGuidance:"Offline lookup requires the optional naoj dataset. If unavailable, run node scripts/install-catalogue.mjs naoj and rebuild. Select a digital page with page:BID/1 to verify the edition and opening. Consult the observatory about publication of its images.",
  capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",originalAccess:"partial",pageLocator:"partial",citationVerification:"partial"},
  manifest:validateSourceManifest({version:1,label:"NAOJ rare books in the NIJL Union Catalogue",baseUrl:kokusho,
    search:{method:"GET",path:naojList,params:{},pageSize:12,maxPages:1,pagination:{kind:"none"},auth:{kind:"none"}},
    results:{items:"/rows",fields:{id:"/id",title:"/title"}},licence:{cache:"none",fulltext:"link",aiProcessing:"allowed"}})
};
const catalogue:NaojCatalogue=dataset;
type Row=NaojCatalogue["rows"][number];
const holdings=new Map(catalogue.rows.map(row=>[row.id,row]));
const invalid=():never=>{throw new ResearchSourceRequestError("invalid_response");};
function sourceRecord(row:Row,account:string):SourceRecord{
  const copy=naojCopy(row.id)!;
  return {sourceAccountId:account,nativeId:row.id,title:row.title,creators:[],date:null,container:[row.holder,row.digital].filter(Boolean).join(" · "),
    doi:null,snippet:null,url:copy.record,originalConditions:{viewing:["National Astronomical Observatory of Japan Library, NIJL Union Catalogue."],
      rights:["Publishing the Observatory’s images requires its prior permission."],iiifManifestUrl:copy.manifest}};
}
const normalize=(s:string)=>s.normalize("NFKC").toLowerCase();
export async function searchNaoj(query:string,limit:number,account:string){
  if(!holdings.size)throw new ResearchSourceRequestError("unavailable");
  const terms=normalize(query).trim().split(/\s+/u).filter(Boolean),records:SourceRecord[]=[];let total=0;
  for(const row of holdings.values()){
    const fields=[row.title,row.kana,row.id,row.holder,row.digital].map(normalize);
    if(!terms.length||!terms.every(term=>fields.some(field=>field.includes(term))))continue;
    total++;if(records.length<limit)records.push(sourceRecord(row,account));
  }
  return {records,total};
}
function naojPagePath(query:string) {
  if(!holdings.size)throw new ResearchSourceRequestError("unavailable");
  const id=naojSelection.exec(query)?.[1];
  return id && holdings.has(id)?"/biblio/"+id+"/manifest":invalid();
}
function naojPage(body:Buffer,query:string,_limit:number,account:string){
  if(!holdings.size)throw new ResearchSourceRequestError("unavailable");
  const m=naojSelection.exec(query),row=m&&holdings.get(m[1]!);
  if(!row)return invalid();
  const copy=naojCopy(row.id)!,number=Number(m![2]);
  let data;try{data=JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(body));}catch{return invalid();}
  // Some catalogue titles omit a parenthesized series or edition named in the manifest.
  const label=typeof data?.label==="string"?normalize(data.label):"",title=normalize(row.title);
  const matchesTitle=label===title || (label.startsWith(title+"(") && label.endsWith(")"));
  if(data?.["@type"]!=="sc:Manifest"||data["@id"]!==copy.manifest||!matchesTitle||
    typeof data.attribution!=="string"||!data.attribution.includes("国立天文台図書室")||!data.attribution.includes("国文学研究資料館")||!Array.isArray(data.metadata))return invalid();
  const field=(label:string)=>data.metadata.find((v:{label?:string})=>v?.label===label)?.value;
  const doi=field("DOI");if(doi!==undefined && doi!=="10.20730/"+row.id)return invalid();
  const canvases=data.sequences?.[0]?.canvases;if(!Array.isArray(canvases)||!canvases.length)return invalid();
  if(number>canvases.length)return {records:[],total:0};
  const canvas=canvases[number-1],paint=canvas?.images?.[0],resource=paint?.resource,service=resource?.service?.["@id"];
  const canvasId=copy.record+"/canvas/"+number;
  const imageBook="NAOJ-"+row.digital.slice("DIGNAOJ".length,"DIGNAOJ".length+5);
  if(canvas?.["@id"]!==canvasId||canvas["@type"]!=="sc:Canvas"||paint?.on!==canvasId||paint?.motivation!=="sc:painting"||resource?.format!=="image/jpeg"||
    typeof service!=="string"||resource["dc:identifier"]!==imageBook||!service.startsWith(kokusho+"/api/iiif/"+row.id+"/v4/NAOJ/"+imageBook+"/"+imageBook+"-")||resource["@id"]!==service+"/full/full/0/default.jpg")return invalid();
  const record=sourceRecord(row,account);record.title=data.label;record.doi=doi??null;record.date=typeof field("Date")==="string"?field("Date"):null;
  record.originalConditions={viewing:[data.attribution],rights:[...(data.license===kokusho+"/page/usage.html"?[data.license]:[]),"Publishing the images requires prior permission from the National Astronomical Observatory of Japan."],
    iiifManifestUrl:copy.manifest,iiifPage:{number,count:canvases.length,label:String(canvas.label??number),imageUrl:null},
    files:[{label:"NIJL page viewer",url:copy.record+"/"+number}]};
  return {records:[record],total:1};
}
export const naojPageList={namespace:"naoj-nijl",path:naojPagePath,
  transport:()=>({baseUrl:kokusho,responseFormat:"json" as const}),search:naojPage};
