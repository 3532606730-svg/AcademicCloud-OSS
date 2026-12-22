export const tohoBooksKey="kyoto_toho_books";
export const tohoUnionScope="kyoto_toho_union_subset";
export const tohoTrial="https://toho-iiif-nextjs.vercel.app";
export function tohoLinks(id:string) {
  if(!/^[A-Z]+[0-9]{3}[A-Z]?$/u.test(id)) return null;
  return {viewer:tohoTrial+"/viewer?book="+id,manifest:tohoTrial+"/manifest/"+id+"/manifest.json"};
}
export function tohoIdentity(nativeId:string) {
  const match=/^([A-Z]+[0-9]{3}[A-Z]?)(?::([0-9]{7}))?$/u.exec(nativeId);
  return match ? { book:match[1]!,union:match[2]??null } : null;
}
export function tohoUnionRecord(number:string) {
  return /^\d{7}$/u.test(number) ? "http://kanji.zinbun.kyoto-u.ac.jp/kanseki?record=data/FA019705/tagged/"+number+".dat&back=1" : null;
}
