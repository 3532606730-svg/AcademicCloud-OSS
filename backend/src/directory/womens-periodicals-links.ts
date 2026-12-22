export const linglongKey="columbia_linglong";
export const womagKey="heidelberg_womag";
export const columbiaSite="https://online-exhibitions.library.columbia.edu";
export const linglongIndex="/exhibits/show/linglong/collection/index";
export const womagSite="https://ecpo.cats.uni-heidelberg.de";
const magazinePath="/frauenzeitschriften/public/magazine/";
export const womagHome=womagSite+"/frauenzeitschriften/";
export const journals=[
  {id:"1",title:"婦女時報",aliases:["婦女時報","妇女时报","Funü Shibao"],start:1911,end:1917},
  {id:"2",title:"女子世界",aliases:["女子世界","Nüzi Shijie"],start:1904,end:1907},
  {id:"3",title:"玲瓏",aliases:["玲瓏","玲珑","Linglong","Ling long"],start:1931,end:1937},
  {id:"4",title:"婦女雜誌",aliases:["婦女雜誌","妇女杂志","Funü Zazhi"],start:1915,end:1931},
] as const;
export function womagQuery(query:string){
  const text=query.normalize("NFKC").toLowerCase().trim();
  for(const journal of journals){
    const alias=journal.aliases.find(value=>text.startsWith(value.toLowerCase()));
    if(!alias) continue;
    const rest=text.slice(alias.length).trim();
    const match=/^(\d{4})年?(?:\s*(?:第|issue\s*)?(\d{1,3})(?:期)?)?$/iu.exec(rest);
    if(!match || Number(match[1])<journal.start || Number(match[1])>journal.end) return null;
    return {journal,year:match[1]!,number:match[2]?Number(match[2]):null};
  }
  return null;
}
export function womagListPath(journal:string,year:string) {return magazinePath+"issue.php?magazin_id="+journal+"&year="+year;}
export function isWomagListPath(path:string) {
  const p=new URLSearchParams(path.split("?")[1]),id=p.get("magazin_id"),year=p.get("year");
  const journal=journals.find(j=>j.id===id);
  return !!journal && !!year && /^\d{4}$/u.test(year) && Number(year)>=journal.start && Number(year)<=journal.end && path===womagListPath(journal.id,year);
}
export function womagIssue(nativeId:string){
  const m=/^([1-4]):(\d{4}):([1-9]\d{0,6}):(\d{1,3}(?:[-/]\d{1,3})?[A-Z]?)$/u.exec(nativeId);
  if(!m||!isWomagListPath(womagListPath(m[1]!,m[2]!)))return null;
  return womagSite+magazinePath+"issue_detail.php?"+new URLSearchParams({magazin_id:m[1]!,year:m[2]!,issue_id:m[3]!,issue_number:m[4]!});
}
export function columbiaIssue(nativeId:string){
  return /^linglong_193[1-7]_(?:[0-2]\d{2}[AB]?)$/u.test(nativeId) ? "https://archive.org/details/"+nativeId : null;
}
