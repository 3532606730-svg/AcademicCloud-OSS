import { isDeepStrictEqual } from "node:util";
import { parseHTML } from "linkedom";
import { palaceObject, palaceObjectFromPath, palaceSearchPath, taipeiPalaceKey, taipeiPalaceOrigin } from "../directory/taipei-palace-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceManifestV1, type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

export const taipeiPalace: GlobalDatabaseCatalogEntry = {
  key:taipeiPalaceKey, name:"National Palace Museum, Taipei — Open Data", nativeName:"台北故宫博物院 · Open Data",
  officialPortalUrl:taipeiPalaceOrigin + "/opendata/", region:"chinese",
  domain:"Public museum catalogue of art, antiquities and textiles. Search museum descriptions and check object numbers and inscriptions on the object record.",
  provenanceTier:"academic_database", authModel:"free", defaultFederated:false, wireFormat:"webpage_html",
  authGuidance:"Object title, National Palace Museum, Taipei, CC BY 4.0 @ www.npm.gov.tw. Open Data text and 6 MP downloads require attribution. The museum releases 1 MP downloads under CC0.",
  capabilities:{bibliographicSearch:"supported", abstractRetrieval:"unsupported", fulltextSearch:"unsupported", fulltextRead:"unsupported",
    originalAccess:"partial", pageLocator:"unsupported", citationVerification:"partial"},
  manifest:validateSourceManifest({version:1, label:"National Palace Museum Taipei Open Data collection",baseUrl:taipeiPalaceOrigin,
    search:{method:"GET",path:palaceSearchPath,params:{SearchContent:"{query}"},pageSize:15,maxPages:1,pagination:{kind:"none"},auth:{kind:"none"}},
    results:{items:"/objects",fields:{id:"/objectId",title:"/title"}}, licence:{cache:"none",fulltext:"link",aiProcessing:"allowed"}}),
};

export function isTaipeiPalaceManifest(manifest:SourceManifestV1) {
  return manifest.baseUrl===taipeiPalaceOrigin && isDeepStrictEqual(manifest,taipeiPalace.manifest);
}

function invalid(): never { throw new ResearchSourceRequestError("invalid_response"); }
function rights(title:string) {
  return [title + "。國立故宮博物院，臺北，CC BY 4.0 @ www.npm.gov.tw"];
}
function objectRecord(id:string,title:string,account:string):SourceRecord {
  const links=palaceObject(id);
  if(!links || !title || title.length>650)return invalid();
  return {sourceAccountId:account,nativeId:id,title,url:links.record,creators:[],date:null,doi:null,container:null,snippet:null,
    originalConditions:{viewing:["國立故宮博物院 Open Data"],rights:rights(title)}};
}
export function parseTaipeiPalace(body:Buffer,query:string,limit:number,account:string) {
  const { document }=parseHTML(new TextDecoder("utf-8",{fatal:true}).decode(body));
  const identity=palaceObject(query);
  if (identity) {
    const title=document.querySelector(".details-title")?.textContent?.trim();
    const anchors=[...document.querySelectorAll("a[href]")].map(a=>a.getAttribute("href"));
    const reader="/opendata/Integrate/IIIFViewer?id="+identity.number+"&dep="+identity.department+"&imageName=";
    if (!title || title!==document.querySelector("title")?.textContent?.trim() || !anchors.includes(reader) || !document.querySelector("#textToCopy")?.textContent?.includes("CC BY 4.0"))return invalid();
    const fields=new Map<string,string>();
    const cellText=(row:{children:ArrayLike<{textContent:string|null}>})=>Array.from(row.children,cell=>(cell.textContent??"").replace(/\s+/gu," ").trim());
    for(const row of document.querySelectorAll("table:first-of-type tr")) {
      const cells=cellText(row);
      if(cells.length===2 && cells[0] && cells[1] && !fields.has(cells[0]))fields.set(cells[0],cells[1]);
    }
    const inventory=fields.get("文物統一編號");
    if(!inventory || !fields.get("品名")?.startsWith(title.replace(/\s+/gu," ")))return invalid();
    const inscription=[...document.querySelectorAll("table tr")].map(cellText).find(c=>c[0]==="作者款識" && c[3]);
    const statement=fields.get("創作時間");
    const record=objectRecord(query,title,account);
    const creator=fields.get("作者");
    if(creator)record.creators=[creator];
    record.container=["文物統一編號 "+inventory, fields.get("分類"), fields.get("數量"), statement && "館方創作時間 "+statement,
      inscription && "作者款識（館方錄文） "+inscription[3]!.slice(0,240)].filter(Boolean).join(" · ");
    const reference="uid/"+identity.number+"?manifest="+identity.manifest.replace("&dept=","%26dept=");
    if(anchors.includes(reference))record.originalConditions!.iiifManifestUrl=identity.manifest;
    return {records:[record],total:1};
  }
  const model=[...document.querySelectorAll("script")].map(script=>script.textContent?.match(/var serializedModel = (\{[^\n\r]*\});/u)?.[1]).find(Boolean);
  let echoed: {SearchContent?:unknown; PageInfo?:{PageIndex?:unknown;PageSize?:unknown}};
  try { echoed=JSON.parse(model??"null"); } catch { return invalid(); }
  if(document.title!=="故宮典藏資料檢索-Opendata開放資料" || echoed?.SearchContent!==query || echoed.PageInfo?.PageIndex!==1 ||
    !document.querySelector('#txtQuery') || !document.querySelector('a[href^="https://creativecommons.org/licenses/by/4.0/"]'))return invalid();
  if(document.querySelector("#searchResult > .notfound")?.textContent?.trim()==="查無資料" && !document.querySelector("#result .card-item"))return {records:[],total:0};
  const count=/^共\s*([\d,]+)\s*筆$/u.exec(document.querySelector(".page-text")?.textContent?.trim()??"");
  if(!count)return invalid();
  const total=Number(count[1]!.replaceAll(",",""));
  const cards=[...document.querySelectorAll("#result .card-item")];
  if(!Number.isSafeInteger(total) || !Number.isSafeInteger(echoed.PageInfo.PageSize) || echoed.PageInfo.PageSize!==15 || cards.length!==Math.min(total,15))return invalid();
  const records:SourceRecord[]=[];
  const seen=new Set<string>();
  for(const card of cards.slice(0,limit)){
    const path=card.querySelector("a.openblank")?.getAttribute("href");
    const item=palaceObjectFromPath(path??"");
    const title=card.querySelector(".card-title")?.textContent?.trim();
    if (!item || !title || seen.has(item.id)) return invalid();
    seen.add(item.id);
    records.push(objectRecord(item.id,title,account));
  }
  return {records,total};
}
