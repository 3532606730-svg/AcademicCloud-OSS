import type {ExhibitCatalogue} from "../../backend/src/research-sources/data/optional";
import dataset from "../../backend/src/research-sources/data/jacar-excerpts.json";
import {jacarExcerptUrl} from "../../backend/src/directory/jacar-links.ts";
const selected:ExhibitCatalogue=dataset;
export default function JacarPages({id,files,zh}:{id:string;files:{label:string;url:string}[];zh:boolean}){
  const official=selected.rows.find(row=>row.id===id);
  if(!official)return null;
  const supplied=new Set(files.map(f=>f.url));
  return <div>{official.pages.map(p=>{
    const url=jacarExcerptUrl(p.file);
    return url && supplied.has(url) ? <span key={url}> <a href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
      {zh ? "馆方选页 · 第 "+p.number+" 幅" : "Exhibition scan "+p.number}</a></span> : null;
  })}</div>;
}
