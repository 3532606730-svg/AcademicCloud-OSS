import { list,display,parseMarcXml,values,vernacular,type MarcRecord } from "./marcxml.js";
import { bavariaMember } from "./bavaria-east-asia-members.js";
import { bavariaApi,bavariaId,bavariaImage,bavariaItem,bavariaKey,bavariaManifest,bavariaPortal,bavariaSelection,bavariaSru,bavariaSruPath,bavariaTitlePath } from "../directory/bavarian-east-asia-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest,type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

export const bavariaEntry:GlobalDatabaseCatalogEntry={
  key:bavariaKey,nativeName:"巴伐利亚州立图书馆 · 东亚数字馆藏",name:"Bavarian State Library · East Asia Digital Collections",
  region:"chinese",domain:"East Asian manuscripts, early printed books and maps in the BSB East Asia digital catalogue",
  officialPortalUrl:bavariaPortal,authModel:"free",authGuidance:"Search the first 40 BSB title records for digital copies on the published East Asia membership list, or enter an exact BSB digital identifier. A multi-volume parent without an identified digital copy is excluded. To check a digital page use image:bsbNNNNNNNN/1. Rights apply per copy.",
  provenanceTier:"academic_database",defaultFederated:false,wireFormat:"feed_xml",
  capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",originalAccess:"partial",pageLocator:"partial",citationVerification:"partial"},
  manifest:validateSourceManifest({version:1,label:"BSB East Asia Digital Collections",baseUrl:bavariaSru,search:{method:"GET",path:bavariaSruPath,params:{},pageSize:8,maxPages:1,pagination:{kind:"none"},auth:{kind:"none"}},
    results:{items:"/results",fields:{id:"/id",title:"/title"}},licence:{cache:"none",aiProcessing:"allowed",fulltext:"link"}})
};
const invalid=():never=>{throw new ResearchSourceRequestError("invalid_response");};
const clean=(text:string|null|undefined)=>(text??"").replace(/\s+/gu," ").trim();
function recordFor(id:string,title:string,account:string):SourceRecord {
  return {sourceAccountId:account,nativeId:id,title,creators:[],doi:null,date:null,container:null,url:bavariaItem(id),snippet:null,
    originalConditions:{rights:[],viewing:["Consult this copy's catalogue and rights statement."],iiifManifestUrl:bavariaManifest(id)!}};
}
function selectedId(query:string) { return bavariaSelection.exec(query)?.[1] ?? (bavariaId.test(query)?query:null); }
export function bavariaTransport(query:string) {
  return selectedId(query)?{baseUrl:bavariaApi,responseFormat:"json" as const}:{baseUrl:bavariaSru,responseFormat:"feed_xml" as const};
}
export function bavariaRequest(query:string) {
  const id=selectedId(query);
  if(!id) return bavariaTitlePath(query);
  if(!bavariaMember(id)) return invalid();
  return new URL(bavariaManifest(id)!).pathname;
}
type SruRow={recordSchema?:string;recordIdentifier?:string;recordData?:{record?:MarcRecord}};
export function bavariaSearch(body:Buffer,query:string,limit:number,account:string) {
  const selected=selectedId(query);
  if(selected){
    if(!bavariaMember(selected)) return invalid();
    const page=bavariaSelection.exec(query)?.[2];
    return bavariaPage(body,recordFor(selected,selected,account),page?Number(page):null);
  }
  const result=parseMarcXml(body).searchRetrieveResponse;
  if(result?.["@_xmlns"]!=="http://www.loc.gov/zing/srw/" || result.version!=="1.2" || result.diagnostics || !/^\d{1,12}$/u.test(result.numberOfRecords??""))return invalid();
  const rows=list<SruRow>(result.records?.record),all=Number(result.numberOfRecords);
  if(rows.length>40 || rows.length>all || (all>0&&!rows.length))return invalid();
  const records:SourceRecord[]=[],seen=new Set<string>();
  for(const row of rows){
    const marc=row.recordData?.record;
    if(!marc || marc["@_xmlns"]!=="http://www.loc.gov/MARC21/slim" || row.recordSchema!=="marcxml" || !row.recordIdentifier ||
      !list(marc.controlfield).some(v=>v["@_tag"]==="001"&&v["#text"]===row.recordIdentifier))return invalid();
    const fields=list(marc.datafield),main=vernacular(fields,"245")[0],title=["a","b","n","p"].flatMap(c=>values(main,c)).map(display).filter(Boolean).join(" ");
    const ids=fields.filter(v=>v["@_tag"]==="856").flatMap(v=>values(v,"u")).flatMap(url=>{
      const id=/^https?:\/\/mdz-nbn-resolving\.de\/urn:nbn:de:bvb:12-(bsb\d{8})-\d+$/u.exec(url)?.[1];
      return id && bavariaMember(id)?[id]:[];
    });
    const imprint=vernacular(fields,"264")[0]??vernacular(fields,"260")[0];
    for(const id of ids){
      if(seen.has(id))continue; seen.add(id);
      if(!title)return invalid();
      if(records.length>=limit)continue;
      const record=recordFor(id,title,account);
      record.date=display(values(imprint,"c")[0]);
      record.container=["a","b"].flatMap(c=>values(imprint,c)).map(display).filter(Boolean).join(" · ")||null;
      record.creators=vernacular(fields,"100").flatMap(v=>values(v,"a")).map(v=>display(v)??v);
      records.push(record);
    }
  }
  return {records,total:rows.length===all?seen.size:null};
}
type ObjectMap=Record<string,unknown>;
const obj=(x:unknown):ObjectMap=>x!==null&&typeof x==="object"&&!Array.isArray(x)?x as ObjectMap:{};
const array=(x:unknown):unknown[]=>Array.isArray(x)?x:[];
function english(x:unknown):string[] {
  if(typeof x==="string") return [clean(x)];
  return array(x).flatMap(v=>obj(v)["@language"]==="en"&&typeof obj(v)["@value"]==="string"?[clean(obj(v)["@value"] as string)]:[]);
}
export function bavariaPage(body:Buffer,record:SourceRecord,page:number|null) {
  const id=record.nativeId,manifest=bavariaManifest(id);
  let data:ObjectMap;
  try{data=obj(JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(body)));}catch{return invalid();}
  if(!bavariaId.test(id)||data["@type"]!=="sc:Manifest"||data["@id"]!==manifest||record.originalConditions?.iiifManifestUrl!==manifest)return invalid();
  const metadata=array(data.metadata).map(obj);
  const values=(label:string)=>metadata.filter(m=>english(m.label).includes(label)).flatMap(m=>english(m.value)).filter(Boolean);
  if(values("Digital Object Identifier").join()!==id || !values("Call number").length || !values("Title").length) return invalid();
  const canvases=array(obj(array(data.sequences)[0]).canvases);
  if(!canvases.length) return invalid();
  const titles=values("Title"),vernacularTitle=titles.find(t=>/[\p{Script=Han}]/u.test(t));
  const title=[...new Set([vernacularTitle,titles[0]].filter(Boolean))].join(" · ");
  const named={...record,title,date:values("Date")[0]??null,container:[...values("Call number"),...values("Published"),...values("Language"),...values("Languages")].join(" · ")};
  if(page===null)return {records:[named],total:1};
  if(page>canvases.length) return {records:[],total:0};
  const canvas=obj(canvases[page-1]),paintings=array(canvas.images),annotation=obj(paintings[0]),resource=obj(annotation.resource),service=obj(resource.service);
  const canvasId=String(canvas["@id"]),canvasPrefix=bavariaApi+"/iiif/presentation/v2/"+id+"/canvas/";
  if(canvas["@type"]!=="sc:Canvas"||!canvasId.startsWith(canvasPrefix)||!/^\d+[a-z]?$/u.test(canvasId.slice(canvasPrefix.length))||!clean(String(canvas.label??"")))return invalid();
  const label=String(canvas.label),rights=typeof data.license==="string"?[data.license]:[];
  const pageRights=[canvas,annotation,resource,service].some(v=>v.license||v.rights||v.attribution);
  const slot=/^(\d+)([a-z]?)$/u.exec(canvasId.slice(canvasPrefix.length))!;
  const expectedService=bavariaApi+"/iiif/image/v2/"+id+"_"+slot[1]!.padStart(5,"0")+(slot[2]?"_"+slot[2]:"");
  const serviceId=String(service["@id"]),image=serviceId+"/full/!900,900/0/default.jpg";
  const imageUrl=rights[0]==="https://creativecommons.org/publicdomain/mark/1.0/" && !pageRights && paintings.length===1 && annotation.motivation==="sc:painting" &&
    annotation.on===canvasId && service["@context"]==="http://iiif.io/api/image/2/context.json" && resource.format==="image/jpeg" &&
    serviceId===expectedService && resource["@id"]===serviceId+"/full/full/0/default.jpg" && bavariaImage(id,image) ? image:null;
  const row:SourceRecord={...named,
    originalConditions:{viewing:[],rights:[...new Set([...english(data.attribution),...rights])],iiifManifestUrl:manifest!,iiifPage:{number:page,count:canvases.length,label,imageUrl}}};
  return {records:[row],total:1};
}
