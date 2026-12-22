export const bnfPelliotKey = "bnf_pelliot_chinois";
export const bnfPelliotDataset = "https://api.bnf.fr/fr/dumps-de-bnf-archives-et-manuscrits";

export function pelliotRecord(ark:string) {
  return /^cc\d+[a-z0-9]$/u.test(ark) ? "https://archivesetmanuscrits.bnf.fr/ark:/12148/"+ark+"/" : null;
}

export function nlcShelfmarkSearch(catalogueLine:string|null) {
  const shelf=/^Pelliot chinois (\d{4})(?:\b|$)/u.exec(catalogueLine ?? "")?.[1];
  return shelf && Number(shelf)>=2001 && Number(shelf)<=6040
    ? "http://read.nlc.cn/allSearch/searchList?searchType=10022&showType=1&pageNo=1&searchWord="+shelf : null;
}

export function pelliotImage(ark:string) {
  return /^btv1[bk][0-9a-z]+$/u.test(ark) ? "https://gallica.bnf.fr/ark:/12148/"+ark : null;
}
