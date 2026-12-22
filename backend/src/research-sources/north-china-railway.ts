import { isDeepStrictEqual } from "node:util";
import { parseHTML } from "linkedom";
import { isRailwayPhotoId, northChinaArchive, railwayPhotoLinks } from "../directory/north-china-railway-links.js";
import type {GlobalDatabaseCatalogEntry} from "./global-catalog.js";
import {validateSourceManifest,type SourceManifestV1,type SourceRecord} from "./manifest.js";
import {ResearchSourceRequestError} from "./ports.js";

const endpoint="/north-china-railway/search/metadata";
const attribution="華北交通アーカイブ作成委員会";
export const northChinaRailway:GlobalDatabaseCatalogEntry={
  key:"codh_north_china_railway",name:"North China Railway Archive",nativeName:"华北交通写真 · 華北交通アーカイブ",region:"chinese",
  officialPortalUrl:northChinaArchive,domain:"Wartime North China Railway publicity photographs in the Kyoto University collection. Search the archive's captions, dates, railway lines and station metadata.",
  provenanceTier:"academic_database",authModel:"free",defaultFederated:false,wireFormat:"webpage_html",
  authGuidance:"Source: North China Railway Archive (The North China Railway Archive Committee), doi:10.20676/00000466, CC BY 4.0. Preserve original captions and distinguish automated colorization.",
  capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextRead:"unsupported",fulltextSearch:"unsupported",
    originalAccess:"partial",citationVerification:"partial",pageLocator:"unsupported"},
  manifest:validateSourceManifest({version:1,label:"North China Railway Archive photographic catalogue",baseUrl:"https://codh.rois.ac.jp",
    search:{method:"GET",path:endpoint,params:{text:"{query}"},pageSize:8,maxPages:1,pagination:{kind:"none"},auth:{kind:"none"}},
    results:{items:"/photographs",fields:{id:"/id",title:"/title"}},licence:{cache:"none",fulltext:"link",aiProcessing:"allowed"}}),
};

export function isNorthChinaManifest(manifest:SourceManifestV1) {
  return manifest.baseUrl===northChinaRailway.manifest.baseUrl && isDeepStrictEqual(manifest,northChinaRailway.manifest);
}
export function railwayRequest(query:string) {
  return isRailwayPhotoId(query)
    ? {path:"/north-china-railway/manifest/"+query+".json",responseFormat:"json" as const}
    : {path:endpoint+"?"+new URLSearchParams({text:query}),responseFormat:"catalog_html" as const};
}
function invalid(): never {
  throw new ResearchSourceRequestError("invalid_response");
}
function plain(input: unknown): string {
  if (typeof input !== "string") return "";
  const text = input.trim();
  return text.length <= 1100 ? text : "";
}
function search(body:string,query:string,limit:number,account:string) {
  const {document} = parseHTML(body);
  const article = document.querySelector("main article.thumbnail-mq-article");
  const heading=plain(article?.querySelector("section.mq-infobar h1")?.textContent);
  const start="メタデータ検索〔キーワード："+query+"〕";
  if (!article || !heading.startsWith(start) || !document.querySelector('header form[action="/north-china-railway/search/metadata"]') ||
    !document.querySelector('footer a[href="/north-china-railway/about/#license"]')) return invalid();
  const count=/^（([\d,]+)件）$/u.exec(heading.slice(start.length));
  if (!count) return invalid();
  const total=Number(count[1]!.replaceAll(",",""));
  const thumbnails=[...article.querySelectorAll("section.box > a.thumbnail")];
  if (!Number.isSafeInteger(total) || thumbnails.length>total || (total>0 && !thumbnails.length)) return invalid();
  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  for (const card of thumbnails.slice(0,limit)) {
    const fields=new Map<string,string>();
    for(const field of card.querySelectorAll("li")) {
      const label=plain(field.querySelector("span")?.textContent);
      if(label)fields.set(label,plain(field.textContent).slice(label.length).trim());
    }
    const id = fields.get("写真ID") ?? "";
    const links = railwayPhotoLinks(id);
    const title = plain(card.querySelector("h3")?.textContent);
    if (!links || seen.has(id) || card.getAttribute("href")!==new URL(links.record).pathname || !title) return invalid();
    seen.add(id);
    const station=fields.get("駅"), line=fields.get("路線");
    records.push({sourceAccountId:account,nativeId:id,title,creators:[],date:fields.get("撮影日")||null,url:links.record,doi:null,snippet:null,
      container:[station && "駅 "+station,line && "路線 "+line].filter(Boolean).join(" · ")||null,
      originalConditions:{viewing:["North China Railway Archive"],rights:["CC BY 4.0",attribution]}});
  }
  return {records,total};
}

