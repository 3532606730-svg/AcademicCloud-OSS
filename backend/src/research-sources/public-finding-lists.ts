import { contentdmCollections, isContentdmKey } from "../directory/contentdm-links.js";
import { contentdmList } from "./contentdm.js";
import { dilaKey } from "../directory/dila-authority-links.js";
import { dilaPeople } from "./dila-authorities.js";
import { naojKey } from "../directory/naoj-rare-books-links.js";
import { naojPageList } from "./naoj-rare-books.js";
import { emuseumKey } from "../directory/emuseum-links.js";
import { emuseumList } from "./emuseum.js";
import { keioKey } from "../directory/keio-classics-links.js";
import { keioList } from "./keio-classics.js";
import { bavariaKey } from "../directory/bavarian-east-asia-links.js";
import { bavariaTransport,bavariaRequest,bavariaSearch } from "./bavarian-east-asia.js";
import { linglongIndex,linglongKey,womagKey } from "../directory/womens-periodicals-links.js";
import { columbiaSearch,womagPath,womagSearch } from "./womens-periodicals.js";
import { juyanKey } from "../directory/juyan-slips-links.js";
import { juyanRequest,parseJuyan } from "./juyan-slips.js";
import { isMacauKey,macauPath } from "../directory/macau-digital-links.js";
import { macauEntries,searchMacau } from "./macau-digital.js";
import { cuhkFindingListPath, isCuhkFonds } from "../directory/cuhk-archive-links.js";
import { hkulCollections, isHkulKey } from "../directory/hkul-links.js";
import { cuhkEntries, searchCuhkFindingAid } from "./cuhk-finding-aids.js";
import { hkulEntries, searchHkul } from "./hkul.js";
import type { SourceRecord } from "./manifest.js";
import { oaiPmhFindingLists } from "./oai-pmh.js";
import { sruFindingLists } from "./sru-catalog.js";
import { openAlexVenueFindingLists } from "./openalex-venues.js";
import { crossrefVenueFindingLists } from "./crossref-journals.js";
import { openScholarlyFindingLists } from "./open-scholarly-apis.js";

export type FindingList = {
  transport?:(query:string)=>{baseUrl:string;responseFormat:"feed_xml"|"json"|"catalog_html"};
  namespace:string;
  useStandardDedup?: true;
  path:(query:string)=>string;
  search:(body:Buffer,query:string,limit:number,account:string)=>{records:SourceRecord[];total:number|null};
};
/** Each registered catalogue performs one bounded request. HKUL and CUHK are filtered locally. */
const lists = new Map<string,FindingList>();
for (const key of Object.keys(contentdmCollections)) if (isContentdmKey(key)) lists.set(key,contentdmList(key));
lists.set(dilaKey,dilaPeople);
lists.set(naojKey,naojPageList);
lists.set(keioKey,keioList);
lists.set(emuseumKey,emuseumList);
lists.set(bavariaKey,{namespace:"bsb-east-asia",transport:bavariaTransport,path:bavariaRequest,search:bavariaSearch});
lists.set(linglongKey,{namespace:"columbia-linglong",path:()=>linglongIndex,search:columbiaSearch});
lists.set(womagKey,{namespace:"heidelberg-womag",path:womagPath,search:womagSearch});
lists.set(juyanKey,{namespace:"ihp-woodslip",path:juyanRequest,search:parseJuyan});
for (const entry of hkulEntries) {
  const key=entry.key;
  if(isHkulKey(key)) lists.set(key,{namespace:"hkul",path:()=>hkulCollections[key].path,
    search:(body,query,limit,account)=>searchHkul(body,key,query,limit,account)});
}
for (const entry of cuhkEntries) {
  const key=entry.key;
  if(isCuhkFonds(key)) lists.set(key,{namespace:"cuhk",path:()=>cuhkFindingListPath(key),
    search:(body,query,limit,account)=>searchCuhkFindingAid(body,key,query,limit,account)});
}
for (const {key} of macauEntries) if (isMacauKey(key)) {
  lists.set(key,{namespace:macauCollectionsNamespace(key),path:query=>macauPath(key,query),search:(body,query,limit,account)=>searchMacau(body,key,query,limit,account)});
}
function macauCollectionsNamespace(key:string) {
  if(key==="macau_ancient_deeds") return "umac-deed";
  if(key==="macau_china_books") return "umac-china-books";
  return "umac-alma";
}
for (const map of [oaiPmhFindingLists, sruFindingLists, openAlexVenueFindingLists, crossrefVenueFindingLists, openScholarlyFindingLists]) {
  for (const [key, handler] of map.entries()) lists.set(key, handler);
}
export function publicFindingList(key:string) { return lists.get(key); }
