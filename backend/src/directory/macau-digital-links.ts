export const macauOrigin = "https://libdigital.um.edu.mo";
export const macauCollections = {
  macau_ancient_deeds:{title:"古契約文書",name:"Chinese historical deeds",path:"/search/specific/dc-ancient-documents",home:"/ancient-documents",type:"dc-ancient-documents",records:"/ancient-documents/show/"},
  macau_china_books:{title:"Books on China Online, 16th – Early 20th Century (早期中國研究選輯, 十六至二十世紀初)",name:"Books on China Online",path:"/search/specific/dc-selected500",home:"/selected500/list/by-issue-date",type:"dc-selected500",records:"/selected500/show/"},
  macau_rare_books:{title:"古籍特藏 Rare Book Collection",name:"Rare Book Collection",path:"/special-collection/list/25",home:"/special-collection/list/25",type:"",records:"/special-collection/show/"},
  macau_republican_books:{title:"粵港澳民國時期圖書",name:"Republican-era Guangdong, Hong Kong and Macao books",path:"/special-collection/list/17",home:"/special-collection/list/17",type:"",records:"/special-collection/show/"},
} as const;
export type MacauKey = keyof typeof macauCollections;
export const isMacauKey=(key:unknown):key is MacauKey=>typeof key==="string" && Object.hasOwn(macauCollections,key);

export function macauPath(key:MacauKey,query:string) {
  const collection=macauCollections[key];
  const params=new URLSearchParams({q:query});
  if(collection.type){params.set("from",collection.home);params.set("type",collection.type);}
  return collection.path+"?"+params;
}

export function isMacauSearchPath(path:string) {
  const [endpoint,queryString]=path.split("?");
  const query=new URLSearchParams(queryString).get("q");
  return !!query?.trim() && query.length<=300 && !/[\p{Cc}]/u.test(query) &&
    (Object.keys(macauCollections) as MacauKey[]).some(key=>macauCollections[key].path===endpoint && path===macauPath(key,query));
}

export function macauRecord(key:MacauKey,id:string) {
  const valid=key==="macau_ancient_deeds" ? /^[1-9]\d{0,8}$/u.test(id) : key==="macau_china_books" ? /^b\d{7,10}[0-9x]$/u.test(id) : /^99\d{8,14}6306$/u.test(id);
  return valid ? macauOrigin+macauCollections[key].records+id : null;
}