type Fields=Record<string,unknown>;
function object(value:unknown):Fields {
  if(!value || typeof value!=="object" || Array.isArray(value))return invalid();
  return value as Fields;
}
function objects(value: unknown): Fields[] {
  return Array.isArray(value) ? value.map(object) : [];
}
function onlyObject(value: unknown): Fields {
  const items = objects(value);
  return items.length === 1 ? items[0]! : invalid();
}
function photograph(data:unknown,id:string,account:string) {
  const manifest = object(data);
  const links = railwayPhotoLinks(id)!;
  // The provider minted the Presentation identifiers under HTTP; its resources are fetched over HTTPS.
  const authority = northChinaArchive.replace("https:", "http:");
  const metadata=objects(manifest.metadata);
  const value=(label:string)=>plain(metadata.find(pair=>pair.label===label)?.value);
  if(manifest["@context"]!=="http://iiif.io/api/presentation/2/context.json" || manifest["@type"]!=="sc:Manifest" ||
    manifest["@id"]!==authority+"manifest/"+id || manifest.within!==northChinaArchive || value("DC.identifier")!==id ||
    manifest.license!=="CC BY 4.0" || !objects(manifest.related).some(ref=>ref["@id"]===links.record && ref.format==="text/html"))return invalid();
  const canvas = onlyObject(onlyObject(manifest.sequences).canvases);
  const painting = onlyObject(canvas.images);
  const body = object(painting.resource);
  const original = body["@type"] === "oa:Choice" ? object(body.default) : body;
  const service = object(original.service);
  const base = northChinaArchive + "iiif/original/" + id + ".tif";
  if(canvas["@id"]!==authority+"iiif/"+id+"/canvas" || painting.on!==canvas["@id"] || painting.motivation!=="sc:painting" ||
    original["@type"]!=="dctypes:Image" || original.format!=="image/jpeg" || service["@id"]!==base ||
    original["@id"]!==base+"/full/full/0/default.jpg" || service["@context"]!=="http://iiif.io/api/image/2/context.json")return invalid();
  const title = plain(manifest.label);
  if (!title) return invalid();
  const rawDate = value("created_at");
  const date = /^#(\d{4})(0[1-9]|1[0-2])$/u.exec(rawDate);
  const creator=value("DC.creator");
  const station=manifest.navPlace && objects(object(manifest.navPlace).features).map(f=>plain(object(f.properties).label)).filter(Boolean).join(" · ");
  return {total:1,records:[{sourceAccountId:account,nativeId:id,title,creators:creator?[creator]:[],date:date?date[1]+"-"+date[2]:null,
    container:station?"駅 "+station:null,url:links.record,doi:null,snippet:null,
    originalConditions:{viewing:["North China Railway Archive"],rights:["CC BY 4.0",attribution],iiifManifestUrl:links.manifest,
      iiifPage:{number:1,count:1,label:"オリジナル写真",imageUrl:links.original}}} satisfies SourceRecord]};
}
export function parseRailway(body:Buffer,query:string,limit:number,account:string) {
  try{
    if(body.length>1024*1024)return invalid();
    const text=new TextDecoder("utf-8",{fatal:true}).decode(body);
    if (isRailwayPhotoId(query)) return photograph(JSON.parse(text), query, account);
    return search(text, query, limit, account);
  }catch{return invalid();}
}
