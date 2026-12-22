export const bavariaKey = "bsb_east_asia";
export const bavariaPortal = "https://ostasien.digitale-sammlungen.de";
export const bavariaApi = "https://api.digitale-sammlungen.de";
export const bavariaId = /^bsb\d{8}$/u;
export const bavariaSelection = /^image:(bsb\d{8})\/([1-9]\d{0,4})$/u;

export function bavariaItem(id:string) {
  return bavariaId.test(id) ? bavariaPortal+"/view/"+id : null;
}
export function bavariaManifest(id:string) {
  return bavariaId.test(id) ? bavariaApi+"/iiif/presentation/v2/"+id+"/manifest" : null;
}
export const bavariaSru="https://bsb.alma.exlibrisgroup.com";
export const bavariaSruPath="/view/sru/49BVB_BSB";
export function bavariaTitlePath(query:string) {
  const literal=query.replace(/["\\*?^]/gu,"\\$&");
  return bavariaSruPath+"?"+new URLSearchParams({version:"1.2",operation:"searchRetrieve",recordSchema:"marcxml",maximumRecords:"40",query:'alma.title = "'+literal+'"'});
}
export function bavariaImage(id:string,url:string) {
  if(!bavariaId.test(id)) return false;
  const prefix=bavariaApi+"/iiif/image/v2/"+id+"_";
  return url.startsWith(prefix) && /^\d{5}(?:_[a-z])?\/full\/!900,900\/0\/default\.jpg$/u.test(url.slice(prefix.length));
}
