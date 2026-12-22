import { isDeepStrictEqual } from "node:util";
import { parseHTML } from "linkedom";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest,type SourceManifestV1,type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

const origin="https://dpul.princeton.edu";
const root="/eastasian/catalog";
const maxRows=8;
const facetValues={
  readonly_collections_ssim:"Treasures of the East Asian Library",
  readonly_contributors_ssim:"Chinese Rare Books Project",
  readonly_format_ssim:"Book",
  readonly_language_ssim:"Chinese",
};
export const princetonBooks:GlobalDatabaseCatalogEntry={
  key:"princeton_eastasian_chinese_books",name:"Princeton — East Asian Library, Chinese Rare Books Project",
  nativeName:"普林斯顿东亚馆 · 中文古籍项目",region:"classical_chinese",domain:"Search a phrase in Digital PUL Chinese Rare Books Project book records; submit a returned ARK to inspect its edition, rights and official IIIF link.",
  provenanceTier:"academic_database",authModel:"free",authGuidance:"Digital PUL item rights and original access are stated by the library for each copy. Consult Princeton University Library copyright and permissions policies.",
  defaultFederated:false,wireFormat:"json",officialPortalUrl:origin+"/eastasian/browse/all-exhibit-items",
  capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",
    originalAccess:"partial",pageLocator:"unsupported",citationVerification:"partial"},
  manifest:validateSourceManifest({version:1,label:"Princeton East Asian Library Chinese Rare Books Project",baseUrl:origin,
    search:{method:"GET",path:root+".json",params:{q:"{query}",per_page:"{pageSize}"},pageSize:maxRows,maxPages:1,pagination:{kind:"none"},auth:{kind:"none"}},
    results:{items:"/data",total:"/meta/pages/total_count",fields:{id:"/links/self",title:"/attributes/title"}},licence:{cache:"none",fulltext:"link",aiProcessing:"allowed"}}),
};

export function isPrincetonManifest(manifest:SourceManifestV1) {
  return manifest.baseUrl===origin && isDeepStrictEqual(manifest,princetonBooks.manifest);
}
const idPattern="[A-Za-z0-9_-]{5,80}";
const arkPattern=new RegExp("^ark:/88435/("+idPattern+")$","u");
const recordPath=new RegExp("^"+root+"/("+idPattern+")$","u");
const detailPath=new RegExp("^"+root+"/("+idPattern+")\\.json$","u");

export function princetonSearchPath(query:string,rows:number) {
  const id=arkPattern.exec(query)?.[1];
  if(id) return root+"/"+id+".json";
  const p=new URLSearchParams({q:'"'+query.replace(/["\\]/gu,"\\$&")+'"',per_page:String(Math.min(maxRows,rows))});
  for(const [name,value] of Object.entries(facetValues)) p.set("f["+name+"][]",value);
  return root+".json?"+p;
}

function invalid():never {throw new ResearchSourceRequestError("invalid_response");}
function object(value:unknown):Record<string,unknown> {
  return value && typeof value==="object" && !Array.isArray(value) ? value as Record<string,unknown> : invalid();
}
function clean(value:unknown):string|null {
  return typeof value==="string" && value.length<=5000 ? value.replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu," ").trim() || null : null;
}
function strings(value:unknown):string[] {return Array.isArray(value)?value.slice(0,32).map(clean).filter((v):v is string=>!!v):[];}
function parseUrl(value:unknown,base?:string) {
  if(typeof value!=="string") return invalid();
  try { return new URL(value,base); } catch { return invalid(); }
}
function book(sourceAccountId:string,id:string,title:string,date:string|null):SourceRecord {
  return {sourceAccountId,nativeId:"ark:/88435/"+id,title,date,creators:[],container:null,doi:null,snippet:null,url:origin+root+"/"+id};
}
function scopedFacets(included:unknown):boolean {
  if(!Array.isArray(included)) return false;
  return Object.entries(facetValues).every(([name,value])=>{
    const facet=included.find(item=>item?.type==="facet" && item.id==="exhibit_eastasian_"+name);
    const items:unknown=facet?.attributes?.items;
    return Array.isArray(items) && items.some(item=>item?.attributes?.value===value && typeof item.links?.remove==="string");
  });
}
function preferred(values:string[]) {return values.find(v=>/\p{Script=Han}/u.test(v)) ?? values[0] ?? null;}

export function parsePrincetonBooks(payload:unknown,path:string,account:string):{records:SourceRecord[];total:number} {
  const obj=object(payload);
  const selectedId=detailPath.exec(path)?.[1];
  if(selectedId) {
    const d=object(object(obj.response).document);
    if(!strings(d.readonly_identifier_ssim).includes("ark:/88435/"+selectedId)) return invalid();
    // A direct ARK must still be a member of the handbook's exact collection.
    if(!Object.entries(facetValues).every(([key,value])=>strings(d[key]).includes(value))) return {records:[],total:0};
    const title=preferred(strings(d.readonly_title_ssim));
    if(!title) return invalid();
    const row=book(account,selectedId,title,strings(d.readonly_date_ssim)[0] ?? null);
    row.container=[preferred(strings(d.readonly_publisher_ssim)),preferred(strings(d.readonly_edition_ssim))].filter(Boolean).join(" · ") || null;
    row.creators=strings(d.readonly_creator_ssim);
    const manifest=clean(d.content_metadata_iiif_manifest_field_ssi);
    row.originalConditions={rights:strings(d["readonly_edm-rights_ssim"]),viewing:[],
      ...(manifest && /^https:\/\/figgy\.princeton\.edu\/concern\/scanned_resources\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/manifest$/u.test(manifest) ? {iiifManifestUrl:manifest} : {})};
    return {records:[row],total:1};
  }
  const expected=new URL(path,origin);
  const echo=parseUrl(object(obj.links).self,origin);
  if(echo.origin!==origin || echo.pathname!==root+".json" || echo.searchParams.getAll("q").join("\0")!==expected.searchParams.get("q")
    || !Object.entries(facetValues).every(([k,v])=>echo.searchParams.getAll("f["+k+"][]").join("\0")===v)) return invalid();
  const total=object(object(obj.meta).pages).total_count;
  if(typeof total!=="number" || !Number.isSafeInteger(total) || total<0 || !Array.isArray(obj.data) || obj.data.length>Math.min(total,maxRows)
    || total>0 && (!obj.data.length || !scopedFacets(obj.included))) return invalid();
  const records=obj.data.map(item=>{
    const r=object(item),attr=object(r.attributes),url=parseUrl(object(r.links).self);
    const id=recordPath.exec(url.pathname)?.[1];
    if(!id || url.origin!==origin || url.search || url.hash || url.username || url.password) return invalid();
    const html=clean(attr.title);
    if(!html) return invalid();
    const {document}=parseHTML("<html><body>"+html+"</body></html>");
    const titles=[...document.querySelectorAll("li")].map(node=>node.textContent ?? "");
    const title=clean(preferred(titles) ?? document.body.textContent);
    if(!title) return invalid();
    const dateField=attr.readonly_date_ssim ? object(attr.readonly_date_ssim) : null;
    return book(account,id,title,dateField ? clean(object(dateField.attributes).value):null);
  });
  return {records,total};
}
