import { type ResearchCellStatus, researchTableEdit, manuscriptBlockRuns, manuscriptCellText, manuscriptNoteTargets } from "@academiccloud/compute-contracts/manuscript-types";
import {
  DEFAULT_MANUSCRIPT_PAGE_SETTINGS,
  type EvidenceCardView,
  type ManuscriptBlockNode,
  type ManuscriptCitationStyle,
  type ManuscriptDocumentV1,
  type ManuscriptFootnoteRun,
  type ManuscriptFootnoteSourceLink,
  type ManuscriptInlineNode,
} from "../../backend/src/contracts/manuscripts.ts";

export const researchStatusLabels:Record<ResearchCellStatus,[string,string]> = {
  label:["分类标签","Label"], unsearched:["尚未检索","Unsearched"], attested:["史料明载","Attested"],
  negated:["史料明确否定","Explicitly negated"], not_found:["所查史料未见记载","Not found in sources checked"],
  inferred:["推断","Inferred"], disputed:["有争议","Disputed"],
};

export const MANUSCRIPT_STYLE_LABELS: Record<ManuscriptCitationStyle, { zh: string; en: string }> = {
  lishi_yanjiu: { zh: "《历史研究》规范", en: "Lishi Yanjiu (历史研究)" },
  wenshizhe: { zh: "《文史哲》规范", en: "Wenshizhe (文史哲)" },
  gbt7714: { zh: "GB/T 7714—2025", en: "GB/T 7714-2025" },
  chicago: { zh: "Chicago 脚注体", en: "Chicago Notes & Bibliography" },
};

export function groupProjectEvidence(evidence: readonly EvidenceCardView[]) {
  const groups = new Map<string, { comparisonId?: string; cards: EvidenceCardView[] }>();
  for (const card of evidence) {
    const key = card.comparisonId ? `comparison:${card.comparisonId}` : card.id;
    const existing = groups.get(key);
    if (existing) existing.cards.push(card);
    else groups.set(key, { ...(card.comparisonId ? { comparisonId: card.comparisonId } : {}), cards: [card] });
  }
  return [...groups.values()];
}

/** Structured edits retain rich inline runs. Apply the same manual protection to
 * changed text and note anchors as the Word editor, before recording history. */
export function protectEditedTables(before:ManuscriptDocumentV1, next:ManuscriptDocumentV1) {
  if (before === next || !before.blocks.some(b => b.type === "table" && b.research)) return next;
  const blocks = next.blocks.map(block => {
    if (block.type !== "table" || !block.research) return block;
    const old = before.blocks.find(b => b.id === block.id);
    if (old?.type !== "table" || old.research !== block.research || old.rows === block.rows) return block;
    const cells = block.rows.flatMap((line,row) => line.flatMap((cell,column) =>
      !block.research!.cells[row]![column]!.manual && JSON.stringify(cell) !== JSON.stringify(old.rows[row]?.[column])
        ? [{row,column}] : []));
    return cells.length ? researchTableEdit(block,{op:"batch",cells,manual:true},"human",makeBlockId) : block;
  });
  return {...next,blocks};
}

export function makeBlockId(prefix = "blk"): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

export function blockPlainText(block: ManuscriptBlockNode): string {
  switch (block.type) {
    case "heading":
    case "paragraph":
    case "blockquote":
      return block.children.map((n) => (n.type === "text" ? n.text : "")).join("");
    case "list":
      return block.items
        .map((item) => item.map((n) => (n.type === "text" ? n.text : "")).join(""))
        .join("\n");
    case "table":
      return block.rows.map((r) => r.map(manuscriptCellText).join("\t")).join("\n");
    case "figure":
      return block.caption;
    case "toc":
    case "page_break":
      return "";
  }
}

export function listItemPlainTextOffset(block: Extract<ManuscriptBlockNode, { type: "list" }>, itemIndex: number): number {
  return block.items.slice(0, itemIndex).reduce(
    (offset, item) => offset + item.reduce((length, node) => length + (node.type === "text" ? node.text.length : 0), 0) + 1,
    0,
  );
}

