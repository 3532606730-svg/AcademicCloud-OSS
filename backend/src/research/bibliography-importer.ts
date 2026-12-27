import { bibtexEntries, risEntries, jsonEntries, BIBLIOGRAPHY_PAGE_SIZE } from "../contracts/bibliography-batches.js";
import { importedItemType, importedWorkKey } from "../bibliography/import-identity.js";
import type { FilelessBibliographyInput } from "../contracts/manuscripts.js";
import type { ResearchSourcesService } from "../research-sources/service.js";
import { normalizedIsbn as normalizeIsbn } from "../bibliography/bibliography.js";

export type ImportedMaterialType = "book" | "article" | "chapter" | "thesis" | "webpage" | "manuscript" | "classic" | "other";

export interface ImportedBibliographyRecord {
  readonly sourceFormat: "bibtex" | "ris" | "zotero_json" | "csl_json" | "doi" | "isbn" | "url";
  readonly materialType: ImportedMaterialType;
  readonly title: string;
  readonly authors: readonly string[];
  readonly year: string | null;
  readonly container: string | null;
  readonly publisher: string | null;
  readonly volume: string | null;
  readonly issue: string | null;
  readonly pages: string | null;
  readonly doi: string | null;
  readonly isbn: string | null;
  readonly url: string | null;
  readonly abstract: string | null;
  readonly note?: string;
  readonly tags: readonly string[];
  readonly dedupKey: string;
}

function clean(value: unknown, max = 500): string | null {
  if (typeof value !== "string") return null;
  const s = value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, " ").replace(/[{}]/gu, "").replace(/\s+/gu, " ").trim().normalize("NFC");
  return s ? s.slice(0, max).trimEnd() : null;
}

function normalizeDoi(raw: unknown): string | null {
  const s = typeof raw === "string" ? raw.trim() : null;
  if (!s) return null;
  const stripped = s.replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/iu, "").toLowerCase();
  return /^10\.\d{4,9}\/\S+$/u.test(stripped) ? stripped : null;
}

function originalUrl(raw: unknown) {
  return typeof raw === "string" ? raw.trim() || null : null;
}

function mapType(raw: string | undefined): ImportedMaterialType {
  const type = importedItemType(raw);
  return type === "article-journal" ? "article" : type === "document" ? "other" : type;
}

type ParsedRecord = Omit<ImportedBibliographyRecord, "dedupKey">;

export function importedBibliography(record: ParsedRecord): FilelessBibliographyInput {
  return { itemType: importedItemType(record.materialType), title: record.title, authors: record.authors,
    containerTitle: record.container, publisher: record.publisher, year: record.year, volume: record.volume,
    issue: record.issue, pages: record.pages, doi: record.doi, isbn: record.isbn, url: record.url };
}

function withIdentity(record: ParsedRecord): ImportedBibliographyRecord {
  return { ...record, dedupKey: importedWorkKey(importedBibliography(record)) };
}

// URLs and DOI strings cannot safely be shortened. Keep each intact, and
// report the original index if its record cannot fit the SQLite JSON column.
function appendRecord(records: ImportedBibliographyRecord[], index: number, skipped: ((index: number) => void) | undefined, record: ParsedRecord) {
  const links = (record.url ?? "") + (record.doi ?? "");
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(links) ||
      (links.length && JSON.stringify(importedBibliography(record)).length > 65536)) {
    skipped?.(index);
    return;
  }
  records.push(withIdentity(record));
}

type SelectEntries = <T>(entries: T[]) => T[];
const first500: SelectEntries = entries => entries.slice(0, 500);

export function parseBibtexRecords(rawText: string, select: SelectEntries = first500, skipped?: (index: number) => void): ImportedBibliographyRecord[] {
  const records: ImportedBibliographyRecord[] = [];
  const entries = bibtexEntries(rawText);
  for (const [index, entry] of select(entries).entries()) {
    const typeMatch = entry.match(/^@([A-Za-z]+)\s*\{[^,]*,/u);
    if (!typeMatch) { skipped?.(index); continue; }
    const fields: Record<string, string> = {};
    const fieldRe = /([A-Za-z0-9_-]+)\s*=\s*(?:\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}|"([^"]*)"|([0-9]+))/gu;
    let m: RegExpExecArray | null;
    while ((m = fieldRe.exec(entry)) !== null) {
      fields[m[1]!.toLowerCase()] = (m[2] ?? m[3] ?? m[4] ?? "").trim();
    }
    const title = clean(fields.title, 400);
    if (!title) { skipped?.(index); continue; }
    const authors = (fields.author ?? "")
      .split(/\s+and\s+/iu)
      .map((a) => clean(a, 160))
      .filter((a): a is string => a !== null)
      .slice(0, 30);
    const year = clean(fields.year, 16)?.match(/\d{4}/u)?.[0] ?? null;
    const doi = normalizeDoi(fields.doi);
    const isbn = normalizeIsbn(fields.isbn);
    const tags = (fields.keywords ?? "").split(/[,;，；]/u).map((t) => clean(t, 64)).filter((t): t is string => t !== null).slice(0, 20);
    appendRecord(records,index,skipped,{
      sourceFormat: "bibtex",
      materialType: mapType(typeMatch[1]),
      title,
      authors,
      year,
      container: clean(fields.journal ?? fields.booktitle, 300),
      publisher: clean(fields.publisher, 200),
      volume: clean(fields.volume, 40),
      issue: clean(fields.number, 40),
      pages: clean(fields.pages, 60),
      doi,
      isbn,
      url: originalUrl(fields.url),
      abstract: clean(fields.abstract, 4000),
      tags,
    });
  }
  return records;
}

