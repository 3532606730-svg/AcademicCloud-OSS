export const juyanKey="ihp_juyan_slips";
export const juyanCharacterScope="ihp_juyan_union_characters";
export const juyanOrigin="https://wcd-ihp.ascdc.sinica.edu.tw";
export const juyanSite=juyanOrigin+"/woodslip/";
export const singleHan=(value:string)=>/^\p{Script=Han}$/u.test(value);
export const characterPrefix="character:";
export function juyanSearchPath(query:string) {
  const character=query.startsWith(characterPrefix);
  const term=character ? query.slice(characterPrefix.length) : query;
  if(!term.trim() || term.length>300 || /[\p{Cc}]/u.test(term) || character && !singleHan(term)) return null;
  return "/woodslip/result.php?"+new URLSearchParams(character?{annotation_search:term}:{search:term});
}

export function isJuyanPath(path:string) {
  const params=new URLSearchParams(path.split("?")[1]);
  const term=params.get("search")??(characterPrefix+(params.get("annotation_search")??""));
  return juyanSearchPath(term)===path;
}

export const juyanRecord=(id:string)=>/^H\d{5}$/u.test(id) ? juyanSite+"item.php?id1="+id : null;
