export const contentdmCollections = {
  uwm_agsl_asia: { alias: "agsphoto", origin: "https://collections.lib.uwm.edu", iiif: "https://cdm17272.contentdm.oclc.org" },
  nccu_luo_papers: { alias: "lclma", origin: "https://cdm20070.contentdm.oclc.org", iiif: "https://cdm20070.contentdm.oclc.org" },
  nccu_republican_clips: { alias: "clips38", origin: "https://contentdm.lib.nccu.edu.tw", iiif: "https://cdm20070.contentdm.oclc.org" }
} as const;
export type ContentdmKey = keyof typeof contentdmCollections;
export function isContentdmKey(key: string): key is ContentdmKey { return Object.hasOwn(contentdmCollections, key); }
export const contentdmApi = "/digital/bl/dmwebservices/index.php";
export function contentdmCopy(key: ContentdmKey, id: string) {
  const {alias, origin, iiif} = contentdmCollections[key];
  const [name, pointer, extra] = id.split(":");
  if (name !== alias || extra !== undefined || !pointer || !/^(?:0|[1-9]\d{0,8})$/u.test(pointer)) return null;
  return { pointer, record: origin + "/digital/collection/" + alias + "/id/" + pointer,
    manifest: origin + "/iiif/2/" + id + "/manifest.json",
    canonical: iiif + "/iiif/" + id + "/manifest.json" };
}
export function contentdmImage(key: ContentdmKey, url: string) {
  const {alias, iiif} = contentdmCollections[key];
  const prefix = iiif + "/iiif/2/" + alias + ":";
  return url.startsWith(prefix) && /^(?:0|[1-9]\d{0,8})\/full\/!800,800\/0\/default\.jpg$/u.test(url.slice(prefix.length));
}
