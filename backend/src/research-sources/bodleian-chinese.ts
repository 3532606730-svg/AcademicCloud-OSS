import { isDeepStrictEqual } from "node:util";
import { parseHTML } from "linkedom";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceManifestV1, type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

const digital = "https://digital.bodleian.ox.ac.uk";
const iiif = "https://iiif.bodleian.ox.ac.uk";
const collection = "Chinese Maps, Manuscripts and Printed Books";
const filter = 'collections:"' + collection + '"';
const uuid = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const objectId = new RegExp("^" + digital.replaceAll(".", "\\.") + "/objects/(" + uuid + ")/$","u");
const locator = new RegExp("^bodleian:(" + uuid + ")(?:/([1-9][0-9]{0,4}))?$","u");
const canvasId = new RegExp("^" + iiif.replaceAll(".", "\\.") + "/iiif/canvas/(" + uuid + ")\\.json$","u");
const manifestFor = (id:string) => iiif + "/iiif/manifest/" + id + ".json";
export const bodleianChinese: GlobalDatabaseCatalogEntry = {
  key:"bodleian_chinese_collection", name:"Digital Bodleian — Chinese Maps, Manuscripts and Printed Books",
  nativeName:"牛津博德利图书馆 · 中国地图、手稿和印刷书籍", region:"classical_chinese",
  domain:"Search a catalogued phrase. Use the returned bodleian:UUID to inspect the physical copy; append /N for the Nth IIIF canvas.",
  provenanceTier:"academic_database", authModel:"free", authGuidance:"Research use. Credit each item's holding institution and shelfmark. Check its own attribution and terms before image reuse.",
  defaultFederated:false, wireFormat:"json", officialPortalUrl:digital+"/collections/chinese/",
  capabilities:{ bibliographicSearch:"supported", abstractRetrieval:"unsupported", fulltextSearch:"unsupported", fulltextRead:"unsupported",
    originalAccess:"partial", pageLocator:"partial", citationVerification:"partial" },
  manifest:validateSourceManifest({version:1, label:"Bodleian Chinese maps, manuscripts and printed books", baseUrl:digital,
    search:{method:"GET",path:"/search/",params:{q:"{query}",fq:filter,rows:"20"},pageSize:8,maxPages:1,pagination:{kind:"none"},auth:{kind:"none"}},
    results:{items:"/member",total:"/totalItems",fields:{id:"/id",title:"/shelfmark"}},licence:{cache:"none",fulltext:"link",aiProcessing:"allowed"}}),
};

