export const cuhkArchiveOrigin = "https://archives.lib.cuhk.edu.hk";

export const cuhkFonds = {
  cuhk_land_deeds: { resource:"414", identifier:"0071_PER_Diqi_", name:"CUHK Land deeds collection", native:"香港中文大学土地契约文书 · 档案清册" },
  cuhk_cuba_letters: { resource:"457", identifier:"0086_PER_LeiBingxun_", name:"CUHK Chinese in Cuba · Luis Peng Fan papers", native:"古巴华侨华人档案 · 雷炳勳书信文件" },
} as const;
export type CuhkFondsKey = keyof typeof cuhkFonds;
export function isCuhkFonds(key:string):key is CuhkFondsKey { return Object.hasOwn(cuhkFonds,key); }
export function cuhkResourcePath(key:CuhkFondsKey) { return "/repositories/5/resources/"+cuhkFonds[key].resource; }
export function cuhkFindingListPath(key:CuhkFondsKey) {
  const params=new URLSearchParams([["q[]","*"],["op[]",""],["field[]","keyword"],["from_year[]",""],["to_year[]",""],["page_size","25"]]);
  return cuhkResourcePath(key)+"/search?"+params;
}
export function cuhkArchiveRecord(id:string) {
  return /^[1-9][0-9]{0,9}$/u.test(id) ? cuhkArchiveOrigin+"/repositories/5/archival_objects/"+id : null;
}
