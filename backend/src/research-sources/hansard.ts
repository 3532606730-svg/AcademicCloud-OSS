import { createHash } from "node:crypto";
import { debateJson,hansardApi,hansardKey,hansardWebLink,historicEdition,parliamentAttribution,parliamentLicence } from "../directory/hansard-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest,type SourceRecord } from "./manifest.js";
import type { OfficialDocument } from "./official-documents.js";
import { ResearchSourceRequestError } from "./ports.js";

export const hansardEntry:GlobalDatabaseCatalogEntry = {
  key:hansardKey, name:"UK Parliament · Historic Hansard", nativeName:"英国国会议事录（Hansard）",
  region:"global", domain:"House of Commons and House of Lords debate headings, 1803–2010",
  officialPortalUrl:"https://hansard.parliament.uk/", provenanceTier:"academic_database", authModel:"free",
  defaultFederated:false,wireFormat:"json",
  authGuidance:parliamentAttribution+" Search covers indexed debate headings. Configured accounts can read individually rights-reviewed contributions. "+parliamentLicence,
  capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"partial",originalAccess:"partial",pageLocator:"unsupported",citationVerification:"partial"},
  manifest:validateSourceManifest({version:1,label:"UK Parliament · Historic Hansard",baseUrl:hansardApi,
    search:{method:"GET",path:"/search/debates.json",params:{"queryParameters.searchTerm":"{query}","queryParameters.startDate":"1803-01-01","queryParameters.endDate":"2010-12-31","queryParameters.take":"{pageSize}"},auth:{kind:"none"},pageSize:8,maxPages:1,pagination:{kind:"none"}},
    results:{items:"/Results",total:"/TotalResultCount",fields:{id:"/DebateSectionExtId",title:"/Title",date:"/SittingDate",container:"/House"}},
    licence:{cache:"none",fulltext:"licensed",aiProcessing:"allowed"}}),
};

const invalid = ():never=>{throw new ResearchSourceRequestError("invalid_response");};

export function hansardRecords(json:unknown,records:SourceRecord[]) {
  const batch=json as {Results?:Record<string,unknown>[];TotalResultCount?:number};
  if (!Array.isArray(batch?.Results) || !Number.isSafeInteger(batch.TotalResultCount) ||
      batch.TotalResultCount!<batch.Results.length || batch.Results.length!==records.length) return invalid();
  return records.map((record,index)=>{
    const item=batch.Results![index]!,link=debateJson(record.nativeId);
    if (!link || item.DebateSectionExtId!==record.nativeId || (item.House!=="Commons" && item.House!=="Lords") ||
        typeof item.SittingDate!=="string" || !/^\d{4}-\d{2}-\d{2}T00:00:00$/u.test(item.SittingDate)) return invalid();
    const date=item.SittingDate.slice(0,10);
    if(date<"1803-01-01" || date>"2010-12-31" || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10)!==date) return invalid();
    const edition=historicEdition(record.nativeId);
    return {...record,url:edition?.url??hansardWebLink(record.nativeId,item.House,date),date,container:edition?.citation??"House of "+item.House,
      originalConditions:{viewing:["Official debate record and transcript where available."],rights:[parliamentAttribution+" "+parliamentLicence]}};
  });
}

// Pin the entire official response, including any item-level rights or attribution notices.
// Hansard does not supply a per-record licence field. Third-party inserts and changed editions require fresh review.
const reviewedContributions:Readonly<Record<string,string>>=Object.freeze({
  "ffa5ba22-e9b4-47f9-abe5-dbca80318879":"c1fa3cee46f86bca4b0e25f0b96a552c0216e4106b8f9be5d6fbb27a6741a2e3",
  "c13ab96c-8ada-436b-9007-67c236967ca5":"2ec92a3629a9b2a05a52b685108f0697473ead3b41f86c3242682476dcde0055",
  "062f861e-acb2-4d82-9b48-2edd59c7942f":"0c3ad169d4da4aa86d2d868a6134c378b62e1065e7ddb8de8d92537827d60bb4",
});

export const reviewedHansardId = (id:string)=>Object.hasOwn(reviewedContributions,id);
export function readHansard(body:Buffer,json:Record<string,unknown>,id:string):OfficialDocument {
  const edition=historicEdition(id);
  const overview=json.Overview as Record<string,unknown>|undefined;
  if(!edition || !reviewedHansardId(id) || !overview || overview.ExtId!==id || typeof overview.Title!=="string" ||
      !Array.isArray(json.ChildDebates) || json.ChildDebates.length || !Array.isArray(json.Items) || !json.Items.length) return invalid();
  const items=json.Items.map(item=>{
    if (!item || typeof item!=="object" || item.ItemType!=="Contribution" || typeof item.Value!=="string" ||
        !(item.AttributedTo===null || typeof item.AttributedTo==="string")) return invalid();
    return [item.ItemType,item.AttributedTo,item.Value] as [string,string|null,string];
  });
  const hash=(value:string|Buffer)=>createHash("sha256").update(value).digest("hex");
  const responseSha256=hash(body);
  if (responseSha256!==reviewedContributions[id]) return invalid();
  // The verified mark-up consists solely of emphasis, note markers and printed-column milestones.
  const text=[edition.citation,parliamentAttribution,...items.map(([,speaker,value])=>{
    const words=value.replace(/<span id="\d+" class="column-number" data-column-number="(\d+)"><\/span>/gu," [col. $1] ")
      .replace(/<\/?(?:em|sup)>/gu,"").replace(/\s+/gu," ").trim();
    return speaker ? "Recorded under "+speaker.replace(/\s+/gu," ").trim()+"\n"+words : words;
  })].join("\n\n");
  return {nativeId:id,title:overview.Title,text,licence:{kind:"OPL-3.0",url:parliamentLicence,attribution:parliamentAttribution},responseSha256,textSha256:hash(text)};
}
