import { datasetDoiLink, dataverseCollections, type DataverseKey } from "../directory/dataverse-collections.js";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { parseHTML } from "linkedom";
import { normalizedIsbn } from "../bibliography/bibliography.js";
import type { SourceRecord } from "./manifest.js";
import { ResearchSourceRequestError } from "./ports.js";

const MAX_XML_BYTES = 1024 * 1024;

const SAFE_XML_PARSER = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  processEntities: false,
  parseTagValue: false,
  allowBooleanAttributes: true,
  trimValues: true,
  maxNestedTags: 48,
});

function invalid(): never {
  throw new ResearchSourceRequestError("invalid_response");
}

function asObj(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
}

export function cleanText(value: unknown, max = 1000): string | null {
  const raw = typeof value === "string" ? value : asObj(value)["#text"];
  if (typeof raw !== "string") return null;
  const normalized = raw
    .replace(/&amp;/gu, "&")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&#39;|&apos;|&#039;/gu, "'")
    .replace(/&#8211;|&ndash;/gu, "–")
    .replace(/&#8212;|&mdash;/gu, "—")
    .replace(/<\/?(?:p|br|div|li|tr|td|th|h[1-6])[^>]*>/giu, " ")
    .replace(/<[^>]+>/gu, "")
    .replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu, " ")
    .trim()
    .normalize("NFC");
  return normalized ? normalized.slice(0, max).trimEnd() : null;
}

function safeUrl(raw: unknown): string | null {
  const text = cleanText(raw, 2048);
  if (!text || !/^https?:\/\//iu.test(text)) return null;
  try {
    const parsed = new URL(text);
    return !parsed.username && !parsed.password ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function extractDoi(values: readonly (string | null | undefined)[]): string | null {
  for (const raw of values) {
    if (!raw) continue;
    const match = /\b(10\.\d{4,9}\/[^\s"<>]+)\b/iu.exec(raw);
    if (match?.[1]) {
      const doi = match[1].replace(/[.,;)]+$/u, "").toLowerCase();
      if (doi.length <= 256) return doi;
    }
  }
  return null;
}

function extractDate(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1000 && raw <= 2100) return String(raw);
  const text = cleanText(raw, 64);
  if (!text) return null;
  const iso = /^(\d{4}(?:-\d{2}(?:-\d{2})?)?)/u.exec(text);
  if (iso?.[1]) return iso[1];
  const dotted = /\b(\d{4})[./](\d{2})[./](\d{2})\b/u.exec(text);
  if (dotted) return `${dotted[1]}-${dotted[2]}-${dotted[3]}`;
  const year = /\b(1[0-9]{3}|20[0-9]{2})\b/u.exec(text);
  return year?.[1] ?? null;
}

function parseSafeXml(body: Buffer): Record<string, unknown> {
  if (!Buffer.isBuffer(body) || body.byteLength > MAX_XML_BYTES) invalid();
  try {
    const xml = new TextDecoder("utf-8", { fatal: true }).decode(body);
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(xml) || XMLValidator.validate(xml) !== true) invalid();
    return asObj(SAFE_XML_PARSER.parse(xml));
  } catch {
    invalid();
  }
}

export function parseCiniiResponse(payload: unknown, account: string): { records: SourceRecord[]; total: number } {
  const root = asObj(payload);
  const totalRaw = Number(root["opensearch:totalResults"]);
  if (!Number.isSafeInteger(totalRaw) || totalRaw < 0) invalid();
  const items = Array.isArray(root.items) ? root.items : [];
  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const item = asObj(raw);
    const linkId = cleanText(asObj(item.link)["@id"], 512);
    const nativeId = cleanText(item["@id"] ?? linkId, 256);
    const title = cleanText(item.title ?? asList(item["dc:title"])[0], 1000);
    if (!nativeId || !title || seen.has(nativeId)) continue;
    seen.add(nativeId);
    const creators = asList(item["dc:creator"]).map((c) => cleanText(c, 200)).filter((c): c is string => !!c).slice(0, 50);
    const pub = cleanText(item["prism:publicationName"], 300);
    const publisher = cleanText(item["dc:publisher"], 200);
    const vol = cleanText(item["prism:volume"], 30);
    const num = cleanText(item["prism:number"], 30);
    const startPage = cleanText(item["prism:startingPage"], 30);
    const endPage = cleanText(item["prism:endingPage"], 30);
    const pages = startPage ? (endPage && endPage !== startPage ? `pp. ${startPage}-${endPage}` : `p. ${startPage}`) : null;
    const container = [pub, vol && `vol. ${vol}`, num && `no. ${num}`, pages, !pub ? publisher : null].filter(Boolean).join(", ").slice(0, 500) || null;
    const idCandidates = asList(item["dc:identifier"]).map((x) => cleanText(asObj(x)["@value"] ?? x, 300));
    const doi = extractDoi([...idCandidates, cleanText(item["prism:doi"], 256)]);
    const url = safeUrl(linkId ?? nativeId) ?? (doi ? `https://doi.org/${doi}` : null);
    records.push({
      sourceAccountId: account, nativeId, title, creators,
      date: extractDate(item["prism:publicationDate"] ?? item["dc:date"]),
      container, doi, url, snippet: cleanText(item.description, 1000),
      originalConditions: { viewing: ["CiNii Research OpenSearch"], rights: ["NII CiNii Research open bibliographic metadata."] },
    });
  }
  return { records, total: totalRaw };
}

export function parseJstageAtomXml(body: Buffer, account: string): { records: SourceRecord[]; total: number } {
  const root = parseSafeXml(body);
  const feed = asObj(root.feed);
  if (!Object.keys(feed).length) invalid();
  const totalRaw = Number(cleanText(feed["opensearch:totalResults"], 20) ?? "0");
  if (!Number.isSafeInteger(totalRaw) || totalRaw < 0) invalid();
  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  for (const raw of asList(feed.entry)) {
    const entry = asObj(raw);
    const titleObj = asObj(entry.article_title);
    const titleJa = cleanText(titleObj.ja, 500);
    const titleEn = cleanText(titleObj.en, 500);
    const title = [titleJa, titleEn && titleEn !== titleJa ? titleEn : null].filter(Boolean).join(" · ").slice(0, 1000) || cleanText(entry.title, 1000);
    const linkObj = asObj(entry.article_link);
    const url = safeUrl(linkObj.en ?? linkObj.ja ?? asObj(entry.link)["@_href"]);
    const doi = extractDoi([cleanText(entry["prism:doi"], 256), cleanText(entry.cdjournal, 128), url]);
    const nativeId = cleanText(doi ?? url ?? entry.id, 256);
    if (!nativeId || !title || seen.has(nativeId)) continue;
    seen.add(nativeId);
    const authorObj = asObj(entry.author);
    const rawNames = [...asList(asObj(authorObj.ja).name), ...asList(asObj(authorObj.en).name)];
    const creators = [...new Set(rawNames.map((n) => cleanText(n, 200)).filter((n): n is string => !!n))].slice(0, 50);
    const matObj = asObj(entry.material_title);
    const journal = cleanText(matObj.ja ?? matObj.en, 300);
    const vol = cleanText(entry.vol, 30);
    const no = cleanText(entry.no, 30);
    const sp = cleanText(entry.startingPage, 30);
    const ep = cleanText(entry.endingPage, 30);
    const pages = sp ? (ep && ep !== sp ? `pp. ${sp}-${ep}` : `p. ${sp}`) : null;
    const container = [journal, vol && `vol. ${vol}`, no && `no. ${no}`, pages].filter(Boolean).join(", ").slice(0, 500) || null;
    records.push({
      sourceAccountId: account, nativeId, title, creators,
      date: extractDate(entry.pubyear), container, doi, url, snippet: null,
      originalConditions: { viewing: ["J-STAGE WebAPI (service=3)"], rights: ["J-STAGE open bibliographic metadata (JST). Check article landing page for OA licence."] },
    });
  }
  return { records, total: totalRaw };
}

export function parseItkcXml(body: Buffer, account: string): { records: SourceRecord[]; total: number } {
  const root = parseSafeXml(body);
  const resp = asObj(root.response);
  const header = asObj(resp.header);
  if (!Object.keys(resp).length || !Object.keys(header).length) invalid();
  const headerMap = new Map<string, string>();
  for (const raw of asList(header.field)) {
    const f = asObj(raw);
    const name = cleanText(f["@_name"], 80);
    const val = cleanText(f["#text"], 200);
    if (name && val !== null) headerMap.set(name, val);
  }
  const totalRaw = Number(headerMap.get("totalCount") ?? "0");
  if (!Number.isSafeInteger(totalRaw) || totalRaw < 0) invalid();
  const resultNode = asObj(resp.result);
  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  for (const rawDoc of asList(resultNode.doc)) {
    const fields = new Map<string, string>();
    for (const rawField of asList(asObj(rawDoc).field)) {
      const f = asObj(rawField);
      const name = cleanText(f["@_name"], 80);
      const val = cleanText(f["#text"], 1000);
      if (name && val) fields.set(name, val);
    }
    const dataId = fields.get("자료ID") ?? fields.get("서지ID");
    const bookTitle = fields.get("서명");
    const articleTitle = fields.get("기사명");
    const title = [bookTitle, articleTitle && articleTitle !== bookTitle ? articleTitle : null].filter(Boolean).join(" · ").slice(0, 1000);
    if (!dataId || !title || seen.has(dataId)) continue;
    seen.add(dataId);
    const rawAuthor = fields.get("저자") ?? "";
    const creators = rawAuthor ? rawAuthor.split(/[|;,]+/u).map((s) => s.trim()).filter(Boolean).slice(0, 20) : [];
    const itemId = fields.get("아이템ID") ?? "ITKC_BT";
    const shortItem = itemId.replace(/^ITKC_/u, "");
    const url = `https://db.itkc.or.kr/dir/item?itemId=${encodeURIComponent(shortItem)}#dir/node?dataId=${encodeURIComponent(dataId)}`;
    const snippet = fields.get("검색필드") ?? null;
    records.push({
      sourceAccountId: account, nativeId: dataId, title, creators,
      date: extractDate(fields.get("간행년") ?? fields.get("간행기간")),
      container: [fields.get("간행처"), fields.get("사부분류")].filter(Boolean).join(" · ").slice(0, 500) || null,
      doi: null, url, snippet,
      ...(snippet ? { excerptKind: "snippet" as const } : {}),
      originalConditions: { viewing: ["ITKC OpenAPI", ...(fields.get("DCI_s") ? [`DCI · ${fields.get("DCI_s")}`] : [])], rights: ["Institute for the Translation of Korean Classics (ITKC) public open API."] },
    });
  }
  return { records, total: totalRaw };
}

export function parseHalResponse(payload: unknown, account: string): { records: SourceRecord[]; total: number } {
  const resp = asObj(asObj(payload).response);
  if (typeof resp.numFound !== "number" || !Number.isSafeInteger(resp.numFound) || resp.numFound < 0 || !Array.isArray(resp.docs)) invalid();
  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  for (const raw of resp.docs) {
    const doc = asObj(raw);
    const nativeId = cleanText(doc.docid !== undefined ? String(doc.docid) : null, 128);
    const title = cleanText(asList(doc.title_s)[0], 1000);
    if (!nativeId || !title || seen.has(nativeId)) continue;
    seen.add(nativeId);
    const creators = asList(doc.authFullName_s).map((c) => cleanText(c, 200)).filter((c): c is string => !!c).slice(0, 50);
    const doi = extractDoi([cleanText(doc.doiId_s, 256)]);
    const url = safeUrl(doc.uri_s) ?? (doi ? `https://doi.org/${doi}` : `https://hal.science/hal-${nativeId}`);
    const snippet = cleanText(asList(doc.abstract_s)[0], 1000);
    records.push({
      sourceAccountId: account, nativeId: `hal:${nativeId}`, title, creators,
      date: extractDate(doc.producedDateY_i), container: cleanText(doc.journalTitle_s, 300), doi, url, snippet,
      ...(snippet ? { excerptKind: "abstract" as const } : {}),
      originalConditions: { viewing: ["HAL Open Archive (CCSD/CNRS)"], rights: ["HAL public metadata. Consult record landing page for full-text open-access licence."] },
    });
  }
  return { records, total: resp.numFound };
}

export function parsePubMedEsearchIds(payload: unknown): { ids: string[]; total: number } {
  const esearch = asObj(asObj(payload).esearchresult);
  const total = Number(esearch.count ?? "");
  if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(esearch.idlist)) invalid();
  const ids = esearch.idlist.filter((id): id is string => typeof id === "string" && /^\d{1,12}$/u.test(id)).slice(0, 20);
  return { ids, total };
}

export function parsePubMedEsummary(payload: unknown, account: string, knownTotal?: number): { records: SourceRecord[]; total: number } {
  const result = asObj(asObj(payload).result);
  if (!Array.isArray(result.uids)) invalid();
  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  for (const rawUid of result.uids) {
    if (typeof rawUid !== "string" || !/^\d{1,12}$/u.test(rawUid) || seen.has(rawUid)) continue;
    const item = asObj(result[rawUid]);
    const title = cleanText(item.title, 1000);
    if (!title) continue;
    seen.add(rawUid);
    const creators = asList(item.authors).map((a) => cleanText(asObj(a).name, 200)).filter((c): c is string => !!c).slice(0, 50);
    const ids = asList(item.articleids).map((x) => asObj(x));
    const doiObj = ids.find((x) => x.idtype === "doi");
    const pmcObj = ids.find((x) => x.idtype === "pmc");
    const doi = extractDoi([cleanText(doiObj?.value, 256)]);
    const source = cleanText(item.fulljournalname ?? item.source, 300);
    const vol = cleanText(item.volume, 30);
    const issue = cleanText(item.issue, 30);
    const pages = cleanText(item.pages, 40);
    const container = [source, vol && `vol. ${vol}`, issue && `no. ${issue}`, pages && `pp. ${pages}`].filter(Boolean).join(", ").slice(0, 500) || null;
    records.push({
      sourceAccountId: account, nativeId: `PMID:${rawUid}`, title, creators,
      date: extractDate(item.pubdate ?? item.epubdate), container, doi,
      url: `https://pubmed.ncbi.nlm.nih.gov/${rawUid}/`, snippet: null,
      originalConditions: { viewing: ["PubMed / NCBI E-utilities", ...(pmcObj?.value ? [`PMC · ${cleanText(pmcObj.value, 32)}`] : [])], rights: ["NCBI PubMed open bibliographic metadata (public domain)."] },
    });
  }
  return { records, total: knownTotal ?? records.length };
}

export interface HathiTrustIdentifier {
  readonly idType: "oclc" | "isbn" | "lccn" | "htid" | "recordnumber";
  readonly idValue: string;
}

export function parseHathiTrustIdentifier(query: string): HathiTrustIdentifier | null {
  const trimmed = query.normalize("NFC").trim();
  const prefixed = /^(oclc|isbn|lccn|htid|recordnumber)\s*[:=]\s*([A-Za-z0-9._:/-]+)$/iu.exec(trimmed);
  if (prefixed) {
    return { idType: prefixed[1]!.toLowerCase() as HathiTrustIdentifier["idType"], idValue: prefixed[2]! };
  }
  const isbn = normalizedIsbn(trimmed);
  if (isbn && (isbn.length === 10 || isbn.length === 13) && /^[\dXx-]+$/u.test(trimmed)) {
    return { idType: "isbn", idValue: isbn };
  }
  if (/^\d{4,12}$/u.test(trimmed)) return { idType: "oclc", idValue: trimmed };
  if (/^[a-z0-9]{2,6}\.[A-Za-z0-9_$-]{5,40}$/u.test(trimmed)) return { idType: "htid", idValue: trimmed };
  return null;
}

export function parseHathiTrustBib(payload: unknown, account: string): { records: SourceRecord[]; total: number } {
  const root = asObj(payload);
  const recs = asObj(root.records);
  const items = Array.isArray(root.items) ? root.items.map(asObj) : [];
  const records: SourceRecord[] = [];
  for (const [recId, rawRec] of Object.entries(recs)) {
    const rec = asObj(rawRec);
    const titles = asList(rec.titles).map((t) => cleanText(t, 500)).filter((t): t is string => !!t);
    const title = titles.slice(0, 2).join(" · ").slice(0, 1000);
    if (!title) continue;
    const isbns = asList(rec.isbns).map((v) => normalizedIsbn(String(v))).filter((v): v is string => !!v && (v.length === 10 || v.length === 13));
    const matchedItems = items.filter((i) => String(i.fromRecord ?? "") === recId);
    const rights = [...new Set(matchedItems.map((i) => cleanText(i.usRightsString, 120)).filter((r): r is string => !!r))];
    const firstItemUrl = matchedItems.map((i) => safeUrl(i.itemURL)).find((u): u is string => !!u);
    const url = safeUrl(rec.recordURL) ?? firstItemUrl ?? `https://catalog.hathitrust.org/Record/${encodeURIComponent(recId)}`;
    records.push({
      sourceAccountId: account, nativeId: `hathi:${recId}`, title, creators: [],
      date: extractDate(asList(rec.publishDates)[0]), container: "HathiTrust Digital Library", doi: null, url, snippet: null,
      ...(isbns.length ? { isbns: [...new Set(isbns)].slice(0, 8) } : {}),
      originalConditions: {
        viewing: ["HathiTrust Bibliographic API", ...(matchedItems.length ? [`${matchedItems.length} digitized volume(s)`] : [])],
        rights: rights.length ? rights : ["HathiTrust Bibliographic metadata (CC0). Volume reading depends on copyright status."],
      },
    });
  }
  return { records, total: records.length };
}

export function parseGutendexResponse(payload: unknown, account: string): { records: SourceRecord[]; total: number } {
  const root = asObj(payload);
  if (typeof root.count !== "number" || !Number.isSafeInteger(root.count) || root.count < 0 || !Array.isArray(root.results)) invalid();
  const records: SourceRecord[] = [];
  for (const raw of root.results) {
    const book = asObj(raw);
    const id = typeof book.id === "number" && Number.isSafeInteger(book.id) ? String(book.id) : null;
    const title = cleanText(book.title, 1000);
    if (!id || !title) continue;
    const creators = asList(book.authors).map((a) => cleanText(asObj(a).name, 200)).filter((c): c is string => !!c).slice(0, 20);
    const formats = asObj(book.formats);
    const url = safeUrl(formats["text/html"]) ?? `https://www.gutenberg.org/ebooks/${id}`;
    const snippet = cleanText(asList(book.summaries)[0], 1000);
    records.push({
      sourceAccountId: account, nativeId: `gutenberg:${id}`, title, creators,
      date: null, container: "Project Gutenberg", doi: null, url, snippet,
      ...(snippet ? { excerptKind: "abstract" as const } : {}),
      originalConditions: {
        viewing: ["Project Gutenberg (via Gutendex)"],
        rights: [book.copyright === false ? "Public domain in the USA (Project Gutenberg)." : "Consult Project Gutenberg rights statement."],
      },
    });
  }
  return { records, total: root.count };
}

export function parseOpenLibraryResponse(payload: unknown, account: string): { records: SourceRecord[]; total: number } {
  const root = asObj(payload);
  const total = typeof root.numFound === "number" && Number.isSafeInteger(root.numFound) ? root.numFound : -1;
  if (total < 0 || !Array.isArray(root.docs)) invalid();
  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  for (const raw of root.docs) {
    const doc = asObj(raw);
    const key = cleanText(doc.key, 200);
    const title = cleanText(doc.title, 1000);
    if (!key || !title || seen.has(key)) continue;
    seen.add(key);
    const creators = asList(doc.author_name).map((a) => cleanText(a, 200)).filter((c): c is string => !!c).slice(0, 30);
    const isbns = [...new Set(asList(doc.isbn).map((v) => normalizedIsbn(String(v))).filter((v): v is string => !!v && (v.length === 10 || v.length === 13)))].slice(0, 8);
    records.push({
      sourceAccountId: account, nativeId: key, title, creators,
      date: extractDate(doc.first_publish_year), container: cleanText(asList(doc.publisher)[0], 300),
      doi: null, url: `https://openlibrary.org${key.startsWith("/") ? key : `/${key}`}`, snippet: null,
      ...(isbns.length ? { isbns } : {}),
      originalConditions: { viewing: ["Open Library (Internet Archive)"], rights: ["Open Library open bibliographic metadata (CC0)."] },
    });
  }
  return { records, total };
}

export function parseDataCiteResponse(payload: unknown, account: string): { records: SourceRecord[]; total: number } {
  const root = asObj(payload);
  if (!Array.isArray(root.data)) invalid();
  const totalRaw = Number(asObj(root.meta).total ?? root.data.length);
  const total = Number.isSafeInteger(totalRaw) && totalRaw >= 0 ? totalRaw : root.data.length;
  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  for (const raw of root.data) {
    const item = asObj(raw);
    const attrs = asObj(item.attributes);
    const doi = extractDoi([cleanText(attrs.doi ?? item.id, 256)]);
    const title = cleanText(asObj(asList(attrs.titles)[0]).title, 1000);
    if (!doi || !title || seen.has(doi)) continue;
    seen.add(doi);
    const creators = asList(attrs.creators).map((c) => cleanText(asObj(c).name, 200)).filter((c): c is string => !!c).slice(0, 50);
    const desc = cleanText(asObj(asList(attrs.descriptions)[0]).description, 1000);
    records.push({
      sourceAccountId: account, nativeId: doi, title, creators,
      date: extractDate(attrs.publicationYear), container: cleanText(attrs.publisher, 300), doi,
      url: safeUrl(attrs.url) ?? `https://doi.org/${doi}`, snippet: desc,
      ...(desc ? { excerptKind: "abstract" as const } : {}),
      originalConditions: { viewing: ["DataCite REST API"], rights: ["DataCite open DOI metadata (CC0 1.0)."] },
    });
  }
  return { records, total };
}

export function parseMediaWikiSearch(
  payload: unknown,
  account: string,
  wikiBaseUrl: string,
  articlePathPrefix: string,
  sourceLabel: string,
): { records: SourceRecord[]; total: number } {
  const query = asObj(asObj(payload).query);
  const hits = query.search;
  if (!Array.isArray(hits)) invalid();
  const totalRaw = Number(asObj(query.searchinfo).totalhits ?? hits.length);
  const total = Number.isSafeInteger(totalRaw) && totalRaw >= 0 ? totalRaw : hits.length;
  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  for (const raw of hits) {
    const item = asObj(raw);
    const title = cleanText(item.title, 500);
    const pageId = typeof item.pageid === "number" && Number.isSafeInteger(item.pageid) ? String(item.pageid) : title;
    if (!title || !pageId || seen.has(pageId)) continue;
    seen.add(pageId);
    const snippet = cleanText(item.snippet, 800);
    const url = `${wikiBaseUrl}${articlePathPrefix}${encodeURIComponent(title.replace(/ /gu, "_"))}`;
    records.push({
      sourceAccountId: account, nativeId: pageId, title, creators: [],
      date: extractDate(item.timestamp), container: sourceLabel, doi: null, url, snippet,
      ...(snippet ? { excerptKind: "snippet" as const } : {}),
      originalConditions: { viewing: [sourceLabel], rights: [`Community-maintained MediaWiki open text (${sourceLabel}). Verify edition before citation.`] },
    });
  }
  return { records, total };
}

export function parseShugeWordPress(payload: unknown, account: string): { records: SourceRecord[]; total: number } {
  if (!Array.isArray(payload)) invalid();
  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  for (const raw of payload) {
    const item = asObj(raw);
    const id = typeof item.id === "number" && Number.isSafeInteger(item.id) ? String(item.id) : null;
    const title = cleanText(asObj(item.title).rendered ?? item.title, 600);
    const url = safeUrl(item.link);
    if (!id || !title || !url || seen.has(id)) continue;
    seen.add(id);
    const snippet = cleanText(asObj(item.excerpt).rendered, 1000);
    records.push({
      sourceAccountId: account, nativeId: `shuge:${id}`, title, creators: [],
      date: extractDate(item.date), container: "书格（Shuge）公开古籍藏品", doi: null, url, snippet,
      ...(snippet ? { excerptKind: "snippet" as const } : {}),
      originalConditions: { viewing: ["Shuge WordPress Portfolio API"], rights: ["Public-domain digitized ancient books curated by Shuge. Verify holding library credit on item page."] },
    });
  }
  return { records, total: records.length };
}

export function parseDataverseSearch(payload: unknown, account: string, key: DataverseKey): { records: SourceRecord[]; total: number } {
  const root = asObj(payload);
  const data = asObj(root.data);
  if (root.status !== "OK" || !Array.isArray(data.items)) invalid();
  const total = data.total_count;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < data.items.length) invalid();
  const collection = dataverseCollections[key];
  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  for (const raw of data.items) {
    const item = asObj(raw);
    const nativeId = cleanText(item.global_id, 256);
    const url = nativeId && datasetDoiLink(key,nativeId);
    if (!url || item.type !== "dataset" || item.versionState !== "RELEASED" ||
        !collection.aliases.some(alias=>alias===item.identifier_of_dataverse) || url !== item.url) invalid();
    const title = cleanText(item.name, 1000);
    if (!nativeId || !title || seen.has(nativeId)) continue;
    seen.add(nativeId);
    const creators = asList(item.authors).map((a) => cleanText(a, 200)).filter((a): a is string => !!a).slice(0, 30);
    const doi = nativeId.slice(4);
    if (!Number.isSafeInteger(item.majorVersion) || !Number.isSafeInteger(item.minorVersion) || Number(item.majorVersion)<1 || Number(item.minorVersion)<0) invalid();
    const snippet = cleanText(item.description, 1000);
    records.push({
      sourceAccountId: account, nativeId, title, creators,
      date: extractDate(item.published_at), container: collection.repository+" · V"+item.majorVersion+"."+item.minorVersion, doi, url, snippet,
      ...(snippet ? { excerptKind: "abstract" as const } : {}),
      originalConditions: { viewing: [collection.repository], rights: ["Dataverse open dataset metadata. Consult dataset terms of use before redistributing files."] },
    });
  }
  return { records, total };
}

