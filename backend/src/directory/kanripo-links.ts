export const kanripoKey = "kanripo_classics";
export const kanripoRevision = "781711923e2ce6f82f6dacfb8576cd80774b7ec0";
export const kanripoProject = "https://github.com/kanripo";
export const kanripoLicence = "https://creativecommons.org/licenses/by-sa/4.0/";

export function kanripoClassUrl(nativeId:string, line:number) {
  const match = /^kanripo\/(KR[1-6][a-z]+)[0-9]{4}$/u.exec(nativeId);
  return match && Number.isSafeInteger(line) && line > 0
    ? kanripoProject+"/KR-Catalog/blob/"+kanripoRevision+"/KR/"+match[1]+".txt#L"+line : null;
}

export function isKanripoRecord(url:string, nativeId:string) {
  const match=/#L([1-9][0-9]{0,6})$/u.exec(url);
  return !!match && kanripoClassUrl(nativeId, Number(match[1])) === url;
}

const firstJuan:Readonly<Record<string,{title:string;edition:string;revision:string}>> = {
  KR2a0036:{title:"元史",edition:"文淵閣四庫全書",revision:"6ec254dddd2a037fd032c5374989773823cd3010"},
  KR2d0014:{title:"元朝祕史",edition:"四部叢刊",revision:"fc7cdd3d4d6eb143a6cb0f1d6e75ed9e298d20c6"},
};

export function kanripoFirstJuan(nativeId:string) {
  const id=nativeId.replace(/^kanripo\//u,"");
  const edition=Object.hasOwn(firstJuan,id) ? firstJuan[id] : undefined;
  return edition && nativeId==="kanripo/"+id ? {
    title:edition.title, label:edition.edition+"《"+edition.title+"》卷一",
    url:"https://raw.githubusercontent.com/kanripo/"+id+"/"+edition.revision+"/"+id+"_001.txt",
  } : null;
}
