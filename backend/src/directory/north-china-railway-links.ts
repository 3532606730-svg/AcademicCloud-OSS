export const northChinaArchive = "https://codh.rois.ac.jp/north-china-railway/";
export const isRailwayPhotoId = (id:string) => /^\d{4}-\d{6}-\d+$/u.test(id) && id.length <= 18;
export function railwayPhotoLinks(id:string) {
  if (!isRailwayPhotoId(id)) return null;
  return {record:northChinaArchive+"photograph/"+id+".html",manifest:northChinaArchive+"manifest/"+id+".json",
    original:northChinaArchive+"iiif/original/"+id+".tif/full/800,/0/default.jpg"};
}
