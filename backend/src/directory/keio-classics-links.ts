export const keioKey="keio_chinese_classics";
export const keioHub="https://objecthub.keio.ac.jp";
export const keioLibrary="https://dcollections.lib.keio.ac.jp";
export const keioCollectionPath="/en/koh_dl/dataset?id=18&langcode=en&type=json";
export const keioRights="https://www.lib.keio.ac.jp/mita/files/Terms_of_Service.pdf";

export function keioCopy(id:string) {
  const m=/^keio:(\d{1,10}):([a-z0-9]+(?:[-_][a-z0-9]+)*)$/u.exec(id);
  if(!m || m[2]!.length>90) return null;
  const code=m[2]!;
  return {hub:keioHub+"/en/object/"+m[1],record:keioLibrary+"/ja/kanseki/"+code,
    manifest:keioLibrary+"/sites/default/files/iiif/KAN/"+code.toUpperCase()+"/manifest.json",code};
}
