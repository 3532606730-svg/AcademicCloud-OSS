import type { Link, Nodes, Parent, Root, Text } from "mdast";

export interface AnswerPage { resourceId: string; sourceId: string; physicalPage: number; title?: string | undefined }

// "PDF 第 9 页", "PDF p. 9" and "PDF page 9" name a page of the file.
// "第 9 页" alone can be a printed page, so it counts only directly after the title of a document that was read.
const MENTION = /PDF\s*(?:物理)?第?\s*(\d{1,6})\s*[页頁]|\bPDF\s+(?:p\.|page)\s*(\d{1,6})\b|第\s*(\d{1,6})\s*[页頁]/giu;
const LINK = /\[[^\]]*\]\([^)]*\)/gu;

/** Whether the answer names pages in plain words, without a link to them. */
export function mentionsPages(text: string): boolean {
  return new RegExp(MENTION).test(text.replace(LINK, ""));
}

const plain = (value: string) => value.replace(/[\s《》〈〉「」『』“”"']/gu, "");
const editionOf = (page: AnswerPage) => page.resourceId + "/" + page.sourceId;

/** The page a mention means, or nothing when more than one could be meant. */
function meant(number: number, inFile: boolean, before: string, pages: readonly AnswerPage[]): AnswerPage | undefined {
  const text = plain(before);
  const found = pages.filter(page => page.physicalPage === number).map(page => {
    const title = plain(page.title ?? ""), at = title ? text.lastIndexOf(title) : -1;
    return { page, at, gap: at < 0 ? Infinity : text.length - at - title.length };
  });
  if (!inFile) {
    const adjacent = found.filter(item => item.gap <= 4);
    return adjacent.length === 1 ? adjacent[0]!.page : undefined;
  }
  const last = Math.max(-1, ...found.map(item => item.at));
  const named = found.filter(item => item.at === last);
  if (named.length !== 1) return undefined;
  // Another title stands closer to the number, or no title does and several documents were read.
  const nearest = [...before.matchAll(/《([^《》]+)》/gu)].at(-1)?.[1];
  const title = plain(named[0]!.page.title ?? "");
  if (nearest ? !title.includes(plain(nearest)) && !plain(nearest).includes(title || "\0") : last < 0 && new Set(pages.map(editionOf)).size > 1) return undefined;
  return named[0]!.page;
}

/** Turns the pages an answer names in plain words into links, as far as this answer really read them. */
export function pageMentions(pages: readonly AnswerPage[]) {
  function split(node: Text, block: { before: string }): (Text | Link)[] {
    const parts: (Text | Link)[] = [];
    let start = 0;
    for (const match of node.value.matchAll(MENTION)) {
      const number = Number(match[1] ?? match[2] ?? match[3]);
      const page = meant(number, match[3] === undefined, block.before + node.value.slice(0, match.index), pages);
      if (!page) continue;
      if (match.index > start) parts.push({ type: "text", value: node.value.slice(start, match.index) });
      parts.push({ type: "link", url: `ac://page/${editionOf(page)}/${page.physicalPage}`, children: [{ type: "text", value: match[0] }] });
      start = match.index + match[0].length;
    }
    block.before += node.value;
    if (start < node.value.length || !parts.length) parts.push({ type: "text", value: node.value.slice(start) });
    return parts;
  }
  function walk(parent: Parent, block: { before: string }) {
    parent.children = parent.children.flatMap((child): Nodes[] => {
      if (child.type === "text") return split(child, block);
      if ("value" in child) block.before += child.value;
      if (!("children" in child)) return [child];
      if (child.type === "link" || child.type === "linkReference") block.before += child.children.map(item => "value" in item ? item.value : "").join("");
      else walk(child, ["paragraph", "heading", "tableCell"].includes(child.type) ? { before: "" } : block);
      return [child];
    }) as Parent["children"];
  }
  return () => (tree: Root) => walk(tree, { before: "" });
}
