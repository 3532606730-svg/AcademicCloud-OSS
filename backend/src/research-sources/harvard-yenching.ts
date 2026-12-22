import { isDeepStrictEqual } from "node:util";
import { display, list, parseMarcXml, values, vernacular, type MarcRecord } from "./marcxml.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceManifestV1, type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

const origin = "https://hvd.alma.exlibrisgroup.com";
const path = "/view/sru/01HVD_INST";
const limit = 8;
const descriptions = [
  { key:"harvard_yenching_collectanea", label:"哈佛燕京中文善本 · 丛书子集", name:"Chinese Rare Books — Collectanea",
    series:"Harvard-Yenching Library Chinese Rare Books Digitization Project-Collectanea", portal:"https://curiosity.lib.harvard.edu/chinese-rare-books" },
  { key:"harvard_yenching_rubbings", label:"哈佛燕京中文拓片", name:"Chinese Rubbings",
    series:"Harvard Yenching Library Chinese rubbings digitization project", portal:"https://curiosity.lib.harvard.edu/chinese-rubbings-collection" },
  { key:"harvard_yenching_republic", label:"哈佛燕京民国时期文献", name:"Chinese Republican Period",
    series:"Harvard Yenching Library Chinese Republican Period (1911-1949) digitization project", portal:"https://library.harvard.edu/collections/chinese-republican-period-collection-0" },
];

export const harvardCatalogEntries: GlobalDatabaseCatalogEntry[] = descriptions.map(source=>({
  key:source.key, name:"Harvard-Yenching Library — " + source.name, nativeName:source.label,
  region:source.key==="harvard_yenching_republic"?"chinese":"classical_chinese", domain:"Title search within Harvard's named digitization project: "+source.series,
  provenanceTier:"academic_database", authModel:"free", defaultFederated:false, wireFormat:"feed_xml",
  officialPortalUrl:source.portal, authGuidance:"Harvard Library open metadata. Check each copy in HOLLIS for image availability, access and reuse conditions.",
  capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",
    originalAccess:"partial",pageLocator:"unsupported",citationVerification:"partial"},
  manifest:validateSourceManifest({
    version:1,label:"Harvard-Yenching "+source.name,baseUrl:origin,
    search:{method:"GET",path,params:{version:"1.2",operation:"searchRetrieve",recordSchema:"marcxml",maximumRecords:"{pageSize}",query:"{query}"},
      pageSize:limit,maxPages:1,pagination:{kind:"none"},auth:{kind:"none"}},
    results:{items:"/records/record",total:"/numberOfRecords",fields:{id:"/recordIdentifier",title:"/recordData/record/datafield"}},
    licence:{cache:"none",fulltext:"link",aiProcessing:"allowed"},
  }),
}));

export function harvardCollection(key:string) {
  return descriptions.find(item=>item.key===key);
}

export function harvardManifestCollection(manifest:SourceManifestV1) {
  const entry = manifest.baseUrl===origin && harvardCatalogEntries.find(item=>isDeepStrictEqual(item.manifest,manifest));
  return entry ? harvardCollection(entry.key) : undefined;
}

type Collection = typeof descriptions[number];

export function harvardTitlePath(collection:Collection, title:string, rows:number) {
  const literal = title.replace(/["\\*?^]/gu,"\\$&");
  return path+"?"+new URLSearchParams({version:"1.2",operation:"searchRetrieve",recordSchema:"marcxml",
    maximumRecords:String(Math.min(limit,rows)),query:'alma.series == "'+collection.series+'" AND alma.title = "'+literal+'"'});
}

interface Row { recordSchema?: string; recordIdentifier?: string; recordData?:{record?:MarcRecord} }
const invalid = ():never=>{throw new ResearchSourceRequestError("invalid_response");};

function readRecord(row:Row,collection:Collection,sourceAccountId:string):SourceRecord {
  const marc=row?.recordData?.record, id=row?.recordIdentifier;
  if (!marc || marc["@_xmlns"]!=="http://www.loc.gov/MARC21/slim" || row.recordSchema!=="marcxml" || typeof id!=="string" || !/^99\d{12,20}3941$/u.test(id)
    || !list(marc.controlfield).some(f=>f["@_tag"]==="001" && f["#text"]===id)) return invalid();
  const fields=list(marc.datafield);
  if (!fields.some(f=>f["@_tag"]==="830" && values(f,"a").some(v=>v.replace(/\.$/u,"")===collection.series))) return invalid();
  const main=vernacular(fields,"245")[0], title=["a","b","n","p"].flatMap(code=>values(main,code)).map(display).filter(Boolean).join(" ");
  if (!title) return invalid();
  const imprint=vernacular(fields,"264")[0] ?? vernacular(fields,"260")[0];
  const date=display(values(imprint,"c")[0]);
  const publisher=values(imprint,"b").map(display).filter(Boolean).join(" ");
  const edition=vernacular(fields,"250").flatMap(f=>values(f,"a")).map(display);
  const rubbing=collection.key==="harvard_yenching_rubbings";
  // In rubbings both the inscription's date and a later impression may be catalogued.
  const notes=rubbing ? vernacular(fields,"500").slice(0,4).flatMap(f=>values(f,"a")).map(display) : [];
  const container=[...edition,publisher==="s.n." || publisher==="s.n" ? null : publisher,rubbing?date:null,...notes].filter(Boolean).join(" · ");
  return {sourceAccountId,nativeId:id,title,creators:values(main,"c").map(v=>display(v) ?? v),date:rubbing?null:date,
    doi:null,snippet:null,container:container||null,url:"https://id.lib.harvard.edu/alma/"+id+"/catalog"};
}

export function parseHarvardRecords(body:Buffer,collection:Collection,sourceAccountId:string):{records:SourceRecord[];total:number} {
  if (body.length>1024*1024) return invalid();
  try {
    const response=parseMarcXml(body).searchRetrieveResponse;
    if (response?.["@_xmlns"]!=="http://www.loc.gov/zing/srw/" || response.version!=="1.2" || response.diagnostics
      || typeof response.numberOfRecords!=="string" || !/^\d{1,12}$/u.test(response.numberOfRecords)) return invalid();
    const total=Number(response.numberOfRecords);
    const rows=list<Row>(response.records?.record);
    if (rows.length>limit || rows.length>total || total>0 && !rows.length) return invalid();
    return {total,records:rows.map(row=>readRecord(row,collection,sourceAccountId))};
  } catch {return invalid();}
}
