import { ResearchSourceRequestError } from "./ports.js";
import { kanripoClassUrl, kanripoFirstJuan, kanripoLicence } from "../directory/kanripo-links.js";
import type { SourceRecord } from "./manifest.js";

type CatalogueRow = [id:string, line:number, title:string, era:string, creator:string, responsibility:string, extent:string, source:string, witnesses:string];
const normalize = (value:string) => value.normalize("NFKC").trim().toLowerCase();

export async function searchKanripo(query:string,limit:number,account:string) {
  const {default:catalogue}: {default:{rows:((string|number)[])[]}} =await import("./data/kanripo-78171192.json",{with:{type:"json"}});
  if (!catalogue.rows.length) throw new ResearchSourceRequestError("unavailable");
  const terms=normalize(query).split(/\s+/u).filter(Boolean);
  const matches:{row:CatalogueRow;rank:number}[]=[];
  if(!terms.length) return {records:[],total:0};
  for (const row of catalogue.rows as CatalogueRow[]) {
    const [id,,title,era,creator,responsibility,extent,source,witnesses]=row;
    const nativeId="kanripo/"+id;
    const editionTitle=kanripoFirstJuan(nativeId)?.title;
    const titles=[title,...(editionTitle?[editionTitle]:[])].map(normalize);
    const fields=[normalize(nativeId),...titles,...[era,creator,responsibility,extent,source,witnesses].map(normalize)];
    if (!terms.every(term=>fields.some(field=>field.includes(term)))) continue;
    const rank=terms.length===1 && [id.toLowerCase(),...titles].includes(terms[0]!) ? 0 : titles.some(t=>terms.every(term=>t.includes(term))) ? 1 : 2;
    matches.push({row,rank});
  }
  matches.sort((a,b)=>a.rank-b.rank);
  const records:SourceRecord[]=matches.slice(0,limit).map(({row})=>{
    const [id,line,title,era,creator,responsibility,extent,source,witnesses]=row,nativeId="kanripo/"+id;
    const edition=kanripoFirstJuan(nativeId);
    return {sourceAccountId:account,nativeId,title,creators:creator?[creator]:[],date:era||null,
      container:[id,responsibility,extent,source,witnesses].filter(Boolean).join(" · "),
      doi:null,snippet:null,url:kanripoClassUrl(nativeId,line),originalConditions:{
        rights:["Kanseki Repository · CC BY-SA 4.0 · "+kanripoLicence],
        viewing:["Project edition catalogue. Witness codes identify catalogued editions. Consult individual holdings for text or image access."],
        ...(edition?{files:[{label:edition.label,url:edition.url}]}:{}),
      }};
  });
  return {records,total:matches.length};
}
