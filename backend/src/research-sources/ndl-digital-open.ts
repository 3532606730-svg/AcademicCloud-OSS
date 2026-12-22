import { isDeepStrictEqual } from "node:util";
import { findGlobalAcademicDatabase } from "./global-catalog.js";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { SourceManifestV1, SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

const origin = "https://ndlsearch.ndl.go.jp";
const srw = "http://www.loc.gov/zing/srw/";
const xmlOptions = { maxNestedTags: 48 };
const parser = new XMLParser({ ...xmlOptions, ignoreAttributes: false, parseTagValue: false, processEntities: true });
const invalid = (): never => { throw new ResearchSourceRequestError("invalid_response"); };

export function isNdlOpenManifest(manifest: SourceManifestV1): boolean {
  return manifest.baseUrl === origin && isDeepStrictEqual(manifest, findGlobalAcademicDatabase("ndl_digital_open")?.manifest);
}

export function ndlSearchPath(path: string, provider: "ndl-dl-open" | "u-kyoto" = "ndl-dl-open"): string {
  const url = new URL(path, origin);
  const input = url.searchParams.get("query");
  if (!input || url.origin !== origin || url.pathname !== "/api/sru") return invalid();
  // Quote a literal title term, keeping the publisher's collection constraint independent of input.
  const literal = input.replace(/["\\*?^]/gu, "\\$&");
  url.searchParams.set("query", `dpid = "${provider}" AND title = "` + literal + '"');
  return url.pathname + url.search;
}

const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : value === undefined ? [] : [value];

function plain(value: unknown, max = 300): string | null {
  const raw = typeof value === "string" ? value : obj(value)["#text"];
  if (typeof raw !== "string") return null;
  return raw.replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu, " ").trim().normalize("NFC").slice(0, max) || null;
}
function texts(values: unknown, max = 150): string[] {
  return [...new Set(list(values).slice(0, 32).map(value => plain(value, max)).filter(value => value !== null))];
}

function readRecord(row: unknown, sourceAccountId: string): SourceRecord | null {
  const data = obj(obj(obj(row).recordData)["rdf:RDF"]);
  const admin = obj(data["dcndl:BibAdminResource"]);
  const url = plain(admin["@_rdf:about"]);
  // The open dataset also returns NDL's associated catalogue record for a digitized work.
  const id = url && /^https:\/\/ndlsearch\.ndl\.go\.jp\/books\/(R100000(?:039|002)-I[0-9]{1,18})$/u.exec(url)?.[1];
  if (!id || !url || admin["dcndl:bibRecordCategory"] !== id.split("-")[0]) return null;
  const material = list(data["dcndl:BibResource"]).map(obj)
    .find(value => value["@_rdf:about"] === url + "#material" && plain(value["dcterms:title"]));
  if (!material) return null;
  const title = plain(material["dcterms:title"], 1000)!;
  const creators = texts(material["dc:creator"], 200);
  if (!creators.length) {
    for (const author of list(material["dcterms:creator"]).slice(0, 32)) {
      creators.push(...texts(obj(obj(author)["foaf:Agent"])["foaf:name"], 200));
    }
  }
  const publisher = obj(obj(list(material["dcterms:publisher"])[0])["foaf:Agent"]);
  const identifiers = list(material["dcterms:identifier"]).map(obj);
  const doi = plain(identifiers.find(value => value["@_rdf:datatype"] === "http://ndl.go.jp/dcndl/terms/DOI"));
  const viewing = texts(material["dcterms:accessRights"]);
  const rights = texts(material["dcterms:rights"]).filter((value, i, values) =>
    values.findIndex(other => other.toLowerCase() === value.toLowerCase()) === i);
  return { sourceAccountId, nativeId:id, title, creators,
    date:plain(material["dcterms:issued"], 40) ?? plain(material["dcterms:date"], 40),
    container:plain(publisher["foaf:name"]), doi:doi && /^10\.\d{4,9}\/[^\s]+$/iu.test(doi) ? doi : null,
    url, snippet:null, originalConditions:{ viewing, rights } };
}

export function ndlResponseRows(body: Buffer): { rows: unknown[]; total: number } {
  if (body.length > 1024 * 1024) return invalid();
  let response: Record<string, unknown>;
  try {
    const xml = new TextDecoder("utf-8", {fatal:true}).decode(body);
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(xml) || XMLValidator.validate(xml) !== true) return invalid();
    response = obj(parser.parse(xml).searchRetrieveResponse);
  } catch { return invalid(); }
  if (response["@_xmlns"] !== srw) return invalid();
  if (response.diagnostics) {
    const diagnostics = list(obj(response.diagnostics).diagnostic);
    if (diagnostics.length === 1 && obj(diagnostics[0])["@_xmlns"] === srw + "diagnostic/"
      && obj(diagnostics[0]).message === "Record does not exist" && response.records === undefined) {
      return { rows:[], total:0 };
    }
    return invalid();
  }
  const rawTotal = response.numberOfRecords;
  if (typeof rawTotal !== "string" || !/^\d{1,12}$/u.test(rawTotal)) return invalid();
  const total = Number(rawTotal);
  const rows = list(obj(response.records).record);
  if (rows.length > 8 || rows.length > total || (total > 0 && !rows.length)) return invalid();
  return { rows, total };
}

export function parseNdlSearch(body: Buffer, sourceAccountId: string): { records: SourceRecord[]; total: number } {
  const { rows, total } = ndlResponseRows(body);
  const records = new Map<string, SourceRecord>();
  for (const row of rows) {
    const record = readRecord(row, sourceAccountId);
    if (record && !records.has(record.nativeId)) records.set(record.nativeId, record);
  }
  if (rows.length && !records.size) return invalid();
  return { records:[...records.values()], total };
}
