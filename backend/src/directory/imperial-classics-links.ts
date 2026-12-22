export const imperialClassicsKey = "japan_imperial_classics";
export const imperialClassicsOrigin = "https://db2.sido.keio.ac.jp";
export const imperialSearchPath = "/kanseki/search_bib_result";

export function imperialCopy(id:string) {
  if (!/^\d{6}(?:_\d{1,5})?$/u.test(id)) return null;
  const path = "/kanseki/bib_detail?bibid="+id;
  return {id,path,url:imperialClassicsOrigin+path};
}
export function imperialManifestUrl(id:string, value:unknown) {
  if (!imperialCopy(id) || typeof value!=="string") return null;
  const prefix=imperialClassicsOrigin+"/iiif/manifests/kanseki/"+id+"/"+id+"-";
  return value.startsWith(prefix) && /^\d{3}\/manifest\.json$/u.test(value.slice(prefix.length)) ? value : null;
}
export function imperialRequestPath(query:string) {
  return imperialCopy(query)?.path ?? imperialSearchPath+"?"+new URLSearchParams({search_type:"2",search_category:"catalog",keyword:query});
}
export function isImperialRequestPath(path:string) {
  const url=new URL(path,imperialClassicsOrigin);
  const keyword=url.searchParams.get("keyword");
  if(url.pathname===imperialSearchPath && keyword && keyword.trim()===keyword && Array.from(keyword).length<=100 && !/[\p{Cc}]/u.test(keyword))
    return imperialRequestPath(keyword)===path;
  return imperialCopy(url.searchParams.get("bibid")??"")?.path===path;
}
