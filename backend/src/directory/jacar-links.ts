export const jacarKey="jacar_finding_aids";
export const jacarMofaScope="jacar_diplomatic_archives";
export const jacarSeriesUrl="https://www.mofa.go.jp/mofaj/annai/honsho/shiryo/info_03.html";
export const jacarExhibit="https://www.jacar.go.jp/topicsfromjacar/02_persons/index02_012.html";
export function jacarRecord(id:string) {
  return /^[ABC]\d{11}$/u.test(id) ? "https://www.jacar.archives.go.jp/das/meta/"+id : null;
}
export function jacarHolding(id:string) {
  return {A:"国立公文書館",B:"外務省外交史料館",C:"防衛省防衛研究所"}[id.charAt(0)];
}
export function jacarExcerptUrl(file:string) {
  return /^02_012_\d\d_\d\d_\d{4}\.pdf$/u.test(file) ? "https://www.jacar.go.jp/topicsfromjacar/pdf/"+file : null;
}