export function parseRisRecords(rawText: string, select: SelectEntries = first500, skipped?: (index: number) => void): ImportedBibliographyRecord[] {
  const records: ImportedBibliographyRecord[] = [];
  for (const [index, block] of select(risEntries(rawText)).entries()) {
    const lines = block.split(/\r?\n/u);
    let ty = "", title: string | null = null, container: string | null = null, publisher: string | null = null;
    let year: string | null = null, volume: string | null = null, issue: string | null = null, sp: string | null = null, ep: string | null = null;
    let doi: string | null = null, isbn: string | null = null, url: string | null = null, abstract: string | null = null;
    const authors: string[] = [], tags: string[] = [];
    for (const line of lines) {
      const m = line.match(/^([A-Z0-9]{2})\s*-\s*(.*)$/u);
      if (!m) continue;
      const [, tag, val] = m;
      const v = tag === "UR" || tag === "DO" ? val?.trim() : clean(val, 2000);
      if (!v) continue;
      if (tag === "TY") ty = v;
      else if ((tag === "TI" || tag === "T1") && !title) title = v.slice(0, 400);
      else if (tag === "AU" || tag === "A1") authors.push(v.slice(0, 160));
      else if ((tag === "PY" || tag === "Y1") && !year) year = v.match(/\d{4}/u)?.[0] ?? null;
      else if ((tag === "JO" || tag === "JF" || tag === "T2") && !container) container = v.slice(0, 300);
      else if (tag === "PB" && !publisher) publisher = v.slice(0, 200);
      else if (tag === "VL") volume = v.slice(0, 40);
      else if (tag === "IS") issue = v.slice(0, 40);
      else if (tag === "SP") sp = v.slice(0, 24);
      else if (tag === "EP") ep = v.slice(0, 24);
      else if (tag === "DO" && !doi) doi = normalizeDoi(v);
      else if (tag === "SN" && !isbn) isbn = normalizeIsbn(v);
      else if (tag === "UR" && !url) url = v;
      else if (tag === "AB" && !abstract) abstract = v.slice(0, 4000);
      else if (tag === "KW") tags.push(v.slice(0, 64));
    }
    if (!title) { skipped?.(index); continue; }
    const pages = sp && ep ? `${sp}-${ep}` : sp;
    appendRecord(records,index,skipped,{
      sourceFormat: "ris",
      materialType: mapType(ty),
      title,
      authors: authors.slice(0, 30),
      year,
      container,
      publisher,
      volume,
      issue,
      pages,
      doi,
      isbn,
      url,
      abstract,
      tags: tags.slice(0, 20),
    });
  }
  return records;
}

/** Parses Zotero JSON export or CSL-JSON arrays/objects. */
export function parseZoteroOrCslJson(rawJson: string, select: SelectEntries = first500, skipped?: (index: number) => void): ImportedBibliographyRecord[] {
  let parsed: unknown;
  try { parsed = JSON.parse(rawJson); } catch { return []; }
  const items = jsonEntries(parsed);
  const records: ImportedBibliographyRecord[] = [];
  for (const [index, raw] of select(items).entries()) {
    if (typeof raw !== "object" || raw === null) { skipped?.(index); continue; }
    const item = raw as Record<string, unknown>;
    const title = clean(item.title, 400);
    if (!title) { skipped?.(index); continue; }
    const rawCreators = Array.isArray(item.author) ? item.author : Array.isArray(item.creators) ? item.creators : [];
    const authors = rawCreators
      .map((c) => {
        if (typeof c === "string") return clean(c, 160);
        if (typeof c !== "object" || c === null) return null;
        const o = c as Record<string, unknown>;
        return clean(o.literal ?? o.name ?? [o.given ?? o.firstName, o.family ?? o.lastName].filter(Boolean).join(" "), 160);
      })
      .filter((a): a is string => a !== null)
      .slice(0, 30);
    const issued = item.issued as { "date-parts"?: unknown[][] } | undefined;
    const year = clean(String(issued?.["date-parts"]?.[0]?.[0] ?? item.date ?? item.year ?? ""), 32)?.match(/\d{4}/u)?.[0] ?? null;
    const doi = normalizeDoi(item.DOI ?? item.doi);
    const rawIsbn = item.ISBN ?? item.isbn;
    const isbn = Array.isArray(rawIsbn) ? rawIsbn.map(normalizeIsbn).find(Boolean) ?? null : normalizeIsbn(rawIsbn);
    const rawTags = Array.isArray(item.tags) ? item.tags : [];
    const tags = rawTags
      .map((t) => clean(typeof t === "string" ? t : (t as { tag?: string })?.tag, 64))
      .filter((t): t is string => t !== null)
      .slice(0, 20);
    const isZotero = "itemType" in item || "creators" in item;
    appendRecord(records,index,skipped,{
      sourceFormat: isZotero ? "zotero_json" : "csl_json",
      materialType: mapType(String(item.itemType ?? item.type ?? "")),
      title,
      authors,
      year,
      container: clean(item["container-title"] ?? item.publicationTitle ?? item.bookTitle, 300),
      publisher: clean(item.publisher, 200),
      volume: clean(item.volume, 40),
      issue: clean(item.issue, 40),
      pages: clean(item.page ?? item.pages, 60),
      doi,
      isbn,
      url: originalUrl(item.URL ?? item.url),
      abstract: clean(item.abstract ?? item.abstractNote, 4000),
      ...(typeof item.note === "string" && item.note.trim() ? { note: item.note.trim().replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, " ").slice(0, 1000) } : {}),
      tags,
    });
  }
  return records;
}