export function isBodleianManifest(manifest:SourceManifestV1) {
  return manifest.baseUrl === digital && isDeepStrictEqual(manifest,bodleianChinese.manifest);
}
export function bodleianRequest(query:string) {
  const match = locator.exec(query);
  if (match) return {baseUrl:iiif,path:"/iiif/manifest/"+match[1]+".json"};
  const phrase='"' + query.replace(/["\\]/gu,"\\$&") + '"';
  return {baseUrl:digital,path:"/search/?"+new URLSearchParams({q:phrase,fq:filter,rows:"20"})};
}

function invalid():never { throw new ResearchSourceRequestError("invalid_response"); }
function record(value:unknown):Record<string,unknown> {
  if (!value || typeof value!=="object" || Array.isArray(value)) return invalid();
  return value as Record<string,unknown>;
}
function markup(value:unknown) {
  return typeof value==="string" && value.length<10000 ? parseHTML("<html><body>"+value+"</body></html>").document.body : null;
}
function plain(value:unknown):string|null {
  return markup(value)?.textContent?.replace(/\s+/gu," ").trim().slice(0,2500) || null;
}
function strings(value:unknown) {
  return Array.isArray(value) ? value.map(plain).filter((s):s is string=>s!==null) : [];
}
function item(account:string,id:string,title:string):SourceRecord {
  return {sourceAccountId:account,nativeId:"bodleian:"+id,title,url:digital+"/objects/"+id+"/",creators:[],doi:null,date:null,container:null,snippet:null};
}
function listing(data:Record<string,unknown>,query:string,account:string) {
  const requested=record(data.query);
  const expected=new URL(bodleianRequest(query).path,digital).searchParams.get("q");
  if(data.type!=="Collection" || !isDeepStrictEqual(requested.fq,[filter]) || !isDeepStrictEqual(requested.q,[expected])) return invalid();
  const total=data.totalItems;
  if(typeof total!=="number" || !Number.isSafeInteger(total) || total<0) return invalid();
  if(total===0 && (data.member===undefined || (Array.isArray(data.member) && data.member.length===0))) return {total,records:[]};
  if(!Array.isArray(data.member) || !data.member.length || data.member.length>Math.min(total,20)) return invalid();
  const facet=Array.isArray(data.facets) && data.facets.find(f=>f?.name==="collections");
  if(!facet || facet.items?.[collection]!==total) return invalid();
  const records=data.member.slice(0,8).map(value=>{
    const source=record(value), fields=record(source.displayFields);
    const id=typeof source.id==="string" && objectId.exec(source.id)?.[1];
    const shelfmark=plain(source.shelfmark);
    if(!id || source.type!=="Object" || !shelfmark) return invalid();
    const titles=strings(fields.title);
    const row=item(account,id,titles.find(s=>/\p{Script=Han}/u.test(s)) ?? titles[0] ?? shelfmark);
    row.date=strings(fields.dateStatement)[0] ?? null;
    row.container=[shelfmark,...strings(fields.origins)].join(" · ");
    // Search "people" can include former owners. Only the manifest supplies individual roles.
    if(source.manifest && record(source.manifest).id===manifestFor(id)) {
      row.originalConditions={viewing:[],rights:[],iiifManifestUrl:manifestFor(id)};
    }
    return row;
  });
  return {total,records};
}

function selected(data:Record<string,unknown>,id:string,number:number,account:string) {
  if(data["@type"]!=="sc:Manifest" || data["@id"]!==manifestFor(id) || !Array.isArray(data.metadata)) return invalid();
  const values=(label:string)=>strings((data.metadata as Record<string,unknown>[]).filter(m=>m?.label===label).map(m=>m.value));
  if(!values("Collection").includes(collection)) return {records:[],total:0};
  const shelf=values("Shelfmark")[0];
  if(!shelf) return invalid();
  const images=Array.isArray(data.sequences) && data.sequences[0]?.canvases;
  if(!Array.isArray(images) || images.length===0) return invalid();
  if(number>images.length) return {records:[],total:0};
  const canvas=record(images[number-1]);
  if(canvas["@type"]!=="sc:Canvas") return invalid();
  const row=item(account,id,values("Title")[0] ?? shelf);
  row.creators=[...values("Author"),...values("Artist"),...values("Cartographer")];
  row.date=values("Date Statement")[0] ?? null;
  row.container=[shelf,...values("Place of Origin"),...values("Contents Note")].join(" · ").slice(0,2500);
  const credits=plain(data.attribution);
  const rights=typeof data.license==="string" ? [data.license] : strings(data.license);
  const accepted=(url:unknown)=>typeof url==="string" && /^https?:\/\/creativecommons\.org\/licenses\/(?:by|by-sa|by-nc|by-nc-sa)\/4\.0\/$/u.test(url);
  const attributionLinks=[...(markup(data.attribution)?.querySelectorAll("a") ?? [])].map(a=>a.getAttribute("href"));
  const licenceLinks=attributionLinks.filter(url=>url && /(?:creativecommons\.org|rightsstatements\.org)\//iu.test(url));
  const declarations=[...rights,...licenceLinks];
  const declaredLicence=declarations.length>0 && declarations.every(accepted);
  const painting=Array.isArray(canvas.images) && canvas.images.length===1 ? canvas.images[0] : null;
  const resource=painting?.resource,service=resource?.service;
  const serviceId=service?.["@id"];
  const selectedCanvas=typeof canvas["@id"]==="string" ? canvasId.exec(canvas["@id"])?.[1] : null;
  const pageSpecificTerms=[canvas,painting,resource,service].some(v=>v && (v.license || v.rights || v.attribution));
  const image=declaredLicence && !pageSpecificTerms && painting?.motivation==="sc:painting" && painting.on===canvas["@id"]
    && resource?.format==="image/jpeg" && selectedCanvas && serviceId===iiif+"/iiif/image/"+selectedCanvas && resource["@id"]===serviceId
    && service?.["@context"]==="http://iiif.io/api/image/2/context.json" ? serviceId+"/full/800,/0/default.jpg" : null;
  row.originalConditions={viewing:[],rights:[...(credits?[credits]:[]),...rights],iiifManifestUrl:manifestFor(id),
    iiifPage:{number,count:images.length,label:plain(canvas.label) ?? String(number),imageUrl:image}};
  return {total:1,records:[row]};
}

export function parseBodleian(payload:unknown,query:string,account:string) {
  const match=locator.exec(query);
  return match ? selected(record(payload),match[1]!,Number(match[2] ?? "1"),account) : listing(record(payload),query,account);
}