export function parseHkpolyuBlacklight(payload: unknown, account: string): { records: SourceRecord[]; total: number } {
  const resp = asObj(asObj(payload).response);
  if (!Array.isArray(resp.docs)) invalid();
  const totalRaw = Number(asObj(resp.pages).total_count ?? resp.docs.length);
  const total = Number.isSafeInteger(totalRaw) && totalRaw >= 0 ? totalRaw : resp.docs.length;
  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  for (const raw of resp.docs) {
    const doc = asObj(raw);
    const id = cleanText(doc.id, 128);
    const title = cleanText(asList(doc.title_tesim)[0], 1000);
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    const creators = asList(doc.creator_tesim).map((c) => cleanText(c, 200)).filter((c): c is string => !!c).slice(0, 30);
    const snippet = cleanText(asList(doc.description_tesim)[0], 1000);
    records.push({
      sourceAccountId: account, nativeId: `hkpolyu:${id}`, title, creators,
      date: extractDate(asList(doc.date_created_tesim)[0]),
      container: cleanText(asList(doc.publisher_tesim)[0], 300) ?? "HKPolyU Rare Materials on Modern China",
      doi: null, url: `https://dc.lib.polyu.edu.hk/concern/generic_works/${encodeURIComponent(id)}`, snippet,
      ...(snippet ? { excerptKind: "snippet" as const } : {}),
      originalConditions: { viewing: ["HKPolyU Digital Collections (6969z0774)"], rights: ["Hong Kong Polytechnic University Library open digital collection metadata."] },
    });
  }
  return { records, total };
}

