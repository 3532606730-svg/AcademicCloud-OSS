import { pageSamples, pageWindowLimit, pageWindowText } from "./search-page-samples.mjs";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { deflateSync, inflateSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

import { pageReading } from "./page-reading.mjs";
import { ocrContract } from "./windows-ocr.mjs";

const { hasMachinePageText } = await ocrContract();
const packagedFold = new URL("../compute-runtime/node_modules/@academiccloud/compute-contracts/dist/han-fold.js", import.meta.url);
const { foldHistoricalVariants } = await import(existsSync(packagedFold) ? packagedFold :
  new URL("../../compute-contracts/dist/han-fold.js", import.meta.url));
const {pageTerms,queryUnits,matchAny} = await import(new URL("text-index.js", existsSync(packagedFold) ? packagedFold :
  new URL("../../compute-contracts/dist/han-fold.js", import.meta.url)));
const segments = new Intl.Segmenter("und");
const spacedHan = /(?<=\p{Script=Han})[\t\p{Zs}]+(?=\p{Script=Han})/gu;

function normalize(text) {
  // Windows OCR may insert a horizontal space between every Han glyph in a line.
  const joined = /\p{Script=Han}/u.test(text) ? text.replace(spacedHan, "") : text;
  // A single ordinary space is already normalized. Avoid copying every word.
  return foldHistoricalVariants(joined).replaceAll("\0", "\uFFFD").replace(/(?:[^\S ]| \s)\s*/gu, " ");
}

// A lossy per-edition prefilter for literal UTF-16 substring scans only.
// A missing bit proves absence. Collisions always go back to the original rows.
// Bump the format when buildRows, OCR projections or search folding changes.
const hintVersion = "grams2-" + process.versions.unicode + "-";
// Separate all UTF-16 code units from the hashed pairs and triples so
// very long volumes do not saturate single-character lookups.
const characterBytes = 65536 / 8;
const hintLimit = 256 * 1024;
function visitGram(bits, mask, value, test) {
  const mixed = Math.imul(value, 0x9e3779b1);
  const bit = 65536 + ((mixed ^ (mixed >>> 16)) & mask);
  const flag = 1 << (bit & 7);
  if (test) return (bits[bit >>> 3] & flag) !== 0;
  bits[bit >>> 3] |= flag;
  return true;
}

function markGrams(text, bits, test = false) {
  const mask = (bits.length - characterBytes) * 8 - 1;
  // Keep the previous UTF-16 units within this row, including surrogate halves.
  let previous = 0, older = 0;
  for (let i = 0; i < text.length; i++) {
    const a = text.charCodeAt(i);
    const flag = 1 << (a & 7);
    if (test) {
      if (!(bits[a >>> 3] & flag)) return false;
    } else bits[a >>> 3] |= flag;
    if (i > 0) {
      const pair = a + Math.imul(previous, 65599);
      if (!visitGram(bits, mask, pair, test)) return false;
      if (i > 1 && !visitGram(bits, mask, pair + Math.imul(older, 0x85ebca6b), test)) return false;
    }
    older = previous;
    previous = a;
  }
  return true;
}

export function searchHintFilter(query, matchMode) {
  const needle = matchMode === "exact" ? query.trim() : normalize(query).trim();
  return hint => {
    if (typeof hint !== "string" || !hint.startsWith(hintVersion) || hint.length > hintLimit * 2) return undefined;
    const encoded = hint.slice(hintVersion.length);
    try {
      const compressed = Buffer.from(encoded, "base64");
      if (compressed.toString("base64") !== encoded) return undefined;
      const bits = inflateSync(compressed, { maxOutputLength: hintLimit + characterBytes });
      const bytes = bits.length - characterBytes;
      if (bytes < 256 || (bytes & (bytes - 1))) return undefined;
      return markGrams(needle, bits, true);
    } catch { return undefined; }
  };
}

function snippet({ text, lookup = text }, raw, needle) {
  const literal = text.indexOf(raw);
  let from = literal, to = literal + raw.length;
  if (literal < 0) {
    const start = normalize(lookup).indexOf(needle), end = start + needle.length;
    // Grapheme boundaries keep ligatures, combining marks and surrogate pairs in the source excerpt.
    const gaps = lookup.matchAll(spacedHan);
    let gap = gaps.next().value;
    let offset = 0, previousSpace = false;
    from = -1;
    for (const { segment, index } of segments.segment(lookup)) {
      while (gap && index >= gap.index + gap[0].length) gap = gaps.next().value;
      if (gap && index >= gap.index) continue;
      const value = normalize(segment);
      if (value === " " && previousSpace) continue;
      previousSpace = value.endsWith(" ");
      offset += value.length;
      if (from < 0 && offset > start) from = index;
      if (offset >= end) { to = index + segment.length; break; }
    }
  }
  let left = Math.max(0, from - 48);
  let right = Math.min(text.length, to + 92);
  if (left > 0 && /[\udc00-\udfff]/u.test(text[left])) left -= 1;
  if (right < text.length && /[\udc00-\udfff]/u.test(text[right])) right += 1;
  const prefix = left > 0 ? "…" : "";
  const source = lookup.slice(from, to);
  const layoutForm = value => value.replace(spacedHan, "").normalize("NFKC").toLocaleLowerCase("und").replaceAll("\0", "\uFFFD").replace(/\s+/gu, " ");
  const hanVariant = /\p{Script=Han}/u.test(source + raw) && layoutForm(source) !== layoutForm(raw);
  const matchKind = literal >= 0 ? "exact" : hanVariant ? "variant_folded" : "normalized";
  return { snippet: prefix + text.slice(left, right) + (right < text.length ? "…" : ""),
    quoteRange: [prefix.length, prefix.length + right - left],
    matchRange: [prefix.length + from - left, prefix.length + to - left], matchKind };
}

function buildRows(books) {
  return books.flatMap(book => {
    const recognized = new Map((book.ocrPages ?? [])
      .filter(item => item.correctedText !== undefined || hasMachinePageText(item.text)).map(item => [item.page, item]));
    const native = new Map(book.pages.map(item => [item.page,item.text]));
    const physicalPages = [...new Set([...native.keys(),...recognized.keys()])].sort((a,b) => a-b);
    return physicalPages.flatMap(physicalPage => {
      const ocr = recognized.get(physicalPage);
      const corrected = typeof ocr?.correctedText === "string";
      const text = corrected ? ocr.correctedText : ocr?.text ?? native.get(physicalPage);
      const original = native.get(physicalPage);
      const target = {
        key: book.key, title: book.title, resourceId: book.source.resourceId, sourceId: book.source.sourceId,
        libraryId: book.source.libraryId ?? null, physicalPage, retention: book.retention,
        textSource: corrected ? "private_ocr_correction" : ocr === undefined ? "native" : "device_ocr",
        ...(corrected && {correctionRevision:ocr.revision}),
      };
      const rows = text.trim() ? [{ text, target }] : [];
      // Index a second reading with the same UTF-16 offsets. Only spaces
      // between Han characters collapse. The original row wins ties, including
      // queries with the actual line break. Always quote the untouched text.
      if (rows.length && ocr?.columnBreaks?.length) {
        const breaks = new Set(ocr.columnBreaks);
        const lookup = text.replace(/\n/g, (lf, i) => breaks.has(i) ? " " : lf);
        rows.push({ ...rows[0], lookup });
      }
      // Full-page OCR may miss native words. Keep separate offset spaces and
      // prefer the Reader's native layer on ties. A full correction supersedes
      // the page, while a corrected supplemental region covers only its area.
      if (ocr && (!corrected || ocr.analysis?.supplementalRegions) && original?.trim()) {
        const { correctionRevision, ...nativeTarget } = target;
        const row = { text: original, target: { ...nativeTarget, textSource: "native" } };
        if (corrected) rows.push(row);
        else rows.unshift(row);
      }
      return rows;
    });
  });
}

function searchDatabase() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA temp_store = MEMORY; PRAGMA page_size = 4096; PRAGMA max_page_count = 24576;");
  return db;
}

