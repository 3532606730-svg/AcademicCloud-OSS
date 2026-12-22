export const emuseumKey = "nich_emuseum";
export const emuseumOrigin = "https://emuseum.nich.go.jp";
export const emuseumTerms = emuseumOrigin + "/about?langId=en";

export function emuseumRecord(id:string) {
  const match = /^emuseum:(\d{6})$/u.exec(id);
  return match ? emuseumOrigin + "/detail?langId=ja&webView=0&content_base_id=" + match[1] + "&content_part_id=0&content_pict_id=0" : null;
}

export function emuseumPath(query:string) {
  const record = emuseumRecord(query);
  if (record) return record.slice(emuseumOrigin.length);
  if (!query.trim() || query.length>100 || /[\p{Cc}]/u.test(query)) return null;
  return "/result?" + new URLSearchParams({langId:"ja",webView:"0",freeword:query});
}

export function isEmuseumPath(path:string) {
  const params = new URLSearchParams(path.split("?")[1]);
  const query = path.startsWith("/result?") ? params.get("freeword") : "emuseum:" + params.get("content_base_id");
  return !!query && emuseumPath(query)===path;
}

export function emuseumManifest(id:string, url:string) {
  const match = /^https:\/\/emuseum\.nich\.go\.jp\/iiifapi\/(\d{6})\d{3}\/manifest\.json$/u.exec(url);
  return !!match && id==="emuseum:"+match[1];
}
