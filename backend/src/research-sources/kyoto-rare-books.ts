import { isDeepStrictEqual } from "node:util";
import { kyotoArchive, kyotoBookLinks, kyotoBooksKey } from "../directory/kyoto-rare-book-links.js";
import { findGlobalAcademicDatabase } from "./global-catalog.js";
import type { SourceManifestV1, SourceRecord } from "./manifest.js";
import { ndlResponseRows } from "./ndl-digital-open.js";
import { ResearchSourceRequestError } from "./ports.js";

export function isKyotoBooksManifest(manifest: SourceManifestV1): boolean {
  return manifest.baseUrl === "https://ndlsearch.ndl.go.jp"
    && isDeepStrictEqual(manifest, findGlobalAcademicDatabase(kyotoBooksKey)?.manifest);
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function values(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === undefined ? [] : [value];
}
function text(value: unknown): string {
  const raw = typeof value === "string" ? value : fields(value)["#text"];
  return typeof raw === "string" ? raw.trim().slice(0, 1500) : "";
}

function kyotoRecord(row: unknown, accountId: string): SourceRecord | null {
  const rdf = fields(fields(fields(row).recordData)["rdf:RDF"]);
  const admin = fields(rdf["dcndl:BibAdminResource"]);
  const catalogue = text(admin["@_rdf:about"]);
  if (admin["dcndl:bibRecordCategory"] !== "R100000105" || !/^https:\/\/ndlsearch\.ndl\.go\.jp\/books\/R100000105-I\d+$/u.test(catalogue)) {
    throw new ResearchSourceRequestError("invalid_response");
  }
  const record = values(rdf["dcndl:BibResource"]).map(fields)
    .find(resource => resource["@_rdf:about"] === catalogue + "#material" && text(resource["dcterms:title"]));
  if (!record) throw new ResearchSourceRequestError("invalid_response");

  const notes = values(record["dcterms:description"]).map(text).filter(Boolean);
  const chinese = values(record["dcterms:language"]).some(language => text(language) === "chi");
  const classified = notes.some(note => /^四部分類\s*[:：]\s*(?:經|経|史|子|集|叢)部/u.test(note));
  const year = text(record["dcterms:issued"]) || text(record["dcterms:date"]);
  const preRepublican = /^\d{4}$/u.test(year) && Number(year) <= 1911;
  if (!classified && !(chinese && preRepublican)) return null;

  const relation = values(record["dcterms:relation"]).map(fields)
    .find(ref => ref["@_rdfs:label"] === "京都大学貴重資料デジタルアーカイブ");
  const link = text(relation?.["@_rdf:resource"]);
  const id = link.slice((kyotoArchive + "/item/").length);
  const links = kyotoBookLinks(id);
  if (!links || link !== links.record) return null;
  const hasManifest = values(record["rdfs:seeAlso"]).map(fields).some(ref => ref["@_rdf:resource"] === links.manifest
    && ref["@_rdf:type"] === "http://iiif.io/api/presentation/2#Manifest");

  const creators = values(record["dc:creator"]).map(text).filter(Boolean);
  const publisher = text(fields(fields(values(record["dcterms:publisher"])[0])["foaf:Agent"])["foaf:name"]);
  const rights = notes.filter(note => note.startsWith("画像二次利用") || note.includes(" || https://"));
  const description = notes.filter(note => note !== "画像あり" && !rights.includes(note));
  const extent = text(record["dcterms:extent"]);
  // Preserve the catalogue's dated prefaces and later recuts alongside its nominal year.
  const edition = [year && "書誌年 " + year, publisher, extent, ...description].filter(Boolean).join(" · ");
  return {
    sourceAccountId: accountId, nativeId: id, title: text(record["dcterms:title"]), creators, date: null,
    url: links.record, doi: null, snippet: null, container: edition || null,
    originalConditions: { viewing: ["京都大学貴重資料デジタルアーカイブ"], rights, ...(hasManifest && {iiifManifestUrl: links.manifest}) },
  };
}

export function parseKyotoBooks(body: Buffer, accountId: string) {
  const { rows, total } = ndlResponseRows(body);
  const unique = new Map<string, SourceRecord>();
  for (const row of rows) {
    const book = kyotoRecord(row, accountId);
    if (book) unique.set(book.nativeId, book);
  }
  return {records: [...unique.values()], total: rows.length === total ? unique.size : null};
}