export function parseEastViewVeridianHtml(body: Buffer, account: string): { records: SourceRecord[]; total: number } {
  if (!Buffer.isBuffer(body) || body.byteLength > MAX_XML_BYTES) invalid();
  const html = new TextDecoder("utf-8", { fatal: false }).decode(body);
  if (!/Late Qing and Republican-Era Chinese Newspapers/iu.test(html)) invalid();
  const { document } = parseHTML(html);
  const pageTitle = document.title ?? "";
  const totalMatch = /of\s+([\d,]+)\s+for/iu.exec(pageTitle);
  const total = totalMatch?.[1] ? Number(totalMatch[1].replace(/,/gu, "")) : 0;
  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  const anchors = Array.from(document.querySelectorAll('a[href*="?a=d&d="]')) as Array<{ getAttribute(name: string): string | null; textContent: string | null }>;
  for (const anchor of anchors) {
    const href = anchor.getAttribute("href") ?? "";
    const dMatch = /[?&]d=([A-Za-z0-9_.-]+)/u.exec(href);
    const docId = dMatch?.[1];
    const title = cleanText(anchor.textContent, 500);
    if (!docId || !title || title.length < 3 || seen.has(docId)) continue;
    seen.add(docId);
    records.push({
      sourceAccountId: account, nativeId: `crl-lqrcn:${docId}`, title, creators: [],
      date: extractDate(title), container: "CRL Late Qing and Republican-Era Chinese Newspapers", doi: null,
      url: `https://gpa.eastview.com/crl/lqrcn/?a=d&d=${encodeURIComponent(docId)}`, snippet: null,
      originalConditions: { viewing: ["CRL / East View Global Press Archive Open Access"], rights: ["Open-access Center for Research Libraries historical Chinese newspaper collection."] },
    });
    if (records.length >= 20) break;
  }
  return { records, total: Math.max(total, records.length) };
}