export function autoParseBibliographyText(rawText: string, select: SelectEntries = first500, skipped?: (index: number) => void): ImportedBibliographyRecord[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) return parseZoteroOrCslJson(trimmed, select, skipped);
  if (/^@[A-Za-z]+\s*\{/mu.test(trimmed)) return parseBibtexRecords(trimmed, select, skipped);
  if (/^TY\s*-\s*/mu.test(trimmed)) return parseRisRecords(trimmed, select, skipped);
  return [];
}

/** The cursor counts input entries, including those without a usable title. */
export function parseBibliographyPage(rawText: string, offset: number) {
  const limit = BIBLIOGRAPHY_PAGE_SIZE;
  const skippedOffsets: number[] = [];
  let examined = 0;
  let nextOffset: number | null = null;
  const records = autoParseBibliographyText(rawText, entries => {
    const page = entries.slice(offset, offset + limit);
    examined = page.length;
    if (offset + examined < entries.length) nextOffset = offset + examined;
    return page;
  }, index => skippedOffsets.push(offset + index));
  return { records, examined, nextOffset, skippedOffsets };
}

/** Resolves a DOI, ISBN, or public scholarly HTTPS URL into a normalized ImportedBibliographyRecord through ResearchSourcesService. */
export async function resolveIdentifierToBibliography(
  accountId: string,
  identifier: string,
  researchSources: Pick<ResearchSourcesService, "federatedSearch" | "readPublicWebpage">,
  signal: AbortSignal,
): Promise<ImportedBibliographyRecord | null> {
  const trimmed = identifier.trim();
  const doi = normalizeDoi(trimmed);
  if (doi) {
    const res = await researchSources.federatedSearch(accountId, { query: doi, databaseKeys: ["crossref_works", "openalex_works"], includeConfiguredSources: false, maxResultsPerSource: 3 }, signal);
    const top = res.academicDatabaseResults.find((r) => normalizeDoi(r.doi) === doi);
    if (!top) return null;
    return withIdentity({
      sourceFormat: "doi", materialType: "other", title: top.title, authors: top.creators,
      year: top.date?.slice(0, 4) ?? null, container: top.container, publisher: null, volume: null, issue: null, pages: null,
      doi: top.doi ?? doi, isbn: null, url: top.url, abstract: top.excerptSource?.kind === "abstract" ? top.abstractOrSnippet : null, tags: [],
    });
  }
  const isbn = normalizeIsbn(trimmed);
  if (isbn) {
    const res = await researchSources.federatedSearch(accountId, { query: `isbn:${isbn}`, databaseKeys: ["google_books_volumes"], includeConfiguredSources: false, maxResultsPerSource: 3 }, signal);
    const top = res.academicDatabaseResults.find((r) => r.isbns?.includes(isbn));
    if (!top) return null;
    return withIdentity({
      sourceFormat: "isbn", materialType: "book", title: top.title, authors: top.creators,
      year: top.date?.slice(0, 4) ?? null, container: null, publisher: top.container, volume: null, issue: null, pages: null,
      doi: top.doi, isbn, url: top.url, abstract: top.excerptSource?.kind === "abstract" ? top.abstractOrSnippet : null, tags: [],
    });
  }
  if (/^https:\/\//iu.test(trimmed)) {
    const web = await researchSources.readPublicWebpage(accountId, { url: trimmed, maxCharacters: 2000 }, signal);
    if (web.status !== "ok" || !web.document) return null;
    const meta = web.document.metadata;
    const year = meta.publishedDate?.match(/\d{4}/u)?.[0] ?? null;
    return withIdentity({
      sourceFormat: "url", materialType: "webpage", title: web.document.title,
      authors: meta.authors.length ? meta.authors : (meta.byline ? [meta.byline] : []),
      year, container: meta.containerTitle ?? meta.siteName, publisher: null, volume: null, issue: null, pages: null,
      doi: meta.doi, isbn: null, url: web.url, abstract: meta.abstract ?? null, tags: [],
    });
  }
  return null;
}
