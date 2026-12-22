export const taipeiPalaceKey = "taipei_palace_open_data";
export const taipeiPalaceOrigin = "https://digitalarchive.npm.gov.tw";
export const palaceSearchPath = "/opendata/Pub/Search";

export function palaceObject(id: string) {
  const parts = /^([PUX])-([1-9]\d{0,8})$/u.exec(id);
  if (!parts) return null;
  const [,department,number] = parts;
  const path = `/opendata/Pub/Detail/${number}?dep=${department}&mode=full`;
  const manifest = `${taipeiPalaceOrigin}/Integrate/GetJson?cid=${number}&dept=${department}`;
  return {id, path, record:taipeiPalaceOrigin + path, manifest, department, number};
}

export function palaceObjectFromPath(path: string) {
  const parts = /^\/opendata\/Pub\/Detail\/([1-9]\d{0,8})\?dep=([PUX])&mode=full$/u.exec(path);
  return parts ? palaceObject(parts[2] + "-" + parts[1]) : null;
}

export function palaceRequestPath(query: string) {
  return palaceObject(query)?.path ?? palaceSearchPath + "?" + new URLSearchParams({SearchContent:query});
}