export function parseJichengTcmHtml(body: Buffer, query: string, limit: number, account: string): { records: SourceRecord[]; total: number } {
  if (!Buffer.isBuffer(body) || body.byteLength > MAX_XML_BYTES) invalid();
  const html = new TextDecoder("utf-8", { fatal: false }).decode(body);
  if (!/中醫笈成|典籍/u.test(html)) invalid();
  const { document } = parseHTML(html);
  const terms = query.normalize("NFKC").toLowerCase().split(/[\s,;:，；：]+/u).filter(Boolean);
  const all: SourceRecord[] = [];
  const seen = new Set<string>();
  const anchors = Array.from(document.querySelectorAll("a[href]")) as Array<{ getAttribute(name: string): string | null; textContent: string | null }>;
  for (const anchor of anchors) {
    const href = anchor.getAttribute("href") ?? "";
    if (!href.endsWith("/index.html") || href.startsWith("..") || href.startsWith("http")) continue;
    const title = cleanText(anchor.textContent, 300);
    if (!title || seen.has(href)) continue;
    seen.add(href);
    const hay = `${title} ${href}`.normalize("NFKC").toLowerCase();
    if (terms.length && !terms.every((t) => hay.includes(t))) continue;
    all.push({
      sourceAccountId: account, nativeId: `jicheng:${href.replace(/\/index\.html$/u, "")}`, title, creators: [],
      date: null, container: "中醫笈成（公開中醫典籍庫）", doi: null,
      url: new URL(href, "https://jicheng.tw/tcm/book/index.html").toString(), snippet: null,
      originalConditions: { viewing: ["Jicheng TCM Open Classics Index"], rights: ["Public-domain traditional Chinese medical texts compiled on Jicheng TCM."] },
    });
  }
  return { records: all.slice(0, limit), total: all.length };
}

