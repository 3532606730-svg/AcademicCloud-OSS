export type PageNumberingStyle = "arabic" | "roman_lower" | "roman_upper" | "chinese_folio" | "custom";

const romanDigits = [
  [1000, "M"], [900, "CM"], [500, "D"], [400, "CD"], [100, "C"], [90, "XC"],
  [50, "L"], [40, "XL"], [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"],
] as const;

function toRoman(num: number): string {
  if (num <= 0 || num > 3999) return String(num);
  let rem = num, out = "";
  for (const [val, sym] of romanDigits) {
    while (rem >= val) { out += sym; rem -= val; }
  }
  return out;
}

export function formatMappedPage(style: PageNumberingStyle, startNum: number, offset: number, prefix: string): { printed: string; citation: string } {
  const n = startNum + offset;
  let printed: string;
  if (style === "roman_lower") printed = toRoman(n).toLowerCase();
  else if (style === "roman_upper") printed = toRoman(n);
  else if (style === "chinese_folio") {
    const folio = startNum + Math.floor(offset / 2);
    const side = offset % 2 === 0 ? "a" : "b";
    printed = `${folio}${side}`;
  } else {
    printed = String(n);
  }
  const citation = prefix ? `${prefix}${printed}` : (style === "chinese_folio" ? `叶${printed}` : `p. ${printed}`);
  return { printed, citation };
}

interface PageRange {
  physicalStart: number;
  physicalEnd: number;
  printedStartNumber: number;
  numberingStyle: PageNumberingStyle;
  citationPrefix: string;
}

export function pageRangeLabel(row: PageRange) {
  const { physicalStart, physicalEnd, printedStartNumber, numberingStyle, citationPrefix } = row;
  const first = formatMappedPage(numberingStyle, printedStartNumber, 0, citationPrefix);
  if (physicalStart === physicalEnd) return `PDF ${physicalStart} → ${first.citation}`;
  const last = formatMappedPage(numberingStyle, printedStartNumber, physicalEnd - physicalStart, citationPrefix);
  return `PDF ${physicalStart}–${physicalEnd} → ${first.citation}–${last.printed}`;
}

function folioNumber(text: string): number {
  if (/^-?\d+$/.test(text)) return Number(text);
  if (!/^[〇零一二三四五六七八九十百千]+$/u.test(text)) return NaN;
  const digits = text.replace(/[〇零一二三四五六七八九]/gu, digit => String("零一二三四五六七八九".indexOf(digit === "〇" ? "零" : digit)));
  if (/^\d+$/.test(digits)) return Number(digits);
  const normalized = digits.replace(/^十/, "1十").replace(/(?<=[千百])0(?=[1-9])/g, "");
  const parts = /^(?:([1-9])千)?(?:([1-9])百)?(?:([1-9])十)?([1-9])?$/.exec(normalized);
  if (!parts) return NaN;
  return Number(parts[1] ?? 0) * 1000 + Number(parts[2] ?? 0) * 100 + Number(parts[3] ?? 0) * 10 + Number(parts[4] ?? 0);
}

function pageOffset(style: PageNumberingStyle, first: number, text: string): number {
  if (style === "chinese_folio") {
    const leaf = /^(?:第?[叶葉]|第)?(.+?)[叶葉]?(a|b|r|v|recto|verso|上|下|正面?|反面?|背面?)$/i.exec(text);
    if (!leaf) return NaN;
    const back = /^(b|v|verso|下|反面?|背面?)$/i.test(leaf[2]!);
    return (folioNumber(leaf[1]!) - first) * 2 + Number(back);
  }
  const label = text.replace(/^p\.?/i, "").replace(/^第(.+)[页頁]$/, "$1");
  if (style === "roman_lower" || style === "roman_upper") {
    let rest = label.toUpperCase(), number = 0;
    if (/^-?\d+$/.test(rest)) number = Number(rest);
    else for (const [value, symbol] of romanDigits) {
      while (rest.startsWith(symbol)) { number += value; rest = rest.slice(symbol.length); }
    }
    // Numeric fallback is valid only where the forward formatter uses it.
    return toRoman(number) === label.toUpperCase() ? number - first : NaN;
  }
  return /^-?\d+$/.test(label) ? Number(label) - first : NaN;
}

/** Invert saved ranges directly, including repeated numbering across volumes. */
export function findMappedPages(ranges: readonly PageRange[], query: string) {
  const compact = (value: string) => value.normalize("NFKC").replace(/\s+/g, "");
  const input = compact(query);
  if (!input) return [];
  const pages = new Map<number, { physicalPage: number; citation: string }>();
  for (const range of ranges) {
    const { physicalStart, physicalEnd, printedStartNumber, numberingStyle, citationPrefix } = range;
    const prefix = compact(citationPrefix);
    // A numeric prefix can itself be part of a bare page number. Keep both readings.
    const labels = prefix && input.startsWith(prefix) ? [input, input.slice(prefix.length)] : [input];
    for (const label of labels) {
      const offset = pageOffset(numberingStyle, printedStartNumber, label);
      const physicalPage = physicalStart + offset;
      if (!Number.isSafeInteger(physicalPage) || offset < 0 || physicalPage > physicalEnd) continue;
      const { citation } = formatMappedPage(numberingStyle, printedStartNumber, offset, citationPrefix);
      pages.set(physicalPage, { physicalPage, citation });
    }
  }
  return [...pages.values()];
}