const sqliteFull = error => (error?.errcode & 0xff) === 13;

const nativeHit = ({key,page,text}) => ({key,page,digest:createHash("sha256").update(text).digest("hex")});

// FTS5 ranks one complete corpus. For a bounded scan, SQLite's matchinfo
// exposes the per-page phrase counts and lengths that FTS5 rank alone
// cannot supply. Keep the same unicode61 tokenizer and quoted query units.
// No text, postings or statistics are persisted outside the encrypted store.
function nativeStats(rows, match, partial) {
  const stats = { pages:0, tokens:0, hits:[], partial, available:rows.length > 0 };
  function collect(start, end) {
    let db = searchDatabase();
    try {
      db.exec(`CREATE VIRTUAL TABLE docs USING fts4(terms,content='',tokenize=unicode61 'remove_diacritics=0');
        CREATE VIRTUAL TABLE vocabulary USING fts4aux(docs);
        BEGIN`);
      const add = db.prepare("INSERT INTO docs(docid,terms) VALUES (?,?)");
      let pages = 0;
      for (let id = start; id < end; id++) {
        const terms = pageTerms(rows[id].text);
        if (!terms) continue;
        add.run(BigInt(id), terms);
        pages++;
      }
      db.exec("COMMIT");
      // 'l' is the length of the sole column, 'y' one count per phrase.
      const hits = [];
      for (const {id, counts} of db.prepare("SELECT docid id, matchinfo(docs,'ly') counts FROM docs WHERE docs MATCH ?").iterate(match)) {
        const [length, ...frequencies] = new Uint32Array(counts.buffer, counts.byteOffset, counts.byteLength / 4);
        hits.push({hit:nativeHit(rows[id]), length, frequencies});
      }
      stats.tokens += db.prepare("SELECT sum(occurrences) AS total FROM vocabulary WHERE col='*'").get().total ?? 0;
      stats.pages += pages;
      for (const hit of hits) stats.hits.push(hit);
    } catch (error) {
      if (!sqliteFull(error) || end - start <= 1) throw error;
      db.close();
      db = null;
      const middle = start + Math.floor((end - start) / 2);
      collect(start, middle);
      collect(middle, end);
    } finally {
      db?.close();
    }
  }
  if (rows.length) collect(0, rows.length);
  return stats;
}

