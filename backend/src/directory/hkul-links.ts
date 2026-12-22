export const hkulOrigin = "https://digitalrepository.lib.hku.hk";

export const hkulCollections = {
  hkul_journal_titles: { path:"/hkjo", collectionId:"5h73qj41h", kind:"Journal", title:"Hong Kong Journals Online", native:"香港期刊在线 · 刊名目录",
    coverage:"HKUL journal-title catalogue. Search titles and issuing bodies. Open a journal at HKUL for its issues and access conditions." },
  hkul_merchant_collections: { path:"/hkcmc", collectionId:"vx027d97s", kind:"Collection", title:"Hong Kong Chinese Merchants Collection", native:"香港华商特藏 · 商号及个人子专藏",
    coverage:"Named subcollections displayed by HKUL. Search a merchant, firm or association by its catalogue name, then open the finding list at HKUL." },
  hkul_government_series: { path:"/hkgro", collectionId:"sx61ff51t", kind:"Collection", title:"Hong Kong Government Reports Online", native:"香港政府在线报告库 · 出版系列",
    coverage:"HKUL's government publication series, including the Blue Book and Gazette. Search by series title and dates. Individual reports are available in the library's catalogue." },
} as const;
export type HkulKey = keyof typeof hkulCollections;
export function isHkulKey(key:string): key is HkulKey { return Object.hasOwn(hkulCollections,key); }
export function hkulRecordUrl(key:HkulKey, id:string) {
  return /^[a-z0-9]{9}$/u.test(id) ? hkulOrigin + (hkulCollections[key].kind === "Journal" ? "/catalog/" : "/collection/") + id : null;
}
