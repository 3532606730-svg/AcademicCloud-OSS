import { isDeepStrictEqual } from "node:util";
import { parseHTML } from "linkedom";
import { hkulCollections, hkulOrigin, hkulRecordUrl, isHkulKey, type HkulKey } from "../directory/hkul-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceManifestV1, type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

const rights = "The University of Hong Kong Libraries. Credited educational use; commercial use requires prior permission. Check individual materials at HKUL.";
export const hkulEntries:GlobalDatabaseCatalogEntry[] = (Object.keys(hkulCollections) as HkulKey[]).map(key => {
  const collection = hkulCollections[key];
  return {key, name:collection.title, nativeName:collection.native, region:"classical_chinese", domain:collection.coverage,
    officialPortalUrl:hkulOrigin+collection.path, authModel:"free", provenanceTier:"academic_database", defaultFederated:false, wireFormat:"webpage_html",
    authGuidance:collection.coverage+" "+rights,
    capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",
      originalAccess:"partial",pageLocator:"unsupported",citationVerification:"partial"},
    manifest:validateSourceManifest({version:1,label:collection.title,baseUrl:hkulOrigin,
      search:{method:"GET",path:collection.path,params:{},pageSize:8,maxPages:1,pagination:{kind:"none"},auth:{kind:"none"}},
      results:{items:collection.kind==="Journal"?"/itemsData/response/docs":"/subCollection",fields:{id:"/id",title:"/title_tesim/0"}},
      licence:{cache:"none",fulltext:"link",aiProcessing:"allowed"}})};
});

export function hkulManifest(manifest:SourceManifestV1):HkulKey|null {
  if (manifest.baseUrl !== hkulOrigin) return null;
  const entry = hkulEntries.find(item => isDeepStrictEqual(item.manifest,manifest));
  return entry && isHkulKey(entry.key) ? entry.key : null;
}

const invalid = ():never => { throw new ResearchSourceRequestError("invalid_response"); };
const strings = (value:unknown):string[] => Array.isArray(value) && value.length<=40 &&
  value.every(v=>typeof v==="string" && v.length<=2000) ? value.map(v=>v.trim()).filter(Boolean) : [];
const normalize = (value:string) => value.normalize("NFKC").replace(/\s+/gu," ").trim().toLowerCase();

export function searchHkul(body:Buffer, key:HkulKey, query:string, limit:number, account:string) {
  const collection=hkulCollections[key];
  const {document} = parseHTML(body.toString("utf8"));
  const payload = document.querySelector('script#__NEXT_DATA__[type="application/json"]')?.textContent;
  if (!payload) return invalid();
  let data;
  try { data=JSON.parse(payload); } catch { return invalid(); }
  const p=data?.props?.pageProps;
  const parent=p?.collectionData?.response?.docs;
  if (data?.page !== collection.path || p?.error !== "" || p.collectionId !== collection.collectionId ||
      !Array.isArray(parent) || parent.length!==1 || parent[0]?.id!==collection.collectionId ||
      parent[0].visibility_ssi!=="open" || !strings(parent[0].collection_pathname_id_0_ssim).includes(collection.collectionId) ||
      !strings(parent[0].has_model_ssim).includes("Collection")) return invalid();
  const journals=collection.kind==="Journal", response=p.itemsData?.response;
  const rows:unknown=journals ? response?.docs : p.subCollection;
  if (!Array.isArray(rows) || rows.length===0 || rows.length>300 || (journals && (response.start!==0 || response.numFound!==rows.length))) return invalid();
  const records:SourceRecord[]=[];
  const seen=new Set<string>();
  const terms=normalize(query).split(" ").filter(Boolean);
  let total=0;
  for (const row of rows) {
    const id=row?.id, titles=strings(row?.title_tesim);
    const url=typeof id==="string" && hkulRecordUrl(key,id);
    if (!url || seen.has(id) || !titles.length || !strings(row.has_model_ssim).includes(collection.kind) ||
        !strings(row.collection_pathname_id_0_ssim).includes(collection.collectionId) ||
        (!journals && !strings(row.collection_pathname_id_1_ssim).includes(id))) return invalid();
    seen.add(id);
    if (row.visibility_ssi!=="open") continue;
    const creators=strings(row.creator_tesim);
    const fields=[...titles,...creators,id].map(normalize);
    if (!terms.length || !terms.every(term=>fields.some(value=>value.includes(term)))) continue;
    total++;
    if (records.length<limit) records.push({sourceAccountId:account,nativeId:id,title:titles.join(" · "),creators,date:null,
      container:collection.title,doi:null,snippet:null,url,originalConditions:{rights:[rights],viewing:[collection.coverage]}});
  }
  return {records,total};
}
