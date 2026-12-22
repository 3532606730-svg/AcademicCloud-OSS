export const nclRubbingsKey = "ncl_stone_rubbings";
export const nclRubbingsOrigin = "https://rbook.ncl.edu.tw";
export const nclRubbingsPortal = nclRubbingsOrigin + "/NCLSearch/Search/Index/5";

// Public detail links issued by the NCL catalogue. Shelfmarks and accession numbers
// were checked on each detail page in a second session. The CSV supplies neither URL nor accession.
const verifiedCopies: Readonly<Record<string, { accession:string; item:string; hasViewer:boolean }>> = {
  "金1462": { accession:"stone0006149", item:"0db2d51d7ad0444c8166c18bce582006fDg4MjMyNA2.LJgkxtOIlMXVL2LtvRSzb_a7ly4ctEg4ET1JbkoxDPE_", hasViewer:false },
  "金1463": { accession:"stone0006206", item:"ed315576deb840708a364812e016ee34fDg4MjM4MQ2.Ve7jNxY9AWTNleOAKLlVLIYZ7Q1EPGoQi5n5p4EDEQU_", hasViewer:false },
  "金1464": { accession:"stone0006274", item:"8a171b45353d4a79bb563125300251f2fDg4MjQ0OQ2.MMOOM6lydRVK_9atw44nmf1mhtW8c5QPkS_vJ5m1N4c_", hasViewer:true },
};

export function nclVerifiedCopy(shelfmark:string) {
  const copy = Object.hasOwn(verifiedCopies, shelfmark) ? verifiedCopies[shelfmark] : undefined;
  if (!copy) return null;
  return { accession:copy.accession, hasViewer:copy.hasViewer,
    record:nclRubbingsOrigin + "/NCLSearch/Search/SearchDetail?item=" + copy.item + "&page=&SourceID=5&HasImage=" };
}