export function blockFootnotes(block: ManuscriptBlockNode): ManuscriptFootnoteRun[] {
  return manuscriptBlockRuns(block).filter((node): node is ManuscriptFootnoteRun => node.type === "footnote");
}

export function validNoteOrder(blocks: readonly ManuscriptBlockNode[]): boolean {
  try {
    manuscriptNoteTargets(blocks);
    return true;
  } catch {
    return false;
  }
}

export function allDocumentFootnotes(doc: ManuscriptDocumentV1): Array<ManuscriptFootnoteRun & { number: number; blockId: string }> {
  const out: Array<ManuscriptFootnoteRun & { number: number; blockId: string }> = [];
  const numbers = {footnote: 0, endnote: 0};
  for (const block of doc.blocks) {
    for (const fn of blockFootnotes(block)) {
      if (fn.referenceTo) continue;
      out.push({ ...fn, number: ++numbers[fn.placement ?? "footnote"], blockId: block.id });
    }
  }
  return out;
}

export function extractOutline(doc: ManuscriptDocumentV1): Array<{ id: string; level: 1 | 2 | 3; text: string }> {
  const out: Array<{ id: string; level: 1 | 2 | 3; text: string }> = [];
  for (const block of doc.blocks) {
    if (block.type === "heading") {
      out.push({ id: block.id, level: block.level, text: blockPlainText(block).trim() || "(Untitled heading)" });
    }
  }
  return out;
}

export function updateBlockTextPreservingFootnotes(
  block: ManuscriptBlockNode,
  newText: string,
  styleFlags?: { bold?: boolean; italic?: boolean; underline?: boolean },
): ManuscriptBlockNode {
  if (block.type === "heading" || block.type === "paragraph" || block.type === "blockquote") {
    const existingFirst = block.children.find((n) => n.type === "text");
    const footnotes = block.children.filter((n): n is ManuscriptFootnoteRun => n.type === "footnote");
    const bold = styleFlags?.bold ?? existingFirst?.bold;
    const italic = styleFlags?.italic ?? existingFirst?.italic;
    const underline = styleFlags?.underline ?? existingFirst?.underline;
    const textRun: ManuscriptInlineNode = {
      type: "text",
      text: newText,
      ...(existingFirst?.typography && { typography: existingFirst.typography }),
      ...(bold !== undefined && { bold }),
      ...(italic ? { italic: true } : {}),
      ...(underline ? { underline: true } : {}),
    };
    return {
      ...block,
      children: [textRun, ...footnotes],
    };
  }
  if (block.type === "list") {
    const lines = newText.split("\n");
    return {
      ...block,
      items: (lines.length > 0 ? lines : [""]).map((line) => [{ type: "text" as const, text: line }]),
    };
  }
  return block;
}

