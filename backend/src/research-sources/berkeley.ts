import { isDeepStrictEqual } from "node:util";
import { berkeleyFileUrl, berkeleyOrigin, berkeleyRecordUrl } from "../directory/berkeley-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceManifestV1, type SourceRecord } from "./manifest.js";
import { display, list, parseMarcXml, values, vernacular, type MarcRecord } from "./marcxml.js";
import { ResearchSourceRequestError } from "./ports.js";

const collections = [
  { key: "berkeley_chinese_rare_books", name: "EAL Chinese Rare Books", code: "chi-rbook", label: "加州大学伯克利分校 · 中文善本" },
  { key: "berkeley_chinese_rubbings", name: "Chinese Rubbings Collection", code: "Chinese Rubbings", label: "加州大学伯克利分校 · 中国拓片" },
] as const;
type Collection = (typeof collections)[number];
const limit = 3;
export const berkeleyEntries: GlobalDatabaseCatalogEntry[] = collections.map(c => ({
  key: c.key, name: "UC Berkeley — " + c.name, nativeName: c.label, region: "classical_chinese",
  domain: "Search a Chinese (MARC 880) or romanized title in " + c.name + ". Results identify the physical copy and available digitized parts.",
  officialPortalUrl: berkeleyOrigin + "/search?" + new URLSearchParams({cc:c.name}), provenanceTier: "academic_database",
  authModel: "free", authGuidance: "UC Berkeley Library. Consult the record’s usage statement and permissions policy before reuse. Each volume or rubbing image links to the library.",
  defaultFederated:false, wireFormat:"feed_xml",
  capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",originalAccess:"partial",pageLocator:"unsupported",citationVerification:"partial"},
  manifest:validateSourceManifest({version:1,label:"UC Berkeley " + c.name,baseUrl:berkeleyOrigin,
    search:{method:"GET",path:"/search",params:{cc:c.name,f:"880__a",p:"{query}",m:"p",rg:"{pageSize}",of:"xm"},pageSize:limit,maxPages:1,pagination:{kind:"none"},auth:{kind:"none"}},
    results:{items:"/collection/record",fields:{id:"/controlfield",title:"/datafield"}},licence:{cache:"none",fulltext:"link",aiProcessing:"allowed"}}),
}));
export function berkeleyCollection(key:string) {return collections.find(c=>c.key===key);}
export function berkeleyManifest(manifest:SourceManifestV1) {
  if(manifest.baseUrl!==berkeleyOrigin) return undefined;
  return berkeleyCollection(berkeleyEntries.find(entry=>isDeepStrictEqual(entry.manifest,manifest))?.key ?? "");
}
export function berkeleyPath(collection:Collection,query:string,rows:number) {
  const field=/\p{Script=Han}/u.test(query)?"880__a":"245__a";
  return "/search?" + new URLSearchParams({cc:collection.name,f:field,p:query,m:"p",rg:String(Math.min(rows,limit)),of:"xm"});
}

function invalid():never {throw new ResearchSourceRequestError("invalid_response");}
function record(marc:MarcRecord, collection:Collection, account:string):SourceRecord {
  const fields=list(marc?.datafield);
  const id=list(marc?.controlfield).find(x=>x?.["@_tag"]==="001")?.["#text"];
  const url=typeof id==="string" && berkeleyRecordUrl(id);
  if (!url || !id || (marc["@_xmlns"] && marc["@_xmlns"]!=="http://www.loc.gov/MARC21/slim")) return invalid();
  const tagged=(tag:string,code:string)=>fields.filter(f=>f?.["@_tag"]===tag).flatMap(f=>values(f,code));
  if (!tagged("980","a").includes(collection.code) || !tagged("852","c").includes("East Asian Library")) return invalid();
  const main=vernacular(fields,"245")[0], title=["a","b","n","p"].flatMap(code=>values(main,code)).map(display).filter(Boolean).join(" ");
  if(!title) return invalid();
  const imprint=vernacular(fields,"264")[0] ?? vernacular(fields,"260")[0];
  const dates=values(imprint,"c").map(display).filter(Boolean);
  const rubbing=collection.code==="Chinese Rubbings";
  const creators=values(main,"c");
  if (!creators.length) for (const tag of ["100","110"]) for (const field of vernacular(fields,tag)) creators.push(...values(field,"a"));
  const container=[...tagged("024","a"),...vernacular(fields,"250").flatMap(f=>values(f,"a")), ...values(imprint,"b"),
    ...(rubbing?dates:[]), ...["a","b","c"].flatMap(code=>tagged("300",code)), ...tagged("500","a").slice(0,3), ...tagged("700","a").slice(0,3).map(name=>"相關人名 "+name)].filter(Boolean).join(" · ").slice(0,2400);
  const rights=tagged("540","a"), viewing=tagged("506","a");
  const files: {label:string;url:string}[]=[];
  const fileUrls=new Set<string>();
  if (rights.length && !fields.some(f=>f?.["@_tag"]==="506")) for (const field of fields) {
    if(field["@_tag"]!=="856") continue;
    const external=values(field,"u")[0], label=values(field,"y")[0];
    const safe=external && berkeleyFileUrl(id,external);
    if (safe && label && !fileUrls.has(safe)) {
      fileUrls.add(safe);
      if (files.length < 4) files.push({url:safe,label});
    }
  }
  return {sourceAccountId:account,nativeId:id,title,creators,date:rubbing?null:dates[0] ?? null,doi:null,url,snippet:null,container:container||null,
    originalConditions:{viewing,rights,...(files.length ? {files, fileCount:fileUrls.size} : {})}};
}

export function parseBerkeley(body:Buffer,collection:Collection,requested:number,account:string) {
  const xml=parseMarcXml(body).collection;
  if (xml?.["@_xmlns"]!=="http://www.loc.gov/MARC21/slim" || Object.keys(xml).some(key=>key!=="record" && !key.startsWith("@_"))) return invalid();
  const rows=list<MarcRecord>(xml.record);
  if(rows.length>Math.min(limit,requested)) return invalid();
  const records=rows.map(marc=>record(marc,collection,account));
  // The MARC export supplies no hit count when the page is full.
  return {records,total:records.length < Math.min(limit,requested) ? records.length : null};
}
