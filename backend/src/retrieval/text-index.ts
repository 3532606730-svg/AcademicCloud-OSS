import { foldHistoricalVariants } from "@academiccloud/compute-contracts/han-fold";
export { indexTerm, pageTerms, queryUnits, queryTerms, queryHighlights, matchAll, matchAny } from "@academiccloud/compute-contracts/text-index";

export const graphemes = new Intl.Segmenter("und", { granularity: "grapheme" });

/** Search a normalized projection, then translate matches to the unmodified source. */
export function sourceSearchText(text: string) {
  const folded = foldHistoricalVariants(text);
  if (folded.length === text.length && text.normalize("NFKC") === text) {
    return { folded, range: (from: number, to: number): [number, number] => [from, to] };
  }
  const starts = new Uint32Array(folded.length), ends = new Uint32Array(folded.length);
  let offset = 0;
  for (const { segment, index } of graphemes.segment(text)) {
    const next = offset + segment.normalize("NFKC").toLowerCase().length;
    starts.fill(index, offset, next);
    ends.fill(index + segment.length, offset, next);
    offset = next;
  }
  return { folded, range: (from: number, to: number): [number, number] => [starts[from]!, ends[to - 1]!] };
}
