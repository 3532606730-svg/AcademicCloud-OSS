import { discoveryOrigin,discoveryRecord,discoverySeries,type DiscoveryKey } from "../directory/discovery-archive-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest,type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

export const discoveryEntries:GlobalDatabaseCatalogEntry[]=(Object.keys(discoverySeries) as DiscoveryKey[]).map(key=>{
  const scope=discoverySeries[key];
  return {key,name:"The National Archives, Kew · "+scope.english,nativeName:"英国国家档案馆 · "+scope.native,
    region:"global",domain:scope.series+" at The National Archives, Kew, "+scope.first+"–"+scope.last,officialPortalUrl:discoveryRecord(scope.seriesId)!,
    provenanceTier:"academic_database",authModel:"free",defaultFederated:false,wireFormat:"json",
    authGuidance:"Contains public sector information licensed under the Open Government Licence v3.0. Discovery searches archival descriptions. Original access and third-party rights are stated on each record.",
    capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",originalAccess:"partial",pageLocator:"unsupported",citationVerification:"partial"},
    manifest:validateSourceManifest({version:1,label:"Discovery · "+scope.series,baseUrl:discoveryOrigin,
      search:{method:"GET",path:"/API/search/v1/records",params:{"sps.recordSeries":scope.series,"sps.recordRepositories":"66",
        "sps.dateFrom":scope.first+"-01-01","sps.dateTo":scope.last+"-12-31","sps.searchQuery":"{query}","sps.page":"1","sps.resultsPageSize":"{pageSize}","sps.returnHighlighted":"false"},
        auth:{kind:"none"},pageSize:8,maxPages:1,pagination:{kind:"none"}},
      results:{items:"/records",total:"/count",fields:{id:"/id",title:"/title",date:"/coveringDates",container:"/reference"}},
      licence:{cache:"none",fulltext:"link",aiProcessing:"allowed"}})};
});

// The response may also describe holdings of other archives. Check series, membership and dates before attributing any match.
export function discoveryRecords(key:DiscoveryKey,json:unknown,records:SourceRecord[]) {
  const scope=discoverySeries[key];
  const batch=json as {count?:number;records?:Record<string,unknown>[]};
  if(!Number.isSafeInteger(batch?.count) || !Array.isArray(batch.records) || batch.count!<batch.records.length ||
      batch.records.length!==records.length) throw new ResearchSourceRequestError("invalid_response");
  return records.map((row,index)=>{
    const item=batch.records![index]!,ref=row.container,link=discoveryRecord(row.nativeId);
    if(!link || row.nativeId!==item.id || !ref?.startsWith(scope.series+"/") || !/^[0-9A-Z/ -]+$/u.test(ref.slice(scope.series.length+1)) ||
       item.department!==scope.series.split(" ")[0] || !Array.isArray(item.heldBy) || !item.heldBy.includes("The National Archives, Kew") ||
       item.source!==(row.nativeId.startsWith("C")?"100":"200") || typeof item.numStartDate!=="number" || typeof item.numEndDate!=="number" ||
       item.numStartDate<=0 || item.numEndDate<item.numStartDate || item.numEndDate<scope.first*10000+101 || item.numStartDate>scope.last*10000+1231)
      throw new ResearchSourceRequestError("invalid_response");
    return {...row,url:link,originalConditions:{viewing:["Check reading-room, digital access or copying conditions on the archive record."],
      rights:["Contains public sector information licensed under the Open Government Licence v3.0. Images and third-party material have separate conditions."]}};
  });
}