export function extractFirstHanChar(query: string): string | null {
  const match = /\p{Script=Han}/u.exec(query.normalize("NFC"));
  return match?.[0] ?? null;
}

export function parseZiToolsResponse(payload: unknown, char: string, account: string): { records: SourceRecord[]; total: number } {
  const root = asObj(payload);
  const glyph = cleanText(root._zi ?? root.__zi ?? root.zi, 16) ?? char;
  if (!Object.keys(root).length || (!root._zi && !root.__zi && !root.zi && !root.font)) invalid();
  const pinyin = asList(root.pinyin ?? root.py).map((v) => cleanText(v, 40)).filter((v): v is string => !!v).slice(0, 6);
  const shuowen = cleanText(asObj(root.shuowen).text ?? root.shuowen ?? root.meaning, 600);
  const snippet = [pinyin.length ? `读音: ${pinyin.join(", ")}` : null, shuowen].filter(Boolean).join(" · ") || `字统网字形与训诂记录：${glyph}`;
  return {
    records: [{
      sourceAccountId: account, nativeId: `zitools:${glyph}`, title: `字统网 · ${glyph}`, creators: [],
      date: null, container: "字统网（Zi.tools 汉字构形与训诂库）", doi: null,
      url: `https://zi.tools/zi/${encodeURIComponent(glyph)}`, snippet, excerptKind: "snippet",
      originalConditions: { viewing: ["Zi.tools Public Character JSON API"], rights: ["Consult Zi.tools character entry page for etymological source attributions."] },
    }],
    total: 1,
  };
}