// SQLite FTS5 bm25(), including its non-positive IDF floor. Merge counts
// before ranking so moving a book between batches cannot change pagination.
export function rankNativeBatches(batches) {
  if (!batches.some(batch => batch.available)) return null;
  const pages = batches.reduce((n, batch) => n + batch.pages, 0);
  const average = batches.reduce((n, batch) => n + batch.tokens, 0) / pages;
  const rows = batches.flatMap(batch => batch.hits);
  const counts = Array(rows[0]?.frequencies.length ?? 0).fill(0);
  for (const row of rows) row.frequencies.forEach((n, i) => { if (n) counts[i]++; });
  const weights = counts.map(count => {
    const idf = Math.log((pages - count + .5) / (count + .5));
    return idf > 0 ? idf : 1e-6;
  });
  for (const row of rows) {
    const norm = 1.2 * (.25 + .75 * row.length / average);
    row.score = row.frequencies.reduce((sum, n, i) => sum + weights[i] * (n * 2.2 / (n + norm)), 0);
  }
  rows.sort((a,b) => b.score - a.score || (a.hit.key < b.hit.key ? -1 : a.hit.key > b.hit.key ? 1 : a.hit.page - b.hit.page));
  return {matches:rows.map(row => row.hit), partial:batches.some(batch => batch.partial)};
}

export class LocalSearchIndex {
  #rows;
  #db = null;
  #folded = "scan";
  #native;
  #nativeScope;
  #complete;

