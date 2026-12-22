const CJK_OR_PUNCT_CLASS = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}，。、；：？！「」『』《》〈〉（）【】〔〕—…·“”‘’\"'";
const CJK_ADJACENT_SPACE = new RegExp(`([${CJK_OR_PUNCT_CLASS}])\\s+(?=[${CJK_OR_PUNCT_CLASS}])`, "gu");

const LINE_BREAK = /(?<=\p{L})-[ \t]*\r?\n[ \t]*(?=\p{Ll})/gu;
const ELLIPSIS = /\s*(?:\[\s*(?:\.{3}|…+)\s*\]|\.{3}|…+)\s*/u;

// Only an actual break on the source page may represent an optional hyphen.
// Normalize each piece first so no other newline can act as a break marker.
function normalized(value: string, join: string): string {
  return value.split(LINE_BREAK).map(piece => piece
    .replace(/[“”「」『』]/gu, "\"")
    .replace(/[‘’]/gu, "'")
    .replace(/[–—]/gu, "-")
    .replace(CJK_ADJACENT_SPACE, "$1")
    .replace(/\s+/gu, " ")
    .trim()).join(join);
}

function findSegment(page: string, text: string, cursor: number) {
  if (!text) return;
  const first = text[0]!;
  for (let start = page.indexOf(first, cursor); start >= 0; start = page.indexOf(first, start + 1)) {
    let i = start, j = 0;
    const breaks: number[] = [];
    while (i < page.length && j < text.length) {
      if (page[i] === "\n") {
        if (text[j] === "-") breaks.push(j++);
      } else if (page[i] === text[j]) j++;
      else break;
      i++;
    }
    if (j === text.length) return { start, end: i, breaks };
  }
}

export function matchesPagePassage(page: string, quote: string): boolean {
  return !!findSegment(normalized(page, "\n"), normalized(quote, "-"), 0);
}

const sentences = new Intl.Segmenter("en", {granularity:"sentence"});

/** Require an inversion between two identifiable sentences. Missing text,
 * paraphrase, repeated sentences and omission alone aren't proof. */
export function reversedPageQuote(page:string, quote:string):boolean {
  if (quote.length>1500 || ELLIPSIS.test(quote)) return false;
  const parts=Array.from(sentences.segment(quote),s=>normalized(s.segment,"-"));
  if (parts.length<2 || parts.some(s=>s.length<8) || verifiedPageQuote(page,quote)) return false;
  const source=normalized(page,"\n");
  let previous=0, inverted=false;
  const ranges:{start:number;end:number}[]=[];
  for (const part of parts) {
    const found=findSegment(source,part,0);
    if (!found || findSegment(source,part,found.start+1)) return false;
    if (ranges.some(r=>r.start<found.end && r.end>found.start)) return false;
    ranges.push(found);
    if (found.start<previous) inverted=true;
    previous=found.start;
  }
  return inverted;
}

function stripOuterQuotePair(value: string): string {
  const pairs: readonly [string, string][] = [["\"", "\""], ["'", "'"], ["「", "」"], ["『", "』"]];
  for (const [open, close] of pairs) {
    if (value.length > 2 && value.startsWith(open) && value.endsWith(close)) {
      return value.slice(open.length, -close.length).trim();
    }
  }
  return value;
}

function segmentsMatchInOrder(page: string, parts: readonly string[]): boolean {
  const segments = parts.flatMap(p => normalized(p, "-").split(ELLIPSIS))
    .map(s => stripOuterQuotePair(s.trim())).filter(Boolean);
  if (segments.length < 2 || segments.reduce((sum, s) => sum + s.length, 0) < 8) return false;
  let cursor = 0;
  for (const segment of segments) {
    const found = findSegment(page, segment, cursor);
    if (!found) return false;
    cursor = found.end;
  }
  return true;
}

/** Keep the layout of ambiguous line-end hyphens for review. Do not guess
 * whether a word is a compound or change a non-contiguous quotation. */
export function verifiedPageQuote(rawPage: string, rawQuote: string): string | undefined {
  const quote = rawQuote.replace(/\r\n?/gu, "\n").trim();
  if (!quote) return;
  if (rawPage.replace(/\r\n?/gu, "\n").includes(quote)) return rawQuote;
  const page = normalized(rawPage, "\n");
  const text = normalized(quote, "-");
  const found = findSegment(page, text, 0);
  if (found) {
    if (!found.breaks.length || findSegment(page, text, found.start + 1)) return rawQuote;
    // Whitespace and punctuation normalization preserve dash order.
    const positions = new Set(found.breaks);
    const dashes = Array.from(text.matchAll(/-/gu), m => positions.has(m.index));
    let index = 0;
    return rawQuote.replace(/[-–—]/gu, (dash, offset: number) =>
      dashes[index++] && dash === "-" && !/^[ \t]*[\r\n]/u.test(rawQuote.slice(offset + 1)) ? "-\n" : dash);
  }
  const inner = stripOuterQuotePair(text);
  if (inner !== text && findSegment(page, inner, 0)) return rawQuote;
  if (segmentsMatchInOrder(page, [inner])) return rawQuote;
  // A footnote marker between verbatim paragraphs can be omitted.
  const paragraphs = quote.replace(LINE_BREAK, "-").split(/\n+/u);
  if (paragraphs.length > 1 && segmentsMatchInOrder(page, paragraphs)) return rawQuote;
}
