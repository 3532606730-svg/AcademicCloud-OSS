import { parseHTML } from "linkedom";
import { emuseumKey, emuseumManifest, emuseumOrigin, emuseumPath, emuseumRecord } from "../directory/emuseum-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

const museums = new Set(["東京国立博物館","京都国立博物館","奈良国立博物館","九州国立博物館","奈良文化財研究所"]);
const rights = "The museum permits links. Images are for personal viewing. Permission from the holding institution is required for reuse.";
export const emuseumEntry:GlobalDatabaseCatalogEntry = {
  key:emuseumKey, nativeName:"日本国立文化财机构 · e国宝", name:"National Institutes for Cultural Heritage · e-Museum",
  region:"classical_chinese", domain:"National Treasures and Important Cultural Properties published in Japan’s e-Museum",
  officialPortalUrl:emuseumOrigin+"/top?langId=zh&webView=", provenanceTier:"academic_database", authModel:"free", defaultFederated:false,
  authGuidance:"Search the Japanese museum catalogue by keyword. Use the returned emuseum: ID to inspect the original record and its listed IIIF manifest. "+rights,
  wireFormat:"webpage_html",
  capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",originalAccess:"partial",pageLocator:"unsupported",citationVerification:"partial"},
  manifest:validateSourceManifest({version:1,label:"NICH e-Museum",baseUrl:emuseumOrigin,
    search:{method:"GET",path:"/result",params:{langId:"ja",webView:"0",freeword:"{query}"},auth:{kind:"none"},pageSize:8,maxPages:1,pagination:{kind:"none"}},
    results:{items:"/catalogue",fields:{id:"/id",title:"/title"}},licence:{cache:"none",aiProcessing:"allowed",fulltext:"link"}})
};

function invalid():never { throw new ResearchSourceRequestError("invalid_response"); }
function text(value:string|null|undefined) { return (value??"").replace(/\s+/gu," ").trim(); }

export function searchEmuseum(body:Buffer,query:string,limit:number,account:string) {
  const {document} = parseHTML(new TextDecoder("utf-8",{fatal:true}).decode(body));
  const common = {sourceAccountId:account,creators:[],date:null,doi:null,snippet:null};
  const conditions = {viewing:["Open the holding museum’s record to examine the original."],rights:[rights]};
  const record = emuseumRecord(query);
  if (record) {
    const main=document.querySelector("#wrapper.detail #mainContent");
    const title=text(document.querySelector("#titleName strong > span")?.textContent);
    const identity=main?.querySelectorAll(":scope > p[hidden]");
    if (!title || !main || identity?.length!==3 || text(identity[0]?.textContent)!==query.slice(8) ||
        text(identity[1]?.textContent)!=="0" || text(identity[2]?.textContent)!=="0") return invalid();
    const manifest=main.querySelector(".linkIIIF a")?.getAttribute("href");
    if (manifest && !emuseumManifest(query,manifest)) return invalid();
    const details=Array.from<{textContent:string|null}>(main.querySelectorAll("#summary > ul:nth-of-type(2) > li")).map(li=>text(li.textContent));
    const holder=details.findIndex(value=>museums.has(value));
    const item:SourceRecord={...common,nativeId:query,title,url:record,container:holder>=0?details.slice(holder,holder+2).join(" · "):null,
      originalConditions:{...conditions,...(manifest?{iiifManifestUrl:manifest}:{})}};
    return {records:[item].slice(0,limit),total:1};
  }

  const count=/^([\d,]+) 件の検索結果$/u.exec(text(document.querySelector("p.total")?.textContent));
  if (!count || document.querySelector('form[name="freewordSearch"] input[name="freeword"]')?.getAttribute("value")!==query) return invalid();
  const total=Number(count[1]!.replaceAll(",","")), rows=document.querySelectorAll("#target > .item");
  if (!Number.isSafeInteger(total) || rows.length>total || (total>0 && !rows.length)) return invalid();
  const records:SourceRecord[]=[], seen=new Set<string>();
  for (const row of rows) {
    if (records.length>=Math.min(8,limit)) break;
    const link=row.querySelector(":scope > a");
    const id="emuseum:"+text(row.querySelector("p[hidden]")?.textContent);
    const url=emuseumRecord(id), title=text(link?.querySelector("h3")?.textContent);
    if (!url || emuseumOrigin+link?.getAttribute("href")!==url || !title || seen.has(id)) return invalid();
    const details=link!.querySelectorAll("p");
    const description=text(details[0]?.textContent), holding=text(details[1]?.textContent);
    seen.add(id);
    records.push({...common,nativeId:id,title,url,container:holding||null,
      originalConditions:{...conditions,viewing:description?[description]:conditions.viewing}});
  }
  return {records,total};
}

export const emuseumList = {
  namespace:"emuseum",
  transport:()=>({baseUrl:emuseumOrigin,responseFormat:"catalog_html" as const}),
  path:(query:string)=>emuseumPath(query)??invalid(), search:searchEmuseum
};
