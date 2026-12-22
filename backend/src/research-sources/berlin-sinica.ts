import { ResearchSourceRequestError } from "./ports.js";
import { isDeepStrictEqual } from "node:util";
import { berlinCopy, berlinOaiOrigin, berlinSinicaKey, berlinSinicaPortal } from "../directory/berlin-sinica-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceManifestV1, type SourceRecord } from "./manifest.js";

export const berlinSinica: GlobalDatabaseCatalogEntry = {
  key:berlinSinicaKey, name:"Berlin State Library — Sinica", nativeName:"柏林国家图书馆数字馆（Sinica）",
  officialPortalUrl:berlinSinicaPortal, region:"classical_chinese",
  domain:"Digitized Sinica at the Staatsbibliothek zu Berlin. Titles in original scripts, catalogue transliterations, imprints and item-level image rights.",
  provenanceTier:"academic_database", authModel:"free", defaultFederated:false, wireFormat:"local_snapshot",
  authGuidance: "Requires a separate local index. Staatsbibliothek zu Berlin, OAI-PMH set sinica. The 2,321 public catalogue records can be searched offline. Images are viewed at the library under each item's rights statement.",
  capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",
    originalAccess:"partial",pageLocator:"unsupported",citationVerification:"partial"},
  manifest:validateSourceManifest({version:1,label:"Staatsbibliothek zu Berlin — Sinica (OAI-PMH)",baseUrl:berlinOaiOrigin,
    search:{method:"GET",path:"/",params:{verb:"ListRecords",metadataPrefix:"oai_dc",set:"sinica"},pageSize:20,maxPages:1,pagination:{kind:"none"},auth:{kind:"none"}},
    results:{items:"/rows",fields:{id:"/id",title:"/titles/0"}},licence:{cache:"none",fulltext:"link",aiProcessing:"allowed"}}),
};

export function isBerlinSinicaManifest(manifest:SourceManifestV1) {
  return manifest.baseUrl === berlinOaiOrigin && isDeepStrictEqual(manifest,berlinSinica.manifest);
}

const normalize = (text:string) => text.normalize("NFKC").toLowerCase().normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu,"$1");

export async function searchBerlinSinica(query:string,limit:number,account:string) {
  const {default:catalogue}: {default:{rows:({id:string;titles:string[];creators:string[];dates:string[];publishers:string[];places:string[];languages:string[];rights:string[];types:string[];imageJpeg:boolean;resolverId:string|null})[]}} =await import("./data/berlin-sinica-20261205.json",{with:{type:"json"}});
  if (!catalogue.rows.length) throw new ResearchSourceRequestError("unavailable");
  const terms=normalize(query.trim()).split(/\s+/u).filter(Boolean);
  const records:SourceRecord[]=[];
  let total=0;
  if (!terms.length) return {total,records};
  for (const row of catalogue.rows) {
    const fields=[row.id,...row.titles,...row.creators,...row.publishers,...row.places,...row.dates,...row.languages].map(normalize);
    if (!terms.every(term=>fields.some(field=>field.includes(term)))) continue;
    total++;
    if (records.length>=limit) continue;
    const copy=berlinCopy(row.id);
    if (!copy || !row.titles.length) throw new Error("Sinica record has no catalogue identity");
    records.push({nativeId:row.id,sourceAccountId:account,title:row.titles.join(" · "),creators:[...new Set(row.creators)],doi:null,
      date:row.dates.join(" · ") || null,container:[...row.places,...row.publishers,...row.languages,row.id].join(" · "),snippet:null,url:copy.record,
      originalConditions:{viewing:row.types,rights:row.rights,...(row.resolverId && row.imageJpeg && {iiifManifestUrl:copy.manifest})}});
  }
  return {total,records};
}
