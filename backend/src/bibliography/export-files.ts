import type { FilelessBibliographyInput, ProjectSourceView } from "../contracts/manuscripts.js";

type ItemType = NonNullable<FilelessBibliographyInput["itemType"]>;

export function cleanText(raw: string | undefined | null, maxLen = 500): string {
  if (!raw) return "";
  return raw.replace(/\s+/gu, " ").trim().slice(0, maxLen);
}

export function extractYear(raw: string | undefined | null): string | null {
  const text = cleanText(raw, 60);
  if (!text) return null;
  const match = /\b(\d{4})\b/u.exec(text);
  return match ? match[1]! : text.slice(0, 20);
}

function escapeBibField(value: string): string {
  return value.replace(/[{}]/gu, "").replace(/\s+/gu, " ").trim();
}

function bibTypeOf(itemType?: ItemType): string {
  switch (itemType) {
    case "article-journal":
      return "article";
    case "chapter":
      return "incollection";
    case "thesis":
      return "phdthesis";
    case "manuscript":
      return "unpublished";
    case "webpage":
      return "online";
    case "document":
      return "misc";
    default:
      return "book";
  }
}

function risTypeOf(itemType?: ItemType): string {
  switch (itemType) {
    case "article-journal":
      return "JOUR";
    case "chapter":
      return "CHAP";
    case "thesis":
      return "THES";
    case "manuscript":
      return "MANSCPT";
    case "classic":
      return "BOOK";
    case "webpage":
      return "ELEC";
    case "document":
      return "GEN";
    default:
      return "BOOK";
  }
}

function citeKey(source: ProjectSourceView, index: number): string {
  const firstAuthor = (source.authors[0] ?? "ref").replace(/[^A-Za-z0-9]/gu, "").toLowerCase().slice(0, 12);
  const year = extractYear(source.year) ?? "nd";
  const prefix = firstAuthor || `src${index + 1}`;
  return `${prefix}${year}_${index + 1}`;
}

export function exportSourcesToBibTex(sources: readonly ProjectSourceView[]): string {
  return sources
    .map((src, idx) => {
      const bib = src.bibliography;
      const type = bibTypeOf(bib?.itemType);
      const lines: string[] = [`@${type}{${citeKey(src, idx)},`];
      lines.push(`  title = {${escapeBibField(bib?.title ?? src.displayTitle)}},`);
      const authors = bib?.authors?.length ? bib.authors : src.authors;
      if (authors.length > 0) {
        lines.push(`  author = {${authors.map(escapeBibField).join(" and ")}},`);
      }
      const year = bib?.year ?? src.year;
      if (year) lines.push(`  year = {${escapeBibField(year)}},`);
      if (bib?.containerTitle) {
        const containerKey = type === "article" ? "journal" : "booktitle";
        lines.push(`  ${containerKey} = {${escapeBibField(bib.containerTitle)}},`);
      }
      if (bib?.publisher) lines.push(`  publisher = {${escapeBibField(bib.publisher)}},`);
      if (bib?.volume) lines.push(`  volume = {${escapeBibField(bib.volume)}},`);
      if (bib?.issue) lines.push(`  number = {${escapeBibField(bib.issue)}},`);
      if (bib?.pages) lines.push(`  pages = {${escapeBibField(bib.pages)}},`);
      if (bib?.doi) lines.push(`  doi = {${escapeBibField(bib.doi)}},`);
      if (bib?.isbn) lines.push(`  isbn = {${escapeBibField(bib.isbn)}},`);
      if (bib?.url) lines.push(`  url = {${escapeBibField(bib.url)}},`);
      if (src.note.trim()) lines.push(`  note = {${escapeBibField(src.note)}},`);
      lines.push("}");
      return lines.join("\n");
    })
    .join("\n\n") + (sources.length > 0 ? "\n" : "");
}

export function exportSourcesToRis(sources: readonly ProjectSourceView[]): string {
  return sources
    .map((src) => {
      const bib = src.bibliography;
      const lines: string[] = [`TY  - ${risTypeOf(bib?.itemType)}`];
      lines.push(`TI  - ${cleanText(bib?.title ?? src.displayTitle, 300)}`);
      const authors = bib?.authors?.length ? bib.authors : src.authors;
      for (const author of authors) {
        lines.push(`AU  - ${cleanText(author, 120)}`);
      }
      const year = bib?.year ?? src.year;
      if (year) lines.push(`PY  - ${cleanText(year, 20)}`);
      if (bib?.containerTitle) lines.push(`T2  - ${cleanText(bib.containerTitle, 300)}`);
      if (bib?.publisher) lines.push(`PB  - ${cleanText(bib.publisher, 200)}`);
      if (bib?.volume) lines.push(`VL  - ${cleanText(bib.volume, 40)}`);
      if (bib?.issue) lines.push(`IS  - ${cleanText(bib.issue, 40)}`);
      if (bib?.pages) {
        const parts = bib.pages.split(/[-–—]/u).map((s) => s.trim()).filter(Boolean);
        if (parts[0]) lines.push(`SP  - ${parts[0]}`);
        if (parts[1]) lines.push(`EP  - ${parts[1]}`);
      }
      if (bib?.doi) lines.push(`DO  - ${cleanText(bib.doi, 160)}`);
      if (bib?.isbn) lines.push(`SN  - ${cleanText(bib.isbn, 64)}`);
      if (bib?.url) lines.push(`UR  - ${cleanText(bib.url, 500)}`);
      if (src.note.trim()) lines.push(`N1  - ${cleanText(src.note, 500)}`);
      lines.push("ER  - ");
      return lines.join("\r\n");
    })
    .join("\r\n\r\n") + (sources.length > 0 ? "\r\n" : "");
}