export function appendFootnoteToBlock(
  doc: ManuscriptDocumentV1,
  blockId: string,
  footnoteText: string,
  sourceLink: ManuscriptFootnoteSourceLink | null = null,
  charOffset?: number,
): ManuscriptDocumentV1 {
  const fn: ManuscriptFootnoteRun = {
    type: "footnote",
    id: makeBlockId("fn"),
    text: footnoteText.trim() || "待补充注释",
    ...(sourceLink ? { sourceLink } : {}),
  };
  return {
    ...doc,
    blocks: doc.blocks.map((block) => {
      if (block.id !== blockId) return block;
      if (block.type === "list") {
        const items = block.items.length > 0 ? block.items : [[{ type: "text" as const, text: "" }]];
        let itemIndex = items.length - 1;
        let itemOffset = charOffset;
        if (charOffset !== undefined && charOffset >= 0) {
          let remaining = charOffset;
          for (let i = 0; i < items.length; i++) {
            const length = items[i]!.reduce((sum, node) => sum + (node.type === "text" ? node.text.length : 0), 0);
            if (remaining <= length || i === items.length - 1) {
              itemIndex = i;
              itemOffset = Math.min(remaining, length);
              break;
            }
            remaining -= length + 1;
          }
        }
        const paragraph: ManuscriptBlockNode = { id: block.id, type: "paragraph", children: items[itemIndex]! };
        const updated = appendFootnoteToBlock(
          { ...doc, blocks: [paragraph] }, block.id, footnoteText, sourceLink, itemOffset,
        ).blocks[0]!;
        return updated.type === "paragraph"
          ? { ...block, items: items.map((item, index) => index === itemIndex ? updated.children : item) }
          : block;
      }
      if (block.type !== "heading" && block.type !== "paragraph" && block.type !== "blockquote") return block;
      if (charOffset === undefined || charOffset < 0) {
        return { ...block, children: [...block.children, fn] };
      }
      // Split inline runs precisely at charOffset so the footnote sits mid-sentence!
      const nextChildren: ManuscriptInlineNode[] = [];
      let seen = 0;
      let inserted = false;
      for (const node of block.children) {
        if (node.type === "footnote") {
          nextChildren.push(node);
          continue;
        }
        const len = node.text.length;
        if (!inserted && charOffset >= seen && charOffset <= seen + len) {
          const splitAt = charOffset - seen;
          const before = node.text.slice(0, splitAt);
          const after = node.text.slice(splitAt);
          if (before.length > 0) nextChildren.push({ ...node, text: before });
          nextChildren.push(fn);
          if (after.length > 0) nextChildren.push({ ...node, text: after });
          inserted = true;
        } else {
          nextChildren.push(node);
        }
        seen += len;
      }
      if (!inserted) nextChildren.push(fn);
      return { ...block, children: nextChildren };
    }),
  };
}

export function toggleInlineStyleOnRange(
  block: ManuscriptBlockNode,
  start: number,
  end: number,
  flag: "bold" | "italic" | "underline",
): ManuscriptBlockNode {
  if (block.type !== "heading" && block.type !== "paragraph" && block.type !== "blockquote") return block;
  if (start < 0 || end <= start) {
    const firstText = block.children.find((n) => n.type === "text");
    const nextVal = !Boolean(firstText?.[flag]);
    return {
      ...block,
      children: block.children.map((n) => (n.type === "text" ? { ...n, [flag]: nextVal } : n)),
    };
  }

  // Determine whether every character inside [start, end) already has the flag
  let offset = 0;
  let allMarked = true;
  let coveredAny = false;
  for (const node of block.children) {
    if (node.type !== "text") continue;
    const nodeStart = offset;
    const nodeEnd = offset + node.text.length;
    offset = nodeEnd;
    if (nodeEnd > start && nodeStart < end) {
      coveredAny = true;
      if (!node[flag]) allMarked = false;
    }
  }
  const targetVal = !(coveredAny && allMarked);

  const nextChildren: ManuscriptInlineNode[] = [];
  offset = 0;
  for (const node of block.children) {
    if (node.type !== "text") {
      nextChildren.push(node);
      continue;
    }
    const nodeStart = offset;
    const nodeEnd = offset + node.text.length;
    offset = nodeEnd;

    if (nodeEnd <= start || nodeStart >= end) {
      nextChildren.push(node);
      continue;
    }
    const relStart = Math.max(0, start - nodeStart);
    const relEnd = Math.min(node.text.length, end - nodeStart);
    const left = node.text.slice(0, relStart);
    const mid = node.text.slice(relStart, relEnd);
    const right = node.text.slice(relEnd);
    if (left) nextChildren.push({ ...node, text: left });
    if (mid) nextChildren.push({ ...node, text: mid, [flag]: targetVal });
    if (right) nextChildren.push({ ...node, text: right });
  }
  return { ...block, children: nextChildren };
}