  constructor(books, scanOnly = false, nativeOnly = false) {
    if (!nativeOnly) this.#rows = buildRows(books);
    // A single-use batch is discarded immediately after projecting its hits.
    // Building both full-text indexes here would cost more than scanning once.
    if (scanOnly) return;
    // The assistant finds a page by the same text it then reads (see page-reading.mjs).
    // A page without any counts as known once it was recognised as empty.
    this.#complete = new Set();
    this.#native = books.flatMap(book => {
      const layers = new Map(book.pages.map(item => [item.page,item])), saved = new Map((book.ocrPages ?? []).map(item => [item.page,item]));
      const rows = [];
      let known = 0;
      for (const page of new Set([...layers.keys(),...saved.keys()])) {
        const reading = pageReading(layers.get(page),saved.get(page));
        if (reading ? !reading.truncated : saved.has(page)) known++;
        if (reading) rows.push({key:book.key,page,text:reading.text});
      }
      if (!book.nativeScanPending && book.processedPages === book.pageCount && known === book.pageCount) this.#complete.add(book.key);
      return rows;
    }).sort((a,b)=>a.key < b.key ? -1 : a.key > b.key ? 1 : a.page-b.page);
    if (!nativeOnly) this.#folded = "pending";
  }

  // Exact lookup scans the source directly. Native ranking uses its own tokenizer.
  // FTS5 cannot look up fewer than three code points. Reuse the same folded
  // pages for those literal queries and for a later full-text build.
  prepareFoldedSearch(trigrams = true) {
    const pending = this.#folded === "pending";
    if (!pending && !(trigrams && this.#folded === "pages")) return;
    const db = this.#db ??= searchDatabase();
    try {
      db.exec("BEGIN");
      if (pending) {
        db.exec("CREATE TABLE pages (id INTEGER PRIMARY KEY, folded TEXT NOT NULL)");
        const page = db.prepare("INSERT INTO pages VALUES (?, ?)");
        for (const [id, row] of this.#rows.entries()) page.run(id, normalize(row.lookup ?? row.text));
      }
      if (trigrams) {
        db.exec(`
          CREATE VIRTUAL TABLE terms USING fts5(folded, content='pages', content_rowid='id', tokenize='trigram case_sensitive 1');
          INSERT INTO terms(terms) VALUES('rebuild');
        `);
      }
      db.exec("COMMIT");
      this.#folded = trigrams ? "indexed" : "pages";
    } catch (error) {
      // Keep any committed pages and native ranking, without retrying a full cache.
      if (db.isTransaction) db.exec("ROLLBACK");
      if (!sqliteFull(error)) throw error;
      this.#folded = pending ? "scan" : "literal";
    }
  }

  searchHints(keys) {
    const byBook = new Map(keys.map(key => [key, []]));
    for (const row of this.#rows) byBook.get(row.target.key)?.push(row);
    const hints = [];
    for (const [key, rows] of byBook) {
      const size = rows.reduce((n, row) => n + row.text.length, 0);
      const bytes = Math.min(hintLimit, 2 ** Math.ceil(Math.log2(Math.max(256, size / 4))));
      const bits = Buffer.alloc(characterBytes + bytes);
      for (const row of rows) {
        const folded = normalize(row.lookup ?? row.text);
        // The following scan uses the same immutable batch. Drop the extra
        // strings after that scan, before another batch is loaded.
        if (this.#folded === "scan") row.folded = folded;
        markGrams(folded, bits);
        if (row.text !== folded) markGrams(row.text, bits);
      }
      hints.push([key, hintVersion + deflateSync(bits, { level: 1 }).toString("base64")]);
    }
    return hints;
  }

  close() { this.#db?.close(); }

  nativePassages(query, keys) {
    return this.nativeWindow(query,keys)?.matches ?? null;
  }

  nativeWindow(query, keys, collectStats = false) {
    const match = matchAny(queryUnits(query));
    if (!match || !keys.length) return null;
    const wanted = new Set(keys);
    const partial = keys.some(key=>!this.#complete.has(key));
    const scan = () => nativeStats(this.#native.filter(row => wanted.has(row.key)), match, partial);
    if (collectStats) return scan();
    if (!this.#native.some(row => wanted.has(row.key))) return null;
    const scope = JSON.stringify([...wanted].sort());
    while (scope !== this.#nativeScope) {
      // Use the same terms and FTS tokenizer as the Library. Build lazily in
      // this worker, without storing a second copy of page text on disk.
      const db = this.#db ??= searchDatabase();
      db.exec("BEGIN");
      try {
        // BM25 corpus statistics must exclude editions outside this request.
        db.exec("DROP TABLE IF EXISTS native_terms");
        db.exec("CREATE VIRTUAL TABLE native_terms USING fts5(terms, content='', tokenize='unicode61 remove_diacritics 0')");
        const add = db.prepare("INSERT INTO native_terms(rowid,terms) VALUES (?,?)");
        for (const [id,row] of this.#native.entries()) {
          if (!wanted.has(row.key)) continue;
          const terms = pageTerms(row.text);
          if (terms) add.run(id,terms);
        }
        db.exec("COMMIT");
        this.#nativeScope = scope;
      } catch (error) {
        if (!sqliteFull(error)) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw error;
        }
        // Only substring search has a scan fallback. Evict its cache and
        // retry BM25 alone, keeping both indexes within one 96 MiB budget.
        db.close();
        this.#db = null;
        this.#nativeScope = undefined;
        if (this.#folded === "pending" || this.#folded === "scan") return rankNativeBatches([scan()]);
        this.#folded = "scan";
        this.#selection = undefined;
      }
    }
    const matches = [];
    for (const {rowid} of this.#db.prepare("SELECT rowid FROM native_terms WHERE native_terms MATCH ? ORDER BY rank,rowid").iterate(match)) {
      const row = this.#native[rowid];
      if (wanted.has(row.key)) matches.push(nativeHit(row));
    }
    return {matches,partial};
  }

  #query(text, matchMode) {
    // Raw substring search also covers text inside a combining sequence that disappears in NFKC.
    const needle = matchMode === "exact" ? text.trim() : normalize(text).trim();
    if (!needle || matchMode === "exact") return { needle };
    const long = [...needle].length >= 3;
    this.prepareFoldedSearch(long);
    if (this.#folded === "scan") return { needle };
    const indexed = long && this.#folded === "indexed";
    return { needle, indexed, table: indexed ? "terms JOIN pages ON pages.id = terms.rowid" : "pages",
      filter: indexed ? "terms MATCH ? AND instr(pages.folded, ?) > 0" : "instr(pages.folded, ?) > 0",
      parameters: indexed ? ['"' + needle.replaceAll('"', '""') + '"', needle] : [needle] };
  }

  // The worker first counts hits for grant validation, then projects only authorized
  // excerpts. Reuse the last selection on this immutable index, never the grants.
  #selection;
  #select(text, matchMode) {
    const { needle, indexed, table, filter, parameters } = this.#query(text, matchMode);
    if (this.#selection?.needle === needle && this.#selection.matchMode === matchMode) return this.#selection;
    const books = new Map();
    const add = row => {
      const { key, physicalPage } = row.target;
      let pages = books.get(key);
      if (!pages) books.set(key, pages = []);
      // buildRows orders representations by precedence. Keep the first hit's own offsets.
      if (pages.at(-1)?.target.physicalPage !== physicalPage) pages.push(row);
    };
    if (needle && table) {
      const rows = this.#db.prepare(`SELECT pages.id FROM ${table} WHERE ${filter} ORDER BY pages.id`);
      for (const {id} of rows.iterate(...parameters)) add(this.#rows[id]);
    } else if (needle) {
      for (const row of this.#rows) {
        const value = matchMode === "exact" ? row.text : row.folded ?? normalize(row.lookup ?? row.text);
        if (row.folded !== undefined) row.folded = undefined;
        if (value.includes(needle)) add(row);
      }
    }
    const mode = !table || !needle ? "literal_scan" : indexed ? "fts5" : "sqlite_literal";
    return this.#selection = { needle, matchMode, books, mode };
  }

  groups(text, matchMode = "hybrid") {
    const { books, mode } = this.#select(text, matchMode);
    const groups = Array.from(books, ([key, pages]) => [key, pages.length]);
    if (mode !== "literal_scan") groups.sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
    return { groups, mode };
  }

  hits(text, allowedKeys, limit, matchMode = "hybrid", offset) {
    if (!allowedKeys.length) return [];
    const { needle, books } = this.#select(text, matchMode);
    const raw = text.trim();
    let rows;
    if (offset === undefined) {
      const allowed = new Set(allowedKeys);
      const groups = [...books].filter(([key]) => allowed.has(key)).map(([,pages]) => pages);
      rows = pageSamples(groups, limit, row => row.text.includes(raw));
    } else {
      rows = [];
      for (const key of allowedKeys) {
        const pages = books.get(key);
        if (!pages) continue;
        if (offset >= pages.length) { offset -= pages.length; continue; }
        rows.push(...pages.slice(offset, offset + limit - rows.length));
        if (rows.length === limit) break;
        offset = 0;
      }
    }
    return rows.map(row => ({
      ...row.target, hitPages: books.get(row.target.key).length, ...snippet(row, raw, needle),
    }));
  }
}
