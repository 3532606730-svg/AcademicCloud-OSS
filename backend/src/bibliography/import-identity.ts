import { normalizedIsbn } from "./bibliography.js";
import type { FilelessBibliographyInput } from "../contracts/manuscripts.js";

type ItemType = NonNullable<FilelessBibliographyInput["itemType"]>;

const sourceTypes: Readonly<Record<string, ItemType>> = {
  book: "book", edbook: "book", monograph: "book", editedbook: "book", "edited-book": "book", booklet: "book", ebook: "book",
  chapter: "chapter", "book-chapter": "chapter", booksection: "chapter", "book-section": "chapter", chap: "chapter",
  inbook: "chapter", incollection: "chapter", inproceedings: "chapter", conferencepaper: "chapter",
  "paper-conference": "chapter", sect: "chapter", conf: "chapter", cpaper: "chapter", "proceedings-article": "chapter",
  article: "article-journal", journalarticle: "article-journal", "article-journal": "article-journal",
  "journal-article": "article-journal", jour: "article-journal", jfull: "article-journal", mgzn: "article-journal",
  thesis: "thesis", phdthesis: "thesis", mastersthesis: "thesis", thes: "thesis", dissertation: "thesis",
  manuscript: "manuscript", unpublished: "manuscript", mans: "manuscript", manscpt: "manuscript", unpb: "manuscript",
  webpage: "webpage", "web-page": "webpage", website: "webpage", online: "webpage", www: "webpage", elec: "webpage",
  ancient: "classic", clswk: "classic", classic: "classic",
};

/** Translate declared citation-format types. A generic or unknown type stays a generic document. */
export function importedItemType(raw: string | undefined): ItemType {
  const key = raw?.trim().toLowerCase() ?? "";
  return Object.hasOwn(sourceTypes, key) ? sourceTypes[key]! : "document";
}

type Identity = Pick<FilelessBibliographyInput, "title" | "year" | "doi" | "isbn" | "itemType" | "pages" | "containerTitle" | "volume" | "issue" | "publisher">
  & { authors?: readonly string[] };

const normalized = (s?: string | null) => (s ?? "").normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();

export function workDoi(value?: string | null): string | null {
  const doi = normalized(value).replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/u, "");
  return /^10\.\d{4,9}\/\S+$/u.test(doi) ? doi : null;
}

export function importedWorkKey(work: Identity): string {
  const doi = workDoi(work.doi);
  if (doi) return "doi:" + doi;
  const isbn = normalizedIsbn(work.isbn);
  if (isbn && work.itemType === "book" && !(work.containerTitle && work.pages)) return "isbn:" + isbn;
  // Chapters can have the same ISBN, title and year in different volumes. Keep their locators.
  const names = (work.authors ?? []).map(author => normalized(author).replace(/^([^,]+),\s*([^,]+)$/u, "$2 $1"));
  return "work:" + JSON.stringify([normalized(work.title), normalized(work.year), isbn, normalized(work.containerTitle),
    normalized(work.volume), normalized(work.issue), normalized(work.pages).replace(/\s*[-–—]+\s*/gu, "-"), names, normalized(work.publisher)]);
}