export function replaceAllInDocument(
  doc: ManuscriptDocumentV1,
  findText: string,
  replaceText: string,
): { doc: ManuscriptDocumentV1; replacements: number } {
  if (!findText) return { doc, replacements: 0 };
  let replacements = 0;
  const replaceStr = (s: string): string => {
    const parts = s.split(findText);
    if (parts.length <= 1) return s;
    replacements += parts.length - 1;
    return parts.join(replaceText);
  };
  const mapInlines = (nodes: readonly ManuscriptInlineNode[]) =>
    nodes.map((n) => (n.type === "text" ? { ...n, text: replaceStr(n.text) } : n));
  const nextDoc: ManuscriptDocumentV1 = {
    ...doc,
    blocks: doc.blocks.map((block) => {
      if (block.type === "heading" || block.type === "paragraph" || block.type === "blockquote") {
        return { ...block, children: mapInlines(block.children) };
      }
      if (block.type === "list") {
        return { ...block, items: block.items.map(mapInlines) };
      }
      if (block.type === "table") {
        return { ...block, rows: block.rows.map((r) => r.map(cell => typeof cell === "string" ? replaceStr(cell) : mapInlines(cell))) };
      }
      return block;
    }),
  };
  return { doc: nextDoc, replacements };
}

function sameTextStyle(
  a: Extract<ManuscriptInlineNode, { type: "text" }>,
  b: Extract<ManuscriptInlineNode, { type: "text" }>,
): boolean {
  return (
    a.bold === b.bold &&
    Boolean(a.italic) === Boolean(b.italic) &&
    Boolean(a.underline) === Boolean(b.underline) &&
    JSON.stringify(a.typography) === JSON.stringify(b.typography) &&
    (a.href ?? "") === (b.href ?? "")
  );
}

function coalesceTextRuns(nodes: ManuscriptInlineNode[]): ManuscriptInlineNode[] {
  const out: ManuscriptInlineNode[] = [];
  for (const node of nodes) {
    if (node.type === "text") {
      if (node.text.length === 0) continue;
      const prev = out[out.length - 1];
      if (prev && prev.type === "text" && sameTextStyle(prev, node)) {
        out[out.length - 1] = { ...prev, text: prev.text + node.text };
      } else {
        out.push(node);
      }
    } else {
      out.push(node);
    }
  }
  if (!out.some((n) => n.type === "text")) {
    out.unshift({ type: "text", text: "" });
  }
  return out;
}

function textStyleOf(node?: Extract<ManuscriptInlineNode, { type: "text" }>): {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  href?: string;
  typography?: import("@academiccloud/compute-contracts/manuscript-types").ManuscriptTypography;
} {
  if (!node) return {};
  return {
    ...(node.typography && { typography: node.typography }),
    ...(node.bold !== undefined && { bold: node.bold }),
    ...(node.italic ? { italic: true } : {}),
    ...(node.underline ? { underline: true } : {}),
    ...(node.href ? { href: node.href } : {}),
  };
}

// A textarea reports the caret *after* the input. In repeated text it
// distinguishes typing at the beginning of "aaa" from appending another a.
export function inlineEditSpan(before:string, after:string, caret=after.length) {
  const limit=Math.min(before.length, after.length, Math.max(0,caret-Math.max(0,after.length-before.length)));
  let editStart=0;
  while (editStart<limit && before[editStart]===after[editStart]) editStart++;
  // Two different characters may share either half of a surrogate pair.
  if (editStart && /[\uD800-\uDBFF]/u.test(before[editStart-1]!)) editStart--;
  let left=before.length,right=after.length;
  while (left>editStart && right>editStart && before[left-1]===after[right-1]) {left--;right--;}
  if (left<before.length && /[\uDC00-\uDFFF]/u.test(before[left]!)) {left++;right++;}
  return {editStart,editEndOld:left,insertedText:after.slice(editStart,right)};
}

/**
 * Reconciles a plain-text edit against rich inline nodes (styled text runs + footnotes)
 * using exact common-prefix / common-suffix minimal diffing:
 * - Preserves every bold/italic/underline/href run outside the edited span.
 * - Shifts footnote anchors after the edited span by the exact character delta (zero anchor drift).
 * - Preserves footnotes inside a deleted span immediately after any replacement text (zero footnote loss).
 */
