import { ResearchSourceRequestError } from "./ports.js";
import { isDeepStrictEqual } from "node:util";
import { nclRubbingsKey, nclRubbingsOrigin, nclRubbingsPortal, nclVerifiedCopy } from "../directory/ncl-rubbings-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { validateSourceManifest, type SourceManifestV1, type SourceRecord } from "./manifest.js";

export const nclRubbings: GlobalDatabaseCatalogEntry = {
  key:nclRubbingsKey, name:"National Central Library (Taiwan) — Bronze and Stone Rubbings", nativeName:"國家圖書館（金石拓片資料）",
  officialPortalUrl:nclRubbingsPortal, region:"classical_chinese",
  domain:"National Central Library holdings of rubbings. Search the public catalogue by title, shelfmark, name, edition or findspot.",
  provenanceTier:"academic_database", authModel:"free", defaultFederated:false, wireFormat:"local_snapshot",
  authGuidance: "Requires a separate local index. 國家圖書館 金石拓片資料庫 · 資料集 45798 · 2025-03-18 CSV (6,498 records). Government Open Data License 1.0. Search uses a local bibliographic snapshot. Images, where listed, are viewed at the library under separate terms.",
  capabilities:{bibliographicSearch:"supported", abstractRetrieval:"unsupported", fulltextSearch:"unsupported", fulltextRead:"unsupported",
    originalAccess:"partial", pageLocator:"unsupported", citationVerification:"partial"},
  manifest:validateSourceManifest({version:1,label:"National Central Library open rubbings catalogue (dataset 45798)",baseUrl:nclRubbingsOrigin,
    search:{method:"GET",path:"/NCLSearch/stone.csv",params:{},pageSize:20,maxPages:1,pagination:{kind:"none"},auth:{kind:"none"}},
    results:{items:"/rows",fields:{id:"/0",title:"/2"}},licence:{cache:"none",fulltext:"link",aiProcessing:"allowed"}}),
};

export function isNclRubbingsManifest(manifest:SourceManifestV1) {
  return manifest.baseUrl === nclRubbingsOrigin && isDeepStrictEqual(manifest,nclRubbings.manifest);
}

const normalize = (text:string) => text.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu," ");
export async function searchNclRubbings(query:string,limit:number,account:string) {
  const {default:catalogue}: {default:{rows:(string[])[]}} = await import("./data/ncl-rubbings-20250318.json",{with:{type:"json"}});
  if (!catalogue.rows.length) throw new ResearchSourceRequestError("unavailable");
  const wanted = normalize(query);
  let total = 0;
  const records:SourceRecord[] = [];
  if (!wanted) return {total,records};
  for (const [id,shelfmark,title,roman,author,role,edition,extent,findspot,library] of catalogue.rows) {
    if (!id || !title || !shelfmark) throw new Error("Incomplete NCL catalogue identity");
    const copy = nclVerifiedCopy(id);
    if (![id,title,roman,author,edition,findspot,copy?.accession ?? ""].some(field=>field && normalize(field).includes(wanted))) continue;
    total++;
    if (records.length >= limit) continue;
    const viewing = copy ? [copy.hasViewer ? "館方詳目公開冊封預覽，題簽有「漢裴太守碑」「合冊」。翻閱內頁須經館方拼圖驗證。" : "館方詳目提供到館調閱與數位授權申請，未列線上閱圖入口。"]
      : ["可在館方金石拓片進階查詢中選擇書號，核對此件與當前閱覽條件。"];
    const description = [library, "書號 " + shelfmark, copy && "登錄號 " + copy.accession, edition, extent, findspot && "出土地點 " + findspot].filter(Boolean);
    records.push({nativeId:id, sourceAccountId:account, title, creators:author ? [author + (role ? "（" + role + "）" : "")] : [],
      doi:null, date:null, container:description.join(" · "), snippet:null, url:copy?.record ?? null,
      originalConditions:{viewing,rights:["國家圖書館，金石拓片資料庫，政府資料開放授權條款第1版（書目）。影像依館方規定。"]}});
  }
  return {total,records};
}
