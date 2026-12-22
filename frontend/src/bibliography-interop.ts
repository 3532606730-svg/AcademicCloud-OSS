import { cleanText, extractYear } from "../../backend/src/bibliography/export-files.ts";
export { exportSourcesToBibTex, exportSourcesToRis } from "../../backend/src/bibliography/export-files.ts";
import { importedItemType } from "../../backend/src/bibliography/import-identity.ts";
import type { FilelessBibliographyInput } from "./manuscript-api.ts";

const MAX_IMPORT_CHARS = 2 * 1024 * 1024;
const MAX_IMPORT_ENTRIES = 500;

function safeUrl(raw: string | undefined | null): string | null {
  const value = cleanText(raw, 500);
  return /^https?:\/\/[^\s"'<>]+$/iu.test(value) ? value : null;
}

function unescapeBibValue(raw: string): string {
  return raw
    .replace(/\\&/gu, "&")
    .replace(/\\%/gu, "%")
    .replace(/\\_/gu, "_")
    .replace(/--/gu, "–")
    .replace(/[{}]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function readBalancedBibValue(source: string, start: number): { value: string; next: number } {
  let i = start;
  while (i < source.length && /\s/u.test(source[i]!)) i++;
  if (i >= source.length) return { value: "", next: i };
  const opener = source[i]!;
  if (opener === "{") {
    let depth = 0;
    let out = "";
    for (; i < source.length; i++) {
      const ch = source[i]!;
      if (ch === "{") {
        if (depth > 0) out += ch;
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) return { value: out, next: i + 1 };
        out += ch;
      } else {
        out += ch;
      }
    }
    return { value: out, next: i };
  }
  if (opener === '"') {
    i++;
    let depth = 0;
    let out = "";
    for (; i < source.length; i++) {
      const ch = source[i]!;
      if (ch === "{") {
        depth++;
        out += ch;
      } else if (ch === "}") {
        depth = Math.max(0, depth - 1);
        out += ch;
      } else if (ch === '"' && depth === 0) {
        return { value: out, next: i + 1 };
      } else {
        out += ch;
      }
    }
    return { value: out, next: i };
  }
  let end = i;
  while (end < source.length && !/[,}\r\n]/u.test(source[end]!)) end++;
  return { value: source.slice(i, end).trim(), next: end };
}

export function parseBibTex(input: string): FilelessBibliographyInput[] {
  if (!input || input.length > MAX_IMPORT_CHARS) return [];
  const entries: FilelessBibliographyInput[] = [];
  let cursor = 0;

  while (cursor < input.length && entries.length < MAX_IMPORT_ENTRIES) {
    const at = input.indexOf("@", cursor);
    if (at < 0) break;
    const headerMatch = /^@([A-Za-z]+)\s*[{(]/u.exec(input.slice(at));
    if (!headerMatch) {
      cursor = at + 1;
      continue;
    }
    const entryType = headerMatch[1]!.toLowerCase();
    const openPos = at + headerMatch[0].length - 1;
    const closeChar = input[openPos] === "(" ? ")" : "}";

    let depth = 0;
    let endPos = -1;
    for (let i = openPos; i < input.length; i++) {
      const ch = input[i]!;
      if (ch === "{" || (closeChar === ")" && ch === "(")) depth++;
      else if (ch === "}" || (closeChar === ")" && ch === ")")) {
        depth--;
        if (depth === 0) {
          endPos = i;
          break;
        }
      }
    }
    if (endPos < 0) break;
    cursor = endPos + 1;
    if (entryType === "comment" || entryType === "preamble" || entryType === "string") continue;

    const body = input.slice(openPos + 1, endPos);
    const firstComma = body.indexOf(",");
    if (firstComma < 0) continue;

    const fields = new Map<string, string>();
    let pos = firstComma + 1;
    while (pos < body.length) {
      while (pos < body.length && /[\s,]/u.test(body[pos]!)) pos++;
      if (pos >= body.length) break;
      const keyMatch = /^([A-Za-z0-9_-]+)\s*=\s*/u.exec(body.slice(pos));
      if (!keyMatch) {
        const nextComma = body.indexOf(",", pos);
        if (nextComma < 0) break;
        pos = nextComma + 1;
        continue;
      }
      const key = keyMatch[1]!.toLowerCase();
      pos += keyMatch[0].length;
      const { value, next } = readBalancedBibValue(body, pos);
      pos = next;
      const cleaned = unescapeBibValue(value);
      if (cleaned) fields.set(key, cleaned);
    }

    const title = cleanText(fields.get("title"), 300);
    if (!title) continue;
    const rawAuthor = fields.get("author") ?? fields.get("editor") ?? "";
    const authors = rawAuthor
      ? rawAuthor
          .split(/\s+and\s+/iu)
          .map((a) => cleanText(a, 120))
          .filter(Boolean)
          .slice(0, 20)
      : [];
    const containerTitle = cleanText(fields.get("journal") ?? fields.get("booktitle") ?? fields.get("series"), 300) || null;
    const publisher = cleanText(fields.get("publisher") ?? fields.get("school") ?? fields.get("institution"), 200) || null;
    const year = extractYear(fields.get("year") ?? fields.get("date"));
    const volume = cleanText(fields.get("volume"), 40) || null;
    const issue = cleanText(fields.get("number") ?? fields.get("issue"), 40) || null;
    const pages = cleanText(fields.get("pages"), 60) || null;
    const doi = cleanText(fields.get("doi"), 160) || null;
    const isbn = cleanText(fields.get("isbn"), 64) || null;
    const url = safeUrl(fields.get("url"));

    entries.push({
      title,
      authors,
      year,
      containerTitle,
      publisher,
      volume,
      issue,
      pages,
      doi,
      isbn,
      url,
      itemType: importedItemType(entryType),
    });
  }
  return entries;
}

export function parseRis(input: string): FilelessBibliographyInput[] {
  if (!input || input.length > MAX_IMPORT_CHARS) return [];
  const entries: FilelessBibliographyInput[] = [];
  const lines = input.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  let current: {
    type: string;
    title: string;
    authors: string[];
    year: string;
    containerTitle: string;
    publisher: string;
    volume: string;
    issue: string;
    sp: string;
    ep: string;
    doi: string;
    isbn: string;
    url: string;
  } | null = null;

  const flush = () => {
    if (!current || entries.length >= MAX_IMPORT_ENTRIES) {
      current = null;
      return;
    }
    const title = cleanText(current.title, 300);
    if (title) {
      const pages = current.sp && current.ep
        ? `${current.sp}–${current.ep}`
        : cleanText(current.sp || current.ep, 60) || null;
      entries.push({
        title,
        authors: current.authors.slice(0, 20),
        year: extractYear(current.year),
        containerTitle: cleanText(current.containerTitle, 300) || null,
        publisher: cleanText(current.publisher, 200) || null,
        volume: cleanText(current.volume, 40) || null,
        issue: cleanText(current.issue, 40) || null,
        pages,
        doi: cleanText(current.doi, 160) || null,
        isbn: cleanText(current.isbn, 64) || null,
        url: safeUrl(current.url),
        itemType: importedItemType(current.type),
      });
    }
    current = null;
  };

  for (const line of lines) {
    const match = /^([A-Z0-9]{2})\s{1,2}-\s?(.*)$/u.exec(line);
    if (!match) continue;
    const tag = match[1]!;
    const val = match[2]!.trim();
    if (tag === "TY") {
      flush();
      current = {
        type: val,
        title: "",
        authors: [],
        year: "",
        containerTitle: "",
        publisher: "",
        volume: "",
        issue: "",
        sp: "",
        ep: "",
        doi: "",
        isbn: "",
        url: "",
      };
      continue;
    }
    if (tag === "ER") {
      flush();
      continue;
    }
    if (!current || !val) continue;
    if ((tag === "TI" || tag === "T1") && !current.title) current.title = val;
    else if (tag === "AU" || tag === "A1") current.authors.push(cleanText(val, 120));
    else if ((tag === "PY" || tag === "Y1" || tag === "DA") && !current.year) current.year = val;
    else if ((tag === "T2" || tag === "JF" || tag === "JO" || tag === "JA") && !current.containerTitle) current.containerTitle = val;
    else if (tag === "PB" && !current.publisher) current.publisher = val;
    else if (tag === "VL" && !current.volume) current.volume = val;
    else if (tag === "IS" && !current.issue) current.issue = val;
    else if (tag === "SP" && !current.sp) current.sp = val;
    else if (tag === "EP" && !current.ep) current.ep = val;
    else if (tag === "DO" && !current.doi) current.doi = val;
    else if (tag === "SN" && !current.isbn) current.isbn = val;
    else if (tag === "UR" && !current.url) current.url = val;
  }
  flush();
  return entries;
}

export function parseBibliographyFile(
  filename: string,
  text: string,
): { format: "bibtex" | "ris"; entries: FilelessBibliographyInput[] } {
  const lower = filename.toLowerCase();
  const looksRis = lower.endsWith(".ris") || /^\s*TY\s{1,2}-/mu.test(text);
  if (looksRis) {
    return { format: "ris", entries: parseRis(text) };
  }
  return { format: "bibtex", entries: parseBibTex(text) };
}