export function applyTextEditToInlineNodes(
  children: readonly ManuscriptInlineNode[],
  newPlainText: string,
): ManuscriptInlineNode[] {
  const oldPlainText = children.map((n) => (n.type === "text" ? n.text : "")).join("");
  if (oldPlainText === newPlainText) return [...children];

  const {editStart,editEndOld,insertedText}=inlineEditSpan(oldPlainText,newPlainText);

  const rebuilt: ManuscriptInlineNode[] = [];
  let cursor = 0;
  let insertedEmitted = false;
  let lastStyleNode: Extract<ManuscriptInlineNode, { type: "text" }> | undefined;

  const emitInserted = (styleRef?: Extract<ManuscriptInlineNode, { type: "text" }>) => {
    if (insertedEmitted) return;
    insertedEmitted = true;
    if (insertedText.length > 0) {
      rebuilt.push({ type: "text", text: insertedText, ...textStyleOf(styleRef ?? lastStyleNode) });
    }
  };

  for (const node of children) {
    if (node.type === "footnote") {
      if (cursor <= editStart) {
        // Footnote precedes (or sits immediately before) the edit point -> keep before inserted text
        rebuilt.push(node);
      } else if (cursor < editEndOld) {
        // Footnote sits inside a deleted/replaced range -> emit replacement first, then preserve footnote
        emitInserted(lastStyleNode);
        rebuilt.push(node);
      } else {
        // Footnote sits at or after editEndOld -> emit replacement before it so footnote shifts with trailing phrase!
        emitInserted(lastStyleNode);
        rebuilt.push(node);
      }
      continue;
    }

    const nodeStart = cursor;
    const nodeEnd = cursor + node.text.length;
    cursor = nodeEnd;

    if (nodeEnd < editStart) {
      lastStyleNode = node;
      rebuilt.push(node);
      continue;
    }

    if (nodeEnd === editStart) {
      lastStyleNode = node;
      rebuilt.push(node);
      // Do not emitInserted yet if a footnote immediately follows at editStart; footnote stays attached to preceding phrase!
      continue;
    }

    if (nodeStart >= editEndOld) {
      if (!insertedEmitted) {
        emitInserted(lastStyleNode ?? node);
      }
      lastStyleNode = node;
      rebuilt.push(node);
      continue;
    }

    // Node overlaps [editStart, editEndOld)
    const relStart = Math.max(0, editStart - nodeStart);
    const relEnd = Math.min(node.text.length, editEndOld - nodeStart);
    const left = node.text.slice(0, relStart);
    const right = node.text.slice(relEnd);
    if (left.length > 0) {
      rebuilt.push({ ...node, text: left });
    }
    emitInserted(node);
    if (right.length > 0) {
      rebuilt.push({ ...node, text: right });
    }
    lastStyleNode = node;
  }

  if (!insertedEmitted) {
    emitInserted(lastStyleNode);
  }

  return coalesceTextRuns(rebuilt);
}

