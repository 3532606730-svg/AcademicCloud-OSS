export const naojKey="naoj_rare_books";
export const kokusho="https://kokusho.nijl.ac.jp";
export const naojPortal="https://library.nao.ac.jp/kichou/";
export const naojList="/page/list-tenmondai.html";
export const naojSelection=/^page:(\d{9})\/([1-9]\d{0,4})$/u;
export function naojCopy(id:string){
  if(!/^\d{9}$/u.test(id))return null;
  const record=kokusho+"/biblio/"+id;
  return {record,manifest:record+"/manifest"};
}
