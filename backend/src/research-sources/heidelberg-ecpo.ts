import { isDeepStrictEqual } from "node:util";
import { ecpoPublicationUrl } from "../directory/ecpo-links.js";
import type { GlobalDatabaseCatalogEntry } from "./global-catalog.js";
import { list, parseMarcXml } from "./marcxml.js";
import { validateSourceManifest, type SourceManifestV1, type SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

const origin = "https://ecpo.cats.uni-heidelberg.de";
export const ecpoPeriodicals: GlobalDatabaseCatalogEntry = {
  key:"heidelberg_ecpo_periodicals", name:"Early Chinese Periodicals Online (ECPO)", nativeName:"海德堡 · 早期中文期刊在线",
  region:"chinese", domain:"Periodical-level Chinese, romanized and English titles in Heidelberg's ECPO MODS catalogue, including newspapers.",
  provenanceTier:"academic_database", authModel:"free", defaultFederated:false, wireFormat:"feed_xml",
  officialPortalUrl:origin+"/ecpo/", authGuidance:"Catalogue provided by ECPO, Heidelberg University. Use the publication page for issues and scans. Technical IIIF manifest access is by arrangement with the project.",
  capabilities:{bibliographicSearch:"supported",abstractRetrieval:"unsupported",fulltextSearch:"unsupported",fulltextRead:"unsupported",
    originalAccess:"partial",pageLocator:"unsupported",citationVerification:"partial"},
  manifest:validateSourceManifest({version:1,label:"Heidelberg ECPO publication-level MODS catalogue",baseUrl:origin,
    search:{method:"GET",path:"/ecpo/api/mods/mods_api.php",params:{mag_id:"0"},pageSize:8,maxPages:1,pagination:{kind:"none"},auth:{kind:"none"}},
    results:{items:"/ecpo/mods",fields:{id:"/identifier",title:"/titleInfo/title"}},licence:{cache:"none",fulltext:"link",aiProcessing:"allowed"}}),
};

export function isEcpoManifest(manifest: SourceManifestV1) {
  return manifest.baseUrl === origin && isDeepStrictEqual(manifest, ecpoPeriodicals.manifest);
}

interface Title { title?: string; "@_lang"?: string; "@_transliteration"?: string; "@_type"?: string }
interface Mods { "@_xmlns"?: string; "@_version"?: string; "@_ID"?: string; titleInfo?: Title | Title[];
  identifier?: { "@_type"?: string; "#text"?: string }; recordInfo?: { recordOrigin?: string }; location?: { url?: { "#text"?: string; "@_access"?: string } }; }

function label(value: unknown) {
  if (typeof value !== "string") return "";
  if (value.length > 1000) throw new ResearchSourceRequestError("invalid_response");
  // This feed uses zero-padded numeric apostrophe references in the published English titles.
  return value.replace(/&#0*39;/gu,"'").trim();
}
const normalized = (s:string) => s.normalize("NFKC").replace(/\s+/gu," ").trim().toLowerCase();
const invalid = (): never => { throw new ResearchSourceRequestError("invalid_response"); };

export function searchEcpoPublications(body: Buffer, query: string, limit: number, account: string): {records:SourceRecord[];total:number} {
  const catalogue = parseMarcXml(body).ecpo;
  if (!catalogue || !catalogue.mods) return invalid();
  const titles = list<Mods>(catalogue.mods);
  const records: SourceRecord[] = [], seen = new Set<string>();
  const phrase = normalized(query);
  let total = 0;
  for (const publication of titles) {
    if (!publication || typeof publication !== "object") return invalid();
    const id = publication.identifier?.["#text"], url = id && ecpoPublicationUrl(id);
    if (!id || !url || seen.has(id) || publication.identifier?.["@_type"] !== "ecpo" ||
      publication["@_xmlns"] !== "http://www.loc.gov/mods/v3" || publication["@_version"] !== "3.6") return invalid();
    const legacy = "publications.php?magazin_id=" + id.slice(3);
    if (publication.recordInfo?.recordOrigin !== "exported from ECPO database, record " + legacy ||
      publication.location?.url?.["@_access"] !== "object in context" ||
      publication.location.url["#text"] !== "http://ecpo.uni-hd.de/" + legacy) return invalid();
    seen.add(id);
    const names = list(publication.titleInfo);
    if (names.some(n => !n || typeof n !== "object")) return invalid();
    const chinese = label(names.find(n => n["@_lang"] === "chi" && !n["@_type"])?.title);
    const english = label(names.find(n => n["@_lang"] === "eng")?.title);
    const romanized = label(names.find(n => n["@_transliteration"])?.title);
    const title = chinese || english || romanized;
    if (!title) continue;
    const aliases = [...new Set([romanized,english].filter(n => n && n !== title))];
    if (!phrase || (normalized(id) !== phrase && ![title,...aliases].some(n => normalized(n).includes(phrase)))) continue;
    total++;
    if (records.length < limit) records.push({sourceAccountId:account,nativeId:id,title,creators:[],date:null,doi:null,url,
      container:aliases.join(" · ") || null,snippet:null});
  }
  return {records,total};
}
