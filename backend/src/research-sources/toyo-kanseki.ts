import { isDeepStrictEqual } from "node:util";
import { toyoKansekiKey, toyoKansekiOrigin, toyoOriginalUrl, toyoRecordUrl } from "../directory/toyo-kanseki-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceManifestV1, type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

export const toyoKanseki: GlobalDatabaseCatalogEntry = {
  key:toyoKansekiKey, name:"Toyo Bunko Chinese Classical Books Catalogue", nativeName:"东洋文库 · 漢籍データベース",
  region:"classical_chinese", provenanceTier:"academic_database", authModel:"free", wireFormat:"json", defaultFederated:false,
  officialPortalUrl:toyoKansekiOrigin, domain:"Chinese classical books held by the Toyo Bunko. Search by title or creator; look up a nine-digit catalogue ID to verify an edition and its shelfmark.",
  authGuidance:"Public catalogue metadata from the Toyo Bunko. Some copies have a digitization; the library requires inquiries for secondary image use. https://kanseki.toyobunko-lab.jp/about",
  capabilities:{ bibliographicSearch:"supported", abstractRetrieval:"unsupported", fulltextSearch:"unsupported", fulltextRead:"unsupported",
    originalAccess:"partial", pageLocator:"unsupported", citationVerification:"partial" },
  manifest:validateSourceManifest({
    version:1, label:"Toyo Bunko Chinese classical books",baseUrl:toyoKansekiOrigin,
    search:{method:"GET",path:"/api/search",params:{q:"{query}",page:"{page}",size:"{pageSize}"},pageSize:8,pagination:{kind:"page",first:1},maxPages:1,auth:{kind:"none"}},
    results:{items:"/results",total:"/totalResults",fields:{id:"/id/raw",title:"/ti/raw"}},
    licence:{fulltext:"link",aiProcessing:"allowed",cache:"none"}
  })
};

export function isToyoManifest(manifest: SourceManifestV1) {
  return manifest.baseUrl === toyoKansekiOrigin && isDeepStrictEqual(manifest,toyoKanseki.manifest);
}
export function toyoPath(query: string, limit: number) {
  return toyoRecordUrl(query) ? "/api/item/" + query : "/api/search?" + new URLSearchParams({q:query,page:"1",size:String(Math.min(limit,8))});
}

type Fields = Record<string,unknown>;
const obj = (v:unknown):Fields => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Fields : {};
const text = (v:unknown) => typeof v === "string" ? v.trim().slice(0,800) : "";
const list = (v:unknown):unknown[] => Array.isArray(v) ? v.slice(0,20) : [];
const invalid = ():never => { throw new ResearchSourceRequestError("invalid_response"); };

function copyRecord(fields: Fields, accountId: string): SourceRecord {
  const id=text(fields.id), url=toyoRecordUrl(id), title=text(fields.ti);
  if (!url || !title) return invalid();
  const creators = list(fields["編著者事項"]).map(value=>{
    const row=obj(value);
    return [row["朝代"],row["氏名"],row["著述形態"]].map(text).filter(Boolean).join(" ");
  }).filter(Boolean);
  const titles = list(obj(fields["書名巻数事項"]).titles).map(value=>{
    const row=obj(value);
    return [row["書名"],row["巻数"]].map(text).filter(Boolean).join("");
  }).filter(Boolean);
  const imprint = obj(fields["出版事項"]);
  const edition = list(imprint.publications).map(value=>{
    const row=obj(value);
    return ["対象箇所","出版年","出版地出版者","本文系統","出版形態","蔵版者"].map(key=>text(row[key])).filter(Boolean).join(" ");
  }).filter(Boolean);
  const volumes = list(fields["冊数一覧"]).map(value=>{
    const row=obj(value), count=text(row["冊数"]); return [count && count+"册", text(row["冊数注記"])].filter(Boolean).join(" ");
  }).filter(Boolean);
  const mark=text(fields.si), owner=text(fields.se_full);
  const locator=[mark && "請求記号 "+mark, ...titles,...edition,text(imprint["叢書零本"]),text(imprint["補足情報"]),...volumes,owner && "旧蔵 "+owner].filter(Boolean).join(" · ");
  const original = fields.has_image === true && toyoOriginalUrl(fields["iiifリンク"]);
  return {sourceAccountId:accountId,nativeId:id,url,title,creators,date:null,container:locator || null,doi:null,snippet:null,
    originalConditions:{viewing:fields.has_image === true ? ["画像あり"] : fields.has_image === false ? ["画像なし"] : [],
      rights:[],...(original && {files:[{label:"東洋文庫画像資料",url:original}]})}};
}

export function parseToyoKanseki(input:unknown, path:string, accountId:string) {
  const data=obj(input);
  if(path.startsWith("/api/item/")) {
    if(data.id !== path.slice("/api/item/".length)) return invalid();
    return {records:[copyRecord(data,accountId)],total:1};
  }
  if (!Array.isArray(data.results) || data.results.length > 8 || !Number.isSafeInteger(data.totalResults) || Number(data.totalResults) < data.results.length) return invalid();
  const records = data.results.map(result => {
    const fields = Object.fromEntries(Object.entries(obj(result)).map(([key, value]) => [key, obj(value).raw]));
    return copyRecord(fields, accountId);
  });
  return {records,total:Number(data.totalResults)};
}
