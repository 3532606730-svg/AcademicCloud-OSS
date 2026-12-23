import type { OcrServiceLine, OcrServicePage } from "@academiccloud/compute-contracts";

/**
 * Turn the Markdown and HTML that layout models return into the plain text of a page. Searching, quoting and footnotes work on text,
 * so table cells are kept apart by " | " and rows by line breaks, pictures go, and nothing the page says is dropped or rewritten.
 */
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
const RAISED = "⁰¹²³⁴⁵⁶⁷⁸⁹";
const raise = (digits: string) => [...digits].map(digit => RAISED[Number(digit)]).join("");

function entity(whole: string, name: string): string {
  if (!name.startsWith("#")) return NAMED[name.toLowerCase()] ?? whole;
  const code = /^#x/iu.test(name) ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
  return Number.isInteger(code) && code >= 32 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
}

export function plainPageText(source: string): string {
  return source
    .replace(/<(?:img|image)\b[^>]*>/giu, "")
    .replace(/!\[[^\]\n]*\]\([^)\n]*\)/gu, "")
    // A note number stays a note number: "text<sup>12</sup>" must not become "text12".
    .replace(/<sup>\s*([0-9]{1,4})\s*<\/sup>/giu, (_whole, digits: string) => raise(digits))
    .replace(/\$\s*\{?\}?\^\s*(?:\{\s*([0-9]{1,4})\s*\}|([0-9]))\s*\$/gu, (_whole, long: string | undefined, short: string | undefined) => raise(long ?? short!))
    .replace(/<\/t[dh]>\s*<t[dh]\b[^>]*>/giu, " | ")
    .replace(/<\/(?:tr|p|div|h[1-6]|li|table|caption)>|<br\s*\/?>/giu, "\n")
    .replace(/<\/?(?:html|body|table|thead|tbody|tfoot|tr|td|th|p|div|span|h[1-6]|ul|ol|li|caption|b|i|u|strong|em|center|sup|sub)\b[^>]*>/giu, "")
    .replace(/&(#x?[0-9a-f]{1,6}|[a-z]{2,4});/giu, entity)
    .replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+(?:[ \t]*:?-{3,}:?[ \t]*)?$\n?/gmu, "")
    .replace(/^#{1,6}[ \t]+/gmu, "")
    .replace(/\*\*(?=\S)([^\n]+?)(?<=\S)\*\*/gu, "$1")
    .replace(/^[ \t]+$/gmu, "");
}

const UPRIGHT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u;

/**
 * Columns of Chinese, Japanese and Korean follow one another from right to left. Some models read every column correctly and list them
 * from the left. A run of neighbouring columns in that order is turned round; everything else keeps the order the service gave.
 */
export function columnsFromTheRight(page: OcrServicePage, image: { width: number; height: number }): OcrServicePage {
  if (!page.ordered) return page;
  const column = ({ text, box, vertical }: OcrServiceLine) => {
    if (!box || !UPRIGHT.test(text)) return null;
    const width = box.width * image.width, height = box.height * image.height, characters = [...text.replace(/\s/gu, "")].length;
    // One line of text that is much taller than wide. Short upright words are more often the head of a table, which runs from the left.
    return vertical || characters > 3 && height > 1.6 * width && width < 1.9 * Math.sqrt(width * height / characters) ? box : null;
  };
  const lines: OcrServiceLine[] = [];
  let run: OcrServiceLine[] = [];
  const close = () => { lines.push(...run.reverse()); run = []; };
  for (const line of page.lines) {
    const box = column(line), last = run.at(-1)?.box;
    const shared = box && last ? Math.min(box.y + box.height, last.y + last.height) - Math.max(box.y, last.y) : 0;
    if (!box || !last || box.x + box.width / 2 <= last.x + last.width / 2 || shared * 2 < Math.min(box.height, last.height)) close();
    if (box) run.push(line); else lines.push(line);
  }
  close();
  return { ...page, lines };
}
