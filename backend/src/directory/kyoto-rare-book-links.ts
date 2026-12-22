export const kyotoBooksKey = "kyoto_chinese_rare_books";
export const kyotoArchive = "https://rmda.kulib.kyoto-u.ac.jp";

export function kyotoBookLinks(id: string) {
  if (!/^RB\d{8}$/u.test(id)) return null;
  return {
    record: kyotoArchive + "/item/" + id,
    manifest: kyotoArchive + "/iiif/metadata_manifest/" + id + "/manifest.json",
  };
}