export function parseInternetArchiveScoped(payload: unknown, account: string, collectionLabel: string): { records: SourceRecord[]; total: number } {
  const resp = asObj(asObj(payload).response);
  if (typeof resp.numFound !== "number" || !Number.isSafeInteger(resp.numFound) || resp.numFound < 0 || !Array.isArray(resp.docs)) invalid();
  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  for (const raw of resp.docs) {
    const doc = asObj(raw);
    const id = cleanText(doc.identifier, 128);
    const title = cleanText(asList(doc.title)[0], 1000);
    if (!id || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/u.test(id) || !title || seen.has(id)) continue;
    seen.add(id);
    const creators = asList(doc.creator).map((c) => cleanText(c, 200)).filter((c): c is string => !!c).slice(0, 30);
    records.push({
      sourceAccountId: account, nativeId: id, title, creators,
      date: extractDate(asList(doc.year)[0]), container: cleanText(asList(doc.publisher)[0], 300) ?? collectionLabel,
      doi: null, url: `https://archive.org/details/${id}`, snippet: null,
      originalConditions: { viewing: [collectionLabel], rights: ["Internet Archive public item metadata. Verify copyright and format on item page."] },
    });
  }
  return { records, total: resp.numFound };
}

export function parseDblpResponse(payload: unknown, account: string): { records: SourceRecord[]; total: number } {
  const hits = asObj(asObj(asObj(payload).result).hits);
  const totalRaw = Number(hits["@total"] ?? "");
  if (!Number.isSafeInteger(totalRaw) || totalRaw < 0) invalid();
  const records: SourceRecord[] = [];
  const seen = new Set<string>();
  for (const raw of asList(hits.hit)) {
    const hit = asObj(raw);
    const info = asObj(hit.info);
    const nativeId = cleanText(info.key ?? hit["@id"], 256);
    const title = cleanText(info.title, 1000);
    if (!nativeId || !title || seen.has(nativeId)) continue;
    seen.add(nativeId);
    const authorsRaw = asList(asObj(info.authors).author);
    const creators = authorsRaw.map((a) => cleanText(asObj(a).text ?? a, 200)).filter((c): c is string => !!c).slice(0, 50);
    const doi = extractDoi([cleanText(info.doi, 256), cleanText(asList(info.ee)[0], 512)]);
    const url = safeUrl(asList(info.ee)[0]) ?? safeUrl(info.url) ?? (doi ? `https://doi.org/${doi}` : null);
    records.push({
      sourceAccountId: account, nativeId: `dblp:${nativeId}`, title, creators,
      date: extractDate(info.year), container: cleanText(info.venue, 300), doi, url, snippet: null,
      originalConditions: { viewing: ["DBLP Publication API"], rights: ["DBLP bibliographic metadata (CC0 1.0)."] },
    });
  }
  return { records, total: totalRaw };
}
