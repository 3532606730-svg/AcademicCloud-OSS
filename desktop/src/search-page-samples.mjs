// Match the single-page PDF reader's UTF-16 window for both hashing and display.
export const pageWindowLimit = 16_000;
export function pageWindowText(text) {
  if (text.length <= pageWindowLimit) return text;
  const last = text.charCodeAt(pageWindowLimit - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? pageWindowLimit - 1 : pageWindowLimit);
}

// Keep a long edition from crowding other sources out of a bounded result.
// Within each round retain the caller's order, preferring literal matches on ties.
export function pageSamples(groups, limit, exact) {
  const selected = [];
  for (let offset = 0; selected.length < limit; offset++) {
    const literal = [], folded = [];
    for (const pages of groups) {
      if (offset >= pages.length) continue;
      const page = pages[offset];
      (exact(page) ? literal : folded).push(page);
      if (literal.length + selected.length === limit) break;
    }
    if (!literal.length && !folded.length) break;
    selected.push(...literal, ...folded.slice(0, limit - selected.length - literal.length));
  }
  return selected;
}