export function applyLinkToRange(
  block: ManuscriptBlockNode,
  start: number,
  end: number,
  href: string | null,
): ManuscriptBlockNode {
  if (block.type !== "heading" && block.type !== "paragraph" && block.type !== "blockquote") return block;
  const cleaned = href ? href.trim() : null;
  if (cleaned && !/^https?:\/\//iu.test(cleaned)) return block;
  if (start < 0 || end <= start) return block;

  const nextChildren: ManuscriptInlineNode[] = [];
  let offset = 0;
  for (const node of block.children) {
    if (node.type !== "text") {
      nextChildren.push(node);
      continue;
    }
    const nodeStart = offset;
    const nodeEnd = offset + node.text.length;
    offset = nodeEnd;

    if (nodeEnd <= start || nodeStart >= end) {
      nextChildren.push(node);
      continue;
    }
    const relStart = Math.max(0, start - nodeStart);
    const relEnd = Math.min(node.text.length, end - nodeStart);
    const left = node.text.slice(0, relStart);
    const mid = node.text.slice(relStart, relEnd);
    const right = node.text.slice(relEnd);
    if (left) nextChildren.push({ ...node, text: left });
    if (mid) {
      const { href: _oldHref, ...rest } = node;
      nextChildren.push(cleaned ? { ...rest, text: mid, href: cleaned } : { ...rest, text: mid });
    }
    if (right) nextChildren.push({ ...node, text: right });
  }
  return { ...block, children: coalesceTextRuns(nextChildren) };
}

/**
 * Reconciles an AI-rewritten replacement string back into a rich block while:
 * 1. Anchoring mid-sentence footnotes to their matching preceding/following phrase
 *    (or proportional clause boundary if fully paraphrased) instead of dumping them at block end.
 * 2. Preserving inline bold/italic/underline/hyperlink formatting on unchanged phrases.
 */
export function reconcileAiReplacementIntoBlock(
  block: ManuscriptBlockNode,
  replacement: string,
): ManuscriptBlockNode {
  if (block.type === "list") {
    const lines = replacement.split("\n");
    if (lines.length === block.items.length) {
      return {
        ...block,
        items: block.items.map((children, index) => {
          const reconciled = reconcileAiReplacementIntoBlock({ id: block.id, type: "paragraph", children }, lines[index]!);
          return reconciled.type === "paragraph" ? reconciled.children : children;
        }),
      };
    }
    const children: ManuscriptInlineNode[] = [];
    for (const [index, item] of block.items.entries()) {
      if (index > 0) children.push({ type: "text", text: "\n" });
      children.push(...item);
    }
    const reconciled = reconcileAiReplacementIntoBlock({ id: block.id, type: "paragraph", children }, replacement);
    if (reconciled.type !== "paragraph") return block;
    const items: ManuscriptInlineNode[][] = [[]];
    for (const node of reconciled.children) {
      if (node.type === "footnote") {
        items[items.length - 1]!.push(node);
        continue;
      }
      const lines = node.text.split("\n");
      for (const [index, text] of lines.entries()) {
        if (index > 0) items.push([]);
        if (text) items[items.length - 1]!.push({ ...node, text });
      }
    }
    return { ...block, items: items.map(coalesceTextRuns) };
  }
  if (block.type !== "heading" && block.type !== "paragraph" && block.type !== "blockquote") {
    return updateBlockTextPreservingFootnotes(block, replacement);
  }
  const oldPlainText = blockPlainText(block);
  if (oldPlainText === replacement) return block;
  const hasFootnotes = block.children.some((n) => n.type === "footnote");
  const styledRuns: Array<{ text: string; style: ReturnType<typeof textStyleOf> }> = [];
  const footnotesWithContext: Array<{ fn: ManuscriptFootnoteRun; offset: number; before: string; after: string }> = [];

  let cursor = 0;
  for (const node of block.children) {
    if (node.type === "text") {
      const style = textStyleOf(node);
      if (node.text.length > 0 && (style.bold !== undefined || style.italic || style.underline || style.typography || style.href)) {
        styledRuns.push({ text: node.text, style });
      }
      cursor += node.text.length;
    } else {
      footnotesWithContext.push({
        fn: node,
        offset: cursor,
        before: oldPlainText.slice(Math.max(0, cursor - 10), cursor),
        after: oldPlainText.slice(cursor, Math.min(oldPlainText.length, cursor + 10)),
      });
    }
  }

  // Fast path: if there are no footnotes and no sub-run inline styles, delegate to minimal-diff reconciler
  if (!hasFootnotes && styledRuns.length === 0) {
    return { ...block, children: applyTextEditToInlineNodes(block.children, replacement) };
  }

  // Step 1: Build base text runs carrying preserved inline styles for any styled phrase still present in replacement
  const styleSpans: Array<{ start: number; end: number; style: ReturnType<typeof textStyleOf> }> = [];
  let styleSearchFrom = 0;
  for (const sr of styledRuns) {
    const idx = replacement.indexOf(sr.text, styleSearchFrom);
    if (idx >= 0) {
      styleSpans.push({ start: idx, end: idx + sr.text.length, style: sr.style });
      styleSearchFrom = idx + sr.text.length;
    }
  }

  // Step 2: Anchor every footnote monotonically onto its matching phrase in `replacement`
  const placedFootnotes: Array<{ pos: number; fn: ManuscriptFootnoteRun }> = [];
  let minPos = 0;
  for (const item of footnotesWithContext) {
    let targetPos: number | null = null;

    // Try longest matching suffix of `before` (length 10 down to 2)
    for (let len = item.before.length; len >= 2; len--) {
      const needle = item.before.slice(item.before.length - len);
      const found = replacement.indexOf(needle, minPos);
      if (found >= 0) {
        targetPos = found + needle.length;
        break;
      }
    }

    // Fallback: try longest matching prefix of `after` (length 10 down to 2)
    if (targetPos === null) {
      for (let len = item.after.length; len >= 2; len--) {
        const needle = item.after.slice(0, len);
        const found = replacement.indexOf(needle, minPos);
        if (found >= 0) {
          targetPos = found;
          break;
        }
      }
    }

    // Final fallback for complete paraphrase: proportional offset snapped to nearby clause punctuation
    if (targetPos === null) {
      const ratio = oldPlainText.length > 0 ? item.offset / oldPlainText.length : 1;
      let approx = Math.max(minPos, Math.min(replacement.length, Math.round(ratio * replacement.length)));
      const windowStart = Math.max(minPos, approx - 4);
      const windowEnd = Math.min(replacement.length, approx + 4);
      for (let k = windowStart; k < windowEnd; k++) {
        if (/[，。；、！？.,;!?]/u.test(replacement[k]!)) {
          approx = k;
          break;
        }
      }
      targetPos = approx;
    }

    placedFootnotes.push({ pos: targetPos, fn: item.fn });
    minPos = targetPos;
  }

  // Step 3: Materialize ordered inline nodes by slicing `replacement` at style & footnote boundaries
  const cutPoints = new Set<number>([0, replacement.length]);
  for (const sp of styleSpans) {
    cutPoints.add(sp.start);
    cutPoints.add(sp.end);
  }
  for (const pf of placedFootnotes) {
    cutPoints.add(pf.pos);
  }
  const sortedCuts = Array.from(cutPoints).sort((a, b) => a - b);

  const footnotesByPos = new Map<number, ManuscriptFootnoteRun[]>();
  for (const pf of placedFootnotes) {
    const arr = footnotesByPos.get(pf.pos) ?? [];
    arr.push(pf.fn);
    footnotesByPos.set(pf.pos, arr);
  }

  const out: ManuscriptInlineNode[] = [];
  const firstText = block.children.find((n) => n.type === "text");
  const defaultStyle =
    block.children.filter((n) => n.type === "text").length === 1 && styledRuns.length === 0
      ? textStyleOf(firstText)
      : {};

  for (let i = 0; i < sortedCuts.length; i++) {
    const pos = sortedCuts[i]!;
    const fnsHere = footnotesByPos.get(pos);
    if (fnsHere) {
      for (const fn of fnsHere) out.push(fn);
    }
    if (i + 1 < sortedCuts.length) {
      const nextPos = sortedCuts[i + 1]!;
      if (nextPos > pos) {
        const segment = replacement.slice(pos, nextPos);
        const activeSpan = styleSpans.find((sp) => pos >= sp.start && nextPos <= sp.end);
        out.push({
          type: "text",
          text: segment,
          ...(activeSpan ? activeSpan.style : defaultStyle),
        });
      }
    }
  }

  return { ...block, children: coalesceTextRuns(out) };
}

/**
 * Updates plain text of a block while preserving exact mid-sentence footnote anchors
 * and all inline bold/italic/underline/hyperlink formatting via minimal-diff reconciliation.
 */
export function updateBlockTextKeepingMidFootnotes(
  block: ManuscriptBlockNode,
  newText: string,
): ManuscriptBlockNode {
  if (block.type !== "heading" && block.type !== "paragraph" && block.type !== "blockquote") {
    return updateBlockTextPreservingFootnotes(block, newText);
  }
  return {
    ...block,
    children: applyTextEditToInlineNodes(block.children, newText),
  };
}

export function updateFootnoteInDocument(
  doc: ManuscriptDocumentV1,
  footnoteId: string,
  newText: string,
  layout?: ManuscriptFootnoteRun["layout"],
): ManuscriptDocumentV1 {
  return updateFootnoteTexts(doc, new Map([[footnoteId, newText]]), layout);
}

export function updateFootnoteTexts(doc: ManuscriptDocumentV1, replacements: ReadonlyMap<string, string>,
  layout?: ManuscriptFootnoteRun["layout"]): ManuscriptDocumentV1 {
  const mapInlines = (nodes: readonly ManuscriptInlineNode[]) => nodes.map(n => {
    if (n.type !== "footnote" || n.referenceTo || (n.layout && !layout)) return n;
    const text = replacements.get(n.id);
    return text === undefined ? n : { ...n, text, ...(layout && {layout}) };
  });
  return {
    ...doc,
    blocks: doc.blocks.map((block) => {
      if (block.type === "heading" || block.type === "paragraph" || block.type === "blockquote") {
        return { ...block, children: mapInlines(block.children) };
      }
      if (block.type === "list") {
        return { ...block, items: block.items.map(mapInlines) };
      }
      if (block.type === "table") {
        return { ...block, rows: block.rows.map(row => row.map(cell => typeof cell === "string" ? cell : mapInlines(cell))) };
      }
      return block;
    }),
  };
}

export function removeFootnoteFromDocument(doc: ManuscriptDocumentV1, footnoteId: string): ManuscriptDocumentV1 {
  const filterInlines = (nodes: readonly ManuscriptInlineNode[]) =>
    nodes.filter((n) => !(n.type === "footnote" && n.id === footnoteId));
  return {
    ...doc,
    blocks: doc.blocks.map((block) => {
      if (block.type === "heading" || block.type === "paragraph" || block.type === "blockquote") {
        return { ...block, children: filterInlines(block.children) };
      }
      if (block.type === "list") {
        return { ...block, items: block.items.map(filterInlines) };
      }
      if (block.type === "table") {
        return { ...block, rows: block.rows.map(row => row.map(cell => typeof cell === "string" ? cell : filterInlines(cell))) };
      }
      return block;
    }),
  };
}

export function createBlock(
  kind: "h1" | "h2" | "h3" | "paragraph" | "blockquote" | "ul" | "ol" | "table" | "page_break",
  initialText = "",
): ManuscriptBlockNode {
  const id = makeBlockId();
  switch (kind) {
    case "h1":
      return { id, type: "heading", level: 1, children: [{ type: "text", text: initialText }] };
    case "h2":
      return { id, type: "heading", level: 2, children: [{ type: "text", text: initialText }] };
    case "h3":
      return { id, type: "heading", level: 3, children: [{ type: "text", text: initialText }] };
    case "paragraph":
      return { id, type: "paragraph", firstLineIndent: true, children: [{ type: "text", text: initialText }] };
    case "blockquote":
      return { id, type: "blockquote", children: [{ type: "text", text: initialText }] };
    case "ul":
      return { id, type: "list", ordered: false, items: [[{ type: "text", text: initialText }]] };
    case "ol":
      return { id, type: "list", ordered: true, items: [[{ type: "text", text: initialText }]] };
    case "table":
      return {
        id,
        type: "table",
        headerRow: true,
        rows: [
          ["史料 / 项目", "年代 / 出处", "要点"],
          ["", "", ""],
        ],
      };
    case "page_break":
      return { id, type: "page_break" };
  }
}

export async function fileToBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function ensureDocumentV1(doc?: ManuscriptDocumentV1 | null): ManuscriptDocumentV1 {
  if (doc && doc.schemaVersion === 1 && Array.isArray(doc.blocks)) return doc;
  return {
    schemaVersion: 1,
    pageSettings: { ...DEFAULT_MANUSCRIPT_PAGE_SETTINGS },
    blocks: [createBlock("paragraph", "")],
  };
}
