import { japanSearchLinks } from "../directory/japan-search-links.js";
import type { SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

type Fields = Record<string, unknown>;
const chineseBooksPath = "内閣文庫 > 漢書 > ";

function fields(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ResearchSourceRequestError("invalid_response");
  return value as Fields;
}

/** The archives supply EAD holdings records instead of the bibliographic RDF used by university libraries. */
export function cabinetBook(item: Fields, common: Fields, account: string): SourceRecord | null {
  if (common.ownerOrg !== "naj") throw new ResearchSourceRequestError("invalid_response");
  const root = fields(item["najda-root"]);
  const description = fields(root["rdf:Description"]);
  const specifications = description["ead:materialspec"];
  const headings = (Array.isArray(specifications) ? specifications : [])
    .map(spec => fields(fields(spec)["rdf:Description"])["rdf:value-s"])
    .filter((value): value is string => typeof value === "string");
  const path = headings.find(value => value.startsWith(chineseBooksPath) && value.length > chineseBooksPath.length);
  if (!path || !headings.includes("02:内閣文庫") || !headings.includes("2:簿冊")) return null;

  const id = item.id, title = common.title, shelfmark = description["rdf:identifier-s"];
  if (typeof id !== "string" || typeof title !== "string" || description["dct:title-s"] !== title ||
      typeof shelfmark !== "string" || !shelfmark.trim()) throw new ResearchSourceRequestError("invalid_response");
  const links = japanSearchLinks("jp_naj_cabinet_books", id, common.linkUrl, common.iiifUrl);
  if (!links || root["rdf:Description_rdf:about-u"] !== links.url) throw new ResearchSourceRequestError("invalid_response");

  const viewing = description["ead:userestrict-c"], rights = common.contentsRightsType, language = description["dct:language-s"];
  const publicImage = description["dct:subject-c"] === "image" && common.contentsType === "image" &&
    common.contentsAccess === "internet" && viewing === "internet" &&
    description["rdfs:seeAlso_rdf:resource-u"] === links.manifest &&
    description["owl:sameAs-u"] === links.url.replace("/file/", "/img/");
  return {
    sourceAccountId: account, nativeId: id, title, creators: [], date: null, doi: null, url: links.url, snippet: null,
    container: [path, "請求番号 " + shelfmark, typeof language === "string" ? language : null].filter(Boolean).join(" · "),
    originalConditions: {
      viewing: typeof viewing === "string" ? [viewing] : [],
      rights: typeof rights === "string" ? [rights] : [],
      ...(publicImage && links.manifest ? { iiifManifestUrl: links.manifest } : {}),
    },
  };
}
