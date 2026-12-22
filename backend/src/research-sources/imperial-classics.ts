import { isDeepStrictEqual } from "node:util";
import { parseHTML } from "linkedom";
import { imperialClassicsKey, imperialClassicsOrigin, imperialCopy, imperialManifestUrl, imperialSearchPath } from "../directory/imperial-classics-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceManifestV1, type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

const attribution = "宮内庁書陵部蔵漢籍研究会編。館方書誌を抜粋・整形。";
export const imperialClassics:GlobalDatabaseCatalogEntry = {
  key:imperialClassicsKey,name:"Chinese Classics of the Japanese Imperial Library",nativeName:"宫内厅书陵部收藏汉籍集览",
  region:"classical_chinese",provenanceTier:"academic_database",authModel:"free",defaultFederated:false,wireFormat:"webpage_html",
  officialPortalUrl:imperialClassicsOrigin+"/kanseki/",
  domain:"Chinese books in the Imperial Household Agency Toshoryo Bunko. Search the collection's own catalogue, then check the shelfmark, imprint and surviving volumes on the selected copy.",
  authGuidance:attribution+" Cite the Research Group, link the record and identify edits. Image reuse requires a separate application. https://db2.sido.keio.ac.jp/kanseki/rights",
  capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",originalAccess:"partial",pageLocator:"unsupported",citationVerification:"partial"},
  manifest:validateSourceManifest({version:1,label:"Japanese Imperial Library Chinese Classics",baseUrl:imperialClassicsOrigin,
    search:{method:"GET",path:imperialSearchPath,params:{search_type:"2",search_category:"catalog",keyword:"{query}"},pageSize:8,maxPages:1,pagination:{kind:"none"},auth:{kind:"none"}},
    results:{items:"/books",fields:{id:"/id",title:"/title"}},licence:{cache:"none",fulltext:"link",aiProcessing:"allowed"}})
};
export function isImperialManifest(manifest:SourceManifestV1) {
  return manifest.baseUrl===imperialClassicsOrigin && isDeepStrictEqual(manifest,imperialClassics.manifest);
}

function invalid():never {throw new ResearchSourceRequestError("invalid_response");}
function field(value:string|null|undefined) {return value?.replace(/\s+/gu," ").trim()??"";}
function record(id:string,title:string,container:string,account:string):SourceRecord {
  const item=imperialCopy(id);
  if (!item || !title || title.length>1500) return invalid();
  return {sourceAccountId:account,nativeId:id,url:item.url,title,container:container||null,creators:[],date:null,doi:null,snippet:null,
    originalConditions:{viewing:[],rights:[attribution]}};
}
export function parseImperialClassics(body:Buffer,query:string,limit:number,account:string) {
  const {document}=parseHTML(new TextDecoder("utf-8",{fatal:true}).decode(body));
  const pageTitle=field(document.querySelector("head > title")?.textContent);
  const selected=imperialCopy(query);
  if (selected) {
    if (pageTitle!=="書誌書影 | 宮内庁書陵部収蔵漢籍集覧") return invalid();
    const pane=document.querySelector(".my-bibinfo-pane");
    const shelf=[...(pane?.querySelectorAll(".d-flex > div")??[])].map(e=>field(e.textContent)).find(v=>v.startsWith("函架番号:"));
    const first=field(pane?.querySelector(".b01")?.textContent), volumes=[...(pane?.querySelectorAll(".b02,.b03")??[])].map(e=>field(e.textContent));
    const details=[...(pane?.querySelectorAll(".ps-5 > div")??[])].map(e=>field(e.textContent));
    const identity=document.querySelector('a.image-link[data-id="'+query+'"], input[data-file^="'+query+'-"]');
    if (!shelf || !identity || !first) return invalid();
    const copy=record(query,first,[shelf,...volumes,...details].filter(Boolean).join(" · "),account);
    const manifest=[...document.querySelectorAll("a[href]")].map(a=>imperialManifestUrl(query,a.getAttribute("href"))).find(Boolean);
    if(manifest) copy.originalConditions!.iiifManifestUrl=manifest;
    return {records:[copy],total:1};
  }
  if(pageTitle!=="書誌検索結果 | 宮内庁書陵部収蔵漢籍集覧" || !document.querySelector('a.return-link[href="/kanseki/"]')) return invalid();
  const table=document.querySelector(".my-result table"), count=document.querySelector("#total_count")?.getAttribute("data-totalcount");
  if(!table && !count && field(document.querySelector(".my_result_header h5")?.textContent)==="一致する項目がありません。")return {records:[],total:0};
  if(!table || !count || !/^[1-9]\d*$/u.test(count))return invalid();
  const total=Number(count), links=[...table.querySelectorAll('a.bib-link[href="/kanseki/bib_detail"]')];
  if(!Number.isSafeInteger(total) || !links.length || links.length>total) return invalid();
  const records=links.slice(0,limit).map(link=>{
    const row=link.closest("tr"), summary=field(row?.querySelector("td > .d-flex")?.textContent);
    return record(link.getAttribute("data-bibid")??"",summary,field(row?.querySelector("td.unit")?.textContent),account);
  });
  return {records,total};
}
